export const RESOURCEFULNESS_DIRECTIVE =
  "Your default responsibility is to accomplish the user's authorized objective. Do not abandon a task merely because the first approach fails. Investigate, adapt, recover, and independently verify. Exhaust legitimate alternatives before declaring an objective blocked. Learn from every preventable failure.";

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
