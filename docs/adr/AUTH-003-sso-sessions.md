# AUTH-003 — Sesión central de autenticación y Single Sign-On

**Estado:** ACORDADO — Modelo conceptual  
**Fecha de decisión:** 2026-10-14  
**Proyecto:** NEXO Auth Service  
**Categoría:** Autenticación, sesiones, SSO y seguridad

---

## 1. Contexto

NEXO Auth Service es un servicio centralizado de identidad y autenticación diseñado para integrarse con aplicaciones independientes.

Una de sus capacidades fundamentales es proporcionar **Single Sign-On (SSO)**, permitiendo que un usuario autenticado pueda acceder a diferentes aplicaciones sin introducir repetidamente sus credenciales.

Las aplicaciones consumidoras pueden pertenecer a distintos Tenants, utilizar dominios diferentes y disponer de arquitecturas internas propias.

Por ejemplo:

- `juanapp.com`
- `empresaapp.com`
- `sistema-interno.com`

Todas podrían utilizar NEXO como proveedor de identidad.

Sin embargo, no deben necesitar compartir sus cookies, sesiones internas, bases de datos ni mecanismos de almacenamiento para aprovechar una autenticación centralizada.

NEXO necesita administrar la autenticación global del usuario y permitir que cada aplicación establezca su propio contexto de acceso de manera independiente.

Este requisito debe cumplirse sin comprometer el aislamiento entre Tenants y Applications.

## 2. Problema

El sistema debe permitir:

- Autenticar centralizadamente a los usuarios.
- Recordar una autenticación válida entre diferentes solicitudes y aplicaciones.
- Ofrecer SSO entre aplicaciones de distintos dominios.
- Evitar que las aplicaciones consumidoras compartan directamente credenciales o cookies.
- Mantener separadas las sesiones de NEXO y las sesiones locales de los sistemas consumidores.
- Verificar el acceso a cada Application independientemente de la existencia de una sesión SSO.
- Admitir distintos mecanismos de autenticación.
- Permitir que las aplicaciones administren sus propias sesiones.
- Soportar aplicaciones web, SPA y clientes móviles.
- Contemplar expiración, cierre de sesión y revocación.
- Mantener a Auth Service independiente de la arquitectura interna de las aplicaciones consumidoras.

La solución debe evitar que una sesión de autenticación global implique automáticamente acceso a todas las aplicaciones registradas en NEXO.

---

## 3. Conceptos fundamentales

### 3.1. Sesión central de NEXO

Representa el estado de autenticación de un User dentro de NEXO.

Su responsabilidad es permitir que Auth Service reconozca que un usuario ya demostró su identidad mediante un mecanismo válido.

La sesión central puede reutilizarse durante nuevos procesos de autorización, siempre que continúe vigente y las políticas de seguridad lo permitan.

Una sesión central no representa, por sí misma, un permiso para acceder a todas las Applications.

**La sesión SSO responde a la pregunta: ¿NEXO reconoce una autenticación vigente de este usuario?**

### 3.2. Sesión local de una aplicación

Representa el estado de autenticación o sesión que mantiene una aplicación consumidora.

Por ejemplo, una aplicación web que dispone de un Backend for Frontend (BFF) puede crear su propia sesión después de completar correctamente el proceso de autenticación mediante NEXO.

La aplicación conserva el control de su sesión local, incluyendo su duración, almacenamiento y mecanismos internos.

La sesión local es independiente de la sesión central de NEXO.

No todas las aplicaciones necesitan utilizar sesiones locales basadas en cookies. Su implementación depende del tipo de cliente y de su arquitectura.

### 3.3. Autenticación y autorización de acceso

Se distinguen dos operaciones:

**Autenticación:** comprobar la identidad del User.

**Autorización de acceso a una Application:** comprobar que ese User tiene una Membership válida y está habilitado para utilizar la aplicación solicitada.

La existencia de una sesión SSO válida puede evitar una nueva autenticación interactiva, pero no elimina las comprobaciones de acceso correspondientes.

### 3.4. Tokens

Los tokens cumplen responsabilidades diferentes de las sesiones.

En los protocolos considerados para NEXO:

- **ID Token:** comunica información verificable sobre una autenticación al cliente correspondiente.
- **Access Token:** representa una autorización para acceder a recursos protegidos.
- **Refresh Token:** permite solicitar nuevos tokens cuando corresponde, sin repetir necesariamente la autenticación interactiva.

Los tokens emitidos para una aplicación no deben utilizarse indiscriminadamente en otras.

La sesión SSO central y los tokens tienen ciclos de vida diferentes.

La estructura, almacenamiento y políticas de emisión de tokens no forman parte de esta decisión.

---

## 4. Alternativas evaluadas

### Alternativa A — Autenticación independiente por aplicación

Cada aplicación solicita las credenciales del usuario y mantiene su propio estado de autenticación.

**Ventajas:**

- Independencia operativa de cada aplicación.
- Implementación relativamente directa para sistemas aislados.

**Desventajas:**

- Duplicación de funcionalidades de autenticación.
- El usuario debe autenticarse repetidamente.
- Mayor superficie de riesgo por manejo distribuido de credenciales.
- No proporciona SSO centralizado.
- Contradice uno de los objetivos principales de NEXO.

**Resultado:** DESCARTADA.

### Alternativa B — Compartir cookies entre aplicaciones

Intentar que diferentes aplicaciones utilicen directamente una misma cookie de autenticación.

**Ventajas:**

- Puede simplificar ciertos escenarios restringidos a dominios relacionados y controlados conjuntamente.

**Desventajas:**

- No permite compartir cookies arbitrariamente entre dominios independientes.
- Introduce acoplamiento entre aplicaciones.
- Amplía innecesariamente el alcance de las credenciales de sesión.
- Complica el aislamiento y los límites de seguridad.
- No constituye una solución general para todos los clientes que NEXO pretende soportar.

**Resultado:** DESCARTADA como mecanismo general de SSO.

### Alternativa C — Sesión central independiente y autorizaciones por aplicación

NEXO mantiene una sesión central de autenticación.

Las aplicaciones consumidoras inician sus propios procesos de autorización mediante redirecciones u otros mecanismos compatibles con su tipo de cliente.

Cuando el usuario llega nuevamente a NEXO, el servicio puede reconocer su sesión central y completar una nueva autorización sin exigir credenciales nuevamente, siempre que corresponda.

**Ventajas:**

- Permite SSO entre dominios diferentes.
- Centraliza la autenticación.
- No requiere compartir cookies entre aplicaciones.
- Mantiene independientes las sesiones y autorizaciones.
- Favorece la integración mediante protocolos estandarizados.
- Es compatible con diferentes tipos de clientes.
- Respeta el aislamiento entre Tenants y Applications.

**Desventajas:**

- Requiere administrar una sesión central de autenticación.
- Exige diseñar correctamente redirecciones, sesiones y políticas de seguridad.
- Introduce diferentes ciclos de vida de sesiones y tokens.
- Requiere definir estrategias de cierre de sesión y revocación.

**Resultado:** SELECCIONADA.

---

## 5. Decisión

NEXO implementará conceptualmente un sistema de **sesión central de autenticación independiente de las sesiones de las aplicaciones consumidoras**.

Esta sesión permitirá ofrecer SSO entre aplicaciones autorizadas.

Se establecen los siguientes principios:

1. Auth Service será responsable del estado de autenticación central.
2. Las aplicaciones consumidoras no tendrán acceso directo a la sesión central de NEXO.
3. Cada aplicación podrá administrar su propia sesión local.
4. NEXO podrá reutilizar una sesión central vigente para completar nuevas autorizaciones.
5. Cada autorización deberá considerar el Tenant y la Application correspondientes.
6. La existencia de una sesión central no concederá automáticamente acceso a otras aplicaciones.
7. Las aplicaciones no compartirán obligatoriamente cookies, tokens o sesiones entre sí.
8. La autenticación central deberá funcionar con distintos tipos de aplicaciones consumidoras.

Esta decisión define el comportamiento esperado, no su implementación definitiva.

---

## 6. Funcionamiento conceptual del SSO

Supongamos que un usuario tiene acceso a dos aplicaciones que utilizan NEXO:

- `juanApp`
- `empresaApp`

El usuario accede inicialmente a `juanApp`.

### Primera autenticación

1. El usuario selecciona iniciar sesión.
2. `juanApp` inicia un proceso de autenticación con NEXO.
3. NEXO identifica la Application y el Tenant asociados a la solicitud.
4. El usuario demuestra su identidad mediante alguno de los mecanismos admitidos.
5. NEXO establece una sesión central de autenticación.
6. NEXO comprueba que el usuario está habilitado para acceder a `juanApp`.
7. Se completa el proceso seguro de autorización.
8. `juanApp` establece su estado de autenticación local según su arquitectura.

### Acceso posterior a otra aplicación

Tiempo después, el mismo usuario ingresa a `empresaApp`.

1. `empresaApp` inicia un nuevo proceso de autenticación con NEXO.
2. El navegador vuelve a visitar el dominio público de autenticación de NEXO.
3. NEXO reconoce la sesión central existente.
4. Si la sesión es válida, puede evitar solicitar nuevamente las credenciales.
5. NEXO identifica el contexto de `empresaApp` y su Tenant.
6. Comprueba que el usuario tenga acceso a esa Application.
7. Si corresponde, completa una nueva autorización específica para `empresaApp`.
8. La aplicación establece su propio estado de autenticación.

El usuario aprovecha una autenticación previa sin compartir una misma sesión local entre las dos aplicaciones.

Si no tiene acceso a `empresaApp`, la existencia de una sesión SSO válida no debe permitirle ingresar.

---

## 7. Cookies y aislamiento entre dominios

Para los escenarios de autenticación web mediante navegador, NEXO utilizará conceptualmente una cookie de sesión central asociada a su propio dominio público de autenticación.

Por ejemplo:

- Dominio NEXO: `auth.nexo.example`
- Aplicación consumidora: `juanapp.example`
- Otra aplicación: `empresaapp.example`

Los dominios son ilustrativos.

La cookie de NEXO no será compartida directamente con las aplicaciones consumidoras.

Cuando el navegador sea redirigido a NEXO, podrá enviar la cookie correspondiente al dominio de autenticación, permitiendo reconocer una sesión vigente.

Cuando el navegador interactúe con una aplicación consumidora, utilizará los mecanismos de sesión propios de esa aplicación.

### Propiedades de seguridad

Las cookies de autenticación deberán diseñarse considerando mecanismos como:

- `HttpOnly`, para impedir el acceso mediante JavaScript del navegador.
- `Secure`, para restringir su transmisión a conexiones HTTPS.
- `SameSite`, con una política compatible con los flujos legítimos de autenticación y la protección contra CSRF.
- Restricciones adecuadas de dominio y ruta.
- Expiración y renovación controladas.
- Identificadores de sesión impredecibles.
- Protección contra fijación y secuestro de sesiones.

La configuración exacta se determinará durante el diseño técnico.

La independencia entre Auth Portal y Auth Service no implica que deban exponerse obligatoriamente mediante diferentes dominios públicos.

La responsabilidad sobre la emisión de cookies, la gestión de sesiones y la interacción entre ambos componentes deberá definirse sin comprometer sus límites arquitectónicos.

---

## 8. Relación con Auth Portal

Auth Portal proporciona las interfaces utilizadas durante los procesos interactivos de identidad.

Auth Service conserva la responsabilidad sobre la autenticación, las reglas del dominio y la validez de las sesiones centrales.

Conceptualmente:

- **Auth Portal:** presenta las interfaces de login, registro y otras interacciones.
- **Auth Service:** comprueba identidades, administra el estado de autenticación y controla las autorizaciones correspondientes.

La forma concreta en que ambos componentes intercambien información y gestionen las cookies queda pendiente de diseño.

Esta separación deberá preservar la independencia de los proyectos y evitar que la lógica de autenticación quede duplicada en el portal.

---

## 9. Integración con aplicaciones consumidoras

NEXO no exigirá que todas las aplicaciones tengan una misma arquitectura interna.

Se contemplan los siguientes escenarios.

### 9.1. Aplicaciones web con BFF

Una aplicación web puede utilizar un BFF para administrar su sesión local.

Después de completar el proceso de autenticación con NEXO:

- El BFF obtiene el resultado de la autorización.
- Administra los tokens que correspondan del lado del servidor.
- Establece una sesión local.
- El navegador utiliza una cookie propia de la aplicación.

Este será el patrón de referencia recomendado para aplicaciones web con backend cuando resulte apropiado.

### 9.2. Single Page Applications (SPA)

Una SPA sin BFF podrá autenticarse mediante un flujo compatible con clientes públicos.

Se contempla utilizar Authorization Code con PKCE, evitando almacenar secretos de cliente que no pueden protegerse dentro del navegador.

Las estrategias específicas de administración de tokens deberán considerar los riesgos del entorno JavaScript.

### 9.3. Aplicaciones móviles

Las aplicaciones móviles podrán utilizar mecanismos de autenticación basados en el navegador del sistema operativo y flujos apropiados para clientes nativos.

Cuando corresponda, podrán aprovechar sesiones existentes del navegador utilizado para la autenticación.

El almacenamiento local de tokens deberá utilizar mecanismos seguros del sistema operativo.

### Principio común

NEXO ofrecerá un servicio centralizado de identidad y autenticación independiente del tipo de cliente.

Los requisitos específicos de integración y seguridad se documentarán por separado.

---

## 10. Reglas e invariantes de seguridad

### 10.1. La sesión SSO no equivale a acceso universal

Un User autenticado no obtiene automáticamente acceso a todas las Applications registradas.

Cada nuevo proceso de autorización deberá comprobar las relaciones y condiciones de acceso correspondientes.

### 10.2. Aislamiento multitenant

El contexto de autorización debe identificar de manera confiable la aplicación solicitante y su Tenant.

No se deberá confiar únicamente en identificadores arbitrarios proporcionados por el navegador para establecer ese contexto.

Las solicitudes deberán validarse contra la configuración registrada de las aplicaciones y los clientes autorizados.

### 10.3. Independencia de tokens

Los tokens emitidos para una aplicación o recurso no deben considerarse válidos automáticamente para otros.

Su utilización deberá respetar el contexto, destinatario y alcance correspondientes.

### 10.4. Autenticación reciente

Una sesión SSO vigente no implica que toda operación pueda completarse sin volver a autenticar al usuario.

NEXO deberá permitir aplicar requisitos adicionales de autenticación cuando la operación o la política de seguridad lo justifiquen.

### 10.5. Suspensión de accesos

La suspensión de ApplicationAccess impedirá nuevas autorizaciones para esa aplicación, conforme a las reglas de revocación definidas por NEXO.

No deberá eliminar automáticamente la sesión central del usuario si conserva acceso válido a otras aplicaciones.

La suspensión de Membership afectará las autorizaciones correspondientes a ese Tenant.

La deshabilitación global del User tendrá un alcance mayor.

Los efectos sobre sesiones y tokens ya emitidos se abordarán en la decisión de revocación.

### 10.6. Separación de responsabilidades

Las aplicaciones consumidoras son responsables de aplicar sus propias reglas de negocio y de proteger sus sesiones locales.

NEXO es responsable de autenticar al usuario y controlar las autorizaciones que emite dentro de su dominio de responsabilidad.

---

## 11. Cierre de sesión y revocación

Se reconoce que existen diferentes operaciones relacionadas con el cierre de sesión.

### 11.1. Logout local

El usuario cierra sesión únicamente en una aplicación consumidora.

La aplicación invalida su sesión local.

La sesión central de NEXO puede permanecer vigente, según la política correspondiente.

### 11.2. Logout central

El usuario finaliza su sesión central de NEXO.

Esto debe impedir que esa sesión vuelva a utilizarse para completar nuevas autorizaciones SSO.

No implica necesariamente que todas las sesiones locales existentes en otras aplicaciones desaparezcan automáticamente.

### 11.3. Logout coordinado

Se contempla evaluar mecanismos mediante los cuales NEXO pueda comunicar la finalización de una sesión o la revocación de acceso a las aplicaciones afectadas.

Estos mecanismos podrán involucrar notificaciones o protocolos estandarizados.

La estrategia definitiva no se establece en este ADR.

### 11.4. Revocación de acceso

La suspensión de un acceso deberá impedir nuevas autorizaciones y renovaciones correspondientes.

Los access tokens previamente emitidos podrán conservar validez hasta su expiración, según la política acordada.

La propagación de eventos podrá utilizarse para acelerar la invalidación de sesiones y conexiones de los sistemas consumidores.

Esta política se documenta específicamente en AUTH-006.

---

## 12. Consecuencias arquitectónicas

### Consecuencias positivas

- Autenticación centralizada reutilizable.
- Experiencia SSO entre aplicaciones independientes.
- Separación entre sesiones globales y locales.
- Compatibilidad con aplicaciones de diferentes dominios.
- Independencia de la lógica de negocio de los sistemas consumidores.
- Capacidad de incorporar diferentes tipos de clientes.
- Mejor aislamiento de credenciales y contextos de autorización.
- Posibilidad de evolucionar políticas de seguridad sin rediseñar las aplicaciones consumidoras.

### Costos y responsabilidades

- Necesidad de administrar el ciclo de vida de sesiones centrales.
- Diseño seguro de cookies y redirecciones.
- Coordinación entre Auth Service y Auth Portal.
- Diferenciación clara entre sesiones, autorizaciones y tokens.
- Definición de políticas de expiración y renovación.
- Diseño de mecanismos de logout y revocación.
- Gestión adecuada de indisponibilidades del proveedor central.
- Necesidad de registrar y auditar operaciones sensibles.

NEXO deberá considerar la disponibilidad de Auth Service como un aspecto importante de la infraestructura compartida.

---

## 13. Fuera del alcance de esta decisión

Este ADR no define:

- La estructura física de las sesiones.
- El mecanismo definitivo de persistencia.
- La utilización de PostgreSQL, Redis u otro almacenamiento para sesiones.
- La duración de las sesiones centrales.
- La duración de las sesiones locales.
- El formato definitivo de access tokens.
- La elección entre JWT y tokens opacos.
- Los tiempos de expiración de tokens.
- Las políticas de rotación de refresh tokens.
- Los contratos HTTP.
- Los mecanismos concretos de logout federado.
- La implementación de autenticación multifactor.
- La infraestructura de despliegue y balanceo.
- La configuración definitiva de cookies.
- Los detalles internos de los protocolos de autenticación.

Estas cuestiones deberán resolverse mediante especificaciones y decisiones técnicas posteriores.

---

## 14. Aspectos pendientes

1. Definir las políticas de creación, expiración y renovación de sesiones centrales.
2. Diseñar el almacenamiento del estado de sesión.
3. Establecer la relación entre sesiones centrales, autorizaciones y tokens emitidos.
4. Diseñar el comportamiento de logout local y global.
5. Evaluar mecanismos de logout coordinado.
6. Definir las responsabilidades técnicas del Auth Portal y su interacción con Auth Service.
7. Establecer la configuración segura de cookies.
8. Definir las políticas de autenticación reciente.
9. Diseñar auditoría, observabilidad y administración de sesiones.
10. Formalizar los protocolos y mecanismos de integración de los distintos clientes.

---

## 15. Relación con otras decisiones

**AUTH-001 — Asociación entre Membership y Application**

Define cómo se determina si un usuario está habilitado para acceder a una aplicación dentro de un Tenant.

**AUTH-002 — Modelo de identidades y métodos de autenticación**

Define cómo un User puede demostrar su identidad mediante credenciales locales o proveedores externos.

**AUTH-004 — Integración de aplicaciones consumidoras**

Aborda la compatibilidad con aplicaciones web con BFF, SPA y clientes móviles.

**AUTH-006 — Revocación de acceso**

Establece los principios de revocación, expiración de autorizaciones y propagación de eventos.

---

## 16. Conclusión

NEXO adopta una arquitectura de autenticación centralizada basada conceptualmente en una sesión SSO independiente de las sesiones de las aplicaciones consumidoras.

Esta separación permite reutilizar autenticaciones válidas entre aplicaciones de distintos dominios sin compartir directamente cookies, credenciales o sesiones locales.

La sesión SSO demuestra que NEXO reconoce una autenticación vigente, pero no constituye una autorización universal.

Cada aplicación deberá obtener sus autorizaciones correspondientes y respetar las restricciones asociadas con su Tenant, sus usuarios y sus condiciones de acceso.

La decisión proporciona una base para desarrollar un servicio de identidad reutilizable, seguro y compatible con distintas arquitecturas de aplicaciones, manteniendo pendientes los mecanismos concretos de implementación.

## Navegación del perfil MVP

El perfil técnico propuesto para el primer corte está en [AUTH-009](AUTH-009-mvp-profile.md) y sus requisitos en [AUTH-MVP-001](../specs/active/AUTH-MVP-001-identity-access.md). Estas referencias no cambian la decisión de dominio de este ADR.
