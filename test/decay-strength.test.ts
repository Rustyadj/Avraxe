import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_RETENTION, strength, type DecayInput } from "../src/cognition/decay.ts";

const now = Date.parse("2026-12-13T00:00:00Z");
const base: DecayInput = {
  kind: "semantic", epistemic: "observation", origin_trust: "agent", derivation: "original", importance: 0.3,
  recorded_from: new Date(now - 200 * 86_400_000), valid_to: null, last_accessed_at: null, last_reinforced_at: null,
  access_count: 0, injected_count: 0, success_count: 0, failure_count: 0, useful_count: 0, harmful_count: 0,
  reinforcement_count: 0, degree: 0, procedure_refs: 0,
};
const policy = DEFAULT_RETENTION.semantic!;

test("decay strength is topology-aware and does not reward retrieval frequency alone", () => {
  const isolated = strength(base, now, policy);
  const connected = strength({ ...base, degree: 7 }, now, policy);
  assert.ok(connected > isolated, "a memory connected to others in the relation graph decays more slowly");
  assert.ok(connected - isolated <= 0.25 + 1e-9, "topology contributes a bounded share");
  const retrievedOften = strength({ ...base, access_count: 500 }, now, policy);
  const helped = strength({ ...base, success_count: 4, useful_count: 2 }, now, policy);
  assert.ok(helped > retrievedOften, "verified usefulness outweighs retrieval count");
  assert.ok(strength({ ...base, harmful_count: 3 }, now, policy) < isolated, "harm lowers strength");
});
