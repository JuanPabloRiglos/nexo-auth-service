# AUTH-001 — Asociación entre Membership y Application

**Estado:** ACORDADO  
**Fecha de decisión:** 2026-10-12  
**Proyecto:** NEXO Auth Service  
**Categoría:** Modelo de identidad y control de acceso

---

## 1. Contexto

NEXO Auth Service es un servicio centralizado de identidad y autenticación que permite a múltiples aplicaciones delegar la gestión de usuarios, credenciales y procesos de autenticación.

Su modelo de identidad contempla las siguientes entidades:

- **User:** representa una cuenta global dentro de NEXO.
- **Tenant:** representa una organización que utiliza NEXO.
- **Membership:** representa la pertenencia de un User a un Tenant.
- **Application:** representa una aplicación registrada dentro de un Tenant.

Un User puede pertenecer a múltiples Tenants mediante diferentes Memberships.

A su vez, cada Tenant puede disponer de múltiples Applications.

Sin embargo, la pertenencia de un usuario a una organización no implica que deba tener acceso a todas las aplicaciones de esa organización.

Por ejemplo, un usuario puede pertenecer a una empresa que dispone de un ERP, un CRM y un sistema de recursos humanos, pero estar habilitado únicamente para utilizar el ERP.

NEXO necesita representar esta habilitación de manera explícita, independiente de la pertenencia organizacional y de los permisos de negocio de cada aplicación.

## 2. Problema

El modelo debe permitir:

- Asociar una Membership con una o varias Applications de su Tenant.
- Permitir que una Application tenga múltiples usuarios habilitados.
- Restringir el inicio de sesión a las aplicaciones con las que el usuario se encuentre asociado.
- Suspender el acceso a una aplicación sin afectar el acceso a otras.
- Mantener el aislamiento entre Tenants.
- Evitar que las relaciones de acceso dependan directamente del correo electrónico o del método de autenticación utilizado.
- Conservar la independencia entre NEXO y las reglas de negocio de las aplicaciones consumidoras.

## 3. Alternativas evaluadas

### Alternativa A — Incorporar Application a Membership

Agregar una referencia a Application directamente en Membership.

**Ventajas:**

- Modelo inicialmente sencillo.
- Menor cantidad de entidades.

**Desventajas:**

- Una Membership quedaría asociada a una única Application.
- Para admitir múltiples aplicaciones sería necesario duplicar Memberships o modificar el modelo.
- Se mezclaría la pertenencia a una organización con la habilitación para utilizar una aplicación.

**Resultado:** DESCARTADA.

### Alternativa B — Relacionar User directamente con Application

Crear una asociación entre User y Application.

**Ventajas:**

- Permite que un usuario esté asociado a múltiples aplicaciones.
- Representa una relación muchos a muchos.

**Desventajas:**

- No utiliza Membership como contexto organizacional de acceso.
- Obliga a resolver por separado la correspondencia entre el Tenant del usuario y el de la Application.
- Dificulta expresar que la suspensión de una Membership afecta a todas sus aplicaciones.

**Resultado:** DESCARTADA.

### Alternativa C — Entidad intermedia entre Membership y Application

Crear una entidad que represente explícitamente la habilitación de una Membership para utilizar una Application.

**Ventajas:**

- Representa correctamente la relación muchos a muchos.
- Conserva la responsabilidad de Membership como relación entre User y Tenant.
- Permite administrar el acceso a cada Application de manera independiente.
- Facilita establecer reglas de integridad y aislamiento multitenant.
- Ofrece un lugar natural para representar el ciclo de vida de cada asociación.

**Desventajas:**

- Introduce una entidad adicional.
- Requiere mecanismos de validación e integridad para impedir asociaciones entre diferentes Tenants.

**Resultado:** SELECCIONADA.

## 4. Decisión

Se acuerda incorporar una entidad intermedia entre Membership y Application.

Su nombre provisional será **ApplicationAccess**.

La relación conceptual queda definida de la siguiente manera:

- Un User puede tener múltiples Memberships.
- Cada Membership pertenece a un único User y un único Tenant.
- Un Tenant puede tener múltiples Applications.
- Cada Application pertenece a un único Tenant.
- Una Membership puede tener múltiples ApplicationAccess.
- Una Application puede tener múltiples ApplicationAccess.
- Cada ApplicationAccess vincula una Membership con una Application.

La entidad ApplicationAccess representará la habilitación de un usuario para acceder a una aplicación específica dentro del contexto de su Tenant.

**ApplicationAccess no representa roles ni permisos de negocio.**

La denominación es provisional y podrá revisarse durante el diseño detallado del modelo de datos, sin modificar la decisión conceptual.

## 5. Reglas e invariantes

### 5.1. Aislamiento multitenant

La Membership y la Application asociadas mediante ApplicationAccess deben pertenecer al mismo Tenant.

No debe permitirse asociar una Membership de una organización con una Application perteneciente a otra.

Esta regla deberá protegerse mediante validaciones del dominio y restricciones de integridad apropiadas.

### 5.2. Pertenencia y acceso son conceptos independientes

Una Membership activa no otorga automáticamente acceso a todas las Applications de su Tenant.

Para completar una autorización de acceso a una aplicación debe existir una asociación válida y habilitada para ese contexto.

### 5.3. Suspensión por aplicación

La suspensión de ApplicationAccess debe impedir nuevas autorizaciones para esa Application sin modificar:

- El estado global de User.
- La pertenencia del usuario al Tenant.
- Sus accesos a otras Applications.

### 5.4. Suspensión por Membership

Cuando una Membership se encuentra suspendida o inhabilitada, el usuario no debe obtener nuevas autorizaciones para ninguna Application de ese Tenant mediante esa Membership.

No es necesario eliminar individualmente todas las asociaciones para producir ese efecto.

### 5.5. Independencia respecto de la autenticación

ApplicationAccess no depende de que el usuario utilice contraseña, Google u otro mecanismo de autenticación.

La identidad autenticada se resuelve primero a un User global.

Posteriormente, NEXO determina si ese User posee una Membership válida y acceso a la Application solicitada.

### 5.6. Independencia de los permisos de negocio

NEXO administra la habilitación para acceder a una Application.

La autorización sobre operaciones específicas dentro de esa aplicación pertenece al sistema consumidor.

## 6. Relación con el registro y el inicio de sesión

Las aplicaciones consumidoras delegarán el registro y la autenticación en NEXO.

Durante esos procesos, NEXO identificará la Application que origina la solicitud y su Tenant correspondiente.

**Registro:**

Cuando una aplicación permita el registro, NEXO deberá establecer las asociaciones correspondientes entre User, Membership y ApplicationAccess.

Si el usuario ya existe globalmente, deberá demostrar que controla esa cuenta antes de que NEXO lo asocie al nuevo contexto.

**Inicio de sesión:**

NEXO deberá comprobar que el usuario autenticado:

- Posee una Membership válida en el Tenant de la Application.
- Se encuentra habilitado para acceder mediante la asociación correspondiente.
- No está sujeto a una suspensión que impida esa autorización.

La autenticación correcta de un User no implica, por sí sola, que pueda ingresar en cualquier Application.

## 7. Consecuencias arquitectónicas

### Consecuencias positivas

- Separación entre identidad global, pertenencia organizacional y acceso a aplicaciones.
- Mayor precisión en el aislamiento multitenant.
- Capacidad de administrar accesos individualmente.
- Independencia entre los métodos de autenticación y las aplicaciones consumidoras.
- Posibilidad de evolucionar los procesos de habilitación y suspensión sin modificar el concepto de Membership.

### Costos y responsabilidades

- Auth Service deberá garantizar la consistencia de las asociaciones.
- Las consultas de autorización deberán considerar Membership y ApplicationAccess.
- Será necesario diseñar mecanismos administrativos para gestionar esas asociaciones.
- La revocación de acceso deberá contemplar las sesiones y autorizaciones previamente emitidas.

## 8. Fuera del alcance de esta decisión

Este ADR no define:

- La estructura física de las tablas.
- Los nombres definitivos de columnas.
- Los tipos de identificadores.
- Los índices y restricciones específicas de PostgreSQL.
- Los estados definitivos del ciclo de vida de ApplicationAccess.
- La estructura de los contratos HTTP.
- Las políticas de invitación o registro público.
- Los roles y permisos internos de las aplicaciones.
- Los mecanismos técnicos de revocación de tokens y sesiones.

Estas cuestiones deberán resolverse en las especificaciones y documentos técnicos correspondientes.

## 9. Aspectos pendientes

- Confirmar el nombre definitivo de ApplicationAccess.
- Diseñar sus atributos y estados.
- Definir el procedimiento de asociación durante el registro.
- Diseñar las operaciones administrativas sobre asociaciones.
- Establecer las restricciones de integridad necesarias.
- Vincular este modelo con las políticas de sesiones y revocación.

## 10. Conclusión

NEXO adopta una entidad intermedia entre Membership y Application para representar la habilitación de acceso a aplicaciones.

Esta decisión permite gestionar la identidad global, la pertenencia a organizaciones y el acceso a aplicaciones como responsabilidades diferenciadas.

La relación se incorpora al modelo conceptual de Auth Service y servirá como base para las futuras especificaciones de registro, autenticación, administración de usuarios y revocación de accesos.

## Navegación del perfil MVP

El perfil técnico propuesto para el primer corte está en [AUTH-009](AUTH-009-mvp-profile.md) y sus requisitos en [AUTH-MVP-001](../specs/active/AUTH-MVP-001-identity-access.md). Estas referencias no cambian la decisión de dominio de este ADR.
