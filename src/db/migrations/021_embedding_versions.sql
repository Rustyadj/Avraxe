-- Versioned embeddings. 001-020 are deployed and immutable; this is additive.
--
-- memory_versions.embedding keeps holding the ACTIVE model's vector, so retrieval and its
-- HNSW indexes are unchanged. Vectors of every other configured model live here: a target
-- model being backfilled before activation, and the previous model kept for rollback.
-- Activation swaps the two in one transaction (src/memory/embedding-versions.ts).
CREATE TABLE memory_embeddings (
  tenant_id   uuid NOT NULL,
  version_id  uuid NOT NULL,
  model       text NOT NULL CHECK (length(model) BETWEEN 1 AND 300),
  dimensions  integer NOT NULL CHECK (dimensions BETWEEN 1 AND 16000),
  embedding   vector NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (version_id, model),
  -- A vector is only ever compared with vectors of the same model and dimensions.
  CHECK (vector_dims(embedding) = dimensions),
  FOREIGN KEY (tenant_id, version_id) REFERENCES memory_versions (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX memory_embeddings_model ON memory_embeddings (model);

-- Append-only record of which model is active. No row: the configured primary model is active.
CREATE TABLE embedding_activations (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  model          text NOT NULL CHECK (length(model) BETWEEN 1 AND 300),
  previous_model text,
  dimensions     integer NOT NULL CHECK (dimensions BETWEEN 1 AND 16000),
  versions       integer NOT NULL CHECK (versions >= 0),
  archived       integer NOT NULL CHECK (archived >= 0),
  actor          text NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
  reason         text NOT NULL CHECK (reason IN ('activate', 'rollback')),
  activated_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
