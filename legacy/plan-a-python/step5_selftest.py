#!/usr/bin/env python3
"""第 5 步自测取证：30 轮对话（A1 上下文稳态 + M3 记忆）、A2 故障、A3 高频快出、A4 域扩展对照。
结果写 token_curve.json 与 step5_evidence.json（提交物基础数据，供第 7 步报告引用）。
token 为估算值（中文字符 1 token、英文单词 1 token），非真实分词器结果。"""
import json, os, statistics, sys, time
BASE = os.path.expanduser("~/workspace/goals/goal-2/cockpit-assistant")
sys.path.insert(0, BASE)
import llm_adapter, mock_vehicle

def fresh():
    return mock_vehicle.fresh_state(), {"preferences": {}, "last_intent": None,
                                        "history": [], "focus_device": None, "_no_persist": True}

def run(state, sess, text):
    t0 = time.perf_counter()
    r = llm_adapter.process(text, state, sess)
    return r, (time.perf_counter() - t0) * 1000

DIALOGUE_30 = [
    "把空调调到24度", "放音乐", "导航去合肥南站", "音量调到60", "把空气净化打开",
    "今天天气怎么样", "附近有什么吃的", "第二个来一份", "有什么电影", "选座",
    "把空调调到22度", "下一首", "通勤模式", "找充电站", "合肥大学天气怎么样",
    "我有点冷", "音量加一格", "换一个歌手", "把空调调到23度", "开窗通风",
    "关灯", "导航去合肥大学", "放孤勇者", "把空气净化打开", "音量调到70",
    "今天天气怎么样", "附近有什么吃的", "那个便宜的怎么样", "把空调调到24度",
    "我刚才让你干嘛了",
]
MEMORY_Q = [
    ("再高两度", "26 度"),            # 空调 24→26，多轮后相对调温仍记得
    ("换一个歌手", "向云端"),          # 当前是孤勇者，下一首是向云端
    ("第二个来一份", "臭鳜鱼"),        # 餐厅列表仍在记忆里（第 27 轮查的）
    ("那个便宜的怎么样", "粥铺"),      # 按价格属性定位最便宜的
    ("续航还剩多少", "公里"),           # 状态查询
    ("我刚才让你干嘛了", "续航还剩多少"),  # 账本记得的是上一轮的真实输入（上一问就是续航查询）
    ("今天天气怎么样", "小雨"),         # 合肥天气
    ("导航去合肥南站", "合肥南站"),     # 导航命令
    ("我刚才让你干嘛了", "导航去合肥南站"),  # 账本记得导航
    ("音量调到70", "70"),              # 音量命令回显
]

def main():
    state, sess = fresh()
    for t in DIALOGUE_30:
        run(state, sess, t)
    curve = sess.get("token_curve", [])
    assert len(curve) == 30, f"token curve rounds {len(curve)} != 30"
    toks = [c["input_tokens"] for c in curve]
    avg15 = statistics.mean(toks[:15]); avg30 = statistics.mean(toks[15:])
    diff_pct = abs(avg30 - avg15) / avg15 * 100 if avg15 else 0
    # 第 6 轮起是否进入平台期：后 10 轮均值 vs 第 6-15 轮均值
    avg_mid = statistics.mean(toks[5:15]); avg_late = statistics.mean(toks[20:])
    plateau_pct = abs(avg_late - avg_mid) / avg_mid * 100 if avg_mid else 0
    # 记忆测试（第 30 轮后连续 10 问）
    mem = []
    for q, expect in MEMORY_Q:
        r, _ = run(state, sess, q)
        ok = expect in r["text"]
        mem.append({"q": q, "expect": expect, "ok": ok, "reply": r["text"][:80]})
    mem_acc = sum(m["ok"] for m in mem) / len(mem) * 100
    # A2 故障模拟：5 个任务，set_ac 故障（有替代路径）/ navigate 故障（无替代，如实告知）
    fault_tasks = [("把空调调到22度", ["set_ac"], True), ("把空调调到24度", ["set_ac"], True),
                   ("导航去合肥南站", ["navigate"], False), ("放音乐", ["play_music"], True),
                   ("把空调调到20度", ["set_ac"], True)]
    fault_done = 0; fault_detail = []
    for text, faults, expect_ok in fault_tasks:
        s2, ss2 = fresh(); ss2["_fault_tools"] = faults
        r, _ = run(s2, ss2, text)
        # 完成判定：替代路径执行成功，或如实告知失败且程序未崩溃（后者不算完成，但算妥善处理）
        alt_ok = any(a.get("failed") is not True and "替代路径" in (a.get("result") or "") for a in r.get("actions", []))
        completed = alt_ok or ("失败" not in r["text"] and bool(r.get("tools_used")))
        if completed:
            fault_done += 1
        fault_detail.append({"task": text, "fault": faults, "alt_ok": alt_ok, "reply": r["text"][:60]})
    fault_rate = fault_done / len(fault_tasks) * 100
    # A3 高频快出：10 条高频车控，LLM 调用 0 次、平均响应
    hf = ["音量加一格", "音量加一格", "把空调调到22度", "音量减一格", "下一首",
          "把空调调到23度", "音量加一格", "暂停音乐", "放音乐", "音量调到50"]
    s3, ss3 = fresh(); lats = []; llm_sum = 0; hf_ok = 0
    for t in hf:
        r, ms = run(s3, ss3, t); lats.append(ms); llm_sum += r.get("llm_calls", 0)
        if r.get("llm_calls", 0) == 0: hf_ok += 1
    # 衔接测试：快出后仍记得（10 问：回忆/撤销/恢复）
    link_q = [("我刚才让你干嘛了", "音量调到50"), ("撤销", "恢复到上一轮"), ("恢复", "恢复"),
              ("我刚才让你干嘛了", "恢复"), ("把空调调到23度", "23"), ("我刚才让你干嘛了", "把空调调到23度"),
              ("音量加一格", "音量"), ("我刚才让你干嘛了", "音量加一格"), ("放音乐", "孤勇者"), ("我刚才让你干嘛了", "放音乐")]
    link_ok = 0; link_detail = []
    for q, expect in link_q:
        r, _ = run(s3, ss3, q)
        ok = expect in r["text"]
        link_ok += ok
        link_detail.append({"q": q, "expect": expect, "ok": bool(ok)})
    # A4 域扩展对照：核心 3 域查询 vs 新增 7 域查询的平均 input token 与工具选择正确率
    core_q = [("把空调调到22度", "set_ac"), ("放音乐", "play_music"), ("导航去合肥南站", "navigate"),
              ("音量加一格", "volume_set"), ("把空气净化打开", "purifier_on")]
    new_q = [("今天天气怎么样", "get_weather"), ("附近有什么吃的", "get_restaurants"),
             ("有什么电影", "get_movies"), ("选座", "select_seat"), ("找充电站", "find_charging")]
    def measure(qs):
        s4, ss4 = fresh(); toks4 = []; correct = 0
        for t, tool in qs:
            r, _ = run(s4, ss4, t); toks4.append(r.get("input_tokens", 0))
            if tool in (r.get("tools_used") or []): correct += 1
        return statistics.mean(toks4), correct / len(qs) * 100
    core_avg, core_acc = measure(core_q)
    new_avg, new_acc = measure(new_q)
    inc_pct = (new_avg - core_avg) / core_avg * 100 if core_avg else 0
    evidence = {
        "version": "v0.5.0", "note": "token 为估算值（中文字符 1 token、英文单词 1 token），非真实分词器结果；官方阈值 T0/T/T2 未公布，按收敛趋势自测。",
        "a1_context_steady": {"rounds": 30, "avg_tokens_1_15": round(avg15, 1), "avg_tokens_16_30": round(avg30, 1),
                              "diff_pct": round(diff_pct, 1), "target_diff_pct_le": 15,
                              "plateau_pct_round6_15_vs_21_30": round(plateau_pct, 1),
                              "plateau": plateau_pct <= 15, "tokens_per_round": toks,
                              "memory_10q_accuracy_pct": round(mem_acc, 1), "memory_detail": mem},
        "a2_fault": {"tasks": len(fault_tasks), "completed": fault_done, "completion_pct": round(fault_rate, 1),
                     "target_pct_ge": 60, "detail": fault_detail},
        "a3_fast": {"high_freq_commands": len(hf), "llm_calls_total": llm_sum, "llm_calls_zero_pct": round(hf_ok / len(hf) * 100, 1),
                    "avg_latency_ms": round(statistics.mean(lats), 2), "max_latency_ms": round(max(lats), 2),
                    "target_avg_ms_le": 1000, "link_test_10": f"{link_ok}/10", "link_detail": link_detail},
        "a4_domain_expansion": {"domains_before": 3, "domains_after": 10,
                                 "core_3domain_avg_tokens": round(core_avg, 1), "core_tool_accuracy_pct": round(core_acc, 1),
                                 "new_7domain_avg_tokens": round(new_avg, 1), "new_tool_accuracy_pct": round(new_acc, 1),
                                 "token_increase_pct": round(inc_pct, 1), "target_increase_pct_le": 50},
    }
    with open(os.path.join(BASE, "token_curve.json"), "w", encoding="utf-8") as f:
        json.dump({"version": "v0.5.0", "rounds": 30, "curve": curve,
                   "avg_tokens_1_15": round(avg15, 1), "avg_tokens_16_30": round(avg30, 1),
                   "diff_pct": round(diff_pct, 1), "plateau_pct": round(plateau_pct, 1),
                   "note": evidence["note"]}, f, ensure_ascii=False, separators=(",", ":"))  # 紧凑格式，省体积，内容不变
    with open(os.path.join(BASE, "step5_evidence.json"), "w", encoding="utf-8") as f:
        json.dump(evidence, f, ensure_ascii=False, separators=(",", ":"))  # 紧凑格式，省体积，内容不变
    print(json.dumps({k: v for k, v in evidence.items() if k != "a1_context_steady"},
                     ensure_ascii=False, indent=2))
    print("A1 avg15", round(avg15, 1), "avg16-30", round(avg30, 1), "diff%", round(diff_pct, 1),
          "plateau%", round(plateau_pct, 1), "memory", round(mem_acc, 1), "%")
    print("A1 memory fails:", [m for m in mem if not m["ok"]])
    print("A3 link fails:", [d for d in link_detail if not d["ok"]])

if __name__ == "__main__":
    main()
