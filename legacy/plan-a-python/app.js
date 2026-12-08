// app.js：座舱前端。发消息 / 点触控按钮都走 POST /api/chat，界面按返回的 ui_state 实时更新。
// 每个触控按钮都真实调用后端、真实改状态，没有假按钮。
// 语音入口 startVoice()：用浏览器 Web Speech API（有则用，无则明说不支持），识别出的文字填进输入框再走 /api/chat。
// 多页面：总览 / 导航 / 能耗 / 空气 / 音乐 / 设置，全部共用同一份 ui_state；
//   后端回复带 page 字段时会切到对应页，底部导航也能直接切页。
// 纯前端 Mock 模式（fallback）：连不上后端时，用内置 FALLBACK_STATE 演示，
//   空调、净化、音乐、模式这几类基础操作可在本地改状态；完整对话仍需启动后端。
//   fallback 只做演示，不冒充后端结果，页面顶部会明确提示。
const chatEl = document.getElementById('chat');
const inputEl = document.getElementById('input');
const $ = (id) => document.getElementById(id);

// 内置 Mock 初始状态（纯前端演示用，数值与 mock_vehicle.py 的 fresh_state 一致）
const FALLBACK_STATE = {
  soc_percent: 62, range_km: 278, temp_inside_c: 18, temp_outside_c: 6, temp_target_c: 22,
  ac_on: false, ac_mode: 'off', ac_power_kw: 0, seat_heating_on: false, seat_heating_power_kw: 0,
  seat_heat: { driver: false, passenger: false, rear_left: false, rear_mid: false, rear_right: false },
  steering_heating_on: false,
  purifier_on: false, ventilation: 'closed', window_open: false,
  windows: { front_left: false, front_right: false, rear_left: false, rear_right: false },
  lights_on: false, front_lights_on: false, rear_lights_on: false, volume_level: 50,
  music_playing: false, mode: '未开启', pm25_inside: 68, pm25_outside: 142, co2_ppm: 980,
  voc_mg_m3: 0.42, pollen_level: '高', air_quality_inside: '良（轻度污染）', music: '未播放',
  music_track: '孤勇者', music_track_index: 0,
  playlist: [{ name: '孤勇者', duration: '4:17' }, { name: '向云端', duration: '4:09' }, { name: '小苹果', duration: '3:31' }, { name: '如果爱忘了', duration: '4:16' }],
  navigation: '未开始导航', nav_destination: '', nav_distance_km: 0, nav_eta_min: 0,
  nav_route: [[20, 180], [80, 140], [140, 120], [200, 80], [260, 40]],
  nav_destinations: [
    { name: '合肥南站', distance_km: 12, eta_min: 25 },
    { name: '合肥新桥机场', distance_km: 28, eta_min: 40 },
    { name: '大众智能电动汽车中心', distance_km: 18, eta_min: 32 },
    { name: '合肥大学', distance_km: 3, eta_min: 8 },
    { name: '充电站', distance_km: 5, eta_min: 12 },
  ],
  energy_chart: [{ power_kw: 0, range_km: 278 }, { power_kw: 0.13, range_km: 272 }, { power_kw: 0.28, range_km: 265 }, { power_kw: 0.6, range_km: 251 }, { power_kw: 1.2, range_km: 232 }],
  power_history: [{ seq: 1, label: '初始状态', power_kw: 0, range_km: 278 }],
  air_chart: [{ label: '车外 PM2.5', value: 142 }, { label: '车内 PM2.5', value: 68 }, { label: '健康目标', value: 35 }],
  plan_table: [
    { name: 'A 纯空调制热', power_kw: 1.2, range_km: 232, comfort: '高（整车升温快）' },
    { name: 'B 省电方案（座椅+方向盘+空调低风）', power_kw: 0.28, range_km: 265, comfort: '较高（体感暖、整车升温慢）' },
    { name: 'C 仅座椅+方向盘加热', power_kw: 0.13, range_km: 272, comfort: '中（只暖身体和手）' },
  ],
  total_extra_power_kw: 0, consumption_kwh_per_100km: 13.4,
};
let OFFLINE = false;
let FALLBACK = JSON.parse(JSON.stringify(FALLBACK_STATE));
let currentPage = 'overview';
let ttsEnabled = true; // 第 5 步 M5：语音播报默认开启，点按钮可关。

function showPage(name) {
  currentPage = name;
  document.querySelectorAll('.page').forEach((p) => p.classList.remove('active'));
  const el = $('page-' + name);
  if (el) el.classList.add('active');
  document.querySelectorAll('.pagenav button').forEach((b) => b.classList.toggle('active', b.dataset.page === name));
  if (name === 'audit') refreshAudit();
}

// 语音播报（TTS）：浏览器支持 speechSynthesis 时，把助手回答读出来；默认开启（第 5 步 M5）。
function speak(text) {
  if (!ttsEnabled || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'zh-CN';
    window.speechSynthesis.speak(u);
  } catch (e) { /* 不支持时静默失败，不影响对话 */ }
}

// 音乐旋律演示（第 4.10 步，tang 点名要孤勇者/向云端/小苹果/如果爱忘了，不要“逼逼哒哒”的单音）：
// 歌单只有曲目名字、没有原唱录音文件，播不出原唱是事实，不假装。改用浏览器自带 Web Audio，
// 按每首歌主旋律的大致音高编排一段带节奏的旋律（每首约 16 个音符、音高和节奏各不相同），
// 点播放真的演奏、点暂停就停、切歌换旋律。旋律是演示编排，非原唱录音；原唱需用户自备音频或联网音乐服务。
// 不加音频文件、不联网。音符频率用标准十二平均律。
const NOTE_FREQ = { C4: 261.63, D4: 293.66, E4: 329.63, F4: 349.23, G4: 392.00, A4: 440.00, B4: 493.88, C5: 523.25, D5: 587.33, E5: 659.25, F5: 698.46, G5: 783.99, A5: 880.00, B5: 987.77, C6: 1046.50, D6: 1174.66, E6: 1318.51 };
const MELODIES = {
  '孤勇者': [['E5', .5], ['D5', .5], ['C5', .5], ['D5', .5], ['E5', 1], ['G5', .5], ['E5', .5], ['D5', 1], ['C5', .5], ['D5', .5], ['E5', .5], ['D5', 1], ['C5', 1], ['A4', 1], ['G4', .5], ['A4', 1.5]],
  '向云端': [['C5', .5], ['E5', .5], ['G5', 1], ['A5', .5], ['G5', .5], ['E5', 1], ['D5', .5], ['E5', .5], ['C5', 1], ['E5', .5], ['D5', .5], ['C5', 1], ['G4', .5], ['A4', .5], ['C5', 1.5]],
  '小苹果': [['G4', .5], ['A4', .5], ['C5', .5], ['D5', .5], ['E5', 1], ['D5', .5], ['C5', .5], ['D5', 1], ['E5', .5], ['D5', .5], ['C5', .5], ['D5', .5], ['E5', 1], ['G5', .5], ['E5', 1], ['D5', 1]],
  '如果爱忘了': [['E5', 1], ['D5', .5], ['C5', .5], ['D5', 1], ['E5', 1], ['C5', .5], ['A4', 1], ['G4', 1], ['A4', .5], ['C5', .5], ['D5', 1], ['E5', 1.5]],
};
const MELODY_BEAT = 0.42; // 一拍 0.42 秒
let _audioCtx = null;
let _demoNodes = [];
let _demoTimer = null;
let _demoTrack = null;
function melodyFor(track) {
  if (!track) return MELODIES['孤勇者'];
  for (const [name, seq] of Object.entries(MELODIES)) {
    if (track.includes(name)) return seq;
  }
  return MELODIES['孤勇者'];
}
function stopDemoTone() {
  if (_demoTimer) { clearInterval(_demoTimer); _demoTimer = null; }
  _demoNodes.forEach((o) => { try { o.stop(); } catch (e) { /* 已停就跳过 */ } });
  _demoNodes = [];
  _demoTrack = null;
}
function playMelodyOnce(track) {
  if (!('AudioContext' in window || 'webkitAudioContext' in window)) return 0;
  if (!_audioCtx) _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (_audioCtx.state === 'suspended') _audioCtx.resume();
  const seq = melodyFor(track);
  let t = _audioCtx.currentTime + 0.05;
  let total = 0;
  seq.forEach(([note, beats]) => {
    const dur = beats * MELODY_BEAT;
    const osc = _audioCtx.createOscillator();
    const gain = _audioCtx.createGain();
    osc.type = 'triangle';
    osc.frequency.value = NOTE_FREQ[note] || 440;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(0.06, t + 0.03);
    gain.gain.setValueAtTime(0.06, t + dur * 0.7);
    gain.gain.linearRampToValueAtTime(0.0001, t + dur);
    osc.connect(gain);
    gain.connect(_audioCtx.destination);
    osc.start(t);
    osc.stop(t + dur);
    _demoNodes.push(osc);
    t += dur;
    total += dur;
  });
  return total;
}
function playDemoTone(track) {
  if (!('AudioContext' in window || 'webkitAudioContext' in window)) return;
  try {
    if (_demoTrack === track && _demoTimer) return; // 同一首歌正在循环演奏，别从头重播
    stopDemoTone();
    _demoTrack = track;
    const dur = playMelodyOnce(track);
    if (dur > 0) {
      _demoTimer = setInterval(() => {
        if (!window._lastState || !window._lastState.music_playing) { stopDemoTone(); return; }
        _demoNodes = [];
        playMelodyOnce(track);
      }, dur * 1000 + 400);
    }
  } catch (e) { /* 浏览器不允许时静默失败，不影响对话 */ }
}
function updateDemoTone(s) {
  if (!s) return;
  if (s.music_playing) playDemoTone(s.music_track || '');
  else stopDemoTone();
}

// 座椅加热分座（第 5.2.23 步）：五个座位各自独立开关，功率按座位 0.08 kW 累加。
const SEAT_NAMES = { driver: '主驾', passenger: '副驾', rear_left: '后排左', rear_mid: '后排中', rear_right: '后排右' };
function seatHeatInfo(s) {
  const sh = (s && s.seat_heat) || {};
  let on = Object.keys(SEAT_NAMES).filter(k => sh[k]);
  if (!s.seat_heat && s && s.seat_heating_on) on = ['driver']; // 兼容旧服务端：只有总开关时当作主驾开
  const power = (s && s.seat_heating_power_kw != null) ? s.seat_heating_power_kw : on.length * 0.08;
  return { on, power };
}

// 车窗分窗（第 5.2.24 步）：四扇窗各自独立开关。主驾窗 = 左前窗，副驾窗 = 右前窗。
const WINDOW_NAMES = { front_left: '主驾窗', front_right: '副驾窗', rear_left: '后排左窗', rear_right: '后排右窗' };
function windowInfo(s) {
  const w = (s && s.windows) || {};
  let on = Object.keys(WINDOW_NAMES).filter(k => w[k]);
  if (!s.windows && s && s.window_open) on = Object.keys(WINDOW_NAMES); // 兼容旧服务端：只有总开关时当作四扇全开
  return on;
}

// 整车图点按（第 4.9 步第 9 条）：图上的部件能点——可控部件发真实指令，
// 车门/车轮没有对应工具，点一下只显示状态，不假装能控制。
function bindCarDiagram() {
  document.querySelectorAll('#carDiagram [data-cmd]').forEach((el) => {
    el.addEventListener('click', () => send(el.dataset.cmd));
  });
  // 第 5.2.23 步：座椅分座点按——点哪个座位只开关那个座位的加热，按当前状态决定开还是关。
  document.querySelectorAll('#carDiagram [data-seat]').forEach((el) => {
    el.addEventListener('click', () => {
      const st = window._lastState || {};
      const sh = st.seat_heat || {};
      const name = SEAT_NAMES[el.dataset.seat] || '';
      send(sh[el.dataset.seat] ? ('关闭' + name + '座椅加热') : ('打开' + name + '座椅加热'));
    });
  });
  // 第 5.2.24 步：车窗分窗点按——点哪扇窗只开关那扇窗，按当前状态决定开还是关。
  document.querySelectorAll('#carDiagram [data-window]').forEach((el) => {
    el.addEventListener('click', () => {
      const st = window._lastState || {};
      const w = st.windows || {};
      const name = WINDOW_NAMES[el.dataset.window] || '';
      send(w[el.dataset.window] ? ('关闭' + name) : ('打开' + name));
    });
  });
  document.querySelectorAll('#carDiagram [data-info]').forEach((el) => {
    el.addEventListener('click', () => addMsg(el.dataset.info, 'assistant'));
  });
}

// 大模型 API 设置（第 4.10 步，通用 OpenAI 兼容接口，不只 DeepSeek）：
// 接口地址、密钥、模型名都只存在用户自己电脑的浏览器本地（localStorage），
// 不写进代码、不上传、不进 zip；不显示 Key 原文，可清除。旧版只存 DeepSeek Key 的
// localStorage 键 deepseek_api_key 仍认作 Key 兜底。聊天时随请求把配置传给后端，
// 后端只在内存里用一次，绝不写进审计日志。无配置时自动用 Mock。
// 第 5.2.4 步：聊天优先读设置页输入框里当前填的值（没保存也算），再读已保存的；
// 之前只读已保存的，改了厂商、粘了新 Key 但没点保存，聊天还在用旧配置。
function getLlmConfig() {
  const input = $('apiKeyInput');
  const baseInput = $('apiBaseUrlInput');
  const modelInput = $('apiModelInput');
  const key = (input && !input.dataset.masked ? (input.value || '').trim() : '')
    || localStorage.getItem('llm_api_key') || localStorage.getItem('deepseek_api_key') || '';
  if (!key) return null;
  return {
    base_url: (baseInput && baseInput.value.trim()) || localStorage.getItem('llm_base_url') || '',
    api_key: key,
    model: (modelInput && modelInput.value.trim()) || localStorage.getItem('llm_model') || '',
  };
}
// 第 5.2.29 步：实时搜索 Key（Tavily）与高德 Key，与大模型 Key 同款：
// 输入框里的值优先（没保存也算），已保存的在 localStorage；保存后显示掩码；测试调后端真实接口。
function keyInputValue(input, storageKey) {
  if (!input) return localStorage.getItem(storageKey) || '';
  if (input.dataset.masked) return localStorage.getItem(storageKey) || '';
  return (input.value || '').trim() || localStorage.getItem(storageKey) || '';
}
function getSearchKey() { return keyInputValue($('searchKeyInput'), 'tavily_api_key') || ''; }
function getAmapKey() { return keyInputValue($('amapKeyInput'), 'amap_api_key') || ''; }
function bindKeySection(o) {
  const input = $(o.inputId), save = $(o.saveId), test = $(o.testId), clear = $(o.clearId),
        status = $(o.statusId), result = $(o.resultId);
  const stored = localStorage.getItem(o.storageKey);
  if (stored && input) { input.value = maskApiKey(stored); input.dataset.masked = '1'; }
  const refresh = () => {
    if (status) {
      const v = localStorage.getItem(o.storageKey);
      status.textContent = v ? '已设置（' + maskApiKey(v) + '）。' : o.emptyStatus;
    }
  };
  if (input) input.addEventListener('focus', () => { if (input.dataset.masked) { input.value = ''; delete input.dataset.masked; } });
  if (save) save.addEventListener('click', () => {
    // 输入框还是掩码时，说明用户没改 Key，用原来存着的 Key，别把掩码当 Key 存了
    //（之前没这句：掩码状态下再点保存，会把“••••”存成 Key，高德/搜索就再也调不通了）。
    const v = (input && input.dataset.masked)
      ? (localStorage.getItem(o.storageKey) || '').trim()
      : (input ? input.value : '').trim();
    if (!v) { if (result) result.textContent = '没保存：先粘贴 Key 再点保存。'; return; }
    localStorage.setItem(o.storageKey, v);
    input.value = maskApiKey(v); input.dataset.masked = '1';
    refresh();
    addMsg(o.savedMsg, 'assistant');
  });
  if (test) test.addEventListener('click', async () => {
    const key = keyInputValue(input, o.storageKey);
    if (!key) { if (result) result.textContent = '没测：还没填 Key，先粘贴 Key 再点测试。'; return; }
    test.disabled = true; if (result) result.textContent = '正在测试…';
    try {
      const res = await fetch(o.testUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [o.testField]: key }) });
      const data = await res.json();
      if (result) result.textContent = '测试结果：' + (data.message || '未知结果');
    } catch (e) {
      if (result) result.textContent = '测试结果：没调通，后端没连上（请先确认服务已启动），不是 Key 的问题。';
    } finally { test.disabled = false; }
  });
  if (clear) clear.addEventListener('click', () => {
    localStorage.removeItem(o.storageKey);
    if (input) { input.value = ''; delete input.dataset.masked; }
    refresh();
    addMsg(o.clearedMsg, 'assistant');
  });
  refresh();
}
function apiKeyStatusText() {
  const el = $('apiKeyStatus');
  if (!el) return;
  const cfg = getLlmConfig();
  if (!cfg) { el.textContent = '未设置（当前用 Mock 规则引擎）。'; return; }
  const base = localStorage.getItem('llm_base_url') || '';
  const model = localStorage.getItem('llm_model') || 'deepseek-chat';
  let host = 'api.deepseek.com';
  try { if (base) host = new URL(base).host; } catch (e) { host = base || host; }
  el.textContent = `已设置：模型 ${model} · 接口 ${host}（不显示 Key 原文）。聊天时会试着调一次，调不通自动回落 Mock。`;
}
function maskApiKey(k) {
  // 第 5.2 步问题 3：Key 掩码显示——只显示前 3 位 + 后 4 位，中间用圆点，如 sk-••••••••1234；
  // 掩码只是显示，真实 Key 仍只存在 localStorage，不写进代码。
  const s = (k || '').trim();
  if (!s) return '';
  if (s.length <= 7) return '••••••••';
  return s.slice(0, 3) + '••••••••' + s.slice(-4);
}
// 第 5.2 步厂商预设：接口本来就是通用 OpenAI 兼容设计，不只认 api.yjs.im 一个中转站。
// 点一下预设就把 Base URL 和模型名填好，Key 仍由用户自己粘贴；代码里不写任何 Key。
// 地址都以 /v1 结尾，后端归一化时自动补 /chat/completions（DeepSeek/OpenAI/通义千问/中转站同一条路）。
const LLM_PRESETS = {
  deepseek: { base: 'https://api.deepseek.com/v1', model: 'deepseek-chat', note: '已选 DeepSeek 官方：Base URL 与模型已填好，粘贴你的 DeepSeek Key，点“测试连接”就能知道通不通。' },
  openai: { base: 'https://api.openai.com/v1', model: 'gpt-4o-mini', note: '已选 OpenAI 官方：模型默认 gpt-4o-mini，也可以改成 gpt-4o 等你有权限的模型；粘贴你的 OpenAI Key 再点“测试连接”。' },
  qwen: { base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-turbo', note: '已选通义千问：模型默认 qwen-turbo，也可以改成 qwen-plus 等；粘贴你的阿里云百炼 API Key 再点“测试连接”。' },
  gemini: { base: 'https://generativelanguage.googleapis.com/v1beta/openai/', model: 'gemini-2.0-flash', note: '已选 Google Gemini：OpenAI 兼容地址 https://generativelanguage.googleapis.com/v1beta/openai/，模型默认 gemini-2.0-flash；粘贴你的 Google AI Studio Key 再点“测试连接”。注意结尾是 /openai/，不要再补 /v1。' },
  relay: { base: '', model: 'deepseek-chat', note: '已选中转站（自定义）：Base URL 按你的中转站支持的填，比如 https://api.yjs.im/v1；模型名已自动填默认 deepseek-chat，也可以改成中转站支持的其他模型；Key 粘贴你自己的。' },
};
function bindApiKeyBox() {
  const save = $('apiKeySave');
  const test = $('apiKeyTest');
  const clear = $('apiKeyClear');
  const input = $('apiKeyInput');
  const baseInput = $('apiBaseUrlInput');
  const modelInput = $('apiModelInput');
  const testResult = $('apiKeyTestResult');
  const presetNote = $('llmPresetNote');
  // 厂商预设：一键切换，点一下就把 Base URL 和模型名填好并立即保存；
  // 之前只填输入框、不保存，聊天读的是浏览器里存着的旧配置，设置页显示 DeepSeek、
  // 聊天实际还在调旧中转站——测试连接读的是输入框、聊天读的是已保存的，两边不一致，
  // 换了厂商也还是同一个后端在回答（tang 真机反馈：不同模型讲出一样的笑话）。
  document.querySelectorAll('#llmPresetRow [data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = LLM_PRESETS[btn.dataset.preset];
      if (!p) return;
      if (p.base && baseInput) baseInput.value = p.base;
      if (p.model && modelInput) modelInput.value = p.model;
      if (p.base) localStorage.setItem('llm_base_url', p.base);
      if (p.model) localStorage.setItem('llm_model', p.model);
      localStorage.setItem('llm_vendor', btn.dataset.preset);
      apiKeyStatusText(); // 立即刷新“已设置”那行，显示的就是聊天实际会用的配置。
      if (presetNote) presetNote.textContent = p.note;
      if (testResult) testResult.textContent = '没测过：点“测试连接”，马上就知道是调通了，还是 Key 错、模型名错、地址不通或超时。';
    });
  });
  const savedVendor = localStorage.getItem('llm_vendor');
  if (savedVendor && LLM_PRESETS[savedVendor] && presetNote) presetNote.textContent = LLM_PRESETS[savedVendor].note;
  // 第 5.2 步：按 Key 取默认模型——粘贴 Key 后自动调 POST /api/llm_models（后端调 GET /models），
  // 取到了就把默认模型填进模型名框并写清取到了哪个；取不到就回落厂商预设默认模型并写清原因。
  // 同一个 Key + 地址只取一次，免得粘贴、失焦、保存各调一遍。
  let lastFetchedSig = '';
  async function fetchDefaultModelForKey(explicitKey) {
    const key = (explicitKey || '').trim() || (input.dataset.masked ? '' : (input.value || '').trim());
    if (!key) return;
    const base = (baseInput ? baseInput.value : '').trim() || localStorage.getItem('llm_base_url') || '';
    const sig = key + '|' + base;
    if (sig === lastFetchedSig) return;
    lastFetchedSig = sig;
    try {
      const res = await fetch('/api/llm_models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ llm_config: { base_url: base, api_key: key, model: (modelInput ? modelInput.value : '').trim() } }),
      });
      const data = await res.json();
      if (data.ok && data.default_model) {
        if (modelInput) modelInput.value = data.default_model;
        localStorage.setItem('llm_model', data.default_model);
        apiKeyStatusText(); // 模型变了就刷新“已设置”那行，不然它还写着旧模型名。
        if (presetNote) presetNote.textContent = data.message;
      } else {
        if (modelInput && !modelInput.value.trim() && data.fallback_model) modelInput.value = data.fallback_model;
        if (presetNote) presetNote.textContent = data.message || '按 Key 取默认模型没成功，已用厂商预设的默认模型。';
      }
    } catch (e) {
      if (presetNote) presetNote.textContent = '按 Key 取默认模型没成功：后端没连上（请先确认服务已启动），已用厂商预设的默认模型。';
    }
  }
  // 粘贴 Key 后（输入框失焦时）自动取一次。
  if (input) input.addEventListener('change', () => { fetchDefaultModelForKey(); });
  if (baseInput) baseInput.value = localStorage.getItem('llm_base_url') || '';
  if (modelInput) modelInput.value = localStorage.getItem('llm_model') || '';
  // 第 5.2 步问题 3：已保存的 Key 在输入框里显示掩码（sk-••••••••1234），并提示可重新填写；
  // 点输入框时再清空，让用户重填——掩码本身不是 Key，绝不能把它当 Key 保存。
  const storedKey = localStorage.getItem('llm_api_key') || localStorage.getItem('deepseek_api_key') || '';
  if (storedKey && input) { input.value = maskApiKey(storedKey); input.dataset.masked = '1'; }
  if (input) input.addEventListener('focus', () => {
    if (input.dataset.masked) { input.value = ''; delete input.dataset.masked; }
  });
  if (input) input.addEventListener('click', () => {
    if (input.dataset.masked) { input.value = ''; delete input.dataset.masked; }
  });
  if (save) save.addEventListener('click', () => {
    // 输入框还是掩码时，说明用户没改 Key，用原来存着的 Key，别把掩码当 Key 存了。
    const v = input.dataset.masked
      ? (localStorage.getItem('llm_api_key') || localStorage.getItem('deepseek_api_key') || '').trim()
      : (input.value || '').trim();
    if (!v) { addMsg('密钥是空的，没保存。请粘贴 API Key。', 'assistant'); return; }
    const base = (baseInput ? baseInput.value : '').trim();
    // 第 5.2 步：模型名留空时自动用默认模型——先看选的厂商预设，再看地址认厂商，都认不出默认 deepseek-chat；
    // 填好后写回输入框并保存，聊天和测试连接都不会发空模型名去调接口。
    let model = (modelInput ? modelInput.value : '').trim();
    if (!model) {
      const vendor = localStorage.getItem('llm_vendor') || '';
      const preset = LLM_PRESETS[vendor];
      if (preset && preset.model) model = preset.model;
      else if (base.includes('openai.com')) model = 'gpt-4o-mini';
      else if (base.includes('dashscope.aliyuncs.com')) model = 'qwen-turbo';
      else if (base.includes('generativelanguage.googleapis.com')) model = 'gemini-2.0-flash';
      else model = 'deepseek-chat';
      if (modelInput) modelInput.value = model;
    }
    if (base && !/^https?:\/\//.test(base)) { addMsg('接口地址要以 http:// 或 https:// 开头，比如中转站地址。', 'assistant'); return; }
    localStorage.setItem('llm_api_key', v);
    if (base) localStorage.setItem('llm_base_url', base); else localStorage.removeItem('llm_base_url');
    if (model) localStorage.setItem('llm_model', model); else localStorage.removeItem('llm_model');
    input.value = maskApiKey(v);
    input.dataset.masked = '1';
    apiKeyStatusText();
    addMsg('大模型设置已保存在你自己电脑的浏览器里，不会上传、不会写进代码。Key 已保存，上面显示的是掩码（前 3 位 + 后 4 位），点输入框可重新填写更换。', 'assistant');
    // 保存后马上按这个 Key 取一次默认模型，取到了就自动填进模型名框（上面那行提示会写清取到了哪个）。
    fetchDefaultModelForKey(v);
  });
  // 第 5.2 步问题 2：测试连接——用当前填的（没保存也行，先读输入框、再读已保存的）配置
  // 真实调一次 POST /api/llm_test，后端返回 plain-language 结论，直接显示出来。
  if (test) test.addEventListener('click', async () => {
    const key = input.dataset.masked
      ? (localStorage.getItem('llm_api_key') || localStorage.getItem('deepseek_api_key') || '')
      : (input.value || '').trim();
    const base = (baseInput ? baseInput.value : '').trim() || localStorage.getItem('llm_base_url') || '';
    const model = (modelInput ? modelInput.value : '').trim() || localStorage.getItem('llm_model') || '';
    if (!key) {
      if (testResult) testResult.textContent = '没测：还没填 API Key，先粘贴 Key 再点测试连接。';
      return;
    }
    test.disabled = true;
    if (testResult) testResult.textContent = '正在测试连接…';
    try {
      const res = await fetch('/api/llm_test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ llm_config: { base_url: base, api_key: key, model } }),
      });
      const data = await res.json();
      if (testResult) testResult.textContent = '测试结果：' + (data.message || '未知结果');
    } catch (e) {
      if (testResult) testResult.textContent = '测试结果：没调通，后端没连上（请先确认服务已启动），不是 Key 的问题。';
    } finally {
      test.disabled = false;
    }
  });
  if (clear) clear.addEventListener('click', () => {
    ['llm_api_key', 'llm_base_url', 'llm_model', 'deepseek_api_key', 'llm_vendor'].forEach((k) => localStorage.removeItem(k));
    if (input) { input.value = ''; delete input.dataset.masked; }
    if (presetNote) presetNote.textContent = '没选厂商：点一下上面的预设，Base URL 和模型名就自动填好。';
    apiKeyStatusText();
    addMsg('大模型设置已清除，当前用 Mock 规则引擎。', 'assistant');
  });
  apiKeyStatusText();
  // 第 5.2.29 步：实时搜索 Key（Tavily）与高德 Key 的设置页接线。
  bindKeySection({ inputId: 'searchKeyInput', saveId: 'searchKeySave', testId: 'searchKeyTest', clearId: 'searchKeyClear', statusId: 'searchKeyStatus', resultId: 'searchKeyTestResult', storageKey: 'tavily_api_key', testUrl: '/api/search_test', testField: 'search_key', emptyStatus: '未设置（当前只查维基百科）。', savedMsg: '实时搜索 Key 已保存在你自己电脑的浏览器里，不会上传、不会写进代码。', clearedMsg: '实时搜索 Key 已清除，当前只查维基百科。' });
  bindKeySection({ inputId: 'amapKeyInput', saveId: 'amapKeySave', testId: 'amapKeyTest', clearId: 'amapKeyClear', statusId: 'amapKeyStatus', resultId: 'amapKeyTestResult', storageKey: 'amap_api_key', testUrl: '/api/amap_test', testField: 'amap_key', emptyStatus: '未设置（当前用 Mock 地点/路线）。', savedMsg: '高德 Key 已保存在你自己电脑的浏览器里，不会上传、不会写进代码。', clearedMsg: '高德 Key 已清除，当前用 Mock 地点/路线。' });
}

async function refreshAudit() {
  const el = $('auditTable');
  if (!el) return;
  if (OFFLINE) { el.textContent = '纯前端演示模式：未连后端，没有审计日志。'; return; }
  try {
    const data = await fetch('/api/audit?limit=50').then((r) => r.json());
    const rows = data.entries || [];
    if (!rows.length) { el.textContent = '暂无审计记录。在聊天里发一句话，就会产生一条。'; return; }
    // 第 5.1 步问题 6（P1）：表头补“input token / LLM 调用”两列（数据在 e.input_tokens / e.llm_calls 里现成）；
    // 时间列 white-space:nowrap 不再被挤成三行；状态变化列限宽换行。
    el.innerHTML = '<table><tr><th>时间</th><th>输入</th><th>通道</th><th>意图</th><th>工具</th><th>状态变化</th><th>耗时</th><th>input token</th><th>LLM 调用</th><th>大模型调用</th></tr>' +
      rows.map((e) => {
        const diff = Object.entries(e.state_diff || {}).map(([k, v]) => `${k}: ${v.before} → ${v.after}`).join('；') || '无变化';
        const tools = (e.tools_used || []).join('、') || '无';
        const llmAttempt = (e.llm_attempt && e.llm_attempt.summary) || '未尝试';
        return `<tr><td style="white-space:nowrap">${e.time}</td><td>${e.input}</td><td>${e.channel}${e.fast_path ? '·快出' : ''}</td><td>${e.intent || ''}</td><td>${tools}</td><td style="max-width:220px;word-break:break-word">${diff}</td><td>${e.latency_ms} ms</td><td>${e.input_tokens ?? '--'}</td><td>${e.llm_calls ?? '--'}</td><td style="max-width:220px;word-break:break-word">${llmAttempt}</td></tr>`;
      }).join('') + '</table>';
  } catch (e) {
    el.textContent = '审计日志加载失败（未连后端）。';
  }
}

function addMsg(text, who, meta) {
  const div = document.createElement('div');
  div.className = 'msg ' + who;
  div.textContent = text;
  if (meta) {
    const s = document.createElement('span');
    s.className = 'meta';
    s.textContent = meta;
    div.appendChild(s);
  }
  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
}

function renderPlanInto(el, options) {
  if (!el || !options || !options.length) return;
  let html = '<table><tr><th>方案</th><th>功率</th><th>续航</th><th>舒适度</th></tr>';
  options.forEach((o) => { html += `<tr><td>${o.name}</td><td>${o.power_kw.toFixed(2)} kW</td><td>${o.range_km} km</td><td>${o.comfort}</td></tr>`; });
  el.innerHTML = html + '</table>';
}

function renderState(s) {
  if (!s) return;
  $('soc').textContent = s.soc_percent + '%';
  $('range').textContent = s.range_km + ' km';
  $('tempIn').textContent = s.temp_inside_c + '°C';
  $('tempOut').textContent = s.temp_outside_c + '°C';
  $('acPower').textContent = s.ac_power_kw.toFixed(2) + ' kW';
  $('extraPower').textContent = s.total_extra_power_kw.toFixed(2) + ' kW';
  $('vol').textContent = s.volume_level;
  $('lights').textContent = (s.front_lights_on && s.rear_lights_on) ? '全开' : (s.front_lights_on ? '前灯开' : (s.rear_lights_on ? '后灯开' : '关'));
  $('mode').textContent = s.mode || '未开启';
  // 顶部状态栏（精简后的车机状态栏）
  const stSoc = $('statusSoc'); if (stSoc) stSoc.textContent = s.soc_percent + '%';
  const stRange = $('statusRange'); if (stRange) stRange.textContent = s.range_km + ' km';
  window._lastState = s;
  // 总控卡片（第 4.9 步第 5 条）：空调温度、开关、模式、座椅、方向盘、通风、净化、音量、灯光、车窗、音乐、模式、电池一眼看全
  const ventName = { closed: '关闭', fresh_air: '外循环新风', recirculation: '内循环' }[s.ventilation] || s.ventilation;
  const setTc = (id, v, on) => { const el = $(id); if (!el) return; el.textContent = v; const card = el.closest('.card'); if (card) card.classList.toggle('on', !!on); };
  setTc('tcAcTemp', s.temp_target_c + '°C', s.ac_on);
  setTc('tcAc', s.ac_on ? s.ac_mode + ' · ' + s.ac_power_kw.toFixed(2) + ' kW' : '关闭', s.ac_on);
  const _si = seatHeatInfo(s);
  setTc('tcSeat', _si.on.length ? _si.on.map(k => SEAT_NAMES[k]).join('+') + '开 · ' + _si.power.toFixed(2) + ' kW' : '关', _si.on.length > 0);
  setTc('tcSteer', s.steering_heating_on ? '开 · 0.05 kW' : '关', s.steering_heating_on);
  setTc('tcVent', ventName, s.ventilation !== 'closed');
  setTc('tcPur', s.purifier_on ? '开 · 0.06 kW' : '关', s.purifier_on);
  setTc('tcVol', s.volume_level, true);
  // 第 5.2 步前后灯拆分：状态卡写清前灯/后灯/全开/关；整车图前后车灯分开变色。
  const lightsText = (s.front_lights_on && s.rear_lights_on) ? '全开' : (s.front_lights_on ? '前灯开' : (s.rear_lights_on ? '后灯开' : '关'));
  setTc('tcLights', lightsText, s.lights_on);
  const _wi = windowInfo(s);
  setTc('tcWin', _wi.length ? (_wi.length === 4 ? '全开' : _wi.map(k => WINDOW_NAMES[k]).join('+') + '开') : '关', _wi.length > 0);
  setTc('tcMusic', s.music_playing ? s.music_track : '已暂停', s.music_playing);
  setTc('tcMode', s.mode || '未开启', s.mode && s.mode !== '未开启');
  setTc('tcBattery', s.soc_percent + '% · ' + s.range_km + ' km', true);
  // 整车状态图：设备状态映射到车模对应位置（亮起 = 绿色/黄色填充，灭 = 暗色）
  const setOn = (id, on, color) => { const el = $(id); if (el) el.setAttribute('fill', on ? (color || '#1e7d5a') : '#16283f'); };
  setOn('carVentL', s.ac_on);
  setOn('carVentR', s.ac_on);
  // 第 5.2.23 步：座椅分座变色——哪个座位加热开，哪个座位才亮；旧服务端没有 seat_heat 时退回总开关。
  const _sh = s.seat_heat || (s.seat_heating_on ? { driver: true } : {});
  setOn('carSeatL', !!_sh.driver, '#b45309');
  setOn('carSeatR', !!_sh.passenger, '#b45309');
  setOn('carSeatRL', !!_sh.rear_left, '#b45309');
  setOn('carSeatRM', !!_sh.rear_mid, '#b45309');
  setOn('carSeatRR', !!_sh.rear_right, '#b45309');
  setOn('carSteer', s.steering_heating_on, '#b45309');
  setOn('carPur', s.purifier_on);
  const frontLampFill = s.front_lights_on ? '#f5c542' : '#2a425e';
  const rearLampFill = s.rear_lights_on ? '#f5c542' : '#2a425e';
  ['carLightF', 'carLightF2'].forEach((id) => { const el = $(id); if (el) el.setAttribute('fill', frontLampFill); });
  ['carLightR', 'carLightR2'].forEach((id) => { const el = $(id); if (el) el.setAttribute('fill', rearLampFill); });
  // 第 5.2.24 步：车窗分窗变色——哪扇窗开着，哪扇才亮；旧服务端没有 windows 时退回总开关。
  const _w = s.windows || (s.window_open ? { front_left: true, front_right: true, rear_left: true, rear_right: true } : {});
  const winFill = (on) => on ? '#7dd3fc' : '#16283f';
  [['carWinFL', 'front_left'], ['carWinFR', 'front_right'], ['carWinRL', 'rear_left'], ['carWinRR', 'rear_right']].forEach(([id, k]) => { const el = $(id); if (el) el.setAttribute('fill', winFill(!!_w[k])); });
  // 演示音：音乐播放状态变了就开关 Web Audio 提示音（见 playDemoTone）
  updateDemoTone(s);
  // 焦点设备高亮：右侧状态卡片外圈呼吸灯边框
  const focus = window._focus;
  document.querySelectorAll('.card[data-device]').forEach((c) => {
    c.classList.toggle('focused', !!focus && c.dataset.device === focus);
  });
  const pct = (v, max) => Math.min(100, (v / max) * 100) + '%';
  $('barAc').style.width = pct(s.ac_power_kw, 1.2);
  $('barAcV').textContent = s.ac_power_kw.toFixed(2) + ' kW';
  const _si2 = seatHeatInfo(s);
  $('barSeat').style.width = pct(_si2.power, 1.2);
  $('barSeatV').textContent = _si2.power.toFixed(2) + ' kW';
  $('barPur').style.width = pct(s.purifier_on ? 0.06 : 0, 1.2);
  $('barPurV').textContent = (s.purifier_on ? 0.06 : 0).toFixed(2) + ' kW';
  $('energyLine').textContent = `当前电耗 ${s.consumption_kwh_per_100km} kWh/100km，续航 ${s.range_km} km（剩余电量按 37.2 kWh 算）。`;
  $('barPmIn').style.width = pct(s.pm25_inside, 150);
  $('barPmInV').textContent = s.pm25_inside;
  $('barPmOut').style.width = pct(s.pm25_outside, 150);
  $('barPmOutV').textContent = s.pm25_outside;
  $('airLine').textContent = `车内 ${s.air_quality_inside}，CO2 ${s.co2_ppm} ppm，VOC ${s.voc_mg_m3} mg/m³，花粉 ${s.pollen_level}。`;
  $('execLine').textContent = `空调：${s.ac_on ? s.ac_mode + ' ' + s.temp_target_c + '°C' : '关闭'} · 座椅加热：${_si2.on.length ? _si2.on.map(k => SEAT_NAMES[k]).join('+') + '开' : '关'} · 净化：${s.purifier_on ? '开' : '关'} · 通风：${s.ventilation}`;
  $('navLine').textContent = `导航：${s.navigation} · 音乐：${s.music}`;
  $('modeLine').textContent = `当前模式：${s.mode || '未开启'} · 焦点设备：${window._focus || '无'}`;
  // 导航页：路线按目的地变，终点圆点跟随路线最后一个点（不再写死在 260,40）
  // 第 5.1 步问题 2（P0）：导航文案只保留后端那一份（s.navigation 里已有“全程约…预计…”），
  // 前端不再拼一次，否则“全程约 12 公里，预计 25 分钟”会重复两遍。
  $('navDetail').textContent = s.navigation;
  const poly = $('navPoly');
  if (poly && s.nav_route) poly.setAttribute('points', s.nav_route.map((p) => p.join(',')).join(' '));
  const destDot = $('navDestDot');
  const destLabel = $('navDestLabel');
  if (destDot && s.nav_route && s.nav_route.length) {
    const last = s.nav_route[s.nav_route.length - 1];
    destDot.setAttribute('cx', last[0]);
    destDot.setAttribute('cy', last[1]);
    if (destLabel) { destLabel.setAttribute('x', Math.max(10, Math.min(230, last[0] - 60))); destLabel.setAttribute('y', Math.max(14, last[1] - 10)); }
  }
  $('navDestLabel').textContent = s.nav_destination || '目的地';
  const destList = $('navDestList');
  if (destList && s.nav_destinations) {
    destList.innerHTML = '';
    s.nav_destinations.forEach((d) => {
      const b = document.createElement('button');
      b.textContent = `${d.name}（${d.distance_km} km · ${d.eta_min} 分钟）`;
      b.addEventListener('click', () => send('导航去' + d.name));
      destList.appendChild(b);
    });
  }
  // 能耗页
  $('energyDetail').textContent = `当前总功率 ${s.total_extra_power_kw.toFixed(2)} kW，电耗 ${s.consumption_kwh_per_100km} kWh/100km，续航 ${s.range_km} km。`;
  renderPlanInto($('planTableEnergy'), s.plan_table || s.options);
  // 能耗页：功率历史曲线（第 4.9 步第 7 条 + 特斯拉式实际 vs 预测）——
  // 彩线 = 实际执行功率历史（每做一次操作记一个点，每个点标操作名）；
  // 灰色虚线 = 规划预测功率（行程规划推荐方案的功率）；点不够 2 个时不画凭空曲线。
  const hist = s.power_history || [];
  const dots = $('energyDots');
  // 第 5.1 步问题 7（P2）：按当前最大值动态缩放，不再固定满量程 1.4 kW
  // （省电场景最大只有 0.28 kW 时，固定量程会把线压在底部 20%）；
  // 纵轴补刻度与单位；无历史数据时显示提示文字而不是空框。
  const maxP = Math.max(0.3, ...hist.map((p) => p.power_kw * 1.2));
  const yFor = (pw) => 145 - (pw / maxP) * 125;
  const yAxis = $('energyYAxis');
  if (yAxis) {
    const step = maxP <= 0.5 ? 0.1 : 0.2;
    let ticks = '';
    for (let v = 0; v <= maxP + 1e-9; v += step) {
      const y = yFor(v);
      ticks += `<line x1="30" y1="${y.toFixed(1)}" x2="292" y2="${y.toFixed(1)}" stroke="#2a425e" stroke-width="1"/><text x="28" y="${(y + 3).toFixed(1)}" fill="#9fb3c8" font-size="9" text-anchor="end">${v.toFixed(1)} kW</text>`;
    }
    yAxis.innerHTML = ticks;
  }
  const emptyText = $('energyEmptyText');
  if (hist.length >= 2) {
    if (emptyText) emptyText.textContent = '';
    const xs = hist.map((_, i) => 34 + (i * 246) / (hist.length - 1));
    const ys = hist.map((p) => yFor(p.power_kw));
    $('energyPoly').setAttribute('points', xs.map((x, i) => `${x},${ys[i]}`).join(' '));
    if (dots) {
      dots.innerHTML = hist.map((p, i) => {
        const label = hist.length <= 12 ? `<text x="${xs[i]}" y="${Math.max(12, ys[i] - 8)}" fill="#9fb3c8" font-size="8" text-anchor="middle">${p.label}</text>` : '';
        return `<circle cx="${xs[i]}" cy="${ys[i]}" r="4" fill="#2ea88a"><title>${p.seq}.${p.label} ${p.power_kw.toFixed(2)}kW/续航${p.range_km}km</title></circle>${label}`;
      }).join('');
    }
    $('energyChartNote').textContent = '真实操作记录（不是凭空画的平滑曲线）：' +
      hist.map((p) => `${p.seq}.${p.label} ${p.power_kw.toFixed(2)}kW/续航${p.range_km}km`).join('；') +
      '。横轴是操作顺序，纵轴是总功率 kW；灰色虚线是规划预测功率。';
  } else {
    $('energyPoly').setAttribute('points', '');
    if (dots) dots.innerHTML = '';
    if (emptyText) emptyText.textContent = '还没有操作记录：做一次操作（比如调空调）就会在这里记一个功率点，攒够 2 个点就画出折线。';
    $('energyChartNote').textContent = '还没有操作记录：做一次操作（比如调空调、开净化）就会在这里记一个真实功率点，攒够 2 个点就画出折线。';
  }
  // 灰色虚线：规划预测功率（有行程规划时才有）
  const planPoly = $('planPoly');
  if (planPoly) {
    if (s.planned_power_kw != null) {
      const py = yFor(s.planned_power_kw);
      planPoly.setAttribute('points', `34,${py} 280,${py}`);
    } else {
      planPoly.setAttribute('points', '');
    }
  }
  // 里程提示：省电方案比纯空调多保多少公里（用 plan_table 的实算数，不编）
  const tip = $('mileageTip');
  if (tip && s.plan_table && s.plan_table.length >= 2) {
    const a = s.plan_table[0];
    const b = s.plan_table[1];
    tip.textContent = `里程提示：${b.name.split('（')[0]}（${b.power_kw.toFixed(2)} kW）比${a.name.split('（')[0]}（${a.power_kw.toFixed(2)} kW）多保约 ${b.range_km - a.range_km} km，体感也暖和。`;
  }
  const rec = $('planRecommend');
  if (rec) rec.textContent = '推荐：B 省电方案（0.28 kW）——比纯空调多保约 33 km。';
  // 底部常驻空调栏（特斯拉式）：空调温度、开关、座椅加热、音量、灯光一眼看全
  const barTemp = $('barAcTemp'); if (barTemp) barTemp.textContent = s.temp_target_c + '°C' + (s.ac_on ? ' · 开' : ' · 关');
  const barVol = $('barVolLevel'); if (barVol) barVol.textContent = s.volume_level;
  // 空气页
  $('airDetail').textContent = `车内 PM2.5 ${s.pm25_inside}（${s.air_quality_inside}），车外 ${s.pm25_outside}，CO2 ${s.co2_ppm} ppm，VOC ${s.voc_mg_m3} mg/m³，花粉 ${s.pollen_level}。`;
  $('airBarOut').style.width = pct(s.pm25_outside, 150);
  $('airBarOutV').textContent = s.pm25_outside;
  $('airBarIn').style.width = pct(s.pm25_inside, 150);
  $('airBarInV').textContent = s.pm25_inside;
  $('airBarTarget').style.width = pct(35, 150);
  $('airBarTargetV').textContent = '35';
  $('airAdvice').textContent = s.pm25_inside <= 35 ? '车内空气已达健康目标，保持就好。' : '建议开空气净化加外循环新风，PM2.5 降到 35 以下再关。';
  // 音乐页
  $('musicNow').textContent = `正在播放：${s.music_track || s.music} · 音量 ${s.volume_level} · ${s.music_playing ? '播放中' : '已暂停'}`;
  const ml = $('musicList');
  if (ml && s.playlist) {
    ml.innerHTML = '<table><tr><th>#</th><th>曲目（Mock）</th><th>时长</th></tr>' + s.playlist.map((t, i) => `<tr><td>${i + 1}</td><td>${t.name}${i === s.music_track_index ? ' ▶' : ''}</td><td>${t.duration}</td></tr>`).join('') + '</table>';
  }
  // 设置页
  $('settingsDetail').textContent = `当前模式：${s.mode || '未开启'}。偏好在总览页顶部可见，改偏好请点下面的按钮或在聊天里说。`;
}

function renderPrefs(prefs, focus) {
  window._focus = focus || window._focus || '无';
  const parts = [];
  if (prefs) {
    if (prefs.cold_sensitive) parts.push('怕冷');
    if (prefs.allergy) parts.push('过敏/花粉');
    if (prefs.eco_priority) parts.push('省电优先');
    if (prefs.trip_style) parts.push(prefs.trip_style + '为主');
    if (prefs.preferred_temp) parts.push('偏好温度 ' + prefs.preferred_temp + ' 度');
    if (prefs.last_destination) parts.push('上次目的地 ' + prefs.last_destination);
  }
  $('prefLine').textContent = '当前偏好：' + (parts.length ? parts.join('、') : '未记录');
  // 偏好变了也可能换焦点，刷新一次高亮
  document.querySelectorAll('.card[data-device]').forEach((c) => {
    c.classList.toggle('focused', !!window._focus && c.dataset.device === window._focus);
  });
}

function renderPlan(options) {
  renderPlanInto($('planTable'), options);
  renderPlanInto($('planTableEnergy'), options);
}

// 行程预规划表（第 4.8 步）：后端 trip_plan 字段渲染成三套方案对比表，
// 每套后面有“选这套”按钮，点一下真的走 POST /api/chat 选方案执行，不是只改界面。
function renderTripPlan(tripPlan) {
  const el = $('tripPlanTable');
  if (!el || !tripPlan || !tripPlan.plans || !tripPlan.plans.length) return;
  const labels = { comfort: '选舒适的', eco: '选省电的', health: '选健康方案' };
  let html = `<p class="line">去${tripPlan.destination}，三套方案已算好（到站剩余续航 = 该功率下续航 − 路程）：</p>` +
    '<table><tr><th>方案</th><th>功率</th><th>到站剩余续航</th><th>空气处理</th><th></th></tr>';
  tripPlan.plans.forEach((p) => {
    const rec = p.key === tripPlan.recommended ? '（推荐）' : '';
    const sel = p.key === tripPlan.selected ? '（已选）' : '';
    html += `<tr><td>${p.name}${rec}${sel}</td><td>${p.power_kw.toFixed(2)} kW</td><td>${p.arrival_range_km} km</td><td>${p.air}</td>` +
      `<td><button data-trip="${p.key}">${tripPlan.selected ? '已选' : '选这套'}</button></td></tr>`;
  });
  el.innerHTML = html + '</table>';
  // 推荐理由（第 4.9 步）：推荐方案加“推荐”角标不够，还要写清为什么推荐这套。
  const reasons = {
    comfort: '推荐理由：整车升温快，舒适优先。',
    eco: '推荐理由：你省电优先，这套最省电，到站剩余续航最多。',
    health: '推荐理由：孩子过敏/健康优先，净化+内循环防花粉。',
  };
  const reason = reasons[tripPlan.recommended] || '';
  if (reason) el.innerHTML += `<p class="line">⭐ ${reason}</p>`;
  el.querySelectorAll('button[data-trip]').forEach((b) => {
    b.addEventListener('click', () => { if (!tripPlan.selected) send(labels[b.dataset.trip] || '选这套'); });
  });
  const sum = $('tripPlanSummary');
  if (sum) sum.textContent = `去${tripPlan.destination}（${tripPlan.plans[0].distance_km} 公里，约 ${tripPlan.plans[0].eta_min} 分钟），三套方案已算好，点“选这套”或在聊天里说“选省电的”就能执行。`;
}

// 纯前端演示：只处理几类基础操作，公式与后端一致（续航 = 37.2 ÷ 电耗 × 100）
function offlineSend(text) {
  const s = FALLBACK;
  const recalc = () => {
    const extra = s.ac_power_kw + (s.seat_heating_on ? 0.08 : 0) + (s.steering_heating_on ? 0.05 : 0) + (s.purifier_on ? 0.06 : 0);
    s.total_extra_power_kw = Math.round(extra * 100) / 100;
    s.consumption_kwh_per_100km = Math.round((13.4 + extra * (100 / 45)) * 100) / 100;
    s.range_km = Math.round(37.2 / s.consumption_kwh_per_100km * 100);
  };
  const recordPoint = (label) => {
    s.power_history = s.power_history || [];
    s.power_history.push({ seq: s.power_history.length + 1, label, power_kw: s.total_extra_power_kw || 0, range_km: s.range_km });
    if (s.power_history.length > 50) s.power_history = s.power_history.slice(-50);
  };
  let reply = null;
  // 离线模式也能切页面和重置状态（Gemini 第 5 项核对：原来缺这两样，现已补上）
  const _pageMap = { '导航页': 'nav', '能耗页': 'energy', '空气页': 'air', '音乐页': 'music', '设置页': 'settings', '首页': 'overview', '总览页': 'overview' };
  for (const [kw, pg] of Object.entries(_pageMap)) {
    if (text.includes('打开' + kw) || text.includes('去' + kw) || text.includes('看看' + kw)) { showPage(pg); reply = `（纯前端演示）已打开${kw}。`; break; }
  }
  if (!reply && (text.includes('重置状态') || text.includes('恢复初始') || text.includes('重置'))) {
    FALLBACK = JSON.parse(JSON.stringify(FALLBACK_STATE));
    renderState(FALLBACK);
    reply = '（纯前端演示）状态已重置回初始 Mock 数据。';
  }
  if (!reply && /把空调调到\s*(\d+)/.test(text)) {
    const t = parseFloat(text.match(/(\d+)/)[0]);
    s.temp_target_c = t; s.ac_on = true; s.ac_mode = 'heating'; s.ac_power_kw = 1.2; recalc(); recordPoint('调空调');
    reply = `（纯前端演示）空调已调到 ${t} 度，功率 1.20 kW，续航 ${s.range_km} 公里。`;
  } else if (text.includes('关空调')) {
    s.ac_on = false; s.ac_mode = 'off'; s.ac_power_kw = 0; recalc(); recordPoint('关空调');
    reply = '（纯前端演示）空调已经关了。';
  } else if (text.includes('空气净化')) {
    s.purifier_on = true; s.purifier_power_kw = 0.06; s.pm25_inside = Math.max(12, s.pm25_inside - 28); s.co2_ppm = Math.max(650, s.co2_ppm - 120); recalc(); recordPoint('净化开');
    reply = `（纯前端演示）空气净化已开，车内 PM2.5 现在 ${s.pm25_inside}。`;
  } else if (text.includes('放音乐') || text.includes('下一首') || s.playlist.some((t) => text.includes(t.name))) {
    const _named = s.playlist.findIndex((t) => text.includes(t.name));
    if (_named >= 0) s.music_track_index = _named;
    else if (text.includes('下一首')) s.music_track_index = (s.music_track_index + 1) % s.playlist.length;
    s.music_playing = true; s.music_track = s.playlist[s.music_track_index].name; s.music = '正在播放：' + s.music_track + '（Mock）';
    reply = `（纯前端演示）正在播放：《${s.music_track}》（旋律演示，非原唱录音）。`;
  } else if (text.includes('通勤模式')) {
    s.mode = '通勤模式'; s.ac_on = true; s.ac_mode = 'fan'; s.ac_power_kw = 0.15; s.purifier_on = true; recalc(); recordPoint('切模式');
    reply = '（纯前端演示）通勤模式已开启：空调低风、空气净化已开。';
  }
  if (!reply) {
    addMsg('（纯前端演示）这句需要后端才能完整回答，请先双击 start.bat 启动后端，再试一次。', 'assistant');
    return;
  }
  addMsg(reply, 'assistant', '纯前端演示 · 未连后端');
  renderState(s);
}


// 第 5 步 M4：工具结果卡片——表格/自然语言展示，不显示原始 JSON。
const TOOL_NAMES = { set_ac: '空调温度', set_ac_low: '空调低风', ac_dehumidify: '空调除湿', seat_heating_on: '座椅加热', steering_heating_on: '方向盘加热', set_ventilation: '通风', purifier_on: '空气净化', volume_set: '音量', play_music: '放音乐', next_track: '切歌', navigate: '导航', get_weather: '查天气', get_restaurants: '查餐饮', order_restaurant: '点餐', get_movies: '查影片', select_seat: '选座', find_charging: '找充电站', set_mode: '切换模式', window_open: '开窗', window_close: '关窗', lights_on: '开灯（前后全开）', lights_off: '关灯（前后全关）', front_lights_on: '开前车灯', front_lights_off: '关前车灯', rear_lights_on: '开后车灯', rear_lights_off: '关后车灯', pause_music: '暂停音乐', answer_query: '回答问题' };
function renderToolCards(data) {
  const el = $('toolCards'); if (!el) return;
  const meta = $('toolMeta');
  // 第 5.2 步问题 2：工具结果卡片上方也显示本轮大模型调用诊断。
  if (meta) meta.textContent = `本轮 input token 数：${data.input_tokens ?? '--'}，LLM 调用次数：${data.llm_calls ?? '--'}，耗时 ${data.latency_ms ?? '--'} ms。大模型：${(data.llm_attempt && data.llm_attempt.summary) || '未尝试'}。`;
  const acts = data.actions || [];
  if (!acts.length) { el.textContent = '本轮未调用工具。'; return; }
  let html = '<table><tr><th>工具</th><th>执行结果</th></tr>';
  acts.forEach((a) => { html += `<tr><td>${TOOL_NAMES[a.tool] || a.tool}</td><td>${(a.result || '').replace(/</g, '&lt;')}</td></tr>`; });
  el.innerHTML = html + '</table>';
}
// 第 5 步 A5：列表卡片——带顺序和价格的表格，供“第二个来一份”这类指代对照。
function renderListCard(data) {
  const el = $('listCard'); if (!el || !data.list_items) return;
  let html = '<table><tr><th>顺序</th><th>名称</th><th>内容</th><th>价格</th></tr>';
  data.list_items.forEach((x) => { html += `<tr><td>第 ${x.order} 个</td><td>${x.name}</td><td>${x.dish || x.time || ''}</td><td>${x.price} 元</td></tr>`; });
  el.innerHTML = html + '</table>';
}
// 第 5 步 M6：可观测面板——token-轮次曲线表 + 逐轮请求账本，支持导出 JSON。
async function refreshObservability() {
  const el = $('obsTable'); if (!el) return;
  try {
    const res = await fetch('/api/observability');
    const d = await res.json();
    const curve = d.token_curve || [];
    const ledger = d.request_ledger || [];
    let html = '<table><tr><th>轮次</th><th>input token 数</th><th>LLM 调用</th><th>高频快出</th></tr>';
    curve.slice(-30).forEach((c) => { html += `<tr><td>${c.round}</td><td>${c.input_tokens}</td><td>${c.llm_calls}</td><td>${c.fast_path ? '是' : '否'}</td></tr>`; });
    html += '</table>';
    if (ledger.length) {
      html += '<p class="line">逐轮请求账本（最近 10 轮）：</p><table><tr><th>轮次</th><th>输入</th><th>工具</th><th>LLM 调用</th><th>耗时 ms</th><th>大模型调用</th></tr>';
      ledger.slice(-10).forEach((l) => { html += `<tr><td>${l.round}</td><td>${(l.input || '').replace(/</g, '&lt;')}</td><td>${(l.tools || []).join('、') || '无'}</td><td>${l.llm_calls}</td><td>${l.latency_ms}</td><td>${(l.llm_attempt || '未尝试').replace(/</g, '&lt;')}</td></tr>`; });
      html += '</table>';
    }
    el.innerHTML = html;
    window._lastObs = d;
  } catch (e) { el.textContent = '可观测数据加载失败：未连后端。'; }
}
async function exportObservability() {
  if (!window._lastObs) await refreshObservability();
  const blob = new Blob([JSON.stringify(window._lastObs || {}, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'observability.json';
  a.click();
  URL.revokeObjectURL(a.href);
}

async function send(text) {
  if (!text.trim()) return;
  addMsg(text, 'user');
  inputEl.value = '';
  if (OFFLINE) { offlineSend(text); return; }
  try {
    const llmCfg = getLlmConfig();
    const payload = { message: text, session_id: 'default', active_page: currentPage };
    if (llmCfg) payload.llm_config = llmCfg;
    const sKey = getSearchKey();
    if (sKey) payload.search_key = sKey;
    const aKey = getAmapKey();
    if (aKey) payload.amap_key = aKey;
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    const tools = data.tools_used && data.tools_used.length ? '调用工具：' + data.tools_used.join('、') : '未调用车控工具';
    const channel = data.fast_path ? '高频快通道' : '推理通道';
    // 第 5.2 步问题 2：聊天元信息行显示大模型调用结果（调通/未尝试/401/404/超时…），
    // 诊断只含 host 和模型名，绝不含 Key。
    const llmNote = (data.llm_attempt && data.llm_attempt.summary) ? `大模型：${data.llm_attempt.summary}` : '大模型：未尝试';
    addMsg(data.text, 'assistant', `${tools} · ${data.latency_ms} ms · ${channel} · ${data.mode === 'mock' ? 'Mock 规则引擎' : '大模型'} · ${llmNote}`);
    speak(data.speak_text || data.text); // M5：播报 speak_text（第一句口语短句），不是界面全文。
    if (data.explanation) $('explain').textContent = '为什么这样选：' + data.explanation;
    if (data.options) renderPlan(data.options);
    if (data.trip_plan) {
      renderTripPlan(data.trip_plan);
      // 首页顶部横幅（第 4.9 步，新颖点置顶）：已算好的三套方案一句话说清推荐和到站剩余续航。
      const banner = $('planBanner');
      if (banner) {
        const rec = (data.trip_plan.plans || []).find((p) => p.key === data.trip_plan.recommended);
        if (rec) banner.textContent = `已为你算好三套方案：去${data.trip_plan.destination}，${rec.name}到站剩 ${rec.arrival_range_km} km——出发前算好，你只选一套就行。`;
      }
    }
    if (data.preferences) renderPrefs(data.preferences, data.focus_device);
    renderToolCards(data);
    renderListCard(data);
    refreshObservability();
    refreshMemory();
    if (data.profile_summary) $('prefLine').textContent = data.profile_summary;
    if (data.page) showPage(data.page);
    renderState(data.ui_state);
  } catch (e) {
    OFFLINE = true;
    $('offlineLine').hidden = false;
    $('health').textContent = '未连后端，已切换纯前端演示模式';
    renderState(FALLBACK);
    offlineSend(text);
  }
}

function startVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    addMsg('当前浏览器不支持语音识别，请打字输入。语音识别接口在 app.js 的 startVoice()，后端只收文字。', 'assistant');
    return;
  }
  const rec = new SR();
  rec.lang = 'zh-CN';
  rec.interimResults = false;
  const voiceBtn = document.getElementById('voiceBtn');
  if (voiceBtn) voiceBtn.classList.add('listening');
  rec.onresult = (e) => {
    const text = e.results[0][0].transcript;
    inputEl.value = text;
    send(text);
  };
  rec.onerror = () => addMsg('语音识别失败，请打字输入。', 'assistant');
  rec.onend = () => { if (voiceBtn) voiceBtn.classList.remove('listening'); };
  rec.start();
  addMsg('正在听，请说话…', 'assistant');
}

async function refresh() {
  try {
    const h = await fetch('/api/health').then((r) => r.json());
    $('health').textContent = '服务正常（' + h.version + '）';
    const s = await fetch('/api/state').then((r) => r.json());
    renderState(s.state);
    const p = await fetch('/api/profile').then((r) => r.json());
    renderPrefs(p.preferences, p.focus_device);
    if (p.profile_summary) $('prefLine').textContent = p.profile_summary;
    refreshMemory();
  } catch (e) {
    OFFLINE = true;
    $('offlineLine').hidden = false;
    $('health').textContent = '未连后端，已切换纯前端演示模式';
    renderState(FALLBACK);
    renderPrefs({}, null);
  }
}

document.getElementById('form').addEventListener('submit', (e) => { e.preventDefault(); send(inputEl.value); });
document.getElementById('voiceBtn').addEventListener('click', startVoice);
document.getElementById('obsRefreshBtn').addEventListener('click', refreshObservability);
document.getElementById('obsExportBtn').addEventListener('click', exportObservability);
// 第 5.2.16 步：记忆库面板——助手记住的事（名字、偏好、随口说的事、每轮原话）看得见。
async function refreshMemory() {
  const el = $('memoryBox'); if (!el) return;
  try {
    const d = await fetch('/api/memory').then((r) => r.json());
    const esc = (s) => (s || '').replace(/</g, '&lt;');
    let html = `<p class="line">${esc(d.summary || '')}</p>`;
    html += `<p class="line">一共记了 ${d.rounds || 0} 轮，对话存在 memory.json 里，关掉重开还在。</p>`;
    const list = d.facts_list || [];
    if (list.length) {
      html += '<table><tr><th>第几轮</th><th>你说过的话</th></tr>';
      list.forEach((f) => { html += `<tr><td>第 ${f.round} 轮</td><td>${esc(f.text)}</td></tr>`; });
      html += '</table>';
    }
    const rounds = d.rounds_detail || [];
    if (rounds.length) {
      html += '<p class="line">你问过的每个问题（全部）：</p><table><tr><th>第几轮</th><th>你问的原话</th></tr>';
      rounds.forEach((r) => { html += `<tr><td>第 ${r.round} 轮</td><td>${esc(r.input)}</td></tr>`; });
      html += '</table>';
    }
    el.innerHTML = html;
  } catch (e) {
    el.textContent = '记忆库没连上后端，先启动服务再刷新。';
  }
}
document.getElementById('memoryRefreshBtn').addEventListener('click', refreshMemory);
document.getElementById('ttsBtn').addEventListener('click', () => {
  if (!('speechSynthesis' in window)) { addMsg('当前浏览器不支持语音播报，请直接看文字回答。', 'assistant'); return; }
  ttsEnabled = !ttsEnabled;
  document.getElementById('ttsBtn').textContent = ttsEnabled ? '🔊 播报开' : '🔊 播报关';
  addMsg(ttsEnabled ? '语音播报已开启，助手回答会读出来。' : '语音播报已关闭。', 'assistant');
});
document.getElementById('auditRefresh').addEventListener('click', refreshAudit);
document.getElementById('auditExport').addEventListener('click', () => {
  if (OFFLINE) { addMsg('纯前端演示模式：未连后端，没有审计日志可导出。', 'assistant'); return; }
  window.open('/api/audit?download=1', '_blank');
});
document.querySelectorAll('.quick button').forEach((b) => b.addEventListener('click', () => send(b.dataset.msg)));
document.querySelectorAll('.scene button').forEach((b) => b.addEventListener('click', () => send(b.dataset.msg)));
document.querySelectorAll('.pagenav button').forEach((b) => b.addEventListener('click', () => showPage(b.dataset.page)));
// 底部常驻空调栏按钮：按当前状态决定发什么指令（关空调/开空调、座椅加热开关、音量±5、开关灯）
const barAcBtn = $('barAcBtn');
if (barAcBtn) barAcBtn.addEventListener('click', () => {
  const s = window._lastState;
  send(s && s.ac_on ? '关空调' : '把空调调到22度');
});
const barSeatBtn = $('barSeatBtn');
if (barSeatBtn) barSeatBtn.addEventListener('click', () => {
  const s = window._lastState;
  // 第 5.2.23 步：底部总开关按一下关全部座位（任一座位开着就全关），再按只开主驾。
  send(s && s.seat_heating_on ? '关闭全部座椅加热' : '座椅加热打开');
});
const barVolDown = $('barVolDown');
if (barVolDown) barVolDown.addEventListener('click', () => send('音量减5'));
const barVolUp = $('barVolUp');
if (barVolUp) barVolUp.addEventListener('click', () => send('音量加5'));
const barLightBtn = $('barLightBtn');
if (barLightBtn) barLightBtn.addEventListener('click', () => {
  const s = window._lastState;
  send(s && s.lights_on ? '关灯' : '开灯');
});
bindCarDiagram();
bindApiKeyBox();
addMsg('你好，我是座舱助手。试试说“我冷，但想省电”，或者点下面的快捷按钮；也可以说“打开导航页”“打开能耗页”直接切页面。', 'assistant');
refresh();
