# AUTH-008 — Pertenencia de Applications a Tenants

**Estado:** ACORDADO — Modelo conceptual  
**Fecha de formalización:** 2026-10-14  
**Proyecto:** NEXO Auth Service  
**Categoría:** Multitenancy, aplicaciones y modelo de dominio

---

## 1. Contexto

NEXO permite que diferentes organizaciones integren sus aplicaciones con un servicio centralizado de identidad y autenticación.

Cada organización puede utilizar varias aplicaciones, desarrolladas con distintas tecnologías y administradas de manera independiente.

Por ejemplo:

- Empresa A utiliza un ERP y un CRM.
- Empresa B utiliza un ERP y un sistema de comercio electrónico.
- Ambas empresas podrían utilizar el mismo producto de software.

Durante el diseño se evaluó si una Application debía existir globalmente y vincularse con múltiples Tenants, o si cada Tenant debía mantener sus propios registros de aplicaciones.

La decisión debe responder a las necesidades reales de NEXO, priorizando claridad, independencia y aislamiento organizacional.

## 2. Problema

El modelo debe permitir:

- Registrar múltiples aplicaciones para una organización.
- Identificar de forma confiable qué Tenant corresponde a cada aplicación.
- Mantener configuraciones y ciclos de vida independientes.
- Evitar que una aplicación obtenga autorizaciones correspondientes a otra organización.
- Permitir que distintas empresas utilicen el mismo software sin compartir necesariamente su registro de identidad.
- Mantener una estructura que resulte extensible sin introducir relaciones innecesarias.

Es importante distinguir entre el software que implementa una aplicación y su registro dentro de NEXO.

Dos organizaciones pueden ejecutar el mismo producto, pero necesitar configuraciones e identidades de aplicación independientes.

---

## 3. Alternativas evaluadas

### Alternativa A — Application pertenece a un único Tenant

Cada Tenant administra sus propios registros de Applications.

Si dos organizaciones utilizan el mismo producto, cada una tiene una Application registrada independientemente en NEXO.

**Ventajas:**

- Relación organizacional explícita.
- Aislamiento directo de configuraciones.
- Ciclos de vida independientes.
- Modelo sencillo de comprender y administrar.
- No requiere gestionar instalaciones compartidas entre organizaciones.
- Se ajusta a los escenarios previstos para NEXO.

**Desventajas:**

- Un producto utilizado por múltiples organizaciones requerirá múltiples registros.
- Las configuraciones de aplicaciones equivalentes podrían repetirse.
- Un futuro catálogo centralizado de productos requeriría un modelo adicional.

**Resultado:** SELECCIONADA.

### Alternativa B — Application global y asociación con múltiples Tenants

Una misma Application puede encontrarse habilitada para diferentes organizaciones mediante una relación intermedia.

**Ventajas:**

- Permite representar productos SaaS compartidos.
- Centraliza la identidad de un producto utilizado por numerosas organizaciones.
- Facilita ciertos modelos de distribución o catálogo de aplicaciones.

**Desventajas:**

- Introduce una relación adicional que NEXO no necesita actualmente.
- Requiere distinguir entre propiedad, habilitación y configuración por Tenant.
- Aumenta la complejidad de las operaciones administrativas.
- No aporta un beneficio suficiente para los escenarios inicialmente previstos.

**Resultado:** NO SELECCIONADA.

No queda prohibido incorporar en el futuro una entidad que represente productos compartidos, si surge una necesidad concreta.

---

## 4. Decisión

Se establece una relación **Tenant 1:N Application**.

Cada Application pertenece a un único Tenant.

Un Tenant puede tener múltiples Applications.

Conceptualmente:

```mermaid
erDiagram
    TENANT ||--o{ APPLICATION : posee
```

No se incorporará inicialmente una entidad `TenantApplication` para representar aplicaciones compartidas entre diferentes organizaciones.

Si dos empresas utilizan el mismo producto, NEXO mantendrá registros independientes de Application.

Esta decisión se refiere al modelo de registro de aplicaciones, no a la reutilización del código fuente ni a sus despliegues.

---

## 5. Significado de Application

Application representa un sistema consumidor registrado en NEXO dentro del contexto de una organización.

Su responsabilidad conceptual incluye identificar el sistema para el cual se solicitan procesos de autenticación y autorizaciones de acceso.

No representa:

- El repositorio de código fuente de ese software.
- Una instancia concreta de infraestructura.
- La base de datos de negocio.
- Los roles y permisos internos del producto.
- Necesariamente un único cliente técnico de OAuth/OIDC.

Una misma Application podría disponer de diferentes interfaces o componentes técnicos, como una aplicación web y una aplicación móvil.

La representación de esos clientes técnicos se evaluará por separado, conforme a AUTH-004.

---

## 6. Ejemplo conceptual

Supongamos dos empresas:

**Empresa A**

- ERP
- CRM
- Recursos Humanos

**Empresa B**

- ERP
- Ecommerce

Las dos aplicaciones denominadas ERP pueden utilizar el mismo software, pero son registros diferentes.

Esto permite que cada organización administre sus propias configuraciones y relaciones de acceso.

No existe una autorización implícita entre ambas por el hecho de utilizar el mismo producto.

---

## 7. Reglas e invariantes

### 7.1. Pertenencia única

Toda Application debe pertenecer a un único Tenant.

Su contexto organizacional debe poder determinarse de manera confiable desde la configuración registrada en NEXO.

### 7.2. Identificación confiable

El sistema de autenticación no deberá confiar únicamente en un Tenant identificado arbitrariamente por el navegador.

El contexto deberá validarse contra el registro del cliente solicitante y su Application correspondiente.

### 7.3. Aislamiento organizacional

Una Application de Empresa A no podrá modificar ni acceder a los recursos de identidad correspondientes a Empresa B sin una autorización específica, distinta del acceso administrativo ordinario de aplicación.

### 7.4. Ciclo de vida independiente

Cada Application tendrá un ciclo de vida administrativo independiente, dentro de los límites del Tenant al que pertenece.

Deshabilitar una Application deberá impedir nuevas autorizaciones para ella sin modificar innecesariamente otras Applications.

### 7.5. Acceso explícito de usuarios

La existencia de una Application dentro de un Tenant no concede acceso a todas las Memberships de ese Tenant.

La habilitación se determina mediante la asociación definida en AUTH-001.

### 7.6. Permisos de negocio externos

El hecho de que NEXO reconozca una Application no implica que administre sus operaciones de negocio, sus perfiles funcionales o sus permisos internos.

La aplicación consumidora conserva esas responsabilidades.

---

## 8. Relación con autenticación y SSO

Cuando una aplicación inicia un proceso de autenticación:

1. Se identifica el cliente técnico que inicia la operación.
2. NEXO determina la Application correspondiente.
3. Obtiene el Tenant al cual pertenece esa Application.
4. Autentica al User o reutiliza una sesión SSO válida cuando corresponda.
5. Comprueba la Membership y la habilitación del usuario para esa Application.
6. Completa la autorización únicamente si se cumplen las condiciones necesarias.

La sesión global de NEXO no concede acceso automático a otras aplicaciones, aunque pertenezcan al mismo Tenant.

La determinación exacta del contexto y los contratos del protocolo quedan pendientes de diseño.

---

## 9. Consecuencias arquitectónicas

### Consecuencias positivas

- Modelo organizacional explícito.
- Configuración independiente por empresa.
- Aislamiento de aplicaciones.
- Menor complejidad inicial.
- Administración y revocación contextualizadas.
- Independencia de los despliegues y del código fuente de los productos consumidores.

### Costos y riesgos

- Posible repetición de configuraciones para productos utilizados por varias organizaciones.
- Necesidad de mantener correctamente la asociación entre clientes técnicos y Applications.
- Posible evolución futura del modelo si aparecen productos compartidos administrados centralmente.

Estos costos son aceptables para las necesidades actuales de la plataforma.

---

## 10. Aspectos pendientes

- Definir los atributos de Application.
- Diseñar su ciclo de vida y estados.
- Definir cómo se registra y configura una aplicación.
- Determinar los mecanismos de identificación de clientes técnicos.
- Resolver la relación concreta entre Application y los clientes OAuth/OIDC.
- Especificar las reglas de registro público e invitación.
- Diseñar la administración de Applications dentro de un Tenant.
- Establecer los contratos HTTP correspondientes.
- Definir las restricciones de integridad del modelo de persistencia.

---

## 11. Relación con otros ADR

- **AUTH-001:** asociación explícita entre Membership y Application.
- **AUTH-003:** sesiones SSO y autorizaciones por aplicación.
- **AUTH-004:** clientes técnicos e integración mediante protocolos estandarizados.
- **AUTH-005:** administración de accesos y operaciones por alcance.
- **AUTH-007:** User global y Membership por Tenant.

---

## 12. Conclusión

NEXO adopta el modelo en el cual cada Application pertenece a un único Tenant.

Esta decisión responde al objetivo de mantener la independencia de las organizaciones y sus configuraciones, sin incorporar relaciones de distribución de software que todavía no resultan necesarias.

La reutilización de un producto entre organizaciones no requiere que compartan un mismo registro de Application.

El modelo permite evolucionar hacia escenarios más complejos si aparecen requisitos que lo justifiquen, conservando por ahora una estructura explícita y coherente con los principios de multitenancy de NEXO.

## Navegación del perfil MVP

El perfil técnico propuesto para el primer corte está en [AUTH-009](AUTH-009-mvp-profile.md) y sus requisitos en [AUTH-MVP-001](../specs/active/AUTH-MVP-001-identity-access.md). Estas referencias no cambian la decisión de dominio de este ADR.
