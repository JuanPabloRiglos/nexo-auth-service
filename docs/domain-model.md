# NEXO Auth Service — Modelo conceptual de identidad

**Estado:** PROPUESTO — Consolidación de decisiones acordadas  
**Fecha de actualización:** 2026-10-14  
**Proyecto:** NEXO Auth Service

---

## 1. Propósito

Este documento presenta el modelo conceptual de identidad, autenticación y acceso de NEXO Auth Service.

Reúne las entidades principales y las relaciones definidas en los ADR del servicio.

No constituye todavía el diseño físico de la base de datos PostgreSQL.

## 2. Diagrama de entidades y relaciones

```mermaid
erDiagram
    USER ||--o{ MEMBERSHIP : "pertenece mediante"
    TENANT ||--o{ MEMBERSHIP : "agrupa"

    TENANT ||--o{ APPLICATION : "posee"

    MEMBERSHIP ||--o{ APPLICATION_ACCESS : "tiene"
    APPLICATION ||--o{ APPLICATION_ACCESS : "habilita"

    USER ||--o{ CREDENTIAL : "administra"
    USER ||--o{ EXTERNAL_IDENTITY : "vincula"

    USER ||--o{ SSO_SESSION : "mantiene"
```

Las cardinalidades representan las asociaciones conceptuales previstas.

No determinan la existencia de tablas independientes, columnas, índices, claves foráneas ni restricciones físicas definitivas para todos los elementos.

## 3. Entidades

### User

Representa la cuenta global de una persona dentro de NEXO.

Su identidad es independiente de sus organizaciones, aplicaciones y mecanismos de autenticación.

### Tenant

Representa una organización dentro de NEXO.

Un Tenant puede registrar múltiples Applications y disponer de múltiples Memberships.

### Membership

Representa la pertenencia de un User a un Tenant.

Tiene significado y ciclo de vida propios.

La suspensión de una Membership afecta el acceso organizacional sin requerir la suspensión global del User.

### Application

Representa una aplicación consumidora registrada dentro de un Tenant.

Cada Application pertenece a un único Tenant.

### ApplicationAccess

Representa la habilitación de una Membership para utilizar una Application específica.

La Membership y la Application relacionadas deben pertenecer al mismo Tenant.

El nombre ApplicationAccess continúa siendo provisional.

### Credential

Representa un mecanismo de autenticación administrado por NEXO, como una contraseña local o una passkey.

### ExternalIdentity

Representa una identidad autenticada mediante un proveedor externo, como Google o Microsoft, y vinculada al User global.

### SSO Session

Representa una sesión central de autenticación de NEXO.

Es independiente de las sesiones locales que puedan mantener las aplicaciones consumidoras.

Su representación física permanece pendiente.

---

## 4. Invariantes del dominio

1. Un User existe globalmente en NEXO.
2. Un User puede pertenecer a múltiples Tenants mediante Memberships.
3. Cada Membership pertenece a un único User y a un único Tenant.
4. Cada Application pertenece a un único Tenant.
5. Una Membership no concede automáticamente acceso a todas las Applications de su Tenant.
6. ApplicationAccess relaciona una Membership y una Application del mismo Tenant.
7. Un User puede tener diferentes métodos de autenticación vinculados.
8. La autenticación no equivale a la autorización de acceso a una Application.
9. La sesión SSO central no concede acceso universal.
10. Los permisos de negocio de cada aplicación permanecen fuera de Auth Service.

---

## 5. Ejemplo conceptual

Supongamos el siguiente escenario:

**Usuario:** Juan

**Empresa A:**

- ERP.
- CRM.

**Empresa B:**

- Ecommerce.

Juan tiene una cuenta User global.

También tiene dos Memberships:

- Una para Empresa A.
- Otra para Empresa B.

Dentro de Empresa A podría disponer de acceso al ERP, pero no al CRM.

Dentro de Empresa B podría tener acceso a Ecommerce.

Las habilitaciones particulares se representan mediante ApplicationAccess.

Por lo tanto:

- Suspender su acceso al ERP no afecta automáticamente a Ecommerce.
- Suspender su Membership de Empresa A afecta las aplicaciones de esa empresa.
- Deshabilitar globalmente su User impide nuevas autorizaciones en toda la plataforma.

---

## 6. Flujo general de acceso

Cuando un usuario inicia un proceso de autenticación desde una aplicación:

1. NEXO identifica confiablemente la Application solicitante.
2. Determina el Tenant al que pertenece.
3. Autentica al User o reutiliza una sesión SSO válida cuando corresponda.
4. Comprueba que exista una Membership válida para ese Tenant.
5. Comprueba la habilitación ApplicationAccess correspondiente.
6. Completa la autorización si todas las condiciones necesarias se cumplen.

Los flujos de registro, invitación y creación inicial de relaciones serán especificados por separado.

---

## 7. Conceptos todavía no modelados

El diagrama no incorpora aún:

- Clientes técnicos OAuth/OIDC.
- Autorizaciones persistidas.
- Refresh tokens y familias de tokens.
- Códigos de autorización.
- Verificaciones de correo.
- Recuperación de contraseña.
- Configuraciones de proveedores externos.
- Auditoría.
- Políticas de autenticación por Tenant.
- Eventos de revocación.

Estos conceptos se introducirán cuando sus requisitos y relaciones estén suficientemente definidos.

Su ausencia del diagrama no significa que estén descartados.

---

## 8. Documentos relacionados

- AUTH-001 — Asociación entre Membership y Application.
- AUTH-002 — Modelo de identidades y métodos de autenticación.
- AUTH-003 — Sesión central y SSO.
- AUTH-004 — Integración de aplicaciones consumidoras.
- AUTH-005 — Administración de accesos.
- AUTH-006 — Revocación.
- AUTH-007 — User global y Membership.
- AUTH-008 — Pertenencia de Applications a Tenants.

---

## 9. Próximos pasos de diseño

Los próximos refinamientos del dominio deberán abordar:

- Clientes técnicos de autenticación.
- Registro y vinculación de usuarios.
- Estados y ciclos de vida de las entidades.
- Sesiones y autorizaciones persistidas.
- Revocación de tokens.
- Contratos HTTP y eventos.
- Restricciones físicas de integridad.
- Auditoría y observabilidad.

No se implementará el esquema de persistencia definitivo hasta comprender suficientemente los requisitos involucrados.

## Navegación del perfil MVP

El primer corte técnico propuesto se especifica en [AUTH-MVP-001](specs/active/AUTH-MVP-001-identity-access.md), con el perfil de arquitectura en [architecture-mvp.md](architecture-mvp.md) y el modelo de datos propuesto en [data-model-mvp.md](data-model-mvp.md). El modelo conceptual de este documento permanece vigente como fuente de dominio.
