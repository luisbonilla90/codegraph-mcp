export type SourceFile = {
  /** Path relative to the repo root, always with "/" separators. */
  rel: string;
  /** Real (symlink-resolved) absolute path. */
  abs: string;
  size: number;
  mtimeMs: number;
};

export type Skipped = { rel: string; reason: "too-large" | "minified" | "declaration" | "unreadable" };

/** The files of one commit, read from git objects only (never from the work tree). */
export type CommitSources = {
  files: SourceFile[];
  skipped: Skipped[];
  /** Repo-relative path of every regular file in the commit, source or not. */
  paths: ReadonlySet<string>;
  /** Raw bytes of a file of the commit; undefined when it is not there or cannot be read. */
  read(path: string): Buffer | undefined;
};

/** File-system view the indexer reads through; defaults to the real one (ts.sys). */
export type IndexFs = {
  fileExists(p: string): boolean;
  readFile(p: string): string | undefined;
  directoryExists(p: string): boolean;
  getDirectories(p: string): string[];
  realpath(p: string): string;
};

export type FileHistory = {
  /** Commits touching the file in the window. */
  commits: number;
  /** Lines added + deleted in the window. */
  churn: number;
  /** Distinct authors in the window. */
  authors: number;
  /** Unix seconds of the most recent commit touching the file. */
  lastChange: number;
};

export type CoChange = { a: string; b: string; count: number };

export type GitHistory = {
  head: string;
  files: Map<string, FileHistory>;
  coChanges: CoChange[];
};
