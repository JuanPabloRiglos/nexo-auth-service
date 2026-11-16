# AUTH-002 — Modelo de identidades y métodos de autenticación

**Estado:** ACORDADO — Modelo conceptual  
**Fecha de decisión:** 2026-10-14  
**Proyecto:** NEXO Auth Service  
**Categoría:** Identidad, autenticación y seguridad

---

## 1. Contexto

NEXO Auth Service proporciona un sistema centralizado de identidad y autenticación para aplicaciones externas.

Uno de sus objetivos fundamentales es permitir que una misma persona utilice diferentes aplicaciones y métodos de autenticación sin necesitar cuentas independientes para cada combinación.

El modelo de identidad de NEXO contempla un `User` global, independiente de las organizaciones (`Tenant`) y aplicaciones (`Application`) a las que pertenece o puede acceder.

Sin embargo, una cuenta de usuario no debe confundirse con el mecanismo utilizado para demostrar que una persona controla dicha cuenta.

Por ejemplo, una persona podría autenticarse utilizando:

- Correo electrónico y contraseña.
- Una cuenta de Google.
- Una cuenta de Microsoft.
- Una passkey.
- Otros mecanismos compatibles que se incorporen posteriormente.

Estos mecanismos tienen características, responsabilidades y requisitos de seguridad diferentes.

NEXO necesita representar esas diferencias sin duplicar usuarios ni acoplar el modelo global de identidad a un proveedor particular.

## 2. Problema

El sistema debe permitir:

- Mantener una identidad global estable por usuario.
- Asociar diferentes métodos de autenticación a un mismo User.
- Admitir usuarios que utilicen exclusivamente proveedores externos.
- Administrar credenciales propias sin depender de proveedores externos.
- Reconocer identidades autenticadas por terceros.
- Incorporar nuevos mecanismos de autenticación sin modificar el modelo organizacional.
- Evitar la creación innecesaria de cuentas duplicadas.
- Gestionar de forma segura la vinculación y desvinculación de métodos de autenticación.
- Mantener independencia entre autenticación, pertenencia a organizaciones y acceso a aplicaciones.

La solución deberá permitir una evolución gradual hacia mecanismos de autenticación más avanzados sin comprometer la seguridad ni la mantenibilidad.

## 3. Conceptos fundamentales

Se identifican tres responsabilidades diferenciadas.

### 3.1. User

Representa la cuenta global de un usuario dentro de NEXO.

Es la identidad interna estable sobre la cual se construyen las relaciones organizacionales y de acceso.

Un User puede:

- Pertenecer a múltiples Tenants mediante Memberships.
- Tener acceso a diferentes Applications.
- Utilizar distintos métodos de autenticación.
- Modificar sus datos de contacto sin perder su identidad interna.

El identificador de User es independiente de su correo electrónico y de los proveedores utilizados para autenticarse.

**User responde a la pregunta: ¿qué cuenta de NEXO estamos identificando?**

### 3.2. Credential

Representa un mecanismo de autenticación cuya verificación es administrada directamente por NEXO.

Ejemplos:

- Contraseña local.
- Passkey basada en WebAuthn.
- Otros autenticadores gestionados directamente por NEXO.

En el caso de una contraseña, NEXO deberá almacenar una representación criptográfica segura, nunca la contraseña en texto plano.

Las credenciales pueden tener ciclos de vida propios, incluyendo creación, actualización, deshabilitación y revocación, según el mecanismo correspondiente.

**Credential responde a la pregunta: ¿qué mecanismo administra NEXO para comprobar que alguien controla una cuenta?**

### 3.3. ExternalIdentity

Representa una identidad autenticada por un proveedor externo y vinculada con una cuenta global de NEXO.

Ejemplos:

- Cuenta de Google.
- Cuenta de Microsoft.
- Cuenta de un proveedor corporativo compatible.

En estos casos, NEXO no administra las contraseñas ni las credenciales privadas del proveedor.

El proveedor realiza la autenticación y NEXO verifica la respuesta recibida mediante el protocolo correspondiente.

Para proveedores OIDC, una identidad externa puede reconocerse utilizando la combinación de:

- **Issuer:** identificador del proveedor que afirma la identidad.
- **Subject:** identificador del usuario dentro de ese proveedor.

El correo electrónico informado por un proveedor puede ser útil como dato de contacto o durante ciertos procesos, pero no debe considerarse por sí solo un identificador externo estable y universal.

**ExternalIdentity responde a la pregunta: ¿qué identidad reconocida por otro proveedor está vinculada con este User?**

---

## 4. Alternativas evaluadas

### Alternativa A — Credenciales y proveedores dentro de User

Incorporar directamente al modelo User la información necesaria para distintos métodos de autenticación.

**Ventajas:**

- Menor cantidad inicial de entidades.
- Implementación sencilla para un único mecanismo.

**Desventajas:**

- Acoplamiento entre la identidad global y los mecanismos de autenticación.
- Dificultad para representar múltiples proveedores y credenciales.
- Evolución más compleja al incorporar nuevos métodos.
- Mezcla de responsabilidades con reglas de seguridad diferentes.

**Resultado:** DESCARTADA.

### Alternativa B — Entidad genérica de métodos de autenticación

Representar todos los mecanismos mediante una entidad común, por ejemplo `AuthenticationMethod`.

Cada registro identifica su tipo y almacena la información específica necesaria.

**Ventajas:**

- Modelo uniforme.
- Facilita representar múltiples métodos asociados al mismo usuario.
- Puede resultar conveniente para ciertos diseños de persistencia.

**Desventajas:**

- Puede mezclar identidades externas con autenticadores administrados localmente.
- Los distintos métodos no necesariamente comparten operaciones ni reglas de seguridad.
- Puede requerir estructuras altamente condicionales para representar información heterogénea.

**Resultado:** NO SELECCIONADA COMO MODELO CONCEPTUAL.

Su posible utilización como abstracción técnica no queda descartada para el diseño de implementación.

### Alternativa C — Separación conceptual entre Credential y ExternalIdentity

Mantener User como cuenta global y distinguir las credenciales administradas por NEXO de las identidades reconocidas mediante proveedores externos.

**Ventajas:**

- Responsabilidades claramente diferenciadas.
- Independencia entre identidad interna y mecanismos de autenticación.
- Flexibilidad para incorporar nuevos proveedores.
- Posibilidad de admitir usuarios sin contraseñas locales.
- Separación de procesos de seguridad y ciclos de vida.
- Mejor correspondencia con los distintos mecanismos reales de autenticación.

**Desventajas:**

- Requiere modelar las relaciones entre User y sus métodos.
- Necesita definir procedimientos seguros de vinculación y desvinculación.
- Puede introducir mayor complejidad cuando se diseñe la persistencia.

**Resultado:** SELECCIONADA.

---

## 5. Decisión

NEXO adopta una separación conceptual entre:

1. **User:** cuenta global.
2. **Credential:** autenticadores cuya verificación administra NEXO.
3. **ExternalIdentity:** identidades reconocidas mediante proveedores externos.

Un mismo User podrá disponer de múltiples mecanismos de autenticación.

Los mecanismos deberán conducir a una única cuenta global cuando hayan sido vinculados correctamente.

No será necesario crear un nuevo User cada vez que se agregue un método de autenticación.

Conceptualmente:

```mermaid
flowchart TB
    U["User global"]

    U --> C["Credential"]
    U --> E["ExternalIdentity"]

    C --> P["Contraseña local"]
    C --> W["Passkey"]

    E --> G["Google"]
    E --> M["Microsoft"]
```

Este diagrama expresa responsabilidades, no tablas definitivas.

**La decisión no obliga todavía a utilizar una entidad física independiente para cada mecanismo ni determina una estructura concreta de almacenamiento.**

---

## 6. Reglas y principios de seguridad

### 6.1. Identidad global estable

La cuenta global debe conservar su identidad independientemente de los cambios en credenciales, proveedores externos o datos de contacto.

Las relaciones con Tenant, Membership y ApplicationAccess se establecerán respecto de la identidad interna correspondiente, no del mecanismo utilizado para iniciar sesión.

### 6.2. Independencia de proveedores

NEXO no debe depender de Google, Microsoft ni de ningún proveedor externo específico para representar sus usuarios.

Un proveedor puede incorporarse, deshabilitarse o reemplazarse sin modificar conceptualmente el modelo organizacional de identidad.

### 6.3. Protección de credenciales locales

Las credenciales administradas por NEXO deberán protegerse mediante mecanismos adecuados para cada tipo.

No se almacenarán contraseñas en texto plano.

La elección de algoritmos, bibliotecas, políticas de actualización y almacenamiento se realizará durante el diseño técnico.

No se implementarán manualmente mecanismos criptográficos complejos cuando existan soluciones confiables y mantenidas.

### 6.4. Verificación de identidades externas

Las respuestas de proveedores externos deberán verificarse conforme a los protocolos correspondientes.

NEXO no deberá confiar únicamente en información proporcionada por el navegador o por una aplicación consumidora para confirmar la identidad de un usuario externo.

### 6.5. Correo electrónico e identidad

El correo electrónico no constituye el identificador global inmutable de un User.

Tampoco deberá tratarse una coincidencia de correo entre dos mecanismos como prueba suficiente, por sí sola, de que ambas identidades pertenecen a una misma persona.

El procedimiento definitivo de vinculación de cuentas queda pendiente de diseño.

### 6.6. Vinculación segura de métodos

La incorporación de un mecanismo de autenticación a una cuenta existente constituye una operación sensible.

El diseño deberá contemplar cómo demostrar el control de la cuenta existente y del nuevo método antes de establecer la vinculación.

También deberán evaluarse los riesgos de vinculación incorrecta, duplicación de cuentas y apropiación de identidades.

### 6.7. Independencia del acceso a aplicaciones

Disponer de múltiples métodos de autenticación no modifica los accesos autorizados para el usuario.

Una autenticación satisfactoria demuestra el control de una identidad, pero no concede automáticamente acceso a todas las Applications.

Las verificaciones de Membership y ApplicationAccess continúan siendo necesarias.

---

## 7. Relación con Single Sign-On

Los mecanismos de autenticación y el inicio de sesión único cumplen responsabilidades diferentes.

**Los métodos de autenticación** permiten demostrar que una persona controla una cuenta global de NEXO.

**SSO** permite reutilizar una sesión de autenticación válida para iniciar nuevos procesos de autorización en distintas aplicaciones.

Por ejemplo:

1. Un usuario se autentica en NEXO mediante contraseña.
2. NEXO identifica su cuenta global.
3. NEXO establece una sesión central.
4. El usuario accede a una aplicación para la cual tiene autorización.
5. Posteriormente, accede a otra aplicación que también utiliza NEXO.
6. NEXO puede aprovechar la sesión existente sin solicitar nuevamente las credenciales, siempre que las políticas de seguridad y acceso lo permitan.

El mecanismo utilizado originalmente para autenticarse no determina por sí mismo las aplicaciones a las que puede acceder.

Algunas operaciones podrán requerir una autenticación reciente o un nivel adicional de seguridad, independientemente de la existencia de una sesión SSO.

Los detalles de estas políticas pertenecen al diseño de sesiones y autenticación.

---

## 8. Consecuencias arquitectónicas

### Consecuencias positivas

- Modelo global de usuarios independiente de los mecanismos de autenticación.
- Posibilidad de incorporar diferentes proveedores externos.
- Capacidad para soportar usuarios con múltiples métodos.
- Compatibilidad conceptual con autenticación sin contraseña.
- Separación entre los ciclos de vida de identidad, credenciales y acceso.
- Menor acoplamiento entre Auth Service y los proveedores de identidad.
- Base extensible para futuros mecanismos de autenticación.

### Costos y responsabilidades

- Necesidad de administrar correctamente la asociación entre métodos y usuarios.
- Diseño de procedimientos seguros de vinculación y desvinculación.
- Protección diferenciada de los datos asociados con cada mecanismo.
- Definición del comportamiento ante cuentas existentes, proveedores no disponibles o credenciales revocadas.
- Prevención de duplicaciones y asociaciones incorrectas.
- Gestión de recuperaciones de cuenta y pérdida de métodos de autenticación.

---

## 9. Fuera del alcance de esta decisión

Este ADR no define:

- La cantidad definitiva de tablas.
- Los nombres finales de columnas y relaciones.
- Los mecanismos concretos de hashing.
- El catálogo inicial de proveedores externos.
- Las bibliotecas de integración.
- Los contratos HTTP.
- Los procedimientos completos de registro y recuperación.
- La política de vinculación automática o asistida de cuentas.
- La obligatoriedad de factores adicionales de autenticación.
- Los criterios para exigir autenticación reciente.
- Las políticas de autenticación específicas por Tenant o Application.
- Las reglas de eliminación de identidades y credenciales.

Estas cuestiones serán abordadas en especificaciones y decisiones posteriores.

---

## 10. Aspectos pendientes

### 10.1. Modelo de persistencia

Determinar cómo representar las credenciales locales y las identidades externas en la base de datos.

Evaluar restricciones, integridad, identificadores y ciclos de vida.

### 10.2. Vinculación de cuentas

Diseñar el procedimiento mediante el cual un usuario puede agregar un proveedor externo a una cuenta existente.

Contemplar los escenarios de coincidencia de correo, cuentas preexistentes y posibles conflictos.

### 10.3. Desvinculación y recuperación

Establecer cuándo puede eliminarse un mecanismo de autenticación y cómo evitar que un usuario pierda todos sus medios de acceso.

### 10.4. Políticas de autenticación

Evaluar la incorporación de mecanismos adicionales como autenticación multifactor y políticas específicas de seguridad.

### 10.5. Integración de proveedores

Definir los primeros proveedores soportados, sus requisitos de configuración y el mecanismo de integración.

### 10.6. Relación con organizaciones

Determinar si los Tenants podrán definir restricciones sobre los mecanismos admitidos, por ejemplo exigir un proveedor corporativo determinado.

Esta capacidad no forma parte de los acuerdos actuales.

---

## 11. Relación con otras decisiones

**AUTH-001 — Asociación entre Membership y Application**

Establece cómo se representa el acceso a aplicaciones dentro del contexto de una organización.

AUTH-002 complementa esa decisión al definir cómo se reconoce y autentica al User global antes de evaluar sus relaciones de acceso.

Las futuras decisiones sobre SSO, sesiones y tokens utilizarán este modelo como base conceptual.

---

## 12. Conclusión

NEXO distingue la identidad global del usuario de los mecanismos utilizados para demostrarla.

Las credenciales administradas directamente por NEXO y las identidades reconocidas mediante proveedores externos constituyen responsabilidades conceptuales diferentes.

Esta separación permite ofrecer múltiples métodos de autenticación sin duplicar usuarios ni acoplar los accesos de las aplicaciones a un mecanismo particular.

La decisión establece el modelo conceptual que deberá respetarse durante el diseño técnico, conservando abiertas las alternativas de persistencia, integración y gestión de cuentas.

El objetivo es disponer de un sistema de identidad seguro, extensible y reutilizable, preparado para evolucionar sin comprometer la independencia de las aplicaciones consumidoras.

## Navegación del perfil MVP

El perfil técnico propuesto para el primer corte está en [AUTH-009](AUTH-009-mvp-profile.md) y sus requisitos en [AUTH-MVP-001](../specs/active/AUTH-MVP-001-identity-access.md). Estas referencias no cambian la decisión de dominio de este ADR.
