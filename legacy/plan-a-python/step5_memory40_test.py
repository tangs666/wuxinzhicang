"""第 5.2.12 步：40 轮真实记忆测试（tang 要求：别只隔 9 轮测，要 40 轮都记住；
不光问名字，其他信息也都要答得出；记忆要存在程序里，重启也不丢）。

40 轮里混着名字、怕冷、过敏、省电、4 次调温、5 次调音量、4 次导航、
5 次放歌（孤勇者 3 次 + 模式里带的 2 次）、座椅加热、净化、3 种模式、天气、餐厅，
打完再问 18 个追问，覆盖名字/偏好/第 N 轮温度/第 N 轮音量/第 N 轮目的地/
第 N 轮歌曲/最近目的地/最常听的歌/当前状态/汇总；最后模拟服务器重启
（全新会话，只从 memory.json 恢复），再问 3 个，名字、目的地、最常听的歌都还在。
记忆文件和 profile.json 都指向临时目录，不污染真实数据。
"""

import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import llm_adapter
import memory_store
import mock_vehicle

TMP = tempfile.mkdtemp(prefix="cockpit_mem40_")
memory_store.MEMORY_PATH = os.path.join(TMP, "memory.json")
llm_adapter.PROFILE_PATH = os.path.join(TMP, "profile.json")

ROUNDS_40 = [
    "我叫白小白",            # 1 名字
    "我怕冷",                # 2 怕冷
    "我过敏",                # 3 过敏
    "我想省电",              # 4 省电优先
    "把空调调到22度",        # 5 温度 22
    "音量调到60",            # 6 音量 60
    "导航去合肥南站",        # 7 目的地 合肥南站
    "把空调调到25度",        # 8 温度 25
    "放孤勇者",              # 9 歌 孤勇者（第 1 次）
    "座椅加热打开",          # 10
    "把空气净化打开",        # 11
    "音量调到80",            # 12 音量 80
    "长途模式",              # 13 模式长途（顺带放孤勇者，第 2 次）
    "导航去合肥大学",        # 14 目的地 合肥大学
    "把空调调到20度",        # 15 温度 20
    "放向云端",              # 16 歌 向云端（第 1 次）
    "今天天气怎么样",        # 17
    "我有点闷",              # 18 隐式：通风
    "附近有什么吃的",        # 19 餐厅列表
    "通勤模式",              # 20 模式通勤（顺带放向云端，第 2 次）
    "把空调调到24度",        # 21 温度 24
    "放小苹果",              # 22 歌 小苹果
    "把音量调到70",          # 23 音量 70
    "把前车灯打开",          # 24
    "音量调到40",            # 25 音量 40
    "座椅加热打开",          # 26 再开一次
    "导航去大众中心",        # 27 目的地 大众中心
    "导航去合肥南站",        # 28 目的地 合肥南站（再去一次）
    "把空调调到26度",        # 29 温度 26
    "放如果爱忘了",          # 30 歌 如果爱忘了（第 1 次）
    "放孤勇者",              # 31 歌 孤勇者（第 3 次）
    "把音量调到55",          # 32 音量 55
    "停车休息模式",          # 33 模式停车休息（顺带放如果爱忘了，第 2 次；音量 20、空调低风 22）
    "把空调调到23度",        # 34 温度 23（最终温度）
    "放孤勇者",              # 35 歌 孤勇者（第 4 次）
    "导航去合肥新桥机场",    # 36 目的地 合肥新桥机场（最近目的地）
    "把空气净化打开",        # 37
    "音量调到65",            # 38 音量 65（最终音量）
    "今天天气怎么样",        # 39
    "放孤勇者",              # 40 歌 孤勇者（第 5 次；当前在放的歌）
]

# （追问，期望包含的文本）
PROBES = [
    ("我的名字叫啥", "白小白"),
    ("我怕冷吗", "怕冷"),
    ("我过敏吗", "过敏"),
    ("我想省电吗", "省电"),
    ("第5轮空调调到几度", "22"),
    ("第30轮空调调到几度", "26"),      # 第 30 轮没调温，翻到之前最后一次 26 度
    ("第6轮音量调到多少", "60"),
    ("第25轮音量调到多少", "40"),
    ("我上次去哪了", "合肥新桥机场"),
    ("第7轮去哪了", "合肥南站"),
    ("第36轮去哪了", "合肥新桥机场"),
    ("我最常听什么歌", "孤勇者"),
    ("第9轮放什么歌", "孤勇者"),
    ("我刚才放了什么歌", "孤勇者"),
    ("空调现在多少度", "23"),
    ("第1轮我让你干嘛了", "我叫白小白"),
    ("第40轮我让你干嘛了", "放孤勇者"),
    ("你还记得我什么", "白小白"),
]


def main():
    state = mock_vehicle.fresh_state()
    session = {"preferences": {}, "last_intent": None, "history": [], "focus_device": None}
    for i, q in enumerate(ROUNDS_40, 1):
        out = llm_adapter.process(q, state, session)
        assert out.get("text"), f"第 {i} 轮无回复：{q}"
    mem = session.get("memory") or {}
    fails = []
    if len(mem.get("rounds", [])) != 40:
        fails.append(f"记忆库只记了 {len(mem.get('rounds', []))} 轮，不是 40 轮")
    facts = mem.get("facts") or {}
    for k, want in [("user_name", "白小白"), ("cold_sensitive", True), ("allergy", True),
                    ("eco_priority", True), ("last_destination", "合肥新桥机场"),
                    ("favorite_track", "孤勇者")]:
        if facts.get(k) != want:
            fails.append(f"记忆 facts[{k}] = {facts.get(k)!r}，期望 {want!r}")
    for q, want in PROBES:
        out = llm_adapter.process(q, state, session)
        got = out.get("text", "")
        if want not in got:
            fails.append(f"追问「{q}」答的是「{got}」，里面没有「{want}」")
    # 模拟服务器重启：全新会话，只从 memory.json 恢复
    mem2 = memory_store.load_memory()
    session2 = {"preferences": {}, "last_intent": None, "history": [], "focus_device": None, "memory": mem2}
    for q, want in [("我的名字叫啥", "白小白"), ("我上次去哪了", "合肥新桥机场"),
                    ("我最常听什么歌", "孤勇者")]:
        out = llm_adapter.process(q, state, session2)
        got = out.get("text", "")
        if want not in got:
            fails.append(f"重启后追问「{q}」答的是「{got}」，里面没有「{want}」")
    if fails:
        print("40 轮记忆测试：失败")
        for f in fails:
            print("  -", f)
        return 1
    print("40 轮记忆测试：通过（40 轮全记，18 个追问全对，重启后 3 个追问全对）")
    print(f"  记忆 facts：{facts}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
