# Story 005 — Consultar otros worktrees (`worktree`)

**Estado:** hecho · **Tipo:** feature · **Afecta:** todas las herramientas, índice, registros

## Problema

El servidor indexa una sola carpeta, fijada al arrancar. Una rama abierta en otro worktree de git no se ve, y
`diff_vs_base` responde que no cambió nada sin avisar que no miró esa rama.

## Diseño

- Parámetro opcional `worktree` (ruta absoluta) en todas las herramientas. Las claves desconocidas son un error: un
  nombre mal escrito ya no responde en silencio sobre la raíz configurada.
- Solo se acepta la raíz de un worktree registrado del mismo repo (lista leída de `<común>/worktrees/*/gitdir`, más el
  árbol principal; con git solo se usa `rev-parse`). Nunca se vuelve a la raíz configurada.
- Cada respuesta que recibe el cliente empieza con `codegraph: {...}`: raíz, rama, commit, `dirty`, otros worktrees y
  un aviso. El resto es igual a la respuesta anterior. Sin esa línea no se miró el worktree.
- `commit` y `dirty` son del índice consultado (`dirty` se calcula al indexar y se guarda en el estado);
  `head.dirty` de `diff_vs_base` se calcula al consultar.
- Cada worktree tiene su índice en `$CODEGRAPH_HOME/worktrees/<clave del repo>/<clave del worktree>/`, separado por
  ruta y no por nombre de carpeta. Los archivos de la raíz configurada no cambian.
- Limpieza en las llamadas con `worktree`: se borran los índices de worktrees que ya no están registrados (solo si la
  lista se leyó completa) y se guardan hasta 20, sin borrar uno usado en la última hora. Los candados quedan fuera de
  la carpeta que se borra, y la limpieza no espera: si están tomados, la deja para otra vez.
- Por proceso quedan abiertos como mucho 2 almacenes de worktree, además del principal.
- Los registros no llevan rutas de worktrees.
- Si el worktree se borra mientras se consulta, la respuesta es un error, no un resultado parcial.
- La lista de worktrees se lee como mucho una vez por llamada y no se guarda entre llamadas. Con el índice al día, la
  función agrega 1 proceso `git` sin `worktree` y 2 con él (uno más desde un worktree enlazado).

## Límites

- Con `--separate-git-dir` (o en un submódulo), un servidor configurado sobre un worktree enlazado no encuentra el
  árbol principal.
- Un servidor anterior ignora `worktree` y responde sobre su raíz; se reconoce porque falta la línea `codegraph:`.
- `commit` y `dirty` se leen justo después de la consulta: si otro proceso reindexa en ese momento, pueden describir el
  índice nuevo. Afecta a la primera línea, no a los resultados.
- Calcular `dirty` lee todos los archivos indexados en cada reindexado, y suma un `git ls-tree`.
- La comprobación de borrado mira que siga el `.git` del worktree: un borrado aún en curso puede no verse.
- En un repo sin commits, bare o con saltos de línea en la ruta se usa un proceso `git` por dato.

## Fuera de alcance

- Dos raíces configuradas con el mismo nombre de carpeta, que comparten `CODEGRAPH_HOME` e id de repo, mezclan
  respuestas. Se evita con `CODEGRAPH_REPO_ID`.
- `worktree` en servidores configurados sobre una subcarpeta del repo.
- Que `diff_vs_base` pruebe otra rama base cuando `origin/HEAD` no comparte historia.
