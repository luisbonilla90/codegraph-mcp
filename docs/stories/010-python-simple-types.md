# Story 010 — Resolver tipos evidentes en Python

**Estado:** pendiente · **Tipo:** feature · **Prioridad:** 4 · **Tamaño:** L · **Afecta:** indexador Python; mejora `impact`, `tests_for` y `dependencies`

## Problema

El indexador no infiere tipos: `x.m()` y `self.a.m()` solo dan `MayCall`. De los 678 métodos Python de producción de
`repo_a`, 245 (36 %) tienen una llamada o referencia cierta, 260 solo tienen `MayCall` y 173 no tienen nada (97 son
dunders). `tests_for` y `dependencies` ignoran `MayCall`.

## Opciones medidas en `repo_a`

| Opción | Resultado |
| --- | --- |
| `tests_for` sigue `MayCall` | De 239 funciones y métodos sin tests, solo 10 ganan alguno. En 452 agrega tests dudosos (mediana 3, percentil 90: 28) |
| **Resolver tipos evidentes** | 147 métodos pasan a tener llamadas ciertas: de 36 % a 58 % |

Se elige la segunda. El prototipo es aproximado: usa `ast`, solo clases con nombre único y no revisa alcances.

## Diseño

Un receptor recibe tipo solo cuando el código lo dice:

1. Parámetro o variable anotada: `def f(x: Gate)`, `x: Gate = …`. Se aceptan `Gate | None`, `Optional[Gate]` y `"Gate"`.
2. Variable local asignada con un constructor: `x = Gate()`; también `with Gate() as x` si `Gate.__enter__` devuelve `self`.
3. Atributo asignado en un método de la clase: `self.gate = Gate()` o `self.gate = gate` con `gate` anotado.
4. Llamada directa: `Gate().m()`.

Reglas:

- El nombre de la clase se resuelve con `Resolver.entityOf`, que ya respeta imports y alcances. No se busca por nombre suelto.
- El método se busca con `Resolver.member`, bases incluidas.
- Si una variable o atributo recibe dos tipos distintos, o un valor que no se entiende, queda sin tipo. `None` no cuenta.
- Si el tipo se conoce pero el método no existe en la clase ni en sus bases, sigue como hoy.
- El resultado es un `Call` normal, que ya gana a `MayCall` entre el mismo par.
- Las anotaciones se leen en `py-indexer.ts`; la resolución va en un archivo nuevo, `py-indexer/types.ts`. Sube `GENERATOR`.

## Criterios de aceptación

- [ ] Un test por regla, más: dos asignaciones de tipos distintos, homónimos en dos módulos, alias de import, método
      heredado y clase de librería (sin enlace).
- [ ] En `repo_a`, al menos 50 % de los métodos de producción tiene una llamada o referencia cierta.
- [ ] Revisión a mano de 50 enlaces nuevos elegidos al azar: 0 falsos. Si hay alguno, se corrige la regla o se quita.
- [ ] El tiempo de construcción en `repo_a` sube como máximo 10 %.
- [ ] README, `overview.md` y `claude-code.md` describen el alcance nuevo.

## Fuera de alcance

Tipos de retorno, genéricos (`list[Gate]`), protocolos, flujo de control (`isinstance`) y un verificador de tipos externo.
