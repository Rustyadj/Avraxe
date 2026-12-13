-- Phase 9 reconciliation. 016-018 are deployed and immutable; these are additive.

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

-- Event occurrence time, extracted from memory text with its evidence (src/cognition/event-times.ts).
-- Distinct from valid time and recorded time on memory_versions. statement_time is the time the
-- text was said or observed (the version's valid_from), against which relative phrases resolve.
-- Ranges carry the uncertainty; precise dates are never invented. Erasure deletes these rows.
CREATE TABLE memory_event_times (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      uuid NOT NULL,
  version_id     uuid NOT NULL,
  event_from     timestamptz NOT NULL,
  event_to       timestamptz NOT NULL,
  granularity    text NOT NULL CHECK (granularity IN ('day', 'week', 'month', 'year', 'range')),
  basis          text NOT NULL CHECK (basis IN ('stated', 'relative', 'inferred')),
  confidence     real NOT NULL CHECK (confidence > 0 AND confidence <= 1),
  evidence       text NOT NULL CHECK (length(evidence) BETWEEN 1 AND 300),
  statement_time timestamptz NOT NULL,
  extractor      text NOT NULL,
  CHECK (event_to > event_from),
  FOREIGN KEY (tenant_id, version_id) REFERENCES memory_versions (tenant_id, id)
);
CREATE INDEX memory_event_times_window ON memory_event_times (tenant_id, event_from, event_to);
CREATE INDEX memory_event_times_version ON memory_event_times (version_id);

-- Which versions an extractor has scanned, including those with no temporal expression.
CREATE TABLE memory_event_scans (
  tenant_id   uuid NOT NULL,
  version_id  uuid NOT NULL,
  extractor   text NOT NULL,
  scanned_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (version_id, extractor),
  FOREIGN KEY (tenant_id, version_id) REFERENCES memory_versions (tenant_id, id)
);
