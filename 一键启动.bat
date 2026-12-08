@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 智能座舱助手 - 一键启动 v0.2.6
echo ============================================================
echo  智能座舱助手 一键启动（启动脚本 v0.2.6）
echo  4 个进程：service:3010 agent:3020 gateway:18888 client:5173
echo  浏览器：http://localhost:5173  评测：POST /api/eval
echo  没 Key 也能跑（默认 Mock）；按 Ctrl+C 全部停止
echo  黑窗口就是程序本身，关了它页面就停了
echo ============================================================
echo [%date% %time%] 一键启动开始（启动脚本 v0.2.6） >> "%~dp0start.log"
if not exist "%~dp0start.mjs" goto :NotExtracted
if not exist "%~dp0server.mjs" goto :NotExtracted
set "PATH=D:\nodejs;C:\Program Files\nodejs;%PATH%"
where node >nul 2>nul
if errorlevel 1 goto :NoNode
for /f "tokens=*" %%v in ('node --version') do set NODEVER=%%v
if errorlevel 1 goto :NoNode
echo [OK] Node %NODEVER% 已找到，正在启动 4 个进程……
echo [%date% %time%] Node %NODEVER% 已找到 >> "%~dp0start.log"
node start.mjs
if errorlevel 3 goto :PortBusy
echo.
echo [已退出] 启动程序退出了，退出码 %errorlevel%。
echo 如果上面写着 EADDRINUSE，说明已经有一个在跑了：先关掉旧的黑窗口，再双击一次。
echo 如果上面写着找不到模块或端口被占，把 start.log 和这段话拍给我。
echo 启动日志已写到 start.log。
pause
exit /b 0
:PortBusy
echo.
echo [端口被占] 5173 / 3010 / 3020 / 18888 里有端口已经被占了（可能旧窗口还没关）。
echo 先关掉之前那个黑窗口，再双击一次启动。
echo 详情见 start.log。
pause
exit /b 3
:NoNode
echo.
echo [没找到 Node.js] 双击启动需要 Node.js（v18 或更高）。
echo 请先去 https://nodejs.org 装 LTS 版（装到 D:\nodejs 或默认位置都行），装完再双击这个文件。
echo 如果刚装完还报这个，重启一次电脑再试（PATH 没刷新）。
pause
exit /b 2
:NotExtracted
echo.
echo [提示] 没找到 start.mjs：你现在可能是在压缩包里直接点的。
echo 请先把 UI界面重构版1.0.zip 右键“全部解压缩”到一个文件夹，再进那个文件夹双击 start。
echo 不要在压缩包窗口里直接双击，那样是跑不起来的。
pause
exit /b 1
