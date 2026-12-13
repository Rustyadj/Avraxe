ALTER TABLE agents ADD COLUMN communications jsonb NOT NULL DEFAULT '{"channel":"text","recording":false}'
  CHECK (jsonb_typeof(communications) = 'object');

CREATE TABLE agent_workstations (
  tenant_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('container','vm')),
  profile text NOT NULL CHECK (profile IN ('shell','browser','agents')),
  workspace text NOT NULL CHECK (workspace ~ '^agent-[a-f0-9]{32}$'),
  verified_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, agent_id),
  UNIQUE (tenant_id, workspace),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id,id)
);

CREATE TABLE knowledge_revisions (
  tenant_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  project text NOT NULL,
  revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  paths text[] NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, agent_id, project, revision),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id,id)
);
