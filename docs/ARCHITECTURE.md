# Avraxe architecture

Agent ID is the authority for identity and state, independent of provider or channel. The initial local process uses explicit owner-authenticated commands and a transactional local database. This is a development vertical slice, not a replacement for production Postgres.

Target: packages/kernel, identity, memory, knowledge, learning, execution, governance, events, runtimes, communications, workstations, sdk; API/worker/console separated by contracts. Use PostgreSQL/pgvector, scoped authorization, transactional outbox, durable workflow orchestration and benchmarked hybrid retrieval. Avoid application-specific modules.

Temporal semantics: facts have valid and recorded intervals; correction closes the recorded interval, preserves prior valid segment where required, inserts successor atomically. Query both clocks independently. Extend to entity/edge evidence and independent graph projections. Preserve Claude's original timeline interface.

Cognitive cycle: observe, retrieve, plan, authorize, execute, verify, reflect, learn. Distinguish observation, claim, evidence and independently verified outcome. Resourcefulness means bounded recovery of authorized work; never bypass binding restrictions. Learn preferences/skills from evidence, not mere agreement or successful-looking output.

One agent across chat, voice, calls and SMS. Voice is an adapter (GPT-Live) and telephony a transport (Telnyx); do not replace agent reasoning. Workstation provider supports isolated persistent disks, terminal, desktop, takeover and controlled secrets. Model switching preserves identity. These target integrations are not enabled in the initial slice.
