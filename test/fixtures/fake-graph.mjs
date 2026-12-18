// Stand-in for the upstream `graph` binary, used by the tests.
//
// The test helper writes this file as an executable with a `#!<node>` shebang and a
// behavior file next to it (`<binary>.behavior.json`). The environment handed to the
// real binary is stripped to PATH/HOME/LANG, so the behavior file is the only channel.
//
// Usage (same as the real binary): graph <directory> <output.json>
//
// Behavior fields:
//   mode: "normal" | "fail" | "garbage" | "badshape" | "nooutput"
//   delayMs: wait before writing the output
//   shuffleSeed: emit nodes, children and links in a seeded random order
//   dangling: add a link whose target does not exist
//   probe: { writePath, port } -> try to write outside the index dir and to open a TCP
//          connection; results, env keys and cwd are recorded in graph.probe
//
// Graph produced in "normal" mode mimics the real format: Folder/File nodes with an
// absolute `path`, entities parsed line by line (0-based lines):
//   def|function|fn NAME -> Function, class|struct NAME -> Class, trait NAME -> Interface,
//   import NAME -> Import. `class A(B)` / `class A extends B` -> Inheritance link,
//   `NAME(` on an entity's line, for another entity of the same file -> Call link.
// Every file the walk sees is listed in graph.seen (relative paths, sorted).

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { extname, join, relative } from "node:path";

const [, self, root, out] = process.argv;
const behavior = JSON.parse(readFileSync(`${self}.behavior.json`, "utf-8"));
const SOURCE_EXT = new Set([".py", ".js", ".rs"]);

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function shuffle(array, random) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

function buildGraph() {
  const nodes = [];
  const links = [];
  const seen = [];
  let counter = 0;
  const id = (kind) => `${kind}-${++counter}`;

  const walk = (dir, parentId) => {
    const rel = relative(root, dir);
    const folder = { id: id("folder"), name: rel, type: "Folder", path: dir, data: { children: [] } };
    folder.file_id = folder.id;
    if (parentId) folder.parent_id = parentId;
    nodes.push(folder);
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = statSync(full); // follows symlinks, like a naive walker would
      if (st.isDirectory()) {
        folder.data.children.push(walk(full, folder.id));
      } else if (st.isFile()) {
        seen.push(relative(root, full));
        if (SOURCE_EXT.has(extname(name))) folder.data.children.push(parseFile(full, folder.id));
      }
    }
    return folder.id;
  };

  const parseFile = (full, parentId) => {
    const file = {
      id: id("file"),
      name: relative(root, full),
      type: "File",
      path: full,
      parent_id: parentId,
      data: { children: [], content: "" },
    };
    file.file_id = file.id;
    nodes.push(file);
    const lines = readFileSync(full, "utf-8").split("\n");
    const entities = [];
    lines.forEach((line, i) => {
      const m = line.match(
        /^\s*(def|function|fn|class|struct|trait|import)\s+(\w+)(?:\s*\(\s*(\w+)\s*\)|\s+extends\s+(\w+))?/,
      );
      if (!m) return;
      const type = {
        def: "Function",
        function: "Function",
        fn: "Function",
        class: "Class",
        struct: "Class",
        trait: "Interface",
        import: "Import",
      }[m[1]];
      const node = {
        id: id("entity"),
        name: m[2],
        type,
        file_id: file.id,
        parent_id: file.id,
        data: { children: [], start: i, end: i },
      };
      nodes.push(node);
      file.data.children.push(node.id);
      entities.push({ node, line, base: m[3] ?? m[4] });
    });
    for (const { node, line, base } of entities) {
      if (base) {
        const target = entities.find((e) => e.node.name === base);
        if (target)
          links.push({
            source_id: node.id,
            target_id: target.node.id,
            type: "Inheritance",
            data: { inheritance: base },
          });
      }
      const body = line.replace(/^\s*\w+\s+\w+/, "");
      for (const other of entities) {
        if (other.node !== node && other.node.type !== "Import" && body.includes(`${other.node.name}(`)) {
          links.push({ source_id: node.id, target_id: other.node.id, type: "Call", data: { call: other.node.name } });
        }
      }
    }
    return file.id;
  };

  walk(root, null);
  if (behavior.dangling && nodes.length) {
    const source = nodes.find((n) => n.type !== "Folder" && n.type !== "File");
    if (source) links.push({ source_id: source.id, target_id: "missing-node", type: "Call", data: { call: "ghost" } });
  }
  if (behavior.shuffleSeed !== undefined) {
    const random = rng(behavior.shuffleSeed);
    shuffle(nodes, random);
    shuffle(links, random);
    for (const n of nodes) shuffle(n.data.children, random);
  }
  return { path: root, nodes, links, seen: seen.sort() };
}

async function probe(config) {
  const result = { envKeys: Object.keys(process.env).sort(), home: process.env.HOME, cwd: process.cwd() };
  try {
    writeFileSync(config.writePath, "escaped");
    result.write = "ok";
  } catch (error) {
    result.write = error.code ?? String(error);
  }
  result.network = await new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: config.port });
    socket.once("connect", () => {
      socket.destroy();
      resolve("ok");
    });
    socket.once("error", (error) => resolve(error.code ?? String(error)));
  });
  return result;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  process.stdout.write(`fake-graph: indexing ${root} -> ${out}\n`);
  process.stderr.write("fake-graph: warning\n");
  if (behavior.delayMs) await sleep(behavior.delayMs);
  switch (behavior.mode ?? "normal") {
    case "fail":
      process.stderr.write("boom\n");
      process.exit(3);
      break;
    case "garbage":
      writeFileSync(out, "{not json");
      return;
    case "badshape":
      writeFileSync(out, JSON.stringify({ nodes: 1 }));
      return;
    case "nooutput":
      return;
    default: {
      const graph = buildGraph();
      if (behavior.probe) graph.probe = await probe(behavior.probe);
      writeFileSync(out, JSON.stringify(graph));
    }
  }
}

await run();
