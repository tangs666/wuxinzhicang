// server.mjs — 方案 B 单进程座舱助手（Node.js 标准库，零第三方依赖）
// 主底座架构：QwenAudio/qwen-audio-agent examples/smart-cockpit（Apache-2.0，见 ANALYSIS.md §2、§10）。
// 本文件是按其架构与工具清单重写的洁净室适配实现，未复制上游源码文件。
// 默认全 Mock；有 Key 才走实时层；Key 只在当次请求里用，不存盘、不记日志。
import http from 'node:http';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
// 电池电化学模型（队友那版 2026-12-03 18:17 后新加，v0.2.1/v0.2.2 合并时漏了，v0.2.3 原样接回）：
// OCV-SOC 热力学、Arrhenius 温阻、一阶 Thevenin 极化、低温析锂边界、CC-CV 补能、SEI 老化，
// 三电屏全部数据由它实时算出，不用静态 Mock 数替。
import {
  CHEM_SPECS,
  ENV_PRESETS,
  CROSS_CLIMATE_ROUTES,
  computeCellOcv,
  computeDocvDsocMvPct,
  computeInternalResistanceMohm,
  computeEffectiveCapacityFactor,
  evaluateLithiumPlating,
  computeCcCvCharging,
  evaluateAgingAndDiagnosis,
  computeBatteryPhysics,
  simulateCrossClimateJourney,
} from './electrochem-model.mjs';

export {
  CHEM_SPECS,
  ENV_PRESETS,
  CROSS_CLIMATE_ROUTES,
  computeCellOcv,
  computeDocvDsocMvPct,
  computeInternalResistanceMohm,
  computeEffectiveCapacityFactor,
  evaluateLithiumPlating,
  computeCcCvCharging,
  evaluateAgingAndDiagnosis,
  computeBatteryPhysics,
  simulateCrossClimateJourney,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.COCKPIT_PORT || 8000);
const HOST = process.env.COCKPIT_HOST || '127.0.0.1';

let MOCK = {};
try { MOCK = JSON.parse(readFileSync(path.join(__dirname, 'mock-data.json'), 'utf8')); }
catch { MOCK = { city: '合肥', destinations: [], songs: ['孤勇者', '向云端', '小苹果', '如果爱忘了'], weather: { city: '合肥', dayweather: '小雨', temperature: 18 }, air: { inside_pm25: 68, inside_pm25_purified: 40, outside_pm25: 68 } }; }

export const VERSION = '0.2.6';
export const TOOL_NAMES_UPSTREAM_38 = [
  'vehicle_location_query', 'vehicle_state_query', 'vehicle_climate_control',
  'vehicle_temperature_control', 'vehicle_window_control', 'vehicle_sunroof_control',
  'vehicle_closure_control', 'vehicle_comfort_control', 'vehicle_light_control',
  'vehicle_sound_control', 'vehicle_charging_control',
  'navigation_start', 'navigation_route_query', 'navigation_stop',
  'navigation_add_waypoint', 'navigation_remove_waypoint', 'navigation_change_destination',
  'navigation_set_route_strategy', 'navigation_search_place', 'navigation_to_favorite',
  'navigation_set_favorite', 'navigation_set_voice', 'navigation_set_view',
  'music_state_query', 'music_play', 'music_toggle_playback', 'music_pause',
  'music_next', 'music_previous', 'music_volume_control', 'music_source_control',
  'music_favorite_control', 'music_search',
  'weather', 'custom_skill_list', 'custom_skill_create', 'custom_skill_load',
];
// 方案 B 在 Qwen 38 个之外新增（闪购 1 个，v0.2.3 恢复为仅演示数据）：能耗 3、空气 2、电话 2、餐饮 1、影片 1、选座 1、三电 8（基础 4 + 电化学协同 4）、驻车 1
export const TOOL_NAMES_EXTRA = [
  'energy_plan', 'energy_plan_apply', 'energy_status',
  'air_purify_control', 'air_status',
  'phone_call', 'phone_status',
  'food_search', 'movie_search', 'seat_select',
  'ev_status', 'ev_battery_query', 'ev_charge_control', 'ev_drive_mode', 'vehicle_parking_control',
  'ev_battery_diagnosis', 'ev_thermal_precondition', 'ev_charge_strategy', 'ev_scene_mode',
];
export const TOOL_NAMES = [...TOOL_NAMES_UPSTREAM_38.filter((t) => t !== 'flashbuy'), 'flashbuy', ...TOOL_NAMES_EXTRA];
// 注意：flashbuy 本就不在 TOOL_NAMES_UPSTREAM_38 列表里（上游把它算在 38 个内，
// 本包工具注册表以 manifest 为准：vehicle 11 + navigation 12 + music 10 + weather 1
// + custom-skills 3 = 37 个前台工具，另 flashbuy 1 个走后台；v0.2.3 把闪购恢复回来，
// 仅演示数据（Mock 商品、模拟下单，不产生真实订单、不扣款），
// 前台 37 个 + 闪购 1 个 + 新增 19 个 = 57 个工具，11 个域）。

export function freshState() {
  const bMock = MOCK.three_electric?.battery || {};
  const st = {
    ac: true, acTemp: 25, acMode: 'cool', acFan: 3, preconditioning: false,
    windows: { FL: 0, FR: 0, RL: 0, RR: 0 }, sunroof: 0,
    doors: { FL: false, FR: false, RL: false, RR: false }, trunk: false, frunk: false, doorsLocked: false, interiorLight: false,
    frontLights: false, rearLights: false, drl: false, fogLights: false, parking: false, lights: false,
    seatHeating: { driver: 0, passenger: 0, rearLeft: 0, rearMiddle: 0, rearRight: 0 },
    seatCooling: { driver: 0, passenger: 0, rearLeft: 0, rearMiddle: 0, rearRight: 0 },
    steeringWheelHeater: false, charging: false, chargeLimit: 80, chargeAmps: 16,
    batteryPct: 72, rangeKm: 280, powerKw: 0.6,
    flashbuy: { cart: [], order: null },
    ev: {
      sceneMode: '日常通勤护航',
      battery: {
        chemistry: bMock.chemistry || 'NCM',
        envPreset: bMock.env_preset || 'normal',
        soc: bMock.soc ?? 72,
        rangeKm: bMock.range_km ?? 280,
        charging: false,
        chargeLimit: bMock.charge_limit ?? 80,
        health: bMock.health ?? 96,
        tempC: bMock.temp_c ?? 24,
        ambientTempC: bMock.ambient_temp_c ?? 18,
        tempMinC: bMock.temp_min_c ?? 23.4,
        tempMaxC: bMock.temp_max_c ?? 24.8,
        cellDeltaVMv: bMock.cell_delta_v_mv ?? 11,
        rIntMohm: bMock.r_int_mohm ?? 88.7,
        preconditioning: !!(bMock.preconditioning),
        highSocParkHours: bMock.high_soc_park_hours ?? 6,
        scheduledDepart: bMock.scheduled_depart || '',
        voltage: bMock.voltage_v ?? 375,
      },
      motor: { powerKw: 0.6, torqueNm: MOCK.three_electric?.motor?.torque_nm ?? 310, mode: '舒适', peakKw: MOCK.three_electric?.motor?.peak_kw ?? 150 },
      control: { consumptionKwh100: MOCK.three_electric?.control?.consumption_kwh_100km ?? 13.2, regenKw: 0, regenLevel: 2, thermalMode: MOCK.three_electric?.control?.thermal_mode ?? '恒温' },
    },
    pm25Inside: MOCK.air?.inside_pm25 ?? 68, pm25Outside: MOCK.air?.outside_pm25 ?? 68,
    co2: MOCK.air?.co2 ?? 850, purifier: false, recirculation: 'auto',
    music: { playing: false, song: null, volume: 50, source: 'local' },
    navigation: { status: 'idle', destination: null, distanceKm: null, minutes: null, route: null },
    location: { city: MOCK.city || '合肥', name: '合肥大学' },
    preferences: {},
  };
  st.ev.v2lEmergency = false;
  st.ev.thermalStrategy = '自动恒温';
  st.ev.crossClimateStage = 'hefei';
  st.ev.electrochem = computeBatteryPhysics(st);
  st.ev.crossClimate = simulateCrossClimateJourney(st.ev.battery.chemistry, st.ev.battery.health);
  return st;
}

export function estimateTokens(text) {
  const s = String(text || '');
  const zh = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  const en = (s.replace(/[\u4e00-\u9fa5]/g, ' ').trim().split(/\s+/).filter(Boolean)).length;
  return zh + en;
}
// ---- v0.2.6 M5：播报文本用口语短句 ----
// 播报只读第一句（第一行、第一个句号/感叹号/分号之前），再取第一个逗号/顿号之前，
// 标点符号全去掉，只留汉字/数字/字母与 % ° ℃，最多 60 字——
//  播报的是“空调调到 22 度冷风了”，不是整段带标点、带换行的完整回复。
//  测试按钮那句“你好，我是座舱助手”是固定短句，直接整句读，不走这里。
export function speakText(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  // 先按行切（多意图回复第一行是“已办好 4 项：”，不能和后面的行拼在一起），
  // 再取第一个句号/感叹号/分号之前的整句；句内逗号、顿号、冒号改空格不断句，
  // 其余标点符号去掉，只留汉字/数字/字母与 % ° ℃ :，最多 60 字。
  const firstLine = s.split('\n')[0].trim();
  const firstSentence = firstLine.split(/[。！？；]/)[0];
  const spaced = firstSentence.replace(/[,，、：]/g, ' ');
  const clean = spaced.replace(/[^\p{L}\p{N}%°℃·\-:： ]/gu, '').replace(/\s+/g, ' ').trim();
  return clean.slice(0, 60);
}
// 大模型返回的 usage 是真实 token 数（prompt_tokens/completion_tokens/total_tokens）；
//  sumUsage 把第一轮与第二轮的 usage 加起来（两轮都计费），缺字段时按 0 计，不编数。
export function sumUsage(usages) {
  let prompt = 0, completion = 0, seen = false;
  for (const u of (usages || [])) {
    if (!u) continue;
    const p = Number(u.prompt_tokens), c = Number(u.completion_tokens);
    if (Number.isFinite(p) || Number.isFinite(c)) seen = true;
    if (Number.isFinite(p)) prompt += p;
    if (Number.isFinite(c)) completion += c;
  }
  if (!seen) return null;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, source: 'real' };
}
export function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, Number(v))); }

// ---- 三电系统（电池 / 电机 / 电控）：legacy 字段（batteryPct/rangeKm/powerKw）是源头，
// ev 是同一份状态的三电视图；finish() 前 syncEvFromLegacy() 把两者对齐，不存两份真值。
export function syncEvFromLegacy(state) {
  if (!state.ev) return;
  state.ev.battery.soc = state.batteryPct;
  state.ev.battery.rangeKm = state.rangeKm;
  state.ev.motor.powerKw = state.powerKw;
  state.ev.battery.charging = state.charging;
  state.ev.battery.chargeLimit = state.chargeLimit;
}
export function evSummary(state) {
  const ev = state.ev || {};
  const b = ev.battery || {}, m = ev.motor || {}, c = ev.control || {};
  const ec = ev.electrochem || computeBatteryPhysics(state);
  return {
    battery: {
      chemistry: b.chemistry || 'NCM',
      envPreset: b.envPreset || 'normal',
      soc: b.soc ?? state.batteryPct,
      rangeKm: b.rangeKm ?? state.rangeKm,
      realRangeKm: ec.realRangeKm,
      charging: b.charging ?? state.charging,
      chargeLimit: b.chargeLimit ?? 80,
      health: b.health ?? 96,
      tempC: b.tempC ?? 24,
      ambientTempC: b.ambientTempC ?? 18,
      cellDeltaVMv: b.cellDeltaVMv ?? 11,
      rIntMohm: ec.rIntMohm,
      ocvPackV: ec.ocvPackV,
      voltage: b.voltage ?? ec.terminalVoltV ?? 375,
      preconditioning: !!(b.preconditioning || state.preconditioning),
    },
    motor: { powerKw: m.powerKw ?? state.powerKw, torqueNm: m.torqueNm ?? 310, mode: m.mode ?? '舒适', peakKw: m.peakKw ?? 150 },
    control: { consumptionKwh100: c.consumptionKwh100 ?? 13.2, realConsKwh100: ec.realConsKwh100, regenKw: c.regenKw ?? 0, regenLevel: c.regenLevel ?? 2, thermalMode: c.thermalMode ?? '恒温' },
    electrochem: ec,
  };
}
export function evText(state) {
  const e = evSummary(state);
  const ec = e.electrochem;
  return `三电状态：${ec.shortChemName} 电池 ${e.battery.soc}%（健康 ${e.battery.health}%、电芯 ${e.battery.tempC}°C [${ec.diagnosis.tempZone}]、OCV ${ec.ocvPackV}V / 端电压 ${ec.terminalVoltV}V、直流内阻 ${ec.rIntMohm} mΩ），表显续航 ${e.battery.rangeKm} 公里（电化学真实续航 ${ec.realRangeKm} 公里）${e.battery.charging ? '，正在充电' : ''}${e.battery.preconditioning ? '，电池预热已开' : ''}；电机 ${e.motor.mode}模式，当前功率 ${e.motor.powerKw} kW，峰值 ${e.motor.peakKw} kW、扭矩 ${e.motor.torqueNm} N·m；电控百公里电耗 ${e.control.consumptionKwh100} kWh，能量回收 ${e.control.regenLevel} 档（析锂风险：${ec.plating.riskLevel}），热管理${e.control.thermalMode}。`;
}

// ---- 多意图切分器：按标点和连接词切分子句，每段单独走单意图规则 ----
// 切分点：，、；。！？换行；同时/然后/接着/并且/而且；“再/并”+动词；“和/与”+动词开头。
// 不切分：问句、记忆回想、画像陈述、规划、确认回复（由 shouldSplit 把关）。

// ---- 三电与座舱的结合（v0.2.0）：一套算账模型，四处联动 ----
// 电池可用容量 52 kWh；出发可用能量 = SOC × 52。
// 方案电耗（电机基础 + 该方案座舱用电折算）：舒适 16.3 / 省电 14.13 / 健康 14.25 kWh/100km。
// 到站剩余续航 = (出发可用能量 − 路上耗电) ÷ 方案电耗 × 100；SOC 72%、去合肥南站 12 公里时正好算出 218 / 253 / 251。
// 实时电耗 = 驾驶模式基础（经济 11.8 / 舒适 13.2 / 健康 13.2 / 运动 18.5）+ 附件耗电 × 1.2 − 能量回收 0.4×档；
// 实时续航 = SOC × 52 ÷ 实时电耗 × 100。空调、座椅加热、方向盘加热、净化器一开，附件耗电立刻上去，电耗和续航跟着变。
export const EV_BATTERY_KWH = 52;
export const MODE_BASE = { '经济': 11.8, '舒适': 13.2, '健康': 13.2, '运动': 18.5 };
export const MODE_TORQUE = { '经济': 260, '舒适': 310, '健康': 310, '运动': 380 };
export const PLAN_EV = {
  '舒适': { cons: 16.3, kw: 1.2 },
  '省电': { cons: 14.13, kw: 0.28 },
  '健康': { cons: 14.25, kw: 0.6 },
  '护电池': { cons: 13.85, kw: 0.35 },
};
export function applyEnvPreset(state, presetId = 'normal') {
  const p = ENV_PRESETS[presetId] || ENV_PRESETS.normal;
  const b = state.ev.battery;
  b.envPreset = p.id;
  b.ambientTempC = p.ambientTempC;
  b.tempC = p.cellTempC;
  b.tempMinC = p.tempMinC;
  b.tempMaxC = p.tempMaxC;
  b.cellDeltaVMv = p.cellDeltaVMv;
  b.highSocParkHours = p.highSocParkHours;
  if (p.id === 'winter') {
    state.ev.control.thermalMode = b.preconditioning ? '低温预热护航' : '低温待预热';
  } else if (p.id === 'summer') {
    state.ev.control.thermalMode = '主动液冷散热';
  } else {
    state.ev.control.thermalMode = '恒温';
  }
  recomputeEv(state);
  return p;
}
export function applyBatterySceneMode(state, sceneKey) {
  const b = state.ev.battery;
  const chem = b.chemistry || 'NCM';
  const spec = CHEM_SPECS[chem] || CHEM_SPECS.NCM;
  if (sceneKey === 'winter_guard') {
    state.ev.sceneMode = '极寒防析锂护航';
    state.ev.motor.mode = '经济';
    const pl = evaluateLithiumPlating(b.tempC, b.soc, state.ev.control.regenLevel, false, 0, true, chem);
    state.ev.control.regenLevel = Math.min(1, pl.maxSafeRegenLevel);
    b.preconditioning = true;
    state.preconditioning = true;
    state.ev.thermalStrategy = '优先保电池预热';
    state.ev.control.thermalMode = '低温预热护航';
    state.seatHeating.driver = 2;
    state.steeringWheelHeater = true;
    state.ac = true;
    state.acTemp = 22;
    state.acMode = 'heat';
    state.acFan = 1;
  } else if (sceneKey === 'emergency_long_range') {
    state.ev.sceneMode = '紧急长续航/应急用电';
    state.ev.motor.mode = '经济';
    state.ev.control.regenLevel = b.tempC < 5 ? 1 : 3;
    b.chargeLimit = 100;
    state.chargeLimit = 100;
    state.ev.v2lEmergency = true;
    state.ac = false;
    state.seatHeating.driver = b.tempC < 10 ? 1 : 0;
    state.ev.thermalStrategy = '电驱余热回收';
    state.ev.control.thermalMode = '应急长续航（余热回收）';
  } else if (sceneKey === 'comfort_priority') {
    state.ev.sceneMode = '舒适优先';
    state.ev.motor.mode = '舒适';
    state.ev.control.regenLevel = b.tempC < 5 ? 1 : 2;
    state.ac = true;
    state.acTemp = 22;
    state.acMode = b.ambientTempC < 12 ? 'heat' : 'cool';
    state.acFan = 3;
    state.ev.thermalStrategy = '自动恒温';
    state.ev.control.thermalMode = '座舱舒适优先';
  } else if (sceneKey === 'cross_climate') {
    state.ev.sceneMode = '跨温区长途护航';
    state.ev.motor.mode = '经济';
    state.ev.control.regenLevel = 1;
    b.preconditioning = true;
    state.preconditioning = true;
    b.chargeLimit = 95;
    state.chargeLimit = 95;
    state.seatHeating.driver = 2;
    state.steeringWheelHeater = true;
    state.ac = true;
    state.acTemp = 22;
    state.acMode = 'heat';
    state.acFan = 1;
    state.ev.thermalStrategy = '电驱余热回收';
    state.ev.control.thermalMode = '跨温区四级热协同';
    applyCrossClimateStage(state, 'harbin');
    return state.ev.sceneMode;
  } else if (sceneKey === 'fast_trip') {
    state.ev.sceneMode = '长途高效补能';
    state.ev.motor.mode = '舒适';
    state.ev.control.regenLevel = b.tempC < 10 ? 1 : 2;
    b.preconditioning = true;
    state.preconditioning = true;
    b.chargeLimit = 80;
    state.chargeLimit = 80;
    state.ev.thermalStrategy = '优先保电池预热';
    state.ev.control.thermalMode = '快充预热黄金窗';
  } else if (sceneKey === 'emergency_eco') {
    state.ev.sceneMode = '极限保底省电';
    state.ev.motor.mode = '经济';
    state.ev.control.regenLevel = b.tempC < 5 ? 1 : 3;
    state.ac = false;
    state.seatHeating.driver = b.tempC < 12 ? 1 : 0;
    state.steeringWheelHeater = false;
    state.ev.thermalStrategy = '电驱余热回收';
    state.ev.control.thermalMode = '低耗保底';
  } else {
    state.ev.sceneMode = '日常通勤护航';
    state.ev.motor.mode = '舒适';
    state.ev.control.regenLevel = b.tempC < 8 ? 1 : 2;
    b.chargeLimit = spec.dailySocLimit;
    state.chargeLimit = spec.dailySocLimit;
    b.preconditioning = false;
    state.preconditioning = false;
    state.ev.v2lEmergency = false;
    state.ac = true;
    state.acTemp = 24;
    state.acMode = 'cool';
    state.acFan = 2;
    state.ev.thermalStrategy = '自动恒温';
    state.ev.control.thermalMode = '恒温';
  }
  recomputeEv(state);
  return state.ev.sceneMode;
}
export function applyCrossClimateStage(state, stageId = 'hefei') {
  const b = state.ev.battery;
  const sim = simulateCrossClimateJourney(b.chemistry || 'NCM', b.health ?? 96);
  const st = sim.stages.find((x) => x.id === stageId) || sim.stages[0];
  state.ev.crossClimateStage = st.id;
  b.ambientTempC = st.ambientC;
  b.tempC = st.managedCellC;
  b.tempMinC = Math.round((st.managedCellC - 0.9) * 10) / 10;
  b.tempMaxC = Math.round((st.managedCellC + 1.0) * 10) / 10;
  b.preconditioning = st.ambientC < 0;
  state.preconditioning = b.preconditioning;
  if (st.ambientC <= 0) {
    state.ev.control.regenLevel = 1;
    state.ev.thermalStrategy = '优先保电池预热';
    state.ev.control.thermalMode = st.action;
    state.seatHeating.driver = 2;
    state.steeringWheelHeater = true;
    state.acFan = 1;
  } else if (st.ambientC <= 10) {
    state.ev.control.regenLevel = 2;
    state.ev.thermalStrategy = '电驱余热回收';
    state.ev.control.thermalMode = st.action;
  } else {
    state.ev.thermalStrategy = '自动恒温';
    state.ev.control.thermalMode = st.action;
  }
  recomputeEv(state);
  return st;
}
export function applyCharging(state) {
  const ev = state.ev; if (!ev || !ev.battery.charging || !ev.chargeStartedAt) return;
  const elapsedMin = (Date.now() - ev.chargeStartedAt) / 60000;
  const soc = Math.min(ev.battery.chargeLimit || 80, (ev.chargeStartSoc ?? ev.battery.soc) + elapsedMin * 0.22);
  ev.battery.soc = Math.round(soc * 10) / 10;
  state.batteryPct = ev.battery.soc;
  if (ev.battery.soc >= (ev.battery.chargeLimit || 80)) { ev.battery.charging = false; state.charging = false; }
}
export function recomputeEv(state) {
  const ev = state.ev; if (!ev) return;
  applyCharging(state);
  const seatKw = Object.values(state.seatHeating || {}).reduce((a, v) => a + (v || 0) * 0.15, 0);
  const acKw = state.ac ? ((state.acMode === 'cool' ? 1.1 : 1.4) + 0.05 * (state.acFan || 0)) : 0;
  const accessoryKw = Math.round((acKw + seatKw + (state.steeringWheelHeater ? 0.1 : 0) + (state.purifier ? 0.05 : 0)) * 100) / 100;
  const mode = ev.motor.mode || '舒适';
  const base = MODE_BASE[mode] ?? 13.2;
  const regen = ev.control.regenLevel || 0;
  const cons = Math.max(8, Math.round((base + accessoryKw * 1.2 - regen * 0.4) * 10) / 10);
  const rangeKm = Math.max(0, Math.round(ev.battery.soc / 100 * EV_BATTERY_KWH / cons * 100));
  ev.accessoryKw = accessoryKw;
  ev.liveKw = Math.round((0.3 + accessoryKw) * 100) / 100;
  ev.control.consumptionKwh100 = cons;
  ev.battery.rangeKm = rangeKm;
  ev.motor.powerKw = Math.round((0.6 + (mode === '运动' ? 0.4 : mode === '经济' ? -0.2 : 0)) * 10) / 10;
  ev.motor.torqueNm = MODE_TORQUE[mode] ?? 310;
  state.rangeKm = rangeKm; state.batteryPct = ev.battery.soc;
  if (ev.battery.charging) {
    ev.chargePowerKw = 7;
    ev.chargeEtaMin = Math.max(0, Math.round(((ev.battery.chargeLimit || 80) - ev.battery.soc) / 100 * EV_BATTERY_KWH / 7 * 60));
  } else { ev.chargePowerKw = 0; ev.chargeEtaMin = 0; }
  // 电化学模型实时重算：三电屏全部数据（OCV/内阻/真实续航/析锂/补能/老化）都从这里来
  const ec = computeBatteryPhysics(state);
  ev.electrochem = ec;
  ev.crossClimate = simulateCrossClimateJourney(ev.battery.chemistry || 'NCM', ev.battery.health ?? 96);
  ev.battery.rIntMohm = ec.rIntMohm;
  ev.battery.ocvPackV = ec.ocvPackV;
  ev.battery.voltage = ec.terminalVoltV;
  ev.battery.realRangeKm = ec.realRangeKm;
}
// 方案算账：出发可用能量 − 路上耗电 → 到站剩多少电 → 按方案电耗折算剩多少公里
// 保留常温表显基准（确保 218/253/251 精确一致），同时输出电化学温阻修正真实续航与寿命评级
export function planArrival(distKm, soc, label, state = null) {
  const cons = (PLAN_EV[label] || PLAN_EV['舒适']).cons;
  const energy = soc / 100 * EV_BATTERY_KWH;
  const used = distKm * cons / 100;
  const left = Math.max(0, energy - used);
  const remaining = Math.max(0, Math.round(left / cons * 100));
  const r1 = (v) => Math.round(v * 10) / 10;

  // 电化学温阻与寿命修正
  const b = state?.ev?.battery || {};
  const chem = b.chemistry || 'NCM';
  const rawTempC = Number.isFinite(Number(b.tempC)) ? Number(b.tempC) : 24;
  // 护电池方案在低温下会自动协同电池预热至 18°C 活性区并限制强回收，避免低温容量锁止与析锂
  const effTempC = (label === '护电池' && rawTempC < 16) ? Math.min(20, rawTempC + 14) : rawTempC;
  const soh = b.health ?? 96;
  const cRate = label === '舒适' ? 0.36 : label === '护电池' ? 0.26 : 0.30;
  const cap = computeEffectiveCapacityFactor(effTempC, cRate, soh, chem);
  const res = computeInternalResistanceMohm(effTempC, soc, soh, chem);
  const polExtra = Math.max(0, (res.rRatio - 1) * (label === '舒适' ? 1.55 : label === '护电池' ? 0.75 : 1.15));
  const realCons = r1(cons + polExtra);
  const realEnergy = r1(energy * cap.netCapFactor * (soh / 96));
  const preheatKwh = (label === '护电池' && rawTempC < 10) ? 0.45 : 0;
  const realUsed = r1(distKm * realCons / 100 + preheatKwh);
  const realLeft = Math.max(0, r1(realEnergy - realUsed));
  const realRemaining = Math.max(0, Math.round(realLeft / realCons * 100));

  let wearGrade = '低损耗';
  if (label === '护电池') {
    wearGrade = '极低损耗';
  } else if (rawTempC < 5 && label === '舒适') {
    wearGrade = '高损耗（低温高极化）';
  } else if (rawTempC > 38 && label === '舒适') {
    wearGrade = '中损耗（高温应力）';
  } else if (rawTempC < 10) {
    wearGrade = '中损耗';
  }
  const tempMatch = (effTempC >= 18 && effTempC <= 35) ? '黄金温窗匹配' : (rawTempC < 10 ? '低温阻抗受限' : '高温液冷介入');

  return {
    cons,
    realCons,
    energyKwh: r1(energy),
    realEnergyKwh: realEnergy,
    usedKwh: r1(used),
    realUsedKwh: realUsed,
    leftKwh: r1(left),
    realLeftKwh: realLeft,
    remainingKm: remaining,
    realRemainingKm: realRemaining,
    wearGrade,
    tempMatch,
  };
}
// 轮次号单调递增：归档后也不重复（归档轮数 + 当前轮数 + 1）
export function nextTurnN(memory) {
  const archived = memory.archivedTotal ?? (memory.archive || []).reduce((a, x) => a + (x.count || 0), 0);
  return archived + (memory.turns || []).length + 1;
}
export function applyPlanEv(plans, distKm, soc, state = null) {
  return plans.map((pl) => {
    const a = planArrival(distKm, soc, pl.label, state);
    return {
      ...pl,
      remaining_km: a.remainingKm,
      real_remaining_km: a.realRemainingKm,
      wear_grade: a.wearGrade,
      temp_match: a.tempMatch,
      evBill: a,
    };
  });
}
export function etaFor(minutes) {
  const t = new Date(Date.now() + (minutes || 0) * 60000);
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t);
}
export function selectedStrategyOf(context = {}) {
  return context.strategy || '智能推荐';
}
export function reachabilityNote(state, distanceKm) {
  const cons = state.ev?.control?.consumptionKwh100 ?? 13.2;
  const need = Math.round(distanceKm * cons / 100 * 10) / 10;
  const have = Math.round(state.ev.battery.soc / 100 * EV_BATTERY_KWH * 10) / 10;
  if (have < need * 1.2) return `提醒：电量不太够直达（需要约 ${need} kWh，现有 ${have} kWh），建议先充电，或选省电方案。`;
  return '';
}
// ---- 目的地名清洗（v0.2.3）：句尾标点、别名映射都在这里 ----
// 根因：之前拿带“。”的原串（“合肥大学。”）去精确比对目的地名，
// 列表里明明有“合肥大学”也报没有；“附近的充电桩”“最近的高速”
// 也没有任何映射，全掉进“没有这个目的地”。
export function cleanDestName(raw) {
  let s = String(raw || '').trim().replace(/^[到去]+/, '').replace(/[。．，、！？；：·.…\s]+$/g, '').replace(/(?:一下|吧|好吗|好不好)+$/g, '').trim();
  if (!s) return '';
  const compact = s.replace(/\s+/g, '');
  if (/^(?:(?:附近|最近)的?|找(?:一个|个))?(?:充电桩|充电站)$/.test(compact)) return '充电站';
  if (/^(?:(?:附近|最近)的?)?(?:高速|高速入口)$/.test(compact)) return '高速入口';
  if (/^(?:合肥)?(?:新桥)?机场$/.test(compact)) return '合肥新桥机场';
  if (/^(?:合肥)?南站$/.test(compact)) return '合肥南站';
  if (/合肥大学/.test(s)) return '合肥大学';
  if (/大众.*中心|智能电动/.test(s)) return '大众智能电动汽车中心';
  return s;
}

// ---- 路线：高德真实路线（有 Key 时）→ 内置 Mock 路线（没 Key 时） ----
// 内置路线按合肥真实地名和道路走向编（合肥大学翡翠湖校区出发），不是直线；
// 每种策略（智能推荐/高速优先/不走高速/躲避拥堵/少收费）有自己的距离、时间、途经道路和折线点列。
const STRATEGY_AMAP = { '智能推荐': 0, '高速优先': 0, '不走高速': 3, '躲避拥堵': 4, '少收费': 1 };
const STRATEGY_MOD = {
  '高速优先': { dist: 1.33, min: 0.88, shift: -18 },
  '不走高速': { dist: 1.08, min: 1.2, shift: 14 },
  '躲避拥堵': { dist: 1.15, min: 1.12, shift: 22 },
  '少收费': { dist: 1.04, min: 1.15, shift: 8 },
};
function projectAmapPolyline(polyline) {
  const coordinates = [];
  for (const seg of String(polyline || '').split(';')) {
    const [lng, lat] = seg.split(',').map(Number);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
    coordinates.push([lng, lat]);
  }
  if (!coordinates.length) return [];
  const lngs = coordinates.map(([lng]) => lng);
  const lats = coordinates.map(([, lat]) => lat);
  const minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats);
  const spanLng = Math.max(maxLng - minLng, 0.0001);
  const spanLat = Math.max(maxLat - minLat, 0.0001);
  const scale = Math.min(720 / spanLng, 480 / spanLat);
  const centerLng = (minLng + maxLng) / 2, centerLat = (minLat + maxLat) / 2;
  const pts = coordinates.map(([lng, lat]) => [
    Math.round(400 + (lng - centerLng) * scale),
    Math.round(280 - (lat - centerLat) * scale),
  ]);
  if (pts.length > 14) return pts.filter((_, i) => i % Math.ceil(pts.length / 14) === 0 || i === pts.length - 1);
  return pts;
}
export async function routeFor(destination, strategy, settings = {}, context = {}) {
  destination = cleanDestName(destination);
  const strat = STRATEGY_AMAP[strategy] !== undefined ? strategy : '智能推荐';
  const mock = mockRouteFor(destination, strat);
  if (context.offline || !settings.amapWebKey) return { ok: !!mock, ...(mock || {}), note: mock ? '内置路线' : '没有这个目的地' };
  const diag = await amapTest(settings.amapWebKey, destination, strat, context);
  if (diag.ok && diag.route) {
    const route = diag.route;
    return { ok: true, ...route, points: route.points.length >= 2 ? route.points : (mock?.points || []) };
  }
  const failed = (diag.steps || []).find((s) => !s.ok);
  const diagnosis = failed ? `${failed.step}失败：${failed.detail}` : '高德没调通';
  return { ok: !!mock, ...(mock || {}), note: '高德没调通，用内置路线', diagnosis };
}
// ---- 高德 / Tavily 连通诊断（v0.2.4）：导航 Key 调不通时，必须说清哪一步断的 ----
// tang 原话：“写个调用导航 API 的小程序很简单”——诊断分步走，每步记 HTTP 状态、
// 高德 status/info/infocode；失败原因直说，不猜、不吞。Key 只进请求体/URL，
// 绝不进 steps、日志与返回值；独立小脚本见 tools/test_amap.mjs。
const AMAP_INFOCODE_HINT = {
  '10001': 'Key 无效：请确认是高德开放平台 lbs.amap.com 申请的 Web 服务 Key（不是 JS API Key），且已开通地理编码与路径规划服务',
  '10002': '请求的服务不存在：这个 Key 可能没开通对应服务',
  '10003': '今日调用量超限：免费额度用完了，明天再试或升级',
  '10004': '访问过于频繁：等一会儿再试',
  '10008': 'IP 不在白名单：去高德开放平台把当前出口 IP 加进白名单',
  '10009': '域名不在白名单：去高德开放平台检查域名白名单',
  '10012': '权限不足：这个 Key 没开通对应服务的权限',
  '10013': '安全码不对：检查 Key 与安全码是否配对',
  '10016': 'IP 调用量超限：换个网络或等明天',
};
export async function amapTest(amapKey, destination = '合肥南站', strategy = '智能推荐', context = {}) {
  const dest = cleanDestName(destination);
  if (!amapKey) return { ok: false, reason: 'no_key', steps: [{ step: '读 Key', ok: false, detail: '没填高德 Web 服务 Key：设置页→高德导航，填 lbs.amap.com 免费申请的 Key' }] };
  const steps = [{ step: '读 Key', ok: true, detail: '已读到 Key（不显示）' }];
  if (context.offline) return { ok: false, reason: 'offline', steps: [...steps, { step: '联网检查', ok: false, detail: '离线模式，未发请求；联网后再测' }] };
  const key = encodeURIComponent(amapKey);
  const strat = STRATEGY_AMAP[strategy] !== undefined ? strategy : '智能推荐';
  // 第 1 步：地理编码（地名→经纬度）
  let loc;
  try {
    const g = await fetch(`https://restapi.amap.com/v3/geocode/geo?key=${key}&address=${encodeURIComponent(dest)}`, { signal: AbortSignal.timeout(8000) });
    const gj = await g.json().catch(() => null);
    loc = gj?.geocodes?.[0]?.location;
    if (!loc) {
      const code = String(gj?.infocode || '');
      const detail = `地理编码没返回坐标（HTTP ${g.status}，高德 status=${gj?.status ?? '未知'}，info=${gj?.info || '无返回'}，infocode=${code || '未知'}）`;
      steps.push({ step: '地理编码', ok: false, http: g.status, amapStatus: gj?.status, info: gj?.info, infocode: code, detail: AMAP_INFOCODE_HINT[code] ? `${detail}。${AMAP_INFOCODE_HINT[code]}` : detail });
      return { ok: false, reason: 'geocode', steps };
    }
    steps.push({ step: '地理编码', ok: true, http: g.status, detail: `${dest} → ${loc}` });
  } catch (e) {
    steps.push({ step: '地理编码', ok: false, detail: `发请求失败：${/abort|timeout/i.test(String(e?.name || e)) ? '8 秒超时（网络不通或高德响应慢）' : '网络不通（DNS/连接失败）'}。检查本机能不能上网，再测一次` });
    return { ok: false, reason: 'network', steps };
  }
  // 第 2 步：驾车路线
  try {
    const r = await fetch(`https://restapi.amap.com/v3/direction/driving?key=${key}&origin=117.28,31.86&destination=${loc}&strategy=${STRATEGY_AMAP[strat]}&extensions=base`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json().catch(() => null);
    const path0 = j?.route?.paths?.[0];
    if (!path0) {
      const code = String(j?.infocode || '');
      const detail = `驾车路线没返回路径（HTTP ${r.status}，高德 status=${j?.status ?? '未知'}，info=${j?.info || '无返回'}，infocode=${code || '未知'}）`;
      steps.push({ step: '驾车路线', ok: false, http: r.status, amapStatus: j?.status, info: j?.info, infocode: code, detail: AMAP_INFOCODE_HINT[code] ? `${detail}。${AMAP_INFOCODE_HINT[code]}` : detail });
      return { ok: false, reason: 'route', steps };
    }
    const stepsArr = path0.steps || [];
    const poly = stepsArr.map((st) => st.polyline).filter(Boolean).join(';');
    const points = projectAmapPolyline(poly);
    // v0.2.6 M4：除了投到 Mock SVG 上的 points，再留一份原始经纬度 lnglat（[lng, lat]，
    // 最多 40 个点）给地图页的高德 JS API 画真实路线——points 是示意坐标，画不出真底图。
    const lnglat = String(poly || '').split(';').map((seg) => seg.split(',').map(Number)).filter(([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat));
    const lnglatCapped = lnglat.length > 40 ? lnglat.filter((_, i) => i % Math.ceil(lnglat.length / 40) === 0 || i === lnglat.length - 1) : lnglat;
    const roads = stepsArr.map((st) => st.road).filter(Boolean).slice(0, 6);
    const distanceKm = Math.round(Number(path0.distance) / 1000);
    const minutes = Math.round(Number(path0.duration) / 60);
    steps.push({ step: '驾车路线', ok: true, http: r.status, detail: `${distanceKm} 公里，约 ${minutes} 分钟，${roads.slice(0, 3).join('→') || '已算出路线'}` });
    return { ok: true, reason: '', steps, route: { source: 'amap', destination: dest, distanceKm, minutes, eta: etaFor(minutes), origin: '合肥大学', waypoints: roads.slice(1, 4), points, lnglat: lnglatCapped, roads, strategy: strat } };
  } catch (e) {
    steps.push({ step: '驾车路线', ok: false, detail: `发请求失败：${/abort|timeout/i.test(String(e?.name || e)) ? '8 秒超时（网络不通或高德响应慢）' : '网络不通'}。检查本机能不能上网，再测一次` });
    return { ok: false, reason: 'network', steps };
  }
}
export async function tavilyTest(tavilyKey, query = '合肥天气', context = {}) {
  if (!tavilyKey) return { ok: false, reason: 'no_key', steps: [{ step: '读 Key', ok: false, detail: '没填 Tavily Key：设置页→实时搜索，填 tavily.com 免费申请的 Key' }] };
  const steps = [{ step: '读 Key', ok: true, detail: '已读到 Key（不显示）' }];
  if (context.offline) return { ok: false, reason: 'offline', steps: [...steps, { step: '联网检查', ok: false, detail: '离线模式，未发请求；联网后再测' }] };
  try {
    const r = await fetch('https://api.tavily.com/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ api_key: tavilyKey, query, max_results: 1, search_depth: 'basic' }), signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.results?.length) {
      const detail = `搜索没返回结果（HTTP ${r.status}${j?.detail ? `，${j.detail}` : ''}）${r.status === 401 ? '。Key 无效或过期：去 tavily.com 重新申请' : r.status === 429 ? '。调用太频繁：等一会儿再试' : ''}`;
      steps.push({ step: '发搜索请求', ok: false, http: r.status, detail });
      return { ok: false, reason: r.status === 401 ? 'bad_key' : 'search', steps };
    }
    const top = j.results[0];
    steps.push({ step: '发搜索请求', ok: true, http: r.status, detail: `搜到结果，首条：${(top.title || top.url || '').slice(0, 40)}` });
    return { ok: true, reason: '', steps, sample: { title: top.title || '', url: top.url || '' } };
  } catch (e) {
    steps.push({ step: '发搜索请求', ok: false, detail: `发请求失败：${/abort|timeout/i.test(String(e?.name || e)) ? '10 秒超时' : '网络不通'}。检查本机能不能上网，再测一次` });
    return { ok: false, reason: 'network', steps };
  }
}
export function mockRouteFor(destination, strategy = '智能推荐') {
  destination = cleanDestName(destination);
  const routes = MOCK.mock_routes || {};
  const base = routes[destination];
  const dest = (MOCK.destinations || []).find((d) => d.name === destination);
  if (!base && !dest) return null;
  const mk = (distanceKm, minutes, roads, waypoints, points) => ({
    source: 'mock', destination, distanceKm, minutes, eta: etaFor(minutes),
    origin: '合肥大学', waypoints, points, lnglat: [], roads, strategy,
  });
  if (base) {
    const s = base.strategies?.[strategy];
    if (s) return mk(s.distanceKm, s.minutes, s.roads, s.waypoints, s.points);
    const s0 = base.strategies?.['智能推荐'];
    if (s0) {
      const mod = STRATEGY_MOD[strategy] || { dist: 1, min: 1, shift: 0 };
      const pts = s0.points.map(([x, y], i) => (i === 0 || i === s0.points.length - 1) ? [x, y] : [x + mod.shift, y - mod.shift]);
      return mk(Math.round(s0.distanceKm * mod.dist * 10) / 10, Math.round(s0.minutes * mod.min), s0.roads, s0.waypoints, pts);
    }
  }
  // 没给这个目的地编专线：按距离合成一条带弯折的折线（不画直线），策略只改距离/时间
  const dKm = dest.distance_km, mins = dest.minutes;
  const mod = STRATEGY_MOD[strategy] || { dist: 1, min: 1, shift: 0 };
  const mid = [400 + (mod.shift || 0), 300 - (mod.shift || 0)];
  return mk(Math.round(dKm * mod.dist * 10) / 10, Math.round(mins * mod.min), ['主干道'], [], [[120, 470], [mid[0], mid[1]], [660, 140]]);
}
// ---- 分层记忆（v0.2.0）：短期 50 轮原文 + 长期事实（分类）+ 情景 + 归档摘要 ----
// 思路来源（只借鉴思路，不抄代码）：Qwen-Audio-Agent 技术报告 arXiv:2609.25195（跨会话持久记忆、
// VoiceMem 语义记忆）；yancent-dao/cockpit-agent-sim（快慢双层：本地快路径 + 云端慢路径）；
// SuperdeMan/cockpit-agent（https://github.com/SuperdeMan/cockpit-agent，Apache-2.0，
// 云边协同：LLM 只负责理解规划，确定性执行在本地）；
// nalziori/in-cabin-voice-agent（本地确定性执行、相对值本地解析、安全门）；
// TencentDB Agent Memory（L0 原始记录 / L1 原子事实 / L2 场景块 / L3 人物画像四层）。
// v0.2.4 从 SuperdeMan/cockpit-agent 借鉴的三点（思路借鉴，按我们单文件本地架构重写，未照搬代码）：
// ① memory/revision.py CA2-15 S3a——一个维度只保留一个现行值，显式陈述胜出，推断/疑问永不
//    覆盖显式（setFact 写库层设防 + setFactInferred + factsMeta 出处标记）；
// ② memory/extract.py _PRED_CANON——谓词别名归一到 canonical（RECALL_ALIASES：多种问法归一
//    到同一个事实 key 再查库，存得下就一定召得回）；
// ③ runtime/session_facts.py + effect_evidence——执行证据分开记（回执/状态满足/观测归属/已核实），
//    动作前就满足的不算这次办成的（wasAlreadySatisfied + describeToolCall 本来就… + 收据 already）。
export const FACT_CATS = { name: 'persona', coldSensitive: 'persona', heatSensitive: 'persona', allergy: 'persona', allergySource: 'persona', tripType: 'persona', destination: 'destination', music: 'music', hobby: 'persona', pet: 'persona', petName: 'persona', petColor: 'persona', petLikes: 'persona', petAge: 'persona', petLike: 'persona', peopleLike: 'persona', habit: 'habit', personality: 'persona', bodyTrait: 'persona', job: 'persona', plan: 'habit', address: 'persona', workplace: 'persona', school: 'persona', food: 'persona', tempPref: 'temperature', seatHeatPref: 'habit', driveModePref: 'habit', volumePref: 'habit' };
export const FACT_LABELS = { name: '名字', coldSensitive: '怕冷', heatSensitive: '怕热', allergy: '过敏', allergySource: '过敏源', tripType: '出行类型', destination: '常去目的地', music: '最喜欢的音乐', hobby: '爱好', pet: '宠物', petName: '宠物名字', petColor: '宠物颜色', petLikes: '宠物喜好', petAge: '宠物年龄', petLike: '喜欢养的宠物', peopleLike: '喜欢的人', habit: '习惯', personality: '性格', bodyTrait: '身体特征', job: '职业', plan: '计划', address: '住址', workplace: '工作地点', school: '学校', food: '爱吃', tempPref: '习惯温度', seatHeatPref: '座椅加热偏好', driveModePref: '驾驶模式偏好', volumePref: '音量偏好' };
export function factLabel(key) { return FACT_LABELS[key] || key; }
// 记忆修订（借鉴 SuperdeMan/cockpit-agent memory/revision.py CA2-15 S3a）：
// 一个维度只保留一个现行值；新的显式陈述替换旧值；推断/疑问永不覆盖显式陈述。
// 2026-12-03 v0.2.3 的事故正是反例——提问句“我喜欢听谁的歌曲？”被当成陈述抽取，
// 把“谁”存成歌手，覆盖了之前存的“薛之谦”。所以写库这一层本身就要设防：
// 疑问词值（谁/哪/什么/多少/怎么/为什么/如何）永远写不进事实库，哪怕上层 guard 漏了也不行。
const QUESTION_VALUE_RE = /谁|哪|什么|多少|怎么|为什么|如何|是不是|是否/;
export function setFact(memory, key, value, round, provenance = 'user_stated') {
  memory.facts = memory.facts || {};
  memory.factsLog = memory.factsLog || [];
  memory.factsMeta = memory.factsMeta || {};
  const v = typeof value === 'string' ? cleanFactVal(value) : value;
  if (typeof v === 'string' && (v === '' || QUESTION_VALUE_RE.test(v))) return false;
  if (v === undefined || v === null) return false;
  const old = memory.facts[key];
  memory.facts[key] = v;
  memory.factsMeta[key] = { provenance, round: round || memory.turns.length + 1, at: new Date().toISOString() };
  memory.factsLog.push({ key, label: factLabel(key), category: FACT_CATS[key] || 'habit', value: v, old: old === undefined ? null : old, round: round || memory.turns.length + 1, at: new Date().toISOString(), provenance });
  if (memory.factsLog.length > 100) memory.factsLog = memory.factsLog.slice(-100);
  return true;
}
// 推断写入：只有当该维度还没有显式陈述时才能写；已有显式值时推断一律不覆盖。
// （revision.py 原判据：“已有显式条目时推断不写入，没有时替换全部现行推断”。）
// 派生值（比如“爱吃 X”推出的爱好“吃 X”）走这里，不走 setFact。
export function setFactInferred(memory, key, value, round) {
  const meta = (memory.factsMeta || {})[key];
  if (meta && meta.provenance === 'user_stated') return false;
  return setFact(memory, key, value, round, 'inferred');
}
export function addEpisode(memory, kind, summary, round) {
  memory.episodes = memory.episodes || [];
  memory.episodes.unshift({ id: Date.now(), kind, summary, round: round || memory.turns.length + 1, at: new Date().toISOString() });
  if (memory.episodes.length > 20) memory.episodes = memory.episodes.slice(0, 20);
}
export function archiveOldTurns(memory) {
  memory.archive = memory.archive || [];
  if (memory.turns.length <= 50) return;
  const overflow = memory.turns.slice(0, memory.turns.length - 50);
  const counts = { 温度: 0, 目的地: 0, 音乐: 0, 车控: 0, 规划: 0, 其他: 0 };
  for (const t of overflow) {
    const s = (t.input || '') + (t.text || '');
    if (/度|空调|温度/.test(s)) counts['温度']++;
    else if (/去|导航|目的地|合肥/.test(s)) counts['目的地']++;
    else if (/音乐|放|歌/.test(s)) counts['音乐']++;
    else if (/灯|窗|门|座椅/.test(s)) counts['车控']++;
    else if (/规划|方案/.test(s)) counts['规划']++;
    else counts['其他']++;
  }
  const parts = Object.entries(counts).filter(([, v]) => v > 0).map(([k, v]) => `${k}${v}次`);
  const first = overflow[0], last = overflow[overflow.length - 1];
  memory.archivedTotal = (memory.archivedTotal || 0) + overflow.length;
  memory.archive.push({
    rounds: `${first.n}-${last.n}`, count: overflow.length,
    summary: `第 ${first.n}–${last.n} 轮摘要（共 ${overflow.length} 轮）：${parts.join('、')}；首问“${(first.input || '').slice(0, 24)}”`,
    at: new Date().toISOString(),
  });
  if (memory.archive.length > 10) memory.archive = memory.archive.slice(-10);
  memory.turns = memory.turns.slice(-50);
}
export function searchMemory(memory, query) {
  const q = String(query || '').replace(/[？?！!。，、\s]/g, '');
  const chars = [...new Set(q.split(''))].filter((c) => c.trim());
  const score = (s) => {
    let sc = 0;
    for (const c of chars) if (s.includes(c)) sc++;
    return sc;
  };
  const hits = (memory.turns || []).map((t) => ({ turn: t, sc: score((t.input || '') + (t.text || '')) }))
    .filter((x) => x.sc >= 2).sort((a, b) => b.sc - a.sc).slice(0, 3);
  const arch = (memory.archive || []).map((a) => ({ arch: a, sc: score(a.summary || '') }))
    .filter((x) => x.sc >= 2).sort((a, b) => b.sc - a.sc).slice(0, 2);
  return { hits, arch };
}
export function groupedFacts(memory) {
  const f = (memory && memory.facts) || {};
  const out = { persona: [], destination: [], temperature: [], music: [], habit: [] };
  const log = memory.factsLog || [];
  const latestRound = {};
  for (const e of log) latestRound[e.key] = e.round;
  for (const [key, value] of Object.entries(f)) {
    if (key.startsWith('music_')) continue;
    const cat = FACT_CATS[key] || 'habit';
    out[cat].push({ key, label: factLabel(key), value: typeof value === 'boolean' ? (value ? '是' : '否') : String(value), round: latestRound[key] || null });
  }
  return out;
}
export function memorySummary(memory) {
  const archived = memory.archivedTotal ?? (memory.archive || []).reduce((a, x) => a + (x.count || 0), 0);
  return { turns: (memory.turns || []).length, facts: Object.keys(memory.facts || {}).filter((k) => !k.startsWith('music_')).length, episodes: (memory.episodes || []).length, archivedTurns: archived, archiveEntries: (memory.archive || []).length };
}

// ---- 本机记忆快查索引（v0.2.3）：启动时事实库全量读进内存，
// 按类别/关键词建索引存在 WeakMap 里（不写进 memory.json、不污染序列化），
// 问回时本地直接查字典，0 次大模型调用、不联网，毫秒级回。
// 事实变了（setFact / 归档）就按 factsLog 长度失效重建，索引永远是新的。
const _memIndex = new WeakMap();
export function buildMemoryIndex(memory) {
  const f = (memory && memory.facts) || {};
  const logLen = (memory.factsLog || []).length;
  const cached = _memIndex.get(memory);
  if (cached && cached.logLen === logLen && cached.factCount === Object.keys(f).length) return cached.index;
  const byKey = new Map(Object.entries(f));
  const byCategory = new Map();
  const byKeyword = new Map();
  for (const [key, value] of Object.entries(f)) {
    const cat = FACT_CATS[key] || 'habit';
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(key);
    const words = `${factLabel(key)}${key}${String(value)}`.replace(/[。．，、！？；：·\s]/g, '');
    for (let i = 0; i < words.length; i++) {
      for (let j = i + 2; j <= Math.min(words.length, i + 6); j++) {
        const w = words.slice(i, j);
        if (!byKeyword.has(w)) byKeyword.set(w, []);
        if (!byKeyword.get(w).includes(key)) byKeyword.get(w).push(key);
      }
    }
  }
  const index = { byKey, byCategory, byKeyword };
  _memIndex.set(memory, { index, logLen, factCount: Object.keys(f).length });
  return index;
}
// 从索引里按属性名/关键词找事实：先精确 key，再按标签，再按值里含关键词；找不到就返回 null，老实说没记住，不编。
export function recallFact(memory, attr) {
  const a = String(attr || '').trim().replace(/[。．，、！？\s]+$/g, '');
  if (!a) return null;
  const idx = buildMemoryIndex(memory);
  if (idx.byKey.has(a)) return { key: a, label: factLabel(a), value: idx.byKey.get(a) };
  for (const [key, value] of idx.byKey) {
    if (factLabel(key) === a || key === a) return { key, label: factLabel(key), value };
  }
  const keys = idx.byKeyword.get(a) || [];
  if (keys.length) { const key = keys[0]; return { key, label: factLabel(key), value: idx.byKey.get(key) }; }
  for (const [key, value] of idx.byKey) {
    if (typeof value === 'string' && (value.includes(a) || a.includes(value))) return { key, label: factLabel(key), value };
  }
  return null;
}
export function cleanFactVal(v) {
  return String(v || '').replace(/^(是|叫|为)/, '').replace(/[。．，、！？；：·\s]+$/g, '').replace(/^[的]+/, '').trim();
}
// 对话开始前先读库：把已记住的事实拼成一句话，带进大模型上下文再回答；
// 没记住的不要编，大模型也要按这句答，答不上来就老实说没记住。
export function factsSummaryText(memory) {
  const f = (memory && memory.facts) || {};
  const parts = [];
  for (const [k, v] of Object.entries(f)) {
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'boolean') { if (v) parts.push(`${factLabel(k)}：是`); continue; }
    parts.push(`${factLabel(k)}：${v}`);
  }
  return parts.join('；');
}
// ---- 召回别名归一（借鉴 SuperdeMan/cockpit-agent memory/extract.py _PRED_CANON）----
// 教训：大模型/手写分支每次自由造词，同一个事实就有多种问法，问法没进分支就召不回
// （v0.2.3 的“我喜欢听谁的歌曲？”就是这么漏网的）。所以问法全部归一到同一个
// canonical key 再查库：只加别名，不新增事实 key，存得下就一定召得回。
// 问法表是召回的唯一真相源——新问法只往这里加，不再各处另写分支。
export const RECALL_ALIASES = {
  music: ['我喜欢听谁的歌', '我喜欢听谁的歌曲', '我喜欢听谁的音乐', '我最喜欢的歌手是谁', '我喜欢的歌手是谁', '我喜欢谁的歌', '我喜欢谁的歌曲', '我喜欢谁的音乐', '我爱听谁唱歌', '我的偶像歌手是谁', '我喜欢听谁', '我喜欢听谁唱歌'],
  petLike: ['我喜欢养什么样的宠物', '我喜欢养什么宠物', '我喜欢养什么', '我想养什么宠物', '我想养什么样的宠物'],
  peopleLike: ['我喜欢什么样的人', '我喜欢哪种人', '我喜欢什么人', '我喜欢怎样的人'],
  habit: ['我有什么习惯', '我的习惯是什么', '我有什么样的习惯'],
  personality: ['我的性格怎么样', '我性格怎么样', '我的性格是什么', '我是什么性格'],
  bodyTrait: ['我的身体特征是什么', '我的身体特征', '我身体有什么特征'],
  name: ['我叫什么', '我的名字是什么', '我的名字叫什么', '你知道我叫什么'],
  hobby: ['我的爱好是什么', '我的爱好是', '我有什么爱好'],
};
export function matchRecallAlias(text) {
  const t = String(text || '');
  for (const [key, phrases] of Object.entries(RECALL_ALIASES)) {
    for (const p of phrases) if (t.includes(p)) return key;
  }
  return null;
}
// 命中别名即返回 {key, value}；问法命中但库里没值时 value 为 null——调用方必须老实说没记住，不编。
export function recallByAlias(memory, text) {
  const key = matchRecallAlias(text);
  if (!key) return null;
  const v = (memory.facts || {})[key];
  return { key, label: factLabel(key), value: (v === undefined || v === null || v === '') ? null : v };
}
export function factAnswer(key, value, memory) {
  const v = String(value);
  switch (key) {
    case 'music': return `你喜欢听${v}的歌。`;
    case 'petLike': return `你喜欢养${v}。`;
    case 'peopleLike': return `你喜欢${v.replace(/的人$/, '')}的人。`;
    case 'habit': return `你的习惯是${v}。`;
    case 'personality': return `你的性格${v}。`;
    case 'bodyTrait': return `你的身体特征是${v}。`;
    case 'name': return `你叫${v}。`;
    case 'hobby': return `你的爱好是${v}。`;
    default: return `你的${factLabel(key)}是${v}。`;
  }
}
export function factMissAnswer(key, memory) {
  switch (key) {
    case 'music': return '你还没告诉我你喜欢听谁的歌。';
    case 'petLike': return '你还没告诉我你喜欢养什么样的宠物。';
    case 'peopleLike': return '你还没告诉我你喜欢什么样的人。';
    case 'habit': return '你还没告诉我你有什么习惯。';
    case 'personality': return '你还没告诉我你的性格怎么样。';
    case 'bodyTrait': return '你还没告诉我你的身体特征。';
    case 'name': return '你还没告诉我你的名字。';
    case 'hobby': {
      const m = (memory.facts || {}).music;
      return m ? `你说过喜欢${m}，爱好还没单独说过。` : '你还没告诉我你的爱好。';
    }
    default: return `你还没告诉我你的${factLabel(key)}。`;
  }
}

// v0.2.6 M1：语气词/口头禅不能被切成独立子句——
// “那个，帮我开一下灯呗”按逗号切会多出一个光秃秃的“那个”子句，白白失败一次，
// 还把“共 2 句，办成 1 项”这种半吊子汇总推给用户。修法：切分时先剥掉每段开头的
// 口头禅（嗯/那个/那个啥/我说/哎呀/哎/喂/你好/请问/麻烦/劳驾），剥完是空的整段直接丢掉，
// 不计入子句数、不走规则、不算失败；“麻烦把车窗关上”剥掉“麻烦”照样是有效指令。
const FILLER_PREFIX = /^(?:嗯+|那个啥|那个什么|那个|我说|哎呀|哎|喂|你好|请问|麻烦|劳驾)[，、；。！？\s]*/;
const FILLER_ONLY = /^(?:嗯+|那个啥|那个什么|那个|我说|哎呀|哎|喂|你好|请问|麻烦|劳驾)$/;
export function stripFillers(text) {
  let s = String(text || '').trim();
  let prev = '';
  while (s !== prev) { prev = s; s = s.replace(FILLER_PREFIX, '').trim(); }
  return s;
}
function splitOnZaiIfCompleteClause(seg) {
  // “把温度再调高两度”“将空调再调低一点”“温度再调高2度”中的“再”是副词修饰后续动作，
  // 绝不能切成 ["把温度", "调高两度"]；只有当“再”左侧已经是含完整动作谓语的独立子句时才切分。
  const parts = [];
  let cursor = 0;
  const re = /再(?=[打关开调放播启停把])/g;
  let m;
  while ((m = re.exec(seg)) !== null) {
    const left = seg.slice(cursor, m.index).trim();
    const hasCompleteVerb = /(?:打开|关闭|开启|关掉|关上|调到|调成|调至|调高|调低|设为|设到|设成|放|播放|启动|停止|切换|导航|去|升|降)/.test(left)
      || (/[开关]/.test(left) && !/^(?:把|将|给|让)/.test(left));
    const endsWithBarePrepObj = /(?:把|将|给|让)[^打关开调放播启停切设升降]{0,12}$/.test(left);
    if (left && hasCompleteVerb && !endsWithBarePrepObj) {
      parts.push(left);
      cursor = m.index + 1; // 剥掉连接词“再”
    }
  }
  const tail = seg.slice(cursor).trim();
  if (tail) parts.push(tail);
  return parts;
}
export function splitClauses(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const out = [];
  const segs = s.split(/[，、；。！？\n]+/).map((x) => x.trim()).filter(Boolean);
  for (const seg of segs) {
    const roughSubs = seg.split(/(?:同时|然后|接着|并且|而且|并(?=[打关开调放播启停把]))/).map((x) => x.trim()).filter(Boolean);
    const subs = roughSubs.flatMap((chunk) => splitOnZaiIfCompleteClause(chunk));
    for (const piece of subs) {
      let rest = stripFillers(piece);
      if (!rest || FILLER_ONLY.test(rest)) continue;
      let m;
      while ((m = rest.match(/^(.+?)(?:和|与)(?=(?:打开|关闭|开启|调|放|播放|启动|停止|设置|把))/))) {
        const head = stripFillers(m[1].trim());
        if (head && !FILLER_ONLY.test(head)) out.push(head);
        rest = stripFillers(rest.slice(m[0].length).trim());
      }
      if (rest && !FILLER_ONLY.test(rest)) out.push(rest);
    }
  }
  return out.filter(Boolean);
}
export function shouldSplit(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^(好|好的|确认|是的|可以|办吧|就这样|不用了|取消|算了|别办了)/.test(t)) return false;
  if (/^(不对|纠正一下|其实)/.test(t)) return false; // 纠正句是一句完整的话，不能按逗号切开
  if (/第\s*[一二三四五六七八九十\d]+\s*轮|我刚才让你干嘛|我喜欢什么音乐|我叫什么|我的名字/.test(t)) return false;
  if (/我喜欢|我怕冷|我怕热|我过敏|我通勤|我长途|我常去|我经常去/.test(t)) return false;
  if (/^(我叫|我是|我养|我的|它叫|它是|它喜欢|我对|我计划|我打算|我下周|我住在|我家在|我在|我爱|我常)/.test(t)) return false;
  if (/规划|三套方案|四套方案|选(舒适|省电|健康|护电池)/.test(t)) return false;
  if (/[吗呢吧？]$/.test(t) || /多少|是什么|怎么|为什么/.test(t)) return false;
  return splitClauses(t).length >= 2;
}

const MEMORY_PATH = process.env.COCKPIT_MEMORY_PATH || path.join(__dirname, 'memory.json');
export function loadMemory() {
  try {
    const m = JSON.parse(readFileSync(MEMORY_PATH, 'utf8'));
    if (Array.isArray(m.turns)) {
      m.facts = m.facts || {}; m.factsLog = m.factsLog || []; m.episodes = m.episodes || []; m.archive = m.archive || []; m.dialogState = m.dialogState || {};
      return m;
    }
  } catch {}
  return { turns: [], facts: {}, factsLog: [], episodes: [], archive: [], dialogState: {}, version: 2 };
}
export function saveMemory(m) { try { writeFileSync(MEMORY_PATH, JSON.stringify(m, null, 2), 'utf8'); } catch {} }

export const auditLog = [];
export const tokenLedger = [];
let llmDiagnosis = { attempted: false, host: '', model: '', status: '', ms: 0 };

function receipt(tool, args, state, ok = true, note = '') {
  return {
    receipt: { tool, arguments: args || {} },
    stateSatisfied: ok,
    observation: note || '执行后重查状态确认',
    verified: ok,
    success: ok,
  };
}
function failReceipt(tool, args, reason) {
  return { receipt: { tool, arguments: args || {} }, stateSatisfied: false, observation: reason, verified: true, success: false };
}

// ---- 七道安全门（nalziori 思路，见 ANALYSIS.md §9.1）----
// 门 4 权限三档（yancent-dao 思路）：black 拒绝 / grey 需确认 / colour 直接执行
// 注意：vehicle_closure_control（车门/后备箱）不在灰档里——车是停着的（速度 0），
// 开合车门/后备箱是低风险操作，说完要立刻在车身上看到变化，所以直接执行；
// 打电话仍在灰档，必须确认。充电仍在灰档。
const PERMISSION = {
  black: new Set(['open_trunk_while_driving']),
  grey: new Set(['phone_call', 'vehicle_charging_control']),
};
export function safetyGate(action, state, session) {
  // 门 2：必填值
  if (action.needs && action.needs.some((k) => action.args[k] === undefined || action.args[k] === null || action.args[k] === '')) {
    return { pass: false, reason: `缺必要值：${action.needs.filter((k) => action.args[k] === undefined || action.args[k] === '').join('、')}，请补上再办` };
  }
  // 门 3：数值限幅（支持 0.5°C 步进与整数摄氏度）
  if (action.args.temperature !== undefined) action.args.temperature = Math.round(clamp(action.args.temperature, 16, 32) * 2) / 2;
  if (action.args.volume !== undefined) action.args.volume = clamp(action.args.volume, 0, 100);
  // 门 4：权限
  if (PERMISSION.black.has(action.tool)) return { pass: false, reason: '拒绝：行驶中不能做这个操作' };
  if (PERMISSION.grey.has(action.tool) && !action.confirmed) {
    return { pass: false, needConfirm: true, reason: '需要你确认一下再办' };
  }
  return { pass: true };
}

// 待确认：只存在本地代码，一次性 token，30 秒过期（nalziori / SuperdeMan）
const pending = new Map();
export function makePending(action) {
  const token = `cfm_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
  pending.set(token, { action, expiresAt: Date.now() + 30_000 });
  return token;
}
export function takePending(token) {
  const p = pending.get(token);
  if (!p) return null;
  pending.delete(token);
  if (Date.now() > p.expiresAt) return { expired: true };
  return p;
}
export function latestPending() {
  for (const [token, p] of [...pending.entries()].reverse()) {
    if (Date.now() <= p.expiresAt) return { token, ...p };
    pending.delete(token);
  }
  return null;
}

// ---- 人物画像（默认 + 记忆事实合并；绝不写死假数据，用户说了新的就更新）----
// 默认画像只给“合理起点”：音乐是 tang 点名的四首歌，常去是合肥南站；
// 怕冷/过敏/出行方式默认都是“未说”，只有用户亲口说了才变成“是”。
export const DEFAULT_PROFILE = {
  coldSensitive: false, heatSensitive: false, allergy: false,
  tripType: '通勤',
  music: ['孤勇者', '向云端', '小苹果', '如果爱忘了'],
  favoriteMusic: null,
  destination: '合肥南站',
  name: null, hobby: null, pet: null, petName: null, petColor: null, petLikes: null, petAge: null, job: null, plan: null,
};
export function buildProfile(memory) {
  const f = (memory && memory.facts) || {};
  const p = { ...DEFAULT_PROFILE, music: [...DEFAULT_PROFILE.music] };
  if (f.coldSensitive) p.coldSensitive = true;
  if (f.heatSensitive) p.heatSensitive = true;
  if (f.allergy) p.allergy = true;
  if (f.tripType) p.tripType = f.tripType;
  if (f.destination) p.destination = f.destination;
  if (f.music) { p.favoriteMusic = f.music; p.music = [f.music, ...DEFAULT_PROFILE.music.filter((s) => s !== f.music)]; }
  // v0.2.3：画像栏要显示名字、喜好、宠物这些已记住的事实，不要只显示“— —”
  if (f.name) p.name = f.name;
  if (f.hobby) p.hobby = f.hobby;
  if (f.pet) p.pet = f.pet;
  if (f.petName) p.petName = f.petName;
  if (f.petColor) p.petColor = f.petColor;
  if (f.petLikes) p.petLikes = f.petLikes;
  if (f.petAge) p.petAge = f.petAge;
  if (f.job) p.job = f.job;
  if (f.plan) p.plan = f.plan;
  if (f.allergySource) p.allergySource = f.allergySource;
  // v0.2.4：通用事实进画像（宠物偏好/喜欢的人/习惯/性格/身体特征）
  if (f.petLike) p.petLike = f.petLike;
  if (f.peopleLike) p.peopleLike = f.peopleLike;
  if (f.habit) p.habit = f.habit;
  if (f.personality) p.personality = f.personality;
  if (f.bodyTrait) p.bodyTrait = f.bodyTrait;
  p.facts = { ...f };
  return p;
}
// 按画像调三套方案的 air 文案（只调文案里的温度/循环方式，不动 218/253/251 三个数）：
// 怕冷 → 健康方案温度调高（26 度热风）；过敏 → 健康方案外循环关（改内循环）。
function adjustPlansForProfile(plans, profile) {
  const p = profile || DEFAULT_PROFILE;
  const out = plans.map((x) => ({ ...x }));
  const notes = [];
  if (p.coldSensitive) {
    out[0].air = '空调 24 度暖风（按画像：怕冷）';
    out[1].air = '座椅加热 2 档 + 方向盘加热，空调 24 度低风（按画像：怕冷）';
    out[2].air = '空调 26 度热风，空气净化开（按画像：怕冷）';
    notes.push('怕冷');
  }
  if (p.allergy) {
    out[2].air = p.coldSensitive
      ? '空调 26 度热风，空气净化开，内循环（按画像：怕冷、过敏，外循环关）'
      : '空气净化开，内循环（按画像：过敏，外循环关），PM2.5 降到 40';
    notes.push('过敏');
  }
  return { plans: out, profileNote: notes.length ? `已按你的画像调整（${notes.join('、')}）` : '' };
}

export function tripPlans(destinationName, profile = null, soc = 72, state = null) {
  destinationName = cleanDestName(destinationName) || '合肥南站';
  const dest = (MOCK.destinations || []).find((d) => d.name === destinationName);
  const tempC = state?.ev?.battery?.tempC ?? 24;
  const guardAir = tempC < 10
    ? '座椅+方向盘加热优先，空调低风让电给电池预热至黄金温窗，限制强回收防析锂'
    : tempC > 38
      ? '主动液冷护电池 + 空调 24 度柔风，限制峰值倍率降焦耳热损'
      : '电池 20–35°C 黄金温窗协同 + 平缓扭矩降 I²R 极化热损 + 护寿命上限';
  const guardPlan = { label: '护电池', power_kw: 0.35, remaining_km: 258, air: guardAir };
  if (destinationName === '合肥南站' && MOCK.trip_plans_hefei_south) {
    const t = MOCK.trip_plans_hefei_south;
    const adj = adjustPlansForProfile([t.comfort, t.eco, t.health, guardPlan], profile);
    return { destination: '合肥南站', distanceKm: 12, minutes: 25, plans: applyPlanEv(adj.plans, 12, soc, state), profileNote: adj.profileNote };
  }
  const dist = dest ? dest.distance_km : 12;
  const minutes = dest ? dest.minutes : 25;
  const adj = adjustPlansForProfile([
    { label: '舒适', power_kw: 1.2, remaining_km: Math.round(280 - dist * 5.2), air: '空调 22 度，内循环' },
    { label: '省电', power_kw: 0.28, remaining_km: Math.round(280 - dist * 2.2), air: '座椅加热加方向盘加热，空调低风' },
    { label: '健康', power_kw: 0.6, remaining_km: Math.round(280 - dist * 2.4), air: '空气净化开，外循环新风，PM2.5 降到 40' },
    guardPlan,
  ], profile);
  return { destination: destinationName, distanceKm: dist, minutes, plans: applyPlanEv(adj.plans, dist, soc, state), profileNote: adj.profileNote };
}

// ---- 实时搜索四层（§8.2）：Tavily → DDG Lite → Jina Reader → 维基百科；查不到就老实说 ----
async function fetchText(url, ms = 8000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try { const r = await fetch(url, { signal: c.signal, headers: { 'User-Agent': 'Mozilla/5.0' } }); return await r.text(); }
  finally { clearTimeout(t); }
}
export async function search4layer(query, settings = {}, context = {}) {
  const layers = [];
  if (context.offline) return { layer: 'none', text: `现在没联网，查不到“${query}”的最新消息。`, ok: false, layers: ['offline'] };
  // 第 1 层 Tavily（有 Key 才走）
  if (settings.tavilyKey) {
    try {
      const c = new AbortController(); const t = setTimeout(() => c.abort(), 8000);
      const r = await fetch('https://api.tavily.com/search', { method: 'POST', signal: c.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: settings.tavilyKey, query, max_results: 3 }) });
      clearTimeout(t);
      const j = await r.json();
      if (j.results?.length) {
        const lines = j.results.map((x) => `${x.title}（${x.url}）`).join('\n');
        return { layer: 'tavily', text: `最新消息（Tavily）：\n${lines}`, ok: true, layers: ['tavily'] };
      }
      layers.push('tavily-empty');
    } catch { layers.push('tavily-failed'); }
  }
  // 第 2 层 DuckDuckGo Lite（不用 Key；之前实测 0.9 秒出《慌啥子嘛》）
  try {
    const html = await fetchText(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, 8000);
    // v0.2.5：DDG Lite 的链接是单引号 class='result-link'，之前只认双引号，这一层永远空
    const m = [...html.matchAll(/class=["']result-link["'][^>]*>([^<]+)</g)].slice(0, 3).map((x) => x[1].trim()).filter(Boolean);
    if (m.length) return { layer: 'ddg-lite', text: `搜索结果（DuckDuckGo Lite，不用 Key）：\n${m.join('\n')}`, ok: true, layers: [...layers, 'ddg-lite'] };
    layers.push('ddg-lite-empty');
  } catch { layers.push('ddg-lite-failed'); }
  // 第 3 层 Jina Reader（不用 Key、不用注册）
  try {
    const text = await fetchText(`https://r.jina.ai/https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, 10000);
    // v0.2.5：Jina 匿名限流时会回 401 JSON（AuthenticationRequiredError），那是失败不是结果，
    // 不能当搜索结果发回给大模型；之前这里直接当成功，模型会照着报错 JSON 胡答。
    if (/AuthenticationRequiredError|"code":\s*401/.test(text.slice(0, 300))) layers.push('jina-401');
    else {
      const lines = text.split('\n').map((s) => s.trim()).filter((s) => s.length > 20 && !s.startsWith('{') && !/^Title:/i.test(s) && !/^URL Source:/i.test(s)).slice(0, 3);
      if (lines.length) return { layer: 'jina', text: `搜索结果（Jina Reader，不用 Key）：\n${lines.join('\n')}`, ok: true, layers: [...layers, 'jina'] };
      layers.push('jina-empty');
    }
  } catch { layers.push('jina-failed'); }
  // 第 4 层 维基百科（只答实体类问题；新闻/热点不拿百科充数）
  if (/是谁|是什么|简介/.test(query)) {
    try {
      const c = new AbortController(); const t = setTimeout(() => c.abort(), 8000);
      const r = await fetch(`https://zh.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&format=json&titles=${encodeURIComponent(query.replace(/是谁|是什么|简介/g, ''))}`, { signal: c.signal });
      clearTimeout(t);
      const j = await r.json();
      const pages = Object.values(j.query?.pages || {});
      const ex = pages[0]?.extract;
      if (ex) return { layer: 'wikipedia', text: `维基百科：${ex.slice(0, 200)}`, ok: true, layers: [...layers, 'wikipedia'] };
    } catch { layers.push('wikipedia-failed'); }
  }
  return { layer: 'none', text: `查不到“${query}”的最新消息，不编答案，你换个说法再问问。`, ok: false, layers };
}

// ---- 高德双路：有 Web 服务 Key 走高德，无 Key/失败走 Mock ----
export async function amapRoute(destination, settings = {}, context = {}) {
  destination = cleanDestName(destination);
  const dest = (MOCK.destinations || []).find((d) => d.name === destination);
  const mock = dest ? { source: 'mock', destination: dest.name, distanceKm: dest.distance_km, minutes: dest.minutes } : null;
  if (context.offline || !settings.amapWebKey) return { ok: !!mock, ...mock, note: mock ? '内置路线' : '没有这个目的地' };
  try {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 8000);
    const r = await fetch(`https://restapi.amap.com/v3/direction/driving?key=${encodeURIComponent(settings.amapWebKey)}&origin=117.28,31.86&destination=${encodeURIComponent(destination)}`, { signal: c.signal });
    clearTimeout(t);
    const j = await r.json();
    const route = j.route?.paths?.[0];
    if (route) return { ok: true, source: 'amap', destination, distanceKm: Math.round(Number(route.distance) / 1000), minutes: Math.round(Number(route.duration) / 60) };
  } catch {}
  return { ok: !!mock, ...mock, note: '高德没调通，用内置路线' };
}

// ---- 天气：Open-Meteo 免 Key 实况（先地理编码再查实况），失败回落合肥内置天气 ----
// v0.2.5 打通三条线的一环：天气不再是本地规则手里的私有数据，大模型调 get_weather
// 也能拿到同一份天气（来源字段如实写：open-meteo 实时 / mock 内置）。
const WMO_CN = { 0: '晴', 1: '大致晴', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇', 51: '毛毛雨', 53: '毛毛雨', 55: '毛毛雨', 56: '冻毛毛雨', 57: '冻毛毛雨', 61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '冻雨', 71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒', 80: '阵雨', 81: '阵雨', 82: '暴雨', 85: '阵雪', 86: '阵雪', 95: '雷阵雨', 96: '雷阵雨伴冰雹', 99: '雷阵雨伴冰雹' };
export async function getWeather(city, settings = {}, context = {}) {
  const c = String(city || '').trim() || '合肥';
  const mock = MOCK.weather || { city: '合肥', dayweather: '小雨', temperature: 18, wind: '东北风 2 级', advice: '出门带伞，路面湿滑' };
  const mockRes = (note) => ({ ok: true, source: 'mock', city: '合肥', condition: mock.dayweather, tempC: mock.temperature, wind: mock.wind, advice: mock.advice, note });
  if (context.offline) return mockRes('离线模式，内置天气');
  try {
    const gc = new AbortController(); const gt = setTimeout(() => gc.abort(), 8000);
    const g = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(c)}&language=zh&count=1`, { signal: gc.signal });
    clearTimeout(gt);
    const gj = await g.json().catch(() => null);
    const loc = gj?.results?.[0];
    if (!loc) return mockRes(`查不到“${c}”这个城市，用合肥内置天气`);
    const wc = new AbortController(); const wt = setTimeout(() => wc.abort(), 8000);
    const w = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,weather_code,wind_speed_10m&timezone=auto`, { signal: wc.signal });
    clearTimeout(wt);
    const wj = await w.json().catch(() => null);
    const cur = wj?.current;
    if (!cur || typeof cur.temperature_2m !== 'number') return mockRes('实况没返回，用合肥内置天气');
    const tempC = Math.round(cur.temperature_2m);
    return { ok: true, source: 'open-meteo', city: loc.name || c, condition: WMO_CN[cur.weather_code] || '多云', tempC, wind: `风速 ${cur.wind_speed_10m ?? 0} km/h`, advice: tempC < 10 ? '天冷，多穿点' : tempC > 30 ? '天热，注意防晒补水' : '', note: '' };
  } catch { return mockRes('天气服务没调通，用合肥内置天气'); }
}

// ---- 通用 OpenAI 兼容接口（和原版一致，不只认百炼一家）----
// 文本对话走这个通用接口：哪个预设填了 Key 就走哪个，没 Key 走 Mock 规则。
// 实时语音那条 Qwen 原生实时模型（qwen-audio-3.0-realtime-plus）是锁百炼的，
// 做不到通用：没有百炼 Key 时用浏览器语音/TTS + 文本大模型兜底，不要假装通用。
export const LLM_PRESETS = [
  { id: 'deepseek', label: 'DeepSeek 官方', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'dashscope', label: 'DashScope 兼容模式', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3.8-flash' },
  { id: 'openai', label: 'OpenAI GPT 官方', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'gemini', label: 'Google Gemini OpenAI 兼容', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/', model: 'gemini-2.0-flash' },
  { id: 'relay', label: 'Codex / 中转站（自定义，用户自己填地址）', baseUrl: '', model: '' },
  { id: 'custom', label: '自定义 Base URL', baseUrl: '', model: '' },
];
export function normalizeBaseUrl(raw) {
  // 根域名自动补 /v1（原版逻辑抄过来）：只填了域名就补 /v1；
  // 已是 /v1 或 /compatible-mode/v1 结尾的不动；没写协议的补 https://
  let u = String(raw || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  u = u.replace(/\/+$/, '');
  if (/\/v1$/.test(u) || /\/compatible-mode\/v1$/.test(u)) return u;
  if (/\/openai$/.test(u)) return u; // Gemini OpenAI 兼容：.../v1beta/openai/，结尾是 /openai，不能再补 /v1
  return `${u}/v1`;
}
export function defaultModelFor(baseUrl) {
  const b = normalizeBaseUrl(baseUrl);
  if (b.includes('deepseek.com')) return 'deepseek-chat';
  if (b.includes('dashscope.aliyuncs.com')) return 'qwen3.8-flash';
  if (b.includes('openai.com')) return 'gpt-4o-mini';
  if (b.includes('generativelanguage.googleapis.com')) return 'gemini-2.0-flash';
  return '';
}
export function resolveLlmSettings(settings = {}) {
  // 统一出口：LLM_* 优先；没填时用 DashScope 预设兜底（DASHSCOPE_API_KEY + 兼容模式地址）
  const s = { ...settings };
  if (!s.llmBaseUrl && s.dashscopeKey) { s.llmBaseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1'; s.llmKey = s.dashscopeKey; s.llmModel = s.llmModel || s.dashscopeModel || 'qwen3.8-flash'; }
  if (s.llmBaseUrl) s.llmBaseUrl = normalizeBaseUrl(s.llmBaseUrl);
  if (!s.llmModel && s.llmBaseUrl) s.llmModel = defaultModelFor(s.llmBaseUrl);
  return s;
}
export async function fetchModels(settings = {}) {
  const s = resolveLlmSettings(settings);
  if (!s.llmKey || !s.llmBaseUrl) return { ok: false, models: [], reason: '没填 Key 或 Base URL' };
  try {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 10000);
    const r = await fetch(`${s.llmBaseUrl}/models`, { signal: c.signal, headers: { Authorization: `Bearer ${s.llmKey}` } });
    clearTimeout(t);
    if (!r.ok) return { ok: false, models: [], reason: `HTTP ${r.status}` };
    const j = await r.json();
    const models = (j.data || []).map((m) => m.id).filter(Boolean);
    const preferred = ['deepseek-chat', 'qwen-turbo', 'gpt-4o-mini', 'qwen3.8-flash', 'gemini-2.0-flash', 'gemini-2.5-flash'];
    const def = preferred.find((m) => models.includes(m)) || models[0] || s.llmModel || '';
    return { ok: true, models, defaultModel: def };
  } catch { return { ok: false, models: [], reason: '网络不通或超时' }; }
}

// ---- 大模型双路：有 Key 走 OpenAI 兼容接口，无 Key/失败走 Mock 规则 ----
export async function llmChat(messages, settings = {}, context = {}) {
  const s = resolveLlmSettings(settings);
  llmDiagnosis = { attempted: false, host: '', model: '', status: '', ms: 0 };
  if (context.offline || !s.llmKey || !s.llmBaseUrl) return null;
  const base = s.llmBaseUrl;
  const model = s.llmModel || 'deepseek-chat';
  let host = ''; try { host = new URL(base).host; } catch {}
  const t0 = Date.now();
  try {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 12000);
    const r = await fetch(`${base}/chat/completions`, { method: 'POST', signal: c.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.llmKey}` },
      body: JSON.stringify({ model, messages, temperature: 0.7 }) });
    clearTimeout(t);
    llmDiagnosis = { attempted: true, host, model, status: String(r.status), ms: Date.now() - t0 };
    if (!r.ok) return null;
    const j = await r.json();
    return j.choices?.[0]?.message?.content || null;
  } catch { llmDiagnosis = { attempted: true, host, model, status: 'error', ms: Date.now() - t0 }; return null; }
}

// ---- 流式大模型（SSE 逐字返回）：本地答不上来才调；超时 12 秒，失败快速回落 ----
// onEvent({type:'token', text}) 逐字回调；返回完整文本，失败返回 null（调用方走诚实兜底）。
export async function llmChatStream(messages, settings = {}, onEvent = () => {}, opts = {}) {
  llmChatStream.lastUsage = null;
  llmChatStream.lastMeta = null;
  llmChatStream.lastToolCalls = [];
  const s = resolveLlmSettings(settings);
  if (!s.llmKey || !s.llmBaseUrl) return null;
  const base = s.llmBaseUrl;
  const model = s.llmModel || 'deepseek-chat';
  let host = ''; try { host = new URL(base).host; } catch {}
  const t0 = Date.now();
  try {
    const toolFields = Array.isArray(opts.tools) && opts.tools.length ? { tools: opts.tools, tool_choice: 'auto' } : {};
    const reqBody = { model, messages, temperature: opts.tools ? 0.4 : 0.7, stream: true, stream_options: { include_usage: true }, ...toolFields };
    const doFetch = async (payload) => {
      const c = new AbortController(); const t = setTimeout(() => c.abort(), 12000);
      try {
        return await fetch(`${base}/chat/completions`, { method: 'POST', signal: c.signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.llmKey}` },
          body: JSON.stringify(payload) });
      } finally { clearTimeout(t); }
    };
    let r = await doFetch(reqBody);
    if (r.status === 400) {
      const fallbackWithTools = { model, messages, temperature: opts.tools ? 0.4 : 0.7, stream: true, ...toolFields };
      r = await doFetch(fallbackWithTools);
    }
    if (r.status === 400 && opts.tools) {
      const fallbackPlain = { model, messages, temperature: 0.7, stream: true };
      r = await doFetch(fallbackPlain);
    }
    llmDiagnosis = { attempted: true, host, model, status: String(r.status), ms: Date.now() - t0 };
    if (!r.ok || !r.body) return null;
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = ''; let full = '';
    const tcMap = new Map();
    const meta = { request_id: null, model: model, raw_usage: null };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop();
      for (const part of parts) {
        for (const line of part.split('\n')) {
          const m = line.match(/^data:\s*(.*)$/);
          if (!m || m[1].trim() === '[DONE]') continue;
          try {
            const j = JSON.parse(m[1]);
            if (j.id && !meta.request_id) meta.request_id = j.id;
            if (j.model) meta.model = j.model;
            const dObj = j.choices?.[0]?.delta || {};
            const delta = dObj.content || '';
            if (Array.isArray(dObj.tool_calls)) {
              for (const tc of dObj.tool_calls) {
                const idx = tc.index ?? 0;
                if (!tcMap.has(idx)) tcMap.set(idx, { id: tc.id || `call_${idx}`, type: 'function', function: { name: '', arguments: '' } });
                const curTc = tcMap.get(idx);
                if (tc.id) curTc.id = tc.id;
                if (tc.function?.name) curTc.function.name += tc.function.name;
                if (tc.function?.arguments) curTc.function.arguments += tc.function.arguments;
              }
            }
            // v0.2.6 M6：流式最后一块可能带 usage（真报的 token 数），收到就记下来，
            // 调用方（/api/chat_stream 的 done 事件）用它记账；没带就还是估算并标注。
            if (j.usage) { llmChatStream.lastUsage = j.usage; meta.raw_usage = j.usage; }
            if (delta) { full += delta; onEvent({ type: 'token', text: delta }); }
          } catch {}
        }
      }
    }
    llmChatStream.lastToolCalls = [...tcMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v).filter((v) => v.function.name);
    llmChatStream.lastMeta = meta;
    return full || (llmChatStream.lastToolCalls.length ? '' : null);
  } catch { llmDiagnosis = { attempted: true, host, model, status: 'error', ms: Date.now() - t0 }; return null; }
}

// ---- 大模型调工具（v0.2.2 修“不调用 API / 车窗 AI 控不了”）----
// 根因（实测证据）：llmChat / llmChatStream 发给大模型的请求体里根本没有 tools 字段，
// 大模型只能回一段聊天文本；本地规则又接不住“主驾驶车窗”这类说法时，大模型回一句
// “好的，已帮你打开主驾驶车窗”，tool_calls 是空的、state.windows 一动不动——
// 用户看到的就是“AI 说办了，车窗没动”。从此以后：本地答不上来才调大模型时，
// 把车控工具清单一起发过去，大模型返回的 tool_calls 由服务端逐条真执行，
// 执行完再按执行结果回话；没 Key 还是老实说，不假装调了。
export const LLM_TOOLS = [
  { type: 'function', function: { name: 'vehicle_window_control', description: '开关车窗。window：FL=主驾/左前，FR=副驾/右前，RL=左后，RR=右后，all=四个全开/全关', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['open', 'close'] }, window: { type: 'string', enum: ['FL', 'FR', 'RL', 'RR', 'all'] } }, required: ['action'] } } },
  { type: 'function', function: { name: 'vehicle_sunroof_control', description: '开关天窗', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['open', 'close'] } }, required: ['action'] } } },
  { type: 'function', function: { name: 'vehicle_temperature_control', description: '调座舱空调目标温度（16-32 摄氏度/℃）。支持直接设温度，也支持跨轮省略/相对调温（如“把温度再调高两度”“再调低2摄氏度”，请按当前空调实时温度加减后传入目标 temperature）；热了调 20 度冷风，冷了调 26 度热风', parameters: { type: 'object', properties: { temperature: { type: 'number' } }, required: ['temperature'] } } },
  { type: 'function', function: { name: 'vehicle_light_control', description: '开关车灯。light：front=前车灯，rear=后车灯，interior=车内灯，drl=日行灯，fog=雾灯', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['open', 'close'] }, light: { type: 'string', enum: ['front', 'rear', 'interior', 'drl', 'fog'] } }, required: ['action', 'light'] } } },
  { type: 'function', function: { name: 'vehicle_closure_control', description: '开关车门/后备箱/前备箱/车门锁。door：FL/FR/RL/RR=四个门，trunk=后备箱，frunk=前备箱，all=全部车门', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['open', 'close', 'lock', 'unlock'] }, door: { type: 'string', enum: ['FL', 'FR', 'RL', 'RR', 'trunk', 'frunk', 'all'] } }, required: ['action', 'door'] } } },
  { type: 'function', function: { name: 'vehicle_comfort_control', description: '座椅加热/通风、方向盘加热。seat：driver=主驾，passenger=副驾，rearLeft/rearMiddle/rearRight=后排', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['on', 'off', 'set'] }, seat: { type: 'string' }, part: { type: 'string' }, mode: { type: 'string', enum: ['heat', 'cool'] }, level: { type: 'number' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'vehicle_climate_control', description: '空调风量（1-5 档）或内外循环', parameters: { type: 'object', properties: { fan: { type: 'number' }, recirculation: { type: 'string', enum: ['fresh', 'recirc'] } } } } },
  { type: 'function', function: { name: 'music_play', description: '放一首歌', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'music_volume_control', description: '调音量（0-100）', parameters: { type: 'object', properties: { volume: { type: 'number' }, action: { type: 'string', enum: ['increase', 'decrease', 'set'] } } } } },
  { type: 'function', function: { name: 'flashbuy', description: '闪购：查看车载好物、加购、模拟下单（仅演示数据，不产生真实订单、不扣款）。action：list=看商品，add=加购（item=商品名），confirm=模拟下单', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'add', 'confirm'] }, item: { type: 'string' } }, required: ['action'] } } },
  // ---- v0.2.5 打通三条线：模型 / 浏览器搜索 / 地图 ----
  // 之前 LLM_TOOLS 里只有车控/音乐/闪购/三电，高德路线和 Tavily 搜索是本地代码另外两条
  // 分支在调，大模型根本看不到它们的返回，也调不了它们——三个接口各干各的。
  // 现在导航/实时搜索/天气进工具清单，服务端真执行，执行结果再发回给大模型做第二轮。
  { type: 'function', function: { name: 'navigate', description: '导航到指定目的地。服务端真调高德：有 Key 走高德实时路线，无 Key 或高德失败走 Mock 内置路线并明说。destination：目的地名（如合肥南站）；strategy：路线偏好（智能推荐/高速优先/不走高速/躲避拥堵/少收费）。返回目的地、距离公里、分钟、预计到达、途经道路、路线来源（amap 高德实时 / mock 内置）。', parameters: { type: 'object', properties: { destination: { type: 'string' }, strategy: { type: 'string', enum: ['智能推荐', '高速优先', '不走高速', '躲避拥堵', '少收费'] } }, required: ['destination'] } } },
  { type: 'function', function: { name: 'web_search', description: '实时搜索最新消息/新闻热点。服务端先走 Tavily（有 Key），无 Key 走免费层（DuckDuckGo Lite/Jina/维基百科）。query：要查的问题。返回：{ok, layer（tavily/ddg-lite/jina/wikipedia/none）, source, query, count, results:[{title, url, snippet}], text}，layer 如实写走了哪一层，查不到时 ok=false、不编答案。', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'get_weather', description: '查指定城市天气。返回天气状况、温度、风、建议。city：城市名，不填默认合肥。', parameters: { type: 'object', properties: { city: { type: 'string' } } } } },
];
// ---- 执行证据（借鉴 SuperdeMan/cockpit-agent runtime/session_facts.py 与 effect_evidence）----
// “回执 / 状态满足 / 观测归属 / 已核实”要分开记：动作前就满足的不算这次办成的。
// 比如车窗本来就开着，再说“打开车窗”，回话必须是“本来就开着”，不能说“打开了”——
// 否则用户会以为这次操作真的动了车。执行前先查状态，执行后重查核实。
export function wasAlreadySatisfied(tool, args, state) {
  const a = args || {};
  const s = state || {};
  switch (tool) {
    case 'vehicle_window_control': {
      const keys = !a.window || a.window === 'all' || a.window === 'windows' ? ['FL', 'FR', 'RL', 'RR'] : String(a.window).split(',');
      const target = a.action === 'open' ? 100 : 0;
      return keys.every((k) => (s.windows || {})[k] === target);
    }
    case 'vehicle_sunroof_control': return (s.sunroof || 0) === (a.action === 'open' ? 100 : 0);
    case 'vehicle_light_control': {
      const on = a.action === 'open' || a.action === 'on';
      const map = { front: 'frontLights', rear: 'rearLights', interior: 'interiorLight', drl: 'drl', fog: 'fogLights' };
      if (a.light && map[a.light]) return !!s[map[a.light]] === on;
      return !!s.frontLights === on && !!s.rearLights === on;
    }
    case 'vehicle_closure_control': {
      if (a.action === 'lock') return !!s.doorsLocked;
      if (a.action === 'unlock') return !s.doorsLocked;
      const on = a.action === 'open';
      if (a.door === 'trunk') return !!s.trunk === on;
      if (a.door === 'frunk') return !!s.frunk === on;
      if (a.door === 'all') return ['FL', 'FR', 'RL', 'RR'].every((k) => !!(s.doors || {})[k] === on);
      if (a.door && (s.doors || {})[a.door] !== undefined) return !!(s.doors || {})[a.door] === on;
      return false;
    }
    case 'vehicle_comfort_control': {
      if (a.part === 'steering_wheel') return !!s.steeringWheelHeater === (a.action !== 'off');
      const seat = a.seat || 'driver';
      const cur = a.mode === 'cool' ? (s.seatCooling || {})[seat] : (s.seatHeating || {})[seat];
      if (a.action === 'off') return (cur || 0) === 0;
      if (typeof a.level === 'number') return cur === a.level;
      return (cur || 0) > 0;
    }
    case 'vehicle_temperature_control': return typeof a.temperature === 'number' && s.acTemp === a.temperature;
    case 'vehicle_climate_control': return typeof a.fan === 'number' && s.acFan === a.fan;
    case 'music_volume_control': return typeof a.volume === 'number' && (s.music || {}).volume === a.volume;
    default: return false;
  }
}
export function describeToolCall(tool, args, already = false, result = null) {
  const a = args || {};
  const winLabel = (w) => ({ FL: '主驾车窗', FR: '副驾车窗', RL: '左后车窗', RR: '右后车窗' })[w] || '车窗';
  switch (tool) {
    case 'vehicle_window_control': { const keys = !a.window || a.window === 'all' || a.window === 'windows' ? ['FL', 'FR', 'RL', 'RR'] : String(a.window).split(','); const verb = a.action === 'open' ? '开着' : '关着'; return already ? `${keys.map(winLabel).join('、')}本来就${verb}` : `${keys.map(winLabel).join('、')}${a.action === 'open' ? '打开了' : '关上了'}`; }
    case 'vehicle_sunroof_control': return already ? `天窗本来就${a.action === 'open' ? '开着' : '关着'}` : `天窗${a.action === 'open' ? '打开了' : '关上了'}`;
    case 'vehicle_temperature_control': return typeof a.temperature === 'number' ? (already ? `空调本来就是 ${a.temperature} 度${a.temperature >= 25 ? '热风' : '冷风'}` : `空调调到 ${a.temperature} 度${a.temperature >= 25 ? '热风' : '冷风'}了`) : '空调调好了';
    case 'vehicle_light_control': { const label = ({ front: '前车灯', rear: '后车灯', interior: '车内灯', drl: '日行灯', fog: '雾灯' })[a.light] || '车灯'; const on = a.action === 'open' || a.action === 'on'; return already ? `${label}本来就${on ? '开着' : '关着'}` : `${label}${on ? '打开了' : '关了'}`; }
    case 'vehicle_closure_control': { const label = ({ trunk: '后备箱', frunk: '前备箱', all: '四个车门', FL: '左前门', FR: '右前门', RL: '左后门', RR: '右后门' })[a.door] || '车门'; if (a.action === 'lock') return already ? '车门本来就锁着' : '车门锁上了'; if (a.action === 'unlock') return already ? '车门本来就没锁' : '车门解锁了'; return already ? `${label}本来就${a.action === 'open' ? '开着' : '关着'}` : `${label}${a.action === 'open' ? '打开了' : '关上了'}`; }
    case 'vehicle_comfort_control': {
      if (a.part === 'steering_wheel') return already ? `方向盘加热本来就${a.action === 'off' ? '关着' : '开着'}` : `方向盘加热${a.action === 'off' ? '关了' : '打开了'}`;
      const label = ({ driver: '主驾', passenger: '副驾', rearLeft: '左后', rearMiddle: '中间', rearRight: '右后' })[a.seat] || '';
      const kind = a.mode === 'cool' ? '座椅通风' : '座椅加热';
      if (a.action === 'off') return already ? `${label}${kind}本来就关着` : `${label}${kind}关了`;
      return already ? `${label}${kind}本来就开着，${a.level ?? 2} 档` : `${label}${kind}打开了，${a.level ?? 2} 档`;
    }
    case 'vehicle_climate_control': return typeof a.fan === 'number' ? (already ? `风量本来就是 ${a.fan} 档` : `风量调到 ${a.fan} 档了`) : a.recirculation ? `切到${a.recirculation === 'fresh' ? '外循环新风' : '内循环'}了` : '空调调好了';
    case 'music_play': return `正在播放${a.query || ''}`;
    case 'music_volume_control': return typeof a.volume === 'number' ? (already ? `音量本来就是 ${a.volume}` : `音量调到 ${a.volume} 了`) : '音量调好了';
    case 'flashbuy': return a.action === 'add' ? `已加购${a.item || '商品'}（演示）` : a.action === 'confirm' ? '已模拟下单（演示，未产生真实订单）' : '闪购商品已列出（演示）';
    case 'ev_battery_diagnosis': return '电池电化学体检出结果了';
    case 'ev_thermal_precondition': return '电池预热/热管理切好了';
    case 'ev_charge_strategy': return '充放电策略设好了';
    case 'ev_scene_mode': return '护电池场景切好了';
    // v0.2.5 打通三条线：导航/搜索/天气的回话按工具执行结果写（result 由 executeLlmTool 真调回来）
    case 'navigate': { const r = result || {}; return r.destination ? `开始导航去${r.destination}，${r.distanceKm} 公里，约 ${r.minutes} 分钟，预计 ${r.eta} 到（${r.source === 'amap' ? '高德实时路线' : '内置路线'}）` : `导航去${a.destination || ''}没算出路线`; }
    case 'web_search': { const r = result || {}; return r.text ? `搜到了：${String(r.text).slice(0, 120)}` : '没搜到结果'; }
    case 'get_weather': { const r = result || {}; return r.city ? `${r.city}天气：${r.condition} ${r.tempC}°C，${r.wind}` : '天气没查到'; }
    default: return tool;
  }
}
// ---- 大模型调外部数据工具（v0.2.5：打通模型 / 浏览器搜索 / 地图三条线）----
// 之前：LLM_TOOLS 里只有车控/音乐/闪购/三电，高德路线（routeFor/amapRoute）和
// Tavily 搜索（search4layer）是本地代码另外两条分支在调，大模型根本看不到它们的
// 返回，也调不了它们——三个接口各干各的。tang 2026-12-03 22:49 问：模型能不能拿到
// 它们的数据、用它们？实话是不能。现在：navigate / web_search / get_weather 进
// 工具清单，服务端真执行，执行结果再发回给大模型做第二轮，由大模型组织成自然语言回答。
async function executeLlmTool(name, args, state, settings, context) {
  const a = args || {};
  if (name === 'navigate') {
    const dest = cleanDestName(a.destination || '');
    const r = await routeFor(dest, a.strategy || '智能推荐', settings, context);
    if (!r.ok) return { ok: false, result: { destination: dest, error: `没有“${dest}”这个目的地，可以去的是：${(MOCK.destinations || []).map((d) => d.name).join('、')}` } };
    state.navigation = { status: 'navigating', destination: r.destination, distanceKm: r.distanceKm, minutes: r.minutes, route: r.source, strategy: r.strategy, origin: r.origin, waypoints: r.waypoints, points: r.points, lnglat: r.lnglat || [], roads: r.roads, eta: r.eta };
    return { ok: true, result: { destination: r.destination, distanceKm: r.distanceKm, minutes: r.minutes, eta: r.eta, roads: r.roads || [], waypoints: r.waypoints || [], source: r.source, note: r.source === 'amap' ? '高德实时路线' : ('内置路线' + (settings.amapWebKey && r.diagnosis ? `（高德没调通：${r.diagnosis}）` : '')) } };
  }
  if (name === 'web_search') {
    const q = String(a.query || '').trim();
    const s = await search4layer(q, settings, context);
    // 统一返回值：不管走哪一层，大模型拿到的都是结构化 results（标题/链接/摘要），
    // 不只是拼好的 text——Tavily 层自带 results，免费层从 text 行里解析出来。
    let results = Array.isArray(s.results) ? s.results : [];
    if (!results.length && s.text) {
      results = String(s.text).split('\n').slice(1).map((x) => x.trim()).filter(Boolean).filter((x) => !x.startsWith('{') && !x.includes('AuthenticationRequiredError') && !/^Title:/i.test(x) && !/^URL Source:/i.test(x)).slice(0, 3).map((line) => {
        const md = line.match(/\[([^\]]+)\]\((https?:[^)\s]+)\)/);
        if (md) return { title: md[1].trim(), url: md[2], snippet: line.slice(0, 120) };
        const paren = line.match(/^(.*?)[（(](https?:[^）)]*)[）)]\s*$/);
        if (paren) return { title: paren[1].trim(), url: paren[2], snippet: '' };
        return { title: line.replace(/^\d+[.、]\s*/, '').trim(), url: '', snippet: line.slice(0, 120) };
      }).filter((x) => x.title);
    }
    return { ok: !!s.ok, result: { layer: s.layer, ok: !!s.ok, query: q, count: results.length, results, text: s.text || '', source: s.layer === 'tavily' ? 'tavily' : s.layer === 'none' ? 'none' : 'free-layer', note: s.layer === 'tavily' ? 'Tavily 实时搜索' : s.layer === 'none' ? '没查到，不编答案' : '无 Key，走免费搜索层（DuckDuckGo/Jina），结果可能不全' } };
  }
  if (name === 'get_weather') {
    const w = await getWeather(a.city || '合肥', settings, context);
    return { ok: true, result: { city: w.city, condition: w.condition, tempC: w.tempC, wind: w.wind, advice: w.advice, source: w.source, note: w.note || '' } };
  }
  return null; // 不是外部数据工具，走旧的 applyAction 路径
}
// 第二轮：只读文本，不带 tools、不再调工具（防循环，一轮即止）。
// 工具执行结果以 tool 角色消息发回，大模型按真实数据组织回答。
// v0.2.6 M6：返回 {text, usage}——第二轮的 usage（prompt_tokens/completion_tokens）
// 是大模型真报的数，调用方把它和第一轮的 usage 加起来记账，不再拿估算数冒充。
async function llmChatRound2(messages, settings = {}) {
  const s = resolveLlmSettings(settings);
  if (!s.llmKey || !s.llmBaseUrl) return null;
  try {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 12000);
    const r = await fetch(`${s.llmBaseUrl}/chat/completions`, { method: 'POST', signal: c.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.llmKey}` },
      body: JSON.stringify({ model: s.llmModel || 'deepseek-chat', messages, temperature: 0.3 }) });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    const t2 = (j.choices?.[0]?.message?.content || '').trim();
    return t2 ? { text: t2, usage: j.usage || null } : null;
  } catch { return null; }
}
export async function executeRawToolCalls(rawToolCalls, state, memory = null, settings = {}, context = {}) {
  const executed = [];
  const toolCalls = [];
  for (const tc of (rawToolCalls || [])) {
    const name = tc.function?.name; let args = {};
    try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { continue; }
    if (!LLM_TOOLS.some((t) => t.function.name === name)) continue;
    if (name === 'vehicle_temperature_control' && args.temperature !== undefined) {
      args.temperature = Math.round(clamp(args.temperature, 16, 32) * 2) / 2;
    }
    const ext = await executeLlmTool(name, args, state, settings, context);
    if (ext) {
      executed.push({ tool: name, args, already: false, id: tc.id || `call_${executed.length}`, result: ext.result, failed: !ext.ok });
      toolCalls.push({ name, arguments: args });
      continue;
    }
    const prevSnapshot = { acTemp: state.acTemp, acFan: state.acFan, volume: state.music?.volume };
    const already = wasAlreadySatisfied(name, args, state);
    const ok = applyAction(name, args, state);
    if (ok) {
      if (memory) {
        updateDialogStateFromAction(memory, state, name, args, prevSnapshot);
        if (name === 'vehicle_temperature_control' && typeof state.acTemp === 'number') {
          setFact(memory, 'tempPref', state.acTemp, (memory.turns?.length || 0) + 1);
        }
      }
      executed.push({ tool: name, args, already, id: tc.id || `call_${executed.length}`, result: { ok: true, summary: describeToolCall(name, args, already) } });
      toolCalls.push({ name, arguments: args });
    }
  }
  return { executed, toolCalls };
}
export async function llmChatWithTools(messages, settings = {}, context = {}, state = null, memory = null) {
  const s = resolveLlmSettings(settings);
  if (context.offline || !s.llmKey || !s.llmBaseUrl || !state) return null;
  const base = s.llmBaseUrl;
  const model = s.llmModel || 'deepseek-chat';
  let host = ''; try { host = new URL(base).host; } catch {}
  const t0 = Date.now();
  try {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 12000);
    const r = await fetch(`${base}/chat/completions`, { method: 'POST', signal: c.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.llmKey}` },
      body: JSON.stringify({ model, messages, temperature: 0.3, tools: LLM_TOOLS, tool_choice: 'auto' }) });
    clearTimeout(t);
    llmDiagnosis = { attempted: true, host, model, status: String(r.status), ms: Date.now() - t0 };
    if (!r.ok) return null;
    const j = await r.json();
    const msg = j.choices?.[0]?.message || {};
    const text = (msg.content || '').trim();
    const usages = [j.usage || null];
    const { executed, toolCalls } = await executeRawToolCalls(msg.tool_calls || [], state, memory, settings, context);
    let finalText = text;
    if (executed.length) {
      const toolMsgs = executed.map((e) => ({ role: 'tool', tool_call_id: e.id, content: JSON.stringify(e.result !== undefined ? e.result : { ok: true }) }));
      const round2 = await llmChatRound2([...messages, { role: 'assistant', content: text, tool_calls: msg.tool_calls }, ...toolMsgs], settings);
      if (round2) { finalText = round2.text; usages.push(round2.usage || null); }
      else finalText = executed.map((e) => describeToolCall(e.tool, e.args, e.already, e.result)).join('，') + '。';
    }
    return { text: finalText, executed, toolCalls, usage: sumUsage(usages), llmMs: Date.now() - t0, request_id: j.id || null, model: j.model || model, raw_usage: j.usage || null };
  } catch { llmDiagnosis = { attempted: true, host, model, status: 'error', ms: Date.now() - t0 }; return null; }
}

// ---- 核心处理：本地规则先办（车控 0 次大模型调用），再走大模型 ----
const CN_NUM = { 零: 0, 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 两: 2 };
export function parseCnNumber(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s === '半') return 0.5;
  const dotParts = s.split('点');
  const intStr = dotParts[0];
  let intVal = null;
  if (intStr === '十') intVal = 10;
  else if (/^十([一二三四五六七八九])$/.test(intStr)) {
    const m = intStr.match(/^十([一二三四五六七八九])$/);
    intVal = 10 + CN_NUM[m[1]];
  } else if (/^([一二两三四五六七八九])十([一二三四五六七八九])?$/.test(intStr)) {
    const m = intStr.match(/^([一二两三四五六七八九])十([一二三四五六七八九])?$/);
    intVal = CN_NUM[m[1]] * 10 + (m[2] ? CN_NUM[m[2]] : 0);
  } else if (/^[零〇一二两三四五六七八九]+$/.test(intStr)) {
    if (intStr.length === 1) intVal = CN_NUM[intStr];
    else intVal = Number([...intStr].map((ch) => CN_NUM[ch]).join(''));
  }
  if (intVal === null || !Number.isFinite(intVal)) return null;
  if (dotParts.length === 2 && dotParts[1]) {
    const decDigits = [...dotParts[1]].map((ch) => CN_NUM[ch]);
    if (decDigits.every((d) => d !== undefined)) return Number(`${intVal}.${decDigits.join('')}`);
  }
  return intVal;
}
const TEMP_NUM_STR = '(\\d+(?:\\.\\d+)?|[零〇一二两三四五六七八九十]+(?:点[零〇一二三四五六七八九]+)?|半)';
const TEMP_UNIT_STR = '(?:摄氏度|℃|°[Cc]?|度)(半)?';
const TEMP_FULL_RE = new RegExp(`${TEMP_NUM_STR}\\s*${TEMP_UNIT_STR}`);
export function parseTemp(input) {
  const s = String(input || '');
  const m = s.match(TEMP_FULL_RE);
  if (!m) return null;
  const base = parseCnNumber(m[1]);
  if (base === null) return null;
  return m[2] === '半' ? base + 0.5 : base;
}
function fmtTempVal(v) {
  const n = Math.round(Number(v) * 2) / 2;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}
// ---- 多轮对话槽位记忆（跨闲聊/天气/八卦保持最近受控设备与数值上下文）----
// 注意：查天气、搜新闻八卦、电池体检、普通问答绝不覆盖 lastDomain / lastAcTemp！
export function updateDialogStateFromAction(memory, state, tool, args = {}, prev = {}) {
  if (!memory) return;
  memory.dialogState = memory.dialogState || {};
  const ds = memory.dialogState;
  const round = (memory.turns?.length || 0) + 1;
  switch (tool) {
    case 'vehicle_temperature_control':
      if (typeof prev.acTemp === 'number' && prev.acTemp !== state.acTemp) ds.prevAcTemp = prev.acTemp;
      ds.lastAcTemp = state.acTemp;
      ds.lastDomain = 'ac_temp';
      ds.updatedRound = round;
      break;
    case 'vehicle_climate_control':
      if (args.fan !== undefined || args.action === 'fan_up' || args.action === 'fan_down' || args.action === 'set_fan') {
        ds.lastAcFan = state.acFan;
        ds.lastDomain = 'ac_fan';
      } else if (args.recirculation) {
        ds.lastDomain = 'recirculation';
      } else {
        ds.lastAcTemp = state.acTemp;
        ds.lastDomain = 'ac_temp';
      }
      ds.updatedRound = round;
      break;
    case 'music_volume_control':
      ds.lastVolume = state.music?.volume;
      ds.lastDomain = 'music_volume';
      ds.updatedRound = round;
      break;
    case 'music_play':
    case 'music_next':
    case 'music_previous':
    case 'music_pause':
      ds.lastDomain = 'music';
      ds.updatedRound = round;
      break;
    case 'vehicle_comfort_control':
      ds.lastDomain = args.part === 'steering_wheel' ? 'steering' : (args.mode === 'cool' ? 'seat_cool' : 'seat_heat');
      ds.lastSeat = args.seat || 'driver';
      ds.updatedRound = round;
      break;
    case 'vehicle_window_control':
      ds.lastDomain = 'window';
      ds.lastWindow = args.window || 'all';
      ds.updatedRound = round;
      break;
    case 'vehicle_light_control':
      ds.lastDomain = 'light';
      ds.lastLight = args.light || 'front';
      ds.updatedRound = round;
      break;
    case 'air_purify_control':
      ds.lastDomain = 'purifier';
      ds.updatedRound = round;
      break;
    default:
      break;
  }
}
export function getEffectiveLastDomain(memory) {
  if (memory?.dialogState?.lastDomain) return memory.dialogState.lastDomain;
  const turns = memory?.turns || [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const tools = turns[i].tools || [];
    if (tools.includes('vehicle_temperature_control')) return 'ac_temp';
    if (tools.includes('music_volume_control')) return 'music_volume';
    if (tools.includes('vehicle_climate_control')) {
      return /风/.test(turns[i].input || '') ? 'ac_fan' : 'ac_temp';
    }
    if (tools.includes('vehicle_comfort_control')) return 'seat_heat';
    if (tools.includes('air_purify_control')) return 'purifier';
    if (tools.includes('vehicle_window_control')) return 'window';
    if (tools.includes('vehicle_light_control')) return 'light';
    if (tools.includes('music_play') || tools.includes('music_next') || tools.includes('music_previous')) return 'music';
  }
  return null;
}
export function buildStateSnapshot(state, memory) {
  syncEvFromLegacy(state);
  recomputeEv(state);
  return {
    acTemp: state.acTemp, ac: state.ac, acMode: state.acMode, acFan: state.acFan,
    pm25Inside: state.pm25Inside, pm25Outside: state.pm25Outside, co2: state.co2,
    rangeKm: state.rangeKm, powerKw: state.powerKw, music: state.music,
    navigation: state.navigation, doors: state.doors, trunk: state.trunk,
    interiorLight: state.interiorLight, frontLights: state.frontLights, rearLights: state.rearLights,
    drl: state.drl, fogLights: state.fogLights, frunk: state.frunk, doorsLocked: state.doorsLocked,
    parking: state.parking, sunroof: state.sunroof, seatCooling: state.seatCooling,
    windows: state.windows, seatHeating: state.seatHeating, steeringWheelHeater: state.steeringWheelHeater,
    recirculation: state.recirculation, batteryPct: state.batteryPct, purifier: state.purifier,
    ev: state.ev, profile: buildProfile(memory),
  };
}
export function buildLlmMessages(input, state, memory) {
  const factsText = factsSummaryText(memory);
  const lastDom = getEffectiveLastDomain(memory);
  const sysParts = [
    '你是车里的智能座舱助手。',
    factsText ? `用户亲口告诉过你的事实（存在本机记忆库，问回来时按这些答，不要编；没记住的就老实说没记住）：${factsText}。` : '没记住的用户个人事实不要编造，老实说没记住。',
    `当前车辆实时状态：空调${state.ac ? '开启' : '关闭'}（目标温度 ${state.acTemp}°C，${state.acMode === 'heat' ? '制热' : '制冷'}，风量 ${state.acFan} 档），音乐${state.music?.playing ? `正在播放《${state.music.song}》` : '暂停'}（音量 ${state.music?.volume ?? 50}），导航${state.navigation?.destination ? `前往${state.navigation.destination}` : '未开启'}，电量 ${state.batteryPct}%（续航 ${state.rangeKm} km）${lastDom ? `，最近操控焦点：${lastDom}` : ''}。`,
    '当用户使用多轮省略、指代或相对调节（例如隔了几轮天气/新闻/八卦闲聊后说“把温度再调高两度”“再调低两度”“调到24摄氏度”“把它关了”），请结合历史对话与当前车辆实时状态理解意图，必须调用对应工具真实修改状态（如调温务必调用 vehicle_temperature_control 传入计算后的目标摄氏度数值），绝不能只口头回复而不调用工具。',
  ];
  const history = [];
  const validTurns = (memory?.turns || []).filter((t) => t && t.input && t.text && !String(t.text).includes('NEED_LLM') && t.input !== input);
  for (const t of validTurns.slice(-10)) {
    history.push({ role: 'user', content: String(t.input) });
    history.push({ role: 'assistant', content: String(t.text).slice(0, 300) });
  }
  return [{ role: 'system', content: sysParts.join('') }, ...history, { role: 'user', content: input }];
}
function hasNegation(input, verb) {
  // 否定词检测：入口统一做，不只看句首
  return /(别|不要|不用|不许|禁止)[^，。]*?/.test(input) && verb.test(input);
}

async function processSingle(input, state, memory, settings = {}, context = {}, opts = {}) {
  const text = String(input || '').trim();
  const actions = []; const toolCalls = []; const failures = [];
  let llmCalls = 0; let reply = ''; let planPicked = '';
  // v0.2.6 M6：每轮记真实延迟——t0 是本轮开始，llmMs 是模型调用花的时间，
  // localMs = 总耗时 − llmMs（本地规则耗时）；llmUsage 是模型真报的 usage（没有就是 null）。
  const t0single = Date.now();
  let llmUsage = null; let llmMs = 0;
  const inTokens = estimateTokens(text);
  const addAction = (tool, args, ok, note, apply) => {
    const gate = safetyGate({ tool, args, needs: [] }, state, {});
    if (!gate.pass && gate.needConfirm) {
      const token = makePending({ tool, args });
      actions.push({ tool, args, status: 'need_confirm', confirmToken: token });
      toolCalls.push({ name: tool, arguments: args });
      reply += `这个操作需要你确认一下再办（确认 30 秒内有效）。`;
      return false;
    }
    if (!gate.pass) { failures.push({ tool, reason: gate.reason }); reply += gate.reason + '。'; return false; }
    // 门 6：执行前再查状态——执行前已满足的记 already，本次没有新动作，不是“这次办成的”
    const already = wasAlreadySatisfied(tool, args, state);
    const prevSnapshot = { acTemp: state.acTemp, acFan: state.acFan, volume: state.music?.volume };
    const before = JSON.stringify(state);
    try { if (apply) apply(); } catch (e) { failures.push({ tool, reason: String(e) }); return false; }
    updateDialogStateFromAction(memory, state, tool, args, prevSnapshot);
    const ev = receipt(tool, args, state, true, already ? '执行前已满足：本来就这样，本次没有新动作' : before !== JSON.stringify(state) ? '执行后状态已变，已核实' : '执行后重查，状态无变化');
    actions.push({ tool, args, status: 'done', already, evidence: ev });
    toolCalls.push({ name: tool, arguments: args });
    return true;
  };

  // 确认回复：本地待办，不经模型
  // v0.2.2 修：只认光秃秃的确认词（“好/好的/确认”加句末标点为止）。之前是前缀匹配，
  // “好热啊”以“好”开头就被当成确认上一条待办（打电话），空调没开、电话倒打出去了。
  const pend = latestPending();
  if (pend && /^(好|好的|确认|是的|可以|办吧|就这样)[，。！、\s]*$/.test(text)) {
    const a = pend.action;
    pending.delete(pend.token);
    addAction(a.tool, a.args, true, '', () => applyAction(a.tool, a.args, state));
    reply = '好的，按你确认的办了。';
    return finish();
  }
  if (pend && /^(不用了|取消|算了|别办了)[，。！、\s]*$/.test(text)) {
    pending.delete(pend.token);
    reply = '好的，取消了，没办。';
    return finish();
  }

  // 记忆回想（必须在“偏好陈述”之前：问句不能被当成陈述存起来）
  const roundQ = text.match(/第\s*([一二三四五六七八九十\d]+)\s*轮/);
  if (/我刚才让你干嘛了|第.*轮.*干嘛|第.*轮.*让你/.test(text) || roundQ) {
    const n = roundQ ? (CN_NUM[roundQ[1]] ?? Number(roundQ[1])) : memory.turns.length;
    const t = memory.turns.find((x) => x.n === n);
    if (t) { reply = `第 ${n} 轮你让我：${t.input}。我当时${t.text.slice(0, 60)}`; }
    else {
      const ar = (memory.archive || []).find((a) => { const [lo, hi] = String(a.rounds || '').split('-').map(Number); return n >= lo && n <= hi; });
      reply = ar ? `第 ${n} 轮已经归档了：${ar.summary}` : `第 ${n} 轮没有记录，一共记了 ${memory.turns.length} 轮（已归档 ${memorySummary(memory).archivedTurns} 轮）。`;
    }
    return finish();
  }
  // “我刚才问了什么？”——按对话记录如实回答，不编造；当前这句还没入账，所以取上一轮及更早的
  if (/我刚才问了什么|我上一句问了什么|我刚才说了什么|我上一句说了什么/.test(text)) {
    const prev = (memory.turns || []).filter((t) => t.input && t.input !== text);
    if (!prev.length) { reply = '你还没问过我什么，这是咱们的第一句。'; return finish(); }
    const last = prev.slice(-3);
    reply = prev.length === 1 ? `你刚才问的是：${last[0].input}` : `你刚才问的是：${last.map((t) => `“${t.input}”`).join('、')}。最近一句是“${last[last.length - 1].input}”。`;
    return finish();
  }
  // 跨轮指代：“还是上次那个温度” / “调回刚才的温度”——从槽位记忆/事实/历史轮次找，不丢给大模型
  if (/调回(?:刚才|之前|原来)(?:的|那个)?温度|恢复(?:刚才|之前|原来)(?:的|那个)?温度/.test(text)) {
    const prevT = memory.dialogState?.prevAcTemp;
    if (typeof prevT === 'number') {
      addAction('vehicle_temperature_control', { action: 'set', temperature: prevT }, true, '', () => { state.acTemp = prevT; state.ac = true; state.acMode = prevT >= 25 ? 'heat' : 'cool'; setFact(memory, 'tempPref', prevT, memory.turns.length + 1); });
      reply = `已为你恢复之前的温度，空调调到 ${fmtTempVal(prevT)} 度${prevT >= 25 ? '热风' : '冷风'}了。`; return finish();
    }
  }
  if (/还是上次(那个)?温度|按上次的温度|上次.*多少度/.test(text)) {
    const pref = memory.facts.tempPref ?? memory.dialogState?.lastAcTemp;
    let t = typeof pref === 'number' ? pref : null;
    if (t === null) {
      for (let i = memory.turns.length - 1; i >= 0; i--) {
        const pt = parseTemp(memory.turns[i].input || '');
        if (pt !== null && /空调|调|度|℃|°/.test(memory.turns[i].input || '') && !/天气|外面|室外/.test(memory.turns[i].input || '')) { t = pt; break; }
      }
    }
    if (t === null) { reply = '你还没定过温度，先说一个（比如“空调调到 24 度”）。'; return finish(); }
    addAction('vehicle_temperature_control', { action: 'set', temperature: t }, true, '', () => { state.acTemp = t; state.ac = true; state.acMode = t >= 25 ? 'heat' : 'cool'; });
    reply = `按上次的温度，空调调到 ${fmtTempVal(t)} 度${t >= 25 ? '热风' : '冷风'}了。`; return finish();
  }
  if (/还是上次(那个)?(地方|目的地)|上次去哪/.test(text)) {
    const d = memory.facts.destination;
    if (!d) { reply = '你还没说过常去哪，先告诉我（比如“我常去合肥南站”）。'; return finish(); }
    reply = `上次那个地方是${d}，要现在导航去吗？说“去${d}”就行。`; return finish();
  }
  // 相关性回想：按关键词相关度找，不只取最近 N 条；归档里的也找得到
  // “你还记得我说的 X 吗”不走这里（字符拼分太松，会把没说过的也判成记得），走下面精确分支
  if (/你还记得|我之前.*(问过|说过|让你)|记得我.*吗|我问过.*吗/.test(text) && !/你还记得我(说过|说的|讲过)/.test(text)) {
    const { hits, arch } = searchMemory(memory, text);
    if (!hits.length && !arch.length) { reply = '翻了一遍，没找到和这句相关的记录。你可以问“第 N 轮你让我干嘛了”按轮次查。'; return finish(); }
    const lines = hits.map((h) => `第 ${h.turn.n} 轮：你说“${h.turn.input}”，我回“${String(h.turn.text || '').slice(0, 40)}”`);
    if (arch.length) lines.push(`归档里还有：${arch.map((a) => a.arch.summary).join('；')}`);
    reply = `记得，相关的一共有 ${hits.length + arch.length} 条：\n${lines.join('\n')}`; return finish();
  }
  // “你还记得我说的 X 吗？”——先查事实库索引，再按原句逐字查对话记录（必须整词命中，字符拼分不算数）；查不到就老实说没记住，不编
  const rememberM = text.match(/你还记得我(说过|说的|讲过)?(.+?)(吗|么)?[？?\s]*$/);
  if (/你还记得/.test(text) && rememberM) {
    const kw = cleanFactVal(rememberM[2]);
    const hit = kw ? recallFact(memory, kw) : null;
    if (hit) { reply = `记得，你说过你的${hit.label}是${hit.value}。`; return finish(); }
    const turnHit = kw ? (memory.turns || []).find((t) => (t.input || '').includes(kw)) : null;
    if (turnHit) { reply = `记得，你说过：“${turnHit.input}”。`; return finish(); }
    reply = `不记得你说过${kw || '这个'}，你现在告诉我，我就记下来。`;
    return finish();
  }
  // 纠正覆盖：用户纠正过的事实覆盖旧的，不新旧打架
  const corrMusic = text.match(/不对[，。]?我喜欢(.+)|纠正一下[，。]?我喜欢(.+)|其实我喜欢的是(.+)/);
  if (corrMusic) {
    const fav = (corrMusic[1] || corrMusic[2] || corrMusic[3] || '').replace(/音乐|歌/g, '').trim();
    if (fav) { setFact(memory, 'music', fav, memory.turns.length + 1); reply = `改过来了，你喜欢的是${fav}，之前记的已覆盖。`; return finish(); }
  }
  // 纠正覆盖（通用）：不对，我叫 XX / 不对，我的宠物叫 XX / 不对，我的 X 是 Y —— 一律覆盖旧事实
  const corrName = text.match(/不对[，。]?我叫(.+)/);
  if (corrName) { const n = cleanFactVal(corrName[1]); if (n) { setFact(memory, 'name', n, memory.turns.length + 1); reply = `改过来了，你叫${n}，之前记的名字已覆盖。`; return finish(); } }
  const corrPetName = text.match(/不对[，。]?(我的)?宠物叫(.+)/);
  if (corrPetName) { const n = cleanFactVal(corrPetName[2]); if (n) { setFact(memory, 'petName', n, memory.turns.length + 1); reply = `改过来了，你的宠物叫${n}，之前记的已覆盖。`; return finish(); } }
  const corrFact = text.match(/(?:不对|纠正一下)[，。]?我的?(.{1,6}?)(是|叫)(.+)/);
  if (corrFact) {
    const attr = corrFact[1].replace(/[，。！、\s]/g, '');
    const val = cleanFactVal(corrFact[3]);
    const keyMap = { 名字: 'name', 爱好: 'hobby', 宠物: 'pet', 职业: 'job', 计划: 'plan', 住址: 'address' };
    if (attr && val && !/喜欢/.test(text)) { const k = keyMap[attr] || attr; setFact(memory, k, val, memory.turns.length + 1); reply = `改过来了，你的${factLabel(k)}是${val}，之前记的已覆盖。`; return finish(); }
  }
  if (/其实我不怕冷/.test(text)) { setFact(memory, 'coldSensitive', false, memory.turns.length + 1); state.preferences.coldSensitive = false; reply = '改过来了，你不怕冷，画像已更新。'; return finish(); }
  if (/其实我怕冷/.test(text)) { setFact(memory, 'coldSensitive', true, memory.turns.length + 1); state.preferences.coldSensitive = true; reply = '改过来了，你怕冷，画像已更新，下次规划按怕冷调。'; return finish(); }
  // 三电问答：本地规则直接答，0 次大模型调用
  if (/电量.*多少|还剩多少电|电池.*多少|SOC/i.test(text)) {
    const e = state.ev; recomputeEv(state);
    reply = `电量 ${e.battery.soc}%，还能跑约 ${e.battery.rangeKm} 公里（按当前电耗 ${e.control.consumptionKwh100} kWh/100km）${e.battery.charging ? `，正在充电，功率 ${e.chargePowerKw} kW，预计 ${e.chargeEtaMin} 分钟充满到 ${e.battery.chargeLimit}%` : ''}。`;
    if (e.battery.soc <= 20) reply += '电量不多了，建议选省电方案或去充电。';
    return finish();
  }
  if (/还能跑多远|续航.*多少|跑多远/.test(text)) {
    recomputeEv(state);
    reply = `还能跑约 ${state.ev.battery.rangeKm} 公里（电量 ${state.ev.battery.soc}%，电耗 ${state.ev.control.consumptionKwh100} kWh/100km）。`;
    return finish();
  }
  if (/百公里电耗|电耗.*多少/.test(text)) {
    recomputeEv(state);
    const e = state.ev;
    reply = `百公里电耗 ${e.control.consumptionKwh100} kWh：驾驶模式${e.motor.mode}基础 ${MODE_BASE[e.motor.mode] ?? 13.2}，附件耗电 ${e.accessoryKw} kW（空调、座椅加热这些），能量回收 ${e.control.regenLevel} 档抵掉一部分。`;
    return finish();
  }
  if (/正在充电吗|充电.*吗|充电状态/.test(text)) {
    recomputeEv(state);
    const e = state.ev;
    reply = e.battery.charging ? `正在充电，功率 ${e.chargePowerKw} kW，电量 ${e.battery.soc}%，预计 ${e.chargeEtaMin} 分钟充满到 ${e.battery.chargeLimit}%。` : `没在充电，电量 ${e.battery.soc}%，说“开始充电”就能充（上限 ${e.battery.chargeLimit}%）。`;
    return finish();
  }
  if (/电机功率|电机.*多少/.test(text)) {
    const e = state.ev;
    reply = `电机现在 ${e.motor.mode}模式，功率 ${e.motor.powerKw} kW，峰值 ${e.motor.peakKw} kW，扭矩 ${e.motor.torqueNm} N·m；整车实时总功率 ${e.liveKw ?? 0} kW（含空调、座椅这些附件）。`;
    return finish();
  }
  if (/我喜欢什么音乐/.test(text)) {
    const p = buildProfile(memory);
    reply = memory.facts.music
      ? `你喜欢${p.favoriteMusic}。`
      : `你还没单独说过最喜欢哪首，不过你的默认歌单是${p.music.join('、')}（比赛定的四首），常去${p.destination}。`;
    return finish();
  }
  // 事实问回（别名归一，见 RECALL_ALIASES）：同一个事实的多种问法先归一到同一个
  // canonical key 再查库；问法命中但库里没值就老实说没记住，不编、不复读问题。
  // v0.2.3 的 bug：这句没有问回分支，掉进事实抽取把“谁”存成了歌手，还覆盖了之前存的“薛之谦”。
  // 疑问形态守卫：只有带疑问词（谁/什么/怎么/哪）的句子才进问回——“我的爱好是跑步”
  // 这种陈述句不含疑问词，会继续往下走抽取分支被记下来，不会被当成提问。
  if (/谁|什么|怎么|哪/.test(text)) {
    const aliasHit = recallByAlias(memory, text);
    if (aliasHit) {
      reply = aliasHit.value ? factAnswer(aliasHit.key, aliasHit.value, memory) : factMissAnswer(aliasHit.key, memory);
      return finish();
    }
  }
  // 平时喜欢干什么：我一般喜欢干什么 / 我平时喜欢干什么
  if (/我一般喜欢干什么|我平时喜欢干什么|我平时喜欢做什么/.test(text)) {
    if (memory.facts.hobby) { reply = `你平时喜欢${memory.facts.hobby}。`; return finish(); }
    if (memory.facts.music) { reply = `你平时喜欢听${memory.facts.music}的歌。`; return finish(); }
    reply = '你还没告诉我你平时喜欢干什么。';
    return finish();
  }
  // 喜好问回：我的爱好是什么 / 我喜欢什么 / 我爱吃什么
  // “我的爱好是跑步。”是陈述句（不含疑问词，不会进上面的别名问回分支），要存下来，不是问回
  if (/我的爱好是什么|我的爱好是|我有什么爱好|我喜欢什么[^音]|我爱吃什么|我喜欢吃什么/.test(text)) {
    const hobbyStmt = text.match(/^我的爱好是(.+?)[。！？\s]*$/);
    if (hobbyStmt && !/什么|谁|哪/.test(hobbyStmt[1])) {
      const v = cleanFactVal(hobbyStmt[1]);
      if (v) { setFact(memory, 'hobby', v, memory.turns.length + 1); reply = `记下来了，你的爱好是${v}。`; return finish(); }
    }
    if (/我爱吃什么|我喜欢吃什么/.test(text)) {
      reply = memory.facts.food ? `你爱吃${memory.facts.food}。` : (memory.facts.hobby ? `你说过你的爱好是${memory.facts.hobby}，爱吃的还没单独说过。` : '你还没告诉我你爱吃什么。');
      return finish();
    }
    reply = memory.facts.hobby ? `你的爱好是${memory.facts.hobby}。` : (memory.facts.music ? `你说过喜欢${memory.facts.music}，爱好还没单独说过。` : '你还没告诉我你的爱好。');
    return finish();
  }
  // 宠物问回：我的宠物是什么 / 它叫什么 / 什么颜色 / 喜欢什么 / 几岁
  if (/我的宠物|我养了什么|我有什么宠物|我的宠物叫什么|它叫什么|我的宠物是什么颜色|它是什么颜色|我的宠物喜欢什么|它喜欢什么|我的宠物几岁|它今年几岁|它几岁/.test(text)) {
    const f = memory.facts;
    if (/叫什么/.test(text)) { reply = f.petName ? `你的宠物叫${f.petName}。` : (f.pet ? `你养了${f.pet}，但还没告诉我它叫什么。` : '你还没告诉我你养了什么宠物。'); return finish(); }
    if (/颜色/.test(text)) { reply = f.petColor ? `你的宠物是${f.petColor}的。` : (f.pet ? `你养了${f.pet}，但还没告诉我它是什么颜色。` : '你还没告诉我你养了什么宠物。'); return finish(); }
    if (/喜欢什么/.test(text)) { reply = f.petLikes ? `你的宠物喜欢${f.petLikes}。` : (f.pet ? `你养了${f.pet}，但还没告诉我它喜欢什么。` : '你还没告诉我你养了什么宠物。'); return finish(); }
    if (/几岁/.test(text)) { reply = f.petAge ? `你的宠物今年${f.petAge}。` : (f.pet ? `你养了${f.pet}，但还没告诉我它几岁。` : '你还没告诉我你养了什么宠物。'); return finish(); }
    reply = f.pet ? `你的宠物是${f.pet}${f.petName ? `，叫${f.petName}` : ''}。` : '你还没告诉我你养了什么宠物。';
    return finish();
  }
  // 通用问回（v0.2.3）：我的 X 是什么——从事实库索引里查，查不到就老实说没记住，不编
  const myWhat = text.match(/我的(.{1,6})是什么[？?\s]*$/);
  if (myWhat && !/名字|爱好|宠物/.test(myWhat[1])) {
    const hit = recallFact(memory, myWhat[1]);
    reply = hit ? `你的${hit.label}是${hit.value}。` : `你还没告诉我你的${myWhat[1]}是什么。`;
    return finish();
  }

  // ---- 自我介绍与事实陈述：先记进长期记忆事实库，再回话（v0.2.3 通用抽取）----
  // v0.2.4 提问 guard（头等大事）：带疑问词或问号的句子只问回、不记。
  // 否则“我喜欢听谁的歌曲？”会被当成陈述句抽取，把“谁”存成歌手，还覆盖掉之前存的“薛之谦”；
  // “我的性格是什么？”会被抽成性格=“什么”。问回分支都在上面，这里只剩陈述句能进抽取。
  const isQuestion = /[？?]\s*$/.test(text) || /谁|哪|吗|么|是不是|是否|什么|多少|怎么|为什么|如何|还是/.test(text);
  // 名字：我叫 X / 我的名字是 X / 我是 X（X 是人名时；X 是学生/司机这类职业时记职业）
  const ROLES = ['学生', '老师', '司机', '程序员', '医生', '护士', '工程师', '设计师', '老板', '农民', '工人', '公务员', '研究生', '大学生', '高中生', '初中生', '小学生', '厨师', '警察', '律师', '会计', '销售', '主播'];
  const nameM = text.match(/^(?:我叫|我的名字是|我名字叫)\s*(.{1,12}?)[。！？，、\s]*$/) || text.match(/^我是\s*(.{1,12}?)[。！？，、\s]*$/);
  if (nameM && !isQuestion && !/来|想|要|去|的|在|会|能|是来|是想/.test(nameM[1])) {
    const n = cleanFactVal(nameM[1]);
    if (n && n.length <= 12) {
      if (ROLES.includes(n)) { setFact(memory, 'job', n, memory.turns.length + 1); reply = `记下来了，你的职业是${n}，已更新到你的人物画像。`; }
      else { setFact(memory, 'name', n, memory.turns.length + 1); reply = `记下来了，你叫${n}，以后就这么叫你。`; }
      return finish();
    }
  }
  // 宠物：我养了 X / 我的宠物是 X / 我家养了 X / 我有一只 X
  const petM = text.match(/^(?:我养了|我的宠物是|我家养了|我有一只|我养了一只|我家有一只)\s*(.{1,12}?)[。！？，、\s]*$/);
  if (petM && !isQuestion) {
    const p = cleanFactVal(petM[1]).replace(/^(一只|一条|一个|只|条|个)/, '');
    if (p) { setFact(memory, 'pet', p, memory.turns.length + 1); reply = `记下来了，你养了${p}，已更新到你的人物画像。`; return finish(); }
  }
  // 宠物特征：它叫 X / 它是 X 色的 / 它喜欢 X / 它今年 X 岁 / 它 X 岁
  const petFeat = text.match(/^它叫\s*(.{1,12}?)[。！？，、\s]*$/) || text.match(/^它是\s*(.{1,6})色的[。！？\s]*$/) || text.match(/^它喜欢\s*(.{1,12}?)[。！？，、\s]*$/) || text.match(/^它今年\s*(\d{1,2})\s*岁[。！？\s]*$/) || text.match(/^它\s*(\d{1,2})\s*岁[。！？\s]*$/);
  if (petFeat && !isQuestion) {
    if (/^它叫/.test(text)) { const v = cleanFactVal(petFeat[1]); if (v) { setFact(memory, 'petName', v, memory.turns.length + 1); reply = `记下来了，你的宠物叫${v}。`; return finish(); } }
    if (/它是/.test(text) && /色/.test(text)) { setFact(memory, 'petColor', `${cleanFactVal(petFeat[1])}色`, memory.turns.length + 1); reply = `记下来了，你的宠物是${cleanFactVal(petFeat[1])}色的。`; return finish(); }
    if (/它喜欢/.test(text)) { const v = cleanFactVal(petFeat[1]); if (v) { setFact(memory, 'petLikes', v, memory.turns.length + 1); reply = `记下来了，你的宠物喜欢${v}。`; return finish(); } }
    if (/岁/.test(text)) { setFact(memory, 'petAge', `${petFeat[1]}岁`, memory.turns.length + 1); reply = `记下来了，你的宠物今年${petFeat[1]}岁。`; return finish(); }
  }
  // 喜欢养什么宠物：我喜欢养猫 / 我喜欢养狗（放喜好分支前面，不然会被当成普通爱好存成“养猫”）
  if (!isQuestion) {
    const petLikeM = text.match(/^我喜欢养(.+?)[。！？\s]*$/);
    if (petLikeM) {
      const v = cleanFactVal(petLikeM[1]);
      if (v && !/什么|谁|哪/.test(v)) { setFact(memory, 'petLike', v, memory.turns.length + 1); reply = `记下来了，你喜欢养${v}。`; return finish(); }
    }
    // 喜欢什么样的人：我喜欢开朗的人 / 我喜欢温柔的人（只存“开朗”本身，“的人”由问回时补；
    // v0.2.3 存的是“开朗的人”，问回又补一个“的人”，答成了“开朗的人的人”）
    const peopleM = text.match(/^我喜欢(.+?)的人[。！？\s]*$/);
    if (peopleM) {
      const v = cleanFactVal(peopleM[1]);
      if (v && !/什么|谁|哪/.test(v)) { setFact(memory, 'peopleLike', v, memory.turns.length + 1); reply = `记下来了，你喜欢${v}的人。`; return finish(); }
    }
    // 习惯：我每天早上跑步 / 我经常跑步 / 我习惯早起 / 我每周去健身
    const habitM = text.match(/^我每天(.+?)[。！？\s]*$/) || text.match(/^我经常(.+?)[。！？\s]*$/) || text.match(/^我习惯(.+?)[。！？\s]*$/) || text.match(/^我每周(.+?)[。！？\s]*$/);
    if (habitM) {
      const prefix = /^我每天/.test(text) ? '每天' : /^我经常/.test(text) ? '经常' : /^我每周/.test(text) ? '每周' : '';
      const v = cleanFactVal(habitM[1]);
      if (v && !/什么|谁|哪/.test(v)) { setFact(memory, 'habit', `${prefix}${v}`, memory.turns.length + 1); reply = `记下来了，你的习惯是${prefix}${v}。`; return finish(); }
    }
    // 性格：我性格比较内向 / 我性格内向 / 我比较内向 / 我很外向
    const persM = text.match(/^我性格(.+?)[。！？\s]*$/) || text.match(/^我(比较|很|挺)(内向|外向|开朗|活泼|安静|幽默|随和|急躁|耐心|细心|大方|腼腆)[。！？\s]*$/);
    if (persM) {
      const val = persM[2] ? `${persM[1]}${persM[2]}` : persM[1];
      const vv = cleanFactVal(val);
      if (vv && !/什么|谁|哪/.test(vv)) { setFact(memory, 'personality', vv, memory.turns.length + 1); reply = `记下来了，你的性格${vv}。`; return finish(); }
    }
    // 身体特征：我个子比较高 / 我身高180 / 我比较高 / 我比较胖
    const bodyM = text.match(/^我个子(.+?)[。！？\s]*$/) || text.match(/^我身高\s*(\d+)[。！？\s]*$/) || text.match(/^我(比较|很|挺)(高|矮|胖|瘦|壮)[。！？\s]*$/);
    if (bodyM) {
      let vv = '';
      if (/^我身高/.test(text)) vv = `身高${bodyM[1]}cm`;
      else if (bodyM[2]) vv = `${bodyM[1]}${bodyM[2]}`;
      else vv = `个子${cleanFactVal(bodyM[1])}`;
      vv = cleanFactVal(vv);
      if (vv && !/什么|谁|哪/.test(vv)) { setFact(memory, 'bodyTrait', vv, memory.turns.length + 1); reply = `记下来了，你的身体特征是${vv}。`; return finish(); }
    }
  }
  // 喜好：我喜欢 X / 我爱吃 X / 我常听 X（音乐类进 music，别的进 hobby；脏数据先洗干净）
  if (/我喜欢|我爱吃|我常听|我爱喝/.test(text) && !isQuestion && !/播放|放|来一首/.test(text) && !/什么/.test(text)) {
    const likeM = text.match(/我喜欢(.+?)[。！？\s]*$/) || text.match(/我爱吃(.+?)[。！？\s]*$/) || text.match(/我常听(.+?)[。！？\s]*$/) || text.match(/我爱喝(.+?)[。！？\s]*$/);
    const raw = likeM ? cleanFactVal(likeM[1]) : '';
    if (raw) {
      if (/我爱吃/.test(text)) { setFact(memory, 'food', raw, memory.turns.length + 1); setFactInferred(memory, 'hobby', `吃${raw}`, memory.turns.length + 1); reply = `记下来了，你爱吃${raw}。`; return finish(); }
      if (/歌|音乐|歌手|唱/.test(text) || /我常听/.test(text) || (MOCK.songs || []).includes(raw)) {
        const singer = raw.replace(/^(听|唱)/, '').replace(/(的)?(歌|音乐|歌曲).*$/, '').trim();
        // 防脏：疑问词（谁/哪/什么）绝不进事实库——提问句已被上面的 isQuestion 拦住，这里是第二道门
        if (singer && !/谁|哪|什么/.test(singer)) setFact(memory, 'music', singer, memory.turns.length + 1);
        if (!/谁|哪|什么/.test(singer || raw)) setFactInferred(memory, 'hobby', `听${singer || raw}的歌`, memory.turns.length + 1);
        reply = `记下来了，你喜欢${singer || raw}。`;
        return finish();
      }
      setFact(memory, 'hobby', raw, memory.turns.length + 1);
      reply = `记下来了，你喜欢${raw}。`;
      return finish();
    }
  }
  // 通用事实（v0.2.3）：我的 X 是 Y —— 名字/爱好/宠物/职业/计划/住址……凡是用户陈述的事实都抽取
  const myIs = text.match(/^我的(.{1,6})是(.{1,16}?)[。！？，、\s]*$/);
  if (myIs && !isQuestion && !/名字|爱好|宠物/.test(myIs[1])) {
    const attr = myIs[1];
    const val = cleanFactVal(myIs[2]);
    const keyMap = { 职业: 'job', 计划: 'plan', 住址: 'address', 工作地点: 'workplace', 学校: 'school', 家乡: 'hometown', 车: 'car', 生日: 'birthday' };
    if (attr && val) { const k = keyMap[attr] || attr; setFact(memory, k, val, memory.turns.length + 1); reply = `记下来了，你的${factLabel(k)}是${val}。`; return finish(); }
  }
  // 过敏源：我对 X 过敏（“我对花生过敏”）
  const allergyM = text.match(/我对(.+?)过敏/);
  if (allergyM && !isQuestion) {
    const src = cleanFactVal(allergyM[1]);
    setFact(memory, 'allergy', true, memory.turns.length + 1); state.preferences.allergy = true;
    if (src) setFact(memory, 'allergySource', src, memory.turns.length + 1);
    reply = src ? `记下来了，你对${src}过敏，以后规划和吃饭都按这个避开。` : '记下来了，你过敏，以后按这个画像推荐。';
    return finish();
  }
  // 计划：我下周要去 X / 我要去 X / 我计划 X / 我打算 X
  const planM = text.match(/^我(下周|明天|后天|下个月|今年|明年)?(要|准备|打算|计划)?去(.+?)[。！？\s]*$/) || text.match(/^我(计划|打算)(.+?)[。！？\s]*$/);
  if (planM && !isQuestion && /去|计划|打算|出差|旅游|旅行|回家|上班|上学/.test(text) && !/导航|规划三套|帮我规划/.test(text)) {
    const val = cleanFactVal((planM[3] ? `${planM[1] || ''}去${planM[3]}` : planM[2]) || '');
    if (val) { setFact(memory, 'plan', val, memory.turns.length + 1); reply = `记下来了，你的计划是${val}。`; return finish(); }
  }
  // 住址 / 工作地点 / 学校：我住在 X / 我家在 X / 我在 X 工作 / 我在 X 上学
  const liveM = text.match(/^我住在(.+?)[。！？\s]*$/) || text.match(/^我家在(.+?)[。！？\s]*$/);
  if (liveM && !isQuestion) { const v = cleanFactVal(liveM[1]); if (v) { setFact(memory, 'address', v, memory.turns.length + 1); reply = `记下来了，你住在${v}。`; return finish(); } }
  const workM = text.match(/^我在(.+?)(工作|上班)[。！？\s]*$/) || text.match(/^我在(.+?)(上学|读书)[。！？\s]*$/);
  if (workM && !isQuestion) {
    const v = cleanFactVal(workM[1]);
    if (v) {
      if (/上学|读书/.test(text)) { setFact(memory, 'school', v, memory.turns.length + 1); reply = `记下来了，你在${v}上学。`; }
      else { setFact(memory, 'workplace', v, memory.turns.length + 1); reply = `记下来了，你在${v}工作。`; }
      return finish();
    }
  }
  // 人物画像事实：只记用户亲口说的（怕冷/怕热/过敏/通勤/长途/常去哪），进 memory.facts，
  // 画像面板和三套方案都从这里读；没说的保持“未说”，不编。
  if (/我怕冷|我怕热|我过敏|我孩子过敏|我通勤|我长途|我常去|我经常去|我省电/.test(text)) {
    const bits = [];
    if (/怕冷/.test(text)) { setFact(memory, 'coldSensitive', true, memory.turns.length + 1); state.preferences.coldSensitive = true; bits.push('怕冷'); }
    if (/怕热/.test(text)) { setFact(memory, 'heatSensitive', true, memory.turns.length + 1); state.preferences.heatSensitive = true; bits.push('怕热'); }
    if (/过敏/.test(text)) { setFact(memory, 'allergy', true, memory.turns.length + 1); state.preferences.allergy = true; bits.push('过敏'); }
    if (/通勤/.test(text)) { setFact(memory, 'tripType', '通勤', memory.turns.length + 1); bits.push('通勤'); }
    if (/长途/.test(text)) { setFact(memory, 'tripType', '长途', memory.turns.length + 1); bits.push('长途为主'); }
    if (/省电/.test(text)) { bits.push('省电优先'); }
    const destM = text.match(/我常去(.+)|我经常去(.+)/);
    if (destM) {
      const d = (destM[1] || destM[2] || '').replace(/[，。！、\s].*$/, '').trim();
      if (d) { setFact(memory, 'destination', d, memory.turns.length + 1); bits.push('常去' + d); }
    }
    reply = bits.length ? `记下来了：${bits.join('、')}，已更新到你的人物画像，下次规划直接按这个画像推荐。` : '记下来了，下次规划直接按这个画像推荐。';
    return finish();
  }

  // 问句按状态回答，不调工具（原版修复）。注意“空调”二字里有“调”，
  // 所以否定 guard 只认“调到/调成/调高/调低/设为/改成”这类动作词，不认单字“调”。
  // 区分室外气温闲聊与车内空调温度查询：聊天气/室外温度绝不改动车内空调状态与多轮槽位焦点。
  const hasTempAdjustVerb = /调到|调成|调至|调高|调低|升高|降低|上调|下调|设为|设成|设到|改成|改到|开到|定在|定到/.test(text);
  if (!hasTempAdjustVerb && /外面|室外|外头|今天|明天|天气|气温/.test(text) && /(?:多少|几)\s*(?:摄氏度|℃|°[Cc]?|度)|温度(?:是)?(?:多少|怎么样|高不高|低不低)|气温(?:是)?(?:多少|怎么样)/.test(text)) {
    const w = MOCK.weather || { city: '合肥', dayweather: '小雨', temperature: 18 };
    reply = `${w.city}现在室外${w.dayweather} ${w.temperature}°C（车内空调当前保持在 ${fmtTempVal(state.acTemp)}°C）。`;
    return finish();
  }
  if (!hasTempAdjustVerb && (/空调现在多少(?:摄氏)?度|现在多少(?:摄氏)?度|车[内里](?:现在)?(?:温度)?(?:多少|几)(?:摄氏)?度|空调(?:现在)?(?:几度|多少℃|多少°C|温度是多少)/.test(text))) {
    reply = `空调现在 ${fmtTempVal(state.acTemp)} 度，${state.acMode === 'cool' ? '制冷' : '制热'}，风量 ${state.acFan} 档。`;
    return finish();
  }
  if (/音量多少/.test(text)) { reply = `音量现在 ${state.music.volume}。`; return finish(); }
  if (/导航去哪了|去哪儿了/.test(text)) { reply = state.navigation.destination ? `正在导航去${state.navigation.destination}。` : '现在没有在导航。'; return finish(); }

  // 规划四维方案（原创创新点 1 + 电化学护电池升级）：按人物画像调（保留 218/253/251 精确基准，新增第 4 套“护电池”方案）
  if (/规划|帮我规划|三套方案|四套方案|去.*帮我/.test(text) || (/去(.{2,10})/.test(text) && /规划/.test(text))) {
    const dest = cleanDestName((text.match(/去(.+?)(帮我|规划|一下|$)/) || [])[1]?.replace(/帮我|规划/g, '') || '') || '合肥南站';
    const soc = state.ev.battery.soc;
    const plans = tripPlans(dest, buildProfile(memory), soc, state);
    addAction('energy_plan', { destination: dest }, true, '', () => {});
    const [c, e, h, g] = plans.plans;
    const r = await routeFor(dest, selectedStrategyOf(context), settings, context);
    if (r.ok) {
      state.navigation = { status: 'planned', destination: dest, distanceKm: r.distanceKm, minutes: r.minutes, route: r.source, strategy: r.strategy, origin: r.origin, waypoints: r.waypoints, points: r.points, lnglat: r.lnglat || [], roads: r.roads, eta: r.eta };
      addEpisode(memory, 'plan', `规划去${dest}：舒适剩 ${c.remaining_km} 公里 / 省电剩 ${e.remaining_km} 公里 / 健康剩 ${h.remaining_km} 公里 / 护电池剩 ${g.remaining_km} 公里`, memory.turns.length + 1);
    }
    const bill = (p) => `电耗 ${p.evBill.cons}，路上用 ${p.evBill.usedKwh} kWh，到站剩 ${p.evBill.leftKwh} kWh（真实续航 ${p.real_remaining_km} km · ${p.wear_grade}）`;
    reply = `去${plans.destination}（${plans.distanceKm} 公里，约 ${plans.minutes} 分钟），三套方案加电化学护电池方案都算好了，你只做选择（出发电量 ${soc}%，电芯 ${state.ev.battery.tempC}°C，可用 ${planArrival(plans.distanceKm, soc, '舒适', state).energyKwh} kWh）：\n舒适：剩 ${c.remaining_km} 公里，功率 ${c.power_kw} kW，${bill(c)}，${c.air}。\n省电：剩 ${e.remaining_km} 公里，功率 ${e.power_kw} kW，${bill(e)}，${e.air}。\n健康：剩 ${h.remaining_km} 公里，功率 ${h.power_kw} kW，${bill(h)}，${h.air}。\n护电池：剩 ${g.remaining_km} 公里，功率 ${g.power_kw} kW，${bill(g)}，${g.air}。\n你说“选省电的”或“选护电池的”就按这套执行并开始导航。`;
    if (r.ok) reply += `\n路线已画到地图上：${(r.roads || []).join(' → ') || '主干道'}，预计 ${r.eta} 到。`;
    const rn = reachabilityNote(state, plans.distanceKm);
    if (rn) reply += `\n${rn}`;
    if (plans.profileNote) reply += `\n${plans.profileNote}。`;
    return finish();
  }
  if (/选(舒适|省电|健康|护电池)/.test(text)) {
    const pick = /护电池/.test(text) ? '护电池' : /省电/.test(text) ? '省电' : /健康/.test(text) ? '健康' : '舒适';
    planPicked = pick;
    const plans = tripPlans(state.navigation.destination || '合肥南站', buildProfile(memory), state.ev.battery.soc, state);
    const p = plans.plans.find((x) => x.label === pick) || plans.plans[0];
    // v0.2.4：选完方案就执行并开始导航——导航状态切到 navigating，方案卡片退下、切到导航屏，不许一直卡在方案上
    const rPick = await routeFor(plans.destination, selectedStrategyOf(context), settings, context);
    if (rPick.ok) {
      state.navigation = { status: 'navigating', destination: plans.destination, distanceKm: rPick.distanceKm, minutes: rPick.minutes, route: rPick.source, strategy: rPick.strategy, origin: rPick.origin, waypoints: rPick.waypoints, points: rPick.points, lnglat: rPick.lnglat || [], roads: rPick.roads, eta: rPick.eta };
    } else {
      state.navigation = { status: 'navigating', destination: plans.destination, distanceKm: plans.distanceKm, minutes: plans.minutes, route: 'mock', strategy: selectedStrategyOf(context), origin: '合肥大学', waypoints: [], points: [], lnglat: [], roads: [], eta: etaFor(plans.minutes) };
    }
    addAction('energy_plan_apply', { plan: pick }, true, '', () => {
      state.powerKw = p.power_kw;
      if (pick === '护电池') {
        applyBatterySceneMode(state, state.ev.battery.tempC < 10 ? 'winter_guard' : 'daily');
      } else {
        state.ev.motor.mode = pick === '省电' ? '经济' : '舒适';
        if (pick === '健康') { state.purifier = true; state.recirculation = 'fresh'; state.pm25Inside = 40; }
        if (pick === '省电') { state.acFan = 1; }
      }
    });
    recomputeEv(state);
    addEpisode(memory, 'plan', `选了${pick}方案去${plans.destination}，到站剩 ${p.remaining_km} 公里`, memory.turns.length + 1);
    reply = `好的，按${pick}方案执行，到站表显剩 ${p.remaining_km} 公里 / 电化学真实剩 ${p.real_remaining_km} 公里（电耗 ${p.evBill.cons}，路上用 ${p.evBill.usedKwh} kWh，到站剩 ${p.evBill.leftKwh} kWh，寿命评级：${p.wear_grade}）。已和电池热管理联动：电芯 ${state.ev.battery.tempC}°C（${state.ev.electrochem.diagnosis.tempZone}），座舱与三电同步协同。已开始导航去${plans.destination}，约 ${plans.minutes} 分钟，路线已画到地图上。`;
    return finish();
  }

  // 否定词：别开空调等，一律不执行
  if (hasNegation(text, /空调/)) { failures.push({ tool: 'vehicle_climate_control', reason: '否定句，不执行' }); reply = '好的，不开空调。'; return finish(); }
  if (hasNegation(text, /车窗|窗/)) { reply = '好的，不动车窗。'; return finish(); }

  // 隐式表达（培训要求）
  if (/外面下雨了|下雨了/.test(text)) {
    const anyOpen = Object.values(state.windows).some((v) => v > 0);
    if (anyOpen) { addAction('vehicle_window_control', { action: 'close', window: 'windows' }, true, '', () => { state.windows = { FL: 0, FR: 0, RL: 0, RR: 0 }; }); reply = '外面下雨了，车窗都关上了。'; }
    else reply = '外面下雨了，车窗本来就是关着的。';
    return finish();
  }
  if (/有点闷|闷了|透透气|换气/.test(text)) {
    addAction('air_purify_control', { action: 'vent' }, true, '', () => { state.recirculation = 'fresh'; state.purifier = true; });
    reply = '给你换气了：外循环新风加空气净化。';
    return finish();
  }

  // 场景模式：孩子困了 / 好烦啊（一次改多项，回复逐项说清）
  if (/孩子困了|宝宝困了|孩子要睡|孩子睡着了/.test(text)) {
    addAction('vehicle_light_control', { action: 'close', light: 'interior' }, true, '', () => { state.interiorLight = false; });
    addAction('music_volume_control', { action: 'set', volume: 20 }, true, '', () => { state.music.volume = 20; });
    addAction('vehicle_temperature_control', { action: 'set', temperature: 24 }, true, '', () => { state.acTemp = 24; state.acMode = 'cool'; state.ac = true; state.acFan = 1; });
    addAction('vehicle_window_control', { action: 'close' }, true, '', () => { state.windows = { FL: 0, FR: 0, RL: 0, RR: 0 }; });
    addAction('music_play', { query: '向云端' }, true, '', () => { state.music.playing = true; state.music.song = '向云端'; });
    reply = '孩子困了，我帮你调好了：车内灯关了，音量降到 20，空调 24 度低风 1 档，车窗全关了，正在放轻音乐向云端。';
    return finish();
  }
  if (/好烦|心情不好|烦死了|心烦/.test(text)) {
    addAction('air_purify_control', { action: 'vent' }, true, '', () => { state.recirculation = 'fresh'; state.purifier = true; });
    addAction('music_volume_control', { action: 'set', volume: 30 }, true, '', () => { state.music.volume = 30; });
    addAction('music_play', { query: '小苹果' }, true, '', () => { state.music.playing = true; state.music.song = '小苹果'; });
    reply = '换好气了：外循环新风加空气净化，音量降到 30，正在放轻快的小苹果。';
    return finish();
  }

  // 冷热分清（v0.2.2 修：补上光秃秃的“冷了/热了”和“有点冷/有点热/我冷了/我热了”；
  // 之前只认“好冷/很冷/冷死了”这类词，“冷了”“热了”全掉进“本地规则答不上来”，空调就不开）
  // 冷热分清（排除纯粹讨论今天/明天/外面天气的句子，防止闲聊天气误改空调设定）
  if (!/今天天气|明天天气|昨天天气|外面天气/.test(text) && /热死了|好热|太热了|很热|有点热|热了|我热了|热得不行|感觉热|觉得热|我现在.*热|凉快凉快|凉快点/.test(text)) {
    addAction('vehicle_temperature_control', { action: 'set', temperature: 20 }, true, '', () => { state.acTemp = 20; state.acMode = 'cool'; state.ac = true; });
    reply = '给你调到 20 度冷风了。';
    return finish();
  }
  if (!/今天天气|明天天气|昨天天气|外面天气/.test(text) && /冷死了|好冷|太冷了|很冷|有点冷|冷了|我冷了|冷得不行|感觉冷|觉得冷|我现在.*冷|暖和暖和|暖和点/.test(text)) {
    addAction('vehicle_temperature_control', { action: 'set', temperature: 26 }, true, '', () => { state.acTemp = 26; state.acMode = 'heat'; state.ac = true; state.seatHeating.driver = 2; });
    reply = '给你调到 26 度热风，加座椅加热。';
    return finish();
  }

  // 座椅加热：每个座位单独开/关、调档（0-3 档）；只说“打开”没说几档默认 2 档
  const SEAT_NAME = { 主驾: 'driver', 副驾: 'passenger', 主驾驶: 'driver', 副驾驶: 'passenger', 左后: 'rearLeft', 中间: 'rearMiddle', 中后: 'rearMiddle', 右后: 'rearRight', 后排中间: 'rearMiddle' };
  const SEAT_LABEL = { driver: '主驾', passenger: '副驾', rearLeft: '左后', rearMiddle: '中间', rearRight: '右后' };
  const seatM = text.match(/(主驾驶|副驾驶|主驾|副驾|左后|中后|中间|右后|后排中间)?\s*座椅加热/);
  if (seatM) {
    const key = SEAT_NAME[seatM[1] || '主驾'] || 'driver';
    const label = SEAT_LABEL[key];
    const lvM = text.match(/([一二三\d])\s*档/);
    const level = lvM ? clamp(CN_NUM[lvM[1]] ?? Number(lvM[1]), 0, 3) : null;
    if ((/关闭|关掉/.test(text) || /座椅加热关/.test(text)) && !/打开/.test(text)) {
      const already = (state.seatHeating[key] || 0) === 0;
      addAction('vehicle_comfort_control', { action: 'off', seat: key }, true, '', () => { state.seatHeating[key] = 0; });
      reply = already ? `${label}座椅加热本来就关着。` : `${label}座椅加热关了。`; return finish();
    }
    const lv = level !== null ? level : 2;
    const already = state.seatHeating[key] === lv;
    addAction('vehicle_comfort_control', { action: 'set', seat: key, level: lv }, true, '', () => { state.seatHeating[key] = lv; });
    reply = already ? `${label}座椅加热本来就是 ${lv} 档。` : level !== null ? `${label}座椅加热调到 ${lv} 档了。` : `${label}座椅加热打开了，${lv} 档。`;
    return finish();
  }
  // 方向盘加热：单独开/关
  if (/方向盘加热/.test(text)) {
    if ((/关闭|关掉/.test(text) || /方向盘加热关/.test(text)) && !/打开/.test(text)) {
      const already = !state.steeringWheelHeater;
      addAction('vehicle_comfort_control', { action: 'off', part: 'steering_wheel' }, true, '', () => { state.steeringWheelHeater = false; });
      reply = already ? '方向盘加热本来就关着。' : '方向盘加热关了。'; return finish();
    }
    const already = !!state.steeringWheelHeater;
    addAction('vehicle_comfort_control', { action: 'on', part: 'steering_wheel' }, true, '', () => { state.steeringWheelHeater = true; });
    reply = already ? '方向盘加热本来就开着。' : '方向盘加热打开了。'; return finish();
  }
  // 空调风量：单独调档（1-5 档）或大一点/小一点
  if (/风量/.test(text) && /几档|多少/.test(text)) { reply = `风量现在 ${state.acFan} 档（1-5 档）。`; return finish(); }
  const fanM = text.match(/风量[^，。]*?([一二三四五\d])\s*档/);
  if (/风量/.test(text) && fanM) {
    const n = clamp(CN_NUM[fanM[1]] ?? Number(fanM[1]), 1, 5);
    addAction('vehicle_climate_control', { action: 'set_fan', fan: n }, true, '', () => { state.acFan = n; });
    reply = `风量调到 ${n} 档了。`; return finish();
  }
  if (/风大一点|风量大|风量调高|风量高|风大/.test(text)) {
    const n = clamp((state.acFan || 3) + 1, 1, 5);
    addAction('vehicle_climate_control', { action: 'fan_up' }, true, '', () => { state.acFan = n; });
    reply = `风量调大到 ${n} 档了。`; return finish();
  }
  if (/风小一点|风量小|风量调低|风量低|风小/.test(text)) {
    const n = clamp((state.acFan || 3) - 1, 1, 5);
    addAction('vehicle_climate_control', { action: 'fan_down' }, true, '', () => { state.acFan = n; });
    reply = `风量调小到 ${n} 档了。`; return finish();
  }

  // ---- 电池电化学协同（4 大新工具：体检 / 预热与温窗热协同 / 体系差异充放电策略 / 四大护电池场景）----
  // -1) 跨温区长途热管理推演（例：“从合肥去东北温差大，怎么保护电池？” / “跨温区长途护航”）
  if (/东北|哈尔滨|沈阳|跨温区|温差大/.test(text)) {
    addAction('ev_scene_mode', { scene: 'cross_climate', route: 'hefei_northeast' }, true, '', () => {
      applyBatterySceneMode(state, 'cross_climate');
    });
    const cc = state.ev.crossClimate;
    const lines = cc.stages.map((s, i) =>
      `${i + 1}. ${s.city}（环境 ${s.ambientC}°C）：传统沉默BMS电芯 ${s.silentCellC}°C（内阻 ${s.silentRRatio}x，析锂${s.silentPlating}） → 本车机【${s.action}】稳在 ${s.managedCellC}°C（内阻 ${s.managedRRatio}x，析锂${s.managedPlating}${s.fastChargeSavedMin > 0 ? `，快充省 ${s.fastChargeSavedMin} 分钟` : ''}）`
    ).join('\n');
    reply = `【跨温区长途护航 · ${cc.title}（${cc.totalKm} 公里，温差 ${cc.deltaAmbientC}°C）】\n${cc.summary}\n${lines}\n已自动将车辆切入「跨温区长途护航」，你也可以在三电屏亲手点选每个路段查看实时电化学变化！`;
    return finish();
  }
  // -0.5) 紧急长续航 / 应急用电 / 舒适优先 / 热管理策略自主切换
  if (/紧急长续航|应急长续航|紧急用电|应急供电|V2L/i.test(text)) {
    addAction('ev_scene_mode', { scene: 'emergency_long_range' }, true, '', () => {
      applyBatterySceneMode(state, 'emergency_long_range');
    });
    const ec = state.ev.electrochem;
    reply = `已切入「紧急长续航 / 应急用电」：已为你临时解锁 100% 充电上限并开启应急供电就绪，电机切经济限高倍率降低 I²R 热损，热管理切为「电驱余热回收」，最大化可提取能量（当前真实续航 ${ec.realRangeKm} 公里）。`;
    return finish();
  }
  if (/舒适优先/.test(text)) {
    addAction('ev_scene_mode', { scene: 'comfort_priority' }, true, '', () => {
      applyBatterySceneMode(state, 'comfort_priority');
    });
    const ec = state.ev.electrochem;
    reply = `已切入「舒适优先」：座舱恒温 22°C（3 档风）、动力输出平顺；当前实时电耗 ${ec.realConsKwh100} kWh/100km，真实续航 ${ec.realRangeKm} 公里（比省电模式少跑约 28 公里，权衡透明由你做主）。`;
    return finish();
  }
  if (/余热回收|优先保电池|主动液冷|热管理.*改成/.test(text)) {
    const strat = /余热/.test(text) ? '电驱余热回收' : /预热|保电池/.test(text) ? '优先保电池预热' : /液冷|降温/.test(text) ? '主动液冷降温' : '自动恒温';
    addAction('ev_thermal_precondition', { thermalStrategy: strat }, true, '', () => {
      state.ev.thermalStrategy = strat;
      state.ev.control.thermalMode = strat;
      state.ev.battery.preconditioning = strat === '优先保电池预热';
      state.preconditioning = state.ev.battery.preconditioning;
    });
    recomputeEv(state);
    reply = `电池热管理策略已由你切换为「${strat}」：${strat === '电驱余热回收' ? '四通阀将电机与逆变器废热导入电池包，不耗额外电量维持电芯活性温窗。' : strat === '优先保电池预热' ? '优先把电能分配给电池液热膜升温至 25–30°C，座舱改用低功耗局部加热。' : strat === '主动液冷降温' ? '液冷压缩机介入压制高温电芯，减缓 SEI 膜日历老化。' : '恢复全自动温窗恒温控制。'}`;
    return finish();
  }

  // 0) 极寒/特定温区长途规划协同（例：“今天零下 2 度，去新桥机场怎么走最稳还不伤电池？”）
  if ((/零下|极寒|寒冬|暴晒|高温/.test(text) && /去|怎么走|不伤电池|规划/.test(text)) || /不伤电池/.test(text)) {
    if (/零下|极寒|寒冬/.test(text)) applyEnvPreset(state, 'winter');
    else if (/暴晒|高温/.test(text)) applyEnvPreset(state, 'summer');
    const rawDest = (text.match(/去(.+?)(怎么走|帮我|规划|最稳|不伤电池|，|$)/) || [])[1]?.trim() || '合肥新桥机场';
    const dest = rawDest === '新桥机场' ? '合肥新桥机场' : rawDest === '南站' ? '合肥南站' : rawDest;
    const soc = state.ev.battery.soc;
    const plans = tripPlans(dest, buildProfile(memory), soc, state);
    addAction('energy_plan', { destination: dest, electrochem: true }, true, '', () => {});
    addAction('ev_scene_mode', { scene: state.ev.battery.tempC < 10 ? 'winter_guard' : 'daily' }, true, '', () => {
      if (state.ev.battery.tempC < 10) applyBatterySceneMode(state, 'winter_guard');
    });
    const r = await routeFor(dest, selectedStrategyOf(context), settings, context);
    if (r.ok) {
      state.navigation = { status: 'planned', destination: dest, distanceKm: r.distanceKm, minutes: r.minutes, route: r.source, strategy: r.strategy, origin: r.origin, waypoints: r.waypoints, points: r.points, lnglat: r.lnglat || [], roads: r.roads, eta: r.eta };
    }
    const ec = state.ev.electrochem;
    const [c, e, h, g] = plans.plans;
    reply = `检测到当前电芯 ${state.ev.battery.tempC}°C（${ec.diagnosis.tempZone}，直流内阻 ${ec.rIntMohm} mΩ，为常温 ${ec.rRatio} 倍），去${plans.destination}（${plans.distanceKm} 公里）已为你算好电化学四维方案并自动激活「${state.ev.sceneMode}」：\n`
      + `舒适：剩 ${c.remaining_km} 公里，功率 ${c.power_kw} kW，真实续航 ${c.real_remaining_km} 公里（${c.wear_grade}），${c.air}。\n`
      + `省电：剩 ${e.remaining_km} 公里，功率 ${e.power_kw} kW，真实续航 ${e.real_remaining_km} 公里（${e.wear_grade}），${e.air}。\n`
      + `健康：剩 ${h.remaining_km} 公里，功率 ${h.power_kw} kW，真实续航 ${h.real_remaining_km} 公里（${h.wear_grade}），${h.air}。\n`
      + `护电池：剩 ${g.remaining_km} 公里，功率 ${g.power_kw} kW，真实续航 ${g.real_remaining_km} 公里（${g.wear_grade}），${g.air}。\n`
      + `协同动作：已优先开启主驾座椅 2 档+方向盘加热、空调 1 档低风让电给电池升温，动能回收限制在 ${state.ev.control.regenLevel} 档规避负极析锂！`;
    return finish();
  }

  // 1) 环境工况模拟切换（寒冬 -2°C / 盛夏暴晒 42°C / 常温 24°C）与化学体系切换（NCM / LFP）
  if (/模拟.*(寒冬|低温|极寒)|切换到?(寒冬|极寒)工况|寒冬模式/.test(text)) {
    let p = null;
    addAction('ev_scene_mode', { envPreset: 'winter' }, true, '', () => { p = applyEnvPreset(state, 'winter'); });
    const ec = state.ev.electrochem;
    reply = `已切到「${p.label}」实车工况：电芯 ${ec.cellTempC}°C，直流内阻升至 ${ec.rIntMohm} mΩ（常温的 ${ec.rRatio} 倍），表显续航 ${ec.nominalRangeKm} 公里 vs 电化学真实续航 ${ec.realRangeKm} 公里（差 ${ec.rangeGapKm} 公里），当前析锂风险：${ec.plating.riskLevel}。建议说“开启极寒防析锂护航”。`;
    return finish();
  }
  if (/模拟.*(盛夏|暴晒|高温)|切换到?(盛夏|暴晒|高温)工况|暴晒模式/.test(text)) {
    let p = null;
    addAction('ev_scene_mode', { envPreset: 'summer' }, true, '', () => { p = applyEnvPreset(state, 'summer'); });
    const ec = state.ev.electrochem;
    reply = `已切到「${p.label}」实车工况：电芯 ${ec.cellTempC}°C，SEI 膜日历老化速率升至常温的 ${ec.diagnosis.calendarAgingRate} 倍，热管理已切为主动液冷散热，真实续航 ${ec.realRangeKm} 公里。建议避免满电暴晒停放。`;
    return finish();
  }
  if (/模拟.*常温|恢复常温|切换到?常温工况|常温模式/.test(text)) {
    let p = null;
    addAction('ev_scene_mode', { envPreset: 'normal' }, true, '', () => { p = applyEnvPreset(state, 'normal'); });
    const ec = state.ev.electrochem;
    reply = `已恢复「${p.label}」基准工况：电芯 ${ec.cellTempC}°C（20–35°C 黄金活性温窗），内阻 ${ec.rIntMohm} mΩ，表显 ${ec.nominalRangeKm} 公里 / 真实续航 ${ec.realRangeKm} 公里。`;
    return finish();
  }
  if (/切换.*(磷酸铁锂|铁锂|LFP)|改成(磷酸铁锂|LFP)/i.test(text)) {
    addAction('ev_charge_strategy', { chemistry: 'LFP' }, true, '', () => {
      state.ev.battery.chemistry = 'LFP';
      state.ev.battery.chargeLimit = 90;
      state.chargeLimit = 90;
      recomputeEv(state);
    });
    const ec = state.ev.electrochem;
    reply = `已切换为「${ec.chemistryName}」电化学模型：整包 114 串，当前 OCV ${ec.ocvPackV}V（单体 ${ec.ocvCellV}V，平台斜率仅 ${ec.docvDsocMvPct} mV/%），内阻 ${ec.rIntMohm} mΩ，真实续航 ${ec.realRangeKm} 公里。${ec.chemAdvice}`;
    return finish();
  }
  if (/切换.*(三元锂|三元|NCM)|改成(三元锂|NCM)/i.test(text)) {
    addAction('ev_charge_strategy', { chemistry: 'NCM' }, true, '', () => {
      state.ev.battery.chemistry = 'NCM';
      state.ev.battery.chargeLimit = 80;
      state.chargeLimit = 80;
      recomputeEv(state);
    });
    const ec = state.ev.electrochem;
    reply = `已切换为「${ec.chemistryName}」电化学模型：整包 102 串，当前 OCV ${ec.ocvPackV}V（单体 ${ec.ocvCellV}V，斜率 ${ec.docvDsocMvPct} mV/%），内阻 ${ec.rIntMohm} mΩ，日常上限已设为 80% 避开高压副反应区。`;
    return finish();
  }

  // 2) 快充预热 + 日常护寿命充电上限复合指令（例：“我要去合肥南站快充，帮我提前预热电池并设好日常护寿命充电上限”）
  if (/预热/.test(text) && (/上限|护寿命|快充/.test(text))) {
    const destM = text.match(/去(.+?)(快充|充电|并|，|$)/);
    const dest = destM ? destM[1].replace(/帮我|我要/g, '').trim() : '';
    const chem = state.ev.battery.chemistry || 'NCM';
    const recLimit = CHEM_SPECS[chem].dailySocLimit;
    addAction('ev_thermal_precondition', { action: 'on', reason: 'fast_charge' }, true, '', () => {
      state.preconditioning = true;
      state.ev.battery.preconditioning = true;
      state.ev.control.thermalMode = '快充预热黄金窗';
    });
    if (/上限|护寿命/.test(text)) {
      addAction('ev_charge_strategy', { chargeLimit: recLimit, chemistry: chem }, true, '', () => {
        state.chargeLimit = recLimit;
        state.ev.battery.chargeLimit = recLimit;
      });
    }
    if (dest) {
      const r = await routeFor(dest, selectedStrategyOf(context), settings, context);
      if (r.ok) {
        addAction('navigation_start', { destination: dest }, true, '', () => {
          state.navigation = { status: 'navigating', destination: dest, distanceKm: r.distanceKm, minutes: r.minutes, route: r.source, strategy: r.strategy, origin: r.origin, waypoints: r.waypoints, points: r.points, lnglat: r.lnglat || [], roads: r.roads, eta: r.eta };
        });
      }
    }
    recomputeEv(state);
    const ec = state.ev.electrochem;
    reply = `已为你开启电池快充预热（目标电芯温窗 25–30°C，20%→80% 恒流快充预计 ${ec.ccCv.dcEta20To80Min} 分钟${ec.ccCv.preheatSaved20To80Min > 0 ? `，比冷充省约 ${ec.ccCv.preheatSaved20To80Min} 分钟且规避负极析锂` : ''}）`
      + (/上限|护寿命/.test(text) ? `；同时按${ec.shortChemName}特性将日常充电上限设为 ${state.ev.battery.chargeLimit}%（避开 80% 后恒压涓流低效与高电位 SEI 膜增厚区）` : '')
      + (state.navigation.destination ? `，并开始导航前往${state.navigation.destination}。` : '。');
    return finish();
  }

  // 3) 单独开关电池预热 / 黄金温窗热协同
  if (/电池预热|快充预热|预热电池|黄金温窗/.test(text)) {
    const off = /关闭|关掉|停止/.test(text) && !/开启|打开|提前/.test(text);
    addAction('ev_thermal_precondition', { action: off ? 'off' : 'on' }, true, '', () => {
      state.preconditioning = !off;
      state.ev.battery.preconditioning = !off;
      state.ev.control.thermalMode = off ? '恒温' : '快充预热黄金窗';
      if (!off && state.ev.battery.tempC < 10) {
        state.seatHeating.driver = Math.max(2, state.seatHeating.driver || 0);
        state.steeringWheelHeater = true;
        state.acFan = 1;
      }
    });
    recomputeEv(state);
    const ec = state.ev.electrochem;
    reply = off
      ? '电池快充预热已关闭，热管理恢复常规恒温模式。'
      : `电池预热已开启，正将电芯拉向 25–30°C 电化学黄金温窗（当前 ${ec.cellTempC}°C，快充峰值可提升至 ${ec.ccCv.dcPeakKw} kW${ec.cellTempC < 10 ? '；低温下座舱已自动切为座椅加热+1档低风，优先让电给电池升温' : ''}）。`;
    return finish();
  }

  // 4) 充电上限 / 预约出发充满 / 快充区间建议
  if (/充电上限|护寿命.*充|预约.*充|充到多少.*划算|快充窗口/.test(text)) {
    const limM = text.match(/(\d{2,3})\s*%/);
    const chem = state.ev.battery.chemistry || 'NCM';
    const spec = CHEM_SPECS[chem];
    const targetLim = limM ? clamp(Number(limM[1]), 50, 100) : spec.dailySocLimit;
    const departM = text.match(/(\d{1,2}\s*点|\d{1,2}:\d{2})/);
    const depart = departM ? departM[1].replace(/\s+/g, '') : (/预约/.test(text) ? '08:00' : '');
    addAction('ev_charge_strategy', { chargeLimit: targetLim, scheduledDepart: depart || undefined, chemistry: chem }, true, '', () => {
      state.chargeLimit = targetLim;
      state.ev.battery.chargeLimit = targetLim;
      if (depart) state.ev.battery.scheduledDepart = depart;
    });
    recomputeEv(state);
    const ec = state.ev.electrochem;
    reply = `已按${ec.shortChemName}机理设好充放电策略：充电上限设为 ${targetLim}%${depart ? `，已启用预约在 ${depart} 出发前 1 小时充满（减少高电位静置日历老化）` : ''}。直流快充 20%→80% 恒流黄金窗约 ${ec.ccCv.dcEta20To80Min} 分钟，而 80%→100% 恒压降流段需额外约 ${ec.ccCv.dcEta80To100Min} 分钟。${spec.chemAdvice}`;
    return finish();
  }

  // 5) 四大电化学护电池场景一键切换
  if (/极寒防析锂|防析锂护航|防析锂模式/.test(text)) {
    addAction('ev_scene_mode', { scene: 'winter_guard' }, true, '', () => { applyBatterySceneMode(state, 'winter_guard'); });
    const ec = state.ev.electrochem;
    reply = `已开启「极寒防析锂护航」：动能回收限制至 ${state.ev.control.regenLevel} 档（规避低温高回充电流触发负极 <0V 析锂），电机切经济平缓扭矩（260 N·m），座舱改为主驾座椅 2 档+方向盘加热+1 档除雾，优先让电给电池预热升温（真实续航 ${ec.realRangeKm} 公里）。`;
    return finish();
  }
  if (/日常通勤护航|日常护航|护寿命模式/.test(text)) {
    addAction('ev_scene_mode', { scene: 'daily' }, true, '', () => { applyBatterySceneMode(state, 'daily'); });
    const ec = state.ev.electrochem;
    reply = `已开启「日常通勤护航」：${ec.shortChemName}充电上限设为 ${state.ev.battery.chargeLimit}%，动能回收 ${state.ev.control.regenLevel} 档，空调 24°C 柔风，电化学工况健康评分 ${ec.diagnosis.operatingScore} 分（${ec.diagnosis.wearGrade}）。`;
    return finish();
  }
  if (/长途高效补能|长途快充模式|高效补能模式/.test(text)) {
    addAction('ev_scene_mode', { scene: 'fast_trip' }, true, '', () => { applyBatterySceneMode(state, 'fast_trip'); });
    const ec = state.ev.electrochem;
    reply = `已开启「长途高效补能」：锁定 10%→80% 恒流快充黄金窗（20%→80% 仅约 ${ec.ccCv.dcEta20To80Min} 分钟，避开 80% 后恒压慢充段），并联动开启电池预热至最佳活性温窗。`;
    return finish();
  }
  if (/极限保底省电|极限保底|保底模式/.test(text)) {
    addAction('ev_scene_mode', { scene: 'emergency_eco' }, true, '', () => { applyBatterySceneMode(state, 'emergency_eco'); });
    const ec = state.ev.electrochem;
    reply = `已开启「极限保底省电」：限制峰值放电倍率降低 I²R 极化热损，关闭空调压缩机/PTC 大功率负荷，当前电化学真实可跑 ${ec.realRangeKm} 公里。`;
    return finish();
  }

  // 6) BMS 电化学人话体检官 & 续航掉电归因问答
  if (/体检|健不健康|压差|内阻|OCV|开路电压|析锂风险|为什么.*衰减|电池寿命|电池健康/i.test(text)) {
    recomputeEv(state);
    addAction('ev_battery_diagnosis', {}, true, '', () => {});
    const ec = state.ev.electrochem;
    const d = ec.diagnosis;
    reply = `【BMS 电化学四维体检报告 · ${ec.shortChemName}】\n`
      + `1. 活性温窗与电压：电芯 ${ec.cellTempC}°C（${d.tempZone}），整包开路电压 OCV ${ec.ocvPackV}V（单体 ${ec.ocvCellV}V，斜率 ${ec.docvDsocMvPct} mV/%），带载端电压 ${ec.terminalVoltV}V；\n`
      + `2. 内阻与极化：直流内阻 ${ec.rIntMohm} mΩ（常温基准的 ${ec.rRatio} 倍），实时极化热损 ${ec.polarizationLossKw} kW，析锂风险：${ec.plating.riskLevel}（安全回充上限 ${ec.plating.maxSafeChargeKw} kW）；\n`
      + `3. 电芯一致性：最大压差 ΔV = ${d.cellDeltaVMv} mV，最大温差 ΔT = ${d.cellDeltaT}°C，评级「${d.consistencyStatus}」，当前 SOH ${state.ev.battery.health}%；\n`
      + `4. 寿命损耗归因：高SOC日历静置占 ${d.attribution.calendarHighSocPct}% · 温度应力占 ${d.attribution.thermalStressPct}% · 循环倍率占 ${d.attribution.cycleRatePct}%（日历老化速率 ${d.calendarAgingRate}x）。\n`
      + `养护建议：${d.adviceText}`;
    return finish();
  }
  if (/为什么.*(掉电|续航.*快|续航.*少|缩水|虚标)|真实续航|快乐表/.test(text)) {
    recomputeEv(state);
    addAction('ev_battery_diagnosis', { mode: 'range_gap' }, true, '', () => {});
    const ec = state.ev.electrochem;
    reply = `续航差额电化学拆解：当前表显续航 ${ec.nominalRangeKm} 公里，电化学真实可用续航 ${ec.realRangeKm} 公里（相差 ${ec.rangeGapKm} 公里）。原因：1）电芯 ${ec.cellTempC}°C 下可用容量保持率 ${ec.capRetentionPct}%（低温固相扩散锁止约 ${ec.coldCapLossKm} 公里）；2）直流内阻 ${ec.rIntMohm} mΩ（常温 ${ec.rRatio} 倍）产生 I²R 极化热损 ${ec.polarizationLossKw} kW，叠加座舱附件 ${state.ev.accessoryKw} kW 与温控 ${ec.btmKw} kW，真实百公里电耗为 ${ec.realConsKwh100} kWh（表显 ${ec.nominalConsKwh100} kWh）。${ec.cellTempC < 10 ? '建议说“开启极寒防析锂护航”用座椅加热替代大功率暖风，可挽回约 20–30 公里真实续航。' : ''}`;
    return finish();
  }

  // 三电系统：电池 / 电机 / 电控（本地规则，不调大模型）
  if (/三电|电池状态|三电状态/.test(text)) {
    addAction('ev_status', {}, true, '', () => {});
    reply = evText(state); return finish();
  }
  if (/电量多少|电池.*多少|还剩多少电|电量还剩/.test(text)) {
    addAction('ev_battery_query', {}, true, '', () => {});
    const e = evSummary(state);
    reply = `电池现在 ${e.battery.soc}%，健康 ${e.battery.health}%，${e.battery.tempC}°C，续航 ${e.battery.rangeKm} 公里${e.battery.charging ? '，正在充电' : ''}。`;
    return finish();
  }
  if (/续航.*多少|还能开多远|续航里程/.test(text)) {
    addAction('ev_battery_query', {}, true, '', () => {});
    reply = `现在续航 ${state.rangeKm} 公里，电量 ${state.batteryPct}%。`;
    return finish();
  }
  if (/百公里电耗|电耗多少|耗电/.test(text)) {
    addAction('ev_status', {}, true, '', () => {});
    const e = evSummary(state);
    reply = `百公里电耗 ${e.control.consumptionKwh100} kWh，能量回收 ${e.control.regenLevel} 档，电机 ${e.motor.mode}模式。`;
    return finish();
  }
  if (/开始充电|充电吧|插上充电|去充电/.test(text)) {
    addAction('ev_charge_control', { action: 'start' }, true, '', () => { state.charging = true; state.ev.battery.charging = true; state.ev.chargeStartedAt = Date.now(); state.ev.chargeStartSoc = state.ev.battery.soc; });
    reply = '开始充电了，7 kW 慢充，充电上限 80%。'; return finish();
  }
  if (/停止充电|拔掉充电|不充电/.test(text)) {
    addAction('ev_charge_control', { action: 'stop' }, true, '', () => { state.charging = false; state.ev.battery.charging = false; state.ev.chargeStartedAt = null; });
    reply = '充电停了。'; return finish();
  }
  const modeM = text.match(/(运动|经济|舒适|节能)模式/);
  if (/切换.*模式|换成.*模式/.test(text) && modeM) {
    const mode = modeM[1] === '节能' ? '经济' : modeM[1];
    addAction('ev_drive_mode', { mode }, true, '', () => { state.ev.motor.mode = mode; });
    recomputeEv(state);
    setFact(memory, 'driveModePref', mode, memory.turns.length + 1);
    reply = `已切换到${mode}模式，百公里电耗 ${state.ev.control.consumptionKwh100} kWh，扭矩 ${state.ev.motor.torqueNm} N·m。`; return finish();
  }
  const regenM = text.match(/能量回收[^，。]*?([一二三\d])\s*档/);
  if (/能量回收/.test(text) && regenM) {
    const lv = clamp(CN_NUM[regenM[1]] ?? Number(regenM[1]), 0, 3);
    addAction('ev_status', { regenLevel: lv }, true, '', () => { state.ev.control.regenLevel = lv; });
    reply = `能量回收调到 ${lv} 档了。`; return finish();
  }

  // ---- 空调 / 温度（支持摄氏度/℃/°C/中文数字 + 跨多轮闲聊后的相对调节与省略指代）----
  const isAmbientOrQuestion = /[吗么？?]\s*$/.test(text) || /多少|几度|是不是|为什么|怎么/.test(text) || /今天|明天|昨天|后天|外面|室外|外头|天气|气温|电芯|温差|零下/.test(text);
  const temp = parseTemp(text);
  // 1) 相对调温与多轮省略调温：
  //    覆盖“把温度再调高两度”“再调低两度”“调高2摄氏度”“再高两度”“低2°C”“把空调调高一点”等，
  //    即使中间聊了多轮天气、室外温度、八卦新闻，也基于当前座舱空调目标温度（或槽位记忆）加减。
  if (!isAmbientOrQuestion && !/音量|声音|风量|风速|座椅|回收|档/.test(text)) {
    const upDirRe = /(?:调高|升高|上调|调升|往高调|往上调|调暖|调热|加高|加|升|涨|(?<![最太])高)/;
    const downDirRe = /(?:调低|降低|下调|调降|往低调|往下调|调凉|调冷|减低|减|降|(?<![最太])低)/;
    const hasExplicitAcOrTemp = /空调|温度|室温/.test(text);
    const hasTempUnit = /(?:摄氏度|℃|°[Cc]?|度)/.test(text);
    const isRelWithUnit = hasTempUnit && !/调到|调成|调至|调为|设为|设成|设到|设置到|改成|改到|换成|开到|定在|定到/.test(text) && (upDirRe.test(text) || downDirRe.test(text));
    const isRelWithKeyword = hasExplicitAcOrTemp && !hasTempUnit && !/调到|调成|调至|设为|设到|改成|开到/.test(text) && /(?:调高|调低|升高|降低|上调|下调|往高调|往低调|往上调|往下调|高一点|低一点|高一些|低一些|高点|低点|暖一点|凉一点)/.test(text);
    if (isRelWithUnit || isRelWithKeyword) {
      const sign = downDirRe.test(text) && !upDirRe.test(text) ? -1 : 1;
      let delta = temp;
      if (delta === null) {
        const bareNumM = text.match(/(?:调高|调低|升高|降低|上调|下调|加|减|高|低)\s*(?:个|了)?\s*(\d+(?:\.\d+)?|[一二两三四五六七八九十]+(?:点五)?|半)/);
        delta = bareNumM ? parseCnNumber(bareNumM[1]) : null;
      }
      if (delta === null || delta <= 0 || delta > 16) delta = /半/.test(text) ? 0.5 : 1;
      const baseTemp = typeof memory?.dialogState?.lastAcTemp === 'number' ? state.acTemp : state.acTemp;
      const target = Math.round(clamp(baseTemp + sign * delta, 16, 32) * 2) / 2;
      addAction('vehicle_temperature_control', { action: 'set', temperature: target, delta: sign * delta }, true, '', () => {
        state.acTemp = target;
        state.ac = true;
        state.acMode = target >= 25 ? 'heat' : 'cool';
        setFact(memory, 'tempPref', target, memory.turns.length + 1);
      });
      if (target === baseTemp) {
        reply = `空调已经在${sign > 0 ? '最高' : '最低'}限制 ${fmtTempVal(target)} 度了。`;
      } else {
        reply = `空调已从 ${fmtTempVal(baseTemp)} 度调${sign > 0 ? '高' : '低'} ${fmtTempVal(delta)} 度，调到 ${fmtTempVal(target)} 度${target >= 25 ? '热风' : '冷风'}了。`;
      }
      return finish();
    }
  }
  // 2) 直接设定目标摄氏度：
  //    覆盖“把空调调到24摄氏度”“空调调到二十四度”“调到24°C”“空调设成24℃”“空调24度”“改成22摄氏度”“24摄氏度”等
  if (!isAmbientOrQuestion && temp !== null && !/音量|声音|风量|风速|座椅|回收|档/.test(text)) {
    const hasSetVerb = /调到|调成|调至|调为|设为|设成|设到|设置到|设置成|改成|改到|换成|换到|开到|开成|打到|定在|定到|定成|保持在|控制在/.test(text);
    const hasAcWord = /空调|车内温度|座舱温度|温度|冷风|热风|暖风/.test(text);
    const isBareEllipsisTemp = /^(?:那就|那|还是|改成|换成|来个|要)?\s*(?:\d+(?:\.\d+)?|[零〇一二两三四五六七八九十]+(?:点[零〇一二三四五六七八九]+)?)\s*(?:摄氏度|℃|°[Cc]?|度)(?:半)?[吧呢呀啊啦。！\s]*$/.test(text) && temp >= 16 && temp <= 32;
    if (hasSetVerb || hasAcWord || isBareEllipsisTemp) {
      const t = Math.round(clamp(temp, 16, 32) * 2) / 2;
      addAction('vehicle_temperature_control', { action: 'set', temperature: t }, true, '', () => {
        state.acTemp = t;
        state.ac = true;
        state.acMode = t >= 25 ? 'heat' : 'cool';
        setFact(memory, 'tempPref', t, memory.turns.length + 1);
      });
      reply = `空调调到 ${fmtTempVal(t)} 度${t >= 25 ? '热风' : '冷风'}了。`;
      return finish();
    }
  }
  // 3) 纯省略无单位跨轮调节（如前文调过空调/音量/风量，隔几轮闲聊后只说“再调高一点”“再低一点”“再大一点”“把它关了”）
  if (!isAmbientOrQuestion && /^(?:帮我|麻烦)?(?:把[它那]?)?(?:再|又|继续|稍微)?(?:往[上下高低大小])?(?:调高|调低|升高|降低|上调|下调|调大|调小|高一点|低一点|大一点|小一点|高一些|低一些|高点|低点|大点|小点)(?:一点|一些|点)?[吧呢呀啊啦。！\s]*$/.test(text)) {
    const lastDom = getEffectiveLastDomain(memory);
    const isUp = /调高|升高|上调|调大|高一|大一|高点|大点|往[上高大]/.test(text);
    const usesBigSmall = /大|小/.test(text);
    if (lastDom === 'music_volume') {
      const nextVol = clamp((state.music.volume ?? 50) + (isUp ? 5 : -5), 0, 100);
      addAction('music_volume_control', { action: isUp ? 'increase' : 'decrease', volume: nextVol }, true, '', () => { state.music.volume = nextVol; });
      reply = `音量调到 ${state.music.volume} 了。`;
      return finish();
    }
    if (lastDom === 'ac_fan' || (usesBigSmall && lastDom !== 'ac_temp')) {
      const nextFan = clamp((state.acFan || 3) + (isUp ? 1 : -1), 1, 5);
      addAction('vehicle_climate_control', { action: isUp ? 'fan_up' : 'fan_down', fan: nextFan }, true, '', () => { state.acFan = nextFan; });
      reply = `风量调${isUp ? '大' : '小'}到 ${nextFan} 档了。`;
      return finish();
    }
    const baseTemp = state.acTemp;
    const target = Math.round(clamp(baseTemp + (isUp ? 1 : -1), 16, 32) * 2) / 2;
    addAction('vehicle_temperature_control', { action: 'set', temperature: target, delta: isUp ? 1 : -1 }, true, '', () => {
      state.acTemp = target;
      state.ac = true;
      state.acMode = target >= 25 ? 'heat' : 'cool';
      setFact(memory, 'tempPref', target, memory.turns.length + 1);
    });
    reply = `空调已从 ${fmtTempVal(baseTemp)} 度调${isUp ? '高' : '低'} 1 度，调到 ${fmtTempVal(target)} 度${target >= 25 ? '热风' : '冷风'}了。`;
    return finish();
  }
  if (/^(?:把[它那](?:给)?(?:关了|关掉|关闭|关上)|关掉它|关闭它|先关了吧|关了吧)[。！\s]*$/.test(text)) {
    const lastDom = getEffectiveLastDomain(memory);
    if (lastDom === 'music' || lastDom === 'music_volume') { addAction('music_pause', {}, true, '', () => { state.music.playing = false; }); reply = '音乐暂停了。'; return finish(); }
    if (lastDom === 'purifier') { addAction('air_purify_control', { action: 'off' }, true, '', () => { state.purifier = false; }); reply = '空气净化关了。'; return finish(); }
    if (lastDom === 'light') { addAction('vehicle_light_control', { action: 'close', light: memory.dialogState?.lastLight || 'front' }, true, '', () => { state.frontLights = false; }); reply = '车灯关了。'; return finish(); }
    if (lastDom === 'window') { addAction('vehicle_window_control', { action: 'close' }, true, '', () => { state.windows = { FL: 0, FR: 0, RL: 0, RR: 0 }; }); reply = '车窗关上了。'; return finish(); }
    if (lastDom === 'seat_heat') { const sk = memory.dialogState?.lastSeat || 'driver'; addAction('vehicle_comfort_control', { action: 'off', seat: sk }, true, '', () => { state.seatHeating[sk] = 0; }); reply = '座椅加热关了。'; return finish(); }
    addAction('vehicle_climate_control', { action: 'close' }, true, '', () => { state.ac = false; }); reply = '空调关了。'; return finish();
  }
  if (/打开空调|开启空调|开空调|空调开|把空调打开|把空调开/.test(text)) { addAction('vehicle_climate_control', { action: 'open' }, true, '', () => { state.ac = true; }); reply = '空调打开了。'; return finish(); }
  if (/关闭空调|关掉空调|关空调|空调关|把空调关上|把空调关掉|把空调关闭/.test(text)) { addAction('vehicle_climate_control', { action: 'close' }, true, '', () => { state.ac = false; }); reply = '空调关了。'; return finish(); }

  // 空气
  if (/打开空气净化|空气净化打开|打开净化|净化开/.test(text)) { addAction('air_purify_control', { action: 'on' }, true, '', () => { state.purifier = true; state.pm25Inside = MOCK.air?.inside_pm25_purified ?? 40; }); reply = `空气净化打开了，车内 PM2.5 从 68 降到 ${state.pm25Inside}。`; return finish(); }
  if (/关闭空气净化|空气净化关|关闭净化|净化关/.test(text)) { addAction('air_purify_control', { action: 'off' }, true, '', () => { state.purifier = false; }); reply = '空气净化关了。'; return finish(); }
  if (/味道大|车里味道|空气不好/.test(text)) { addAction('air_purify_control', { action: 'on' }, true, '', () => { state.purifier = true; state.recirculation = 'fresh'; state.pm25Inside = 40; }); reply = '给你开了空气净化加外循环新风，车内 PM2.5 降到 40。'; return finish(); }

  // 导航
  const nav = text.match(/导航去(.+)|导航到(.+)|去(.+)导航/);
  if (/导航/.test(text) && nav) {
    const dest = cleanDestName((nav[1] || nav[2] || nav[3] || '').replace(/导航|去/g, ''));
    const r = await routeFor(dest, selectedStrategyOf(context), settings, context);
    if (!r.ok) { reply = `没有“${dest}”这个目的地，可以去的是：${(MOCK.destinations || []).map((d) => d.name).join('、')}。`; return finish(); }
    addAction('navigation_start', { destination: dest }, true, '', () => { state.navigation = { status: 'navigating', destination: dest, distanceKm: r.distanceKm, minutes: r.minutes, route: r.source, strategy: r.strategy, origin: r.origin, waypoints: r.waypoints, points: r.points, lnglat: r.lnglat || [], roads: r.roads, eta: r.eta }; });
    addEpisode(memory, 'trip', `导航去${dest}，${r.distanceKm} 公里，约 ${r.minutes} 分钟`, memory.turns.length + 1);
    reply = `开始导航去${dest}，${r.distanceKm} 公里，约 ${r.minutes} 分钟，预计 ${r.eta} 到（${r.source === 'amap' ? '高德实时路线' : '内置路线'}）。路线已画到地图上：${(r.roads || []).join(' → ') || '主干道'}。`;
    if (settings.amapWebKey && r.source !== 'amap') reply += `\n（你填了高德 Key，但这次高德没调通：${r.diagnosis || 'Key 可能无效或网络不通'}。先用内置路线跑，去设置页→高德导航点“测试连通”看是哪一步断的。）`;
    const rn = reachabilityNote(state, r.distanceKm);
    if (rn) reply += `\n${rn}`;
    return finish();
  }
  // 裸“去合肥南站”：没说“导航”也直接导航画线（之前只回文字、地图不动，就是这个问题）
  const goM = text.match(/^(去|到)(.{2,12})$/);
  if (goM) {
    const dest = cleanDestName(goM[2]);
    const r = await routeFor(dest, selectedStrategyOf(context), settings, context);
    if (!r.ok) { reply = `没有“${dest}”这个目的地，可以去的是：${(MOCK.destinations || []).map((d) => d.name).join('、')}。`; return finish(); }
    addAction('navigation_start', { destination: dest }, true, '', () => { state.navigation = { status: 'navigating', destination: dest, distanceKm: r.distanceKm, minutes: r.minutes, route: r.source, strategy: r.strategy, origin: r.origin, waypoints: r.waypoints, points: r.points, lnglat: r.lnglat || [], roads: r.roads, eta: r.eta }; });
    addEpisode(memory, 'trip', `导航去${dest}，${r.distanceKm} 公里，约 ${r.minutes} 分钟`, memory.turns.length + 1);
    reply = `开始导航去${dest}，${r.distanceKm} 公里，约 ${r.minutes} 分钟，预计 ${r.eta} 到（${r.source === 'amap' ? '高德实时路线' : '内置路线'}）。路线已画到地图上：${(r.roads || []).join(' → ') || '主干道'}。`;
    if (settings.amapWebKey && r.source !== 'amap') reply += `\n（你填了高德 Key，但这次高德没调通：${r.diagnosis || 'Key 可能无效或网络不通'}。先用内置路线跑，去设置页→高德导航点“测试连通”看是哪一步断的。）`;
    const rn = reachabilityNote(state, r.distanceKm);
    if (rn) reply += `\n${rn}`;
    return finish();
  }
  // 路线策略切换：重算路线、重画地图
  const stratM = text.match(/路线策略改成(.+)|换成(.+?)(路线|策略)/);
  if (stratM) {
    const strat = (stratM[1] || stratM[2] || '').trim();
    const dest = state.navigation.destination;
    if (!dest) { reply = '还没开始导航，先说去哪（比如“去合肥南站”）。'; return finish(); }
    if (!(strat in STRATEGY_AMAP)) { reply = `没有“${strat}”这个策略，能选的是：智能推荐、高速优先、不走高速、躲避拥堵、少收费。`; return finish(); }
    const r = await routeFor(dest, strat, settings, context);
    if (!r.ok) { reply = '这条路线换策略没算出来，还是按原来的走。'; return finish(); }
    addAction('navigation_set_route_strategy', { strategy: strat }, true, '', () => { state.navigation = { ...state.navigation, distanceKm: r.distanceKm, minutes: r.minutes, route: r.source, strategy: strat, waypoints: r.waypoints, points: r.points, lnglat: r.lnglat || state.navigation.lnglat || [], roads: r.roads, eta: r.eta }; });
    reply = `已换成${strat}：${r.distanceKm} 公里，约 ${r.minutes} 分钟，预计 ${r.eta} 到。路线已重画：${(r.roads || []).join(' → ') || '主干道'}。`;
    return finish();
  }

  // 音乐
  if (/上一首/.test(text)) {
    const songs = MOCK.songs || [];
    const i = songs.indexOf(state.music.song);
    const song = songs[(i <= 0 ? songs.length : i) - 1] ?? songs[0];
    addAction('music_previous', { query: song }, true, '', () => { state.music.playing = true; state.music.song = song; });
    reply = `正在播放${song}（旋律版）。`;
    return finish();
  }
  if (/下一首/.test(text)) {
    const songs = MOCK.songs || [];
    const i = songs.indexOf(state.music.song);
    const song = songs[(i + 1) % songs.length];
    addAction('music_next', { query: song }, true, '', () => { state.music.playing = true; state.music.song = song; });
    reply = `正在播放${song}（旋律版）。`;
    return finish();
  }
  if (/播放|放一首|来一首|想听/.test(text)) {
    const song = (MOCK.songs || []).find((s) => text.includes(s)) || (MOCK.songs || [])[0];
    addAction('music_play', { query: song }, true, '', () => { state.music.playing = true; state.music.song = song; });
    reply = `正在播放${song}（旋律版）。`;
    return finish();
  }
  if (/暂停/.test(text) && /音乐|播放/.test(text)) { addAction('music_pause', {}, true, '', () => { state.music.playing = false; }); reply = '音乐暂停了。'; return finish(); }
  if (/音量/.test(text)) {
    const v = parseTemp(text) ?? (text.match(/(\d+)/) ? Number(text.match(/(\d+)/)[1]) : null);
    if (/调高|大一点|高一点/.test(text)) { addAction('music_volume_control', { action: 'increase' }, true, '', () => { state.music.volume = clamp(state.music.volume + 5, 0, 100); }); reply = `音量调到 ${state.music.volume} 了。`; return finish(); }
    if (/调低|低一点|小一点|小声|轻一点/.test(text)) { addAction('music_volume_control', { action: 'decrease' }, true, '', () => { state.music.volume = clamp(state.music.volume - 5, 0, 100); }); reply = `音量调到 ${state.music.volume} 了。`; return finish(); }
    if (v !== null) { addAction('music_volume_control', { action: 'set', volume: v }, true, '', () => { state.music.volume = clamp(v, 0, 100); }); reply = `音量调到 ${state.music.volume} 了。`; return finish(); }
  }

  // 车身动态：车门 / 后备箱 / 车内灯 / 车灯 / 车窗（状态字段见 freshState，执行后重查状态才回话）
  // v0.2.2 修：座位词允许带“驶/座位/的”（主驾驶车窗、主驾驶座位的车窗、副驾驶车窗），
  // “后排/前排车窗”按排开，动词可在窗后（把车窗关上/打开）。之前只认“主驾车窗”“打开车窗”
  // 两种贴边写法，“主驾驶车窗”“把车窗关上”全掉进“本地规则答不上来”，车窗就“AI 控不了”。
  const DOOR_NAME = { 左前: 'FL', 右前: 'FR', 左后: 'RL', 右后: 'RR', 主驾: 'FL', 副驾: 'FR', 主驾驶: 'FL', 副驾驶: 'FR' };
  const DOOR_LABEL = { FL: '左前门', FR: '右前门', RL: '左后门', RR: '右后门' };
  const SEAT_WIN_LABEL = { 主驾驶: '主驾', 副驾驶: '副驾' };
  const doorM = text.match(/(左前|右前|左后|右后|主驾驶|副驾驶|主驾|副驾)(?:座位|座椅)?(?:的)?门/);
  const winM = text.match(/(左前|右前|左后|右后|主驾驶|副驾驶|主驾|副驾)(?:座位|座椅)?(?:的)?(车窗|窗)/);
  const rowM = text.match(/(后排|前排)(左|右)?(?:座位|座椅)?(?:的)?(车窗|窗)/);
  const winOpen = /打开|开|升起|升上去/.test(text);
  const winClose = /关闭|关上|关掉|降下|降下来|关/.test(text); // 光秃秃的“关车窗”也要认（关字单独出现）
  // 问车窗状态（“车窗开着吗”）先回答，不当成动作执行
  if (/车窗(现在)?(开|关)着吗/.test(text)) { const o = Object.entries(state.windows).filter(([, v]) => v > 0).map(([k]) => ({ FL: '左前', FR: '右前', RL: '左后', RR: '右后' })[k]); reply = o.length ? `车窗开着的有：${o.join('、')}。` : '四个车窗都关着。'; return finish(); }
  if (/打开所有车门|四个车门都打开|打开车门/.test(text) && !doorM) {
    const already = ['FL', 'FR', 'RL', 'RR'].every((k) => state.doors[k]);
    addAction('vehicle_closure_control', { action: 'open', door: 'all' }, true, '', () => { state.doors = { FL: true, FR: true, RL: true, RR: true }; });
    reply = already ? '四个车门本来就开着。' : '四个车门都打开了。'; return finish();
  }
  if (/关闭所有车门|四个车门都关上|关闭车门|关车门/.test(text) && !doorM) {
    const already = ['FL', 'FR', 'RL', 'RR'].every((k) => !state.doors[k]);
    addAction('vehicle_closure_control', { action: 'close', door: 'all' }, true, '', () => { state.doors = { FL: false, FR: false, RL: false, RR: false }; });
    reply = already ? '四个车门本来就关着。' : '四个车门都关上了。'; return finish();
  }
  if (doorM && /打开|开/.test(text)) {
    const k = DOOR_NAME[doorM[1]];
    const already = !!state.doors[k];
    addAction('vehicle_closure_control', { action: 'open', door: k }, true, '', () => { state.doors[k] = true; });
    reply = already ? `${doorM[1]}门本来就开着。` : `${doorM[1]}门打开了。`; return finish();
  }
  if (doorM && /关闭|关/.test(text)) {
    const k = DOOR_NAME[doorM[1]];
    const already = !state.doors[k];
    addAction('vehicle_closure_control', { action: 'close', door: k }, true, '', () => { state.doors[k] = false; });
    reply = already ? `${doorM[1]}门本来就关着。` : `${doorM[1]}门关上了。`; return finish();
  }
  if (/打开后备箱|打开尾箱|开后备箱/.test(text)) { const already = !!state.trunk; addAction('vehicle_closure_control', { action: 'open', door: 'trunk' }, true, '', () => { state.trunk = true; }); reply = already ? '后备箱本来就开着。' : '后备箱打开了。'; return finish(); }
  if (/关闭后备箱|关闭尾箱|关后备箱/.test(text)) { const already = !state.trunk; addAction('vehicle_closure_control', { action: 'close', door: 'trunk' }, true, '', () => { state.trunk = false; }); reply = already ? '后备箱本来就关着。' : '后备箱关上了。'; return finish(); }
  if (/打开车内灯|开车内灯|打开阅读灯|车内灯开/.test(text)) { const already = !!state.interiorLight; addAction('vehicle_light_control', { action: 'open', light: 'interior' }, true, '', () => { state.interiorLight = true; }); reply = already ? '车内灯本来就开着。' : '车内灯打开了。'; return finish(); }
  if (/关闭车内灯|关车内灯|车内灯关/.test(text)) { const already = !state.interiorLight; addAction('vehicle_light_control', { action: 'close', light: 'interior' }, true, '', () => { state.interiorLight = false; }); reply = already ? '车内灯本来就关着。' : '车内灯关了。'; return finish(); }
  if (winM && winOpen && !winClose) {
    const k = DOOR_NAME[winM[1]];
    const label = SEAT_WIN_LABEL[winM[1]] || winM[1];
    const already = state.windows[k] === 100;
    addAction('vehicle_window_control', { action: 'open', window: k }, true, '', () => { state.windows[k] = 100; });
    reply = already ? `${label}车窗本来就开着。` : `${label}车窗打开了。`; return finish();
  }
  if (winM && winClose && !winOpen) {
    const k = DOOR_NAME[winM[1]];
    const label = SEAT_WIN_LABEL[winM[1]] || winM[1];
    const already = state.windows[k] === 0;
    addAction('vehicle_window_control', { action: 'close', window: k }, true, '', () => { state.windows[k] = 0; });
    reply = already ? `${label}车窗本来就关着。` : `${label}车窗关上了。`; return finish();
  }
  // 按排开窗：后排=左后+右后，前排=左前+右前；可带左/右（后排左车窗）
  if (rowM && (winOpen || winClose) && winOpen !== winClose) {
    const side = rowM[2];
    const keys = rowM[1] === '后排'
      ? (side === '左' ? ['RL'] : side === '右' ? ['RR'] : ['RL', 'RR'])
      : (side === '左' ? ['FL'] : side === '右' ? ['FR'] : ['FL', 'FR']);
    const label = rowM[1] + (side || '');
    if (winOpen) { const already = keys.every((k) => state.windows[k] === 100); addAction('vehicle_window_control', { action: 'open', window: keys.join(',') }, true, '', () => { keys.forEach((k) => { state.windows[k] = 100; }); }); reply = already ? `${label}车窗本来就开着。` : `${label}车窗打开了。`; }
    else { const already = keys.every((k) => state.windows[k] === 0); addAction('vehicle_window_control', { action: 'close', window: keys.join(',') }, true, '', () => { keys.forEach((k) => { state.windows[k] = 0; }); }); reply = already ? `${label}车窗本来就关着。` : `${label}车窗关上了。`; }
    return finish();
  }
  // 整车车窗：动词可在窗前（打开车窗）也可在窗后（把车窗关上/打开）
  if (/车窗|窗户/.test(text) && winOpen !== winClose) {
    if (winOpen) { const already = ['FL', 'FR', 'RL', 'RR'].every((k) => state.windows[k] === 100); addAction('vehicle_window_control', { action: 'open' }, true, '', () => { state.windows = { FL: 100, FR: 100, RL: 100, RR: 100 }; }); reply = already ? '车窗本来就都开着。' : '车窗都打开了。'; }
    else { const already = ['FL', 'FR', 'RL', 'RR'].every((k) => state.windows[k] === 0); addAction('vehicle_window_control', { action: 'close' }, true, '', () => { state.windows = { FL: 0, FR: 0, RL: 0, RR: 0 }; }); reply = already ? '车窗本来就都关着。' : '车窗关上了。'; }
    return finish();
  }
  if (/前车灯|前灯/.test(text) && /关闭|关/.test(text)) { const already = !state.frontLights; addAction('vehicle_light_control', { action: 'close', light: 'front' }, true, '', () => { state.frontLights = false; }); reply = already ? '前车灯本来就关着。' : '前车灯关了。'; return finish(); }
  if (/前车灯|前灯/.test(text) && /打开|开/.test(text)) { const already = !!state.frontLights; addAction('vehicle_light_control', { action: 'open', light: 'front' }, true, '', () => { state.frontLights = true; }); reply = already ? '前车灯本来就开着。' : '前车灯打开了。'; return finish(); }
  if (/后车灯|后灯/.test(text) && /关闭|关/.test(text)) { const already = !state.rearLights; addAction('vehicle_light_control', { action: 'close', light: 'rear' }, true, '', () => { state.rearLights = false; }); reply = already ? '后车灯本来就关着。' : '后车灯关了。'; return finish(); }
  if (/后车灯|后灯/.test(text) && /打开|开/.test(text)) { const already = !!state.rearLights; addAction('vehicle_light_control', { action: 'open', light: 'rear' }, true, '', () => { state.rearLights = true; }); reply = already ? '后车灯本来就开着。' : '后车灯打开了。'; return finish(); }
  // v0.2.6 M1：光秃秃说“灯”——“帮我开一下灯”“打开灯”“开一下灯”没指明前后，
  // 之前全掉进兜底。默认开前车灯（夜间行车最常用），关也一样；指明了前后/日行/雾/车内的走上面的分支。
  if (/灯/.test(text) && !/前车灯|前灯|后车灯|后灯|日行灯|雾灯|车内灯|阅读灯/.test(text) && /打开|开/.test(text)) { const already = !!state.frontLights; addAction('vehicle_light_control', { action: 'open', light: 'front' }, true, '', () => { state.frontLights = true; }); reply = already ? '前车灯本来就开着。' : '前车灯打开了。'; return finish(); }
  if (/灯/.test(text) && !/前车灯|前灯|后车灯|后灯|日行灯|雾灯|车内灯|阅读灯/.test(text) && /关闭|关/.test(text)) { const already = !state.frontLights; addAction('vehicle_light_control', { action: 'close', light: 'front' }, true, '', () => { state.frontLights = false; }); reply = already ? '前车灯本来就关着。' : '前车灯关了。'; return finish(); }
  // 日行灯 / 雾灯（v0.2.1 功能抽屉新增；工具复用 vehicle_light_control）
  if (/日行灯/.test(text) && /关闭|关/.test(text)) { const already = !state.drl; addAction('vehicle_light_control', { action: 'close', light: 'drl' }, true, '', () => { state.drl = false; }); reply = already ? '日行灯本来就关着。' : '日行灯关了。'; return finish(); }
  if (/日行灯/.test(text) && /打开|开/.test(text)) { const already = !!state.drl; addAction('vehicle_light_control', { action: 'open', light: 'drl' }, true, '', () => { state.drl = true; }); reply = already ? '日行灯本来就开着。' : '日行灯打开了。'; return finish(); }
  if (/雾灯/.test(text) && /关闭|关/.test(text)) { const already = !state.fogLights; addAction('vehicle_light_control', { action: 'close', light: 'fog' }, true, '', () => { state.fogLights = false; }); reply = already ? '雾灯本来就关着。' : '雾灯关了。'; return finish(); }
  if (/雾灯/.test(text) && /打开|开/.test(text)) { const already = !!state.fogLights; addAction('vehicle_light_control', { action: 'open', light: 'fog' }, true, '', () => { state.fogLights = true; }); reply = already ? '雾灯本来就开着。' : '雾灯打开了。'; return finish(); }
  // 前备箱 / 车门锁（v0.2.1 新增；工具复用 vehicle_closure_control）
  if (/打开前备箱|开前备箱/.test(text)) { const already = !!state.frunk; addAction('vehicle_closure_control', { action: 'open', door: 'frunk' }, true, '', () => { state.frunk = true; }); reply = already ? '前备箱本来就开着。' : '前备箱打开了。'; return finish(); }
  if (/关闭前备箱|关前备箱/.test(text)) { const already = !state.frunk; addAction('vehicle_closure_control', { action: 'close', door: 'frunk' }, true, '', () => { state.frunk = false; }); reply = already ? '前备箱本来就关着。' : '前备箱关上了。'; return finish(); }
  if (/解锁车门|解开车锁|车门解锁/.test(text)) { const already = !state.doorsLocked; addAction('vehicle_closure_control', { action: 'unlock', door: 'all' }, true, '', () => { state.doorsLocked = false; }); reply = already ? '车门本来就没锁。' : '车门解锁了。'; return finish(); }
  if (/锁车门|落锁|车门上锁/.test(text)) { const already = !!state.doorsLocked; addAction('vehicle_closure_control', { action: 'lock', door: 'all' }, true, '', () => { state.doorsLocked = true; }); reply = already ? '车门本来就锁着。' : '车门锁上了。'; return finish(); }
  // 天窗（v0.2.1 新增；工具 vehicle_sunroof_control；v0.2.2 补：动词可在窗后，如“把天窗关上”）
  if (/打开天窗|开天窗/.test(text)) { addAction('vehicle_sunroof_control', { action: 'open' }, true, '', () => { state.sunroof = 100; }); reply = '天窗打开了。'; return finish(); }
  if (/关闭天窗|关天窗/.test(text)) { addAction('vehicle_sunroof_control', { action: 'close' }, true, '', () => { state.sunroof = 0; }); reply = '天窗关上了。'; return finish(); }
  if (/天窗/.test(text) && /关|降/.test(text)) { addAction('vehicle_sunroof_control', { action: 'close' }, true, '', () => { state.sunroof = 0; }); reply = '天窗关上了。'; return finish(); }
  if (/天窗/.test(text) && /开|升/.test(text)) { addAction('vehicle_sunroof_control', { action: 'open' }, true, '', () => { state.sunroof = 100; }); reply = '天窗打开了。'; return finish(); }
  // 座椅通风（v0.2.1 新增；状态 seatCooling 早有字段，之前没接指令；工具复用 vehicle_comfort_control）
  const coolM = text.match(/(主驾驶|副驾驶|主驾|副驾|左后|中后|中间|右后|后排中间)?\s*座椅通风/);
  if (coolM) {
    const key = SEAT_NAME[coolM[1] || '主驾'] || 'driver';
    const label = SEAT_LABEL[key];
    const lvM = text.match(/([一二三\d])\s*档/);
    const level = lvM ? clamp(CN_NUM[lvM[1]] ?? Number(lvM[1]), 0, 3) : null;
    if ((/关闭|关掉/.test(text) || /座椅通风关/.test(text)) && !/打开/.test(text)) {
      addAction('vehicle_comfort_control', { action: 'off', seat: key, mode: 'cool' }, true, '', () => { state.seatCooling[key] = 0; });
      reply = `${label}座椅通风关了。`; return finish();
    }
    const lv = level !== null ? level : 2;
    addAction('vehicle_comfort_control', { action: 'set', seat: key, mode: 'cool', level: lv }, true, '', () => { state.seatCooling[key] = lv; });
    reply = level !== null ? `${label}座椅通风调到 ${lv} 档了。` : `${label}座椅通风打开了，${lv} 档。`;
    return finish();
  }
  // 内外循环（v0.2.1 新增；工具 vehicle_climate_control）
  if (/切换到外循环|开外循环|外循环/.test(text) && !/内循环/.test(text)) { addAction('vehicle_climate_control', { recirculation: 'fresh' }, true, '', () => { state.recirculation = 'fresh'; }); reply = '切到外循环新风了。'; return finish(); }
  if (/切换到内循环|开内循环|内循环/.test(text)) { addAction('vehicle_climate_control', { recirculation: 'recirc' }, true, '', () => { state.recirculation = 'recirc'; }); reply = '切到内循环了。'; return finish(); }
  // 驻车（v0.2.1 新增；新工具 vehicle_parking_control）
  if (/解除驻车|松手刹|解除手刹/.test(text)) { addAction('vehicle_parking_control', { action: 'release' }, true, '', () => { state.parking = false; }); reply = '驻车解除了。'; return finish(); }
  if (/驻车|挂P档|挂P挡|拉手刹/.test(text)) { addAction('vehicle_parking_control', { action: 'engage' }, true, '', () => { state.parking = true; }); reply = '驻车了，P 档已挂好。'; return finish(); }

  // 天气 / 搜索 / 餐饮 / 充电
  if (/实时天气/.test(text)) { reply = '合肥现在小雨 18°C，东北风 2 级，出门带伞。'; return finish(); }
  if (/天气/.test(text)) { const w = MOCK.weather; reply = `${w.city}天气：${w.dayweather} ${w.temperature}°C，${w.wind}。${w.advice}`; addAction('weather', { city: w.city }, true, '', () => {}); return finish(); }
  if (/新闻|热点|八卦|新歌|最近.*歌/.test(text)) {
    const s = await search4layer(text, settings, context);
    reply = s.text; return finish();
  }
  if (/附近.*吃|餐厅|吃饭/.test(text)) { const list = (MOCK.restaurants || []).slice(0, 3).map((r, i) => `${i + 1}. ${r.name}，${r.price} 元，${r.distance_m} 米`).join('\n'); reply = `附近吃的：\n${list}`; addAction('food_search', {}, true, '', () => {}); return finish(); }
  if (/充电站|充电桩/.test(text)) { const list = (MOCK.charging_stations || []).map((r) => `${r.name}，${r.distance_km} 公里，空闲 ${r.free} 个`).join('\n'); reply = `充电站：\n${list}`; return finish(); }

  // 闪购达人（v0.2.3 恢复）：仅演示数据，Mock 商品、模拟下单，不产生真实订单、不扣款
  // 入口不只“闪购”二字：“买车载充电器”“看看购物车”“确认下单”也要能进
  const flashbuyHit = /闪购/.test(text) || /购物车/.test(text) || /确认下单|确认购买/.test(text)
    || ((/买|加购/.test(text)) && (MOCK.flashbuy || []).some((x) => text.includes(x.name)));
  if (flashbuyHit) {
    if (!state.flashbuy) state.flashbuy = { cart: [], order: null };
    const items = MOCK.flashbuy || [];
    const cartTotal = state.flashbuy.cart.reduce((s, x) => s + x.price, 0);
    if (/购物车|看.*清单/.test(text)) {
      reply = state.flashbuy.cart.length ? `购物车（演示）：\n${state.flashbuy.cart.map((x, i) => `${i + 1}. ${x.name} ${x.price} 元`).join('\n')}\n合计 ${cartTotal} 元。说“确认下单”就模拟下单（演示，不产生真实订单）。` : '购物车还是空的，先说“买车载充电器”加购。';
      addAction('flashbuy', { action: 'list' }, true, '', () => {});
      return finish();
    }
    if (/确认下单|确认购买|下单吧|确认买/.test(text)) {
      if (!state.flashbuy.cart.length) { reply = '购物车还是空的，先说“买车载充电器”加购。'; return finish(); }
      const order = { id: `FB${Date.now() % 100000}`, items: [...state.flashbuy.cart], total: cartTotal };
      addAction('flashbuy', { action: 'confirm' }, true, '', () => { state.flashbuy.order = order; state.flashbuy.cart = []; });
      reply = `已模拟下单（演示数据，未产生真实订单、不扣款）：订单号 ${order.id}，共 ${order.items.length} 件，合计 ${order.total} 元：${order.items.map((x) => x.name).join('、')}。`;
      return finish();
    }
    const buyM = text.match(/(?:买|加购|来一[个件]|下单)(.+?)[。！？\s]*$/);
    if (buyM) {
      const want = cleanFactVal(buyM[1]);
      const it = items.find((x) => x.name === want || x.name.includes(want) || want.includes(x.name));
      if (!it) { reply = `闪购里没有“${want}”，现在有：${items.map((x) => `${x.name}${x.price}元`).join('、')}。`; return finish(); }
      addAction('flashbuy', { action: 'add', item: it.name }, true, '', () => { state.flashbuy.cart.push(it); });
      const n = state.flashbuy.cart.length;
      reply = `已加购${it.name}（${it.price} 元），购物车共 ${n} 件，合计 ${state.flashbuy.cart.reduce((s, x) => s + x.price, 0)} 元。说“确认下单”就模拟下单（演示，不产生真实订单）。`;
      return finish();
    }
    reply = `闪购达人（演示数据，不产生真实订单）：\n${items.map((x, i) => `${i + 1}. ${x.name} ${x.price} 元`).join('\n')}\n说“买车载充电器”就加购，说“看看购物车”看清单。`;
    addAction('flashbuy', { action: 'list' }, true, '', () => {});
    return finish();
  }

  // 电话（需确认，灰档）
  const call = text.match(/打电话给(.+)/);
  if (call) {
    const ok = addAction('phone_call', { to: call[1].trim() }, true, '', () => {});
    if (!ok && actions.some((a) => a.status === 'need_confirm')) reply = '打电话需要你确认一下，确认请说“好”，取消请说“取消”。';
    return finish();
  }

  // 兜底：有 Key 走大模型（带工具清单，调了的工具真执行），无 Key 老实说；noLlm 时（流式入口先探本地）不调模型，打标记
  if (!reply && context.noLlm) {
    reply = 'NEED_LLM';
  }
  if (!reply) {
    // 对话开始前先读库：把已记住的事实、历史多轮对话与当前车辆实时状态一并带进大模型上下文
    const msgs = buildLlmMessages(text, state, memory);
    const toolRes = await llmChatWithTools(msgs, settings, context, state, memory);
    if (toolRes && toolRes.executed.length) {
      llmCalls = 1;
      llmUsage = toolRes.usage || null; llmMs = toolRes.llmMs || 0;
      for (const e of toolRes.executed) {
        toolCalls.push({ name: e.tool, arguments: e.args });
        actions.push({ tool: e.tool, args: e.args, status: 'done', evidence: '大模型调工具执行，执行后状态已变，已核实' });
      }
      reply = toolRes.text ? toolRes.text : toolRes.executed.map((e) => describeToolCall(e.tool, e.args, e.already, e.result)).join('，') + '。';
    } else if (toolRes && toolRes.text) { llmCalls = 1; llmUsage = toolRes.usage || null; llmMs = toolRes.llmMs || 0; reply = toolRes.text; }
    else if (toolRes) { reply = '这个问题我现在还不会，你可以试试空调、导航、音乐、天气、规划这些。'; }
    else {
      const noKey = !resolveLlmSettings(settings).llmKey;
      reply = noKey
        ? '这个问题本地规则答不上来，填上 Key 用大模型就能答了。你可以试试空调、导航、音乐、天气、规划这些。'
        : '这个问题我现在还不会，你可以试试空调、导航、音乐、天气、规划这些。';
    }
  }
  return finish();

  function finish() {
    syncEvFromLegacy(state);
    recomputeEv(state);
    if (state.ev.battery.soc <= 20 && !state.ev.lowWarned) {
      state.ev.lowWarned = true;
      reply += `\n提醒：电量只剩 ${state.ev.battery.soc}%，建议选省电方案，或说“开始充电”。`;
    }
    // v0.2.6 M6：Token 真值优先——大模型返回了 usage 就用真报的 prompt/completion 数
    // 记账（token_source='real'）；没返回（本地规则轮、流式没带 usage、模型不支持）
    // 才用 estimateTokens 估算，并标注 token_source='estimated'，审计页与 Token 曲线分开标。
    const totalMs = Date.now() - t0single;
    const latency = { localMs: llmCalls ? Math.max(0, totalMs - llmMs) : totalMs, llmMs: llmCalls ? llmMs : 0, totalMs };
    const tokenSource = llmUsage ? 'real' : 'estimated';
    const inTok = llmUsage ? llmUsage.prompt_tokens : inTokens;
    const outTok = llmUsage ? llmUsage.completion_tokens : estimateTokens(reply);
    const result = {
      text: reply, response: reply, reply, answer: reply, planPicked,
      actions, tool_calls: toolCalls,
      tool_failures: failures, input_tokens: inTok, output_tokens: outTok,
      token_source: tokenSource, usage: llmUsage, latency, llmMs,
      llm_calls: llmCalls, llm_attempt: llmDiagnosis,
      state: { acTemp: state.acTemp, ac: state.ac, acMode: state.acMode, acFan: state.acFan, pm25Inside: state.pm25Inside, pm25Outside: state.pm25Outside, co2: state.co2, rangeKm: state.rangeKm, powerKw: state.powerKw, music: state.music, navigation: state.navigation, doors: state.doors, trunk: state.trunk, interiorLight: state.interiorLight, frontLights: state.frontLights, rearLights: state.rearLights, drl: state.drl, fogLights: state.fogLights, frunk: state.frunk, doorsLocked: state.doorsLocked, parking: state.parking, sunroof: state.sunroof, seatCooling: state.seatCooling, windows: state.windows, seatHeating: state.seatHeating, steeringWheelHeater: state.steeringWheelHeater, recirculation: state.recirculation, batteryPct: state.batteryPct, purifier: state.purifier, ev: state.ev, profile: buildProfile(memory) },
      evidence: actions.map((a) => a.evidence).filter(Boolean),
    };
    if (!opts.sub) {
      memory.turns.push({ n: nextTurnN(memory), input: text, text: reply, tools: toolCalls.map((t) => t.name), input_tokens: inTok });
      archiveOldTurns(memory);
      tokenLedger.push({ round: memory.turns.length, input_tokens: inTok, output_tokens: outTok, token_source: tokenSource, llm_calls: llmCalls, localMs: latency.localMs, llmMs: latency.llmMs, totalMs });
      auditLog.push({ time: new Date().toISOString(), input: text, actions, tool_failures: failures, input_tokens: inTok, output_tokens: outTok, token_source: tokenSource, llm_calls: llmCalls, localMs: latency.localMs, llmMs: latency.llmMs });
      saveMemory(memory);
    }
    return result;
  }
}

// ---- 多意图入口：先切分子句，每段单独走单意图规则，全部执行完再汇总 ----
// 本地规则能答的 0 次大模型调用；只有某句本地答不上来时，那一句才走大模型/诚实兜底。
export async function processInput(input, state, memory, settings = {}, context = {}) {
  const text = String(input || '').trim();
  if (!shouldSplit(text)) return processSingle(input, state, memory, settings, context, {});
  const clauses = splitClauses(text);
  if (clauses.length < 2) return processSingle(input, state, memory, settings, context, {});
  const t0 = Date.now();
  const results = [];
  const actions = []; const toolCalls = []; const failures = [];
  let llmCalls = 0;
  for (const c of clauses) {
    let r = await processSingle(c, state, memory, settings, { ...context, noLlm: true }, { sub: true });
    if (r.text === 'NEED_LLM' && !context.noLlm) {
      r = await processSingle(c, state, memory, settings, context, { sub: true });
    }
    results.push(r);
    actions.push(...(r.actions || []));
    toolCalls.push(...(r.tool_calls || []));
    failures.push(...(r.tool_failures || []));
    llmCalls += r.llm_calls || 0;
  }
  // v0.2.6 M1：两句说了同一件事、回话一字不差（“车里有点闷，透透气呗”两句都是换气），
  // 只算一次、只列一行——之前是“已办好 2 项”列两行一模一样的换气，数是虚的。
  const seenTexts = new Set();
  const deduped = results.filter((r) => {
    const t = (r.text || '').trim();
    if (t && t !== 'NEED_LLM' && seenTexts.has(t)) return false;
    seenTexts.add(t);
    return true;
  });
  const lines = deduped.map((r, i) => {
    const t = (r.text || '').trim();
    return `${i + 1}. ${t === 'NEED_LLM' ? '这句我现在还不会，已跳过' : t}`;
  });
  // v0.2.2 修：之前不管办没办成都写“已办好 N 项”，第 3 句失败也敢写已办好 4 项；
  // 现在只数真办成的，办不成的如实写“共 N 句，办成 M 项”。
  const doneCount = deduped.filter((r) => {
    const t = (r.text || '').trim();
    return t && t !== 'NEED_LLM' && !t.includes('本地规则答不上来') && !t.includes('现在还不会');
  }).length;
  const reply = doneCount === deduped.length
    ? `已办好 ${deduped.length} 项：\n${lines.join('\n')}`
    : `共 ${deduped.length} 句，办成 ${doneCount} 项，有 ${deduped.length - doneCount} 句没办成：\n${lines.join('\n')}`;
  // v0.2.6 M6：多意图轮的 Token 与延迟也是真值优先——把各子句的 usage 加起来，
  // 有一句是真值整轮就标 real；全是本地规则就还是估算并标注。
  const totalMs = Date.now() - t0;
  const subUsage = sumUsage(results.map((r) => r.usage || null));
  const subLlmMs = results.reduce((s, r) => s + (r.llmMs || 0), 0);
  const tokenSource = subUsage ? 'real' : 'estimated';
  const inTokens = subUsage ? subUsage.prompt_tokens : estimateTokens(text);
  const outTokens = subUsage ? subUsage.completion_tokens : estimateTokens(reply);
  const latency = { localMs: Math.max(0, totalMs - subLlmMs), llmMs: subLlmMs, totalMs };
  syncEvFromLegacy(state);
  recomputeEv(state);
  const result = {
    text: reply, response: reply, reply, answer: reply,
    actions, tool_calls: toolCalls, tool_failures: failures,
    input_tokens: inTokens, output_tokens: outTokens,
    token_source: tokenSource, usage: subUsage, latency, llmMs: subLlmMs,
    llm_calls: llmCalls, llm_attempt: llmDiagnosis,
    multi_intent: true, clauses,
    state: { acTemp: state.acTemp, ac: state.ac, acMode: state.acMode, acFan: state.acFan, pm25Inside: state.pm25Inside, pm25Outside: state.pm25Outside, co2: state.co2, rangeKm: state.rangeKm, powerKw: state.powerKw, music: state.music, navigation: state.navigation, doors: state.doors, trunk: state.trunk, interiorLight: state.interiorLight, frontLights: state.frontLights, rearLights: state.rearLights, drl: state.drl, fogLights: state.fogLights, frunk: state.frunk, doorsLocked: state.doorsLocked, parking: state.parking, sunroof: state.sunroof, seatCooling: state.seatCooling, windows: state.windows, seatHeating: state.seatHeating, steeringWheelHeater: state.steeringWheelHeater, recirculation: state.recirculation, batteryPct: state.batteryPct, purifier: state.purifier, ev: state.ev, profile: buildProfile(memory) },
    evidence: actions.map((a) => a.evidence).filter(Boolean),
  };
  memory.turns.push({ n: nextTurnN(memory), input: text, text: reply, tools: toolCalls.map((t) => t.name), input_tokens: inTokens });
  archiveOldTurns(memory);
  tokenLedger.push({ round: memory.turns.length, input_tokens: inTokens, output_tokens: outTokens, token_source: tokenSource, llm_calls: llmCalls, localMs: latency.localMs, llmMs: latency.llmMs, totalMs, ms: totalMs });
  auditLog.push({ time: new Date().toISOString(), input: text, actions, tool_failures: failures, input_tokens: inTokens, output_tokens: outTokens, token_source: tokenSource, llm_calls: llmCalls, localMs: latency.localMs, llmMs: latency.llmMs, multi_intent: true });
  saveMemory(memory);
  return result;
}

// v0.2.2 修：按工具参数真执行。之前不管 action 是开是关，vehicle_window_control
// 一律把四个窗全写成 0——大模型/待确认路径调“打开主驾车窗”，结果是全关。
function applyAction(tool, args, state) {
  if (tool === 'phone_call') return false;
  const a = args || {};
  const winKeys = (w) => {
    if (!w || w === 'all' || w === 'windows') return ['FL', 'FR', 'RL', 'RR'];
    return String(w).split(',').map((x) => x.trim()).filter((x) => ['FL', 'FR', 'RL', 'RR'].includes(x));
  };
  switch (tool) {
    case 'vehicle_window_control': { const v = a.action === 'open' ? 100 : 0; winKeys(a.window).forEach((k) => { state.windows[k] = v; }); return true; }
    case 'vehicle_sunroof_control': state.sunroof = a.action === 'open' ? 100 : 0; return true;
    case 'vehicle_temperature_control': if (typeof a.temperature === 'number') { state.acTemp = a.temperature; state.ac = true; state.acMode = a.temperature >= 25 ? 'heat' : 'cool'; } return true;
    case 'vehicle_light_control': {
      const on = a.action === 'open' || a.action === 'on';
      if (a.light === 'front') state.frontLights = on;
      else if (a.light === 'rear') state.rearLights = on;
      else if (a.light === 'interior') state.interiorLight = on;
      else if (a.light === 'drl') state.drl = on;
      else if (a.light === 'fog') state.fogLights = on;
      else { state.frontLights = on; state.rearLights = on; }
      return true;
    }
    case 'vehicle_closure_control': {
      const on = a.action === 'open';
      if (a.door === 'trunk') state.trunk = on;
      else if (a.door === 'frunk') state.frunk = on;
      else if (a.door === 'all') state.doors = { FL: on, FR: on, RL: on, RR: on };
      else if (a.door && state.doors[a.door] !== undefined) state.doors[a.door] = on;
      if (a.action === 'lock') state.doorsLocked = true;
      if (a.action === 'unlock') state.doorsLocked = false;
      return true;
    }
    case 'vehicle_comfort_control': {
      if (a.part === 'steering_wheel') { state.steeringWheelHeater = a.action !== 'off'; return true; }
      const seat = a.seat || 'driver';
      if (a.mode === 'cool') state.seatCooling[seat] = a.action === 'off' ? 0 : (a.level ?? 2);
      else state.seatHeating[seat] = a.action === 'off' ? 0 : (a.level ?? 2);
      return true;
    }
    case 'vehicle_climate_control': if (typeof a.fan === 'number') state.acFan = a.fan; if (a.recirculation) state.recirculation = a.recirculation; return true;
    case 'music_play': if (a.query) { state.music.song = a.query; state.music.playing = true; } return true;
    case 'music_volume_control': if (typeof a.volume === 'number') state.music.volume = a.volume; else if (a.action === 'increase') state.music.volume = Math.min(100, state.music.volume + 5); else if (a.action === 'decrease') state.music.volume = Math.max(0, state.music.volume - 5); return true;
    case 'flashbuy': {
      // 仅演示数据：Mock 商品、模拟下单，不产生真实订单、不扣款
      if (!state.flashbuy) state.flashbuy = { cart: [], order: null };
      const items = MOCK.flashbuy || [];
      if (a.action === 'add' && a.item) { const it = items.find((x) => x.name === a.item || x.name.includes(a.item) || a.item.includes(x.name)); if (it) state.flashbuy.cart.push(it); return !!it; }
      if (a.action === 'confirm' && state.flashbuy.cart.length) { state.flashbuy.order = { id: `FB${Date.now() % 100000}`, items: [...state.flashbuy.cart], total: state.flashbuy.cart.reduce((s, x) => s + x.price, 0) }; state.flashbuy.cart = []; return true; }
      return true;
    }
    default: return false;
  }
}

// ---- 评测入口（与原版 eval_adapter.py 字段兼容）----
export async function evaluate(inputText, context = {}, state = null, memory = null, settings = {}) {
  const st = state || freshState();
  const mem = memory || loadMemory();
  const result = await processInput(inputText, st, mem, settings, context);
  result.input = inputText; result.context = context;
  return result;
}

// ---- HTTP 服务 ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.glb': 'model/gltf-binary' };
let sharedState = freshState();
let sharedMemory = loadMemory();

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
async function readBody(req) {
  let s = ''; for await (const c of req) s += c;
  try { return s ? JSON.parse(s) : {}; } catch { return {}; }
}
function settingsFrom(req, body) {
  // Key 只在当次请求里用：优先读请求体里的 settings，其次读 .env.local（本地文件）
  const s = { ...(body.settings || {}) };
  try {
    const envPath = path.join(__dirname, '.env.local');
    if (existsSync(envPath)) {
      for (const line of readFileSync(envPath, 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Z_]+)=(.*)$/);
        if (!m) continue;
        const v = m[2].trim(); if (!v || v.includes('your_') || v.includes('•')) continue;
        if (m[1] === 'TAVILY_API_KEY') s.tavilyKey ||= v;
        if (m[1] === 'AMAP_WEB_KEY') s.amapWebKey ||= v;
        if (m[1] === 'LLM_API_KEY') s.llmKey ||= v;
        if (m[1] === 'LLM_BASE_URL') s.llmBaseUrl ||= v;
        if (m[1] === 'LLM_MODEL') s.llmModel ||= v;
        if (m[1] === 'DASHSCOPE_API_KEY') s.dashscopeKey ||= v;
        if (m[1] === 'DASHSCOPE_MODEL') s.dashscopeModel ||= v;
      }
    }
  } catch {}
  return s;
}

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      if (u.pathname === '/api/health') return sendJson(res, { ok: true, version: VERSION, tools: TOOL_NAMES.length, domains: 10 });
      if (u.pathname === '/api/presets') return sendJson(res, { presets: LLM_PRESETS, note: '文本对话通用 OpenAI 兼容接口；实时语音仍需百炼 Key（qwen-audio-3.0-realtime-plus 锁百炼），无百炼 Key 时用浏览器 TTS + 文本大模型兜底。' });
      if (req.method === 'POST' && u.pathname === '/api/llm_models') {
        const body = await readBody(req);
        return sendJson(res, await fetchModels(settingsFrom(req, body)));
      }
      if (u.pathname === '/api/state') { recomputeEv(sharedState); return sendJson(res, { state: sharedState, memoryTurns: sharedMemory.turns.length, profile: buildProfile(sharedMemory), memorySummary: memorySummary(sharedMemory) }); }
      // 三电屏直接操控：决策舱（场景/充电上限/回收档位/热管理/应急用电/跨温区路段），毫秒级实时联动
      if (req.method === 'POST' && u.pathname === '/api/ev_control') {
        const body = await readBody(req);
        let feedback = '已按你的自主选择更新三电协同策略。';
        const b = sharedState.ev.battery;
        const chem = b.chemistry || 'NCM';
        const spec = CHEM_SPECS[chem] || CHEM_SPECS.NCM;
        if (body.chargeLimit !== undefined) {
          const lim = clamp(Number(body.chargeLimit), 60, 100);
          b.chargeLimit = lim;
          sharedState.chargeLimit = lim;
          recomputeEv(sharedState);
          const extraKm = Math.round(((lim - 80) / 100) * EV_BATTERY_KWH / (sharedState.ev.control.consumptionKwh100 || 14) * 100);
          if (lim <= 80) feedback = `充电上限已设为 ${lim}%：处于${spec.shortName}护寿命黄金窗，可显著减缓高电位 SEI 膜增厚。`;
          else if (chem === 'LFP' && lim >= 98) feedback = `充电上限已设为 ${lim}%：磷酸铁锂满充将触发两相平台末端电压校准与电芯压差均衡。`;
          else feedback = `充电上限已解锁至 ${lim}%（比 80% 多约 ${Math.max(0, extraKm)} km 续航），适合长途/紧急出行，建议出发前 1 小时充满以减少高电位静置。`;
        }
        if (body.regenLevel !== undefined) {
          const lv = clamp(Number(body.regenLevel), 0, 3);
          sharedState.ev.control.regenLevel = lv;
          recomputeEv(sharedState);
          const pl = sharedState.ev.electrochem.plating;
          feedback = pl.riskLevel === '高'
            ? `⚠️ 已按你选择设为 ${lv} 档，但当前 ${b.tempC}°C 下存在负极析锂风险（峰值 ${pl.regenPeakKw} kW > 安全上限 ${pl.maxSafeChargeKw} kW），强烈建议降至 ${pl.maxSafeRegenLevel} 档或开启电池预热！`
            : `动能回收已设为 ${lv} 档（当前温度下负极嵌锂安全，析锂风险：${pl.riskLevel}）。`;
        }
        if (body.thermalStrategy) {
          sharedState.ev.thermalStrategy = body.thermalStrategy;
          sharedState.ev.control.thermalMode = body.thermalStrategy;
          b.preconditioning = body.thermalStrategy === '优先保电池预热';
          sharedState.preconditioning = b.preconditioning;
          recomputeEv(sharedState);
          feedback = `电池热管理已切换为「${body.thermalStrategy}」，电芯与座舱热量分配已实时联动。`;
        }
        if (body.v2lEmergency !== undefined) {
          sharedState.ev.v2lEmergency = !!body.v2lEmergency;
          if (sharedState.ev.v2lEmergency) { b.chargeLimit = 100; sharedState.chargeLimit = 100; }
          recomputeEv(sharedState);
          feedback = sharedState.ev.v2lEmergency
            ? '已开启「应急长续航 / V2L 外放电就绪」：临时解锁 100% 电量上限与应急保底策略，优先满足紧急用电需求。'
            : '已关闭应急长续航模式，恢复日常均衡保护。';
        }
        if (body.demand) {
          const modeName = applyBatterySceneMode(sharedState, body.demand);
          feedback = `已按你的需求激活「${modeName}」：当前真实续航 ${sharedState.ev.electrochem.realRangeKm} km，热管理「${sharedState.ev.control.thermalMode}」，回收 ${sharedState.ev.control.regenLevel} 档。`;
        }
        if (body.crossClimateStage) {
          const stg = applyCrossClimateStage(sharedState, body.crossClimateStage);
          feedback = `跨温区推演 → ${stg.city}（环境 ${stg.ambientC}°C）：传统沉默BMS电芯跌至 ${stg.silentCellC}°C（内阻 ${stg.silentRRatio}x），本车机通过「${stg.action}」稳在 ${stg.managedCellC}°C（内阻 ${stg.managedRRatio}x）！`;
        }
        return sendJson(res, { ok: true, feedback, state: sharedState });
      }
      if (u.pathname === '/api/memory') return sendJson(res, { turns: sharedMemory.turns.length, capacity: 50, facts: groupedFacts(sharedMemory), factCount: Object.keys(sharedMemory.facts || {}).filter((k) => !k.startsWith('music_')).length, factsLog: (sharedMemory.factsLog || []).slice(-20), episodes: sharedMemory.episodes || [], archive: sharedMemory.archive || [], archivedTurns: memorySummary(sharedMemory).archivedTurns });
      if (u.pathname === '/api/observability') return sendJson(res, { tokenLedger, auditCount: auditLog.length, tools: TOOL_NAMES.length, tokenRealRounds: tokenLedger.filter((c) => c.token_source === 'real').length, tokenEstimatedRounds: tokenLedger.filter((c) => c.token_source !== 'real').length });
      if (u.pathname === '/api/audit') return sendJson(res, { audit: auditLog.slice(-100) });
      if (req.method === 'POST' && (u.pathname === '/api/chat' || u.pathname === '/api/eval')) {
        const body = await readBody(req);
        const input = body.input || body.query || body.prompt || body.text || '';
        const settings = settingsFrom(req, body);
        const result = await evaluate(input, body.context || {}, sharedState, sharedMemory, settings);
        return sendJson(res, result);
      }
      if (req.method === 'POST' && u.pathname === '/api/chat_stream') {
        const body = await readBody(req);
        const input = body.input || body.query || body.prompt || body.text || '';
        const settings = settingsFrom(req, body);
        const t0 = Date.now();
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const sendEvent = (type, data) => { try { res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };
        sendEvent('stage', { stage: '理解意图', text: '正在理解意图…' });
        // 本地快路径先行：本地能答的 0 次大模型调用，直接流式吐回
        const local = await evaluate(input, { ...(body.context || {}), noLlm: true }, sharedState, sharedMemory, settings);
        const localMs = Date.now() - t0;
        if (local.text !== 'NEED_LLM' && !String(local.text || '').includes('NEED_LLM')) {
          sendEvent('stage', { stage: '本地快路径', text: `本地规则已办好，用时 ${localMs} 毫秒，没调大模型` });
          const txt = local.text || '';
          for (let i = 0; i < txt.length; i += 6) {
            sendEvent('token', { text: txt.slice(i, i + 6) });
            await new Promise((r) => setTimeout(r, 20));
          }
          sendEvent('done', { ...local, stream: true, ttfbMs: localMs, totalMs: Date.now() - t0, localMs });
          return res.end();
        }
        // 本地答不上来才调大模型：流式 + 工具清单同步挂载（既支持闲聊逐字流式，也保证车控/调温工具真实落库同步状态）
        sendEvent('stage', { stage: '调用大模型', text: '本地规则答不上来，正在调大模型（流式）…' });
        let streamed = '';
        const ttfbStart = Date.now();
        let ttfb = null;
        const streamMsgs = buildLlmMessages(input, sharedState, sharedMemory);
        const out = await llmChatStream(streamMsgs, settings, (ev) => {
          if (ev.type === 'token') { if (ttfb === null) ttfb = Date.now() - ttfbStart; streamed += ev.text; sendEvent('token', { text: ev.text }); }
        }, { tools: LLM_TOOLS });
        const streamedToolCalls = llmChatStream.lastToolCalls || [];
        if (streamedToolCalls.length) {
          const usages = [llmChatStream.lastUsage || null];
          const meta = llmChatStream.lastMeta || {};
          const { executed, toolCalls } = await executeRawToolCalls(streamedToolCalls, sharedState, sharedMemory, settings, body.context || {});
          let finalText = (out || '').trim();
          if (executed.length) {
            const toolMsgs = executed.map((e) => ({ role: 'tool', tool_call_id: e.id, content: JSON.stringify(e.result !== undefined ? e.result : { ok: true }) }));
            const round2 = await llmChatRound2([...streamMsgs, { role: 'assistant', content: finalText, tool_calls: streamedToolCalls }, ...toolMsgs], settings);
            if (round2) { finalText = round2.text; usages.push(round2.usage || null); }
            else finalText = executed.map((e) => describeToolCall(e.tool, e.args, e.already, e.result)).join('，') + '。';
            if (!streamed && finalText) {
              for (let i = 0; i < finalText.length; i += 6) {
                if (ttfb === null) ttfb = Date.now() - ttfbStart;
                sendEvent('token', { text: finalText.slice(i, i + 6) });
                await new Promise((r) => setTimeout(r, 20));
              }
            } else if (streamed && finalText && finalText !== streamed) {
              sendEvent('token', { text: '\n' + finalText });
              finalText = streamed + '\n' + finalText;
            }
          }
          const freshSnap = buildStateSnapshot(sharedState, sharedMemory);
          const last = sharedMemory.turns[sharedMemory.turns.length - 1];
          if (last && String(last.text).includes('NEED_LLM')) {
            last.text = finalText;
            last.tools = toolCalls.map((t) => t.name);
            saveMemory(sharedMemory);
          }
          const combinedUsage = sumUsage(usages);
          const realIn = combinedUsage ? combinedUsage.prompt_tokens : (local.input_tokens || 0);
          const realOut = combinedUsage ? combinedUsage.completion_tokens : estimateTokens(finalText);
          const realSource = combinedUsage ? 'real' : (local.token_source || 'estimated');
          const realLlmMs = Math.max(0, Date.now() - t0 - localMs);
          const lastAudit = auditLog[auditLog.length - 1];
          if (lastAudit && lastAudit.input === input && lastAudit.llm_calls === 0) {
            lastAudit.input_tokens = realIn;
            lastAudit.output_tokens = realOut;
            lastAudit.token_source = realSource;
            lastAudit.llm_calls = 1;
            lastAudit.llmMs = realLlmMs;
            lastAudit.actions = executed.map((e) => ({ tool: e.tool, args: e.args, status: 'done' }));
            if (meta.request_id) lastAudit.request_id = meta.request_id;
            if (meta.model) lastAudit.model = meta.model;
            if (meta.raw_usage) lastAudit.usage = meta.raw_usage;
            lastAudit.reply = finalText;
          }
          const lastLedger = tokenLedger[tokenLedger.length - 1];
          if (lastLedger && lastLedger.llm_calls === 0) {
            lastLedger.input_tokens = realIn;
            lastLedger.output_tokens = realOut;
            lastLedger.token_source = realSource;
            lastLedger.llm_calls = 1;
            lastLedger.llmMs = realLlmMs;
            if (meta.request_id) lastLedger.request_id = meta.request_id;
            if (meta.model) lastLedger.model = meta.model;
          }
          sendEvent('done', { text: finalText, response: finalText, reply: finalText, answer: finalText, actions: executed.map((e) => ({ tool: e.tool, args: e.args, status: 'done' })), tool_calls: toolCalls, tool_failures: [], input_tokens: realIn, output_tokens: realOut, token_source: realSource, llm_calls: 1, request_id: meta.request_id || null, model: meta.model || null, stream: true, ttfbMs: ttfb ?? (Date.now() - ttfbStart), totalMs: Date.now() - t0, localMs, llmMs: realLlmMs, state: freshSnap });
          return res.end();
        }
        if (out) {
          const last = sharedMemory.turns[sharedMemory.turns.length - 1];
          if (last && String(last.text).includes('NEED_LLM')) { last.text = out; saveMemory(sharedMemory); }
          const streamUsage = llmChatStream.lastUsage ? sumUsage([llmChatStream.lastUsage]) : null;
          const meta = llmChatStream.lastMeta || {};
          const realIn = streamUsage ? streamUsage.prompt_tokens : (local.input_tokens || 0);
          const realOut = streamUsage ? streamUsage.completion_tokens : estimateTokens(out);
          const realSource = streamUsage ? 'real' : (local.token_source || 'estimated');
          const realLlmMs = Math.max(0, Date.now() - t0 - localMs);
          const lastAudit = auditLog[auditLog.length - 1];
          if (lastAudit && lastAudit.input === input && lastAudit.llm_calls === 0) {
            lastAudit.input_tokens = realIn;
            lastAudit.output_tokens = realOut;
            lastAudit.token_source = realSource;
            lastAudit.llm_calls = 1;
            lastAudit.llmMs = realLlmMs;
            if (meta.request_id) lastAudit.request_id = meta.request_id;
            if (meta.model) lastAudit.model = meta.model;
            if (meta.raw_usage) lastAudit.usage = meta.raw_usage;
            lastAudit.reply = out;
          }
          const lastLedger = tokenLedger[tokenLedger.length - 1];
          if (lastLedger && lastLedger.llm_calls === 0) {
            lastLedger.input_tokens = realIn;
            lastLedger.output_tokens = realOut;
            lastLedger.token_source = realSource;
            lastLedger.llm_calls = 1;
            lastLedger.llmMs = realLlmMs;
            if (meta.request_id) lastLedger.request_id = meta.request_id;
            if (meta.model) lastLedger.model = meta.model;
          }
          sendEvent('done', { text: out, response: out, reply: out, answer: out, actions: local.actions || [], tool_calls: local.tool_calls || [], tool_failures: local.tool_failures || [], input_tokens: realIn, output_tokens: realOut, token_source: realSource, llm_calls: 1, request_id: meta.request_id || null, model: meta.model || null, stream: true, ttfbMs: ttfb ?? (Date.now() - ttfbStart), totalMs: Date.now() - t0, localMs, llmMs: realLlmMs, state: buildStateSnapshot(sharedState, sharedMemory) });
          return res.end();
        }
        // 流式没出字：再试一次带工具的大模型调用（兼容不支持 stream+tools 的中转接口）
        const toolRes = await llmChatWithTools(streamMsgs, settings, {}, sharedState, sharedMemory);
        if (toolRes && (toolRes.executed.length || toolRes.text)) {
          const tout = toolRes.text || (toolRes.executed.length ? toolRes.executed.map((e) => describeToolCall(e.tool, e.args, e.already, e.result)).join('，') + '。' : '');
          for (let i = 0; i < tout.length; i += 6) { sendEvent('token', { text: tout.slice(i, i + 6) }); await new Promise((r) => setTimeout(r, 20)); }
          const freshSnap = buildStateSnapshot(sharedState, sharedMemory);
          const last = sharedMemory.turns[sharedMemory.turns.length - 1];
          if (last && String(last.text).includes('NEED_LLM')) {
            last.text = tout;
            last.tools = (toolRes.toolCalls || []).map((t) => t.name);
            saveMemory(sharedMemory);
          }
          const realIn = toolRes.usage ? toolRes.usage.prompt_tokens : (local.input_tokens || 0);
          const realOut = toolRes.usage ? toolRes.usage.completion_tokens : estimateTokens(tout);
          const realSource = toolRes.usage ? 'real' : (local.token_source || 'estimated');
          const realLlmMs = toolRes.llmMs || 0;
          const lastAudit = auditLog[auditLog.length - 1];
          if (lastAudit && lastAudit.input === input && lastAudit.llm_calls === 0) {
            lastAudit.input_tokens = realIn;
            lastAudit.output_tokens = realOut;
            lastAudit.token_source = realSource;
            lastAudit.llm_calls = 1;
            lastAudit.llmMs = realLlmMs;
            lastAudit.actions = toolRes.executed.map((e) => ({ tool: e.tool, args: e.args, status: 'done' }));
            if (toolRes.request_id) lastAudit.request_id = toolRes.request_id;
            if (toolRes.model) lastAudit.model = toolRes.model;
            if (toolRes.raw_usage) lastAudit.usage = toolRes.raw_usage;
            lastAudit.reply = tout;
          }
          const lastLedger = tokenLedger[tokenLedger.length - 1];
          if (lastLedger && lastLedger.llm_calls === 0) {
            lastLedger.input_tokens = realIn;
            lastLedger.output_tokens = realOut;
            lastLedger.token_source = realSource;
            lastLedger.llm_calls = 1;
            lastLedger.llmMs = realLlmMs;
            if (toolRes.request_id) lastLedger.request_id = toolRes.request_id;
            if (toolRes.model) lastLedger.model = toolRes.model;
          }
          sendEvent('done', { text: tout, response: tout, reply: tout, answer: tout, actions: toolRes.executed.map((e) => ({ tool: e.tool, args: e.args, status: 'done' })), tool_calls: toolRes.toolCalls, tool_failures: [], input_tokens: realIn, output_tokens: realOut, token_source: realSource, llm_calls: 1, request_id: toolRes.request_id || null, model: toolRes.model || null, stream: true, ttfbMs: Date.now() - ttfbStart, totalMs: Date.now() - t0, localMs, llmMs: realLlmMs, state: freshSnap });
          return res.end();
        }
        const noKey = !resolveLlmSettings(settings).llmKey;
        const fb = noKey
          ? '这个问题本地规则答不上来，填上 Key 用大模型就能答了。你可以试试空调、导航、音乐、天气、规划这些。'
          : '这个问题我现在还不会，你可以试试空调、导航、音乐、天气、规划这些。';
        const last = sharedMemory.turns[sharedMemory.turns.length - 1];
        if (last && String(last.text).includes('NEED_LLM')) { last.text = fb; saveMemory(sharedMemory); }
        sendEvent('token', { text: fb });
        sendEvent('done', { text: fb, response: fb, reply: fb, answer: fb, actions: [], tool_calls: [], tool_failures: [], input_tokens: local.input_tokens || 0, output_tokens: estimateTokens(fb), llm_calls: 0, stream: true, ttfbMs: Date.now() - ttfbStart, totalMs: Date.now() - t0, localMs, state: buildStateSnapshot(sharedState, sharedMemory) });
        return res.end();
      }
      if (req.method === 'POST' && u.pathname === '/api/search') {
        const body = await readBody(req);
        const s = await search4layer(body.query || '', settingsFrom(req, body), body.context || {});
        return sendJson(res, s);
      }
      if (req.method === 'POST' && u.pathname === '/api/llm_test') {
        const body = await readBody(req);
        const settings = settingsFrom(req, body);
        const t0 = Date.now();
        const out = await llmChat([{ role: 'user', content: '你好' }], settings, {});
        return sendJson(res, { ok: !!out, diagnosis: { ...llmDiagnosis, ms: Date.now() - t0 }, reply: out ? out.slice(0, 100) : '' });
      }
      if (req.method === 'POST' && u.pathname === '/api/asr') {
        // 浏览器内置 SpeechRecognition 在部分电脑/网络（如无特定网络的 Chrome）无响应时的音频兜底转写
        const body = await readBody(req);
        const s = resolveLlmSettings(settingsFrom(req, body));
        const b64 = String(body.audioBase64 || '').replace(/^data:audio\/[^;]+;base64,/, '').trim();
        if (!b64 || !s.llmKey || !s.llmBaseUrl) return sendJson(res, { ok: false, reason: 'no_key_or_audio' });
        const base = s.llmBaseUrl;
        const audioModels = base.includes('dashscope.aliyuncs.com')
          ? ['qwen-omni-turbo', s.llmModel].filter(Boolean)
          : base.includes('generativelanguage.googleapis.com')
            ? [s.llmModel || 'gemini-2.0-flash']
            : [s.llmModel, 'gpt-4o-mini-audio-preview'].filter(Boolean);
        for (const mName of [...new Set(audioModels)]) {
          try {
            const c = new AbortController(); const t = setTimeout(() => c.abort(), 9000);
            const r = await fetch(`${base}/chat/completions`, {
              method: 'POST',
              signal: c.signal,
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.llmKey}` },
              body: JSON.stringify({
                model: mName,
                temperature: 0,
                messages: [{
                  role: 'user',
                  content: [
                    { type: 'input_audio', input_audio: { data: b64, format: 'wav' } },
                    { type: 'text', text: '请把这段中文语音原原本本转写成文字，只输出转写出的纯文本句子，不要任何解释或引号；如果完全没有说话声就只输出空串。' },
                  ],
                }],
              }),
            });
            clearTimeout(t);
            if (r.ok) {
              const j = await r.json();
              const txt = String(j.choices?.[0]?.message?.content || '').trim().replace(/^[“"']+|[”"']+$/g, '').trim();
              if (txt) return sendJson(res, { ok: true, text: txt, source: 'multimodal' });
            }
          } catch {}
        }
        try {
          const wavBuf = Buffer.from(b64, 'base64');
          const boundary = '----CockpitAsr' + Date.now().toString(36);
          const head = Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`
            + `--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\nzh\r\n`
            + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n`
          );
          const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
          const c = new AbortController(); const t = setTimeout(() => c.abort(), 9000);
          const r = await fetch(`${base}/audio/transcriptions`, {
            method: 'POST',
            signal: c.signal,
            headers: { Authorization: `Bearer ${s.llmKey}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
            body: Buffer.concat([head, wavBuf, tail]),
          });
          clearTimeout(t);
          if (r.ok) {
            const j = await r.json();
            const txt = String(j.text || '').trim();
            if (txt) return sendJson(res, { ok: true, text: txt, source: 'whisper' });
          }
        } catch {}
        return sendJson(res, { ok: false, reason: 'asr_unsupported' });
      }
      if (req.method === 'POST' && u.pathname === '/api/amap_test') {
        const body = await readBody(req);
        const settings = settingsFrom(req, body);
        return sendJson(res, await amapTest(settings.amapWebKey, body.destination || '合肥南站', body.strategy || '智能推荐', body.context || {}));
      }
      if (req.method === 'POST' && u.pathname === '/api/tavily_test') {
        const body = await readBody(req);
        const settings = settingsFrom(req, body);
        return sendJson(res, await tavilyTest(settings.tavilyKey, body.query || '合肥天气', body.context || {}));
      }
      // 静态文件：/style.css、/app.js、/music.js、/public/*（银色 SUV 照片等本地素材）在 client/ 里，/mock-data.json 在根目录
      let rel = u.pathname === '/' ? '/client/index.html' : u.pathname;
      if (rel === '/style.css' || rel === '/app.js' || rel === '/music.js' || rel === '/car3d.js') rel = '/client' + rel;
      if (rel.startsWith('/vendor/') || rel.startsWith('/public/')) rel = '/client' + rel;
      let fp = path.join(__dirname, decodeURIComponent(rel));
      if (!fp.startsWith(__dirname) || !existsSync(fp) || !fp.match(/\.(html|js|mjs|css|json|txt|jpg|jpeg|png|glb)$/)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404');
      }
      const ext = path.extname(fp);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      return res.end(readFileSync(fp));
    } catch (e) { return sendJson(res, { error: String(e) }, 500); }
  });
}

// ---- 四进程角色（Qwen 原版拓扑，见 ANALYSIS.md §2.2；一键启动用）----
// service 3010：真正的大脑（上面 createServer 的全部逻辑）
// agent 3020：A2A 卡片 + /api/* 代理到 service
// gateway 18888：/api/* 代理到 service（前台快路径在 service 内同步执行）
// client 5173：静态页面 + /api/* 代理到 gateway
// 不指定角色时是单进程（8000，评委一键评测用），两者共用同一份代码与状态逻辑。
export function createProxyServer(role, port, upstream) {
  const agentCard = {
    name: '智能座舱助手 Agent', version: VERSION,
    description: '智能座舱助手 Agent（A2A 卡片）。',
    provider: { organization: '智能座舱助手', url: 'https://github.com/QwenAudio/qwen-audio-agent' },
    defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain', 'application/json'],
    skills: [{ id: 'cockpit_operations', name: 'Cockpit operations', description: '车辆、导航、音乐、天气、能耗、空气健康。', tags: ['cockpit', 'vehicle', 'navigation', 'music', 'energy', 'air'] }],
  };
  return http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      if (role === 'agent' && u.pathname === '/.well-known/agent-card.json') return sendJson(res, agentCard);
      if (role === 'client' && (u.pathname === '/' || u.pathname.endsWith('.html') || u.pathname.endsWith('.js') || u.pathname.endsWith('.mjs') || u.pathname.endsWith('.css') || u.pathname.endsWith('.txt') || u.pathname.endsWith('.jpg') || u.pathname.endsWith('.jpeg') || u.pathname.endsWith('.png') || u.pathname.endsWith('.glb'))) {
        const fp = path.join(__dirname, 'client', u.pathname === '/' ? 'index.html' : u.pathname);
        if (existsSync(fp)) { const ext = path.extname(fp); res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' }); return res.end(readFileSync(fp)); }
      }
      if (u.pathname.startsWith('/api/')) {
        let bodyText = ''; for await (const c of req) bodyText += c;
        const r = await fetch(`${upstream}${u.pathname}${u.search}`, {
          method: req.method,
          headers: { 'Content-Type': req.headers['content-type'] || 'application/json' },
          body: ['GET', 'HEAD'].includes(req.method) ? undefined : bodyText,
        });
        const ct = r.headers.get('content-type') || 'application/json; charset=utf-8';
        if (ct.includes('text/event-stream') && r.body) {
          res.writeHead(r.status, { 'Content-Type': ct, 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
          for await (const chunk of r.body) res.write(chunk);
          return res.end();
        }
        const text = await r.text();
        res.writeHead(r.status, { 'Content-Type': ct });
        return res.end(text);
      }
      if (role === 'gateway' && u.pathname === '/') return sendJson(res, { ok: true, role: 'gateway', version: VERSION, upstream });
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404');
    } catch (e) { return sendJson(res, { error: String(e), role }, 502); }
  });
}
const ROLE_PORTS = { service: 3010, agent: 3020, gateway: 18888, client: 5173 };
const ROLE_UPSTREAM = { agent: 'http://127.0.0.1:3010', gateway: 'http://127.0.0.1:3010', client: 'http://127.0.0.1:18888' };

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const roleIdx = argv.indexOf('--role');
  const portIdx = argv.indexOf('--port');
  const role = (roleIdx >= 0 ? argv[roleIdx + 1] : process.env.COCKPIT_ROLE || '').trim();
  const port = Number(portIdx >= 0 ? argv[portIdx + 1] : process.env.COCKPIT_PORT || ROLE_PORTS[role] || PORT);
  if (role && ROLE_PORTS[role]) {
    const server = role === 'service' ? createServer() : createProxyServer(role, port, ROLE_UPSTREAM[role]);
    server.listen(port, HOST, () => console.log(`座舱助手 [${role}] 已启动：http://${HOST}:${port}`));
  } else {
    const server = createServer();
    server.listen(PORT, HOST, () => {
      console.log(`座舱助手已启动：http://${HOST}:${PORT}（默认内置数据，车为银色 SUV 照片本地素材，不联网）`);
    });
  }
}
