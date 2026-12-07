CREATE TYPE operation_stage AS ENUM (
  'RECEIVED', 'UNDERSTOOD', 'RESEARCHING', 'PLANNED', 'EXECUTING', 'VERIFYING',
  'RECOVERING', 'RETRYING', 'REPLANNING', 'BLOCKED', 'AWAITING_AUTHORIZATION', 'VERIFIED_COMPLETE'
);

CREATE TABLE operator_policy (
  version                smallint PRIMARY KEY CHECK (version = 1),
  research_minimum       smallint NOT NULL CHECK (research_minimum >= 3),
  attempt_minimum        smallint NOT NULL CHECK (attempt_minimum >= 2),
  approach_limit         smallint NOT NULL CHECK (approach_limit BETWEEN research_minimum AND 20 AND approach_limit >= attempt_minimum)
);
INSERT INTO operator_policy VALUES (1, 3, 2, 5);

ALTER TABLE tasks
  DROP CONSTRAINT tasks_kind_check,
  ALTER COLUMN requested_model DROP NOT NULL,
  ADD COLUMN operation_stage operation_stage,
  ADD COLUMN operation_policy smallint REFERENCES operator_policy(version),
  ADD COLUMN verified_evidence_id uuid,
  ADD CONSTRAINT tasks_kind_check CHECK (kind IN ('chat', 'operation')),
  ADD CONSTRAINT tasks_operation_state CHECK (
    (kind = 'chat' AND requested_model IS NOT NULL AND operation_stage IS NULL
      AND operation_policy IS NULL AND verified_evidence_id IS NULL)
    OR
    (kind = 'operation' AND operation_stage IS NOT NULL AND operation_policy IS NOT NULL
      AND (status = 'succeeded') = (operation_stage = 'VERIFIED_COMPLETE')
      AND (verified_evidence_id IS NOT NULL) = (operation_stage = 'VERIFIED_COMPLETE')
      AND (status IN ('failed', 'cancelled', 'needs_review')) = (operation_stage IN ('BLOCKED', 'AWAITING_AUTHORIZATION')))
  );

CREATE TABLE operation_history (
  id            bigserial PRIMARY KEY,
  task_id       uuid NOT NULL REFERENCES tasks(id),
  stage         operation_stage NOT NULL,
  event         text NOT NULL,
  approach      text,
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX operation_history_task ON operation_history (task_id, id);
CREATE UNIQUE INDEX operation_distinct_attempt ON operation_history (task_id, approach) WHERE event = 'attempt_started';

CREATE TABLE operation_evidence (
  task_id       uuid NOT NULL REFERENCES tasks(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  approach      text NOT NULL CHECK (length(approach) > 0),
  verifier      text NOT NULL CHECK (length(verifier) > 0 AND verifier <> approach),
  facts         jsonb NOT NULL CHECK (jsonb_typeof(facts) = 'object' AND facts <> '{}'::jsonb),
  observed_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id, id)
);
ALTER TABLE tasks ADD CONSTRAINT tasks_verified_evidence_fk
  FOREIGN KEY (id, verified_evidence_id) REFERENCES operation_evidence(task_id, id);

CREATE INDEX operation_prior_runs ON tasks (tenant_id, agent_id, (input->'operation'->>'capability'), finished_at DESC)
  WHERE kind = 'operation' AND finished_at IS NOT NULL;
