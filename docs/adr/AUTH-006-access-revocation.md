# AUTH-006 — Revocación de accesos, tokens y propagación de eventos

**Estado:** ACORDADO — Principios arquitectónicos  
**Fecha de decisión:** 2026-10-14  
**Proyecto:** NEXO Auth Service  
**Categoría:** Seguridad, sesiones, tokens, revocación e integración entre servicios

---

## 1. Contexto

NEXO Auth Service es responsable de administrar la identidad de los usuarios, sus pertenencias organizacionales y sus habilitaciones de acceso a las aplicaciones consumidoras.

El modelo conceptual distingue tres niveles de acceso:

- **User:** cuenta global del usuario dentro de NEXO.
- **Membership:** pertenencia del usuario a un Tenant.
- **ApplicationAccess:** habilitación de una Membership para acceder a una Application específica.

De acuerdo con AUTH-005, NEXO permitirá suspender accesos en cualquiera de estos niveles, respetando los permisos administrativos correspondientes.

Sin embargo, una suspensión puede producirse mientras el usuario mantiene sesiones activas y tokens de acceso previamente emitidos.

Esto introduce un problema propio de los sistemas de autenticación distribuidos: modificar el estado de autorización en Auth Service no garantiza que todos los sistemas consumidores dejen inmediatamente de aceptar las autorizaciones emitidas anteriormente.

NEXO necesita definir una estrategia que combine seguridad, escalabilidad, independencia entre microservicios y una experiencia razonable para las aplicaciones consumidoras.

Adicionalmente, la plataforma contempla un microservicio independiente, **NEXO Realtime Service**, que podrá utilizarse para propagar eventos relacionados con cambios de estado y revocaciones de acceso.

La existencia de Realtime Service representa una oportunidad para reducir el tiempo necesario para que una suspensión sea aplicada por los sistemas consumidores.

No obstante, la seguridad del sistema no debe depender exclusivamente de la recepción de eventos en tiempo real.

---

## 2. Problema

NEXO debe resolver las siguientes necesidades:

- Impedir que un usuario suspendido obtenga nuevas autorizaciones dentro del alcance afectado.
- Evitar la renovación de tokens correspondientes a accesos revocados.
- Administrar correctamente los distintos niveles de suspensión.
- Reducir el tiempo durante el cual una autorización revocada puede seguir siendo utilizada.
- Permitir que las aplicaciones consumidoras conozcan los cambios de acceso.
- Facilitar la invalidación de sesiones locales y conexiones en tiempo real.
- Mantener la independencia entre Auth Service y Realtime Service.
- Evitar comprobaciones remotas innecesarias en cada solicitud.
- Mantener el aislamiento entre Tenants y Applications.
- Registrar las operaciones de revocación para auditoría.
- Poder evolucionar los mecanismos de propagación sin modificar el modelo central de identidad.

La solución debe equilibrar consistencia, seguridad, disponibilidad, rendimiento y complejidad operativa.

---

## 3. Conceptos fundamentales

### 3.1. Revocación de acceso

Es la operación mediante la cual NEXO retira una habilitación de acceso previamente concedida.

Puede afectar una Application específica, una Membership o la cuenta global del usuario.

La revocación modifica el estado de autorización que administra Auth Service.

### 3.2. Access Token

Es un token utilizado para acceder a recursos protegidos.

Puede representar una autorización limitada a un determinado usuario, Tenant, recurso y alcance.

Dependiendo del formato y mecanismo elegido, una API consumidora podría validar un access token localmente, sin realizar una consulta a NEXO en cada solicitud.

En ese escenario, un token emitido anteriormente puede continuar siendo criptográficamente válido hasta su expiración, aunque la autorización que originó su emisión haya sido revocada.

### 3.3. Refresh Token

Es una credencial que permite solicitar nuevos tokens bajo las condiciones establecidas por el servidor de autorización.

Los refresh tokens no se utilizan directamente para acceder a los recursos de negocio.

Auth Service conserva la responsabilidad de comprobar su validez y determinar si la autorización subyacente continúa vigente.

### 3.4. Sesión SSO

Representa el estado central de autenticación de un User dentro de NEXO.

La sesión SSO no equivale a las autorizaciones individuales concedidas a las Applications.

Una suspensión limitada a una aplicación no debe eliminar necesariamente la sesión central del usuario.

### 3.5. Sesión local

Es el estado de sesión administrado por una aplicación consumidora.

Por ejemplo, un BFF puede mantener una sesión local asociada a una cookie propia de la aplicación.

Auth Service no controla directamente todas las sesiones locales que puedan existir en los sistemas consumidores.

### 3.6. Evento de revocación

Es una notificación que informa que una autorización, pertenencia o identidad ha sufrido un cambio relevante para el acceso.

Su objetivo es facilitar que los consumidores actualicen rápidamente su estado.

Un evento de revocación no constituye, por sí mismo, la invalidación criptográfica de un token previamente emitido.

---

## 4. Alternativas evaluadas

### Alternativa A — Validación remota obligatoria en cada solicitud

Todas las APIs consumidoras consultan a NEXO para comprobar si el token presentado sigue siendo válido y autorizado.

**Ventajas:**

- Permite consultar el estado vigente de la autorización.
- Reduce la ventana de aceptación de permisos revocados.
- Centraliza la información necesaria para tomar la decisión.

**Desventajas:**

- Introduce dependencia operativa de Auth Service durante las solicitudes.
- Aumenta la latencia.
- Incrementa el volumen de consultas.
- Puede afectar la disponibilidad de los consumidores cuando Auth Service no responde.
- Requiere diseñar mecanismos de tolerancia a fallos y escalabilidad.

**Resultado:** NO SELECCIONADA como requisito universal.

No se descarta la introspección de tokens u otras comprobaciones adicionales para escenarios que requieran garantías más estrictas.

### Alternativa B — Tokens de duración limitada y bloqueo de renovaciones

Auth Service administra las revocaciones e impide emitir o renovar autorizaciones que hayan perdido validez.

Los access tokens ya emitidos pueden continuar siendo aceptados hasta su expiración.

**Ventajas:**

- Reduce la necesidad de consultar continuamente a Auth Service.
- Favorece el rendimiento y la independencia operativa de los consumidores.
- Permite integrar aplicaciones con arquitecturas diferentes.
- Simplifica el funcionamiento cuando la validación local de tokens resulta apropiada.

**Desventajas:**

- Existe una ventana durante la cual un token previamente emitido puede seguir funcionando.
- La duración del token determina el límite temporal de esa ventana, si no interviene otro mecanismo.
- No permite garantizar una desconexión inmediata de todas las aplicaciones.

**Resultado:** SELECCIONADA como garantía mínima de revocación.

### Alternativa C — Propagación de eventos en tiempo real

Cuando se modifica una autorización, Auth Service comunica el cambio a los sistemas interesados mediante eventos.

Los consumidores pueden utilizar la notificación para invalidar sesiones locales, actualizar cachés o desconectar conexiones activas.

**Ventajas:**

- Permite aplicar suspensiones rápidamente.
- Aprovecha las capacidades de NEXO Realtime Service.
- Reduce la necesidad de consultas periódicas.
- Favorece la integración entre servicios independientes.
- Permite que cada consumidor reaccione según su arquitectura.

**Desventajas:**

- Los eventos pueden llegar tarde, duplicarse o perderse, dependiendo del transporte.
- No todos los consumidores estarán permanentemente conectados.
- Requiere definir autenticación, autorización y contratos de eventos.
- No invalida automáticamente los tokens ya emitidos.
- No garantiza por sí sola que una API deje de aceptar un token.

**Resultado:** SELECCIONADA como mecanismo complementario.

### Alternativa D — Estrategia combinada

Utilizar expiración controlada y bloqueo de renovaciones como mecanismo básico, complementados con notificaciones de revocación.

**Ventajas:**

- Combina una garantía mínima independiente de la entrega de eventos con una vía de propagación rápida.
- Evita depender exclusivamente de consultas remotas o de mensajería.
- Permite evolucionar los mecanismos según las necesidades de seguridad.
- Mantiene separados los límites de responsabilidad.

**Desventajas:**

- Requiere diseñar la coordinación entre cambios de estado y notificaciones.
- Los consumidores pueden aplicar la revocación en momentos diferentes.
- La revocación inmediata no está garantizada para todos los tipos de tokens y aplicaciones.

**Resultado:** SELECCIONADA.

---

## 5. Decisión

NEXO adoptará una estrategia de revocación basada en los siguientes principios:

1. **Auth Service será la fuente de verdad del estado de identidad y acceso.**
2. Una suspensión deberá impedir nuevas autorizaciones dentro del alcance afectado.
3. La renovación de tokens deberá comprobar que la autorización correspondiente continúa vigente.
4. Los access tokens previamente emitidos podrán conservar su validez hasta la expiración.
5. Las APIs consumidoras deberán verificar correctamente los tokens que aceptan, incluyendo su expiración, destinatario y demás restricciones aplicables.
6. Realtime Service podrá utilizarse para comunicar cambios de acceso y acelerar las revocaciones.
7. Los eventos no serán la única garantía de seguridad.
8. Las aplicaciones consumidoras serán responsables de invalidar sus sesiones locales y conexiones cuando corresponda.
9. La revocación deberá respetar los alcances de User, Membership y ApplicationAccess.
10. Se contemplarán mecanismos de revocación más estrictos para escenarios que los requieran.

**Se acepta explícitamente que la revocación de un access token previamente emitido no sea necesariamente inmediata.**

Esta decisión permite que los consumidores puedan verificar determinados tokens sin depender de una consulta remota a NEXO en cada operación.

La ventana concreta de vigencia queda pendiente de definición.

---

## 6. Revocación por nivel de acceso

### 6.1. Revocación de ApplicationAccess

Cuando se suspende el acceso de un usuario a una Application:

- Auth Service actualiza el estado de la asociación.
- Se impiden nuevas autorizaciones para esa Application.
- Se bloquea la renovación de las autorizaciones correspondientes.
- Se podrán invalidar las autorizaciones renovables y familias de refresh tokens afectadas.
- Podrá publicarse un evento para informar la suspensión.
- La aplicación consumidora podrá invalidar sus sesiones locales.
- Los access tokens previamente emitidos podrán continuar funcionando hasta expirar si el consumidor no dispone de una comprobación de revocación más inmediata.

La suspensión no debe afectar automáticamente otras Applications del Tenant.

Tampoco debe eliminar la sesión SSO global del usuario.

### 6.2. Revocación de Membership

Cuando se suspende una Membership:

- El usuario pierde la habilitación para acceder a las Applications del Tenant correspondiente.
- Auth Service impide nuevas autorizaciones dentro de esa organización.
- Las renovaciones correspondientes deben rechazarse.
- Se podrán emitir notificaciones para las aplicaciones afectadas.
- Las Memberships de otros Tenants permanecen independientes.

No será necesario eliminar individualmente todas las asociaciones ApplicationAccess para aplicar la suspensión organizacional.

### 6.3. Suspensión global de User

Cuando se deshabilita un User:

- NEXO impide nuevas autenticaciones y autorizaciones para esa cuenta.
- Se bloquea la renovación de autorizaciones asociadas.
- Las sesiones SSO correspondientes deberán invalidarse.
- Se podrán propagar eventos a los consumidores afectados.
- Las aplicaciones deberán aplicar sus propias medidas de invalidación de sesiones y conexiones.

Los access tokens emitidos anteriormente pueden seguir siendo aceptados durante su vigencia técnica si el consumidor utiliza validación local sin comprobación adicional de revocación.

La suspensión global tiene un alcance superior a la suspensión de Membership o ApplicationAccess.

---

## 7. Ciclo de vida de los tokens

### 7.1. Access tokens

Los access tokens tendrán una duración limitada.

Se reconoce que una duración menor reduce la ventana máxima de utilización de un token después de una revocación.

Sin embargo, también puede incrementar la frecuencia de renovaciones.

La duración deberá definirse considerando:

- Sensibilidad de los recursos protegidos.
- Riesgo de exposición de tokens.
- Experiencia de usuario.
- Rendimiento del sistema.
- Frecuencia de renovaciones.
- Requisitos de seguridad de las integraciones.

No se establece todavía un tiempo de vida definitivo.

### 7.2. Refresh tokens

Auth Service deberá administrar la vigencia y revocación de los refresh tokens conforme a la autorización que representan.

No deberá concederse una renovación cuando la autorización subyacente haya perdido validez.

El diseño deberá contemplar:

- Revocación individual.
- Rotación cuando corresponda.
- Detección de reutilización.
- Posible agrupación de tokens por familia o autorización.
- Expiración.
- Protección frente a robo y uso indebido.

Los mecanismos y políticas concretas se definirán posteriormente.

### 7.3. Sesión SSO

La sesión central de NEXO posee un ciclo de vida independiente del de los access tokens.

La expiración de un access token no implica necesariamente la finalización de la sesión SSO.

Del mismo modo, suspender el acceso a una Application no implica automáticamente cerrar la sesión central.

### 7.4. Sesiones locales

Una aplicación consumidora puede mantener su sesión local incluso después de que un access token haya expirado.

Por esta razón, la expiración del token no garantiza por sí sola que desaparezca la sesión local.

La aplicación deberá impedir que esa sesión permita continuar realizando operaciones protegidas cuando la autorización correspondiente ya no sea válida.

Esta distinción debe contemplarse en los contratos de integración y recomendaciones para consumidores.

---

## 8. Integración con NEXO Realtime Service

NEXO contempla utilizar Realtime Service para propagar notificaciones relacionadas con cambios de acceso.

Se establece la siguiente separación de responsabilidades.

### Auth Service

- Administra el estado de identidad y acceso.
- Ejecuta las suspensiones.
- Impide nuevas autorizaciones inválidas.
- Administra la vigencia y renovación de tokens.
- Determina cuándo existe un cambio que debe comunicarse.
- Conserva el registro correspondiente para auditoría.

### Realtime Service

- Recibe o consume eventos autorizados.
- Distribuye notificaciones a los destinatarios correspondientes.
- Gestiona conexiones y suscripciones.
- Respeta el aislamiento entre Tenants.
- Puede desconectar conexiones cuando su autorización deja de ser válida.
- No modifica por cuenta propia la fuente de verdad de identidad y acceso.

### Aplicaciones consumidoras

- Reciben notificaciones mediante integraciones autorizadas.
- Identifican las sesiones locales afectadas.
- Invalidan sesiones cuando corresponda.
- Interrumpen operaciones o conexiones que hayan perdido autorización.
- Continúan verificando los tokens utilizados para acceder a recursos protegidos.

Esta separación evita convertir a Realtime Service en un segundo administrador de identidades o autorizaciones.

---

## 9. Flujo conceptual de revocación

Supongamos que un administrador de `juanApp` decide suspender el acceso de un usuario.

El flujo esperado es:

1. El administrador solicita la suspensión desde `juanApp`.
2. El backend consumidor verifica los permisos de negocio del operador.
3. El backend solicita la operación mediante la API administrativa de NEXO.
4. Auth Service comprueba la identidad del sistema solicitante y el alcance de sus capacidades administrativas.
5. Auth Service suspende el ApplicationAccess correspondiente.
6. El nuevo estado queda registrado como fuente de verdad.
7. Auth Service impide nuevas autorizaciones y renovaciones afectadas.
8. Se podrá generar un evento de revocación.
9. Realtime Service distribuye la notificación cuando corresponda.
10. `juanApp` podrá invalidar la sesión local del usuario y cerrar sus conexiones activas.
11. Si la notificación no llega, los access tokens ya emitidos seguirán sujetos a su expiración y a las verificaciones adicionales que aplique el consumidor.

**La operación de suspensión debe considerarse efectiva en Auth Service una vez confirmado su cambio de estado, sin depender de la entrega del evento.**

No se requerirá que Realtime Service esté disponible para que Auth Service registre una suspensión válida.

---

## 10. Entrega de eventos y consistencia

La actualización de la autorización y la publicación de un evento son operaciones diferentes.

Por ejemplo:

1. Auth Service confirma una suspensión en PostgreSQL.
2. Intenta publicar un evento.
3. El mecanismo de mensajería no se encuentra disponible.

En este escenario, la suspensión debe continuar siendo válida aunque la notificación no se haya entregado.

Esto introduce una cuestión de consistencia entre persistencia y publicación.

### Alternativas futuras

Se evaluarán mecanismos como:

- Publicación directa con manejo de errores.
- Reintentos controlados.
- Persistencia de eventos pendientes.
- Patrón Transactional Outbox.
- Mensajería durable cuando exista una necesidad justificada.

La elección deberá considerar las garantías de entrega requeridas, el volumen de eventos y la complejidad operativa.

### Principio acordado

**La corrección del estado de autorización no dependerá de que un evento haya sido entregado.**

La propagación de eventos mejora la rapidez de aplicación de las revocaciones, pero no sustituye las verificaciones de seguridad necesarias.

Los consumidores deberán tolerar notificaciones duplicadas o tardías mediante operaciones idempotentes cuando corresponda.

---

## 11. Evaluación de Redis

Durante el diseño de NEXO se acordó estudiar Redis como posible componente de infraestructura, especialmente en relación con Realtime Service.

Entre los casos de uso considerados se encuentran:

- Redis Pub/Sub para distribución de notificaciones.
- Redis Streams para escenarios que requieran conservar y procesar eventos.
- Integración con Socket.IO para escalar comunicaciones entre múltiples instancias.
- Mecanismos de coordinación o almacenamiento temporal cuando estén justificados.

Redis Pub/Sub no garantiza la recuperación de mensajes perdidos por consumidores desconectados.

Redis Streams ofrece capacidades de persistencia y procesamiento diferentes, pero tampoco elimina la necesidad de diseñar correctamente confirmaciones, reintentos e idempotencia.

**No se establece en este ADR que Redis sea una dependencia obligatoria para Auth Service.**

La selección de infraestructura de mensajería y escalabilidad corresponde a decisiones posteriores, considerando especialmente los límites entre Auth Service y Realtime Service.

PostgreSQL continuará siendo la fuente de verdad principal del dominio de identidad administrado por Auth Service.

---

## 12. Seguridad y aislamiento multitenant

Los mecanismos de revocación deberán respetar las relaciones organizacionales de NEXO.

### 12.1. Contexto de autorización

Toda revocación deberá asociarse correctamente con el User, Tenant, Membership o ApplicationAccess afectado.

No se deberá confiar únicamente en identificadores arbitrarios proporcionados por un consumidor.

### 12.2. Alcance administrativo

Una aplicación consumidora solamente podrá revocar los accesos comprendidos dentro de sus capacidades administrativas autorizadas.

La revocación global de una cuenta no será una capacidad general de las aplicaciones consumidoras.

### 12.3. Eventos entre Tenants

Realtime Service no deberá distribuir eventos sensibles de un Tenant a aplicaciones pertenecientes a otro sin una autorización explícita y justificada.

Los destinatarios deberán determinarse a partir de información confiable y no solamente de datos proporcionados por el publicador.

### 12.4. Protección del contenido

Los eventos deberán contener únicamente la información necesaria para que los destinatarios ejecuten la acción correspondiente.

No deberán incluir contraseñas, refresh tokens, secretos ni otras credenciales sensibles.

### 12.5. Protección frente a eventos falsificados

Los consumidores deberán poder confiar en el origen autorizado de las notificaciones.

Los mecanismos de autenticación, autorización e integridad del transporte se definirán posteriormente.

### 12.6. Auditoría

Las revocaciones relevantes deberán registrarse para permitir identificar:

- Qué recurso fue afectado.
- Qué alcance tuvo la operación.
- Qué sistema la solicitó.
- Qué operador la originó, cuando su identidad haya sido acreditada.
- Cuándo ocurrió.
- Cuál fue el resultado.
- Qué información de correlación corresponde a los eventos derivados.

No se almacenarán secretos en los registros de auditoría.

---

## 13. Consecuencias arquitectónicas

### Consecuencias positivas

- Auth Service conserva el control del estado de identidad y acceso.
- Las aplicaciones pueden verificar determinados tokens sin consultar constantemente a NEXO.
- Las suspensiones impiden nuevas autorizaciones y renovaciones afectadas.
- Realtime Service permite acelerar la propagación de cambios.
- El sistema no depende exclusivamente de eventos para mantener su seguridad.
- Los microservicios mantienen responsabilidades diferenciadas.
- La arquitectura admite diferentes mecanismos de validación y revocación.
- Se preserva el aislamiento entre Tenants.
- La solución puede evolucionar progresivamente hacia garantías más estrictas.

### Costos y responsabilidades

- Se acepta una ventana de utilización para determinados access tokens revocados.
- Las aplicaciones consumidoras deben validar correctamente los tokens.
- El cierre de sesiones locales requiere cooperación del consumidor.
- Las notificaciones pueden perderse o retrasarse según la infraestructura.
- Se necesitan políticas de expiración y renovación adecuadas.
- Deben diseñarse mecanismos de consistencia entre persistencia y eventos.
- Es necesario contemplar fallos parciales y recuperaciones.
- La observabilidad deberá permitir identificar revocaciones no propagadas.

Estos costos se consideran aceptables para el modelo inicial de NEXO, sujeto a revisión ante requisitos de seguridad más exigentes.

---

## 14. Fuera del alcance de esta decisión

Este ADR no define:

- El formato definitivo de los access tokens.
- La utilización de JWT o tokens opacos.
- El tiempo exacto de expiración.
- La duración y rotación definitiva de refresh tokens.
- El modelo físico de almacenamiento.
- Los contratos HTTP de revocación.
- Los contratos de eventos.
- La tecnología definitiva de mensajería.
- La incorporación obligatoria de Redis.
- El uso de PostgreSQL como almacenamiento de eventos.
- La implementación del patrón Transactional Outbox.
- Los mecanismos de introspección de tokens.
- Las políticas de revocación para recursos especialmente sensibles.
- Los procedimientos concretos de logout coordinado.
- La gestión de cachés de autorización.
- Las métricas y alarmas operativas.

Estas cuestiones deberán resolverse en especificaciones y decisiones técnicas posteriores.

---

## 15. Aspectos pendientes

1. Definir la duración de los access tokens.
2. Diseñar las políticas de emisión, almacenamiento, rotación y revocación de refresh tokens.
3. Determinar la representación del estado de las autorizaciones renovables.
4. Definir el comportamiento detallado de las suspensiones sobre sesiones centrales y locales.
5. Evaluar mecanismos de comprobación de revocación para escenarios de alta sensibilidad.
6. Diseñar los contratos de eventos de revocación.
7. Establecer la identificación y autorización de consumidores de eventos.
8. Evaluar las garantías de entrega necesarias.
9. Diseñar la recuperación ante pérdida de notificaciones.
10. Evaluar Redis Pub/Sub, Streams y alternativas de mensajería.
11. Definir mecanismos para evitar inconsistencias entre PostgreSQL y la publicación de eventos.
12. Establecer requisitos de observabilidad y auditoría.
13. Definir mecanismos de invalidación de conexiones dentro de Realtime Service.
14. Documentar las responsabilidades de las aplicaciones consumidoras ante una revocación.

---

## 16. Relación con otras decisiones

### AUTH-001 — Asociación entre Membership y Application

Define ApplicationAccess como relación explícita de habilitación para acceder a una aplicación.

La revocación podrá actuar sobre esa asociación.

### AUTH-002 — Modelo de identidades y métodos de autenticación

Define la independencia entre User y los mecanismos utilizados para autenticarse.

Una revocación de acceso no implica necesariamente eliminar o modificar las credenciales de autenticación del usuario.

### AUTH-003 — Sesión central de autenticación y SSO

Establece la separación entre sesión central, sesiones locales y autorizaciones de cada aplicación.

Esta distinción es fundamental para determinar el alcance de una revocación.

### AUTH-004 — Integración de aplicaciones consumidoras

Define los diferentes tipos de clientes admitidos por NEXO.

Cada tipo de cliente deberá aplicar los mecanismos de protección y renovación correspondientes.

### AUTH-005 — Administración de identidades y suspensión de accesos

Define las capacidades administrativas y los tres niveles de suspensión: ApplicationAccess, Membership y User.

AUTH-006 establece cómo esas operaciones afectan las autorizaciones, tokens y comunicaciones existentes.

---

## 17. Referencias

- OAuth 2.0 Token Revocation — RFC 7009: https://www.rfc-editor.org/rfc/rfc7009
- OAuth 2.0 Token Introspection — RFC 7662: https://www.rfc-editor.org/rfc/rfc7662
- OAuth 2.0 Security Best Current Practice — RFC 9700: https://www.rfc-editor.org/rfc/rfc9700
- Redis Pub/Sub: https://redis.io/docs/latest/develop/pubsub/
- Redis Streams: https://redis.io/docs/latest/develop/data-types/streams/
- Socket.IO — Delivery Guarantees: https://socket.io/docs/v4/delivery-guarantees/

Estas referencias servirán como base para el diseño técnico. Su utilización no implica adoptar automáticamente todos los mecanismos descritos.

---

## 18. Conclusión

NEXO adopta un modelo de revocación en el cual Auth Service conserva la autoridad sobre el estado de identidad y acceso.

Las suspensiones deberán impedir nuevas autorizaciones y renovaciones dentro de su alcance.

Se acepta que ciertos access tokens emitidos anteriormente puedan permanecer válidos hasta su expiración, evitando establecer una dependencia universal de consultas remotas de autorización.

Realtime Service podrá complementar este mecanismo mediante la propagación de eventos que permitan a las aplicaciones consumidoras aplicar suspensiones con mayor rapidez.

Los eventos no constituirán la fuente de verdad de las autorizaciones ni reemplazarán la validación de tokens.

La arquitectura resultante mantiene la independencia de los microservicios, respeta el aislamiento multitenant y ofrece una base para incorporar mecanismos de revocación más estrictos cuando los requisitos funcionales o de seguridad lo justifiquen.

**La estrategia acordada prioriza una combinación equilibrada de seguridad, rendimiento, disponibilidad y capacidad de evolución, sin introducir dependencias de infraestructura que todavía no hayan sido justificadas.**

## Navegación del perfil MVP

El perfil técnico propuesto para el primer corte está en [AUTH-009](AUTH-009-mvp-profile.md) y sus requisitos en [AUTH-MVP-001](../specs/active/AUTH-MVP-001-identity-access.md). Estas referencias no cambian la decisión de dominio de este ADR.
