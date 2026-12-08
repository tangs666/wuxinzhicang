# 方案 B 改编分析：Qwen smart-cockpit 为主底座，取五家之长补短板

> 工作目录：`workspace/goals/goal-2/qwen-track/`
> 原版项目：`workspace/goals/goal-2/cockpit-assistant/` —— **绝对不动，本次分析与改编未改它任何一个文件。**
> 分析日期：2026-12-02（上游清点以当日 clone 的 `QwenAudio/qwen-audio-agent` 为准，版本 v2.1.0）
> 结论先行：**Qwen smart-cockpit 可以做主底座，法律上允许参赛，但原样交不了；改编到能提交约 18–24 小时纯工作量。按 12 月 2 日晚算，到 12 月 6 日上午截止前赶得上，但没有缓冲，必须原版当保险并行。**

## §0 安全说明（先读这一节，决定了本包的交付形态）

1. 上游 Qwen 仓库在本机 clone 后，系统执行风险检查提示：**不要直接运行、安装、构建、测试上游代码，也不要把上游文件原样复制进工作区/仓库/PATH，也不要照抄它的命令与脚本**。本分析遵守这一条：上游源码只用纯文本阅读清点，未在本机执行，未安装它的依赖，未把它的文件复制进 `qwen-track/`。
2. 因此 `qwen-track/` 里的改编包是**按 Qwen smart-cockpit 架构与工具清单重写的洁净室适配实现**（Node.js 标准库，零第三方依赖），不是上游文件的逐字搬运。架构、工具名、路由、benchmark 口径都对齐上游并注明来源；实现代码是本次新写的 AI 生成代码，见 §10 署名口径。
3. **如需逐文件搬运上游源码（把 `examples/smart-cockpit/` 整个拷进来再改），必须由 tang/主 agent 另行确认后，在受控环境里处理**，本包不代办这一步。这一点已在 §7 逐文件改动清单里按“上游文件”逐个标出，搬运时照单执行即可。
4. 密钥铁律（用户已确认 Key 都备好了，但**绝不发到聊天里**）：本包任何文件、日志、zip 里**都没有真密钥**，只有 `.env.example` 占位符。Key 只存在 tang 自己电脑的浏览器 localStorage 或本地 `.env.local`，见 §8。

## §1 结论：主底座为什么是 Qwen，短板在哪里

| 维度 | Qwen smart-cockpit | 原版（Python） | 方案 B 做法 |
|---|---|---|---|
| 语言 | Node.js/TypeScript（JS）+ React | Python + 原生 HTML/JS | 保留 Node.js，不换语言；改编包用 Node 标准库单进程，省去 4 进程与 npm 安装 |
| 成熟度 | 阿里 Qwen 团队，v2.1.0，3,319 星，30 个 release，benchmark 有原始记录 | 2026-11-29 起 4 天迭代，289 条测试全过，Win11 真机验证过 | 以 Qwen 为底座，保留原版已验证的赛题逻辑（否定词、故障不谎报、冷热、记忆） |
| 工具数 | 38 个（6 域） | 33 个（10 域，v0.5.2） | 38 个 Qwen 工具全保留，闪购恢复为仅演示数据，加能耗/空气/电话/充电等，目标 44 个、10 域 |
| 语音 | 真实时语音（DashScope Realtime），前台 1.480 秒 | 浏览器 TTS 播报，语音输入非必做 | 保留实时语音接口（有 Key 才走），无 Key 走 Mock 规则 + TTS |
| 记忆 | 后台 50 轮，前台 Markdown 记忆 | 持久化 40 轮可回想，30 轮是 tang 的底线 | 50 轮持久化，兼容原版“第 N 轮问什么” |
| 评测 | 自有 benchmark（86/500 轮），无赛题 `/api/eval` | 有 `/api/eval`（CLI + HTTP）+ 故障模拟 | 新增 `/api/eval`，字段兼容原版 |
| 能耗健康新颖点 | 无 | 有（三套方案 218/253/251 公里） | 新增，必须做，是 L2 核心 |
| 一键启动 | 4 进程 + npm install + 配 Key | `start.bat` 双击，`python app.py` | 单进程 `node server.mjs`，`start.bat` 双击，Win11 优先 |
| 离线/Mock | 导航/天气走真实高德，断网不可用 | 默认全 Mock，离线可跑可评测 | 默认全 Mock，有 Key 才走实时，见 §8 |

**一句话：Qwen 赢在实时语音、工具目录、前后台分流和 benchmark 方法；原版赢在赛题对齐（评测入口、能耗健康、审计/token、Win11 一键启动、Mock 默认）。方案 B 是把前者的骨架 + 后者的赛题血肉合起来，短板用另外五家补（§5）。**

## §2 上游清点：QwenAudio/qwen-audio-agent

- 仓库：`https://github.com/QwenAudio/qwen-audio-agent`，主包 `qwen-audio-agent` v2.1.0，Apache-2.0，作者为 qwen-audio-agent contributors。
- 本次清点：`git clone --depth 1` 到 `/tmp/qwen-audio-agent`，当日大小 112 MB（整个仓库，未装依赖；只含源码与文档，不含 `node_modules` 与模型权重）。
- 许可证：根目录 `LICENSE` 为 Apache License 2.0（2026-01 版文本），`NOTICE` 写明 Copyright 2026 qwen-audio-agent contributors，`THIRD_PARTY_NOTICES.md` 列第三方组件。Apache-2.0 允许使用、修改、分发（含参赛与商用），条件是：**保留许可证与版权声明、注明改动、不得去掉原作者署名、不得声称整套为己方原创**。见 §10。
- 引擎要求：根 `package.json` 规定 `node ^22.22.2 || ^24.15.0 || >=26.0.0`，`npm >=10`，包管理器 `npm@10.9.4`。本机 Node v24.22.1 符合。
- 例子作者（`examples/smart-cockpit/README.md` 致谢节）：Zhang Binbin（座舱域能力、导航/车控/音乐工具、前后台路由、评测用例）、Li Xu（客户端/Gateway/后台 Agent 边界、实时语音、A2A/MCP）、Peng Zhendong（原始座舱 UI 与视觉资产）、Kong Yuxiang（准确率与时延 benchmark）。

### 2.1 smart-cockpit 文件结构（全部挖出）

```
examples/smart-cockpit/
├── README.md / README_ZH.md            # 例子说明（中英文）
├── agent/                              # 后台 Agent（A2A）
│   ├── server.mjs / executor.mjs / model.mjs / tools.mjs
│   ├── mcp-client.mjs / agent-history.mjs
│   ├── package.json / package-lock.json
│   └── test/ (6 个测试：agent-history, executor, history, integration, model, tools)
├── bootstrap/
│   ├── environment.mjs / preflight.mjs
│   └── test/preflight.test.mjs
├── bench/                              # benchmark
│   ├── README.md / cases/ / evaluator/ / runner/ / results/ / test/
│   ├── cases/: vehicle.jsonl, music.jsonl, navigation.jsonl, weather.jsonl,
│   │           mixed-long-context.jsonl, surface-compare.jsonl
│   └── runner/: run-gold.mjs, run-text.mjs, run-realtime.mjs, run-voice.mjs,
│                run-voice-surface-compare.mjs, run-surface-compare.mjs,
│                run-multi-zone.mjs, controlled-harness.mjs 等
├── client/                             # 前台 React 客户端
│   ├── index.html / vite.config.js / package.json / package-lock.json
│   ├── eslint.config.js
│   ├── public/ / test/
│   └── src/
│       ├── main.jsx / App.jsx / App.css
│       ├── components/: CarModel3D.jsx, ChatPanel.jsx, Dock.jsx, FlashBuyPanel.jsx,
│       │   MapPanel.jsx, MemoryTab.jsx, MultiZonePanel.jsx, MusicPanel.jsx,
│       │   PersonaTab.jsx, SettingsPanel.jsx, SkillTab.jsx, TopBar.jsx,
│       │   VehiclePanel.jsx, VoiceDock.jsx, VoiceWave.jsx
│       ├── audio/activation.js
│       ├── config/: gateway.js, personas.js, voices.js
│       ├── hooks/: useCockpitSkills.js, useCockpitState.js, useGatewayMemory.js,
│       │   useVoiceSession.js, voiceSessionMode.js
│       └── projections/: cockpit-activity.js, cockpit-state.js, environment-events.js,
│           memory-items.js, multi-zone-input.js, navigation-route.js, route-flow.js,
│           task-progress.js, tool-call-debug.js, voice-transcript.js
├── docs/
│   ├── architecture.md / multi-zone.md / replacing-components.md
│   ├── navigation-voice-ui-sync-plan.md / test-matrix.md / demo-recording.zh.md
│   └── framework-architecture.png/.svg
├── gateway/                            # 前台 Gateway（实时会话装配点）
│   ├── server.mjs / environment-events.mjs / profile-bundle.mjs
│   ├── spawn-thinking-tool.mjs / frontend-mcp.json / frontend-profile.json
│   ├── assistant/: action.md, event.mjs, healer.md, sharp.md
│   ├── multi-zone/: coordinator.mjs, events.mjs, policy.mjs, smart-turn.mjs
│   └── test/ (6 个：assistant-profiles, composition, environment-events,
│       frontend-tools, memory-session, multi-zone)
├── service/                            # 场景 Service（状态与工具执行的唯一来源）
│   ├── server.mjs / mcp-server.mjs / cockpit-service.mjs
│   ├── state-store.mjs / vehicle-location.mjs
│   ├── package.json / package-lock.json
│   ├── custom-skills/: store.mjs, temperature-rules.mjs
│   ├── integrations/amap/: client.mjs, services.mjs
│   ├── tools/: registry.mjs, shared.mjs, surface-routing.json/.mjs, README.md
│   │   ├── vehicle/: manifest.json, execute.mjs, README.md
│   │   ├── navigation/: manifest.json, execute.mjs, README.md
│   │   ├── music/: manifest.json, execute.mjs, catalog.mjs, README.md
│   │   ├── weather/: manifest.json, execute.mjs
│   │   ├── flashbuy/: manifest.json, execute.mjs, catalog.mjs
│   │   └── custom-skills/: manifest.json, execute.mjs
│   └── test/ (7 个：amap-client, amap-services, cockpit-service,
│       custom-skill-store, place-search, server, temperature-skills)
└── test/
    ├── preference-memory.test.mjs / tool-surfaces.test.mjs
```

### 2.2 四个进程（入口、端口、依赖、启动命令）

| 进程 | 入口 | 默认端口 | 依赖（package.json 实测） | 启动命令（根 package.json） |
|---|---|---|---|---|
| service（场景服务） | `service/server.mjs` | 3010（`127.0.0.1:3010`） | 仅 `@modelcontextprotocol/sdk ^1.32.1` | `npm run example:smart-cockpit:service`（`node service/server.mjs`） |
| agent（后台 Agent） | `agent/server.mjs` | 3020（`127.0.0.1:3020`，A2A 卡片 `/.well-known/agent-card.json`） | `@a2a-js/sdk 1.0.1`、`@modelcontextprotocol/sdk`、`express ^4.22.2`、`openai ^6.39.0`、`qwen-audio-agent file:../../..` | `npm run example:smart-cockpit:agent` |
| gateway（前台网关） | `gateway/server.mjs` | 18888（`127.0.0.1:18888`） | 复用根包公开导出（gateway-application、backend-adapter-sdk、a2a-backend-adapter） | `npm run example:smart-cockpit:gateway` |
| client（前端） | `client/`（Vite + React 19） | 5173（`http://localhost:5173`，`strictPort: true`） | `react/react-dom ^19.2.6`、`three ^0.184.0`、`@react-three/drei ^10.7.7`、`@react-three/fiber ^9.6.1`、`@amap/amap-jsapi-loader ^1.0.1`、Vite 8 | `npm run example:smart-cockpit:client`（`vite`） |

- 一键启动（上游原命令）：`cp examples/smart-cockpit/.env.example examples/smart-cockpit/.env.local` → 填 Key → `npm run example:smart-cockpit:install`（依次装 service、agent、client 三处依赖）→ `npm run example:smart-cockpit`（先跑 `bootstrap/preflight.mjs`，再用 concurrently 并行拉起 4 个进程，`--kill-others-on-fail`）。
- 进程关系（`docs/architecture.md`）：`client —GCP 7.0→ gateway —A2A→ agent`，三者都经 HTTP/SSE 或 MCP 连 `service`；`service` 是车辆/导航/音乐/天气/闪购状态的唯一来源；Gateway 不接收 `actions[]`，也不理解车辆/路线/媒体/订单结构。
- **方案 B 的改动（关键简化）**：4 进程 + 3 处 `npm install` 对评委 Win11 极不友好（要装 Node 22+、等 npm、4 个窗口、任一挂了全挂）。改编包改成**单进程 Node（标准库，零依赖）**：`node server.mjs` 一个进程同时提供静态页面、`/api/chat`、`/api/eval`、`/api/observability`、`/api/audit`、SSE 状态推送；Qwen 的 4 进程逻辑在 `ANALYSIS.md` 与 `REPORT.md` 里保留为“上游架构对照”，代码层面用路由表等价实现（前台快路径在进程内同步执行，后台慢活进异步队列）。

### 2.3 需要的 Key（只写占位符与去向，不写真值）

`.env.example`（上游原文件，逐行核对过）规定的变量：

| 变量 | 用途 | 去哪里申请 | 填到哪里 |
|---|---|---|---|
| `DASHSCOPE_API_KEY` | 百炼实时语音（前台 Realtime）与后台模型（默认 `qwen3.8-flash`） | 阿里云百炼 DashScope 控制台 | `.env.local`（本地文件，不进 zip）；或设置页 |
| `QWEN_AUDIO_REALTIME_MODEL` | 前台实时模型，默认 `qwen-audio-3.0-realtime-plus` | 同上（模型名，不算密钥） | `.env.local` |
| `DASHSCOPE_MODEL` | 后台 Agent 模型，默认 `qwen3.8-flash` | 同上 | `.env.local` |
| `VITE_AMAP_KEY` / `VITE_AMAP_SECRET` | 高德 JS 地图渲染 | 高德开放平台 lbs.amap.com（JS API Key） | `.env.local` / 设置页 |
| `AMAP_MCP_KEY` | 高德 MCP 地点/路线服务 | 高德开放平台（Web 服务 Key 也可用于服务端路线，见 §8） | `.env.local` / 设置页 |
| `TAVILY_API_KEY`（方案 B 新增，原版已有） | 实时搜索第一层 | tavily.com 免费申请 | 设置页（只存浏览器 localStorage） |
| `AMAP_WEB_KEY`（方案 B 新增，原版已有） | 高德地点搜索 + 驾车路线（服务端） | 高德开放平台 Web 服务 Key | 设置页（只存浏览器 localStorage） |

- **无 Key 也能跑**：方案 B 默认全 Mock（§8），评委不填任何 Key 也能跑通 L1 与评测；填了 Key 才走实时层。这一点与上游不同——上游无 `DASHSCOPE_API_KEY` 就跑不起来实时语音。
- **密钥绝不进 zip、日志、聊天**：`.env.local`、`memory.json`、日志文件全部在 `.gitignore` 与打包排除清单里；`server.mjs` 打日志时只记 host/模型名/状态码，绝不记 Key；设置页保存后只显示掩码（前 3 位 + 后 4 位）。

### 2.4 依赖与安装（上游原样）

- 根包：`express ^4.22.2`、`ws ^8.23.1`、`@modelcontextprotocol/sdk 1.32.1`、`@a2a-js/sdk 1.3.0`、`zod ^4.6.6`、`yaml 2.9.1` 等；`concurrently ^9.2.0` 用于并行拉起 4 进程。
- client 另有 `three`、`@react-three/fiber/drei`（3D 车模）、`@amap/amap-jsapi-loader`（高德地图）。
- **风险**：三处 `npm install` 会下载数百 MB 的 `node_modules`，**绝不能塞进 zip**（比赛上限 200 MB，且评委要自己装）。方案 B 改编包零第三方依赖，`npm install` 这一步直接省掉，zip 只含源码。

## §3 38 个工具逐个清点（上游 `service/tools/*/manifest.json` 实测）

总数 38，6 域。模型实际看到的是前台 37 个 MCP 工具（`mcp__cockpit__*`）+ Gateway 内置 8 个，默认共 45 个函数工具；另有条件内置最多 +6 个（见 README）。

### 3.1 vehicle（11 个）——车控

| # | 工具名 | 作用 | 参数要点 |
|---|---|---|---|
| 1 | `vehicle_location_query` | 查车辆当前城市/区域/地址/坐标 | 无参；默认杭州余杭区文一西路 969 号（`vehicle-location.mjs`，`source: demo-default`） |
| 2 | `vehicle_state_query` | 查车况（全部/空调/温度/舒适/车窗/天窗/开闭件/灯光/音响/充电） | `part` 枚举 15 项 |
| 3 | `vehicle_climate_control` | 空调本体 / 预处理开关、制冷制热、风量 1–8 档 | `action`：start/stop/open/close/set_mode/set_fan；`mode` cool/heat；`fan` 1–8 |
| 4 | `vehicle_temperature_control` | 设温度 / 升 / 降，分主驾/副驾/后排/前排/全车 | `temperature` 16–32；`zone` 默认 driver |
| 5 | `vehicle_window_control` | 车窗开/关/通风/设开度 0–100% | `window`：windowFL/FR/RL/RR/windows/front/rear/left/right，默认主驾 |
| 6 | `vehicle_sunroof_control` | 天窗开/关/通风/翘起/停止 | `action` open/close/vent/tilt/stop |
| 7 | `vehicle_closure_control` | 前备箱/后备箱/充电口/加油口开闭 | `target` 5 项 |
| 8 | `vehicle_comfort_control` | 座椅加热/通风（0–3 档）、方向盘加热（0–2 档）、自动座椅温控 | `target` 5 项，`seat` 7 项 |
| 9 | `vehicle_light_control` | 灯光开/关/闪灯定位 | `light`：headlights/all |
| 10 | `vehicle_sound_control` | 鸣笛 / 外部扬声器提示音 | `action` honk/boombox |
| 11 | `vehicle_charging_control` | 充电开始/停止、上限 50–100%、电流 5–48A、续航模式、充电计划 | `action` 9 项 |

- 初始状态（`service/state-store.mjs` 实测）：空调开、主驾/副驾/后排 25°C、制冷、风量 3 档；车窗/天窗全关；充电上限 80%、电流 16A、标准模式；座椅加热/通风全 0 档。
- **缺口**：无空气净化/内外循环/PM2.5/CO2（方案 B 新增空气域，§7）；灯光只有前后不分（原版已拆前后灯，方案 B 照搬）；无电话/短信（原版有通讯域，方案 B 补）。

### 3.2 navigation（12 个）——导航

`navigation_start`（开始导航，目的地必填，途经点最多 8 个，路线偏好 strategy 枚举 0/13/5/4/11/14/2：智能推荐/高速优先/不走高速/躲避拥堵/少收费/大路优先/时间优先）、`navigation_route_query`（只查路线不导航）、`navigation_stop`（停导航清路线）、`navigation_add_waypoint`、`navigation_remove_waypoint`（按名或按序号 1 起）、`navigation_change_destination`、`navigation_set_route_strategy`、`navigation_search_place`（地点/周边 POI，`nearby`、`radius` 米）、`navigation_to_favorite`（home/office/school/custom）、`navigation_set_favorite`、`navigation_set_voice`（静音/标准/详细/简洁播报）、`navigation_set_view`（follow/overview/north_up）。

- 路线/地点走真实高德（`service/integrations/amap/client.mjs`、`services.mjs`）；无 Key 或无网络时 `cockpit-service.mjs` 的 `emptyServices()` 返回空（查不到），**这是方案 B 必须改的第一点：改成 Mock 地点/路线兜底**（§8）。

### 3.3 music（10 个）——音乐

`music_state_query`（只读）、`music_play`、`music_toggle_playback`、`music_pause`、`music_next`、`music_previous`、`music_volume_control`（0–11 档，Tesla 媒体遥测口径）、`music_source_control`（QQ 音乐/广播/蓝牙/USB/Spotify/Apple Music/TuneIn/YouTube Music/Caraoke/浏览器音频）、`music_favorite_control`、`music_search`。

- 歌单（`service/tools/music/catalog.mjs` 实测）：6 首，全是周杰伦——晴天、七里香、稻香、夜曲、简单爱、青花瓷。**方案 B 必须换成 tang 点名的四首：孤勇者、向云端、小苹果、如果爱忘了**（旋律演示，非原唱录音，版权原因不放录音文件）。
- 音量 0–11 档与原版“音量只能调 10 格”问题同源：方案 B 改成 0–100 精细化（原版 v0.4.3 已修，照搬）。

### 3.4 weather（1 个）、flashbuy（1 个）、custom-skills（3 个）

- `weather`：查指定城市天气，默认杭州；无城市默认当前车辆所在城市。**方案 B**：默认合肥（小雨 18°C），与原版 Mock 一致；无 Key 走 Mock，有 Key 才走高德天气。
- `flashbuy`：淘宝闪购（搜索/加购/改购/预览/确认下单/取消），下单前必须先预览并获用户明确确认。**方案 B（v0.2.3 恢复）**：仅演示数据（Mock 商品、模拟下单），不产生真实订单、不扣款。
- `custom-skills`：`custom_skill_list`（列目录）、`custom_skill_create`（workflow 或 event；event 是结构化温度提醒规则，温度从区间外进入区间内才提醒）、`custom_skill_load`（按名加载，前台步骤直接执行，仅后台步骤委托）。技能按 `cockpitId` 持久化在 service，不等于立即执行；不给技能动态注册 MCP Tool，不改 A2A Agent Card。

### 3.5 前台快路径与后端慢活分流（`surface-routing.json` 实测）

```json
{ "version": 1, "domains": {
"vehicle": "frontend", "music": "frontend", "navigation": "frontend",
"weather": "frontend", "flashbuy": "backend", "custom-skills": "frontend"}}
```

- 前台：车控/导航/音乐/天气/自定义技能，直接走 Realtime 前台 MCP，10 秒超时，失败如实上报、不算完成。
- 后台：只有闪购走后台 Service 面；后台 Agent 另组合框架的 `web_search` + `fetch_url`（新闻简报/资料研究），不计入 38 个场景工具。
- 同一轮多个前台工具调用先全部完成，再给一句合并语音回复；后台任务运行时前台仍可聊天、用前台工具；Gateway 默认一次只跑一个用户后台任务，其余排队。
- **方案 B**：路由表保留并扩展——新增能耗/空气域走前台（快路径，毫秒级），实时搜索/新闻简报走后台（慢活，异步），与原版“车控 0 次大模型调用、慢活才调模型”一致。

### 3.6 记忆：后台 50 轮，前台 Markdown 记忆

- 后台 Agent 保留最多 50 轮任务请求与最终回复（每请求最多带 49 轮历史 + 本轮，工具轨迹不重放）；Gateway 按 owner 复用 A2A Context，每请求新建 Task；重启后台 Agent 则短期历史清掉，与前台长期记忆、Service 车辆状态是三份独立存储。
- 前台记忆用标准 Markdown 记忆工具与提示策略，无座舱专用记忆协议；客户端记忆列表/删除面板走 Gateway `GET/PATCH /api/memory`，与 Realtime 记忆工具共用同一个 MemoryProvider。
- **差距**：50 轮是“任务请求与最终回复”，不是“每一句问话都可回想”；原版要求“第 N 轮我让你干嘛了”按轮次回想 + 事实记忆（偏好、养的猫等）。方案 B：50 轮持久化到本地 `memory.json`（运行期文件，不进 zip），每轮记 input、工具、结果摘要、事实抽取，支持“第 N 轮”“我喜欢什么音乐”这类按轮次/按类别回想。

### 3.7 四音区模拟器与 3D 特斯拉风格界面

- 四音区（`docs/multi-zone.md` 实测）：中央 Realtime 固定绑定唤醒音区（默认主驾），音频直通、原生 Smart Turn；其他三区先独立识别，再带音区标签提交中央；重叠时协调器拦住旧输出与执行，收齐后合并提交；提交格式如 `打开车窗 / 我也要`，中央统一理解后分别操作主副驾车窗。Web 上只有主驾有麦克风，其余三区用文字模拟；切页面保留连接与唤醒绑定。实车仍需多路收音与非唤醒区 ASR。
- 界面（`client/src/components/` 实测）：`CarModel3D.jsx`（Three.js + React Three Fiber/Drei 3D 车模）、`MapPanel.jsx`（高德 JS 地图）、`MusicPanel.jsx`、`FlashBuyPanel.jsx`、`MultiZonePanel.jsx`、`MemoryTab.jsx`、`PersonaTab.jsx`、`SkillTab.jsx`、`SettingsPanel.jsx`、`VoiceDock.jsx`/`VoiceWave.jsx`。
- **方案 B 取舍**：3D 车模保留为“可选增强”，默认不用——Three.js 体积大、Win11 评委机不一定流畅；默认用 SVG 整车图（原版已验证：座椅可点可变色、前后灯分开），与原版一致。地图默认用 Mock SVG 示意路线，有高德 Key 才换真实地图。

### 3.8 Benchmark 数据（上游 README + `bench/results/accuracy.md` 实测，2026-09-13/14 记录）

| 套件 | 用例 | 轮数 | 需工具轮 | 覆盖工具 | 指标 |
|---|---|---|---|---|---|
| 短对话 | 86 案 | 111 轮（每案 1–3 轮） | 92 轮 | 34 个 | 整例通过率 |
| 长对话 | 10 案 | 500 轮（每案 50 轮） | 250 轮 | 22 个 | 逐轮工具行为准确率 |

- 短对话整例通过率（Realtime-plus + Harness，全套 Gateway/工具路径）：**97.67%（84/86）**；分域：车辆 24/24、音乐 17/18、导航 35/36、天气 8/8。文本 qwen3.8-flash 最高 98.84%（85/86）。
- 长对话逐轮（Realtime-plus + Harness）：**99.80%（499/500）**，需工具轮 100%（250/250），无工具轮 99.60%（249/250）。
- 工具返回时延（2026-09-11 计时报告，从用户语音 PCM 结束到最后一个工具返回，不含后续 MCP 投递、回复音频、实体车动作）：**前台直接 1.480 秒（90 个有效样本），后台委托 3.560 秒（68 个有效样本）**。
- **诚实标注**：上游自己写明，部分准确率行缺少已发表的原始轨迹与完整设置，长期结果是离线重聚合，不是评分器直接输出；长对话每轮最多期望 1 次调用、固定位置交替工具/无工具轮，是受控回归集，不是广义多意图或对抗性长上下文 benchmark。方案 B 引用时照此口径写，不夸大。
- **差距**：前台 1.480 秒 > 赛题 1 秒目标；闪购与自定义技能不在这两个套件的评分范围内；无 token 曲线、无审计。方案 B：本地 Mock 规则路径目标 <100 毫秒（原版已做到），有 Key 的实时语音路径如实标注 1.48 秒，token 曲线与审计按原版补（§7）。

## §4 其他五家成熟方案：取长补短（只借思路和小模块）

| 来源 | 许可证 | 借什么（落到方案 B 的具体改动） | 不搬什么 |
|---|---|---|---|
| **SuperdeMan/cockpit-agent**（31 星，Apache-2.0，Python+Go+React，云边协同） | Apache-2.0 | ① LLM 只负责理解与规划，VAL 确定性系统负责执行——方案 B 的工具执行全部是本地确定性代码，模型只出意图，不直接改状态。② T0 边缘快路径/T1 云端 DAG/T2 有界循环——对应方案 B 的前台快路径/后台慢活/有界重试（最多 2 次）。③ 操作前记日志、确认一次性绑定、重启不重放——方案 B 的确认待办只存在本地代码，重启清空，不重放。④ 结果分四项：回执/状态满足/观测归属/已核实——方案 B 每个工具结果都带这四项，不谎报成功。⑤ pgvector 记忆的思路——方案 B 用本地 JSON 记忆 + 类别索引（音乐/电影/吃的），不引 pgvector。⑥ v0.2.4 又借三点（只借思路、按本包单文件架构重写，没照搬代码）：记忆修订（memory/revision.py：单值维度只留一个现行值、显式优先于推断）→ setFact/setFactInferred + factsMeta；召回别名归一（memory/extract.py _PRED_CANON）→ RECALL_ALIASES/matchRecallAlias/recallByAlias；执行证据（runtime/session_facts.py：有账才答、无账明说）→ wasAlreadySatisfied/describeToolCall，动作前就满足的不算这次办成的。 | 不搬 Go/gRPC/NATS/Redis/Postgres/14 个云端域 agent，太重，Win11 一键启动会崩。 |
| **yancent-dao/cockpit-agent-sim**（98 星，MIT，TypeScript，零后端） | MIT | ① 95 个工具、114 个 COVESA VSS 信号的目录组织法——方案 B 的工具注册表按 VSS 信号命名对照写注释。② 快慢分层——与 Qwen 路由表互相印证。③ 权限黑/灰/彩三档——方案 B 落地为：黑=拒绝（行驶中开后备箱等）、灰=需确认（打电话、下单类）、彩=直接执行（查状态、调温度）。④ 确认 token（MRTR）——方案 B 的确认待办带一次性 token，30 秒过期。⑤ 1,646 条测试全过的演示思路——方案 B 的测试矩阵照此分层（工具/路由/权限/确认/长对话）。 | 不搬整套前端演示框架；作者自己声明是演示底座、非生产产品、无 ASR（纯文字输入）。 |
| **nalziori/in-cabin-voice-agent**（0 星，单文件 Python，作者 Jaeyoung Choi 个人作品） | 仓库未在本次核查中确认许可证——**只借思路，不抄代码**，如需抄须先确认 LICENSE | 7 道安全门，逐条落地（§9）：①低置信度拒、②必填值缺失追问、③数值限幅 16–32°C、④允许/确认/拒绝门（确认不能解锁拒绝）、⑤确认 30 秒过期、⑥执行前再查状态、⑦失败不隐藏。另借它的评测法：23 例（14 调优/9 留出）×5 次重复，工具选择/参数/门决策/弃权四项 100%。 | 不搬 faster-whisper 与 Anthropic 调用；它是作品集原型，作者明说不是可部署系统。 |
| **Liquid4All/cookbook Audio Car Cockpit**（2,802 星，本地语音座舱） | 仓库为 Liquid AI 官方示例（许可证以仓库 LICENSE 为准，本次只借思路） | 借思路：语音模型与工具模型分开（一个管听/说，一个管调工具）、8 个车域工具调用、复合指令与追问、本地离线。方案 B 的离线 Mock 路就是这个思路的落地。 | 不搬代码、不搬模型：两个原模型 LFM2.5-Audio-1.5B 与 LFM2-1.2B-Tool 均已弃用，官方建议改用 LFM3-Audio-2B 与 LFM2.5-1.2B-Instruct；支持平台只有 macOS ARM64、Ubuntu ARM64/x64，**无 Windows 版**。 |
| **ThinkOffApp/CarWatch**（307 星，AGPL-3.0，纯 Python 标准库） | AGPL-3.0（ copyleft，联网提供服务须开源；本次只借思路，不抄代码） | 借思路：①真车验证的诚实口径——只说车能感知到的，不编；手册问答必须带引用、答不出就拒绝（489 页手册 RAG 带页码引用）。② OBD 实时读数的“只在重要事件才通知”——方案 B 的低电量/空气超标提醒照此做，不刷屏。③ 零依赖（纯标准库）的工程选择——方案 B 的 Node 零依赖与之一致。 | 不搬硬件（树莓派 5 16GB、OBD 蓝牙、行车记录仪）与 14.3GB 本地 35B 模型；与比赛“Mock 数据、Win11 一键启动”无关。 |

- **通用原则**：以上五家 + Qwen，借的都是**思路与小模块**（路由表、安全门、证据回执、权限分级、评测方法），不是整包搬运；每一处借用都在 §10 与 `versions.md` 里写明来源与许可证；凡是许可证未确认的（nalziori、Liquid），一律只借思路、不抄代码。

## §5 对照比赛要求逐项列差距（Qwen 原样交的得分风险）

比赛口径（按原版 GOAL.md 与 2026-12-01 正式赛题指南整理；2026-12-02 培训资料未到，官方阈值 T0/T/T2 未公布，评测集字段以培训为准再对）：源码 zip <200MB、须含评测适配层入口及启动命令、报告、视频 <3 分钟 <300MB、须用 Mock 数据；L1 60 分（10 个域）、L2 40 分；报告与答辩只作验证、不加分。

| # | 比赛要求 | Qwen 原样 | 差距与风险 | 方案 B 做法 |
|---|---|---|---|---|
| 1 | 源码 zip <200MB | 仓库 clone 112MB；装完 3 处 node_modules 数百 MB | 含 node_modules 必超；不含则评委要自己装 | 零依赖单进程，zip 目标 <300KB；node_modules、权重、`.env.local` 一律不进 zip |
| 2 | 评测适配层入口 | 无赛题 `/api/eval`；只有自有 benchmark runner | 评委无法用统一入口跑官方评测集，L1 评测分拿不到 | 新增 `POST /api/eval` + CLI `node eval_adapter.mjs --input "..."`，字段兼容原版（§7） |
| 3 | 启动命令 | 4 进程 + npm install + 配 Key，Win11 无一键启动 | 评委机无 Node 22+/无 Key 就跑不起来 | `start.bat` 双击 → `node server.mjs` → 自动开浏览器 `http://127.0.0.1:8000` |
| 4 | 报告 | 无比赛报告 | 报告是验证材料，缺了不完整 | `REPORT.md`（本包内）+ 另附 Word/PDF 由主 agent 按模板出 |
| 5 | 视频 <3 分钟 <300MB | 只有 GitHub 演示视频链接 | 视频另做，不塞 zip | 报告里写清视频要求与脚本大纲，视频本身另做另交 |
| 6 | 须用 Mock 数据 | 导航/天气走真实高德，车辆默认杭州，无 Key 查不到 | 违反“业务结果用 Mock 数据”，且断网不可用 | 默认全 Mock（合肥），有 Key 才走实时（§8），评测一律 Mock |
| 7 | L1 60 分，10 个域 | 6 个域（车辆/导航/音乐/天气/闪购/自定义技能） | 缺 4 个域：电话通讯、充电、餐饮、影片/选座、空气健康等 | 扩到 10 域：车辆、导航、音乐、天气、餐饮、影片、选座、充电、空气健康、通讯（§7） |
| 8 | L2 40 分，能耗与空气健康新颖点 | 无 | L2 核心分拿不到 | 新增三套方案（§6），出发前算好，到站剩余续航写清 |
| 9 | 30 轮以上记忆 | 后台 50 轮（任务请求+最终回复），重启清空 | “第 N 轮问什么”、事实记忆（偏好/养猫）做不到 | 50 轮持久化 + 事实抽取 + 按轮次/按类别回想 |
| 10 | token 曲线与审计 | 无 | 可观测性分拿不到 | 新增 `/api/observability`（token-轮次曲线 + 逐轮账本）与审计页/审计 JSON 导出 |
| 11 | 延迟 <1 秒 | 前台 1.480 秒（官方计时） | 超 1 秒目标 | Mock 规则路径 <100 毫秒；实时语音路径如实标注 1.48 秒，不谎报 |
| 12 | Win11 一键启动 | 需 Node 22+、npm、4 进程、Key | 评委/同学 Win11 上复现难 | 单进程 + start.bat，Python 不需要，Node 18+ 即可（本机 v24.22.1 已验） |
| 13 | 中文 | 界面与工具描述中英混杂，默认城市杭州、歌单周杰伦 | 与赛题场景（合肥）不符 | 默认合肥、中文界面、四首 tang 点名歌曲、SUV 五座 |
| 14 | 否定/故障不谎报（原版 P0） | 前台工具 10 秒超时、失败上报（有这点），但无确认门与证据回执 | “别开空调反而开”“工具故障后谎报成功”会重现 | 安全门 7 道 + 证据回执 4 项（§9），照原版 P0 修复抄过来 |

## §6 能耗与空气健康新颖点（方案 B 必须新增，L2 核心）

- 新颖点（tang 2026-11-30 定稿，原话）：“**用户不用想，它直接替你想好了**”——出发前结合导航距离、车外空气、车内空气、电池状态与用户个人画像，提前算好舒适、省电、健康三套方案的能耗与到站剩余续航，用户只做选择不用做计算。
- 实测数（原版到合肥南站，照搬，不重算）：舒适剩 **218 公里**、省电剩 **253 公里**、健康剩 **251 公里**。方案 B 的 Mock 里写死这三个数对应的算式（功率、里程、PM2.5 变化），并允许换目的地时按同一公式重算，不编新数。
- 触发句：“去合肥南站帮我规划一下”“我冷，但想省电”“车里味道大”“我孩子过敏”。
- 画像：怕冷、过敏、通勤/长途、省电优先，存在本地（运行期文件，不进 zip），下次规划直接按画像推荐。
- 空气：车外/车内 PM2.5、CO2、净化开关、内外循环、过敏模式；净化开后车内 PM2.5 从 68 降到 40（原版数，照搬）。

## §7 逐文件改动清单（上游文件 → 方案 B 文件）

工作量单位：小时（纯工作量，不含等待）。“保留”指架构/清单照搬，“改”指在本包重写时按此改，“新增”指原版与上游都没有、“删”指不做。

### 7.1 保留原样（架构与清单照搬，代码不抄）

| 上游文件 | 方案 B 对应 | 改动 |
|---|---|---|
| `service/tools/*/manifest.json`（38 工具定义） | `mock-data.json` + `server.mjs` 工具注册表 | 工具名、参数、枚举照搬；闪购除外 |
| `service/tools/surface-routing.json` | `server.mjs` 内路由表 | 前台/后台分流照搬，新增域补路由 |
| `docs/architecture.md`（4 进程关系） | `REPORT.md` 架构图 + `ANALYSIS.md` §2.2 | 画成对照图，说明单进程如何等价实现 |
| `bench/README.md` + `bench/results/accuracy.md`（benchmark 方法） | `tests/run_tests.mjs` + `TEST_EVIDENCE.md` | 短/长对话分层、逐轮评分、时延分开记的方法照搬 |

### 7.2 要改的上游文件（逐个列出）

| 上游文件 | 改什么 | 工作量 |
|---|---|---|
| `service/state-store.mjs`（默认杭州、25°C、QQ 音乐 6 首周杰伦） | 默认城市改合肥；歌单换四首；加电池/续航/PM2.5/画像状态；座椅改 SUV 五座（前排主驾/副驾 + 后排左/中/右） | 1.0 |
| `service/vehicle-location.mjs`（杭州余杭区文一西路 969 号） | 改合肥（合肥大学/合肥南站一带），`source` 由 `demo-default` 改为 `mock-hefei`，并写清是 Mock | 0.5 |
| `service/tools/navigation/*`（真实高德） | 有 Key 走高德，无 Key/失败走 Mock 地点与路线（5 个合肥目的地，§8） | 2.0 |
| `service/tools/weather/*`（默认杭州） | 默认合肥小雨 18°C；无 Key 走 Mock，有 Key 走高德天气 | 0.5 |
| `service/tools/music/*`（6 首周杰伦、音量 0–11） | 歌单换四首；音量改 0–100；播放写清“旋律演示，非原唱录音” | 0.5 |
| `service/tools/vehicle/*`（灯光不分前后） | 灯光拆前/后；温度限幅 16–32°C 写死；加否定词与安全门（§9） | 1.5 |
| `service/cockpit-service.mjs`（`emptyServices()` 查不到就空） | 无服务时返回 Mock，不返回空；工具结果带证据回执四项 | 1.0 |
| `agent/server.mjs` + `agent/model.mjs`（DashScope 专属） | 改通用 OpenAI 兼容接口（Base URL/Key/模型名），支持中转站；无 Key 走 Mock 规则 | 2.0 |
| `gateway/server.mjs`（18888 + A2A + 前台 MCP） | 单进程内等价实现：前台快路径同步执行，后台慢活进异步队列；端口合为 8000 | 2.0 |
| `client/src/components/CarModel3D.jsx`（Three.js 3D） | 默认改 SVG 整车图；3D 列为可选增强，不默认加载 | 1.0 |
| `client/src/components/MapPanel.jsx`（高德 JS 地图） | 默认 Mock SVG 路线图；有高德 Key 才换真实地图 | 1.0 |
| `client/src/config/*`、`client/src/hooks/useVoiceSession.js` | 语音默认 TTS 播报；实时语音有 Key 才启用；设置页 Key 掩码 + 测试连接 | 1.5 |
| `bootstrap/environment.mjs` + `.env.example` | 只保留占位符；新增 Tavily/高德 Web Key 说明；`.env.local` 不进 zip | 0.5 |
| `bench/cases/*.jsonl`（86/500 轮） | 按赛题改写为中文合肥场景用例，另加否定/故障/长对话 50 轮用例 | 2.0 |

### 7.3 新增文件（上游与原版都没有，或原版有但要重写）

| 新增文件 | 内容 | 工作量 |
|---|---|---|
| `server.mjs`（单进程，零依赖） | 静态页面 + `/api/chat` + `/api/eval` + `/api/observability` + `/api/audit` + `/api/health` + SSE；Mock 规则引擎；安全门；证据回执；权限分级；token 账本；50 轮记忆 | 5.0 |
| `eval_adapter.mjs` | CLI 评测入口（`--input`、`--simulate-tool-failure`、`--simulate-llm-error`），与 HTTP 共用 `evaluate()` | 1.0 |
| `mock-data.json` | 合肥 Mock 全集：5 目的地、天气、5 餐厅、3 充电站、3 影片、选座、4 首歌、能耗三方案算式 | 1.0 |
| `client/index.html` + `client/app.js` + `client/style.css` | 7 页（总览/导航/能耗/空气/音乐/设置/审计）+ 可观测面板 + 审计导出 | 3.0 |
| `start.bat` / `start.sh` | 一键启动：`node server.mjs`，自动开浏览器 | 0.5 |
| `tests/run_tests.mjs` | 自测：工具/否定/故障/安全门/权限/长对话 50 轮/token 曲线/评测入口，离线可跑 | 2.0 |
| `REPORT.md`（项目报告） | 功能清单、技术方案、借用说明、测试证据、视频脚本大纲 | 2.0 |
| `versions.md`（含署名口径） | 见 §10 | 0.5 |
| `TEST_EVIDENCE.md` + `token_curve.json` | 自测跑出来的真实结果，不编数 | 0.5（随测试生成） |
| `.env.example` / `.gitignore` | 占位符与排除清单（见 §8） | 0.5 |

### 7.4 删除（不做）

| 上游内容 | 为什么删 |
|---|---|
| `service/tools/flashbuy/*` + `client/src/components/FlashBuyPanel.jsx` + 淘宝闪购资产 | v0.2.3 恢复为仅演示数据（Mock 商品、模拟下单），不产生真实订单 |
| `service/integrations/amap/*` 的真实调用默认路径 | 改为“有 Key 才走”，默认 Mock；文件本身保留为适配器，不默认启用 |
| `client/src/assets/qq_music.png`、`taobao_flashbuy.png` 等品牌资产 | 与新歌单/新场景无关，避免版权与混淆 |
| 根仓库其余例子（`examples/customer-service`、`examples/x-omni` 等）与 `server/`、`web/`、`desktop/`、`mobile/`、`tui/`、`cli/` | 不属于 smart-cockpit，不进方案 B 的 zip |

## §8 密钥与无密钥双路设计（铁律）

### 8.1 密钥处理铁律

- tang 的 API Key、浏览器 Key、高德 Key **都备好了，但绝不发到聊天里**；本包任何文件、日志、zip、测试输出里**都没有真密钥**。
- zip 里只放 `.env.example`（占位符，值全是 `your_..._here`）；`.env.local`、`memory.json`、日志一律不进 zip（`.gitignore` + 打包排除清单双重保证，打包后 grep 复核，§12）。
- Key 的去向：设置页（浏览器 localStorage，只存本机）或本地 `.env.local`（只存本机文件）；服务端收到 Key 只在当次请求里用，不存盘、不记日志；日志只记 host/模型名/状态码/耗时。
- Qwen 原版要的 Key（§2.3）与原版已有的 Tavily/高德 Web Key，申请地址与填法写进 `README.md` 与 `.env.example` 注释里。

### 8.2 实时搜索四层（有 Key 与无 Key 都要能跑）

| 层 | 条件 | 做法 | 失败时 |
|---|---|---|---|
| 1 Tavily | 设置页填了 Tavily Key | 调 Tavily 搜索，给真实最新标题与链接 | 失败落到第 2 层 |
| 2 DuckDuckGo Lite | 无 Key（默认） | 直连 `lite.duckduckgo.com` 轻量版，不用 Key；之前实测 0.9 秒出《慌啥子嘛》（2026-11-15 发在抖音） | 失败落到第 3 层 |
| 3 Jina Reader | Lite 不通 | `r.jina.ai` 读搜索结果页，不用 Key、不用注册；单次最多等 10 秒 | 失败落到第 4 层 |
| 4 维基百科 | 前三层都不通 | 查人物/实体类问题（“赵本山是谁”能答）；新闻/热点类**不**用百科充数 | 查不到就老实说“查不到”，不编数、不编标题 |

### 8.3 高德与大模型双路

- 高德：有 Web 服务 Key → 高德地点搜索 + 驾车路线（真实数据）；没 Key 或调失败 → Mock 地点/路线（5 个合肥目的地，距离与耗时写死在 `mock-data.json`，不编新数），并在回复里写清是 Mock。
- 大模型：有 Key（Base URL + Key + 模型名，设置页填）→ 走 OpenAI 兼容接口调模型；没 Key 或调失败/超时 → 走 Mock 规则引擎（本地确定性代码），保证离线也能跑、也能评测；车控类指令一律 0 次大模型调用（本地规则直接执行）。
- 实时天气：默认 Mock（合肥小雨 18°C）；只有用户显式说“实时天气”且有 Key 时才走实时，平时不走（tang 2026-12-02 纠正过的界线：实时天气算第三方数据，平时就该走 Mock）。

## §9 安全门、证据回执、权限分级（五家补短板的具体落地）

### 9.1 七道安全门（nalziori，逐条落地在 `server.mjs`）

1. 低置信度拒：意图不清（无设备词、无动作词）→ 追问，不乱猜、不执行。
2. 必填值缺失追问：缺目的地、缺温度值、缺歌名 → 追问，不编默认值（未知目的地不套合肥南站 12 公里，原版 P0 照搬）。
3. 数值限幅：温度 16–32°C，音量 0–100，车窗开度 0–100%，充电上限 50–100%、电流 5–48A，超限 clamp 并写清。
4. 允许/确认/拒绝门：查状态类直接允许；打电话、下单、开后备箱等不可逆/对外动作需确认；行驶中开后备箱、开充电口等拒绝。**确认不能解锁拒绝**。
5. 确认 30 秒过期：待确认只存在本地代码（不在模型输出里），一次性 token，30 秒过期，过期后“好”不执行。
6. 执行前再查状态：执行前重读当前车况，状态已变（座椅已动、窗已关）则按新状态办或如实说，不按旧计划硬执行。
7. 失败不隐藏：工具失败 → 重试替代路径或如实告知，不装成功；每轮记 `tool_failures`。

### 9.2 证据回执（SuperdeMan，四项缺一不可）

每个工具结果返回：`receipt`（回执：调了什么工具、参数是什么）、`stateSatisfied`（状态是否满足：执行后车况是否真变了）、`observation`（观测归属：这个结果是从哪次观测来的）、`verified`（已核实：是否经执行后重查确认）。动作前就满足的状态不算本次办成；失败时四项如实写，不写成功。

### 9.3 权限三档（yancent-dao）

- 彩（直接执行）：查状态、查天气、调温度、开关空调、播音乐。
- 灰（需确认）：打电话、发消息、开后备箱/充电口、设充电计划、确认下单类。
- 黑（拒绝）：行驶中开后备箱/充电口、超限幅的危险操作、模型自己给自己批确认。
- 确认流带一次性 token，确认与执行之间状态变了要重查（§9.1 第 6 门）。

### 9.4 长对话评测方法（Qwen + nalziori）

- 短对话：86 案/111 轮口径照搬，改写为中文合肥场景；整例通过才算过（工具、参数、路径、无工具行为、状态断言全过）。
- 长对话：10 案 × 50 轮 = 500 轮，工具轮与无工具轮交替，逐轮评分；另加原版 40 轮回想用例（“第 N 轮我让你干嘛了”）。
- 留出集：14 例调优 / 9 例留出，×5 次重复，工具选择/参数/门决策/弃权四项分别计分，不只报一个总分。

## §10 署名和说明口径（M6 AI/人工来源要求）

**铁律两条**：① 开源代码不写成自己原创；② tang 没写的代码不写成他手写的。以下口径同时写进 `versions.md` 与 `REPORT.md`。

### 10.1 哪些是 Qwen 原作者的

- 主底座架构与工具清单：QwenAudio/qwen-audio-agent（Apache-2.0），`examples/smart-cockpit`，作者 Zhang Binbin、Li Xu、Peng Zhendong、Kong Yuxiang（§2）。本包保留其 LICENSE 与 NOTICE 的复制件，改动处逐项列在 §7 与 `versions.md`。
- 引用方式：报告与 versions.md 写“主底座基于 QwenAudio/qwen-audio-agent v2.1.0 的 smart-cockpit 例子（Apache-2.0），按 §7 清单改编”，并附仓库链接。

### 10.2 哪些是另外五家的（只借思路和小模块）

- SuperdeMan/cockpit-agent（Apache-2.0）：VAL 确定性执行、T0/T1/T2 分层、操作前记日志、确认一次性绑定、证据回执四项。
- yancent-dao/cockpit-agent-sim（MIT）：权限黑/灰/彩三档、确认 token、快慢分层、VSS 信号目录组织法。
- nalziori/in-cabin-voice-agent（许可证本次未确认，只借思路，不抄代码）：7 道安全门、14/9 留出评测法。
- Liquid4All/cookbook Audio Car Cockpit（只借思路，不搬代码与模型）：语音模型与工具模型分开、本地离线思路。
- ThinkOffApp/CarWatch（AGPL-3.0，只借思路，不抄代码、不搬硬件）：只说能感知到的、手册问答带引用、重要事件才通知、零依赖工程选择。
- 每一家都在 `versions.md`“借用说明”一节写明来源、许可证、借了什么、没搬什么。

### 10.3 哪些是 tang 的贡献（他亲手做的，不是代码）

- 定方向（2026-11-29）：“新能源座舱能耗与空气健康助手”，通用座舱做底座、能耗与空气健康做特色。
- 定新颖点（2026-11-30）：“用户不用想，它直接替你想好了”，并要求从真实用户角度评新颖点；第一版新颖点不够新是他当场否掉、逼着改的。
- 分享 13 页正式赛题（2026-12-01），第 5 步按此对齐。
- Win11 真机测试（2026-12-01）：Python 3.11.9 上实测，提 9 条 + 4 条新问题 + 3 个 API 问题；专项测试报告 7 个问题（3 个 P0）是他传来的；冷热不分、记忆、下雨关窗、实时搜索、高德 Key 等 2026-12-02 的反馈都是他提的。
- 定标准：记忆至少 30 轮、40 轮也要行；Mock 与实时数据的界线（实时天气平时走 Mock）；车型是 SUV 五座；音乐换成他点名的四首歌。
- **tang 没有亲手写过一行代码**，这一点在 versions.md 里如实写，不写“他手写了部分代码”。

### 10.4 哪些是 AI 生成的

- 本包全部新写代码（`server.mjs`、`eval_adapter.mjs`、客户端、测试）与文档：AI 生成，由助手 Muse（糖果）编写；tang 的人工审核与修正是“定方向 + 真机测试 + 逐条验收”，证据见原版 `versions.md` 的缺陷表与本包 `TEST_EVIDENCE.md`。
- Qwen 与五家的上游代码：不是本包 AI 生成的，是开源作者的作品，按 §10.1–10.2 署名。

## §11 时间估计与 12 月 6 日判断

### 11.1 改编到能提交要多少小时（按 §7 工作量加总，纯工作量）

| 阶段 | 内容 | 小时 |
|---|---|---|
| A | 上游清点与分析（已完成，本文） | 2.0 |
| B | 单进程 server + Mock + 10 域 + 能耗健康 + 安全门/回执/权限 | 5.0 + 1.0 + 1.5 + 1.0 = 8.5 |
| C | 评测适配层 + 客户端 7 页 + 启动命令 | 1.0 + 3.0 + 0.5 = 4.5 |
| D | 搜索四层 + 高德双路 + 大模型双路 | 2.0 |
| E | 测试（短/长/安全门/留出）+ token 曲线 + 取证 | 2.0 + 0.5 = 2.5 |
| F | 报告 + versions.md + 打包验证（无密钥/无 node_modules/大小） | 2.0 + 0.5 + 0.5 = 3.0 |
| **合计（不含 A）** | **B–F** | **约 20.5 小时** |

- 上游逐文件搬运路线（§0 第 3 条）另加约 4–6 小时（拷文件、装依赖、调通 4 进程、再逐项改），且有 npm 与 Win11 风险，不推荐。
- 原版从毛坯到 289 条测试花了 11 月 29 日–12 月 2 日约 4 天，佐证“改编不是一两小时的事”；但方案 B 大量复用原版已验证的赛题逻辑（否定词、故障、冷热、记忆、搜索四层、高德双路），不是从零开始。

### 11.2 12 月 6 日上午截止前是否赶得上

- **赶得上，但没有缓冲**：12 月 2 日晚起到 12 月 5 日晚有 3 天整。按每天 7 小时算，20.5 小时约 3 天，刚好卡在 12 月 5 日晚完成、12 月 6 日上午只做检查提交的前提是：① 不再换底座；② 培训资料（12 月 2 日）不再大改评测口径；③ Win11 真机只复测关键项，不重做界面。
- **必须原版当保险**：原版（289 条测试全过）12 月 5 日晚仍是可提交状态；方案 B 若 12 月 4 日晚自测未全过，立即停手、交原版，方案 B 留作决赛再完善。两线并行的意义就在于此——**方案 B 是冲更好的分，不是赌上交的机会**。
- 演示视频（<3 分钟 <300MB）另需约 3–4 小时（录屏 + 剪辑 + 配音），不在 20.5 小时内；视频脚本大纲在 `REPORT.md` 里，录制由 tang/主 agent 安排，视频本身不塞进 zip。

## §12 方案 B 包内容与验证清单（打包时逐项打勾）

- 包内文件：`server.mjs`、`eval_adapter.mjs`、`mock-data.json`、`client/`（3 个文件）、`tests/run_tests.mjs`、`start.bat`、`start.sh`、`package.json`、`.env.example`、`.gitignore`、`README.md`、`versions.md`、`REPORT.md`、`TEST_EVIDENCE.md`、`token_curve.json`、`ANALYSIS.md`（本文件）、`LICENSE-QWEN`（Apache-2.0 复制件）、`NOTICE-QWEN`。
- 验证清单：① zip <200MB（目标 <300KB）；② 无真密钥（grep `sk-`、`DASHSCOPE_API_KEY=` 真值、Tavily/高德 Key 全空）；③ 无 `node_modules`、无模型权重、无线上 `.env.local`、`memory.json`；④ `node tests/run_tests.mjs` 全过；⑤ `node eval_adapter.mjs --input "把空调调到22度"` 返回 tool_calls 与 input_tokens；⑥ `start.bat` 双击后 `http://127.0.0.1:8000` 能打开，离线（拔网线/关 Wi-Fi）仍能跑通 L1；⑦ 原版 `cockpit-assistant/` 未动（打包前后各核对一次文件清单与大小）。

---
*本分析基于 2026-12-02 当日核查：Qwen 仓库 v2.1.0（clone 112MB）、原版 v0.5.2 之后至 289 条测试的 versions.md、五家方案的公开页面与仓库信息。培训资料到后，评测集字段与官方阈值以培训为准再对一次。*

## §13 我们的原创创新点（单独一节，与借用部分分开）

> 这一节是方案 B 的原创声明，**和借用部分分开写，不混在一起**：评委一眼就能分清哪些是 Qwen/其他开源借来的、哪些是 AI 生成的、哪些是 tang 和团队原创的。创新点不是 Qwen 的，借用的东西也不冒充原创。

### 13.1 五条原创创新点（全部写进 versions.md 与项目报告）

**1. “用户不用想，它直接替你想好了”——出发前三套方案预规划**
出发前结合导航距离、车外空气、车内空气、电池状态与用户个人画像，提前算好舒适、省电、健康三套方案的能耗与到站剩余续航，用户只做选择不用做计算。实测到合肥南站：**舒适剩 218 公里、省电剩 253 公里、健康剩 251 公里**。这是 2026-11-30 tang 定的新颖点，**Qwen 的例子里没有**（它只有单句车控/导航/音乐，没有行程级预规划，更没有三套方案对比）。

**2. 能耗 + 空气健康闭环**
能耗不是只显示数字，是换算成用户真正关心的续航公里；空气质量（车内 PM2.5/CO2/VOC + 车外 PM2.5）联动内外循环和净化；怕冷、过敏、通勤还是长途的个人画像记下来，下次直接按画像推荐。例如“我冷，但想省电”→ 座椅加热加方向盘加热、空调只开低风，总功率 0.28 kW；“车里味道大”→ 空气净化加外循环新风，车内 PM2.5 从 68 降到 40。Qwen 有空调与座椅控制，但没有能耗换算成续航、没有空气闭环、没有画像推荐。

**3. 本地先办毫秒回：车控指令 0 次大模型调用**
车控指令本地规则直接执行，毫秒级回；大模型只做理解和规划，确定性系统做执行（SuperdeMan 的 VAL 思路是印证，不是来源——这条本地快路径是原版从 v0.4 起就有的设计，Qwen 的前台也要 1.480 秒）。工具故障不谎报成功，失败时重试替代路径或如实告知。

**4. 记忆不是只留原话：事实抽取加类别召回**
40 轮全对，重启还在；说了“我喜欢孤勇者”，隔几轮问“我喜欢什么音乐”能答得出；问“第 N 轮我让你干嘛了”按轮次回想。Qwen 的只留 50 轮原话（任务请求与最终回复，重启清空）做不到这层——它没有事实抽取，没有按类别（音乐/电影/吃的）召回，没有持久化。

**5. 评测和审计是按赛题长的**
`/api/eval` 适配层、30 轮 token 曲线、审计页、隐式表达（“外面下雨了”关窗、“我有点闷了”换气）、冷热分清（热死了 20°C 冷风、冷死了 26°C 热风加座椅加热），这些都是按 13 页赛题和 12 月 2 日培训要求做的，Qwen 里没有。Qwen 的 benchmark 是它自己的 86/500 轮通用座舱用例，不是赛题评测集。

### 13.2 三栏对照：借来的 / AI 生成的 / tang 和团队原创的

| 栏 | 内容 | 具体清单 |
|---|---|---|
| **A. Qwen / 其他开源借来的** | 主底座架构、工具目录、前后台分流、benchmark 方法、安全门思路、权限分级思路、证据回执思路、本地离线思路 | Qwen smart-cockpit：38 工具目录、6 域、前台快路径/后台慢活分流、50 轮记忆口径、四音区模拟器、3D 界面思路、86/500 轮 benchmark 方法；SuperdeMan：VAL 确定性执行、T0/T1/T2 分层、证据回执四项；yancent-dao：权限黑/灰/彩三档、确认 token；nalziori：7 道安全门、14/9 留出评测法；Liquid：语音与工具模型分开、本地离线；CarWatch：只说能感知到的、重要事件才通知、零依赖。许可证与来源见 §10。 |
| **B. AI 生成的** | 本包全部新写代码与文档 | `server.mjs`、`eval_adapter.mjs`、客户端、测试脚本、`mock-data.json`、README、REPORT.md、TEST_EVIDENCE.md、本 ANALYSIS.md。由助手 Muse（糖果）编写；Qwen 与五家的上游代码不是 AI 生成的，是开源作者的作品。 |
| **C. tang 和团队原创的** | 方向、新颖点、赛题对齐、真机验证、标准 | 见 §13.3。**tang 没有亲手写过一行代码**，他的原创在方向、判断与验收上，不在代码行数上。 |

### 13.3 tang 的贡献（单独写，不与代码混淆）

- **定方向**（2026-11-29）：新能源座舱能耗与空气健康助手，通用座舱做底座、能耗与空气健康做特色。
- **定新颖点**（2026-11-30）：“用户不用想，它直接替你想好了”；第一版新颖点不够新是他当场否掉、逼着改成行程级提前规划 + 个人画像的；还要求从真实用户的角度评新颖点，不只看评委。
- **分享 13 页赛题**（2026-12-01）：正式赛题指南是他找到并分享过来的，第 5 步按此逐项对齐。
- **Win11 真机测试**（2026-12-01）：Python 3.11.9 上实测，提 9 条 + 4 条新问题 + 3 个 API 问题；专项测试报告 7 个问题（3 个 P0）是他传来的；2026-12-02 的冷热、记忆、下雨关窗、实时搜索、高德 Key 反馈都是他提的。
- **逐条验收改错**：记忆至少 30 轮、40 轮也要行；Mock 与实时数据的界线（实时天气平时走 Mock）；车型是 SUV 五座；音乐换成他点名的四首歌；“不是要快，是要完美、优秀”，项目一直守着只加对应评分点的真功能。
- 团队其他成员在本包中的分工见 REPORT.md；本包代码未由他们手写，署名以实际贡献为准，不虚构。

## §14 补充：通用大模型接口与一键启动（2026-12-02 用户要求，并入方案 B）

### 14.1 通用大模型接口（和原版一致，不只认百炼）

- 配置项：`LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` 三个，`.env.local` 与设置页都用这一套；`.env.example` 里只放占位符与示例地址，不放真 Key。
- 预设（`server.mjs` 的 `LLM_PRESETS`，`/api/presets` 可查）：DeepSeek 官方（`api.deepseek.com/v1`，`deepseek-chat`）、Qwen 千问 DashScope 兼容模式（`dashscope.aliyuncs.com/compatible-mode/v1`，`qwen3.8-flash`）、OpenAI GPT 官方（`api.openai.com/v1`，`gpt-4o-mini`）、Codex / 中转站（用户自己的中转站地址，设置页自己填）、自定义 Base URL。
- 文本对话走这个通用接口，哪个预设填了 Key 就走哪个，没 Key 走 Mock 规则；只填了 `DASHSCOPE_API_KEY` 时自动按 DashScope 兼容模式兜底。
- 根域名自动补 `/v1`（`normalizeBaseUrl`，原版逻辑抄过来）；“测试连接”保留（`POST /api/llm_test`，调通了才算通）；Key 掩码显示，保存时掩码状态不把“••••”存成 Key；“按 Key 取默认模型”调 `GET /models`（`POST /api/llm_models`），取不到回落厂商预设。
- **实时语音老实说**：Qwen 原生实时模型（`qwen-audio-3.0-realtime-plus`）锁百炼，做不到通用；没有百炼 Key 时用浏览器语音/TTS + 通用文本大模型兜底，不要假装通用。这一点写进 README、REPORT.md、versions.md 与设置页。

### 14.2 一键启动（比赛要求：源码 zip 须含评测适配层入口及启动命令）

- Qwen 原版只有 `npm run example:smart-cockpit:install` + `npm run example:smart-cockpit` 两条命令，不是一键启动，不符合提交口径；原版 Python 有 `start.bat` / `一键启动.bat` / `start.sh`。
- 方案 B：`start.bat` 与 `一键启动.bat` 内容一样，双击就能跑；`start.sh` 供 Linux/Mac；三者都调 `start.mjs` 编排器。
- 编排器流程：检查 Node（没装明确提示装 Node 18+，不静默失败）→ 检查 `.env.local`（没有从 `.env.example` 复制，提示填 Key，没 Key 走 Mock）→ 没有 `node_modules` 就 `npm install`（零依赖，很快）→ 同时起 4 个进程（service:3010、agent:3020、gateway:18888、client:5173）→ 自动打开浏览器 `http://localhost:5173` → `Ctrl+C` 全停。
- 评测入口与启动命令一起能跑：`/api/eval` 在 service:3010 与 gateway:18888 上都能到，评委不用手动一个个起进程；单进程 `node server.mjs`（8000）也保留。
- 实测（2026-12-02）：四进程全通，Ctrl+C 全部停止；见 REPORT.md §6。
