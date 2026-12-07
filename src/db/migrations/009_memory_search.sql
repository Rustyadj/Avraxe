-- Store the text projection once so recall need only transfer bounded candidates.
ALTER TABLE memory_versions ADD COLUMN search_document tsvector GENERATED ALWAYS AS (
  to_tsvector('english', content || ' ' || coalesce(relation_subject, '') || ' ' ||
    coalesce(relation_predicate, '') || ' ' || coalesce(relation_object, '') || ' ' || coalesce(fact_key, ''))
) STORED;
CREATE INDEX memory_search_document ON memory_versions USING gin (search_document);
CREATE INDEX memory_vector_scope_model ON memory_versions (tenant_id, fact_namespace, embedding_model)
  WHERE embedding IS NOT NULL;
