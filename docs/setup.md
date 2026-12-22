# Setup

## Requirements

- **Linux or macOS**, x64 or arm64.
- **Node.js 22.18 or later** to build it and run the tests. The built server itself runs on Node.js 18 or later.
- **Git 2.30 or later**, because this repository uses SHA-256 object ids.
- **Claude Code** (`claude` in your `PATH`), or any other MCP client that supports stdio servers.

Docker is not needed, except for the optional SonarQube analysis.

## 1. Install

```sh
git clone https://github.com/luisbonilla90/codegraph-mcp.git
cd codegraph-mcp
npm ci
npm run build
```

`npm ci` is the only step that uses the network. The server is now at `dist/index.js`. Keep this folder where it is:
each registered project points to it by absolute path.

## 2. Register a project with Claude Code

```sh
scripts/claude-register /path/to/your/project
```

This indexes the project, loads its graph and writes `/path/to/your/project/.mcp.json`. Then:

1. Add `.mcp.json` to the project's `.gitignore`: it contains paths of your machine.
2. Restart Claude Code in the project and approve the `codegraph` server when asked.
3. Paste the snippet from [claude-code.md](claude-code.md) into the project's `CLAUDE.md`, so the agent knows when to
   use each tool.

Repeat this step for each project.

### Other MCP clients

Add this to the client's configuration, with absolute paths:

```json
{
  "mcpServers": {
    "codegraph": {
      "command": "node",
      "args": ["/path/to/codegraph-mcp/dist/index.js", "/path/to/your/project"]
    }
  }
}
```

## 3. Check that it works

```sh
node dist/index.js --sync /path/to/your/project
```

It should print the number of files and entities and the nodes and relationships loaded, for example
`files=68 entities=673; ladybug nodes=748`. In Claude Code, `claude mcp get codegraph` shows the server's status; then
ask for something like "use codegraph to show the impact of changing `myFunction`".

## Options

Set these as environment variables of the server. The most useful ones:

| Variable | Default | Use |
|---|---|---|
| `CODEGRAPH_HOME` | `~/.codegraph` | where indexes, graphs and logs are stored |
| `CODEGRAPH_BACKEND` | `ladybug` | `none` turns the graph database off |
| `CODEGRAPH_BASE_BRANCH` | detected | base branch for `diff_vs_base` |
| `CODEGRAPH_LOG_DIR` | `$CODEGRAPH_HOME/logs` | log directory |
| `CODEGRAPH_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `off` |

`claude-register` saves all of these except `CODEGRAPH_HOME` in `.mcp.json` when they are set in your shell. The
[README](../README.md#configuration-env-vars) lists every variable.

## Update

```sh
git pull
npm ci
npm run build
```

Restart Claude Code afterwards: running servers keep using the old version. Indexes are rebuilt when needed.

## Uninstall

In each project, run `claude mcp remove --scope project codegraph`. Then delete the `codegraph-mcp` folder and
`~/.codegraph`, which only holds generated data and logs.

## Problems

- **`ERR_REQUIRE_ESM` during `npm run build`:** your Node.js is too old to build. Use 22.18 or later.
- **`node not found`, or the server does not start:** clients started outside a shell may not see a Node.js installed
  with nvm. Use the absolute path of `node` as `command`, or run
  `CODEGRAPH_NODE=/path/to/node scripts/claude-register <project>`.
- **`missing .../dist/index.js`:** run `npm run build`.
- **`LadybugDB backend unavailable`:** there is no prebuilt binary for your platform, or the install was incomplete. Run
  `npm ci` again. On an unsupported platform, install with `npm ci --ignore-scripts` and set `CODEGRAPH_BACKEND=none`.
- **A tool finds nothing in a file:** it may be ignored by git, be larger than 1 MB, be minified, or be in a folder such
  as `dist` or `vendor`. See [Indexing rules](../README.md#indexing-rules).
- **`diff_vs_base` fails in a shallow or partial clone:** the base commit is not on your machine and the server never
  fetches. Run `git fetch` yourself.
