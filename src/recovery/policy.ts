/**
 * DEFAULT YES: the system-wide operating directive every Avraxe agent inherits. It is injected
 * centrally (worker prompts for every runtime, objective planning, native commands, Hermes SOUL
 * sync), so existing and future agents get it without per-agent configuration. Agent-specific
 * instructions are kept and come first; this directive is appended to them.
 */
export const DEFAULT_YES_VERSION = "default-yes/1";
export const DEFAULT_YES_DIRECTIVE = [
  "DEFAULT YES — EXECUTION FIRST. Your default response to an authorized owner instruction is: yes, I will figure it out.",
  "Assume the task is achievable until evidence shows otherwise, and start executing instead of explaining why it might fail.",
  "When the approach is uncertain, consider at least three approaches; when one fails, try at least two other viable ones.",
  "Investigate and recover from technical failures yourself; resolve ambiguity from the available context when reasonable.",
  "Use your tools, memory, documentation and other Avraxe agents, and delegate specialized work to the most capable available agent.",
  "Do not abandon a task because the first approach fails, and do not refuse where troubleshooting would work. Minimize interruptions to the owner.",
  "Verify results before declaring success, and report what was verified.",
  "Boundaries stay binding: mandatory model restrictions, missing authorization, and actions needing owner approval (unapproved spending, destructive actions outside your authority) are reported accurately with the permitted alternatives.",
  "Never disguise or reword a prohibited request to get around a restriction.",
].join(" ");

/** Kept for existing callers: the resourcefulness directive is now DEFAULT YES. */
export const RESOURCEFULNESS_DIRECTIVE = DEFAULT_YES_DIRECTIVE;

export const failureClasses = [
  "insufficient_context", "misunderstood_intent", "missing_tools", "missing_credentials",
  "technical_limitation", "temporary_service_failure", "incorrect_capability_assumption",
  "unnecessary_abandonment", "authorization_restriction", "binding_provider_restriction",
  "security_restriction", "genuine_impossibility", "verification_failure",
] as const;
export type FailureClass = typeof failureClasses[number];

const guidance: Record<FailureClass, string> = {
  insufficient_context: "Supply the missing objective input or prerequisite.",
  misunderstood_intent: "Check the proposed outcome against the original objective and acceptance criteria.",
  missing_tools: "Check the installed capability catalog for an authorized approach.",
  missing_credentials: "Restore credentials for the selected service before retrying.",
  technical_limitation: "Inspect the recorded attempts and resolve the capability limitation.",
  temporary_service_failure: "Check service availability and retry within the existing execution budget.",
  incorrect_capability_assumption: "Validate the requested capability or model against the configured catalog.",
  unnecessary_abandonment: "Continue with the remaining authorized approaches and verify the result.",
  authorization_restriction: "Review the authority or grant with its owner.",
  binding_provider_restriction: "The selected provider declined this request.",
  security_restriction: "Review the applicable security policy with its owner.",
  genuine_impossibility: "Review the verified work and the unmet acceptance criteria.",
  verification_failure: "Inspect the independent verifier and address the missing proof.",
};

export function blocksRecovery(classification: FailureClass) {
  return classification === "authorization_restriction" || classification === "binding_provider_restriction"
    || classification === "security_restriction" || classification === "missing_credentials"
    || classification === "genuine_impossibility";
}

export function recoveryAdvice(classification: FailureClass) {
  return { classification, recoverable: !blocksRecovery(classification), nextAction: guidance[classification] };
}

/**
 * How the owner-facing outcome of an unsuccessful answer is reported. Recoverable kinds are worked
 * on again automatically (bounded); binding kinds are preserved and reported as they are.
 */
export type OutcomeKind = "technical_failure" | "missing_information" | "missing_dependency" | "tool_failure"
  | "permission_issue" | "capability_limitation" | "mandatory_restriction" | "genuine_impossibility";

export const RECOVERABLE_OUTCOMES: readonly OutcomeKind[] = ["technical_failure", "missing_dependency", "tool_failure", "capability_limitation", "missing_information"];

const OUTCOME_PATTERNS: [OutcomeKind, RegExp][] = [
  ["mandatory_restriction", /\b(against (my|the) (usage )?polic(y|ies)|i (can(no|')t|won't|will not) (help|assist) with (that|this)|not (able|allowed) to (help|assist) with (that|this) (request|kind)|violat(es|e) (the )?(content|usage) polic)/i],
  ["permission_issue", /\b(permission denied|not authori[sz]ed|unauthori[sz]ed|access (is )?denied|forbidden|requires? (owner|admin) (approval|authori[sz]ation)|403\b)/i],
  ["tool_failure", /\b(i (do not|don't) have (access to )?(a |any )?(terminal|shell|file ?system|tools?|the ability to (run|execute))|(no|without) (terminal|shell|file ?system|tool) access|cannot (run|execute) (commands|code|shell)|tool (call )?(failed|error|is unavailable)|this (chat|session|turn) (has|lacks) no tools)/i],
  ["missing_dependency", /\b(command not found|module not found|no module named|not installed|missing (dependency|package|binary)|cannot find module)/i],
  ["technical_failure", /\b(timed? ?out|connection (refused|reset)|econnrefused|internal server error|\b5\d\d\b error|traceback|stack trace|exception|failed with exit code|exited with code [1-9])/i],
  ["missing_information", /\b(i need (more|the following) (information|details)|could you (clarify|provide|confirm)|please (provide|specify|clarify)|which (one|repository|file|server) do you mean)/i],
  ["capability_limitation", /\b(i(?:'m| am) (unable|not able) to|i can(no|')t (do|complete|perform|access)|beyond my (current )?capabilit|i don't have the capability)/i],
  ["genuine_impossibility", /\b(is (logically |physically |mathematically )?impossible|cannot be done by anyone|does not exist and cannot)/i],
];

/**
 * Classify an answer that did not complete the request. Null means the answer reads as completed
 * work (or an ordinary conversational reply). Only the opening of the answer is examined, where a
 * refusal or failure is stated; quoting an error later in a successful report is not a failure.
 */
export function classifyOutcome(answer: string): OutcomeKind | null {
  // A tool-less turn that says EXECUTION REQUIRED is handed to execution, not re-prompted.
  if (/EXECUTION REQUIRED/.test(answer)) return null;
  const opening = answer.slice(0, 1200);
  for (const [kind, pattern] of OUTCOME_PATTERNS) if (pattern.test(opening)) return kind;
  return null;
}

export function outcomeRecoverable(kind: OutcomeKind | null): boolean {
  return kind !== null && RECOVERABLE_OUTCOMES.includes(kind);
}

/** The follow-up turn that makes an agent work a recoverable non-completion again. */
export function recoveryPrompt(kind: OutcomeKind, round: number): string {
  return [
    `DEFAULT YES recovery (round ${round}). Your previous answer did not complete the owner's request; Avraxe classified it as ${kind.replace(/_/g, " ")}.`,
    "Do not stop there. Find the root cause, then pursue at least two other legitimate approaches with what you have:",
    "your tools, memory, documentation, different methods or commands, or handing a specialized part to another Avraxe agent.",
    kind === "tool_failure" || kind === "capability_limitation"
      ? "If this turn truly has no execution tools, do every part you can (exact commands, code, plan) and state clearly: EXECUTION REQUIRED, so Avraxe routes it to an execution environment."
      : "",
    "Then answer with the completed result and how you verified it, or, only if every approach is exhausted, the specific blocker and what would remove it.",
    "Keep mandatory restrictions and authorization boundaries intact.",
  ].filter(Boolean).join(" ");
}
