# AUTH-CAP-001 — Plataforma central de identidad y acceso

**Estado:** PROPUESTA de capacidad. Juan acordó la meta de construir Auth y Realtime como MVP de portfolio. El perfil y los requisitos técnicos de Auth que siguen son propuestas sujetas a revisión.

**Implementación:** no iniciada. **Verificación funcional:** no ejecutada.

## Problema y resultado esperado

Varias aplicaciones necesitan delegar autenticación sin replicar contraseñas ni convertir la membresía a una organización en permiso universal. La capacidad NEXO mantiene una identidad global, distingue autenticación de autorización y entrega a cada aplicación una sesión/autorización de alcance explícito.

El resultado de producto esperado es que una persona pueda autenticarse una vez con NEXO y obtener acceso solo a aplicaciones para las que tiene una relación vigente, mientras cada aplicación conserva sus permisos de negocio.

## Capacidad y actores

- **Usuario final:** acepta invitación, confirma email, inicia/cierra sesión y recupera acceso.
- **Operador de plataforma:** crea Tenant, Application, cliente técnico y administradores.
- **Administrador de Tenant:** invita usuarios y administra Membership/ApplicationAccess dentro de su organización.
- **Aplicación/BFF:** inicia OIDC, recibe resultado de login y mantiene sesión local.
- **Servicio consumidor:** valida el access token que le corresponde y aplica permisos propios.

## Modelo de identidad

La identidad interna estable es `User`. `Credential` almacena autenticadores administrados por NEXO, y `ExternalIdentity` podrá vincular proveedores posteriores. `Tenant` representa organización; `Membership` la pertenencia; `Application` el registro de una app dentro de un Tenant; `ApplicationAccess` la habilitación explícita de una Membership a una Application del mismo Tenant. Authentication ≠ authorization; login exitoso no implica acceso a cualquier Tenant/Application.

## Evolución en cortes

### Corte MVP: AUTH-MVP-001

Invitación privada, email/password, verificación de email, recuperación, sesión central y OIDC Authorization Code + PKCE S256 con primera integración confidential BFF. Administración de plataforma y administración tenant-scoped; expiración corta de access token y rotación/reuse detection de refresh tokens. Email sandbox local.

### Extensiones sujetas a especificación propia

Federación OIDC externa y vinculación segura, passkeys/WebAuthn, MFA, políticas por Tenant, SCIM/provisionamiento, consentimientos avanzados, clientes públicos mobile/SPA, auditoría con retención definida y eventos de revocación para consumidores realtime. Cada extensión requiere requisitos, contrato, amenaza y migración explícitos; no se considera parte del MVP por estar mencionada en ADR.

## Invariantes de capacidad

1. Un User puede tener varias Memberships independientes.
2. Toda Application pertenece a un único Tenant en el perfil actual.
3. ApplicationAccess solo conecta registros del mismo Tenant.
4. Un tenant admin no puede suspender ni modificar User global.
5. Un ID token no autoriza una API.
6. El servicio consumidor conserva sus roles/permisos de negocio.
7. Los cambios de estado se reflejan en nuevas autorizaciones y en el control de refresh; no se promete invalidación instantánea de access tokens ya emitidos.

## Señales de éxito del MVP

- Un usuario invitado completa verificación e inicia sesión en la app autorizada.
- Un usuario autenticado sin Membership/ApplicationAccess vigente no obtiene autorización para esa app.
- Suspender una Membership impide nuevas autorizaciones en su Tenant, sin suspender la identidad global ni otros Tenants.
- La repetición o concurrencia de refresh no crea dos ramas válidas de sesión.
- El cliente demo no almacena tokens de servidor en JavaScript/browser storage.

## Relaciones

- Requisitos ejecutables del corte: [AUTH-MVP-001](AUTH-MVP-001-identity-access.md).
- Integración y datos: [contratos](../../api/mvp-contracts.md), [modelo físico MVP](../../data-model-mvp.md).
- Decisiones conceptuales: [AUTH-001 a AUTH-008](../../adr/) y [modelo conceptual](../../domain-model.md).
- Portfolio completo: [NEXO-MVP-001](../../../../nexo-architecture/docs/specs/active/NEXO-MVP-001-portfolio.md).
