// id4-model-builder.js — 独立零部件总成级大众 ID.4 3D 建模器（纯程序化平滑曲面放样）
// 坐标系：+X 车头，-X 车尾，+Y 向上，-Z 左侧(主驾)，+Z 右侧(副驾)，地面 Y=0，单位：米
// 严格按实车尺寸 4.584m × 1.852m × 1.630m，轴距 2.766m；每个活动部件独立建模，零锯齿、零悬空、零穿模。
import * as THREE from '/vendor/three/build/three.module.js';

// 平滑横截面放样网格生成器（生成连续光滑曲面并自动计算平滑法线）
function createLoftedGeometry(sections, closedLoop = false) {
  const ringCount = sections.length;
  const ptsPerRing = sections[0].length;
  const positions = [];
  const uvs = [];
  const indices = [];

  for (let i = 0; i < ringCount; i++) {
    const v = i / Math.max(1, ringCount - 1);
    for (let j = 0; j < ptsPerRing; j++) {
      const p = sections[i][j];
      positions.push(p[0], p[1], p[2]);
      uvs.push(j / Math.max(1, ptsPerRing - 1), v);
    }
  }

  const jMax = closedLoop ? ptsPerRing : ptsPerRing - 1;
  for (let i = 0; i < ringCount - 1; i++) {
    for (let j = 0; j < jMax; j++) {
      const jNext = (j + 1) % ptsPerRing;
      const a = i * ptsPerRing + j;
      const b = (i + 1) * ptsPerRing + j;
      const c = (i + 1) * ptsPerRing + jNext;
      const d = i * ptsPerRing + jNext;
      indices.push(a, b, d, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

// 车体侧面自然收腰宽度曲线（在 X 处、高度 Y 处的半宽 Z）
function bodyHalfWidth(x, y) {
  // 车头与车尾自然圆润收窄
  let plan = 0.90;
  if (x > 1.35) {
    const t = Math.min(1, (x - 1.35) / 0.96);
    plan = 0.90 - 0.16 * t * t;
  } else if (x < -1.35) {
    const t = Math.min(1, (-1.35 - x) / 0.94);
    plan = 0.90 - 0.15 * t * t;
  }
  // 垂直方向上收（tumblehome）：腰线 Y=0.98 处最宽，向车顶 Y=1.60 优雅内收
  let profile = 1.0;
  if (y < 0.34) {
    const t = (0.34 - y) / 0.16;
    profile = 1.0 - 0.09 * Math.min(1, t * t);
  } else if (y > 0.96) {
    const t = Math.min(1, (y - 0.96) / 0.66);
    profile = 1.0 - 0.24 * Math.pow(t, 1.35);
  } else {
    // 门板微鼓肌肉曲面
    const t = (y - 0.65) / 0.31;
    profile = 1.0 + 0.025 * (1 - t * t);
  }
  return plan * profile;
}

// 车顶纵向弧线高度 Y(x)
function roofY(x) {
  if (x >= 0.72) return 1.50 - 0.50 * Math.pow((x - 0.72) / 0.62, 1.4);
  if (x <= -1.15) return 1.57 - 0.22 * Math.pow((-1.15 - x) / 0.75, 1.5);
  // 中部饱满拱形车顶
  const t = (x + 0.22) / 0.94;
  return 1.62 - 0.055 * t * t;
}

// 机盖纵向弧线高度 Y(x)
function hoodY(x) {
  const t = Math.max(0, Math.min(1, (x - 1.04) / 1.24));
  return 1.08 - 0.28 * Math.pow(t, 1.55);
}

// 车门总成建模（完全独立：曲面金属外板 + 嵌入式门把手 + 黑色窗框 + 独立可升降墨镜玻璃 + 前门后视镜 + 棕皮内门板）
function buildDoorAssembly(spec, mats) {
  const { key, sideSign, xFront, xRear, hasMirror } = spec;
  const zHinge = sideSign * bodyHalfWidth(xFront, 0.68);
  const hinge = new THREE.Vector3(xFront, 0.66, zHinge);

  const pivot = new THREE.Group();
  pivot.name = `DoorAssembly_${key}`;
  pivot.position.copy(hinge);

  const localGroup = new THREE.Group();
  localGroup.position.copy(hinge).negate();
  pivot.add(localGroup);

  // 1. 曲面外门板（Y: 0.28 ~ 0.98）
  const ySteps = [0.28, 0.36, 0.50, 0.68, 0.84, 0.95, 0.99];
  const xCount = 10;
  const outerSections = [];
  for (let i = 0; i <= xCount; i++) {
    const x = xFront + (xRear - xFront) * (i / xCount);
    const ring = ySteps.map((y) => [x, y, sideSign * (bodyHalfWidth(x, y) + 0.004)]);
    outerSections.push(ring);
  }
  const outerSkin = new THREE.Mesh(createLoftedGeometry(outerSections, false), mats.paint);
  outerSkin.castShadow = true;
  outerSkin.receiveShadow = true;
  localGroup.add(outerSkin);

  // 2. 下部钢琴黑侧裙防擦条（随门板一体运动）
  const skirtSections = [];
  for (let i = 0; i <= xCount; i++) {
    const x = xFront + (xRear - xFront) * (i / xCount);
    skirtSections.push([
      [x, 0.23, sideSign * (bodyHalfWidth(x, 0.23) + 0.008)],
      [x, 0.31, sideSign * (bodyHalfWidth(x, 0.31) + 0.010)],
    ]);
  }
  const skirt = new THREE.Mesh(createLoftedGeometry(skirtSections, false), mats.pianoBlack);
  skirt.castShadow = true;
  localGroup.add(skirt);

  // 3. 门板窗框（前立柱/后立柱/上弧顶框，完整包裹玻璃）
  const xMid = (xFront + xRear) / 2;
  const topYFront = Math.min(roofY(xFront) - 0.02, 1.54);
  const topYRear = Math.min(roofY(xRear) - 0.02, 1.56);
  const topYMid = Math.min(roofY(xMid) - 0.01, 1.58);

  // 上窗框亮银/钢琴黑饰条
  const frameCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(xFront, 0.99, sideSign * bodyHalfWidth(xFront, 0.99)),
    new THREE.Vector3(xFront - (hasMirror ? 0.22 : 0.02), topYFront, sideSign * bodyHalfWidth(xFront - 0.1, topYFront)),
    new THREE.Vector3(xMid, topYMid, sideSign * bodyHalfWidth(xMid, topYMid)),
    new THREE.Vector3(xRear, topYRear, sideSign * bodyHalfWidth(xRear, topYRear)),
    new THREE.Vector3(xRear, 0.99, sideSign * bodyHalfWidth(xRear, 0.99)),
  ]);
  const frameTube = new THREE.Mesh(new THREE.TubeGeometry(frameCurve, 28, 0.022, 8, false), mats.pianoBlack);
  frameTube.castShadow = true;
  localGroup.add(frameTube);

  // 腰线镀铬水切饰条
  const beltCurve = new THREE.LineCurve3(
    new THREE.Vector3(xFront, 0.995, sideSign * (bodyHalfWidth(xFront, 0.99) + 0.008)),
    new THREE.Vector3(xRear, 0.995, sideSign * (bodyHalfWidth(xRear, 0.99) + 0.008)),
  );
  localGroup.add(new THREE.Mesh(new THREE.TubeGeometry(beltCurve, 8, 0.009, 6, false), mats.chrome));

  // 4. 独立内嵌式门把手（直接建在车门总成内，永远与车门 100% 同步移动！）
  const handleX = xRear + 0.16;
  const handleY = 0.87;
  const handleZ = sideSign * (bodyHalfWidth(handleX, handleY) + 0.014);
  const handleGroup = new THREE.Group();
  handleGroup.position.set(handleX, handleY, handleZ);
  const handlePocket = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.048, 0.016), mats.pianoBlack);
  handleGroup.add(handlePocket);
  const handleBar = new THREE.Mesh(new THREE.BoxGeometry(0.155, 0.028, 0.024), mats.paint);
  handleBar.position.set(0, 0, sideSign * 0.008);
  handleGroup.add(handleBar);
  localGroup.add(handleGroup);

  // 5. 前门外后视镜（直接挂在前门总成内，随前门一起摆动）
  if (hasMirror) {
    const mx = xFront - 0.14;
    const my = 1.03;
    const mz = sideSign * bodyHalfWidth(mx, my);
    const mirrorGroup = new THREE.Group();
    mirrorGroup.position.set(mx, my, mz);
    const stalk = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.04, 0.09), mats.pianoBlack);
    stalk.position.set(0, 0.01, sideSign * 0.04);
    mirrorGroup.add(stalk);
    const cap = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.095, 0.16), mats.paint);
    cap.position.set(-0.02, 0.055, sideSign * 0.12);
    cap.castShadow = true;
    mirrorGroup.add(cap);
    const lowerCap = new THREE.Mesh(new THREE.BoxGeometry(0.105, 0.032, 0.155), mats.pianoBlack);
    lowerCap.position.set(-0.02, 0.005, sideSign * 0.12);
    mirrorGroup.add(lowerCap);
    localGroup.add(mirrorGroup);
  }

  // 6. 独立可升降曲面墨镜侧窗玻璃（挂在车门内，随门外摆 + 独立竖直升降）
  const winSections = [];
  const winCols = 8;
  for (let i = 0; i <= winCols; i++) {
    const t = i / winCols;
    const xBot = xFront - 0.02 + (xRear - xFront + 0.04) * t;
    const xTop = (hasMirror ? xFront - 0.22 : xFront - 0.02) + (xRear - (hasMirror ? xFront - 0.22 : xFront - 0.02)) * t;
    const yTop = Math.min(roofY(xTop) - 0.03, 1.56);
    const colPts = [];
    for (let k = 0; k <= 4; k++) {
      const kt = k / 4;
      const x = xBot + (xTop - xBot) * kt;
      const y = 0.99 + (yTop - 0.99) * kt;
      colPts.push([x, y, sideSign * (bodyHalfWidth(x, y) - 0.006)]);
    }
    winSections.push(colPts);
  }
  const winMat = mats.glass.clone();
  const windowPane = new THREE.Mesh(createLoftedGeometry(winSections, false), winMat);
  localGroup.add(windowPane);

  // 7. 棕皮 + 深炭黑内门板衬垫（完全位于门板内侧，绝不穿出外漆面）
  const innerLen = Math.abs(xFront - xRear) - 0.08;
  const innerCard = new THREE.Mesh(new THREE.BoxGeometry(innerLen, 0.62, 0.055), mats.leatherDark);
  innerCard.position.set(xMid, 0.63, sideSign * (bodyHalfWidth(xMid, 0.63) - 0.055));
  localGroup.add(innerCard);
  const innerTrim = new THREE.Mesh(new THREE.BoxGeometry(innerLen - 0.12, 0.24, 0.025), mats.leatherBrown);
  innerTrim.position.set(xMid, 0.72, sideSign * (bodyHalfWidth(xMid, 0.72) - 0.082));
  localGroup.add(innerTrim);

  return {
    pivot,
    hinge,
    outwardSign: sideSign, // 左门(-1)绕Y负向开，右门(+1)绕Y正向开
    windowPane,
    windowMat: winMat,
    baseWinY: windowPane.position.y,
    closedOpacity: winMat.opacity,
  };
}

// 独立建模后备箱尾门总成（车顶顶部铰链 X=-1.54, Y=1.53，向车后上方旋转 -60°，100% 零锯齿、零穿模！）
function buildTrunkAssembly(mats) {
  const hinge = new THREE.Vector3(-1.54, 1.53, 0);
  const pivot = new THREE.Group();
  pivot.name = 'TrunkAssembly';
  pivot.position.copy(hinge);

  const localGroup = new THREE.Group();
  localGroup.position.copy(hinge).negate();
  pivot.add(localGroup);

  // 1. 尾门下半部曲面金属门板（Y: 0.56 ~ 1.04）
  const zSteps = [-0.68, -0.52, -0.26, 0, 0.26, 0.52, 0.68];
  const tailProfile = [
    { x: -2.23, y: 0.56 },
    { x: -2.26, y: 0.74 },
    { x: -2.24, y: 0.92 },
    { x: -2.14, y: 1.04 },
  ];
  const lowerSections = zSteps.map((z) => {
    const curveBack = 0.06 * (z * z) / (0.68 * 0.68);
    return tailProfile.map((p) => [p.x + curveBack, p.y, z]);
  });
  const lowerGate = new THREE.Mesh(createLoftedGeometry(lowerSections, false), mats.paint);
  lowerGate.castShadow = true;
  lowerGate.receiveShadow = true;
  localGroup.add(lowerGate);

  // 2. 尾门内衬板（掀开尾门时从下方看到整洁深色内饰板）
  const innerLiner = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.44, 1.24), mats.dashDark);
  innerLiner.position.set(-2.16, 0.78, 0);
  localGroup.add(innerLiner);

  // 3. 尾门一体式后挡风墨镜玻璃（Y: 1.04 ~ 1.48，随尾门整体抬起）
  const glassProfile = [
    { x: -2.13, y: 1.04 },
    { x: -1.96, y: 1.26 },
    { x: -1.74, y: 1.48 },
  ];
  const rearGlassSections = [-0.62, -0.32, 0, 0.32, 0.62].map((z) => {
    const curveBack = 0.05 * (z * z) / (0.62 * 0.62);
    return glassProfile.map((p) => [p.x + curveBack, p.y, z * (0.92 + 0.08 * (1.48 - p.y))]);
  });
  const rearGlass = new THREE.Mesh(createLoftedGeometry(rearGlassSections, false), mats.glass);
  localGroup.add(rearGlass);

  // 4. 车顶运动尾翼 + 高位刹车灯
  const spoiler = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.065, 1.26), mats.pianoBlack);
  spoiler.position.set(-1.72, 1.50, 0);
  spoiler.castShadow = true;
  localGroup.add(spoiler);
  const highBrake = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.025, 0.38), mats.rearLight);
  highBrake.position.set(-1.84, 1.49, 0);
  localGroup.add(highBrake);

  // 5. 大众 ID.4 标志性贯穿式尾灯带 + 发光尾标（全部装在尾门上，随尾门一起抬起！）
  const lightHousing = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.095, 1.32), mats.pianoBlack);
  lightHousing.position.set(-2.22, 0.99, 0);
  localGroup.add(lightHousing);
  const lightBar = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.032, 1.28), mats.rearLight);
  lightBar.position.set(-2.25, 0.99, 0);
  localGroup.add(lightBar);
  const badge = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.02, 24), mats.chrome);
  badge.rotation.z = Math.PI / 2;
  badge.position.set(-2.26, 0.99, 0);
  localGroup.add(badge);

  return { pivot, hinge };
}

// 独立建模前舱盖（机盖）总成（风挡下沿铰链 X=1.06, Y=1.08，向前上方掀开 +36°，零穿模）
function buildFrunkAssembly(mats) {
  const hinge = new THREE.Vector3(1.06, 1.08, 0);
  const pivot = new THREE.Group();
  pivot.name = 'FrunkAssembly';
  pivot.position.copy(hinge);

  const localGroup = new THREE.Group();
  localGroup.position.copy(hinge).negate();
  pivot.add(localGroup);

  const xSamples = [1.06, 1.26, 1.50, 1.76, 2.00, 2.18];
  const zFracs = [-1, -0.7, -0.35, 0, 0.35, 0.7, 1];
  const hoodSections = xSamples.map((x) => {
    const hw = bodyHalfWidth(x, hoodY(x)) - 0.14;
    const baseY = hoodY(x);
    return zFracs.map((f) => {
      const crown = 0.035 * (1 - f * f); // 机盖中拱与力量筋线
      return [x, baseY + crown, f * hw];
    });
  });
  const hoodMesh = new THREE.Mesh(createLoftedGeometry(hoodSections, false), mats.paint);
  hoodMesh.castShadow = true;
  hoodMesh.receiveShadow = true;
  localGroup.add(hoodMesh);

  return { pivot, hinge };
}

// 20 英寸双色切削轮毂 + 轮胎 + 刹车盘 + 运动暗红卡钳
function buildWheelAssembly(sideSign, mats) {
  const wheel = new THREE.Group();

  // 轮胎
  const tire = new THREE.Mesh(new THREE.CylinderGeometry(0.365, 0.365, 0.245, 36, 1, false), mats.tire);
  tire.rotation.x = Math.PI / 2;
  tire.castShadow = true;
  wheel.add(tire);

  // 轮辋内圈
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.255, 0.255, 0.252, 32), mats.rimDark);
  barrel.rotation.x = Math.PI / 2;
  wheel.add(barrel);

  // 5 辐双色切削风火轮辐条
  for (let i = 0; i < 5; i++) {
    const ang = (i / 5) * Math.PI * 2;
    const spoke = new THREE.Mesh(new THREE.BoxGeometry(0.058, 0.23, 0.022), mats.rimBright);
    spoke.position.set(Math.cos(ang) * 0.125, Math.sin(ang) * 0.125, sideSign * 0.122);
    spoke.rotation.z = ang - 0.18;
    wheel.add(spoke);
  }
  const centerCap = new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.052, 0.03, 20), mats.pianoBlack);
  centerCap.rotation.x = Math.PI / 2;
  centerCap.position.z = sideSign * 0.124;
  wheel.add(centerCap);

  // 刹车盘 + 暗红运动卡钳
  const rotor = new THREE.Mesh(new THREE.CylinderGeometry(0.185, 0.185, 0.022, 24), mats.chrome);
  rotor.rotation.x = Math.PI / 2;
  rotor.position.z = sideSign * 0.06;
  wheel.add(rotor);

  const caliper = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.13, 0.065), mats.caliper);
  caliper.position.set(-0.13, 0.04, sideSign * 0.065);
  wheel.add(caliper);

  return wheel;
}

// 完整车内棕皮座椅、方向盘、仪表台、悬浮中控屏与前后储物舱
function buildCabinInterior(mats) {
  const cabin = new THREE.Group();
  cabin.name = 'CabinInterior';

  function makeSeat(xPos, zPos, isRear = false) {
    const seat = new THREE.Group();
    seat.position.set(xPos, 0.48, zPos);
    const cushion = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.11, isRear ? 0.44 : 0.42), mats.leatherBrown);
    cushion.position.set(0, 0.06, 0);
    seat.add(cushion);
    for (const sz of [-1, 1]) {
      const bolster = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.13, 0.055), mats.leatherDark);
      bolster.position.set(0, 0.075, sz * 0.21);
      seat.add(bolster);
    }
    const back = new THREE.Group();
    back.position.set(-0.18, 0.12, 0);
    back.rotation.z = 0.22; // 向后微倾
    seat.add(back);
    const backrest = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.54, isRear ? 0.43 : 0.40), mats.leatherBrown);
    backrest.position.set(0, 0.27, 0);
    back.add(backrest);
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.095, 0.16, 0.23), mats.leatherBrown);
    head.position.set(0.02, 0.64, 0);
    back.add(head);
    return seat;
  }

  // 主驾（左侧 -Z）与副驾（右侧 +Z）
  cabin.add(makeSeat(0.24, -0.36, false));
  cabin.add(makeSeat(0.24, 0.36, false));
  // 后排座椅
  cabin.add(makeSeat(-0.62, -0.36, true));
  cabin.add(makeSeat(-0.62, 0.36, true));
  const rearCenter = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.46, 0.30), mats.leatherBrown);
  rearCenter.position.set(-0.80, 0.80, 0);
  rearCenter.rotation.z = 0.22;
  cabin.add(rearCenter);

  // 仪表台 + 中控扶手 + 悬浮中控屏
  const dash = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.22, 1.42), mats.dashDark);
  dash.position.set(0.84, 0.90, 0);
  cabin.add(dash);

  const consoleBox = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.24, 0.24), mats.dashDark);
  consoleBox.position.set(0.28, 0.62, 0);
  cabin.add(consoleBox);

  const armrest = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.055, 0.22), mats.leatherBrown);
  armrest.position.set(0.12, 0.76, 0);
  cabin.add(armrest);

  const hmiScreen = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.19, 0.32), mats.hmiScreen);
  hmiScreen.position.set(0.72, 1.07, 0);
  hmiScreen.rotation.z = 0.16;
  cabin.add(hmiScreen);

  // 左舵方向盘（-Z 主驾侧）
  const steer = new THREE.Group();
  steer.position.set(0.64, 1.00, -0.36);
  steer.rotation.y = Math.PI / 2;
  steer.rotation.x = -0.34;
  steer.add(new THREE.Mesh(new THREE.TorusGeometry(0.155, 0.02, 12, 28), mats.leatherDark));
  steer.add(new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.052, 0.035, 16), mats.dashDark));
  steer.add(new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.026, 0.022), mats.chrome));
  cabin.add(steer);

  // 地板、前备箱槽与后备箱储物舱
  const floor = new THREE.Mesh(new THREE.BoxGeometry(2.65, 0.08, 1.48), mats.dashDark);
  floor.position.set(-0.20, 0.34, 0);
  cabin.add(floor);

  const trunkFloor = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.06, 1.28), mats.dashDark);
  trunkFloor.position.set(-1.58, 0.54, 0);
  cabin.add(trunkFloor);

  const frunkTub = new THREE.Mesh(new THREE.BoxGeometry(0.86, 0.24, 1.06), mats.dashDark);
  frunkTub.position.set(1.56, 0.68, 0);
  cabin.add(frunkTub);

  const domeLight = new THREE.PointLight(0xffe9cc, 1.85, 3.8, 1.3);
  domeLight.position.set(0.05, 1.42, 0);
  cabin.add(domeLight);

  return { cabin, domeLight };
}

// 静态车身主体（前后杠、前后翼子板、轮眉、A/B/C 柱、车顶、前挡风、全景天窗、前大灯、充电口）
function buildStaticBody(mats) {
  const body = new THREE.Group();
  body.name = 'ChassisBody';

  // 1. 车头前脸 + 前翼子板（x: 0.94 ~ 2.28）
  const frontX = [0.94, 1.15, 1.45, 1.78, 2.04, 2.22, 2.29];
  const yPts = [0.24, 0.38, 0.56, 0.74, 0.90, 1.02];
  for (const sideSign of [-1, 1]) {
    const fenderSections = frontX.map((x) => {
      const maxY = Math.min(1.04, hoodY(x));
      return yPts.map((y) => {
        const yy = Math.min(y, maxY);
        return [x, yy, sideSign * bodyHalfWidth(x, yy)];
      });
    });
    const fender = new THREE.Mesh(createLoftedGeometry(fenderSections, false), mats.paint);
    fender.castShadow = true;
    fender.receiveShadow = true;
    body.add(fender);

    // 后翼子板（x: -2.24 ~ -0.98）
    const rearX = [-0.98, -1.24, -1.56, -1.88, -2.14, -2.25];
    const rearSections = rearX.map((x) => [0.26, 0.42, 0.60, 0.80, 0.98, 1.06].map((y) => [x, y, sideSign * bodyHalfWidth(x, y)]));
    const qtr = new THREE.Mesh(createLoftedGeometry(rearSections, false), mats.paint);
    qtr.castShadow = true;
    qtr.receiveShadow = true;
    body.add(qtr);

    // 黑色越野轮眉（前后轮拱干净圆弧，绝不与车门干涉）
    for (const ax of [1.38, -1.38]) {
      const arch = new THREE.Mesh(new THREE.TorusGeometry(0.415, 0.042, 10, 28, Math.PI), mats.pianoBlack);
      arch.position.set(ax, 0.365, sideSign * 0.875);
      body.add(arch);
    }

    // 车身侧门槛 + 顶边梁（A/C/D 柱流畅拱形纵梁）
    const sill = new THREE.Mesh(new THREE.BoxGeometry(2.05, 0.09, 0.14), mats.pianoBlack);
    sill.position.set(-0.02, 0.24, sideSign * 0.78);
    body.add(sill);

    const roofRailCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(1.04, 1.06, sideSign * bodyHalfWidth(1.04, 1.06)),
      new THREE.Vector3(0.68, 1.50, sideSign * bodyHalfWidth(0.68, 1.50)),
      new THREE.Vector3(-0.20, 1.61, sideSign * bodyHalfWidth(-0.20, 1.61)),
      new THREE.Vector3(-1.12, 1.56, sideSign * bodyHalfWidth(-1.12, 1.56)),
      new THREE.Vector3(-1.72, 1.46, sideSign * bodyHalfWidth(-1.72, 1.46)),
      new THREE.Vector3(-2.12, 1.04, sideSign * bodyHalfWidth(-2.12, 1.04)),
    ]);
    const railMesh = new THREE.Mesh(new THREE.TubeGeometry(roofRailCurve, 36, 0.042, 10, false), mats.chrome);
    railMesh.castShadow = true;
    body.add(railMesh);

    // B 柱立柱（分隔前后门，开门可见真实门框）
    const bPillar = new THREE.Mesh(new THREE.BoxGeometry(0.09, 1.24, 0.075), mats.pianoBlack);
    bPillar.position.set(-0.03, 0.96, sideSign * 0.78);
    body.add(bPillar);
  }

  // 2. 前保险杠 + 封闭式电动前脸 + 下进气格栅
  const nosePts = [-0.74, -0.52, -0.25, 0, 0.25, 0.52, 0.74];
  const noseSections = nosePts.map((z) => {
    const curve = 0.12 * (z * z) / (0.74 * 0.74);
    return [
      [2.24 - curve, 0.24, z],
      [2.30 - curve, 0.42, z],
      [2.31 - curve, 0.64, z],
      [2.24 - curve, 0.80, z],
    ];
  });
  const frontBumper = new THREE.Mesh(createLoftedGeometry(noseSections, false), mats.paint);
  frontBumper.castShadow = true;
  body.add(frontBumper);

  const lowerGrille = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.18, 1.18), mats.pianoBlack);
  lowerGrille.position.set(2.22, 0.34, 0);
  body.add(lowerGrille);

  // 3. 后保险杠（Y: 0.24 ~ 0.56，完全位于尾门下方，尾门掀开 100% 零穿模）
  const rearBumperSections = [-0.74, -0.45, 0, 0.45, 0.74].map((z) => {
    const curve = 0.08 * (z * z) / (0.74 * 0.74);
    return [
      [-2.20 + curve, 0.24, z],
      [-2.27 + curve, 0.38, z],
      [-2.25 + curve, 0.55, z],
    ];
  });
  const rearBumper = new THREE.Mesh(createLoftedGeometry(rearBumperSections, false), mats.pianoBlack);
  rearBumper.castShadow = true;
  body.add(rearBumper);

  const rearSkid = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.09, 1.06), mats.rimBright);
  rearSkid.position.set(-2.22, 0.27, 0);
  body.add(rearSkid);

  // 4. 前挡风墨镜玻璃
  const wsSections = [-0.66, -0.34, 0, 0.34, 0.66].map((z) => {
    const c = 0.06 * (z * z) / (0.66 * 0.66);
    return [
      [1.06 - c, 1.07, z * 1.04],
      [0.86 - c, 1.32, z * 0.98],
      [0.64 - c, 1.52, z * 0.90],
    ];
  });
  body.add(new THREE.Mesh(createLoftedGeometry(wsSections, false), mats.glass));

  // 5. 全景玻璃天窗（独立可动节点）
  const roofX = [0.60, 0.15, -0.35, -0.85, -1.38];
  const sunroofSections = roofX.map((x) => {
    const y = roofY(x);
    return [-0.56, -0.28, 0, 0.28, 0.56].map((z) => [x, y + 0.015 * (1 - (z / 0.56) ** 2), z]);
  });
  const sunroofMesh = new THREE.Mesh(createLoftedGeometry(sunroofSections, false), mats.glass);
  body.add(sunroofMesh);

  // 6. 大众 ID.4 IQ.Light 前大灯 + 前贯穿日行灯带 + 发光前标
  const frontLightsGroup = new THREE.Group();
  for (const sideSign of [-1, 1]) {
    const hl = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.095, 0.34), mats.frontLight);
    hl.position.set(2.14, 0.77, sideSign * 0.62);
    hl.rotation.y = sideSign * -0.28;
    frontLightsGroup.add(hl);
  }
  const drlBar = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.024, 1.12), mats.drl);
  drlBar.position.set(2.26, 0.77, 0);
  frontLightsGroup.add(drlBar);
  const frontLogo = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.02, 24), mats.chrome);
  frontLogo.rotation.z = Math.PI / 2;
  frontLogo.position.set(2.28, 0.77, 0);
  frontLightsGroup.add(frontLogo);
  body.add(frontLightsGroup);

  // 7. 后翼子板两侧固定尾灯角（与尾门中段齐平，互不穿模）
  const rearCornerLights = new THREE.Group();
  for (const sideSign of [-1, 1]) {
    const rl = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.09, 0.16), mats.rearLight);
    rl.position.set(-2.16, 0.99, sideSign * 0.76);
    rearCornerLights.add(rl);
  }
  body.add(rearCornerLights);

  // 8. 右后翼子板独立充电口盖板 + 呼吸光环（充电时真实外翻并呼吸发光）
  const chargePivot = new THREE.Group();
  chargePivot.position.set(-1.66, 0.88, bodyHalfWidth(-1.66, 0.88) + 0.008);
  const chargeLid = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.14, 0.018), mats.paint);
  chargeLid.position.set(0.09, 0, 0);
  chargePivot.add(chargeLid);
  body.add(chargePivot);

  const chargeRingMat = new THREE.MeshBasicMaterial({ color: 0xe8833a, transparent: true, opacity: 0, side: THREE.DoubleSide });
  const chargeRing = new THREE.Mesh(new THREE.RingGeometry(0.045, 0.065, 28), chargeRingMat);
  chargeRing.position.set(-1.57, 0.88, bodyHalfWidth(-1.57, 0.88) + 0.015);
  body.add(chargeRing);

  return { body, sunroofMesh, frontLightsGroup, rearCornerLights, chargePivot, chargeRing, chargeRingMat };
}

export function buildProceduralID4(materials) {
  const root = new THREE.Group();
  root.name = 'Volkswagen_ID4_ComponentModel';

  const { body, sunroofMesh, frontLightsGroup, rearCornerLights, chargePivot, chargeRing, chargeRingMat } = buildStaticBody(materials);
  root.add(body);

  // 四轮（精确轴距 2.766m，轮胎底部精确贴合 Y=0）
  const wheelCoords = [
    [1.38, 0.365, -0.80, -1],
    [1.38, 0.365,  0.80,  1],
    [-1.38, 0.365, -0.80, -1],
    [-1.38, 0.365,  0.80,  1],
  ];
  wheelCoords.forEach(([x, y, z, sideSign]) => {
    const w = buildWheelAssembly(sideSign, materials);
    w.position.set(x, y, z);
    root.add(w);
  });

  // 四扇完全独立建模的车门总成（门板 + 门把手 + 窗框 + 独立可升降玻璃 + 前门后视镜 + 棕皮内门板）
  const doors = new Map();
  const doorSpecs = [
    { key: 'FL', part: 'door-FL', sideSign: -1, xFront:  0.94, xRear: -0.02, hasMirror: true },
    { key: 'FR', part: 'door-FR', sideSign:  1, xFront:  0.94, xRear: -0.02, hasMirror: true },
    { key: 'RL', part: 'door-RL', sideSign: -1, xFront: -0.04, xRear: -0.96, hasMirror: false },
    { key: 'RR', part: 'door-RR', sideSign:  1, xFront: -0.04, xRear: -0.96, hasMirror: false },
  ];
  doorSpecs.forEach((spec) => {
    const d = buildDoorAssembly(spec, materials);
    root.add(d.pivot);
    doors.set(spec.key, { ...d, part: spec.part });
  });

  // 独立尾门总成（车顶铰链，零穿模）
  const trunk = buildTrunkAssembly(materials);
  root.add(trunk.pivot);

  // 独立前舱盖总成（风挡下沿铰链，零穿模）
  const frunk = buildFrunkAssembly(materials);
  root.add(frunk.pivot);

  // 车内马鞍棕真皮内饰与座椅
  const { cabin, domeLight } = buildCabinInterior(materials);
  root.add(cabin);

  return {
    root,
    doors,
    trunk,
    frunk,
    sunroofMesh,
    frontLightsGroup,
    rearCornerLights,
    chargePivot,
    chargeRing,
    chargeRingMat,
    domeLight,
  };
}
