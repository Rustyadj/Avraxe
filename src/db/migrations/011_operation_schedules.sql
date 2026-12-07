CREATE TABLE operation_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  registration_key text NOT NULL CHECK (length(registration_key) BETWEEN 1 AND 200),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  interval_seconds integer NOT NULL CHECK (interval_seconds BETWEEN 60 AND 2678400),
  first_run_at timestamptz,
  next_run_at timestamptz NOT NULL,
  retry_after timestamptz,
  last_task_id uuid,
  paused_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, agent_id, requested_by, registration_key),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES principals(tenant_id, id),
  FOREIGN KEY (tenant_id, last_task_id) REFERENCES tasks(tenant_id, id)
);
CREATE INDEX operation_schedules_due ON operation_schedules (next_run_at, id) WHERE paused_at IS NULL;
