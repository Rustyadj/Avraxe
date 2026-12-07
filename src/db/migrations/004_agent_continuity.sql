CREATE TYPE thread_status AS ENUM ('active', 'blocked', 'completed', 'abandoned');

CREATE TABLE thread_checkpoints (
  tenant_id       uuid NOT NULL,
  agent_id        uuid NOT NULL,
  thread_key      text NOT NULL CHECK (thread_key ~ '^[a-z0-9][a-z0-9_-]{0,119}$'),
  revision        integer NOT NULL CHECK (revision > 0),
  goal            text NOT NULL CHECK (length(goal) BETWEEN 1 AND 400),
  next_action     text CHECK (length(next_action) BETWEEN 1 AND 600),
  status          thread_status NOT NULL,
  priority        smallint NOT NULL CHECK (priority BETWEEN 0 AND 100),
  decision        text CHECK (length(decision) BETWEEN 1 AND 600),
  evidence        text CHECK (length(evidence) BETWEEN 1 AND 600),
  request_hash    text NOT NULL,
  recorded_by     uuid NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, agent_id, thread_key, revision),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  FOREIGN KEY (tenant_id, recorded_by) REFERENCES principals (tenant_id, id),
  CHECK ((decision IS NULL) = (evidence IS NULL)),
  CHECK (status NOT IN ('active', 'blocked') OR next_action IS NOT NULL)
);
