-- Phase 9 cognitive memory engine. Additive only.
--
-- memory_versions stays append-only: a version's content, epistemic status and
-- provenance never change after insert. The two sanctioned exceptions are
-- closing recorded_to (correction) and erasure, which blanks content, removes
-- the embedding and stamps erased_at under an audited tombstone. Everything
-- that legitimately changes over time (access, reinforcement, decay strength,
-- archival, quarantine, dispute status) lives in memory_state, keyed by the
-- logical memory.

-- New enum values are not used elsewhere in this transaction (PostgreSQL rule).
ALTER TYPE memory_kind ADD VALUE IF NOT EXISTS 'preference';
ALTER TYPE memory_kind ADD VALUE IF NOT EXISTS 'failure';

ALTER TABLE memory_versions
  ADD COLUMN epistemic text NOT NULL DEFAULT 'observation' CHECK (epistemic IN
    ('observation', 'claim', 'verified_fact', 'belief', 'hypothesis', 'experience', 'instruction')),
  ADD COLUMN origin_trust text NOT NULL DEFAULT 'agent' CHECK (origin_trust IN
    ('owner', 'operator', 'agent', 'tool', 'external')),
  ADD COLUMN derivation text NOT NULL DEFAULT 'original' CHECK (derivation IN
    ('original', 'summary', 'consolidation', 'pattern', 'lesson', 'import')),
  ADD COLUMN project_key text CHECK (project_key ~ '^[a-z0-9][a-z0-9._/:-]{0,199}$'),
  ADD COLUMN verified_task_id uuid REFERENCES tasks(id),
  ADD COLUMN erased_at timestamptz,
  -- Untrusted content can be stored and cited, never obeyed.
  ADD CONSTRAINT memory_instruction_authority CHECK (epistemic <> 'instruction' OR origin_trust = 'owner'),
  -- A verified fact names the independently verified run that established it.
  ADD CONSTRAINT memory_verified_fact_evidence CHECK (epistemic <> 'verified_fact' OR verified_task_id IS NOT NULL),
  ADD CONSTRAINT memory_erasure_complete CHECK (erased_at IS NULL OR (embedding IS NULL AND recorded_to IS NOT NULL));

-- Existing rows: owner-recorded observations keep owner trust; experience promotions are experiences.
UPDATE memory_versions m SET origin_trust = CASE p.role WHEN 'owner' THEN 'owner' WHEN 'operator' THEN 'operator' ELSE 'agent' END
  FROM principals p WHERE p.id = m.recorded_by;
UPDATE memory_versions SET epistemic = 'experience' WHERE experience_id IS NOT NULL;

CREATE INDEX memory_project ON memory_versions (tenant_id, project_key, recorded_from DESC) WHERE project_key IS NOT NULL;
CREATE INDEX memory_logical ON memory_versions (tenant_id, logical_id);

CREATE TABLE memory_state (
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  logical_id           uuid NOT NULL,
  agent_id             uuid NOT NULL,
  access_count         integer NOT NULL DEFAULT 0 CHECK (access_count >= 0),
  last_accessed_at     timestamptz,
  injected_count       integer NOT NULL DEFAULT 0 CHECK (injected_count >= 0),
  success_count        integer NOT NULL DEFAULT 0 CHECK (success_count >= 0),
  failure_count        integer NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  useful_count         integer NOT NULL DEFAULT 0 CHECK (useful_count >= 0),
  harmful_count        integer NOT NULL DEFAULT 0 CHECK (harmful_count >= 0),
  reinforcement_count  integer NOT NULL DEFAULT 0 CHECK (reinforcement_count >= 0),
  last_reinforced_at   timestamptz,
  strength             double precision NOT NULL DEFAULT 1 CHECK (strength >= 0),
  decayed_at           timestamptz,
  protected_reason     text,
  dispute_status       text NOT NULL DEFAULT 'none' CHECK (dispute_status IN ('none', 'supported', 'disputed', 'refuted')),
  belief_confidence    double precision CHECK (belief_confidence BETWEEN 0 AND 1),
  archived_at          timestamptz,
  archive_reason       text,
  quarantined_at       timestamptz,
  quarantine_reason    text,
  updated_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, logical_id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  CHECK ((archived_at IS NULL) = (archive_reason IS NULL)),
  CHECK ((quarantined_at IS NULL) = (quarantine_reason IS NULL))
);
CREATE INDEX memory_state_hidden ON memory_state (tenant_id, logical_id)
  WHERE archived_at IS NOT NULL OR quarantined_at IS NOT NULL;
CREATE INDEX memory_state_agent ON memory_state (tenant_id, agent_id, strength);

-- Provenance graph between versions. Content relations (derived_from,
-- summarizes, pattern_of, lesson_from) carry source text and cascade erasure;
-- link relations are removed with either endpoint.
CREATE TABLE memory_dependencies (
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  derived_id  uuid NOT NULL REFERENCES memory_versions(id),
  source_id   uuid NOT NULL REFERENCES memory_versions(id),
  relation    text NOT NULL CHECK (relation IN
    ('derived_from', 'summarizes', 'pattern_of', 'lesson_from', 'duplicate_of', 'supports', 'contradicts')),
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (derived_id, source_id, relation),
  CHECK (derived_id <> source_id)
);
CREATE INDEX memory_dependencies_source ON memory_dependencies (source_id);

-- Tombstones: hashes only, so erased content cannot be recreated by ingestion,
-- consolidation, import or projection synchronization.
CREATE TABLE memory_erasures (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id),
  agent_id              uuid NOT NULL,
  logical_id            uuid NOT NULL,
  content_hashes        text[] NOT NULL,
  fact_key_hash         text,
  reason                text NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
  requested_by          uuid NOT NULL REFERENCES principals(id),
  cascaded_logical_ids  uuid[] NOT NULL DEFAULT '{}',
  invalidated           jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id)
);
CREATE INDEX memory_erasures_hashes ON memory_erasures USING gin (content_hashes);
CREATE INDEX memory_erasures_fact ON memory_erasures (tenant_id, fact_key_hash) WHERE fact_key_hash IS NOT NULL;

-- Durable ingestion queue. One row per source item; dedupe_key makes every
-- producer idempotent.
CREATE TABLE memory_ingestion (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  agent_id      uuid NOT NULL,
  source_kind   text NOT NULL CHECK (source_kind IN ('conversation', 'tool_execution', 'coding_session',
    'user_correction', 'objective_completed', 'failed_attempt', 'repository_change', 'agent_observation',
    'verified_outcome', 'experience')),
  source_ref    text NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 300),
  origin_trust  text NOT NULL CHECK (origin_trust IN ('owner', 'operator', 'agent', 'tool', 'external')),
  payload       jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  dedupe_key    text NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 300),
  submitted_by  uuid REFERENCES principals(id),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN
    ('pending', 'processing', 'promoted', 'rejected', 'duplicate', 'quarantined')),
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  lease_until   timestamptz,
  decision      jsonb,
  memory_ids    uuid[] NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  processed_at  timestamptz,
  UNIQUE (tenant_id, dedupe_key),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  CHECK ((status = 'processing') = (lease_until IS NOT NULL))
);
CREATE INDEX memory_ingestion_pending ON memory_ingestion (created_at) WHERE status IN ('pending', 'processing');
CREATE INDEX memory_ingestion_agent ON memory_ingestion (tenant_id, agent_id, created_at DESC);

-- Enriched, append-only agent event log derived from the outbox. The awareness
-- projection is a pure fold over this table.
CREATE TABLE agent_events (
  id             bigserial PRIMARY KEY,
  tenant_id      uuid NOT NULL,
  agent_id       uuid NOT NULL,
  topic          text NOT NULL,
  source_cursor  text NOT NULL,
  aggregate_id   uuid NOT NULL,
  payload        jsonb NOT NULL,
  occurred_at    timestamptz NOT NULL,
  recorded_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, agent_id, source_cursor),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id)
);
CREATE INDEX agent_events_agent ON agent_events (tenant_id, agent_id, id);

CREATE TABLE cognitive_cursors (
  consumer    text PRIMARY KEY,
  txid        xid8 NOT NULL,
  event_id    bigint NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE agent_awareness (
  tenant_id      uuid NOT NULL,
  agent_id       uuid NOT NULL,
  state          jsonb NOT NULL,
  last_event_id  bigint NOT NULL,
  revision       bigint NOT NULL CHECK (revision >= 0),
  rebuilt_at     timestamptz,
  updated_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, agent_id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id)
);

-- Scheduled cognitive processing. Schedules are created for every enabled
-- agent by the worker; runs are leased so two workers never dream together.
CREATE TABLE cognitive_schedules (
  tenant_id         uuid NOT NULL,
  agent_id          uuid NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('dream', 'decay')),
  interval_seconds  integer NOT NULL CHECK (interval_seconds BETWEEN 60 AND 604800),
  next_run_at       timestamptz NOT NULL,
  enabled           boolean NOT NULL DEFAULT true,
  watermark         timestamptz,
  PRIMARY KEY (tenant_id, agent_id, kind),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id)
);
CREATE INDEX cognitive_schedules_due ON cognitive_schedules (next_run_at) WHERE enabled;

CREATE TABLE cognitive_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  agent_id     uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('dream', 'decay')),
  status       text NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  worker       text NOT NULL,
  lease_until  timestamptz,
  started_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at  timestamptz,
  stats        jsonb NOT NULL DEFAULT '{}'::jsonb,
  error        text,
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  CHECK ((status = 'running') = (finished_at IS NULL))
);
CREATE UNIQUE INDEX cognitive_runs_single ON cognitive_runs (tenant_id, agent_id, kind) WHERE status = 'running';
CREATE INDEX cognitive_runs_agent ON cognitive_runs (tenant_id, agent_id, started_at DESC);

CREATE TABLE memory_retention_policies (
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  kind                text NOT NULL,
  half_life_days      double precision NOT NULL CHECK (half_life_days > 0),
  min_retention_days  double precision NOT NULL CHECK (min_retention_days >= 0),
  archive_below       double precision NOT NULL CHECK (archive_below BETWEEN 0 AND 1),
  PRIMARY KEY (tenant_id, kind)
);

CREATE TABLE memory_contradictions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  agent_id     uuid NOT NULL,
  memory_a     uuid NOT NULL REFERENCES memory_versions(id),
  memory_b     uuid NOT NULL REFERENCES memory_versions(id),
  detail       jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  detected_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at  timestamptz,
  UNIQUE (memory_a, memory_b),
  CHECK (memory_a < memory_b),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id)
);
CREATE INDEX memory_contradictions_open ON memory_contradictions (tenant_id, agent_id) WHERE status = 'open';

-- Version-pinned context: exactly which immutable versions an execution saw,
-- so historical context can be reproduced, audited and invalidated on erasure.
CREATE TABLE context_snapshots (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  agent_id        uuid NOT NULL,
  task_id         uuid REFERENCES tasks(id),
  attempt         integer,
  query           text NOT NULL,
  valid_at        timestamptz,
  known_at        timestamptz NOT NULL,
  params          jsonb NOT NULL,
  memory_ids      uuid[] NOT NULL,
  text_sha256     text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  invalidated_at  timestamptz,
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id)
);
CREATE INDEX context_snapshots_task ON context_snapshots (task_id) WHERE task_id IS NOT NULL;
CREATE INDEX context_snapshots_memory ON context_snapshots USING gin (memory_ids);

-- Evidence-linked procedural memory.
CREATE TABLE procedures (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL,
  agent_id             uuid NOT NULL,
  procedure_key        text NOT NULL CHECK (procedure_key ~ '^[a-z0-9][a-z0-9._:-]{0,119}$'),
  version              integer NOT NULL CHECK (version > 0),
  scope                memory_scope NOT NULL DEFAULT 'agent',
  status               text NOT NULL CHECK (status IN ('proposed', 'approved', 'retired', 'rejected')),
  objective            text NOT NULL CHECK (length(objective) BETWEEN 1 AND 1000),
  preconditions        jsonb NOT NULL CHECK (jsonb_typeof(preconditions) = 'array'),
  applicability        jsonb NOT NULL CHECK (jsonb_typeof(applicability) = 'object'),
  strategy             text NOT NULL CHECK (length(strategy) BETWEEN 1 AND 4000),
  evidence_task_ids    uuid[] NOT NULL CHECK (cardinality(evidence_task_ids) BETWEEN 1 AND 20),
  failure_modes        jsonb NOT NULL CHECK (jsonb_typeof(failure_modes) = 'array'),
  verification_method  text NOT NULL CHECK (length(verification_method) BETWEEN 1 AND 1000),
  dependencies         jsonb NOT NULL CHECK (jsonb_typeof(dependencies) = 'array'),
  -- Content address of this immutable revision (sha256 over its canonical fields), after CSP's pinned revisions.
  revision_digest      text NOT NULL CHECK (revision_digest ~ '^sha256:[0-9a-f]{64}$'),
  proposed_by          uuid NOT NULL REFERENCES principals(id),
  owner_principal      uuid REFERENCES principals(id),
  approved_by          uuid REFERENCES principals(id),
  memory_id            uuid REFERENCES memory_versions(id),
  predecessor_id       uuid REFERENCES procedures(id),
  created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at           timestamptz,
  UNIQUE (tenant_id, agent_id, procedure_key, version),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND memory_id IS NOT NULL) OR status = 'retired')
);
CREATE INDEX procedures_capability ON procedures (tenant_id, (applicability->>'capability')) WHERE status = 'approved';

CREATE TABLE procedure_outcomes (
  procedure_id  uuid NOT NULL REFERENCES procedures(id),
  task_id       uuid NOT NULL REFERENCES tasks(id),
  success       boolean NOT NULL,
  attempts      integer NOT NULL,
  duration_ms   integer,
  recorded_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (procedure_id, task_id)
);

-- Usage accounting: provider-reported tokens per model call (null when the provider does not report usage).
ALTER TABLE tasks
  ADD COLUMN input_tokens integer CHECK (input_tokens >= 0),
  ADD COLUMN output_tokens integer CHECK (output_tokens >= 0);
