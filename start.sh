#!/bin/sh
# 智能座舱助手（方案 B，智能座舱助手重构版）一键启动（Linux / Mac）
# 4 个进程：service:3010 agent:3020 gateway:18888 client:5173
# 浏览器：http://localhost:5173  评测：POST /api/eval
# 没 Key 也能跑（默认 Mock）；按 Ctrl+C 全部停止
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "[提示] 没找到 Node.js。请先去 https://nodejs.org 装 Node 18+，装完再运行 ./start.sh。"
  echo "      没装 Node 不会静默失败，就是上面这句提示。"
  exit 1
fi
node start.mjs
