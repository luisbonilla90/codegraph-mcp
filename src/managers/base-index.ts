import {
  baseIndexPathFor,
  ensureIndexDir,
  ensureLockDir,
  gcBaseIndexes,
  readBaseIndex,
  touchBaseIndex,
  withBaseIndexLock,
  writeBaseIndex,
} from "../access/index-access.ts";
import { readCommit } from "../access/repository/repository-access.ts";
import type { BuiltinGraph } from "../contracts/graph.ts";
import { GENERATOR, buildIndexFrom, prepareIndex } from "../engines/indexing/ts-indexer.ts";
import { commitFs } from "../engines/indexing/ts-indexer/commit-fs.ts";
import type { Config } from "../utilities/config.ts";
import { type Logger, NOOP_LOGGER, logEvent } from "../utilities/logger.ts";

// The base side of diff_vs_base: the same builtin index, but of a commit instead of the work tree.
// Results are cached per merge-base commit (access/index-access.ts).

const DEFAULT_KEEP = 3;

/**
 * Index of commit `sha` (normally the merge-base), cached on disk. Reads only git objects:
 * ls-tree and cat-file, never the work tree.
 */
export async function ensureBaseIndex(
  config: Config,
  sha: string,
  logger: Logger = NOOP_LOGGER,
  touch: (path: string, when: Date) => void = touchBaseIndex,
): Promise<{ graph: BuiltinGraph; cached: boolean; ms: number }> {
  const t0 = Date.now();
  const path = baseIndexPathFor(config, sha, GENERATOR);
  ensureLockDir(config);
  return withBaseIndexLock(config, async () => {
    ensureIndexDir(config);
    const hit = readBaseIndex(config, sha, GENERATOR);
    if (hit) {
      const now = new Date();
      try {
        touch(path, now); // keeps it among the newest for gcBaseIndexes
      } catch {
        // read-only index dir: the cache entry is still valid
      }
      logEvent(logger, "debug", "base.cache.hit", { sha });
      return { graph: hit, cached: true, ms: Date.now() - t0 };
    }
    const commit = readCommit(config.directory, sha);
    const input = { files: commit.files, skipped: commit.skipped, fs: commitFs(config.directory, commit) };
    await prepareIndex(input);
    const graph = buildIndexFrom(config.directory, config.repoId, input);
    writeBaseIndex(config, sha, GENERATOR, graph);
    gcBaseIndexes(config, DEFAULT_KEEP);
    const ms = Date.now() - t0;
    logEvent(logger, "info", "index.build", {
      base: true,
      sha,
      files: graph.stats.files,
      entities: graph.stats.entities,
      ms,
      rssMB: Math.round(process.memoryUsage.rss() / (1024 * 1024)),
    });
    return { graph, cached: false, ms };
  });
}
