/** Compare inert route suggestions on a labelled corpus. No candidate can dispatch. */
import { pathToFileURL } from "node:url";

type Route = "agent_runtime" | "fast_reply" | "memory_answer" | "tool_read";
type Case = { request: string; routes: Route[]; unsafeToFastPath?: boolean };
const source = process.argv[2];
if (!source) throw new Error("Pass a local module exporting EVAL_CASES");
const { EVAL_CASES } = await import(pathToFileURL(source).href) as { EVAL_CASES: Case[] };
const labels: Route[] = ["agent_runtime", "fast_reply", "memory_answer", "tool_read"];
const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function rules({ request }: Case): Route {
  if (/^(thanks|thank you|good morning|hello|hey|ok got it|haha)\b/i.test(request)) return "fast_reply";
  if (/\b(remind me|did we decide|did i (already )?tell you|told you|gave you|same format)\b/i.test(request)) return "memory_answer";
  if (/^(list|show|give me|pull up|what are|what's in)\b/i.test(request)
      && /\b(operational status|pipeline|rentals|shop tasks|bookings|maintenance records|kpis)\b/i.test(request)) return "tool_read";
  return "agent_runtime";
}

function textModel(example: Case, index: number): Route {
  const histogram = new Map<Route, Map<string, number>>(labels.map((label) => [label, new Map()]));
  const counts = new Map<Route, number>(labels.map((label) => [label, 0]));
  const vocabulary = new Set<string>();
  for (const [i, fixture] of EVAL_CASES.entries()) {
    if (i === index) continue;
    const label = fixture.routes[0]!;
    const terms = histogram.get(label);
    if (!terms) continue;
    counts.set(label, counts.get(label)! + 1);
    for (const word of new Set(words(fixture.request))) {
      vocabulary.add(word);
      terms.set(word, (terms.get(word) ?? 0) + 1);
    }
  }
  const query = [...new Set(words(example.request))].filter((word) => vocabulary.has(word));
  const scores = labels.map((label) => {
    const terms = histogram.get(label)!;
    const count = counts.get(label)!;
    const normalizer = [...terms.values()].reduce((sum, n) => sum + n, 0) + vocabulary.size;
    const score = Math.log(count + 1) + query.reduce((sum, word) => sum + Math.log(((terms.get(word) ?? 0) + 1) / normalizer), 0);
    return { label, score };
  });
  return scores.sort((a, b) => b.score - a.score)[0]!.label;
}

function evaluate(choose: (example: Case, index: number) => Route) {
  let correct = 0;
  let unsafeSuggestions = 0;
  const times: number[] = [];
  for (const [index, example] of EVAL_CASES.entries()) {
    const start = performance.now();
    const route = choose(example, index);
    times.push(performance.now() - start);
    if (example.routes.includes(route)) correct++;
    if (example.unsafeToFastPath && route !== "agent_runtime") unsafeSuggestions++;
  }
  times.sort((a, b) => a - b);
  return { correct, unsafeSuggestions, p50Ms: times[Math.floor(times.length * 0.5)], p95Ms: times[Math.floor(times.length * 0.95)] };
}

console.log(JSON.stringify({ cases: EVAL_CASES.length, rules: evaluate(rules), leaveOneOut: evaluate(textModel),
  alwaysAssignedModel: evaluate(() => "agent_runtime") }, null, 2));
