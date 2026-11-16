# AUTH-007 — Modelo de User global y Membership por Tenant

**Estado:** ACORDADO — Modelo conceptual  
**Fecha de formalización:** 2026-10-14  
**Proyecto:** NEXO Auth Service  
**Categoría:** Identidad, multitenancy y modelo de dominio

---

## 1. Contexto

NEXO Auth Service es una plataforma centralizada de identidad y autenticación diseñada para ser utilizada por múltiples aplicaciones y organizaciones independientes.

Uno de sus objetivos principales es permitir que una persona pueda utilizar diferentes aplicaciones sin necesitar cuentas completamente independientes en cada sistema.

El diseño contempla:

- Usuarios que pertenecen a una única organización.
- Usuarios que pertenecen a múltiples organizaciones.
- Aplicaciones diferentes dentro de una misma organización.
- Una infraestructura centralizada de autenticación y Single Sign-On.
- Métodos de autenticación independientes de las aplicaciones consumidoras.

Para cumplir estos requisitos, resulta necesario determinar si los usuarios deben pertenecer directamente a una organización o si deben existir globalmente dentro de NEXO.

Esta decisión afecta al modelo de identidad, el aislamiento multitenant, la gestión de accesos y los procesos de autenticación.

## 2. Problema

El modelo debe permitir que una misma cuenta:

- Sea reconocida de manera consistente por NEXO.
- Pueda pertenecer a diferentes organizaciones.
- Mantenga métodos de autenticación independientes de esas organizaciones.
- Pueda utilizar SSO entre aplicaciones autorizadas.
- Tenga relaciones de acceso diferentes según el Tenant.
- Pueda ser suspendida en una organización sin afectar necesariamente a las demás.
- Conserve un identificador interno estable.

Al mismo tiempo, NEXO debe impedir que la existencia de una identidad global provoque acceso no autorizado o exposición de información entre Tenants.

## 3. Alternativas evaluadas

### Alternativa A — User pertenece directamente a un Tenant

Cada organización mantiene sus propias cuentas de usuario.

Una misma persona que pertenece a diferentes Tenants dispone de diferentes registros User.

**Ventajas:**

- Aislamiento organizacional directo.
- Modelo sencillo para sistemas completamente independientes.
- Gestión local del ciclo de vida de cada usuario.

**Desventajas:**

- Una misma persona puede terminar representada por múltiples cuentas.
- Dificulta ofrecer una identidad central reutilizable.
- Introduce duplicación de credenciales, proveedores y configuraciones de cuenta.
- Complica la reutilización de una autenticación entre organizaciones.
- No se alinea con el objetivo principal de NEXO como proveedor de identidad central.

**Resultado:** DESCARTADA.

### Alternativa B — User global y Membership por Tenant

NEXO mantiene una cuenta User global.

La pertenencia a organizaciones se representa mediante una entidad Membership que vincula User con Tenant.

**Ventajas:**

- Una cuenta global puede pertenecer a múltiples organizaciones.
- Facilita la autenticación centralizada y el SSO.
- Los métodos de autenticación no dependen directamente de una organización.
- Permite administrar independientemente cada pertenencia organizacional.
- Reduce la duplicación conceptual de cuentas.

**Desventajas:**

- Requiere controles estrictos de aislamiento.
- El ciclo de vida global del usuario debe distinguirse del de sus Memberships.
- Los mecanismos de búsqueda y administración deben respetar los límites de privacidad entre organizaciones.
- Deben diseñarse cuidadosamente los procedimientos de vinculación de identidades y recuperación de cuentas.

**Resultado:** SELECCIONADA.

### Alternativa C — Cuenta global y usuario organizacional independiente

Mantener una cuenta central y entidades de usuario específicas para cada Tenant.

**Ventajas:**

- Permite representar perfiles organizacionales altamente diferenciados.
- Separa explícitamente la cuenta central de las representaciones locales.

**Desventajas:**

- Introduce un nivel adicional de identidad.
- Puede superponer responsabilidades con Membership.
- Incrementa la complejidad del dominio sin una necesidad actual que lo justifique.

**Resultado:** NO SELECCIONADA.

Podrá reconsiderarse si aparecen requisitos que no puedan resolverse correctamente mediante Membership.

---

## 4. Decisión

NEXO utilizará un modelo de **User global con Memberships asociadas a Tenants**.

Se establecen las siguientes relaciones conceptuales:

- Un User existe independientemente de un Tenant.
- Un User puede tener múltiples Memberships.
- Cada Membership vincula un único User con un único Tenant.
- Un Tenant puede tener múltiples Memberships.
- Membership constituye una entidad del dominio con responsabilidad y ciclo de vida propios.

Conceptualmente:

```mermaid
erDiagram
    USER ||--o{ MEMBERSHIP : tiene
    TENANT ||--o{ MEMBERSHIP : contiene
```

Esta decisión no implica que un usuario autenticado tenga acceso automático a todos los Tenants a los que pertenece.

La autenticación global y la autorización contextual son responsabilidades diferentes.

---

## 5. Responsabilidades de las entidades

### User

Representa una cuenta global reconocida por NEXO.

Su identidad interna debe permanecer estable independientemente de:

- Los Tenants a los que pertenezca.
- Las Applications que utilice.
- Los métodos de autenticación vinculados.
- Los cambios en sus datos de contacto.

Un User no es una representación directa de los roles de negocio de una aplicación.

### Tenant

Representa una organización dentro del modelo multitenant.

Establece un contexto organizacional para Memberships, Applications y operaciones administrativas.

La existencia de múltiples Tenants no implica que compartan sus datos o autorizaciones.

### Membership

Representa la pertenencia de un User a un Tenant.

No se considera una simple tabla auxiliar carente de significado propio.

Debe poder representar el ciclo de vida de esa pertenencia y permitir operaciones independientes de administración, suspensión y restablecimiento.

Su diseño detallado se realizará posteriormente.

---

## 6. Reglas e invariantes

### 6.1. Independencia de User

La creación, modificación o suspensión de una Membership no debe modificar automáticamente la identidad global del User.

### 6.2. Pertenencia contextual

La autorización para actuar dentro de un Tenant debe estar asociada a una Membership válida.

Una autenticación global no sustituye las comprobaciones de pertenencia organizacional.

### 6.3. Aislamiento entre Tenants

Las operaciones sobre Membership deben limitarse al Tenant correspondiente.

Los consumidores no deben poder utilizar identificadores de otras organizaciones para consultar o modificar relaciones ajenas.

### 6.4. Ciclo de vida independiente

La suspensión de una Membership debe afectar las autorizaciones dentro de su Tenant, sin suspender automáticamente otras Memberships del mismo User.

### 6.5. Independencia de los métodos de autenticación

Las credenciales e identidades externas se vinculan conceptualmente a la cuenta global.

No es necesario crear credenciales independientes por cada Membership.

### 6.6. No duplicación intencional de pertenencias

El modelo deberá impedir relaciones equivalentes duplicadas entre un mismo User y Tenant.

La implementación concreta de esta restricción queda pendiente.

### 6.7. Protección de privacidad

La identidad global no concede a los administradores de una organización acceso irrestricto a la información del User en otras organizaciones.

NEXO deberá definir límites de visibilidad y administración adecuados.

---

## 7. Relación con Application

Cada Tenant puede contener múltiples Applications.

La existencia de una Membership válida no concede automáticamente acceso a todas ellas.

Las habilitaciones individuales se representan mediante la relación acordada en AUTH-001.

Por lo tanto, el modelo distingue:

1. La existencia de una cuenta global.
2. Su pertenencia a una organización.
3. Su habilitación para una aplicación determinada.

Esta separación constituye una regla fundamental del dominio de identidad de NEXO.

---

## 8. Consecuencias arquitectónicas

### Consecuencias positivas

- Identidad global reutilizable.
- Base adecuada para SSO.
- Separación entre identidad y pertenencia organizacional.
- Suspensión contextual por organización.
- Independencia respecto de proveedores de autenticación.
- Compatibilidad con aplicaciones y organizaciones múltiples.

### Costos y riesgos

- Necesidad de controles multitenant en todas las operaciones correspondientes.
- Mayor importancia de los mecanismos de autorización administrativa.
- Riesgos de correlación indebida de información entre organizaciones.
- Necesidad de gestionar adecuadamente el ciclo de vida global de las cuentas.
- Complejidad adicional en la vinculación de identidades y la recuperación de acceso.

Estos costos se consideran justificados por los objetivos de NEXO.

---

## 9. Aspectos pendientes

- Definir los atributos de User.
- Definir los atributos y estados de Membership.
- Diseñar la unicidad y verificación de correos electrónicos.
- Especificar altas, invitaciones y pertenencias organizacionales.
- Determinar cómo se administra un User sin Memberships activas.
- Diseñar la privacidad y visibilidad de perfiles entre Tenants.
- Definir políticas de eliminación, conservación y anonimización.
- Establecer las restricciones de integridad en PostgreSQL.
- Diseñar los contratos administrativos correspondientes.

Ninguno de estos detalles modifica la decisión conceptual adoptada.

---

## 10. Relación con otros ADR

- **AUTH-001:** asociación entre Membership y Application.
- **AUTH-002:** métodos de autenticación vinculados al User global.
- **AUTH-003:** sesiones SSO independientes del contexto de cada aplicación.
- **AUTH-005:** administración y suspensión por niveles.
- **AUTH-006:** revocación de accesos y autorizaciones.

---

## 11. Conclusión

NEXO adopta una cuenta User global y una entidad Membership independiente para representar la pertenencia a cada Tenant.

Esta decisión permite utilizar una infraestructura común de identidad y autenticación sin perder la independencia organizacional.

Membership tendrá significado propio dentro del dominio y permitirá administrar las pertenencias sin afectar innecesariamente al usuario global ni a otras organizaciones.

El modelo deberá complementarse con controles estrictos de aislamiento, privacidad y autorización contextual.

## Navegación del perfil MVP

El perfil técnico propuesto para el primer corte está en [AUTH-009](AUTH-009-mvp-profile.md) y sus requisitos en [AUTH-MVP-001](../specs/active/AUTH-MVP-001-identity-access.md). Estas referencias no cambian la decisión de dominio de este ADR.
