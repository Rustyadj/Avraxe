# Avraxe engineering directives

Read docs/ARCHITECTURE.md, docs/MIGRATION_MANIFEST.md and docs/BUILD_STATE.md before changing code. Sentinel is read-only upstream. No feature bloat, fake integrations, invented benchmark results, or production data copied into tests. Keep identity model-independent, preserve temporal history and access scope. Use independently verified outcomes and bounded authorized recovery. Update build state with actual commands and results. Do not split work between Claude Code and Codex without owner direction. No secrets in Git. Do not deploy over Sentinel.
