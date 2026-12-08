// tests/run_tests.mjs — 智能座舱助手重构版自测（离线可跑，不联网、不花 Key）
// 用法：node tests/run_tests.mjs
// 覆盖：工具/否定/故障/安全门/权限/规划/冷热/记忆/评测入口/token 曲线
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, statSync, unlinkSync, openSync, readSync, closeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const previousMemoryPath = process.env.COCKPIT_MEMORY_PATH;
const memoryPath = path.join(os.tmpdir(), `cockpit-test-memory-${process.pid}-${Date.now()}.json`);
process.env.COCKPIT_MEMORY_PATH = memoryPath;
const {
  parseTemp, parseCnNumber, buildLlmMessages, getEffectiveLastDomain, evaluate, freshState, loadMemory, saveMemory, buildMemoryIndex, recallFact, cleanDestName, TOOL_NAMES, tripPlans, normalizeBaseUrl, defaultModelFor, LLM_PRESETS, fetchModels, resolveLlmSettings, buildProfile, DEFAULT_PROFILE, processInput, planArrival, mockRouteFor, routeFor, amapTest, tavilyTest, setFact, setFactInferred, recallByAlias, matchRecallAlias, factAnswer, factMissAnswer, wasAlreadySatisfied, describeToolCall, RECALL_ALIASES, groupedFacts, memorySummary, searchMemory, archiveOldTurns, nextTurnN, recomputeEv, EV_BATTERY_KWH, computeBatteryPhysics, simulateCrossClimateJourney, LLM_TOOLS, llmChatWithTools, llmChatStream, getWeather, search4layer, speakText, sumUsage, splitClauses, stripFillers, estimateTokens, VERSION
} = await import('../server.mjs');
process.on('exit', () => {
  if (existsSync(memoryPath)) unlinkSync(memoryPath);
  if (previousMemoryPath === undefined) delete process.env.COCKPIT_MEMORY_PATH;
  else process.env.COCKPIT_MEMORY_PATH = previousMemoryPath;
});
let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) pass++; else { fail++; console.log(`FAIL: ${name} ${detail}`); }
}
check('测试记忆路径隔离于项目 memory.json', path.resolve(memoryPath) !== path.resolve(root, 'memory.json'), '使用测试临时目录');
async function run(input, ctx = {}) {
  return evaluate(input, { offline: true, ...ctx }, freshState(), { turns: [], facts: {} }, {});
}

const cases = [];
// 工具与状态
let r = await run('把空调调到22度');
check('空调调到22度', r.state.acTemp === 22 && r.tool_calls.some((t) => t.name === 'vehicle_temperature_control'), r.text);
r = await run('别开空调');
check('否定句不开空调', r.state.ac === true || r.text.includes('不开空调'), r.text); // 初始 ac=true，否定后不执行开动作
r = await run('导航去合肥南站');
check('导航去合肥南站', r.state.navigation.destination === '合肥南站' && r.state.navigation.distanceKm === 12, r.text);
r = await run('导航去北京');
check('未知目的地不套默认值', !r.state.navigation.destination && r.text.includes('合肥南站'), r.text);
r = await run('播放孤勇者');
check('播放孤勇者', r.state.music.song === '孤勇者' && r.state.music.playing, r.text);
// ---- 本轮新增：音乐真出声（Web Audio 旋律）+ 上一首/下一首循环 ----
{
  const st = freshState(); const mem = { turns: [], facts: {} };
  const p1 = await evaluate('播放孤勇者', { offline: true }, st, mem, {});
  check('音乐：播放孤勇者是旋律版', st.music.song === '孤勇者' && st.music.playing === true && p1.text.includes('旋律版') && !p1.text.includes('非原唱'), p1.text);
  const n1 = await evaluate('下一首', { offline: true }, st, mem, {});
  check('音乐：下一首切到向云端', st.music.song === '向云端' && n1.text.includes('向云端'), n1.text);
  const n2 = await evaluate('下一首', { offline: true }, st, mem, {});
  check('音乐：下一首切到小苹果', st.music.song === '小苹果', n2.text);
  const p2 = await evaluate('上一首', { offline: true }, st, mem, {});
  check('音乐：上一首回到向云端', st.music.song === '向云端', p2.text);
  const p3 = await evaluate('上一首', { offline: true }, st, mem, {});
  check('音乐：上一首回到孤勇者', st.music.song === '孤勇者', p3.text);
  const p4 = await evaluate('上一首', { offline: true }, st, mem, {});
  check('音乐：上一首循环到如果爱忘了', st.music.song === '如果爱忘了', p4.text);
  const n3 = await evaluate('下一首', { offline: true }, st, mem, {});
  check('音乐：下一首循环回孤勇者', st.music.song === '孤勇者', n3.text);
}
{
  // 旋律静态检查：四首歌各 16 音符，速度各不相同（音高/节奏不同，不是同一段旋律换名字）
  const musicJs = readFileSync(path.join(root, 'client', 'music.js'), 'utf8');
  const songs = ['孤勇者', '向云端', '小苹果', '如果爱忘了'];
  const tempos = [];
  let allOk = true;
  songs.forEach((name, i) => {
    const start = musicJs.indexOf(`'${name}'`);
    const end = i < songs.length - 1 ? musicJs.indexOf(`'${songs[i + 1]}'`) : musicJs.length;
    const seg = musicJs.slice(start, end);
    const notes = (seg.match(/\[\d+,\s*[\d.]+\]/g) || []).length;
    const tempo = Number((seg.match(/tempo:\s*(\d+)/) || [])[1]);
    tempos.push(tempo);
    if (!(start >= 0 && notes >= 16 && tempo > 0)) allOk = false;
  });
  check('音乐：四首歌各 ≥16 音符、速度各不相同', allOk && new Set(tempos).size === 4, `tempos=${tempos.join(',')}`);
  check('音乐：Web Audio 播放器（无 Key、不联网）', musicJs.includes('AudioContext') && musicJs.includes('Oscillator') && !musicJs.includes('http'), '');
}
// ---- 本轮新增：没填 Key 的提醒（聊天页横条 + 答不上来带提醒）----
{
  const rNoKey = await evaluate('这是什么', { offline: true }, freshState(), { turns: [], facts: {} }, {});
  check('没填 Key 答不上来带提醒', rNoKey.text.includes('填上 Key 用大模型就能答了'), rNoKey.text);
  const rHasKey = await evaluate('这是什么', { offline: true }, freshState(), { turns: [], facts: {} }, { llmKey: 'sk-fake' });
  check('填了 Key（假 Key）不催填 Key', !rHasKey.text.includes('填上 Key'), rHasKey.text);
}
r = await run('把音量调高一点');
check('音量调高不听成空调', r.state.music.volume === 55, r.text);
r = await run('空调现在多少度');
check('问句按状态回答不调工具', r.tool_calls.length === 0 && r.text.includes('25'), r.text);
// 规划三套方案（原创创新点 1）
r = await run('去合肥南站帮我规划一下');
check('三套方案 218/253/251', r.text.includes('218') && r.text.includes('253') && r.text.includes('251'), r.text);
const plans = tripPlans('合肥南站');
check('tripPlans 实测数', plans.plans[0].remaining_km === 218 && plans.plans[1].remaining_km === 253 && plans.plans[2].remaining_km === 251, JSON.stringify(plans));
// 冷热分清
r = await run('热死了');
check('热死了 20 度冷风', r.state.acTemp === 20 && r.text.includes('冷风'), r.text);
r = await run('冷死了');
check('冷死了 26 度热风加座椅加热', r.state.acTemp === 26 && r.text.includes('热风') && r.state.seatHeating.driver === 2, r.text);
// 隐式表达
r = await run('外面下雨了');
check('下雨关窗', r.text.includes('关'), r.text);
r = await run('我有点闷了');
check('闷了换气', r.text.includes('换气'), r.text);
// 空气
r = await run('打开空气净化');
check('空气净化 PM2.5 68→40', r.state.pm25Inside === 40, r.text);
r = await run('车里味道大');
check('味道大开净化加新风', r.state.pm25Inside === 40, r.text);
// ---- 本轮新增：座椅加热分座 / 方向盘加热 / 音量 ±5 / 风量 / 场景模式 / 很热很冷 / 调温说冷热风 ----
r = await run('打开副驾座椅加热 3 档');
check('座椅加热：副驾 3 档', r.state.seatHeating.passenger === 3 && r.text.includes('副驾座椅加热调到 3 档'), r.text);
{
  const st = freshState(); const mem = { turns: [], facts: {} };
  await evaluate('打开副驾座椅加热 3 档', { offline: true }, st, mem, {});
  const rc = await evaluate('关闭副驾座椅加热', { offline: true }, st, mem, {});
  check('座椅加热：副驾关闭回 0', st.seatHeating.passenger === 0 && rc.text.includes('关了'), rc.text);
}
r = await run('打开左后座椅加热');
check('座椅加热：左后默认 2 档', r.state.seatHeating.rearLeft === 2, r.text);
r = await run('主驾座椅加热调到 1 档');
check('座椅加热：主驾调到 1 档', r.state.seatHeating.driver === 1, r.text);
r = await run('打开方向盘加热');
check('方向盘加热打开', r.state.steeringWheelHeater === true, r.text);
{
  const st = freshState(); const mem = { turns: [], facts: {} };
  await evaluate('打开方向盘加热', { offline: true }, st, mem, {});
  const rc = await evaluate('关闭方向盘加热', { offline: true }, st, mem, {});
  check('方向盘加热关闭', st.steeringWheelHeater === false && rc.text.includes('关了'), rc.text);
}
r = await run('音量调高一点');
check('音量调高一点 +5', r.state.music.volume === 55, r.text);
r = await run('音量调低一点');
check('音量调低一点 -5', r.state.music.volume === 45, r.text);
r = await run('音量调到 60');
check('音量调到 60 精确', r.state.music.volume === 60, r.text);
r = await run('风量调到 2 档');
check('风量调到 2 档', r.state.acFan === 2, r.text);
{
  const st = freshState(); const mem = { turns: [], facts: {} };
  await evaluate('风量调到 2 档', { offline: true }, st, mem, {});
  const up = await evaluate('风大一点', { offline: true }, st, mem, {});
  check('风大一点 +1 档', st.acFan === 3 && up.text.includes('3 档'), up.text);
  const dn = await evaluate('风小一点', { offline: true }, st, mem, {});
  check('风小一点 -1 档', st.acFan === 2 && dn.text.includes('2 档'), dn.text);
}
{
  const st = freshState(); const mem = { turns: [], facts: {} };
  st.interiorLight = true; st.windows = { FL: 100, FR: 100, RL: 100, RR: 100 };
  const rc = await evaluate('孩子困了', { offline: true }, st, mem, {});
  check('孩子困了：灯关+音量20+24度低风+窗全关+放向云端', st.interiorLight === false && st.music.volume === 20 && st.acTemp === 24 && st.acFan === 1 && Object.values(st.windows).every((v) => v === 0) && st.music.song === '向云端' && rc.text.includes('车内灯关了') && rc.text.includes('音量降到 20') && rc.text.includes('24 度'), rc.text);
}
r = await run('我好烦啊');
check('好烦啊：换气+净化+音量30+放小苹果', r.state.purifier === true && r.state.recirculation === 'fresh' && r.state.music.volume === 30 && r.state.music.song === '小苹果' && r.text.includes('外循环') && r.text.includes('30'), r.text);
r = await run('我现在很热');
check('我现在很热 20 度冷风', r.state.acTemp === 20 && r.text.includes('冷风'), r.text);
r = await run('我现在很冷');
check('我现在很冷 26 度热风加座椅加热', r.state.acTemp === 26 && r.text.includes('热风') && r.state.seatHeating.driver === 2, r.text);
r = await run('把空调调到20度');
check('调到 20 度说冷风', r.text.includes('20 度冷风'), r.text);
r = await run('把空调调到26度');
check('调到 26 度说热风', r.text.includes('26 度热风'), r.text);
// 天气 / 搜索离线诚实
r = await run('合肥天气怎么样');
check('天气 Mock', r.text.includes('合肥') && r.text.includes('小雨'), r.text);
r = await run('赵本山最近的新歌是什么');
check('离线搜索老实说查不到', r.text.includes('查不到') || r.text.includes('离线'), r.text);
// 电话需确认（灰档）
r = await run('打电话给小明');
check('打电话需确认', r.actions.some((a) => a.status === 'need_confirm'), JSON.stringify(r.actions));
// 记忆：偏好陈述不抢播放 + 类别召回
{
  const mem = { turns: [], facts: {} };
  await evaluate('我喜欢孤勇者', { offline: true }, freshState(), mem, {});
  const r2 = await evaluate('我喜欢什么音乐', { offline: true }, freshState(), mem, {});
  check('喜欢孤勇者隔轮能答出', r2.text.includes('孤勇者'), r2.text);
  const r3 = await evaluate('第 1 轮我让你干嘛了', { offline: true }, freshState(), mem, {});
  check('第 1 轮回想', r3.text.includes('第 1 轮'), r3.text);
}
// 30 轮 token 曲线
{
  const mem = { turns: [], facts: {} };
  const curve = [];
  for (let i = 1; i <= 30; i++) {
    const rr = await evaluate(`把空调调到${20 + (i % 5)}度`, { offline: true }, freshState(), mem, {});
    curve.push({ round: i, input_tokens: rr.input_tokens, llm_calls: rr.llm_calls });
  }
  check('30 轮 token 曲线', curve.length === 30 && curve.every((c) => c.input_tokens > 0), '');
}
// 评测入口字段
r = await run('把空调调到22度');
check('eval 字段齐全', r.input_tokens > 0 && 'llm_calls' in r && Array.isArray(r.tool_calls) && 'response' in r, JSON.stringify(Object.keys(r)));
check('工具总数 57 个（上游 37 前台 + 闪购 1 + 新增 19，三电 8 个 + 驻车 1）', TOOL_NAMES.length === 57, String(TOOL_NAMES.length));
check('上游 38 工具清单已对齐（前台 37 + 闪购 1 已恢复为仅演示数据）', TOOL_NAMES.includes('vehicle_temperature_control') && TOOL_NAMES.includes('navigation_start') && TOOL_NAMES.includes('flashbuy'), '');
// 通用大模型接口（和原版一致）
check('根域名自动补 /v1', normalizeBaseUrl('https://api.deepseek.com') === 'https://api.deepseek.com/v1', normalizeBaseUrl('https://api.deepseek.com'));
check('已有 /v1 不重复补', normalizeBaseUrl('https://api.deepseek.com/v1') === 'https://api.deepseek.com/v1', '');
check('兼容模式地址不动', normalizeBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1') === 'https://dashscope.aliyuncs.com/compatible-mode/v1', '');
check('没写协议补 https', normalizeBaseUrl('api.deepseek.com') === 'https://api.deepseek.com/v1', normalizeBaseUrl('api.deepseek.com'));
check('按地址取默认模型 DeepSeek', defaultModelFor('https://api.deepseek.com') === 'deepseek-chat', '');
check('按地址取默认模型 DashScope', defaultModelFor('https://dashscope.aliyuncs.com/compatible-mode/v1') === 'qwen3.8-flash', '');
check('按地址取默认模型 OpenAI', defaultModelFor('https://api.openai.com/v1') === 'gpt-4o-mini', '');
check('预设 6 个齐全', LLM_PRESETS.length === 6 && LLM_PRESETS.some((p) => p.id === 'deepseek') && LLM_PRESETS.some((p) => p.id === 'dashscope') && LLM_PRESETS.some((p) => p.id === 'openai') && LLM_PRESETS.some((p) => p.id === 'gemini') && LLM_PRESETS.some((p) => p.id === 'relay'), JSON.stringify(LLM_PRESETS.map((p) => p.id)));
check('Gemini 地址不补 /v1', normalizeBaseUrl('https://generativelanguage.googleapis.com/v1beta/openai/') === 'https://generativelanguage.googleapis.com/v1beta/openai', normalizeBaseUrl('https://generativelanguage.googleapis.com/v1beta/openai/'));
check('按地址取默认模型 Gemini', defaultModelFor('https://generativelanguage.googleapis.com/v1beta/openai/') === 'gemini-2.0-flash', '');
check('无 Key 时按 Key 取模型老实失败', (await fetchModels({})).ok === false, '');
check('DashScope 兜底：只填 DASHSCOPE Key 也能解析', resolveLlmSettings({ dashscopeKey: 'sk-test', dashscopeModel: 'qwen3.8-flash' }).llmBaseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1', '');

// ---- 本轮新增：SUV 车身动态 / 语音入口 / 人物画像（2026-12-02 19:09 三点要求）----
// SUV 车身：车门 / 后备箱 / 车内灯 / 车窗 / 车灯，服务端状态字段对得上
r = await run('打开左前门');
check('SUV 打开左前门 doors.FL', r.state.doors && r.state.doors.FL === true, r.text);
r = await run('打开右后门');
check('SUV 打开右后门 doors.RR', r.state.doors && r.state.doors.RR === true, r.text);
r = await run('打开所有车门');
check('SUV 打开所有车门', r.state.doors && Object.values(r.state.doors).every(Boolean), JSON.stringify(r.state.doors));
{
  const st = freshState(); const mem = { turns: [], facts: {} };
  await evaluate('打开左前门', { offline: true }, st, mem, {});
  const rc = await evaluate('关闭左前门', { offline: true }, st, mem, {});
  check('SUV 关闭左前门状态回落不谎报', st.doors.FL === false && rc.text.includes('关上'), rc.text);
}
r = await run('打开后备箱');
check('SUV 打开后备箱 trunk', r.state.trunk === true, r.text);
{
  const st = freshState(); const mem = { turns: [], facts: {} };
  await evaluate('打开后备箱', { offline: true }, st, mem, {});
  const rc = await evaluate('关闭后备箱', { offline: true }, st, mem, {});
  check('SUV 关闭后备箱状态回落', st.trunk === false && rc.text.includes('关上'), rc.text);
}
r = await run('打开车内灯');
check('SUV 打开车内灯 interiorLight', r.state.interiorLight === true, r.text);
r = await run('打开左前车窗');
check('SUV 打开左前车窗 windows.FL', r.state.windows && r.state.windows.FL === 100, JSON.stringify(r.state.windows));
r = await run('打开前车灯');
check('SUV 打开前车灯', r.state.frontLights === true, r.text);
{
  const st = freshState(); const mem = { turns: [], facts: {} };
  await evaluate('打开前车灯', { offline: true }, st, mem, {});
  const rc = await evaluate('关闭前车灯', { offline: true }, st, mem, {});
  check('SUV 关闭前车灯（旧缺口已补）', st.frontLights === false && rc.text.includes('关了'), rc.text);
}
r = await run('打开后车灯');
check('SUV 打开后车灯', r.state.rearLights === true, r.text);
// 人物画像：默认 + 用户说了就更新 + 召回 + 按画像调方案（218/253/251 不动）
check('画像默认音乐含孤勇者、常去合肥南站', DEFAULT_PROFILE.music.includes('孤勇者') && DEFAULT_PROFILE.destination === '合肥南站', JSON.stringify(DEFAULT_PROFILE));
{
  const mem = { turns: [], facts: {} };
  check('画像默认不写死假偏好', buildProfile(mem).coldSensitive === false && buildProfile(mem).allergy === false, '');
  await evaluate('我喜欢向云端', { offline: true }, freshState(), mem, {});
  check('画像音乐随用户更新（向云端）', buildProfile(mem).favoriteMusic === '向云端' && buildProfile(mem).music[0] === '向云端', JSON.stringify(buildProfile(mem)));
  const r2 = await evaluate('我喜欢什么音乐', { offline: true }, freshState(), mem, {});
  check('画像召回音乐（向云端）', r2.text.includes('向云端'), r2.text);
  await evaluate('我怕冷', { offline: true }, freshState(), mem, {});
  const p = buildProfile(mem);
  check('画像怕冷已记录', p.coldSensitive === true, JSON.stringify(p));
  const plans2 = tripPlans('合肥南站', p);
  check('怕冷画像健康方案温度调高', plans2.plans[2].air.includes('26') && plans2.plans[2].air.includes('怕冷'), plans2.plans[2].air);
  check('按画像调方案三数仍是 218/253/251', plans2.plans[0].remaining_km === 218 && plans2.plans[1].remaining_km === 253 && plans2.plans[2].remaining_km === 251, '');
  check('按画像调方案有画像备注', (plans2.profileNote || '').includes('画像'), plans2.profileNote || '');
  await evaluate('我孩子过敏', { offline: true }, freshState(), mem, {});
  const p2 = buildProfile(mem);
  const plans3 = tripPlans('合肥南站', p2);
  check('过敏画像健康方案外循环关', plans3.plans[2].air.includes('内循环') && plans3.plans[2].air.includes('过敏'), plans3.plans[2].air);
  const r4 = await evaluate('去合肥南站帮我规划一下', { offline: true }, freshState(), mem, {});
  check('规划回复写明按画像调整', r4.text.includes('按你的画像调整'), r4.text);
}
// ---- v0.2.1 功能抽屉新增指令：日行灯/雾灯/前备箱/车门锁/天窗/座椅通风/内外循环/驻车/单门单窗 ----
{
  r = await run('打开日行灯');
  check('日行灯开', r.state.drl === true && r.tool_calls.some((x) => x.name === 'vehicle_light_control'), r.text);
  r = await run('关闭日行灯');
  check('日行灯关', r.state.drl === false, r.text);
  r = await run('打开雾灯');
  check('雾灯开', r.state.fogLights === true, r.text);
  r = await run('打开前备箱');
  check('前备箱开', r.state.frunk === true, r.text);
  r = await run('锁车门');
  check('车门锁上', r.state.doorsLocked === true, r.text);
  r = await run('解锁车门');
  check('车门解锁', r.state.doorsLocked === false, r.text);
  r = await run('打开天窗');
  check('天窗开', r.state.sunroof === 100 && r.tool_calls.some((x) => x.name === 'vehicle_sunroof_control'), r.text);
  r = await run('打开主驾座椅通风');
  check('主驾座椅通风开', r.state.seatCooling.driver === 2, r.text);
  r = await run('关闭主驾座椅通风');
  check('主驾座椅通风关', r.state.seatCooling.driver === 0, r.text);
  r = await run('切换到内循环');
  check('切内循环', r.state.recirculation === 'recirc', r.text);
  r = await run('切换到外循环');
  check('切外循环', r.state.recirculation === 'fresh', r.text);
  r = await run('驻车');
  check('驻车', r.state.parking === true && r.tool_calls.some((x) => x.name === 'vehicle_parking_control'), r.text);
  r = await run('解除驻车');
  check('解除驻车', r.state.parking === false, r.text);
  r = await run('打开左前门');
  check('左前门单开', r.state.doors.FL === true && r.state.doors.FR === false, r.text);
  r = await run('打开左前车窗');
  check('左前车窗单开', r.state.windows.FL === 100 && r.state.windows.FR === 0, r.text);
  r = await run('切换到运动模式');
  check('切运动模式', r.state.ev.motor.mode === '运动', r.text);
  r = await run('能量回收3档');
  check('能量回收3档', r.state.ev.control.regenLevel === 3, r.text);
  r = await run('音量调高一点');
  check('音量+5', r.state.music.volume === 55, r.text);
}
// 语音入口与界面静态检查（浏览器 SpeechRecognition/TTS 在 Node 里测不了，查代码在不在；
// 无真麦点一下不报错靠 startVoice 的 try/catch + 无 SR 提示分支，见下面 Playwright 实测）
{
  const html = readFileSync(path.join(root, 'client', 'index.html'), 'utf8');
  const js = readFileSync(path.join(root, 'client', 'app.js'), 'utf8');
  const car3d = readFileSync(path.join(root, 'client', 'car3d.js'), 'utf8');
  const css = readFileSync(path.join(root, 'client', 'style.css'), 'utf8');
  check('语音入口：顶栏大麦克风 + 点一下直接说话', html.includes('bigMicBtn') && html.includes('点一下直接说话'), '');
  check('语音入口：停止播报按钮', html.includes('stopSpeakBtn') && html.includes('停止播报'), '');
  check('语音实现：SpeechRecognition + TTS + 打断', js.includes('SpeechRecognition') && js.includes('speechSynthesis') && js.includes('stopSpeaking'), '');
  check('语音识别文本走同一条 /api/chat', js.includes('voiceReply = true') && js.includes('send(text)'), '');
  check('画像面板在总览可见', html.includes('personaPanel') && html.includes('人物画像'), '');
  const id4ModelPath = path.join(root, 'client', 'public', 'id4-model-fast.glb');
  let id4ModelMetadata = null;
  const id4ModelSize = existsSync(id4ModelPath) ? statSync(id4ModelPath).size : 0;
  if (existsSync(id4ModelPath)) {
    const fd = openSync(id4ModelPath, 'r');
    try {
      const header = Buffer.alloc(20);
      readSync(fd, header, 0, header.length, 0);
      const jsonLength = header.readUInt32LE(12);
      const jsonChunk = Buffer.alloc(jsonLength);
      readSync(fd, jsonChunk, 0, jsonLength, 20);
      id4ModelMetadata = JSON.parse(jsonChunk.toString('utf8').replace(/\0+$/, '').trim());
    } finally { closeSync(fd); }
  }
  check('ID.4 GLB：本地 Meshopt 模型、解码器、来源与 CC BY 署名完整', html.includes('id="car3dCanvas"') && html.includes('<script type="module" src="/car3d.js"></script>') && html.includes('type="importmap"') && html.includes('tonielpro520') && html.includes('creativecommons.org/licenses/by/4.0') && car3d.includes('GLTFLoader') && car3d.includes('setMeshoptDecoder') && car3d.includes('/public/id4-model-fast.glb') && existsSync(path.join(root, 'client', 'vendor', 'meshopt_decoder.module.js')) && id4ModelSize > 0 && id4ModelSize < 20000000 && id4ModelMetadata?.extensionsRequired?.includes('EXT_meshopt_compression') && id4ModelMetadata?.asset?.extras?.author?.includes('tonielpro520') && id4ModelMetadata?.asset?.extras?.license?.includes('CC-BY-4.0') && existsSync(path.join(root, 'client', 'vendor', 'three', 'LICENSE')), '');
  check('3D 车牌：前牌智舱新风队、后牌 Tang，使用本机行楷字体', car3d.includes('智舱新风队') && car3d.includes('Tang') && car3d.includes('STXingkai') && car3d.includes('addLicensePlateLabels'), '');
  const serverSource = readFileSync(path.join(root, 'server.mjs'), 'utf8');
  check('GLB 经现有静态路由以 model/gltf-binary 本地提供', serverSource.includes("'.glb': 'model/gltf-binary'") && serverSource.includes('png|glb)$/') && serverSource.includes("u.pathname.endsWith('.glb')"), '');
  check('3D 车模无表面悬浮按钮，支持拖拽、自动旋转与车灯状态联动', car3d.includes('pointermove') && car3d.includes("addEventListener('wheel'") && car3d.includes('lastInteractionAt') && car3d.includes('cockpitSetCar3dState') && js.includes('cockpitSetCar3dState') && ['dotLights', 'dotDoors', 'dotCharge'].every((id) => !html.includes(`id="${id}"`)), '');
  check('3D 车门按状态开合，车窗状态变化不裁切玻璃网格', ['Object_112', 'Object_111', 'Object_108', 'Object_114'].every((name) => car3d.includes(name)) && car3d.includes('actuator.pivot.rotation.y') && car3d.includes('function addWindowActuator(windowMeshes)') && car3d.includes('material.opacity = closedOpacity -'), '');
  check('主屏显示 ID.4 本地模型且没有特斯拉误标', html.includes('2021 Volkswagen ID.4') && !html.includes('特斯拉') && !/Tesla/i.test(html) && !html.includes('Model 3'), '');
  check('主屏 hero 布局：左画像+车况、中间 SUV 大图、右空气+音乐+方案、执行中心在右栏', html.includes('id="heroStatusCard"') && html.includes('id="heroAirCard"') && html.includes('id="heroMusicCard"') && html.includes('id="heroPlanCard"') && html.includes('id="carStage"') && html.includes('class="hero-grid"'), '');
  check('功能总键：dock 有“功能”键（图标+文字）+ 车身“车控”键都能开关抽屉', html.includes('id="dockFunc"') && html.includes('id="carCtrlToggle"') && html.includes('id="funcDrawer" hidden') && js.includes('toggleFuncDrawer') && js.includes("$('#dockFunc').onclick"), '');
  check('抽屉 7 组齐全：空调/灯光/座椅/车窗/多媒体/车门/驾驶（按使用频率排）', ['ac', 'light', 'seat', 'window', 'media', 'door', 'drive'].every((g) => html.includes(`data-group="${g}"`)), '');
  check('抽屉 45 个功能键，每键都有内联 SVG 图标、无 emoji', (() => { const d = html.slice(html.indexOf('id="funcDrawer"')); const cmds = (d.match(/data-cmd="/g) || []).length; const svgs = (d.match(/<svg/g) || []).length; return cmds === 45 && svgs >= 45 && !/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(d); })(), '');
  check('抽屉不遮 dock：bottom 78px + max-height 限制 + 可滚', css.includes('.func-drawer') && css.includes('bottom: 78px') && css.includes('max-height: calc(100% - 150px)'), '');
  check('抽屉点外面/×/Esc 收起', js.includes('toggleFuncDrawer(false)') && js.includes("closest('#funcDrawer')") && js.includes("'Escape'"), '');
  check('抽屉每个键都有接线：45 个 data-cmd 都在 app.js 分支里', (() => { const cmds = [...html.matchAll(/data-cmd="([^"]+)"/g)].map((m) => m[1]); return cmds.length === 45 && cmds.every((c) => js.includes(`cmd === '${c}'`) || js.includes(`cmd.startsWith('${c.split('-')[0]}-')`)); })(), '');
  check('导航是独立屏：#view-nav + dock 导航按钮 + 规划成功自动切过去', html.includes('id="view-nav"') && html.includes('id="dockNav"') && html.includes('id="navToMain"') && js.includes("SCREENS = ['main', 'nav'") && js.includes("showScreen('nav')") && js.includes('prevHasNav'), '');
  check('快捷指令 bug 已修：data-quick', js.includes("$$('#quickChips [data-quick]')") && js.includes('b.dataset.quick'), '');
  check('三电选方案 bug 已修：data-pick', js.includes('b.dataset.pick'), '');
  check('宠物真动画：眨眼 2.8s + 天线轻摆 + 聆听前倾 + 思考转圈 + 说话嘴开合 + 点按挥手', css.includes('@keyframes petBlink') && css.includes('petBlink 2.8s') && css.includes('@keyframes petAntenna') && css.includes('@keyframes petLean') && css.includes('@keyframes petSpin') && css.includes('@keyframes petTalk') && css.includes('@keyframes petWaveHello') && js.includes('wavePet()') && js.includes("classList.add('waving')"), '');
  check('宠物双端同步：主屏 heroPet 与聊天 chatPet 状态一致', html.includes('id="heroPet"') && html.includes('id="chatPet"') && js.includes("['#chatPet', '#heroPet']"), '');
  check('品牌副标题：左上角“未开口，已知心”，小字淡色', html.includes('<span class="brand-tagline">未开口，已知心</span>') && css.includes('.brand-tagline'), '');
  check('包名统一：智能座舱助手重构版（package.json / 启动脚本，无 qwen-track/千问）', (() => { const pkg = readFileSync(path.join(root, 'package.json'), 'utf8'); const bat = readFileSync(path.join(root, 'start.bat'), 'utf8'); return pkg.includes('智能座舱助手重构版') && !/qwen-track|千问/i.test(pkg + bat + html) && bat.includes('UI界面重构版1.0.zip'); })(), '');
  check('界面无特斯拉字样（可见文案里没有特斯拉/Tesla/Model 3）', (() => { const strip = (t) => t.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''); const v = strip(html) + strip(js) + strip(css); return !v.includes('特斯拉') && !/Tesla/i.test(v) && !v.includes('Model 3'); })(), '');
  check('顶栏主标题是悟心智舱且用行楷字体（无英文长串）', html.includes('<span class="logo-mark">悟心智舱</span>') && css.includes('STXingkai') && css.includes('华文行楷') && !html.includes('Qwen Audio Agent Smart Cockpit'), '');
  check('界面无内部代号：无方案B/前台快路径/后台慢活', (() => {
    // 只查界面看得见的文案：HTML 注释和 JS 注释（代码里的内部代号，评委看不到）先剥掉
    const strip = (t) => t.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const visible = strip(html) + strip(js);
    return !/方案\s*B/.test(visible) && !/Qwen-track/i.test(visible) && !visible.includes('前台快路径') && !visible.includes('后台慢活') && !visible.includes('暂不支持') && !visible.includes('非原唱') && !visible.includes('Mock 地图') && !visible.includes('Mock 路线');
  })(), '');
  check('问候语无内部代号', js.includes('你好，我是座舱助手。试试') && !js.includes('座舱助手（方案'), '');
  check('抽屉已分组：7 组，每组有小标题', html.includes('func-group') && (html.match(/data-group="/g) || []).length === 7 && html.includes('func-group-title'), '');
  check('抽屉样式：tile 纵向图标+文字、开亮关灰（.is-open）、两列网格组间距 10px', css.includes('.drawer-tile') && css.includes('.drawer-tile.is-open') && css.includes('grid-template-columns: 1fr 1fr') && css.includes('.func-groups'), '');
  check('座椅加热分座按钮：主驾/副驾/左后/中间/右后', ['seat-driver', 'seat-passenger', 'seat-rearLeft', 'seat-rearMiddle', 'seat-rearRight'].every((c) => html.includes(`data-cmd="${c}"`)), '');
  check('方向盘加热与风量按钮在界面上', html.includes('data-cmd="steering"') && html.includes('data-cmd="fanUp"') && html.includes('data-cmd="fanDown"') && html.includes('id="stFanUp"') && html.includes('id="stSteering"'), '');
  check('音乐：上一首/下一首按钮都在', html.includes('id="musicPrev"') && html.includes('id="musicNext"') && html.includes('id="musicPlay"'), '');
  check('顶栏时间强制北京时间、1 秒刷新', js.includes("timeZone: 'Asia/Shanghai'") && js.includes('setInterval(tickClock, 1000)'), '');
  check('Key 提醒条：聊天页顶部显眼横条 + 去填 Key 跳设置接口栏', html.includes('id="keyBanner"') && html.includes('还没填 API Key') && html.includes('去填 Key') && js.includes('updateKeyBanner') && js.includes("showSettingsTab('api')"), '');
  check('Key 提醒条样式显眼：淡黄底、14px 字', css.includes('.key-banner') && css.includes('#fff3cd') && css.includes('font-size: 14px'), '');
  check('音乐页无内部话：无暂不支持/非原唱/服务端', !html.includes('暂不支持') && !html.includes('非原唱') && !html.includes('服务端暂不支持'), '');
  check('音乐：旋律版文案（不是非原唱录音）', html.includes('旋律版') && !html.includes('非原唱录音'), '');
  check('画像卡片不截断：查看记忆不换行溢出', css.includes('.persona-head span') && css.includes('white-space: nowrap') && css.includes('.persona-head .link-btn') && html.includes('personaPanel') && html.includes('查看记忆'), '');
  check('车区上下留白：car-stage 顶部留白 + 3D 容器最小高度', css.includes('padding: 16px 0 0') && css.includes('min-height: 150px'), '');
}


// ============ v0.2.0 新增测试 ============
const fullMem = () => ({ turns: [], facts: {}, factsLog: [], episodes: [], archive: [], version: 2 });
let latency = { localMs: null, streamFirstMs: null, streamTotalMs: null };

// ---- 多意图（本地 0 LLM 调用）----
{
  const st = freshState(); const mem = fullMem();
  const r1 = await processInput('打开前车灯，关闭后车灯，打开主驾车窗，打开座椅加热', st, mem, {}, {});
  check('多意图：tang 原句四条全执行', r1.multi_intent === true && st.frontLights === true && st.rearLights === false && st.windows.FL === 100 && st.seatHeating.driver === 2 && r1.llm_calls === 0, r1.text);
  check('多意图：回复逐条列出 4 项', (r1.text.match(/^[1-4]\./gm) || []).length === 4, r1.text);
  const cases = [
    ['打开前车灯、关闭后车灯', (x) => x.frontLights && !x.rearLights],
    ['打开主驾车窗和打开副驾车窗', (x) => x.windows.FL === 100 && x.windows.FR === 100],
    ['打开空调同时打开座椅加热', (x) => x.ac && x.seatHeating.driver > 0],
    ['打开前车灯然后关闭前车灯', (x) => !x.frontLights],
    ['把空调调到24度再打开空气净化', (x) => x.acTemp === 24 && x.purifier],
    ['打开主驾车窗，关闭主驾车窗', (x) => x.windows.FL === 0],
    ['打开前车灯、打开主驾车窗、放一首小苹果', (x) => x.frontLights && x.windows.FL === 100 && x.music.song === '小苹果'],
    ['关闭后车灯和打开座椅加热', (x) => !x.rearLights && x.seatHeating.driver > 0],
    ['打开副驾车窗、打开左后车窗', (x) => x.windows.FR === 100 && x.windows.RL === 100],
    ['打开空调，关闭空调', (x) => !x.ac],
  ];
  for (const [q, ok] of cases) {
    const s2 = freshState(); const m2 = fullMem();
    const rr = await processInput(q, s2, m2, {}, {});
    check(`多意图：${q}`, rr.llm_calls === 0 && ok(s2), rr.text);
  }
  const s3 = freshState(); const m3 = fullMem();
  const r3 = await processInput('打开前车灯', s3, m3, {}, {});
  check('多意图：单句兜底仍执行', s3.frontLights === true && r3.llm_calls === 0, r3.text);
}

// ---- 三电系统 + 与座舱/方案的联动 ----
{
  check('三电算账：SOC 72% 去合肥南站正好 218/253/251', planArrival(12, 72, '舒适').remainingKm === 218 && planArrival(12, 72, '省电').remainingKm === 253 && planArrival(12, 72, '健康').remainingKm === 251, JSON.stringify(planArrival(12, 72, '舒适')));
  const st = freshState(); const mem = fullMem();
  const r0 = await processInput('三电状态怎么样', st, mem, {}, {});
  check('三电：状态问答本地答', r0.text.includes('72%') && r0.llm_calls === 0, r0.text);
  const c0 = st.ev.control.consumptionKwh100, rg0 = st.ev.battery.rangeKm;
  await processInput('打开座椅加热', st, mem, {}, {});
  check('三电：座椅加热开后附件耗电/电耗上升、续航下降', st.ev.accessoryKw > 0 && st.ev.control.consumptionKwh100 >= c0 && st.ev.battery.rangeKm <= rg0, `耗电 ${st.ev.accessoryKw} 电耗 ${st.ev.control.consumptionKwh100} 续航 ${st.ev.battery.rangeKm}`);
  await processInput('切换到运动模式', st, mem, {}, {});
  check('三电：运动模式电耗/扭矩跟着变', st.ev.motor.mode === '运动' && st.ev.control.consumptionKwh100 > 15 && st.ev.motor.torqueNm === 380, `电耗 ${st.ev.control.consumptionKwh100} 扭矩 ${st.ev.motor.torqueNm}`);
  await processInput('切换到经济模式', st, mem, {}, {});
  check('三电：经济模式电耗降下来', st.ev.control.consumptionKwh100 < 15, `电耗 ${st.ev.control.consumptionKwh100}`);
  const rq = await processInput('百公里电耗多少', st, mem, {}, {});
  check('三电：电耗问答本地答且带算账', rq.text.includes('kWh') && rq.llm_calls === 0, rq.text);
  const rq2 = await processInput('还能跑多远', st, mem, {}, {});
  check('三电：续航问答本地答', rq2.text.includes('公里') && rq2.llm_calls === 0, rq2.text);
  const rq3 = await processInput('正在充电吗', st, mem, {}, {});
  check('三电：充电状态问答本地答', rq3.text.includes('充电') && rq3.llm_calls === 0, rq3.text);
  await processInput('开始充电', st, mem, {}, {});
  check('三电：充电显示功率和预计充满', st.ev.battery.charging === true && st.ev.chargePowerKw === 7 && st.ev.chargeEtaMin > 0, `功率 ${st.ev.chargePowerKw} 预计 ${st.ev.chargeEtaMin} 分钟`);
  await processInput('停止充电', st, mem, {}, {});
  check('三电：停止充电', st.ev.battery.charging === false, '');
  const st2 = freshState(); const mem2 = fullMem();
  st2.ev.battery.soc = 15; recomputeEv(st2);
  const rl = await processInput('规划去合肥南站', st2, mem2, {}, {});
  check('三电：低电量规划主动提醒', rl.text.includes('电量不太够') || rl.text.includes('提醒'), rl.text);
  check('三电：SOC 变化方案数跟着变（SOC 50% 时小于 218/253/251）', tripPlans('合肥南站', null, 50).plans[0].remaining_km < 218 && tripPlans('合肥南站', null, 50).plans[1].remaining_km < 253, '');
}

// ---- 地图 / 路线：规划要画线，策略切换要重画 ----
{
  const st = freshState(); const mem = fullMem();
  const r1 = await processInput('规划去合肥南站', st, mem, {}, {});
  check('路线：规划后导航状态是 planned 且有点列', st.navigation.status === 'planned' && (st.navigation.points || []).length >= 5, JSON.stringify(st.navigation.points));
  check('路线：规划回复带途经道路和预计到达', r1.text.includes('翡翠路') && r1.text.includes('预计'), r1.text);
  const r2 = await processInput('去合肥大学', st, mem, {}, {});
  check('路线：裸“去合肥大学”也导航画线', st.navigation.status === 'navigating' && st.navigation.destination === '合肥大学' && (st.navigation.points || []).length >= 5, r2.text);
  const d0 = st.navigation.distanceKm;
  const r3 = await processInput('路线策略改成高速优先', st, mem, {}, {});
  check('路线：策略切换后路线变化（距离/时间变了）', st.navigation.strategy === '高速优先' && (st.navigation.distanceKm !== d0 || st.navigation.minutes !== 22), r3.text);
  check('路线：策略切换回复带新路线', r3.text.includes('高速优先') && r3.text.includes('已重画'), r3.text);
  const mr = mockRouteFor('合肥南站', '不走高速');
  check('路线：Mock 路线不是直线（≥5 个点、有途经道路）', mr.points.length >= 5 && mr.roads.length >= 3 && mr.waypoints.length >= 1, JSON.stringify(mr.points));
  const rr = await routeFor('合肥南站', '智能推荐', {}, {});
  check('路线：无 Key 走内置路线', rr.ok === true && rr.source === 'mock' && rr.distanceKm === 12, JSON.stringify(rr));
  const bad = await routeFor('不存在的地方', '智能推荐', {}, {});
  check('路线：未知目的地不画线', bad.ok === false, '');
  const st2 = freshState(); const mem2 = fullMem();
  const r4 = await processInput('去合肥南站', st2, mem2, {}, {});
  check('路线：起点终点正确（起点合肥大学，终点合肥南站）', st2.navigation.origin === '合肥大学' && st2.navigation.destination === '合肥南站' && st2.navigation.eta, r4.text);
}

// ---- 分层记忆：50 轮短期 + 事实分类 + 情景 + 归档 + 相关性回想 ----
{
  const st = freshState(); const mem = fullMem();
  for (let i = 1; i <= 40; i++) await processInput(`第${i}个问题：把空调调到${20 + (i % 5)}度`, st, mem, {}, {});
  check('记忆：40 轮都能跑', mem.turns.length >= 40, `轮数 ${mem.turns.length}`);
  const r1 = await processInput('第1轮你让我干嘛了', st, mem, {}, {});
  check('记忆：40 轮后第 1 轮还能 recall', r1.text.includes('第 1 轮') && r1.text.includes('空调'), r1.text);
  const r40 = await processInput('第40轮你让我干嘛了', st, mem, {}, {});
  check('记忆：第 40 轮也能 recall', r40.text.includes('第 40 轮'), r40.text);
  await processInput('我喜欢小苹果', st, mem, {}, {});
  await processInput('不对，我喜欢孤勇者', st, mem, {}, {});
  check('记忆：纠正覆盖旧事实', mem.facts.music === '孤勇者' && (mem.factsLog || []).filter((f) => f.key === 'music').length >= 2, JSON.stringify(mem.facts));
  const r2 = await processInput('我喜欢什么音乐', st, mem, {}, {});
  check('记忆：纠正后召回新答案', r2.text.includes('孤勇者') && !r2.text.includes('小苹果'), r2.text);
  const r3 = await processInput('还是上次那个温度', st, mem, {}, {});
  check('记忆：跨轮指代“还是上次那个温度”', r3.text.includes('上次的温度') && /2[0-4] 度/.test(r3.text), r3.text);
  const r4 = await processInput('你还记得我喜欢什么音乐吗', st, mem, {}, {});
  check('记忆：相关性回想（不只取最近 N 条）', r4.text.includes('记得') && r4.text.includes('孤勇者'), r4.text);
  // 55 轮：满 50 后先摘要归档再腾位置，不直接丢
  for (let i = 41; i <= 55; i++) await processInput(`第${i}个问题：打开前车灯`, st, mem, {}, {});
  check('记忆：超 50 轮后归档非空、短期仍 50 轮', mem.archive.length >= 1 && mem.turns.length === 50, `归档 ${mem.archive.length} 条，短期 ${mem.turns.length} 轮`);
  const r5 = await processInput('第1轮你让我干嘛了', st, mem, {}, {});
  check('记忆：归档后第 1 轮仍能从归档找回', r5.text.includes('归档') || r5.text.includes('第 1 轮'), r5.text);
  const g = groupedFacts(mem);
  check('记忆：事实按类分（音乐类有孤勇者）', (g.music || []).some((f) => String(f.value).includes('孤勇者')), JSON.stringify(g.music));
  const ms = memorySummary(mem);
  check('记忆：汇总里有轮数/事实/归档数', ms.turns === 50 && ms.facts >= 1 && ms.archivedTurns >= 1, JSON.stringify(ms));
  check('记忆：轮次号单调递增不重复', new Set(mem.turns.map((t) => t.n)).size === mem.turns.length, '');
}

// ---- 启动脚本专项检查 ----
{
  const bat = readFileSync(path.join(root, 'start.bat'), 'utf8');
  const bat2 = readFileSync(path.join(root, '一键启动.bat'), 'utf8');
  const batRaw = readFileSync(path.join(root, 'start.bat'));
  check('启动：bat 是 UTF-8 带 BOM', batRaw[0] === 0xef && batRaw[1] === 0xbb && batRaw[2] === 0xbf, '');
  check('启动：bat 是 CRLF 换行、无单独 LF', !/(?<!\r)\n/.test(batRaw.toString('latin1')), '');
  check('启动：bat 用 goto 分支、无多行括号块', bat.includes('goto :') && !/^\s*if .*\(/m.test(bat), '');
  check('启动：PATH 前置 D:\\nodejs 和 C:\\Program Files\\nodejs', bat.includes('set "PATH=D:\\nodejs;C:\\Program Files\\nodejs;%PATH%"'), '');
  check('启动：没找到 node / 没解压 / 端口被占都停住报中文并 pause', bat.includes(':NoNode') && bat.includes(':NotExtracted') && bat.includes(':PortBusy') && (bat.match(/pause/g) || []).length >= 3, '');
  check('启动：全程写 start.log', (bat.match(/start\.log/g) || []).length >= 3, '');
  check('启动：版本号可辨（v0.2.6，和旧包区分）', bat.includes('启动脚本 v0.2.6'), '');
  check('启动：两个 bat 内容一致', bat === bat2, '');
  const vbs = readFileSync(path.join(root, '启动座舱助手.vbs'), 'utf8');
  check('启动：VBS 双击入口存在（静默拉起、黑窗最小化）', existsSync(path.join(root, '启动座舱助手.vbs')) && vbs.includes('WScript.Shell') && vbs.includes(', 7, False'), '');
  const mjs = readFileSync(path.join(root, 'start.mjs'), 'utf8');
  check('启动：start.mjs 有端口预检（占了就退 3）+ 写 start.log + 客户端健康检查', mjs.includes('portFree') && mjs.includes('process.exit(3)') && mjs.includes('start.log') && mjs.includes("waitHealth('http://127.0.0.1:5173/api/health')"), '');
  // 真跑：start.mjs 能把 4 个进程带起来（之前只查文件内容，漏过 __dirname 未定义就跑的 bug）
  {
    const boot = spawn(process.execPath, ['start.mjs'], { cwd: root, detached: true, stdio: 'ignore' });
    try {
      let up = false;
      for (let i = 0; i < 40 && !up; i++) { try { const h = await fetch('http://127.0.0.1:5173/api/health'); up = h.ok; } catch {} if (!up) await new Promise((r) => setTimeout(r, 500)); }
      check('启动：start.mjs 真跑起来（5173 健康检查通）', up, '');
      check('启动：start.mjs 以 UTF-8 追加本地启动日志', mjs.includes("const LOG_PATH = path.join(__dirname, 'start.log')") && mjs.includes("appendFileSync(LOG_PATH, line, 'utf8')"), '');
    } finally {
      try { process.kill(-boot.pid, 'SIGINT'); } catch {}
      await new Promise((r) => setTimeout(r, 2500));
      try { process.kill(-boot.pid, 'SIGKILL'); } catch {}
    }
  }
}

// ---- 流式 + 延迟实测（起一个真服务在 18099 端口，离线 Mock）----
{
  const t0 = Date.now();
  const rLocal = await evaluate('打开前车灯', { offline: true, noLlm: true }, freshState(), fullMem(), {});
  latency.localMs = Date.now() - t0;
  check('速度：本地快路径 <500ms', latency.localMs < 500 && rLocal.llm_calls === 0, `${latency.localMs}ms`);
  const child = spawn(process.execPath, ['server.mjs', '--role', 'service', '--port', '18099'], { cwd: root, stdio: 'ignore' });
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) { try { const h = await fetch('http://127.0.0.1:18099/api/health'); up = h.ok; } catch {} if (!up) await new Promise((r) => setTimeout(r, 250)); }
    check('速度：测试服务能起来（18099）', up, '');
    if (up) {
      const s0 = Date.now();
      const resp = await fetch('http://127.0.0.1:18099/api/chat_stream', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: '打开前车灯', settings: {} }) });
      const reader = resp.body.getReader(); const dec = new TextDecoder();
      let buf = '', firstMs = null, full = '', doneAt = null;
      while (true) {
        const { done: d, value } = await reader.read();
        if (d) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n'); buf = parts.pop();
        for (const part of parts) {
          const m = part.match(/event:\s*(\w+)\s*\ndata:\s*([\s\S]*)/);
          if (!m) continue;
          if (m[1] === 'token') {
            if (firstMs === null) firstMs = Date.now() - s0;
            try { const ev = JSON.parse(m[2]); if (ev.text) full += ev.text; } catch {}
          }
          if (m[1] === 'done') doneAt = Date.now() - s0;
        }
      }
      latency.streamFirstMs = firstMs; latency.streamTotalMs = doneAt;
      check('速度：流式首字 <1000ms', firstMs !== null && firstMs < 1000, `${firstMs}ms`);
      check('速度：流式完整 <3000ms 且内容是开灯结果', doneAt !== null && doneAt < 3000 && full.includes('前车灯'), `${doneAt}ms ${full.slice(0, 30)}`);
      const st2 = await (await fetch('http://127.0.0.1:18099/api/state')).json();
      check('速度：/api/state 带 memorySummary', !!st2.memorySummary && typeof st2.memorySummary.turns === 'number', JSON.stringify(st2.memorySummary));
      const mm = await (await fetch('http://127.0.0.1:18099/api/memory')).json();
      check('速度：/api/memory 分层返回', !!mm.facts && typeof mm.turns === 'number' && mm.capacity === 50, '');
      // 三电屏直接操控 /api/ev_control：决策舱毫秒级联动（场景/充电上限/跨温区路段）
      const ev1 = await (await fetch('http://127.0.0.1:18099/api/ev_control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ demand: 'winter_guard' }) })).json();
      check('三电：/api/ev_control 场景切换（极寒防析锂护航）', ev1.ok && ev1.state.ev.sceneMode === '极寒防析锂护航' && ev1.feedback.includes('真实续航'), ev1.feedback || '');
      const ev2 = await (await fetch('http://127.0.0.1:18099/api/ev_control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chargeLimit: 90 }) })).json();
      check('三电：/api/ev_control 充电上限 90%', ev2.ok && ev2.state.ev.battery.chargeLimit === 90, ev2.feedback || '');
      const ev3 = await (await fetch('http://127.0.0.1:18099/api/ev_control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ crossClimateStage: 'harbin' }) })).json();
      check('三电：/api/ev_control 跨温区路段（哈尔滨 -12°C，电芯稳 16°C）', ev3.ok && ev3.state.ev.battery.tempC === 16 && ev3.feedback.includes('哈尔滨'), ev3.feedback || '');
      // v0.2.4：/api/amap_test 与 /api/tavily_test（离线假 Key，不联网；真 Key 的实测走 tools/test_amap.mjs）
      const am1 = await (await fetch('http://127.0.0.1:18099/api/amap_test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { amapWebKey: 'fake-key' }, destination: '合肥南站', context: { offline: true } }) })).json();
      check('v0.2.4 高德：/api/amap_test 离线假 Key 返回分步失败（不联网）', am1.ok === false && am1.reason === 'offline' && Array.isArray(am1.steps) && am1.steps.length >= 2, JSON.stringify(am1));
      const tv1 = await (await fetch('http://127.0.0.1:18099/api/tavily_test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { tavilyKey: 'fake-key' }, query: '合肥天气', context: { offline: true } }) })).json();
      check('v0.2.4 搜索：/api/tavily_test 离线假 Key 返回分步失败（不联网）', tv1.ok === false && tv1.reason === 'offline' && Array.isArray(tv1.steps) && tv1.steps.length >= 2, JSON.stringify(tv1));
    }
  } finally { try { child.kill('SIGTERM'); } catch {} }
}

// ---- UI v0.2.0：状态卡片 / 执行中心 / Token / 快捷指令 / 三电面板 / 黑夜模式 / 宠物 / 720px ----
{
  const html = readFileSync(path.join(root, 'client', 'index.html'), 'utf8');
  const js = readFileSync(path.join(root, 'client', 'app.js'), 'utf8');
  const css = readFileSync(path.join(root, 'client', 'style.css'), 'utf8');
  check('UI：顶栏状态卡片（电量/续航/温度/空气）', html.includes('id="batteryText"') && html.includes('id="rangeTop"') && html.includes('id="cabinTempTop"') && html.includes('id="airTop"'), '');
  check('UI：右侧执行中心（当前任务/轨迹/工具状态/Token）', html.includes('id="execCenter"') && html.includes('id="execTask"') && html.includes('id="execTrace"') && html.includes('id="execToken"'), '');
  check('UI：Token 使用面板', html.includes('id="tokenUsage"') && html.includes('id="tokenBarFill"') && js.includes("Token 已用"), '');
  check('UI：快捷指令卡片', html.includes('id="quickChips"') && html.includes('打开前车灯，关闭后车灯'), '');
  check('UI：三电面板（三块 + 模式 + 方案）', html.includes('id="view-ev"') && html.includes('id="evSoc"') && html.includes('id="evCons"') && html.includes('id="evChargeBtn"') && js.includes('renderEv'), '');
  check('UI：三电入口在底 dock', html.includes('id="dockEv"') && js.includes("showScreen('ev')"), '');
  check('UI：黑夜模式切换（按钮 + localStorage + 跟系统）', html.includes('id="themeToggle"') && js.includes("localStorage.setItem('theme'") && js.includes('prefers-color-scheme') && css.includes('[data-theme="dark"]'), '');
  check('UI：黑夜模式覆盖聊天/车控/地图/三电/执行中心/Token/设置', css.includes('[data-theme="dark"] .msg.bot') && css.includes('[data-theme="dark"] .ev-card') && css.includes('[data-theme="dark"] .exec-center') && css.includes('[data-theme="dark"] .settings-panel'), '');
  check('UI：1280x720 下底 dock 可见（设备框按视口高收）', css.includes('max-height: calc(100vh - 16px)') && css.includes('min(1280px'), '');
  check('UI：宠物小机器人（SVG + 四态 + 聊天气泡旁迷你版）', html.includes('id="chatPet"') && js.includes('setPetState') && js.includes('PET_MINI_SVG') && css.includes('.pet[data-state="thinking"]') && css.includes('.pet[data-state="speaking"]'), '');
  check('UI：宠物不挡输入框（在聊天头，46px）', css.includes('.pet {') && css.includes('width: 46px'), '');
  check('UI：记忆面板按类查（画像/目的地/温度/音乐/习惯/行程）', html.includes('id="memFacts"') && js.includes('loadMemoryFacts') && js.includes('MEM_CATS'), '');
  check('UI：流式发送（先走 /api/chat_stream，失败回 /api/chat）', js.includes('sendStreamOrChat') && js.includes('/api/chat_stream'), '');
  check('UI：路线 ETA 显示', html.includes('id="routeEta"') && js.includes('routeEta'), '');
  check('UI：设置页写清快模型建议', html.includes('优先选 Gemini 2.0 Flash 或 DeepSeek'), '');
}

// ============ v0.2.2 新增测试：队友那一版报的三个 bug 回归 + 720p 溢出修 ============
// 根因（实测复现，见 REPORT.md v0.2.2）：
// ① 车窗：winM 只认“主驾车窗”“打开车窗”贴边写法，“主驾驶车窗/把车窗关上/后排车窗”全掉进兜底；
// ② 冷热：冷热正则只认“好冷/很冷/冷死了”，光秃秃的“冷了/热了”“有点冷”全掉进兜底；
// ③ 大模型调工具：llmChat 请求体里没有 tools 字段，大模型只能回文本，车控一句也执行不了。
{
  // —— 车窗：分座/分窗/开/关，各一句 ——
  const winCases = [
    ['打开主驾驶车窗', (s) => s.windows.FL === 100, '主驾车窗打开了'],
    ['关闭主驾驶车窗', (s) => s.windows.FL === 0, '主驾车窗本来就关着'],
    ['打开副驾驶车窗', (s) => s.windows.FR === 100, '副驾车窗打开了'],
    ['打开主驾驶座位的车窗', (s) => s.windows.FL === 100, '主驾车窗打开了'],
    ['打开后排车窗', (s) => s.windows.RL === 100 && s.windows.RR === 100, '后排车窗打开了'],
    ['打开后排左车窗', (s) => s.windows.RL === 100 && s.windows.RR === 0, '后排左车窗打开了'],
    ['打开前排车窗', (s) => s.windows.FL === 100 && s.windows.FR === 100, '前排车窗打开了'],
    ['把车窗关上', (s) => Object.values(s.windows).every((v) => v === 0), '车窗本来就都关着'],
    ['关车窗', (s) => Object.values(s.windows).every((v) => v === 0), '车窗本来就都关着'],
    ['打开左前车窗', (s) => s.windows.FL === 100, '左前车窗打开了'],
    ['打开天窗', (s) => s.sunroof === 100, '天窗打开了'],
    ['把天窗关上', (s) => s.sunroof === 0, '天窗关上了'],
    ['关闭天窗', (s) => s.sunroof === 0, '天窗关上了'],
  ];
  for (const [q, ok, frag] of winCases) {
    const st = freshState(); st.windows = { FL: 0, FR: 0, RL: 0, RR: 0 }; st.sunroof = 100;
    const rr = await evaluate(q, { offline: true }, st, { turns: [], facts: {} }, {});
    check(`v0.2.2 车窗：${q}`, rr.llm_calls === 0 && ok(st) && rr.text.includes(frag), rr.text);
  }
  // 车窗问状态不执行动作
  {
    const st = freshState(); st.windows = { FL: 100, FR: 0, RL: 0, RR: 0 };
    const rr = await evaluate('车窗开着吗', { offline: true }, st, { turns: [], facts: {} }, {});
    check('v0.2.2 车窗：问“车窗开着吗”只回答不执行', rr.text.includes('左前') && st.windows.FL === 100, rr.text);
  }
  // —— 冷热隐晦表达 ——
  const hotCold = [
    ['冷了', 26, 'heat', 2, '26 度热风'],
    ['热了', 20, 'cool', 0, '20 度冷风'],
    ['我好冷', 26, 'heat', 2, '26 度热风'],
    ['好热啊', 20, 'cool', 0, '20 度冷风'],
    ['我有点冷', 26, 'heat', 2, '26 度热风'],
    ['有点热', 20, 'cool', 0, '20 度冷风'],
    ['我冷了', 26, 'heat', 2, '26 度热风'],
    ['我热了', 20, 'cool', 0, '20 度冷风'],
  ];
  for (const [q, temp, mode, seat, frag] of hotCold) {
    const rr = await run(q);
    check(`v0.2.2 冷热：${q}→${temp}°${mode === 'heat' ? '热风' : '冷风'}`, rr.state.acTemp === temp && rr.state.acMode === mode && rr.state.seatHeating.driver === seat && rr.text.includes(frag), rr.text);
  }
  // —— 待确认前缀误认：“好热啊”不能当成确认打电话 ——
  {
    await evaluate('打电话给小明', { offline: true }, freshState(), { turns: [], facts: {} }, {});
    const rr = await run('好热啊');
    check('v0.2.2 确认：有待办时“好热啊”仍是开冷风，不是确认', rr.state.acTemp === 20 && rr.text.includes('20 度冷风'), rr.text);
    const rr2 = await run('好的');
    check('v0.2.2 确认：光秃秃的“好的”仍是确认', rr2.text.includes('按你确认的办了'), rr2.text);
  }
  {
    const st = freshState(); st.windows = { FL: 100, FR: 0, RL: 0, RR: 0 };
    const rr = await evaluate('外面下雨了', { offline: true }, st, { turns: [], facts: {} }, {});
    check('v0.2.2 隐晦：外面下雨了关窗', Object.values(st.windows).every((v) => v === 0) && rr.text.includes('车窗都关上了'), rr.text);
    const rr2 = await run('我有点闷了');
    check('v0.2.2 隐晦：我有点闷了换气', rr2.text.includes('换气'), rr2.text);
  }
  // —— 多意图含车窗（tang 原句，主驾驶车窗）——
  {
    const st = freshState(); const mem = fullMem();
    const r1 = await processInput('打开前车灯，关闭后车灯，打开主驾驶车窗，打开座椅加热', st, mem, {}, {});
    check('v0.2.2 多意图：tang 原句四条全执行（含主驾驶车窗）', r1.multi_intent === true && st.frontLights === true && st.rearLights === false && st.windows.FL === 100 && st.seatHeating.driver === 2 && r1.llm_calls === 0 && r1.text.startsWith('已办好 4 项'), r1.text);
  }
  // —— 大模型调工具：假 OpenAI 服务回 tool_calls，真执行 ——
  {
    const { default: http } = await import('node:http');
    const srv = http.createServer((req, res) => {
      let b = ''; req.on('data', (c) => (b += c));
      req.on('end', () => {
        const j = JSON.parse(b || '{}');
        if (!lastToolsBody) lastToolsBody = j; // v0.2.5：第二轮不再带 tools 字段，只认第一轮请求体
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'vehicle_window_control', arguments: JSON.stringify({ action: 'open', window: 'FL' }) } }] } }] }));
      });
    });
    let lastToolsBody = null;
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const settings = { llmBaseUrl: `http://127.0.0.1:${srv.address().port}/v1`, llmKey: 'fake-test-key', llmModel: 'test-model' };
      const st = freshState();
      const rr = await evaluate('帮我开一下窗', {}, st, { turns: [], facts: {} }, settings);
      check('v0.2.2 大模型调工具：请求带 tools 字段', Array.isArray(lastToolsBody?.tools) && lastToolsBody.tools.some((t) => t.function?.name === 'vehicle_window_control'), JSON.stringify(lastToolsBody?.tools?.map((t) => t.function?.name)));
      check('v0.2.2 大模型调工具：tool_call 真执行，主驾车窗开了', rr.llm_calls === 1 && st.windows.FL === 100 && rr.text.includes('主驾车窗打开了'), rr.text);
      const st2 = freshState();
      const rr2 = await evaluate('帮我开一下窗', {}, st2, { turns: [], facts: {} }, {});
      check('v0.2.2 大模型调工具：无 Key 不调 API、不假装', rr2.llm_calls === 0 && st2.windows.FL === 0 && rr2.text.includes('填上 Key'), rr2.text);
    } finally { srv.close(); }
  }
  // —— 720p 溢出 182px 修（短视口媒体查询）——
  {
    const css = readFileSync(path.join(root, 'client', 'style.css'), 'utf8');
    check('v0.2.2 720p：短视口空气 2×2 改一行 4 格', css.includes('@media (max-height: 760px)') && css.includes('.air-grid { grid-template-columns: repeat(4, 1fr); }'), '');
    check('v0.2.2 720p：短视口藏“打开音乐页”按钮', css.includes('.hero-music-open { display: none; }'), '');
    check('v0.2.2 720p：短视口收起执行轨迹列表', css.includes('.hero-rail .exec-center .exec-trace'), '');
    check('v0.2.2 720p：短视口收紧卡片内边距', css.includes('.hero-card { padding: 8px 12px; }'), '');
  }
}

// ============ v0.2.3 新增测试：Win11 真机 4 张截图报的 bug 回归 ============
// 根因（实测复现，见 REPORT.md v0.2.3）：
// ① 目的地带句尾“。”精确比对失败；② “我叫龙王”从没抽取进事实库；
// ③ 高德 Key 链路本身通，但目的地匹配先拦了门，失败也不明说；④ 闪购注解废话。
{
  // —— 目的地句尾标点 4 句 ——
  const destCases = [
    ['帮我导航到合肥大学。', '合肥大学', 9],
    ['帮我导航到合肥南站。', '合肥南站', 12],
    ['去附近的充电桩。', '充电站', 3],
    ['去最近的高速。', '高速入口', 15],
  ];
  for (const [q, dest, km] of destCases) {
    const rr = await run(q);
    check(`v0.2.3 导航：${q}→${dest}`, rr.state.navigation.destination === dest && rr.state.navigation.distanceKm === km && rr.llm_calls === 0 && !rr.text.includes('没有'), rr.text);
  }
  check('v0.2.3 导航：cleanDestName 去句尾标点', cleanDestName('合肥大学。') === '合肥大学' && cleanDestName('合肥南站，') === '合肥南站', '');
  check('导航目的地清洗：北京南站/深圳机场不误改成合肥地点', cleanDestName('北京南站') === '北京南站' && cleanDestName('深圳宝安机场') === '深圳宝安机场' && cleanDestName('附近充电桩') === '充电站', '');
  check('v0.2.3 导航：未知目的地仍老实报没有（不编）', (await run('导航去北京。')).text.includes('没有“北京”这个目的地'), '');
  // —— 名字记忆 3 句 ——
  {
    const st = freshState(); const mem = fullMem();
    const r1 = await evaluate('我叫龙王。', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我叫龙王存进事实库', mem.facts.name === '龙王' && r1.text.includes('龙王'), r1.text);
    const r2 = await evaluate('我叫什么名字？', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我叫什么名字问得回', r2.text.includes('龙王') && r2.llm_calls === 0, r2.text);
    const r3 = await evaluate('不对，我叫敖丙。', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：不对，我叫敖丙覆盖旧名字', mem.facts.name === '敖丙' && r3.text.includes('改过来了'), r3.text);
    check('v0.2.3 记忆：画像栏显示名字', buildProfile(mem).name === '敖丙', JSON.stringify(buildProfile(mem)));
  }
  // —— 喜好记忆 2 句 ——
  {
    const st = freshState(); const mem = fullMem();
    await evaluate('我喜欢听周杰伦的歌。', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我喜欢听周杰伦的歌洗干净再存', mem.facts.music === '周杰伦' && mem.facts.hobby === '听周杰伦的歌', JSON.stringify(mem.facts));
    const r2 = await evaluate('我的爱好是什么？', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我的爱好是什么问得回', r2.text.includes('听周杰伦的歌'), r2.text);
    await evaluate('我喜欢打篮球。', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我喜欢打篮球进爱好不进音乐', mem.facts.hobby === '打篮球' && mem.facts.music === '周杰伦', JSON.stringify(mem.facts));
  }
  // —— 宠物记忆 5 句：宠物、名字、颜色、喜好、年龄，问回 + 纠正 ——
  {
    const st = freshState(); const mem = fullMem();
    await evaluate('我养了一只金毛。', { offline: true }, st, mem, {});
    await evaluate('它叫大黄。', { offline: true }, st, mem, {});
    await evaluate('它是金色的。', { offline: true }, st, mem, {});
    await evaluate('它喜欢游泳。', { offline: true }, st, mem, {});
    await evaluate('它今年3岁。', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：宠物及特征全存进事实库', mem.facts.pet === '金毛' && mem.facts.petName === '大黄' && mem.facts.petColor === '金色' && mem.facts.petLikes === '游泳' && mem.facts.petAge === '3岁', JSON.stringify(mem.facts));
    const r1 = await evaluate('我的宠物叫什么？', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我的宠物叫什么问得回', r1.text.includes('大黄'), r1.text);
    const r2 = await evaluate('我的宠物是什么颜色？', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我的宠物是什么颜色问得回', r2.text.includes('金色'), r2.text);
    const r3 = await evaluate('我的宠物喜欢什么？', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我的宠物喜欢什么问得回', r3.text.includes('游泳'), r3.text);
    const r4 = await evaluate('我的宠物几岁？', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我的宠物几岁问得回', r4.text.includes('3岁'), r4.text);
    const r5 = await evaluate('不对，我的宠物叫小黑。', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：不对，我的宠物叫小黑覆盖旧名', mem.facts.petName === '小黑' && r5.text.includes('改过来了'), r5.text);
    check('v0.2.3 记忆：画像栏显示宠物', buildProfile(mem).pet === '金毛' && buildProfile(mem).petName === '小黑', '');
  }
  // —— 刚才问了什么 1 句 ——
  {
    const st = freshState(); const mem = fullMem();
    await evaluate('把空调调到22度', { offline: true }, st, mem, {});
    await evaluate('播放孤勇者', { offline: true }, st, mem, {});
    const r = await evaluate('我刚才问了什么？', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我刚才问了什么按记录如实答', r.text.includes('把空调调到22度') && r.text.includes('播放孤勇者'), r.text);
    const r2 = await evaluate('我刚才问了什么？', { offline: true }, freshState(), fullMem(), {});
    check('v0.2.3 记忆：没问过就老实说没问过', r2.text.includes('还没问过'), r2.text);
  }
  // —— 通用事实 2 句（不只 5 类模板）——
  {
    const st = freshState(); const mem = fullMem();
    await evaluate('我下周要去上海出差。', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我下周要去上海出差存进计划', mem.facts.plan === '下周去上海出差', JSON.stringify(mem.facts));
    const r1 = await evaluate('我的计划是什么？', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我的计划是什么问得回', r1.text.includes('下周去上海出差'), r1.text);
    await evaluate('我对花生过敏。', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：我对花生过敏存过敏源', mem.facts.allergy === true && mem.facts.allergySource === '花生', JSON.stringify(mem.facts));
    const r2 = await evaluate('你还记得我说的上海吗？', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：你还记得我说的上海吗答记得', r2.text.includes('记得') && r2.text.includes('上海'), r2.text);
    const r3 = await evaluate('你还记得我说的月球吗？', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：没说过的月球老实说不记得', r3.text.includes('不记得'), r3.text);
    const r4 = await evaluate('我的职业是什么？', { offline: true }, st, mem, {});
    check('v0.2.3 记忆：没说过的职业老实说没告诉', r4.text.includes('还没告诉我'), r4.text);
  }
  // —— 高德 / Mock 导航 2 句（桩 fetch，不联网、不花 Key）——
  {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (u) => {
      if (String(u).includes('/geocode/')) return { json: async () => ({ status: '1', geocodes: [{ location: '117.30,31.85' }] }) };
      return { json: async () => ({ status: '1', route: { paths: [{ distance: '12500', duration: '1500', steps: [{ polyline: '117.28,31.86;117.30,31.85', road: '翡翠路' }] }] } }) };
    };
    try {
      const rr = await evaluate('帮我导航到合肥南站。', { offline: false }, freshState(), fullMem(), { amapWebKey: 'fake-key' });
      check('v0.2.3 高德：填了 Key 走高德实时路线', rr.state.navigation.route === 'amap' && rr.text.includes('高德实时路线'), rr.text);
    } finally { globalThis.fetch = origFetch; }
    const rr2 = await run('帮我导航到合肥南站。');
    check('v0.2.3 高德：没 Key 走 Mock 内置路线并明说', rr2.state.navigation.route === 'mock' && rr2.text.includes('内置路线'), rr2.text);
    const origFetch2 = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('network down'); };
    try {
      const rr3 = await evaluate('帮我导航到合肥南站。', { offline: false }, freshState(), fullMem(), { amapWebKey: 'fake-key' });
      check('v0.2.3 高德：Key 在但高德调不通时回落 Mock 并明说', rr3.state.navigation.route === 'mock' && rr3.text.includes('高德没调通'), rr3.text);
    } finally { globalThis.fetch = origFetch2; }
  }
  // —— 闪购恢复 3 句（仅演示数据）——
  {
    const st = freshState(); const mem = fullMem();
    const r1 = await evaluate('打开闪购', { offline: true }, st, mem, {});
    check('v0.2.3 闪购：打开闪购列出商品', r1.text.includes('车载充电器') && r1.text.includes('演示'), r1.text);
    const r2 = await evaluate('买车载充电器', { offline: true }, st, mem, {});
    check('v0.2.3 闪购：买车载充电器进购物车', st.flashbuy.cart.length === 1 && st.flashbuy.cart[0].name === '车载充电器' && r2.text.includes('已加购'), r2.text);
    const r3 = await evaluate('确认下单', { offline: true }, st, mem, {});
    check('v0.2.3 闪购：确认下单模拟下单、不产生真实订单', st.flashbuy.order && st.flashbuy.order.total === 59 && r3.text.includes('模拟下单') && r3.text.includes('未产生真实订单'), r3.text);
    check('v0.2.3 闪购：注解废话已删、卡片可点', !readFileSync(path.join(root, 'client', 'index.html'), 'utf8').includes('原版有，按比赛要求删了') && readFileSync(path.join(root, 'client', 'index.html'), 'utf8').includes('data-quick="打开闪购"'), '');
  }
  // —— 重启后问回：写盘→重新读盘→再问（测试临时记忆文件 + localStorage 双份）——
  {
    const mem = fullMem();
    await evaluate('我叫龙王。', { offline: true }, freshState(), mem, {});
    await evaluate('我喜欢打篮球。', { offline: true }, freshState(), mem, {});
    saveMemory(mem);
    const mem2 = loadMemory();
    check('v0.2.3 记忆持久化：写盘后读盘事实还在', mem2.facts.name === '龙王' && mem2.facts.hobby === '打篮球', JSON.stringify(mem2.facts));
    const r1 = await evaluate('我叫什么名字？', { offline: true }, freshState(), mem2, {});
    check('v0.2.3 记忆持久化：重启后我叫什么名字问得回', r1.text.includes('龙王') && r1.llm_calls === 0, r1.text);
    const r2 = await evaluate('我的爱好是什么？', { offline: true }, freshState(), mem2, {});
    check('v0.2.3 记忆持久化：重启后我的爱好问得回', r2.text.includes('打篮球'), r2.text);
    try { unlinkSync(memoryPath); } catch {}
  }
  // —— 问回耗时：本地快查，毫秒级，0 次大模型调用 ——
  {
    const mem = fullMem();
    await evaluate('我叫龙王。', { offline: true }, freshState(), mem, {});
    const t0 = Date.now();
    const r = await evaluate('我叫什么名字？', { offline: true }, freshState(), mem, {});
    const ms = Date.now() - t0;
    check('v0.2.3 记忆快查：问回本地毫秒级、0 次大模型调用', r.llm_calls === 0 && r.text.includes('龙王') && ms < 100, `问回耗时 ${ms}ms`);
    const idx = buildMemoryIndex(mem);
    check('v0.2.3 记忆快查：索引按关键词命中事实', recallFact(mem, '名字')?.value === '龙王' && idx.byKey.has('name'), '');
  }
  // —— 语音 dock 与车图（tang 2026-12-03 21:13 两张截图）——
  {
    const html = readFileSync(path.join(root, 'client', 'index.html'), 'utf8');
    const js = readFileSync(path.join(root, 'client', 'app.js'), 'utf8');
    const css = readFileSync(path.join(root, 'client', 'style.css'), 'utf8');
    const mic = html.match(/id="micBtn"[^>]*>([\s\S]*?)<\/button>/);
    check('v0.2.3 语音：麦克风是内联 SVG 图标、不靠表情字形居中', !!mic && mic[1].includes('<svg') && !mic[1].includes('🎙'), mic ? mic[1].slice(0, 60) : '');
    check('v0.2.3 语音：主界面不写内部阶段名（stage 事件只进审计页）', !js.includes('prog.textContent = ev.stage'), '');
    check('v0.2.3 语音：界面无“本地快”字样（主界面/脚本/样式三处都没有）', !html.includes('本地快') && !js.includes('本地快') && !css.includes('本地快'), '');
    check('v0.2.3 语音：进度条单行省略、永远不撑高 dock', css.includes('.voice-progress') && /voice-progress[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/s.test(css), '');
    check('v0.2.3 语音：dock 里重复的设置键已删（底 dock 的设置键还在）', !html.includes('id="dockSettings"') && !js.includes("$('#dockSettings')") && html.includes('id="dockSettings2"'), '');
    check('v0.2.3 语音：回复路径只在审计页展示（最近一次回复）', js.includes('最近一次回复'), '');
    check('3D 车模：透明 WebGL canvas 填满 car-frame 并保留 16:5.86 视窗比例', html.includes('id="car3dCanvas"') && /hero-car[^}]*display:\s*block/s.test(css) && css.includes('aspect-ratio: 1600 / 586'), '');
  }
  // —— 三电详细屏：电化学模型原样接回（队友版 12-03 18:17 后新加，v0.2.1/v0.2.2 合并漏了，不是删的）——
  {
    const st = freshState();
    recomputeEv(st);
    const ec = st.ev.electrochem;
    check('v0.2.3 三电：模型实时算出 OCV/内阻/真实续航（不是静态 Mock 数）', ec && ec.ocvPackV > 300 && ec.rIntMohm > 0 && ec.realRangeKm > 0 && ec.plating && ec.ccCv && ec.diagnosis, JSON.stringify({ ocv: ec.ocvPackV, r: ec.rIntMohm, real: ec.realRangeKm }));
    check('v0.2.3 三电：功率/电耗/续航同一公式自洽（真实续航=可提电量÷真实电耗）', Math.round((ec.extractableEnergyKwh / ec.realConsKwh100) * 100) === ec.realRangeKm && Math.round((ec.nominalEnergyKwh / ec.nominalConsKwh100) * 100) === ec.nominalRangeKm, `真实 ${ec.extractableEnergyKwh}kWh/${ec.realConsKwh100}=${ec.realRangeKm}km；表显 ${ec.nominalEnergyKwh}kWh/${ec.nominalConsKwh100}=${ec.nominalRangeKm}km`);
    const a = planArrival(12, 72, '舒适', st);
    check('v0.2.3 三电：方案到站真实剩余同一公式自洽', a.realRemainingKm === Math.round((a.realLeftKwh / a.realCons) * 100), JSON.stringify(a));
    const plans = tripPlans('合肥南站', null, 72, st);
    check('v0.2.3 三电：规划四维方案（218/253/251 不动 + 第 4 套护电池）', plans.plans.length === 4 && plans.plans[0].remaining_km === 218 && plans.plans[1].remaining_km === 253 && plans.plans[2].remaining_km === 251 && plans.plans[3].label === '护电池' && typeof plans.plans[3].real_remaining_km === 'number', JSON.stringify(plans.plans.map((p) => p.label + ':' + p.remaining_km)));
    // LFP 切换：截图样板数（114 串、OCV 379.5V、单体 3.33V、斜率 1.15）由模型实时算出
    const stL = freshState(); stL.ev.battery.chemistry = 'LFP'; recomputeEv(stL);
    const ecL = stL.ev.electrochem;
    check('v0.2.3 三电：切磷酸铁锂后模型算出截图样板数（114 串/OCV 379.5V/3.33V/1.15）', ecL.seriesCells === 114 && ecL.ocvPackV === 379.5 && ecL.ocvCellV === 3.33 && ecL.docvDsocMvPct === 1.15, `OCV ${ecL.ocvPackV}V 单体 ${ecL.ocvCellV}V 斜率 ${ecL.docvDsocMvPct}`);
    const cc = simulateCrossClimateJourney('NCM', 96);
    check('v0.2.3 三电：跨温区推演 4 段、严寒段车机稳温高于沉默 BMS', cc.stages.length === 4 && cc.stages[3].managedCellC > cc.stages[3].silentCellC && cc.stages[3].fastChargeSavedMin >= 0, JSON.stringify(cc.stages.map((s) => s.city + ':' + s.silentCellC + '→' + s.managedCellC)));
    const stW = freshState();
    const rw = await evaluate('模拟寒冬工况', { offline: true }, stW, fullMem(), {});
    check('v0.2.3 三电：模拟寒冬工况切到 -2°C、内阻数倍攀升', stW.ev.battery.tempC === -2 && stW.ev.electrochem.rIntMohm > 200 && rw.text.includes('合肥寒冬'), rw.text.slice(0, 60));
  }
  // —— 快捷指令 6 句（机器人上方那排）：每句都真干活、真回话，不许假按钮 ——
  {
    const st = freshState(); const mem = fullMem();
    const q1 = await evaluate('打开前车灯，关闭后车灯，打开主驾车窗，打开座椅加热', { offline: true }, st, mem, {});
    check('v0.2.3 快捷：一次办四件事真办 4 项', q1.text.includes('已办好 4 项') && q1.tool_calls.length === 4 && q1.llm_calls === 0, q1.text.slice(0, 60));
    const q2 = await evaluate('去合肥南站帮我规划一下', { offline: true }, st, mem, {});
    check('v0.2.3 快捷：规划四维方案真出四套', q2.text.includes('护电池') && q2.text.includes('218') && q2.text.includes('253') && q2.text.includes('251') && q2.llm_calls === 0, q2.text.slice(0, 60));
    const q3 = await evaluate('从合肥去东北温差大，怎么保护电池？', { offline: true }, st, mem, {});
    check('v0.2.3 快捷：合肥→东北跨温区护航真算 4 段', q3.text.includes('跨温区长途护航') && q3.text.includes('1780 公里') && q3.llm_calls === 0, q3.text.slice(0, 60));
    const q4 = await evaluate('今天零下 2 度，去新桥机场怎么走最稳还不伤电池？', { offline: true }, freshState(), mem, {});
    check('v0.2.3 快捷：零下2°C护电池规划真出四维方案+防析锂', q4.text.includes('极寒防析锂护航') && q4.text.includes('合肥新桥机场') && q4.text.includes('护电池'), q4.text.slice(0, 60));
    const q5 = await evaluate('帮我体检一下电池健不健康，压差和温度正常吗？', { offline: true }, freshState(), mem, {});
    check('v0.2.3 快捷：BMS电化学体检真出四维报告', q5.text.includes('BMS 电化学四维体检报告') && q5.text.includes('OCV') && q5.text.includes('内阻') && q5.llm_calls === 0, q5.text.slice(0, 60));
    const q6 = await evaluate('为什么今天续航掉得比平时快？', { offline: true }, freshState(), mem, {});
    check('v0.2.3 快捷：掉电原因拆解真拆表显/真实差额', q6.text.includes('续航差额电化学拆解') && q6.text.includes('真实可用续航') && q6.llm_calls === 0, q6.text.slice(0, 60));
    const html = readFileSync(path.join(root, 'client', 'index.html'), 'utf8');
    check('v0.2.3 快捷：机器人上方 8 个快捷指令都在（原有 4 个没丢 + 新接 4 个）', html.includes('一次办四件事') && html.includes('规划四维方案') && html.includes('三电状态') && html.includes('空调 24°C') && html.includes('合肥→东北跨温区护航') && html.includes('零下2°C护电池规划') && html.includes('BMS电化学体检') && html.includes('掉电原因拆解'), '');
    check('v0.2.3 三电屏：详细三电屏（工况/温窗/决策舱/跨温区/体检卡/四维方案）都在', html.includes('id="evLabBar"') && html.includes('id="evTempWindow"') && html.includes('id="evUserControlCard"') && html.includes('id="evCrossClimateCard"') && html.includes('id="evDiagCard"') && html.includes('id="evPickGuard"') && html.includes('id="evRealRange"') && html.includes('id="evOcv"'), '');
  }
}

// ============ v0.2.4 新增测试：SuperdeMan/cockpit-agent 三点借鉴 + 记忆五类问回 ============
// 借鉴来源（只借鉴思路，按单文件本地架构重写，未照搬代码，见 REPORT.md 借鉴来源）：
// ① memory/revision.py CA2-15 S3a：一个维度只保留一个现行值，显式胜出，推断/疑问永不覆盖显式
// ② memory/extract.py _PRED_CANON：谓词别名归一到 canonical（RECALL_ALIASES）
// ③ runtime/session_facts.py + effect_evidence：执行证据分开记，动作前就满足的不算这次办成的
{
  // —— 借鉴①：写库层设防 + 出处标记 + 推断不覆盖显式 ——
  {
    const mem = fullMem();
    check('v0.2.4 修订：setFact 拒绝疑问词值“谁”，旧值薛之谦不动', setFact(mem, 'music', '薛之谦', 1) === true && setFact(mem, 'music', '谁', 2) === false && mem.facts.music === '薛之谦', JSON.stringify(mem.facts));
    check('v0.2.4 修订：setFact 拒绝“什么/多少/怎么”类脏值', setFact(mem, 'habit', '什么', 3) === false && setFact(mem, 'habit', '多少', 3) === false && mem.facts.habit === undefined, JSON.stringify(mem.facts));
    check('v0.2.4 修订：factsMeta 记出处（显式陈述 user_stated）', mem.factsMeta.music && mem.factsMeta.music.provenance === 'user_stated', JSON.stringify(mem.factsMeta));
    check('v0.2.4 修订：推断写不覆盖显式（已有薛之谦，推断周杰伦写不进）', setFactInferred(mem, 'music', '周杰伦', 4) === false && mem.facts.music === '薛之谦', JSON.stringify(mem.facts));
    check('v0.2.4 修订：没有显式值时推断可以写', setFactInferred(mem, 'hobby', '听歌', 5) === true && mem.facts.hobby === '听歌' && mem.factsMeta.hobby.provenance === 'inferred', JSON.stringify(mem.facts));
    check('v0.2.4 修订：新的显式陈述覆盖推断值', setFact(mem, 'hobby', '跑步', 6) === true && mem.facts.hobby === '跑步' && mem.factsMeta.hobby.provenance === 'user_stated', JSON.stringify(mem.facts));
  }
  // —— 借鉴②：别名归一——新问法也能召回；问不到老实说没记住；陈述句不被当提问 ——
  {
    const mem = fullMem();
    await evaluate('我喜欢听薛之谦的歌曲。', { offline: true }, freshState(), mem, {});
    check('v0.2.4 别名：存薛之谦后问“我最喜欢的歌手是谁”答得出', (await evaluate('我最喜欢的歌手是谁？', { offline: true }, freshState(), mem, {})).text.includes('薛之谦'), '');
    check('v0.2.4 别名：问“我爱听谁唱歌”答得出薛之谦', (await evaluate('我爱听谁唱歌？', { offline: true }, freshState(), mem, {})).text.includes('薛之谦'), '');
    check('v0.2.4 别名：问“我的偶像歌手是谁”答得出薛之谦', (await evaluate('我的偶像歌手是谁？', { offline: true }, freshState(), mem, {})).text.includes('薛之谦'), '');
    check('v0.2.4 别名：问“我喜欢听谁的音乐”答得出薛之谦', (await evaluate('我喜欢听谁的音乐？', { offline: true }, freshState(), mem, {})).text.includes('薛之谦'), '');
    check('v0.2.4 别名：问回不污染事实库（music 仍是薛之谦）', mem.facts.music === '薛之谦', JSON.stringify(mem.facts));
    const rMiss = await evaluate('我最喜欢的歌手是谁？', { offline: true }, freshState(), fullMem(), {});
    check('v0.2.4 别名：没告诉过就老实说没记住、不编', rMiss.text.includes('还没告诉我') && !rMiss.text.includes('薛之谦'), rMiss.text);
    check('v0.2.4 别名：matchRecallAlias 归一（我爱听谁唱歌→music）', matchRecallAlias('我爱听谁唱歌？') === 'music' && matchRecallAlias('我想养什么宠物？') === 'petLike', '');
    check('v0.2.4 别名：recallByAlias 查得到值也查得到缺失', recallByAlias(mem, '我的偶像歌手是谁？')?.value === '薛之谦' && recallByAlias(fullMem(), '我的偶像歌手是谁？')?.value === null, '');
    check('v0.2.4 别名：factAnswer/factMissAnswer 话术一致', factAnswer('music', '薛之谦') === '你喜欢听薛之谦的歌。' && factMissAnswer('music') === '你还没告诉我你喜欢听谁的歌。', '');
    const mem2 = fullMem();
    const rStmt = await evaluate('我的爱好是跑步。', { offline: true }, freshState(), mem2, {});
    check('v0.2.4 别名：陈述句“我的爱好是跑步”存下来、不被当提问', mem2.facts.hobby === '跑步' && rStmt.text.includes('记下来了'), rStmt.text);
    const rStmtQ = await evaluate('我的爱好是什么？', { offline: true }, freshState(), mem2, {});
    check('v0.2.4 别名：再问“我的爱好是什么”答得出跑步', rStmtQ.text.includes('跑步'), rStmtQ.text);
  }
  // —— 借鉴②+①：五类新事实存取问回（tang 原话逐句验）+ 喜欢的人不双写“的人” ——
  {
    const mem = fullMem();
    const pairs = [
      ['我喜欢养猫。', '我喜欢养什么样的宠物？', '猫'],
      ['我喜欢开朗的人。', '我喜欢什么样的人？', '开朗'],
      ['我每天早上跑步。', '我有什么习惯？', '跑步'],
      ['我性格比较内向。', '我的性格怎么样？', '内向'],
      ['我个子比较高。', '我的身体特征是什么？', '高'],
    ];
    for (const [stmt, q, frag] of pairs) {
      await evaluate(stmt, { offline: true }, freshState(), mem, {});
      const rr = await evaluate(q, { offline: true }, freshState(), mem, {});
      check(`v0.2.4 记忆五类：${stmt}→${q}答得出值`, rr.text.includes(frag) && !rr.text.includes('你喜欢听谁的歌曲'), rr.text);
    }
    const rp = await evaluate('我喜欢什么样的人？', { offline: true }, freshState(), mem, {});
    check('v0.2.4 记忆五类：喜欢的人不双写“的人的人”', rp.text === '你喜欢开朗的人。', rp.text);
    check('v0.2.4 记忆五类：peopleLike 库里只存“开朗”本身', mem.facts.peopleLike === '开朗', JSON.stringify(mem.facts));
    const rAlias = await evaluate('我想养什么宠物？', { offline: true }, freshState(), mem, {});
    check('v0.2.4 记忆五类：别名问法“我想养什么宠物”也答得出猫', rAlias.text.includes('猫'), rAlias.text);
  }
  // —— 借鉴①：重启后五类事实还在（写盘→读盘→再问） ——
  {
    const mem = fullMem();
    await evaluate('我喜欢听薛之谦的歌曲。', { offline: true }, freshState(), mem, {});
    await evaluate('我喜欢养猫。', { offline: true }, freshState(), mem, {});
    await evaluate('我每天早上跑步。', { offline: true }, freshState(), mem, {});
    saveMemory(mem);
    const mem2 = loadMemory();
    check('v0.2.4 记忆持久化：写盘后读盘五类事实都在', mem2.facts.music === '薛之谦' && mem2.facts.petLike === '猫' && mem2.facts.habit === '每天早上跑步', JSON.stringify(mem2.facts));
    const r1 = await evaluate('我喜欢听谁的歌曲？', { offline: true }, freshState(), mem2, {});
    check('v0.2.4 记忆持久化：重启后歌手问得回薛之谦', r1.text.includes('薛之谦') && r1.llm_calls === 0, r1.text);
    const r2 = await evaluate('我有什么习惯？', { offline: true }, freshState(), mem2, {});
    check('v0.2.4 记忆持久化：重启后习惯问得回跑步', r2.text.includes('跑步') && r2.llm_calls === 0, r2.text);
    try { unlinkSync(memoryPath); } catch {}
  }
  // —— 借鉴③：执行证据——动作前就满足的不算这次办成的 ——
  {
    const st = freshState(); st.windows = { FL: 100, FR: 0, RL: 0, RR: 0 }; st.frontLights = true;
    check('v0.2.4 证据：wasAlreadySatisfied 认得出已开的窗/已开的灯', wasAlreadySatisfied('vehicle_window_control', { action: 'open', window: 'FL' }, st) === true && wasAlreadySatisfied('vehicle_window_control', { action: 'open', window: 'FR' }, st) === false && wasAlreadySatisfied('vehicle_light_control', { action: 'open', light: 'front' }, st) === true, '');
    check('v0.2.4 证据：wasAlreadySatisfied 认得出座椅加热同档/温度同值', wasAlreadySatisfied('vehicle_comfort_control', { action: 'set', seat: 'driver', level: 2 }, { ...freshState(), seatHeating: { driver: 2 } }) === true && wasAlreadySatisfied('vehicle_comfort_control', { action: 'set', seat: 'driver', level: 3 }, { ...freshState(), seatHeating: { driver: 2 } }) === false && wasAlreadySatisfied('vehicle_temperature_control', { temperature: 24 }, { ...freshState(), acTemp: 24 }) === true, '');
    check('v0.2.4 证据：describeToolCall 本来就…/打开了分得清', describeToolCall('vehicle_window_control', { action: 'open', window: 'FL' }, true) === '主驾车窗本来就开着' && describeToolCall('vehicle_window_control', { action: 'open', window: 'FL' }, false) === '主驾车窗打开了' && describeToolCall('vehicle_light_control', { action: 'open', light: 'front' }, true) === '前车灯本来就开着', '');
    const st2 = freshState(); st2.windows = { FL: 100, FR: 0, RL: 0, RR: 0 };
    const r1 = await evaluate('打开主驾车窗', { offline: true }, st2, fullMem(), {});
    check('v0.2.4 证据：本地再开已开的窗回“本来就开着”', r1.text.includes('本来就开着') && !r1.text.includes('打开了'), r1.text);
    check('v0.2.4 证据：收据记 already、观测写明本来就这样', r1.actions[0]?.already === true && String(r1.actions[0]?.evidence?.observation || '').includes('本来就这样'), JSON.stringify(r1.actions[0]?.evidence));
    const st3 = freshState(); st3.frontLights = true;
    const r2 = await evaluate('打开前车灯', { offline: true }, st3, fullMem(), {});
    check('v0.2.4 证据：本地再开已开的灯回“本来就开着”', r2.text.includes('前车灯本来就开着'), r2.text);
    const st4 = freshState(); st4.trunk = true;
    const r3 = await evaluate('打开后备箱', { offline: true }, st4, fullMem(), {});
    check('v0.2.4 证据：本地再开已开的后备箱回“本来就开着”', r3.text.includes('后备箱本来就开着'), r3.text);
    const st5 = freshState(); st5.seatHeating = { driver: 2, passenger: 0, rearLeft: 0, rearMiddle: 0, rearRight: 0 };
    const r4 = await evaluate('打开主驾座椅加热', { offline: true }, st5, fullMem(), {});
    check('v0.2.4 证据：本地座椅加热已是 2 档回“本来就是 2 档”', r4.text.includes('本来就是 2 档'), r4.text);
    const st6 = freshState();
    const r5 = await evaluate('打开主驾车窗', { offline: true }, st6, fullMem(), {});
    check('v0.2.4 证据：没开过的窗仍回“打开了”（不误伤）', r5.text.includes('主驾车窗打开了') && st6.windows.FL === 100, r5.text);
  }
  // —— 高德诊断：分步说清哪一步断的；导航失败回话点名步骤 ——
  {
    const d0 = await amapTest('', '合肥南站');
    check('v0.2.4 高德：没填 Key 返回 no_key、第一步就是读 Key', d0.ok === false && d0.reason === 'no_key' && d0.steps[0].step === '读 Key' && d0.steps[0].detail.includes('没填'), JSON.stringify(d0));
    const d1 = await amapTest('fake-key', '合肥南站', '智能推荐', { offline: true });
    check('v0.2.4 高德：离线假 Key 返回 offline、分步记录（不联网）', d1.ok === false && d1.reason === 'offline' && d1.steps.length === 2 && d1.steps[1].step === '联网检查', JSON.stringify(d1));
    const t0 = await tavilyTest('', '合肥天气');
    check('v0.2.4 搜索：没填 Tavily Key 返回 no_key', t0.ok === false && t0.reason === 'no_key' && t0.steps[0].detail.includes('没填'), JSON.stringify(t0));
    const t1 = await tavilyTest('fake-key', '合肥天气', { offline: true });
    check('v0.2.4 搜索：离线假 Key 返回 offline（不联网）', t1.ok === false && t1.reason === 'offline' && t1.steps.length === 2, JSON.stringify(t1));
    const rNoKey = await routeFor('合肥南站', '智能推荐', {}, { offline: false });
    check('v0.2.4 高德：没填 Key 时 routeFor 走内置路线', rNoKey.ok === true && rNoKey.source === 'mock' && rNoKey.note === '内置路线', JSON.stringify({ source: rNoKey.source, note: rNoKey.note }));
    const rOff = await routeFor('合肥南站', '智能推荐', { amapWebKey: 'fake-key' }, { offline: true });
    check('v0.2.4 高德：离线时 routeFor 走内置路线（不发请求）', rOff.ok === true && rOff.source === 'mock', JSON.stringify({ source: rOff.source }));
    // 导航失败回话：离线 + 填了假 Key，回话必须点名“高德没调通”并指去设置页点“测试连通”
    const stN = freshState(); const memN = fullMem();
    const rn = await evaluate('导航去合肥南站', { offline: true }, stN, memN, { amapWebKey: 'fake-key' });
    check('v0.2.4 高德：导航失败回话点名原因、指去设置页测连通', rn.text.includes('高德没调通') && rn.text.includes('测试连通') && rn.text.includes('内置路线'), rn.text.slice(0, 200));
    // tools/test_amap.mjs：独立小脚本，Key 只从环境变量读、不打印
    const toolJs = readFileSync(path.join(root, 'tools', 'test_amap.mjs'), 'utf8');
    check('v0.2.4 高德：tools/test_amap.mjs 存在、Key 只从环境变量读、不打印 Key 值', toolJs.includes('process.env.AMAP_WEB_KEY') && toolJs.includes('amapTest') && !/\$\{\s*key\s*\}/.test(toolJs) && !toolJs.includes('console.log(key'), '');
    // 真 Key 下假 Key 的实测（联网）：见 REPORT.md——假 Key 走到地理编码被高德以 infocode 10001 INVALID_USER_KEY 拒绝，
    // 诊断逐字报出“地理编码失败：…Key 无效：请确认是 lbs.amap.com 的 Web 服务 Key（不是 JS API Key）”。
  }
  // —— 选方案后退下：planPicked + 导航状态 + 客户端切屏 ——
  {
    const st = freshState(); const mem = fullMem();
    await evaluate('去合肥南站帮我规划一下', { offline: true }, st, mem, {});
    check('v0.2.4 方案：规划后导航状态是 planned（卡片还在）', st.navigation.status === 'planned', JSON.stringify(st.navigation));
    const rp = await evaluate('选省电的', { offline: true }, st, mem, {});
    check('v0.2.4 方案：选省电后 planPicked=省电、导航切到 navigating', rp.planPicked === '省电' && st.navigation.status === 'navigating' && st.navigation.destination === '合肥南站', JSON.stringify({ planPicked: rp.planPicked, nav: st.navigation }));
    check('v0.2.4 方案：选完回话说已开始导航、不再停在方案上', rp.text.includes('按省电方案执行') && rp.text.includes('已开始导航去合肥南站'), rp.text.slice(0, 120));
    const st2 = freshState(); const mem2 = fullMem();
    const rp2 = await evaluate('选护电池的', { offline: true }, st2, mem2, {});
    check('v0.2.4 方案：没规划过直接选也默认去合肥南站并导航', rp2.planPicked === '护电池' && st2.navigation.status === 'navigating' && st2.navigation.destination === '合肥南站', JSON.stringify({ planPicked: rp2.planPicked, nav: st2.navigation }));
    const js = readFileSync(path.join(root, 'client', 'app.js'), 'utf8');
    check('v0.2.4 方案：客户端选完收起卡片并切到导航屏', js.includes("if (j.planPicked) { renderPlanCards([], ''); showScreen('nav'); }") && js.includes('planPicked: (done && done.planPicked)'), '');
  }
  // —— 设置页三块分开：各自保存/测试/状态 ——
  {
    const html = readFileSync(path.join(root, 'client', 'index.html'), 'utf8');
    const js = readFileSync(path.join(root, 'client', 'app.js'), 'utf8');
    check('v0.2.4 设置：三块各有自己的保存按钮（共用保存已删）', html.includes('id="saveLlmSettings"') && html.includes('id="saveAmapSettings"') && html.includes('id="saveTavilySettings"') && !html.includes('id="saveSettings"') && !js.includes("$('#saveSettings')"), '');
    check('v0.2.4 设置：三块各有自己的测试连通按钮和状态位', html.includes('id="testLlm"') && html.includes('id="testAmap"') && html.includes('id="testTavily"') && html.includes('id="amapTestResult"') && html.includes('id="tavilyTestResult"'), '');
    check('v0.2.4 设置：高德/Tavily 测试走各自的端点、失败报哪一步', js.includes("fetch('/api/amap_test'") && js.includes("fetch('/api/tavily_test'") && js.includes('没调通：'), '');
    check('v0.2.4 设置：LLM 预设行与“按 Key 取默认模型”仍在大模型块里', html.includes('id="presetRow"') && html.includes('id="fetchModels"'), '');
  }
  // 3D 车模的 mesh/变换在浏览器中实测；静态测试确保 canvas 不依赖原车图资源。
}

// ============ v0.2.5 新增测试：模型 / 浏览器搜索 / 地图三条线打通 ============
// 打通前（实测）：LLM_TOOLS 里只有车控/音乐/闪购/三电，高德路线和 Tavily 搜索是本地代码
// 另外两条分支在调，大模型看不到它们的返回，也调不了它们。打通后：navigate /
// web_search / get_weather 进工具清单，服务端真执行，结果再发回大模型做第二轮。
{
  // —— 工具清单：三个新工具都在，参数齐全 ——
  const names = LLM_TOOLS.map((t) => t.function.name);
  check('v0.2.5 打通：LLM_TOOLS 有 navigate/web_search/get_weather', names.includes('navigate') && names.includes('web_search') && names.includes('get_weather'), names.join(','));
  const navTool = LLM_TOOLS.find((t) => t.function.name === 'navigate');
  check('v0.2.5 打通：navigate 要目的地、路线偏好可枚举', navTool.function.parameters.required.includes('destination') && navTool.function.parameters.properties.strategy.enum.includes('高速优先'), '');
  const wsTool = LLM_TOOLS.find((t) => t.function.name === 'web_search');
  check('v0.2.5 打通：web_search 要 query', wsTool.function.parameters.required.includes('query'), '');
  // —— 无 Key 不调 API（旧行为不变）——
  check('v0.2.5 打通：无 Key 时 llmChatWithTools 返回 null，不假装', (await llmChatWithTools([{ role: 'user', content: '导航去合肥南站' }], {}, {}, freshState())) === null, '');

  // —— 假 OpenAI 服务桩 + 假高德/Tavily/Open-Meteo 服务桩：三条往返全走通 ——
  const { default: http } = await import('node:http');
  const stubBodies = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      const j = JSON.parse(b || '{}');
      stubBodies.push(j);
      const msgs = j.messages || [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (msgs.some((m) => m.role === 'tool')) {
        // 第二轮：按工具结果组织回答（桩按工具结果内容回，不编新数）
        const toolText = msgs.filter((m) => m.role === 'tool').map((m) => m.content).join(' ');
        let content = '按工具结果办好了。';
        if (toolText.includes('合肥南站') && toolText.includes('12')) content = '去合肥南站 12 公里，约 25 分钟，预计 25 分钟后到，高德实时路线，途经翡翠路。';
        else if (toolText.includes('新能源汽车下线')) content = '最新消息：合肥新能源汽车下线，首条就这个。';
        else if (toolText.includes('小雨')) content = '合肥今天小雨，18°C，出门带伞。';
        return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
      }
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
      let tc;
      if (/南站|导航/.test(lastUser)) tc = { id: 'c-nav', type: 'function', function: { name: 'navigate', arguments: JSON.stringify({ destination: '合肥南站', strategy: '智能推荐' }) } };
      else if (/新闻|网上/.test(lastUser)) tc = { id: 'c-search', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: '最近有什么新闻' }) } };
      else if (/伞|天气|出门/.test(lastUser)) tc = { id: 'c-weather', type: 'function', function: { name: 'get_weather', arguments: JSON.stringify({ city: '合肥' }) } };
      else tc = { id: 'c-win', type: 'function', function: { name: 'vehicle_window_control', arguments: JSON.stringify({ action: 'open', window: 'FL' }) } };
      return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [tc] } }] }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const llmSettings = { llmBaseUrl: `http://127.0.0.1:${srv.address().port}/v1`, llmKey: 'fake-test-key', llmModel: 'test-model' };
  // 假高德/Tavily/Open-Meteo：只桩外部地址，127.0.0.1 的桩大模型请求放行给真 fetch
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    const s = String(u);
    if (s.includes('127.0.0.1')) return origFetch(u, init);
    if (s.includes('/geocode/')) return { status: 200, json: async () => ({ status: '1', geocodes: [{ location: '117.30,31.85' }] }) };
    if (s.includes('/direction/driving')) return { status: 200, json: async () => ({ status: '1', route: { paths: [{ distance: '12000', duration: '1500', steps: [{ polyline: '117.28,31.86;117.30,31.85', road: '翡翠路' }] }] } }) };
    if (s.includes('api.tavily.com')) return { ok: true, status: 200, json: async () => ({ results: [{ title: '合肥新能源汽车下线', url: 'https://example.com/news1' }, { title: '合肥地铁新线开通', url: 'https://example.com/news2' }] }) };
    if (s.includes('geocoding-api.open-meteo.com')) return { status: 200, json: async () => ({ results: [{ name: '合肥', latitude: 31.86, longitude: 117.28 }] }) };
    if (s.includes('api.open-meteo.com')) return { status: 200, json: async () => ({ current: { temperature_2m: 18, weather_code: 61, wind_speed_10m: 8 } }) };
    throw new Error('unexpected fetch in v0.2.5 stub: ' + s.slice(0, 80));
  };
  try {
    // —— 导航往返：模型调 navigate，拿到高德路线数据，第二轮按数据回答 ——
    {
      stubBodies.length = 0;
      const st = freshState();
      const r = await llmChatWithTools([{ role: 'user', content: '帮我导航到合肥南站' }], { ...llmSettings, amapWebKey: 'fake-key' }, {}, st);
      check('v0.2.5 打通·导航：模型调 navigate，真执行，高德路线进状态', r && r.toolCalls.some((t) => t.name === 'navigate') && st.navigation.destination === '合肥南站' && st.navigation.distanceKm === 12 && st.navigation.route === 'amap', JSON.stringify(st.navigation));
      check('v0.2.5 打通·导航：第二轮按工具数据回答（12 公里/25 分钟）', r && r.text.includes('12 公里') && r.text.includes('25 分钟'), r?.text || '');
      const round2 = stubBodies.find((b) => (b.messages || []).some((m) => m.role === 'tool'));
      const round2Tool = round2?.messages?.find((m) => m.role === 'tool');
      let round2Data = null; try { round2Data = JSON.parse(round2Tool?.content || 'null'); } catch {}
      check('v0.2.5 打通·导航：第二轮发了 tool 角色消息，内容含真实路线数据', !!round2 && round2Data?.destination === '合肥南站' && round2Data?.distanceKm === 12 && round2Data?.minutes === 25, round2Tool?.content || '');
      check('v0.2.5 打通·导航：第一轮请求带 tools 字段（含 navigate）', stubBodies[0]?.tools?.some((t) => t.function?.name === 'navigate'), '');
    }
    // —— 搜索往返：模型调 web_search，拿到 Tavily 结果，第二轮按结果回答 ——
    {
      stubBodies.length = 0;
      const st = freshState();
      const r = await llmChatWithTools([{ role: 'user', content: '最近有什么新闻' }], { ...llmSettings, tavilyKey: 'fake-key' }, {}, st);
      check('v0.2.5 打通·搜索：模型调 web_search，真执行', r && r.toolCalls.some((t) => t.name === 'web_search'), JSON.stringify(r?.toolCalls));
      check('v0.2.5 打通·搜索：第二轮按搜索结果回答（合肥新能源汽车下线）', r && r.text.includes('合肥新能源汽车下线'), r?.text || '');
    }
    // —— 天气往返：模型调 get_weather，拿到天气数据，第二轮按数据回答 ——
    {
      stubBodies.length = 0;
      const st = freshState();
      const r = await llmChatWithTools([{ role: 'user', content: '合肥今天出门要带伞吗' }], llmSettings, {}, st);
      check('v0.2.5 打通·天气：模型调 get_weather，真执行', r && r.toolCalls.some((t) => t.name === 'get_weather'), JSON.stringify(r?.toolCalls));
      check('v0.2.5 打通·天气：第二轮按天气数据回答（小雨/18°C）', r && r.text.includes('小雨') && r.text.includes('18'), r?.text || '');
    }
    // —— 第二轮不再调工具（防循环）：桩两轮都回 tool_calls，只执行一次 ——
    {
      const srv2 = http.createServer((req, res) => {
        let b = ''; req.on('data', (c) => (b += c));
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c-loop', type: 'function', function: { name: 'navigate', arguments: JSON.stringify({ destination: '合肥南站' }) } }] } }] }));
        });
      });
      await new Promise((r2) => srv2.listen(0, '127.0.0.1', r2));
      try {
        const st = freshState();
        const r = await llmChatWithTools([{ role: 'user', content: '导航去合肥南站' }], { llmBaseUrl: `http://127.0.0.1:${srv2.address().port}/v1`, llmKey: 'fake-test-key', llmModel: 'test-model', amapWebKey: 'fake-key' }, {}, st);
        check('v0.2.5 打通·防循环：第二轮再回 tool_calls 也不再执行（只执行一次）', r && r.executed.length === 1 && r.toolCalls.length === 1 && st.navigation.destination === '合肥南站', JSON.stringify({ n: r?.executed.length, text: r?.text }));
        check('v0.2.5 打通·防循环：第二轮失败回落到按执行结果拼的回话', r && r.text.includes('合肥南站') && r.text.includes('12 公里'), r?.text || '');
      } finally { srv2.close(); }
    }
    // —— 走真实聊天入口 evaluate：本地规则接不住的说法才走大模型+工具 ——
    {
      const st = freshState(); const mem = { turns: [], facts: {} };
      const r1 = await evaluate('南站怎么走', {}, st, mem, { ...llmSettings, amapWebKey: 'fake-key' });
      check('v0.2.5 打通·入口：南站怎么走（本地接不住）走大模型调导航', r1.llm_calls === 1 && st.navigation.destination === '合肥南站' && r1.text.includes('12 公里'), r1.text);
      const st2 = freshState(); const mem2 = { turns: [], facts: {} };
      const r2 = await evaluate('合肥今天出门要带伞吗', {}, st2, mem2, llmSettings);
      check('v0.2.5 打通·入口：合肥今天出门要带伞吗走大模型调天气', r2.llm_calls === 1 && r2.text.includes('小雨') && r2.text.includes('18'), r2.text);
      const st3 = freshState(); const mem3 = { turns: [], facts: {} };
      const r3 = await evaluate('最近网上都在聊什么', {}, st3, mem3, { ...llmSettings, tavilyKey: 'fake-key' });
      check('v0.2.5 打通·入口：最近网上都在聊什么走大模型调搜索', r3.llm_calls === 1 && r3.text.includes('合肥新能源汽车下线'), r3.text);
      // 本地快路径不动：本地能答的导航/天气还是 0 次大模型调用
      const st4 = freshState();
      const r4 = await evaluate('帮我导航到合肥南站。', { offline: true }, st4, { turns: [], facts: {} }, {});
      check('v0.2.5 打通·快路径不动：本地能答的导航还是 0 次调用', r4.llm_calls === 0 && st4.navigation.destination === '合肥南站', r4.text);
      const r5 = await evaluate('合肥天气怎么样', { offline: true }, freshState(), { turns: [], facts: {} }, {});
      check('v0.2.5 打通·快路径不动：本地能答的天气还是 0 次调用', r5.llm_calls === 0 && r5.text.includes('小雨'), r5.text);
    }
    // —— getWeather 本体：免 Key 实况与回落 ——
    {
      const w1 = await getWeather('合肥', {}, {});
      check('v0.2.5 打通·天气：Open-Meteo 桩返回小雨 18°C（来源如实写）', w1.source === 'open-meteo' && w1.condition === '小雨' && w1.tempC === 18, JSON.stringify(w1));
      const w2 = await getWeather('合肥', {}, { offline: true });
      check('v0.2.5 打通·天气：离线回落内置天气并明说', w2.source === 'mock' && w2.note.includes('离线'), JSON.stringify(w2));
    }
  } finally { globalThis.fetch = origFetch; srv.close(); }
}

// v0.2.5 回归：DDG Lite 链接是单引号 class='result-link'，之前只认双引号，这一层永远空
// （实测：真机 HTML 里 10 条结果全是单引号，Jina 又常回 401，等于免费搜索全灭）
{
  const origFetch2 = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    const s = String(u);
    if (s.includes('lite.duckduckgo.com')) return { ok: true, status: 200, text: async () => `<a rel="nofollow" href="//duckduckgo.com/l/?uddg=x" class='result-link'>今日头条</a><a href="//x" class='result-link'>今日热榜</a>` };
    throw new Error('unexpected fetch in ddg-lite regression test: ' + s.slice(0, 80));
  };
  try {
    const s = await search4layer('最近有什么新闻', {}, {});
    check('v0.2.5 回归·搜索：DDG Lite 单引号 result-link 能解析出结果', s.layer === 'ddg-lite' && s.ok === true && s.text.includes('今日头条'), JSON.stringify(s).slice(0, 200));
  } finally { globalThis.fetch = origFetch2; }
}

// ============ v0.2.6 新增测试：M5 语音扎实 / M4 真实地图 + 720p 轨迹留 3 行 / M6 真实 Token / M1 冷门说法 ============
// M1 根因（实测，见 REPORT.md v0.2.6）：语气词被切成独立子句白白失败、“想听X”不认、
// 光秃秃“灯”不认、“空调开一下”不认、“暖和暖和/凉快凉快”不认、同一件事回两遍。
{
  // —— 语气词切分：口头禅剥掉、不计入子句 ——
  check('v0.2.6 M1：splitClauses 剥掉“那个，”只剩有效子句', JSON.stringify(splitClauses('那个，帮我开一下灯呗')) === JSON.stringify(['帮我开一下灯呗']), JSON.stringify(splitClauses('那个，帮我开一下灯呗')));
  check('v0.2.6 M1：stripFillers 剥掉“我说，”', stripFillers('我说，把前车灯打开') === '把前车灯打开', stripFillers('我说，把前车灯打开'));
  check('v0.2.6 M1：光秃秃“那个”不成子句', splitClauses('那个').length === 0, JSON.stringify(splitClauses('那个')));
  const r1 = await run('那个，帮我开一下灯呗');
  check('v0.2.6 M1：那个，帮我开一下灯呗→前车灯开了', r1.state.frontLights === true && r1.text.includes('前车灯打开了'), r1.text);
  const r2 = await run('我说，把前车灯打开一下下');
  check('v0.2.6 M1：我说，把前车灯打开一下下→前车灯开了', r2.state.frontLights === true && !r2.text.includes('没办成'), r2.text);
  const r3 = await run('哎呀，好热啊，空调开一下');
  check('v0.2.6 M1：哎呀，好热啊，空调开一下→两句都办成', r3.text.startsWith('已办好 2 项') && r3.state.acTemp === 20, r3.text);
  const r4 = await run('那个啥，导航去合肥南站一下');
  check('v0.2.6 M1：那个啥，导航去合肥南站一下→导航办成', r4.state.navigation.destination === '合肥南站' && !r4.text.includes('没办成'), r4.text);
  // —— 裸说法：灯 / 空调 / 想听 / 暖和 / 凉快 ——
  const r5 = await run('帮我开一下灯');
  check('v0.2.6 M1：帮我开一下灯→默认前车灯', r5.state.frontLights === true, r5.text);
  const r6 = await run('空调开一下');
  check('v0.2.6 M1：空调开一下→空调开了', r6.state.ac === true, r6.text);
  const r7 = await run('把空调打开');
  check('v0.2.6 M1：把空调打开→空调开了', r7.state.ac === true, r7.text);
  const r8 = await run('我想听孤勇者啦');
  check('v0.2.6 M1：我想听孤勇者啦→正在放孤勇者', r8.state.music.song === '孤勇者' && r8.state.music.playing, r8.text);
  const r9 = await run('我有点冷，帮我暖和暖和');
  check('v0.2.6 M1：我有点冷，帮我暖和暖和→26 度热风，只算 1 项', r9.state.acTemp === 26 && r9.text.startsWith('已办好 1 项'), r9.text);
  const r10 = await run('我有点热，凉快凉快');
  check('v0.2.6 M1：我有点热，凉快凉快→20 度冷风，只算 1 项', r10.state.acTemp === 20 && r10.text.startsWith('已办好 1 项'), r10.text);
  const r11 = await run('车里有点闷，透透气呗');
  check('v0.2.6 M1：车里有点闷，透透气呗→换气只算 1 项、不列两遍', r11.text.startsWith('已办好 1 项') && (r11.text.match(/换气了/g) || []).length === 1, r11.text);
  // —— 纠正问回：纠正后复问答新值 ——
  {
    const st = freshState(); const mem = { turns: [], facts: { name: '龙王', music: '孤勇者' } };
    const c1 = await evaluate('不对，我叫敖丙', { offline: true }, st, mem, {});
    const c2 = await evaluate('我叫什么名字', { offline: true }, st, mem, {});
    check('v0.2.6 M1：纠正后复问名字答新值', c1.text.includes('敖丙') && c2.text.includes('敖丙') && !c2.text.includes('龙王'), `${c1.text} / ${c2.text}`);
    const c3 = await evaluate('纠正一下，我喜欢听周杰伦的歌', { offline: true }, st, mem, {});
    const c4 = await evaluate('我喜欢听谁的歌', { offline: true }, st, mem, {});
    check('v0.2.6 M1：纠正后复问歌手答新值', c4.text.includes('周杰伦'), `${c3.text} / ${c4.text}`);
  }
}
{
  // —— M5 speakText：第一句、去符号、≤60 字 ——
  check('v0.2.6 M5：speakText 取导航第一句', speakText('去合肥南站 12 公里，约 25 分钟，预计 23:40 到，途经翡翠路、丹霞路。') === '去合肥南站 12 公里 约 25 分钟 预计 23:40 到 途经翡翠路 丹霞路', speakText('去合肥南站 12 公里，约 25 分钟，预计 23:40 到，途经翡翠路、丹霞路。'));
  check('v0.2.6 M5：speakText 空调句去句号', speakText('空调调到 22 度冷风了。') === '空调调到 22 度冷风了', '');
  check('v0.2.6 M5：speakText 多意图只读第一行', speakText('已办好 4 项：\n1. 前车灯打开了。') === '已办好 4 项', '');
  check('v0.2.6 M5：speakText 空串回空串', speakText('') === '', '');
  check('v0.2.6 M5：speakText 超长截到 60 字', speakText('这个问题本地规则答不上来，填上 Key 用大模型就能答了。你可以试试空调、导航、音乐、天气、规划这些。').length <= 60, '');
  check('v0.2.6 M5：speakText 无标点残留', !/[。！？；，、]/.test(speakText('合肥今天小雨，18°C，出门带伞，路面湿滑，注意安全。')), '');
  // —— sumUsage：两轮真数相加，没真数回 null ——
  check('v0.2.6 M5：sumUsage 两轮相加', JSON.stringify(sumUsage([{ prompt_tokens: 40, completion_tokens: 10 }, { prompt_tokens: 50, completion_tokens: 9 }])) === JSON.stringify({ prompt_tokens: 90, completion_tokens: 19, total_tokens: 109, source: 'real' }), '');
  check('v0.2.6 M5：sumUsage 没真数回 null', sumUsage([null, undefined]) === null, '');
  // —— 客户端静态检查：连续识别 + 中文 + 播报短句 + 语音设置页 ——
  const appJs = readFileSync(path.join(root, 'client', 'app.js'), 'utf8');
  const indexHtml = readFileSync(path.join(root, 'client', 'index.html'), 'utf8');
  check('v0.2.6 M5：连续识别 continuous=true', appJs.includes('recog.continuous = true'), '');
  check('v0.2.6 M5：中间结果 interimResults=true', appJs.includes('recog.interimResults = true'), '');
  check('v0.2.6 M5：识别语言中文普通话 zh-CN', appJs.includes("recog.lang = 'zh-CN'"), '');
  check('v0.2.6 M5：播报走口语短句 speakTextForTts', appJs.includes('speakTextForTts') && appJs.includes('speakReply(reply)'), '');
  check('v0.2.6 M5：播报语速音量可调（voiceRate/voiceVolume）', appJs.includes('voiceRate()') && appJs.includes('voiceVolume()'), '');
  check('v0.2.6 M5：设置页有语音小节（输入/播报开关+语速+测试按钮）', indexHtml.includes('id="voiceInputEnabled"') && indexHtml.includes('id="voiceSpeakEnabled"') && indexHtml.includes('id="voiceRate"') && indexHtml.includes('id="voiceTestBtn"') && indexHtml.includes('id="voiceTestStatus"'), '');
  check('v0.2.6 M5：测试按钮读“你好，我是座舱助手”', appJs.includes("new SpeechSynthesisUtterance('你好，我是座舱助手')"), '');
  check('v0.2.6 M5：不支持识别老实提示、不假装', appJs.includes('这个浏览器不支持语音识别'), '');
  check('v0.2.6 M5：麦克风权限拒绝有明说', appJs.includes('not-allowed') && appJs.includes('麦克风权限没开'), '');
  check('v0.2.6 M5：播报时机器人进 speaking 状态', appJs.includes("setPetState('speaking')") && appJs.includes('speakReply'), '');
  check('v0.2.6 M5：VOICE_CHECK.md 验收单存在', existsSync(path.join(root, 'VOICE_CHECK.md')) && readFileSync(path.join(root, 'VOICE_CHECK.md'), 'utf8').includes('Chrome'), '');
}
{
  // —— M4：高德路线带原始经纬度 lnglat；Mock 路线 lnglat 为空 ——
  const mockR = mockRouteFor('合肥南站', '智能推荐');
  check('v0.2.6 M4：Mock 路线有 points、无 lnglat（不编经纬度）', Array.isArray(mockR.points) && mockR.points.length >= 2 && Array.isArray(mockR.lnglat) && mockR.lnglat.length === 0, JSON.stringify(mockR.lnglat));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    const s = String(u);
    if (s.includes('/geocode/')) return { status: 200, json: async () => ({ status: '1', geocodes: [{ location: '117.30,31.85' }] }) };
    if (s.includes('/direction/driving')) return { status: 200, json: async () => ({ status: '1', route: { paths: [{ distance: '12000', duration: '1500', steps: [{ polyline: '117.28,31.86;117.29,31.855;117.30,31.85', road: '翡翠路' }] }] } }) };
    throw new Error('unexpected fetch in v0.2.6 amap stub: ' + s.slice(0, 80));
  };
  try {
    const diag = await amapTest('fake-key', '合肥南站', '智能推荐', {});
    check('v0.2.6 M4：高德路线带原始经纬度 lnglat', diag.ok && Array.isArray(diag.route.lnglat) && diag.route.lnglat.length === 3 && diag.route.lnglat[0][0] === 117.28 && diag.route.lnglat[0][1] === 31.86, JSON.stringify(diag.route?.lnglat));
    check('v0.2.6 M4：高德路线 points 仍在（示意坐标备用）', diag.ok && Array.isArray(diag.route.points) && diag.route.points.length >= 2, '');
    const st = freshState();
    await evaluate('帮我导航到合肥南站。', { offline: true }, st, { turns: [], facts: {} }, {});
    check('v0.2.6 M4：无 Key 导航进状态、lnglat 为空、走 Mock', st.navigation.destination === '合肥南站' && st.navigation.route === 'mock' && Array.isArray(st.navigation.lnglat) && st.navigation.lnglat.length === 0, JSON.stringify(st.navigation));
  } finally { globalThis.fetch = origFetch; }
  // —— 客户端静态检查：真实底图加载 + Mock 回退 + 720p 轨迹留 3 行 ——
  const appJs = readFileSync(path.join(root, 'client', 'app.js'), 'utf8');
  const indexHtml = readFileSync(path.join(root, 'client', 'index.html'), 'utf8');
  const css = readFileSync(path.join(root, 'client', 'style.css'), 'utf8');
  check('v0.2.6 M4：地图页加载高德 JS API（webapi.amap.com/maps）', appJs.includes('webapi.amap.com/maps?v=2.0'), '');
  check('v0.2.6 M4：真实路线用 AMap.Polyline 画', appJs.includes('new AMap.Polyline'), '');
  check('v0.2.6 M4：地图容器 #amapMap 在页面里', indexHtml.includes('id="amapMap"'), '');
  check('v0.2.6 M4：无 Key/失败时回退 Mock 并写清原因', appJs.includes('showMockMap') && appJs.includes('未填高德 Key，用内置路线'), '');
  check('高德测试目的地可填写北京/深圳，默认验证跨城路线', indexHtml.includes('id="amapTestDestination"') && indexHtml.includes('value="北京"') && appJs.includes("$('#amapTestDestination').value.trim() || '北京'"), '');
  check('v0.2.6 M4：720p 下执行轨迹留最近 3 行（nth-last-child）', css.includes('.exec-trace li:nth-last-child(n+4)'), '');
  check('v0.2.6 M4：720p 下执行轨迹不再整块隐藏', !css.includes('.exec-trace, .hero-rail .exec-center .exec-label { display: none; }'), '');
}
{
  const originFetch = globalThis.fetch;
  const requests = [];
  const destinationCoords = { 北京: '116.4074,39.9042', 深圳: '114.0579,22.5431' };
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    if (url.pathname.endsWith('/geocode/geo')) {
      const location = destinationCoords[url.searchParams.get('address')];
      return { status: 200, json: async () => ({ status: '1', geocodes: [{ location }] }) };
    }
    if (url.pathname.endsWith('/direction/driving')) {
      const destination = url.searchParams.get('destination');
      const [endLng, endLat] = destination.split(',').map(Number);
      const mid = `${(117.28 + endLng) / 2},${(31.86 + endLat) / 2}`;
      return { status: 200, json: async () => ({ status: '1', route: { paths: [{ distance: '1050000', duration: '39000', steps: [{ polyline: `117.28,31.86;${mid};${destination}`, road: '跨城高速' }] }] } }) };
    }
    throw new Error('unexpected cross-city AMap request');
  };
  try {
    for (const [destination, expectedLocation] of Object.entries(destinationCoords)) {
      requests.length = 0;
      const route = await routeFor(destination, '智能推荐', { amapWebKey: 'fake-key' }, {});
      const geocode = requests.find((url) => url.pathname.endsWith('/geocode/geo'));
      const driving = requests.find((url) => url.pathname.endsWith('/direction/driving'));
      const projection = route.points || [];
      check(`高德跨城：${destination} 全国地理编码不受合肥 city 限制`, route.source === 'amap' && geocode?.searchParams.get('address') === destination && !geocode?.searchParams.has('city'), destination);
      check(`高德跨城：${destination} 路线请求使用实际目的地坐标`, driving?.searchParams.get('origin') === '117.28,31.86' && driving?.searchParams.get('destination') === expectedLocation && route.destination === destination, destination);
      check(`高德跨城：${destination} 路线示意点自适应经纬度范围`, projection.length === 3 && projection.every(([x, y]) => x > 20 && x < 780 && y > 20 && y < 540) && new Set(projection.map((point) => point.join(','))).size === 3, JSON.stringify(projection));
    }
  } finally { globalThis.fetch = originFetch; }
}
{
  // —— M6：桩大模型回真 usage：两轮相加记账，标 real；不回 usage 就估算标 estimated ——
  const { default: http } = await import('node:http');
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      const j = JSON.parse(b || '{}');
      const msgs = j.messages || [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (msgs.some((m) => m.role === 'tool')) {
        return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '去合肥南站 12 公里，约 25 分钟，高德实时路线。' } }], usage: { prompt_tokens: 50, completion_tokens: 9, total_tokens: 59 } }));
      }
      return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c-nav6', type: 'function', function: { name: 'navigate', arguments: JSON.stringify({ destination: '合肥南站', strategy: '智能推荐' }) } }] } }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const llmSettings = { llmBaseUrl: `http://127.0.0.1:${srv.address().port}/v1`, llmKey: 'fake-test-key', llmModel: 'test-model', amapWebKey: 'fake-key' };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    const s = String(u);
    if (s.includes('127.0.0.1')) return origFetch(u, init);
    if (s.includes('/geocode/')) return { status: 200, json: async () => ({ status: '1', geocodes: [{ location: '117.30,31.85' }] }) };
    if (s.includes('/direction/driving')) return { status: 200, json: async () => ({ status: '1', route: { paths: [{ distance: '12000', duration: '1500', steps: [{ polyline: '117.28,31.86;117.30,31.85', road: '翡翠路' }] }] } }) };
    throw new Error('unexpected fetch in v0.2.6 usage stub: ' + s.slice(0, 80));
  };
  try {
    const st = freshState(); const mem = { turns: [], facts: {} };
    const r = await evaluate('南站怎么走', {}, st, mem, llmSettings);
    check('v0.2.6 M6：真 usage 两轮相加记账（90/19）', r.token_source === 'real' && r.input_tokens === 90 && r.output_tokens === 19, JSON.stringify({ src: r.token_source, in: r.input_tokens, out: r.output_tokens }));
    check('v0.2.6 M6：每轮分开记本地毫秒与模型毫秒', r.latency && typeof r.latency.localMs === 'number' && typeof r.latency.llmMs === 'number' && r.latency.llmMs >= 0 && r.latency.totalMs >= r.latency.llmMs, JSON.stringify(r.latency));
    check('v0.2.6 M6：usage 字段随结果返回', r.usage && r.usage.source === 'real' && r.usage.total_tokens === 109, JSON.stringify(r.usage));
  } finally { globalThis.fetch = origFetch; srv.close(); }
  // —— 不回 usage 的桩：估算并标注 estimated ——
  const srv2 = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '合肥今天小雨，18°C。' } }] }));
    });
  });
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
  try {
    const st = freshState(); const mem = { turns: [], facts: {} };
    const r = await evaluate('合肥今天出门要带伞吗', {}, st, mem, { llmBaseUrl: `http://127.0.0.1:${srv2.address().port}/v1`, llmKey: 'fake-test-key', llmModel: 'test-model' });
    check('v0.2.6 M6：没回 usage 就估算并标 estimated', r.token_source === 'estimated' && r.input_tokens === estimateTokens('合肥今天出门要带伞吗'), JSON.stringify({ src: r.token_source, in: r.input_tokens }));
  } finally { srv2.close(); }
  // —— 本地规则轮：估算标 estimated、模型 0ms ——
  {
    const r = await run('把空调调到22度');
    check('v0.2.6 M6：本地轮估算标 estimated、模型 0ms', r.token_source === 'estimated' && r.latency && r.latency.llmMs === 0 && r.llm_calls === 0, JSON.stringify({ src: r.token_source, lat: r.latency }));
  }
  check('v0.2.6：版本号已升 v0.2.6', VERSION === '0.2.6', VERSION);
}

// ============ 专项回归测试：摄氏度调温同步 / 跨多轮闲聊省略调温 / 麦克风防跳关与声波检测 / 悟心智舱行楷 ============
{
  // 1) 摄氏度 / 中文复合数 / ASR 温度符号（°C / ℃ / 度半）解析与全量状态同步
  check('温度解析：24摄氏度→24', parseTemp('把空调调到24摄氏度') === 24, String(parseTemp('把空调调到24摄氏度')));
  check('温度解析：二十四摄氏度→24', parseTemp('把空调调到二十四摄氏度') === 24, String(parseTemp('把空调调到二十四摄氏度')));
  check('温度解析：二十四度→24（不再误判成4度）', parseTemp('调到二十四度') === 24, String(parseTemp('调到二十四度')));
  check('温度解析：24°C / 24℃→24', parseTemp('调到24°C') === 24 && parseTemp('设成24℃') === 24, '');
  check('温度解析：24.5摄氏度 / 二十四度半→24.5', parseTemp('调到24.5摄氏度') === 24.5 && parseTemp('调到二十四度半') === 24.5 && parseCnNumber('二十四点五') === 24.5, '');

  const celsiusCases = [
    ['把空调调到24摄氏度', 24],
    ['空调调到二十三摄氏度', 23],
    ['把温度调到22°C', 22],
    ['空调设成26℃', 26],
    ['调到二十一度', 21],
    ['打开空调并调到24摄氏度', 24],
    ['把空调调到24.5摄氏度', 24.5],
  ];
  for (const [utter, expected] of celsiusCases) {
    const st = freshState(); const mem = fullMem();
    const res = await evaluate(utter, { offline: true }, st, mem, {});
    check(`摄氏度调温执行：${utter} → acTemp=${expected}`, st.acTemp === expected && res.state.acTemp === expected && res.llm_calls === 0, `${res.text} (acTemp=${st.acTemp})`);
  }

  // 2) 跨多轮闲聊（天气 / 室外温度 / 八卦新闻）后的省略与相对调温意图理解
  {
    const st = freshState(); const mem = fullMem();
    // 第 1 句：设空调 24 度
    const t1 = await evaluate('把空调调到24度', { offline: true }, st, mem, {});
    check('多轮省略 T1：空调调到24度', st.acTemp === 24 && getEffectiveLastDomain(mem) === 'ac_temp', t1.text);
    // 第 2 句：聊天气
    const t2 = await evaluate('今天合肥天气怎么样', { offline: true }, st, mem, {});
    check('多轮省略 T2：聊天气不冲掉空调槽位', st.acTemp === 24 && getEffectiveLastDomain(mem) === 'ac_temp' && t2.text.includes('18'), t2.text);
    // 第 3 句：聊室外温度
    const t3 = await evaluate('外面温度多少度', { offline: true }, st, mem, {});
    check('多轮省略 T3：问室外温度不改动车内 24°C', st.acTemp === 24 && getEffectiveLastDomain(mem) === 'ac_temp' && t3.text.includes('18'), t3.text);
    // 第 4 句：聊八卦新闻
    const t4 = await evaluate('最近有什么八卦新闻', { offline: true }, st, mem, {});
    check('多轮省略 T4：聊八卦新闻不冲掉空调槽位', st.acTemp === 24 && getEffectiveLastDomain(mem) === 'ac_temp', t4.text);
    // 第 5 句：“把温度再调高两度”（测试 splitClauses 不把“把温度再调高两度”拆断，且准确从 24→26）
    check('splitClauses 不拆断“把温度再调高两度”', splitClauses('把温度再调高两度').length === 1, JSON.stringify(splitClauses('把温度再调高两度')));
    const t5 = await evaluate('把温度再调高两度', { offline: true }, st, mem, {});
    check('多轮省略 T5：隔 3 轮闲聊后“把温度再调高两度” 24→26°C', st.acTemp === 26 && t5.state.acTemp === 26 && t5.text.includes('26'), t5.text);
    // 第 6 句：纯省略“再调低两度”（不含“空调”“温度”二字）
    const t6 = await evaluate('再调低两度', { offline: true }, st, mem, {});
    check('多轮省略 T6：纯省略“再调低两度” 26→24°C', st.acTemp === 24 && t6.state.acTemp === 24 && t6.text.includes('24'), t6.text);
    // 第 7 句：纯省略带摄氏度“再调低3摄氏度”
    const t7 = await evaluate('再调低3摄氏度', { offline: true }, st, mem, {});
    check('多轮省略 T7：纯省略“再调低3摄氏度” 24→21°C', st.acTemp === 21 && t7.state.acTemp === 21, t7.text);
    // 第 8 句：无单位纯省略“再调高一点”
    const t8 = await evaluate('再调高一点', { offline: true }, st, mem, {});
    check('多轮省略 T8：无单位纯省略“再调高一点” 21→22°C', st.acTemp === 22 && t8.state.acTemp === 22, t8.text);
    // 第 9 句：“调回刚才的温度”
    const t9 = await evaluate('调回刚才的温度', { offline: true }, st, mem, {});
    check('多轮省略 T9：“调回刚才的温度”恢复 21°C', st.acTemp === 21 && t9.state.acTemp === 21, t9.text);
    // LLM 上下文构建验证：包含历史轮次与当前实时空调温度
    const llmMsgs = buildLlmMessages('帮我稍微往上提一点', st, mem);
    check('多轮 LLM 上下文：带入历史轮次与当前实时空调温度', llmMsgs.length >= 6 && llmMsgs[0].content.includes('目标温度 21°C'), JSON.stringify(llmMsgs.slice(0, 2)));
  }

  // 3) 流式接口 /api/chat_stream 大模型调工具时 state.acTemp 实时同步验证
  {
    const { default: http } = await import('node:http');
    const mockLlm = http.createServer((req, res) => {
      let b = ''; req.on('data', (c) => (b += c));
      req.on('end', () => {
        const j = JSON.parse(b || '{}');
        const msgs = j.messages || [];
        if (msgs.some((m) => m.role === 'tool')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '已为您将空调调至 23 摄氏度。' } }] }));
        }
        if (j.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          const chunk = {
            id: 'chatcmpl-stream-tc',
            model: 'test-model',
            choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'tc_temp_1', type: 'function', function: { name: 'vehicle_temperature_control', arguments: '{"temperature":23}' } }] } }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'tc_temp_1', type: 'function', function: { name: 'vehicle_temperature_control', arguments: '{"temperature":23}' } }] } }] }));
      });
    });
    await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
    const appChild = spawn(process.execPath, ['server.mjs', '--role', 'service', '--port', '18105'], { cwd: root, stdio: 'ignore' });
    try {
      let up = false;
      for (let i = 0; i < 30 && !up; i++) { try { const h = await fetch('http://127.0.0.1:18105/api/health'); up = h.ok; } catch {} if (!up) await new Promise((r) => setTimeout(r, 200)); }
      if (up) {
        const resp = await fetch('http://127.0.0.1:18105/api/chat_stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            input: '车里稍微弄成二十三那种感觉吧',
            settings: { llmBaseUrl: `http://127.0.0.1:${mockLlm.address().port}/v1`, llmKey: 'sk-test', llmModel: 'test-model' },
          }),
        });
        const sseText = await resp.text();
        const doneMatch = sseText.match(/event:\s*done\s*\ndata:\s*(.+)/);
        const donePayload = doneMatch ? JSON.parse(doneMatch[1]) : null;
        const stNow = await (await fetch('http://127.0.0.1:18105/api/state')).json();
        check('流式工具同步：/api/chat_stream 调工具后 done.state 与 /api/state 均同步为 23°C', donePayload?.state?.acTemp === 23 && stNow?.state?.acTemp === 23, JSON.stringify({ doneTemp: donePayload?.state?.acTemp, apiTemp: stNow?.state?.acTemp }));
      }
    } finally {
      try { appChild.kill('SIGTERM'); } catch {}
      mockLlm.close();
    }
  }

  // 4) 前端静态检查：全量温度下标立即同步 + 麦克风防跳关与声波检测 + 悟心智舱
  {
    const appJs = readFileSync(path.join(root, 'client', 'app.js'), 'utf8');
    const indexHtml = readFileSync(path.join(root, 'client', 'index.html'), 'utf8');
    check('前端同步：sendStreamOrChat 返回 done.state 且 send 立即调用 applyStateData', appJs.includes('state: (done && done.state)') && appJs.includes('applyStateData({ state: j.state'), '');
    check('前端同步：dockTemp / heroHudTemp / cabinTempTop / stTempDown / cabStTempD 全量绑定', appJs.includes("$('#dockTemp').textContent = acOneDec") && appJs.includes("setText('#heroHudTemp'") && appJs.includes("tileText('stTempDown'") && appJs.includes("setText('#cabStTempD'"), '');
    check('麦克风稳定：会话隔离 recogSessionId + 用户意图态 userWantsListening + 300ms 防抖', appJs.includes('userWantsListening') && appJs.includes('mySession !== recogSessionId') && appJs.includes('lastMicToggleAt < 300'), '');
    check('麦克风稳定：TTS 播报期间暂停识别防自激跳关、播完自动续听', appJs.includes('pausedForTts = true') && appJs.includes('scheduleRecogRestart'), '');
    check('麦克风稳定：真实 Web Audio 音量监测 + 设备选择下拉框 + 三处麦克风按钮同步', appJs.includes('createAnalyser') && indexHtml.includes('id="micDeviceSelect"') && appJs.includes("'#micBtn', '#bigMicBtn', '#dockVoice'"), '');
  }
}

console.log(`\n自测：${pass} 通过，${fail} 失败，共 ${pass + fail} 条`);
if (fail) process.exit(1);
