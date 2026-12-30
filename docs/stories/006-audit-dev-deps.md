# Story 006 — Desbloquear el audit de CI

**Estado:** pendiente · **Tipo:** chore · **Prioridad:** 1 (bloquea todo PR) · **Tamaño:** S · **Afecta:** `package.json`, `SECURITY.md`

## Problema

`npm audit --audit-level=high` termina con error: `node-forge` 1.4.5 tiene avisos `high`. El job `audit` de CI falla en
cualquier PR, aunque no toque dependencias. La versión está fijada en `overrides`, así que Dependabot no puede subirla.
`SECURITY.md` dice que no hay avisos y ya no es cierto.

Solo afecta al desarrollo: `node-forge` y `axios` llegan por `@sonar/scan`, que no se publica ni se empaqueta en `dist/`.

## Diseño

- En `overrides`, bajo `@sonar/scan`: `node-forge` 1.5.0 y `axios` 1.22.0. Regenerar `package-lock.json`.
- Actualizar "Known advisories" en `SECURITY.md`: añadir `axios` y la versión nueva de `node-forge`.

Probado en una copia: `npm audit` da 0 vulnerabilidades y `@sonar/scan` se importa. Falta un escaneo completo.

**Alternativa descartada:** `npm audit --omit=dev`. Las librerías que van dentro de `dist/` son `devDependencies`, y
dejarían de auditarse.

## Criterios de aceptación

- [ ] `npm audit --audit-level=high` termina en 0 y no queda ningún aviso.
- [ ] `npm run sonarQube` completa un escaneo con Docker.
- [ ] CI en verde. `SECURITY.md` coincide con `package.json`.

## Si se repite

Sacar `@sonar/scan` de `devDependencies` y ejecutarlo con `npx` y versión fija solo al escanear. No se hace ahora porque
ocultaría los avisos en vez de corregirlos.
