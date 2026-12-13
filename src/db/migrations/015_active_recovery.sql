ALTER TABLE tasks ADD COLUMN recovery_consolidated_at timestamptz;
ALTER TABLE agent_objectives ADD COLUMN planning_client text
  CHECK (planning_client IN ('codex', 'claude', 'hermes', 'mcp'));

CREATE TABLE task_runtime_failures (
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  attempt integer NOT NULL CHECK (attempt > 0),
  failure jsonb NOT NULL CHECK (jsonb_typeof(failure) = 'object'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, task_id, attempt),
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks (tenant_id, id)
);

CREATE INDEX operations_recovery_consolidation ON tasks (finished_at, id)
  WHERE kind = 'operation' AND verified_evidence_id IS NOT NULL AND recovery_consolidated_at IS NULL;
CREATE INDEX objective_steps_task ON objective_steps (tenant_id, task_id);
