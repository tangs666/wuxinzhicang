"""长期记忆库（第 5.2.12 步，tang 要求：“在程序里开一个能存储记忆的”）。

问题：之前多轮记忆只靠会话里的 history/ledger，存在内存里——服务器一重启全丢；
名字、偏好只零散存在 profile.json 里，温度/音量/目的地/歌曲这些每轮的事实根本没地方存。
所以第 2 轮问名字就答不上来。

做法：每轮结束后记一条带状态快照的记录，落盘 memory.json（和 profile.json 一个目录），
重启后 app.py 建会话时读回来。事实分两层：
  facts   —— 语义事实（名字、怕冷、过敏、省电优先、最近目的地、最近一首歌、最常听的歌……）
  rounds  —— 每轮一条 {轮次, 输入, 工具, 状态快照（温度/音量/目的地/歌曲/座椅加热/模式……）}
评测会话（_no_persist=True）不读不写，保证评测可复现、不污染真实记忆。
"""

import json
import os
import re
import shutil
from collections import Counter


def data_dir():
    """记忆/偏好文件的固定存放目录（第 5.2.26 步：记得牢——换包、重解压也不丢记忆）。
    以前 memory.json/profile.json 就放在程序目录里，tang 每换一个新包（新文件夹）记忆就清零，
    这就是“记得不牢”的一半原因。Windows 用 %APPDATA%\\大众座舱助手，Linux/macOS 用 ~/.config/座舱助手，
    取不到就用程序目录。"""
    if os.name == "nt":
        base = os.environ.get("APPDATA") or os.path.expanduser("~")
        d = os.path.join(base, "大众座舱助手")
    else:
        d = os.path.join(os.path.expanduser("~"), ".config", "座舱助手")
    try:
        os.makedirs(d, exist_ok=True)
    except Exception:
        d = os.path.dirname(os.path.abspath(__file__))
    return d


def data_path(filename):
    """取数据目录里的文件路径；新位置没有、程序目录里有旧文件时，第一次自动搬过来。"""
    d = data_dir()
    new = os.path.join(d, filename)
    old = os.path.join(os.path.dirname(os.path.abspath(__file__)), filename)
    if new != old and not os.path.exists(new) and os.path.exists(old):
        try:
            shutil.copyfile(old, new)
        except Exception:
            pass
    return new


MEMORY_PATH = data_path("memory.json")

# 能进偏好的事实键（app.py 恢复会话时并进 preferences，只写这些）
PREF_FACT_KEYS = ("user_name", "cold_sensitive", "allergy", "eco_priority",
                  "preferred_temp", "last_destination", "trip_style")

_NAME_RE = re.compile(r"(?:我叫|我的名字是|我的名字叫|叫我)\s*([\u4e00-\u9fffA-Za-z]{2,6})")

# 第 5.2.18 步：问句绝不能被当成名字——“我的名字叫什么”里的“什么”不是名字。
# tang 真机截图：问“我的名字叫什么”，回了“你好什么，记住你啦”，还把“什么”存进了记忆库，
# 面板上显示“我记得：你叫什么”。下面三处一起防：提炼时不记、回答时不认、读旧文件时自愈。
QUESTION_NAME_WORDS = {"什么", "啥", "谁", "多少", "怎么", "哪位", "什么名字", "叫什么"}


def is_question_name(name):
    """是不是疑问词冒充的名字：“什么/啥/谁/多少/怎么”都算。"""
    return (name or "").strip() in QUESTION_NAME_WORDS

# 通用事实（第 5.2.16 步）：不光记名字/温度/目的地这些固定字段，用户随口说的事也要记，
# 比如“我养了一只白猫”“我的狗是黑色的”“我喜欢跑步”。记整句原话 + 提炼出的描述，
# 追问时按关键词翻出来回答，不靠大模型记。
_FACT_PATTERNS = [
    # “还/又/也”要能接住：“我还养了只白色的猫”里是“我还养了”，不是“我养了”；
    # 量词可以不带“一”：“只白色的猫”里的“只”后面直接跟描述。
    (re.compile(r"我(?:还|又|也)?养(?:了|着)?\s*(.+)"), "养"),  # “养了/养着/养”都接住
    (re.compile(r"我家有\s*(.+)"), "有"),
    (re.compile(r"我(?:还|又|也)?有\s*(.+)"), "有"),
    (re.compile(r"我的(.+?)是\s*(.+)"), "是"),
    (re.compile(r"我(?:还|又|也)?喜欢\s*(.+)"), "喜欢"),
]
_MEASURE_WORDS = ("一只", "一条", "一个", "一头", "一匹", "一辆", "一把", "一台", "一只", "只", "条", "个", "头", "匹", "辆")
COLORS = {"白": "白色", "黑": "黑色", "灰": "灰色", "黄": "黄色", "橘": "橘色", "橙": "橙色",
          "棕": "棕色", "花": "花色", "红": "红色", "蓝": "蓝色", "绿": "绿色", "粉": "粉色",
          "紫": "紫色", "金": "金色", "银": "银色"}


def _strip_measure(s):
    """去掉“一只/一条/一个”等量词，剩描述本身：“一只白猫”->“白猫”。"""
    s = (s or "").strip("，。、！？ ")
    for w in _MEASURE_WORDS:
        if s.startswith(w):
            return s[len(w):].strip()
    return s


def match_fact_statement(text):
    """判断一句是不是在陈述事实（“我养了一只白猫”“我的狗是黑色的”），是就返回提炼结果，
    问句（带什么/哪/怎么/多少/吗/还是/是不是/?）返回 None——问句不能被当成事实记下来。
    第 5.2.16 步真机验证抓到的 bug：追问“我养了一只什么样的猫”“我的猫是什么颜色”
    自己也被记成了事实，之后翻事实翻到的就是追问本身，颜色答不出来。"""
    t = (text or "").strip()
    if not t:
        return None
    if any(w in t for w in ("什么", "哪", "怎么", "多少", "吗", "么", "还是", "是不是")) \
            or t.endswith(("?", "？")):
        return None
    for pat, kind in _FACT_PATTERNS:
        m = pat.search(t)
        if not m:
            continue
        # “我有点冷/有点热/有点闷”是隐式升温/通风指令，不是事实（“我有”会误把“有点冷”当成“有一只点冷”），
        # 这类句子交给后面的隐式表达分支执行，不记、不认。
        if kind == "有" and t.startswith("我有点"):
            continue
        if kind == "是":
            entity, desc = m.group(1).strip(), m.group(2).strip("，。、！？ ")
            tail = desc
        else:
            entity, desc = "", _strip_measure(m.group(1))
            tail = m.group(1).strip("，。、！？ ")
            # 第 5.2.28 步：喜欢后面常跟动词——“我喜欢听流行音乐”记的是“流行音乐”，
            # 不是“听流行音乐”，否则追问时类别对不上。
            if kind == "喜欢":
                desc = re.sub(r"^[听看吃玩喝]", "", desc)
        if not desc:
            continue
        return {"text": t, "kind": kind, "entity": entity, "desc": desc, "tail": tail}
    return None


def _capture_generic_fact(mem, user_text, round_no):
    """随口说的事记进 facts_list：整句原话 + 描述 + 种类。同一句不重复记。
    第 5.2.28 步：复合句（带，。、；）不整句记——整句记会把“孤勇者，放一首”当成一个描述；
    拆开的每个子句由 record_clause_facts 单独记，干净的才是对的。单句（只以。/？/！结尾）照常整句记。"""
    t = (user_text or "").strip()
    if any(c in t for c in ("，", "；", "、")):
        return
    matched = match_fact_statement(user_text)
    if not matched:
        return
    facts_list = mem.setdefault("facts_list", [])
    if any(f.get("text") == matched["text"] for f in facts_list):
        return
    matched["round"] = round_no
    facts_list.append(matched)


def find_facts(mem, keyword):
    """按关键词翻事实：最新的一条在前。关键词是追问里剩下的实体词，比如“猫”。"""
    kw = (keyword or "").strip()
    if not kw:
        return []
    hits = [f for f in (mem or {}).get("facts_list", []) if kw in f.get("text", "")]
    hits += [f for f in (mem or {}).get("facts_list", [])
             if kw in f.get("desc", "") and f not in hits]
    return sorted(hits, key=lambda f: f.get("round", 0), reverse=True)


def find_in_rounds(mem, keyword):
    """facts_list 里没有时，再按关键词翻每轮原话（兜底：事实就是原话本身）。"""
    kw = (keyword or "").strip()
    if not kw:
        return []
    return [r for r in reversed((mem or {}).get("rounds", [])) if kw in r.get("input", "")]


def color_of(desc):
    """描述里第一个颜色字 -> 颜色名：“白猫”->“白色”，“黑色的狗”->“黑色”；没有返回 None。"""
    for ch, name in COLORS.items():
        if ch in (desc or ""):
            return name
    return None


def fresh_memory():
    return {"facts": {}, "rounds": []}


def load_memory():
    """读 memory.json；文件不存在或坏了就返回空记忆，不崩。"""
    try:
        with open(MEMORY_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and isinstance(data.get("facts"), dict) \
                and isinstance(data.get("rounds"), list):
            # 自愈：旧版 bug 可能已把“什么”存成名字，读出来就清掉，不用 tang 手动删文件。
            if is_question_name((data.get("facts") or {}).get("user_name")):
                del data["facts"]["user_name"]
            # 自愈（第 5.2.26 步）：旧版可能把“小众吧”存成名字，读出来就剥掉句尾语气词。
            _un = (data.get("facts") or {}).get("user_name")
            if _un:
                _clean = _un.rstrip("吧啊呢呀啦哦哈")
                if _clean and _clean != _un:
                    data["facts"]["user_name"] = _clean
            return data
    except Exception:
        pass
    return fresh_memory()


def save_memory(mem):
    """写 memory.json（先写临时文件再改名，避免写一半被读到坏文件）。"""
    try:
        tmp = MEMORY_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(mem, f, ensure_ascii=False, indent=2)
        os.replace(tmp, MEMORY_PATH)
        return True
    except Exception:
        return False


def snapshot_state(state):
    """本轮结束时的车辆状态快照：只记会被追问的数，不记整辆车。"""
    s = state or {}
    return {
        "temp": s.get("temp_target_c"),
        "ac_on": bool(s.get("ac_on")),
        "volume": s.get("volume_level"),
        "destination": s.get("nav_destination") or "",
        "track": s.get("music_track") or "",
        "music_playing": bool(s.get("music_playing")),
        "seat_heat": bool(s.get("seat_heating_on")),
        "purifier": bool(s.get("purifier_on")),
        "mode": s.get("mode") or "",
        "front_lights": bool(s.get("front_lights_on")),
        "rear_lights": bool(s.get("rear_lights_on")),
    }


def _extract_facts(mem, user_text, tools_used, snap):
    """从本轮输入 + 工具 + 快照里提炼语义事实，写进 facts。"""
    facts = mem.setdefault("facts", {})
    t = user_text or ""
    tools = set(tools_used or [])
    m = _NAME_RE.search(t)
    if m and not is_question_name(m.group(1)) and "什么" not in t and "啥" not in t:
        # 第 5.2.26 步：句尾语气词不是名字——“我叫小众吧”存“小众”。
        _nm = m.group(1).rstrip("吧啊呢呀啦哦哈")
        if _nm:
            facts["user_name"] = _nm
    if "我怕冷" in t or "怕冷" in t:
        facts["cold_sensitive"] = True
    if "过敏" in t:
        facts["allergy"] = True
    if "省电" in t and ("优先" in t or "想省" in t or "省点" in t):
        facts["eco_priority"] = True
    if tools & {"set_ac", "set_ac_low", "ac_dehumidify", "ac_off"} and snap.get("temp") is not None:
        facts["preferred_temp"] = snap["temp"]
        facts["last_temp"] = snap["temp"]
    if tools & {"set_volume", "volume_up", "volume_down"} and snap.get("volume") is not None:
        facts["last_volume"] = snap["volume"]
    if snap.get("destination"):
        facts["last_destination"] = snap["destination"]
    if snap.get("music_playing") and snap.get("track"):
        facts["last_track"] = snap["track"]
    if snap.get("mode") and snap["mode"] != "未开启":
        facts["last_mode"] = snap["mode"]
    if "seat_heating_on" in tools:
        facts["seat_heat_used"] = True
    # 最常听的歌：数每轮快照里在放的歌，出现次数最多的就是
    tracks = [r["snapshot"].get("track") for r in mem.get("rounds", [])
              if r.get("snapshot", {}).get("music_playing") and r["snapshot"].get("track")]
    if tracks:
        facts["favorite_track"] = Counter(tracks).most_common(1)[0][0]
    return facts


def record_round(mem, user_text, tools_used, state, round_no=None):
    """记一轮：先提炼事实，再追加带快照的轮次记录。返回本轮号。"""
    snap = snapshot_state(state)
    n = round_no if round_no else len(mem.get("rounds", [])) + 1
    mem.setdefault("rounds", []).append({
        "round": n,
        "input": user_text or "",
        "tools": list(tools_used or []),
        "snapshot": snap,
    })
    _extract_facts(mem, user_text, tools_used, snap)
    _capture_generic_fact(mem, user_text, n)
    return n


def record_clause_facts(mem, clauses, tools_used, state, round_no):
    """混句按子句再提炼一次事实（第 5.2.25 步）：整句提炼时问句守卫会把整句否掉
    （“你想去哪儿? 我养了一只黑色的大肥猫。”含“哪”，整句提炼返回 None，
    但子句 2 明明回了“记下了”，事实却没进库，之后追问颜色就答不出来）。
    逐子句再提炼一次；_capture_generic_fact 按原话去重，单句不会重复记。"""
    snap = snapshot_state(state)
    for c in clauses or []:
        c = (c or "").strip()
        if c:
            _capture_generic_fact(mem, c, round_no)
            _extract_facts(mem, c, tools_used, snap)


def recall_round(mem, n):
    """取第 n 轮的记录（含快照），没有返回 None。"""
    for r in (mem or {}).get("rounds", []):
        if r.get("round") == n:
            return r
    return None


def summarize_facts(mem):
    """一句话汇总记得的事：问“你还记得我什么”时用。"""
    facts = (mem or {}).get("facts") or {}
    bits = []
    if facts.get("user_name"):
        bits.append(f"你叫{facts['user_name']}")
    if facts.get("cold_sensitive"):
        bits.append("你怕冷")
    if facts.get("allergy"):
        bits.append("你过敏")
    if facts.get("eco_priority"):
        bits.append("你想省电")
    if facts.get("preferred_temp") is not None:
        bits.append(f"你偏好{facts['preferred_temp']:g}度")
    if facts.get("last_destination"):
        bits.append(f"你上次去{facts['last_destination']}")
    if facts.get("favorite_track"):
        bits.append(f"你最常听{facts['favorite_track']}")
    if facts.get("last_mode"):
        bits.append(f"你常用{facts['last_mode']}")
    _sent = [f.get("text", "") for f in (mem or {}).get("facts_list", []) if f.get("text")]
    if not bits and not _sent:
        return "我还没记下什么，跟我说一句“我叫小白”或“我怕冷”，我就记住了。"
    _out = ""
    if bits:
        _out += "我记得：" + "、".join(bits) + "。"
    if _sent:
        _out += "你还说过：" + "；".join(_sent) + "。"
    return _out
