"""Exchange reviewed Avraxe Craft revisions with a CSP file store."""

import argparse
import json
import sys
from pathlib import Path

from csp_backend_file.factory import BackendFactory
from csp_sdk.client import Client, MemoryIndexState
from csp_sdk.model import CraftUri, StoreUri
from csp_sdk.model.craft_document import split_craft_document
from csp_sdk.model.revision import File, RevisionFiles, verify_revision


def client(root, store, actor=None):
    backend = BackendFactory().file(roots=(root.resolve(strict=True),), user_uri=actor)
    return Client(backend, MemoryIndexState(), trusted_stores=(store,))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    publish = commands.add_parser("publish")
    publish.add_argument("store")
    publish.add_argument("--actor", required=True)
    publish.add_argument("--expected-index")
    read = commands.add_parser("import-document")
    read.add_argument("craft")
    args = parser.parse_args()

    if args.command == "publish":
        store = StoreUri(args.store)
        connection = client(args.root, store, args.actor)
        raw = sys.stdin.buffer.read(128 * 1024 + 1)
        if len(raw) > 128 * 1024:
            raise SystemExit("Avraxe export exceeds the import limit")
        exported = json.loads(raw)
        manifest = json.dumps(exported["manifest"], sort_keys=True, separators=(",", ":")).encode("utf-8")
        files = RevisionFiles((File("CRAFT.md", exported["document"].encode("utf-8")), File("craft_manifest.json", manifest)))
        verified = verify_revision(files, exported["digest"])
        uri = CraftUri(store, verified.metadata.id)
        if args.expected_index:
            result = connection.updater.update(uri, files, args.expected_index)
        else:
            result = connection.publisher.publish(uri, files)
        selected = CraftUri(store, uri.id, result.revision)
        connection.fetch(selected).for_use()
        print(json.dumps({"craft": str(selected), "digest": result.revision}))
        return

    uri = CraftUri.parse(args.craft)
    if not uri.digest:
        raise SystemExit("Use a Craft URI pinned to a reviewed revision")
    verified = client(args.root, uri.store).fetch(uri).for_use()
    _, text, _ = split_craft_document(verified.files.get("CRAFT.md").content)
    if not text.strip() or len(text.encode("utf-8")) > 4000:
        raise SystemExit("Craft body is empty or exceeds the Avraxe memory import limit")
    print(json.dumps({"format": "avraxe-memory-v1", "memories": [
        {"id": verified.digest, "content": text, "kind": "episodic"},
    ]}))


if __name__ == "__main__":
    main()
