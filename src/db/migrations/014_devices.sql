-- Desktop connectors: owner-enrolled computers that Avraxe operates through an
-- outbound, signed long-poll link (no listening port on the device).
-- Grants are enforced twice: here (what the tenant allows) and on the device
-- (what its local owner allows in the connector's config).

CREATE TABLE device_enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  created_by uuid NOT NULL REFERENCES principals(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  grants text[] NOT NULL,
  code_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  device_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  -- Ed25519 public key (SPKI DER, base64); the private key never leaves the device.
  public_key text NOT NULL UNIQUE,
  fingerprint text NOT NULL,
  platform text NOT NULL CHECK (platform IN ('linux', 'windows', 'darwin')),
  hostname text NOT NULL DEFAULT '',
  grants text[] NOT NULL,
  -- What the device reports it can do (tools found, local grants, display server).
  capabilities jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(capabilities) = 'object'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
  connector_version text NOT NULL DEFAULT '',
  last_seen_at timestamptz,
  enrolled_by uuid NOT NULL REFERENCES principals(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  UNIQUE (tenant_id, id)
);

CREATE TABLE device_commands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  device_id uuid NOT NULL,
  principal_id uuid NOT NULL REFERENCES principals(id),
  action text NOT NULL,
  args jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(args) = 'object'),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'delivered', 'succeeded', 'failed', 'cancelled', 'expired')),
  result jsonb,
  error text,
  timeout_ms int NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 600000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at timestamptz,
  finished_at timestamptz,
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices(tenant_id, id)
);
CREATE INDEX device_commands_pending ON device_commands (device_id, created_at) WHERE status = 'queued';

-- Append-only record of everything done to or by a device.
CREATE TABLE device_audit (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  device_id uuid NOT NULL,
  principal_id uuid,
  command_id uuid,
  event text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices(tenant_id, id)
);
CREATE INDEX device_audit_device ON device_audit (device_id, at DESC);

-- Replay protection: each signed timestamp is accepted once per device. Timestamps are
-- only valid within ±2 minutes, so rows older than that are deleted as new ones arrive.
-- (A strictly increasing rule would reject a device's legitimately concurrent requests.)
CREATE TABLE device_request_nonces (
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ts bigint NOT NULL,
  PRIMARY KEY (device_id, ts)
);
