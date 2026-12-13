-- Model routing and authorized security assessments. 001-021 are immutable; this is additive.

-- Owner-ordered fallback models, tried only after a technical failure of the primary model
-- (never after a provider refusal). At most three, none equal to the primary.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS model_fallbacks text[] NOT NULL DEFAULT '{}'
  CHECK (cardinality(model_fallbacks) <= 3);

-- Authorized security assessments (src/security/engagements.ts). An engagement is the owner's
-- explicit, time-boxed authorization for one agent to assess a written scope. Nothing here
-- grants a capability by itself: assessment sessions also need the tenant's "kali" profile
-- and egress grant, and their egress is bound to this scope by the sandbox broker.
CREATE TABLE security_engagements (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid NOT NULL REFERENCES tenants(id),
  agent_id                uuid NOT NULL,
  title                   text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- Host patterns; exclusions start with "!". Validated by the application and again by the broker.
  scope                   text[] NOT NULL CHECK (cardinality(scope) BETWEEN 1 AND 32),
  rules_of_engagement     text NOT NULL CHECK (length(rules_of_engagement) BETWEEN 1 AND 4000),
  authorization_reference text NOT NULL CHECK (length(authorization_reference) BETWEEN 1 AND 500),
  authorized_by           uuid NOT NULL,
  starts_at               timestamptz NOT NULL,
  ends_at                 timestamptz NOT NULL,
  status                  text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed', 'revoked')),
  closed_by               uuid,
  closed_at               timestamptz,
  created_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '30 days'),
  CHECK ((status = 'active') = (closed_at IS NULL)),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents (tenant_id, id)
);
CREATE INDEX security_engagements_agent ON security_engagements (tenant_id, agent_id, created_at DESC);

-- Every command run in an engagement session, with a digest of its output.
CREATE TABLE security_activity (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      uuid NOT NULL,
  engagement_id  uuid NOT NULL,
  principal_id   uuid NOT NULL,
  session_id     uuid NOT NULL,
  command        text NOT NULL CHECK (length(command) BETWEEN 1 AND 4000),
  exit_code      integer,
  output_sha256  text NOT NULL CHECK (output_sha256 ~ '^[0-9a-f]{64}$'),
  output_excerpt text NOT NULL CHECK (length(output_excerpt) <= 4000),
  started_at     timestamptz NOT NULL,
  finished_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, engagement_id) REFERENCES security_engagements (tenant_id, id)
);
CREATE INDEX security_activity_engagement ON security_activity (tenant_id, engagement_id, id);

-- A finding is reported by one principal and confirmed or rejected by a different one.
CREATE TABLE security_findings (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL,
  engagement_id         uuid NOT NULL,
  reported_by           uuid NOT NULL,
  title                 text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  severity              text NOT NULL CHECK (severity IN ('info', 'low', 'medium', 'high', 'critical')),
  target                text NOT NULL CHECK (length(target) BETWEEN 1 AND 300),
  description           text NOT NULL CHECK (length(description) BETWEEN 1 AND 8000),
  evidence              text NOT NULL CHECK (length(evidence) BETWEEN 1 AND 20000),
  activity_ids          bigint[] NOT NULL DEFAULT '{}',
  status                text NOT NULL DEFAULT 'reported' CHECK (status IN ('reported', 'confirmed', 'rejected')),
  verified_by           uuid,
  verification_evidence text CHECK (length(verification_evidence) BETWEEN 1 AND 20000),
  verified_at           timestamptz,
  memory_id             uuid,
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status = 'reported') = (verified_by IS NULL)),
  CHECK (verified_by IS NULL OR verified_by <> reported_by),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, engagement_id) REFERENCES security_engagements (tenant_id, id)
);
CREATE INDEX security_findings_engagement ON security_findings (tenant_id, engagement_id, created_at);
