"""Benchmark-only BGE inference over the public BEIR corpus."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
from threading import Lock
import time

from fastembed import TextEmbedding

MODEL = "BAAI/bge-small-en-v1.5"
DATASETS = ("scifact", "trec-covid", "scidocs", "fiqa")


def encode(model, root, size, output):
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
                    if len(batch) < 32 and count < size:
                        continue
                    write_batch(model, batch, target)
                    batch.clear()
                    if count % 1024 == 0 or count == size:
                        print(f"{count} vectors in {time.monotonic() - started:.1f}s", file=sys.stderr, flush=True)
                    if count == size:
                        return
            write_batch(model, batch, target)
    raise ValueError(f"Requested {size} documents, found {count}")


def write_batch(model, batch, target):
    if not batch:
        return
    # Avoid padding every document to the longest sequence in the batch.
    ordered = sorted(range(len(batch)), key=lambda i: len(batch[i][1]))
    vectors = [None] * len(batch)
    for index, vector in zip(ordered, model.passage_embed([batch[i][1] for i in ordered], batch_size=8), strict=True):
        vectors[index] = vector
    for (source, _), vector in zip(batch, vectors, strict=True):
        target.write(json.dumps({"source": source, "vector": [round(float(value), 7) for value in vector]},
                                separators=(",", ":")) + "\n")


def serve(model, port):
    inference = Lock()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != "/v1/embeddings":
                self.send_error(404)
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 64_000:
                    raise ValueError("request too large")
                body = json.loads(self.rfile.read(length))
                if body.get("model") != MODEL or not isinstance(body.get("input"), list):
                    raise ValueError("invalid input")
                inputs = body["input"]
                if not 0 < len(inputs) <= 32 or any(not isinstance(item, str) or len(item) > 5000 for item in inputs):
                    raise ValueError("invalid batch")
                with inference:
                    vectors = list(model.embed(inputs, batch_size=8))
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
    parser.add_argument("--threads", type=int, default=3)
    parser.add_argument("--max-tokens", type=int, default=96)
    subcommands = parser.add_subparsers(dest="command", required=True)
    batch = subcommands.add_parser("encode")
    batch.add_argument("directory", type=Path)
    batch.add_argument("count", type=int)
    batch.add_argument("output", type=Path)
    server = subcommands.add_parser("serve")
    server.add_argument("port", type=int)
    args = parser.parse_args()
    model = TextEmbedding(MODEL, cache_dir=args.cache_dir, threads=args.threads)
    model.model.tokenizer.enable_truncation(max_length=args.max_tokens)
    if args.command == "encode":
        encode(model, args.directory, args.count, args.output)
    else:
        serve(model, args.port)


if __name__ == "__main__":
    main()
