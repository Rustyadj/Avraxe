# Avraxe OS

**Intelligence that evolves.**

Independent cognitive OS. Initial runnable, single-owner development foundation; not production-ready or multi-tenant. Sentinel remains untouched. Source migration pinned to `a183877943f7a2588259298df16a916f3c236971` (repository tree; see manifest).

## Run

Node 22.16+ required (experimental SQLite and TypeScript support). No npm dependencies.

```sh
export AVRAXE_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
npm test
npm start
```

Open http://127.0.0.1:3000 and enter the token. Agent identities, explicit memory observations, corrections, temporal queries, query-aware recall and owner-verified experience records persist in a local SQLite database. Optional chat uses one configured OpenAI-compatible endpoint; it returns a clear error until configured. The token grants owner access to all local agents. Do not expose this development server to the internet.

## Scope

The migrated Sentinel ranking and context assembly execute in the server. The timeline layout is active in the console's bitemporal graph, including clickable version nodes and supersession links. It is not a finished port of Claude's original graph surface. The original graph surface and key subsystem source are preserved in migration/reference for dependency-aware integration. No production data, phone credentials, or existing agent sessions have been migrated.

Next: PostgreSQL/pgvector and scoped principals; original graph UI port; unified Hermes/Codex/Claude execution; verified learning; durable workflows; GPT-Live/Telnyx; isolated desktop and terminal; external SDK. See docs/BUILD_STATE.md and docs/MIGRATION_MANIFEST.md.

Source-derived code retains the upstream BSL 1.1 license. See LICENSE.
