# run_tests.py
# 量化评测：只用标准库，直接调 llm_adapter.process（不走 HTTP，但逻辑与 HTTP 共用同一入口）。
# 每条用例用全新 Mock 状态 + 全新会话跑，steps 在同一状态/会话内连续跑。
# 输出 evaluation_log.json：每条输入、输出、调用工具、延迟、通过/失败 + 汇总（总通过率、分类通过率、平均延迟、高频平均延迟）。
# 数字全部实跑得出，不编造；不好看也照实写。
import json
import os
import time

# 测试时强制天气走 Mock（第 5.2.3 步：正式运行时先试实时天气接口），保证用例结果可复现。
os.environ["COCKPIT_MOCK_WEATHER"] = "1"

import llm_adapter
import mock_vehicle

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def main():
    with open(os.path.join(BASE_DIR, "test_cases.json"), "r", encoding="utf-8") as f:
        spec = json.load(f)
    cases = spec["cases"]
    results = []
    for case in cases:
        state = mock_vehicle.fresh_state()
        session = {"preferences": {}, "last_intent": None, "history": [], "focus_device": None, "_no_persist": True}
        # v0.4 新增：setup 预置状态（如低电量 {"soc_percent": 15}），active_page 预置前端所在页面。
        if case.get("setup"):
            state.update(case["setup"])
            # 预置 SOC 后按公式重算剩余电量与续航，保证状态自洽（剩余 = 60 kWh × SOC）
            if "soc_percent" in case["setup"]:
                state["battery_kwh_remaining"] = round(60.0 * state["soc_percent"] / 100, 1)
                cons = 13.4 + state.get("total_extra_power_kw", 0) * (100.0 / 45.0)
                state["range_km"] = int(round(state["battery_kwh_remaining"] / cons * 100))
        if case.get("active_page"):
            session["active_page"] = case["active_page"]
        if case.get("simulate_tool_failure"):
            session["_fault_tools"] = case["simulate_tool_failure"]
        if case.get("simulate_llm_error"):
            session["_simulate_llm_error"] = True
        last = None
        latencies = []
        for step in case["steps"]:
            last = llm_adapter.process(step, state, session,
                                       search_key=case.get("search_key"),
                                       amap_key=case.get("amap_key"))
            latencies.append(last.get("latency_ms", 0))
        checks = []
        ok = True
        # 工具检查
        for tool in case.get("expected_tools", []):
            passed = tool in (last.get("tools_used") or [])
            checks.append({"check": f"tools_used 含 {tool}", "passed": passed})
            ok = ok and passed
        if case.get("expected_no_tools"):
            passed = not (last.get("tools_used") or [])
            checks.append({"check": "未调用工具", "passed": passed})
            ok = ok and passed
        if case.get("expected_contains"):
            passed = case["expected_contains"] in (last.get("text") or "")
            checks.append({"check": f"text 含 {case['expected_contains']!r}", "passed": passed})
            ok = ok and passed
        if case.get("expected_not_contains"):
            passed = case["expected_not_contains"] not in (last.get("text") or "")
            checks.append({"check": f"text 不含 {case['expected_not_contains']!r}", "passed": passed})
            ok = ok and passed
        if case.get("expected_explanation_contains"):
            passed = case["expected_explanation_contains"] in (last.get("explanation") or "")
            checks.append({"check": f"explanation 含 {case['expected_explanation_contains']!r}", "passed": passed})
            ok = ok and passed
        if case.get("expected_profile_contains"):
            passed = case["expected_profile_contains"] in (last.get("profile_summary") or "")
            checks.append({"check": f"profile_summary 含 {case['expected_profile_contains']!r}", "passed": passed})
            ok = ok and passed
        if case.get("expected_options") is not None:
            passed = len(last.get("options") or []) == case["expected_options"]
            checks.append({"check": f"options 数量 = {case['expected_options']}", "passed": passed})
            ok = ok and passed
        if case.get("expected_llm_calls") is not None:
            passed = last.get("llm_calls") == case["expected_llm_calls"]
            checks.append({"check": f"llm_calls = {case['expected_llm_calls']}（实际 {last.get('llm_calls')}）", "passed": passed})
            ok = ok and passed
        # 第 5.2 步：llm_attempt 诊断检查（attempted 是否尝试、summary 是否含指定文案）。
        if case.get("expected_llm_attempted") is not None:
            _att = (last.get("llm_attempt") or {}).get("attempted")
            passed = _att == case["expected_llm_attempted"]
            checks.append({"check": f"llm_attempt.attempted = {case['expected_llm_attempted']}（实际 {_att}）", "passed": passed})
            ok = ok and passed
        if case.get("expected_llm_attempt_contains"):
            _sum = (last.get("llm_attempt") or {}).get("summary", "")
            passed = case["expected_llm_attempt_contains"] in _sum
            checks.append({"check": f"llm_attempt.summary 含 {case['expected_llm_attempt_contains']!r}（实际 {_sum!r}）", "passed": passed})
            ok = ok and passed
        if case.get("expected_input_tokens_max") is not None:
            passed = (last.get("input_tokens") or 0) <= case["expected_input_tokens_max"]
            checks.append({"check": f"input_tokens <= {case['expected_input_tokens_max']}（实际 {last.get('input_tokens')}）", "passed": passed})
            ok = ok and passed
        if case.get("expected_speak_contains"):
            passed = case["expected_speak_contains"] in (last.get("speak_text") or "")
            checks.append({"check": f"speak_text 含 {case['expected_speak_contains']!r}", "passed": passed})
            ok = ok and passed
        if case.get("expected_page"):
            passed = last.get("page") == case["expected_page"]
            checks.append({"check": f"page = {case['expected_page']!r}", "passed": passed})
            ok = ok and passed
        if case.get("expected_state"):
            for k, v in case["expected_state"].items():
                actual = (last.get("ui_state") or {}).get(k)
                passed = actual == v
                checks.append({"check": f"ui_state.{k} = {v!r}（实际 {actual!r}）", "passed": passed})
                ok = ok and passed
        results.append({
            "id": case["id"], "category": case["category"], "steps": case["steps"],
            "passed": ok, "checks": checks,
            "final_text": last.get("text"), "tools_used": last.get("tools_used"),
            "latency_ms": last.get("latency_ms"), "fast_path": last.get("fast_path"),
            "page": last.get("page"),
            "options_count": len(last.get("options") or []),
            "input_tokens": last.get("input_tokens"),
            "llm_calls": last.get("llm_calls"),
            # 第 5.2 步：日志里只存 llm_attempt 的一句话摘要，不存整个诊断对象——
            # 诊断对象每条约 200 字节、155 条要多占约 30KB，核心文件已超 500KB 自定目标；
            # 摘要已含结论（调通/未尝试/401/404/超时），检查项本身仍在 checks 里逐条留证。
            "llm_attempt": (last.get("llm_attempt") or {}).get("summary", ""),
            "speak_text": last.get("speak_text"),
        })

    # 第 5.2 步：默认模型映射自查（纯函数，不联网）——模型名留空时按厂商自动补默认模型。
    _dm_checks = [
        ("https://api.deepseek.com/v1", "deepseek-chat"),
        ("https://api.yjs.im/v1", "deepseek-chat"),
        ("https://api.openai.com/v1", "gpt-4o-mini"),
        ("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-turbo"),
        ("https://example-relay.test/v1", "deepseek-chat"),
    ]
    _dm_ok = all(llm_adapter._default_model_for(u) == m for u, m in _dm_checks)
    # 第 5.2.1 步：Base URL 归一化自查（纯函数，不联网）——只填到根域名时补 /v1/chat/completions，
    # 否则请求发到根地址上，中转站一般直接 403 拒绝；403 诊断要写清是服务器拒绝、可能模型无权。
    _url_checks = [
        ("https://api.yjs.im/", "https://api.yjs.im/v1/chat/completions"),
        ("https://api.yjs.im", "https://api.yjs.im/v1/chat/completions"),
        ("https://api.yjs.im/v1", "https://api.yjs.im/v1/chat/completions"),
        ("https://api.deepseek.com/v1/chat/completions", "https://api.deepseek.com/v1/chat/completions"),
    ]
    _url_ok = all(llm_adapter._llm_api_url(u) == m for u, m in _url_checks)
    _code403, _cn403 = llm_adapter._classify_llm_http_error(403)
    _url_ok = _url_ok and _code403 == "forbidden_403" and "403" in _cn403 and "模型" in _cn403
    # 第 5.2 步：按 Key 取默认模型的选择逻辑自查（纯函数，不联网）——优先常用名，没有就取列表第一个，空列表返回 None。
    _pick_checks = [
        (["gpt-4o", "gpt-4o-mini"], "gpt-4o-mini"),
        (["deepseek-chat", "deepseek-reasoner"], "deepseek-chat"),
        (["qwen-turbo", "qwen-plus"], "qwen-turbo"),
        (["some-custom-model"], "some-custom-model"),
        ([], None),
    ]
    _pick_ok = all(llm_adapter.pick_default_model(ids) == m for ids, m in _pick_checks)
    _dm_ok = _dm_ok and _pick_ok and _url_ok
    print(f"默认模型映射：{'通过' if _dm_ok else '未通过'}（DeepSeek/中转站 deepseek-chat、OpenAI gpt-4o-mini、通义 qwen-turbo；按 Key 取模型时优先常用名）")
    if not _dm_ok:
        for u, m in _dm_checks:
            print(f"  {u} -> {llm_adapter._default_model_for(u)}（期望 {m}）")

    total = len(results)
    passed_n = sum(1 for r in results if r["passed"])
    by_cat = {}
    for r in results:
        c = by_cat.setdefault(r["category"], {"total": 0, "passed": 0, "latencies": []})
        c["total"] += 1
        c["passed"] += 1 if r["passed"] else 0
        c["latencies"].append(r["latency_ms"])
    by_cat_out = {k: {"total": v["total"], "passed": v["passed"],
                       "pass_rate": round(v["passed"] / v["total"], 4) if v["total"] else 0,
                       "avg_latency_ms": round(sum(v["latencies"]) / len(v["latencies"]), 2) if v["latencies"] else 0}
                  for k, v in by_cat.items()}
    all_lat = [r["latency_ms"] for r in results]
    fast_lat = [r["latency_ms"] for r in results if r["category"] == "高频"]
    log = {
        "version": spec.get("version", "v0.2"),
        "generated_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "total": total, "passed": passed_n,
        "pass_rate": round(passed_n / total, 4) if total else 0,
        "avg_latency_ms": round(sum(all_lat) / len(all_lat), 2) if all_lat else 0,
        "fast_avg_latency_ms": round(sum(fast_lat) / len(fast_lat), 2) if fast_lat else 0,
        "by_category": by_cat_out,
        "results": results,
    }
    with open(os.path.join(BASE_DIR, "evaluation_log.json"), "w", encoding="utf-8") as f:
        # 第 5.1 步：机器生成的日志省体积——speak_text 是 final_text 第一句的重复、
        # options_count/page 为空时不写，证据内容（每条输入/输出/工具/检查项）一字未减。
        _log_out = dict(log)
        _log_out["results"] = [{k: v for k, v in r.items()
                                if k not in ("speak_text", "options_count")
                                and not (k == "page" and v is None)}
                               for r in results]
        json.dump(_log_out, f, ensure_ascii=False, separators=(",", ":"))  # 第 5 步：机器生成的证据日志用紧凑格式，省约 40KB，内容不变
    print(f"总计 {total} 条，通过 {passed_n} 条，通过率 {log['pass_rate']*100:.1f}%")
    print(f"平均延迟 {log['avg_latency_ms']} ms，高频平均延迟 {log['fast_avg_latency_ms']} ms")
    print("分类：")
    for k, v in by_cat_out.items():
        print(f"  {k}: {v['passed']}/{v['total']}，平均延迟 {v['avg_latency_ms']} ms")
    for r in results:
        if not r["passed"]:
            print(f"  未通过 {r['id']} {r['steps']}: {r['checks']} | 输出：{r['final_text']}")
    return 0 if passed_n == total and _dm_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
