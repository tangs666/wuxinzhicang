# app.py
# 智能座舱助手：新能源车座舱能耗与空气健康助手（v0.4.4）
# 只用 Python 标准库（http.server），无第三方依赖，Python 3.10+。
# 启动：python app.py  或  ./start.sh / start.bat
# 默认地址：http://127.0.0.1:8000
# 接口：
#   GET  /            座舱界面
#   GET  /api/health 健康检查
#   GET  /api/state  当前 Mock 车辆状态
#   GET  /api/profile 当前偏好（profile.json 持久化）
#   GET  /api/audit  审计日志（?limit=50，?download=1 导出 JSON）
#   POST /api/chat   对话，body {"message": "...", "session_id": "default", "active_page": "overview"}
#   POST /api/llm_test  测试大模型连接，body {"llm_config": {"base_url": "...", "api_key": "...", "model": "..."}}
#   POST /api/llm_models  按 Key 取默认模型（GET /models），body 同上，返回 {"ok", "models", "default_model", "fallback_model", "diag", "message"}
#   POST /api/eval   评测适配层，body {"input": "...", "context": {}}

import copy
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

import eval_adapter
import llm_adapter
import memory_store
import mock_vehicle

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("PORT", "8000"))
VERSION = "v0.5.2"

# 服务器共享状态：连续多轮对话共用一份 Mock 车辆状态
VEHICLE_STATE = mock_vehicle.fresh_state()
SESSIONS = {}
# 全局锁：ThreadingHTTPServer 多线程下，VEHICLE_STATE 与 profile.json 的读写必须串行化。
STATE_LOCK = threading.Lock()
# 审计日志：每轮对话一条，内存里最多保留 200 条（环形），供 /api/audit 查询与导出。
AUDIT_LOG = []


def get_session(session_id):
    sid = session_id or "default"
    if sid not in SESSIONS:
        # 文档状态：新会话从 profile.json 恢复偏好；
        # 第 5.2.12 步：长期记忆库从 memory.json 恢复（事实 + 每轮快照），服务器重启记忆不断。
        prefs = llm_adapter.load_profile()
        mem = memory_store.load_memory()
        for _k in memory_store.PREF_FACT_KEYS:
            if prefs.get(_k) is None and (mem.get("facts") or {}).get(_k) is not None:
                prefs[_k] = mem["facts"][_k]
        SESSIONS[sid] = {"preferences": prefs, "last_intent": None, "history": [], "focus_device": None, "memory": mem}
    return SESSIONS[sid]


MIME = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "application/javascript; charset=utf-8"}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # 安静日志，只打关键行
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _file(self, name):
        path = os.path.join(BASE_DIR, name)
        if not os.path.isfile(path):
            self.send_response(404)
            self.end_headers()
            return
        ext = os.path.splitext(name)[1]
        with open(path, "rb") as f:
            body = f.read()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(ext, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def do_GET(self):
        p = urlparse(self.path).path
        if p == "/":
            return self._file("index.html")
        if p in ("/app.js", "/style.css"):
            return self._file(p.lstrip("/"))
        if p == "/api/health":
            return self._json({"status": "ok", "service": "cockpit-assistant", "mode": "mock", "version": VERSION,
                               "tool_count": len(mock_vehicle.TOOL_REGISTRY)})
        if p == "/api/state":
            with STATE_LOCK:
                _sess = get_session("default")
                return self._json({"state": mock_vehicle.state_summary(VEHICLE_STATE),
                                   "profile_summary": llm_adapter.profile_summary(
                                       _sess.get("preferences", {}), VEHICLE_STATE.get("mode"))})
        if p == "/api/profile":
            with STATE_LOCK:
                session = get_session("default")
                return self._json({"preferences": session.get("preferences", {}),
                                   "profile_summary": llm_adapter.profile_summary(
                                       session.get("preferences", {}), VEHICLE_STATE.get("mode")),
                                   "last_intent": session.get("last_intent"),
                                   "focus_device": session.get("focus_device"),
                                   "mode": VEHICLE_STATE.get("mode")})
        if p == "/api/observability":
            # M6 可观测面板：每轮实际 input token 数、LLM 调用次数、token-轮次曲线、逐轮请求账本。
            # 支持 ?session_id=xxx 看指定会话，默认 default（前端用的就是 default）。
            from urllib.parse import parse_qs as _pq
            _sid = (_pq(urlparse(self.path).query).get("session_id") or ["default"])[0]
            with STATE_LOCK:
                _s = get_session(_sid)
                _curve = _s.get("token_curve", [])
                return self._json({"version": VERSION, "token_curve": _curve,
                                   "request_ledger": _s.get("request_ledger", []),
                                   "history_rounds": len(_s.get("history", [])),
                                   "audit_count": len(AUDIT_LOG),
                                   "domains": mock_vehicle.DOMAINS,
                                   "note": "token 为估算值（中文字符 1 token、英文单词 1 token），非真实分词器结果；阈值 T0 未公布，按收敛趋势自测。"})
        if p == "/api/memory":
            # 第 5.2.16 步：看得见的记忆库——前端“记忆库”面板读这里；文件在 memory.json，重启也不丢。
            from urllib.parse import parse_qs as _pq2
            _sid = (_pq2(urlparse(self.path).query).get("session_id") or ["default"])[0]
            with STATE_LOCK:
                _s = get_session(_sid)
                _mem = _s.get("memory") or memory_store.load_memory()
                return self._json({"version": VERSION,
                                   "summary": memory_store.summarize_facts(_mem),
                                   "facts": _mem.get("facts") or {},
                                   "facts_list": _mem.get("facts_list") or [],
                                   "rounds": len(_mem.get("rounds") or []),
                                   "rounds_detail": (_mem.get("rounds") or []),
                                   "file": "memory.json（固定数据目录：Windows 在 %APPDATA%\\大众座舱助手，换包、重解压也不丢）"})
        if p == "/api/audit":
            # 审计日志查询/导出：?limit=50；?download=1 时以附件形式下载 JSON。
            import urllib.parse as _up
            qs = _up.parse_qs(urlparse(self.path).query)
            limit = int(qs.get("limit", ["200"])[0] or 200)
            entries = list(AUDIT_LOG[-max(1, limit):])
            if qs.get("download", ["0"])[0] == "1":
                body = json.dumps({"version": VERSION, "exported_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                                   "count": len(entries), "entries": entries}, ensure_ascii=False, indent=2).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Disposition", "attachment; filename=audit_log.json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            return self._json({"version": VERSION, "count": len(entries), "entries": entries})
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        p = urlparse(self.path).path
        if p == "/api/chat":
            data = self._read_json()
            message = data.get("message", "")
            session = get_session(data.get("session_id"))
            # 前端随请求传 active_page，后端用来做页面上下文指代。
            if data.get("active_page"):
                session["active_page"] = data.get("active_page")
            with STATE_LOCK:
                before = copy.deepcopy(VEHICLE_STATE)
                _t0 = time.time()
                # 通用大模型配置（第 4.10 步）：前端设置页存在浏览器本地的 Base URL / Key / 模型名，
                # 随请求传来，只在内存里用一次传给 llm_adapter；绝不写进审计日志、不写盘、不进 zip。
                _llm_cfg = data.get("llm_config") if isinstance(data.get("llm_config"), dict) else None
                # 第 5.2.29 步：实时搜索 Key（Tavily）与高德 Key 随请求传来，只在内存里用一次；
                # 绝不写进审计日志、不写盘、不进 zip。没传就是没配，走 Mock/百科。
                _search_key = data.get("search_key") if isinstance(data.get("search_key"), str) else None
                _amap_key = data.get("amap_key") if isinstance(data.get("amap_key"), str) else None
                result = llm_adapter.process(message, VEHICLE_STATE, session, llm_config=_llm_cfg,
                                             search_key=_search_key, amap_key=_amap_key)
                after = copy.deepcopy(VEHICLE_STATE)
                # 历史由 llm_adapter.process 统一记（第 5 步），这里不再重复记，避免一轮变两轮。
                # 审计条目：时间、输入、路由通道、意图、工具及参数、状态前后 Diff、耗时、token 数、LLM 调用次数。
                diff = {k: {"before": before.get(k), "after": after.get(k)}
                        for k in after if before.get(k) != after.get(k)}
                AUDIT_LOG.append({
                    "time": time.strftime("%Y-%m-%dT%H:%M:%S"),
                    "input": message,
                    "channel": result.get("channel"),
                    "fast_path": result.get("fast_path"),
                    "intent": session.get("last_intent"),
                    "tools_used": result.get("tools_used"),
                    "actions": result.get("actions"),
                    "explanation": result.get("explanation"),
                    "state_diff": diff,
                    "latency_ms": round(result.get("latency_ms", 0), 3),
                    "input_tokens": result.get("input_tokens", 0),
                    "llm_calls": result.get("llm_calls", 0),
                    # 第 5.2 步：审计日志带大模型调用诊断（只含 host/模型名/状态码，绝不含 Key）。
                    "llm_attempt": result.get("llm_attempt"),
                })
                del AUDIT_LOG[:-200]
            return self._json(result)
        if p == "/api/llm_test":
            # 第 5.2 步：设置页“测试连接”——用前端当前填的 Base URL / Key / 模型名真实调一次，
            # 返回 plain-language 结论（调通了 / Key 无效 401 / 模型不存在 404 / 地址不通或超时）。
            # Key 只在内存里用一次，绝不写进审计日志、不写盘、不进返回体。
            data = self._read_json()
            _cfg = data.get("llm_config") if isinstance(data.get("llm_config"), dict) else None
            return self._json(llm_adapter.test_llm_connection(_cfg))
        if p == "/api/llm_models":
            # 第 5.2 步：按 Key 取默认模型——后端调 GET {base}/models，优先常用名，
            # 失败回落厂商预设默认模型并写清原因。Key 只在内存里用一次，绝不写进审计日志、不写盘。
            data = self._read_json()
            _cfg = data.get("llm_config") if isinstance(data.get("llm_config"), dict) else None
            return self._json(llm_adapter.fetch_models(_cfg))
        if p == "/api/search_test":
            # 第 5.2.29 步：设置页“测试搜索”——用前端当前填的搜索 Key 真实调一次 Tavily。
            # Key 只在内存里用一次，绝不写进审计日志、不写盘、不进返回体。
            data = self._read_json()
            _key = data.get("search_key") if isinstance(data.get("search_key"), str) else None
            return self._json(llm_adapter.test_search_connection(_key))
        if p == "/api/amap_test":
            # 第 5.2.29 步：设置页“测试高德”——用前端当前填的高德 Key 真实查一次地点。
            # Key 只在内存里用一次，绝不写进审计日志、不写盘、不进返回体。
            data = self._read_json()
            _key = data.get("amap_key") if isinstance(data.get("amap_key"), str) else None
            return self._json(llm_adapter.test_amap_connection(_key))
        if p == "/api/eval":
            data = self._read_json()
            # 评测字段映射：官方脚本若用 query/prompt/text 等字段名传指令，照样接住。
            input_text = eval_adapter.extract_input(data) or ""
            context = data.get("context", {}) or {}
            with STATE_LOCK:
                result = eval_adapter.evaluate(input_text, context, state=VEHICLE_STATE, session=get_session("eval"))
            return self._json(result)
        self.send_response(404)
        self.end_headers()


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"座舱助手已启动：http://127.0.0.1:{PORT}")
    print("接口：GET /api/health, GET /api/state, GET /api/profile, GET /api/audit, POST /api/chat, POST /api/eval")
    print("Mock 数据，无真实车辆/第三方调用。按 Ctrl+C 停止。")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
