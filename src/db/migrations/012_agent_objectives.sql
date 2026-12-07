CREATE TABLE agent_objectives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  planner_id uuid NOT NULL,
  planner_mode text NOT NULL DEFAULT 'external' CHECK (planner_mode IN ('external','model')),
  owner_id uuid NOT NULL,
  goal text NOT NULL,
  registration_key text NOT NULL,
  executor_ids uuid[] NOT NULL CHECK (cardinality(executor_ids) BETWEEN 1 AND 12),
  allowed_capabilities text[] NOT NULL CHECK (cardinality(allowed_capabilities) BETWEEN 1 AND 12),
  acceptance_agent_id uuid NOT NULL,
  acceptance jsonb NOT NULL CHECK (jsonb_typeof(acceptance) = 'object'),
  deadline timestamptz,
  deadline_warned boolean NOT NULL DEFAULT false,
  stage text NOT NULL DEFAULT 'RECEIVED'
    CHECK (stage IN ('RECEIVED','PLANNING','EXECUTING','REPLANNING','VERIFYING','VERIFIED_COMPLETE','BLOCKED','AWAITING_AUTHORIZATION')),
  revision int NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 3),
  claims int NOT NULL DEFAULT 0 CHECK (claims BETWEEN 0 AND 6),
  lease_token uuid,
  lease_until timestamptz,
  lease_principal_id uuid,
  acceptance_task_id uuid,
  evidence_id uuid,
  next_check timestamptz NOT NULL DEFAULT clock_timestamp(),
  model_retry_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, owner_id, registration_key),
  FOREIGN KEY (tenant_id, planner_id) REFERENCES agents(tenant_id, id),
  FOREIGN KEY (tenant_id, acceptance_agent_id) REFERENCES agents(tenant_id, id),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES principals(tenant_id, id),
  FOREIGN KEY (tenant_id, lease_principal_id) REFERENCES principals(tenant_id, id),
  FOREIGN KEY (tenant_id, acceptance_task_id) REFERENCES tasks(tenant_id, id),
  FOREIGN KEY (acceptance_task_id, evidence_id) REFERENCES operation_evidence(task_id, id),
  CHECK ((stage = 'PLANNING') = (lease_token IS NOT NULL AND lease_until IS NOT NULL AND lease_principal_id IS NOT NULL)),
  CHECK (stage <> 'VERIFIED_COMPLETE' OR acceptance_task_id IS NOT NULL AND evidence_id IS NOT NULL),
  CHECK ((stage = 'VERIFIED_COMPLETE') = (evidence_id IS NOT NULL))
);

CREATE INDEX agent_objectives_due ON agent_objectives(next_check, id)
  WHERE stage IN ('RECEIVED','PLANNING','EXECUTING','REPLANNING','VERIFYING');

CREATE TABLE objective_steps (
  tenant_id uuid NOT NULL,
  objective_id uuid NOT NULL,
  revision int NOT NULL,
  step_key text NOT NULL,
  task_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, objective_id, revision, step_key),
  FOREIGN KEY (tenant_id, objective_id) REFERENCES agent_objectives(tenant_id, id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks(tenant_id, id)
);

CREATE TABLE objective_events (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  objective_id uuid NOT NULL,
  event text NOT NULL,
  detail jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, objective_id) REFERENCES agent_objectives(tenant_id, id)
);
CREATE INDEX objective_events_history ON objective_events(tenant_id, objective_id, id);
