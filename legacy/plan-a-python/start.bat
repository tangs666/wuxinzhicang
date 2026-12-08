@echo off
chcp 936 >nul
REM 一键启动（Windows）：双击 start.bat，服务起来后浏览器自动打开，不用手动输地址
cd /d %~dp0
python --version >nul 2>&1
if errorlevel 1 (
  echo 没找到 Python，请先装 Python 3.11，安装时勾选 Add Python to PATH，再双击一次。
  pause
  exit /b 1
)
start "座舱助手服务" python app.py
timeout /t 3 /nobreak >nul
start "" http://127.0.0.1:8000
echo 服务已启动，浏览器已自动打开。
echo 不要关闭标题为“座舱助手服务”的黑窗口，关了它服务就停了；不用的时候直接关掉那个窗口就行。
exit
