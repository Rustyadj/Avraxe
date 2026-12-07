ALTER TABLE memory_versions
  ADD COLUMN relation_subject text,
  ADD COLUMN relation_predicate text,
  ADD COLUMN relation_object text,
  ADD CONSTRAINT memory_relationship_fields CHECK (
    num_nonnulls(relation_subject, relation_predicate, relation_object) = 0 OR
    (num_nonnulls(relation_subject, relation_predicate, relation_object) = 3
      AND fact_key IS NOT NULL AND fact_key LIKE 'relation:%'
      AND length(relation_subject) BETWEEN 1 AND 100
      AND length(relation_predicate) BETWEEN 1 AND 100
      AND length(relation_object) BETWEEN 1 AND 100)
  );
