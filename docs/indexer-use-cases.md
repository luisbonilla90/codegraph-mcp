# Casos de uso: indexador propio (reemplazo del binario `graph`)

Casos que debe cubrir un indexador propio que reemplace al binario `graph` (upstream v0.1.0).
Sirven como lista de requisitos y como base de los tests. Los marcados "(decidirlo)" son
decisiones de diseño pendientes: documentar la elección junto con su test.

## 1. Descubrimiento de archivos

- Recorre todo el repo, no solo lo alcanzable desde una entry.
- Excluye las carpetas que empiezan con `.` (`.git`, `.claude`…), también cuando se llega a ellas por symlink.
- Excluye `node_modules`, `target`, `dist`, `build`, `__pycache__`, `venv`. Opcional: respetar `.gitignore`.
- Symlink a archivo dentro del repo: se indexa una sola vez, sin duplicar.
- Symlink a una carpeta fuera del repo: se ignora, para no filtrar código ajeno.
- Ciclo de symlinks (`a -> .`): termina sin colgarse.
- Symlink roto: se ignora sin error.
- Archivos binarios, minificados o enormes: se omiten por tamaño o heurística y se reporta cuáles.
- Encoding: UTF-8 con BOM, Latin-1 y bytes inválidos no rompen el indexado.
- Rutas con espacios, unicode, comillas o `\`.
- Repo vacío: grafo con solo la carpeta raíz.
- Fichero sin permiso de lectura: se omite y se avisa.

## 2. Estructura (Folder / File)

- Nodo `Folder` raíz con `name: ""` y `path` absoluto.
- Cada carpeta y archivo con `name` relativo al repo y `parent_id` correcto.
- `children` de una carpeta: sus subcarpetas y archivos.
- `children` de un archivo: solo las entidades de primer nivel (no los métodos), igual que el binario actual.
- `file_id` de cada entidad apunta a su archivo, aunque esté anidada.

## 3. JavaScript / TypeScript: entidades

Para cada una, nodo con `type`, `name`, `start`/`end` (base 0, mismas líneas que el binario) y `parent_id`:

- `function f(){}`, `export function`, `export default function` (anónima y con nombre).
- `const f = () => {}`, `const f = function(){}`, `let`/`var`.
- `async function`, `function*`, `async *gen`.
- `class C {}`, `export default class`, class expression (`const C = class {}`).
- Métodos, getters/setters, `static`, `#private`, `constructor`, propiedades flecha (`m = () => {}`).
- Funciones anidadas: hijas de su función contenedora, no del archivo.
- TS: `interface`, `type` alias, `enum`, `abstract class`, `namespace`/`module`, `declare`.
- TS: overloads de funciones y métodos: una sola entidad o una por firma (decidirlo y documentarlo).
- Decoradores: no alteran `start` (o lo incluyen, de forma consistente).
- `.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts`, `.tsx`.
- `.d.ts`: indexar solo las declaraciones, o excluirlo (decidirlo).
- JSX/TSX: los componentes como funciones; `<Comp />` cuenta como `Call` a `Comp`.
- `.vue`/`.svelte`: fuera de alcance, o extraer el `<script>` (decidirlo).

## 4. JS/TS: imports y resolución

Nodo `Import` + link `ImportSource` al archivo destino:

- `import x from`, `import { a as b }`, `import * as ns`, `import type`, side-effect `import "./x"`.
- `export { a } from`, `export * from` (barrels) y su re-export transitivo.
- `require("./x")`, `const { a } = require()`, `import("./x")` dinámico con string literal.
- Resolución: extensión implícita, `index.ts`, `.js` que apunta a `.ts` (ESM con TS), `tsconfig` `paths`/`baseUrl`, `package.json` `exports`/`imports`, workspaces/monorepo.
- Import de paquete externo (`react`): nodo `Import` sin link a archivo, o hacia un nodo `External` (decidirlo).
- Import que no resuelve: se registra, sin error.
- Import dinámico con expresión variable: se ignora.
- Ciclos de imports A↔B: no hay recursión infinita.

## 5. JS/TS: llamadas (`Call`)

- Llamada local: `foo()` dentro de `bar` crea `bar → foo` con `data.call: "foo"`.
- Llamada a import: `x()` resuelve a la entidad del archivo destino, atravesando barrels y alias (`import { a as b }`).
- Namespace: `ns.fn()` resuelve a `fn` del módulo.
- `this.m()` y `super.m()` resuelven al método de la clase o de la superclase.
- `new C()` crea `Call` o `Instantiation` hacia `C` (decidirlo).
- Llamada en el top-level del módulo: el origen es el archivo.
- Callbacks: `arr.map(fn)` cuenta como referencia, no como llamada (decidirlo).
- Shadowing: un `foo` local que oculta al importado resuelve al local.
- Dos funciones con el mismo nombre en archivos distintos: cada llamada apunta a la correcta. Este es el caso que el binario actual probablemente falla.
- Llamada a método de una instancia sin tipo conocido: link `MayCall` por nombre, aparte de `Call`, o ninguno (nombre
  estándar o más de 8 candidatos). Ver `docs/stories/004-inferred-calls.md`.
- Recursión: `f → f`.
- Optional call `a?.()` y tagged templates.

## 6. JS/TS: herencia e implementación

- `class B extends A`: `Inheritance`, con `A` local o importada.
- `extends ns.A` y `extends mixin(A)`, este último no resoluble.
- TS `implements I, J`: un link `Implementation` por cada interfaz.
- `interface I extends J`: `Inheritance`.

## 7. Python (tree-sitter)

> Alcance v1: `docs/stories/001-python-support.md`. Lo no listado en la story (p. ej. `from ..pkg import *` ligando
> nombres, re-exports por `__init__`, inferencia de tipos) queda fuera de v1. Los tipos que el código declara se
> resuelven desde `docs/stories/010-python-simple-types.md` (ver más abajo).

- `def`, `async def`, `class`, métodos y funciones anidadas.
- Decoradores (`@property`, `@staticmethod`) con un rango consistente.
- `import a`, `import a.b as c`, `from x import y`, `from . import z`, `from ..pkg import *` (la arista se emite; los nombres no se ligan).
- Resolución de imports relativos y de paquetes (`__init__.py`); raíces: el repo y `src/`.
- `class A(B, C)` da dos `Inheritance`; `class A(metaclass=M)` no cuenta.
- Llamadas: `f()`, `self.m()`, `cls.m()`, `super().m()`, `mod.f()`, `Clase()`. Los parámetros llamados quedan sin resolver.
- Tipo del receptor, solo cuando el código lo dice: `x.m()` y `self.a.m()` dan `Call` con anotación (`Gate`,
  `Gate | None`, `Optional[Gate]`, `"Gate"`), constructor (`x = Gate()`, `Gate().m()`), `with Gate() as x` si
  `__enter__` devuelve `self` (no `async with`), o `self.a = p` con `p` anotado. El método debe ser un método (no una
  property ni un atributo) de la clase o de sus bases. En otro caso la llamada queda como antes (`MayCall` por nombre).
  - Sin análisis de flujo: un nombre tiene un tipo en toda la función (un atributo, en toda la clase) o ninguno. Dos
    tipos o cualquier ligadura que no se entiende (`for`, desempaquetado, walrus, `+=`, `global`, `nonlocal`,
    `except as`, `del`, `lambda`, `match`) lo dejan sin tipo. `None` no cuenta.
  - Atributos: cuentan las asignaciones `self.a` / `cls.a` de todos los métodos y las del cuerpo de la clase
    (anotaciones como `a: Gate` incluidas), en la clase y sus bases. Una subclase no da tipo a su base, solo puede
    contradecirlo (las subclases de archivos de test no cuentan para una clase de producción).
  - Las asignaciones desde fuera de la clase (`obj.a = ...`, `setattr`) no se leen: el tipo es el que declara la clase.
  - Sin tipo: clases `Protocol`, genéricos, uniones, tipos de retorno, `isinstance` y archivos con errores de sintaxis.
- `if __name__ == "__main__":` con sus llamadas en el top-level.
- Errores de sintaxis: indexado parcial, sin abortar.

## 8. Rust (tree-sitter)

- `fn`, `struct`, `enum`, `trait` (como `Interface`), `impl` y sus métodos, `mod`.
- `impl T for S` da `Implementation` de `S` hacia los métodos y `data.interface_id` hacia `T`, como el binario.
- `use crate::a::b`, `use super::*`, `mod x;` resuelto a `x.rs` o `x/mod.rs`.
- Llamadas: `f()`, `self.m()`, `S::new()`, `module::f()`.
- Macros (`println!`): se ignoran o se registran como `Call` a la macro (decidirlo).
- Funciones genéricas y lifetimes: no afectan al nombre.

## 9. Formato de salida (compatibilidad)

- JSON `{path, nodes, links}`, compatible con `src/clients/index.ts`, así las tools funcionan sin cambios.
- Campos de nodo: `id`, `name`, `type`, `file_id`, `parent_id`, `path` (Folder/File), `data.children`, `data.start`/`data.end`.
- Links: `source_id`, `target_id`, `type`, `data`.
- Sin `data.content`, para que el índice no guarde código fuente.
- Determinista: mismo repo da el mismo JSON byte a byte. IDs estables (hash de ruta + nombre + línea, no UUID aleatorio) y orden estable.
- Sin links colgantes: cada `source_id`/`target_id` existe.
- Sin links duplicados.

## 10. Incremental

- Reindexar sin cambios no reparsea nada (caché por hash de contenido).
- Archivo modificado: solo se reparsea ese archivo, y se recalculan los links que entran y salen de él.
- Archivo borrado: desaparecen sus nodos y los links hacia él.
- Archivo renombrado: igual que borrar y crear.
- Cambio en `tsconfig` o `package.json`: invalida la resolución de imports.
- La caché corrupta se detecta y se reconstruye.
- El resultado incremental es idéntico al de un indexado completo. Este es el test clave para cualquier refactor.

## 11. Seguridad y privacidad

- Cero acceso a red, verificable bajo `sandbox-exec`.
- Solo escribe en el directorio de índices; índice con permisos 0600 y carpeta 0700.
- No ejecuta código del repo: nada de `require` de configs como `webpack.config.js`, y sin plugins de Babel.
- Recibe un entorno mínimo, sin heredar tokens.
- Un repo malicioso (rutas `../`, symlinks hacia `/etc`, archivos gigantes) no escapa del repo ni agota la memoria.
- Límites de tamaño por archivo y de tiempo total, con un error claro al excederlos.

## 12. Robustez y errores

- Un archivo con error de sintaxis no aborta el indexado: se registra en un `errors[]` y se sigue.
- Lenguaje no soportado: el archivo aparece como `File` sin hijos, o se omite (decidirlo).
- Escritura atómica (tmp + rename): un lector nunca ve un índice a medias.
- Indexados concurrentes del mismo repo: no se corrompen entre sí.
- Indexados concurrentes de repos distintos: no se contaminan.
- Si se interrumpe (SIGTERM o timeout), no deja temporales.

## 13. Rendimiento (benchmarks, no tests de igualdad)

- Tiempo y memoria pico en repos de 1k, 10k y 100k archivos, comparados con el binario actual.
- Paralelismo por archivo (worker threads), con el mismo resultado que en un solo hilo.
- Tamaño del índice frente al actual (sin `content` debería bajar mucho).

## 14. Tools MCP (contrato)

- `list_file_entities`: resultado ordenado por `start`, `end`, `name`.
- `list_entity_relationships`: con varias entidades del mismo nombre en el archivo (por ejemplo dos `run`), devuelve las de todas, o pide desambiguar con línea (decidirlo).
- Mensajes de error estables: `File not found`, `Not indexed`, `Entity not found`, `Index not found`, `Index file is malformed`.
- Tras reindexar, las consultas ven los datos nuevos (sin caché vieja).

## 15. Golden tests

- Un repo de fixtures por lenguaje con el JSON esperado versionado.
- Comparar el binario actual contra el nuevo en los mismos fixtures, con salida normalizada, y documentar las diferencias esperadas (ganancias de precisión).
