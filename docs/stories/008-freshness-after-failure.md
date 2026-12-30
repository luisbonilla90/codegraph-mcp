# Story 008 — No responder con datos viejos tras un fallo o una edición

**Estado:** pendiente · **Tipo:** fix · **Prioridad:** 2 · **Tamaño:** S · **Afecta:** `managers/sync.ts`

## Problema

`ensureFresh` no vuelve a mirar el árbol durante 2 s (`CHECK_INTERVAL_MS`). Reproducido:

1. **Tras un fallo.** Si el reindexado falla, `finally` igual anota la hora. La primera consulta da error; la siguiente,
   antes de 2 s, responde con el grafo anterior y sin error.
2. **Tras una edición.** Editar y consultar en esos 2 s devuelve la entidad vieja y no encuentra la nueva.
3. **Edición durante el reindexado.** La hora se anota al terminar, no al leer los archivos: lo editado mientras tanto
   queda oculto 2 s más.
4. **Reindexado forzado en paralelo** (visto al leer el código). Cuando termina la primera sincronización borra de
   `inFlight` la entrada de la segunda, que sigue en curso.

## Diseño

- Anotar `lastCheck` solo si la sincronización termina bien, con la hora previa a leer el manifiesto.
- Borrar de `inFlight` solo si la entrada sigue siendo la propia promesa.
- Bajar `CHECK_INTERVAL_MS` de 2000 a 250. Basta para agrupar llamadas en paralelo, que es para lo que sirve.

**Costo:** comprobar la frescura tarda 60 ms de mediana en `repo_a` (707 archivos). Hoy se ahorra entre llamadas
separadas por menos de 2 s.

**Alternativa descartada:** quitar el intervalo. Varias llamadas seguidas repetirían la misma lectura sin ganar nada.

## Criterios de aceptación

- [ ] Con un almacén que falla una vez, el reintento inmediato reindexa y responde con datos nuevos.
- [ ] Con un almacén que falla siempre, todas las consultas dan error; ninguna responde con el grafo anterior.
- [ ] Una edición hecha durante el reindexado aparece en la consulta siguiente, pasados 250 ms de la lectura.
- [ ] Una sincronización normal que termina durante una forzada no la quita de `inFlight`.
- [ ] El README y el test e2e usan el intervalo nuevo.

## Límite

Queda una ventana de 250 ms. `diff_vs_base` no la tiene: siempre comprueba.
