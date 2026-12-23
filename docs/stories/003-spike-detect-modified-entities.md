# Spike 003 — Detectar entidades "modificadas" sin guardar código fuente

**Estado:** hecho (ver "Definición final") · **Tipo:** spike (timebox 2 días) · **Bloquea:** la tool `diff_vs_base` (base = merge-base)

## Pregunta

¿Cómo saber que una función, método o clase cambió entre dos índices (base y rama) si el índice no
guarda código fuente?

## Por qué hoy no se puede

- Solo los nodos `File` tienen `sha` (16 hex del texto del archivo, `src/ts-indexer.ts`).
- Las entidades guardan `start`, `end`, `loc`, `cc`, `exported`, `fanIn`, `fanOut`. Ninguno sirve:
  cambiar firma y cuerpo de una función y agregar dos líneas en blanco arriba deja el mismo id, `loc`
  y `cc`; solo se mueven `start`/`end`, igual que todas las demás entidades del archivo (verificado).
- El id lleva un ordinal: insertar otra entidad con el mismo nombre en el archivo cambia ids sin que
  nada haya cambiado de verdad.

## Hipótesis a validar

1. **Dos hashes por entidad**, 16 hex cada uno, calculados en la pasada 1 del indexador:
   - `bodyHash`: tokens de la declaración sin espacios ni comentarios, excluyendo entidades anidadas
     (cambiar un método no "modifica" la clase).
   - `sigHash`: nombre, modificadores, parámetros de tipo, parámetros, tipo de retorno; `extends` /
     `implements` para clases e interfaces.
   - Son hashes, no código (mismo precedente que el `sha` de archivo).
2. **Clave de emparejamiento** que aguante ordinales y movimientos de líneas:
   agrupar por `(file, kind, qname)`; 1:1 empareja; N:M empareja por `bodyHash`, luego `sigHash`, luego
   orden; sobrantes = altas/bajas. Mismo `kind` + nombre + `bodyHash` en otro archivo = `moved`.
3. **Clasificación**: `signature` si cambia `sigHash` (riesgo de contrato), `body` si solo cambia
   `bodyHash`; cambios de línea, `loc` o fan-in/out nunca cuentan como modificación.

## Qué medir / responder

- Estabilidad: reformatear (prettier/biome) no debe cambiar `bodyHash`; renombrar una variable local sí.
- Falsos positivos/negativos sobre 20–30 commits reales de `repo_a` y de este repo.
- Casos borde: overloads, funciones anónimas asignadas, arrow functions en propiedades, decorators,
  JSX, `export default`, CommonJS `module.exports = { … }`.
- Costo: tiempo e índice JSON extra (esperado: despreciable).
- ¿Hace falta un hash de "contenido semántico" (tokens normalizados) o alcanza con el texto sin trivia?

## Entregable

- Prototipo en una rama (sin merge): hashes en `ts-indexer.ts` + `diffGraphs(base, head)` puro.
- Informe corto: tabla de casos (esperado vs obtenido), decisión go/no-go, y la definición final de
  `bodyHash`/`sigHash` para la story de `diff_vs_base`.

## Fuera de alcance

Guardar la base en el store, la tool `diff_vs_base`, detección de renombres por similitud.

## Riesgos relacionados

Ver la memoria de riesgos base/delta (puntos 5, 6 y 7): ordinales, "modificado" indetectable y diff de
aristas global.

## Definición final

Cada entidad del índice guarda `sigHash` y, si tiene cuerpo, `bodyHash` (16 hex de sha256 sobre los tokens
normalizados; `src/ts-indexer/fingerprint.ts` y `src/py-indexer/fingerprint.ts`). No llegan al grafo ni a la salida de
las tools.

- No cambian con espacios, comentarios, punto y coma, comas, estilo de comillas ni paréntesis redundantes.
- Las entidades anidadas se excluyen de su contenedor; las firmas de sobrecarga pertenecen a la implementación.
- Firma: todo salvo el cuerpo (en clases, también las declaraciones de miembros que no son entidades). Cuerpo: el de
  la función; en clases, inicializadores de campos y bloques estáticos (en Python, el bloque). Interfaces, tipos y
  enums son solo firma.
- `diff_vs_base` empareja homónimos por ambos hashes, luego cuerpo, luego firma, luego orden, y reporta
  `entities.modified` con `change: "signature"` (también si cambia `exported`) o `"body"`.

Límites: los cambios fuera de toda entidad (imports, constantes de módulo) y los de solo comentarios se ven solo como
archivo modificado; una entidad movida a otro archivo sigue siendo baja + alta (no se implementó `moved`).
