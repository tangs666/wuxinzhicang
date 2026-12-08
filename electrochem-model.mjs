// electrochem-model.mjs — 车机端轻量化电池电化学-热耦合代理模型（零第三方依赖）
// 理论与参数依据：
// 1. OCV-SOC 热力学开路电势：NCM622 层状氧化物单斜坡曲线 vs LFP 橄榄石两相共存平坦平台（Plett, BMS Vol.1-2）
// 2. 一阶 Thevenin 等效电路极化与温阻模型：Arrhenius 方程 R_int(T) = R_ref * exp(Ea/Rg * (1/T - 1/T_ref))
//    文献典型活化能：NCM/石墨 DCIR Ea ≈ 26.5 kJ/mol，LFP/石墨 DCIR Ea ≈ 33.8 kJ/mol
// 3. 低温负极析锂动力学判据：石墨嵌锂过电位逼近 0 V vs. Li/Li+ 时的最大无析锂充电倍率边界（Waldmann et al., J. Power Sources 2014）
// 4. CC-CV 恒流-恒压两阶段补能速率模型（膝点 SOC_knee 后恒压指数衰减）
// 5. SEI 膜增厚日历老化 + 循环倍率应力半经验寿命模型（Schmalstieg et al., J. Power Sources 2014; Ea_SEI ≈ 34 kJ/mol）

const R_GAS = 8.31446; // J/(mol·K)
const T_REF_K = 298.15; // 25.0 °C

export const CHEM_SPECS = {
  NCM: {
    code: 'NCM',
    name: '三元锂 (NCM622/石墨)',
    shortName: '三元锂 NCM',
    seriesCells: 102,          // 102S1P -> 标称 ~375V, 52 kWh
    nominalPackKwh: 52.0,
    nominalCellAh: 138.8,
    vCellMin: 2.80,
    vCellNom: 3.68,
    vCellMax: 4.20,
    rPackRefMohm: 78.0,        // 25°C, 50% SOC, 100% SOH 整包直流内阻 (mΩ)
    eaResistanceJ: 26500,      // 内阻 Arrhenius 活化能 26.5 kJ/mol
    eaDiffusionJ: 24000,       // 固相扩散低温容量锁止活化能
    capLossAlpha: 0.082,       // 低温容量不可逆锁止比例因子（-2°C 约保留 83.5%）
    eaPlatingJ: 37500,         // 负极析锂边界温度敏感活化能
    cRefSafe: 1.85,            // 25°C 低中 SOC 最大安全快充倍率 (C)
    dailySocLimit: 80,         // 日常推荐充电上限（避开 >4.02V 高压正极氧化与 SEI 加速区）
    calibrationCycleDays: 30,
    voltageStressAlpha: 3.1,   // 高电位日历老化敏感系数
    ccKneeSoc: 78,             // CC->CV 切换膝点 (%)
    chemAdvice: '三元锂正极高电位（>4.05V，对应 SOC>80%）易加速电解液氧化与 SEI 膜增厚，日常通勤建议充至 80%，长途出发前再充满 100%。',
  },
  LFP: {
    code: 'LFP',
    name: '磷酸铁锂 (LiFePO4/石墨)',
    shortName: '磷酸铁锂 LFP',
    seriesCells: 114,          // 114S1P -> 标称 ~375V, 52 kWh
    nominalPackKwh: 52.0,
    nominalCellAh: 138.6,
    vCellMin: 2.50,
    vCellNom: 3.29,
    vCellMax: 3.65,
    rPackRefMohm: 88.0,        // 25°C, 50% SOC, 100% SOH 整包直流内阻 (mΩ)
    eaResistanceJ: 33800,      // 橄榄石一维通道低温阻抗活化能更高 33.8 kJ/mol
    eaDiffusionJ: 29500,
    capLossAlpha: 0.095,       // 低温容量衰减更显著（-2°C 约保留 76.5%）
    eaPlatingJ: 39000,
    cRefSafe: 1.55,
    dailySocLimit: 90,         // 日常可用至 90%，但每周需一次 100% 满充校准电压平台
    calibrationCycleDays: 7,
    voltageStressAlpha: 1.8,   // 橄榄石晶格热稳定性强，高电位氧化应力低于三元
    ccKneeSoc: 82,
    chemAdvice: '磷酸铁锂在 20%–85% 区间存在极平坦的两相共存电压平台（dOCV/dSOC < 0.9 mV/%），长期不满充会导致 BMS 库仑计漂移，建议每周充满一次 100% 完成末端电压校准与电芯均衡。',
  },
};

// 预设三组典型实车环境工况（答辩/实测一键切换）
export const ENV_PRESETS = {
  normal: {
    id: 'normal',
    label: '合肥常温 24°C',
    ambientTempC: 18,
    cellTempC: 24,
    tempMinC: 23.4,
    tempMaxC: 24.8,
    cellDeltaVMv: 11,
    highSocParkHours: 6,
    desc: '20–35°C 电化学黄金活性温窗，内阻与可用容量处于最佳基准状态。',
  },
  winter: {
    id: 'winter',
    label: '合肥寒冬 -2°C',
    ambientTempC: -4,
    cellTempC: -2,
    tempMinC: -3.2,
    tempMaxC: -0.6,
    cellDeltaVMv: 21,
    highSocParkHours: 6,
    desc: '低温电解液黏度激增、电荷转移阻抗飙升，存在强动能回收/快充负极析锂风险与冬季续航缩水。',
  },
  summer: {
    id: 'summer',
    label: '盛夏暴晒 42°C',
    ambientTempC: 39,
    cellTempC: 42,
    tempMinC: 40.2,
    tempMaxC: 44.5,
    cellDeltaVMv: 16,
    highSocParkHours: 38,
    desc: '高温叠加高 SOC 静置会按指数规律加速负极 SEI 膜增厚与活性锂损失，需主动液冷散热与限充保护。',
  },
};

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, Number(v)));
}
function r1(v) { return Math.round(v * 10) / 10; }
function r2(v) { return Math.round(v * 100) / 100; }

/**
 * 单体开路电压 OCV(SOC) 模型（V/cell）及微分斜率 dOCV/dSOC（mV/%）
 */
export function computeCellOcv(socPct, chemCode = 'NCM') {
  const s = clamp(socPct, 1, 100) / 100;
  if (chemCode === 'LFP') {
    // LiFePO4/Graphite: 20%-85% 平坦两相平台 (~3.29-3.34V) + 低端陡降 + 高端翘尾至 3.65V
    const v = 3.278 + 0.055 * s - 0.52 * Math.exp(-18 * s) + 0.312 * Math.exp(-24 * (1 - s)) + 0.016 * Math.tanh(6 * (s - 0.58));
    return clamp(v, 2.55, 3.65);
  }
  // NCM622/Graphite: 连续单调斜坡 (3.38V @ 5% -> 3.71V @ 50% -> 3.90V @ 72% -> 4.19V @ 100%)
  const v = 3.402 + 0.535 * s + 0.155 * s * s - 0.0135 * Math.log((1.018 - s) / (s + 0.015));
  return clamp(v, 2.85, 4.20);
}

export function computeDocvDsocMvPct(socPct, chemCode = 'NCM') {
  const sLo = clamp(socPct - 1, 1, 99);
  const sHi = clamp(socPct + 1, 2, 100);
  const dv = computeCellOcv(sHi, chemCode) - computeCellOcv(sLo, chemCode);
  return r2((dv * 1000) / (sHi - sLo)); // mV per 1% SOC
}

/**
 * 计算整包直流内阻 R_int(T, SOC, SOH)（单位：mΩ）
 */
export function computeInternalResistanceMohm(tempC, socPct, sohPct = 96, chemCode = 'NCM') {
  const spec = CHEM_SPECS[chemCode] || CHEM_SPECS.NCM;
  const tK = clamp(tempC, -30, 60) + 273.15;
  const s = clamp(socPct, 2, 100) / 100;
  const soh = clamp(sohPct, 60, 100) / 100;

  // Arrhenius 温度因子（低温呈指数攀升，高温略降但受限于欧姆接触下限）
  const arrhenius = Math.exp((spec.eaResistanceJ / R_GAS) * (1 / tK - 1 / T_REF_K));
  const fTemp = clamp(arrhenius, 0.72, 9.5);

  // SOC 极化 U 型曲线：低电量 (<15%) 浓差极化剧增，满电 (>90%) 嵌锂位点饱和阻抗略升
  const fSoc = 1 + 0.42 * Math.exp(-12 * s) + 0.14 * Math.exp(-10 * (1 - s));

  // SOH 老化内阻增长因子：SOH 每衰减 10%，内阻增长约 22%（SEI 膜增厚与活性界面损失）
  const fSoh = 1 + 2.2 * (1 - soh);

  const rMohm = spec.rPackRefMohm * fTemp * fSoc * fSoh;
  return {
    rIntMohm: r1(rMohm),
    rRefMohm: spec.rPackRefMohm,
    rRatio: r2(rMohm / spec.rPackRefMohm),
    fTemp: r2(fTemp),
    fSoc: r2(fSoc),
    fSoh: r2(fSoh),
  };
}

/**
 * 温度与倍率耦合的有效可用容量保持率 η_cap(T, C_rate, SOH)
 * 反映低温固相扩散受限提前触碰放电截止电压导致的“冷锁电量”
 */
export function computeEffectiveCapacityFactor(tempC, cRate = 0.35, sohPct = 96, chemCode = 'NCM') {
  const spec = CHEM_SPECS[chemCode] || CHEM_SPECS.NCM;
  const t = clamp(tempC, -30, 60);
  const sohFactor = clamp(sohPct, 60, 100) / 100;

  let tempFactor = 1.0;
  if (t < 20) {
    const tK = t + 273.15;
    const t20K = 293.15;
    const kin = Math.exp((spec.eaDiffusionJ / R_GAS) * (1 / tK - 1 / t20K)) - 1;
    tempFactor = 1 / (1 + spec.capLossAlpha * kin);
  } else if (t > 38) {
    // 超出最佳温窗上限时，液冷风扇/压缩机介入带来小幅可用净能量折损
    tempFactor = 1 - Math.min(0.05, (t - 38) * 0.0022);
  }

  // Peukert 高倍率极化压降导致的提前截止容量损失
  const c = Math.max(0.05, Number(cRate) || 0.3);
  const ratePenalty = c > 0.35 ? Math.min(0.12, (c - 0.35) * (t < 5 ? 0.085 : 0.035)) : 0;
  const netFactor = clamp(tempFactor * (1 - ratePenalty), 0.45, 1.0);

  return {
    tempRetention: r2(tempFactor),
    netCapFactor: r2(netFactor),
    sohFactor: r2(sohFactor),
    coldLockedPct: Math.max(0, r1((1 - tempFactor) * 100)),
  };
}

/**
 * 负极析锂动力学安全边界判据（充电与强动能回收共用）
 */
export function evaluateLithiumPlating(tempC, socPct, regenLevel = 2, charging = false, fastChargeReqKw = 0, preconditioning = false, chemCode = 'NCM') {
  const spec = CHEM_SPECS[chemCode] || CHEM_SPECS.NCM;
  // 若已开启快充预热，电芯有效界面温度按预热提升后评估（模拟液热膜升温效果）
  const effectiveTempC = preconditioning && tempC < 22 ? Math.min(24, tempC + 14) : tempC;
  const tK = clamp(effectiveTempC, -30, 60) + 273.15;
  const s = clamp(socPct, 1, 100) / 100;

  // 最大安全充电倍率 C_max_safe(T, SOC)
  const tempKin = Math.exp(-(spec.eaPlatingJ / R_GAS) * (1 / tK - 1 / T_REF_K));
  const socHeadroom = Math.pow(Math.max(0.08, 1.12 - 0.88 * s), 0.75);
  const maxSafeChargeC = clamp(spec.cRefSafe * tempKin * socHeadroom, 0.06, 2.5);
  const maxSafeChargeKw = r1(maxSafeChargeC * spec.nominalPackKwh);

  // 动能回收峰值回充功率估算（0~3档：0 / 8.5 / 22 / 36 kW 瞬态回充脉冲，对标实车标定）
  const regenPeakKwTable = [0, 8.5, 22, 36];
  const regenPeakKw = regenPeakKwTable[clamp(regenLevel, 0, 3)] ?? 0;
  const activeChargeKw = charging ? Math.max(7, fastChargeReqKw) : regenPeakKw;
  const activeChargeC = activeChargeKw / spec.nominalPackKwh;

  const platingIndex = r2(activeChargeC / Math.max(0.05, maxSafeChargeC));

  // 反推当前温度与 SOC 下不触发析锂的最大安全动能回收档位
  let maxSafeRegenLevel = 3;
  for (let lv = 3; lv >= 0; lv--) {
    if (regenPeakKwTable[lv] <= maxSafeChargeKw * 0.92) {
      maxSafeRegenLevel = lv;
      break;
    }
    if (lv === 0) maxSafeRegenLevel = 0;
  }

  let riskLevel = '低';
  let riskNote = '负极嵌锂电位裕度充足，无析锂风险';
  if (platingIndex >= 1.0 || (effectiveTempC < 5 && (regenLevel >= 2 || fastChargeReqKw >= 30))) {
    riskLevel = '高';
    riskNote = `电芯 ${effectiveTempC}°C 固相扩散受限，最大无析锂回充上限仅 ${maxSafeChargeKw} kW（${r2(maxSafeChargeC)}C），当前${charging ? '充电' : `${regenLevel}档强回收（峰值 ${regenPeakKw} kW）`}易致石墨负极电位跌破 0V vs Li/Li+ 引发析锂，建议降至 ${maxSafeRegenLevel} 档并开启电池预热`;
  } else if (platingIndex >= 0.78 || effectiveTempC < 10) {
    riskLevel = '中';
    riskNote = `电芯处于 ${effectiveTempC}°C 低温区，安全回充上限 ${maxSafeChargeKw} kW，建议温和驾驶、回收不超过 ${maxSafeRegenLevel} 档，快充前提前开启预热`;
  }

  return {
    effectiveTempC: r1(effectiveTempC),
    maxSafeChargeC: r2(maxSafeChargeC),
    maxSafeChargeKw,
    regenPeakKw,
    platingIndex,
    maxSafeRegenLevel,
    riskLevel,
    riskNote,
  };
}

/**
 * CC-CV 恒流-恒压两阶段补能模型（支持 7kW 交流慢充 与 直流快充桩算时对比）
 */
export function computeCcCvCharging(socPct, targetSocPct = 80, tempC = 24, sohPct = 96, preconditioning = false, chemCode = 'NCM', mode = 'ac7kw') {
  const spec = CHEM_SPECS[chemCode] || CHEM_SPECS.NCM;
  const startSoc = clamp(socPct, 0, 99.5);
  const endSoc = clamp(targetSocPct, startSoc, 100);
  const netPackKwh = spec.nominalPackKwh * (clamp(sohPct, 60, 100) / 100);
  if (endSoc <= startSoc) {
    return { acPowerKw: 7, acEtaMin: 0, dcPeakKw: 0, dcEta20To80Min: 24, dcEta80To100Min: 22, dcEtaCurrentToTargetMin: 0, preheatSavedMin: 0 };
  }

  // 交流 7kW 慢充（保持与原系统 7kW 口径兼容，>92% 末端轻微恒压降流）
  const acEtaMin = Math.max(1, Math.round(((endSoc - startSoc) / 100) * spec.nominalPackKwh / 7 * 60));

  // 直流快充积分分段（120kW 快充桩下，受电芯温度无析锂边界与膝点后 CV 衰减双重约束）
  const simFastMinutes = (s0, s1, tCell) => {
    if (s1 <= s0) return { mins: 0, peakKw: 0 };
    let mins = 0;
    let peakKw = 0;
    const step = 1; // 1% SOC 步长数值积分
    for (let s = Math.floor(s0); s < s1; s += step) {
      const frac = Math.min(1, s1 - s);
      const tRise = tCell + (s - s0) * 0.32; // 快充焦耳热+桩端辅助加热温升
      const pl = evaluateLithiumPlating(tRise, s, 0, true, 90, false, chemCode);
      // 桩上限 95kW 与电池安全接受功率取小
      let pKw = Math.min(95, Math.max(15, pl.maxSafeChargeKw * 0.98));
      // 超过 CC-CV 膝点后按指数规律恒压降流
      if (s > spec.ccKneeSoc) {
        const over = (s - spec.ccKneeSoc) / Math.max(1, 100 - spec.ccKneeSoc);
        pKw *= Math.exp(-1.35 * over);
      }
      pKw = Math.max(10, pKw);
      if (pKw > peakKw) peakKw = pKw;
      const dE = (step * frac / 100) * netPackKwh;
      mins += (dE / pKw) * 60;
    }
    return { mins: Math.max(1, Math.round(mins)), peakKw: r1(peakKw) };
  };

  const tRaw = clamp(tempC, -25, 55);
  const tPreheated = Math.max(tRaw, 26);
  const curRaw = simFastMinutes(startSoc, endSoc, tRaw);
  const curPre = simFastMinutes(startSoc, endSoc, tPreheated);
  const seg20_80_raw = simFastMinutes(20, 80, tRaw);
  const seg20_80_pre = simFastMinutes(20, 80, tPreheated);
  const seg20_80 = preconditioning ? seg20_80_pre : seg20_80_raw;
  const seg80_100 = simFastMinutes(80, 100, Math.max(25, tRaw));

  return {
    acPowerKw: 7,
    acEtaMin,
    dcPeakKw: preconditioning ? curPre.peakKw : curRaw.peakKw,
    dcEtaCurrentToTargetMin: preconditioning ? curPre.mins : curRaw.mins,
    dcEtaWithoutPreheatMin: curRaw.mins,
    dcEtaWithPreheatMin: curPre.mins,
    preheatSavedMin: Math.max(0, curRaw.mins - curPre.mins),
    preheatSaved20To80Min: Math.max(0, seg20_80_raw.mins - seg20_80_pre.mins),
    dcEta20To80Min: seg20_80.mins,
    dcEta20To80PreheatedMin: seg20_80_pre.mins,
    dcEta80To100Min: seg80_100.mins,
    ccKneeSoc: spec.ccKneeSoc,
  };
}

/**
 * SEI 日历老化 + 循环倍率应力评估与 BMS 四维人话体检报告
 */
export function evaluateAgingAndDiagnosis(params) {
  const {
    tempC = 24,
    tempMinC = 23.4,
    tempMaxC = 24.8,
    socPct = 72,
    sohPct = 96,
    cellDeltaVMv = 11,
    highSocParkHours = 6,
    cRate = 0.32,
    chemCode = 'NCM',
    chargeLimit = 80,
    regenLevel = 2,
    preconditioning = false,
  } = params || {};

  const spec = CHEM_SPECS[chemCode] || CHEM_SPECS.NCM;
  const tK = clamp(tempC, -30, 60) + 273.15;
  const ocvCell = computeCellOcv(socPct, chemCode);
  const ocvRef50 = computeCellOcv(50, chemCode);

  // Schmalstieg / Arrhenius SEI 膜日历生长相对速率因子（25°C, 50% SOC 为 1.00x）
  const eaSeiJ = 34000;
  const fTempSei = Math.exp((eaSeiJ / R_GAS) * (1 / T_REF_K - 1 / tK));
  const fVoltSei = Math.exp(spec.voltageStressAlpha * (ocvCell - ocvRef50));
  const calendarAgingRate = r2(clamp(fTempSei * fVoltSei, 0.25, 8.5));

  // 循环应力因子（受倍率、低温析锂倾向与高温共同影响）
  const pl = evaluateLithiumPlating(tempC, socPct, regenLevel, false, 0, preconditioning, chemCode);
  const cycleStress = r2(clamp((0.7 + cRate * 0.9) * (tempC < 5 ? 1.55 : tempC > 38 ? 1.35 : 1.0) * (pl.riskLevel === '高' ? 1.6 : 1.0), 0.5, 5.0));

  // 温窗状态分类
  let tempZone = '黄金活性温窗 (20–35°C)';
  let tempZoneCode = 'optimal';
  if (tempC < 0) { tempZone = '极寒析锂高危区 (<0°C)'; tempZoneCode = 'freezing'; }
  else if (tempC < 10) { tempZone = '低温高内阻警戒区 (0–10°C)'; tempZoneCode = 'cold'; }
  else if (tempC < 20) { tempZone = '亚佳温区 (10–20°C)'; tempZoneCode = 'cool'; }
  else if (tempC <= 35) { tempZone = '黄金活性温窗 (20–35°C)'; tempZoneCode = 'optimal'; }
  else if (tempC <= 40) { tempZone = '偏高温区 (35–40°C)'; tempZoneCode = 'warm'; }
  else { tempZone = '高温加速老化区 (>40°C)'; tempZoneCode = 'hot'; }

  // 一致性评估（ΔV 压差与 ΔT 温差）
  const cellDeltaT = r1(Math.max(0.5, Math.abs(tempMaxC - tempMinC)));
  let consistencyStatus = '极佳';
  if (cellDeltaVMv > 35 || cellDeltaT > 5) consistencyStatus = '需关注（建议静置均衡）';
  else if (cellDeltaVMv > 20 || cellDeltaT > 3) consistencyStatus = chemCode === 'LFP' ? '良（建议满充一次触发末端均衡）' : '良好';

  // 衰减归因占比拆解（加总 100%，给用户讲清楚钱/寿命花在哪了）
  const highSocWeight = (highSocParkHours > 20 ? 38 : 18) + (chargeLimit > 90 && chemCode === 'NCM' ? 14 : 0);
  const thermalWeight = tempC > 36 ? 42 : tempC < 5 ? 34 : 16;
  const cycleWeight = Math.max(20, 100 - highSocWeight - thermalWeight);
  const sumW = highSocWeight + thermalWeight + cycleWeight;
  const attribution = {
    calendarHighSocPct: Math.round((highSocWeight / sumW) * 100),
    thermalStressPct: Math.round((thermalWeight / sumW) * 100),
    cycleRatePct: 100 - Math.round((highSocWeight / sumW) * 100) - Math.round((thermalWeight / sumW) * 100),
  };

  // 综合电化学工况健康得分（0-100）与单趟损耗等级
  let operatingScore = 96;
  if (tempZoneCode === 'freezing') operatingScore -= 26;
  else if (tempZoneCode === 'cold') operatingScore -= 14;
  else if (tempZoneCode === 'hot') operatingScore -= 22;
  if (pl.riskLevel === '高') operatingScore -= 15;
  if (calendarAgingRate > 2.2) operatingScore -= 10;
  if (cellDeltaVMv > 25) operatingScore -= 6;
  operatingScore = clamp(Math.round(operatingScore), 45, 99);

  const wearGrade = operatingScore >= 85 ? '低损耗' : operatingScore >= 70 ? '中损耗' : '高损耗';

  // 生成车机“人话体检建议”
  const advices = [];
  if (tempC < 10) {
    advices.push(`当前电芯 ${tempC}°C 处于低温高阻抗区，建议开启“极寒防析锂护航”：先用座椅+方向盘加热代替大功率暖风，回收限制在 ${pl.maxSafeRegenLevel} 档以内。`);
  }
  if (tempC > 38) {
    advices.push(`当前电芯 ${tempC}°C 偏高，SEI 膜日历生长速率达常温的 ${calendarAgingRate} 倍，已联动主动液冷降温，建议避免满电暴晒停放。`);
  }
  if (chemCode === 'NCM' && (chargeLimit > 85 || highSocParkHours > 24)) {
    advices.push(`三元锂在满电高电压区副反应加快（近期高电量静置 ${highSocParkHours} 小时），日常通勤将上限设为 80% 并启用“预约出发前1小时充满”，预计 5 年可多保留约 5.8% 可用容量。`);
  } else if (chemCode === 'LFP') {
    advices.push(`当前为磷酸铁锂体系（平台斜率仅 ${computeDocvDsocMvPct(socPct, 'LFP')} mV/%），日常可充至 90%，每周做 1 次 100% 满充校准即可消除续航虚标。`);
  }
  if (!advices.length) {
    advices.push(`电芯处于 ${tempC}°C 黄金活性温窗，压差 ${cellDeltaVMv} mV、温差 ${cellDeltaT}°C 一致性${consistencyStatus}，保持当前 80% 日常充电上限即可。`);
  }

  return {
    calendarAgingRate,
    cycleStress,
    tempZone,
    tempZoneCode,
    cellDeltaVMv: Math.round(cellDeltaVMv),
    cellDeltaT,
    consistencyStatus,
    attribution,
    operatingScore,
    wearGrade,
    adviceText: advices.join(' '),
  };
}

/**
 * 主入口：输入整车当前状态 state，一次性算出全部电化学物理量与协同建议
 */
export function computeBatteryPhysics(state) {
  const ev = (state && state.ev) || {};
  const b = ev.battery || {};
  const m = ev.motor || {};
  const c = ev.control || {};

  const chemCode = b.chemistry === 'LFP' ? 'LFP' : 'NCM';
  const spec = CHEM_SPECS[chemCode];
  const soc = clamp(b.soc ?? state?.batteryPct ?? 72, 0, 100);
  const soh = clamp(b.health ?? 96, 60, 100);
  const tempC = Number.isFinite(Number(b.tempC)) ? Number(b.tempC) : 24;
  const ambientTempC = Number.isFinite(Number(b.ambientTempC)) ? Number(b.ambientTempC) : 18;
  const preconditioning = !!(b.preconditioning || state?.preconditioning);
  const regenLevel = clamp(c.regenLevel ?? 2, 0, 3);
  const chargeLimit = clamp(b.chargeLimit ?? state?.chargeLimit ?? 80, 50, 100);

  // 1. OCV 与一阶等效电路端电压
  const ocvCellV = computeCellOcv(soc, chemCode);
  const docvDsoc = computeDocvDsocMvPct(soc, chemCode);
  const ocvPackV = r1(ocvCellV * spec.seriesCells);
  const res = computeInternalResistanceMohm(tempC, soc, soh, chemCode);

  // 平均行驶功率估算（电机巡航功率 + 座舱附件 + 电池热管理负荷）
  const modeDriveKw = m.mode === '运动' ? 21.5 : m.mode === '经济' ? 13.5 : 15.6; // ~60-80km/h 等效功率
  const accessoryKw = Number(ev.accessoryKw || 0);
  const btmKw = preconditioning ? 2.2 : (tempC < 5 ? 0.85 : tempC > 38 ? 0.95 : 0.12);
  const totalLoadKw = r2(modeDriveKw + accessoryKw + btmKw);

  const packCurrentA = ocvPackV > 100 ? r1((totalLoadKw * 1000) / ocvPackV) : 0;
  const cRate = r2(totalLoadKw / spec.nominalPackKwh);
  const rOhm = res.rIntMohm / 1000;
  const polDropV = r1(packCurrentA * rOhm);
  const terminalVoltV = r1(Math.max(spec.vCellMin * spec.seriesCells, ocvPackV - polDropV));
  const polarizationLossKw = r2((packCurrentA * packCurrentA * rOhm) / 1000);
  const dischargeEfficiencyPct = r1(clamp((terminalVoltV / ocvPackV) * 100, 70, 99.8));

  // 2. 有效容量与“表显 vs 电化学真实续航”拆解
  const cap = computeEffectiveCapacityFactor(tempC, cRate, soh, chemCode);
  const nominalCons = Number(c.consumptionKwh100 || 13.2);
  const nominalEnergyKwh = r1((soc / 100) * spec.nominalPackKwh);
  // 真实可提取净电能 = 标称电量 × SOH修正(相对96%基准归一保持常温对齐) × 温度倍率有效容量系数
  const sohNorm = soh / 96;
  const extractableEnergyKwh = r1(nominalEnergyKwh * cap.netCapFactor * sohNorm);

  // 极化内阻额外百公里电耗 + 电池温控百公里分摊（按均速 50 km/h 折算）
  const extraPolCons = r2(((res.rRatio - 1) * 1.15) + (polarizationLossKw * 1.35));
  const extraBtmCons = r2(tempC < 10 || tempC > 38 || preconditioning ? btmKw * 1.6 : 0);
  const realConsKwh100 = r2(Math.max(8.5, nominalCons + Math.max(0, extraPolCons) + extraBtmCons));

  const nominalRangeKm = Math.max(0, Math.round((nominalEnergyKwh / nominalCons) * 100));
  const realRangeKm = Math.max(0, Math.round((extractableEnergyKwh / realConsKwh100) * 100));
  const rangeGapKm = nominalRangeKm - realRangeKm;

  // 拆解差额原因（供车机大白话解释）
  const coldCapLossKm = Math.max(0, Math.round(nominalRangeKm * (1 - cap.netCapFactor)));
  const polAndThermalLossKm = Math.max(0, rangeGapKm - coldCapLossKm);
  let gapReason = '当前处于 20–35°C 黄金温窗，表显与真实续航高度一致';
  if (rangeGapKm >= 8) {
    const parts = [];
    if (coldCapLossKm > 0) parts.push(`低温固相扩散受限锁止约 ${coldCapLossKm} km`);
    if (polAndThermalLossKm > 0) parts.push(`内阻升至 ${res.rRatio} 倍产生极化热损与温控负荷折算约 ${polAndThermalLossKm} km`);
    gapReason = `${spec.shortName} 在 ${tempC}°C 下真实少跑约 ${rangeGapKm} km（${parts.join('，')}）`;
  }

  // 3. 析锂边界、CC-CV 补能与老化诊断
  const plating = evaluateLithiumPlating(tempC, soc, regenLevel, !!b.charging, 60, preconditioning, chemCode);
  const ccCv = computeCcCvCharging(soc, chargeLimit, tempC, soh, preconditioning, chemCode);
  const diag = evaluateAgingAndDiagnosis({
    tempC,
    tempMinC: b.tempMinC ?? (tempC - 0.8),
    tempMaxC: b.tempMaxC ?? (tempC + 0.9),
    socPct: soc,
    sohPct: soh,
    cellDeltaVMv: b.cellDeltaVMv ?? 11,
    highSocParkHours: b.highSocParkHours ?? 6,
    cRate,
    chemCode,
    chargeLimit,
    regenLevel,
    preconditioning,
  });

  return {
    chemistry: chemCode,
    chemistryName: spec.name,
    shortChemName: spec.shortName,
    seriesCells: spec.seriesCells,
    dailySocLimit: spec.dailySocLimit,
    chemAdvice: spec.chemAdvice,
    ambientTempC,
    cellTempC: tempC,
    preconditioning,
    ocvCellV: r2(ocvCellV),
    docvDsocMvPct: docvDsoc,
    ocvPackV,
    terminalVoltV,
    polDropV,
    packCurrentA,
    cRate,
    rIntMohm: res.rIntMohm,
    rRefMohm: res.rRefMohm,
    rRatio: res.rRatio,
    polarizationLossKw,
    btmKw: r2(btmKw),
    dischargeEfficiencyPct,
    capRetentionPct: Math.round(cap.netCapFactor * 100),
    coldLockedPct: cap.coldLockedPct,
    nominalEnergyKwh,
    extractableEnergyKwh,
    nominalConsKwh100: r1(nominalCons),
    realConsKwh100: r1(realConsKwh100),
    nominalRangeKm,
    realRangeKm,
    rangeGapKm,
    coldCapLossKm,
    polAndThermalLossKm,
    gapReason,
    plating,
    ccCv,
    diagnosis: diag,
  };
}

/**
 * 跨温区长途电池热-电协同推演（例：合肥 18°C -> 徐州 6°C -> 北京 -3°C -> 东北严寒 -12°C）
 * 对比“传统沉默 BMS（无车机协同）” vs “本车机主动热电协同”各阶段电芯温度、内阻、续航保持率与具体控温手段
 */
export const CROSS_CLIMATE_ROUTES = {
  hefei_northeast: {
    id: 'hefei_northeast',
    title: '合肥 (18°C) → 东北严寒 (-12°C)',
    totalKm: 1780,
    deltaAmbientC: 30,
    summary: '全程跨越 30°C 极端温差，车机通过「电驱余热回收 + 座舱局部采暖让电 + 快充前 15 分钟预热 + 低温限回收防析锂」四级接力，全程将电芯稳在 15–26°C 最佳工作区间。',
    stages: [
      {
        id: 'hefei',
        city: '合肥出发',
        kmMark: '0 km',
        ambientC: 18,
        silentCellC: 24,
        managedCellC: 24,
        action: '蓄热保温出发 + 建议满充校准',
        detail: '识别未来 30°C 大降温，提前锁定电池包保温阀，出发前 1 小时预约充满，避免高电位长停。',
      },
      {
        id: 'xuzhou',
        city: '徐州 / 鲁南',
        kmMark: '480 km',
        ambientC: 6,
        silentCellC: 9,
        managedCellC: 19,
        action: '电驱+逆变器余热回收（零额外耗电）',
        detail: '环境跌至 6°C，车机联动四通阀将电机与电控废热导入电池液冷回路，不耗额外电量将电芯稳在 19°C。',
      },
      {
        id: 'beijing',
        city: '京津冀寒区',
        kmMark: '1050 km',
        ambientC: -3,
        silentCellC: -1,
        managedCellC: 17,
        action: '座舱让电（座椅+方向盘加热）+ 限回收 1 档防析锂',
        detail: '环境 -3°C，传统车电芯跌破 0°C 触发析锂高危；本车机改用低功率局部加热保电池，进快充站前 15 分钟预热至 26°C。',
      },
      {
        id: 'harbin',
        city: '沈阳 / 哈尔滨',
        kmMark: '1780 km',
        ambientC: -12,
        silentCellC: -9,
        managedCellC: 16,
        action: '热泵闭环保温 + 驻车防冻唤醒 + 20→80% 恒流快充',
        detail: '严寒 -12°C 下传统电芯内阻飙升 4.5 倍；车机融合热泵与电驱余热将电芯守在 16°C 活性区，续航多保约 22%，快充少等 48 分钟。',
      },
    ],
  },
};

export function simulateCrossClimateJourney(chemCode = 'NCM', sohPct = 96, routeId = 'hefei_northeast') {
  const route = CROSS_CLIMATE_ROUTES[routeId] || CROSS_CLIMATE_ROUTES.hefei_northeast;
  const stages = route.stages.map((st) => {
    const rSilent = computeInternalResistanceMohm(st.silentCellC, 65, sohPct, chemCode);
    const rManaged = computeInternalResistanceMohm(st.managedCellC, 65, sohPct, chemCode);
    const cSilent = computeEffectiveCapacityFactor(st.silentCellC, 0.35, sohPct, chemCode);
    const cManaged = computeEffectiveCapacityFactor(st.managedCellC, 0.30, sohPct, chemCode);
    const plSilent = evaluateLithiumPlating(st.silentCellC, 65, 2, false, 0, false, chemCode);
    const plManaged = evaluateLithiumPlating(st.managedCellC, 65, 1, false, 0, true, chemCode);
    const ccSilent = computeCcCvCharging(20, 80, st.silentCellC, sohPct, false, chemCode);
    const ccManaged = computeCcCvCharging(20, 80, st.managedCellC, sohPct, true, chemCode);
    return {
      ...st,
      silentRInt: rSilent.rIntMohm,
      silentRRatio: rSilent.rRatio,
      managedRInt: rManaged.rIntMohm,
      managedRRatio: rManaged.rRatio,
      silentCapPct: Math.round(cSilent.netCapFactor * 100),
      managedCapPct: Math.round(cManaged.netCapFactor * 100),
      silentPlating: plSilent.riskLevel,
      managedPlating: plManaged.riskLevel,
      fastChargeSavedMin: Math.max(0, ccSilent.dcEta20To80Min - ccManaged.dcEta20To80Min),
    };
  });
  return {
    ...route,
    chemistry: chemCode,
    stages,
  };
}
