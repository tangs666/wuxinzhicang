# 仓库结构

- `README.md`：项目介绍、启动方式、功能说明。
- `LICENSE.md`：公开查看、禁止商用和比赛使用的许可证。
- `REPORT.md`：技术报告正文。
- `TEST_EVIDENCE.md`：测试证据与复测记录。
- `ANALYSIS.md`：来源、借鉴与原创边界分析。
- `versions.md`：版本记录与归属说明。
- `server.mjs` / `start.mjs` / `eval_adapter.mjs`：服务端、启动入口、评测入口。
- `client/`：前端界面、3D 车模逻辑与本地 vendor 依赖。
- `client/public/`：车模、背景图、车辆图片等静态资源。
- `docs/`：发布说明、截图、仓库结构与资产清单。
- `evidence/`：量化证据数据与报告。
- `tests/`：回归测试。
- `tools/`：辅助脚本。

本地密钥、记忆数据和日志不进仓库：`.env.local`、`memory.json`、`*.log` 已被 `.gitignore` 忽略。
