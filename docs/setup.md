# Setup

## Requirements

- **Linux or macOS**, x64 or arm64.
- **Node.js 18 or later** to install it from npm. Building from source and running the tests needs 22.18 or later.
- **Git**. Cloning this repository needs 2.30 or later, because it uses SHA-256 object ids.
- **Claude Code** (`claude` in your `PATH`), or any other MCP client that supports stdio servers.

Docker is not needed, except for the optional SonarQube analysis.

## Install from npm

```sh
npm install -g --allow-scripts=@ladybugdb/core @luisbonilla90/codegraph-mcp
cd /path/to/your/project
claude mcp add --scope project codegraph -- codegraph-mcp /path/to/your/project
codegraph-mcp --sync /path/to/your/project
```

`--allow-scripts` lets the install script of `@ladybugdb/core` copy its prebuilt binary into place; npm 12 blocks
install scripts otherwise, and the graph store is then unavailable. On Node.js 18, npm prints `EBADENGINE` warnings for
build tools of `@ladybugdb/core` that the prebuilt binary does not use; they can be ignored.

`claude mcp add` writes `.mcp.json` in the current folder and `--sync` builds the first index. Then:

1. Add `.mcp.json` to the project's `.gitignore`: it contains paths of your machine.
2. Restart Claude Code in the project and approve the `codegraph` server when asked.
3. Paste the snippet from [claude-code.md](claude-code.md) into the project's `CLAUDE.md`, so the agent knows when to
   use each tool.

Repeat the last three commands for each project. To set [options](#options), add `-e NAME=value` after `codegraph`.
Other MCP clients use `codegraph-mcp` as the command and the project path as its only argument.

To update, run `npm install -g --allow-scripts=@ladybugdb/core @luisbonilla90/codegraph-mcp@latest` and restart
Claude Code. To uninstall, run `claude mcp remove --scope project codegraph` in each project, then `npm uninstall -g @luisbonilla90/codegraph-mcp`
and delete `~/.codegraph`, which only holds generated data and logs.

The rest of this guide installs from source instead, which remains fully supported. `scripts/claude-register` is only
in the repository, not in the npm package.

## 1. Install from source

```sh
git clone https://github.com/luisbonilla90/codegraph-mcp.git
cd codegraph-mcp
npm ci
npm run build
```

It works with npm 10 and npm 12. npm 12 runs only the install scripts listed under `allowScripts` in `package.json`,
which allows the one that puts LadybugDB's prebuilt binary in place; no extra option is needed.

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

## Update (source install)

```sh
git pull
npm ci
npm run build
```

Restart Claude Code afterwards: running servers keep using the old version. Indexes are rebuilt when needed.

## Uninstall (source install)

In each project, run `claude mcp remove --scope project codegraph`. Then delete the `codegraph-mcp` folder and
`~/.codegraph`, which only holds generated data and logs.

## Problems

- **`codegraph-mcp` not found by the client:** global npm commands belong to one Node.js installation (with nvm, one
  version), and clients started outside a shell may not see it. Register the absolute paths of `node` and of the
  command (`command -v codegraph-mcp`) instead.
- **`ERR_REQUIRE_ESM` during `npm run build`:** your Node.js is too old to build. Use 22.18 or later.
- **`node not found`, or the server does not start:** clients started outside a shell may not see a Node.js installed
  with nvm. Use the absolute path of `node` as `command`, or run
  `CODEGRAPH_NODE=/path/to/node scripts/claude-register <project>`.
- **`missing .../dist/index.js`:** run `npm run build`.
- **`LadybugDB backend unavailable`:** there is no prebuilt binary for your platform, or the install was incomplete. Run
  `npm ci` again (for an npm install, repeat the install command with its `--allow-scripts`
  option). On an unsupported platform, install with `npm ci --ignore-scripts` and set `CODEGRAPH_BACKEND=none`.
- **A tool finds nothing in a file:** it may be ignored by git, be larger than 1 MB, be minified, or be in a folder such
  as `dist` or `vendor`. See [Indexing rules](../README.md#indexing-rules).
- **`diff_vs_base` fails in a shallow or partial clone:** the base commit is not on your machine and the server never
  fetches. Run `git fetch` yourself.
