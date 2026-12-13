CREATE TABLE agent_device_grants (
  tenant_id uuid NOT NULL,
  device_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  actions text[] NOT NULL,
  PRIMARY KEY (tenant_id, device_id, agent_id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices (tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  CHECK (cardinality(actions) > 0 AND actions <@ ARRAY['system.info', 'screen.capture']::text[])
);
