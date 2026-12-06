# Build state

Initial extraction and runnable local development slice. Implemented: identity CRUD (create/list), versioned memory observations and corrections, independent valid/recorded time queries, Sentinel ranking and bounded context, optional compatible model chat, owner-attested experiences, local interactive temporal graph using Sentinel's layout algorithm and authenticated API. Learning promotion, graph lineage UI fidelity, automated verified tools, production auth, Postgres/pgvector, voice, SMS, durable workflows and workstations are pending. Do not claim production readiness.

Verification: first commit d9cf1f6 passed GitHub Actions (run 47619955804). Graph extraction follow-up requires its own CI run and browser QA. No deployment or live migration authorized. No provider or phone credentials stored.

Next: reproduce Sentinel benchmark under isolated database; migrate exact graph interface and tests, replace local DB with transactional Postgres and tenant authorization; implement independent edge histories and hybrid retrieval. Then runtime adapter and durable execution vertical slice, learning, voice, workstations, SDK. One active editing agent per worktree; Claude Code and Codex must follow the same architecture, never split tasks without owner authorization.
