# Story 004 — Llamadas inferidas por nombre (`MayCall`)

**Estado:** hecho · **Tipo:** feature · **Afecta:** indexadores JS/TS y Python, grafo, `impact`, `estimate_change`

## Problema

Una llamada a un método sobre un valor sin tipo resoluble (un parámetro inyectado, `gate.acquire()`; un receptor
tipado con una interfaz, `reader.lookup()`) no produce arista: solo suma en `unresolvedCalls`. `impact` omite entonces
llamadores reales sin avisar.

## Mediciones

Emparejar toda llamada a miembro sin resolver con los métodos del repo que tengan ese nombre da sobre todo ruido
(`push`, `get`, `Date.now`, `logger.info`). Al excluir los nombres que son métodos estándar de JavaScript:

| Repo      | Coincidencias antes | Después |
| --------- | ------------------- | ------- |
| `repo_a`  | 401                 | 50      |
| este repo | 84                  | 38      |

Las dos columnas cuentan solo llamadas desde código que no es de test. Las que quedan son casi todas correctas, la
mayoría con un solo candidato.

## Diseño

- Tipo de enlace nuevo `MayCall` (`MAY_CALL` en el grafo), nunca mezclado con `Call`. Datos: `count`, `line` (primera
  llamada, base 0) y `candidates` (métodos que comparten el nombre).
- Solo se crea para una llamada `x.nombre()` que hoy queda sin resolver (no resuelta, no externa, receptor no externo;
  `new x.y()` no cuenta). `unresolvedCalls` la sigue contando.
- Candidatos: métodos de clase, propiedades de clase con una función y métodos o propiedades función de objetos
  literales, declarados fuera de archivos de test.
- Sin enlace si el nombre está en la lista estándar (`ts-indexer/standard-names.ts`, literal y congelada para que el
  índice no dependa de la versión de Node) o si hay 0 o más de 8 candidatos.
- Entre un mismo par, `Call` gana a `MayCall`. `fanIn`/`fanOut`, los recorridos, `tests_for`, la puntuación de
  `estimate_change` y `diff_vs_base` lo ignoran (un homónimo nuevo aparecería como efecto secundario).
- `impact` devuelve `possibleCallers` para los objetivos y sus dependientes transitivos, sin repetir los que ya son
  dependientes u objetivos. Cada elemento es un llamador y una línea (con `calls`: los métodos que puede alcanzar; dos
  cantidades distintas de candidatos en la misma línea quedan separadas). Orden: primero los que alcanzan un objetivo,
  luego código de producción antes que tests, y después archivo, línea y nombre. `estimate_change` informa solo la
  cantidad de elementos.

## Límites

- Es una heurística por nombre: puede señalar un método que no es el llamado. El falso positivo típico viene de un
  objeto de librería cuyo método se llama igual que uno del repo (el `peek` de una caché, el `connect` del cliente de
  un SDK); `candidates` ayuda a juzgarlo.
- Un método propio con nombre estándar (`find`, `get`, `write`, …) no recibe enlaces inferidos.
- Nombres muy repetidos (más de 8) no se enlazan.
- No se sigue más allá: los llamadores de un posible llamador no se listan.

## Python

Los mismos límites (0 o más de 8 candidatos), datos (`count`, `line`, `candidates`) y precedencia de `Call`; la parte
común está en `index-common.ts` (`MayCallCandidates`). `unresolvedCalls` no cambia.

### Diseño

- Se enlaza una llamada a atributo que queda sin resolver: `param.m()`, `self.a.m()`, `local.m()`, `self.m()`/`cls.m()`
  que no está en la clase ni en sus bases, y receptores que no son un nombre con puntos (`make().m()`, `xs[0].m()`).
- Sin enlace para `super().m()`, nombres sueltos (`f()`), `mod.f()` sobre un módulo indexado (falta una función, no es
  un método) ni receptores que vienen de una librería (`requests.Session().get()`).
- Candidatos: métodos de clase de archivos Python fuera de tests. No hay enlaces entre Python y JS/TS.
- Sin enlace para dunders (`__x__`) ni para los nombres de `py-indexer/standard-names.ts` (métodos públicos de tipos
  builtin y de la biblioteca estándar; literal y congelada).

### Medición

En `repo_a`, solo llamadas de código de producción: 6.577 llamadas a atributo sin resolver; 1.829 coinciden por nombre
con un método del repo; 383 quedan al excluir los nombres estándar, 209 de ellas con un solo candidato. El ruido típico
es un método de librería que se llama igual que uno del repo (`begin`).

### Límites

- No hay inferencia de tipos: un objeto de librería guardado en una variable local, un atributo o un parámetro no se
  reconoce como externo.

## Fuera de alcance

Posibles continuaciones:

- Nodos para librerías externas.
- Que `dependencies` y `tests_for` usen `MayCall`.
- Métodos desestructurados (`const { acquire } = gate; acquire()`).
