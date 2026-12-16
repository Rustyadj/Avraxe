# Avraxe OS

**Intelligence that evolves.**

Independent cognitive OS. Sentinel is a read-only upstream; nothing here deploys over it or shares its database, network or Compose project. Source migration pinned to `a183877943f7a2588259298df16a916f3c236971` (see manifest).

## What runs today

- **Multi-tenant kernel on PostgreSQL/pgvector.** Per-principal API tokens (only SHA-256 stored), owner/operator/viewer roles, every query tenant-scoped.
- **Bitemporal memory.** Valid time and recorded time are independent; corrections are atomic and row-locked, and the database itself rejects overlapping current versions of a fact.
- **Durable execution.** Tasks live only in Postgres, with typed status, leases, idempotency keys, crash recovery, and at-most-once handling for runtimes with side effects.
- **Transactional outbox** with a commit-order-safe cursor.
- **Hybrid recall.** Sentinel's lexical ranker is fused with pgvector by reciprocal rank. Vector search is used only when an embedding model is configured, and the response says which mode ran.
- **Fenced memory context.** Stored text cannot pose as instructions.
- **Console** built around a live, interactive knowledge graph on both clocks: scrub or replay valid and recorded time, watch new knowledge arrive from the event stream, inspect provenance and version history, and observe or correct facts in place.

See [Build state and benchmark results](docs/BUILD_STATE.md) and the [agent kernel API](docs/AGENT_KERNEL_API.md).

See [Autonomous execution and MCP integration](docs/OPERATOR_KERNEL.md).

## Develop

Node 22.16+ and a Postgres 16 server with pgvector.

```sh
npm ci
export DATABASE_URL=postgresql://avraxe:avraxe@127.0.0.1:5432/avraxe
npm run migrate
npm run -s bootstrap -- --tenant "Home" --owner "Me"   # prints an owner token once
npm start            # API + console on 127.0.0.1:3000
npm run worker       # executes queued tasks
AVRAXE_TEST_DATABASE_URL=postgresql://postgres:...@127.0.0.1:5432/postgres npm test
npm run typecheck
```

Chat needs `AVRAXE_MODEL_URL`, `AVRAXE_MODEL_KEY` and a model (on the agent or `AVRAXE_MODEL`). Without them it fails with `MODEL_UNAVAILABLE`; it never substitutes a model.

## Deploy

`AVRAXE_DOMAIN=<your domain> scripts/deploy.sh` on the VPS. See docs/DEPLOYMENT.md.

Source-derived code retains the upstream BSL 1.1 license. See LICENSE.
