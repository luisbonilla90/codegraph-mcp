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
});
