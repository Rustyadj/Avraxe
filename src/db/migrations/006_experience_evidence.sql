ALTER TABLE experiences
  ADD COLUMN owner_attested boolean NOT NULL DEFAULT false,
  ADD COLUMN predicted_success double precision CHECK (predicted_success BETWEEN 0 AND 1),
  ADD CONSTRAINT experiences_agent_identity UNIQUE (tenant_id, agent_id, id);

ALTER TABLE memory_versions
  ADD COLUMN experience_id uuid,
  ADD CONSTRAINT memory_experience_fk FOREIGN KEY (tenant_id, agent_id, experience_id)
    REFERENCES experiences (tenant_id, agent_id, id);

CREATE INDEX memory_experience ON memory_versions (tenant_id, agent_id, experience_id)
  WHERE experience_id IS NOT NULL;
CREATE INDEX experiences_calibration ON experiences (tenant_id, agent_id)
  WHERE owner_attested AND predicted_success IS NOT NULL;
