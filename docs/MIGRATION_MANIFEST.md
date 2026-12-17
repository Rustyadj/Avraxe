# Extraction manifest

Source: https://github.com/Rustyadj/Sentinel/tree/a183877943f7a2588259298df16a916f3c236971

Live code: ranking, temporal intent, context assembly, graph timeline model, semantics and knowledge types. Only import extensions/aliases are adapted. Source ranking is lexical and should remain a baseline, not be mistaken for hybrid search.

Adapted beyond import paths, all additive and covered by `test/timeline-model.test.ts` (Sentinel's own cases still pass unchanged):

- `timeline-model.ts`: optional `recordedTo` (a version retracted on the recorded clock) and `lineageId` (versions of one logical fact). Without them every function behaves as in Sentinel. `ChangeEvent` gains an optional `relatedId` (the other side of a supersession or contradiction); Sentinel's `title` is unchanged.
- `semantics.ts` and `knowledge/types.ts`: an `Entity` node type for relationship subjects and objects, clustered as external.

The console (`public/js/views/graph/`) runs these modules in the browser, type-stripped by the server, and renders Sentinel's visual semantics (node shapes, past/dimmed opacity, supersession and contradiction strokes, axis toggle, Show superseded, Mark new, 14-second replay, 1000-step scrubber, histogram, decision markers, What changed feed, version history) on a canvas force layout seeded from `layoutTimeline`. TemporalGraphSurface and the timeline components stay reference-only: the console is a vanilla-JS port, not the React source.

Reference-only code is not executable in Avraxe until dependencies and authorization are ported. The original temporal graph surface is preserved for subsequent UI extraction; no claim of visual fidelity.

| Source path | Blob | Disposition |
|---|---|---|
| LICENSE | 4a7d6664a181c3c4841ec1e29498855c03bacf5e | license |
| src/lib/knowledge/retrieval-ranking.ts | 1a25963ca23a3afcd46954f1b3b1f409f724e371 | extracted |
| src/lib/knowledge/temporal-intent.ts | a1d78fafba60f0812e533690c8224152b9334956 | extracted |
| src/lib/neural-engine/context-assembly.ts | d745463b5a6588c8c11cb3b456f48f082998cd6c | extracted |
| src/lib/graph/timeline-model.ts | 2282fe47cc5204e6967b1e3077b9208e286ca293 | extracted |
| src/lib/graph/semantics.ts | 1deed0df21733b7ee01a8f5a497b0082ac352abe | extracted |
| src/lib/knowledge/types.ts | 83ed6e7b7cbfa1a9e1fc8b23007dc8f0ddec7a14 | extracted |
| src/modules/graph/TemporalGraphSurface.tsx | 833e82d6afabf4649c588a30cc20711425e82ddf | reference only |
| src/lib/neural-engine/temporal-service.ts | c9b80104f207519912669d2bb3cab0d138fe812c | reference only |
| src/lib/neural-engine/memory-temporal-service.ts | e24a9d27ff4fca6d19a838c745c77c00411eaaf7 | reference only |
| src/lib/neural-engine/procedural-memory.ts | 13f4a32f81671a3c8ab0eb44556e169a83978c97 | reference only |
| src/lib/neural-engine/memory-ingestion.ts | e232f7cc309d7f9e1f63e32f9adc1291e47f65e2 | reference only |
| src/lib/learning/skill-versions.ts | 22960bdf13c22ad4f835cd73c28d7e67d3e4b690 | reference only |
| docs/voice/GPT_LIVE_ARCHITECTURE.md | d46d29200737d1d9775e72bb9a4529b395633187 | reference only |
| docs/AGENT_WORKSPACES.md | d82425161eca50962cbef92d6abad86aa0583622 | reference only |
| docs/LEARNING_CORE_EVOLUTION.md | f2e2133607969f14de333de1a4f32c8a6569c9cb | reference only |
| docs/neural-engine/PHASE_A_CONFLICTS.md | 718ab6ed5c4b6983b86e8c92c488516c27c65851 | reference only |
| bench/memory/results/prod-ddbd90f.json | b4a8988c2fddc55dca005d2cdc086b9426cdb9b9 | reference only |

Exclude business modules, marketplace, production secrets, deployment state, unrelated UI. Preserve old Sentinel and test migration against exported synthetic data before touching real data. Do not copy source history or data without authorization.

## Additional original timeline sources

- src/components/timeline/TimelineDock.tsx — de015f4f4e9351ecd56e43bbb244260d6f6f6356 (reference only)
- src/components/timeline/TimelinePanel.tsx — 1f037b1f78546666a5cf5dabdc257304f84b2779 (reference only)
- src/components/timeline/TimelineStage.tsx — 2c583e0a3b02aa1d1e83db6b3ec1059a5df8b497 (reference only)
- src/components/timeline/useTimelineGraph.ts — 3bdb964234fabf64ccc1660f275cf1f05ba0068d (reference only)
- src/app/api/graph/timeline/route.ts — 1140a2e2112269a3d6187f4cc85a11351a676774 (reference only)
