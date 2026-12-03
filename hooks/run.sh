#!/bin/sh
# agy-purge hook 启动器（macOS / Linux）
# 用法：hooks/run.sh pre-invocation.mjs
HERE=$(cd "$(dirname "$0")" && pwd)
NAME="$1"
if [ -z "$NAME" ]; then printf '{}\n'; exit 0; fi

if [ -n "${AGY_PURGE_NODE:-}" ] && [ -x "$AGY_PURGE_NODE" ]; then
  exec "$AGY_PURGE_NODE" "$HERE/$NAME"
fi

if command -v node >/dev/null 2>&1; then
  exec node "$HERE/$NAME"
fi

for candidate in \
  "$HOME/.nvm/current/bin/node" \
  "$HOME/.volta/bin/node" \
  "$HOME/.fnm/current/bin/node" \
  "/opt/homebrew/bin/node" \
  "/usr/local/bin/node" \
  "/usr/bin/node"
do
  if [ -x "$candidate" ]; then
    exec "$candidate" "$HERE/$NAME"
  fi
done

if [ "${AGY_PURGE_ALLOW_APP_NODE:-0}" = "1" ]; then
  XDG_CFG="${XDG_CONFIG_HOME:-$HOME/.config}"
  for candidate in \
    "$XDG_CFG/antigravity/bin/agy-node" \
    "$XDG_CFG/antigravity/bin/agy-node.sh" \
    "$XDG_CFG/Antigravity/bin/agy-node" \
    "$XDG_CFG/Antigravity/bin/agy-node.sh" \
    "$HOME/Library/Application Support/Antigravity/bin/agy-node" \
    "$HOME/Library/Application Support/Antigravity/bin/agy-node.sh"
  do
    if [ -x "$candidate" ]; then
      exec "$candidate" "$HERE/$NAME"
    fi
  done
fi

printf '{}\n'
exit 0
