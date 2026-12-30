# Story 009 — Corregir las señales de `estimate_change`

**Estado:** pendiente · **Tipo:** fix · **Prioridad:** 3 · **Tamaño:** M (2 PR) · **Bloquea:** 002 · **Afecta:** `estimate_change`, historial, puerto del almacén

## Problema

1. **Un archivo entero puntúa menos que una función suya.** Sin `name`, el objetivo es el nodo `File`, que no tiene
   complejidad ni exports. Pasa en 32 de los 40 archivos de `src/` con funciones exportadas. `query-guard.ts` da S,
   aunque contiene la función más compleja del repo (39).
2. **Mover un archivo borra su historial.** `git log` corre con `--no-renames`. `src/clients/server.ts` figura con 5
   commits; con `--follow` son 27. Tras mover `src/` a capas, los hotspots y el co-change casi no aportan.
3. **Acoplamiento oculto falso.** `hiddenCoupling` se compara con la lista de dependientes ya cortada en 60: con 75
   dependientes, uno visible en el código salió como oculto.

## Diseño

### PR 1: señales del archivo y acoplamiento

- Método nuevo del puerto, `entitiesIn(repo, files)`. `estimateChange` lo usa con los objetivos sin `name`:
  `maxCyclomatic` es el máximo de sus entidades y `exportedTargets`, cuántas se exportan. `targetLoc` no cambia.
- `impact` separa el cálculo del recorte. `hiddenCoupling` y el puntaje usan las listas completas.

Simulado en este repo: los 32 casos bajan a 0. Las tallas pasan de 11 S, 21 M, 15 L y 1 XL a 7 S, 5 M, 18 L y 18 XL. Los
umbrales siguen sin calibrar; eso es la story 002, que necesita estas señales corregidas.

### PR 2: historial con renames

- `git log` con `-M -z` en lugar de `--no-renames`.
- El registro va de lo nuevo a lo viejo. Al ver `viejo => nuevo`, los commits anteriores de `viejo` se suman al nombre
  actual de `nuevo`. Las cadenas de renames se resuelven igual.
- Un movimiento sin cambios de contenido no cuenta como commit ni como co-change.
- Sube `PROJECTION_VERSION`: el historial vive en el almacén y hay que recargarlo.

Costo medido: 150 ms más por lectura en `repo_a` (1363 a 1513 ms) y nada apreciable en este repo.

## Criterios de aceptación

- [ ] En este repo, ningún archivo puntúa menos que una función exportada suya.
- [ ] Con 75 dependientes y co-change con uno de ellos, `hiddenCoupling` queda vacío.
- [ ] Repo de prueba con `a` a `b` a `c`: `c` suma los commits de los tres nombres.
- [ ] Un nombre reutilizado tras un rename no hereda los commits del archivo anterior.
- [ ] Rutas con espacios, tabuladores y saltos de línea se leen bien con `-z`.
- [ ] `src/clients/server.ts` pasa de 5 a 20 commits o más.
- [ ] El contrato del almacén cubre `entitiesIn`.

## Límites

- Git detecta renames por similitud: un archivo movido y reescrito en el mismo commit cuenta como nuevo.
- Un archivo partido en varios deja su historial solo en el que git considere su continuación.
- Con ramas paralelas, el orden de los commits es aproximado.
