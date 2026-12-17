# Agent kernel API

Hermes, Claude Code, Codex, and other clients can use the same authenticated HTTP API. The agent UUID identifies the persistent state across clients and model changes. Each runtime uses its own bearer token so it can be revoked independently. An owner issues a runtime token with `POST /api/principals` specifying `name`, `role` (`operator` or `viewer`), and `agentId`. A bound token can see its own agent and the organization memory explicitly published within its tenant. Existing unbound human operator and viewer credentials retain their tenant-wide access.

## Memory and knowledge

The paths below are relative to `/api/agents/{agentId}`. Send a bearer token with every request and `Content-Type: application/json` with JSON bodies.

| Request | Contract |
| --- | --- |
| `POST /memory` | Requires `content` and `source`. Optional `kind` is `semantic` (default), `episodic`, `procedural`, or `working`. Working memory defaults to 24 hours of valid time. Optional `validFrom` and `validTo` define the validity interval. Optional `confidence` and `importance` are scores between 0 and 1. |
| `POST /memory` with a `factKey` | Reuse a stable key for a single-valued fact such as `preferences.meeting-format`. Matching observations consolidate, and conflicting values on overlapping validity return `409 MEMORY_CONTRADICTION` with the current version and originating agent. An `idempotencyKey` independently replays the original mutation for the same principal, agent, and payload. |
| `POST /memory` with a `relationship` | Supply `subject`, `predicate`, and `object` as canonical keys, such as `node:research`, `hosted-in`, and `city:oslo`. Avraxe normalizes their Unicode representation, case, and whitespace. Subject and predicate identify one relationship slot per scope. |
| `POST /memory/{versionId}/correct` | Requires new `content`, `source`, and `reason`. Supply `validFrom` to preserve the earlier validity interval. Use `relationshipObject` to replace an edge target. A bound credential can correct a private version it authored. |
| `POST /recall` | Accepts `query`, optional `validAt`, and optional `knownAt`. An explicit `validAt` overrides a date cue in the query. Clear look-back cues retrieve earlier valid states as known at `knownAt`. The response reports temporal and retrieval modes. |
| `GET /knowledge-graph` | Projects entity keys and relation versions with evidence. Accepts `entity`, `validAt`, and `knownAt`. |
| `GET /graph/timeline` | Sentinel's timeline contract for the console: the whole authorized history of the agent's memory (up to 1000 versions), with project, shared-knowledge and relationship-entity hubs, provenance, dependency edges and recorded contradictions. Each node carries both clocks (`validFrom`/`validTo`, `recordedAt`/`recordedTo`) and a `lineageId`, so a client can scrub either clock without another request. `truncated` says whether older history was left out. |
| `GET /memory` and `GET /history` | Read the point-in-time snapshot or recorded version history. A tenant owner can publish into the organization scope with `scope: "organization"`. Default writes stay agent-private. |

Tenant-wide credentials can follow kernel events at `GET /api/events`: `?latest=N` (1–500, default 50) returns the newest events oldest-first with a cursor to continue from, and `?after={cursor}&limit=N` returns what committed since. Agent-bound credentials receive 403.

The graph resolves identical normalized keys inside a scope. Clients can choose stable external identifiers for aliases that normalize differently. Relationship corrections use memory’s existing two-clock history and provenance.

## Continuity and learning

| Request | Contract |
| --- | --- |
| `POST /threads/{key}` | Send `expectedRevision: 0` for the first checkpoint, then the last observed revision for each update. Send a `goal` and, for active or blocked work, a `nextAction`. Optional `priority` is 0–100. Status can be `active`, `blocked`, `completed`, or `abandoned`. Supply `decision` and `evidence` together to record a decision summary. |
| `GET /threads`, `GET /threads/{key}`, `GET /threads/{key}/history` | List unfinished work in priority order, read the latest checkpoint, or inspect its revision history. |
| `POST /tasks` or `POST /chat` | Include `threadKey` with `message` to resume an existing thread. The worker loads its latest checkpoint, fits the stored evidence into the configured context budget, and audits the revision if the checkpoint was included. |
| `POST /experiences` | Record an objective, outcome, boolean success, evidence, and optionally `predictedSuccess` between 0 and 1. The authenticated principal determines whether the record is owner-attested. |
| `GET /experiences/calibration` | Return the sample size, mean forecast, observed success rate, and Brier score for owner-attested records with forecasts. An empty sample returns null scores. |
| `POST /experiences/{id}/promote` | An owner can record an evidence-linked lesson from an owner-attested success or failure. The default kind is procedural. Use `kind: "semantic"` with a stable `factKey` for preferences or other semantic knowledge. |

`AVRAXE_CONTEXT_TOKEN_BUDGET` limits the rendered evidence block using the kernel’s token estimate. The agent profile, user request, and provider-specific tokenization are outside that estimate.
