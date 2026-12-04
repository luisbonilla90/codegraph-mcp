# Story 001 — Soporte para Python en el indexador

**Estado:** pendiente · **Prioridad:** alta · **Tamaño estimado:** L (≈ 5–8 días)

## Historia

Como desarrollador que usa Claude Code en los proyectos Python del portafolio,
quiero que codegraph indexe archivos `.py` con la misma calidad que JS/TS,
para que `impact`, `estimate_change`, `tests_for` y `dependencies` funcionen
en repos Python y en repos mixtos (Python + JS/TS).

## Contexto

- Hoy el indexador builtin (`src/ts-indexer.ts`) solo cubre JS/TS.
- Archivos fuente por proyecto, sin contar `node_modules`, `venv` ni `dist`:

  | Proyecto | .py | JS/TS |
  |---|---|---|
  | repo_a | 927 | 160 |
  | repo-b | 762 | 0 |
  | codebase | 535 | 789 |
  | repo-c | 420 | 1 |
  | repo-e      | 75 | 16 |

- Python no tiene un type checker embebible equivalente al compilador de TS. La resolución
  de llamadas será heurística, así que hay que medir su precisión y no suponerla.
- Requisitos de partida: `docs/indexer-use-cases.md` §7.

## Decisión técnica (resolver en el primer día con un spike)

| Opción | A favor | En contra |
|---|---|---|
| **`web-tree-sitter` + `tree-sitter-python` (WASM)** (recomendada) | Corre en el mismo proceso de Node, sin build nativo. Tolera errores de sintaxis (indexa parcial). El resultado no depende de la versión de Python del host. | El resolver hay que escribirlo a mano. Suma ~1–2 MB de WASM al bundle. |
| `python3 -I` con un script `ast` en un subproceso | Gramática exacta y sin dependencias npm. | Un error de sintaxis tumba el archivo entero. Depende de la versión de Python instalada (hoy 3.12.3) y abre un subproceso. |
| pyright como librería | Resolución semántica real. | No tiene una API estable de grafo; es pesado y lento en repos grandes. |

Ninguna opción ejecuta ni importa código del repo. Esa regla no se negocia.

## Alcance

1. **Descubrimiento:** `SOURCE_EXTENSIONS` incluye `.py` y `.pyi`; los `.pyi` se tratan como
   declaraciones y se omiten. Se excluyen `venv`, `.venv`, `env`, `site-packages`,
   `__pycache__`, `*.egg-info`, `.tox` y `build`.
2. **Entidades:**
   - `def` y `async def` dan Function; `class` da Class; las funciones dentro de una clase
     dan Method.
   - `@property`, `@staticmethod` y `@classmethod` dan Method.
   - Las funciones anidadas se cualifican como `outer.inner`.
   - Lambdas asignadas a un nombre dan Function.
3. **Imports:**
   - Formas cubiertas: `import a.b`, `import a as b`, `from x import y`, `from . import z`,
     `from ..pkg import *`.
   - Resuelve paquetes con `__init__.py`, namespace packages, y raíces `src/` o la que
     declare `pyproject.toml`.
   - Un import que no resuelve dentro del repo se guarda como paquete externo en `data.external`.
4. **Llamadas:** el resolver es por scopes:
   - Nombre local o del módulo.
   - Nombre importado.
   - `mod.f()`.
   - `self.m()` y `cls.m()`, buscando en la clase y luego en sus bases por MRO.
   - `super().m()`.
   - `Clase()`, que se trata como llamada al constructor.

   Lo que no resuelve suma a `unresolvedCalls` y no genera una arista inventada.
5. **Herencia:** `class A(B, C)` da dos Inheritance; los keywords como `metaclass=` no cuentan.
   Un método que redefine uno de una base da Override.
6. **Métricas:** LOC, complejidad ciclomática (if, elif, for, while, except, with, and/or,
   comprehension-if, match-case), `exported` (nombre sin `_` o listado en `__all__`), `isTest`.
7. **Tests:** se marcan `test_*.py`, `*_test.py`, `tests/`, `conftest.py`, y funciones `test_*`
   o clases `Test*`.
8. **Repos mixtos:** un solo grafo por repo. El indexador elige el lenguaje por extensión y
   el `generator` lo refleja (`codegraph-builtin/2`).
9. **Freshness:** el manifest incluye `.py` (`src/sync.ts`); no requiere más cambios.

## Criterios de aceptación

- [ ] `scripts/claude-register` funciona en `repo-b`, `repo-c` y `repo_a`
      sin errores.
- [ ] `impact` y `estimate_change` devuelven resultados con sentido en esos repos. Para
      comprobarlo, revisar a mano 10 entidades por repo comparando con grep.
- [ ] **Precisión de llamadas.** Sobre una muestra de 100 aristas `CALLS` revisadas a mano,
      al menos el 95% son correctas.
- [ ] **Cobertura de llamadas.** Al menos el 70% de las llamadas internas resuelven. El
      denominador es `resolved + unresolvedCalls`, sin contar las llamadas externas.
- [ ] **Errores de sintaxis.** Un archivo con un error de sintaxis se indexa en parcial,
      aparece en `stats.syntaxErrors` y no aborta el indexado.
- [ ] **Rendimiento.** `repo_a` completo (~1.100 archivos) indexa en menos de 15 s y
      menos de 1 GB de RSS.
- [ ] **Repo mixto.** En `repo-d`, un repo mixto, los nodos Python y TS conviven en el grafo.
- [ ] **Determinismo.** Dos corridas seguidas producen un JSON byte a byte idéntico.
- [ ] **Tests.** Hay un `test/py-indexer.test.ts` con fixtures por caso de §7 de
      `indexer-use-cases.md`, y el gate de cobertura del proyecto no baja.
- [ ] **Documentación.** README, `docs/claude-code.md` y `CLAUDE.md` ya no dicen "JS/TS only".

## Fuera de alcance

- Inferencia de tipos: `x = Foo(); x.bar()` puede quedar sin resolver en v1.
- Llamadas dinámicas: `getattr`, `importlib` y el despacho por diccionarios.
- Aristas entre lenguajes, como Python ↔ JS por HTTP.
- Cython, notebooks `.ipynb` y Python 2.

## Riesgos

- La resolución de `self.x.m()` sin tipos limita el `impact` en código muy orientado a objetos.
  Mitigación: medir con las muestras y documentar el límite.
- Los repos con muchos scripts sueltos (`repo-c/qa`) generan ruido. Mitigación: los
  scripts de `qa/` y `tools/` se agrupan en su propio `module`.

## Tareas

1. Spike: comparar tree-sitter WASM con `ast` sobre `repo-b` (tiempo, tolerancia a
   errores y tamaño del bundle) y decidir.
2. Walker y entidades, con sus tests.
3. Resolver de imports (paquetes, relativos, `__all__`).
4. Resolver de llamadas y herencia con MRO.
5. Métricas y detección de tests.
6. Integrar en `runBuiltinIndexer` y `generator` para repos mixtos.
7. Medir la precisión y la cobertura de llamadas en los 3 repos y ajustar.
8. Actualizar la documentación y registrar los repos Python.
