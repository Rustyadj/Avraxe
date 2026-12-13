import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgent } from "../src/agents/agents.ts";
import { backfillEventTimes, extractEventTimes } from "../src/cognition/event-times.ts";
import { eraseMemory } from "../src/cognition/forgetting.ts";
import { observe } from "../src/memory/memory.ts";
import { recall } from "../src/memory/retrieval.ts";
import { tenant, testDatabase } from "./helpers.ts";

const at = (s: string) => new Date(s + "T12:00:00Z");
const day = (d: Date) => d.toISOString().slice(0, 10);

test("event times are extracted with evidence, basis and uncertainty, and never invented", () => {
  const anchor = at("2023-05-24"); // a Wednesday
  const one = (text: string) => { const r = extractEventTimes(text, anchor); assert.equal(r.length, 1, text); return r[0]!; };

  let t = one("I cleaned my white sneakers last month.");
  assert.deepEqual([day(t.from), day(t.to), t.granularity, t.basis], ["2023-04-01", "2023-05-01", "month", "relative"]);
  assert.match(t.evidence, /cleaned my white sneakers last month/);
  t = one("The appointment was on 2023-03-15.");
  assert.deepEqual([day(t.from), t.granularity, t.basis, t.confidence], ["2023-03-15", "day", "stated", 0.95]);
  t = one("I read the March 15th issue on the train.");
  assert.deepEqual([day(t.from), t.basis], ["2023-03-15", "inferred"], "a missing year is inferred, and labelled so");
  t = one("We flew out on January 3, 2022.");
  assert.deepEqual([day(t.from), t.basis], ["2022-01-03", "stated"]);
  t = one("I finished the book yesterday.");
  assert.deepEqual([day(t.from), day(t.to)], ["2023-05-23", "2023-05-24"]);
  t = one("I ran a 10k three weeks ago.");
  assert.ok(t.to.getTime() - t.from.getTime() > 7 * 86_400_000, "a rounded relative phrase becomes a range, not a precise day");
  assert.equal(t.granularity, "range");
  t = one("I'm going to a concert on December 2nd.");
  assert.equal(day(t.from), "2022-12-02", "the nearest occurrence to the statement time");

  assert.deepEqual(extractEventTimes("I just got back from the charity gala and it was great.", anchor), [], "no temporal expression, no time");
  assert.deepEqual(extractEventTimes("You may 3D print the part.", anchor), [], "'may' as a verb is not a month");
  assert.equal(extractEventTimes("Yesterday I baked bread, and last Saturday I hiked.", anchor).length, 2);
});

test("event-time candidates reach recall, stay scoped, and are erased with their memory", async () => {
  const { db, drop } = await testDatabase();
  try {
    const { principal } = await tenant(db);
    const agent = await createAgent(db, principal, { name: "Temporal", role: "Assistant" });
    const other = await createAgent(db, principal, { name: "Other", role: "Assistant" });
    // Said on 2023-05-24 about April; the question on 2023-05-30 asks about "last month".
    const target = await observe(db, principal, agent.id, { content: "user: I finally cleaned my white sneakers last month, they look new.",
      source: "s-target", validFrom: "2023-05-24T10:00:00Z" });
    // Distractors share the words but describe other times.
    for (let i = 0; i < 40; i++) {
      await observe(db, principal, agent.id, { content: `user: cleaned shoes and sneakers routine number ${i}, I clean them every week.`,
        source: `s-${i}`, validFrom: "2023-05-24T10:00:00Z" });
    }
    await observe(db, principal, other.id, { content: "user: I cleaned my white sneakers last month too.", source: "s-other", validFrom: "2023-05-24T10:00:00Z" });
    while (await backfillEventTimes(db) > 0);
    const rows = (await db.query("SELECT basis, granularity, statement_time, evidence FROM memory_event_times WHERE version_id = $1", [target.id])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].basis, "relative");
    assert.equal(rows[0].statement_time.toISOString(), "2023-05-24T10:00:00.000Z");

    const q = "Which pair of shoes did I clean last month?";
    const asked = { validAt: new Date("2023-05-30T12:00:00Z"), knownAt: null };
    const base = await recall(db, principal, agent.id, q, asked, { limit: 3 });
    const withEvents = await recall(db, principal, agent.id, q, asked, { limit: 3, eventReasoning: true });
    assert.equal(withEvents.results[0]?.memory.id, target.id);
    assert.ok(withEvents.results[0]!.factors.some((f) => f.name === "event_time"));
    assert.ok(withEvents.results.every((r) => r.memory.agent_id === agent.id), "event-time candidates respect agent scope");
    assert.ok(base.results.every((r) => !r.factors.some((f) => f.name === "event_time")), "off by default");

    await eraseMemory(db, principal, agent.id, target.id, { reason: "test" });
    assert.equal((await db.query("SELECT count(*)::int AS n FROM memory_event_times WHERE version_id = $1", [target.id])).rows[0].n, 0);
    const after = await recall(db, principal, agent.id, q, asked, { limit: 10, eventReasoning: true });
    assert.ok(after.results.every((r) => !r.memory.content.includes("finally cleaned")));
  } finally {
    await drop();
  }
});
