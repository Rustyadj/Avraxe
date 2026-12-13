# Authorized security assessments (red-team agent)

An Avraxe agent can perform **authorized, scoped** web-application assessments from an isolated
Kali workstation. Every layer below is enforced in code and covered by
`test/security-engagements.test.ts` and `test/sandbox.test.ts`.

## Layers

| Layer | Enforcement |
|---|---|
| Authorization | Only a tenant-wide **owner** creates, closes or revokes an engagement (`POST /api/agents/:id/security/engagements`). It records title, scope, rules of engagement, an authorization reference (e.g. a signed SOW), the authorizer, and a window of at most 30 days. |
| Window | Commands and findings are refused before `startsAt`, after `endsAt`, or once the engagement is closed or revoked. |
| Workstation | `kali` sandbox profile (`deploy/sandbox/kali.Dockerfile`, digest-pinned base). It runs with the same isolation as every profile: uid 10002, read-only root, all capabilities dropped, `no-new-privileges`, and **no network interface**. The profile is never in the default policy; the owner adds `"kali"` and `"egress"` to the tenant's grant in `config/sandbox-policy.json`. |
| Network scope | The broker binds the engagement scope into the egress proxy credential (`<session>.<tenant>.<hex scope>`, HMAC-signed). The proxy allows a host only if the tenant allowlist **and** the scope admit it. Exclusions (`!host`) win. A widened or stripped scope fails authentication (407), and the private/metadata deny list still applies. |
| Audit | Every command is stored in `security_activity` with its principal, sandbox session, exit code, the SHA-256 of its full output, and an excerpt. |
| Findings | The target must be in scope. Cited activity must belong to the engagement. A finding is confirmed or rejected by a **different principal** with their own evidence (`CHECK (verified_by <> reported_by)` in the database). Only confirmed findings become agent memory (`source = security-engagement:<id>`), so later assessments reuse them. |
| Report | `GET /api/security/engagements/:id` lists confirmed findings separately from unverified and rejected ones, with activity counts and the agent's model usage in the window. Cost is shown only where the owner configured a provider price; otherwise it is null, never estimated. |

## API

```
POST /api/agents/:agentId/security/engagements      {title, scope[], rulesOfEngagement, authorizationReference, startsAt?, endsAt}
GET  /api/security/engagements
GET  /api/security/engagements/:id                  report
POST /api/security/engagements/:id/close | /revoke   owner only
POST /api/security/engagements/:id/commands         {command}  → runs in the scoped Kali session
GET  /api/security/engagements/:id/activity
POST /api/security/engagements/:id/findings         {title, severity, target, description, evidence, activityIds[]}
POST /api/security/engagements/:id/findings/:fid/verification  {verdict: confirmed|rejected, evidence}
```

## Model selection

The agent's model is set per agent (`PATCH /api/agents/:id/model` with `model` and up to 3
`fallbacks`). With `AVRAXE_MODEL_PROVIDERS_FILE` the owner names providers (GLM, DeepSeek, Qwen,
OpenAI, any OpenAI-compatible local server, or Anthropic's Messages API), and agents select
`<provider>/<model>`. `GET /api/model-providers` lists each provider's own `/models` catalog;
nothing is hardcoded. Example (keys come only from files or environment variables):

```json
{ "providers": [
  { "id": "deepseek", "baseUrl": "https://api.deepseek.com/v1", "keyFile": "/run/secrets/deepseek",
    "pricing": { "deepseek-chat": { "inputPerMTok": 0.0, "outputPerMTok": 0.0 } } },
  { "id": "claude", "kind": "anthropic", "baseUrl": "https://api.anthropic.com", "keyEnv": "ANTHROPIC_API_KEY" },
  { "id": "local", "baseUrl": "http://vllm:8000/v1" }
] }
```

Prices are whatever the owner enters (placeholders above). Fallback models are tried only after a
technical failure; a provider refusal is final.

## Limits (by design)

- **HTTP(S) only.** Sandboxes have no network interface, so raw-socket tools (`nmap -sS`, UDP
  scans, ICMP) cannot run. Supporting them would mean a scoped network namespace with host
  firewall rules (iptables/nftables) per session. That changes the host firewall on a server
  shared with other services, so it needs an explicit owner decision and is not enabled.
- The image is built only with `AVRAXE_SANDBOX_KALI=1 scripts/deploy.sh` (about 630 MB), and is
  then pinned and rebuilt on later deploys like the other optional profiles.
- Exploitation tooling beyond web assessment (Metasploit and similar) is not installed.
