-- Phase 9 reconciliation. 016 is deployed and immutable; these are additive.

-- Usage accounting: provider-reported tokens and cost per model call. NULL when the
-- provider does not report usage; existing rows stay NULL rather than being guessed.
ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS input_tokens integer CHECK (input_tokens >= 0),
  ADD COLUMN IF NOT EXISTS output_tokens integer CHECK (output_tokens >= 0),
  ADD COLUMN IF NOT EXISTS cost_usd numeric(14, 6) CHECK (cost_usd >= 0);

-- Approval-time content address of a procedure revision (after the Craft Sharing Protocol's
-- pinned revisions). Nullable: revisions proposed before this migration get their digest
-- computed and stored by the application when they are next decided.
ALTER TABLE procedures
  ADD COLUMN IF NOT EXISTS revision_digest text CHECK (revision_digest ~ '^sha256:[0-9a-f]{64}$');
