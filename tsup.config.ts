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
  // Bundle ALL dependencies into dist/index.js so running the server needs no npm/npx fetch.
  noExternal: [/.*/],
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
