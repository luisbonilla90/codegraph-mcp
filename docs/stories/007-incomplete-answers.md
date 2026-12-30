# Story 007 — Avisar cuando una respuesta está incompleta

**Estado:** pendiente · **Tipo:** fix · **Prioridad:** 2 · **Tamaño:** L (2 PR) · **Afecta:** `tests_for`, `impact`, `estimate_change`, `diff_vs_base`

## Problema

Varias respuestas se cortan sin decirlo, y el agente las toma como completas.

| Caso | Hoy |
| --- | --- |
| 75 tests alcanzan el objetivo | `tests_for`, `impact`, `estimate_change` y `diff_vs_base` listan 60, sin marcar el corte (`truncated: false`) |
| El test está más lejos que la profundidad | `tests_for` devuelve `[]`; `estimate_change` afirma "no test reaches the targets" |
| El nombre no admite llamadas inferidas (`get`, o más de 8 candidatos) | `possibleCallers` da 0, igual que si nadie llamara |
| Cambian archivos que el grafo no cubre | `diff_vs_base` no los menciona |

### Medición: profundidad 4 contra recorrido completo

| Código de producción | Funciones y métodos | Pierden algún test |
| --- | --- | --- |
| `repo_a`, JS/TS | 660 | 303 |
| `repo_a`, Python | 2156 | 82 |
| este repo | 415 | 178 |

El recorrido completo visita como máximo 358 nodos, lejos del límite de 2000 (`MAX_VISITED`).

## Diseño

### PR 1: tests

- Un solo recorrido hasta agotar el grafo o llegar a `MAX_VISITED`. Los dependientes de `impact` se filtran por `depth`;
  los tests usan todo el recorrido, también en `estimate_change` y `diff_vs_base`.
- `impact.summary.depthLimited`: `true` si hay dependientes más allá de `depth`.
- Los tests se ordenan por distancia y luego por ruta: si hay corte, quedan los más cercanos.
- Límite propio para tests, `TEST_CAP = 200`. `LIST_CAP` (60) sigue igual para lo demás.
- `tests_for` pasa de una lista a `{ tests, total, truncated }`.
- `impact`, `estimate_change` y `diff_vs_base` agregan `testsTotal` y `testsTruncated`. En `diff_vs_base`, ese corte
  también activa `truncated` y su nota.
- "no test reaches the targets" solo aparece si el recorrido terminó. Si se cortó: "no test found before the search limit".

### PR 2: inferencia y archivos fuera del grafo

- El indexador marca cada método excluido con `inference: "common-name" | "many-candidates"`. La marca va en el índice
  porque `engines/analysis` no puede importar las listas de `engines/indexing`. Sube `GENERATOR`.
- `impact.possibleCallers.excluded`: objetivos excluidos y motivo. Se omite si no hay ninguno.
- `diff_vs_base.files.outsideGraph`: cantidad de archivos con cambios **confirmados en commits** que el grafo no cubre.
  Se comparan los árboles base y `HEAD` con `ls-tree`; no se usa `git diff` ni se leen esos archivos.

## Cambio incompatible

Los programas que leen `tests_for` como lista deben usar `.tests`. Va en `CHANGELOG.md`.

## Criterios de aceptación

- [ ] Con 75 tests, las cuatro herramientas devuelven los 75. Con 201, devuelven 200, el total 201 y la marca de corte.
- [ ] Una cadena de 8 llamadas hasta el test: `tests_for` lo encuentra e `impact` con `depth: 3` da `depthLimited: true`.
- [ ] Un grafo mayor que `MAX_VISITED` nunca produce "no test reaches the targets".
- [ ] `impact` sobre un método `get` informa `common-name`; con 9 candidatos, `many-candidates`.
- [ ] Un commit que cambia un `.md` y un `.ts` da `outsideGraph: 1`.
- [ ] En `repo_a`, la mediana de `impact` con el índice al día sube como máximo 30 ms.
- [ ] Contrato del almacén, esquemas y `docs/claude-code.md` actualizados.

## Límites

- `outsideGraph` no cuenta cambios sin confirmar.
- Un recorrido completo lista más tests; el orden por distancia ayuda a elegir.
