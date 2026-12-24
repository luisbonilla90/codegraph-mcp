import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { defineConfig } from "tsup";
import { bundledInputs, writeThirdPartyLicenses } from "./scripts/third-party-licenses.mjs";

const require = createRequire(import.meta.url);

// The tree-sitter runtime and the Python grammar are loaded from disk next to the bundle.
const wasmFiles = ["web-tree-sitter/tree-sitter.wasm", "tree-sitter-python/tree-sitter-python.wasm"].map((spec) =>
  require.resolve(spec),
);

export default defineConfig({
  entry: {
    index: "src/clients/index.ts",
  },
  sourcemap: true,
  onSuccess: async () => {
    for (const file of wasmFiles) copyFileSync(file, `dist/${basename(file)}`);
  },
  // The licenses of everything redistributed in dist/: what esbuild put in the bundle, plus the .wasm files.
  esbuildPlugins: [
    {
      name: "third-party-licenses",
      setup(build) {
        build.onEnd(({ metafile, errors }) => {
          if (errors.length > 0 || !metafile) return;
          writeThirdPartyLicenses([...bundledInputs(metafile), ...wasmFiles], "dist/THIRD_PARTY_LICENSES.txt");
        });
      },
    },
  ],
  clean: true,
  format: ["esm"],
  platform: "node",
  target: "node18",
  // Bundle all dependencies into dist/ so running the server needs no npm/npx fetch. LadybugDB
  // is a native addon (.node): it stays in node_modules and is loaded only for that backend.
  noExternal: [/^(?!@ladybugdb\/)/],
  external: [/^@ladybugdb\//],
  // Bundled CommonJS dependencies (typescript) call require() for Node builtins.
  // TypeScript's ts.sys also reads __filename/__dirname.
  banner: {
    js: [
      'import { createRequire as __cgCreateRequire } from "node:module";',
      'import { fileURLToPath as __cgFileURLToPath } from "node:url";',
      'import { dirname as __cgDirname } from "node:path";',
      "const require = __cgCreateRequire(import.meta.url);",
      "const __filename = __cgFileURLToPath(import.meta.url);",
      "const __dirname = __cgDirname(__filename);",
    ].join(" "),
  },
});
