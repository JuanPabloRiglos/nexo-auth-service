# AUTH-005 — Administración de identidades y suspensión de accesos

**Estado:** ACORDADO — Modelo conceptual  
**Fecha de decisión:** 2026-10-14  
**Proyecto:** NEXO Auth Service  
**Categoría:** Administración, autorización, multitenancy y seguridad

---

## 1. Contexto

NEXO Auth Service administra las identidades y las relaciones de acceso utilizadas por diferentes aplicaciones consumidoras.

El modelo conceptual distingue:

- **User:** cuenta global de una persona dentro de NEXO.
- **Tenant:** organización registrada en la plataforma.
- **Membership:** pertenencia de un User a un Tenant.
- **Application:** aplicación perteneciente a un Tenant.
- **ApplicationAccess:** asociación que habilita a una Membership para utilizar una Application.

Estas entidades representan diferentes niveles de identidad y acceso.

Una persona puede pertenecer a varias organizaciones y estar habilitada para utilizar diferentes aplicaciones dentro de cada una.

Por lo tanto, suspender su acceso a una aplicación no debe implicar necesariamente suspenderla dentro de toda una organización ni deshabilitar su cuenta global.

Además, las aplicaciones consumidoras necesitan administrar sus usuarios desde sus propias interfaces y procesos operativos.

Por ejemplo, un administrador del ERP de una empresa debe poder suspender el acceso de un empleado al ERP sin ingresar obligatoriamente a un panel administrativo centralizado de NEXO.

Para permitirlo, Auth Service necesita proporcionar capacidades administrativas mediante interfaces seguras, manteniendo separados los permisos propios de NEXO y las reglas de autorización de negocio de los sistemas consumidores.

---

## 2. Problema

NEXO debe resolver las siguientes necesidades:

- Permitir que las aplicaciones consumidoras administren los accesos de sus usuarios.
- Evitar que las aplicaciones necesiten modificar directamente la persistencia de Auth Service.
- Diferenciar la suspensión de una aplicación, una organización y una cuenta global.
- Impedir que una aplicación administre usuarios o accesos fuera de su alcance autorizado.
- Mantener los roles y permisos de negocio dentro de las aplicaciones consumidoras.
- Proporcionar interfaces administrativas reutilizables.
- Contemplar capacidades de administración propias de NEXO.
- Registrar las operaciones administrativas relevantes para auditoría.
- Conservar la integridad de las relaciones entre User, Membership y ApplicationAccess.
- Coordinar las suspensiones con los mecanismos de sesiones, tokens y revocación.

La solución debe ser extensible sin convertir Auth Service en un sistema de administración de permisos de negocio.

---

## 3. Principio fundamental

Se establece la siguiente separación de responsabilidades:

**Las aplicaciones consumidoras determinan quién puede ejecutar operaciones administrativas dentro de su negocio. NEXO determina qué operaciones administrativas permite realizar a cada sistema sobre los recursos de identidad y acceso bajo su control.**

Estas comprobaciones son complementarias.

Una autenticación válida mediante NEXO no demuestra, por sí sola, que un usuario pueda administrar otros usuarios.

Por ejemplo, un administrador de `juanApp` puede haber iniciado sesión correctamente mediante NEXO, pero su capacidad para suspender empleados dentro de `juanApp` depende de los permisos que esa aplicación le haya concedido.

NEXO no necesita conocer el significado de esos permisos de negocio.

Sin embargo, cuando el backend de `juanApp` solicita una suspensión a NEXO, Auth Service debe comprobar que dicho backend tiene autorización para administrar el acceso solicitado.

La confianza en una aplicación consumidora no implica concederle permisos administrativos generales sobre toda la plataforma.

---

## 4. Alternativas evaluadas

### Alternativa A — Administración exclusivamente desde NEXO

Todas las altas, bajas y modificaciones de acceso se realizan desde un panel administrativo centralizado de NEXO.

**Ventajas:**

- Centralización de las operaciones.
- Control directo sobre las interfaces administrativas.
- Menor necesidad de exponer capacidades administrativas a aplicaciones externas.

**Desventajas:**

- Obliga a los operadores a utilizar una herramienta diferente de su sistema habitual.
- Dificulta integrar la gestión de usuarios con los procesos de negocio.
- Reduce la autonomía de las aplicaciones consumidoras.
- Convierte al dashboard de NEXO en un componente necesario para numerosas operaciones cotidianas.

**Resultado:** DESCARTADA como mecanismo exclusivo.

### Alternativa B — Cada aplicación administra sus propios accesos sin intervención de NEXO

Las aplicaciones mantienen sus propias relaciones de acceso y determinan quién puede ingresar después de que NEXO autentique al usuario.

**Ventajas:**

- Autonomía de las aplicaciones.
- Administración integrada con cada sistema.

**Desventajas:**

- Fragmenta la información de habilitación de acceso.
- Contradice el modelo acordado de ApplicationAccess.
- Dificulta disponer de una fuente central de verdad sobre los accesos.
- Complica la coordinación de revocaciones y suspensiones.

**Resultado:** DESCARTADA como modelo principal.

Las aplicaciones conservan la administración de sus permisos de negocio.

### Alternativa C — API administrativa de NEXO con operaciones delegadas y alcance limitado

Auth Service proporciona una API administrativa.

Las aplicaciones consumidoras pueden utilizarla desde sus propios backends para gestionar los accesos comprendidos dentro de sus autorizaciones.

NEXO mantiene el control sobre la validez, integridad y alcance de las operaciones.

**Ventajas:**

- Mantiene a NEXO como fuente de verdad de identidad y acceso.
- Permite gestionar usuarios desde las interfaces de cada aplicación.
- Evita duplicar mecanismos de autenticación y administración de accesos.
- Facilita el aislamiento entre Applications y Tenants.
- Permite incorporar posteriormente herramientas administrativas propias de la plataforma.
- Mantiene separados los permisos de negocio y los permisos administrativos de infraestructura.

**Desventajas:**

- Requiere proteger las interfaces administrativas.
- Necesita distinguir la identidad del sistema solicitante de la del operador.
- Exige establecer límites de autorización explícitos.
- Introduce responsabilidades de auditoría y control sobre operaciones delegadas.
- Un backend consumidor comprometido podría abusar de las capacidades administrativas que tenga concedidas.

**Resultado:** SELECCIONADA.

---

## 5. Decisión

NEXO Auth Service expondrá capacidades administrativas mediante una API segura, independiente conceptualmente de las interfaces utilizadas para login, registro y autenticación.

Las aplicaciones consumidoras podrán integrar estas capacidades en sus propios procesos administrativos.

Se acuerdan los siguientes principios:

1. Auth Service mantiene el control sobre las entidades de identidad y acceso.
2. Las aplicaciones consumidoras no acceden directamente a la base de datos de NEXO.
3. Las operaciones administrativas se solicitan mediante contratos explícitos.
4. Cada sistema consumidor debe estar identificado y autorizado.
5. Las aplicaciones pueden administrar únicamente los accesos comprendidos dentro de sus capacidades concedidas.
6. Los roles y permisos de negocio permanecen bajo responsabilidad de la aplicación consumidora.
7. Las capacidades administrativas propias de NEXO constituyen un dominio de autorización separado.
8. Deben existir diferentes niveles de suspensión según el alcance de la operación.
9. Las operaciones sensibles deben quedar registradas para auditoría.
10. La suspensión no implica automáticamente la eliminación definitiva de los datos del usuario.

Esta decisión no establece todavía los endpoints ni los mecanismos técnicos concretos de autenticación y autorización de la API administrativa.

---

## 6. Niveles de suspensión

Se acuerdan tres niveles de suspensión, correspondientes a entidades ya definidas en el modelo conceptual.

### 6.1. Suspensión de ApplicationAccess

Representa la suspensión del acceso de una Membership a una Application determinada.

**Ejemplo:**

Un usuario pertenece a Empresa A y utiliza ERP y CRM.

Un administrador del ERP decide suspender su acceso.

**Comportamiento esperado:**

- El usuario pierde su habilitación para acceder al ERP.
- Su Membership en Empresa A permanece vigente.
- Su acceso al CRM no se modifica.
- Sus accesos a otras organizaciones tampoco se modifican.
- Su cuenta global de NEXO continúa existiendo.
- Las autorizaciones y renovaciones correspondientes al ERP deberán respetar el nuevo estado.

Esta será la operación habitual de suspensión que podrán solicitar los sistemas consumidores autorizados para administrar sus propios accesos.

### 6.2. Suspensión de Membership

Representa la suspensión de la pertenencia de un usuario a un Tenant.

**Ejemplo:**

Un empleado deja de trabajar en Empresa A.

La organización necesita impedir que utilice cualquiera de sus aplicaciones.

**Comportamiento esperado:**

- La Membership correspondiente queda suspendida.
- El usuario pierde su habilitación para acceder a todas las Applications de ese Tenant.
- Sus Memberships en otros Tenants permanecen independientes.
- No es necesario eliminar cada ApplicationAccess para que la suspensión de Membership tenga efecto.
- El User global no se elimina ni se suspende automáticamente.

La suspensión de Membership tendrá un alcance organizacional.

Por lo tanto, requerirá capacidades administrativas diferentes de las necesarias para suspender un acceso individual a una aplicación.

### 6.3. Suspensión global de User

Representa la deshabilitación de una cuenta global dentro de NEXO.

**Ejemplo:**

NEXO identifica una cuenta comprometida y necesita impedir que continúe autenticándose en la plataforma.

**Comportamiento esperado:**

- El User queda deshabilitado globalmente.
- No puede obtener nuevas autorizaciones para ninguna Application.
- No puede renovar autorizaciones afectadas por la suspensión.
- Sus Memberships y ApplicationAccess no necesitan eliminarse para producir este efecto.
- La información relevante para auditoría debe preservarse según las políticas aplicables.

Esta operación tendrá un alcance transversal sobre la plataforma.

Se reserva para capacidades administrativas y mecanismos de seguridad propios de NEXO.

No se concederá como operación administrativa general a las aplicaciones consumidoras.

---

## 7. Autorización de operaciones administrativas

Los niveles anteriores requieren permisos diferenciados.

| Operación                   | Alcance            | Autorización                                        |
| --------------------------- | ------------------ | --------------------------------------------------- |
| Suspender ApplicationAccess | Una aplicación     | Capacidad administrativa limitada a esa Application |
| Suspender Membership        | Una organización   | Capacidad administrativa específica del Tenant      |
| Suspender User              | Toda la plataforma | Capacidad administrativa global de NEXO             |

Una capacidad administrativa de aplicación no implica automáticamente una capacidad administrativa de tenant.

Del mismo modo, administrar un tenant no debe conceder por sí solo privilegios globales sobre NEXO.

### 7.1. Administración desde aplicaciones consumidoras

Una aplicación podrá solicitar operaciones sobre los accesos que esté autorizada a administrar.

NEXO deberá comprobar como mínimo:

- La identidad del sistema solicitante.
- Que el sistema esté autorizado para realizar la operación.
- Que el recurso solicitado pertenezca a la Application correspondiente.
- Que la operación respete el contexto del Tenant.
- Que no exista una restricción de seguridad que impida ejecutarla.

El identificador de una Application o Tenant incluido en una solicitud no constituye, por sí mismo, una autorización.

### 7.2. Administración de Tenant

Se contempla un nivel de administración organizacional capaz de gestionar Memberships.

Este nivel debe ser independiente de la administración de una Application individual.

Queda pendiente definir cómo se asignan estas capacidades, cómo se acredita la autoridad del operador y a través de qué interfaces se ejecutan.

### 7.3. Administración global

NEXO necesitará capacidades propias de administración y seguridad de plataforma.

Estas podrán utilizarse para operaciones como:

- Consultar información operativa.
- Gestionar organizaciones cuando corresponda.
- Investigar incidentes de seguridad.
- Revisar auditorías.
- Administrar suspensiones globales.
- Consultar métricas de funcionamiento.

La definición de operadores internos, perfiles administrativos y mecanismos de autorización global queda pendiente.

---

## 8. Separación entre el operador y el sistema solicitante

Una operación administrativa puede involucrar dos identidades diferentes:

**Operador:** la persona que solicita la acción desde la aplicación consumidora.

**Sistema solicitante:** el backend que ejecuta la operación contra la API administrativa de NEXO.

Por ejemplo:

1. Un administrador inicia sesión en `juanApp` utilizando NEXO.
2. `juanApp` reconoce al usuario y evalúa sus permisos de negocio.
3. El administrador solicita suspender el acceso de otro usuario.
4. El backend de `juanApp` comprueba que el operador tiene permiso para realizar esa acción.
5. El backend solicita la suspensión a NEXO.
6. NEXO autentica al sistema solicitante.
7. NEXO comprueba que la operación se encuentra dentro del alcance administrativo autorizado para ese sistema.
8. NEXO ejecuta la modificación y registra la operación.

Es importante distinguir ambas responsabilidades.

NEXO no debe confiar en que un operador está autorizado solamente porque haya iniciado sesión previamente.

Tampoco debe aceptar cualquier operación administrativa porque provenga de un backend registrado.

La aplicación evalúa los permisos de negocio; NEXO evalúa el alcance administrativo concedido a ese sistema.

El mecanismo mediante el cual NEXO recibirá y verificará información sobre el operador que originó una acción delegada queda pendiente de diseño.

---

## 9. Relación con el modelo multitenant

Las operaciones administrativas deberán respetar estrictamente las relaciones de pertenencia acordadas.

### 9.1. Aislamiento por Application

Una aplicación solamente podrá gestionar las asociaciones ApplicationAccess para las cuales tenga autorización.

No podrá administrar accesos de otras aplicaciones sin capacidades adicionales explícitas.

### 9.2. Aislamiento por Tenant

Las operaciones sobre Membership deberán limitarse al contexto organizacional autorizado.

Ningún sistema podrá modificar pertenencias de organizaciones ajenas utilizando identificadores proporcionados arbitrariamente.

### 9.3. Protección del User global

Un User puede pertenecer a varias organizaciones.

Ninguna aplicación consumidora deberá poder deshabilitar globalmente a esa persona únicamente porque desea darla de baja de su propio sistema.

Esta regla evita que una operación administrativa local afecte a organizaciones independientes.

### 9.4. Validaciones de integridad

Auth Service deberá garantizar que las modificaciones respeten las relaciones existentes entre User, Tenant, Membership, Application y ApplicationAccess.

La validación deberá realizarse del lado de NEXO y no depender exclusivamente de las comprobaciones del consumidor.

---

## 10. Suspensión, eliminación y conservación de información

Se acuerda distinguir conceptualmente entre:

**Suspensión:** deshabilita temporal o indefinidamente una capacidad de acceso sin eliminar necesariamente su representación.

**Revocación de acceso:** retira una autorización o habilitación previamente concedida.

**Eliminación:** implica un proceso distinto, relacionado con la supresión de información y sus consecuencias sobre las demás entidades.

Una operación cotidiana de baja de usuario en una aplicación no deberá interpretarse automáticamente como una solicitud de eliminación del User global.

Las políticas de eliminación definitiva, anonimización, conservación de auditoría y cumplimiento normativo se definirán posteriormente.

La suspensión de una entidad no debe provocar la eliminación indiscriminada de otras relaciones de identidad.

---

## 11. Relación con sesiones y tokens

La suspensión debe afectar la capacidad del usuario para obtener nuevas autorizaciones dentro del alcance correspondiente.

Sin embargo, pueden existir tokens y sesiones emitidos anteriormente.

Se establecen los siguientes comportamientos conceptuales:

### 11.1. Nuevas autorizaciones

NEXO no debe emitir nuevas autorizaciones que contradigan una suspensión vigente.

### 11.2. Renovación de tokens

Las renovaciones deberán comprobar las condiciones de acceso necesarias.

Cuando una suspensión invalide la autorización correspondiente, NEXO deberá impedir que se utilice un refresh token para recuperar ese acceso.

### 11.3. Access tokens ya emitidos

Se acepta que ciertos access tokens previamente emitidos puedan continuar siendo técnicamente válidos hasta su expiración.

Esta ventana de vigencia deberá limitarse mediante políticas de seguridad adecuadas.

Las APIs consumidoras son responsables de validar correctamente los tokens utilizados para acceder a sus recursos.

### 11.4. Sesiones locales

NEXO no controla directamente todas las sesiones locales creadas por aplicaciones consumidoras.

Por lo tanto, suspender ApplicationAccess no implica necesariamente que la cookie o sesión local desaparezca de manera inmediata.

El sistema consumidor deberá aplicar los mecanismos de cierre o bloqueo que correspondan.

### 11.5. Sesión SSO central

Suspender ApplicationAccess no debe destruir automáticamente la sesión SSO global.

Un usuario puede conservar accesos válidos a otras aplicaciones.

La suspensión de una Membership tampoco debe afectar innecesariamente sus sesiones y autorizaciones de otros Tenants.

La deshabilitación global del User tendrá consecuencias de mayor alcance, cuyos mecanismos concretos deberán diseñarse.

---

## 12. Integración con Realtime Service

NEXO contempla utilizar capacidades de comunicación en tiempo real para propagar eventos relacionados con cambios de acceso.

Por ejemplo, cuando se suspenda un ApplicationAccess:

1. Auth Service registra el cambio de estado.
2. NEXO impide nuevas autorizaciones y renovaciones correspondientes.
3. Un mecanismo de publicación podrá emitir un evento de revocación.
4. Realtime Service podrá distribuir la notificación a los consumidores autorizados.
5. La aplicación consumidora podrá invalidar sesiones locales o desconectar usuarios afectados.

Este mecanismo permitirá acelerar la aplicación de las suspensiones.

Sin embargo, la entrega de un evento no constituye la fuente de verdad de la autorización.

Auth Service conserva esa responsabilidad.

La ausencia de una notificación no debe permitir renovar accesos revocados indefinidamente.

Los contratos de eventos, transporte, garantías de entrega y estrategias de recuperación quedan pendientes.

Estas cuestiones se desarrollarán en AUTH-006 y en la documentación correspondiente a Realtime Service.

---

## 13. API administrativa de NEXO

Auth Service proporcionará interfaces administrativas para operar sobre las entidades bajo su responsabilidad.

Conceptualmente, deberán contemplarse capacidades para:

- Consultar información de identidad dentro de los alcances autorizados.
- Consultar Memberships.
- Consultar asociaciones de acceso a aplicaciones.
- Suspender o restablecer ApplicationAccess.
- Suspender o restablecer Membership, cuando exista autorización organizacional.
- Ejecutar operaciones globales de seguridad y administración, mediante mecanismos privilegiados.

Estas capacidades no implican que todos los clientes administrativos dispongan de los mismos permisos.

Las interfaces deberán documentarse mediante contratos versionados.

### Aspectos todavía no definidos

- Endpoints y métodos HTTP.
- Formato de solicitudes y respuestas.
- Modelo de autenticación de sistemas consumidores.
- Representación de capacidades administrativas.
- Procedimientos de delegación.
- Reglas de autorización para operadores internos.
- Modelo de errores.
- Controles de concurrencia e idempotencia.
- Políticas de limitación de solicitudes.
- Mecanismos de auditoría e identificación del actor.

No se considera necesario fijar estos detalles durante la etapa de diseño conceptual.

---

## 14. Dashboard administrativo de NEXO

Se reconoce la necesidad futura de disponer de capacidades administrativas propias de la plataforma.

Estas capacidades podrán ofrecerse mediante un dashboard específico, orientado principalmente a:

- Gestión operativa.
- Seguridad.
- Auditoría.
- Observabilidad.
- Información sobre usuarios, tenants y aplicaciones.
- Métricas generales.
- Investigación de incidentes.

La existencia de un dashboard no debe constituir un requisito para que las aplicaciones consumidoras realicen sus operaciones administrativas habituales.

Las capacidades de administración deberán implementarse sobre interfaces y reglas de dominio controladas por Auth Service.

No se establece todavía si el dashboard formará parte de una aplicación existente o de un proyecto independiente.

---

## 15. Auditoría y trazabilidad

Las operaciones administrativas sensibles deberán quedar registradas de manera que sea posible reconstruir qué ocurrió.

Se considera necesario contemplar:

- El tipo de operación ejecutada.
- El recurso afectado.
- El alcance organizacional o de aplicación.
- El sistema que solicitó la operación.
- La identidad del operador cuando pueda acreditarse de forma confiable.
- El resultado de la operación.
- El momento en que ocurrió.
- Información de correlación útil para observabilidad.

Los registros de auditoría deberán protegerse contra modificaciones no autorizadas.

También deberá evitarse almacenar secretos, credenciales o información sensible innecesaria en los eventos de auditoría.

La estructura definitiva y las políticas de conservación se diseñarán posteriormente.

---

## 16. Consecuencias arquitectónicas

### Consecuencias positivas

- Gestión centralizada del estado de identidad y acceso.
- Administración cotidiana desde las aplicaciones consumidoras.
- Separación entre permisos de negocio y capacidades administrativas de infraestructura.
- Suspensiones con alcances claramente diferenciados.
- Protección del aislamiento multitenant.
- Independencia entre User global y accesos particulares.
- Interfaces reutilizables para diferentes aplicaciones.
- Posibilidad de incorporar herramientas administrativas propias.
- Base para auditoría y trazabilidad de operaciones sensibles.

### Costos y responsabilidades

- Necesidad de proteger una API administrativa.
- Diseño de autorizaciones por alcance.
- Gestión segura de sistemas consumidores.
- Necesidad de distinguir operadores y sistemas solicitantes.
- Riesgo asociado con credenciales administrativas comprometidas.
- Coordinación con sesiones, tokens y eventos de revocación.
- Mantenimiento de registros de auditoría.
- Definición de políticas de recuperación, restablecimiento y suspensión.

Se consideran responsabilidades justificadas por el objetivo de ofrecer infraestructura centralizada de identidad y acceso.

---

## 17. Fuera del alcance de esta decisión

Este ADR no define:

- La estructura de las tablas.
- Las columnas y estados definitivos.
- Los contratos HTTP.
- El modelo exacto de permisos administrativos.
- La tecnología utilizada para autenticar servicios consumidores.
- Los roles internos de administración de NEXO.
- La implementación del dashboard administrativo.
- Los mecanismos definitivos de entrega de eventos.
- Los tiempos de expiración de los tokens.
- La estrategia de eliminación definitiva de usuarios.
- Las políticas de conservación de datos.
- Los mecanismos concretos de revocación inmediata de sesiones locales.
- Las estructuras de auditoría y observabilidad.

---

## 18. Aspectos pendientes

1. Diseñar las operaciones administrativas y sus contratos HTTP.
2. Definir la autenticación de aplicaciones consumidoras frente a la API administrativa.
3. Diseñar el mecanismo de capacidades administrativas por Application y Tenant.
4. Establecer cómo se acreditará la identidad de los operadores en operaciones delegadas.
5. Definir los estados de suspensión y restablecimiento de las entidades.
6. Diseñar el comportamiento ante solicitudes concurrentes.
7. Establecer las políticas de auditoría.
8. Definir las operaciones reservadas a administradores internos.
9. Diseñar los flujos de eliminación y conservación de información.
10. Especificar la integración con los mecanismos de revocación y eventos.

---

## 19. Relación con otras decisiones

**AUTH-001 — Asociación entre Membership y Application**

Define la entidad intermedia que representa la habilitación para acceder a una aplicación.

**AUTH-002 — Modelo de identidades y métodos de autenticación**

Establece la independencia entre User global y sus mecanismos de autenticación.

**AUTH-003 — Sesión central de autenticación y SSO**

Define la separación entre la sesión central de NEXO y las sesiones locales de las aplicaciones.

**AUTH-004 — Integración de aplicaciones consumidoras**

Establece los principios de integración mediante protocolos abiertos y diferentes tipos de clientes.

**AUTH-006 — Revocación de acceso**

Desarrolla las consecuencias de una suspensión sobre las autorizaciones emitidas y los mecanismos de propagación de revocaciones.

---

## 20. Conclusión

NEXO Auth Service administrará los accesos mediante interfaces seguras que puedan integrarse en los sistemas consumidores.

Las aplicaciones conservarán la responsabilidad sobre sus roles y permisos de negocio.

NEXO será responsable de validar que cada operación administrativa solicitada se encuentre dentro del alcance autorizado.

Se establecen tres niveles diferenciados de suspensión:

- **ApplicationAccess:** afecta únicamente a una aplicación.
- **Membership:** afecta a las aplicaciones de un Tenant.
- **User:** afecta globalmente a la cuenta dentro de NEXO.

Esta separación permite administrar accesos de manera precisa sin comprometer otras aplicaciones u organizaciones.

La decisión mantiene a Auth Service como fuente de verdad de identidad y habilitación de acceso, preservando el aislamiento entre tenants y proporcionando una base extensible para la administración segura de la plataforma.

## Navegación del perfil MVP

El perfil técnico propuesto para el primer corte está en [AUTH-009](AUTH-009-mvp-profile.md) y sus requisitos en [AUTH-MVP-001](../specs/active/AUTH-MVP-001-identity-access.md). Estas referencias no cambian la decisión de dominio de este ADR.
