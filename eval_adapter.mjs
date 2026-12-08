// eval_adapter.mjs — 评测适配层（方案 B，字段兼容原版 Python eval_adapter.py）
// CLI：node eval_adapter.mjs --input "把空调调到22度"
//      node eval_adapter.mjs "把空调调到22度" --simulate-tool-failure set_ac
//      node eval_adapter.mjs --input "..." --simulate-llm-error
// HTTP：POST /api/eval（见 server.mjs），body {"input": "...", "context": {}}
import { evaluate, freshState, loadMemory } from './server.mjs';

const args = process.argv.slice(2);
let input = '';
let context = {};
let simulateToolFailure = '';
let simulateLlmError = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--input' && args[i + 1]) input = args[++i];
  else if (args[i] === '--context' && args[i + 1]) { try { context = JSON.parse(args[++i]); } catch { console.error('context 不是合法 JSON'); process.exit(2); } }
  else if (args[i] === '--simulate-tool-failure' && args[i + 1]) simulateToolFailure = args[++i];
  else if (args[i] === '--simulate-llm-error') simulateLlmError = true;
  else if (!args[i].startsWith('--') && !input) input = args[i];
}
if (!input) { console.error('需要一条评测输入：node eval_adapter.mjs "把空调调到22度" 或 --input "把空调调到22度"'); process.exit(2); }
if (simulateToolFailure) context.simulate_tool_failure = [simulateToolFailure];
if (simulateLlmError) context.simulate_llm_error = true;
context.offline = true; // CLI 评测一律离线 Mock，可复现

const result = await evaluate(input, context, freshState(), loadMemory(), {});
console.log(JSON.stringify(result, null, 2));
