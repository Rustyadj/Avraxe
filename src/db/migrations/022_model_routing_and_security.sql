-- Model routing and authorized security assessments. 001-021 are immutable; this is additive.

-- Owner-ordered fallback models, tried only after a technical failure of the primary model
-- (never after a provider refusal). At most three, none equal to the primary.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS model_fallbacks text[] NOT NULL DEFAULT '{}'
  CHECK (cardinality(model_fallbacks) <= 3);
