// app.js — 方案 B 前端（原生 JS，无构建，零依赖）。
// 布局：顶栏 + 左车况 + 中间车辆 + 右侧状态 + 底 Dock，深色玻璃主题。
// 主屏车辆由 car3d.js 本地加载 CC BY ID.4 GLB；灯光随现有车控状态同步。
// 车控面板点开才展开；车况随服务端状态实时变。
// Key 只存在本机浏览器 localStorage，绝不发给服务端存盘。
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
let cur = null;            // 最近一次 /api/state 的 state
let mockData = null;       // /mock-data.json（5173 下 404 时用内置兜底）
let musicTimer = null, musicSec = 0, musicPlaying = false, musicSong = '孤勇者';
let selectedStrategy = localStorage.getItem('navStrategy') || '智能推荐';
let listening = false, speaking = false, recog = null, voiceReply = false;
// 人物画像默认（与服务端 DEFAULT_PROFILE 一致；刷新后会被 /api/state 的 profile 覆盖）
const DEFAULT_PROFILE_JS = { coldSensitive: false, heatSensitive: false, allergy: false, tripType: '通勤', music: ['孤勇者', '向云端', '小苹果', '如果爱忘了'], favoriteMusic: null, destination: '合肥南站', name: null, hobby: null, pet: null, petName: null, petColor: null, petLikes: null, petAge: null, job: null, plan: null };

const FALLBACK = {
  destinations: [
    { name: '合肥南站', distance_km: 12, minutes: 25 },
    { name: '合肥新桥机场', distance_km: 38, minutes: 55 },
    { name: '大众智能电动汽车中心', distance_km: 9, minutes: 20 },
    { name: '合肥大学', distance_km: 6, minutes: 15 },
    { name: '充电站', distance_km: 3, minutes: 8 },
  ],
  songs: ['孤勇者', '向云端', '小苹果', '如果爱忘了'],
  plans: {
    comfort: { label: '舒适', remaining_km: 218, power_kw: 1.2, air: '空调 22 度，内循环' },
    eco: { label: '省电', remaining_km: 253, power_kw: 0.28, air: '座椅加热加方向盘加热，空调低风' },
    health: { label: '健康', remaining_km: 251, power_kw: 0.6, air: '空气净化开，外循环新风，PM2.5 降到 40' },
  },
};
fetch('/mock-data.json').then((r) => r.json()).then((m) => { mockData = m; renderMusicList(); }).catch(() => { renderMusicList(); });

// ---------- 小工具 ----------
function toast(text, ms = 4000) {
  const el = $('#cmdError'); el.textContent = text; el.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => { el.hidden = true; }, ms);
}
function fmtTime(s) { return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }
// 顶栏时间强制北京时间（Asia/Shanghai），不管电脑时区是什么；每 1 秒刷一次，一直在走
const bjTimeFmt = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
function tickClock() {
  const t = bjTimeFmt.format(new Date());
  const c = $('#clock'); if (c) c.textContent = t;
  const hc = $('#heroClock'); if (hc) hc.textContent = t;
}

// ---------- 屏幕切换（.screen-view.is-active 才显示） ----------
const SCREENS = ['main', 'nav', 'chat', 'settings', 'music', 'multi-zone', 'audit', 'ev'];
function showScreen(name) {
  SCREENS.forEach((n) => $('#view-' + n).classList.toggle('is-active', n === name));
  $$('.dock [data-screen]').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.screen === name));
  if (typeof window.cockpitSetCar3dActive === 'function') window.cockpitSetCar3dActive(name === 'main');
  if (name === 'chat') updateKeyBanner();
  if (name === 'settings') loadSettingsIntoForm();
  if (name === 'audit') loadAudit();
  if (name === 'music') renderMusicList();
  if (location.hash !== '#' + name) history.replaceState(null, '', '#' + name);
}
function showSettingsTab(tab) {
  $$('#settingsTabs .tab-btn').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === tab));
  $$('#view-settings .tab-page').forEach((p) => p.classList.toggle('is-active', p.id === 'tab-' + tab));
  if (tab === 'memory') loadMemoryTab();
}
$$('#settingsTabs .tab-btn').forEach((b) => { b.onclick = () => showSettingsTab(b.dataset.tab); });
// API Key 提醒条：没填 Key 就在聊天页顶部显眼提醒，填了就自动消失
function updateKeyBanner() {
  const hasKey = !!settings().llmKey;
  const bar = $('#keyBanner');
  if (bar) bar.hidden = hasKey;
}
$('#keyBannerGo').onclick = () => { showScreen('settings'); showSettingsTab('api'); };
$('#chatToMain').onclick = () => showScreen('main');
$('#auditToMain').onclick = () => showScreen('main');
$('#goAudit').onclick = () => showScreen('audit');
$('#dockCar').onclick = () => showScreen('main');
$('#dockNav').onclick = () => showScreen('nav');
$('#navToMain').onclick = () => showScreen('main');
$('#dockChat').onclick = () => showScreen('chat');
$('#dockZone').onclick = () => showScreen('multi-zone');
$('#dockSettings2').onclick = () => showScreen('settings');
$('#musicCapsule').onclick = () => showScreen('music');
$('#dockEv').onclick = () => showScreen('ev');
$('#evToMain').onclick = () => showScreen('main');

// ---------- 白昼 / 黑夜切换：localStorage 记住，首次跟系统 ----------
function preferredTheme() {
  try {
    const saved = localStorage.getItem('theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {}
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function applyTheme(mode, persist = true) {
  const m = mode === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = m;
  if (persist) {
    try { localStorage.setItem('theme', m); } catch {}
  }
  const b = $('#themeToggle'); if (b) b.textContent = m === 'dark' ? '浅色' : '深色';
  const hb = $('#heroThemeBtn'); if (hb) hb.textContent = m === 'dark' ? '浅色模式' : '深色模式';
}
applyTheme(preferredTheme(), false);
if (window.matchMedia) {
  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
  if (systemTheme.addEventListener) {
    systemTheme.addEventListener('change', (event) => {
      try { if (localStorage.getItem('theme')) return; } catch {}
      applyTheme(event.matches ? 'dark' : 'light', false);
    });
  }
}
$('#themeToggle').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');

// ---------- 智能宠物小机器人（原创形象）：空闲 / 聆听 / 思考 / 说话 ----------
const PET_MINI_SVG = '<span class="pet-mini"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="7" width="16" height="12" rx="4"/><line x1="12" y1="3" x2="12" y2="7"/><circle cx="9.5" cy="12.5" r="1" fill="currentColor" stroke="none"/><circle cx="14.5" cy="12.5" r="1" fill="currentColor" stroke="none"/></svg></span>';
function setPetState(state) {
  ['#chatPet', '#heroPet'].forEach((sel) => { const p = $(sel); if (p) p.dataset.state = state; });
  clearTimeout(setPetState._t);
  if (state === 'speaking') setPetState._t = setTimeout(() => { ['#chatPet', '#heroPet'].forEach((sel) => { const p = $(sel); if (p && p.dataset.state === 'speaking') p.dataset.state = 'idle'; }); }, 6000);
}
// 点宠物 / 打招呼：挥手 1.2 秒（CSS petWaveHello 真跑起来）
function wavePet() {
  ['#chatPet', '#heroPet'].forEach((sel) => { const p = $(sel); if (!p) return; p.classList.remove('waving'); void p.offsetWidth; p.classList.add('waving'); setTimeout(() => p.classList.remove('waving'), 1300); });
}
function petHello() {
  wavePet();
  setPetState('speaking');
  toast('你好，我是你的座舱小助手，随时听你说话。试试：去合肥南站帮我规划一下。');
  setTimeout(() => setPetState('idle'), 2500);
}
$('#chatPet').onclick = petHello;
$('#heroPet').onclick = petHello;
// 快捷指令卡片：点一下直接发
$$('#quickChips [data-quick]').forEach((b) => { b.onclick = () => send(b.dataset.quick); });
// 技能卡片：点一下直接发（闪购达人：点一下打开闪购）
$$('.skill-card[data-quick]').forEach((b) => { b.onclick = () => send(b.dataset.quick); });
// 三电面板：模式切换 / 选方案 / 实车工况 / 正极体系 / 预热 / 体检 / 四大护电池场景
$$('#view-ev .ev-modes button').forEach((b) => { b.onclick = () => send('切换到' + b.dataset.mode + '模式'); });
$$('#view-ev .ev-plans button').forEach((b) => { b.onclick = () => send('选' + b.dataset.pick + '的'); });
$('#evChargeBtn').onclick = () => send(cur && cur.ev && cur.ev.battery.charging ? '停止充电' : '开始充电');
$$('#evLabBar [data-env]').forEach((b) => {
  b.onclick = () => {
    const map = { normal: '恢复常温工况', winter: '模拟寒冬工况', summer: '模拟盛夏暴晒工况' };
    send(map[b.dataset.env] || '恢复常温工况');
    toast('已切换实车温区工况，电化学内阻、真实续航与防析锂边界已实时重算。');
  };
});
$$('#evLabBar [data-chem]').forEach((b) => {
  b.onclick = () => {
    send(b.dataset.chem === 'LFP' ? '切换到磷酸铁锂' : '切换到三元锂');
    toast('已切换正极材料电化学模型，OCV 平台曲线、内阻活化能与推荐充电上限已更新。');
  };
});
const preBtn = $('#evPreheatBtn');
if (preBtn) preBtn.onclick = () => {
  const on = cur && cur.ev && cur.ev.battery && cur.ev.battery.preconditioning;
  send(on ? '关闭电池预热' : '开启电池预热');
  toast(on ? '已关闭电池快充预热。' : '已开启电池快充预热，电芯正拉向 25–30°C 黄金温窗。');
};
const diagBtn = $('#evDiagBtn');
if (diagBtn) diagBtn.onclick = async () => {
  await send('帮我体检一下电池健不健康，压差和温度正常吗？');
  toast('已完成 BMS 电化学四维体检，详情见体检卡或聊天记录。');
};
$$('#evSceneBar [data-scene]').forEach((b) => {
  b.onclick = () => {
    send('开启' + b.dataset.scene + '模式');
    toast('已切换至「' + b.dataset.scene + '」协同策略，座舱温控与三电参数已联动。');
  };
});
// 用户自主电池决策舱（直接调用 /api/ev_control，毫秒级实时联动并显示人话反馈）
async function evDirectControl(payload) {
  try {
    const r = await fetch('/api/ev_control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const j = await r.json();
    if (j.ok && j.state) {
      cur = j.state;
      renderEv(j.state);
      const fb = $('#evControlFeedback');
      if (fb && j.feedback) fb.textContent = '💡 ' + j.feedback;
      if (j.feedback) toast(j.feedback, 4500);
      refreshState();
    }
  } catch { toast('控制请求未连上，请确认服务已启动。'); }
}
$$('#evDemandRow [data-demand]').forEach((b) => {
  b.onclick = () => evDirectControl({ demand: b.dataset.demand });
});
const evLimitRange = $('#evLimitRange');
if (evLimitRange) {
  evLimitRange.oninput = () => { const v = $('#evLimitVal'); if (v) v.textContent = evLimitRange.value + '%'; };
  evLimitRange.onchange = () => evDirectControl({ chargeLimit: Number(evLimitRange.value) });
}
$$('#evRegenBar [data-regen-set]').forEach((b) => {
  b.onclick = () => evDirectControl({ regenLevel: Number(b.dataset.regenSet) });
});
$$('#evThermalBar [data-thermal-mode]').forEach((b) => {
  b.onclick = () => evDirectControl({ thermalStrategy: b.dataset.thermalMode });
});
const evV2lBtn = $('#evV2lBtn');
if (evV2lBtn) {
  evV2lBtn.onclick = () => evDirectControl({ v2lEmergency: !(cur && cur.ev && cur.ev.v2lEmergency) });
}
$$('#evCcStages [data-stage]').forEach((b) => {
  b.onclick = () => evDirectControl({ crossClimateStage: b.dataset.stage });
});
let lastChat = null;   // 最近一次对话：执行中心“当前任务 / 执行轨迹”用
let lastTokenTotal = 0;

// ---------- 设置（大模型 / 高德 / 搜索） ----------
function settings() {
  return {
    llmBaseUrl: localStorage.getItem('llmBaseUrl') || '',
    llmKey: localStorage.getItem('llmKey') || '',
    llmModel: localStorage.getItem('llmModel') || '',
    tavilyKey: localStorage.getItem('tavilyKey') || '',
    amapWebKey: localStorage.getItem('amapKey') || '',
  };
}
function maskKey(k) { if (!k || k.length <= 7) return k ? '••••••' : ''; return k.slice(0, 3) + '••••' + k.slice(-4); }
function normalizeBaseUrl(u) {
  let s = String(u || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  s = s.replace(/\/+$/, '');
  if (/\/v1$/.test(s) || /\/compatible-mode\/v1$/.test(s)) return s;
  if (/\/openai$/.test(s)) return s; // Gemini：.../v1beta/openai/，不能再补 /v1
  return s + '/v1';
}
const PRESETS = {
  deepseek: { base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  'dashscope': { base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3.8-flash' },
  openai: { base: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  gemini: { base: 'https://generativelanguage.googleapis.com/v1beta/openai/', model: 'gemini-2.0-flash' },
  relay: { base: '', model: '' },
  custom: { base: '', model: '' },
};
function loadSettingsIntoForm() {
  const s = settings();
  $('#llmBase').value = s.llmBaseUrl || '';
  $('#llmModel').value = s.llmModel || '';
  $('#llmKey').value = maskKey(s.llmKey);
  $('#llmKey').dataset.masked = s.llmKey ? '1' : '';
  $('#tavilyKey').value = maskKey(s.tavilyKey);
  $('#tavilyKey').dataset.masked = s.tavilyKey ? '1' : '';
  $('#amapKey').value = maskKey(s.amapWebKey);
  $('#amapKey').dataset.masked = s.amapWebKey ? '1' : '';
  $('#mapSource').textContent = s.amapWebKey ? '高德实时' : '地图示意';
  loadVoiceSettingsIntoForm();
  $$('#presetRow [data-preset]').forEach((b) => {
    const p = PRESETS[b.dataset.preset];
    b.classList.toggle('is-active', !!p.base && normalizeBaseUrl(s.llmBaseUrl) === normalizeBaseUrl(p.base));
  });
}
function keyFieldValue(input, key) {
  const v = input.value;
  if (input.dataset.masked === '1' && v.includes('•')) return localStorage.getItem(key) || '';
  return v.trim();
}
// 三个 API 各自独立一块：自己的保存、自己的“测试连通”、自己的状态显示，不混在一起。
// （v0.2.4：原来只有一个共用的“保存设置”，高德/Tavily 没有测试按钮和状态，Key 填没填、通没通都看不出来。）
$('#saveLlmSettings').onclick = () => {
  localStorage.setItem('llmBaseUrl', normalizeBaseUrl($('#llmBase').value));
  localStorage.setItem('llmKey', keyFieldValue($('#llmKey'), 'llmKey'));
  localStorage.setItem('llmModel', $('#llmModel').value.trim());
  toast('大模型设置已保存到本机浏览器。');
  loadSettingsIntoForm();
  updateKeyBanner();
};
$('#saveAmapSettings').onclick = () => {
  localStorage.setItem('amapKey', keyFieldValue($('#amapKey'), 'amapKey'));
  toast('高德设置已保存到本机浏览器。');
  loadSettingsIntoForm();
};
$('#saveTavilySettings').onclick = () => {
  localStorage.setItem('tavilyKey', keyFieldValue($('#tavilyKey'), 'tavilyKey'));
  toast('搜索设置已保存到本机浏览器。');
  loadSettingsIntoForm();
};
$$('#presetRow [data-preset]').forEach((b) => {
  b.onclick = () => {
    const p = PRESETS[b.dataset.preset];
    if (p.base) $('#llmBase').value = p.base;
    if (p.model) $('#llmModel').value = p.model;
    if (b.dataset.preset === 'relay') toast('中转站预设：请自己填中转站地址（Base URL）和模型名，Key 填中转站给你的 Key。');
    $$('#presetRow [data-preset]').forEach((x) => x.classList.toggle('is-active', x === b));
  };
});
$('#testLlm').onclick = async () => {
  $('#testResult').textContent = '正在测试…';
  try {
    const r = await fetch('/api/llm_test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: settings() }) });
    const j = await r.json();
    $('#testResult').textContent = j.ok ? `调通了：${j.diagnosis.host} ${j.diagnosis.model} ${j.diagnosis.status}` : '没调通（没填 Key 或网络不通），先用内置方式回答。';
  } catch { $('#testResult').textContent = '测试失败，先用内置方式回答。'; }
};
$('#testAmap').onclick = async () => {
  $('#amapTestResult').textContent = '正在测试…';
  try {
    const destination = $('#amapTestDestination').value.trim() || '北京';
    const r = await fetch('/api/amap_test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: settings(), destination }) });
    const j = await r.json();
    if (j.ok) { const last = (j.steps || []).slice(-1)[0]; $('#amapTestResult').textContent = `调通了：${last ? last.detail : ''}`; }
    else { const bad = (j.steps || []).find((s) => !s.ok); $('#amapTestResult').textContent = bad ? `没调通：${bad.step}失败——${bad.detail}` : '没调通，先用内置地点/路线。'; }
  } catch { $('#amapTestResult').textContent = '测试失败，先用内置地点/路线。'; }
};
$('#testTavily').onclick = async () => {
  $('#tavilyTestResult').textContent = '正在测试…';
  try {
    const r = await fetch('/api/tavily_test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: settings(), query: '合肥天气' }) });
    const j = await r.json();
    if (j.ok) $('#tavilyTestResult').textContent = `调通了：${j.sample ? (j.sample.title || j.sample.url || '').slice(0, 30) : ''}`;
    else { const bad = (j.steps || []).find((s) => !s.ok); $('#tavilyTestResult').textContent = bad ? `没调通：${bad.step}失败——${bad.detail}` : '没调通，先搜公开资料。'; }
  } catch { $('#tavilyTestResult').textContent = '测试失败，先搜公开资料。'; }
};

// ---------- v0.2.6 M5：语音设置（输入开关 / 播报开关 / 语速 / 音量 / 测试） ----------
// 开关与滑杆只存本机 localStorage，不进服务端、不进 zip；默认输入开、播报开。
function voiceInputOn() { return localStorage.getItem('voiceInput') !== '0'; }
function voiceSpeakOn() { return localStorage.getItem('voiceSpeak') !== '0'; }
function voiceRate() { const v = parseFloat(localStorage.getItem('voiceRate') || '1'); return Number.isFinite(v) ? Math.min(1.5, Math.max(0.5, v)) : 1; }
function voiceVolume() { const v = parseFloat(localStorage.getItem('voiceVolume') || '1'); return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1; }
// 播报文本用口语短句：与服务端 speakText 同一套算法（第一句、标点改空格、最多 60 字），
// 前后端各一份，测试两边都验（服务端单测 + 客户端静态检查）。
function speakTextForTts(t) {
  const s = String(t || '').trim();
  if (!s) return '';
  const firstLine = s.split('\n')[0].trim();
  const firstSentence = firstLine.split(/[。！？；]/)[0];
  const spaced = firstSentence.replace(/[,，、：]/g, ' ');
  const clean = spaced.replace(/[^\p{L}\p{N}%°℃·\-:： ]/gu, '').replace(/\s+/g, ' ').trim();
  return clean.slice(0, 60);
}
function speakReply(text) {
  if (!voiceSpeakOn()) return false;
  if (!('speechSynthesis' in window)) return false;
  const short = speakTextForTts(text);
  if (!short) return false;
  try {
    speechSynthesis.cancel();
    if (userWantsListening && recog) {
      pausedForTts = true;
      try { recog.stop(); } catch {}
    }
    const u = new SpeechSynthesisUtterance(short);
    u.lang = 'zh-CN'; u.rate = voiceRate(); u.volume = voiceVolume();
    const v = localStorage.getItem('ttsVoice');
    if (v === 'female') u.pitch = 1.2;
    if (v === 'male') u.pitch = 0.8;
    speaking = true; setPetState('speaking');
    let settled = false;
    const finishSpeak = () => {
      if (settled) return;
      settled = true;
      clearTimeout(finishWatchdog);
      speaking = false;
      if (userWantsListening) {
        pausedForTts = false;
        setPetState('listening');
        scheduleRecogRestart(180);
      } else {
        setPetState('idle');
      }
    };
    const finishWatchdog = setTimeout(finishSpeak, Math.max(4500, short.length * 320));
    u.onend = finishSpeak;
    u.onerror = finishSpeak;
    speechSynthesis.speak(u);
    return true;
  } catch {
    speaking = false;
    if (userWantsListening) { pausedForTts = false; scheduleRecogRestart(200); }
    return false;
  }
}
function updateVoiceSupportStatus() {
  const el = $('#voiceSupportStatus'); if (!el) return;
  const sr = !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  const tts = 'speechSynthesis' in window;
  el.textContent = `语音识别：${sr ? '支持（Chrome / Edge，点麦克风说话）' : '不支持（这个浏览器没有语音识别，改用打字）'}；语音播报：${tts ? '支持' : '不支持'}；实时语音（连续对话）：未接通，需要百炼 Key。`;
}
function loadVoiceSettingsIntoForm() {
  const set = (id, v) => { const el = $(id); if (el) el.checked = v; };
  set('#voiceInputEnabled', voiceInputOn());
  set('#voiceSpeakEnabled', voiceSpeakOn());
  const rate = $('#voiceRate'); if (rate) { rate.value = String(voiceRate()); const rv = $('#voiceRateVal'); if (rv) rv.textContent = voiceRate().toFixed(1); }
  const vol = $('#voiceVolume'); if (vol) { vol.value = String(voiceVolume()); const vv = $('#voiceVolumeVal'); if (vv) vv.textContent = voiceVolume().toFixed(1); }
  const tc = $('#ttsCheck'); if (tc) tc.checked = voiceSpeakOn();
  refreshMicDevices(false);
  updateVoiceSupportStatus();
}
$('#voiceInputEnabled').onchange = (e) => { localStorage.setItem('voiceInput', e.target.checked ? '1' : '0'); toast(e.target.checked ? '语音输入已打开。' : '语音输入已关闭，改用打字。'); };
$('#voiceSpeakEnabled').onchange = (e) => {
  localStorage.setItem('voiceSpeak', e.target.checked ? '1' : '0');
  const tc = $('#ttsCheck'); if (tc) tc.checked = e.target.checked;
  if (!e.target.checked) stopSpeaking();
  toast(e.target.checked ? '语音播报已打开。' : '语音播报已关闭。');
};
$('#voiceRate').oninput = (e) => { localStorage.setItem('voiceRate', e.target.value); const rv = $('#voiceRateVal'); if (rv) rv.textContent = Number(e.target.value).toFixed(1); };
$('#voiceVolume').oninput = (e) => { localStorage.setItem('voiceVolume', e.target.value); const vv = $('#voiceVolumeVal'); if (vv) vv.textContent = Number(e.target.value).toFixed(1); };
$('#voiceTestBtn').onclick = () => {
  const st = $('#voiceTestStatus');
  const sr = !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  if (!('speechSynthesis' in window)) { if (st) st.textContent = '这个浏览器不支持语音播报。'; return; }
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance('你好，我是座舱助手');
    u.lang = 'zh-CN'; u.rate = voiceRate(); u.volume = voiceVolume();
    speaking = true; setPetState('speaking');
    u.onend = () => { speaking = false; setPetState('idle'); if (st) st.textContent = `播报正常（语速 ${voiceRate().toFixed(1)}，音量 ${voiceVolume().toFixed(1)}）；语音识别：${sr ? '支持' : '不支持'}。`; };
    u.onerror = () => { speaking = false; setPetState('idle'); if (st) st.textContent = '播报失败：浏览器没读出来，再点一次试试。'; };
    speechSynthesis.speak(u);
    if (st) st.textContent = '正在读“你好，我是座舱助手”…';
  } catch { if (st) st.textContent = '播报启动失败。'; }
};
// 聊天页的“语音播报”勾选框与设置页的播报开关是同一个开关，两边同步。
const ttsCheckEl = $('#ttsCheck');
if (ttsCheckEl) ttsCheckEl.onchange = (e) => { localStorage.setItem('voiceSpeak', e.target.checked ? '1' : '0'); const vs = $('#voiceSpeakEnabled'); if (vs) vs.checked = e.target.checked; if (!e.target.checked) stopSpeaking(); };
$('#fetchModels').onclick = async () => {
  try {
    const r = await fetch('/api/llm_models', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: settings() }) });
    const j = await r.json();
    if (j.ok && j.defaultModel) { $('#llmModel').value = j.defaultModel; $('#testResult').textContent = `取到默认模型：${j.defaultModel}（共 ${j.models.length} 个）`; }
    else $('#testResult').textContent = `取不到模型列表：${j.reason || '没填 Key'}，先用默认模型。`;
  } catch { $('#testResult').textContent = '取模型失败（服务没起来？）。'; }
};

// ---------- 个性化 / 技能 / 记忆 ----------
function selectPersona(name) {
  localStorage.setItem('persona', name);
  $('#personaSel').value = name;
  $$('.persona-card').forEach((c) => c.classList.toggle('is-selected', c.dataset.persona === name));
}
$$('.persona-card').forEach((c) => { c.onclick = () => selectPersona(c.dataset.persona); });
$('#personaSel').onchange = (e) => selectPersona(e.target.value);
selectPersona(localStorage.getItem('persona') || '聊愈师');
$$('#voiceGrid .voice-card').forEach((c) => {
  c.onclick = () => { $$('#voiceGrid .voice-card').forEach((x) => x.classList.remove('is-selected')); c.classList.add('is-selected'); localStorage.setItem('ttsVoice', c.dataset.voice); };
});
$$('#wakeGrid .wake-btn').forEach((c) => {
  c.onclick = () => { $$('#wakeGrid .wake-btn').forEach((x) => x.classList.remove('is-selected')); c.classList.add('is-selected'); localStorage.setItem('wakeZone', c.dataset.zone); };
});
function loadCustomSkills() {
  let list = [];
  try { list = JSON.parse(localStorage.getItem('customSkills') || '[]'); } catch {}
  $('#customSkills').innerHTML = list.map((s, i) => `<div class="custom-skill"><span><strong>${s.name}</strong> · 触发语“${s.trigger}”</span><button data-del="${i}">删除</button></div>`).join('');
  $$('#customSkills [data-del]').forEach((b) => {
    b.onclick = () => { list.splice(Number(b.dataset.del), 1); localStorage.setItem('customSkills', JSON.stringify(list)); loadCustomSkills(); };
  });
}
$('#skillAdd').onclick = () => {
  const name = $('#skillName').value.trim(), trigger = $('#skillTrigger').value.trim();
  if (!name || !trigger) { toast('技能名和触发语都要填。'); return; }
  let list = [];
  try { list = JSON.parse(localStorage.getItem('customSkills') || '[]'); } catch {}
  list.push({ name, trigger });
  localStorage.setItem('customSkills', JSON.stringify(list));
  $('#skillName').value = ''; $('#skillTrigger').value = '';
  loadCustomSkills(); toast(`技能「${name}」已创建，说“${trigger}”就能触发。`);
};
const MEM_CATS = { '全部': null, '画像': 'persona', '目的地': 'destination', '温度': 'temperature', '音乐': 'music', '习惯': 'habit', '行程': 'episode' };
let memCatFilter = '全部';
async function loadMemoryFacts() {
  try {
    const r = await fetch('/api/memory'); const j = await r.json();
    const box = $('#memFacts'); if (!box) return;
    const facts = j.facts || {};
    const cats = Object.keys(MEM_CATS).filter((c) => c !== '全部');
    box.innerHTML = `<div class="mem-filter">${['全部', ...cats].map((c) => `<button data-cat="${c}" class="${c === memCatFilter ? 'is-active' : ''}">${c}</button>`).join('')}</div>`
      + `<p class="memory-line">短期 ${j.turns || 0} 轮（上限 50，满了先摘要归档再腾位置） · 事实 ${j.factCount || 0} 条 · 情景 ${j.episodes ? j.episodes.length : 0} 条 · 已归档 ${j.archivedTurns || 0} 轮</p>`
      + cats.filter((c) => memCatFilter === '全部' || memCatFilter === c).map((c) => {
          const items = facts[MEM_CATS[c]] || [];
          if (!items.length) return `<div class="mem-cat"><strong>${c}</strong><p class="hint">还没有${c}类事实。</p></div>`;
          return `<div class="mem-cat"><strong>${c}</strong>` + items.map((f) => `<div class="memory-item">${f.label}：${f.value} <span class="hint">（第 ${f.round || '?'} 轮记下）</span></div>`).join('') + `</div>`;
        }).join('')
      + ((j.episodes || []).length ? `<div class="mem-cat"><strong>情景</strong>` + j.episodes.slice(0, 5).map((e) => `<div class="memory-item">${e.summary} <span class="hint">（第 ${e.round || '?'} 轮）</span></div>`).join('') + `</div>` : '')
      + ((j.archive || []).length ? `<div class="mem-cat"><strong>归档摘要</strong>` + j.archive.slice(-3).map((a) => `<div class="memory-item">${a.summary}</div>`).join('') + `</div>` : '');
    $$('#memFacts .mem-filter button').forEach((b) => { b.onclick = () => { memCatFilter = b.dataset.cat; loadMemoryFacts(); }; });
  } catch { const box = $('#memFacts'); if (box) box.innerHTML = '<p class="hint">记忆接口读不到（服务没起来？）。</p>'; }
}
async function loadMemoryTab() {
  loadMemoryFacts();
  try {
    const rs = await fetch('/api/state'); const js = await rs.json();
    if (js.profile) renderProfile(js.profile);
  } catch {}
  try {
    const r = await fetch('/api/audit'); const j = await r.json();
    const rows = (j.audit || []).slice(-8).reverse();
    $('#memoryList').innerHTML = rows.length
      ? rows.map((a) => `<div class="memory-item"><strong>“${a.input}”</strong><br>工具：${(a.actions || []).map((x) => x.tool).join('、') || '无'} · token ${a.input_tokens} · 大模型 ${a.llm_calls} 次</div>`).join('')
      : '<p class="hint">还没有对话记录，先去聊天里说一句话。</p>';
  } catch { $('#memoryList').innerHTML = '<p class="hint">审计接口读不到（服务没起来？）。</p>'; }
}
loadCustomSkills();

// ---------- 聊天 ----------
function say(who, text) {
  const log = $('#chatLog');
  const div = document.createElement('div');
  div.className = 'msg ' + (who === '你' ? 'user' : 'bot');
  div.innerHTML = who === '助手' ? PET_MINI_SVG + '<span class="who">助手</span>' : `<span class="who">${who}</span>`;
  div.appendChild(document.createTextNode(text));
  log.appendChild(div); log.scrollTop = log.scrollHeight;
  return div;
}
const TOOL_LABELS = {
  vehicle_temperature_control: '调温度', vehicle_climate_control: '空调', vehicle_window_control: '车窗',
  vehicle_closure_control: '车门', vehicle_light_control: '车灯', vehicle_comfort_control: '座椅/方向盘',
  vehicle_charging_control: '充电', navigation_start: '导航', navigation_route_query: '查路线',
  navigation_add_waypoint: '加途经点', music_play: '放音乐', music_pause: '暂停音乐', music_volume_control: '调音量',
  music_next: '下一首', music_previous: '上一首', energy_plan: '四维方案', energy_plan_apply: '选方案',
  air_purify_control: '空气净化', air_status: '查空气', weather: '天气', phone_call: '打电话',
  food_search: '找吃的', movie_search: '找电影', seat_select: '选座',
  ev_battery_diagnosis: '电化学体检', ev_thermal_precondition: '电池预热', ev_charge_strategy: '充电策略',
  ev_scene_mode: '护电池场景', ev_status: '三电状态', ev_charge_control: '充电', ev_drive_mode: '驾驶模式',
  flashbuy: '闪购',
  navigate: '导航', web_search: '实时搜索', get_weather: '天气',
};
function toolLabel(t) { const n = typeof t === 'string' ? t : (t && t.name) || ''; return TOOL_LABELS[n] || '已办'; }
function showToolStrip(tools, failures) {
  const strip = $('#toolStrip');
  if (!tools.length && !failures.length) { strip.hidden = true; strip.innerHTML = ''; return; }
  strip.hidden = false;
  strip.innerHTML = tools.map((t) => `<span class="tool-chip ok">✓ ${toolLabel(t)}</span>`).join('')
    + failures.map((f) => `<span class="tool-chip fail">✗ ${toolLabel(f.tool)} ${f.reason || ''}</span>`).join('');
}
function parsePlans(text) {
  const out = [];
  for (const label of ['舒适', '省电', '健康', '护电池']) {
    const m = text.match(new RegExp(label + '：剩\\s*(\\d+)\\s*公里，功率\\s*([\\d.]+)\\s*kW，([^。\\n]+)'));
    if (m) out.push({ label, km: Number(m[1]), kw: m[2], air: m[3].trim() });
  }
  return out;
}
function renderPlanCards(plans, note) {
  const box = $('#planCards');
  if (!plans.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = plans.map((p) => `<button class="plan-card" data-pick="${p.label}">
    <strong>${p.label}方案</strong><span class="km">剩 ${p.km} 公里</span>
    <small>功率 ${p.kw} kW<br>${p.air}</small></button>`).join('')
    + (note ? `<div class="plan-note">✓ ${note}</div>` : '');
  $$('#planCards .plan-card').forEach((b) => { b.onclick = () => send('选' + b.dataset.pick + '的'); });
}
async function send(text) {
  if (!text.trim()) return;
  // 自定义技能触发提示
  try {
    const list = JSON.parse(localStorage.getItem('customSkills') || '[]');
    const hit = list.find((s) => text.includes(s.trigger));
    if (hit) toast(`自定义技能「${hit.name}」已触发，按你的步骤办。`);
  } catch {}
  say('你', text);
  lastChat = { input: text };
  setPetState('thinking');
  const longTask = /规划|导航|搜索|新闻|新歌|热点/.test(text);
  const prog = $('#voiceProgress');
  if (longTask) { prog.textContent = '正在理解意图…'; showToolStrip([], []); $('#toolStrip').hidden = false; $('#toolStrip').innerHTML = '<span class="tool-chip wait">… 执行中</span>'; }
  let j = null;
  try { j = await sendStreamOrChat(text, prog); }
  catch { say('助手', '服务没连上（先确认程序已启动）。'); prog.textContent = ''; setPetState('idle'); return; }
  const reply = j.text || '';
  if (!j.streamed) say('助手', reply);
  lastChat.reply = reply; lastChat.tools = j.tool_calls || [];
  setPetState('speaking');
  if (/你好|您好|打招呼|在吗|在么|hello|hi/i.test(text)) wavePet();
  showToolStrip((j.tool_calls || []).map((t) => t.name || t), j.tool_failures || []);
  // 三套方案只以卡片呈现，不在聊天下面重复贴一遍文字；按画像调了就写一句
  const plans = parsePlans(reply);
  const profileNote = (reply.match(/已按你的画像调整[^\n。]*/) || [])[0] || '';
  if (plans.length) renderPlanCards(plans, profileNote);
  else if (/三套方案/.test(reply)) {
    const f = FALLBACK.plans;
    renderPlanCards([f.comfort, f.eco, f.health].map((p) => ({ label: p.label, km: p.remaining_km, kw: p.power_kw, air: p.air })), profileNote);
  }
  // v0.2.4：选完方案卡片退下、切到导航屏——之前只在服务端执行，卡片还卡在聊天页
  if (j.planPicked) { renderPlanCards([], ''); showScreen('nav'); }
  if (longTask) prog.textContent = '已完成';
  // 立即把返回的新状态刷新到全屏所有仪表盘与底栏温度下标，不等轮询，杜绝旧轮询覆盖
  if (j.state) {
    stateVersion++;
    applyStateData({ state: j.state, profile: j.state.profile });
  }
  // v0.2.6 M5：播报走 speakReply（开关/语速/音量在设置页→语音里调；播报只读第一句口语短句；
  // 播报时机器人进 speaking 状态，播完回 idle；随时能被“停止播报”打断）。
  // 语音问的那句（voiceReply）同样走播报开关——开关关了就不读，不偷偷读。
  const spoke = speakReply(reply);
  voiceReply = false;
  if (!spoke) setTimeout(() => { if (!userWantsListening) setPetState('idle'); else setPetState('listening'); }, 2500);
  refreshState();
}
async function sendStreamOrChat(text, prog) {
  // 流式优先：服务端本地规则也走 SSE 分段回，首字 <1 秒；只有本地答不上来才调大模型流式
  try {
    const r = await fetch('/api/chat_stream', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: text, settings: settings() }) });
    if (!r.ok || !r.body) throw new Error('no stream');
    const reader = r.body.getReader(); const dec = new TextDecoder();
    let buf = '', full = '', done = null, gotToken = false, botDiv = null;
    while (true) {
      const { done: d, value } = await reader.read();
      if (d) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split('\n\n'); buf = parts.pop();
      for (const part of parts) {
        const m = part.match(/event:\s*(\w+)\s*\ndata:\s*([\s\S]*)/);
        if (!m) continue;
        const type = m[1]; let ev; try { ev = JSON.parse(m[2]); } catch { continue; }
        // stage 事件是内部回复路径（本地规则/大模型），不写进主界面语音区；回复路径只在审计页按轮次展示（见 loadAudit）。
        if (type === 'token' && ev.text) {
          gotToken = true;
          if (!botDiv) botDiv = say('助手', '');
          full += ev.text;
          botDiv.lastChild.textContent = full;
          const log = $('#chatLog'); log.scrollTop = log.scrollHeight;
        }
        if (type === 'done') done = ev;
      }
    }
    if (!gotToken) throw new Error('empty stream');
    return { text: full, tool_calls: (done && done.tool_calls) || [], tool_failures: (done && done.tool_failures) || [], planPicked: (done && done.planPicked) || '', state: (done && done.state) || null, streamed: true };
  } catch (e) {
    const r = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: text, settings: settings() }) });
    const jj = await r.json();
    return { text: jj.text || JSON.stringify(jj), tool_calls: jj.tool_calls || [], tool_failures: jj.tool_failures || [], planPicked: jj.planPicked || '', state: jj.state || null, streamed: false };
  }
}
window.send = send;
$('#sendBtn').onclick = () => { const v = $('#chatInput').value.trim(); if (!v) return; $('#chatInput').value = ''; send(v); };
$('#chatInput').onkeydown = (e) => { if (e.key === 'Enter') $('#sendBtn').click(); };

// ---------- 人物画像：总览面板 + 聊天头 + 记忆页，三处同源（/api/state 的 profile） ----------
// v0.2.3：画像栏要显示名字、喜好、宠物这些已记住的事实，不要只显示“— —”；
// 画像同时写进浏览器 localStorage（本机双份：服务端 memory.json + 浏览器 localStorage），
// 刷新后先显示缓存的画像，再被服务端的新画像覆盖。
function renderProfile(p) {
  if (!p) return;
  try { localStorage.setItem('profileCache', JSON.stringify(p)); } catch {}
  const petLine = p.pet ? `宠物：${p.pet}${p.petName ? `（${p.petName}）` : ''}${p.petColor ? ` ${p.petColor}` : ''}${p.petAge ? ` ${p.petAge}` : ''}` : '宠物：未说';
  const lines = [
    `名字：${p.name || '未说'}`,
    `冷热：${p.coldSensitive ? '怕冷' : p.heatSensitive ? '怕热' : '未说'}`,
    `过敏：${p.allergy ? '有过敏' : '未说'}${p.allergySource ? `（${p.allergySource}）` : ''}`,
    `出行：${p.tripType || '通勤'}`,
    `音乐：${p.favoriteMusic ? p.favoriteMusic + '（最喜欢）' : (p.music || []).slice(0, 2).join('、') + '等' + (p.music || []).length + '首'}`,
    `爱好：${p.hobby || '未说'}`,
    petLine,
    `常去：${p.destination || '合肥南站'}`,
  ];
  // v0.2.4：通用事实进画像栏（宠物偏好/喜欢的人/习惯/性格/身体特征），有才显示
  if (p.petLike) lines.push(`喜欢养：${p.petLike}`);
  if (p.peopleLike) lines.push(`喜欢的人：${p.peopleLike}`);
  if (p.habit) lines.push(`习惯：${p.habit}`);
  if (p.personality) lines.push(`性格：${p.personality}`);
  if (p.bodyTrait) lines.push(`身体特征：${p.bodyTrait}`);
  const el = $('#personaLines');
  if (el) el.innerHTML = lines.map((l) => `<div>${l}</div>`).join('');
  const note = $('#personaNote');
  if (note) note.textContent = (p.coldSensitive || p.allergy || p.favoriteMusic) ? '✓ 三套方案已按这个画像调' : '三套方案会按这个画像调';
  const cs = $('#chatPersona');
  if (cs) cs.textContent = `画像：${p.name ? p.name + ' · ' : ''}${p.coldSensitive ? '怕冷' : p.heatSensitive ? '怕热' : '—'} · ${p.allergy ? '过敏' : '—'} · ${p.hobby || p.favoriteMusic || '音乐未指定'}${p.pet ? ' · 宠物' + (p.petName || p.pet) : ''} · 常去${p.destination || '合肥南站'}`;
  const pf = $('#profileFacts');
  if (pf) {
    pf.innerHTML = lines.map((l) => `<div class="profile-fact">${l}</div>`).join('')
      + '<div class="hint">来源：你说过的话，存在本机（服务端 memory.json + 浏览器 localStorage，重启还在）。说“我叫龙王”“我喜欢打篮球”“我养了一只猫”，这里马上更新；问“我叫什么名字”会从这里答。</div>';
  }
}
$('#personaMore').onclick = (e) => { e.stopPropagation(); showScreen('settings'); showSettingsTab('memory'); };
$('#personaPanel').onclick = () => { showScreen('settings'); showSettingsTab('memory'); };

// ---------- 主屏 hero：车控弹出面板 / 白天黑夜 / 音乐快捷 ----------
$('#heroThemeBtn').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
const funcDrawer = $('#funcDrawer');
function toggleFuncDrawer(show) {
  if (!funcDrawer) return;
  funcDrawer.hidden = show === undefined ? !funcDrawer.hidden : !show;
  const df = $('#dockFunc'); if (df) df.classList.toggle('is-active', !funcDrawer.hidden);
}
$('#carCtrlToggle').onclick = () => toggleFuncDrawer();
$('#dockFunc').onclick = () => toggleFuncDrawer();
$('#funcDrawerClose').onclick = () => toggleFuncDrawer(false);
document.addEventListener('click', (e) => {
  if (!funcDrawer || funcDrawer.hidden) return;
  if (e.target.closest('#funcDrawer') || e.target.closest('#dockFunc') || e.target.closest('#carCtrlToggle')) return;
  toggleFuncDrawer(false);
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleFuncDrawer(false); });
$('#heroMusicPrev').onclick = () => $('#musicPrev').click();
$('#heroMusicNext').onclick = () => $('#musicNext').click();
$('#heroMusicPlay').onclick = () => $('#musicPlay').click();
$('#heroMusicOpen').onclick = () => showScreen('music');

// ---------- 车况刷新：车身与全屏所有温度/状态下标实时联动 ----------
let prevHasNav = false;
let stateVersion = 0;
function fmtTempShort(v) {
  const n = Math.round(Number(v ?? 25) * 2) / 2;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}
function applyStateData(j) {
  if (!j || !j.state) return;
  cur = j.state; const st = j.state;
  const acShort = fmtTempShort(st.acTemp);
  const acOneDec = Number(st.acTemp ?? 25).toFixed(1);
  window.cockpitVehicleState = st;
  if (typeof window.cockpitSetCar3dState === 'function') window.cockpitSetCar3dState(st);
  $('#speedNum').textContent = '0';

  // v0.2.1 hero 卡片：左侧车身状态 / 右侧空气·音乐·方案 + HUD 仪表温度
  const setText = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  const soc = Math.round(Number(st.batteryPct ?? (st.ev && st.ev.battery && st.ev.battery.soc) ?? 72));
  setText('#heroSoc', soc + '%');
  setText('#heroRange', Math.round(Number(st.rangeKm ?? 280)));
  setText('#heroHudTemp', acOneDec + '°C');
  setText('#heroDriveMode', (st.ev && st.ev.motor && st.ev.motor.mode) || '舒适');
  setText('#heroPmIn', Math.round(Number(st.pm25Inside ?? 68)));
  setText('#heroPmOut', Math.round(Number(st.pm25Outside ?? 68)));
  setText('#heroAirTemp', acShort + '°');
  setText('#heroCo2', Math.round(Number(st.co2 ?? 850)));
  setText('#heroPlanHint', '按当前 ' + soc + '% 电量');
  setText('#heroPlanRange', ((st.ev && st.ev.plans && st.ev.plans.eco && st.ev.plans.eco.rangeKm) || 253) + ' km');
  setText('#heroAc', st.ac ? `已开启 · ${acShort}°` : '未开启');
  setText('#heroAcTag', st.ac ? (st.acMode === 'heat' ? '制热' : '制冷') : `${acShort}°C 目标`);
  const seatNames = { driver: '主驾', passenger: '副驾', rearLeft: '后排左', rearMiddle: '后排中', rearRight: '后排右' };
  const seatOn = st.seatHeating && Object.entries(st.seatHeating).find(([, v]) => v > 0);
  setText('#heroSeat', seatOn ? `已开启 · ${seatNames[seatOn[0]] || seatOn[0]} ${seatOn[1]} 档` : '未开启');
  setText('#heroSeatTag', seatOn ? '已加热' : '5 座独立');
  const anyWinHero = st.windows && Object.values(st.windows).some(Boolean);
  setText('#heroWin', anyWinHero ? '有车窗开启' : '四门关闭');
  setText('#heroWinTag', anyWinHero ? '开启中' : '正常');
  setText('#heroLight', st.frontLights && st.rearLights ? '前后灯开启' : st.frontLights ? '前灯开启' : st.rearLights ? '后灯开启' : '前后灯关闭');
  setText('#heroLightTag', (st.frontLights || st.rearLights) ? '已开启' : '已关闭');
  setText('#heroAir', st.purifier ? '净化开启' : '未开启');
  setText('#heroAirTag', st.recirculation === 'fresh' ? '外循环' : '内循环');
  setText('#heroSteer', st.steeringWheelHeater ? '已开启' : '未开启');
  setText('#heroSteerTag', st.steeringWheelHeater ? '已加热' : '关闭');
  const badgeSeat = $('#badgeSeat');
  if (badgeSeat) { badgeSeat.hidden = !seatOn; if (seatOn) badgeSeat.textContent = `座椅加热 ${seatNames[seatOn[0]] || seatOn[0]} ${seatOn[1]} 档`; }
  const song = (st.music && st.music.song) || '孤勇者';
  setText('#heroMusicTitle', song);
  setText('#heroMusicState', ((st.music && st.music.playing) ? '正在播放 · ' : '未在播放 · ') + '音量 ' + (st.music ? st.music.volume : 50));
  const cover = $('#heroMusicCover'); if (cover) cover.textContent = song.charAt(0);
  const hp = $('#heroMusicPlay'); if (hp) hp.textContent = (st.music && st.music.playing) ? '⏸' : '▶';
  $('#batteryText').textContent = (st.batteryPct ?? 72) + '%';
  $('#rangeTop').textContent = st.rangeKm ?? 280;
  $('#dockTemp').textContent = acOneDec + '°';
  const dockAcBtn = $('#dockAc'); if (dockAcBtn) dockAcBtn.classList.toggle('is-active', !!st.ac);
  $('#badgeTemp').textContent = `空调 ${acOneDec}° · ${st.acMode === 'heat' ? '制热' : '制冷'}${st.ac ? '' : '（关）'}`;
  $('#badgeAir').textContent = `PM2.5 ${st.pm25Inside ?? 68}`;
  // 抽屉同步：每个 tile 的开/关状态与状态文字（开亮关灰靠 .is-open）
  const tileOn = (cmd, on) => { const b = document.querySelector(`[data-cmd="${cmd}"]`); if (b) b.classList.toggle('is-open', !!on); };
  const tileText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  const anyWin = Object.values(st.windows || {}).some((v) => (v || 0) > 0);
  // 空调组
  tileText('stAc', st.ac ? '开' : '关'); tileOn('ac', st.ac);
  tileText('stTempDown', acShort + '°'); tileText('stTempUp', acShort + '°');
  tileText('stFanDown', (st.acFan || 3) + ' 档'); tileText('stFanUp', (st.acFan || 3) + ' 档');
  tileText('stRecirc', st.recirculation === 'fresh' ? '外循环' : st.recirculation === 'recirc' ? '内循环' : '自动'); tileOn('recirc', st.recirculation !== 'auto');
  tileText('stPurify', st.purifier ? '开' : '关'); tileOn('purify', st.purifier);
  const acNote = $('#acGroupNote');
  if (acNote) acNote.textContent = `${acShort}° · 风速 ${st.acFan || 3} 档 · ${st.recirculation === 'fresh' ? '外循环' : st.recirculation === 'recirc' ? '内循环' : '自动循环'}${st.ac ? '' : ' · 空调关'}`;
    // 灯光组
    tileText('stFrontLight', st.frontLights ? '开' : '关'); tileOn('frontLight', st.frontLights);
    tileText('stRearLight', st.rearLights ? '开' : '关'); tileOn('rearLight', st.rearLights);
    tileText('stInterior', st.interiorLight ? '开' : '关'); tileOn('interior', st.interiorLight);
    tileText('stDrl', st.drl ? '开' : '关'); tileOn('drl', st.drl);
    tileText('stFog', st.fogLights ? '开' : '关'); tileOn('fog', st.fogLights);
    // 车窗组
    const winLabel = { FL: 'stWinFL', FR: 'stWinFR', RL: 'stWinRL', RR: 'stWinRR' };
    Object.entries(st.windows || {}).forEach(([k, v]) => { tileText(winLabel[k], (v || 0) > 0 ? '开' : '关'); tileOn('window-' + k, (v || 0) > 0); });
    tileText('stSunroof', (st.sunroof || 0) > 0 ? '开' : '关'); tileOn('sunroof', (st.sunroof || 0) > 0);
    // 座椅加热分座显示（主驾/副驾/左后/中间/右后各 0-3 档）+ 方向盘加热
    const SEAT_UI = [['driver', 'stSeatDriver'], ['passenger', 'stSeatPassenger'], ['rearLeft', 'stSeatRearLeft'], ['rearMiddle', 'stSeatRearMiddle'], ['rearRight', 'stSeatRearRight']];
    SEAT_UI.forEach(([k, id]) => {
      const lv = (st.seatHeating && st.seatHeating[k]) || 0;
      const el = document.getElementById(id);
      if (el) el.textContent = lv > 0 ? lv + ' 档' : '关';
      const btn = document.querySelector(`[data-cmd="seat-${k}"]`);
      if (btn) btn.classList.toggle('is-open', lv > 0);
    });
    const COOL_UI = [['driver', 'stCoolDriver'], ['passenger', 'stCoolPassenger'], ['rearLeft', 'stCoolRearLeft'], ['rearMiddle', 'stCoolRearMiddle'], ['rearRight', 'stCoolRearRight']];
    COOL_UI.forEach(([k, id]) => {
      const lv = (st.seatCooling && st.seatCooling[k]) || 0;
      const el = document.getElementById(id);
      if (el) el.textContent = lv > 0 ? lv + ' 档' : '关';
      const btn = document.querySelector(`[data-cmd="cool-${k}"]`);
      if (btn) btn.classList.toggle('is-open', lv > 0);
    });
    const seatAny = Object.values(st.seatHeating || {}).some((v) => v > 0);
    $('#badgeSeat').hidden = !seatAny;
    if (seatAny) { const d = (st.seatHeating && st.seatHeating.driver) || 0; $('#badgeSeat').textContent = d > 0 ? `座椅加热 主驾 ${d} 档` : '座椅加热已开'; }
    const stSteer = $('#stSteering');
    if (stSteer) stSteer.textContent = st.steeringWheelHeater ? '开' : '关';
    const steerBtn = document.querySelector('[data-cmd="steering"]');
    if (steerBtn) steerBtn.classList.toggle('is-open', !!st.steeringWheelHeater);
    // 多媒体组
    tileText('stVolDown', String(st.music ? st.music.volume : 50)); tileText('stVolUp', String(st.music ? st.music.volume : 50));
    tileText('stMusicPlay', st.music && st.music.playing ? '播放中' : '已暂停'); tileOn('musicPlay', st.music && st.music.playing);
    // 车门组
    const doorLabel = { FL: 'stDoorFL', FR: 'stDoorFR', RL: 'stDoorRL', RR: 'stDoorRR' };
    Object.entries(st.doors || {}).forEach(([k, v]) => { tileText(doorLabel[k], v ? '开' : '关'); tileOn('door-' + k, v); });
    tileText('stTrunk', st.trunk ? '开' : '关'); tileOn('trunk', st.trunk);
    tileText('stFrunk', st.frunk ? '开' : '关'); tileOn('frunk', st.frunk);
    tileText('stLock', st.doorsLocked ? '已锁' : '未锁'); tileOn('lock', st.doorsLocked);
    // 驾驶组
    const mode = (st.ev && st.ev.motor && st.ev.motor.mode) || '舒适';
    tileText('stModeEco', mode === '经济' ? '当前' : ''); tileOn('mode-eco', mode === '经济');
    tileText('stModeComfort', mode === '舒适' ? '当前' : ''); tileOn('mode-comfort', mode === '舒适');
    tileText('stModeSport', mode === '运动' ? '当前' : ''); tileOn('mode-sport', mode === '运动');
    const regenLv = (st.ev && st.ev.control && st.ev.control.regenLevel) || 0;
    tileText('stRegen', regenLv + ' 档'); tileOn('regen', regenLv > 0);
    tileText('stParking', st.parking ? '已驻车' : '未驻车'); tileOn('parking', st.parking);
    // 音乐
    if (st.music) {
      musicSong = st.music.song || musicSong;
      $('#capsuleTitle').textContent = musicSong;
      $('#musicTitle').textContent = musicSong;
      $('#musicCover').textContent = musicSong.slice(0, 1);
      $('#capsulePlay').textContent = st.music.playing ? '⏸' : '▶';
      $('#musicPlay').textContent = st.music.playing ? '⏸' : '▶';
      $('#musicArtist').textContent = st.music.playing ? '正在播放 · 旋律版' : '已暂停';
      $('#musicCover').classList.toggle('playing', !!st.music.playing);
      $('#musicCapsule').classList.toggle('is-active', !!st.music.playing);
      $('#volRange').value = st.music.volume ?? 50;
      $('#volNum').textContent = st.music.volume ?? 50;
      if (window.__melody) window.__melody.setVolume(st.music.volume ?? 50);
      setMusicPlaying(!!st.music.playing, true);
    }
    // 导航 / 地图：规划（planned）和导航（navigating）都要画线
    const nav = st.navigation || {};
    const hasNav = (nav.status === 'navigating' || nav.status === 'planned') && nav.destination;
    $('#routeCard').hidden = !hasNav;
    if (hasNav && !prevHasNav) showScreen('nav');
    prevHasNav = hasNav;
    $('#navStrip').hidden = !hasNav;
    if (hasNav) {
      drawRoute(nav);
      ensureRealMap(nav);
      $('#routeDest').textContent = nav.destination;
      $('#routeDist').textContent = nav.distanceKm ?? '';
      $('#routeMin').textContent = `· 约 ${nav.minutes ?? ''} 分钟`;
      $('#routeEta').textContent = nav.eta ? `预计到达 ${nav.eta}` : '';
      $('#navStripMin').textContent = `${nav.minutes ?? ''} 分钟`;
      $('#routeStrategy').textContent = `已选策略：${nav.strategy || selectedStrategy}（${nav.route === 'amap' ? '高德实时路线' : '内置路线'}）`;
      $('#routeWay').textContent = (nav.roads && nav.roads.length) ? `途经：${nav.roads.join(' → ')}` : ((nav.waypoints && nav.waypoints.length) ? `途经：${nav.waypoints.join('、')}` : '途经：—');
    } else {
      const p = $('#routePath'); if (p) p.style.display = 'none';
      const l = $('#routeLayer'); if (l) l.innerHTML = '';
      const pin = $('#destPin'); if (pin) pin.style.display = '';
      showMockMap('未开始导航');
    }
    // 顶栏状态卡片：电量 / 续航 / 温度 / 空气
    if (st.ev) {
      $('#batteryText').textContent = `${st.ev.battery.soc}%`;
      $('#rangeTop').textContent = `${st.ev.battery.rangeKm}`;
    }
    $('#cabinTempTop').textContent = `${acShort}°C`;
    $('#airTop').textContent = `${(st.pm25Inside ?? 68) <= 40 ? '优' : '良'} · PM2.5 ${st.pm25Inside ?? 68}`;
    // 同步主驾车内视角面板（双向）
    setText('#cabinSpeed', '0');
    setText('#cabinSoc', soc + '%');
    setText('#cabinRange', Math.round(Number(st.rangeKm ?? 280)));
    setText('#cabinAcNote', `${acShort}°C · ${st.acFan || 3} 档`);
    setText('#cabStAc', st.ac ? '开' : '关');
    setText('#cabStTempD', acShort + '°');
    setText('#cabStTempU', acShort + '°');
    setText('#cabStFanD', (st.acFan || 3) + ' 档');
    setText('#cabStFanU', (st.acFan || 3) + ' 档');
    setText('#cabStPurify', st.purifier ? '开' : '关');
    const drvHeat = (st.seatHeating && st.seatHeating.driver) || 0;
    const pasHeat = (st.seatHeating && st.seatHeating.passenger) || 0;
    const drvCool = (st.seatCooling && st.seatCooling.driver) || 0;
    const pasCool = (st.seatCooling && st.seatCooling.passenger) || 0;
    setText('#cabStSeatD', drvHeat > 0 ? drvHeat + ' 档' : '关');
    setText('#cabStSeatP', pasHeat > 0 ? pasHeat + ' 档' : '关');
    setText('#cabStCoolD', drvCool > 0 ? drvCool + ' 档' : '关');
    setText('#cabStCoolP', pasCool > 0 ? pasCool + ' 档' : '关');
    setText('#cabStSteer', st.steeringWheelHeater ? '开' : '关');
    setText('#cabStInterior', st.interiorLight ? '开' : '关');
    const cabTileOn = (cmd, on) => { const el = document.querySelector(`[data-cabin-cmd="${cmd}"]`); if (el) el.classList.toggle('is-on', !!on); };
    cabTileOn('ac', st.ac);
    cabTileOn('purify', st.purifier);
    cabTileOn('seat-driver', drvHeat > 0);
    cabTileOn('seat-passenger', pasHeat > 0);
    cabTileOn('cool-driver', drvCool > 0);
    cabTileOn('cool-passenger', pasCool > 0);
    cabTileOn('steering', st.steeringWheelHeater);
    cabTileOn('interior', st.interiorLight);
    // 充电中浮标与静态车图降级热区状态同步
    const chargingNow = Boolean(st.ev && st.ev.battery && st.ev.battery.charging);
    const chgBadge = $('#carChargeBadge');
    if (chgBadge) {
      chgBadge.hidden = !chargingNow;
      if (chargingNow) {
        const kw = (st.ev && st.ev.chargePowerKw != null) ? Number(st.ev.chargePowerKw).toFixed(1) : '7.0';
        setText('#carChargeBadgeText', `充电中 · ${soc}% · ${kw} kW`);
      }
    }
    const hotStates = {
      frontLight: !!st.frontLights,
      rearLight: !!st.rearLights,
      frunk: !!st.frunk,
      trunk: !!st.trunk,
      'door-FL': !!(st.doors && st.doors.FL),
      'window-FL': !!(st.windows && (st.windows.FL || 0) > 0),
      charge: chargingNow,
    };
    $$('#carFallbackStage .car-hotspot').forEach((btn) => {
      btn.classList.toggle('is-active', !!hotStates[btn.dataset.part]);
    });
    renderEv(st);
    updateExecCenter(st);
    if (j.memoryTurns !== undefined) $('#chatRounds').textContent = `记忆 ${j.memoryTurns || 0} 轮`;
    if (j.memorySummary) {
      const ms = j.memorySummary || {};
      $('#memoryLine').textContent = `记忆 ${j.memoryTurns || 0} 轮 · 事实 ${ms.facts || 0} 条 · 归档 ${ms.archivedTurns || 0} 轮（问“我喜欢什么音乐”可召回）`;
    }
    if (j.profile) renderProfile(j.profile);
    $('#zoneState').textContent = `空调 ${acOneDec}° · 风量 ${st.acFan || 3} 档 · 车窗${anyWin ? '开' : '关'} · PM2.5 ${st.pm25Inside ?? 68}`;
}
async function refreshState() {
  const myVer = stateVersion;
  try {
    const r = await fetch('/api/state'); const j = await r.json();
    if (myVer !== stateVersion) return; // 发送指令刚写入了更新状态，忽略在途旧轮询返回
    applyStateData(j);
  } catch {}
}

// ---------- 车控按钮：只接服务端已验证能跑的命令 ----------
$$('#carControls [data-cmd]').forEach((b) => {
  b.onclick = () => {
    const cmd = b.dataset.cmd;
    if (cmd === 'frontLight') {
      send(cur && cur.frontLights ? '关闭前车灯' : '打开前车灯');
    } else if (cmd === 'rearLight') {
      send(cur && cur.rearLights ? '关闭后车灯' : '打开后车灯');
    } else if (cmd === 'trunk') {
      send(cur && cur.trunk ? '关闭后备箱' : '打开后备箱');
    } else if (cmd === 'interior') {
      send(cur && cur.interiorLight ? '关闭车内灯' : '打开车内灯');
    } else if (cmd === 'ac') {
      send(cur && cur.ac ? '关闭空调' : '打开空调');
    } else if (cmd === 'purify') {
      send(cur && cur.purifier ? '关闭空气净化' : '打开空气净化');
    } else if (cmd.startsWith('seat-')) {
      const key = cmd.slice(5);
      const label = { driver: '主驾', passenger: '副驾', rearLeft: '左后', rearMiddle: '中间', rearRight: '右后' }[key] || '主驾';
      const lv = (cur && cur.seatHeating && cur.seatHeating[key]) || 0;
      send(lv > 0 ? `关闭${label}座椅加热` : `打开${label}座椅加热`);
    } else if (cmd === 'steering') {
      send(cur && cur.steeringWheelHeater ? '关闭方向盘加热' : '打开方向盘加热');
    } else if (cmd === 'fanUp') {
      send('风量大一点');
    } else if (cmd === 'fanDown') {
      send('风量小一点');
    } else if (cmd === 'drl') {
      send(cur && cur.drl ? '关闭日行灯' : '打开日行灯');
    } else if (cmd === 'fog') {
      send(cur && cur.fogLights ? '关闭雾灯' : '打开雾灯');
    } else if (cmd === 'frunk') {
      send(cur && cur.frunk ? '关闭前备箱' : '打开前备箱');
    } else if (cmd === 'lock') {
      send(cur && cur.doorsLocked ? '解锁车门' : '锁车门');
    } else if (cmd === 'sunroof') {
      send(cur && (cur.sunroof || 0) > 0 ? '关闭天窗' : '打开天窗');
    } else if (cmd === 'recirc') {
      send(cur && cur.recirculation === 'fresh' ? '切换到内循环' : '切换到外循环');
    } else if (cmd === 'tempDown') {
      const t = Math.max(16, Math.round(((cur ? cur.acTemp : 25) - 1) * 2) / 2); send(`把空调调到${t}度`);
    } else if (cmd === 'tempUp') {
      const t = Math.min(32, Math.round(((cur ? cur.acTemp : 25) + 1) * 2) / 2); send(`把空调调到${t}度`);
    } else if (cmd.startsWith('door-')) {
      const key = cmd.slice(5);
      const label = { FL: '左前', FR: '右前', RL: '左后', RR: '右后' }[key] || '左前';
      send(cur && cur.doors && cur.doors[key] ? `关闭${label}门` : `打开${label}门`);
    } else if (cmd.startsWith('window-')) {
      const key = cmd.slice(7);
      const label = { FL: '左前', FR: '右前', RL: '左后', RR: '右后' }[key] || '左前';
      send(cur && cur.windows && (cur.windows[key] || 0) > 0 ? `关闭${label}车窗` : `打开${label}车窗`);
    } else if (cmd.startsWith('cool-')) {
      const key = cmd.slice(5);
      const label = { driver: '主驾', passenger: '副驾', rearLeft: '左后', rearMiddle: '中间', rearRight: '右后' }[key] || '主驾';
      const lv = (cur && cur.seatCooling && cur.seatCooling[key]) || 0;
      send(lv > 0 ? `关闭${label}座椅通风` : `打开${label}座椅通风`);
    } else if (cmd === 'mode-eco') {
      send('切换到经济模式');
    } else if (cmd === 'mode-comfort') {
      send('切换到舒适模式');
    } else if (cmd === 'mode-sport') {
      send('切换到运动模式');
    } else if (cmd === 'regen') {
      const lv = (cur && cur.ev && cur.ev.control && cur.ev.control.regenLevel) || 0;
      send(`能量回收${(lv + 1) % 4}档`);
    } else if (cmd === 'parking') {
      send(cur && cur.parking ? '解除驻车' : '驻车');
    } else if (cmd === 'volDown') {
      send('音量调低一点');
    } else if (cmd === 'volUp') {
      send('音量调高一点');
    } else if (cmd === 'musicPlay') {
      send(cur && cur.music && cur.music.playing ? '暂停音乐' : '播放音乐');
    } else if (cmd === 'musicPrev') {
      send('上一首');
    } else if (cmd === 'musicNext') {
      send('下一首');
    }
  };
});
// 底部 Dock
$('#tempDown').onclick = () => { const t = Math.max(16, Math.round(((cur ? cur.acTemp : 25) - 1) * 2) / 2); send(`把空调调到${t}度`); };
$('#tempUp').onclick = () => { const t = Math.min(32, Math.round(((cur ? cur.acTemp : 25) + 1) * 2) / 2); send(`把空调调到${t}度`); };
$('#dockAc').onclick = () => send(cur && cur.ac ? '关闭空调' : '打开空调');
$('#dockVolume').onclick = () => { $('#volumePop').hidden = !$('#volumePop').hidden; };
$('#volRange').oninput = (e) => { $('#volNum').textContent = e.target.value; };
$('#volApply').onclick = () => { $('#volumePop').hidden = true; send(`音量调到${$('#volRange').value}`); };
$('#routeFull').onclick = () => {
  const nav = (cur && cur.navigation) || {};
  toast(nav.destination ? `全程：${nav.destination}，${nav.distanceKm} 公里，约 ${nav.minutes} 分钟，策略 ${selectedStrategy}（${nav.route === 'amap' ? '高德实时' : '内置'}）。` : '还没开始导航。');
};
$('#mapCenter').onclick = () => toast('已回到本车位置。');
$('#mapOverview').onclick = () => toast('全览：合肥城区（合肥南站 / 合肥大学 / 大众中心）。');
$$('#strategyBar .strategy-chip').forEach((b) => {
  b.classList.toggle('active', b.dataset.strategy === selectedStrategy);
  b.onclick = () => {
    selectedStrategy = b.dataset.strategy;
    localStorage.setItem('navStrategy', selectedStrategy);
    $$('#strategyBar .strategy-chip').forEach((x) => x.classList.toggle('active', x === b));
    $('#routeStrategy').textContent = `已选策略：${selectedStrategy}`;
    send(`路线策略改成${selectedStrategy}`);
  };
});
// ---------- 画路线：服务端给的点列（起点→途经点→终点），亮色粗线 + 起终点标 + 途经点标 ----------
function drawRoute(nav) {
  const svg = $('#mapSvg'); if (!svg) return;
  let layer = $('#routeLayer');
  if (!layer) { layer = document.createElementNS('http://www.w3.org/2000/svg', 'g'); layer.id = 'routeLayer'; svg.appendChild(layer); }
  const pts = (nav && nav.points) || [];
  const path = $('#routePath');
  if (!pts.length) { if (path) path.style.display = 'none'; layer.innerHTML = ''; return; }
  const d = pts.map((p, i) => (i === 0 ? 'M' : 'L') + p[0] + ' ' + p[1]).join(' ');
  path.setAttribute('d', d); path.style.display = '';
  path.setAttribute('stroke', '#3E6AE1'); path.setAttribute('stroke-width', '7');
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  let html = '';
  pts.forEach((p, i) => {
    if (i === 0) html += `<g transform="translate(${p[0]},${p[1]})"><circle r="8" fill="#3E6AE1" stroke="#F2F2F2" stroke-width="2.5"/><text x="12" y="5" font-size="12" fill="#F2F2F2" font-weight="700">起点</text></g>`;
    else if (i === pts.length - 1) html += `<g transform="translate(${p[0]},${p[1]})"><circle r="8" fill="#E5484D" stroke="#F2F2F2" stroke-width="2.5"/><text x="12" y="5" font-size="12" fill="#F2F2F2" font-weight="700">${esc(nav.destination)}</text></g>`;
    else if ((nav.waypoints || [])[i - 1]) html += `<g transform="translate(${p[0]},${p[1]})"><circle r="5" fill="#A3A3A3" stroke="#F2F2F2" stroke-width="2"/><text x="10" y="4" font-size="12" fill="#A3A3A3">${esc((nav.waypoints || [])[i - 1])}</text></g>`;
  });
  layer.innerHTML = html;
  const puck = $('#vehiclePuck'); if (puck) puck.setAttribute('transform', `translate(${pts[0][0]},${pts[0][1]})`);
  const pin = $('#destPin'); if (pin) pin.style.display = 'none';
}
// ---------- v0.2.6 M4：地图真实底图（有高德 Key 时） ----------
// 有高德 Key 且本次路线是高德实时路线（nav.route === 'amap'，带原始经纬度 lnglat）时，
// 地图页加载高德 JS API 真实底图并画真实路线 polyline；没 Key、路线是内置路线、
// 或 JS API 没加载上/没画出来时，老实走 Mock SVG，并在角标写清原因，不编瓦片。
// 注意：JS API 的 Key 与 Web 服务 Key 类型不同——填的是 Web 服务 Key 时底图可能加载失败，
// 失败会回退到示意地图并明说，不会假装是真底图。
let amapState = { loading: null, map: null, sig: '' };
function showMockMap(reason) {
  const el = $('#amapMap'); if (el) { el.hidden = true; el.innerHTML = ''; }
  const svg = $('#mapSvg'); if (svg) svg.style.display = '';
  const src = $('#mapSource'); if (src) src.textContent = '地图示意（' + reason + '）';
  amapState.sig = '';
  if (amapState.map) { try { amapState.map.destroy(); } catch {} amapState.map = null; }
}
function loadAmapJs(key) {
  if (window.AMap) return Promise.resolve(true);
  if (amapState.loading) return amapState.loading;
  amapState.loading = new Promise((resolve) => {
    const s = document.createElement('script');
    const timer = setTimeout(() => resolve(false), 8000);
    s.src = 'https://webapi.amap.com/maps?v=2.0&key=' + encodeURIComponent(key);
    s.onload = () => { clearTimeout(timer); resolve(!!window.AMap); };
    s.onerror = () => { clearTimeout(timer); resolve(false); };
    document.head.appendChild(s);
  });
  return amapState.loading;
}
async function ensureRealMap(nav) {
  const key = localStorage.getItem('amapKey') || '';
  const lnglat = (nav && nav.lnglat) || [];
  if (!key) { showMockMap('未填高德 Key，用内置路线'); return; }
  if (!nav || nav.route !== 'amap' || lnglat.length < 2) { showMockMap('本次路线是内置路线'); return; }
  const sig = [nav.destination, nav.distanceKm, nav.minutes, nav.strategy, lnglat.length].join('|');
  if (amapState.sig === sig && amapState.map) return; // 同一条路线不重建地图（3 秒轮询不闪）
  const ok = await loadAmapJs(key);
  if (!ok || !window.AMap) { showMockMap('高德地图没加载上，检查 Key 与网络'); return; }
  try {
    const el = $('#amapMap'); if (!el) return;
    el.hidden = false;
    const svg = $('#mapSvg'); if (svg) svg.style.display = 'none';
    if (amapState.map) { try { amapState.map.destroy(); } catch {} amapState.map = null; }
    const mid = lnglat[Math.floor(lnglat.length / 2)];
    const map = new AMap.Map('amapMap', { center: mid, zoom: 13, resizeEnable: true });
    amapState.map = map; amapState.sig = sig;
    const line = new AMap.Polyline({ path: lnglat, strokeColor: '#0aa07a', strokeWeight: 6, lineJoin: 'round' });
    map.add(line);
    map.add(new AMap.Marker({ position: lnglat[0], title: '起点' }));
    map.add(new AMap.Marker({ position: lnglat[lnglat.length - 1], title: nav.destination || '目的地' }));
    map.setFitView([line]);
    const src = $('#mapSource'); if (src) src.textContent = '高德地图 · 真实底图';
    // 画完 6 秒还没出瓦片（Key 类型不对时常见：JS API 要 JS API Key，Web 服务 Key 画不出底图），
    // 老实退回示意地图并写清原因。
    setTimeout(() => {
      const el2 = $('#amapMap');
      if (el2 && !el2.hidden && amapState.sig === sig && !el2.querySelector('canvas')) showMockMap('高德底图没画出来（可能 Key 是 Web 服务 Key，不是 JS API Key）');
    }, 6000);
  } catch { showMockMap('高德地图没画出来'); }
}
// ---------- 三电面板渲染 ----------
function renderEv(st) {
  const ev = (st && st.ev) || null; if (!ev) return;
  const ec = ev.electrochem || {};
  const diag = ec.diagnosis || {};
  const pl = ec.plating || {};
  const ccCv = ec.ccCv || {};
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };

  set('evSoc', ev.battery.soc + '%');
  set('evRange', ev.battery.rangeKm + ' km');
  set('evRealRange', (ec.realRangeKm ?? ev.battery.rangeKm) + ' km');
  set('evChemTag', ec.shortChemName || (ev.battery.chemistry === 'LFP' ? '磷酸铁锂 LFP' : '三元锂 NCM'));
  set('evHealth', ev.battery.health + '%');
  set('evChargeLim', (ev.battery.chargeLimit ?? 80) + '%');
  set('evTemp', ev.battery.tempC + '°C');
  set('evOcv', (ec.ocvPackV ?? 395.7) + ' V');
  set('evVolt', (ec.terminalVoltV ?? ev.battery.voltage) + ' V');
  set('evSlope', (ec.docvDsocMvPct ?? 8.2) + ' mV/%');
  set('evRint', (ec.rIntMohm ?? 88.7) + ' mΩ');
  set('evRratio', (ec.rRatio ?? 1.0) + 'x');
  set('evCcEta', (ccCv.dcEta20To80Min ?? 19) + ' 分钟');
  set('evCvEta', (ccCv.dcEta80To100Min ?? 27) + ' 分钟');
  set('evChargeState', ev.battery.charging ? '充电中' : '未充电');
  set('evPower', ev.motor.powerKw + ' kW');
  set('evCrate', (ec.cRate ?? 0.32) + 'C');
  set('evMode', ev.motor.mode);
  set('evTorque', ev.motor.torqueNm + ' N·m');
  set('evPeak', ev.motor.peakKw + ' kW');
  set('evPolLoss', (ec.polarizationLossKw ?? 0.15) + ' kW');
  set('evCapRet', (ec.capRetentionPct ?? 100) + '%');
  set('evSceneLabel', ev.sceneMode || '日常通勤护航');
  set('evCons', ev.control.consumptionKwh100 + ' kWh/100km');
  set('evRealCons', (ec.realConsKwh100 ?? ev.control.consumptionKwh100) + ' kWh/100km');
  set('evRegen', ev.control.regenLevel + ' 档');
  set('evSafeRegen', String(pl.maxSafeRegenLevel ?? 3));
  set('evPlatingRisk', pl.riskLevel || '低');
  set('evSafeChg', (pl.maxSafeChargeKw ?? 53.2) + ' kW');
  set('evThermal', ev.control.thermalMode);
  set('evAcPower', (st.ac ? (st.acMode === 'cool' ? 1.1 : 1.4) : 0).toFixed(1) + ' kW');
  set('evLiveKw', ((ev.liveKw ?? 0)).toFixed(1) + ' kW');
  set('evAccessory', ((ev.accessoryKw ?? 0)).toFixed(2) + ' kW');
  set('evChargePower', ev.battery.charging ? ((ev.chargePowerKw ?? 7).toFixed(1) + ' kW') : '—');
  set('evChargeEta', ev.battery.charging ? ('约 ' + (ev.chargeEtaMin ?? 0) + ' 分钟') : '—');

  // 温窗进度尺与指针
  set('evCellTempHero', ev.battery.tempC + '°C');
  set('evAmbientTemp', (ev.battery.ambientTempC ?? 18) + '°C');
  const zb = $('#evTempZoneBadge');
  if (zb) {
    zb.textContent = diag.tempZone || '黄金活性温窗 (20–35°C)';
    zb.className = 'ev-zone-badge is-' + (diag.tempZoneCode || 'optimal');
  }
  const pin = $('#evTempPointer');
  if (pin) {
    const pct = Math.max(3, Math.min(97, Math.round(((Number(ev.battery.tempC) + 15) / 65) * 100)));
    pin.style.left = pct + '%';
  }
  set('evRangeGapNote', ec.gapReason || '当前处于 20–35°C 黄金温窗，表显与真实续航高度一致。');

  // BMS 四维体检卡
  if (diag.cellDeltaVMv !== undefined) {
    set('evConsistencyBadge', `压差 ΔV ${diag.cellDeltaVMv} mV · 温差 ΔT ${diag.cellDeltaT}°C（${diag.consistencyStatus}）`);
    set('evScoreBadge', `工况健康分 ${diag.operatingScore} · ${diag.wearGrade}`);
    if (diag.attribution) {
      set('evAttribution', `寿命损耗归因：高SOC日历静置 ${diag.attribution.calendarHighSocPct}% · 温度应力 ${diag.attribution.thermalStressPct}% · 循环倍率 ${diag.attribution.cycleRatePct}%（SEI 日历老化速率 ${diag.calendarAgingRate}x）`);
    }
    set('evAdviceText', diag.adviceText || '');
  }

  // 按钮高亮状态
  const bar = $('#evSocBar'); if (bar) bar.style.width = ev.battery.soc + '%';
  const btn = $('#evChargeBtn'); if (btn) btn.textContent = ev.battery.charging ? '停止充电' : '开始充电';
  const pBtn = $('#evPreheatBtn');
  if (pBtn) {
    const pre = !!(ev.battery.preconditioning || st.preconditioning);
    pBtn.textContent = pre ? '🔥 快充预热已开启' : '🔥 开启快充预热';
    pBtn.classList.toggle('is-active', pre);
  }
  $$('#evLabBar [data-env]').forEach((b) => b.classList.toggle('is-active', b.dataset.env === (ev.battery.envPreset || 'normal')));
  $$('#evLabBar [data-chem]').forEach((b) => b.classList.toggle('is-active', b.dataset.chem === (ev.battery.chemistry || 'NCM')));
  $$('#evSceneBar [data-scene]').forEach((b) => b.classList.toggle('is-active', (ev.sceneMode || '').includes(b.dataset.scene)));
  $$('#view-ev .ev-modes button').forEach((b) => b.classList.toggle('is-active', b.dataset.mode === ev.motor.mode));

  // 同步用户自主决策舱控件（滑块 / 回收档位 / 热管理策略 / 应急开关 / 跨温区路段）
  const lim = ev.battery.chargeLimit ?? 80;
  const limInput = $('#evLimitRange');
  if (limInput && document.activeElement !== limInput) limInput.value = String(lim);
  set('evLimitVal', lim + '%');
  set('evRegenSelVal', (ev.control.regenLevel ?? 2) + ' 档');
  $$('#evRegenBar [data-regen-set]').forEach((b) => b.classList.toggle('is-active', Number(b.dataset.regenSet) === Number(ev.control.regenLevel ?? 2)));
  const thStrat = ev.thermalStrategy || '自动恒温';
  set('evThermalSelVal', thStrat);
  $$('#evThermalBar [data-thermal-mode]').forEach((b) => b.classList.toggle('is-active', b.dataset.thermalMode === thStrat));
  const v2lOn = !!ev.v2lEmergency;
  set('evV2lState', v2lOn ? '已开启（100%解锁）' : '未开启');
  const v2lEl = $('#evV2lBtn');
  if (v2lEl) {
    v2lEl.textContent = v2lOn ? '✅ 应急长续航 / V2L 已就绪（点此关闭）' : '开启应急长续航 / V2L 外放电就绪';
    v2lEl.classList.toggle('is-active', v2lOn);
  }
  const demandMap = { '紧急长续航/应急用电': 'emergency_long_range', '极限保底省电': 'emergency_eco', '舒适优先': 'comfort_priority', '日常通勤护航': 'daily', '跨温区长途护航': 'cross_climate' };
  const activeDemand = demandMap[ev.sceneMode] || '';
  $$('#evDemandRow [data-demand]').forEach((b) => b.classList.toggle('is-active', b.dataset.demand === activeDemand));
  const cc = ev.crossClimate;
  if (cc && cc.stages) {
    const curStageId = ev.crossClimateStage || 'hefei';
    const stg = cc.stages.find((x) => x.id === curStageId) || cc.stages[0];
    $$('#evCcStages [data-stage]').forEach((b) => b.classList.toggle('is-active', b.dataset.stage === stg.id));
    set('evCcSilent', `电芯 ${stg.silentCellC}°C · 内阻 ${stg.silentRRatio}x · 容量保持 ${stg.silentCapPct}% · 析锂风险 ${stg.silentPlating}`);
    set('evCcManaged', `电芯 ${stg.managedCellC}°C · 内阻 ${stg.managedRRatio}x · 容量保持 ${stg.managedCapPct}% · 析锂风险 ${stg.managedPlating}${stg.fastChargeSavedMin > 0 ? ` · 快充省 ${stg.fastChargeSavedMin} 分钟` : ''}`);
    set('evCcDetail', `【${stg.city} · ${stg.action}】${stg.detail}`);
  }

  // 动态更新底部四套方案按钮里程（随当前 SOC 与温度实时变动）
  const soc = Number(ev.battery.soc ?? 72);
  const calcNom = (cons) => Math.max(0, Math.round(((soc / 100 * 52 - 12 * cons / 100) / cons) * 100));
  const capPct = (ec.capRetentionPct ?? 100) / 100;
  const rRatio = ec.rRatio ?? 1;
  const calcReal = (cons, isGuard) => {
    const effCap = isGuard && ev.battery.tempC < 16 ? Math.min(1, capPct + 0.08) : capPct;
    const rc = cons + Math.max(0, (rRatio - 1) * (isGuard ? 0.5 : 1.2));
    return Math.max(0, Math.round(((soc / 100 * 52 * effCap - 12 * rc / 100) / rc) * 100));
  };
  const showReal = Math.abs((ec.rangeGapKm ?? 0)) >= 12;
  set('evPickComfort', `舒适 ${calcNom(16.3)} km${showReal ? ` (真实 ${calcReal(16.3, false)} km)` : ''}`);
  set('evPickEco', `省电 ${calcNom(14.13)} km${showReal ? ` (真实 ${calcReal(14.13, false)} km)` : ''}`);
  set('evPickHealth', `健康 ${calcNom(14.25)} km${showReal ? ` (真实 ${calcReal(14.25, false)} km)` : ''}`);
  set('evPickGuard', `护电池 ${calcNom(13.85)} km (${showReal ? `真实 ${calcReal(13.85, true)} km · ` : ''}极低损耗)`);
}
// ---------- 执行中心：当前任务 / 执行轨迹 / 工具状态 / Token ----------
function updateExecCenter(st) {
  const task = $('#execTask'); if (!task) return;
  task.textContent = lastChat ? lastChat.input : '待命：说一句话，我来办。';
  const trace = $('#execTrace');
  if (trace) {
    const items = lastChat && lastChat.tools ? lastChat.tools.map((t) => '✓ ' + toolLabel(t)) : [];
    trace.innerHTML = items.length ? items.map((x) => `<li>${x}</li>`).join('') : '<li>还没有执行记录。</li>';
  }
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  set('toolAc', st.ac ? `空调 ${st.acTemp}°C` : '空调关');
  set('toolSeat', Object.values(st.seatHeating || {}).some((v) => v > 0) ? '座椅加热开' : '座椅加热关');
  set('toolWin', Object.values(st.windows || {}).some((v) => (v || 0) > 0) ? '车窗开' : '车窗关');
  set('toolNav', st.navigation && st.navigation.destination ? `导航 ${st.navigation.destination}` : '未导航');
  set('toolMusic', st.music && st.music.playing ? `播 ${st.music.song}` : '音乐停');
  set('execToken', `Token 已用 ${Number(lastTokenTotal || 0).toLocaleString()} / 200,000`);
}

// ---------- 音乐 ----------
function renderMusicList() {
  const songs = (mockData && mockData.songs) || FALLBACK.songs;
  $('#musicCount').textContent = `${songs.length} 首`;
  $('#musicList').innerHTML = songs.map((s) => `<button class="music-list-item" data-song="${s}">
    <span class="music-list-cover">${s.slice(0, 1)}</span>
    <span class="music-list-info"><span class="music-list-name">${s}</span><span class="music-list-meta">旋律版</span></span>
    <span class="music-list-eq" ${s === musicSong && musicPlaying ? '' : 'style="visibility:hidden"'}><span></span><span></span><span></span></span>
  </button>`).join('');
  $$('#musicList .music-list-item').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.song === musicSong);
    b.onclick = () => send('播放' + b.dataset.song);
  });
}
let melodyState = { song: null, playing: false };
function setMusicPlaying(playing, silent) {
  // 音频只在“播/停”或“换歌”真的变了时才动：3 秒一次的状态轮询不许重启动旋律
  const changed = playing !== melodyState.playing || musicSong !== melodyState.song;
  if (changed) {
    melodyState = { song: musicSong, playing };
    if (window.__melody) {
      if (playing) window.__melody.play(musicSong);
      else window.__melody.pause();
    }
  }
  if (playing === musicPlaying && musicTimer) return;
  musicPlaying = playing;
  clearInterval(musicTimer); musicTimer = null;
  if (playing) {
    musicTimer = setInterval(() => {
      musicSec = (musicSec + 1) % 180;
      $('#musicFill').style.width = (musicSec / 180 * 100) + '%';
      $('#musicThumb').style.left = (musicSec / 180 * 100) + '%';
      $('#musicCur').textContent = fmtTime(musicSec);
    }, 1000);
  }
}
$('#musicPlay').onclick = () => send(musicPlaying ? '暂停音乐' : ('播放' + musicSong));
$('#musicPrev').onclick = () => send('上一首');
$('#musicNext').onclick = () => send('下一首');
$('#capsulePlay').onclick = (e) => { e.stopPropagation(); send(musicPlaying ? '暂停音乐' : ('播放' + musicSong)); };
$('#musicBar').onclick = (e) => {
  const rect = $('#musicBar').getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  musicSec = Math.round(ratio * 180);
  $('#musicFill').style.width = (ratio * 100) + '%';
  $('#musicThumb').style.left = (ratio * 100) + '%';
  $('#musicCur').textContent = fmtTime(musicSec);
};

// ---------- 语音：真实声波检测 + 麦克风设备优选 + 连续防跳关状态机 ----------
let userWantsListening = false;
let pausedForTts = false;
let recogSessionId = 0;
let recogRestartTimer = null;
let lastMicToggleAt = 0;
let rapidCrashCount = 0;
let networkRetryCount = 0;
let skipMicMonitor = false;
let micStream = null;
let micAudioCtx = null;
let micAnalyser = null;
let micProcessor = null;
let micTimeData = null;
let micLiveLevel = 0;
let micPeakSinceOpen = 0;
let silenceWarnTimer = null;
let lastSrActivityAt = 0;
let pcmChunks = [];
let pcmSampleRate = 16000;
let pcmSpeechActive = false;
let pcmSpeechFrames = 0;
let pcmSilenceSince = 0;
let asrFallbackBusy = false;

const waveCtx = $('#waveCanvas').getContext('2d');
function drawWave() {
  const c = $('#waveCanvas'), ctx = waveCtx;
  const W = c.width, H = c.height;
  if (micAnalyser && micTimeData && listening && !speaking) {
    try {
      micAnalyser.getByteTimeDomainData(micTimeData);
      let sumSq = 0;
      for (let i = 0; i < micTimeData.length; i++) {
        const norm = (micTimeData[i] - 128) / 128;
        sumSq += norm * norm;
      }
      const rms = Math.sqrt(sumSq / micTimeData.length);
      micLiveLevel = micLiveLevel * 0.65 + rms * 0.35;
      if (rms > micPeakSinceOpen) micPeakSinceOpen = rms;
    } catch {}
  } else {
    micLiveLevel *= 0.85;
  }
  ctx.clearRect(0, 0, W, H);
  const active = listening || speaking;
  ctx.strokeStyle = active ? '#E8833A' : 'rgba(163,163,163,0.35)';
  ctx.lineWidth = 2; ctx.beginPath();
  for (let x = 0; x <= W; x += 6) {
    let a = 1.6;
    if (speaking) {
      a = (Math.sin(x * 0.05 + Date.now() / 90) * 0.5 + 0.5) * 20;
    } else if (listening) {
      const gain = micAnalyser ? Math.min(34, Math.max(2.2, micLiveLevel * 260)) : 8;
      a = (Math.sin(x * 0.055 + Date.now() / 85) * 0.5 + 0.5) * gain;
    }
    const y = H / 2 + Math.sin(x * 0.032 + Date.now() / 160) * a;
    x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  }
  ctx.stroke();
  requestAnimationFrame(drawWave);
}
drawWave();

async function refreshMicDevices(requestPerm = false) {
  const sel = $('#micDeviceSelect');
  if (!sel || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  try {
    if (requestPerm && navigator.mediaDevices.getUserMedia) {
      const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
      tmp.getTracks().forEach((t) => t.stop());
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter((d) => d.kind === 'audioinput');
    const saved = localStorage.getItem('micDeviceId') || '';
    const opts = ['<option value="">系统默认麦克风（自动避开立体声混音）</option>'];
    mics.forEach((m, idx) => {
      const label = m.label || `麦克风设备 ${idx + 1}`;
      const selected = saved && m.deviceId === saved ? ' selected' : '';
      opts.push(`<option value="${m.deviceId}"${selected}>${label.replace(/[<>&]/g, '')}</option>`);
    });
    sel.innerHTML = opts.join('');
  } catch {}
}
const micSelEl = $('#micDeviceSelect');
if (micSelEl) {
  micSelEl.onchange = (e) => {
    localStorage.setItem('micDeviceId', e.target.value || '');
    toast(e.target.value ? '已切换麦克风输入设备，重新点麦克风即生效。' : '已切回系统自动优选麦克风。');
    if (userWantsListening) { stopVoiceCleanly('正在切换麦克风…'); setTimeout(() => startVoice(), 220); }
  };
}
const refreshMicBtn = $('#refreshMicBtn');
if (refreshMicBtn) {
  refreshMicBtn.onclick = async () => {
    await refreshMicDevices(true);
    toast('已刷新麦克风设备列表。');
  };
}
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => refreshMicDevices(false));
}

function encodeWavFromFloat32(chunks, srcRate) {
  const totalLen = chunks.reduce((s, a) => s + a.length, 0);
  if (!totalLen) return null;
  const merged = new Float32Array(totalLen);
  let off = 0;
  for (const ch of chunks) { merged.set(ch, off); off += ch.length; }
  const targetRate = 16000;
  const ratio = srcRate / targetRate;
  const outLen = Math.max(1, Math.floor(merged.length / ratio));
  const buf = new ArrayBuffer(44 + outLen * 2);
  const view = new DataView(buf);
  const writeStr = (p, str) => { for (let i = 0; i < str.length; i++) view.setUint8(p + i, str.charCodeAt(i)); };
  writeStr(0, 'RIFF'); view.setUint32(4, 36 + outLen * 2, true); writeStr(8, 'WAVE');
  writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true); view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeStr(36, 'data'); view.setUint32(40, outLen * 2, true);
  for (let i = 0; i < outLen; i++) {
    const sample = Math.max(-1, Math.min(1, merged[Math.min(merged.length - 1, Math.floor(i * ratio))]));
    view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 4096) binary += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return btoa(binary);
}

async function tryAsrFallback(wavChunks, rate) {
  if (asrFallbackBusy || !wavChunks.length) return;
  asrFallbackBusy = true;
  try {
    const audioBase64 = encodeWavFromFloat32(wavChunks, rate);
    if (!audioBase64) return;
    const vs = $('#voiceStatus');
    if (vs && userWantsListening) vs.textContent = '检测到语音，正在识别…';
    const r = await fetch('/api/asr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64, settings: settings() }),
    });
    const j = await r.json();
    if (j && j.ok && j.text && j.text.trim()) {
      const txt = j.text.trim();
      lastSrActivityAt = Date.now();
      if (vs) vs.textContent = `听到：“${txt}”`;
      voiceReply = true;
      send(txt);
    } else if (Date.now() - lastSrActivityAt > 3500 && userWantsListening) {
      const msg = '麦克风已收到声音，但当前浏览器语音识别未返回结果（Chrome 需语音服务网络，建议用 Microsoft Edge 打开本页或在设置填语音模型 Key）';
      if (vs) vs.textContent = msg;
    }
  } catch {}
  finally { asrFallbackBusy = false; }
}

function releaseMicMonitor() {
  clearTimeout(silenceWarnTimer); silenceWarnTimer = null;
  if (micProcessor) { try { micProcessor.disconnect(); micProcessor.onaudioprocess = null; } catch {} micProcessor = null; }
  if (micAnalyser) { try { micAnalyser.disconnect(); } catch {} micAnalyser = null; }
  if (micAudioCtx) { try { micAudioCtx.close(); } catch {} micAudioCtx = null; }
  if (micStream) { try { micStream.getTracks().forEach((t) => t.stop()); } catch {} micStream = null; }
  micTimeData = null; micLiveLevel = 0;
  pcmChunks = []; pcmSpeechActive = false; pcmSpeechFrames = 0;
}

async function openMicMonitor() {
  releaseMicMonitor();
  if (skipMicMonitor || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return { ok: true, skipped: true };
  try {
    let preferredId = localStorage.getItem('micDeviceId') || '';
    if (!preferredId && navigator.mediaDevices.enumerateDevices) {
      try {
        const list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
        const realMic = list.find((d) => d.label && !/stereo mix|立体声混音|virtual|loopback/i.test(d.label));
        if (realMic && list.some((d) => /stereo mix|立体声混音/i.test(d.label || ''))) preferredId = realMic.deviceId;
      } catch {}
    }
    const audioConstraint = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      ...(preferredId ? { deviceId: { ideal: preferredId } } : {}),
    };
    micStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint });
    refreshMicDevices(false);
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      micAudioCtx = new AC();
      if (micAudioCtx.state === 'suspended') { try { await micAudioCtx.resume(); } catch {} }
      pcmSampleRate = micAudioCtx.sampleRate || 16000;
      const src = micAudioCtx.createMediaStreamSource(micStream);
      micAnalyser = micAudioCtx.createAnalyser();
      micAnalyser.fftSize = 256;
      micTimeData = new Uint8Array(micAnalyser.fftSize);
      src.connect(micAnalyser);
      if (micAudioCtx.createScriptProcessor) {
        micProcessor = micAudioCtx.createScriptProcessor(4096, 1, 1);
        const zeroGain = micAudioCtx.createGain();
        zeroGain.gain.value = 0;
        micAnalyser.connect(micProcessor);
        micProcessor.connect(zeroGain);
        zeroGain.connect(micAudioCtx.destination);
        micProcessor.onaudioprocess = (ev) => {
          if (!userWantsListening || speaking || pausedForTts) return;
          const ch = ev.inputBuffer.getChannelData(0);
          let sum = 0;
          for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
          const rms = Math.sqrt(sum / ch.length);
          const now = Date.now();
          if (rms > 0.018) {
            if (!pcmSpeechActive) { pcmSpeechActive = true; pcmChunks = []; pcmSpeechFrames = 0; }
            pcmSpeechFrames++;
            pcmSilenceSince = 0;
            if (pcmChunks.length < 160) pcmChunks.push(new Float32Array(ch));
          } else if (pcmSpeechActive) {
            if (pcmChunks.length < 160) pcmChunks.push(new Float32Array(ch));
            if (!pcmSilenceSince) pcmSilenceSince = now;
            else if (now - pcmSilenceSince > 950) {
              const captured = pcmChunks;
              const frames = pcmSpeechFrames;
              pcmSpeechActive = false; pcmChunks = []; pcmSpeechFrames = 0; pcmSilenceSince = 0;
              if (frames >= 4) {
                const checkAfter = now;
                setTimeout(() => {
                  if (userWantsListening && lastSrActivityAt < checkAfter - 300) {
                    tryAsrFallback(captured, pcmSampleRate);
                  }
                }, 650);
              }
            }
          }
        };
      }
      micPeakSinceOpen = 0;
      silenceWarnTimer = setTimeout(() => {
        if (userWantsListening && micAnalyser && micPeakSinceOpen < 0.0025 && Date.now() - lastSrActivityAt > 4000) {
          const vs = $('#voiceStatus');
          if (vs) vs.textContent = '麦克风已开启但未检测到输入音量，请检查系统麦克风静音开关或在设置→语音切换麦克风设备';
          toast('当前麦克风未检测到声音输入，请确认麦克风未静音，或在设置→语音里切换输入设备。', 5000);
        }
      }, 4500);
    }
    return { ok: true };
  } catch (err) {
    const name = (err && err.name) || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return { ok: false, fatal: 'not-allowed' };
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return { ok: false, fatal: 'no-device' };
    return { ok: true, warn: name };
  }
}

function setListeningUI(on, text) {
  listening = on;
  if (!speaking) setPetState(on ? 'listening' : 'idle');
  ['#micBtn', '#bigMicBtn', '#dockVoice'].forEach((s) => { const el = $(s); if (el) el.classList.toggle('listening', on); });
  const topLbl = document.querySelector('.top-mic-label');
  if (topLbl) topLbl.textContent = on ? '聆听中…' : '语音唤醒';
  const vs = $('#voiceStatus');
  if (vs && text) vs.textContent = text;
}

function stopVoiceCleanly(statusText = '已停止聆听') {
  userWantsListening = false;
  pausedForTts = false;
  recogSessionId++;
  clearTimeout(recogRestartTimer); recogRestartTimer = null;
  try { if (recog) { recog.onend = null; recog.onerror = null; recog.onresult = null; recog.stop(); } } catch {}
  recog = null;
  releaseMicMonitor();
  setListeningUI(false, statusText);
}

function scheduleRecogRestart(delayMs = 200) {
  clearTimeout(recogRestartTimer);
  if (!userWantsListening || pausedForTts) return;
  const expectedSession = recogSessionId;
  recogRestartTimer = setTimeout(() => {
    if (!userWantsListening || pausedForTts || expectedSession !== recogSessionId) return;
    spawnRecognition();
  }, delayMs);
}

function spawnRecognition() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR || !userWantsListening) return;
  const mySession = ++recogSessionId;
  const startedAt = Date.now();
  let gotAudioOrResult = false;
  try { if (recog) { recog.onend = null; recog.onerror = null; recog.onresult = null; recog.stop(); } } catch {}
  recog = new SR();
  recog.lang = 'zh-CN';
  recog.continuous = true;
  recog.interimResults = true;
  recog.maxAlternatives = 1;

  recog.onstart = () => {
    if (mySession !== recogSessionId || !userWantsListening) return;
    setListeningUI(true, '正在聆听… 说完会自动发送（再点一次麦克风关闭）');
  };
  recog.onaudiostart = () => {
    if (mySession !== recogSessionId) return;
    gotAudioOrResult = true;
    rapidCrashCount = 0;
  };
  recog.onresult = (e) => {
    if (mySession !== recogSessionId || !userWantsListening) return;
    gotAudioOrResult = true;
    rapidCrashCount = 0;
    networkRetryCount = 0;
    lastSrActivityAt = Date.now();
    try {
      let interim = '', finalText = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += r[0].transcript;
        else interim += r[0].transcript;
      }
      const vs = $('#voiceStatus');
      if (finalText.trim()) {
        const text = finalText.trim();
        pcmSpeechActive = false; pcmChunks = [];
        if (vs) vs.textContent = `听到：“${text}”`;
        voiceReply = true; // 这句是语音问的，答完用 TTS 播出来
        send(text);
      } else if (interim.trim() && vs) {
        vs.textContent = `听到：“${interim.trim()}…”`;
      }
    } catch { toast('识别结果处理失败，打字也可以。'); }
  };
  recog.onerror = (ev) => {
    if (mySession !== recogSessionId) return;
    const err = ev && ev.error;
    if (err === 'not-allowed' || err === 'service-not-allowed') {
      stopVoiceCleanly('麦克风没开：点地址栏的麦克风图标允许，再试一次');
      toast('麦克风权限没开：点浏览器地址栏的麦克风图标允许使用。');
      return;
    }
    if (err === 'no-speech') {
      const vs = $('#voiceStatus');
      if (vs && userWantsListening) vs.textContent = '正在聆听… 请直接说话';
      return;
    }
    if (err === 'audio-capture') {
      if (!skipMicMonitor && micStream) {
        skipMicMonitor = true;
        releaseMicMonitor();
        scheduleRecogRestart(180);
        return;
      }
      stopVoiceCleanly('无法读取麦克风音频，请检查系统麦克风连接与默认输入设备');
      toast('麦克风硬件无法采集音频，请检查耳机/麦克风插头或系统输入设备设置。');
      return;
    }
    if (err === 'network') {
      networkRetryCount++;
      if (networkRetryCount <= 2 && userWantsListening) {
        scheduleRecogRestart(450 * networkRetryCount);
        return;
      }
      if (micStream && settings().llmKey) {
        const vs = $('#voiceStatus');
        if (vs) vs.textContent = '浏览器云端识别受限，已切换为模型语音转写兜底… 请直接说话';
        return;
      }
      stopVoiceCleanly('浏览器语音识别服务连不上（Chrome 需语音服务网络，建议换 Edge 浏览器或打字）');
      toast('当前浏览器连不上语音识别服务，建议用 Microsoft Edge 打开本页，或在聊天框打字。', 5000);
      return;
    }
    if (err === 'aborted') {
      if (userWantsListening && !pausedForTts) scheduleRecogRestart(260);
      return;
    }
  };
  recog.onend = () => {
    if (mySession !== recogSessionId) return;
    if (!userWantsListening) return;
    if (pausedForTts) return;
    const aliveMs = Date.now() - startedAt;
    if (!gotAudioOrResult && aliveMs < 350) {
      rapidCrashCount++;
      if (rapidCrashCount >= 5) {
        if (micStream && settings().llmKey) {
          const vs = $('#voiceStatus');
          if (vs) vs.textContent = '正在使用模型语音转写聆听中… 说完自动发送';
          return;
        }
        stopVoiceCleanly('麦克风识别启动异常，请检查浏览器麦克风权限或改用 Edge 浏览器');
        toast('语音识别连续中断，请检查系统麦克风是否被其他软件占用，或改用 Edge 浏览器。');
        return;
      }
    } else {
      rapidCrashCount = 0;
    }
    scheduleRecogRestart(rapidCrashCount ? 350 * rapidCrashCount : 160);
  };
  try {
    recog.start();
  } catch {
    if (userWantsListening) scheduleRecogRestart(320);
  }
}

async function startVoice() {
  const now = Date.now();
  if (now - lastMicToggleAt < 300) return;
  lastMicToggleAt = now;
  try {
    if (userWantsListening || listening) {
      stopVoiceCleanly('已停止聆听');
      return;
    }
    if (!voiceInputOn()) {
      toast('语音输入已在设置页→语音里关闭，打开后再点麦克风。');
      setListeningUI(false, '语音输入已关闭（设置页→语音可打开）');
      return;
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR && !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && settings().llmKey)) {
      toast('这个浏览器不支持语音识别，改用打字吧（聊天框可用）。');
      setListeningUI(false, '浏览器不支持语音识别，打字也可以');
      return;
    }
    try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {}
    speaking = false;
    pausedForTts = false;
    rapidCrashCount = 0;
    networkRetryCount = 0;
    skipMicMonitor = false;
    lastSrActivityAt = Date.now();
    userWantsListening = true;
    setListeningUI(true, '正在启动麦克风…');

    const mon = await openMicMonitor();
    if (!userWantsListening) return;
    if (!mon.ok) {
      if (mon.fatal === 'not-allowed') {
        stopVoiceCleanly('麦克风没开：点地址栏的麦克风图标允许，再试一次');
        toast('麦克风权限没开：点浏览器地址栏的麦克风图标允许使用。');
      } else if (mon.fatal === 'no-device') {
        stopVoiceCleanly('未检测到麦克风硬件设备，请插入麦克风或使用打字');
        toast('当前电脑未检测到可用的麦克风输入设备，请检查硬件连接。');
      }
      return;
    }
    setListeningUI(true, '正在聆听… 说完会自动发送');
    if (SR) spawnRecognition();
  } catch {
    stopVoiceCleanly('语音不可用，打字也可以');
    toast('语音不可用，打字也可以。');
  }
}
function stopSpeaking() {
  // 停止播报 / 打断：正在说的立刻停，正在听的也停
  try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {}
  speaking = false;
  stopVoiceCleanly('已停止播报，点一下直接说话');
  toast('已停止播报。');
}
$('#micBtn').onclick = startVoice;
$('#bigMicBtn').onclick = startVoice;
$('#dockVoice').onclick = startVoice;
$('#stopSpeakBtn').onclick = stopSpeaking;
$('#chatStopBtn').onclick = stopSpeaking;

// ---------- 四音区 ----------
const ZONES = ['主驾', '副驾', '左后', '右后'];
function buildZones() {
  $('#zoneGrid').innerHTML = ZONES.map((z) => `<div class="zone-seat" data-zone="${z}">
    <div class="zone-seat-title"><strong>${z}</strong><span>${z === '主驾' ? '唤醒音区' : '文字模拟'}</span></div>
    <label class="zone-input-label">${z}说什么</label>
    <textarea placeholder="${z}说一句话，比如：${z === '主驾' ? '去合肥南站帮我规划一下' : z === '副驾' ? '把空调调到22度' : z === '左后' ? '我有点冷' : '放一首向云端'}"></textarea>
    <div class="zone-transcript"></div>
  </div>`).join('');
}
buildZones();
$$('[data-zone-preset]').forEach((b) => {
  b.onclick = () => {
    const [zone, text] = b.dataset.zonePreset.split('：');
    const seat = document.querySelector(`.zone-seat[data-zone="${zone}"] textarea`);
    if (seat) seat.value = text;
  };
});
$('#zoneSendAll').onclick = async () => {
  const items = $$('.zone-seat').map((s) => ({ zone: s.dataset.zone, text: s.querySelector('textarea').value.trim(), el: s })).filter((x) => x.text);
  if (!items.length) { toast('先在某个座位里写一句话。'); return; }
  $('#zoneTranscript').textContent = `正在分别发送 ${items.length} 路…`;
  for (const it of items) {
    it.el.classList.add('is-speaking');
    it.el.querySelector('.zone-transcript').textContent = `“${it.text}” → 已发送`;
    await send(it.text);
    it.el.classList.remove('is-speaking');
    it.el.querySelector('textarea').value = '';
  }
  $('#zoneTranscript').textContent = `已分别发送 ${items.length} 路，都进了同一个会话。`;
};

// ---------- 审计 ----------
async function loadAudit() {
  try {
    const r = await fetch('/api/observability'); const j = await r.json();
    const ledger = j.tokenLedger || [];
    // v0.2.6 M6：Token 曲线与审计页分开标真实/估算——真值是模型返回的 usage，
    // 估算是本地 estimateTokens；每轮还分开记本地毫秒与模型调用毫秒。
    const realN = j.tokenRealRounds ?? ledger.filter((c) => c.token_source === 'real').length;
    const estN = j.tokenEstimatedRounds ?? ledger.filter((c) => c.token_source !== 'real').length;
    $('#tokenCurve').textContent = ledger.length
      ? ledger.slice(-10).map((c) => `第 ${c.round} 轮：输入 ${c.input_tokens} token${c.output_tokens !== undefined ? `，输出 ${c.output_tokens} token` : ''}，大模型 ${c.llm_calls} 次（${c.token_source === 'real' ? '真实' : '估算'}${c.llm_calls ? `，本地 ${c.localMs ?? '?'}ms + 模型 ${c.llmMs ?? '?'}ms` : `，本地 ${c.localMs ?? c.ms ?? '?'}ms`}）`).join('\n') + `\n…共 ${ledger.length} 轮（真实 ${realN} 轮，估算 ${estN} 轮；30 轮曲线见 token_curve.json）`
      : '还没有轮次，先去聊天里说一句话。';
    // 回复路径（本地规则/大模型）只在这里展示，不出现在主界面语音区。
    const lastRound = ledger[ledger.length - 1];
    const pathLine = lastRound ? `<br>最近一次回复：${lastRound.llm_calls ? '大模型' : '本地规则（未调大模型）'}${lastRound.token_source ? ` · Token ${lastRound.token_source === 'real' ? '真实' : '估算'}` : ''}` : '';
    $('#auditTools').innerHTML = `工具 ${j.tools || 57} 个（座舱 37 + 新增 19 + 闪购 1）<br>审计记录 ${j.auditCount || 0} 条<br>评测入口：POST /api/eval（与 /api/chat 同字段）${pathLine}`;
    const total = ledger.reduce((a, x) => a + (x.input_tokens || 0), 0);
    lastTokenTotal = total;
    const tu = $('#tokenUsage'); if (tu) tu.textContent = `Token 已用 ${total.toLocaleString()} / 200,000（真实 ${realN} 轮，估算 ${estN} 轮）`;
    const tb = $('#tokenBarFill'); if (tb) tb.style.width = Math.min(100, total / 2000) + '%';
    const ra = await fetch('/api/audit'); const ja = await ra.json();
    $('#auditBox').textContent = JSON.stringify(ja.audit.slice(-20), null, 2);
  } catch { $('#auditBox').textContent = '审计接口读不到（服务没起来？）。'; }
}
$('#loadAudit').onclick = loadAudit;
$('#exportAudit').onclick = async () => {
  try {
    const r = await fetch('/api/audit'); const j = await r.json();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(j, null, 2)], { type: 'application/json' }));
    a.download = 'audit.json'; a.click();
  } catch { toast('导出失败（服务没起来？）。'); }
};

// ---------- 启动 ----------
(function init() {
  const hash = (location.hash || '#main').replace(/^#/, '');
  if (SCREENS.includes(hash)) showScreen(hash);
  else if (hash.startsWith('settings')) { showScreen('settings'); showSettingsTab(hash.split('/')[1] || 'persona'); }
  else showScreen('main');
  try { applyTheme(localStorage.getItem('theme') || 'dark'); } catch { applyTheme('dark'); }
  tickClock(); setInterval(tickClock, 1000);
  loadSettingsIntoForm();
  // 本机记忆双份：先显示浏览器 localStorage 里缓存的画像，服务端画像到了再覆盖；没缓存才用默认画像
  let hasCachedProfile = false;
  try { const cached = localStorage.getItem('profileCache'); if (cached) { renderProfile(JSON.parse(cached)); hasCachedProfile = true; } } catch {}
  if (!hasCachedProfile) renderProfile(DEFAULT_PROFILE_JS);
  updateKeyBanner();
  refreshState();
  setInterval(refreshState, 3000);
  say('助手', '你好，我是座舱助手。试试：去合肥南站帮我规划一下。');
  renderMusicList();

  // 3D 车模双向绑定、主驾车内视角与静态降级热区钩子
  window.cockpitOnCarPartClick = (partKey) => {
    if (partKey === 'door-FL') {
      if (!(cur && cur.doors && cur.doors.FL)) send('打开左前门');
      return;
    }
    if (partKey === 'charge') {
      send(cur && cur.ev && cur.ev.battery && cur.ev.battery.charging ? '停止充电' : '开始充电');
      return;
    }
    const btn = document.querySelector(`#carControls [data-cmd="${partKey}"]`);
    if (btn) btn.click();
  };
  window.cockpitOnCabinViewChange = (isCabin) => {
    const p = $('#cabinPanel');
    const resetBtn = $('#carCameraReset');
    if (p) {
      if (isCabin) { p.hidden = false; requestAnimationFrame(() => p.classList.add('is-visible')); }
      else { p.classList.remove('is-visible'); setTimeout(() => { p.hidden = true; }, 180); }
    }
    if (resetBtn) resetBtn.hidden = true;
  };
  window.cockpitOnCameraModeChange = (mode) => {
    const resetBtn = $('#carCameraReset');
    if (resetBtn) resetBtn.hidden = mode !== 'focus';
  };
  window.cockpitActivateCarFallback = () => {
    const fb = $('#carFallbackStage');
    const cvs = $('#car3dCanvas');
    if (fb) fb.hidden = false;
    if (cvs) cvs.hidden = true;
  };
  $$('#carFallbackStage .car-hotspot').forEach((btn) => {
    btn.onclick = () => {
      const part = btn.dataset.part;
      window.cockpitOnCarPartClick(part);
      if (part === 'door-FL') window.cockpitOnCabinViewChange(true);
    };
  });
  const resetCamBtn = $('#carCameraReset');
  if (resetCamBtn) resetCamBtn.onclick = () => {
    if (typeof window.cockpitResetCarCamera === 'function') window.cockpitResetCarCamera();
  };
  const backBtn = $('#cabinExitBtn');
  if (backBtn) backBtn.onclick = () => {
    window.cockpitOnCabinViewChange(false);
    if (typeof window.cockpitResetCarCamera === 'function') window.cockpitResetCarCamera();
    if (cur && cur.doors && cur.doors.FL) send('关闭左前门');
  };
  // 主屏右侧分段切换（座舱状态 / 语音执行 / 画像方案）
  $$('#heroSideTabs .seg-tab').forEach((btn) => {
    btn.onclick = () => {
      const target = btn.dataset.heroTab;
      $$('#heroSideTabs .seg-tab').forEach((b) => b.classList.toggle('is-active', b === btn));
      $$('#heroSide .hero-side-pane').forEach((p) => p.classList.toggle('is-active', p.id === 'hero-pane-' + target));
    };
  });
  // 三电屏二级分段切换（三电与温窗 / 自主电池决策舱 / 跨温区与体检）
  $$('#evSubTabs .ev-subtab').forEach((btn) => {
    btn.onclick = () => {
      const target = btn.dataset.evTab;
      $$('#evSubTabs .ev-subtab').forEach((b) => b.classList.toggle('is-active', b === btn));
      $$('#view-ev .ev-subview').forEach((p) => p.classList.toggle('is-active', p.id === 'ev-sub-' + target));
    };
  });
  // 主屏右侧玻璃面板展开/收起 + 底部电话快捷入口
  const sideToggle = $('#heroSideToggle');
  const sideEl = $('#heroSide');
  if (sideToggle && sideEl) {
    sideToggle.onclick = () => {
      const open = sideEl.classList.toggle('is-open');
      sideToggle.classList.toggle('is-active', open);
    };
  }
  const dockPhone = $('#dockPhone');
  if (dockPhone) {
    dockPhone.onclick = () => {
      showScreen('chat');
      const inp = $('#chatInput');
      if (inp) { inp.value = '帮我打电话给'; inp.focus(); }
      toast('车载电话就绪：输入联系人或直接语音拨号');
    };
  }
  $$('[data-cabin-cmd]').forEach((b) => {
    b.onclick = () => {
      const targetBtn = document.querySelector(`#carControls [data-cmd="${b.dataset.cabinCmd}"]`);
      if (targetBtn) targetBtn.click();
    };
  });
})();
