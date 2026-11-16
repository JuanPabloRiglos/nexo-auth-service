# AUTH-004 — Integración de aplicaciones consumidoras y protocolos de autenticación

**Estado:** ACORDADO — Lineamientos arquitectónicos  
**Fecha de decisión:** 2026-10-14  
**Proyecto:** NEXO Auth Service  
**Categoría:** Integración, autenticación, protocolos y seguridad

---

## 1. Contexto

NEXO Auth Service es un servicio centralizado de identidad y autenticación diseñado para ser utilizado por aplicaciones independientes.

Uno de los principios fundamentales de NEXO es que los sistemas consumidores no deben necesitar adoptar una tecnología, framework o arquitectura interna específica para integrar sus capacidades.

Las aplicaciones que utilicen NEXO podrán presentar diferentes características:

- Aplicaciones web con backend propio.
- Aplicaciones web con Backend for Frontend (BFF).
- Single Page Applications (SPA).
- Aplicaciones móviles nativas o multiplataforma.
- Otros tipos de clientes que se incorporen posteriormente.

Estas aplicaciones podrán estar desarrolladas con tecnologías diferentes, pertenecer a distintas organizaciones y mantener ciclos de vida independientes.

NEXO debe proporcionar mecanismos de autenticación e integración compatibles con estos escenarios, manteniendo un nivel de seguridad adecuado para cada tipo de cliente.

La plataforma también deberá permitir que una aplicación delegue sus procesos de autenticación sin compartir directamente sus credenciales, sesiones o mecanismos internos con otros sistemas.

Para cumplir estos objetivos, se considera necesario adoptar protocolos abiertos y estandarizados en lugar de diseñar un protocolo propietario de autenticación.

---

## 2. Problema

El sistema debe resolver las siguientes necesidades:

- Permitir que diferentes aplicaciones utilicen NEXO como proveedor de identidad.
- Evitar que cada aplicación implemente sus propios procesos de autenticación.
- Admitir clientes con diferentes capacidades para proteger información sensible.
- Permitir la autenticación entre dominios independientes.
- Ofrecer Single Sign-On cuando corresponda.
- Proteger el intercambio de autorizaciones y tokens.
- Evitar que las aplicaciones deban compartir cookies o sesiones.
- Mantener el contexto de Tenant y Application durante las autorizaciones.
- Permitir la evolución de las integraciones sin modificar el modelo central de identidad.
- Evitar dependencias obligatorias de proveedores comerciales de autenticación.

La arquitectura debe mantener a NEXO independiente de las decisiones tecnológicas de sus consumidores.

---

## 3. Conceptos fundamentales

### 3.1. Application

Representa una aplicación registrada dentro de un Tenant de NEXO.

Una Application pertenece a un único Tenant.

Su registro permite identificar qué sistema está utilizando las capacidades de NEXO y establecer el contexto organizacional correspondiente.

La Application representa un concepto del dominio de NEXO, no necesariamente una implementación concreta del protocolo de autenticación.

### 3.2. Cliente de autenticación

Un cliente de autenticación es el componente que inicia y participa en un proceso de autorización utilizando NEXO.

Por ejemplo:

- El BFF de una aplicación web.
- Una SPA ejecutada en el navegador.
- Una aplicación móvil instalada en un dispositivo.

Distintos componentes de una misma Application podrían requerir configuraciones técnicas de cliente diferentes.

La posible representación de estos clientes mediante una entidad independiente de Application queda pendiente de diseño.

### 3.3. Cliente confidencial

Es un cliente capaz de proteger credenciales propias utilizadas para autenticarse ante el servidor de autorización.

Un backend o BFF puede funcionar como cliente confidencial cuando su arquitectura y despliegue permiten proteger esas credenciales.

El navegador no necesita conocer los secretos de dicho cliente.

### 3.4. Cliente público

Es un cliente que no puede mantener confidenciales sus credenciales de cliente.

Ejemplos habituales:

- Una SPA ejecutada en un navegador.
- Una aplicación móvil distribuida a dispositivos de usuarios.

Los secretos incluidos en código JavaScript o en aplicaciones instaladas no deben considerarse confidenciales.

Por lo tanto, estos clientes requieren mecanismos de seguridad adecuados para su naturaleza.

### 3.5. Backend for Frontend

Un BFF es un componente backend especializado en atender las necesidades de una interfaz de usuario.

En los escenarios de autenticación, puede:

- Iniciar procesos de autorización.
- Intercambiar códigos de autorización por tokens.
- Mantener tokens fuera del JavaScript del navegador.
- Administrar sesiones locales.
- Comunicarse con APIs protegidas.

La presencia de un BFF no determina si la interfaz es una SPA o utiliza renderizado del lado del servidor.

Ambos conceptos representan responsabilidades arquitectónicas diferentes.

---

## 4. Estándares de autenticación y autorización

NEXO utilizará estándares abiertos y mecanismos de seguridad ampliamente adoptados para sus integraciones.

### 4.1. OAuth 2.0

OAuth 2.0 proporciona un marco de autorización mediante el cual un cliente puede obtener acceso limitado a recursos protegidos.

No constituye, por sí solo, un protocolo completo para comunicar la identidad autenticada de un usuario.

Su utilización no requiere contratar un proveedor comercial.

### 4.2. OpenID Connect (OIDC)

OpenID Connect es una capa de identidad construida sobre OAuth 2.0.

Permite que una aplicación reciba información verificable sobre la autenticación de un usuario.

OIDC proporciona mecanismos estandarizados para integrar aplicaciones con un proveedor de identidad.

Se adopta como orientación de protocolo para los flujos de autenticación interactiva y SSO de NEXO.

Los detalles de implementación, perfiles y contratos se definirán posteriormente.

### 4.3. Authorization Code Flow

Es un flujo mediante el cual el cliente recibe un código de autorización temporal, que posteriormente intercambia por los tokens correspondientes.

El código no representa directamente un access token.

Este mecanismo permite separar la interacción del navegador del proceso de entrega de tokens.

En un escenario con BFF, el intercambio puede realizarse mediante comunicación entre servidores.

### 4.4. Proof Key for Code Exchange (PKCE)

PKCE incorpora una comprobación criptográfica vinculada con cada solicitud de autorización.

El cliente genera un valor aleatorio llamado `code_verifier` y deriva de él un `code_challenge`.

Durante el inicio del proceso se comunica el challenge.

Al intercambiar el código de autorización por tokens, el cliente debe presentar el verifier original.

El servidor comprueba que ambos valores se corresponden.

Esto protege el intercambio frente a ciertos ataques de interceptación o utilización indebida del código de autorización.

PKCE no sustituye la autenticación del usuario ni resuelve por sí solo todos los riesgos de seguridad del cliente.

Se establece su utilización en los flujos Authorization Code de clientes públicos y su adopción como protección recomendada también para clientes confidenciales.

### 4.5. Estándares abiertos y autonomía

NEXO no dependerá obligatoriamente de plataformas comerciales para implementar estos protocolos.

Se priorizarán bibliotecas especializadas, mantenidas y confiables.

No se desarrollarán manualmente mecanismos criptográficos o implementaciones completas de protocolos complejos cuando existan soluciones apropiadas.

La selección de bibliotecas concretas será una decisión posterior.

---

## 5. Alternativas evaluadas

### Alternativa A — Protocolo propietario de NEXO

Diseñar un mecanismo propio de autenticación, intercambio de credenciales y entrega de tokens.

**Ventajas:**

- Control completo sobre los contratos.
- Posibilidad de adaptar el mecanismo exclusivamente a las necesidades iniciales de NEXO.

**Desventajas:**

- Mayor responsabilidad sobre aspectos críticos de seguridad.
- Necesidad de diseñar y mantener mecanismos ya estandarizados.
- Mayor esfuerzo de integración con distintos clientes.
- Menor interoperabilidad con herramientas existentes.
- Mayor riesgo de errores de diseño y mantenimiento.

**Resultado:** DESCARTADA como estrategia principal de autenticación.

### Alternativa B — Exigir BFF a todas las aplicaciones

Permitir únicamente integraciones mediante backends capaces de administrar sesiones y tokens del lado del servidor.

**Ventajas:**

- Modelo de integración relativamente uniforme.
- Mayor capacidad de proteger tokens fuera del navegador.
- Simplificación de ciertas responsabilidades de seguridad del cliente.

**Desventajas:**

- Obliga a las aplicaciones consumidoras a adoptar una arquitectura determinada.
- Introduce componentes adicionales en aplicaciones que podrían no necesitarlos.
- No representa adecuadamente las necesidades de todos los clientes móviles y públicos.
- Contradice el objetivo de independencia tecnológica de NEXO.

**Resultado:** DESCARTADA como requisito obligatorio.

### Alternativa C — Integración estandarizada con perfiles de cliente

Utilizar protocolos abiertos de autenticación y autorización, admitiendo diferentes tipos de clientes y aplicando mecanismos de seguridad apropiados para cada uno.

**Ventajas:**

- Interoperabilidad.
- Compatibilidad con diferentes tecnologías.
- Reutilización de implementaciones y bibliotecas confiables.
- Integración con aplicaciones web y móviles.
- Compatibilidad con SSO.
- Menor dependencia de soluciones propietarias.
- Posibilidad de evolucionar las integraciones sin modificar el dominio central de identidad.

**Desventajas:**

- Requiere comprender y aplicar correctamente diferentes perfiles de seguridad.
- Introduce configuraciones específicas según el tipo de cliente.
- Exige validaciones cuidadosas de los flujos de autorización.
- Requiere documentar adecuadamente las integraciones.

**Resultado:** SELECCIONADA.

---

## 6. Decisión

NEXO Auth Service admitirá la integración de diferentes tipos de aplicaciones consumidoras mediante protocolos abiertos y estandarizados.

Se establecen los siguientes principios:

1. NEXO no impondrá un framework o tecnología de frontend.
2. No será obligatorio implementar un BFF para consumir Auth Service.
3. Se recomendará el patrón BFF para aplicaciones web cuando resulte apropiado.
4. Las SPA sin BFF podrán integrarse como clientes públicos.
5. Las aplicaciones móviles podrán integrarse mediante flujos compatibles con clientes nativos.
6. Se utilizarán mecanismos de autorización seguros, con Authorization Code y PKCE según el tipo de cliente.
7. Los procesos de autenticación deberán mantener el contexto de Tenant y Application.
8. Cada cliente obtendrá autorizaciones y tokens correspondientes a su propio contexto.
9. Las aplicaciones consumidoras conservarán la responsabilidad de su arquitectura interna y permisos de negocio.
10. Las integraciones deberán disponer de contratos explícitos y documentados.

Esta decisión establece una política de integración, pero no define todavía las configuraciones definitivas de cada tipo de cliente.

---

## 7. Aplicaciones web con BFF

Para aplicaciones web que dispongan de un backend adecuado, NEXO recomendará utilizar un BFF como intermediario de autenticación.

### Funcionamiento conceptual

1. El usuario solicita iniciar sesión desde la aplicación.
2. El BFF inicia una solicitud de autorización hacia NEXO.
3. El navegador es redirigido al sistema central de autenticación.
4. NEXO autentica al usuario o reutiliza una sesión SSO válida.
5. NEXO comprueba el contexto y las condiciones de acceso.
6. NEXO devuelve un código de autorización al callback registrado.
7. El BFF intercambia el código por los tokens correspondientes.
8. El BFF establece una sesión local para el usuario.
9. El navegador continúa interactuando mediante su cookie de sesión local.

### Responsabilidades del BFF

El BFF podrá encargarse de:

- Administrar la sesión local.
- Conservar los tokens correspondientes del lado del servidor.
- Renovar tokens cuando sea necesario y esté autorizado.
- Comunicarse con APIs protegidas.
- Aplicar las políticas de seguridad de la aplicación consumidora.

### Ventajas

Este modelo permite reducir la exposición de tokens sensibles al entorno JavaScript del navegador.

También facilita separar la sesión del navegador de las credenciales y autorizaciones utilizadas en comunicaciones entre servicios.

### Limitaciones

Incorporar un BFF supone mantener un componente backend adicional cuando la aplicación todavía no dispone de uno apropiado.

También exige proteger correctamente las cookies de sesión y las operaciones frente a CSRF.

Por lo tanto, se mantiene como patrón recomendado, no obligatorio.

---

## 8. Single Page Applications sin BFF

Una SPA es una aplicación cuya navegación e interacción se desarrollan principalmente mediante código ejecutado en el navegador.

Su condición de SPA no implica que carezca de backend de negocio ni de persistencia.

Una aplicación React que consume una API REST y utiliza una base de datos mediante ese backend puede seguir siendo una SPA.

### Integración con NEXO

Una SPA sin BFF podrá funcionar como cliente público.

Para los flujos de autenticación interactiva se utilizará Authorization Code con PKCE.

Conceptualmente:

1. La SPA inicia una solicitud de autenticación.
2. El navegador es redirigido hacia NEXO.
3. NEXO realiza o reconoce la autenticación.
4. Se comprueba el acceso a la Application.
5. La SPA recibe un código de autorización mediante la redirección correspondiente.
6. El cliente realiza el intercambio protegido mediante PKCE.
7. La SPA utiliza los tokens autorizados para consumir recursos protegidos.

### Consideraciones de seguridad

Una SPA pura no dispone de un entorno servidor privado donde conservar secretos de cliente.

Los tokens accesibles a JavaScript requieren medidas de protección específicas frente a vulnerabilidades del navegador.

En particular:

- No deben incrustarse secretos confidenciales de cliente en el código distribuido.
- Debe protegerse la aplicación frente a XSS.
- Deben evitarse estrategias de almacenamiento persistente de tokens que amplíen innecesariamente su exposición.
- Deben validarse correctamente las solicitudes y respuestas de autorización.
- Deben aplicarse políticas adecuadas de expiración y renovación.

La estrategia concreta de almacenamiento y administración de tokens se definirá posteriormente.

---

## 9. Aplicaciones móviles

NEXO permitirá la autenticación de aplicaciones móviles mediante mecanismos apropiados para clientes nativos.

Las aplicaciones móviles se consideran clientes públicos cuando no pueden proteger secretos confidenciales distribuidos con la aplicación.

### Funcionamiento conceptual

1. La aplicación móvil inicia un proceso de autenticación.
2. Se abre el navegador o mecanismo de autenticación del sistema operativo.
3. El usuario interactúa con NEXO.
4. NEXO autentica al usuario o aprovecha una sesión existente cuando corresponda.
5. Se verifica la habilitación de acceso.
6. El resultado de autorización retorna de manera segura a la aplicación.
7. La aplicación intercambia el código utilizando PKCE.
8. Administra los tokens mediante mecanismos de almacenamiento adecuados para el dispositivo.

### Consideraciones de seguridad

Se priorizarán mecanismos de autenticación que utilicen el navegador del sistema operativo, evitando capturar credenciales mediante navegadores embebidos controlados por la aplicación.

Deberán evaluarse:

- Mecanismos seguros de retorno a la aplicación.
- Protección del código de autorización.
- Almacenamiento seguro de tokens.
- Pérdida o compromiso del dispositivo.
- Renovación y revocación de credenciales.
- Comportamiento de sesiones compartidas con el navegador.

La reutilización de una sesión SSO en móviles puede depender de las capacidades y restricciones del sistema operativo.

No se garantiza que sea transparente en todos los dispositivos y configuraciones.

---

## 10. Relación entre Application y clientes técnicos

NEXO distingue conceptualmente la aplicación registrada en su dominio de los clientes técnicos que participan en protocolos de autenticación.

Por ejemplo, una misma Application podría disponer de:

- Una interfaz web con BFF.
- Una SPA independiente.
- Una aplicación móvil.

Estos componentes podrían requerir configuraciones diferentes de autenticación, redirección y seguridad.

Sin embargo, todos podrían representar distintas interfaces de una misma aplicación de negocio.

Se considera conveniente evaluar una representación explícita de clientes técnicos asociados a Application.

**Esta posible entidad y su cardinalidad permanecen PENDIENTES.**

No se establece todavía la existencia definitiva de una tabla OAuthClient ni su estructura.

La decisión actual se limita a reconocer la necesidad de contemplar diferentes tipos de clientes sin confundirlos con la identidad conceptual de Application.

---

## 11. Identificación del Tenant y la Application

NEXO deberá identificar de manera confiable qué aplicación inicia un proceso de autenticación.

A partir de la configuración registrada de esa aplicación y del cliente técnico correspondiente, deberá determinar el contexto organizacional.

### Reglas principales

- Una Application pertenece a un único Tenant.
- No se deberá confiar únicamente en un `tenant_id` arbitrario proporcionado por el navegador.
- El cliente solicitante deberá identificarse mediante mecanismos admitidos y configurados en NEXO.
- Las direcciones de redirección deberán validarse contra las registradas para el cliente.
- La autorización deberá comprobar la Membership y el acceso a la Application correspondiente.
- Una sesión SSO vigente no implicará acceso automático a otras aplicaciones.
- Los tokens deberán estar limitados al contexto y destinatario para el que fueron emitidos.

Los identificadores, contratos y validaciones específicas se definirán durante el diseño técnico.

---

## 12. Requisitos generales de seguridad

Las integraciones deberán respetar principios de seguridad comunes.

### 12.1. Protección de redirecciones

Las direcciones de retorno deberán registrarse y validarse correctamente para evitar redirecciones no autorizadas.

### 12.2. Protección del intercambio de códigos

Los flujos Authorization Code utilizarán mecanismos de protección adecuados, incluyendo PKCE.

También deberán incorporarse las comprobaciones necesarias para vincular las respuestas con las solicitudes iniciadas y evitar ataques de sustitución o confusión de contexto.

### 12.3. Separación de tokens

Los ID Tokens, Access Tokens y Refresh Tokens cumplen funciones diferentes y no deben utilizarse indistintamente.

Los tokens deberán emitirse y validarse según su destinatario y propósito.

### 12.4. Clientes públicos y confidenciales

No se deberá asumir que todos los clientes pueden mantener secretos.

Los mecanismos de autenticación del cliente dependerán de sus capacidades reales.

### 12.5. Aislamiento multitenant

Ninguna integración deberá permitir obtener autorizaciones correspondientes a un Tenant diferente del que corresponde al contexto validado.

### 12.6. Independencia de permisos de negocio

NEXO comprobará las condiciones de acceso de su dominio.

Las aplicaciones seguirán siendo responsables de autorizar sus operaciones internas.

### 12.7. Protección del transporte

Las comunicaciones que transporten credenciales, sesiones, códigos de autorización o tokens deberán utilizar canales seguros.

### 12.8. Uso de implementaciones confiables

Se utilizarán bibliotecas especializadas para las operaciones criptográficas y los protocolos de seguridad.

No se desarrollarán implementaciones criptográficas propias sin una necesidad excepcional y debidamente justificada.

---

## 13. Consecuencias arquitectónicas

### Consecuencias positivas

- Independencia respecto de frameworks y arquitecturas consumidoras.
- Compatibilidad con diferentes tipos de aplicaciones.
- Posibilidad de ofrecer SSO mediante estándares abiertos.
- Reducción de dependencias de proveedores comerciales.
- Mejor interoperabilidad con herramientas existentes.
- Separación entre aplicaciones de dominio y clientes técnicos.
- Capacidad de incorporar nuevos tipos de clientes.
- Base extensible para integraciones futuras.
- Uso de mecanismos de seguridad ampliamente estudiados.

### Costos y responsabilidades

- Necesidad de mantener configuraciones diferenciadas por tipo de cliente.
- Diseño cuidadoso de los flujos de autorización.
- Administración de identificadores y redirecciones.
- Protección de tokens según el entorno consumidor.
- Documentación clara de las integraciones.
- Necesidad de evaluar compatibilidad y cumplimiento de estándares.
- Mayor superficie de pruebas debido a la variedad de clientes admitidos.

Estos costos se consideran justificados por los objetivos de reutilización e independencia de NEXO.

---

## 14. Fuera del alcance de esta decisión

Este ADR no define:

- La biblioteca definitiva para implementar OIDC.
- La versión exacta de los perfiles y extensiones utilizados.
- La estructura física de los clientes técnicos.
- Los nombres de endpoints.
- Los contratos HTTP definitivos.
- El formato de los tokens.
- La utilización de JWT o tokens opacos.
- Las duraciones de access tokens y refresh tokens.
- La política de emisión de refresh tokens por tipo de cliente.
- Los mecanismos definitivos de almacenamiento de tokens.
- Los algoritmos de firma.
- Los mecanismos de rotación de claves.
- La configuración definitiva de CORS.
- Las estrategias concretas de logout.
- La implementación de SDKs.
- Las tecnologías internas de los BFF consumidores.

Estas decisiones deberán abordarse en las especificaciones y documentos técnicos correspondientes.

---

## 15. Aspectos pendientes

1. Formalizar el modelo de clientes técnicos asociados a Application.
2. Definir los perfiles de cliente inicialmente soportados.
3. Evaluar la biblioteca de implementación del proveedor OIDC.
4. Definir los contratos públicos de autenticación.
5. Diseñar las políticas de emisión y renovación de tokens.
6. Determinar las estrategias de almacenamiento seguras por tipo de cliente.
7. Establecer los requisitos concretos de registro de clientes y redirecciones.
8. Diseñar los mecanismos de autenticación y autorización entre servicios.
9. Definir las estrategias de logout y revocación por tipo de cliente.
10. Crear documentación de integración para aplicaciones consumidoras.

---

## 16. Relación con otras decisiones

**AUTH-001 — Asociación entre Membership y Application**

Define la habilitación de acceso de usuarios a aplicaciones dentro de un Tenant.

**AUTH-002 — Modelo de identidades y métodos de autenticación**

Define cómo NEXO reconoce y autentica una cuenta global mediante diferentes mecanismos.

**AUTH-003 — Sesión central de autenticación y Single Sign-On**

Establece el modelo de sesión central reutilizable entre aplicaciones independientes.

**AUTH-006 — Revocación de acceso**

Define los principios de invalidación de autorizaciones y propagación de cambios de acceso.

AUTH-004 establece los lineamientos de integración mediante los cuales los diferentes tipos de aplicaciones participarán en esos procesos.

---

## 17. Referencias

- OAuth 2.0 — RFC 6749: https://www.rfc-editor.org/rfc/rfc6749
- OAuth 2.0 Security Best Current Practice — RFC 9700: https://www.rfc-editor.org/rfc/rfc9700
- Proof Key for Code Exchange (PKCE) — RFC 7636: https://www.rfc-editor.org/rfc/rfc7636
- OAuth 2.0 for Native Apps — RFC 8252: https://www.rfc-editor.org/rfc/rfc8252
- OpenID Connect Core: https://openid.net/specs/openid-connect-core-1_0.html

Estas referencias constituyen la base de estándares considerados. La selección de perfiles y los requisitos técnicos concretos deberán mantenerse actualizados durante la implementación.

---

## 18. Conclusión

NEXO adopta un modelo de integración basado en protocolos abiertos, con capacidad para atender diferentes tipos de aplicaciones consumidoras.

El sistema no exigirá una arquitectura interna específica a los clientes.

Se recomendará utilizar un BFF en aplicaciones web cuando resulte apropiado, y se admitirán clientes públicos como SPA y aplicaciones móviles mediante mecanismos de seguridad adecuados.

OIDC, OAuth 2.0 y PKCE proporcionarán la base estandarizada para los procesos de autenticación y autorización que correspondan.

La decisión preserva la independencia tecnológica de las aplicaciones consumidoras, favorece la interoperabilidad y permite desarrollar NEXO como infraestructura de identidad reutilizable y extensible.

Los mecanismos técnicos, modelos de persistencia y contratos específicos se definirán en etapas posteriores del diseño.

## Navegación del perfil MVP

El perfil técnico propuesto para el primer corte está en [AUTH-009](AUTH-009-mvp-profile.md) y sus requisitos en [AUTH-MVP-001](../specs/active/AUTH-MVP-001-identity-access.md). Estas referencias no cambian la decisión de dominio de este ADR.
