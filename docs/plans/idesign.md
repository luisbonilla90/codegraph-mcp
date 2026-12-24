# Plan: mover codegraph-mcp a IDesign (completado)

Registro del plan y de su resultado. Tuvo dos alcances: **A** corregir problemas reales y **B** mover el resto a carpetas por capa. Se completaron ambos.

## Capas

- **Clients:** MCP y CLI.
- **Manager:** uno solo (`managers/codegraph-manager.ts`), con los casos de uso de indexar, navegar y planificar cambios (`impact`, `estimate_change`, `tests_for`, `diff_vs_base`).
- **Engines:** Indexing, Analysis, Diff.
- **ResourceAccess:** GraphStore (incluye la proyección), Index, Repository.
- **Utilities:** logger, locks, config, orden y helpers.
- **Contracts:** solo tipos y errores; no importa de otra capa.

## Reglas de llamadas

- Clients solo llaman al Manager. Los Engines no se llaman entre sí. Los componentes de ResourceAccess tampoco.
- Nadie importa hacia arriba, ni siquiera con `import type`.
- Utilities y Contracts se pueden importar desde toda capa (Contracts solo importa de sí mismo).
- Excepciones documentadas: `cypher_read` expone el dialecto del store; los indexers leen archivos porque el compilador de TypeScript lo necesita.

`test/architecture.test.ts` hace cumplir las reglas sobre los imports.

## Pasos

### A. Corregir problemas reales

0. **Quitar el indexer binario:** hecho; `CODEGRAPH_INDEXER=binary` pasó a ser un error de uso.
1. **Test de arquitectura:** hecho; mapa de archivo a capa, lista de violaciones conocidas que solo podía achicarse, schemas de las tools fijados y control de qué archivos importan cada paquete externo.
2. **Contracts:** hecho en tres cambios: errores, tipos de índice y grafo, y tipos del store. Los nombres de las clases de error no cambiaron.
3. **IndexAccess:** hecho; `access/index-access.ts` reúne archivos, permisos, locks, estado, lectura, escritura y la caché base con su limpieza.
4. **Partir `base-index.ts`:** hecho; la lectura de git pasó a `repository-access.ts` y la vista de un commit para TypeScript a `ts-indexer/commit-fs.ts`.
5. **Un solo camino de indexado:** hecho; `--sync`, la tool `index` e `--index-only` comparten la construcción, la escritura y el control del directorio.
6. **Manager:** hecho en tres cambios: consultas, indexado y diff.

### B. Mover todo

7. **Carpetas por capa:** hecho; `src/` contiene solo `clients`, `managers`, `engines`, `access`, `utilities` y `contracts`.
8. **Partir archivos mixtos:** hecho; `parseCli` y `USAGE` pasaron a `clients/cli-args.ts` y el texto de la tool `index` a `clients/index-summary.ts`.
9. **Cierre:** hecho; lista de violaciones vacía y README, `CLAUDE.md` y CONTRIBUTING actualizados. La ruta del `Makefile` se ajustó en el paso 7.

## Desviaciones respecto del plan

- El test de arquitectura (paso 1) entró antes que la eliminación del indexer binario (paso 0).
- `Config` y `Logger` se quedaron en Utilities: toda capa puede importarlos y moverlos no quitaba violaciones.
- `BinaryIndexer` se eliminó, así que no existe como componente de ResourceAccess.
- `loadGraph`, `repoHash` e `indexPathFor` se movieron a IndexAccess en el paso 6. Con `loadGraph` afuera, `graph.ts` quedó sin mezcla y no hubo que partirlo en el paso 8.
- El paso 5 también cambió comportamiento, además del paso 0: corrigió tres fallos de indexado (ver `CHANGELOG.md`, 0.4.0).
- El Manager no declara tres contratos separados: es un único objeto con todos los casos de uso.

## Criterios de aceptación de cada paso

- Lista cerrada de archivos, rutas y firmas. Los tests de caracterización van en un commit anterior que pase sin el cambio.
- Schemas de tools, textos de error, formatos en disco y permisos idénticos, sin subir versiones de índice o estado.
- Índice de un repo de prueba idéntico antes y después, salvo tiempos.
- Sin dependencias nuevas, sin comentarios para silenciar herramientas y sin bajar umbrales.
- Pasan typecheck, Biome sobre `src test scripts` y `npm run test:coverage` (98/97/100).
- Se mantienen las reglas de `CLAUDE.md`: sin código fuente en salidas, sin red, git de solo lectura, índice determinista.

## Fuera de alcance

- Contenedor DI, colas, interfaz por componente y un Manager por tool.
- Unificar el `git ls-files` de `walk.ts` con `git.ts`: queda para un cambio aparte, porque agrega un timeout.
