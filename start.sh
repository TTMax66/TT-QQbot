#!/usr/bin/env bash
# QQ 机器人（独立版）启动脚本 —— Linux / macOS
#
# 用法：
#   ./start.sh              正常启动
#   ./start.sh --verbose    多打日志
#   ./start.sh --check      只检查配置
#
# 如果提示没有执行权限：chmod +x start.sh

set -u

cd "$(dirname "$0")" || exit 1

echo ""
echo "  ============================================"
echo "   QQ 机器人（独立版）"
echo "  ============================================"
echo ""

# 优先用文件夹里自带的便携 Node（node/bin/node 或 node/node），
# 这样整个文件夹复制到没装 Node 的机器也能直接跑；其次才是 PATH 和常见位置。
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
NODE_BIN=""
for cand in "$APP_DIR/node/bin/node" "$APP_DIR/node/node"; do
  if [ -x "$cand" ]; then NODE_BIN="$cand"; break; fi
done

if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi
if [ -z "$NODE_BIN" ]; then
  for cand in /usr/local/bin/node /usr/bin/node "$HOME/.nvm/current/bin/node" /opt/homebrew/bin/node; do
    if [ -x "$cand" ]; then NODE_BIN="$cand"; break; fi
  done
fi

if [ -z "$NODE_BIN" ]; then
  echo "  [X] 没找到 Node.js。"
  echo ""
  echo "      请先安装 Node.js 20 或更高版本："
  echo "        Debian/Ubuntu : sudo apt install nodejs"
  echo "        macOS (brew)  : brew install node"
  echo "        官方安装包    : https://nodejs.org/"
  echo ""
  echo "      或者把便携版解压到本文件夹的 node/ 目录（node/bin/node），"
  echo "      这样整个文件夹拷到没装 Node 的机器也能直接跑。"
  echo ""
  echo "      装完后重新运行 ./start.sh"
  echo ""
  exit 1
fi

echo "  Node.js $("$NODE_BIN" -v 2>/dev/null)"

# 版本检查：Node 20 以下没有全局 fetch / WebSocket，跑不起来
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "${NODE_MAJOR:-0}" -lt 20 ] 2>/dev/null; then
  echo ""
  echo "  [X] Node.js 版本太旧（需要 20 或更高），现在是 $("$NODE_BIN" -v 2>/dev/null)。"
  echo "      请去 https://nodejs.org/ 更新。"
  echo ""
  exit 1
fi

echo ""

export QQBOT_LAUNCHER=1
while true; do
  "$NODE_BIN" "$(dirname "$0")/src/main.mjs" "$@"
  CODE=$?
  if [ "$CODE" -eq 75 ]; then
    echo ""
    echo "  正在重启（主程序要求，exit 75）…"
    sleep 1
    continue
  fi
  break
done

echo ""
echo "  程序已退出（exit $CODE）。"
# 双击运行时窗口会立刻消失，停在最后一步等回车
if [ -t 0 ]; then
  printf "  按回车关闭…"
  read -r _
fi
exit $CODE
