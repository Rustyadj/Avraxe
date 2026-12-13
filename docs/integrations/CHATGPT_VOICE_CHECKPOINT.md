# ChatGPT voice integration — execution checkpoint

Resume point for any session. Update after every step. Final report: `CHATGPT_VOICE_INTEGRATION.md`.

Branch `claude/chatgpt-voice-gateway`, worktree `/root/avraxe-chatgpt` (node_modules symlink → /root/avraxe-embed/node_modules for tsc).
Test DB: `AVRAXE_TEST_DATABASE_URL=postgres://postgres:avraxe_test@127.0.0.1:55432/postgres`.

## Decisions (with evidence)
- Path A chosen: ChatGPT Site (Plus: available) hosts a thin MCP relay → Avraxe `/mcp`. Live voice uses installed plugins
  (help article 20001274). Path C (custom MCP connector) is Business/Enterprise/Edu only and web-only (article 12584461).
- Gateway = Streamable HTTP MCP at `/mcp` in the existing API process; calls kernel functions in-process (no new engine).
- Real agent execution: host `native-bridge` service (OpenAI chat-completions protocol) runs Claude Code / Codex CLIs with
  all tools disabled, and forwards `hermes` runtime turns to granted Hermes API servers. Container registers runtimes
  `claude`, `codex`, `hermes` via `AVRAXE_NATIVE_BRIDGE_URL` (host reachable at egress gateway 172.16.4.1).
- Lisa (Hermes) is owned by Andrea per owner records: bridge grant OFF until the owner confirms.
- Gateway credential: dedicated tenant-wide owner principal "ChatGPT voice gateway"; token management is not a tool.

## Status
- [x] Docs research (voice, plugins, Sites, custom MCP, auth, Sites secrets + cost: relay without storage = 0 base credits)
- [x] native-bridge.ts, voice-gateway.ts (24 tools), migration 023, app/cli wiring
- [x] test/voice-gateway.test.ts 8/8 pass
- [x] full regression suite 136/136; CI green on #35 and #36
- [x] compose/env/systemd/Traefik wiring; Site relay project + plugin instructions
- [x] merged (#35, #36), deployed 6bb7951, live acceptance 1–15 verified (see CHATGPT_VOICE_INTEGRATION.md)
- [x] owner built the Site and plugin; relay published at avraxe-os-voice-relay.rustyadj.chatgpt.site
- [x] gateway 1.1 repair (branch claude/ecstatic-einstein-z0w8bc): Accept 406, relay auth/error shaping, lenient args,
      canonical tool names with aliases, bridge-aware roster, short task IDs, relay /health; 144/144 tests
- [ ] owner: deploy 1.1 on the VPS, check IPv6, republish the Site, open /health, refresh plugin, iPhone text + voice tests
- [ ] owner decision: connect Hermes Lisa (Andrea's agent)?
