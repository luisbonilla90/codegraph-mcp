# Story 002 — Calibrar `estimate_change` con el historial real

**Estado:** pendiente ([009](009-estimate-signals.md), que la bloqueaba, está hecha) · **Prioridad:** media · **Tamaño estimado:** M (≈ 3–5 días)

## Historia

Como desarrollador que pide a Claude Code estimar un cambio,
quiero que el tamaño S/M/L/XL de `estimate_change` esté calibrado contra cambios reales del repo,
para poder confiar en la estimación y no solo en las señales crudas.

## Contexto

- `estimateChange` (`src/engines/analysis/queries.ts`) suma puntos fijos. Las reglas son:

  | Señal | Puntos |
  |---|---|
  | Archivos dependientes: >15 / 6–15 / 3–5 | +3 / +2 / +1 |
  | Módulos cruzados: ≥2 / 1 | +2 / +1 |
  | API exportada usada fuera de su módulo | +1 |
  | Complejidad ciclomática: ≥20 / ≥10 | +2 / +1 |
  | Ningún test alcanza el objetivo | +1 |
  | ≥10 commits | +1 |
  | Acoplamiento oculto por co-change | +1 |

  Luego asigna el tamaño por puntaje: ≤1 S, ≤3 M, ≤5 L, y el resto XL.
- Los pesos y umbrales son intuición. La respuesta ya lo avisa (`"Heuristic size is uncalibrated"`).
- Las señales ya existen en el grafo. Lo que falta es una "verdad" contra la cual ajustarlas.

## Definición de "tamaño real" de un cambio

Para cada commit histórico que no sea merge, y que toque al menos una entidad:

- **Archivos tocados** y **líneas cambiadas**: salen de `git log --numstat`.
- **Retrabajo**: commits en los 14 días siguientes que tocan los mismos archivos y cuyo mensaje
  coincide con `/fix|bug|revert|hotfix/i`. El mensaje se usa solo en memoria y nunca se guarda.
- El tamaño real S/M/L/XL sale de los cuartiles de una combinación de esos tres valores,
  calculados por repo. Como es relativo al repo, un repo grande no se vuelve "todo XL".

## Método

1. **Dataset:**
   - Por cada commit, mapear los hunks del diff (`git diff -U0 <parent> <commit>`) a las
     entidades tocadas, usando los rangos de línea del grafo.
   - Calcular las señales de `estimate_change` para esas entidades.
   - v1 usa el grafo de HEAD como aproximación del estado del padre. Ese sesgo queda
     documentado y medido en el punto 4.
2. **Ajuste:**
   - Buscar sobre la rejilla de pesos (0–3) y umbrales que maximice
     *exact-or-adjacent accuracy*, con validación temporal: entrenar con el 80% más antiguo
     y validar con el 20% más reciente.
   - Nada de ML pesado: el resultado tiene que seguir siendo explicable.
3. **Baseline:** comparar con un modelo trivial que solo cuenta los archivos dependientes.
   Si la calibración no le gana, se publica el baseline.
4. **Control del sesgo:** en un repo, re-indexar 5 snapshots históricos reales y comparar
   sus señales con las aproximadas por HEAD.

## Alcance

- Un comando `codegraph-mcp --calibrate <dir>` que construye el dataset, ajusta los
  parámetros y escribe `<indexDir>/<repoHash>.calibration.json` con:
  - versión, `generator` y head;
  - pesos y umbrales;
  - métricas de validación;
  - n de commits.
- `estimate_change` usa la calibración del repo si existe. Si no, usa una calibración global
  (el promedio de los repos calibrados) y, como último recurso, la heurística actual. La
  respuesta incluye:
  - `calibration: "repo" | "global" | "none"`;
  - `accuracy` (la exact-or-adjacent medida en validación);
  - `n`.
- La calibración guarda solo números: nada de mensajes, autores ni código.

## Criterios de aceptación

- [ ] **Repos calibrados:** al menos 3. Candidatos: `codegraph-mcp`, `repo-f`,
      `repo-d` y, después de 001, `repo_a` y `repo-b`. Solo cuentan los repos
      con ≥150 commits útiles; los demás se reportan como "datos insuficientes" y no fallan.
- [ ] **Precisión:** en validación temporal, exact-or-adjacent ≥ 80%.
- [ ] **Correlación:** Spearman(puntaje, tamaño real) ≥ 0,4.
- [ ] **Contra el baseline:** la calibración le gana al baseline de solo archivos dependientes
      en al menos 2 de los 3 repos.
- [ ] **Informe:** `--calibrate` imprime, por cada señal, su peso y su aporte. Sirve para
      eliminar las señales que no aportan.
- [ ] **Recalibración:** es idempotente y determinista. Mismo HEAD, mismo JSON.
- [ ] **Tests:** dataset sintético con un repo git de fixture y correlación conocida, un caso
      sin calibración (fallback) y un caso con datos insuficientes.
- [ ] **Documentación:** `docs/claude-code.md` explica cómo leer `calibration`, `accuracy`
      y el tamaño.

## Fuera de alcance

- Estimar horas o días: solo se estima el tamaño relativo.
- Usar datos de PRs o issues de GitHub. Solo se usa git local, sin red.
- Recalibrar en cada sync. La calibración se corre a mano o cuando HEAD avanza más de N commits.

## Riesgos

- **Poco historial:** muchos repos del portafolio tienen pocos commits, o commits gigantes
  de importación. Mitigación: filtrar los commits con más de 50 archivos y caer en la
  calibración global.
- **Sesgo por usar HEAD:** las señales de HEAD no son las que había cuando se hizo el cambio.
  Mitigación: medirlo con el control de snapshots (punto 4 del método).
- **Tamaño real ruidoso:** los commits no equivalen a features.
  Mitigación: agrupar los commits consecutivos del mismo autor que toquen el mismo módulo
  dentro de un margen de 24 h. Solo se usa el hash del autor.

## Tareas

1. Medir los commits útiles por repo y elegir los repos de calibración.
2. Construir el dataset (diff a entidades, señales y tamaño real).
3. Búsqueda en rejilla con validación temporal y baseline.
4. Comando `--calibrate` y archivo de calibración.
5. Integrarlo en `estimateChange`, con fallbacks y campos nuevos.
6. Control de sesgo con snapshots.
7. Tests y documentación.
