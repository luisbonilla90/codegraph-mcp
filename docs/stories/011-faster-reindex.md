# Story 011 — Acortar el reindexado

**Estado:** pendiente · **Tipo:** performance · **Prioridad:** 5 · **Tamaño:** S (fase 1) + spike de 1 día (fase 2) · **Afecta:** `git.ts`, `sync.ts`, `ladybug.ts`

## Problema

Cualquier edición reindexa todo el repo. En `repo_a` (707 archivos, 12 854 entidades), según los registros de 15 días:

- 66 de 311 consultas al grafo (21 %) tardaron más de 3 s; con el índice al día, la mediana es 34 ms.
- 105 reindexados con mediana de 6.3 s: unos 10 minutos de espera en total.
- Hasta 1.68 GB de memoria por proceso.

Perfil de un reindexado, medido por pasos:

| Paso | ms |
| --- | --- |
| Construir el índice | 3608 a 3962 |
| Cargar el almacén | 2744 a 2795 |
| Leer el historial de git | 1350 a 1372 |
| Recorrer archivos, proyección, `dirty` y JSON | unos 200 |

## Diseño

### Fase 1: no releer el historial si `HEAD` no cambió

- `readHistory` guarda en memoria la salida de `git log`, con clave directorio, `HEAD` y día UTC (la ventana de 180 días
  se mueve). `parseLog` se ejecuta siempre, porque su filtro depende de los archivos actuales.
- Máximo 3 entradas, las de uso más reciente. Nunca va a disco: la salida contiene correos de autores.

Ahorra unos 1.35 s en cada reindexado por edición, salvo el primero de cada proceso.

### Fase 2: spike de 1 día

Medir y elegir como mucho una:

1. **Carga con `COPY`** desde archivos temporales en la carpeta privada `.build-*`, en vez de `UNWIND … CREATE`. No afecta a
   `cypher_read`, que sigue rechazando `COPY`.
2. **Reutilizar trabajo del índice:** pasar el programa anterior a TypeScript (`oldProgram`) y guardar por `sha` los datos
   leídos de cada `.py`. Medir también la memoria.

Se implementa solo si ahorra 1 s o más en `repo_a` y el índice sale idéntico. Si no, se anota el resultado y se cierra.

## Criterios de aceptación (fase 1)

- [ ] Dos reindexados con el mismo `HEAD` ejecutan `git log` una vez; con un commit nuevo o al cambiar de día, otra.
- [ ] Un archivo nuevo sin commits no altera el historial de los demás.
- [ ] El grafo es idéntico con y sin memoria previa.
- [ ] En `repo_a`, el segundo reindexado baja al menos 1 s.

## Relación con otras stories

009 cambia la misma llamada a `git log`: hacer antes 009.
