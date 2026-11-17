#!/usr/bin/env bash
# One-time install of the `graph` indexer binary, verified by SHA-256.
# This is the ONLY step that touches the network. The MCP server itself never downloads anything.
set -euo pipefail

URL="https://github.com/CartographAI/graph/releases/download/v0.1.0/graph"
SHA256="bb6048a639c39a8f83cf8be5b5744289229843e7d39b7bffa04f4501ab9f1c8d"
DEST_DIR="${CODEGRAPH_HOME:-$HOME/.codegraph}/bin"
DEST="$DEST_DIR/graph"

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "Upstream binary is macOS arm64 only (Apple Silicon)." >&2
  exit 1
fi

mkdir -p "$DEST_DIR"
chmod 700 "${CODEGRAPH_HOME:-$HOME/.codegraph}"
TMP="$(mktemp "$DEST_DIR/graph.XXXXXX")"
trap 'rm -f "$TMP"' EXIT

curl -fsSL --proto '=https' --tlsv1.2 -o "$TMP" "$URL"
ACTUAL="$(shasum -a 256 "$TMP" | awk '{print $1}')"
if [[ "$ACTUAL" != "$SHA256" ]]; then
  echo "SHA-256 mismatch! expected $SHA256 got $ACTUAL. Aborting." >&2
  exit 1
fi

chmod 755 "$TMP"
xattr -d com.apple.quarantine "$TMP" 2>/dev/null || true
mv -f "$TMP" "$DEST"
trap - EXIT
echo "Installed and verified: $DEST"
