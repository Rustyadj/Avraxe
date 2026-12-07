-- Avraxe kernel schema. Migrations are additive: never edit an applied file,
-- never DROP or TRUNCATE. The runner refuses to start if an applied file's
-- checksum changed.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TYPE principal_role AS ENUM ('owner', 'operator', 'viewer');

CREATE TABLE principals (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  role        principal_role NOT NULL,
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id)
);

-- Only the SHA-256 of a token is stored; the plaintext is shown once at issue.
CREATE TABLE api_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id  uuid NOT NULL REFERENCES principals(id),
  token_hash    bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  label         text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at    timestamptz,
  revoked_at    timestamptz,
  last_used_at  timestamptz
);

CREATE TABLE agents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  role         text NOT NULL CHECK (length(role) BETWEEN 1 AND 200),
  personality  text NOT NULL CHECK (length(personality) BETWEEN 1 AND 2000),
  runtime      text NOT NULL DEFAULT 'openai-compatible',
  model        text,
  enabled      boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX agents_tenant ON agents (tenant_id, created_at);

-- Bitemporal memory. A row is one version of a logical fact. valid_* is when
-- the fact holds in the world; recorded_* is when Avraxe believed it. A
-- correction closes recorded_to on the old version and inserts successors in
-- the same transaction. Nothing is updated in place except recorded_to.
CREATE TABLE memory_versions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  logical_id      uuid NOT NULL,
  tenant_id       uuid NOT NULL,
  agent_id        uuid NOT NULL,
  content         text NOT NULL CHECK (length(content) BETWEEN 1 AND 4000),
  source          text NOT NULL CHECK (length(source) BETWEEN 1 AND 500),
  reason          text NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
  valid_from      timestamptz NOT NULL,
  valid_to        timestamptz,
  recorded_from   timestamptz NOT NULL,
  recorded_to     timestamptz,
  predecessor_id  uuid REFERENCES memory_versions(id),
  recorded_by     uuid REFERENCES principals(id),
  embedding       vector,
  embedding_model text,
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  CHECK (recorded_to IS NULL OR recorded_to > recorded_from),
  CHECK ((embedding IS NULL) = (embedding_model IS NULL)),
  -- Among currently-believed versions of one fact, validity intervals never overlap.
  EXCLUDE USING gist (logical_id WITH =, tstzrange(valid_from, valid_to) WITH &&)
    WHERE (recorded_to IS NULL)
);
CREATE INDEX memory_scope_time ON memory_versions (tenant_id, agent_id, recorded_from DESC);
CREATE INDEX memory_current ON memory_versions (tenant_id, agent_id) WHERE recorded_to IS NULL;
CREATE INDEX memory_embedding_backlog ON memory_versions (recorded_from) WHERE embedding IS NULL;

CREATE TABLE experiences (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  agent_id     uuid NOT NULL,
  objective    text NOT NULL CHECK (length(objective) BETWEEN 1 AND 4000),
  outcome      text NOT NULL CHECK (length(outcome) BETWEEN 1 AND 4000),
  success      boolean NOT NULL,
  evidence     text NOT NULL CHECK (length(evidence) BETWEEN 1 AND 4000),
  recorded_by  uuid REFERENCES principals(id),
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id)
);
CREATE INDEX experiences_agent ON experiences (tenant_id, agent_id, created_at DESC);

-- Durable execution. Postgres is the only source of truth for a task: there is
-- no separate queue to drift from it.
CREATE TYPE task_status AS ENUM ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'needs_review');

CREATE TABLE tasks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  agent_id         uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('chat')),
  input            jsonb NOT NULL,
  idempotency_key  text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  status           task_status NOT NULL DEFAULT 'queued',
  -- true when re-running after the runtime call was dispatched could repeat a
  -- side effect; such a task is parked for review instead of retried.
  at_most_once     boolean NOT NULL,
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts     integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 20),
  run_after        timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_owner      text,
  lease_expires_at timestamptz,
  dispatched_at    timestamptz,
  runtime          text NOT NULL,
  requested_model  text NOT NULL,
  actual_model     text,
  output           jsonb,
  error            text,
  requested_by     uuid REFERENCES principals(id),
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at      timestamptz,
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  CHECK ((status = 'running') = (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK ((status IN ('succeeded', 'failed', 'cancelled', 'needs_review')) = (finished_at IS NOT NULL)),
  CHECK (status <> 'succeeded' OR output IS NOT NULL)
);
CREATE INDEX tasks_claimable ON tasks (run_after, created_at) WHERE status = 'queued';
CREATE INDEX tasks_leases ON tasks (lease_expires_at) WHERE status = 'running';
CREATE INDEX tasks_agent ON tasks (tenant_id, agent_id, created_at DESC);

-- What an execution actually received. Retrieved and injected are distinct facts;
-- only injected memories can count as evidence about the outcome.
CREATE TABLE task_context (
  task_id    uuid NOT NULL REFERENCES tasks(id),
  attempt    integer NOT NULL,
  memory_id  uuid NOT NULL REFERENCES memory_versions(id),
  rank       integer NOT NULL,
  injected   boolean NOT NULL,
  PRIMARY KEY (task_id, attempt, memory_id)
);

-- Transactional outbox: every state change appends its event in the same
-- transaction, so consumers never see a change without its event or vice versa.
CREATE TABLE outbox (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  topic         text NOT NULL,
  aggregate_id  uuid NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Writing transaction's id. A consumer only reads rows whose transaction is
  -- older than every in-flight one, so a slow commit can never be skipped.
  txid          xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX outbox_cursor ON outbox (tenant_id, txid, id);
