CREATE TABLE communication_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  direction text NOT NULL CHECK (direction IN ('in','out')),
  kind text NOT NULL CHECK (kind IN ('sms','call')),
  state text NOT NULL CHECK (state IN ('received','initiated','answered','hangup','sending','accepted','unknown','rejected')),
  event_key text NOT NULL,
  peer text NOT NULL,
  content text CHECK (length(content) <= 4000),
  provider_id text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, agent_id, direction, event_key),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id,id)
);
CREATE INDEX communication_events_agent ON communication_events(tenant_id,agent_id,created_at DESC);
