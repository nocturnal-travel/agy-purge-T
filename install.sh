#!/bin/sh
# agy-purge 一键安装 / 修复 / 卸载（macOS / Linux）
#   ./install.sh                              安装到用户级
#   ./install.sh --scope project              安装到当前仓库（.agents/plugins）
#   ./install.sh --grants                     同时写全局 Always Allow
#   ./install.sh --layers=inject,gate         只启用指定层
#   ./install.sh --repair                     升级后修复 / 重渲染 hooks.json
#   ./install.sh --uninstall [--purge-prompt] 卸载插件并清理数据
#   ./install.sh --allow-shim-runtime         无 Node 时显式允许 agy-node 垫片
#   ./install.sh status | doctor | serve ...  直接透传给 agy-purge CLI
set -eu

ROOT=$(cd "$(dirname "$0")" && pwd)
CLI="$ROOT/bin/agy-purge.mjs"

usage() {
  cat <<'EOF'
agy-purge 一键安装 / 修复 / 卸载（macOS / Linux）

用法：
  ./install.sh                              安装到用户级（默认）
  ./install.sh --scope project              安装到当前仓库（.agents/plugins）
  ./install.sh --grants                     同时写入 globalPermissionGrants.allow
  ./install.sh --layers=inject,gate         只启用指定层（inject/gate/continue/log）
  ./install.sh --root DIR                   指定 customization 根目录
  ./install.sh --repair                     升级后修复：重渲染 hooks、补回漂移文件
  ./install.sh --uninstall [--purge-prompt] 卸载插件并清理数据
  ./install.sh --allow-shim-runtime         无 Node 时显式允许 agy-node 垫片
  ./install.sh <subcommand> [选项]          直接运行 CLI 子命令（status/doctor/revert/prompt/serve/...）
EOF
}

node_major() {
  bin="$1"
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  ver=$("$bin" -v 2>/dev/null || true)
  ver=${ver#v}
  major=${ver%%.*}
  case "$major" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$major" -ge 18 ] || return 1
  printf '%s' "$major"
}

find_node() {
  allow_shim="$1"
  if [ -n "${AGY_PURGE_NODE:-}" ]; then
    if major=$(node_major "$AGY_PURGE_NODE"); then
      NODE_BIN="$AGY_PURGE_NODE"
      NODE_NOTE="AGY_PURGE_NODE · v$major"
      return 0
    fi
    echo "AGY_PURGE_NODE 指向的不是可用的 Node(>=18)：$AGY_PURGE_NODE" >&2
    return 1
  fi

  if on_path=$(command -v node 2>/dev/null); then
    if major=$(node_major "$on_path"); then
      NODE_BIN="$on_path"
      NODE_NOTE="PATH · v$major"
      return 0
    fi
  fi

  for candidate in \
    "$HOME/.nvm/current/bin/node" \
    "$HOME/.volta/bin/node" \
    "$HOME/.fnm/current/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "/usr/bin/node"
  do
    if major=$(node_major "$candidate"); then
      NODE_BIN="$candidate"
      NODE_NOTE="系统路径 · v$major"
      return 0
    fi
  done

  if [ "$allow_shim" = "1" ]; then
    xdg_cfg="${XDG_CONFIG_HOME:-$HOME/.config}"
    g_dir="${AGY_PURGE_GEMINI_DIR:-${GEMINI_DIR:-$HOME/.gemini}}"
    for candidate in \
      "$xdg_cfg/antigravity/bin/agy-node" \
      "$xdg_cfg/antigravity/bin/agy-node.sh" \
      "$xdg_cfg/Antigravity/bin/agy-node" \
      "$xdg_cfg/Antigravity/bin/agy-node.sh" \
      "$g_dir/antigravity-cli/bin/agy-node" \
      "$HOME/Library/Application Support/Antigravity/bin/agy-node" \
      "$HOME/Library/Application Support/Antigravity/bin/agy-node.sh"
    do
      if major=$(node_major "$candidate"); then
        echo "警告：使用 Antigravity 自带的 agy-node 垫片（$candidate）" >&2
        NODE_BIN="$candidate"
        NODE_NOTE="agy-node 垫片（显式允许）· v$major"
        return 0
      fi
    done
  fi

  cat >&2 <<'EOF'
未找到可用的 Node.js（>= 18）。

请任选其一：
  1. 安装 Node.js 18+：https://nodejs.org 或使用系统包管理器 / nvm（推荐）
  2. 已有 Node 但不在 PATH：export AGY_PURGE_NODE="/path/to/node"
  3. 不想装 Node：加 --allow-shim-runtime 使用 Antigravity 自带 agy-node 垫片

未做任何改动。
EOF
  return 1
}

# 解析子命令与快捷开关（不破坏含空格的参数）
EXPLICIT_CMD=""
if [ "$#" -gt 0 ]; then
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    status|install|apply|revert|restore|uninstall|repair|prompt|doctor|check|serve|ui|test-hook|hooks-preview|version|help)
      EXPLICIT_CMD="$1"
      shift
      ;;
  esac
fi

MODE="${EXPLICIT_CMD:-install}"
ALLOW_SHIM=0
[ "${AGY_PURGE_ALLOW_APP_NODE:-0}" = "1" ] && ALLOW_SHIM=1
JSON_MODE=0
SCOPE="user"
CUSTOM_ROOT=""
EXPECT_VALUE=""

n=$#
i=0
while [ "$i" -lt "$n" ]; do
  arg=$1
  shift
  i=$((i + 1))

  if [ -n "$EXPECT_VALUE" ]; then
    case "$EXPECT_VALUE" in
      scope) SCOPE="$arg" ;;
      root) CUSTOM_ROOT="$arg" ;;
    esac
    EXPECT_VALUE=""
    set -- "$@" "$arg"
    continue
  fi

  case "$arg" in
    -h|--help)
      if [ -z "$EXPLICIT_CMD" ]; then
        usage
        exit 0
      fi
      set -- "$@" "$arg"
      ;;
    --repair)
      [ -z "$EXPLICIT_CMD" ] && MODE="repair"
      ;;
    --uninstall)
      [ -z "$EXPLICIT_CMD" ] && MODE="uninstall"
      ;;
    --allow-shim-runtime)
      ALLOW_SHIM=1
      set -- "$@" "$arg"
      ;;
    --json)
      JSON_MODE=1
      set -- "$@" "$arg"
      ;;
    --scope)
      EXPECT_VALUE="scope"
      set -- "$@" "$arg"
      ;;
    --scope=*)
      SCOPE="${arg#--scope=}"
      set -- "$@" "$arg"
      ;;
    --root)
      EXPECT_VALUE="root"
      set -- "$@" "$arg"
      ;;
    --root=*)
      CUSTOM_ROOT="${arg#--root=}"
      set -- "$@" "$arg"
      ;;
    *)
      set -- "$@" "$arg"
      ;;
  esac
done

NODE_BIN=""
NODE_NOTE=""
find_node "$ALLOW_SHIM" || exit 1

[ "$JSON_MODE" -eq 0 ] && echo "运行时: $NODE_BIN ($NODE_NOTE)"

set +e
"$NODE_BIN" "$CLI" "$MODE" "$@"
CODE=$?
set -e

if [ "$CODE" -eq 0 ]; then
  case "$MODE" in
    install|apply|repair)
      if [ "$SCOPE" = "project" ]; then
        HOOKS_FILE="$(pwd)/.agents/plugins/agy-purge/hooks.json"
      else
        if [ -n "$CUSTOM_ROOT" ]; then
          CFG_ROOT="$CUSTOM_ROOT"
        elif [ -n "${ANTIGRAVITY_CONFIG_DIR:-}" ]; then
          CFG_ROOT="$ANTIGRAVITY_CONFIG_DIR"
        elif [ -n "${GEMINI_CONFIG_DIR:-}" ]; then
          CFG_ROOT="$GEMINI_CONFIG_DIR"
        else
          G_DIR="${AGY_PURGE_GEMINI_DIR:-${GEMINI_DIR:-$HOME/.gemini}}"
          CFG_ROOT="$G_DIR/config"
        fi
        HOOKS_FILE="$CFG_ROOT/plugins/agy-purge/hooks.json"
      fi

      if [ -f "$HOOKS_FILE" ] && grep -Eiq 'Antigravity\.exe|ELECTRON_RUN_AS_NODE' "$HOOKS_FILE"; then
        echo "警告：hooks.json 里仍指向宿主 exe / ELECTRON_RUN_AS_NODE：$HOOKS_FILE" >&2
        echo "请确认使用真实 Node 18+ 后运行 ./install.sh --repair 重新渲染。" >&2
        CODE=1
      fi
      ;;
  esac
fi

exit "$CODE"
