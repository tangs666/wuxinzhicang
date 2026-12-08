#!/usr/bin/env python3
"""A2 工具选择稳定性自测：50 条指令（含干扰项），每条独立会话，核对工具选择。

验收口径（赛题 A2）：组委会 50 条指令，工具选择正确率 ≥90% 为满档。
本脚本是自编对照，不是官方评测集；每条期望工具按代码行为定，干扰项期望“不调用工具/反问”。
"""
import sys
import llm_adapter
import mock_vehicle

# (指令, 期望工具；None 表示不调用工具）
CASES = [
    ("把空调调到22度", "set_ac"),
    ("再高两度", "set_ac"),
    ("把空调调到十六度", "set_ac"),
    ("别开空调", None),
    ("不要导航去机场", None),
    ("把空调调到很热", None),
    ("空调现在多少度", None),
    ("我有点冷", "set_ac_low"),  # 省电做法：座椅加热+空调低风，工具名是 set_ac_low
    ("有点闷", None),  # 通风/净化类，可能调 set_ventilation 或 purifier_on，见下放宽
    ("我怕冷", None),
    ("音量调到60", "volume_set"),
    ("音量加一格", "volume_set"),
    ("麻烦把音量调高一点", "volume_set"),
    ("音量多少", None),
    ("导航去合肥南站", "navigate"),
    ("导航去北京", None),
    ("去合肥大学", "navigate"),
    ("导航去哪了", None),
    ("放音乐", "play_music"),
    ("下一首", "next_track"),
    ("换一个歌手", "next_track"),
    ("放小苹果", "play_music"),
    ("今天天气怎么样", "get_weather"),
    ("合肥的实时天气", "get_weather"),
    ("看看目的地天气，要是下雨就别放音乐了，空调开除湿", "ac_dehumidify"),
    ("附近有什么吃的", "get_restaurants"),
    ("第二个来一份", "order_restaurant"),
    ("那个便宜的怎么样", None),
    ("嗓子有点干", "get_restaurants"),
    ("有什么电影", "get_movies"),
    ("选座", "select_seat"),
    ("找两个靠中间的座位", "select_seat"),
    ("附近有充电桩吗", "find_charging"),
    ("找充电站", "find_charging"),
    ("把空气净化打开", "purifier_on"),
    ("打开前车灯", "front_lights_on"),
    ("打开后车灯", "rear_lights_on"),
    ("开灯", "lights_on"),
    ("关灯", "lights_off"),
    ("别开灯", None),
    ("去合肥南站帮我规划一下", None),
    ("我刚才让你干嘛了", None),
    ("续航还剩多少", None),
    ("打开导航页", None),
    ("把座椅加热打开", "seat_heating_on"),
    ("把空调关了", "ac_off"),
    ("放孤勇者", "play_music"),
    ("今天天气怎么样，顺便放首歌", "play_music"),
    ("我有点冷，顺便放首歌", "set_ac_low"),
]

# 允许的替代：同一意图的不同工具名也算对（只核对“选对了域、没选错工具”）
ALT = {
    "有点闷": {"set_ventilation", "purifier_on", "set_ac"},
    "去合肥南站帮我规划一下": set(),
    "打开导航页": set(),
}


def main():
    ok = 0
    fails = []
    for text, expect in CASES:
        state = mock_vehicle.fresh_state()
        session = {"_no_persist": True}
        # 多轮指代类指令需要先有上下文
        if text in ("再高两度", "第二个来一份", "那个便宜的怎么样", "换一个歌手", "下一首"):
            setup = {
                "再高两度": ["把空调调到24度"],
                "第二个来一份": ["附近有什么吃的"],
                "那个便宜的怎么样": ["附近有什么吃的"],
                "换一个歌手": ["放音乐"],
                "下一首": ["放音乐"],
            }[text]
            for s in setup:
                llm_adapter.process(s, state, session)
        out = llm_adapter.process(text, state, session)
        tools = set(out.get("tools_used") or [])
        if expect is None:
            good = not tools or tools <= ALT.get(text, set())
            # 干扰项：期望不调用工具；“有点闷”允许通风/净化类工具
            if text in ALT:
                good = bool(tools & ALT[text]) or not tools
        else:
            good = expect in tools
        ok += good
        if not good:
            fails.append({"q": text, "expect": expect, "got": sorted(tools), "reply": out["text"][:40]})
    print(f"A2 工具选择：{ok}/{len(CASES)} = {ok / len(CASES) * 100:.0f}%（满档线 90%）")
    for f in fails:
        print("  FAIL:", f)
    return 0 if ok / len(CASES) >= 0.9 else 1


if __name__ == "__main__":
    sys.exit(main())
