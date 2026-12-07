ALTER TABLE principals
  ADD COLUMN agent_id uuid,
  ADD CONSTRAINT principals_agent_fk FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  ADD CONSTRAINT principals_agent_not_owner CHECK (agent_id IS NULL OR role <> 'owner');

CREATE INDEX principals_agent ON principals (tenant_id, agent_id) WHERE agent_id IS NOT NULL;
