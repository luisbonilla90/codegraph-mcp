# Story 012 — Errores que digan qué pasó y qué hacer

**Estado:** pendiente · **Tipo:** fix · **Prioridad:** 4 · **Tamaño:** M · **Afecta:** `diff_vs_base`, `File not found`, worktrees, registros

## Problema

En 15 días de registros, 43 de 636 llamadas fallaron: 9 de 49 en `diff_vs_base` y 18 de 136 en `impact`.

1. **Base sin historia común.** 6 de los 9 fallos de `diff_vs_base` son "HEAD and 'origin/main' share no history". La base
   se eligió sola y no se probó ninguna otra.
2. **"File not found" para un archivo que existe** pero no se indexa: excluido, demasiado grande, minificado, `.d.ts` u otro
   lenguaje.
3. **Worktree borrado a medias.** De 5 borrados durante una consulta, 1 mostró un `ENOENT` crudo con una ruta.
4. **Registros sin causa.** En 26 de los 43 fallos solo consta la clase `Error`.

## Diseño

- **Base automática:** si `origin/HEAD` no comparte historia, probar los demás nombres por defecto en el orden actual.
  La respuesta incluye `base.skipped` y una nota. Con `base` o `CODEGRAPH_BASE_BRANCH` no se prueba otra: sigue el error.
  Si ninguna sirve, el error lista las probadas. En un clon superficial se mantiene el aviso actual y no se prueba otra.
- **Archivo no indexado:** cuando falta el nodo, el manager clasifica la ruta con las reglas de `walk.ts` y responde
  `Not indexed: <ruta> (<motivo>)`. Solo se miran rutas dentro de la raíz, también tras resolver enlaces; una de fuera
  sigue dando `File not found`, sin revelar si existe.
- **Worktree a medias:** un `ENOENT` o `ENOTDIR` con ruta dentro del worktree examinado pasa a ser un `WorktreeError`:
  "the worktree changed while being examined; retry".
- **Registros:** los errores de dominio llevan un `code` de una lista fija (`file-not-found`, `not-indexed`,
  `entity-not-found`, `no-merge-base`, …). Para `cypher_read`: `guard`, `parse`, `timeout` o `engine`. Nunca se registra
  la ruta de un worktree, el texto de la consulta ni el mensaje del motor.

## Criterios de aceptación

- [ ] `origin/HEAD` sin historia común y `master` local válido: compara con `master` e informa `skipped`.
- [ ] La misma situación con `base` explícita: error, sin probar otra.
- [ ] Un test por motivo de "Not indexed", más ruta con `..` y enlace que sale del repo.
- [ ] Un `ENOENT` simulado dentro del worktree no muestra la ruta.
- [ ] Todo evento `error` de una herramienta lleva `code`; los tests de registros siguen sin encontrar rutas ni consultas.
