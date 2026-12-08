# Release 下载说明

目标 Release：`v0.2.6-public`。

Release 应包含完整本地包压缩文件，至少包括：

- 源码与文档：`README.md`、`LICENSE.md`、`REPORT.md`、`TEST_EVIDENCE.md`、`docs/`。
- 3D 资产：`client/public/id4-model.glb`、`client/public/id4-model-fast.glb`。
- 图片资产：`client/public/desert-sunset-bg.jpg`、`client/public/silver-suv.png`。
- 展示资产：`docs/screenshots/overview-3d-1280x720.png`、`docs/screenshots/wuxin-3d-showcase.mp4`。
- 证据文件：`A1证据_修订版_当前复测补充.pdf`、`quant_evidence_source.docx`、`evidence/`。

不要把 `.env.local`、`memory.json`、日志或真实 API Key 放进 Release。

说明：GitHub 连接器当前只能推送文本文件，不能创建 Release 或上传二进制 Release 资产；Release 资产需要通过 GitHub 网页、Git 命令行或 GitHub CLI 发布。

完整资产可用 `scripts/publish-to-github.ps1` 在 Windows 上通过 Git/GitHub CLI 发布；脚本会克隆仓库、复制完整包、排除密钥和日志、推送，并尝试创建 Release。

方案 A 老版本保留在 `legacy/plan-a-python/`，下载入口：https://github.com/tangs666/wuxinzhicang/tree/main/legacy/plan-a-python 。它是最开始的基础版，当前主推仍是根目录最新项目。
