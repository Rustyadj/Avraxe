import { createPublicKey, verify } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import { getAgent } from "../agents/agents.ts";
import type { Db } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { AppError, badRequest, forbidden, notFound } from "../errors.ts";
import { requirePermission, requireTenantWide, type Principal } from "../identity/principals.ts";
import { object, optionalText, text, uuid } from "../validate.ts";
import { enqueueIngestion } from "../cognition/events.ts";

const phonePattern = /^\+[1-9][0-9]{7,14}$/;
const rawPublicKey = Buffer.from("302a300506032b6570032100", "hex");
type Route = { tenantId: string; agentId: string; number: string; outbound: string[]; rememberInbound: boolean };
export interface TelnyxConfig {
  publicKey: ReturnType<typeof createPublicKey>;
  byNumber: Map<string, Route>;
  apiKey: string | null;
}
const byAgent = (settings: TelnyxConfig | undefined, principal: Principal, agentId: string) =>
  [...settings?.byNumber.values() ?? []].find((r) => r.tenantId === principal.tenantId && r.agentId === agentId);
function phone(value: unknown) {
  if (typeof value !== "string" || !phonePattern.test(value)) throw badRequest("Use a complete E.164 phone number");
  return value;
}
export function telnyxFromEnv(env: NodeJS.ProcessEnv): TelnyxConfig | undefined {
  if (!env.AVRAXE_TELNYX_ROUTES?.trim()) return undefined;
  const routes: unknown = JSON.parse(env.AVRAXE_TELNYX_ROUTES);
  if (!Array.isArray(routes) || routes.length > 256) throw new Error("Invalid Telnyx route configuration");
  if (!routes.length) return undefined;
  const bytes = Buffer.from(env.AVRAXE_TELNYX_PUBLIC_KEY ?? "", "base64");
  if (bytes.length !== 32) throw new Error("Invalid Telnyx verification configuration");
  const publicKey = createPublicKey({ key: Buffer.concat([rawPublicKey, bytes]), format: "der", type: "spki" });
  const byNumber = new Map<string, Route>();
  for (const item of routes) {
    const r = object(item), number = phone(r.number);
    const tenantId = uuid(r.tenantId, "Tenant"), agentId = uuid(r.agentId, "Agent");
    if (byNumber.has(number) || [...byNumber.values()].some((s) => s.tenantId === tenantId && s.agentId === agentId) ||
      (r.outbound !== undefined && (!Array.isArray(r.outbound) || r.outbound.length > 50))) throw new Error("Invalid Telnyx route");
    byNumber.set(number, { number, tenantId, agentId, outbound: ((r.outbound ?? []) as unknown[]).map(phone), rememberInbound: r.rememberInbound === true });
  }
  const apiKey = (env.AVRAXE_TELNYX_API_KEY_FILE
    ? readFileSync(env.AVRAXE_TELNYX_API_KEY_FILE, "utf8") : env.AVRAXE_TELNYX_API_KEY ?? "").trim();
  return { publicKey, byNumber, apiKey: apiKey || null };
}

export function verifyTelnyxWebhook(settings: TelnyxConfig, raw: Buffer, timestamp: unknown, signature: unknown, now = Date.now()) {
  if (typeof timestamp !== "string" || !/^\d{10}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300
    || typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) throw forbidden();
  if (!verify(null, Buffer.concat([Buffer.from(timestamp + "|"), raw]), settings.publicKey, Buffer.from(signature, "base64"))) throw forbidden();
}

export async function receiveTelnyx(db: Db, settings: TelnyxConfig, request: IncomingMessage) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const data of request as AsyncIterable<Buffer>) {
    size += data.length;
    if (size > 65536) throw new AppError(413, "PAYLOAD_TOO_LARGE", "Webhook body is too large");
    parts.push(data);
  }
  const raw = Buffer.concat(parts);
  verifyTelnyxWebhook(settings, raw, request.headers["telnyx-timestamp"], request.headers["telnyx-signature-ed25519"]);
  let source: unknown;
  try { source = JSON.parse(raw.toString("utf8")); } catch { throw badRequest("Invalid Telnyx event JSON"); }
  const event = object(object(source).data);
  const eventKey = text(event.id, "Event ID", 120), type = event.event_type;
  if (type !== "message.received" && type !== "call.initiated" && type !== "call.answered" && type !== "call.hangup") return { received: true };
  const payload = object(event.payload);
  const sms = type === "message.received";
  if (!sms && payload.direction && payload.direction !== "incoming") return { received: true };
  const targets = sms && Array.isArray(payload.to) ? payload.to.map((v) => object(v).phone_number) : [payload.to];
  const sender = sms ? object(payload.from).phone_number : payload.from;
  if (typeof sender !== "string" || !phonePattern.test(sender)) return { received: true };
  const state = sms ? "received" : type.slice(5);
  const content = sms ? optionalText(payload.text, "Message", 4000) : null;
  await withTransaction(db, async (tx) => {
    for (const target of new Set(targets)) {
      const route = typeof target === "string" ? settings.byNumber.get(target) : null;
      if (!route) continue;
      const agent = await tx.query("SELECT 1 FROM agents WHERE tenant_id=$1 AND id=$2 AND enabled", [route.tenantId, route.agentId]);
      if (!agent.rowCount) continue;
      const inserted = await tx.query(
        `INSERT INTO communication_events(tenant_id,agent_id,direction,kind,state,event_key,peer,content,provider_id)
         VALUES($1,$2,'in',$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
        [route.tenantId,route.agentId,sms ? "sms" : "call",state,eventKey,sender,content,typeof payload.id === "string" ? payload.id : null]);
      if (inserted.rowCount && content && route.rememberInbound) await enqueueIngestion(tx, route.tenantId, {
        agentId: route.agentId, sourceKind: "agent_observation", originTrust: "external", sourceRef: "telnyx:" + eventKey,
        dedupeKey: "telnyx:" + route.agentId + ":" + eventKey, payload: { content, kind: "episodic" }, submittedBy: null,
      });
    }
  });
  return { received: true };
}

export async function communicationsStatus(db: Db, principal: Principal, agentId: string, settings?: TelnyxConfig) {
  await getAgent(db, principal, agentId);
  const route = byAgent(settings, principal, agentId);
  return { number: route?.number ?? null, outboundConfigured: Boolean(route?.outbound.length && settings?.apiKey),
    events: (await db.query(`SELECT id,direction,kind,state,peer,content,provider_id,created_at FROM communication_events
      WHERE tenant_id=$1 AND agent_id=$2 ORDER BY created_at DESC LIMIT 100`, [principal.tenantId, agentId])).rows };
}

export async function sendSms(db: Db, principal: Principal, agentId: string, input: Record<string, unknown>, settings?: TelnyxConfig) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  if (!(await getAgent(db, principal, agentId)).enabled) throw forbidden();
  const route = byAgent(settings, principal, agentId);
  if (!route || !settings?.apiKey) throw notFound("SMS provider grant");
  const destination = phone(input.to);
  if (!route.outbound.includes(destination)) throw forbidden();
  const content = text(input.text, "Message", 1600), key = text(input.idempotencyKey, "Idempotency key", 120);
  const params = [principal.tenantId,agentId,key,destination,content];
  const prior = (await db.query<{ id: string }>(
    `INSERT INTO communication_events(tenant_id,agent_id,direction,kind,state,event_key,peer,content)
     VALUES($1,$2,'out','sms','sending',$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`, params)).rows[0];
  if (!prior) {
    const existing = (await db.query(`SELECT id,state,provider_id FROM communication_events WHERE tenant_id=$1 AND agent_id=$2
      AND direction='out' AND event_key=$3 AND peer=$4 AND content=$5`, params)).rows[0];
    if (!existing) throw new AppError(409, "SMS_IDEMPOTENCY_CONFLICT", "This SMS key belongs to a different message");
    return existing;
  }
  let state = "unknown", providerId = null;
  try {
    const result = await fetch("https://api.telnyx.com/v2/messages", { method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bearer " + settings.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ from: route.number, to: destination, text: content }) });
    if (result.ok) {
      const answer = await result.json();
      if (typeof answer.data?.id === "string") { state = "accepted"; providerId = answer.data.id; }
    } else if (result.status >= 400 && result.status < 500 && result.status !== 408) state = "rejected";
  } catch { /* An ambiguous send must never be automatically replayed. */ }
  return (await db.query(`UPDATE communication_events SET state=$2,provider_id=$3
    WHERE id=$1 AND tenant_id=$4 RETURNING id,state,provider_id`, [prior.id,state,providerId,principal.tenantId])).rows[0];
}
