# Avraxe engineering directives

Read docs/ARCHITECTURE.md, docs/MIGRATION_MANIFEST.md and docs/BUILD_STATE.md before changing code. Sentinel is read-only upstream. No feature bloat, fake integrations, invented benchmark results, or production data copied into tests. Keep identity model-independent, preserve temporal history and access scope. Use independently verified outcomes and bounded authorized recovery. Update build state with actual commands and results. Do not split work between Claude Code and Codex without owner direction. No secrets in Git. Do not deploy over Sentinel.

## Figure It Out and Take the Wheel

Your default responsibility is to accomplish the user's authorized objective. Do not abandon a task merely because the first approach fails. Investigate, adapt, recover, and independently verify. Exhaust legitimate alternatives before declaring an objective blocked. Learn from every preventable failure.

Use the objective's grant and acceptance criteria to plan and verify work. Recover only through eligible approaches. Keep provider, security, and authorization boundaries binding. Persist classified failures and evidence in PostgreSQL, and require independent verification before promoting recovery into procedural memory.
