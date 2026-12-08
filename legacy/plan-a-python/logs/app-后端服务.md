# 后端服务框架日志：app.py

- 框架：后端服务（HTTP 服务、并发锁、审计日志）
- 文件：`app.py`（唯一文件）
- 负责什么：只用 Python 标准库 `http.server` 起服务；接浏览器请求，分发给 `llm_adapter`；管全局 Mock 状态 `VEHICLE_STATE` 和会话表 `SESSIONS`；提供 7 个路由：`GET /`、`/api/health`、`/api/state`、`/api/profile`、`/api/audit`、`POST /api/chat`、`/api/eval`。
- 日志说明：本日志只记核实过的事实，依据是 `BUILD_REPORT.md` 和当前代码；找不到依据的写“未记录”，不编造。

## 版本历史（本框架动过哪几版）

| 版本 | 日期 | 动了什么 |
|---|---|---|
| v0.1 | 2026-11-30 | 第一版框架：后端主程序就位，能启动、能对话、能返回状态。实跑通过。本框架在 v0.1 没有记录在案的问题。 |
| v0.2 | 2026-11-30 | 新增 `GET /api/profile`；新会话从 `profile.json` 恢复偏好。 |
| v0.3 | 2026-11-30 | 只改版本号为 `v0.3-lean`，其余未动。 |
| v0.4 | 2026-11-30 | 加并发锁、加审计日志与 `GET /api/audit`、`/api/chat` 接 `active_page`、`/api/eval` 用 `extract_input` 接任意字段名。 |
| v0.4.1 | 2026-11-30 | 健康检查加 `tool_count`；`GET /api/state`、`/api/profile` 加锁。 |
| v0.4.2 | 2026-11-30 | 版本号升到 v0.4.2；`GET /api/state`、`/api/profile` 返回体加 `profile_summary` 字段（见下文第 5 条）。 |

## 每轮出现的问题与解决方法

### 1. 2026-11-30，v0.4：多线程下共享状态无锁保护

- 现象：`app.py` 用 `ThreadingHTTPServer`，全局可变字典 `VEHICLE_STATE` 没有任何锁，`save_profile` 写 `profile.json` 也没有锁。前端快速连点两个快捷按钮、多请求同时到达时，读写状态和写偏好文件存在竞态条件。单用户演示时竞态概率低，但加锁成本低。依据：BUILD_REPORT v0.4 Gemini 核对表第 12 项（结论：真，严重性低）。
- 解决方法：在 `app.py` 加 `threading.Lock`（`STATE_LOCK`），`/api/chat` 与 `/api/eval` 的状态读写都在锁内串行化。
- 测试结果：v0.4 实跑 55 条全过；HTTP 真服务器多轮对话、审计、评测均通过。锁本身没有单独的并发压测用例，未记录。

### 2. 2026-11-30，v0.4：没有可观测性审计日志

- 现象：赛题 L1 明确含“可观测性审计”，但 `app.py` 与 `index.html` 里均无 audit 相关内容；每轮对话只在聊天气泡底部用小字显示工具名和耗时，评委检查时不够直观。依据：BUILD_REPORT v0.4 Gemini 核对表第 11 项（结论：真）。
- 解决方法：`app.py` 新增全局 `AUDIT_LOG`（每轮一条：时间、输入、通道、意图、工具及参数、状态前后 Diff、耗时，最多 200 条环形，`/api/chat` 里用 `copy.deepcopy` 取执行前后状态算 Diff）；新增 `GET /api/audit`，支持 `?limit` 查询和 `?download=1` 导出 JSON 附件。前端同步新增审计标签页（见 `logs/frontend-界面.md`）。
- 测试结果：HTTP 实测 `GET /api/audit?limit=3` 返回 3 条，含时间/输入/通道/意图/工具/状态 Diff/耗时；`GET /api/audit?download=1` 返回 200（附件下载）。v0.4 测试 55/55 全过。

### 3. 2026-11-30，v0.4.1：`GET /api/state`、`/api/profile` 读状态没加锁

- 现象：v0.4 只给写路径（chat/eval）加了锁，读路径 `GET /api/state` 和 `GET /api/profile` 仍在锁外读 `VEHICLE_STATE`，读写仍可能交错。依据：Gemini 参考代码里这两处带锁，对照当前 v0.4 代码核实为真。
- 解决方法：`GET /api/state` 与 `GET /api/profile` 也包进 `STATE_LOCK`，与 chat/eval 的写锁一致。
- 测试结果：v0.4.1 实跑 55/55 全过；HTTP 实测 `GET /api/state` 返回 `tool_count: 22`、`range_km: 278`。

### 4. 2026-11-30，v0.4.1：健康检查看不到工具总数

- 现象：`GET /api/health` 只返回状态、模式、版本号，看不到工具总数，评委或调试时要另查 `TOOL_REGISTRY`。依据：Gemini 参考代码里 health 带 `tool_count`，对照核实。
- 解决方法：`GET /api/health` 返回里加 `"tool_count": len(mock_vehicle.TOOL_REGISTRY)`，当前为 22。
- 测试结果：HTTP 实测（`PORT=18099`）`GET /api/health` 返回 `{"status": "ok", "mode": "mock", "version": "v0.4.1", "tool_count": 22}`。

### 5. 2026-11-30，v0.4.2：`GET /api/state`、`/api/profile` 不带画像摘要，前端状态页看不到当前画像

现象：画像摘要只在每轮对话回复的 `profile_summary` 字段里，刚打开页面（还没说话）时状态页顶部偏好行只能看到零散偏好，没有一句话画像。
解决：`GET /api/state` 与 `GET /api/profile` 返回体加 `profile_summary`（调 `llm_adapter.profile_summary`，用默认会话偏好与当前模式算），仍在 `STATE_LOCK` 内读状态，未动接口签名（只加字段）。依据：BUILD_REPORT 第 4.8 步。测试：HTTP 实测 `/api/state` 正常返回画像摘要；`GET /api/health` 返回 v0.4.2、tool_count 22。
教训：HTTP 实测用的默认会话会把偏好写进 `profile.json`（本次实测写了 allergy/eco_priority/last_destination），测完已删掉该文件恢复干净状态；以后 HTTP 实测完都要检查并清理 `profile.json`，不要让测试偏好混进交付。

## 还遗留什么

1. 审计日志只在内存里（最多 200 条环形），重启服务器就清空；导出是手动点按钮，没有自动落盘。依据：BUILD_REPORT v0.4 Limitations 第 2 条。
2. 并发锁没有单独的并发压测用例（多请求同时打的场景只在原理上分析过，未实测）。
3. 真语音未在 Win11 实测、DeepSeek 未跑通、评测集官方格式未知——这三项是全项目共有的遗留，不只本框架，见 `logs/overall-总体框架.md`。

## 注意事项

- 不要动接口签名：`/api/chat` 与 `/api/eval` 返回统一 JSON 的约定是评测适配层和前端共用的。
- 加新接口先想好它是不是 L1/L2 直接要的；审计接口是因为 L1 明确要求才加的，不是装饰。
- `profile.json` 与 `__pycache__` 是运行时生成的，打包时排除，不随包发。

## 第 4.9 步（2026-12-01，v0.4.3）

1. **版本号升到 v0.4.3**（`VERSION`），`GET /api/health` 返回 v0.4.3、tool_count 22（工具数没变）。
2. HTTP 实测（端口 18097/18096）：tang 原句四合一、客套灯、音量加1/调到73、模拟空气变差主动提醒、行程规划结论先行、习惯画像，全部按预期返回；`profile.json` 测完已删，恢复干净状态。

## 第 4.10 步（2026-12-01，v0.4.4）

1. **版本号升到 v0.4.4**（`VERSION`），`GET /api/health` 返回 v0.4.4、tool_count 22（工具数没变）。
2. **llm_config 透传**：/api/chat 收到前端随请求传来的 llm_config（Base URL/Key/模型名）只在内存里用一次传给 `llm_adapter.process`，绝不写进审计日志、不写盘。
3. HTTP 实测（端口 18099）：音量/空调/反问/四首歌/设置页/中转站假配置回落 Mock 全部按预期返回；`profile.json` 测完已删。注意：实测用的临时服务在收尾时未自动停掉（停服命令被系统拦下），仍在 18099 端口运行，不影响打包，需要停时手动关掉。

## 第 5 步（2026-12-01，v0.5.0）：版本号 v0.5.0；新增 GET /api/observability（token-轮次曲线 + 逐轮请求账本）；审计条目新增 input token 数与 LLM 调用次数；历史不再重复记（后端与意图层各记一次、一轮变两轮的 Bug 已修）。

## 第 5.1 步（2026-12-01，v0.5.1）

1. **版本号升到 v0.5.1**（`VERSION`），`GET /api/health` 返回 v0.5.1、tool_count 29。
2. **评测日志省体积**：`run_tests.py` 写 `evaluation_log.json` 时去掉 `speak_text`（final_text 第一句的重复）、`options_count` 和空 `page`，证据内容（每条输入/输出/工具/检查项）一字未减；核心文件总体积从 522,144 字节回到 504,261 字节，仍在 500KB（512,000 字节）自定目标内。
3. HTTP 实测（端口 18098，2026-12-01）：报告复现命令逐条验证——“别开空调”无工具、空调关；“不要导航去机场”无工具、未开始导航；“别开空调，开座椅加热”只开座椅加热、空调关；“导航去北京”无工具、反问并列出 5 个目的地；“把空调调到十六度”→16 度（制冷 0.90 kW、续航 239 km）；“把空调调到二十五度”→25 度；“附近有充电桩吗”→find_charging、列出 3 个充电站；“把空调调到很热”→反问“要调到多少度”、未动空调；故障注入 `eval_adapter.py "把空调调到22度" --simulate-tool-failure set_ac`→回复开头“原方式失败（set_ac），已改用替代路径：空调已调为低风 22 度，功率 0.15 kW，当前续航 271 km”。验证后服务已停。

## 第 5.2 步（2026-12-01，v0.5.2）

1. **版本号升到 v0.5.2**（`VERSION`），`GET /api/health` 返回 v0.5.2、tool_count 33。
2. **新增 POST /api/llm_test**：设置页“测试连接”用，真实调一次并返回 plain-language 结论（调通了 / Key 无效 401 / 模型不存在 404 / 地址不通或超时 / 返回格式不对）；Key 只在内存里用一次，不写盘、不进审计日志。
3. **新增 POST /api/llm_models**：按 Key 取默认模型（后端调 GET /models），返回 ok、模型列表、default_model、fallback_model、diag、message；失败时回落厂商预设默认模型并写清原因。
4. **审计条目新增 `llm_attempt` 诊断**（只含 host/模型名/状态码，绝不含 Key）。
5. **HTTP 实测**（端口 8000，2026-12-01）：打开前车灯→前灯开后灯关；开灯→前后全开；关前车灯→前灯关后灯还亮着；/api/llm_test 假 Key（api.yjs.im）→超时 8154 ms、ok:false，不是静默回落；Key 为空→“没填 API Key”；闲聊假 Key→llm_calls 1、超时诊断。验证后服务已停。
6. **后半段未经重测**：厂商预设、默认模型、按 Key 取模型、日志瘦身几处改动后未跑 `run_tests.py` / `node --check` / HTTP 重测（批量验证的 exec 批准被拒了一次，此后未再跑 exec），zip 未重打，需一次批量验证才能交付。
