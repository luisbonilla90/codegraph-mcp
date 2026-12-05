import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { defineConfig } from "tsup";

const require = createRequire(import.meta.url);

export default defineConfig({
  entry: {
    index: "src/index.ts",
  },
  sourcemap: true,
  // The tree-sitter runtime and the Python grammar are loaded from disk next to the bundle.
  onSuccess: async () => {
    for (const [spec, name] of [
      ["web-tree-sitter/tree-sitter.wasm", "tree-sitter.wasm"],
      ["tree-sitter-python/tree-sitter-python.wasm", "tree-sitter-python.wasm"],
    ]) {
      copyFileSync(require.resolve(spec), `dist/${name}`);
    }
  },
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
