-- Up Migration
-- Organización (AUTH-009): tenants, membresías, aplicaciones y acceso por aplicación.

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  security_version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenants_status_check CHECK (status IN ('active', 'suspended'))
);

-- UNIQUE (tenant_id, id): destino de las FK compuestas de application_accesses (invariante 3).
CREATE TABLE memberships (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  user_id uuid NOT NULL REFERENCES users (id),
  status text NOT NULL DEFAULT 'active',
  security_version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT memberships_status_check CHECK (status IN ('active', 'suspended')),
  CONSTRAINT memberships_tenant_user_key UNIQUE (tenant_id, user_id),
  CONSTRAINT memberships_tenant_id_id_key UNIQUE (tenant_id, id)
);
CREATE INDEX memberships_user_id_idx ON memberships (user_id);

CREATE TABLE applications (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  slug text NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  security_version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT applications_status_check CHECK (status IN ('active', 'suspended')),
  CONSTRAINT applications_tenant_slug_key UNIQUE (tenant_id, slug),
  CONSTRAINT applications_tenant_id_id_key UNIQUE (tenant_id, id)
);

-- Las FK compuestas obligan a que la membresía y la aplicación sean del mismo tenant
-- (invariante 3, FR-12): la base lo rechaza aunque el código se equivoque.
CREATE TABLE application_accesses (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  membership_id uuid NOT NULL,
  application_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active',
  security_version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT application_accesses_status_check CHECK (status IN ('active', 'suspended')),
  CONSTRAINT application_accesses_membership_application_key UNIQUE (membership_id, application_id),
  CONSTRAINT application_accesses_membership_fkey
    FOREIGN KEY (tenant_id, membership_id) REFERENCES memberships (tenant_id, id),
  CONSTRAINT application_accesses_application_fkey
    FOREIGN KEY (tenant_id, application_id) REFERENCES applications (tenant_id, id)
);
CREATE INDEX application_accesses_tenant_application_idx ON application_accesses (tenant_id, application_id);

-- Down Migration
DROP TABLE application_accesses;
DROP TABLE applications;
DROP TABLE memberships;
DROP TABLE tenants;
