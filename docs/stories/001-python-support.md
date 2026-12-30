# Story 001 — Soporte para Python en el indexador

**Estado:** implementada y en `main` desde el 2026-12-05 (merge `82c5d32`); la revisión de precisión del PR2 no quedó registrada · **Prioridad:** alta · **Tamaño estimado:** XL (≈ 8–10 días: spike 0,5 d + 3 PR)

## Historia

Como desarrollador que usa Claude Code en los proyectos Python del portafolio,
quiero que codegraph indexe archivos `.py` en el mismo grafo que JS/TS,
para que `impact`, `estimate_change`, `tests_for` y `dependencies` funcionen
en repos Python y en repos mixtos.

## Contexto

- El indexador builtin (`src/ts-indexer.ts`) solo cubre JS/TS (`SOURCE_EXTENSIONS`, `src/walk.ts`).
- Archivos en disco por proyecto, sin `node_modules`, `venv` ni `dist` (foto del 2026-12-04, no se
  recuenta). El indexador solo ve lo que lista git (`gitListFiles`, `src/walk.ts`), que es menos:

  | Proyecto    | .py | JS/TS |
  | ----------- | --- | ----- |
  | repo_a | 927 | 160   |
  | repo-b | 762 | 0     |
  | repo-d      | 535 | 789   |
  | repo-c  | 420 | 1     |
  | repo-e      | 75  | 16    |

- Sin type checker embebible, la resolución de llamadas es heurística: una arista dudosa no se emite.
- Requisitos de partida: `docs/indexer-use-cases.md` §7 (esta story lo acota).

## Decisión técnica

**`web-tree-sitter` + gramática `tree-sitter-python` en WASM.** Descartadas:

- `python3 -I` + `ast` en subproceso: el resultado depende de la versión de Python del host
  (rompe el determinismo) y un error de sintaxis pierde el archivo entero.
- pyright como librería: sin API estable de grafo, pesado.

Condiciones de la opción elegida:

- Versiones exactas en `package.json`. Los dos `.wasm` (runtime y gramática) se copian a `dist/`
  en el build y se cargan desde disco relativo a `import.meta.url`: sin `fetch`, sin build nativo.
  Un test fija el sha256 de ambos.
- La carga es asíncrona y `buildIndex`/`buildIndexFrom` son síncronos: se inicializa una vez por
  proceso (`await`) en sus tres callers (`src/sync.ts`, `src/indexer.ts`, `src/base-index.ts`),
  solo si hay algún `.py`.
- El indexador Python lee por `IndexInput.fs`, nunca del disco directo: el índice base se
  construye desde objetos git (`src/base-index.ts`).
- Solo builtin. El camino `binary` (`src/mirror.ts`, macOS) no cambia.

**Decisiones cerradas (2026-12-04):**

- Versiones: `web-tree-sitter` `0.25.10` (dependency; API `import { Parser, Language }`,
  `Parser.init({ locateFile })`, `Language.load(path)`) y `tree-sitter-python` `0.25.0`
  (devDependency; solo se usa su `tree-sitter-python.wasm`, que el paquete trae precompilado).
  El build (`tsup.config.ts`, `onSuccess`) copia `tree-sitter.wasm` y `tree-sitter-python.wasm` a `dist/`.
  Si un bump futuro deja de traer el `.wasm`, se puede vendorizar con test de sha256 y nota de origen.
- `repo-c/src/python` queda como `external` en v1 (ver Riesgos).
- La muestra de precisión del PR2 se reporta; no es umbral de merge. Los fixtures son el gate.

**Spike (0,5 día, antes del PR1).** Go si se cumple todo; si no, la story vuelve a refinamiento
(no hay plan B con `ast`):

1. El paquete npm de la gramática trae el `.wasm` precompilado.
2. `dist/index.js` carga la gramática y parsea en Node 18 sin red.
3. Parsear (sin resolver) los `.py` listados por git de `repo-b`, `repo_a` y
   `repo-c` tarda ≤ 5 s en total en la máquina de desarrollo.
4. `dist/` crece ≤ 3 MB.

## Alcance (v1)

1. **Descubrimiento** (`src/walk.ts`):
   - `.py` entra en `SOURCE_EXTENSIONS`. `.pyi` entra solo para que `classifyPath` devuelva
     `declaration`, como `.d.ts`: sale en `stats.skipped` y no se indexa.
   - `EXCLUDED_DIRECTORIES` ya cubre `venv`, `env`, `site-packages`, `__pycache__` y `build`; la
     regla de directorios con punto cubre `.venv` y `.tox`. Solo se añade el sufijo `.egg-info`.
   - Tamaño máximo y detección de minificado se aplican igual.
2. **Entidades** (`EntityKind` existentes; ids, ordinales y forma de `data` compartidos tras #10):
   - `def`/`async def` dan Function; `class` da Class; un `def` hijo directo del cuerpo de una
     clase (también bajo `if`/`try` dentro de ese cuerpo) da Method, con o sin decoradores.
   - `qname` = cadena de contenedores: `Clase.metodo`, `outer.inner`, `Clase.metodo.inner`.
     Un `def` dentro de función o método es Function.
   - `if` (también `if TYPE_CHECKING:`), `try` y `with` no crean scope ni prefijo de `qname`.
   - Mismo `(kind, qname)` repetido en un archivo (`@overload`, getter/setter de una property,
     ramas `if/else`, redefiniciones): ordinal 0, 1, 2… en orden de aparición.
     `id = stableId(repo, path, kind, qname, ordinal)`, igual que hoy.
   - Rango: de la línea del primer decorador a la última línea del cuerpo.
   - `exported`: entidad de nivel de módulo cuyo nombre no empieza por `_`. El resto no lleva el flag.
   - `module` no cambia: lo calcula `moduleOf` (`src/projection.ts`) por ruta.
3. **Imports** (arista `Import` File → File, como hoy):
   - Formas: `import a.b`, `import a.b as c`, `from x import y`, `from . import z`,
     `from ..pkg import y`, `from x import *` (la arista se emite; los nombres no se ligan).
   - Resolución por ruta: `a.b` → `<raíz>/a/b.py` o `<raíz>/a/b/__init__.py`. Raíces: el repo y
     `src/`, en ese orden. No se exige `__init__.py` en los directorios intermedios.
   - `from x import y`: si `x/y.py` existe, apunta a ese archivo; si no, al archivo de `x`.
   - Absoluto que no resuelve: su primer segmento va a `data.external` del File (ordenado). La
     stdlib no se distingue de terceros.
   - Relativo que no resuelve o que sube por encima de la raíz del repo: sin arista, suma a
     `stats.unresolvedImports`.
   - Los imports dentro de funciones o de `if TYPE_CHECKING:` cuentan igual.
4. **Llamadas** (arista `Call` con `data.line`; el origen es la entidad contenedora, o el File
   en el nivel de módulo, incluido `if __name__ == "__main__":`):
   - `f()`: nombre local del scope contenedor, del módulo o importado con `from x import f`.
   - `mod.f()` con `mod` importado del repo.
   - `self.m()` y `cls.m()`: la clase y luego sus bases resueltas en el repo, en profundidad e
     izquierda a derecha. `super().m()`: lo mismo empezando por las bases.
   - `Clase()`: `Call` al nodo Class con `data.new: true`, como en `src/ts-indexer.ts`.
   - Nombre con varias definiciones en el mismo scope: la última.
   - Sin arista: receptor importado externo o nombre no ligado en el módulo (builtins) suman a
     `externalCalls`; todo lo demás (`x.m()`, `self.a.m()`) suma a `unresolvedCalls`.
5. **Herencia:** `class A(B, C)` da un `Inheritance` por base resuelta en el repo (`EXTENDS` en la
   proyección); los keywords (`metaclass=`) no cuentan. Un método con el mismo nombre que uno de
   una base resuelta da `Override` (`OVERRIDES`).
6. **Métricas:** `loc`, `fanIn`, `fanOut` con el código compartido. `cc` = 1 + `if`, `elif`,
   expresión condicional, `for`, `while`, `except`, `case`, `and`/`or`, `if` de comprehension
   (equivalente a `cyclomatic` de `src/ts-indexer.ts`; `with` no suma).
7. **Tests** (flags de File, reglas por lenguaje, sin variable de entorno; ver #9):
   - `isTest`: lo que ya marca `TEST_FILE` (`test/`, `tests/`) más `test_*.py`, `*_test.py` y
     `conftest.py`.
   - `testEntry`: `test_*.py` y `*_test.py`. `conftest.py` no. El fallback de #9 (sin entries,
     todo `isTest` es entry) se evalúa por lenguaje.
8. **Errores de sintaxis:** se indexan las entidades fuera de los nodos `ERROR` del árbol. Una
   entrada por archivo en `stats.syntaxErrors` con mensaje fijo `syntax error at line N`, sin
   texto del archivo.
9. **Integración:**
   - Un solo grafo por repo; cada archivo va a su indexador por extensión, con el mismo ordenado final.
   - `GENERATOR` sube un número respecto al que deje #9. Eso fuerza el reindexado
     (`src/sync.ts`, "indexer changed") e invalida la cache del índice base (`src/base-index.ts`).
   - `PROJECTION_VERSION` no cambia: no hay columnas ni relaciones nuevas.
   - Freshness: el manifest sale de `walkSources` (`manifestOf`, `src/sync.ts`): incluye `.py` con el punto 1.

## Fuera de alcance

Para v1.1 (otra story, con los números del PR2 en la mano):

- Raíces declaradas en `pyproject.toml`/`setup.py` y otras como `src/python/` (`repo-c`).
- `__all__` y ligado de nombres de `from x import *`.
- Aristas `Reference` (callbacks), inferencia local `x = Foo(); x.bar()` y MRO C3 exacto.
- `isTest` a nivel de entidad (`test_*`, `Test*`): hoy el flag es de File y la proyección lo
  copia a sus entidades (`src/projection.ts`).

Descartado:

- Lambdas como entidades y propiedad `language` en los nodos.
- Agrupar `qa/` o `tools/` en un `module` propio: `moduleOf` ya usa el primer segmento de la ruta.
- Llamadas dinámicas (`getattr`, `importlib`, despacho por diccionario) y aristas entre lenguajes.
- Cython, notebooks `.ipynb` y Python 2 (lo que no parsee es error de sintaxis).

## Entrega: tres PR en orden, cada uno mergeable solo

Común a los tres: `npm test`, `npm run typecheck`, biome y `npm run test:coverage` (98/97/100 sobre
`src/`) en verde; el índice de un fixture solo JS/TS no cambia byte a byte salvo `generator`.

**PR1 — descubrimiento, entidades e imports (≈ 3 días).** Alcance 1, 2, 3, 6 (sin fan), 8, 9.

- [x] `test/py-indexer.test.ts`: un fixture por regla de los puntos 2, 3 y 8, con ids, `qname`,
      rangos, `external` y `stats` esperados.
- [x] Fixture mixto (`.py` + `.ts`): un solo índice con File de ambos lenguajes.
- [x] Determinismo: dos corridas dan el mismo JSON byte a byte con `stats.ms` = 0.
- [x] `test/base-index.test.ts`: un commit con `.py` da el mismo índice desde objetos git que
      desde el árbol de trabajo.
- [x] `test/sync.test.ts`: editar un `.py` reindexa con razón `files changed`.
- [x] `test/walk.test.ts`: `.pyi` sale en `skipped` como `declaration`; `x.egg-info/` se excluye.

**PR2 — llamadas, herencia y override (≈ 3 días).** Alcance 4, 5 y fan-in/out.

- [x] Un fixture por regla del punto 4 y del 5, incluido un caso negativo por cada forma que
      debe quedar sin arista.
- [x] `impact` y `dependencies` sobre el fixture devuelven los archivos esperados (test e2e).
- [x] `node dist/index.js --sync <repo>` sale con 0 en `repo-b`, `repo_a` (mixto) y `repo-c`.
- [x] Reportado en la descripción del PR, sin umbral: por repo, `Call`, `unresolvedCalls`,
      `externalCalls`, `unresolvedImports`, y `ms`/`rssMB` del evento `index.build` del log.
- [ ] Muestra de precisión, reportada: por repo, las 30 aristas `Call` con origen en un `.py` de
      menor `sha256(source_id + target_id)`. La etiqueta quien revisa el PR, no el autor.
      Correcta = en `data.line` del origen hay una llamada cuyo destino real es la entidad
      destino. Cada arista incorrecta se arregla con su fixture o se documenta como límite.

Contadores del PR2 (medidos con `--sync`):

| repo | Call | unresolvedCalls | externalCalls | unresolvedImports | ms | rssMB |
|------|------|-----------------|---------------|-------------------|----|-------|
| repo-b | 1979 | 3374 | 2118 | 0 | 322 | 195 |
| repo_a | 1526 | 10467 | 4371 | 2 | 1105 | 256 |
| repo-c | 2134 | 12911 | 11657 | 1 | 978 | 261 |

Muestra de precisión: los archivos de muestra están pendientes de etiquetado humano (no es umbral de merge).

**PR3 — tests y documentación (≈ 2 días).** Alcance 7.

- [x] Fixtures: `test_a.py` y `b_test.py` son `isTest` y `testEntry`; `conftest.py` y
      `tests/helpers.py` son `isTest` y no entry; fallback por lenguaje en un fixture mixto.
- [x] `tests_for` sobre un módulo del fixture devuelve solo entries, incluido el que llega por un helper.
- [x] `README.md`, `docs/claude-code.md`, `CLAUDE.md` y la descripción de `cypher_read`
      (`src/server.ts`) dicen qué cubre Python y los límites del punto 4; ninguno dice
      "JS/TS only". `docs/indexer-use-cases.md` §7 queda igual que el Alcance.
- [x] Rendimiento: el `ms` de `index.build` en `repo_a` no supera en más de un 25% al
      reportado en el PR2.

## Riesgos

- `self.x.m()` sin tipos limita `impact` en código muy orientado a objetos. Mitigación: los
  contadores del PR2 lo miden; la respuesta es v1.1, no ampliar v1.
- Un paquete del repo fuera de las dos raíces (`repo-c/src/python`) queda como `external`.
  Mitigación: se ve en `unresolvedImports`/`external` del reporte del PR2.
- #10 mueve el código que se reutiliza: el PR1 no empieza hasta que #9 y #10 estén en `main`.
