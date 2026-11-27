#!/usr/bin/env bash
# Provision or verify the local git-ignored verification toolchain under ./.tools/:
# - Node.js satisfying ^24.22.3 || >=26.13.1 (falls back to downloading v26.13.1 into .tools/node)
# - @deepseek-ai/dsh@0.2.3-alpha.2 + playwright-core under .tools/dsh
# - Optional: pass --with-electron to also provision electron@44 under .tools/electron
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tools_dir="$root/.tools"
dsh_version="0.2.3-alpha.2"
node_fallback_version="26.13.1"
with_electron=0

for arg in "$@"; do
  case "$arg" in
    --with-electron) with_electron=1 ;;
    *)
      echo "Usage: $0 [--with-electron]" >&2
      exit 1
      ;;
  esac
done

check_node_version() {
  local bin="$1"
  [ -x "$bin" ] || return 1
  "$bin" -e '
    const [maj, min, pat] = process.versions.node.split(".").map(Number);
    const ok24 = maj === 24 && (min > 22 || (min === 22 && pat >= 3));
    const ok26 = maj > 26 || (maj === 26 && (min > 13 || (min === 13 && pat >= 1)));
    process.exit(ok24 || ok26 ? 0 : 1);
  ' >/dev/null 2>&1
}

node_bin=""
if [ -n "${NODE_BIN_DIR:-}" ] && check_node_version "$NODE_BIN_DIR/node"; then
  node_bin="$NODE_BIN_DIR/node"
elif check_node_version "$tools_dir/node/bin/node"; then
  node_bin="$tools_dir/node/bin/node"
elif command -v node >/dev/null 2>&1 && check_node_version "$(command -v node)"; then
  node_bin="$(command -v node)"
else
  os_raw="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch_raw="$(uname -m)"
  case "$arch_raw" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64) arch="x64" ;;
    *) echo "Unsupported CPU architecture: $arch_raw" >&2; exit 1 ;;
  esac
  tarball="node-v${node_fallback_version}-${os_raw}-${arch}.tar.gz"
  url="https://nodejs.org/dist/v${node_fallback_version}/${tarball}"
  echo "Installing local Node v${node_fallback_version} (${os_raw}-${arch}) into .tools/node..."
  mkdir -p "$tools_dir/node"
  curl -fsSL "$url" | tar -xz -C "$tools_dir/node" --strip-components=1
  node_bin="$tools_dir/node/bin/node"
fi

node_dir="$(dirname "$node_bin")"
export PATH="$node_dir:$PATH"

dsh_dir="$tools_dir/dsh"
if [ ! -f "$dsh_dir/node_modules/@deepseek-ai/dsh/package.json" ] \
  || [ "$("$node_bin" -p "require('$dsh_dir/node_modules/@deepseek-ai/dsh/package.json').version" 2>/dev/null || true)" != "$dsh_version" ] \
  || [ ! -d "$dsh_dir/node_modules/playwright-core" ]; then
  echo "Installing @deepseek-ai/dsh@${dsh_version} + playwright-core into .tools/dsh..."
  mkdir -p "$dsh_dir"
  [ -f "$dsh_dir/package.json" ] || printf '{\n  "name": "dsh-mp-dev-tools",\n  "private": true\n}\n' > "$dsh_dir/package.json"
  npm --prefix "$dsh_dir" install --no-fund --no-audit "@deepseek-ai/dsh@${dsh_version}" "playwright-core@^1.52.0"
fi

if [ "$with_electron" -eq 1 ]; then
  elec_dir="$tools_dir/electron"
  if [ ! -f "$elec_dir/node_modules/electron/package.json" ]; then
    echo "Installing electron@44 into .tools/electron..."
    mkdir -p "$elec_dir"
    [ -f "$elec_dir/package.json" ] || printf '{\n  "name": "dsh-mp-electron-tools",\n  "private": true\n}\n' > "$elec_dir/package.json"
    npm --prefix "$elec_dir" install --no-fund --no-audit "electron@^44.0.0"
  fi
fi

echo "Dev tools ready: node=$("$node_bin" -v), dsh=${dsh_version}"
