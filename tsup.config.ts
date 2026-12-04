import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
  },
  sourcemap: true,
  clean: true,
  format: ["esm"],
  platform: "node",
  target: "node18",
  // Bundle all dependencies into dist/ so running the server needs no npm/npx fetch. LadybugDB
  // is a native addon (.node): it stays in node_modules and is loaded only for that backend.
  noExternal: [/^(?!@ladybugdb\/)/],
  external: [/^@ladybugdb\//],
  // Bundled CommonJS dependencies (typescript, neo4j-driver) call require() for Node builtins.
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
