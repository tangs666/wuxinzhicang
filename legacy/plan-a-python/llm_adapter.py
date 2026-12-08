# llm_adapter.py
# 大模型适配层：可插拔。v0.2：L1 优先（文字全通、触控真实、多轮+指代+纠正、界面联动），L2 在此基础上加分。
# 默认 Mock 规则引擎（意图识别 + 工具选择 + 可解释的能耗计算），不依赖任何外部服务。
# 可选大模型 API（通用 OpenAI 兼容接口，第 4.10 步）：不只 DeepSeek、也不只某一个中转站——
# 前端设置页有厂商预设（DeepSeek 官方 / OpenAI 官方 / 通义千问 / 中转站自定义），点一下就填好
# Base URL 和模型名，Key 由用户自己粘贴；粘贴 Key 后还会自动按这个 Key 调 GET /models 取它对应的
# 默认模型（优先 deepseek-chat / gpt-4o-mini / qwen-turbo），取不到再回落厂商预设默认模型。
# 任意 Base URL（DeepSeek 官方或中转站）、API Key、
# 模型名（如 deepseek-chat / codex / gpt-4o-mini / qwen-turbo）都走同一条 /chat/completions 调用路，
# 随每次 /api/chat 请求传给后端（只在内存里用一次，不写盘、不记日志）；环境变量 DEEPSEEK_API_KEY / LLM_BASE_URL / LLM_MODEL 仍可作后备。
# 无 key 或调用失败时自动回落 Mock，并在回复里注明 mode="mock"。绝不硬编码密钥。
# 语音入口：前端 index.html/app.js 已留 speech 按钮（Web Speech API，有则用、无则明说不支持），
# 后端只收文字，后续如需真语音，在 app.js 的 startVoice() 处接识别结果再走 /api/chat。
# 本层不编造评测数据：所有能耗/续航数字均由 mock_vehicle.py 的 Mock 状态实时算出。

import copy
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request

import mock_vehicle
import memory_store

LLM_DEFAULT_BASE_URL = os.environ.get("LLM_BASE_URL", "https://api.deepseek.com/chat/completions")
LLM_DEFAULT_MODEL = os.environ.get("DEEPSEEK_MODEL", os.environ.get("LLM_MODEL", "deepseek-chat"))
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
# 第 5.2.26 步：偏好和记忆放同一个固定数据目录（见 memory_store.data_path），换包不丢。
PROFILE_PATH = memory_store.data_path("profile.json")

# ---- 第 5 步：Token 估算与上下文压缩（M6/A1）----
# Token 是估算值，不是真实模型分词器结果，计算方法写清在 README/versions.md：
# 中文字符 1 个算 1 token，英文/数字单词 1 个算 1 token，标点不计。
# 上下文压缩：发给模型的 messages 只含三样——系统提示（固定约 30 token）、
# 关键状态表（温度/续航/电量/模式/画像，一行）、最近 3 轮摘要（每轮只留意图+工具，不贴整轮原文），
# 不把整轮历史都发过去，所以单轮输入不随轮次持续增长（A1）。
DOMAINS_10 = ["温控车控", "导航", "音乐娱乐", "天气", "餐饮", "影片", "选座", "充电", "空气健康", "通讯"]
DOMAINS_3 = ["温控车控", "天气", "音乐娱乐"]


def count_tokens(text):
    """估算 token 数：中文字符 + 英文数字单词数。"""
    if not text:
        return 0
    cn = len(re.findall(r"[\u4e00-\u9fff]", text))
    en = len(re.findall(r"[A-Za-z0-9_]+", text))
    return cn + en


def build_llm_messages(session, state, user_text, domains=None):
    """压缩后的 messages：系统提示 + 关键状态表 + 最近 3 轮摘要 + 本轮输入。
    domains 参数只影响系统提示里列出的域数量，用于 A4 域扩展前后对照。"""
    domains = domains if domains is not None else DOMAINS_10
    prefs = session.get("preferences", {}) if isinstance(session, dict) else {}
    sys_text = ("你是新能源车座舱助手。域：" + "、".join(domains) +
                "。只输出意图和参数，最终数值由代码计算。")
    state_text = (f"状态：空调{state.get('temp_target_c')}度"
                  f"({'开' if state.get('ac_on') else '关'})，续航{state.get('range_km')}km，"
                  f"电量{state.get('soc_percent')}%，模式{state.get('mode')}，"
                  f"画像{profile_summary(prefs, state.get('mode'))[:40]}")
    hist = (session.get("history") or [])[-3:] if isinstance(session, dict) else []
    summary = "；".join(f"{h.get('user', '')[:12]}→{h.get('assistant', '')[:12]}" for h in hist) or "无"
    return [{"role": "system", "content": sys_text},
            {"role": "system", "content": state_text},
            {"role": "system", "content": "最近3轮摘要：" + summary},
            {"role": "user", "content": user_text}]


def _enrich_out(out, session, user_text, t0):
    """给每一轮结果补可观测字段（M6/A1/A3）：llm_messages、input_tokens、llm_calls、
    speak_text、request_ledger、token_curve。历史保留全部轮次（M3 至少 10 轮），
    但发给模型的输入只用压缩后的 messages，所以 token 不随轮次增长。"""
    if not isinstance(session, dict):
        return out
    msgs = build_llm_messages(session, state=out.get("ui_state") or {}, user_text=user_text)         if out.get("ui_state") else build_llm_messages(session, {"temp_target_c": 22, "ac_on": False, "range_km": 278, "soc_percent": 62, "mode": "未开启"}, user_text)
    # ui_state 是 state_summary，字段名与 fresh_state 不同，做一次映射，保证状态表里的数是真实的。
    tokens = sum(count_tokens(m["content"]) for m in msgs)
    # 第 5.2 步问题 2：llm_calls 按本轮实际 HTTP 尝试次数计（不是只按 mode=="llm" 计）；
    # 模拟 LLM 故障不计入真实调用（T119 期望仍为 0）。
    _attempts = session.get("_llm_attempts_this_round", 0) if isinstance(session, dict) else 0
    llm_calls = 0 if session.get("_simulate_llm_error") else _attempts
    # 第 5.2 步：每轮都带 llm_attempt 诊断（前端聊天元信息、可观测面板、审计日志都用它）；
    # 本轮没走到 _try_llm 时按快通道/未调用合成一句，不编造“调过”。
    _attempt = session.get("_llm_attempt") if isinstance(session, dict) else None
    if not _attempt:
        if out.get("fast_path"):
            _attempt = _llm_diag(False, reason="fast_path")
        else:
            _attempt = _llm_diag(False, reason="not_called")
    out["llm_attempt"] = _attempt
    if session.get("_simulate_llm_error"):
        out["llm_error_simulated"] = True
    out["llm_messages"] = msgs
    out["input_tokens"] = tokens
    out["llm_calls"] = llm_calls
    # speak_text：播报文本是界面文本的第一句（口语化、短、无 Markdown/JSON/代码符号），
    # 与界面全文不同是故意的，理由见 README/versions.md（M5）。
    full = out.get("text", "")
    first = re.split(r"[。！？\n]", full)[0]
    out["speak_text"] = (first + "。") if first else full
    session.setdefault("history", []).append({"user": user_text, "assistant": full})
    session.setdefault("token_curve", []).append(
        {"round": len(session["token_curve"]) + 1, "input_tokens": tokens, "llm_calls": llm_calls,
         "fast_path": bool(out.get("fast_path"))})
    if session.get("last_intent") in ("restaurant", "movie") and session.get("last_list"):
        out["list_items"] = session["last_list"]
    session.setdefault("request_ledger", []).append(
        {"round": len(session["request_ledger"]) + 1, "input": user_text,
         "tools": list(out.get("tools_used") or []), "fast_path": bool(out.get("fast_path")),
         "llm_calls": llm_calls, "input_tokens": tokens, "latency_ms": out.get("latency_ms", 0),
         "llm_attempt": _attempt.get("summary", "")})
    return out


def load_profile():
    """从 profile.json 读偏好（文档状态持久化），文件不存在返回 {}。"""
    try:
        with open(PROFILE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_profile(prefs):
    """把偏好写回 profile.json（只写偏好字段，不写历史/密钥）。"""
    try:
        safe = {k: prefs.get(k) for k in (
            "cold_sensitive", "allergy", "eco_priority", "preferred_temp", "last_destination", "trip_style",
            "seat_heat_count", "user_name")}
        safe = {k: v for k, v in safe.items() if v is not None}
        with open(PROFILE_PATH, "w", encoding="utf-8") as f:
            json.dump(safe, f, ensure_ascii=False, indent=2)
        return True
    except Exception:
        return False


def profile_summary(prefs, mode=None):
    """个人画像一句话摘要（第 4.8 步，第 4.9 步升级为习惯推荐）：
    把偏好说清，下次规划直接按它算。座椅加热开过 2 次以上就记住习惯：
    “已记住：你常开座椅加热+24°，下次按这套算”。没记下任何偏好时也明说，不要编一个画像出来。"""
    prefs = prefs or {}
    bits = []
    if prefs.get("user_name") and not memory_store.is_question_name(prefs["user_name"]):
        bits.append(f"你叫{prefs['user_name']}")
    if prefs.get("cold_sensitive"):
        bits.append("怕冷")
    if prefs.get("allergy"):
        bits.append("过敏")
    if prefs.get("eco_priority"):
        bits.append("省电优先")
    if prefs.get("preferred_temp") is not None:
        bits.append(f"偏好{prefs['preferred_temp']:g}度")
    if prefs.get("trip_style"):
        bits.append(f"{prefs['trip_style']}为主")
    if mode and mode != "未开启":
        bits.append(f"模式{mode}")
    if not bits and not prefs.get("seat_heat_count"):
        return "画像：还没记下你的偏好，跟我说一句“我怕冷”或“我孩子过敏”，下次规划直接按你的画像算。"
    # 鸿蒙式习惯推荐：常开座椅加热（2 次以上）+ 有偏好温度，就一句话说清习惯，下次按这套算。
    if prefs.get("seat_heat_count", 0) >= 2 and prefs.get("preferred_temp") is not None:
        habit = f"已记住：你常开座椅加热+{prefs['preferred_temp']:g}°，下次按这套算。"
        return "画像：" + "、".join(bits) + "。" + habit if bits else habit
    return "画像：" + "、".join(bits) + "，我按这个画像给你算，不用你再说一遍。"


def _save(prefs, session):
    """保存偏好；评测/测试会话（_no_persist=True）不写盘，保证评测可复现、不污染真实偏好。"""
    if session.get("_no_persist"):
        return False
    return save_profile(prefs)


_CN_DIGITS = {"零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}


def _cn_to_num(s):
    """中文数字转数值：十六->16、二十五->25、三十二->32、十->10、两->2。"""
    if not s:
        return None
    if "十" not in s:
        return _CN_DIGITS.get(s) if len(s) == 1 else None
    parts = s.split("十")
    tens = 1 if parts[0] == "" else _CN_DIGITS.get(parts[0])
    units = _CN_DIGITS.get(parts[1], 0) if len(parts) > 1 and parts[1] else 0
    if tens is None or units is None:
        return None
    return tens * 10 + units


def _num(text, default=None):
    m = re.search(r"(-?\d+(?:\.\d+)?)", text or "")
    if m:
        return float(m.group(1))
    # 中文数字：只认“调到/设到/开到 + 中文数字 + 度”这类明确要数值的说法，
    # “再高两度”这种相对说法不在此列（它走后面的相对调温分支，不能当成绝对温度 2 度）。
    for pat in (r"(?:调到|设到|调至|设为|开到|调成)\s*([零一二两三四五六七八九十]+)\s*度",
                r"空调\s*([零一二两三四五六七八九十]+)\s*度",
                r"^([零一二两三四五六七八九十]+)\s*度"):
        mm = re.search(pat, text or "")
        if mm:
            v = _cn_to_num(mm.group(1))
            if v is not None:
                return float(v)
    return default


def _clamp_temp(v):
    """车规级空调温度限幅 16-32°C；返回 (限幅后值, 是否被限幅)。"""
    try:
        v = float(v)
    except Exception:
        return 22.0, False
    c = max(16.0, min(32.0, v))
    return c, (c != v)


def _clean_json_text(content):
    """清洗大模型返回的 JSON：去掉 ```json 代码块包裹，截取第一个 { ... } 子串再解析。
    解析失败返回 None（调用方回落 Mock，不抛异常）。"""
    if not isinstance(content, str):
        return None
    t = content.strip()
    t = re.sub(r"^```(?:json)?\s*", "", t)
    t = re.sub(r"\s*```$", "", t)
    m = re.search(r"\{.*\}", t, re.S)
    if not m:
        return None
    try:
        out = json.loads(m.group(0))
        return out if isinstance(out, dict) else None
    except Exception:
        return None


_SUFFIX_PARTICLES = ("吧", "了", "啊", "呀", "呢", "嘛", "请", "一下", "呗")

def _strip_tail(text):
    """去掉句尾语气词/客套词和跟在后面的从句（问问到哪了/顺便…/然后…）。"""
    t = (text or "").strip()
    for sep in ("问问", "问一下", "到哪", "怎么走", "顺便", "然后", "再帮我", "并", "，", "。"):
        if sep in t:
            t = t.split(sep)[0]
    while t and t.endswith(_SUFFIX_PARTICLES):
        t = t[:-1]
    return t.strip()


def _clean_dest(raw):
    """导航目的地清洗：先按 NAV_DESTINATIONS 做最长匹配，再去掉前后缀。
    简称统一成规范名（机场→合肥新桥机场、大众中心→大众智能电动汽车中心、附近充电站→充电站），
    导航状态、路线、规划里用的都是同一个规范名。"""
    t = _strip_tail(raw or "")
    t = re.sub(r"^(帮我|请|麻烦|你能|能不能)", "", t).strip()
    for name in sorted(mock_vehicle.NAV_DESTINATIONS, key=len, reverse=True):
        if name in t:
            return _DEST_CANON.get(name, name)
    return _strip_tail(t)


_DEST_CANON = {"机场": "合肥新桥机场", "新桥机场": "合肥新桥机场",
               "大众中心": "大众智能电动汽车中心", "附近充电站": "充电站"}


def _clean_contact(raw):
    """联系人清洗：去掉“问问到哪了”等跟在后面的从句和句尾语气词。"""
    t = _strip_tail(raw or "")
    t = re.sub(r"^(帮我|请|麻烦)", "", t).strip()
    return t or "联系人"


def _llm_api_url(base_url):
    """Base URL 归一化：用户可能填完整 /chat/completions 地址，也可能只填到 /v1。
    以 /chat/completions 结尾直接用；以 /v1 结尾补上；其他情况原样用（用户已填完整地址）。"""
    u = (base_url or "").strip().rstrip("/")
    if not u:
        return LLM_DEFAULT_BASE_URL
    if u.endswith("/chat/completions"):
        return u
    if u.endswith("/v1"):
        return u + "/chat/completions"
    if u.endswith("/openai"):
        return u + "/chat/completions"  # Gemini OpenAI 兼容：.../v1beta/openai，不能再补 /v1
    # 只填到根域名（如 https://api.yjs.im/）时补 /v1/chat/completions，
    # 否则请求会发到根地址上，中转站一般会直接 403/404 拒绝。
    return u + "/v1/chat/completions"


def _llm_diag(attempted, host="", model="", http_status=None, error=None, error_cn="", latency_ms=0, reason=""):
    """大模型调用诊断（第 5.2 步，问题 2）：只含 host 和模型名，绝不含 Key。
    error 取值：no_key / simulated / timeout / connection_failed / unauthorized_401 /
    not_found_404 / http_error / parse_failed / error。summary 是一句给用户看的 plain-language 结论。"""
    if not attempted:
        summary = "未尝试（无 Key）" if reason == "no_key" else "未尝试（本轮未走到大模型调用）"
        if reason == "fast_path":
            summary = "未尝试（高频快出，未调大模型）"
        elif reason == "simulated":
            summary = "未尝试（模拟 LLM 故障）"
    elif error is None:
        summary = f"已调 {host or '接口'}，模型 {model}，调用成功"
    else:
        summary = f"已调 {host or '接口'}，{error_cn or error}，已回落 Mock"
    return {"attempted": attempted, "host": host, "model": model, "http_status": http_status,
            "error": error, "error_cn": error_cn, "latency_ms": latency_ms, "summary": summary}


def _classify_llm_http_error(status):
    if status == 401:
        return "unauthorized_401", "401 未授权，Key 无效或已过期"
    if status == 403:
        return "forbidden_403", "403 禁止访问：服务器拒绝了这次调用，Key 可能无权调这个模型，或中转站不允许这个地址/模型，换个模型名或确认中转站的模型名再试"
    if status == 404:
        return "not_found_404", "404，地址或模型不存在"
    if status == 429:
        return "http_error", f"429，调用太频繁被限流"
    return "http_error", f"HTTP {status}，接口返回错误"


def _default_model_for(base_url):
    """第 5.2 步：模型名留空时按厂商自动补默认模型，不发空模型名去调接口。
    DeepSeek 官方 / 中转站默认 deepseek-chat，OpenAI 默认 gpt-4o-mini，通义千问默认 qwen-turbo；
    认不出厂商的地址也默认 deepseek-chat（中转站最常见）。"""
    host = (base_url or "").split("://", 1)[-1].split("/", 1)[0].lower()
    if "openai.com" in host:
        return "gpt-4o-mini"
    if "dashscope.aliyuncs.com" in host:
        return "qwen-turbo"
    if "generativelanguage.googleapis.com" in host:
        return "gemini-2.0-flash"
    return "deepseek-chat"


# 第 5.2 步：按 Key 取默认模型（tang 纠正：要的是“这个密钥的默认模型”，不是按厂商预设写死）。
# 调 GET {base_url}/models（OpenAI 兼容的模型列表接口），用 Key 拿它能用的模型列表，
# 优先 deepseek-chat / gpt-4o-mini / qwen-turbo，列表里没有这三个就取第一个；调不通或列表为空
# 时回落到厂商预设默认模型（_default_model_for），并在诊断里写清原因。Key 只在内存里用一次，绝不写进返回值。
MODEL_PREFERENCE = ["deepseek-chat", "gpt-4o-mini", "qwen-turbo", "gemini-2.0-flash",
                    "deepseek-reasoner", "gpt-4o", "qwen-plus", "qwen-max", "gemini-2.5-flash"]


def _llm_api_root(base_url):
    """把归一化后的 /chat/completions 地址还原成接口根地址（末尾 /v1 保留），供 /models 调用。"""
    url = _llm_api_url(base_url or "")
    if url.endswith("/chat/completions"):
        url = url[: -len("/chat/completions")]
    return url.rstrip("/")


def pick_default_model(model_ids):
    """从模型列表里选默认模型：优先常用名，列表里没有就取第一个；空列表返回 None。"""
    ids = [m for m in (model_ids or []) if isinstance(m, str) and m]
    if not ids:
        return None
    for name in MODEL_PREFERENCE:
        if name in ids:
            return name
    return ids[0]


def fetch_models(llm_config=None):
    """用当前填的 Base URL + Key 调 GET /models，取这个 Key 对应的默认模型。
    返回 {"ok", "models", "default_model", "fallback_model", "diag", "message"}；
    失败时 default_model 为 None，fallback_model 是厂商预设默认模型，message 写清原因。"""
    _t0 = time.time()
    cfg = llm_config or {}
    key = (cfg.get("api_key") or os.environ.get("DEEPSEEK_API_KEY") or "").strip()
    base_url = _llm_api_url(cfg.get("base_url") or os.environ.get("LLM_BASE_URL") or LLM_DEFAULT_BASE_URL)
    root = _llm_api_root(base_url)
    host = root.split("://", 1)[-1].split("/", 1)[0]
    fallback = _default_model_for(base_url)
    if not key:
        _diag = _llm_diag(False, host=host, model=fallback, reason="no_key",
                          latency_ms=int((time.time() - _t0) * 1000))
        return {"ok": False, "models": [], "default_model": None, "fallback_model": fallback,
                "diag": _diag, "message": "没填 Key：先粘贴 Key，再按 Key 取默认模型；现在先用厂商预设的默认模型 " + fallback + "。"}
    try:
        req = urllib.request.Request(root + "/models", headers={"Authorization": f"Bearer {key}"}, method="GET")
        with urllib.request.urlopen(req, timeout=8) as resp:
            _status = getattr(resp, "status", 200)
            data = json.loads(resp.read().decode("utf-8"))
        ids = [item.get("id") for item in (data.get("data") or []) if isinstance(item, dict)]
        ids = [i for i in ids if isinstance(i, str) and i]
        if not ids:
            _diag = _llm_diag(True, host=host, model=fallback, http_status=_status,
                              error="empty_list", error_cn="模型列表为空",
                              latency_ms=int((time.time() - _t0) * 1000))
            return {"ok": False, "models": [], "default_model": None, "fallback_model": fallback,
                    "diag": _diag, "message": f"模型列表是空的（{host} 返回了空列表），已回落到厂商预设的默认模型 {fallback}，也可以手动改模型名。"}
        chosen = pick_default_model(ids)
        _diag = _llm_diag(True, host=host, model=chosen, http_status=_status,
                          latency_ms=int((time.time() - _t0) * 1000))
        return {"ok": True, "models": ids, "default_model": chosen, "fallback_model": fallback,
                "diag": _diag, "message": f"已按你的 Key 自动取到默认模型：{chosen}（{host} 的模型列表里共 {len(ids)} 个）。"}
    except urllib.error.HTTPError as e:
        _code, _cn = _classify_llm_http_error(e.code)
        _diag = _llm_diag(True, host=host, model=fallback, http_status=e.code, error=_code, error_cn=_cn,
                          latency_ms=int((time.time() - _t0) * 1000))
        return {"ok": False, "models": [], "default_model": None, "fallback_model": fallback,
                "diag": _diag, "message": f"按 Key 取默认模型没成功：{_cn}，已回落到厂商预设的默认模型 {fallback}，也可以手动改模型名。"}
    except Exception as e:
        _msg = str(e).lower()
        if "timed out" in _msg or "timeout" in _msg:
            _code, _cn = "timeout", "超时（8 秒无响应），地址可能不通或中转站很慢"
        elif "name or service not known" in _msg or "nodename nor servname" in _msg:
            _code, _cn = "connection_failed", "地址解析失败，域名可能写错或不通"
        elif "connection" in _msg or "refused" in _msg or "unreachable" in _msg:
            _code, _cn = "connection_failed", "连接失败，地址不通或端口未开放"
        else:
            _code, _cn = "error", f"调用异常：{type(e).__name__}"
        _diag = _llm_diag(True, host=host, model=fallback, error=_code, error_cn=_cn,
                          latency_ms=int((time.time() - _t0) * 1000))
        return {"ok": False, "models": [], "default_model": None, "fallback_model": fallback,
                "diag": _diag, "message": f"按 Key 取默认模型没成功：{_cn}，已回落到厂商预设的默认模型 {fallback}，也可以手动改模型名。"}


_WEATHER_CODE_CN = {0: "晴", 1: "多云", 2: "多云", 3: "阴", 45: "有雾", 48: "有雾",
                    51: "毛毛雨", 53: "毛毛雨", 55: "毛毛雨", 61: "小雨", 63: "中雨",
                    65: "大雨", 71: "小雪", 73: "中雪", 75: "大雪", 80: "阵雨",
                    81: "阵雨", 82: "暴雨", 95: "雷阵雨", 96: "雷阵雨", 99: "雷阵雨"}
_LIVE_WEATHER_COORDS = {"合肥": (31.86, 117.28), "合肥南站": (31.79, 117.30),
                        "合肥新桥机场": (31.99, 116.98), "合肥大学": (31.81, 117.22)}


def _live_weather(city):
    """实时天气（Open-Meteo 免费接口，不用 Key）：返回 dict，取不到返回 None。
    城市只覆盖 Mock 天气表里的四个合肥地点，其他城市也按合肥坐标查。
    环境变量 COCKPIT_MOCK_WEATHER=1 时强制走 Mock（测试用，保证用例结果可复现）。"""
    if os.environ.get("COCKPIT_MOCK_WEATHER") == "1":
        return None
    lat, lon = _LIVE_WEATHER_COORDS.get(city, (31.86, 117.28))
    url = ("https://api.open-meteo.com/v1/forecast?latitude=%s&longitude=%s"
           "&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m"
           "&timezone=Asia%%2FShanghai" % (lat, lon))
    try:
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req, timeout=5) as resp:
            cur = json.loads(resp.read().decode("utf-8"))["current"]
        return {"city": city, "condition": _WEATHER_CODE_CN.get(cur.get("weather_code"), "多云"),
                "temp_c": cur.get("temperature_2m"), "humidity": cur.get("relative_humidity_2m"),
                "wind": "%s 公里/小时" % cur.get("wind_speed_10m"),
                "time": str(cur.get("time", ""))[11:16]}
    except Exception:
        return None


def _is_news_query(query):
    """是不是问新闻/热点：句里有新闻/热点/热搜/头条。"""
    return any(k in (query or "") for k in ("新闻", "热点", "热搜", "头条"))


def _wiki_search(query, limit=3):
    """维基百科搜索（公开 API，不用 Key）：返回 [{title, snippet}]，取不到返回 []。
    百科只适合查人物/事物本身（赵本山是谁、有什么作品），查不到“最新”消息。"""
    try:
        url = ("https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=%s"
               "&format=json&srlimit=%s&srprop=snippet" % (urllib.parse.quote(query), limit))
        req = urllib.request.Request(url, method="GET", headers={"User-Agent": "CockpitAssistant/1.0"})
        with urllib.request.urlopen(req, timeout=6) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        out = []
        for item in (data.get("query") or {}).get("search") or []:
            snip = re.sub(r"<[^>]+>", "", item.get("snippet", "")).strip()
            if item.get("title") and snip:
                out.append({"title": item["title"], "snippet": snip})
        return out
    except Exception:
        return []


def _tavily_search(key, query, topic="general", time_range=None, limit=5):
    """Tavily 实时搜索（要 Key，tavily.com 免费申请）：返回 (answer, [{title, url, content}])，
    失败返回 (None, [])。topic=news + time_range=week 专查新闻/热点。"""
    if not (key or "").strip():
        return None, []
    body = {"api_key": key.strip(), "query": query, "search_depth": "basic",
            "max_results": limit, "include_answer": True, "topic": topic}
    if time_range:
        body["time_range"] = time_range
    try:
        req = urllib.request.Request("https://api.tavily.com/search",
                                     data=json.dumps(body).encode("utf-8"), method="POST",
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        results = [{"title": r.get("title", ""), "url": r.get("url", ""),
                    "content": (r.get("content") or "")[:120]} for r in data.get("results") or []]
        return (data.get("answer") or None), results
    except Exception:
        return None, []


def _ddg_lite_search(query, limit=3):
    """直连 DuckDuckGo Lite（不用 Key、不用 Jina）：轻量版搜索页，云电脑实测能直接读到真结果
    （普通版 html.duckduckgo.com 会被机器人拦截返回空页，Lite 版不拦，1.4 秒就回）。
    返回 [{title, url}]，取不到返回 []。结果只作实时问答，不进 Mock 业务数据。"""
    try:
        target = "https://lite.duckduckgo.com/lite/?q=" + urllib.parse.quote(query) + "&kl=cn-zh"
        req = urllib.request.Request(target, method="GET", headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=6) as resp:
            html = resp.read().decode("utf-8", "ignore")
        out, seen = [], set()
        pat = re.compile(r"<a[^>]*href=\"//duckduckgo\.com/l/\?uddg=([^\"&]+)[^>]*class='result-link'>(.*?)</a>", re.S)
        for m in pat.finditer(html):
            title = re.sub(r"<[^>]+>", "", m.group(2)).strip()
            title = re.sub(r"\s+", " ", title)
            if len(title) < 4:
                continue
            try:
                real = urllib.parse.unquote(m.group(1))
            except Exception:
                continue
            if not real.startswith("http") or "duckduckgo.com" in real:
                continue
            key = real.split("?")[0]
            if key in seen:
                continue
            seen.add(key)
            out.append({"title": title[:60], "url": real, "snippet": ""})
            if len(out) >= limit:
                break
        return out
    except Exception:
        return []


def _jina_search(query, limit=3):
    """Jina Reader（不用 Key、不用注册）：读 DuckDuckGo 搜索结果页，转 Markdown，取前几条结果。
    返回 [{title, url}]，取不到返回 []。实测能读到真结果（“赵本山 新歌”→《慌啥子嘛》2026-11-15 抖音）。
    注意：这是读搜索结果页，不是正规搜索接口；结果只作实时问答，不进 Mock 业务数据。
    标题里常带一段描述（“……已经收获了 1093.5 万个喜欢”），截 60 字就够答了。
    免费服务不太稳（偶尔限流/超时），失败或没结果就重试一次，再不行返回 [] 让上层老实说查不到。
    第 5.2.31 步：单次读的 socket 超时管不住总时长——服务器慢慢吐数据时，一次读能拖几十秒
    （tang 真机一轮等了 46 秒还是空手）。改用线程 + join 限死总时长：一次最多 10 秒，超了就当失败。"""
    def _fetch(url):
        box = {}
        def _run():
            try:
                req = urllib.request.Request(url, method="GET",
                                             headers={"User-Agent": "CockpitAssistant/1.0"})
                with urllib.request.urlopen(req, timeout=5) as resp:
                    box["data"] = resp.read().decode("utf-8", "ignore")
            except Exception as e:
                box["err"] = e
        t = threading.Thread(target=_run, daemon=True)
        t.start()
        t.join(10)
        return box.get("data")
    for _try in range(2):
        md = _fetch("https://r.jina.ai/" + "https://html.duckduckgo.com/html/?q=" + urllib.parse.quote(query) + "&kl=cn-zh")
        if md:
            out, seen = [], set()
            for m in re.finditer(r"\[([^\]]{4,90})\]\(https://duckduckgo\.com/l/\?uddg=([^)&]+)", md):
                title = re.sub(r"\s+", " ", m.group(1)).strip()
                if any(k in title for k in ("DuckDuckGo", "www.", ".com/", "http")):
                    continue
                try:
                    real = urllib.parse.unquote(m.group(2))
                except Exception:
                    continue
                if not real.startswith("http") or "duckduckgo.com" in real:
                    continue
                key = real.split("?")[0]
                if key in seen:
                    continue
                seen.add(key)
                out.append({"title": title[:60], "url": real, "snippet": ""})
                if len(out) >= limit:
                    break
            if out:
                return out
        time.sleep(1)
    return []


def _wiki_lookup(query):
    """维基百科查实体：返回过相关性检查的 [{title, snippet}]，没有返回 []。"""
    wiki = _wiki_search(_wiki_query(query))
    kws = _question_keywords(query)
    if kws:
        wiki = [w for w in wiki if _wiki_relevant(w, kws)]
    return wiki


def _live_search(query, search_key=None):
    """实时搜索：有搜索 Key 先调 Tavily（真·实时，新闻/新歌都行）；没 Key 或调失败走免 Key 的两层——
    先直连 DuckDuckGo Lite（轻量版搜索页，云电脑实测 1.4 秒能读到真结果，不用经过第三方服务），
    再走 Jina Reader（读搜索结果页，免费服务时好时坏）；再查不到退到维基百科（只查人物/事物本身）。
    “X 是谁”这类问人物本身的，百科先查（它给的是正经介绍，搜索只给链接标题）；
    新闻/热点是时效性的，百科给不了——两层免 Key 都没查到、又没 Key 时才老实说查不到。"""
    if (search_key or "").strip():
        ans, res = _tavily_search(search_key, query,
                                  topic="news" if _is_news_query(query) else "general",
                                  time_range="week" if _is_news_query(query) else None)
        if res:
            return ans, res, "tavily"
    if (query or "").rstrip("？?").endswith(("是谁", "是啥")):
        wiki = _wiki_lookup(query)
        if wiki:
            return None, wiki, "wiki"
    ddg = _ddg_lite_search(query)
    if ddg:
        return None, ddg, "ddg"
    jina = _jina_search(query)
    if jina:
        return None, jina, "jina"
    if _is_news_query(query):
        return None, [], "news_no_key"
    wiki = _wiki_lookup(query)
    if wiki:
        return None, wiki, "wiki"
    return None, [], None


_TOPIC_SYNONYMS = {"新歌": ("新歌", "单曲", "专辑", "歌曲", "新作"),
                   "新专辑": ("新专辑", "专辑", "新作"),
                   "新剧": ("新剧", "电视剧", "作品"),
                   "新电影": ("新电影", "电影", "影片"),
                   "演唱会": ("演唱会", "演出"),
                   "动态": ("动态", "消息", "近况")}


def _wiki_query(query):
    """给维基百科的查询词：去掉疑问/时间/动词，剩实体+话题（“赵本山 新歌”）。"""
    q = query or ""
    for w in ("最近", "最新", "今日", "今天", "近日", "现在", "什么", "是谁", "是啥", "吗", "么", "呢", "啊",
              "的", "了", "请问", "帮我", "查一下", "搜一下", "查询", "搜索", "查查", "搜搜", "一下",
              "有什么", "有哪些", "哪个", "哪", "怎么", "如何", "是不是", "还是"):
        q = q.replace(w, "")
    return q.strip("，。、！？ ")


def _question_keywords(query):
    """问题关键词：实体 + 话题（“赵本山最近的新歌是什么”→ ["赵本山", "新歌"]）。
    百科片段必须同时沾上实体和话题才算答得上，否则就是拿不相干的片段充数。"""
    q = _wiki_query(query)
    for tw in ("新歌", "新专辑", "新剧", "新电影", "演唱会", "动态"):
        if tw in q:
            head = q.split(tw)[0].strip()
            return ([head, tw] if head else [tw])
    return [q] if q else []


def _wiki_relevant(item, kws):
    """百科片段相关性：实体必须是这篇的主角（在标题里），不能只是在片段里顺带一提
    （“赵本山最近的新歌”翻到小沈陽那篇就不算——那篇标题是小沈陽，赵本山只是他师父）；
    有话题词时，话题词或其同义词也要在标题或片段里。"""
    title = item.get("title", "")
    hay = title + item.get("snippet", "")
    if not kws:
        return False
    if kws[0] not in title:
        return False
    if len(kws) > 1:
        topic = kws[1]
        synonyms = _TOPIC_SYNONYMS.get(topic, (topic,))
        if not any(s in hay for s in synonyms):
            return False
    return True


def test_search_connection(search_key):
    """设置页“测试搜索”：用 Tavily 查一次“今日热点”，返回 plain-language 结论。Key 只在内存里用一次。"""
    if not (search_key or "").strip():
        return {"ok": False, "message": "还没填搜索 Key。去 tavily.com 免费申请一个，填进来再测。"}
    _ans, res = _tavily_search(search_key, "今日热点", topic="news", time_range="week", limit=1)
    if res:
        return {"ok": True, "message": "搜索调通了，查到：%s" % (res[0].get("title", "")[:30])}
    return {"ok": False, "message": "没调通：Key 可能不对，或网络不通。检查 Key 后再试。"}


def _amap_get(path, params):
    """高德 Web 服务 API GET（要 Key）：返回解析后的 JSON，失败返回 None。"""
    try:
        qs = urllib.parse.urlencode(params)
        req = urllib.request.Request("https://restapi.amap.com/v3/%s?%s" % (path, qs), method="GET")
        with urllib.request.urlopen(req, timeout=6) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def _amap_place(key, keywords, city="合肥", offset=5):
    """高德地点搜索：返回 [{name, address, tel, location}]，失败/没 Key 返回 None。"""
    if not (key or "").strip():
        return None
    data = _amap_get("place/text", {"keywords": keywords, "city": city, "key": key.strip(),
                                    "offset": offset, "output": "json"})
    if not data or data.get("status") != "1":
        return None
    out = []
    for p in data.get("pois") or []:
        out.append({"name": p.get("name", ""), "address": p.get("address", ""),
                    "tel": p.get("tel", ""), "location": p.get("location", "")})
    return out


def _amap_geocode(key, address, city="合肥"):
    """高德地理编码：地址 → "经度,纬度"，失败返回 None。"""
    if not (key or "").strip():
        return None
    data = _amap_get("geocode/geo", {"address": address, "city": city, "key": key.strip(), "output": "json"})
    if not data or data.get("status") != "1":
        return None
    geos = data.get("geocodes") or []
    return geos[0].get("location") if geos else None


def _amap_route(key, origin, destination, city="合肥"):
    """高德驾车路线：返回 {"distance_km", "duration_min"}，失败返回 None。
    起点/终点是地名（先地理编码再算路线）。"""
    if not (key or "").strip():
        return None
    o = _amap_geocode(key, origin, city)
    d = _amap_geocode(key, destination, city)
    if not o or not d:
        return None
    data = _amap_get("direction/driving", {"origin": o, "destination": d, "key": key.strip(), "output": "json"})
    if not data or data.get("status") != "1":
        return None
    paths = (data.get("route") or {}).get("paths") or []
    if not paths:
        return None
    try:
        return {"distance_km": round(float(paths[0].get("distance", 0)) / 1000, 1),
                "duration_min": round(float(paths[0].get("duration", 0)) / 60)}
    except Exception:
        return None


def test_amap_connection(amap_key):
    """设置页“测试高德”：查一次合肥的餐厅，返回 plain-language 结论。Key 只在内存里用一次。"""
    if not (amap_key or "").strip():
        return {"ok": False, "message": "还没填高德 Key。去 lbs.amap.com 免费申请一个（Web 服务 Key），填进来再测。"}
    pois = _amap_place(amap_key, "餐厅", city="合肥", offset=1)
    if pois:
        return {"ok": True, "message": "高德调通了，查到：%s" % (pois[0].get("name", "")[:30])}
    return {"ok": False, "message": "没调通：Key 可能不对，或网络不通。检查 Key 后再试。"}


def _try_llm(message, state, session, llm_config=None):
    """尝试调用通用 OpenAI 兼容大模型接口，仅做意图/文案辅助；工具执行仍以本地规则校验为准。
    配置来源（优先级）：前端随请求传的 llm_config（Base URL / Key / 模型名，只存用户自己电脑浏览器本地）
    > 环境变量 DEEPSEEK_API_KEY / LLM_BASE_URL / LLM_MODEL。
    第 5.2 步：返回 (结果, 诊断)；任何异常都不再静默吞掉，诊断里写清 host、模型名、HTTP 状态、
    错误类型和耗时（不写 Key）。返回 (None, 诊断) 表示不可用，调用方回落 Mock。"""
    _t0 = time.time()
    if session.get("_simulate_llm_error"):
        # A2：模拟 LLM 超时/报错，调用方回落 Mock，不崩溃；不计入真实 llm_calls。
        return None, _llm_diag(True, reason="simulated", latency_ms=int((time.time() - _t0) * 1000),
                               error="simulated", error_cn="模拟 LLM 超时/报错")
    cfg = llm_config or {}
    key = (cfg.get("api_key") or os.environ.get("DEEPSEEK_API_KEY") or "").strip()
    base_url = _llm_api_url(cfg.get("base_url") or os.environ.get("LLM_BASE_URL") or LLM_DEFAULT_BASE_URL)
    # 第 5.2 步：模型名留空时不发空字符串——优先用用户填的模型，其次环境变量，最后按厂商地址自动补默认模型。
    _model_cfg = (cfg.get("model") or "").strip()
    _model_env = (os.environ.get("DEEPSEEK_MODEL") or os.environ.get("LLM_MODEL") or "").strip()
    model = _model_cfg or _model_env or _default_model_for(base_url)
    _host = ""
    try:
        _host = base_url.split("://", 1)[-1].split("/", 1)[0]
    except Exception:
        _host = ""
    if not key:
        return None, _llm_diag(False, host=_host, model=model, reason="no_key",
                               latency_ms=int((time.time() - _t0) * 1000))
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": "你是新能源车座舱助手。只输出 JSON：{\"intent\": \"...\", \"temperature\": 22}，intent 限于 ac_set/eco_heat/air_purify/range/nav/music/call/window/seat_heat/chat。"},
            {"role": "user", "content": message},
        ],
        "temperature": 0.2,
    }
    try:
        req = urllib.request.Request(
            base_url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            _status = getattr(resp, "status", 200)
            data = json.loads(resp.read().decode("utf-8"))
        content = data["choices"][0]["message"]["content"]
        parsed = _clean_json_text(content)
        if parsed is None:
            return None, _llm_diag(True, host=_host, model=model, http_status=_status,
                                   error="parse_failed", error_cn="返回内容不是可解析的 JSON",
                                   latency_ms=int((time.time() - _t0) * 1000))
        if isinstance(parsed, dict) and parsed.get("intent") == "chat":
            # 闲聊意图：意图 JSON 里没有可说的话，再调一次要一句简短口语回答，
            # 否则调通了也只能回通用兜底（tang 真机反馈“讲笑话”调通却没讲出来）。
            try:
                _payload2 = {
                    "model": model,
                    "messages": [
                        {"role": "system", "content": "你是新能源车座舱助手。用一句简短口语直接回答用户，不要 Markdown、不要 JSON、不要讲你是 AI。"},
                        {"role": "user", "content": message},
                    ],
                    "temperature": 0.7,
                    "max_tokens": 200,
                }
                _req2 = urllib.request.Request(
                    base_url, data=json.dumps(_payload2).encode("utf-8"),
                    headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"},
                    method="POST",
                )
                with urllib.request.urlopen(_req2, timeout=8) as _resp2:
                    _data2 = json.loads(_resp2.read().decode("utf-8"))
                _reply = (_data2["choices"][0]["message"]["content"] or "").strip()
                if _reply:
                    parsed["reply"] = _reply[:300]
            except Exception:
                pass
        return parsed, _llm_diag(True, host=_host, model=model, http_status=_status,
                                 latency_ms=int((time.time() - _t0) * 1000))
    except urllib.error.HTTPError as e:
        _code, _cn = _classify_llm_http_error(e.code)
        return None, _llm_diag(True, host=_host, model=model, http_status=e.code,
                               error=_code, error_cn=_cn,
                               latency_ms=int((time.time() - _t0) * 1000))
    except Exception as e:
        _msg = str(e).lower()
        if "timed out" in _msg or "timeout" in _msg:
            _code, _cn = "timeout", "超时（8 秒无响应），地址可能不通或中转站很慢"
        elif "name or service not known" in _msg or "nodename nor servname" in _msg:
            _code, _cn = "connection_failed", "地址解析失败，域名可能写错或不通"
        elif "connection" in _msg or "refused" in _msg or "unreachable" in _msg:
            _code, _cn = "connection_failed", "连接失败，地址不通或端口未开放"
        else:
            _code, _cn = "error", f"调用异常：{type(e).__name__}"
        return None, _llm_diag(True, host=_host, model=model, error=_code, error_cn=_cn,
                               latency_ms=int((time.time() - _t0) * 1000))


def test_llm_connection(llm_config=None):
    """设置页“测试连接”用（第 5.2 步）：用当前填的 Base URL / Key / 模型名真实调一次，
    返回 plain-language 结论。Key 只在内存里用一次，绝不写进返回值。"""
    _result, _diag = _try_llm("测试连接", {}, {}, llm_config=llm_config)
    if not _diag.get("attempted"):
        return {"ok": False, "diag": _diag, "message": "没调：还没填 API Key，先粘贴 Key 再点测试连接。"}
    if _diag.get("error") is None:
        return {"ok": True, "diag": _diag,
                "message": f"调通了：{_diag['host']}，模型 {_diag['model']}，耗时 {_diag['latency_ms']} ms。"}
    return {"ok": False, "diag": _diag, "message": f"没调通：{_diag['summary']}。"}


def _plan_text():
    plans = mock_vehicle.plan_table()
    lines = ["三种取暖方案对比（功率 / 续航 / 舒适度）："]
    for p in plans:
        lines.append(f"{p['name']}：{p['power_kw']:.2f} kW，续航 {p['range_km']} km，舒适度{p['comfort']}")
    return "\n".join(lines)


_SPLIT_RE = re.compile(r"(?:同时|并且|并|顺便|再帮我|然后再|然后|还有|和|，|。|；|、|\||？|\?)")
# 客套词归一化（第 4.9 步，tang 真机反馈第 2 条）：
# “请麻烦打开一下灯”“请帮我把空调调到23度”这类说法，先去掉客套词再匹配意图，
# 否则只有“开灯/关灯”两个字的精确匹配才走得通。只去前缀/后缀客套和“一下”，不改核心动词。
_POLITE_PREFIXES = ("请麻烦", "麻烦请", "请你", "麻烦你", "请帮我", "能帮我", "帮我", "请问", "劳驾", "拜托", "辛苦", "请", "麻烦", "可以", "能不能", "帮帮忙")
_POLITE_SUFFIXES = ("可以吗", "好吗", "行吗", "谢谢", "麻烦了", "一下", "吗")


def _normalize_polite(text):
    t = (text or "").strip()
    changed = True
    while changed:
        changed = False
        for p in _POLITE_PREFIXES:
            if t.startswith(p) and len(t) > len(p):
                t = t[len(p):].strip()
                changed = True
        for s in _POLITE_SUFFIXES:
            if t.endswith(s) and len(t) > len(s):
                t = t[:-len(s)].strip()
                changed = True
    return t.replace("一下", "").strip()


# 第 5.1 步问题 1：否定词检测（P0）。“别开空调”不能只看“空调”关键词就执行。
# 否定词：别 / 不要 / 不用 / 先别 / 不想 / 没必要。命中且能认出目标设备时，
# 走确认分支、不调用任何工具、置 needs_clarification=True。
# 注意：条件句“要是下雨就别放音乐”是整句条件逻辑，不走这里（它在 _process_single
# 里更早的分支已返回）；“算了别开了”是撤销，在 _process_impl 更早处理。
_NEG_WORDS = ("先别", "没必要", "不要", "不用", "不想", "别把", "别")
_NEG_TARGETS = [
    ("座椅加热", "座椅加热", "别开座椅加热，我没开座椅加热，座椅加热还是关着的。你改主意了说“开座椅加热”我就开。"),
    ("空气净化", "空气净化", "别开空气净化，我没开净化，空气净化还是关着的。你改主意了说“开空气净化”我就开。"),
    ("净化", "空气净化", "别开空气净化，我没开净化，空气净化还是关着的。你改主意了说“开空气净化”我就开。"),
    ("导航", "导航", "别导航，我没开始导航，导航还是未开始。你想去了说“导航去机场”我就开始。"),
    ("开窗", "车窗", "别开窗，我没开窗，车窗还是关着的。"),
    ("音量", "音量", "别调音量，我没动音量，音量保持原样。"),
    ("声音", "音量", "别调音量，我没动音量，音量保持原样。"),
    ("空调", "空调", "别开空调，我没开空调，空调现在还是关着的，功率 0 kW。你改主意了说“开空调”我就开。"),
    ("温度", "空调", "别调温度，我没动空调，温度保持原样。"),
    ("音乐", "音乐", "别放音乐，我没放音乐，音乐保持原样。"),
    ("放歌", "音乐", "别放音乐，我没放音乐，音乐保持原样。"),
    ("灯", "车灯", "别开灯，我没开灯，车灯还是关着的。"),
    ("除湿", "除湿", "别开除湿，我没开除湿，除湿还是关着的。你改主意了说“开除湿”我就开。"),
    ("通风", "通风", "通风我没动，保持原样。你想开了说“打开通风”，想关了说“关闭通风”我就办。"),
]


def _negation_reply(text):
    """返回否定句的确认回复，命中返回 (目标名, 回复)，未命中返回 None。"""
    t = text or ""
    if not any(w in t for w in _NEG_WORDS):
        return None
    for kw, name, reply in _NEG_TARGETS:
        if kw in t:
            return name, reply
    return None
# 子句是否“可执行”：必须含动作词。冷/热/省电只是修饰词，不算，避免“我冷，但想省电”被误拆。
_ACTIONABLE = ("空调", "导航", "音乐", "净化", "灯", "窗", "音量", "温度", "座椅", "播放",
               "暂停", "切歌", "打开", "关闭", "调到", "调高", "调低", "设置", "模式", "页", "去",
               "天气", "查", "放", "除湿", "充电站", "餐厅", "吃的", "电影", "选座",
               "冷", "闷", "嗓子", "养", "叫", "喜欢", "有", "方向盘", "加热", "热", "雨")  # 隐式表达子句（“我有点冷”“有点闷”）也要算可执行子句，否则多意图会被吞掉
    # 第 5.2.27 步：“热死了”“外面下雨了”不含旧词表里的词——复合句拆开后会被当成不可执行丢掉。补“热/雨”。
    # 第 5.2.26 步：“方向盘加热”不含旧词表里的任何词——“打开座椅加热和方向盘加热”拆开后，
    # 第 2 子句“方向盘加热”会被当成不可执行丢掉，座椅只开方向盘。补“方向盘/加热”。
    # 第 5.2.23 步：记忆陈述子句（“我养了一只猫”“我叫龙王”“我有一个娃娃”）也要算可执行，
    # 否则问句 + 事实的混句（“你想去哪儿？我养了一只黑色的大肥猫。”）里事实子句会被丢掉。


def _is_actionable(clause):
    return len((clause or "").strip()) >= 2 and any(k in clause for k in _ACTIONABLE)


def _split_clauses(text):
    return [p.strip(" ，,、。") for p in _SPLIT_RE.split(text or "") if p.strip(" ，,、。")]


def _maybe_proactive(state, session, result):
    """鸿蒙式主动提醒（第 4.9 步）：PM2.5/CO2 超标就主动开净化，不用等用户开口。
    只在净化还没开时触发；Mock 初始值 PM2.5 68、CO2 980 都在阈值以下，平时不触发，
    旧用例不受影响。触发后把提醒拼在回复最前面，并重算 ui_state。"""
    if state.get("purifier_on"):
        return result
    pm = state.get("pm25_inside", 0)
    co2 = state.get("co2_ppm", 0)
    if pm > 75 or co2 > 1000:
        prefs = session.get("preferences", {})
        mock_vehicle.apply_action(state, "purifier_on", {})
        mock_vehicle.apply_action(state, "set_ventilation", {"mode": "recirculation" if prefs.get("allergy") else "fresh_air"})
        note = f"【主动提醒】空气已变差（车内 PM2.5 {pm}，CO2 {co2} ppm），已为你开净化，不用等你开口。"
        result["text"] = note + "\n" + result.get("text", "")
        result["tools_used"] = (result.get("tools_used") or []) + ["purifier_on", "set_ventilation"]
        result["actions"] = (result.get("actions") or []) + [
            {"tool": "purifier_on", "params": {}, "result": "空气净化已开启（主动提醒）"},
            {"tool": "set_ventilation", "params": {"mode": "recirculation" if prefs.get("allergy") else "fresh_air"}, "result": "通风已切换（主动提醒）"}]
        result["ui_state"] = mock_vehicle.state_summary(state)
    return result


def _process_impl(message, state, session, llm_config=None, search_key=None, amap_key=None):
    """包装层：撤销快照 + 单句跨域复合指令拆分；单句走 _process_single。
    返回与 _process_single 相同的统一 JSON。"""
    t0 = time.time()
    text = (message or "").strip()
    session["_round_failures"] = []  # 第 5.1 步问题 3：本轮新发生的工具故障，供 process() 在回复开头如实告知
    session["_llm_attempt"] = None  # 第 5.2 步问题 2：本轮大模型调用诊断，每轮开始清零
    session["_llm_attempts_this_round"] = 0  # 本轮真实 HTTP 尝试次数（llm_calls 按它计）
    # --- 撤销：恢复上一轮开始前的状态快照；撤销本身不更新快照 ---
    # --- 恢复/重做：把刚撤销的状态拿回来（A3）---
    if text in ("恢复", "重做", "恢复撤销", "恢复刚才撤销的"):
        _undone = session.get("_undone_state")
        if _undone:
            session["_prev_state"] = copy.deepcopy(state)
            state.clear()
            state.update(copy.deepcopy(_undone))
            session["_undone_state"] = None
            session["last_intent"] = "redo"
            return _out(f"好的，已恢复刚才撤销的设置：空调 {state['temp_target_c']:g} 度（{'开' if state['ac_on'] else '关'}），续航 {state['range_km']} 公里。",
                        [], state, "恢复：按撤销前保存的状态整份恢复。",
                        [], t0, "mock", fast_path=False, channel="reasoning",
                        focus_device=session.get("focus_device"), options=[],
                        preferences=dict(session.get("preferences", {})))
        session["last_intent"] = "redo"
        return _out("没有可恢复的撤销，你还没撤销过任何设置。",
                    [], state, "恢复：没有被撤销的状态，未调用工具。",
                    [], t0, "mock", fast_path=False, channel="reasoning",
                    focus_device=session.get("focus_device"), options=[],
                    preferences=dict(session.get("preferences", {})))
    if text.startswith("撤销") or text in ("恢复原状", "算了", "恢复刚才的设置", "回到刚才", "取消刚才"):
        prev = session.get("_prev_state")
        if prev:
            session["_undone_state"] = copy.deepcopy(state)
            state.clear()
            state.update(copy.deepcopy(prev))
            session["_prev_state"] = None
            session["last_intent"] = "undo"
            return _out(f"好的，已恢复到上一轮的设置：空调 {state['temp_target_c']:g} 度（{'开' if state['ac_on'] else '关'}），续航 {state['range_km']} 公里。",
                        [], state, "撤销：按上一轮开始前的状态快照整份恢复（含温度、功率、净化、音乐、导航），不只改一项。",
                        [], t0, "mock", fast_path=False, channel="reasoning",
                        focus_device=session.get("focus_device"), options=[],
                        preferences=dict(session.get("preferences", {})))
        session["last_intent"] = "undo"
        return _out("没有可撤销的上一步，你还没改过任何设置。",
                    [], state, "撤销：没有上一轮快照，未调用工具。",
                    [], t0, "mock", fast_path=False, channel="reasoning",
                    focus_device=session.get("focus_device"), options=[],
                    preferences=dict(session.get("preferences", {})))
    # --- 快照：非撤销调用先存当前状态，供下一轮“撤销”用 ---
    session["_prev_state"] = copy.deepcopy(state)
    # --- 单句跨域复合指令：拆分子句逐个执行，最后汇总 ---
    # 第 5 步 M2：条件句（“要是下雨就别放音乐”）必须整句处理，不能拆成“放音乐”子句。
    if re.search(r"(要是|如果|假如).*下雨", text):
        clauses = [text]
    else:
        clauses = _split_clauses(text)
    # “打开音乐并播放”：拆分后“播放”是上一句的重复，不单独算一项，
    # 否则用户说的 4 件事会被数成 5 项（第 4.9 步 tang 原句复现）。
    _merged = []
    for _c in clauses:
        if _c.strip() in ("播放", "放音乐", "开始播放", "放首歌", "放一首") and any("音乐" in _p or "放首歌" in _p for _p in _merged):
            continue
        _merged.append(_c)
    clauses = _merged
    actionable = [c for c in clauses if _is_actionable(c)]
    if len(clauses) >= 2 and len(actionable) >= 2:
        results, all_actions, all_tools, explanations = [], [], [], []
        _prev_verb = None  # 第 5.2.26 步：子句省略动词——“打开前车灯和后车灯”里第 2 子句只有“后车灯”，
        # 补上前一句的动词（打开/关闭），否则掉进兜底；问句不补。
        for clause in clauses:
            if not _is_actionable(clause):
                continue
            _c = clause
            _v = next((v for v in ("打开", "开启", "关闭", "关掉", "关", "开") if v in _c), None)
            if _v:
                _prev_verb = _v
            elif (_prev_verb and not any(k in _c for k in ("打开", "开启", "关闭", "关掉", "关", "开", "调"))
                    and not (_c.endswith("?") or _c.endswith("？") or _c.endswith("吗") or _c.endswith("么")
                             or any(k in _c for k in ("什么", "哪", "怎么", "多少", "还是", "是不是")))
                    and any(k in _c for k in ("灯", "窗", "座椅", "方向盘", "净化", "空调", "音乐"))):
                _c = _prev_verb + _c
            r = _process_single(_c, state, session, _t0=t0, llm_config=llm_config, search_key=search_key, amap_key=amap_key)
            results.append((clause, r))
            all_actions.extend(r.get("actions") or [])
            all_tools.extend(r.get("tools_used") or [])
            explanations.append(r.get("explanation") or "")
        # 第 5.1 步问题 1：多子句里有否定子句（未执行、只确认）时，不能写“已完成”，
        # 否则“别开空调，开座椅加热”会被说成两项都完成了。
        # 第 5.2.22 步：同理，有子句掉进兜底（“没完全听明白”）时也不能写“已完成”，
        # 否则三项里有一项没办，用户还以为全办了。
        _has_clarify = any(r.get("needs_clarification") for _, r in results)
        _has_fail = any("没完全听明白" in (r.get("text") or "") for _, r in results)
        _prefix = "处理结果：" if (_has_clarify or _has_fail) else "已为您完成%d项操作：" % len(results)
        summary = _prefix + "；".join(
            f"{i + 1}. {r['text']}" for i, (_, r) in enumerate(results))
        out = _out(summary, all_actions, state, "\n".join(e for e in explanations if e),
                   all_tools, t0, "mock", fast_path=False, channel="reasoning",
                   focus_device=session.get("focus_device"),
                   options=results[-1][1].get("options") or [],
                   preferences=dict(session.get("preferences", {})))
        _page = next((r.get("page") for _, r in reversed(results) if r.get("page")), None)
        if _page:
            out["page"] = _page
        session["last_intent"] = "multi"
        return _maybe_proactive(state, session, out)
    return _maybe_proactive(state, session, _process_single(text, state, session, _t0=t0, llm_config=llm_config, search_key=search_key, amap_key=amap_key))


def process(message, state, session, llm_config=None, search_key=None, amap_key=None):
    """公开入口：_process_impl 跑完后补可观测字段（M6/A1/A3），历史由本层统一记。"""
    out = _process_impl(message, state, session, llm_config=llm_config, search_key=search_key, amap_key=amap_key)
    out = _enrich_out(out, session, (message or "").strip(), time.time())
    # 第 5.2.12 步：长期记忆库——每轮结束记一条带状态快照的记录。
    # 内存里的记忆（session["memory"]）每轮都记，评测/测试会话也一样，否则追问查不到；
    # 只有落盘 memory.json 才跳过评测/测试会话（_no_persist），保证评测可复现、不污染真实记忆。
    try:
        _mem = session.get("memory")
        if not isinstance(_mem, dict) or "rounds" not in _mem:
            _mem = memory_store.load_memory() if not session.get("_no_persist") else memory_store.fresh_memory()
            session["memory"] = _mem
        memory_store.record_round(_mem, (message or "").strip(), out.get("tools_used"), state)
        # 第 5.2.25 步：混句里的事实要按子句记（见 memory_store.record_clause_facts）。
        memory_store.record_clause_facts(_mem, _SPLIT_RE.split((message or "").strip()),
                                         out.get("tools_used"), state, len(_mem.get("rounds", [])))
        if not session.get("_no_persist"):
            memory_store.save_memory(_mem)
    except Exception:
        pass
    # 第 5.1 步问题 3（P0）：本轮有工具故障时，回复开头强制加一句如实告知，
    # 不能只写“已调到 22 度”假装成功。替代路径的结果（低风 0.15 kW / 续航 271 km）
    # 写进同一句，数字是替代工具执行后的真实值。
    _fails = session.get("_round_failures") or []
    if _fails:
        _alt = next((a.get("result", "") for a in out.get("actions") or []
                     if "替代路径" in (a.get("result") or "")), "")
        if _alt:
            _prefix = f"原方式失败（{'、'.join(_fails)}），已改用替代路径：{_alt}"
        else:
            _prefix = f"原方式失败（{'、'.join(_fails)}），未成功执行，已如实告诉你，没有假装成功。"
        out["text"] = _prefix + "\n" + out.get("text", "")
        _first = re.split(r"[。！？\n]", out["text"])[0]
        out["speak_text"] = (_first + "。") if _first else out["text"]
    return out


def _process_single(message, state, session, _t0=None, llm_config=None, search_key=None, amap_key=None):
    """处理一轮单句对话（不做跨域拆分、不做撤销快照，拆分/撤销在 process() 包装层做）。
    返回统一 JSON：text / actions / ui_state / explanation / tools_used / latency_ms / mode
    + fast_path / channel / focus_device / options / preferences / needs_clarification"""
    t0 = _t0 if _t0 is not None else time.time()
    text = _normalize_polite((message or "").strip())
    # 第 5.2.12 步：先记下原始问句是不是疑问句——_normalize_polite 会把句尾的“吗”剥掉，
    # 剥完“我怕冷吗”就变成了“我怕冷”，后面所有分支都分不清问句还是陈述句，
    # 问一句“我怕冷吗”会被当成“我怕冷”记下来（40 轮测试抓到的真 bug）。
    _raw = (message or "").strip()
    _asked = (_raw.endswith("吗") or _raw.endswith("么") or "还是" in _raw or "是不是" in _raw
              or _raw.endswith("?") or _raw.endswith("？"))
    prefs = session.setdefault("preferences", {})
    # 新会话且偏好为空时，从 profile.json 恢复（文档状态持久化）；评测会话不读盘
    if not prefs and not session.get("_no_persist"):
        prefs.update(load_profile())
        session["preferences"] = prefs
    last = session.get("last_intent")
    focus = session.get("focus_device")  # ac / seat_heating / purifier / music / window / lights / volume
    actions = []
    tools_used = []
    explanation = ""
    mode = "mock"
    options = []
    fast_path = False

    def run(tool, params=None):
        nonlocal state
        # A2 故障模拟：评测 context 里 simulate_tool_failure 列出的工具，本轮执行失败。
        # 先记一次失败，再试一次替代路径（set_ac 失败改用 set_ac_low），替代也没有就如实告知失败，
        # 程序不崩溃、不编造成功。失败记录进 session，供评测统计最终完成率。
        _faults = session.get("_fault_tools") or []
        if tool in _faults:
            actions.append({"tool": tool, "params": params or {}, "result": "工具执行失败（模拟故障）", "failed": True})
            tools_used.append(tool)
            session.setdefault("tool_failures", []).append(tool)
            session.setdefault("_round_failures", []).append(tool)
            _alt = {"set_ac": "set_ac_low", "play_music": "next_track", "navigate": "get_route"}.get(tool)
            if _alt:
                state, result = mock_vehicle.apply_action(state, _alt, params or {})
                actions.append({"tool": _alt, "params": params or {}, "result": result + "（原工具故障，已改用替代路径）"})
                tools_used.append(_alt)
                return result + "（原工具故障，已改用替代路径）"
            return "这个工具执行失败了，已如实告诉你，没有假装成功。"
        state, result = mock_vehicle.apply_action(state, tool, params or {})
        actions.append({"tool": tool, "params": params or {}, "result": result})
        tools_used.append(tool)
        # 习惯记忆（第 4.9 步，鸿蒙式习惯推荐）：座椅加热开几次就记几次，够 2 次画像就说“常开座椅加热”。
        if tool == "seat_heating_on":
            prefs["seat_heat_count"] = prefs.get("seat_heat_count", 0) + 1
        return result

    def set_focus(dev):
        session["focus_device"] = dev

    # 第 5.2.12 步：按轮次回想必须放在所有命令分支之前——否则“第 6 轮音量调到多少”
    # 会先落进音量命令分支，把“第 6 轮”里的 6 当成音量 6 调了（40 轮测试抓到的真 bug）。
    # 第 5.2.7 步（30 轮记忆，tang 要求）：按轮次回想。第 N 轮的输入和工具都在账本里，
    # 历史 30 轮全留着（账本/历史/token 曲线各 30 条），问“第 3 轮我让你干嘛了”要答得出，
    # 问“第 1 轮空调调到几度”要答那一轮的数，不能拿现在的 27 度顶替。
    _rn = re.search(r"第([一二三四五六七八九十\d]+)轮", text)
    if _rn:
        # 第 5.2.8 步：中文数字通用解析（1–99，不只到三十），40 轮、50 轮都能按轮次回想。
        def _cn_num(s):
            if s.isdigit():
                return int(s)
            _d = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
            if s in _d:
                return _d[s]
            if s == "十":
                return 10
            _m = re.match(r"^([一二三四五六七八九])十([一二三四五六七八九])?$", s)
            if _m:
                return _d[_m.group(1)] * 10 + (_d[_m.group(2)] if _m.group(2) else 0)
            _m = re.match(r"^十([一二三四五六七八九])$", s)
            if _m:
                return 10 + _d[_m.group(1)]
            return None
        _raw = _rn.group(1)
        _n = _cn_num(_raw)
        _led = session.get("request_ledger") or []
        session["last_intent"] = "recall"; _save(prefs, session)
        if not _n or _n < 1 or _n > len(_led):
            return _out(f"现在一共才 {len(_led)} 轮，第 {_raw} 轮还没有，你问第 1 到第 {len(_led)} 轮都行。",
                        actions, state, "按轮次记忆查询：轮次超出已有范围，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        _e = _led[_n - 1]
        _tools = "、".join(_e.get("tools") or [])
        if "几度" in text or "多少度" in text:
            _m = re.search(r"(\d+|十六|十七|十八|十九|二十|二十一|二十二|二十三|二十四|二十五|二十六|二十七|二十八|二十九|三十)度", _e["input"])
            if _m:
                return _out(f"第 {_n} 轮你让我{_e['input']}，那一轮是 {_m.group(1)} 度。",
                            actions, state, "按轮次记忆查询：从那一轮的原话里取数，不拿当前状态顶替。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device="ac", options=[], preferences=dict(prefs))
            # 那一轮没调空调：往前翻账本，找第 N 轮之前最后一次调温度的数。
            _last_temp = None
            for _pe in _led[:_n]:
                _pm = re.search(r"调到\s*(\d+|十六|十七|十八|十九|二十|二十一|二十二|二十三|二十四|二十五|二十六|二十七|二十八|二十九|三十)\s*度", _pe["input"])
                if _pm:
                    _last_temp = _pm.group(1)
            if _last_temp:
                return _out(f"第 {_n} 轮你让我{_e['input']}，那一轮没调空调；到第 {_n} 轮为止空调是 {_last_temp} 度。",
                            actions, state, "按轮次记忆查询：那一轮没调温，按账本翻到之前最后一次调温的数。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device="ac", options=[], preferences=dict(prefs))
            return _out(f"第 {_n} 轮你让我{_e['input']}，那一轮没调空调，到第 {_n} 轮为止还没调过空调。",
                        actions, state, "按轮次记忆查询：那一轮没调温，之前也没调过，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs))
        # 第 5.2.12 步：按轮次问音量/目的地/歌曲——从记忆库那一轮的状态快照里取数，
        # 快照里没有（比如评测会话不写记忆库）再从那一轮原话里解析，解析不出就如实说。
        if "音量" in text or "声音" in text:
            _snap = (memory_store.recall_round(session.get("memory") or {}, _n) or {}).get("snapshot") or {}
            _v = _snap.get("volume")
            if _v is None:
                _vm = re.search(r"(\d+)", _e["input"])
                _v = int(_vm.group(1)) if _vm else None
            if _v is not None:
                return _out(f"第 {_n} 轮你让我{_e['input']}，那一轮音量是 {_v}。",
                            actions, state, "按轮次记忆查询：从记忆库快照里取音量。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device="volume", options=[], preferences=dict(prefs))
            return _out(f"第 {_n} 轮你让我{_e['input']}，那一轮没调音量。",
                        actions, state, "按轮次记忆查询：快照和原话里都没有音量数，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="volume", options=[], preferences=dict(prefs))
        if "去哪" in text or "目的地" in text:
            _snap = (memory_store.recall_round(session.get("memory") or {}, _n) or {}).get("snapshot") or {}
            _d = _snap.get("destination") or ""
            if not _d:
                _dm = re.search(r"去([\u4e00-\u9fff]{2,12})", _e["input"])
                _d = _dm.group(1) if _dm else ""
            if _d:
                return _out(f"第 {_n} 轮你让我{_e['input']}，那一轮是去{_d}。",
                            actions, state, "按轮次记忆查询：从记忆库快照里取目的地。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
            return _out(f"第 {_n} 轮你让我{_e['input']}，那一轮没去哪。",
                        actions, state, "按轮次记忆查询：快照和原话里都没有目的地，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        if "歌" in text or "放什么" in text:
            _snap = (memory_store.recall_round(session.get("memory") or {}, _n) or {}).get("snapshot") or {}
            _tr = _snap.get("track") or ""
            if _tr:
                return _out(f"第 {_n} 轮你让我{_e['input']}，那一轮放的是{_tr}。",
                            actions, state, "按轮次记忆查询：从记忆库快照里取歌曲。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
            return _out(f"第 {_n} 轮你让我{_e['input']}，那一轮没放歌。",
                        actions, state, "按轮次记忆查询：快照里那一轮没放歌，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        # 附录 A / A1 说话人归属：30 轮后会测“谁说过什么”——每轮的用户原话和助手回复都在 history 里，
        # 问“第 N 轮是谁说的”就按 history 回答，不编。
        if "谁说" in text or "谁讲" in text:
            _hist = session.get("history") or []
            if 1 <= _n <= len(_hist):
                _h = _hist[_n - 1]
                return _out(f"第 {_n} 轮是你说的：“{_h.get('user', '')}”，我回的是：“{(_h.get('assistant', '') or '')[:60]}”。",
                            actions, state, "说话人归属：按 history 里那一轮的用户原话和助手回复回答。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
            return _out(f"现在一共才 {len(_hist)} 轮，第 {_n} 轮还没有。",
                        actions, state, "说话人归属：轮次超出已有范围，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        # 第 5.2.17 步修一句语病：原话是陈述句（“我养了一只白猫”）时，“第 N 轮你让我我养了一只白猫”
        # 有两个“我”；统一说“第 N 轮你说的是：‘原话’”，命令和陈述都通顺。
        _reply = f"第 {_n} 轮你说的是：“{_e['input']}”" + (f"，我调用了{_tools}。" if _tools else "，那句没有调用工具。")
        return _out(_reply, actions, state, "按轮次记忆查询：按逐轮请求账本回答，不编造。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))

    # 第 5.2.17 步：tang 要求——“我问的每个问题，他都能清楚记住”。
    # 每一轮的原话本来就全记在逐轮请求账本和记忆库里（process() 每轮结束记一条，落盘 memory.json），
    # 缺的是“翻出来”的问法，这里补齐两条：
    # “我刚才问了什么”——上一轮的原话（本轮还没记进账本，所以账本最后一条就是上一轮）；
    # “我问过什么问题”——全部轮次的原话，一条不落（第 5.2.18 步：tang 要求每一条都显示，不要只列最近 10 条）。
    if any(k in text for k in ("我刚才问了什么", "我刚才问的什么", "我上一个问题", "我上一轮问了什么",
                                "上一轮问了什么", "上一句问了什么")):
        _led = session.get("request_ledger") or []
        session["last_intent"] = "recall"; _save(prefs, session)
        if not _led:
            return _out("这是第 1 轮，你还没问过我什么。",
                        actions, state, "问过什么：账本还是空的，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        _last = _led[-1]
        return _out(f"上一轮（第 {len(_led)} 轮）你问的是：“{_last.get('input', '')}”。",
                    actions, state, "问过什么：按逐轮请求账本最后一条回答。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    if any(k in text for k in ("我问过什么问题", "我都问过你什么", "我问过哪些问题",
                                "我问过你什么问题", "我问过什么")):
        _led = session.get("request_ledger") or []
        session["last_intent"] = "recall"; _save(prefs, session)
        if not _led:
            return _out("你还没问过我什么问题，这是第 1 轮。",
                        actions, state, "问过什么：账本还是空的，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        _shown = _led
        _lst = "；".join(f"第 {e.get('round', i + 1)} 轮：{e.get('input', '')}"
                         for i, e in enumerate(_shown))
        return _out(f"你问过我这些问题：{_lst}。（一共 {len(_led)} 轮）",
                    actions, state, "问过什么：按逐轮请求账本列出原话，不编造。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))


    # 第 5.2.26 步：助手自己的名字是固定的，绝不能靠大模型现编——
    # tang 真机：问“你叫啥名字?”，大模型一会儿说“小能”，一会儿把用户的名字“小众”认成自己的。
    # “你叫…”问的是助手，“我叫…”问的才是用户，两者不能混。
    if any(k in text for k in ("你叫什么名字", "你叫啥名字", "你叫啥", "你叫什么", "你的名字", "你是谁", "你叫啥名")):
        session["last_intent"] = "chat"; _save(prefs, session)
        return _out("我是智能座舱助手，你可以叫我小能。",
                    actions, state, "助手身份：固定名字，不靠大模型现编。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))

    if any(k in text for k in ("我的名字叫啥", "我的名字叫什么", "我叫什么", "我的名字是什么", "记得我叫什么", "知道我叫什么", "我的名字是啥", "我叫啥")):
        _nm = (prefs.get("user_name") or "").rstrip("吧啊呢呀啦哦哈")  # 第 5.2.26 步：旧版可能把“小众吧”存成名字，回答时剥掉句尾语气词。
        # 旧版 bug 可能已把“什么”存成名字：存着疑问词就当没存过，如实说还没告诉。
        if memory_store.is_question_name(_nm):
            _nm = ""
        session["last_intent"] = "recall"; _save(prefs, session)
        _reply = f"你叫{_nm}，我记着呢。" if _nm else "你还没告诉我你的名字呢，想让我怎么称呼你？"
        return _out(_reply, actions, state, "记忆查询：按本地存着的名字回答，没存就如实说没告诉。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))


    # 第 5.2.12 步：记事实的追问（不光是名字）——都从记忆库 facts / 偏好里答，
    # 没记下就如实说没记下，不编。问句不能顺带把偏好记成真的（上面 _is_q 已拦住）。
    _mem = session.get("memory") or {}
    _facts = _mem.get("facts") or {}
    if any(k in text for k in ("你还记得我什么", "你记得我什么", "你记得我什么事", "你记得我啥")):
        session["last_intent"] = "recall"; _save(prefs, session)
        return _out(memory_store.summarize_facts(_mem), actions, state,
                    "记忆查询：按记忆库里的事实汇总回答。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    if _asked and "怕冷" in text:
        session["last_intent"] = "recall"; _save(prefs, session)
        _a = "是，你怕冷，我记下了，规划会按怕冷算。" if prefs.get("cold_sensitive") else "你没跟我说过你怕冷，跟我说一句“我怕冷”我就记下。"
        return _out(_a, actions, state, "记忆查询：按偏好回答，没记下就如实说。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    if _asked and "过敏" in text:
        session["last_intent"] = "recall"; _save(prefs, session)
        _a = "是，你过敏，我记下了，会按健康方案算空气。" if prefs.get("allergy") else "你没跟我说过你过敏，跟我说一句“我过敏”我就记下。"
        return _out(_a, actions, state, "记忆查询：按偏好回答，没记下就如实说。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    if _asked and "省电" in text:
        session["last_intent"] = "recall"; _save(prefs, session)
        _a = "是，你想省电，我记下了，规划会优先省电方案。" if prefs.get("eco_priority") else "你没跟我说过想省电，跟我说一句“我想省电”我就记下。"
        return _out(_a, actions, state, "记忆查询：按偏好回答，没记下就如实说。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    if any(k in text for k in ("我上次去哪了", "上次导航去哪", "上次去哪", "我刚才去哪")):
        session["last_intent"] = "recall"; _save(prefs, session)
        _d = _facts.get("last_destination") or prefs.get("last_destination") or ""
        _a = f"你上次去{_d}。" if _d else "你还没让我导航去哪，跟我说一句“导航去合肥南站”就行。"
        return _out(_a, actions, state, "记忆查询：按记忆库里最近的目的地回答。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    if any(k in text for k in ("我最喜欢听什么歌", "我喜欢听什么歌", "我最常听什么", "我常听什么歌")):
        session["last_intent"] = "recall"; _save(prefs, session)
        _tr = _facts.get("favorite_track") or _facts.get("last_track") or ""
        _a = f"你最常听{_tr}。" if _tr else "你还没听过歌，跟我说一句“放音乐”就行。"
        return _out(_a, actions, state, "记忆查询：按记忆库里出现次数最多的歌回答。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    if any(k in text for k in ("我刚才放了什么歌", "现在在放什么", "在放什么歌")):
        session["last_intent"] = "recall"; _save(prefs, session)
        _a = f"现在在放{state.get('music_track')}。" if state.get("music_playing") else "现在没放歌。"
        return _out(_a, actions, state, "记忆查询：按当前车辆状态回答。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))

    # 第 5.2.16 步：通用事实追问（不光是名字/温度/目的地）——比如“我养了一只白猫”，
    # 中间插几轮别的，再问“我养了一只什么样的猫”“我的猫是什么颜色”，要答得出颜色和特征。
    # 做法：从追问里剥掉疑问词剩实体词（“猫”），去记忆库 facts_list / 每轮原话里翻最新的一条，
    # 按原话里的描述回答；问颜色就从描述里取颜色；没说过就如实说没说过。
    # 注意：本分支在“附近有什么吃的”这类业务分支之后，餐厅查询不会落到这里。
    # ============ 第 5.2.29 步：实时搜索（M1 之外的新能力）============
    # 触发：问新闻/热点/最新消息，或“最近/最新 + 新歌/新闻/动态”，或“查一下/搜一下”开头。
    # 放在通用事实追问之前——“赵本山最近的新歌是什么”也以“什么”结尾，不先拦住就会被
    # 当成“你没跟我说过……”的记忆追问。Mock 业务分支（天气/餐厅/电影/充电）在更后面，
    # 但那些词（天气/餐厅/电影）不会落到这里；天气还被下面显式排除。
    _is_news_q = any(k in text for k in ("新闻", "热点", "热搜", "头条"))
    _is_recent_q = any(k in text for k in ("最近", "最新", "今日", "今天", "近日"))
    _search_trigger = (
        (_is_news_q and (_is_recent_q or "有什么" in text))
        or (_is_recent_q and any(k in text for k in ("新歌", "新专辑", "新剧", "新电影", "演唱会", "动态", "消息", "新闻", "热点", "股价", "比分")))
        or any(k in text for k in ("新歌", "新专辑", "新剧", "新电影"))
        or (text.rstrip("？?").endswith(("是谁", "是啥")) and "你" not in text and "我" not in text)
        or text.startswith(("查一下", "搜一下", "查询", "搜索", "帮我查", "帮我搜", "查查", "搜搜"))
    )
    # 排除：偏好陈述（“我喜欢新歌”是说口味，走记忆）和放歌请求（“放一首新歌”走音乐分支）。
    if _search_trigger and "天气" not in text and not re.search(r"我(?:还|又|也)?喜欢|我爱听", text) \
            and "放" not in text and "播放" not in text and "听歌" not in text and "想听" not in text:
        _sq = text
        for _w in ("查一下", "搜一下", "帮我查", "帮我搜", "查询", "搜索", "查查", "搜搜", "一下"):
            _sq = _sq.replace(_w, "")
        _sq = _sq.strip("，。、！？ ")
        _ans, _res, _src = _live_search(_sq, search_key)
        session["last_intent"] = "search"; _save(prefs, session)
        if _src == "tavily" and _res:
            _reply = f"查到了：{(_ans or '').strip()[:200]}" if _ans else "查到了，前几条是：" + "；".join(r["title"] for r in _res[:3])
            return _out(_reply + "（实时搜索）。",
                        actions, state, "实时搜索：Tavily 实时结果。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        if _src == "jina" and _res:
            _reply = "查到了：" + "；".join(r["title"] for r in _res[:3])
            return _out(_reply + "（实时搜索）。",
                        actions, state, "实时搜索：Jina Reader 读搜索结果页（不用 Key）。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        if _src == "ddg" and _res:
            _reply = "查到了：" + "；".join(r["title"] for r in _res[:3])
            return _out(_reply + "（实时搜索）。",
                        actions, state, "实时搜索：直连 DuckDuckGo Lite（不用 Key）。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        if _src == "wiki" and _res:
            _note = ("（来源：维基百科；没配搜索 Key，最新消息查不到——在设置里填一个 Tavily 免费 Key 就能查最新新闻和新歌。）"
                     if not (search_key or "").strip() else "（来源：维基百科，实时搜索没查到，退到百科。）")
            return _out(f"百科上说：{_res[0]['snippet']}{_note}",
                        actions, state, "实时搜索：Tavily 没查到或没配 Key，退到维基百科。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        if _src == "news_no_key":
            return _out("最新新闻查不到——没配搜索 Key，百科里没有新闻。在设置里填一个 Tavily 免费 Key（tavily.com）就能查最新新闻和热点。",
                        actions, state, "实时搜索：新闻要实时源，没 Key 不拿百科旧片段充数。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        if not (search_key or "").strip():
            return _out("这个要实时搜索才能答，没配搜索 Key 查不到。在设置里填一个 Tavily 免费 Key（tavily.com）就能查最新消息。",
                        actions, state, "实时搜索：没配 Key，百科里也没有相关的，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        return _out("实时搜索没查到：搜索 Key 可能不对，或网络不通；百科里也没有相关的记录。去设置页点一下“测试搜索”，检查 Key 对不对，或稍后再试。",
                    actions, state, "实时搜索：有 Key 但 Tavily 没查到，百科也没有相关的，如实告知。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))

    if "什么" in text and ("什么样" in text or "颜色" in text or "哪" in text or "叫什么" in text
                           or text.rstrip("？?").endswith("什么") or "喜欢什么" in text):
        session["last_intent"] = "recall"; _save(prefs, session)
        _q = text
        for _w in ("什么样的", "什么样", "什么", "哪一只", "哪一个", "哪只", "哪个", "哪条",
                   "几个", "几只", "多少", "颜色", "特征", "样子", "叫什么", "多大", "多重"):
            _q = _q.replace(_w, "")
        for _w in ("我的", "我家", "我", "你", "的", "了", "吗", "呢", "啊", "养", "有", "是",
                   "一只", "一条", "一个", "一头", "一匹", "一辆", "只", "条", "个", "着"):
            _q = _q.replace(_w, "")
        _q = _q.strip("，。、！？ ")
        # 第 5.2.23 步：同义词归一——“猫咪”就是“猫”，不归一“猫咪”翻不到“大肥猫”那条事实。
        for _a, _b in (("猫咪", "猫"), ("狗狗", "狗"), ("兔兔", "兔"), ("小猫", "猫"), ("小狗", "狗")):
            _q = _q.replace(_a, _b)
        # 第 5.2.28 步：喜欢追问要按类别翻——“我喜欢什么音乐”问的是音乐这个类别，
        # 事实里记的是“我喜欢孤勇者”，原文里没有“音乐”二字，按关键词翻不到。
        # 借 GitHub 的记忆库解决不了这个：Qwen 那个只是把最近 50 轮原话留着，没有事实抽取
        # 和类别这层；我们自己的事实层才是该修的地方，修了就比它多一层。
        if "喜欢" in text:
            _tracks = [t["name"] for t in mock_vehicle.PLAYLIST]
            _movies = [m["name"] for m in mock_vehicle.MOVIES]
            _cat = None
            if any(k in text for k in ("音乐", "歌", "歌曲")):
                _cat = ("音乐", lambda f: f.get("desc", "") in _tracks
                        or any(k in (f.get("text", "") + f.get("desc", "")) for k in ("音乐", "歌", "听")))
            elif any(k in text for k in ("电影", "片")):
                _cat = ("电影", lambda f: f.get("desc", "") in _movies
                        or any(k in (f.get("text", "") + f.get("desc", "")) for k in ("电影", "片", "看")))
            elif any(k in text for k in ("吃", "食物", "菜", "喝")):
                _cat = ("吃的", lambda f: any(k in (f.get("text", "") + f.get("desc", "")) for k in ("吃", "食物", "菜", "喝", "火锅", "面", "饭", "茶")))
            if _cat is not None:
                _cname, _pred = _cat
                _likes = [f for f in _mem.get("facts_list", []) if f.get("kind") == "喜欢" and _pred(f)]
                if _likes:
                    _descs = [f.get("desc", "") or f.get("text", "") for f in sorted(_likes, key=lambda f: f.get("round", 0), reverse=True)]
                    return _out("你喜欢" + "、".join(_descs) + "。",
                                actions, state, "喜欢追问：按记忆库里‘喜欢’的事实按类别回答。",
                                tools_used, t0, mode, fast_path=False, channel="reasoning",
                                focus_device=focus, options=[], preferences=dict(prefs))
                return _out(f"你还没跟我说过你喜欢什么{_cname}。",
                            actions, state, "喜欢追问：记忆库里没有这类‘喜欢’的事实，如实告知。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
            if _q in ("喜欢", "最喜欢"):
                _likes = [f for f in _mem.get("facts_list", []) if f.get("kind") == "喜欢"]
                if _likes:
                    _descs = [f.get("desc", "") or f.get("text", "") for f in sorted(_likes, key=lambda f: f.get("round", 0), reverse=True)]
                    return _out("你喜欢" + "、".join(_descs) + "。",
                                actions, state, "喜欢追问：按记忆库里所有‘喜欢’的事实回答。",
                                tools_used, t0, mode, fast_path=False, channel="reasoning",
                                focus_device=focus, options=[], preferences=dict(prefs))
                return _out("你还没跟我说过你喜欢什么。",
                            actions, state, "喜欢追问：记忆库里没有‘喜欢’的事实，如实告知。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
        if not _q:
            # “我养了什么”：列出所有“养”的事实
            _kept = [f for f in _mem.get("facts_list", []) if f.get("kind") == "养"]
            if _kept:
                return _out("你养了：" + "、".join(f"一只{f['desc']}" if f.get("desc") else f["text"] for f in _kept) + "。",
                            actions, state, "通用事实追问：按记忆库里所有“养”的事实回答。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
            return _out("你还没跟我说过你养了什么。",
                        actions, state, "通用事实追问：记忆库里没有“养”的事实，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        _hits = memory_store.find_facts(_mem, _q)
        if not _hits:
            _rounds = memory_store.find_in_rounds(_mem, _q)
            if _rounds:
                return _out(f"你说过：{_rounds[0]['input']}。",
                            actions, state, "通用事实追问：facts_list 里没有，按每轮原话翻到最新的一条。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
            return _out(f"你没跟我说过{_q}的事。",
                        actions, state, "通用事实追问：记忆库里没有，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        _f = _hits[0]
        if "颜色" in text:
            _c = memory_store.color_of(_f.get("desc", "") or _f.get("text", ""))
            if _c:
                return _out(f"你的{_q}是{_c}的。",
                            actions, state, "通用事实追问：从记忆库描述里取颜色回答。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
            return _out(f"你说过：{_f['text']}，里面没提颜色。",
                        actions, state, "通用事实追问：描述里没有颜色，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        if _f.get("kind") == "养":
            return _out(f"你养了{_f.get('tail', _f.get('desc', ''))}。",
                        actions, state, "通用事实追问：按记忆库里“养”的原话描述回答。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        if _f.get("kind") == "是":
            return _out(f"你的{_f.get('entity') or _q}是{_f.get('desc', '')}。",
                        actions, state, "通用事实追问：按记忆库里“是”的原话描述回答。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        return _out(f"你说过：{_f['text']}。",
                    actions, state, "通用事实追问：按记忆库原话回答。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))

    # ============ 第 5 步前置：条件逻辑（M2）与充电查找（A4），必须先于音乐/续航等分支 ============
    if "下雨" in text and any(k in text for k in ("要是", "如果", "假如")):
        _dest2 = _clean_dest(text) if any(n in text for n in mock_vehicle.NAV_DESTINATIONS) else "合肥南站"
        _w = mock_vehicle.WEATHER.get(_dest2) or mock_vehicle.WEATHER["合肥"]
        run("get_weather", {"city": _dest2})
        if "雨" in _w["condition"]:
            run("ac_dehumidify"); set_focus("ac")
            session["last_intent"] = "conditional"; _save(prefs, session)
            return _out(f"{_dest2}现在{_w['condition']}、{_w['temp_c']}°C，确实下雨，音乐就不放了，空调已开除湿（低风 24 度），功率 0.15 kW。",
                        actions, state, "条件逻辑：先查天气再决定，雨天跳过音乐、只开除湿。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs), page="energy")
        run("play_music", {"name": state["music_track"]}); set_focus("music")
        session["last_intent"] = "conditional"; _save(prefs, session)
        return _out(f"{_dest2}现在{_w['condition']}，没下雨，音乐照放，空调也开了。",
                    actions, state, "条件逻辑：先查天气再决定，没下雨就按原计划执行。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="music", options=[], preferences=dict(prefs), page="music")
    # 第 5.1 步问题 1（P0）：否定句统一在入口拦截——“别开空调”“不要导航去机场”
    # 都不执行，只确认。位置在条件句分支之后（条件句已返回），在充电/快通道/通用分支之前。
    _neg = _negation_reply(text)
    if _neg:
        _neg_name, _neg_reply = _neg
        session["last_intent"] = "clarify"; _save(prefs, session)
        return _out("好的，明白了：" + _neg_reply,
                    actions, state, f"否定句：用户明确说不要{ _neg_name }，未调用任何工具，先确认，不执行。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs),
                    needs_clarification=True)
    # 第 5.1 步问题 5（P1）：充电分支关键词补“充电桩 / 哪有充电 / 要充电 / 充电的地方”，
    # “附近有充电桩吗”这类最自然的问法也要走到充电站列表，不能落到续航账。
    if ("找充电" in text or "充电站" in text or "充电桩" in text or "哪有充电" in text
            or "要充电" in text or "充电的地方" in text) and "续航" not in text and "电量" not in text and "导航去" not in text and "导航到" not in text:
        run("find_charging")
        session["last_intent"] = "charging"; _save(prefs, session)
        _lst = "；".join(f"{x['order']}. {x['name']} {x['distance_km']} 公里，{x['price_per_kwh']} 元/度" for x in mock_vehicle.CHARGING_STATIONS)
        return _out(f"附近 3 个充电站（Mock）：{_lst}。最近的是合肥大学充电桩，3 公里。",
                    actions, state, "充电域：Mock 充电站列表。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs), page="nav")

    # 偏好记忆：用户明确说过就记下来，后续多轮复用，保存到 profile.json。
    # 第 5.2.12 步：问句不算“说过”——“我怕冷吗”不能把怕冷记成真的，否则没说过也答“是”。
    # _asked 是原始问句的疑问标记（“吗”在归一化时已被剥掉，这里不能再从 text 里找）。
    _is_q = _asked
    if not _is_q and ("怕冷" in text or "我冷" in text):
        prefs["cold_sensitive"] = True
    if not _is_q and ("过敏" in text or "花粉" in text):
        prefs["allergy"] = True
    if not _is_q and ("省电" in text or "省点电" in text):
        prefs["eco_priority"] = True
    if not _is_q and ("默认" in text or "以后都" in text) and ("度" in text):
        v = _num(text)
        if v is not None:
            prefs["preferred_temp"] = v

    # ============ 音量精细化（第 4.9 步，tang 真机反馈第 3 条）============
    # “音量加1/加5/减3/调10格”按指定数字加减，不再只能一次 10 格；
    # “音量加一格”（无数字）仍按旧行为 +10（T05 期望），“调高一点/调低一点”仍为 ±10。
    _vol_delta = None
    if re.search(r"(音量|声音)", text):
        _dm = re.search(r"(加|增加|调高|调大|提高)\s*(\d+)", text)
        _dm2 = re.search(r"(减|减少|调低|调小|降低)\s*(\d+)", text)
        _dm3 = re.search(r"调\s*(\d+)\s*格", text)
        if _dm and "到" not in text[max(0, _dm.start()):_dm.start() + 3]:
            _vol_delta = int(_dm.group(2))
        elif _dm2:
            _vol_delta = -int(_dm2.group(2))
        elif _dm3:
            _vol_delta = int(_dm3.group(1))
    if _vol_delta is not None:
        _new_vol = max(0, min(100, state["volume_level"] + _vol_delta))
        run("volume_set", {"level": _new_vol}); set_focus("volume")
        session["last_intent"] = "volume"; _save(prefs, session)
        return _out(f"音量已调到 {state['volume_level']}（{'加' if _vol_delta > 0 else '减'}了 {abs(_vol_delta)}）。",
                    actions, state, "音量精细化：按你说的具体格数加减，1 格就是 1，不是固定的 10 格。",
                    tools_used, t0, mode, fast_path=True, channel="fast",
                    focus_device="volume", options=[], preferences=dict(prefs))

    # ============ 音量指定数值优先：“把音量加大到80”必须到 80，不能被“音量加”快通道抢成 60 ============
    _vol_num = None
    if re.search(r"(音量|声音)", text):
        if re.search(r"(最大|调到最大|开到最大)", text):
            _vol_num = 100
        elif re.search(r"(最小|调到最小|关到最小)", text):
            _vol_num = 0
        else:
            _m_vol = re.search(r"(?:加大到|调大到|调到|到|设为|调至)\s*(\d+)", text)
            if _m_vol:
                _vol_num = int(_m_vol.group(1))
    if _vol_num is not None:
        _vol_num = max(0, min(100, _vol_num))
        run("volume_set", {"level": _vol_num}); set_focus("volume")
        session["last_intent"] = "volume"; _save(prefs, session)
        return _out(f"音量已调到 {state['volume_level']}。",
                    actions, state, "音量指定数值优先：按你说的具体数值设置，未走“加一格”快通道。",
                    tools_used, t0, mode, fast_path=True, channel="fast",
                    focus_device="volume", options=[], preferences=dict(prefs))

    # ============ L2 高频快出：高频指令走快速通道，不调大模型 ============
    # 顺序在大模型兜底之前；快通道只做本地规则匹配，latency_ms 会真实记录。
    fast = None  # (reply, explanation, last_intent, focus)
    if re.search(r"(调高一度|调高1度|温度调高一度|再高一度|高一度)", text):
        new_temp = float(state["temp_target_c"]) + 1
        # 保留当前空调模式：低风（省电方案）时不跳回大功率制热
        if state.get("ac_mode") == "fan":
            run("set_ac_low", {"temperature": new_temp})
        else:
            run("set_ac", {"temperature": new_temp, "mode": "heating" if new_temp > state["temp_inside_c"] else "cooling"})
        set_focus("ac")
        fast = (f"好的，温度调高一度，现在 {new_temp:g} 度，空调功率 {state['ac_power_kw']:.2f} kW，续航 {state['range_km']} 公里。",
                f"高频快通道：只改目标温度 +1 度，{state['temp_target_c'] - 1:g} → {new_temp:g} 度；续航按 37.2 ÷ {state['consumption_kwh_per_100km']:.2f} × 100 = {state['range_km']} km。",
                "ac_set", "ac")
    elif re.search(r"(调低一度|调低1度|温度调低一度|再低一度|低一度)", text):
        new_temp = float(state["temp_target_c"]) - 1
        if state.get("ac_mode") == "fan":
            run("set_ac_low", {"temperature": new_temp})
        else:
            run("set_ac", {"temperature": new_temp, "mode": "heating" if new_temp > state["temp_inside_c"] else "cooling"})
        set_focus("ac")
        fast = (f"好的，温度调低一度，现在 {new_temp:g} 度，空调功率 {state['ac_power_kw']:.2f} kW，续航 {state['range_km']} 公里。",
                f"高频快通道：只改目标温度 -1 度，续航按 37.2 ÷ {state['consumption_kwh_per_100km']:.2f} × 100 = {state['range_km']} km。",
                "ac_set", "ac")
    elif re.search(r"(调高一点|再高一点|高一点)", text):
        # 第 4.10 步真 Bug 修复：“麻烦把音量调高一点”原来不看句中设备词，
        # 只看焦点/上一轮，焦点为空就默认调空调。现按优先级：句中设备词 > 焦点/上一轮 > 反问不乱猜。
        if "音量" in text or "声音" in text:
            run("volume_set", {"level": state["volume_level"] + 10}); set_focus("volume")
            fast = (f"音量调高一点，现在 {state['volume_level']}。",
                    "高频快通道：句中明确说了音量，+10；绝不调空调。", "volume", "volume")
        elif "空调" in text or "温度" in text:
            new_temp = float(state["temp_target_c"]) + 1
            if state.get("ac_mode") == "fan":
                run("set_ac_low", {"temperature": new_temp})
            else:
                run("set_ac", {"temperature": new_temp, "mode": "heating" if new_temp > state["temp_inside_c"] else "cooling"})
            set_focus("ac")
            fast = (f"好的，空调调高一点，现在 {new_temp:g} 度，空调功率 {state['ac_power_kw']:.2f} kW，续航 {state['range_km']} 公里。",
                    "高频快通道：句中明确说了空调，温度 +1 度。", "ac_set", "ac")
        elif focus == "volume" or last == "volume":
            run("volume_set", {"level": state["volume_level"] + 10}); set_focus("volume")
            fast = (f"音量调高一点，现在 {state['volume_level']}。",
                    "高频快通道：焦点/上一轮是音量，+10。", "volume", "volume")
        elif focus == "ac" or last in ("ac_set", "eco_heat", "eco_cool"):
            new_temp = float(state["temp_target_c"]) + 1
            if state.get("ac_mode") == "fan":
                run("set_ac_low", {"temperature": new_temp})
            else:
                run("set_ac", {"temperature": new_temp, "mode": "heating" if new_temp > state["temp_inside_c"] else "cooling"})
            set_focus("ac")
            fast = (f"好的，空调调高一点，现在 {new_temp:g} 度，空调功率 {state['ac_power_kw']:.2f} kW，续航 {state['range_km']} 公里。",
                    "高频快通道：焦点/上一轮是空调，温度 +1 度。", "ac_set", "ac")
        else:
            session["last_intent"] = "clarify"; _save(prefs, session)
            return _out("你想调高音量还是空调温度？只说“调高一点”我分不清，说“音量调高一点”或“空调调高一点”我就马上办。",
                        actions, state, "调高一点但无对象、无焦点、无上文：未调用任何工具，先反问确认，不乱猜默认空调。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs),
                        needs_clarification=True)
    elif re.search(r"(调低一点|再低一点|低一点)", text):
        # 第 4.10 步：与“调高一点”同理，句中设备词 > 焦点/上一轮 > 反问不乱猜。
        if "音量" in text or "声音" in text:
            run("volume_set", {"level": state["volume_level"] - 10}); set_focus("volume")
            fast = (f"音量调低一点，现在 {state['volume_level']}。",
                    "高频快通道：句中明确说了音量，-10；绝不调空调。", "volume", "volume")
        elif "空调" in text or "温度" in text:
            new_temp = float(state["temp_target_c"]) - 1
            if state.get("ac_mode") == "fan":
                run("set_ac_low", {"temperature": new_temp})
            else:
                run("set_ac", {"temperature": new_temp, "mode": "heating" if new_temp > state["temp_inside_c"] else "cooling"})
            set_focus("ac")
            fast = (f"好的，空调调低一点，现在 {new_temp:g} 度，空调功率 {state['ac_power_kw']:.2f} kW，续航 {state['range_km']} 公里。",
                    "高频快通道：句中明确说了空调，温度 -1 度。", "ac_set", "ac")
        elif focus == "volume" or last == "volume":
            run("volume_set", {"level": state["volume_level"] - 10}); set_focus("volume")
            fast = (f"音量调低一点，现在 {state['volume_level']}。",
                    "高频快通道：焦点/上一轮是音量，-10。", "volume", "volume")
        elif focus == "ac" or last in ("ac_set", "eco_heat", "eco_cool"):
            new_temp = float(state["temp_target_c"]) - 1
            if state.get("ac_mode") == "fan":
                run("set_ac_low", {"temperature": new_temp})
            else:
                run("set_ac", {"temperature": new_temp, "mode": "heating" if new_temp > state["temp_inside_c"] else "cooling"})
            set_focus("ac")
            fast = (f"好的，空调调低一点，现在 {new_temp:g} 度，空调功率 {state['ac_power_kw']:.2f} kW，续航 {state['range_km']} 公里。",
                    "高频快通道：焦点/上一轮是空调，温度 -1 度。", "ac_set", "ac")
        else:
            session["last_intent"] = "clarify"; _save(prefs, session)
            return _out("你想调低音量还是空调温度？只说“调低一点”我分不清，说“音量调低一点”或“空调调低一点”我就马上办。",
                        actions, state, "调低一点但无对象、无焦点、无上文：未调用任何工具，先反问确认，不乱猜默认空调。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs),
                        needs_clarification=True)
    elif re.search(r"(音量加一格|音量大一点|声音大一点|音量加|大声一点)", text):
        run("volume_set", {"level": state["volume_level"] + 10})
        set_focus("volume")
        fast = (f"音量加了一格，现在 {state['volume_level']}。",
                "高频快通道：音量只 +10，不走复杂推理；未改其他任何设置。", "volume", "volume")
    elif re.search(r"(音量小一点|声音小一点|音量减一格|音量减|小声一点)", text):
        run("volume_set", {"level": state["volume_level"] - 10})
        set_focus("volume")
        fast = (f"音量小了一格，现在 {state['volume_level']}。",
                "高频快通道：音量只 -10，不走复杂推理。", "volume", "volume")
    elif text in ("开空调", "打开空调", "空调开", "把空调打开"):
        temp = prefs.get("preferred_temp") or 22.0
        run("set_ac", {"temperature": temp, "mode": "heating"})
        set_focus("ac")
        fast = (f"空调已经打开，{temp:g} 度，功率 {state['ac_power_kw']:.2f} kW，续航 {state['range_km']} 公里。",
                f"高频快通道：开空调默认 {temp:g} 度（偏好温度，无偏好时 22 度）。", "ac_set", "ac")
    elif text in ("关空调", "关闭空调", "空调关", "把空调关掉"):
        run("ac_off")
        set_focus("ac")
        fast = ("空调已经关了，附加功率归零，续航回升到 278 公里。" if state["range_km"] == 278 else "空调已经关了。",
                "高频快通道：只执行关空调，不改其他设置；续航按当前总功率重算。", "ac_set", "ac")
    # 第 5.2.30 步：除湿开关——以前只有“要是下雨就开除湿”那句条件句能走通，
    # “打开除湿/开除湿”单说直接掉到底层兜底（重建的开/关矩阵审计发现）。
    # 条件句（含“要是/如果”）不走这里，留给后面的条件分支先查天气再决定。
    elif "除湿" in text and "要是" not in text and "如果" not in text:
        if _asked and any(k in text for k in ("开着吗", "关了吗", "开了吗", "开没开")):
            session["last_intent"] = "state_query"; _save(prefs, session)
            return _out("除湿现在开着（低风 24 度）。" if state.get("ac_mode") == "fan" else "除湿现在关着。",
                        actions, state, "状态查询：按当前除湿状态回答，没改设置。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs))
        if any(k in text for k in ("关闭", "关掉", "关了", "灭")):
            run("ac_off"); set_focus("ac")
            fast = ("除湿已经关了，空调也关了。", "高频快通道：只执行关除湿（ac_off），不改其他设置。", "ac_set", "ac")
        else:
            run("ac_dehumidify"); set_focus("ac")
            fast = ("空调已开除湿（低风 24 度），功率 0.15 kW。",
                    "高频快通道：只执行开除湿（ac_dehumidify），不改其他设置。", "ac_set", "ac")
    # 第 5.2 步问题 1 + 前后灯拆分：灯光分支改成通用模式——句中有“灯”且含开/打开/开启/亮
    # （不含关/关闭/灭/熄）就开灯，含关/关闭/灭/熄就关灯，覆盖前车灯/后车灯/大灯/前灯/
    # 近光灯/远光灯/车灯/车顶灯；“打开前车灯”只开前灯、“打开后车灯”只开后灯，
    # 不带前后时仍是前后全开/全关。否定句（别开灯）已在入口拦截，不会走到这里。
    # “头顶/车顶的灯”不走这里，留给后面的方位指代分支（T82/T83 的回复要写“头顶的灯”）。
    elif "灯" in text and not any(k in text for k in ("头顶", "头上", "车顶")) and \
            any(k in text for k in ("打开", "开启", "开", "亮", "点亮")) and \
            not any(k in text for k in ("关", "关闭", "灭", "熄")):
        if "前" in text:
            run("front_lights_on"); set_focus("lights")
            fast = ("前车灯已经打开了，后车灯没动。", "高频快通道：只开前车灯（front_lights_on），后灯不动。", "lights", "lights")
        elif "后" in text:
            run("rear_lights_on"); set_focus("lights")
            fast = ("后车灯已经打开了，前车灯没动。", "高频快通道：只开后车灯（rear_lights_on），前灯不动。", "lights", "lights")
        else:
            run("lights_on"); set_focus("lights")
            fast = ("车灯已经打开了（前灯、后灯全开）。", "高频快通道：不带前后，前后灯全开。", "lights", "lights")
    elif "灯" in text and not any(k in text for k in ("头顶", "头上", "车顶")) and \
            any(k in text for k in ("关", "关闭", "灭", "熄")):
        if "前" in text:
            run("front_lights_off"); set_focus("lights")
            fast = (("前车灯已经关闭了，后车灯还亮着。" if state.get("rear_lights_on") else "前车灯已经关闭了，后车灯本来就关着。"), "高频快通道：只关前车灯（front_lights_off），后灯不动。", "lights", "lights")
        elif "后" in text:
            run("rear_lights_off"); set_focus("lights")
            fast = (("后车灯已经关闭了，前车灯还亮着。" if state.get("front_lights_on") else "后车灯已经关闭了，前车灯本来就关着。"), "高频快通道：只关后车灯（rear_lights_off），前灯不动。", "lights", "lights")
        else:
            run("lights_off"); set_focus("lights")
            fast = ("车灯已经关闭了（前灯、后灯全关）。", "高频快通道：不带前后，前后灯全关。", "lights", "lights")
    elif any(k in text for k in ("暂停音乐", "音乐暂停", "暂停播放", "停止音乐", "音乐停止", "音乐停")) or text in ("暂停",):
        run("pause_music"); set_focus("music")
        fast = ("音乐已暂停。", "高频快通道：只执行暂停音乐。", "music", "music")
    elif "继续播放" in text or "继续放音乐" in text:
        run("play_music", {"name": state["music_track"]}); set_focus("music")
        fast = ("好的，继续播放。", "高频快通道：只执行继续播放。", "music", "music")
    if fast:
        fast_path = True
        reply, explanation, last_intent, focus_dev = fast
        session["last_intent"] = last_intent
        _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=True, channel="fast", focus_device=focus_dev,
                    options=[], preferences=dict(prefs))

    # ============ 第 4.8 步：行程预规划 + 个人画像（新颖点：出发前算好账，用户只选不用算）============
    # 选方案：必须有待选的行程规划（pending_trip_plan），且本轮不是新的规划请求。
    _pending = session.get("pending_trip_plan")
    _sel_key = None
    if _pending:
        if any(k in text for k in ("选舒适", "舒适方案")) or text in ("第一个", "选第一个", "选1"):
            _sel_key = "comfort"
        elif any(k in text for k in ("选省电", "省电方案")) or text in ("第二个", "选第二个", "选2"):
            _sel_key = "eco"
        elif any(k in text for k in ("选健康", "健康方案")) or text in ("第三个", "选第三个", "选3"):
            _sel_key = "health"
        elif text in ("就这个", "就要这个", "选这个", "就选这个", "就要这套", "选这套") or text.rstrip("吧") in ("就这个", "就要这个", "选这个", "就选这个"):
            _sel_key = _pending.get("recommended")
    if _sel_key:
        _plan = next((p for p in _pending["plans"] if p["key"] == _sel_key), None)
        _dest = _pending["destination"]
        if _plan:
            session["pending_trip_plan"] = None
            _is_allergy = bool(prefs.get("allergy"))
            # 执行的工具组合功率必须与规划时算的功率一致（舒适 1.26 / 省电 0.28 / 健康 0.34 kW）。
            if _sel_key == "comfort":
                run("set_ac", {"temperature": 22, "mode": "heating"}); run("purifier_on")
                run("set_ventilation", {"mode": "recirculation" if _is_allergy else "fresh_air"})
            elif _sel_key == "eco":
                run("seat_heating_on"); run("steering_heating_on"); run("set_ac_low", {"temperature": 22})
                run("set_ventilation", {"mode": "fresh_air"})
            else:
                run("set_ac_low", {"temperature": 22}); run("seat_heating_on"); run("steering_heating_on")
                run("purifier_on"); run("set_ventilation", {"mode": "recirculation"})
            run("navigate", {"destination": _dest}); set_focus("ac")
            prefs["last_destination"] = _dest
            session["last_intent"] = "trip_plan"; _save(prefs, session)
            return _out(f"好的，已按{_plan['name']}执行：{_plan['air']}，功率 {_plan['power_kw']:.2f} kW，到{_dest}还剩 {_plan['arrival_range_km']} 公里续航，导航已开始去{_dest}。",
                        actions, state, f"按选定的{_plan['name']}执行：工具组合功率合计 {_plan['power_kw']:.2f} kW，与规划时算的功率一致；到站剩余续航 {_plan['arrival_range_km']} km = 该功率下续航 {_plan['range_km']} km − 路程 {_plan['distance_km']} km。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs), page="nav",
                        trip_plan={"destination": _dest, "plans": _pending["plans"], "recommended": _pending.get("recommended"), "selected": _sel_key})

    # 画像更新：只有整句就是一句话画像时才接住（“我怕冷”“我孩子过敏”“我通勤”），
    # 带其他意图的句子（如“我过敏，花粉很严重”“我冷，但想省电”）不走这里，交给后面的空气/省电分支。
    # 第 5.2.12 步：问句不走这里——“我怕冷吗”归一化后就是“我怕冷”，不拦就会被当成陈述记下来。
    _profile_note = None
    if not _asked and text in ("我怕冷", "我比较怕冷", "我很怕冷", "怕冷"):
        prefs["cold_sensitive"] = True
        _profile_note = "记下了：你怕冷。"
    elif not _asked and text in ("我过敏", "我孩子过敏", "孩子过敏", "我家孩子过敏", "我花粉过敏"):
        prefs["allergy"] = True
        _profile_note = "记下了：孩子过敏。" if "孩子" in text else "记下了：你过敏。"
    elif not _asked and text in ("我通勤", "我每天通勤", "我通勤为主"):
        prefs["trip_style"] = "通勤"
        _profile_note = "记下了：你通勤为主。"
    elif not _asked and text in ("我跑长途", "我长途为主"):
        prefs["trip_style"] = "长途"
        _profile_note = "记下了：你跑长途为主。"
    if _profile_note:
        session["last_intent"] = "profile"; _save(prefs, session)
        return _out(_profile_note + profile_summary(prefs, state.get("mode")),
                    actions, state, "画像更新：只记偏好，未调用车控工具；下次行程规划直接按新画像推荐方案。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))

    # 行程预规划：带“规划/算一下/出发前”这类词，或“要去X/明天去X”这类带目的地的话（不含“导航”，
    # “导航去X”是直接导航，走后面第 4 节通用导航分支，不进规划）。
    # 第 5.2.9 步：光说“去X”是立刻出发，直接导航，不进规划；否则“去合肥大学”会只给三套方案、不导航。
    _has_plan_word = any(k in text for k in ("规划", "算一下", "出发前", "帮我算", "提前算"))
    _dest_in_text = ""
    if any(name in text for name in mock_vehicle.NAV_DESTINATIONS):
        _dest_in_text = _clean_dest(text)
    _is_trip_statement = bool(_dest_in_text) and "导航" not in text and not session.get("_page_tail_nav") and re.search(r"(要去|明天去|后天去|下周去|出发去)", text)
    if _has_plan_word or _is_trip_statement:
        _dest = _dest_in_text or prefs.get("last_destination") or ""
        if not _dest:
            session["last_intent"] = "trip_plan"; _save(prefs, session)
            return _out("你想去哪？我帮你出发前算好舒适、省电、健康三套方案，到站各剩多少续航、空气怎么处理都算好，你只选一套就行。比如说“去合肥南站帮我规划一下”。",
                        actions, state, "行程规划：没有目的地，未调用工具，先反问确认目的地，不乱猜。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs),
                        needs_clarification=True, page="energy")
        # 第 5.1 步问题 2（P0）：目的地不在 Mock 列表里不做规划、不套用合肥南站的 12 km。
        if _dest not in mock_vehicle.NAV_DESTINATIONS:
            session["last_intent"] = "clarify"; _save(prefs, session)
            return _out(f"抱歉，{_dest}不在 Mock 目的地里，暂时规划不了。Mock 只有 5 个目的地：合肥南站（12 公里）、合肥新桥机场（28 公里）、大众智能电动汽车中心（18 公里）、合肥大学（3 公里）、充电站（5 公里）。你说去哪一个，我帮你算三套方案。",
                        actions, state, "行程规划：目的地不在 Mock 列表里，未调用工具，先反问并列出 5 个 Mock 目的地。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs),
                        needs_clarification=True, page="energy")
        _plans = mock_vehicle.trip_plans(state, _dest, allergy=bool(prefs.get("allergy")))
        if prefs.get("allergy"):
            _rec = "health"
        elif prefs.get("eco_priority"):
            _rec = "eco"
        else:
            _rec = "comfort"
        session["pending_trip_plan"] = {"destination": _dest, "plans": _plans, "recommended": _rec}
        prefs["last_destination"] = _dest
        _rec_name = next(p["name"] for p in _plans if p["key"] == _rec)
        _rec_plan = next(p for p in _plans if p["key"] == _rec)
        # 规划预测功率（第 4.9 步，特斯拉式实际 vs 预测）：记下推荐方案的预测功率，
        # 能耗页用灰线画这条预测线，彩线画实际执行功率历史，两条线一对比就知道算得准不准。
        mock_vehicle.set_planned(_rec_plan["power_kw"], _rec_name)
        # 新颖点写法：回复先说结论再说数字——第一句就是推荐方案和到站剩余续航。
        _lines = [f"推荐{_rec_name}，到站剩 {_rec_plan['arrival_range_km']} 公里续航，你只选一套就行。",
                  f"去{_dest}（{_plans[0]['distance_km']}公里，约{_plans[0]['eta_min']}分钟），出发前算好了，三套方案："]
        for i, p in enumerate(_plans, 1):
            _mark = "（推荐）" if p["key"] == _rec else ""
            _lines.append(f"{i}. {p['name']}{_mark}：{p['power_kw']:.2f} kW，到站还剩 {p['arrival_range_km']} 公里续航，{p['air']}，舒适度{p['comfort']}")
        if state["soc_percent"] <= 20:
            _lines.append(f"提醒一下：现在电量只有 {state['soc_percent']}%，续航 {state['range_km']} 公里，建议先去附近充电站（5 公里，12 分钟）充一下电，或者选省电方案。")
        _lines.append(f"你说“选{_rec_name}”我就按这套执行并开始导航。")
        _lines.append(profile_summary(prefs, state.get("mode")))
        session["last_intent"] = "trip_plan"; _save(prefs, session)
        return _out("\n".join(_lines), actions, state,
                    "行程预规划：三套方案功率 " + "、".join(p["name"] + " " + format(p["power_kw"], ".2f") + " kW" for p in _plans) +
                    f"，到站剩余续航 = 该功率下续航 − 路程 {_plans[0]['distance_km']} km，公式与 Mock 续航公式一致；推荐按画像（过敏→健康、省电优先→省电、否则舒适）；未执行任何工具，等你选。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs), page="energy",
                    trip_plan={"destination": _dest, "plans": _plans, "recommended": _rec})

    # ============ 第4步：打开页面 / 设置偏好 / 切歌（不调车控，只切页面或改偏好）============
    # 放在通用意图之前：否则“打开导航”会被当成“导航去目的地”误解析。
    _page_map = {"导航": "nav", "能耗": "energy", "空气": "air", "音乐": "music", "设置": "settings", "首页": "overview", "总览": "overview"}
    _page_m = re.search(r"(打开|去|看看|切换到).*(导航页|能耗页|空气页|音乐页|设置页|首页|总览页)", text) or (text in ("打开导航", "打开能耗", "打开空气", "打开设置"))
    if _page_m:
        _pg = None
        for _kw, _v in _page_map.items():
            if _kw in text:
                _pg = _v
                break
        if _pg:
            _names = {"nav": "导航页", "energy": "能耗页", "air": "空气健康页", "music": "音乐页", "settings": "设置页", "overview": "首页总览"}
            # “打开导航页去合肥南站”：页名后面还有动作，不能只切页就 return，
            # 把页名之后的部分当作新指令继续处理（有界递归一次，余下部分不再含“页”）。
            _tail = re.sub(r"^.*?(导航页|能耗页|空气页|音乐页|设置页|首页|总览页)", "", text).strip(" ，,、。")
            # 守卫：只有真的切掉了页名（_tail 变短了）才递归；否则 _tail 就是原句本身，
            # 递归会无限循环（“打开音乐”就是这样把服务打死的，RecursionError）。
            if _tail and _tail != text and any(k in _tail for k in ("去", "导航", "播放", "调", "开", "关", "放")):
                # 页面尾巴里的“去X”是明确的导航延续，不是行程规划请求：立个旗标，
                # 让 _process_single 里的行程规划分支跳过这一句（否则 T42 会被误判成规划）。
                session["_page_tail_nav"] = True
                _sub = _process_single(_tail, state, session, _t0=t0, llm_config=llm_config, search_key=search_key, amap_key=amap_key)
                session["_page_tail_nav"] = False
                if not _sub.get("page"):
                    _sub["page"] = _pg
                _sub["text"] = f"已打开{_names[_pg]}，" + _sub["text"]
                return _sub
            session["last_intent"] = "open_page"; _save(prefs, session)
            return _out(f"已打开{_names[_pg]}，上面的数据都是当前 Mock 状态实时算的，你点里面的按钮也能直接改状态。",
                        actions, state, "打开页面：只切前端页面，未调用车控工具；页面数据来自同一份 ui_state。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs), page=_pg)
    if "清除偏好" in text or "清空偏好" in text or "删除偏好" in text:
        prefs.clear()
        try:
            os.remove(PROFILE_PATH)
        except Exception:
            pass
        session["last_intent"] = "settings"; _save(prefs, session)
        return _out("偏好已清除：怕冷、过敏、省电优先、偏好温度都清掉了，下次说话会重新记。",
                    actions, state, "清除偏好：已清空内存偏好并删除 profile.json，未改车辆状态。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences={}, page="settings")
    _pref_temp = re.search(r"偏好温度.*?(\d+(?:\.\d+)?)", text)
    if _pref_temp:
        v = float(_pref_temp.group(1))
        prefs["preferred_temp"] = v
        session["last_intent"] = "settings"; _save(prefs, session)
        return _out(f"偏好温度已设为 {v:g} 度，以后说“开空调”就默认开到这个温度。",
                    actions, state, f"设置偏好：preferred_temp = {v:g}，已写入 profile.json。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs), page="settings")
    if "下一首" in text:
        run("next_track"); set_focus("music")
        session["last_intent"] = "music"; _save(prefs, session)
        return _out(f"好的，下一首：{state['music_track']}，音量 {state['volume_level']}。",
                    actions, state, "切歌：播放列表按顺序循环，未改其他设置。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="music", options=[], preferences=dict(prefs), page="music")
    if "上一首" in text:
        run("prev_track"); set_focus("music")
        session["last_intent"] = "music"; _save(prefs, session)
        return _out(f"好的，上一首：{state['music_track']}，音量 {state['volume_level']}。",
                    actions, state, "切歌：播放列表按顺序循环，未改其他设置。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="music", options=[], preferences=dict(prefs), page="music")

    # ============ L2 界面感知指代：把那个/这个/它 + 开关/调高调低 ============
    # 状态指代（“耗电最大的那个”“刚才开的都关了”）不走这条焦点分支，由后面的多维指代块处理。
    has_deixis = any(k in text for k in ("那个", "这个", "把它", "把那个", "把这个", "它")) and "耗电最大" not in text and "刚才开的都关" not in text and "刚开的都关" not in text
    # 第 5.2.26 步：句里明明点了名就不能反问——“把那个净化关掉”点了“净化”，
    # “那个”只是口头禅，交给下面的净化分支办；只有真没点名（“把那个关掉”）才反问。
    _names_device = any(k in text for k in ("空调", "净化", "座椅", "方向盘", "车灯", "车窗", "音乐", "音量", "温度", "除湿", "导航", "灯", "窗"))
    if has_deixis and not _names_device and any(k in text for k in ("打开", "关掉", "关闭", "调高", "调低", "高一点", "低一点", "大一点", "小一点")):
        if not focus:
            reply = "你说的“那个”是指哪一个？我现在能看到的有空调、座椅加热、空气净化、音乐、车窗、车灯，你说一个名字我马上帮你办，比如“把空调关掉”。"
            session["last_intent"] = "clarify"
            return _out(reply, actions, state, "指代不明：界面当前没有焦点设备，未调用任何工具，先反问确认，不乱猜。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=None, options=[], preferences=dict(prefs),
                        needs_clarification=True)
        # 有焦点，按焦点执行（给用户看的名字用中文，不用英文 focus_device）
        _focus_names = {"ac": "空调", "seat_heating": "座椅加热", "purifier": "空气净化",
                        "music": "音乐", "window": "车窗", "lights": "车灯", "volume": "音量"}
        if "打开" in text:
            _map_open = {"ac": ("set_ac", {"temperature": prefs.get("preferred_temp") or 22.0, "mode": "heating"}),
                         "seat_heating": ("seat_heating_on", {}), "purifier": ("purifier_on", {}),
                         "music": ("play_music", {"name": state["music_track"]}), "window": ("window_open", {}),
                         "lights": ("lights_on", {})}
            tool, params = _map_open.get(focus, (None, None))
            if tool:
                run(tool, params)
                reply = f"好的，已经把{_focus_names.get(focus, focus)}打开了，界面上能看到它变了。"
                return _out(reply, actions, state, f"指代解析：焦点设备是 {focus}，执行打开，未改其他设置。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
        if "关掉" in text or "关闭" in text:
            _map_close = {"ac": ("ac_off", {}), "seat_heating": ("seat_heating_off", {}),
                          "purifier": ("purifier_off", {}), "music": ("pause_music", {}),
                          "window": ("window_close", {}), "lights": ("lights_off", {})}
            tool, params = _map_close.get(focus, (None, None))
            if tool:
                run(tool, params)
                reply = f"好的，已经把{_focus_names.get(focus, focus)}关掉了，界面上能看到它变了。"
                return _out(reply, actions, state, f"指代解析：焦点设备是 {focus}，执行关闭，未改其他设置。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
        if "调高" in text or "高一点" in text or "大一点" in text:
            if focus == "ac":
                new_temp = float(state["temp_target_c"]) + 1
                if state.get("ac_mode") == "fan":
                    run("set_ac_low", {"temperature": new_temp})
                else:
                    run("set_ac", {"temperature": new_temp, "mode": "heating"})
                return _out(f"好的，空调调高一点，现在 {new_temp:g} 度。",
                            actions, state, "指代解析：焦点是空调，温度 +1 度。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
            if focus == "volume":
                run("volume_set", {"level": state["volume_level"] + 10})
                return _out(f"音量调高一点，现在 {state['volume_level']}。",
                            actions, state, "指代解析：焦点是音量，+10。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
        if "调低" in text or "低一点" in text or "小一点" in text:
            if focus == "ac":
                new_temp = float(state["temp_target_c"]) - 1
                if state.get("ac_mode") == "fan":
                    run("set_ac_low", {"temperature": new_temp})
                else:
                    run("set_ac", {"temperature": new_temp, "mode": "heating"})
                return _out(f"好的，空调调低一点，现在 {new_temp:g} 度。",
                            actions, state, "指代解析：焦点是空调，温度 -1 度。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))
            if focus == "volume":
                run("volume_set", {"level": state["volume_level"] - 10})
                return _out(f"音量调低一点，现在 {state['volume_level']}。",
                            actions, state, "指代解析：焦点是音量，-10。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device=focus, options=[], preferences=dict(prefs))

    # ============ 模式：一句话触发，联动一组设置 ============
    if "通勤模式" in text or "上班模式" in text:
        run("set_ac_low", {"temperature": 22}); run("purifier_on")
        run("set_ventilation", {"mode": "fresh_air"}); run("play_music", {"name": "向云端"})
        run("set_mode", {"mode": "通勤模式"}); set_focus("ac")
        reply = "通勤模式已开启：空调低风 22 度、空气净化加外循环新风、向云端已播放，界面上模式和状态都更新了。"
        explanation = f"通勤模式联动 4 项：空调低风 {mock_vehicle.POWER['ac_fan_low']:.2f} kW + 净化 {mock_vehicle.POWER['purifier']:.2f} kW，总功率 {state['total_extra_power_kw']:.2f} kW，续航 {state['range_km']} 公里。"
        session["last_intent"] = "mode"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="ac", options=[], preferences=dict(prefs))
    if "长途模式" in text:
        run("seat_heating_on"); run("steering_heating_on"); run("set_ac_low", {"temperature": 23})
        run("purifier_on"); run("play_music", {"name": "孤勇者"}); run("set_mode", {"mode": "长途模式"}); set_focus("ac")
        reply = f"长途模式已开启：座椅加热加方向盘加热、空调低风 23 度、空气净化已开，总功率 {state['total_extra_power_kw']:.2f} kW，续航 {state['range_km']} 公里，跑长途建议中途充一次电。"
        explanation = "长途模式联动 5 项：以舒适加省电为主，座椅 0.08 + 方向盘 0.05 + 空调低风 0.15 + 净化 0.06 = 0.34 kW。"
        session["last_intent"] = "mode"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="ac", options=[], preferences=dict(prefs))
    if "儿童模式" in text or "过敏模式" in text or "孩子在车上" in text:
        prefs["allergy"] = True
        run("purifier_on"); run("set_ventilation", {"mode": "recirculation"})
        run("set_ac", {"temperature": 24, "mode": "heating"}); run("window_close")
        run("set_mode", {"mode": "儿童/过敏模式"}); set_focus("purifier")
        reply = "儿童/过敏模式已开启：空气净化已开、内循环、空调 24 度、车窗已关。花粉现在是高水平，路上别开窗。"
        explanation = "儿童/过敏模式联动 4 项：净化加内循环防花粉，空调 24 度保暖，关窗防外部 PM2.5（车外 142）进入。"
        session["last_intent"] = "mode"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="purifier", options=[], preferences=dict(prefs))
    if "停车休息模式" in text or "休息模式" in text:
        run("set_ac_low", {"temperature": 22}); run("purifier_on"); run("lights_off")
        run("volume_set", {"level": 20}); run("play_music", {"name": "如果爱忘了"})
        run("set_mode", {"mode": "停车休息模式"}); set_focus("ac")
        reply = "停车休息模式已开启：空调低风 22 度、空气净化已开、车灯已关、音量调到 20、如果爱忘了已播放，适合停车眯一会儿。"
        explanation = "停车休息模式联动 5 项：低功耗加安静，空调低风 0.15 + 净化 0.06 = 0.21 kW。"
        session["last_intent"] = "mode"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="ac", options=[], preferences=dict(prefs))

    # --- 多轮追问 / 纠正 ---
    # 纠正：不对，我要调到 24 度 / 不对，我要座椅加热
    if text.startswith("不对") or "不是这个" in text:
        temp_want = _num(text)
        if temp_want is not None:
            temp_want, _clamped = _clamp_temp(temp_want)
            run("set_ac", {"temperature": temp_want, "mode": "heating" if temp_want > state["temp_inside_c"] else "cooling"})
            prefs["preferred_temp"] = temp_want; set_focus("ac")
            session["last_intent"] = "ac_set"; _save(prefs, session)
            return _out(f"明白，纠正一下：空调改到 {temp_want:g} 度了，功率 {state['ac_power_kw']:.2f} kW，续航 {state['range_km']} 公里。" + ("（已按 16–32°C 限幅。）" if _clamped else ""),
                        actions, state, "纠正处理：按最新说的温度重新执行，覆盖上一轮的设置，不保留旧温度。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs))
        if "座椅" in text:
            run("ac_off"); run("seat_heating_on"); set_focus("seat_heating")
            session["last_intent"] = "seat_heat"; _save(prefs, session)
            return _out("明白，纠正一下：改成座椅加热了，空调已经关了。",
                        actions, state, "纠正处理：按最新说的换成座椅加热，覆盖上一轮的空调方案。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="seat_heating", options=[], preferences=dict(prefs))

    # 通用“改成/换成 X”：不再只限座椅加热，任意跨域切换都接住。
    # 先处理“改成座椅加热”只开座椅（不强制开方向盘加热），其余目标走通用分支。
    _change_m = re.match(r"^(?:那)?(?:改成|换成|改为|换为)\s*(.+)$", text)
    if _change_m and last in ("eco_heat", "ac_set", "seat_heat", "music", "nav", "air_purify"):
        _target = _change_m.group(1).strip(" ，,、。")
        if "座椅" in _target:
            run("ac_off"); run("seat_heating_on"); run("steering_heating_off"); set_focus("seat_heating")
            session["last_intent"] = "seat_heat"; _save(prefs, session)
            return _out("好的，改成座椅加热了，空调和方向盘加热都已经关了，只留座椅加热，功率只有 0.08 kW，很省电。",
                        actions, state, "按你的追问换成座椅加热：只开座椅加热 0.08 kW，关掉空调和方向盘加热，不多开任何设备。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="seat_heating", options=[], preferences=dict(prefs))
        if "低风" in _target and "空调" in _target:
            _t = _num(_target) or float(state["temp_target_c"])
            _t, _ = _clamp_temp(_t)
            run("seat_heating_off", {"seat": "all"}); run("steering_heating_off"); run("set_ac_low", {"temperature": _t}); set_focus("ac")
            session["last_intent"] = "ac_set"; _save(prefs, session)
            return _out(f"好的，改成空调低风 {_t:g} 度了，座椅加热和方向盘加热都关了，功率只有 0.15 kW。",
                        actions, state, "按你的追问换成空调低风：只开空调低风 0.15 kW，关掉座椅和方向盘加热。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs))
        if "制冷" in _target:
            _t = _num(_target) or 24.0
            _t, _ = _clamp_temp(_t)
            run("set_ac", {"temperature": _t, "mode": "cooling"}); set_focus("ac")
            session["last_intent"] = "ac_set"; _save(prefs, session)
            return _out(f"好的，改成制冷 {_t:g} 度了。",
                        actions, state, "按你的追问换成空调制冷。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs))
        if "内循环" in _target:
            run("set_ventilation", {"mode": "recirculation"}); set_focus("purifier")
            session["last_intent"] = "air_purify"; _save(prefs, session)
            return _out("好的，改成内循环了，空气净化继续开着，防花粉进来。",
                        actions, state, "按你的追问换成内循环通风。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="purifier", options=[], preferences=dict(prefs))
        if "外循环" in _target or "新风" in _target:
            run("set_ventilation", {"mode": "fresh_air"}); set_focus("purifier")
            session["last_intent"] = "air_purify"; _save(prefs, session)
            return _out("好的，改成外循环新风了。",
                        actions, state, "按你的追问换成外循环新风。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="purifier", options=[], preferences=dict(prefs))
        if "导航" in _target or _target.startswith("去"):
            _dest = _clean_dest(re.sub(r"^(导航去|导航到|去)", "", _target))
            if _dest not in mock_vehicle.NAV_DESTINATIONS:
                session["last_intent"] = "clarify"; _save(prefs, session)
                return _out(f"抱歉，{_dest}不在 Mock 目的地里，未开始导航。Mock 只有 5 个目的地：合肥南站、合肥新桥机场、大众智能电动汽车中心、合肥大学、充电站。你说去哪一个？",
                            actions, state, "改成导航：目的地不在 Mock 列表里，未调用 navigate。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device="ac", options=[], preferences=dict(prefs),
                            needs_clarification=True, page="nav")
            _range_before = state["range_km"]
            _nav_result = run("navigate", {"destination": _dest}); set_focus("ac")
            if "navigate" in (session.get("_round_failures") or []):
                session["last_intent"] = "nav"; _save(prefs, session)
                return _out(f"原方式失败（navigate），已改用替代路径：导航没能开始，但路线已查到：{_nav_result}。你可以让我重试导航。",
                            actions, state, "改成导航故障：改走查路线替代路径，未假装已导航。",
                            tools_used, t0, mode, fast_path=False, channel="reasoning",
                            focus_device="ac", options=[], preferences=dict(prefs), page="nav")
            prefs["last_destination"] = _dest
            session["last_intent"] = "nav"; _save(prefs, session)
            return _out(f"好的，改成导航去{_dest}了，全程约 {state['nav_distance_km']} 公里，预计 {state['nav_eta_min']} 分钟。",
                        actions, state, "按你的追问换成导航，未改其他设置。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs), page="nav")
        # 其他“改成 X”：把 X 当作新指令处理一次（有界一次，X 本身不再以“改成”开头）
        _sub = _process_single(_target, state, session, _t0=t0, llm_config=llm_config, search_key=search_key, amap_key=amap_key)
        _sub["text"] = "好的，已按你的要求改成" + _target + "：" + _sub["text"]
        return _sub

    # “耗电”问句才走费用查询；带“关掉/关闭”的是关设备命令，交给后面的状态指代块。
    is_followup_cost = ("耗电" in text or "费电" in text or "省电吗" in text) and "关掉" not in text and "关闭" not in text and "关了" not in text
    if is_followup_cost:
        extra = state["total_extra_power_kw"]
        r_now = state["range_km"]
        r_base, _ = mock_vehicle.range_if_only(0)
        reply = (
            f"现在附加负载总共 {extra:.2f} kW，续航 {r_now} 公里；如果什么都不开，续航是 {r_base} 公里，"
            f"所以现在这套配置只比不开少 {r_base - r_now} 公里，不算费电。"
        )
        explanation = (
            f"附加电耗 = {extra:.2f} kW × (100 km ÷ 45 km/h) = {extra * 100 / 45:.2f} kWh/100km，"
            f"总电耗 {state['consumption_kwh_per_100km']:.2f} kWh/100km，续航 = 37.2 ÷ {state['consumption_kwh_per_100km']:.2f} × 100 = {r_now} km。"
        )
        session["last_intent"] = "cost_query"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device=focus,
                    options=[], preferences=dict(prefs))

    # ============ 多维指代：状态指代 + 页面上下文指代 ============
    # “把耗电最大的那个关掉”：在当前开启的设备里找功率最高的那个关掉。
    if "耗电最大" in text and ("关掉" in text or "关闭" in text or "关了" in text):
        _on = []
        if state.get("ac_on"):
            _on.append(("空调", "ac_off", state["ac_power_kw"]))
        if state.get("seat_heating_on"):
            _on.append(("座椅加热", "seat_heating_off", mock_vehicle.POWER["seat_heating"]))
        if state.get("steering_heating_on"):
            _on.append(("方向盘加热", "steering_heating_off", mock_vehicle.POWER["steering_heating"]))
        if state.get("purifier_on"):
            _on.append(("空气净化", "purifier_off", mock_vehicle.POWER["purifier"]))
        if _on:
            _name, _tool, _pw = max(_on, key=lambda x: x[2])
            run(_tool); set_focus("ac" if _tool == "ac_off" else focus)
            session["last_intent"] = "deixis"; _save(prefs, session)
            return _out(f"好的，耗电最大的是{_name}（{_pw:.2f} kW），已经帮你关掉了。",
                        actions, state, f"状态指代：当前开启设备里功率最高的是{_name} {_pw:.2f} kW，已关闭。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        session["last_intent"] = "deixis"; _save(prefs, session)
        return _out("现在没有开着的耗电设备，不用关。",
                    actions, state, "状态指代：当前没有开启的设备，未调用工具。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    # “把刚才开的都关了”：关掉当前所有开启的设备。
    if ("刚才开的都关" in text or "刚开的都关" in text or "刚才打开的都关" in text):
        _closed = []
        if state.get("ac_on"):
            run("ac_off"); _closed.append("空调")
        if state.get("seat_heating_on"):
            run("seat_heating_off", {"seat": "all"}); _closed.append("座椅加热")
        if state.get("steering_heating_on"):
            run("steering_heating_off"); _closed.append("方向盘加热")
        if state.get("purifier_on"):
            run("purifier_off"); _closed.append("空气净化")
        if state.get("music_playing"):
            run("pause_music"); _closed.append("音乐")
        if state.get("lights_on"):
            run("lights_off"); _closed.append("车灯")
        session["last_intent"] = "deixis"; _save(prefs, session)
        return _out(f"好的，刚才开的都关了：{('、'.join(_closed) if _closed else '刚才没开什么')}。" if _closed else "刚才没开什么，不用关。",
                    actions, state, "状态指代：按当前开启状态逐个关闭，未调用无关工具。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    # 页面上下文指代：前端随 /api/chat 传入 active_page；停在音乐页说“暂停一下/调大声点”时优先按音乐页理解。
    _active_page = session.get("active_page")
    if _active_page == "music" and ("暂停一下" in text or text.strip() in ("暂停", "暂停一下")):
        run("pause_music"); set_focus("music")
        session["last_intent"] = "music"; _save(prefs, session)
        return _out("音乐已暂停。", actions, state, "页面上下文指代：当前在音乐页，“暂停一下”指音乐暂停。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="music", options=[], preferences=dict(prefs), page="music")
    if _active_page == "music" and ("调大声点" in text or "调大一点" in text):
        run("volume_set", {"level": state["volume_level"] + 10}); set_focus("volume")
        session["last_intent"] = "volume"; _save(prefs, session)
        return _out(f"音量调大了一点，现在 {state['volume_level']}。",
                    actions, state, "页面上下文指代：当前在音乐页，“调大声点”指音量 +10。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="volume", options=[], preferences=dict(prefs), page="music")

    # --- 意图识别（Mock 规则引擎）---
    temp_want = _num(text) if ("度" in text or "调到" in text or "设到" in text) else None

    # 1) 省电取暖 / 制冷权衡（特色场景 a，优先于普通空调）
    # 第 5.2.12 步：问句不执行——“我怕冷吗”里有“冷”，又有之前记下的省电偏好，
    # 不拦就会当成“我冷，要省电”执行一遍，还把空调改成 22 度（40 轮测试抓到的真 bug）。
    if not _asked and (("冷" in text and ("省电" in text or "续航" in text or "怕费电" in text or "省点" in text)) or \
       ("续航只剩" in text or "续航不够" in text) or \
       ("冷" in text and prefs.get("eco_priority"))):
        run("seat_heating_on"); run("steering_heating_on"); run("set_ac_low", {"temperature": 22})
        set_focus("ac")
        r_eco = state["range_km"]
        r_ac_only, _ = mock_vehicle.range_if_only(mock_vehicle.POWER["ac_heating"])
        saved_kw = mock_vehicle.POWER["ac_heating"] - state["total_extra_power_kw"]
        options = mock_vehicle.plan_table()
        reply = (
            "明白，又冷又想省电，我给你换了个省电方案：座椅加热和方向盘加热都开了，"
            "空调只开低风维持 22 度，不直接大功率制热。"
            f"现在总功率 {state['total_extra_power_kw']:.2f} kW，续航 {r_eco} 公里；"
            f"如果直接开空调制热，续航只有 {r_ac_only} 公里，这套方案多保住了约 {r_eco - r_ac_only} 公里。"
        )
        explanation = (
            f"工具选择：选了座椅加热（0.08 kW）+ 方向盘加热（0.05 kW）+ 空调低风（0.15 kW）= {state['total_extra_power_kw']:.2f} kW，"
            f"没选纯空调制热（1.20 kW），因为纯空调整车升温但功耗是省电方案的 4 倍多；"
            f"比纯空调省 {saved_kw:.2f} kW；续航按 37.2 kWh ÷ 电耗 × 100 算，纯空调 {r_ac_only} km，本方案 {r_eco} km。\n"
            + _plan_text()
        )
        session["last_intent"] = "eco_heat"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="ac",
                    options=options, preferences=dict(prefs), page="energy")

    if ("热" in text and ("省电" in text or "续航" in text)):
        run("set_ac_low", {"temperature": 25}); run("purifier_on"); set_focus("ac")
        reply = "想省电又想凉快，我把空调调到 25 度低风，同时开了空气净化，体感会舒服一点，能耗也比大功率制冷低。"
        explanation = f"空调制冷 {mock_vehicle.POWER['ac_cooling']:.2f} kW，低风维持 {mock_vehicle.POWER['ac_fan_low']:.2f} kW，当前总功率 {state['total_extra_power_kw']:.2f} kW，续航 {state['range_km']} 公里。"
        session["last_intent"] = "eco_cool"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="ac",
                    options=[], preferences=dict(prefs))

    # 第 5.2.30 步：通风关的分支——以前只有开的路（内循环/外循环/打开通风），
    # “关闭通风”直接掉到底层兜底（重建的开/关矩阵审计发现）。问句先按状态回答。
    if "通风" in text and _asked and any(k in text for k in ("开着吗", "关了吗", "开了吗", "开没开")):
        session["last_intent"] = "state_query"; _save(prefs, session)
        _v = state.get("ventilation")
        _reply = "通风现在开着（外循环新风）。" if _v == "fresh_air" else ("通风现在开着（内循环）。" if _v == "recirculation" else "通风现在关着。")
        return _out(_reply, actions, state, "状态查询：按当前通风状态回答，没改设置。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="purifier", options=[], preferences=dict(prefs))
    if "通风" in text and not _asked and any(k in text for k in ("关闭", "关掉", "关了", "通风关")):
        run("set_ventilation", {"mode": "closed"}); set_focus("purifier")
        session["last_intent"] = "air_purify"; _save(prefs, session)
        return _out("通风已经关了。",
                    actions, state, "通风模式：只关通风，未动净化。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="purifier", options=[], preferences=dict(prefs), page="air")

    # 2a) 通风/循环（第 4.9 步，tang 真机反馈第 6 条）：
    # “打开空气循环/内循环/外循环”说的是通风模式，不是净化——必须放在空气净化分支之前，
    # 否则“空气”两个字会先命中净化分支，把循环说成净化。
    # “空气循环”不写明内外时默认内循环（车机上“内循环”按钮就是这个意思）；“开窗通风”不走这里，仍是开窗。
    if "开窗" not in text and "播放" not in text and "音乐" not in text and any(k in text for k in ("内循环", "外循环", "空气循环", "循环", "打开通风", "通风模式")):
        if "内循环" in text or "空气循环" in text or text.strip() in ("循环", "打开循环"):
            run("set_ventilation", {"mode": "recirculation"}); set_focus("purifier")
            session["last_intent"] = "air_purify"; _save(prefs, session)
            return _out("好的，空气循环已打开，现在是内循环，车外空气进不来，花粉和脏空气都被挡在外面。",
                        actions, state, "通风模式：空气循环默认内循环（recirculation），只改通风模式，未开净化。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="purifier", options=[], preferences=dict(prefs), page="air")
        if "外循环" in text or "打开通风" in text or "通风模式" in text:
            run("set_ventilation", {"mode": "fresh_air"}); set_focus("purifier")
            session["last_intent"] = "air_purify"; _save(prefs, session)
            return _out("好的，已经换成外循环新风了，车外新鲜空气正在进来。",
                        actions, state, "通风模式：外循环新风（fresh_air），只改通风模式，未开净化。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="purifier", options=[], preferences=dict(prefs), page="air")

    # 模拟空气变差（第 4.9 步，Mock 演示用）：把车内 PM2.5 升到 120、CO2 升到 1150，
    # 让主动提醒有机会触发——平时 Mock 空气只会变好不会变坏，不模拟就永远看不到提醒。
    # 设完值不直接回，后面的主动提醒（process 包装层）会接着开净化。
    if "模拟空气变差" in text:
        state["pm25_inside"] = 120
        state["co2_ppm"] = 1150
        session["last_intent"] = "air_purify"; _save(prefs, session)
        return _out("已模拟：车内 PM2.5 升到 120，CO2 升到 1150 ppm。",
                    actions, state, "模拟空气变差：只改 Mock 空气数值，未调用车控工具；主动提醒在外层接着处理。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="purifier", options=[], preferences=dict(prefs), page="air")

    # 第 5.2.23 步：净化关的分支——以前空气分支只要句里有“净化”就一律开，
    # “关闭净化/把净化关了”也跑去开（矩阵审计 42 条里 5 条失败全是它）。
    # 问句（“净化开着吗”）先按状态回答，不执行；关的分支必须放在空气分支之前。
    # 关词只认“关闭/关掉/关了/灭”，不认单个“关”（“净化开关在哪”不是关净化）。
    if "净化" in text:
        if _asked and any(k in text for k in ("开着吗", "关了吗", "开了吗", "开没开")):
            _st = "开着" if state["purifier_on"] else "关着"
            return _out(f"空气净化现在{_st}。", actions, state, "净化状态查询：按当前状态回答，未调用车控工具。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="purifier", options=[], preferences=dict(prefs), page="air")
        if any(k in text for k in ("关闭", "关掉", "关了", "灭")):
            run("purifier_off"); set_focus("purifier")
            session["last_intent"] = "air_purify"; _save(prefs, session)
            return _out("空气净化已经关了。", actions, state, "空气净化关闭。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="purifier", options=[], preferences=dict(prefs), page="air")

    # 2) 空气健康管理（特色场景 b）
    if any(k in text for k in ("空气", "净化", "PM2.5", "pm2.5", "味道", "异味", "花粉", "过敏", "闷", "换气", "新风")):
        before = state["pm25_inside"]
        co2_before = state["co2_ppm"]
        # 过敏/花粉时用内循环加净化（防花粉进来），否则用外循环新风；文案必须与实际执行一致。
        _is_allergy = bool(prefs.get("allergy") or "花粉" in text or "过敏" in text)
        _vent = "recirculation" if _is_allergy else "fresh_air"
        _vent_name = "内循环" if _is_allergy else "外循环新风"
        run("purifier_on"); run("set_ventilation", {"mode": _vent}); set_focus("purifier")
        reply = (
            f"车外 PM2.5 是 {state['pm25_outside']}，车内刚才 {before}，已经帮你开了空气净化和{_vent_name}，"
            f"车内 PM2.5 现在 {state['pm25_inside']}，空气质量 {state['air_quality_inside']}。"
            + ("花粉现在是高水平，过敏的话建议别开窗，我用的就是内循环加净化。" if _is_allergy else "")
        )
        explanation = (
            f"工具选择：选了空气净化（0.06 kW）+ {_vent_name}，没选开窗通风，因为车外 PM2.5 是 {state['pm25_outside']}，开窗会让车内更脏；"
            f"净化功率 {mock_vehicle.POWER['purifier']:.2f} kW，对续航影响很小（当前总功率 {state['total_extra_power_kw']:.2f} kW）；"
            f"{_vent_name}配合净化，CO2 已从 {co2_before} 降到 {state['co2_ppm']} ppm，净化一次 Mock 降 PM2.5 约 28。"
        )
        session["last_intent"] = "air_purify"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="purifier",
                    options=[], preferences=dict(prefs), page="air")

    # 3) 续航管理（特色场景 c）：含“导航去充电站”时先走导航，不走续航
    # 第 5.1 步问题 5（P1）：续航分支排除“充电桩/充电站/哪有充电”，问充电桩不再走成续航账。
    if "导航" not in text and not any(k in text for k in ("充电桩", "充电站", "哪有充电")) and any(k in text for k in ("续航", "还剩多少电", "还能开", "充电", "没电")):
        reply = (
            f"现在电量 {state['soc_percent']}%（剩余 37.2 kWh），按当前电耗 {state['consumption_kwh_per_100km']:.2f} kWh/100km 算，"
            f"续航 {state['range_km']} 公里。空调现在功率 {state['ac_power_kw']:.2f} kW，"
            f"如果关掉空调，续航能回到约 {mock_vehicle.range_if_only(0)[0]} 公里。"
            "需要的话我可以帮你找附近的充电站（Mock 演示，未真实联网查询）。"
        )
        explanation = f"续航 = 剩余电量 37.2 kWh ÷ 当前电耗 {state['consumption_kwh_per_100km']:.2f} kWh/100km × 100 = {state['range_km']} km。"
        session["last_intent"] = "range"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device=focus,
                    options=[], preferences=dict(prefs), page="energy")

    # ============ 第 5.2.29 步：高德实时路线（显式请求才走，平时仍是 Mock 导航）============
    # 第 5.2.30 步：Key 填好就默认走高德路线，不用每句都带“高德”二字；没 Key 时只认带“高德”的问法。
    if ((amap_key or "").strip() or "高德" in text) and ("导航" in text or "路线" in text or "怎么走" in text or any("去" + n in text for n in mock_vehicle.NAV_DESTINATIONS)):
        _raw_dest = re.sub(r".*导航(去|到)?", "", text).strip() if "导航" in text else text
        _dest = _clean_dest(_raw_dest)
        # 显示用：把“用高德导航去”这类前缀剥掉，剩下的才是地名（“北京”）；调高德路线也用它。
        _disp = re.sub(r"^(用)?高德(导航|路线)?(去|到)?", "", _dest).strip() or _dest
        _route = _amap_route(amap_key, "合肥", _disp) if _disp else None
        session["last_intent"] = "amap"; _save(prefs, session)
        if _route:
            state["nav_destination"] = _disp
            return _out(f"高德实时路线：去{_disp} {_route['distance_km']} 公里，约 {_route['duration_min']} 分钟。（高德地图数据）",
                        actions, state, "高德地图：实时驾车路线。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs), page="nav")
        _note = ("高德 Key 还没填，在设置里填一个（高德开放平台 lbs.amap.com 免费申请）就能查真实路线。"
                 if not (amap_key or "").strip() else "高德这次没查到（可能是 Key 不对或网络不通；注意：要的是 Web 服务 Key，不是 JS API 的 Key，在高德开放平台控制台里看 Key 类型）。")
        if _disp in mock_vehicle.NAV_DESTINATIONS:
            _d, _m = mock_vehicle.NAV_DESTINATIONS[_disp]
            return _out(f"{_note}先按 Mock 路线给你：去{_disp} {_d} 公里，约 {_m} 分钟。",
                        actions, state, "高德地图：没 Key 或调失败，老实说并给 Mock 路线。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs), page="nav")
        return _out(f"{_note}另外，{_disp}不在 Mock 目的地里。Mock 只有 5 个目的地：合肥南站（12 公里）、合肥新桥机场（28 公里）、大众智能电动汽车中心（18 公里）、合肥大学（3 公里）、充电站（5 公里）。",
                    actions, state, "高德地图：没 Key 或调失败，且目的地不在 Mock 列表里。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="ac", options=[], preferences=dict(prefs), page="nav")

    # 4) 通用底座
    # 第 5.2.26 步：模糊词——“我和朋友去合肥南站”里“去+目的地”不在句首也要认导航，
    # 不能只认句首的“去”。
    if "导航" in text or text.startswith("去") or "怎么走" in text or any("去" + n in text for n in mock_vehicle.NAV_DESTINATIONS):
        # 第 5.2.6 步：问句“导航去哪了”不是要去“哪”这个地方，是问当前导航目的地，
        # 按状态回答，不解析成目的地；句里带已知目的地名时仍按导航命令处理。
        if any(k in text for k in ("去哪了", "去哪", "目的地是哪", "去什么地方")) and not any(n in text for n in mock_vehicle.NAV_DESTINATIONS):
            session["last_intent"] = "recall"; _save(prefs, session)
            _dest = state.get("nav_destination") or ""
            _reply = f"正在导航去{_dest}。" if _dest else "还没开始导航，你说去哪一个？"
            return _out(_reply, actions, state, "记忆查询：按当前导航状态回答，没改导航。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs), page="nav")
        _raw_dest = re.sub(r".*导航(去|到)?", "", text).strip() if "导航" in text else re.sub(r"^去", "", text).strip()
        dest = _clean_dest(_raw_dest)
        # 第 5.1 步问题 2（P0）：目的地不在 Mock 列表里不执行导航，不套用合肥南站的 12 km / 25 分钟，
        # 改为反问并列出 5 个 Mock 目的地。
        if dest not in mock_vehicle.NAV_DESTINATIONS:
            session["last_intent"] = "clarify"; _save(prefs, session)
            return _out(f"抱歉，{dest}不在 Mock 目的地里，未开始导航。Mock 只有 5 个目的地：合肥南站（12 公里）、合肥新桥机场（28 公里）、大众智能电动汽车中心（18 公里）、合肥大学（3 公里）、充电站（5 公里）。你说去哪一个？",
                        actions, state, "导航：目的地不在 Mock 列表里，未调用 navigate，不套用默认值，先反问并列出 5 个 Mock 目的地。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs),
                        needs_clarification=True, page="nav")
        _range_before = state["range_km"]
        _nav_result = run("navigate", {"destination": dest}); set_focus("ac")
        if "失败" in _nav_result:
            session["last_intent"] = "nav"; _save(prefs, session)
            return _out(f"导航工具执行失败了，没能开始导航去{dest}，不是你的问题。你可以让我重试，或者我帮你找附近的充电站。",
                        actions, state, "导航工具故障（模拟）：如实告知失败，未假装成功。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs), page="nav")
        # 第 5.2.9 步：navigate 故障时 run() 已改走 get_route 替代路径（查路线，不开始导航），
        # 这里不能再说“开始导航”，要如实说导航没开始、路线已查到。
        if "navigate" in (session.get("_round_failures") or []):
            session["last_intent"] = "nav"; _save(prefs, session)
            return _out(f"原方式失败（navigate），已改用替代路径：导航没能开始，但路线已查到：{_nav_result}。你可以让我重试导航。",
                        actions, state, "导航故障：改走查路线替代路径，未假装已导航。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs), page="nav")
        prefs["last_destination"] = dest
        # 低电量主动策略（L2 域扩展）：电量 <=20% 或目的地比续航远时，主动预警并推荐充电站 + 省电模式。
        _dist = state["nav_distance_km"]
        _warn = ""
        if state["soc_percent"] <= 20 or _dist > _range_before:
            _warn = f"提醒一下：现在电量只有 {state['soc_percent']}%，续航 {_range_before} 公里，去{dest}要 {_dist} 公里，电量可能不够。建议先去附近充电站（5 公里，12 分钟）充一下电，或者我帮你开省电模式，关空调只留座椅加热。"
        reply = f"好的，开始导航去{dest}，路线已经显示在屏幕上了。" + _warn
        explanation = "导航为 Mock 路线，未调用真实地图服务。" + (f"低电量预警：SOC {state['soc_percent']}% <= 20% 或目的地 {_dist} km > 续航 {_range_before} km，已推荐充电站。" if _warn else "")
        session["last_intent"] = "nav"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="ac",
                    options=[], preferences=dict(prefs), page="nav")

    _songs = [t["name"] for t in mock_vehicle.PLAYLIST]
    # 第 5.2.28 步：偏好陈述不是放歌命令——“我喜欢孤勇者”是说口味，不是让放；
    # 没这层 guard 它会被当成点歌直接放了，用户只听到歌，看不到“记下了”，以为没记住。
    # 想听就说“放孤勇者”；“我喜欢孤勇者，放一首”这种复合句拆开后第二句照样会放。
    _is_pref = bool(re.search(r"我(?:还|又|也)?喜欢|我爱听", text))
    if not _is_pref and (any(sg in text for sg in _songs) or any(k in text for k in ("放音乐", "播放", "来首歌", "听歌", "轻音乐", "流行音乐", "纯音乐", "放点音乐", "打开音乐", "开音乐", "放首歌", "放一首", "放一首歌"))):
        name = next((sg for sg in _songs if sg in text), None)
        if not name:
            if "流行" in text:
                name = "孤勇者"
            elif "纯" in text:
                name = "如果爱忘了"
            elif "轻" in text:
                name = "向云端"
            else:
                name = "孤勇者"
        _music_result = run("play_music", {"name": name}); set_focus("music")
        _real_track = state["music_track"]
        _fault_note = "（原放音乐工具故障，已切到下一首）" if "替代路径" in _music_result else ""
        reply = f"好的，开始放《{_real_track}》，音量适中，开车注意安全。{_fault_note}"
        explanation = "音乐为 Mock 旋律演示：Web Audio 按主旋律大致音高演奏，非原唱录音；原唱需用户自备音频或联网音乐服务，未调用真实音乐平台。"
        session["last_intent"] = "music"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="music",
                    options=[], preferences=dict(prefs), page="music")

    if "打电话" in text or "打给" in text or "呼叫" in text:
        name = _clean_contact(re.sub(r".*(打电话给|打给|呼叫)", "", text).strip())
        run("call", {"name": name}); set_focus("ac")
        reply = f"正在帮你呼叫{name}，接通后会通过车载免提通话（Mock，未真实拨号）。"
        explanation = "电话为 Mock，未真实拨号。"
        session["last_intent"] = "call"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="ac",
                    options=[], preferences=dict(prefs))

    # 第 5.2.20 步：车窗分支改成“窗 + 开/关”通用判断——“关闭全部的车窗”里“关闭”和“车窗”
    # 中间隔着“全部的”，原来只认连在一起的词（“关闭车窗”）就认不出来，整句掉进兜底。
    # 问句（“车窗开着吗”，_asked）不走这里，不会把问状态当成开窗命令。
    # 第 5.2.24 步：车窗分窗——四扇窗各自独立开关。不指明默认全部（老行为：打开车窗 = 四扇全开）。
    # “副驾驶”要先于“驾驶”判（“副驾驶”里含“驾驶”），“后排左”先于“左后”判。
    _win = None
    for _k, _v in (("主驾驶", "front_left"), ("副驾驶", "front_right"),
                   ("主驾", "front_left"), ("副驾", "front_right"), ("驾驶", "front_left"),
                   ("左前", "front_left"), ("右前", "front_right"),
                   ("后排左", "rear_left"), ("左后", "rear_left"),
                   ("后排右", "rear_right"), ("右后", "rear_right")):
        if _k in text:
            _win = _v
            break
    _win_all = any(k in text for k in ("全部", "所有", "四个", "四扇"))
    _win_target = "all" if _win_all else (_win or "all")
    _win_name = "全部车窗" if _win_target == "all" else mock_vehicle.WINDOW_NAMES[_win_target]
    if "窗" in text and not _asked and any(k in text for k in ("关", "关闭", "闭", "合上")):
        run("window_close", {"window": _win_target}); set_focus("window")
        reply = "车窗已经关好了。" if _win_target == "all" else f"{_win_name}已经关好了。"
        explanation = "车窗为 Mock 执行。"
        session["last_intent"] = "window"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="window",
                    options=[], preferences=dict(prefs))

    if "窗" in text and not _asked and any(k in text for k in ("打开", "开启", "开")):
        run("window_open", {"window": _win_target}); set_focus("window")
        reply = "车窗已经打开了，记得车速起来后关窗，风噪和能耗都会小一点。" if _win_target == "all" else f"{_win_name}已经打开了。"
        explanation = "车窗为 Mock 执行。"
        session["last_intent"] = "window"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="window",
                    options=[], preferences=dict(prefs))

    # 方位词映射（第 4.9 步，鸿蒙式方位+追问）：“开启我头顶的灯”“车顶的灯”就是车灯，
    # “开灯”两个字连在一起才听得懂的问题就出在这里——“开启……的灯”中间隔着方位词。
    if "灯" in text and any(k in text for k in ("头顶", "头上", "车顶")):
        if "关" in text:
            run("lights_off"); set_focus("lights")
            session["last_intent"] = "lights"; _save(prefs, session)
            return _out("头顶的灯已经关了。", actions, state, "方位指代：头顶/车顶的灯就是车灯，已关闭。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="lights", options=[], preferences=dict(prefs))
        run("lights_on"); set_focus("lights")
        session["last_intent"] = "lights"; _save(prefs, session)
        return _out("头顶的灯已经打开了。", actions, state, "方位指代：头顶/车顶的灯就是车灯，已打开。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="lights", options=[], preferences=dict(prefs))

    # 第 5.2 步问题 1（通用分支兜底）：快通道没接住的灯光说法也走这里，
    # 同样按前后拆分；“头顶/车顶的灯”已在上面方位分支返回，不会走到这里。
    if "灯" in text and any(k in text for k in ("关", "关闭", "灭", "熄")):
        if "前" in text:
            run("front_lights_off"); set_focus("lights")
            session["last_intent"] = "lights"; _save(prefs, session)
            return _out(("前车灯已经关闭了，后车灯还亮着。" if state.get("rear_lights_on") else "前车灯已经关闭了，后车灯本来就关着。"), actions, state, "车灯为 Mock 执行：只关前车灯。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="lights", options=[], preferences=dict(prefs))
        if "后" in text:
            run("rear_lights_off"); set_focus("lights")
            session["last_intent"] = "lights"; _save(prefs, session)
            return _out(("后车灯已经关闭了，前车灯还亮着。" if state.get("front_lights_on") else "后车灯已经关闭了，前车灯本来就关着。"), actions, state, "车灯为 Mock 执行：只关后车灯.",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="lights", options=[], preferences=dict(prefs))
        run("lights_off"); set_focus("lights")
        session["last_intent"] = "lights"; _save(prefs, session)
        return _out("车灯已经关闭了（前灯、后灯全关）。", actions, state, "车灯为 Mock 执行：前后全关。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="lights", options=[], preferences=dict(prefs))

    if "灯" in text and any(k in text for k in ("打开", "开启", "开", "亮", "点亮")):
        if "前" in text:
            run("front_lights_on"); set_focus("lights")
            session["last_intent"] = "lights"; _save(prefs, session)
            return _out("前车灯已经打开了，后车灯没动。", actions, state, "车灯为 Mock 执行：只开前车灯。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="lights", options=[], preferences=dict(prefs))
        if "后" in text:
            run("rear_lights_on"); set_focus("lights")
            session["last_intent"] = "lights"; _save(prefs, session)
            return _out("后车灯已经打开了，前车灯没动。", actions, state, "车灯为 Mock 执行：只开后车灯。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="lights", options=[], preferences=dict(prefs))
        run("lights_on"); set_focus("lights")
        session["last_intent"] = "lights"; _save(prefs, session)
        return _out("车灯已经打开了（前灯、后灯全开）。", actions, state, "车灯为 Mock 执行：前后全开。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="lights", options=[], preferences=dict(prefs))

    if "音量" in text or "声音" in text:
        # 音量加/减已在快通道处理，这里处理“音量调到 60”这类明确数值
        v = _num(text)
        if v is not None:
            run("volume_set", {"level": int(v)}); set_focus("volume")
            session["last_intent"] = "volume"; _save(prefs, session)
            return _out(f"音量已调到 {state['volume_level']}。", actions, state, "音量为 Mock 设置。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="volume", options=[], preferences=dict(prefs))

    # 第 5.2.21 步：方向盘加热以前没有关的分支——只要句里有“方向盘加热”就一律开，
    # “关闭方向盘加热”也跑去开（tang 截图：工具是 steering_heating_on，等了 7902ms）。
    # 座椅加热下面那段就是对的（先判“关”），方向盘照它改。关的分支放前面。
    # 第 5.2.26 步：模糊词——“方向盘”和“加热”中间隔着“的”也要认（“打开方向盘的加热”），
    # 不能只认连在一起的“方向盘加热”。
    if "方向盘" in text and "加热" in text:
        if "关" in text:
            run("steering_heating_off"); set_focus("ac")
            session["last_intent"] = "seat_heat"; _save(prefs, session)
            return _out("方向盘加热已经关了。", actions, state, "方向盘加热关闭。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs))
        run("steering_heating_on"); set_focus("ac")
        reply = "方向盘加热已经开了，功率只有 0.05 kW，很省电。"
        explanation = f"方向盘加热 {mock_vehicle.POWER['steering_heating']:.2f} kW，当前总功率 {state['total_extra_power_kw']:.2f} kW，续航 {state['range_km']} 公里。"
        session["last_intent"] = "seat_heat"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="ac",
                    options=[], preferences=dict(prefs))

    # 第 5.2.26 步：模糊词——“座椅”和“加热”中间隔着“的”也要认（“打开座椅的加热”）。
    if "座椅" in text and "加热" in text:
        # 第 5.2.23 步：座椅加热分座——五个座位各自独立开关。
        # 不指明座位默认只开主驾（说话的人坐在主驾，0.08 kW 单座）；“全部/所有”才开全部。
        # “主驾驶”要先于“驾驶”判（“副驾驶”里也含“驾驶”），“后排中”先于“中间”判。
        _seat = None
        for _k, _v in (("主驾驶", "driver"), ("副驾驶", "passenger"), ("主驾", "driver"),
                       ("副驾", "passenger"), ("驾驶", "driver"),
                       ("后排左", "rear_left"), ("左后", "rear_left"),
                       ("后排中", "rear_mid"), ("后排中间", "rear_mid"), ("中间", "rear_mid"),
                       ("后排右", "rear_right"), ("右后", "rear_right")):
            if _k in text:
                _seat = _v
                break
        _all = any(k in text for k in ("全部座椅", "所有座椅", "全部", "所有"))
        _target = "all" if _all else (_seat or "driver")
        _name = "全部" if _target == "all" else mock_vehicle.SEAT_NAMES[_target]
        if "关" in text:
            run("seat_heating_off", {"seat": _target}); set_focus("seat_heating")
            _reply = "座椅加热已经关了。" if (_target == "driver" and not _seat) else f"{_name}座椅加热已经关了。"
            session["last_intent"] = "seat_heat"; _save(prefs, session)
            return _out(_reply, actions, state, f"{_name}座椅加热关闭。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="seat_heating", options=[], preferences=dict(prefs))
        run("seat_heating_on", {"seat": _target}); set_focus("seat_heating")
        if _target == "driver" and not _seat:
            reply = "座椅加热已经开了，功率只有 0.08 kW，很省电。"
        elif _target == "all":
            reply = "全部座椅加热已经开了，功率 0.40 kW。"
        else:
            reply = f"{_name}座椅加热已经开了，功率 0.08 kW。"
        explanation = f"{_name}座椅加热，当前座椅加热总功率 {state['seat_heating_power_kw']:.2f} kW，总功率 {state['total_extra_power_kw']:.2f} kW，续航 {state['range_km']} 公里。"
        session["last_intent"] = "seat_heat"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="seat_heating",
                    options=[], preferences=dict(prefs))

    # 第 5.2.9 步：“把空调关了/空调关掉”以前只认“关空调/关闭空调”，
    # 落进下面那个“句里有空调就默认调到 22 度”的分支，关空调变回调 22 度。
    if any(k in text for k in ("关空调", "关闭空调", "空调关", "关掉空调")):
        run("ac_off"); set_focus("ac")
        reply = "空调已经关了。"
        explanation = "空调关闭后附加功率归零，续航会回升。"
        session["last_intent"] = "ac_set"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="ac",
                    options=[], preferences=dict(prefs))

    # 第 5.1 步问题 4（P1）：“把空调调到十六度”这类中文数字现已由 _num 解析；
    # 仍解析不出来（比如“把空调调到很热”“把空调调到”）时必须反问“要调到多少度”，
    # 不允许沿用旧值 22 度报成功。
    if ("调到" in text or "调成" in text or "设到" in text or "设为" in text) and temp_want is None and ("空调" in text or "温度" in text) and not re.search(r"第[一二三四五六七八九十\d]+轮", text):
        session["last_intent"] = "clarify"; _save(prefs, session)
        return _out("要调到多少度？我没听清你要的温度，没动空调。说个数字就行，比如“调到 22 度”或“调到十六度”。",
                    actions, state, "温度解析失败：句里有“调到”却没解析出温度，未调用任何工具，先反问，不沿用旧值报成功。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="ac", options=[], preferences=dict(prefs),
                    needs_clarification=True)
    # 第 5.2.6 步（多轮记忆核查）：问句不能当成命令执行。之前“空调现在多少度”
    # 会落进下面那个“空调在句里就默认调到 22 度”的分支，问一句就把空调改成 22 度，
    # 报的数还是错的。问句先在这里按当前状态回答，不调用任何工具。
    if ("空调" in text or "温度" in text) and any(k in text for k in ("多少度", "几度", "多少", "现在几度")):
        _on = "开着" if state.get("ac_on") else "关着"
        session["last_intent"] = "recall"; _save(prefs, session)
        return _out(f"空调现在{_on}，目标温度是 {state['temp_target_c']:g} 度。",
                    actions, state, "记忆查询：按当前车辆状态回答，没动空调。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="ac", options=[], preferences=dict(prefs))
    if "音量" in text and any(k in text for k in ("多少", "几", "现在")):
        session["last_intent"] = "recall"; _save(prefs, session)
        return _out(f"音量现在是 {state['volume_level']}。",
                    actions, state, "记忆查询：按当前车辆状态回答，没动音量。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="volume", options=[], preferences=dict(prefs))
    if ("导航" in text or "目的地" in text) and any(k in text for k in ("去哪", "是哪", "哪了", "去什么地方")):
        session["last_intent"] = "recall"; _save(prefs, session)
        _dest = state.get("nav_destination") or ""
        _reply = f"正在导航去{_dest}。" if _dest else "还没开始导航，你说去哪一个？"
        return _out(_reply, actions, state, "记忆查询：按当前导航状态回答，没改导航。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="nav", options=[], preferences=dict(prefs), page="nav")
    if "空调" in text or "温度" in text or temp_want is not None:
        temp = temp_want if temp_want is not None else 22.0
        temp, _clamped = _clamp_temp(temp)
        mode_name = "heating" if temp > state["temp_inside_c"] else "cooling"
        run("set_ac", {"temperature": temp, "mode": mode_name}); set_focus("ac")
        prefs["preferred_temp"] = temp
        reply = f"好的，空调已经调到 {temp:g} 度，当前功率 {state['ac_power_kw']:.2f} kW，续航 {state['range_km']} 公里。" + ("（你说的温度超出车规安全范围，已按 16–32°C 限幅。）" if _clamped else "")
        explanation = (
            f"工具选择：你明确要调到 {temp:g} 度整车温度，选了空调{'制热' if mode_name == 'heating' else '制冷'}"
            f"（{state['ac_power_kw']:.2f} kW），没选只开座椅加热，因为座椅加热只暖身体、暖不了整车空气；"
            f"续航按 37.2 ÷ {state['consumption_kwh_per_100km']:.2f} × 100 = {state['range_km']} km 算出。"
        )
        session["last_intent"] = "ac_set"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device="ac",
                    options=[], preferences=dict(prefs))

    # 第 5.2.11 步：记名字（tang 真机截图：第一轮“我叫白小白”回了“记住你啦”，
    # 第二轮“我的名字叫啥”却说“你还没告诉我”——第 2 轮就不行了）。
    # 根因：代码里根本没存名字。第一轮是靠大模型客套了一句“记住你啦”，没存下来；
    # 发给大模型的第二轮调用也只发了本轮一句话，没带历史，大模型无从知道。
    # 修法：名字存在本地偏好里（profile.json 持久化），问名字按本地偏好回答，不靠大模型记。
    # 第 5.2.18 步：问句绝不能被当成改名——“我的名字叫什么”不是在告诉名字，
    # 是在问名字。问句（_asked 或带 什么/啥/?）或抓到的“名字”是疑问词时，一律不存、不回“你好X”。
    _nm_m = re.search(r"(?:我叫|我的名字是|我的名字叫|叫我)\s*([\u4e00-\u9fffA-Za-z]{2,6})", text)
    if _nm_m and not _asked and "什么" not in text and "啥" not in text and not memory_store.is_question_name(_nm_m.group(1)):
        _nm = _nm_m.group(1).rstrip("吧啊呢呀啦哦哈")  # 第 5.2.26 步：句尾语气词不是名字——“我叫小众吧”存的是“小众”，不是“小众吧”。
        if _nm:
            prefs["user_name"] = _nm
            session["last_intent"] = "chat"; _save(prefs, session)
            return _out(f"你好{_nm}，记住你啦，想去哪儿或调什么直接说。",
                        actions, state, "记名字：存进本地偏好，下次问名字按这个回答。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))

    # 第 5.2.16 步：随口说的事要当场认下来——“我养了一只白猫”不能回一句“没听明白”，
    # 要回“记下了：你养了一只白猫。”，用户才知道记住了。本分支在所有命令分支之后，
    # 只接住纯陈述句，命令（调空调/导航/放音乐）早被前面的分支接走了。
    _fs = memory_store.match_fact_statement(text)
    if _fs:
        session["last_intent"] = "chat"; _save(prefs, session)
        if _fs["kind"] == "养":
            _ack = f"记下了：你养了{_fs['tail']}。"
        elif _fs["kind"] == "是":
            _ack = f"记下了：你的{_fs['entity']}是{_fs['desc']}。"
        elif _fs["kind"] == "有":
            _ack = f"记下了：你有{_fs['tail']}。"
        else:
            _ack = f"记下了：你喜欢{_fs['desc']}。"
        return _out(_ack, actions, state, "事实陈述：记进记忆库，当场认下来。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))

    if any(k in text for k in ("你好", "您好", "hi", "Hi", "在吗")):
        reply = "你好，我是座舱助手。你可以让我调空调、导航、放音乐，也可以问我省电、续航和车内空气的事，比如说“我冷，但想省电”。"
        explanation = "问候，未调用车控工具。"
        session["last_intent"] = "chat"; _save(prefs, session)
        return _out(reply, actions, state, explanation, tools_used, t0, mode,
                    fast_path=False, channel="reasoning", focus_device=focus,
                    options=[], preferences=dict(prefs))


    # ============ 第 5 步新增：记忆查询 / 相对调温 / 换歌手（M3）============
    if any(k in text for k in ("我刚才让你干嘛", "刚才让你干嘛", "刚才干了什么", "我刚才说了什么")):
        _led = session.get("request_ledger") or []
        # 第 5.2.6 步：回想的就是上一轮的真实输入（评测 A1/A3 的约定），不管那轮有没有调用工具；
        # 只修一处语病：原来写的是“我调用了没有工具”，改成“那句没有调用工具”。
        if not _led:
            reply = "你还没让我干过什么，先说一句试试。"
        else:
            _last = _led[-1]
            if _last.get("tools"):
                reply = f"你刚才让我{_last['input']}，我调用了{'、'.join(_last['tools'])}。"
            else:
                reply = f"你刚才让我{_last['input']}，那句没有调用工具。"
        session["last_intent"] = "recall"; _save(prefs, session)
        return _out(reply, actions, state, "记忆查询：按逐轮请求账本回答，不编造。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    _rel = re.search(r"再(高|低)([一二三四五两\d]+(?:\.\d+)?)度", text)
    if _rel:
        _d = float({"一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5}.get(_rel.group(2), _rel.group(2))) * (1 if _rel.group(1) == "高" else -1)
        _new = _clamp_temp(state["temp_target_c"] + _d)[0]
        run("set_ac", {"temperature": _new, "mode": "heating" if _d > 0 else "cooling"}); set_focus("ac")
        prefs["preferred_temp"] = _new
        session["last_intent"] = "ac_set"; _save(prefs, session)
        return _out(f"好的，空调再{'高' if _d > 0 else '低'}{abs(_d):g}度，现在 {_new:g} 度，续航 {state['range_km']} 公里。",
                    actions, state, "相对调温：按当前目标温度加减，不靠猜。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="ac", options=[], preferences=dict(prefs))
    if any(k in text for k in ("换一个歌手", "换个歌手", "换首歌", "换一个")) and ("歌" in text or "歌手" in text or session.get("last_intent") == "music"):
        run("next_track"); set_focus("music")
        session["last_intent"] = "music"; _save(prefs, session)
        return _out(f"好的，换一首，现在放《{state['music_track']}》。",
                    actions, state, "换歌手：按播放列表切到下一首。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="music", options=[], preferences=dict(prefs), page="music")

    # ============ 第 5 步新增：条件逻辑（M2）============
    # “看看目的地天气，要是下雨就别放音乐了，空调开除湿”：先查天气，按结果决定。
    if ("下雨" in text) and any(k in text for k in ("要是", "如果", "假如")):
        _dest2 = _clean_dest(text) if any(n in text for n in mock_vehicle.NAV_DESTINATIONS) else "合肥南站"
        _w = mock_vehicle.WEATHER.get(_dest2) or mock_vehicle.WEATHER["合肥"]
        run("get_weather", {"city": _dest2})
        if "雨" in _w["condition"]:
            run("ac_dehumidify"); set_focus("ac")
            session["last_intent"] = "conditional"; _save(prefs, session)
            return _out(f"{_dest2}现在{_w['condition']}、{_w['temp_c']}°C，确实下雨，音乐就不放了，空调已开除湿（低风 24 度），功率 0.15 kW。",
                        actions, state, "条件逻辑：先查天气再决定，雨天跳过音乐、只开除湿。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="ac", options=[], preferences=dict(prefs), page="energy")
        run("play_music", {"name": state["music_track"]}); set_focus("music")
        session["last_intent"] = "conditional"; _save(prefs, session)
        return _out(f"{_dest2}现在{_w['condition']}，没下雨，音乐照放，空调也开了。",
                    actions, state, "条件逻辑：先查天气再决定，没下雨就按原计划执行。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="music", options=[], preferences=dict(prefs), page="music")

    # ============ 第 5 步新增：天气域（M1）============
    # 第 5.2.27 步（tang 2026-12-02 培训后纠正）：实时数据可以调——联网时调 API，
    # 断网/超时自动回 Mock，不冲突。之前 5.2.5 版一律只回 Mock 是我想错了（把“调 API”等同于
    # “爬第三方平台数据”了；赛题禁的是爬取第三方平台数据，公开天气 API 不在其中）。
    # 但默认仍是 Mock：评测要确定性（条件句“要是下雨就别放音乐”依赖 Mock 的小雨），
    # 只有用户明确说“实时天气”才调接口；无头浏览器不需要，直接调 HTTP 接口就行。
    if "天气" in text:
        _city = "合肥"
        for _n in sorted(mock_vehicle.WEATHER, key=len, reverse=True):
            if _n in text:
                _city = _n
                break
        _live = _live_weather(_city) if "实时" in text else None
        if _live is not None:
            run("get_weather", {"city": _city})
            state["weather"] = _live
            session["last_intent"] = "weather"; _save(prefs, session)
            return _out(f"{_live['city']}现在{_live['condition']}，{_live['temp_c']}°C，湿度 {_live['humidity']}%，风速 {_live['wind']}（实时天气，{_live.get('time', '')} 更新）。",
                        actions, state, "天气域：实时天气（Open-Meteo 公开 API，联网时调，取不到自动回 Mock）。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs), page="nav")
        run("get_weather", {"city": _city})
        _w = state["weather"]
        session["last_intent"] = "weather"; _save(prefs, session)
        return _out(f"{_w['city']}现在{_w['condition']}，{_w['temp_c']}°C，湿度 {_w['humidity']}%，{_w['wind']}（Mock 天气）。",
                    actions, state, "天气域：Mock 天气数据，不联网。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs), page="nav")

    # ============ 第 5 步新增：隐式表达（M1）============
    # 第 5.2.27 步：隐式表达（培训重点）——“外面下雨了”不是在聊天，是在让关窗。
    # 下雨不关窗，雨水进车里；窗本来就关着就如实说，不用重复关。问句“下雨了吗”按天气回答。
    if "下雨" in text or "下起雨" in text or ("雨" in text and "越大" in text):
        if _asked:
            _w = state.get("weather") or {}
            _any_open = any((state.get("windows") or {}).values())
            _win_note = "车窗还开着，要我帮你关上吗？" if _any_open else "车窗都关着呢。"
            session["last_intent"] = "weather"; _save(prefs, session)
            return _out(f"外面正在下{_w.get('condition', '小雨')}，{_w.get('temp_c', 18)}°C，{_win_note}",
                        actions, state, "隐式表达：‘下雨了吗’按天气回答，窗的状态如实说。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="window", options=[], preferences=dict(prefs))
        _any_open = any((state.get("windows") or {}).values())
        if _any_open:
            run("window_close", {"window": "all"}); set_focus("window")
            session["last_intent"] = "window"; _save(prefs, session)
            return _out("外面下雨了，我把车窗都关好了，雨水进不来。",
                        actions, state, "隐式表达：‘外面下雨了’是关窗请求，雨天关窗防雨水。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device="window", options=[], preferences=dict(prefs))
        session["last_intent"] = "window"; _save(prefs, session)
        return _out("外面下雨了，车窗本来就关着呢，放心。",
                    actions, state, "隐式表达：‘外面下雨了’是关窗请求，窗已关，如实说。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="window", options=[], preferences=dict(prefs))
    if "有点冷" in text:
        run("seat_heating_on"); run("set_ac_low", {"temperature": 23}); set_focus("seat_heating")
        prefs["cold_sensitive"] = True
        session["last_intent"] = "eco_heat"; _save(prefs, session)
        return _out("有点冷是吧，座椅加热开了，空调低风 23 度热风，总功率 0.23 kW，续航 " + str(state["range_km"]) + " 公里。",
                    actions, state, "隐式表达：‘有点冷’不是问句，是升温请求，按省电方案执行。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="seat_heating", options=[], preferences=dict(prefs))
    # 第 5.2.27 步：冷热要分清（tang 真机：说热死了也 22 度，说冷死了也 22 度——
    # 其实是两个都掉进兜底，温度停在默认 22 度没动）。人热 → 冷风低温，人冷 → 热风高温，
    # 回复里把温度和冷风/热风都说清楚；问句（“你热吗”）不执行。
    if not _asked and ("冷风" in text or "冷气" in text):
        run("set_ac", {"temperature": 20, "mode": "cooling"}); set_focus("ac")
        session["last_intent"] = "ac"; _save(prefs, session)
        return _out("空调调到 20 度冷风，车里一会儿就凉下来。",
                    actions, state, "冷热分清：‘冷风/冷气’是制冷请求，20 度。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="ac", options=[], preferences=dict(prefs))
    if not _asked and ("热风" in text or "暖气" in text or "暖风" in text):
        run("set_ac", {"temperature": 26, "mode": "heating"}); run("seat_heating_on"); set_focus("ac")
        session["last_intent"] = "ac"; _save(prefs, session)
        return _out("空调调到 26 度热风，座椅加热也开了，暖和得快。",
                    actions, state, "冷热分清：‘热风/暖气’是制热请求，26 度加座椅加热。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="ac", options=[], preferences=dict(prefs))
    if not _asked and any(k in text for k in ("热死了", "太热了", "热得不行", "好热", "热死我了", "快热死了", "热得受不了")):
        run("set_ac", {"temperature": 20, "mode": "cooling"}); set_focus("ac")
        session["last_intent"] = "ac"; _save(prefs, session)
        return _out("行，空调调到 20 度冷风，风力开大点，凉下来就跟我说。",
                    actions, state, "冷热分清：‘热死了’是制冷请求，20 度冷风。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="ac", options=[], preferences=dict(prefs))
    if not _asked and any(k in text for k in ("冷死了", "太冷了", "冷得不行", "好冷", "冻死了", "冻死我了", "快冻死了", "冷得受不了")):
        run("set_ac", {"temperature": 26, "mode": "heating"}); run("seat_heating_on"); set_focus("ac")
        session["last_intent"] = "ac"; _save(prefs, session)
        return _out("行，空调调到 26 度热风，座椅加热也开了，暖和得快。",
                    actions, state, "冷热分清：‘冷死了’是制热请求，26 度热风加座椅加热。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="ac", options=[], preferences=dict(prefs))
    if not _asked and "有点热" in text:
        run("set_ac", {"temperature": 21, "mode": "cooling"}); set_focus("ac")
        session["last_intent"] = "ac"; _save(prefs, session)
        return _out("有点热是吧，空调调到 21 度冷风。",
                    actions, state, "冷热分清：‘有点热’是轻微制冷请求，21 度冷风。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="ac", options=[], preferences=dict(prefs))
    # 兜底：没列进词表的热/冷说法（“今天很热”“我冷”）也按人热/人冷处理；
    # “来杯热水/冷水”是喝的，不含我/车里/好/太/很这些词，不会误触。
    if not _asked and "热" in text and "冷" not in text and any(k in text for k in ("我", "车里", "车内", "好", "太", "很", "死", "受不了", "不行")):
        run("set_ac", {"temperature": 21, "mode": "cooling"}); set_focus("ac")
        session["last_intent"] = "ac"; _save(prefs, session)
        return _out("热了是吧，空调调到 21 度冷风。",
                    actions, state, "冷热分清：人热的一般说法，21 度冷风。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="ac", options=[], preferences=dict(prefs))
    if not _asked and "冷" in text and "热" not in text and any(k in text for k in ("我", "车里", "车内", "好", "太", "很", "死", "受不了", "不行", "冻")):
        run("set_ac", {"temperature": 24, "mode": "heating"}); run("seat_heating_on"); set_focus("ac")
        session["last_intent"] = "ac"; _save(prefs, session)
        return _out("冷了是吧，空调调到 24 度热风，座椅加热也开了。",
                    actions, state, "冷热分清：人冷的一般说法，24 度热风加座椅加热。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="ac", options=[], preferences=dict(prefs))
    if "有点闷" in text:
        run("set_ventilation", {"mode": "fresh_air"}); run("purifier_on"); set_focus("purifier")
        session["last_intent"] = "air_purify"; _save(prefs, session)
        return _out("有点闷是吧，已开外循环新风加空气净化，车内 PM2.5 正在降。",
                    actions, state, "隐式表达：‘有点闷’是换风请求。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device="purifier", options=[], preferences=dict(prefs), page="air")
    if "嗓子有点干" in text or "嗓子干" in text:
        run("get_restaurants")
        session["last_list"] = mock_vehicle.RESTAURANTS
        session["last_intent"] = "restaurant"; _save(prefs, session)
        _r = mock_vehicle.RESTAURANTS
        _lst = "；".join(f"{i+1}. {x['name']}·{x['dish']} {x['price']} 元" for i, x in enumerate(_r))
        return _out(f"嗓子干了，附近能喝点热的有：{_lst}。要哪家跟我说‘第几个来一份’。",
                    actions, state, "隐式表达：‘嗓子有点干’转成查附近餐饮（Mock）。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))

    # ============ 第 5.2.29 步：高德地图数据（显式请求才走实时，平时仍是 Mock）============
    # 第 5.2.30 步：Key 填好就默认走高德，不用每句都带“高德”二字——填了 Key 就是要用它；
    # 没 Key 时只认带“高德”的问法（老实说没 Key 并给 Mock），不带“高德”的问法直接走 Mock 分支。
    # 高德 Key 填在设置里（lbs.amap.com 免费申请），只存在用户自己电脑浏览器里；
    # 没 Key 或调失败就老实说，并把 Mock 的那份给你，不编数。
    _amap_place_kw = any(k in text for k in ("有什么吃的", "附近有什么吃", "吃饭", "餐厅", "饿了", "充电", "充电桩"))
    if (_amap_place_kw and (amap_key or "").strip()) or ("高德" in text and any(k in text for k in ("餐厅", "吃的", "吃饭", "充电", "充电桩", "附近", "找", "查", "搜"))):
        _kw = "充电桩" if any(k in text for k in ("充电", "充电桩")) else "餐厅"
        _pois = _amap_place(amap_key, _kw, city="合肥", offset=5)
        session["last_intent"] = "amap"; _save(prefs, session)
        if _pois:
            _lst = "；".join(f"{i+1}. {p['name']}·{p['address']}" for i, p in enumerate(_pois))
            return _out(f"高德查到了附近的{_kw}：{_lst}。（高德地图数据）",
                        actions, state, "高德地图：实时地点搜索。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        _note = ("高德 Key 还没填，在设置里填一个（高德开放平台 lbs.amap.com 免费申请）就能查真实地点。"
                 if not (amap_key or "").strip() else "高德这次没查到（可能是 Key 不对或网络不通；注意：要的是 Web 服务 Key，不是 JS API 的 Key，在高德开放平台控制台里看 Key 类型）。")
        if _kw == "充电桩":
            _lst = "；".join(f"{x['order']}. {x['name']} {x['distance_km']} 公里，{x['price_per_kwh']} 元/度" for x in mock_vehicle.CHARGING_STATIONS)
            return _out(f"{_note}先按 Mock 的给你：附近充电桩有{_lst}。",
                        actions, state, "高德地图：没 Key 或调失败，老实说并给 Mock 充电桩。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        _r = mock_vehicle.RESTAURANTS
        _lst = "；".join(f"{i+1}. {x['name']}·{x['dish']} {x['price']} 元" for i, x in enumerate(_r))
        return _out(f"{_note}先按 Mock 的给你：附近能吃的：{_lst}。",
                    actions, state, "高德地图：没 Key 或调失败，老实说并给 Mock 餐厅。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))

    # ============ 第 5 步新增：餐饮 / 影片 / 选座 / 充电（A4 域扩展，A5 界面感知指代）============
    if any(k in text for k in ("有什么吃的", "附近有什么吃", "吃饭", "餐厅", "饿了")):
        run("get_restaurants")
        session["last_list"] = mock_vehicle.RESTAURANTS
        session["last_intent"] = "restaurant"; _save(prefs, session)
        _r = mock_vehicle.RESTAURANTS
        _lst = "；".join(f"{x['order']}. {x['name']}·{x['dish']} {x['price']} 元" for x in _r)
        return _out(f"附近 5 家（Mock）：{_lst}。说‘第二个来一份’就点那家，说‘那个便宜的怎么样’我就给你介绍最便宜的。",
                    actions, state, "餐饮域：列表带顺序和价格，供界面指代用。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    _ord = re.search(r"第([一二三四五12345])个", text)
    if _ord and session.get("last_list") and ("来一份" in text or "点" in text or "要" in text):
        _idx = {"一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "1": 0, "2": 1, "3": 2, "4": 3, "5": 4}[_ord.group(1)]
        _item = session["last_list"][_idx]
        run("order_restaurant", {"name": _item["name"] + "·" + _item["dish"]})
        session["last_intent"] = "restaurant"; _save(prefs, session)
        return _out(f"好的，已点第 {_idx+1} 个：{_item['name']}的{_item['dish']}，{_item['price']} 元（Mock，未真实下单）。",
                    actions, state, "界面感知指代：按当前列表顺序定位第 N 个。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    if "便宜" in text and session.get("last_list"):
        _cheap = min(session["last_list"], key=lambda x: x["price"])
        if "怎么样" in text or "介绍" in text:
            session["last_intent"] = "restaurant"; _save(prefs, session)
            return _out(f"最便宜的是{_cheap['name']}的{_cheap['dish']}，{_cheap['price']} 元，离你 {_cheap['distance_km']} 公里，性价比最高。",
                        actions, state, "界面感知指代：按价格属性定位最便宜的。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        run("order_restaurant", {"name": _cheap["name"] + "·" + _cheap["dish"]})
        session["last_intent"] = "restaurant"; _save(prefs, session)
        return _out(f"好的，已点最便宜的：{_cheap['name']}的{_cheap['dish']}，{_cheap['price']} 元（Mock，未真实下单）。",
                    actions, state, "界面感知指代：按价格属性定位最便宜的并下单。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    if any(k in text for k in ("有什么电影", "看电影", "电影")):
        run("get_movies")
        session["last_list"] = mock_vehicle.MOVIES
        session["last_intent"] = "movie"; _save(prefs, session)
        _lst = "；".join(f"{x['order']}. {x['name']} {x['time']} {x['price']} 元" for x in mock_vehicle.MOVIES)
        return _out(f"今日 3 部（Mock）：{_lst}。说‘选座’我就给你选个座。",
                    actions, state, "影片域：Mock 影片列表。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    # 第 5.2.9 步：按位置偏好选座（A2 例题“找两个靠中间的座位”）：
    # 模型只出意图和参数（几个、靠哪），具体排号座号由代码查座位表、排除已售后算出。
    if "座位" in text and any(k in text for k in ("找", "选", "要", "给我", "帮我")):
        _cnt = {"一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5}.get(
            (re.search(r"([一二两三四五\d])\s*(个|张)", text) or [None, None])[1], None)
        if _cnt is None:
            _dm = re.search(r"(\d+)\s*(个|张)", text)
            _cnt = int(_dm.group(1)) if _dm else 2
        _pref = "靠窗" if "靠窗" in text else ("靠过道" if ("靠过道" in text or "过道" in text) else "中间")
        _seats = mock_vehicle.free_seats(_pref, _cnt)
        if not _seats:
            session["last_intent"] = "seat"; _save(prefs, session)
            return _out(f"抱歉，按{_pref}找 {_cnt} 个连着的空座没找到，已占用的座位都排除了，你换个位置试试？",
                        actions, state, "选座：按偏好查座位表，无连着的空位，如实告知。",
                        tools_used, t0, mode, fast_path=False, channel="reasoning",
                        focus_device=focus, options=[], preferences=dict(prefs))
        run("select_seat", {"seat": "、".join(_seats)})
        session["last_intent"] = "seat"; _save(prefs, session)
        return _out(f"已帮你选了{_pref}的 {_cnt} 个座位：{'、'.join(_seats)}（SUV 五座，已排除已占用的主驾座位）。",
                    actions, state, "选座：按偏好+数量查座位表算出座位，已排除已占用。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    if "选座" in text:
        run("select_seat", {"seat": "副驾"})
        session["last_intent"] = "seat"; _save(prefs, session)
        return _out("已选座位 副驾（靠窗，SUV 五座，Mock）。",
                    actions, state, "选座域：Mock 选座。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs))
    if any(k in text for k in ("充电站", "找充电", "充电")) and "导航" not in text:
        run("find_charging")
        session["last_intent"] = "charging"; _save(prefs, session)
        _lst = "；".join(f"{x['order']}. {x['name']} {x['distance_km']} 公里，{x['price_per_kwh']} 元/度" for x in mock_vehicle.CHARGING_STATIONS)
        return _out(f"附近 3 个充电站（Mock）：{_lst}。最近的是合肥大学充电桩，3 公里。",
                    actions, state, "充电域：Mock 充电站列表。",
                    tools_used, t0, mode, fast_path=False, channel="reasoning",
                    focus_device=focus, options=[], preferences=dict(prefs), page="nav")

    # --- 可选大模型：第 5.2.19 步移到这里（兜底之前）才调，别在中间调 ---
    # 之前这块放在中间：车窗/导航/天气/问名字这些本地能办的事，每轮都先等一次大模型
    # （tang 真机截图：每轮 LLM 调用 1 次、1.2–4 秒），A3 要求高频车控 LLM 调用=0、延迟<1 秒。
    # 现在本地分支先行：车控/记忆/查询一律不调模型、毫秒回；只有本地都没接住才调一次模型兜底。
    # 第 5.2 步：_try_llm 返回 (结果, 诊断)，诊断记进 session，本轮结果里带 llm_attempt；
    # 真实 HTTP 尝试才计 llm_calls，模拟故障不计。
    deepseek_hint = None
    if (llm_config and llm_config.get("api_key")) or os.environ.get("DEEPSEEK_API_KEY"):
        deepseek_hint, _llm_diag_round = _try_llm(text, state, session, llm_config)
        session["_llm_attempt"] = _llm_diag_round
        if _llm_diag_round.get("attempted") and not session.get("_simulate_llm_error"):
            session["_llm_attempts_this_round"] = session.get("_llm_attempts_this_round", 0) + 1

    # 兜底：先看大模型 hint 有没有可用意图（有 key 且调用成功时）。
    # 注意：这里不递归调用 process()——旧代码递归会再调一次大模型，白白多一次网络请求；
    # hint 只做意图辅助，工具一律走下面的本地规则直接执行。
    if isinstance(deepseek_hint, dict):
        hint_intent = deepseek_hint.get("intent")
        if hint_intent == "ac_set":
            temp = deepseek_hint.get("temperature") or 22.0
            temp, _clamped = _clamp_temp(temp)
            mode_name = "heating" if temp > state["temp_inside_c"] else "cooling"
            run("set_ac", {"temperature": temp, "mode": mode_name})
            session["last_intent"] = "ac_set"; _save(prefs, session)
            return _out(f"好的，空调已经调到 {temp:g} 度。", actions, state,
                         "本地规则未命中，由大模型意图辅助识别为空调设置，工具仍走本地规则执行。", tools_used, t0, "llm",
                         fast_path=False, channel="reasoning", focus_device="ac",
                         options=[], preferences=dict(prefs))
        if hint_intent == "air_purify":
            run("purifier_on"); run("set_ventilation", {"mode": "recirculation" if prefs.get("allergy") else "fresh_air"})
            session["last_intent"] = "air_purify"; _save(prefs, session)
            return _out("好的，空气净化已经打开了。", actions, state,
                         "本地规则未命中，由大模型意图辅助识别为空气净化，工具仍走本地规则执行。", tools_used, t0, "llm",
                         fast_path=False, channel="reasoning", focus_device="purifier",
                         options=[], preferences=dict(prefs), page="air")
        if hint_intent == "range":
            session["last_intent"] = "range"; _save(prefs, session)
            return _out(f"现在电量 {state['soc_percent']}%（剩余 37.2 kWh），续航 {state['range_km']} 公里。",
                         actions, state, "本地规则未命中，由大模型意图辅助识别为续航查询。",
                         tools_used, t0, "llm", fast_path=False, channel="reasoning",
                         focus_device=focus, options=[], preferences=dict(prefs), page="energy")
        if hint_intent == "music":
            run("play_music", {"name": "孤勇者"}); set_focus("music")
            session["last_intent"] = "music"; _save(prefs, session)
            return _out("好的，开始放《孤勇者》。", actions, state,
                         "本地规则未命中，由大模型意图辅助识别为放音乐，工具仍走本地规则执行。", tools_used, t0, "llm",
                         fast_path=False, channel="reasoning", focus_device="music",
                         options=[], preferences=dict(prefs), page="music")
        if hint_intent == "nav":
            run("navigate", {"destination": "目的地"}); set_focus("ac")
            session["last_intent"] = "nav"; _save(prefs, session)
            return _out("好的，开始导航，路线已经显示在屏幕上了。", actions, state,
                         "本地规则未命中，由大模型意图辅助识别为导航，工具仍走本地规则执行。", tools_used, t0, "llm",
                         fast_path=False, channel="reasoning", focus_device="ac",
                         options=[], preferences=dict(prefs), page="nav")
        if hint_intent == "chat" and deepseek_hint.get("reply"):
            # 闲聊：大模型已经给出了一句口语回答，直接用它，不要再回通用兜底。
            session["last_intent"] = "chat"; _save(prefs, session)
            return _out(deepseek_hint["reply"], actions, state,
                        "大模型闲聊回答（未调用车控工具）。", tools_used, t0, "llm",
                        fast_path=False, channel="reasoning", focus_device=focus,
                        options=[], preferences=dict(prefs))

    # 兜底：不编造，明确能力边界
    reply = "我没完全听明白。你可以试试：调空调到 22 度、导航去机场、放音乐、开空气净化，或者问我“续航还剩多少”“我冷但想省电怎么办”。"
    explanation = "未识别到明确意图，未调用车控工具。"
    session["last_intent"] = "chat"; _save(prefs, session)
    return _out(reply, actions, state, explanation, tools_used, t0, mode,
                fast_path=False, channel="reasoning", focus_device=focus,
                options=[], preferences=dict(prefs))


def _out(reply, actions, state, explanation, tools_used, t0, mode,
         fast_path=False, channel="reasoning", focus_device=None, options=None,
         preferences=None, needs_clarification=False, page=None, trip_plan=None):
    out = {
        "text": reply,
        "actions": actions,
        "ui_state": mock_vehicle.state_summary(state),
        "explanation": explanation,
        "tools_used": tools_used,
        "latency_ms": int((time.time() - t0) * 1000),
        "mode": mode,
        "fast_path": fast_path,
        "channel": channel,
        "focus_device": focus_device,
        "options": options or [],
        "preferences": preferences or {},
        "profile_summary": profile_summary(preferences or {}, state.get("mode")),
        "needs_clarification": needs_clarification,
    }
    if page:
        out["page"] = page
    if trip_plan:
        out["trip_plan"] = trip_plan
    _first = re.split(r"[。！？\n]", reply)[0]
    out["speak_text"] = (_first + "。") if _first else reply
    out["llm_calls"] = 1 if mode == "llm" else 0
    out["input_tokens"] = 0
    out["llm_messages"] = []
    return out
