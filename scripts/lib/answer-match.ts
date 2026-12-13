// Deterministic answer scoring for short factual answers (LongMemEval). It accepts the gold answer's
// first clause contained in the reply, or the same leading number when the gold is a number with at most
// a unit. It cannot judge descriptive or paraphrased answers; those count as wrong, so it is a lower bound.
const NUMBER_WORDS: Record<string, string> = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7",
  eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12", fifteen: "15", twenty: "20", thirty: "30" };

export const normalizeAnswer = (text: string) => text.toLowerCase().replace(/[‘’]/g, "'").replace(/[^a-z0-9$.:' ]+/g, " ")
  .split(/\s+/).map((w) => w.replace(/[.:']+$/, "")).map((w) => NUMBER_WORDS[w] ?? w).filter(Boolean).join(" ").trim();

export function answerMatches(gold: string, reply: string): boolean {
  // Gold answers can add alternatives after the first sentence: "7 days. 8 days (including the last day) is also acceptable."
  const main = normalizeAnswer(String(gold).split(/(?<=[a-z0-9])\.(?:\s|$)|\s\(/i)[0]!).replace(/^(the|a|an) /, "");
  const said = normalizeAnswer(reply);
  if (!main || said === "unknown") return false;
  if (` ${said} `.includes(` ${main} `)) return true;
  const number = /^\$?(\d+(?:\.\d+)?)(?: [a-z]+){0,2}$/.exec(main);
  if (!number) return false;
  const first = /\$?(\d+(?:\.\d+)?)/.exec(said);
  return Boolean(first && first[1] === number[1] && !/\d/.test(said.slice(first.index + first[0].length)));
}
