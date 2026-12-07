CREATE TYPE memory_kind AS ENUM ('episodic', 'semantic', 'procedural', 'working');
CREATE TYPE memory_scope AS ENUM ('agent', 'organization');

ALTER TABLE memory_versions
  ADD COLUMN kind memory_kind NOT NULL DEFAULT 'semantic',
  ADD COLUMN scope memory_scope NOT NULL DEFAULT 'agent',
  ADD COLUMN confidence double precision CHECK (confidence BETWEEN 0 AND 1),
  ADD COLUMN importance double precision CHECK (importance BETWEEN 0 AND 1),
  ADD COLUMN fact_key text CHECK (length(fact_key) BETWEEN 1 AND 200),
  ADD COLUMN fact_namespace uuid GENERATED ALWAYS AS
    (CASE WHEN scope = 'organization' THEN tenant_id ELSE agent_id END) STORED,
  ADD CONSTRAINT memory_working_expires CHECK (kind <> 'working' OR valid_to IS NOT NULL),
  ADD CONSTRAINT memory_fact_no_overlap EXCLUDE USING gist
    (tenant_id WITH =, fact_namespace WITH =, fact_key WITH =, tstzrange(valid_from, valid_to) WITH &&)
    WHERE (fact_key IS NOT NULL AND recorded_to IS NULL);

CREATE INDEX memory_organization_time ON memory_versions (tenant_id, recorded_from DESC)
  WHERE scope = 'organization';

CREATE TABLE memory_observation_requests (
  tenant_id     uuid NOT NULL,
  agent_id      uuid NOT NULL,
  principal_id  uuid NOT NULL,
  request_key   text NOT NULL CHECK (length(request_key) BETWEEN 1 AND 200),
  fingerprint   text NOT NULL,
  memory_id     uuid NOT NULL REFERENCES memory_versions(id),
  PRIMARY KEY (tenant_id, agent_id, principal_id, request_key),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id),
  FOREIGN KEY (tenant_id, principal_id) REFERENCES principals (tenant_id, id)
);
CREATE INDEX memory_observation_requests_version ON memory_observation_requests(memory_id);
