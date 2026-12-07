ALTER TABLE tasks
  ADD COLUMN lease_token uuid,
  ADD CONSTRAINT tasks_lease_token_only_while_running CHECK (lease_token IS NULL OR status = 'running');
