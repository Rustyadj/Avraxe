"""Benchmark-only BGE inference over the public BEIR corpus."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
from threading import Lock
import time

BGE = "BAAI/bge-small-en-v1.5"
POTION = "minishlab/potion-base-8M"
DATASETS = ("scifact", "trec-covid", "scidocs", "fiqa")


def encode(infer, root, size, output):
    count = 0
    started = time.monotonic()
    with output.open("w", encoding="utf8") as target:
        for dataset in DATASETS:
            batch = []
            with (root / dataset / "corpus.jsonl").open(encoding="utf8") as corpus:
                for line in corpus:
                    entry = json.loads(line)
                    content = "\n".join(filter(None, [entry.get("title"), entry["text"]]))[:2000]
                    if not content.strip():
                        continue
                    batch.append((f"{dataset}/{entry['_id']}", content))
                    count += 1
                    if len(batch) < 128 and count < size:
                        continue
                    write_batch(infer, batch, target)
                    batch.clear()
                    if count % 1024 == 0 or count == size:
                        print(f"{count} vectors in {time.monotonic() - started:.1f}s", file=sys.stderr, flush=True)
                    if count == size:
                        return
            write_batch(infer, batch, target)
    raise ValueError(f"Requested {size} documents, found {count}")


def write_batch(infer, batch, target):
    if not batch:
        return
    # Avoid padding every document to the longest sequence in the batch.
    ordered = sorted(range(len(batch)), key=lambda i: len(batch[i][1]))
    vectors = [None] * len(batch)
    for index, vector in zip(ordered, infer([batch[i][1] for i in ordered]), strict=True):
        vectors[index] = vector
    for (source, _), vector in zip(batch, vectors, strict=True):
        target.write(json.dumps({"source": source, "vector": [round(float(value), 7) for value in vector]},
                                separators=(",", ":")) + "\n")


def serve(name, infer, port, reranker=None):
    inference = Lock()

    def rerank(body):
        # Cohere/Jina/TEI-style rerank request: {model, query, documents, top_n?}.
        rerank_name, score = reranker
        documents = body.get("documents")
        if body.get("model") != rerank_name or not isinstance(body.get("query"), str) or not isinstance(documents, list):
            raise ValueError("invalid rerank input")
        if not 0 < len(documents) <= 200 or any(not isinstance(d, str) or len(d) > 8000 for d in documents):
            raise ValueError("invalid rerank batch")
        with inference:
            scores = [float(value) for value in score(body["query"], documents)]
        order = sorted(range(len(documents)), key=lambda i: -scores[i])[: int(body.get("top_n") or len(documents))]
        return {"model": rerank_name, "results": [{"index": i, "relevance_score": scores[i]} for i in order]}

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path == "/v1/rerank" and reranker:
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= 2_000_000:
                        raise ValueError("request too large")
                    payload = json.dumps(rerank(json.loads(self.rfile.read(length)))).encode()
                except (ValueError, TypeError) as error:
                    self.send_error(400, str(error))
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            if self.path != "/v1/embeddings":
                self.send_error(404)
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 300_000:
                    raise ValueError("request too large")
                body = json.loads(self.rfile.read(length))
                if body.get("model") != name or not isinstance(body.get("input"), list):
                    raise ValueError("invalid input")
                inputs = body["input"]
                if not 0 < len(inputs) <= 128 or any(not isinstance(item, str) or len(item) > 5000 for item in inputs):
                    raise ValueError("invalid batch")
                with inference:
                    vectors = list(infer(inputs))
                payload = json.dumps({"data": [{"index": idx, "embedding": vector.tolist()}
                                                for idx, vector in enumerate(vectors)]}).encode()
            except (ValueError, TypeError) as error:
                self.send_error(400, str(error))
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache-dir", required=True)
    parser.add_argument("--backend", choices=["bge", "potion"], default="bge")
    parser.add_argument("--threads", type=int, default=3)
    parser.add_argument("--max-tokens", type=int, default=96)
    parser.add_argument("--rerank-model", help="also serve /v1/rerank with this fastembed cross-encoder")
    subcommands = parser.add_subparsers(dest="command", required=True)
    batch = subcommands.add_parser("encode")
    batch.add_argument("directory", type=Path)
    batch.add_argument("count", type=int)
    batch.add_argument("output", type=Path)
    server = subcommands.add_parser("serve")
    server.add_argument("port", type=int)
    args = parser.parse_args()
    if args.backend == "bge":
        from fastembed import TextEmbedding
        name = BGE
        model = TextEmbedding(name, cache_dir=args.cache_dir, threads=args.threads)
        model.model.tokenizer.enable_truncation(max_length=args.max_tokens)
        form = model.passage_embed if args.command == "encode" else model.embed

        def infer(inputs):
            return form(inputs, batch_size=8)
    else:
        from huggingface_hub import snapshot_download
        from model2vec import StaticModel
        name = POTION
        location = snapshot_download(name, cache_dir=args.cache_dir,
                                     allow_patterns=["model.safetensors", "tokenizer.json", "config.json", "modules.json"])
        model = StaticModel.from_pretrained(location)

        def infer(inputs):
            return model.encode(inputs, batch_size=128, max_length=args.max_tokens, use_multiprocessing=False)

    if args.command == "encode":
        encode(infer, args.directory, args.count, args.output)
    else:
        reranker = None
        if args.rerank_model:
            from fastembed.rerank.cross_encoder import TextCrossEncoder
            cross = TextCrossEncoder(model_name=args.rerank_model, cache_dir=args.cache_dir, threads=args.threads)

            def score(query, documents):
                return cross.rerank(query, documents, batch_size=32)
            reranker = (args.rerank_model, score)
        serve(name, infer, args.port, reranker)


if __name__ == "__main__":
    main()
