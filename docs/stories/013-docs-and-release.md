# Story 013 — Alinear la documentación y decidir la publicación

**Estado:** documentación hecha; falta decidir la publicación en npm · **Tipo:** docs · **Prioridad:** 6 · **Tamaño:** S · **Afecta:** docs, `Makefile`, npm

## Problema

- `docs/overview.md` dice que las llamadas sobre valores sin tipo no están en el grafo y que las de Python quedan sin
  resolver. Desde la story 004 existen como `MAY_CALL`.
- `README.md` y `CHANGELOG.md` presentan la 0.4.0 como publicada en npm, pero el repo no tiene tags ni releases. Falta
  comprobar si el paquete existe.
- `make package` usa `bun`; el resto del proyecto usa `npm`.
- La story 001 figura pendiente de revisión en una rama antigua.

## Diseño

1. **Docs:** corregir "Limits" de `overview.md`, cambiar `bun run tsup` por `npm run build` y cerrar el estado de la 001.
2. **Comprobar:** `npm view @luisbonilla90/codegraph-mcp version`.
3. **Decidir (dueño):**
   - **A. Publicar.** Después de 006, 007 y 008, porque 007 cambia el formato de `tests_for`. `npm publish` a mano
     (`prepublishOnly` ya corre los tests), tag `v0.4.0` y release con el changelog.
   - **B. No publicar todavía.** El README deja "From source" como única vía y el changelog no menciona npm.

**Recomendación:** B hasta cerrar 008 y luego A. Si el paquete ya existe, 007 sale como versión nueva.

## Criterios de aceptación

- [ ] Ninguna doc contradice el comportamiento de `MAY_CALL`.
- [ ] Las instrucciones de instalación del README funcionan en una máquina limpia.
- [ ] `make package` funciona sin `bun`.
- [ ] La decisión A o B queda anotada aquí.
