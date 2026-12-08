# 资产清单

完整本地包包含以下二进制资产。GitHub 连接器只能推送文本文件时，这些文件需要通过 Git 命令行或网页上传补齐；其中 `id4-model.glb` 约 44 MB，超过 GitHub 网页上传单文件 25 MB 限制，完整推送建议使用 Git，必要时评估 Git LFS 配额。

- `client/public/id4-model.glb`：ID.4 原始车模，约 44 MB，CC BY 4.0，作者 tonielpro520。
- `client/public/id4-model-fast.glb`：压缩车模，约 14 MB。
- `client/public/desert-sunset-bg.jpg`：荒漠夕阳背景图。
- `client/public/silver-suv.png`：静态车辆图，WebGL 不可用时降级显示。
- `docs/screenshots/overview-3d-1280x720.png`：1280×720 WebGL 3D 车模运行截图。
- `docs/screenshots/wuxin-3d-showcase.mp4`：3D 展示短视频。
- `A1证据_修订版_当前复测补充.pdf`：证据补充 PDF。
- `quant_evidence_source.docx`：量化证据源文档。

原始车模 `id4-model.glb` 超过网页单文件限制时，仓库中提供 `id4-model.glb.part1`、`part2`、`part3` 分卷，运行 `scripts/reassemble-id4-model.ps1` 可合并还原。
