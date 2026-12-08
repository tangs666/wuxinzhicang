#!/bin/sh
# 一键启动（Linux / macOS）：./start.sh —— 启动服务后自动打开浏览器
cd "$(dirname "$0")"
python3 app.py &
SERVER_PID=$!
sleep 2
if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "http://127.0.0.1:8000" >/dev/null 2>&1 &
elif command -v open >/dev/null 2>&1; then
  open "http://127.0.0.1:8000" >/dev/null 2>&1 &
else
  echo "浏览器没有自动打开，请手动打开 http://127.0.0.1:8000"
fi
echo "座舱助手已启动：http://127.0.0.1:8000（服务进程 $SERVER_PID，关掉终端即停止）"
wait $SERVER_PID
