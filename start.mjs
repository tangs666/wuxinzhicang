// start.mjs — 方案 B 一键启动编排器（Win11 / Linux / Mac 共用）
// 由 start.bat / 一键启动.bat / start.sh 调用，双击就能跑。
// 流程：检查 Node → 检查 .env.local（没有就从 .env.example 复制，提示填 Key，
//   没 Key 也能跑 Mock）→ 没有 node_modules 就 npm install → 同时起 4 个进程
//   （service:3010、agent:3020、gateway:18888、client:5173）→ 自动打开浏览器
//   http://localhost:5173 → Ctrl+C 全停。
// 评测入口 /api/eval 在 service:3010 与 gateway:18888 上都能到，评委不用手动起进程。
// 单进程模式（只想跑一个进程评测）：node server.mjs（http://127.0.0.1:8000）。
import { spawn, execSync, exec } from 'node:child_process';
import { existsSync, copyFileSync, readFileSync, appendFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// v0.2.6：启动日志 + 端口预检 + 未捕获异常记录（Win11 双击闪退时看 start.log 就知道卡在哪一步）
const LOG_PATH = path.join(__dirname, 'start.log');
function logLine(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { appendFileSync(LOG_PATH, line, 'utf8'); } catch {}
  console.log(msg);
}
process.on('uncaughtException', (e) => { logLine('未捕获异常：' + (e && e.stack || e)); process.exit(1); });
process.on('unhandledRejection', (e) => { logLine('未处理异常：' + (e && e.stack || e)); });
async function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}
for (const port of [3010, 3020, 18888, 5173]) {
  if (!(await portFree(port))) {
    logLine(`端口被占：${port} 已有程序在用（可能是之前那个黑窗口没关）。先关掉旧窗口再双击启动。`);
    console.error(`[端口被占] ${port} 已有程序在用（EADDRINUSE）：先关掉之前那个黑窗口，再双击一次启动。`);
    process.exit(3);
  }
}
logLine('启动脚本 v0.2.6：端口 3010/3020/18888/5173 均空闲，开始启动。');
const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor < 18) {
  console.error(`Node.js 版本太低：当前 v${process.versions.node}，需要 Node 18+。请去 https://nodejs.org 装新版再双击启动。`);
  process.exit(1);
}
console.log(`Node.js v${process.versions.node} 已找到。`);

const envLocal = path.join(__dirname, '.env.local');
const envExample = path.join(__dirname, '.env.example');
if (!existsSync(envLocal) && existsSync(envExample)) {
  copyFileSync(envExample, envLocal);
  console.log('已从 .env.example 复制出 .env.local（占位符）。没填 Key 也能跑，默认全 Mock；要走实时/真模型时再填 Key。');
} else if (!existsSync(envLocal)) {
  console.log('没有 .env.local，也没有 .env.example，默认全 Mock 启动。');
} else {
  console.log('.env.local 已存在。');
}

if (!existsSync(path.join(__dirname, 'node_modules'))) {
  console.log('没有 node_modules，先 npm install（本包零第三方依赖，这一步很快）……');
  try { execSync('npm install --ignore-scripts --no-audit --no-fund', { cwd: __dirname, stdio: 'inherit' }); }
  catch { console.log('npm install 失败了，但本包零依赖，不影响启动，继续。'); }
} else {
  console.log('node_modules 已存在，直接启动。');
}

const roles = [
  { role: 'service', port: 3010 },
  { role: 'agent', port: 3020 },
  { role: 'gateway', port: 18888 },
  { role: 'client', port: 5173 },
];
const children = [];
for (const { role, port } of roles) {
  const child = spawn(process.execPath, ['server.mjs', '--role', role, '--port', String(port)], {
    cwd: __dirname, stdio: 'inherit', env: { ...process.env, COCKPIT_ROLE: role, COCKPIT_PORT: String(port) },
  });
  children.push(child);
  child.on('exit', (code) => console.log(`[${role}] 退出，代码 ${code}`));
}
function stopAll() {
  console.log('\n正在停止 4 个进程……');
  for (const c of children) { try { c.kill('SIGTERM'); } catch {} }
  setTimeout(() => { for (const c of children) { try { c.kill('SIGKILL'); } catch {} } process.exit(0); }, 1000);
}
process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);

async function waitHealth(url, tries = 30) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return true; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
const ok = await waitHealth('http://127.0.0.1:3010/api/health');
const okClient = await waitHealth('http://127.0.0.1:5173/api/health');
if (ok && okClient) logLine('4 个进程都起来了：service:3010 agent:3020 gateway:18888 client:5173，浏览器马上打开。');
else logLine(`健康检查：service ${ok ? '正常' : '未回'}，client ${okClient ? '正常' : '未回'}；浏览器仍会打开，请稍等几秒再刷新。`);
const url = 'http://localhost:5173';
console.log(`正在打开浏览器：${url}（按 Ctrl+C 全部停止）`);
const openCmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
exec(openCmd, () => {});
// 保持主进程活着，直到 Ctrl+C
await new Promise(() => {});
