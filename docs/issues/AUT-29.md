# AUT-29 · Recuperar la contraseña por email (FR-09) — FUERA de la tanda de la Consola

<!-- Issue placeholder (código PROVISORIO). Fecha: 2026-12-09. NO es parte de la tanda de la Consola: se deja registrado
porque hubo la idea de sumarlo a la consola. Antes de implementarlo necesita diseño de pantallas (Portal) y su propio
orquestado y crítica, con el nivel de detalle de AUT-18/AUT-20. -->

**Sprint:** a definir · **Lo implementa:** back-bd (y front para las pantallas, issue AUP aparte). Leé antes:
`docs/specs/active/AUTH-MVP-001-identity-access.md:29` (FR-09), `docs/data-model-mvp.md` (flujo "Recovery"),
`docs/adr/AUTH-010-open-signup-from-app.md` (Consecuencias: la recuperación confía en la casilla) y
`docs/adr/AUTH-011-session-lifecycle.md` d6 (revocar todo en una transacción).
**Trazabilidad:** FR-09 · AUTH-009 d2 ("incluye … recovery") · NFR-01.

---

## 🎯 Objetivo

Que una persona que olvidó su contraseña pueda pedir un link por email, elegir una contraseña nueva y que eso cierre todas
sus sesiones, como pide FR-09: respuesta siempre genérica, token de 30 min guardado como hash, una solicitud nueva invalida
las anteriores, al cambiar la contraseña se revocan sesiones centrales, codes, grants y familias de refresh en una
transacción, y se confirma el cambio por email.

**Estado verificado:** no está implementado (`grep -ri recover src/` solo encuentra un comentario en
`src/observability/logger.ts:34`; no hay migración ni ruta). El login y el registro por código ya existen; una persona con
la casilla puede entrar a una app abierta con el código (AUTH-010 d4), pero no tiene cómo cambiar la contraseña.

## Por qué queda fuera de esta tanda

- **No bloquea la consola:** entrar a "Tu cuenta NEXO" usa el login y el registro de hoy (AUTH-012 d6). Nada de la consola
  depende de cambiar la contraseña.
- **Necesita pantallas que no están en el diseño aprobado** ("Olvidé mi contraseña", "Revisá tu correo", "Elegí una
  contraseña nueva", "Listo"), un link en el login y textos de email.
- Tiene su propio análisis de seguridad (token largo vs código de 6 dígitos, enumeración, frenos, interacción con la
  suspensión de AUT-18 y con `security_version`).

## Lo que va a tener que decidir su orquestado (no se decide acá)

- Link con token largo (recomendado por FR-09) y cómo se lo ata al navegador (el registro usa la cookie `_interaction`).
- Si el cambio de contraseña deja la sesión iniciada o exige volver a entrar (FR-09 dice volver a autenticarse).
- Migración nueva (tabla de tokens de recuperación), scopes de freno nuevos y acciones de auditoría nuevas (se suman a la
  lista vigente, como AUT-21 D0).

## ❓ Decisiones para Juan

- Cuándo entra (qué épica) y quién hace el diseño de las pantallas.

## 📈 Progreso

- 2026-12-09: placeholder del orquestador (Opus) al planificar la Consola.
