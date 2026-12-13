import type { Db } from "../db/pool.ts";
import { getAgent } from "../agents/agents.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import { requirePermission, requireTenantWide, type Principal } from "../identity/principals.ts";
import { object, text } from "../validate.ts";
import { importMemory } from "./knowledge.ts";
import { exportProcedure } from "./procedures.ts";
import { scanInjection, scanSensitive } from "./guards.ts";
import { sha256 } from "./text.ts";

const version = "0.19.0";
const base32 = "0123456789abcdefghjkmnpqrstvwxyz";
type Metadata = {
  csp_spec: string; id: string; name: string; description: string; kinds: string[];
  provenance: { action: string; at: string; by: string; environment: { "csp.client.name": string; "csp.client.version": string } }[];
};
function typeId(uuid: string) {
  let n = BigInt("0x" + uuid.replaceAll("-", ""));
  let encoded = "";
  for (let i = 0; i < 26; i++) { encoded = base32[Number(n & 31n)] + encoded; n >>= 5n; }
  return "craft_" + encoded;
}
function verifyTypeId(id: string) {
  if (!/^craft_[0-7][0-9a-hjkmnp-tv-z]{25}$/.test(id)) return false;
  let n = 0n;
  for (const char of id.slice(6)) n = (n << 5n) | BigInt(base32.indexOf(char));
  const hex = n.toString(16).padStart(32, "0");
  return hex[12] === "4" && /^[89ab]$/.test(hex[16] ?? "");
}

const literal = (value: string) => JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g,
  (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
function yaml(value: unknown, depth = 0): string {
  const pad = "  ".repeat(depth);
  const entries = Array.isArray(value) ? value.map((v) => ["-", v] as const)
    : Object.entries(object(value)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, v]) => [key + ":", v] as const);
  return entries.map(([prefix, current]) => typeof current === "string"
    ? pad + prefix + " " + literal(current) + "\n"
    : pad + prefix + "\n" + yaml(current, depth + 1)).join("");
}
function bundle(metadata: Metadata, body: string) {
  const document = "---\n" + yaml(metadata) + "---\n" + body;
  // Key ordering is canonical for this fixed, asset-free manifest.
  const manifest = { craft_document: { sha256: sha256(document), size: Buffer.byteLength(document) }, csp_spec: version };
  return { protocol: version, metadata, body, document, manifest, digest: "sha256:" + sha256(JSON.stringify(manifest)) };
}

/** Export exact CSP revision bytes for the procedure-only, no-assets profile. */
export async function exportCraft(db: Db, principal: Principal, agentId: string, id: string) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  const projected = await exportProcedure(db, principal, agentId, id);
  const details = JSON.parse(projected.content);
  const chain = (await db.query<{ id: string; created_at: Date; proposed_by: string }>(
    `SELECT earlier.id,earlier.created_at,earlier.proposed_by FROM procedures selected
     JOIN procedures earlier ON earlier.tenant_id=selected.tenant_id AND earlier.agent_id=selected.agent_id
       AND earlier.procedure_key=selected.procedure_key AND earlier.version<=selected.version
     WHERE selected.id=$1 AND selected.tenant_id=$2 ORDER BY earlier.version`, [id, principal.tenantId])).rows;
  if (!chain[0]) throw notFound("Procedure revision");
  const name = "procedure-" + String(details.procedure_key).replace(/[^a-z0-9]+/g, "-").replace(/-+$/, "");
  const body = [`# ${name}`, "", details.objective, "", "## Applicability", JSON.stringify(details.applicability),
    ...details.preconditions.map((value: string) => "- " + value),
    "", "## Strategy", details.strategy, "", "## Verification", details.verification_method,
    ...details.evidence.map((e: { evidenceId: string; verifier: string }) => `- Avraxe evidence ${e.evidenceId}, verified by ${e.verifier}.`), ""].join("\n");
  if (scanSensitive(body).findings.length || scanInjection(body).length) throw conflict("Review this procedure before sharing");
  return bundle({
    csp_spec: version, id: typeId(chain[0].id), name, kinds: ["procedure"],
    description: String(details.objective).replace(/[\p{C}\u2028\u2029]+/gu, " ").slice(0, 1024),
    provenance: chain.map((entry, index) => ({ action: index ? "revised" : "created", at: entry.created_at.toISOString(),
      by: "avraxe.local/" + entry.proposed_by, environment: { "csp.client.name": "Avraxe", "csp.client.version": "0.1.0" } })),
  }, body);
}

function supportedMetadata(input: unknown): Metadata {
  const record = object(input);
  const id = text(record.id, "Craft ID", 40);
  const name = text(record.name, "Craft name", 120);
  const description = text(record.description, "Description", 1024);
  if (Object.keys(record).sort().join(",") !== "csp_spec,description,id,kinds,name,provenance"
    || record.csp_spec !== version || !verifyTypeId(id) || !/^procedure-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
    || /[\r\n\u2028\u2029]/.test(description) || !Array.isArray(record.kinds) || record.kinds.join() !== "procedure"
    || !Array.isArray(record.provenance) || !record.provenance.length || record.provenance.length > 30) {
    throw badRequest("Expected a CSP 0.19.0 procedure in the asset-free profile");
  }
  const provenance = record.provenance.map((item, index) => {
    const p = object(item), environment = object(p.environment);
    if (Object.keys(p).sort().join(",") !== "action,at,by,environment" ||
        Object.keys(environment).sort().join(",") !== "csp.client.name,csp.client.version") throw badRequest("Unsupported provenance field");
    const at = text(p.at, "Provenance time", 30), by = text(p.by, "Provenance actor", 180);
    const action = index ? "revised" : "created";
    if (p.action !== action || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at) ||
        !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at || !/^[a-z0-9.-]+\/[A-Za-z0-9_.-]+$/.test(by)) {
      throw badRequest("Invalid Craft provenance");
    }
    return { action, at, by, environment: { "csp.client.name": text(environment["csp.client.name"], "Client", 120),
      "csp.client.version": text(environment["csp.client.version"], "Client version", 40) } };
  });
  return { id, name, description, csp_spec: version, kinds: ["procedure"], provenance };
}

/** Content integrity is verified before an external claim enters the existing ingestion pipeline. */
export async function importCraft(db: Db, principal: Principal, agentId: string, input: Record<string, unknown>) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  await getAgent(db, principal, agentId);
  const metadata = supportedMetadata(input.metadata);
  if (typeof input.body !== "string" || !input.body.trim() || Buffer.byteLength(input.body) > 4000) throw badRequest("Invalid Craft body");
  const expected = bundle(metadata, input.body);
  const manifest = object(input.manifest), document = object(manifest.craft_document);
  if (Object.keys(manifest).sort().join(",") !== "craft_document,csp_spec" || Object.keys(document).sort().join(",") !== "sha256,size" ||
    manifest.csp_spec !== version || document.sha256 !== expected.manifest.craft_document.sha256 ||
    document.size !== expected.manifest.craft_document.size || input.digest !== expected.digest || input.document !== expected.document) {
    throw badRequest("Craft revision integrity verification failed");
  }
  if (scanSensitive(expected.document).findings.length || scanInjection(expected.document).length) throw conflict("The Craft requires content review");
  const outcome = await importMemory(db, principal, agentId, { format: "avraxe-memory-v1",
    memories: [{ id: expected.digest, content: input.body, kind: "episodic" }] });
  return { ...outcome, digest: expected.digest };
}
