import { existsSync } from "node:fs";
import { extname, join } from "node:path";
import ts from "typescript";
import type { SourceFile } from "../walk.ts";

/** Bare specifier → package name ("@scope/pkg/x" → "@scope/pkg", "node:fs" → "node:fs"). */
export function packageName(spec: string): string {
  if (spec.startsWith("node:")) return spec;
  const parts = spec.split("/");
  return spec.startsWith("@") && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0];
}

function isRelativeSpecifier(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === ".." || spec.startsWith("/");
}

/** File-system view the indexer reads through; defaults to the real one (ts.sys). */
export type IndexFs = {
  fileExists(p: string): boolean;
  readFile(p: string): string | undefined;
  directoryExists(p: string): boolean;
  getDirectories(p: string): string[];
  realpath(p: string): string;
};

/** Resolution result per (containing file, specifier): indexed file, external package or unresolved. */
export type Resolution = { file?: SourceFile; external?: string };

export type ResolveFn = (spec: string, containingFile: string, mode?: ts.ResolutionMode) => Resolution;

export type TsProgram = {
  options: ts.CompilerOptions;
  program: ts.Program;
  checker: ts.TypeChecker;
  resolve: ResolveFn;
  byAbs: Map<string, SourceFile>;
};

function compilerOptions(root: string, fs?: IndexFs): ts.CompilerOptions {
  let fromConfig: ts.CompilerOptions = {};
  const configPath = join(root, "tsconfig.json");
  const exists = fs ? fs.fileExists(configPath) : existsSync(configPath);
  if (exists) {
    const read = ts.readConfigFile(configPath, fs ? fs.readFile : ts.sys.readFile);
    if (!read.error) {
      const parseHost: ts.ParseConfigHost = fs
        ? {
            useCaseSensitiveFileNames: true,
            readDirectory: () => [],
            fileExists: fs.fileExists,
            readFile: fs.readFile,
          }
        : ts.sys;
      fromConfig = ts.parseJsonConfigFileContent(read.config, parseHost, root, undefined, configPath).options;
    }
  }
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    jsx: ts.JsxEmit.Preserve,
    ...fromConfig,
    allowJs: true,
    checkJs: false,
    noEmit: true,
    // No default lib: keeps the program small and avoids needing lib.*.d.ts next to the
    // bundle. Calls into builtins (Array#map, Promise) simply count as external/unresolved.
    noLib: true,
    types: [],
    skipLibCheck: true,
    maxNodeModuleJsDepth: 0,
    allowImportingTsExtensions: true,
    composite: false,
    declaration: false,
    plugins: [],
  };
  if (fromConfig.moduleResolution === undefined) {
    options.module = ts.ModuleKind.ESNext;
    options.moduleResolution = ts.ModuleResolutionKind.Bundler;
  }
  return options;
}

/** Builds the TS program over the indexed files only (no node_modules, nothing outside the repo). */
export function createTsProgram(root: string, files: SourceFile[], fs?: IndexFs): TsProgram {
  const byAbs = new Map<string, SourceFile>(files.map((f) => [f.abs, f]));
  const options = compilerOptions(root, fs);
  const host = ts.createCompilerHost(options, true);
  if (fs) {
    host.fileExists = fs.fileExists;
    host.readFile = fs.readFile;
    host.directoryExists = fs.directoryExists;
    host.getDirectories = fs.getDirectories;
    host.realpath = fs.realpath;
  }
  const realpath = (p: string): string => {
    try {
      return host.realpath ? host.realpath(p) : p;
    } catch {
      return p;
    }
  };
  const resolutionCache = ts.createModuleResolutionCache(root, (s) => s, options);
  const resolutions = new Map<string, Resolution>();
  const resolve: ResolveFn = (spec, containingFile, mode) => {
    const key = `${containingFile}\u0000${spec}`;
    const cached = resolutions.get(key);
    if (cached) return cached;
    const r = ts.resolveModuleName(spec, containingFile, options, host, resolutionCache, undefined, mode);
    const resolved = r.resolvedModule;
    let out: Resolution = {};
    const file = resolved ? byAbs.get(realpath(resolved.resolvedFileName)) : undefined;
    if (file) out = { file };
    else if (!isRelativeSpecifier(spec) && (!resolved || resolved.isExternalLibraryImport || !file)) {
      out = { external: packageName(spec) };
    }
    resolutions.set(key, out);
    return out;
  };
  host.resolveModuleNameLiterals = (literals, containingFile, _redirected, _opts, containingSourceFile) =>
    literals.map((lit) => {
      const mode = ts.getModeForUsageLocation(containingSourceFile, lit, options);
      const r = resolve(lit.text, containingFile, mode);
      return {
        resolvedModule: r.file
          ? {
              resolvedFileName: r.file.abs,
              extension: extname(r.file.abs) as ts.Extension,
              isExternalLibraryImport: false,
            }
          : undefined,
      };
    });

  const program = ts.createProgram({ rootNames: files.map((f) => f.abs), options, host });
  return { options, program, checker: program.getTypeChecker(), resolve, byAbs };
}
