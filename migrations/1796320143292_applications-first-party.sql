-- Up Migration
-- AUT-28 D1 (AUTH-012 d21): marca las apps de NEXO. El alta silenciosa por SSO vale solo para `first_party`; en una
-- app de otra persona la primera vez se pide la contraseña o el código. Las apps que existen hoy (sin dueño) son de NEXO.
ALTER TABLE applications ADD COLUMN first_party boolean NOT NULL DEFAULT false;
UPDATE applications SET first_party = true WHERE owner_user_id IS NULL;

-- Down Migration
ALTER TABLE applications DROP COLUMN first_party;
