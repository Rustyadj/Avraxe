-- ChatGPT voice gateway (docs/integrations/CHATGPT_VOICE_INTEGRATION.md).
-- The gateway reuses agents, tasks, threads, memory and operations. These tables only hold
-- what a stateless voice client cannot: the selected agent, spoken aliases, multi-agent
-- coordinations and an audit trail of tool calls.

-- The agent a gateway principal is currently talking to, per conversation key.
CREATE TABLE voice_sessions (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  session_key text NOT NULL CHECK (session_key ~ '^[a-z0-9][a-z0-9_-]{0,79}$'),
  agent_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, principal_id, session_key),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id) ON DELETE CASCADE
);

-- Spoken names ("Claude", "the operator"). Normalized: lowercase words separated by one space.
CREATE TABLE agent_aliases (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  alias text NOT NULL CHECK (alias ~ '^[a-z0-9]+( [a-z0-9]+)*$' AND length(alias) <= 60),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, alias),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id) ON DELETE CASCADE
);

-- One objective fanned out to several agents, optionally synthesized by a lead agent.
CREATE TABLE voice_coordinations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  request_key text NOT NULL,
  objective text NOT NULL CHECK (length(objective) <= 2000),
  lead_agent_id uuid NOT NULL,
  participants jsonb NOT NULL,        -- [{agentId, taskId}]
  synthesis_task_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, request_key),
  FOREIGN KEY (tenant_id, lead_agent_id) REFERENCES agents(tenant_id, id) ON DELETE CASCADE
);

-- Every gateway tool call: who, what, outcome. Arguments are stored only as a digest.
CREATE TABLE voice_audit (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL,
  tool text NOT NULL,
  args_digest text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('ok', 'error', 'denied', 'rate_limited')),
  code text,
  elapsed_ms integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX voice_audit_recent ON voice_audit (tenant_id, created_at DESC);
