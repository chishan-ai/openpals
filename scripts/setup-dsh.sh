#!/usr/bin/env bash
# Clone or update the local DeepSeek Harness reference checkout to the commit
# pinned in .dsh-commit. The checkout lives in ./deepseek-harness (git-ignored).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ref="$(tr -d '[:space:]' < "$root/.dsh-commit")"
dir="$root/deepseek-harness"
url="https://github.com/deepseek-ai/deepseek-harness.git"

if [ ! -d "$dir/.git" ]; then
  git clone --depth 1 "$url" "$dir"
fi

if [ "$(git -C "$dir" rev-parse HEAD)" != "$ref" ]; then
  git -C "$dir" fetch --depth 1 origin "$ref"
  git -C "$dir" checkout --detach FETCH_HEAD
fi

echo "deepseek-harness at $(git -C "$dir" rev-parse --short HEAD)"
