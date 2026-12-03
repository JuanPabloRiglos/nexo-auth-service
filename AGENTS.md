# AGENTS.md — nexo-auth-service

Para agentes que no leen `CLAUDE.md` (Codex, Antigravity, Cursor). **Las reglas son las mismas**: la fuente es
`CLAUDE.md` de este repo. Leelo entero antes de tocar nada.

## Cómo se trabaja acá

1. Tu tarea está en `docs/issues/<CÓDIGO>.md` (por ejemplo `docs/issues/AUT-14.md`). El issue manda: alcance, límites,
   decisiones tomadas, pasos y criterios de aceptación. Si algo del issue choca con el código, **el código es la verdad**:
   anotalo en "Desvíos respecto del issue" con su porqué y seguí la opción más segura.
2. **Tests primero.** Cada paso cierra con su comando en verde. Cada criterio de aceptación tiene un test con el ID en el
   nombre (`AUT-15-AC3: …`) y una mutación anotada en "Progreso" que lo hizo fallar.
3. **No commitees.** Trabajá sobre la rama actual (`feat/S0-cimientos`), nunca sobre `main`. Todo queda en el árbol de
   trabajo; commitea Juan. Nada de `git push`, `reset --hard`, `clean`, rebase ni reescritura de historial.
4. Al terminar: completá "Progreso" y "Desvíos" del issue, `docs/CHANGELOG.md` y lo que el issue pida de docs. El resumen
   final dice qué comandos corriste y con qué resultado. "Compila" no es evidencia.

## Reglas que más se rompen

- Migraciones: siempre nuevas, nunca editar una aplicada.
- `oidc-provider` solo se importa en `src/oidc/`.
- Logs y errores sin secretos, emails, códigos ni bodies. Los errores de config nombran el campo, nunca el valor.
- SQL parametrizado con `pg` (sin ORM). Varias tablas = una transacción.
- No usar `cd` dentro del repo en Git Bash: `pnpm --dir <repo> …` y `git -C <repo> …`.
- No leer ni escribir `.env` con valores reales; usar `.env.example`.
- Dependencias nuevas: solo las que el issue nombra, con versión exacta y lockfile.

Estándares de ingeniería (los nombra cada issue): `C:/Users/Juan Pablo/.claude/standards/`.
