# eval_adapter.py
# 评测适配层：命令行和 HTTP 共用同一入口，返回统一 JSON。
# CLI 用法：
#   python eval_adapter.py --input "把空调调到22度"
#   python eval_adapter.py --input "我冷，但想省电" --context '{"eco_priority": true}'
# HTTP 用法见 app.py：POST /api/eval，body {"input": "...", "context": {}}
# 注意：CLI 每次调用新建一份 Mock 状态（可复现）；HTTP 走服务器的共享状态（连续多轮）。
#
# 字段映射（预留官方评测集无损适配层）：
#   12月2日培训若公布官方评测脚本，只改下面 FIELD_ALIASES / RESPONSE_ALIASES 两个字典，
#   无需改动 evaluate() 主干：输入字段 query/prompt/input/text 任一都会被识别，
#   输出除统一 JSON 外还会按 tool_calls 标准格式补一份 response/reply/answer/text 别名。

import argparse
import json
import sys

import llm_adapter
import mock_vehicle

# 输入字段别名：官方评测脚本用什么字段名传指令，都能接住。
INPUT_FIELD_ALIASES = ("query", "prompt", "input", "text", "instruction", "utterance")
# 输出字段别名：除统一 JSON 字段外，补一份别名，方便官方脚本直接取。
RESPONSE_ALIASES = ("response", "reply", "answer", "text")
# tool_calls 标准格式：{"name": ..., "arguments": {...}}，供官方脚本核对工具调用。
TOOL_CALL_FIELD = "tool_calls"


def extract_input(payload):
    """从任意字段名的评测请求体里取出指令文本；取不到返回 None。"""
    if isinstance(payload, str):
        return payload
    if isinstance(payload, dict):
        for field in INPUT_FIELD_ALIASES:
            if isinstance(payload.get(field), str) and payload[field].strip():
                return payload[field]
    return None


def with_response_aliases(result):
    """给统一 JSON 补输出别名与 tool_calls 标准格式；原字段不动。"""
    text = result.get("text", "")
    for alias in RESPONSE_ALIASES:
        result.setdefault(alias, text)
    result.setdefault(TOOL_CALL_FIELD, [
        {"name": a.get("tool"), "arguments": a.get("args", {})}
        for a in result.get("actions", []) if a.get("tool")
    ])
    return result


def evaluate(input_text, context=None, state=None, session=None):
    """统一评测入口。返回 llm_adapter.process 的统一 JSON，另加 input 回显。"""
    context = context or {}
    state = state if state is not None else mock_vehicle.fresh_state()
    session = session if session is not None else {"preferences": {}, "last_intent": None, "history": []}
    session["_no_persist"] = True  # 评测不读不写 profile.json，保证同一输入每次结果可复现
    # context 可预置偏好，例如 {"eco_priority": true, "allergy": true}
    for k in ("cold_sensitive", "allergy", "eco_priority"):
        if k in context:
            session.setdefault("preferences", {})[k] = bool(context[k])
    # A2 故障模拟开关：context 里 simulate_tool_failure（工具名列表/单个名）、
    # simulate_llm_error（True）时，本轮按故障走，程序不崩溃。
    _ft = context.get("simulate_tool_failure") or context.get("simulate", {}).get("tool_failure") if isinstance(context.get("simulate"), dict) else context.get("simulate_tool_failure")
    if _ft:
        session["_fault_tools"] = [_ft] if isinstance(_ft, str) else list(_ft)
    if context.get("simulate_llm_error") or (isinstance(context.get("simulate"), dict) and context["simulate"].get("llm_error")):
        session["_simulate_llm_error"] = True
    result = llm_adapter.process(input_text, state, session)
    result["input"] = input_text
    result["context"] = context
    # 评测必填：本轮实际 input token 数、LLM 调用次数、工具调用顺序（M6/A2）。
    result["input_tokens"] = result.get("input_tokens", 0)
    result["llm_calls"] = result.get("llm_calls", 0)
    result["tool_failures"] = session.get("tool_failures", [])
    return with_response_aliases(result)


def main():
    parser = argparse.ArgumentParser(description="座舱助手评测适配层（Mock）")
    parser.add_argument("input_pos", nargs="?", default="", help="评测输入（位置参数），例如：把空调调到22度")
    parser.add_argument("--input", default="", help="评测输入，例如：把空调调到22度（与位置参数二选一）")
    parser.add_argument("--context", default="{}", help='JSON 字符串，例如：{"eco_priority": true}')
    parser.add_argument("--simulate-tool-failure", default="", help="模拟工具故障，工具名，例如 set_ac")
    parser.add_argument("--simulate-llm-error", action="store_true", help="模拟 LLM 超时/报错")
    args = parser.parse_args()
    try:
        context = json.loads(args.context)
    except Exception:
        print("context 不是合法 JSON", file=sys.stderr)
        sys.exit(2)
    if args.simulate_tool_failure:
        context["simulate_tool_failure"] = [args.simulate_tool_failure]
    if args.simulate_llm_error:
        context["simulate_llm_error"] = True
    _inp = args.input or args.input_pos
    if not _inp:
        parser.error("需要一条评测输入：python eval_adapter.py \"把空调调到22度\" 或 --input \"把空调调到22度\"")
    result = evaluate(_inp, context)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
