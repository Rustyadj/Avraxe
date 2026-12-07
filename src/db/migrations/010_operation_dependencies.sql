ALTER TABLE tasks ADD CONSTRAINT tasks_tenant_id_unique UNIQUE (tenant_id, id);

CREATE TABLE operation_dependencies (
  tenant_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  prerequisite_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, operation_id, prerequisite_id),
  CHECK (operation_id <> prerequisite_id),
  FOREIGN KEY (tenant_id, operation_id) REFERENCES tasks(tenant_id, id),
  FOREIGN KEY (tenant_id, prerequisite_id) REFERENCES tasks(tenant_id, id)
);
CREATE INDEX operation_dependency_dependents ON operation_dependencies (tenant_id, prerequisite_id, operation_id);
