// car3d.js — 真实大众 ID.4 高精度 GLB 写实渲染 + 精确平面裁剪零部件总成引擎
// 保留原厂真实 ID.4 曲面外形（42.5万面），通过精确三角形平面裁剪（Sutherland-Hodgman）实现：
// 1) 四门原厂无缝门板 + 门把手/后视镜/窗框/侧窗玻璃一体同步外摆（零悬空、零锯齿）
// 2) 后备箱尾门沿精确裁切线车顶铰链上掀（零锯齿、零穿模、零漂浮碎片）
// 3) 真实几何体直接射线拾取（点哪扇门开哪扇门，永不反向）
import * as THREE from '/vendor/three/build/three.module.js';
import { GLTFLoader } from '/vendor/three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from '/vendor/meshopt_decoder.module.js';

(() => {
  const canvas = document.getElementById('car3dCanvas');
  const frame = canvas && canvas.parentElement;
  const status = document.getElementById('carModelStatus');
  const fallbackEl = document.getElementById('carFallbackStage');
  const resetCamBtn = document.getElementById('carCameraReset');
  const chargeBadge = document.getElementById('carChargeBadge');
  const chargeBadgeText = document.getElementById('carChargeBadgeText');
  if (!canvas || !frame) return;

  let degraded = false;
  let pageActive = true;
  let rafId = null;

  function activateFallback(reason) {
    if (degraded) return;
    degraded = true;
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    canvas.hidden = true;
    if (fallbackEl) fallbackEl.hidden = false;
    if (status) status.textContent = reason || '静态车图模式 · 点击热区控制车辆';
    syncFallbackHotspots();
  }

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: 'high-performance',
    });
  } catch {
    activateFallback('WebGL 未启用 · 已降级静态车图交互');
    return;
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.96;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(26, 1, 0.08, 80);

  // 定制荒漠夕阳地平线 PBR 反射穹顶（参考图质感：冷暮天光 + 夕阳暖金地平线 + 暖橙沙地反射）
  function createDesertEnvTexture() {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 256;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 0, 256);
    g.addColorStop(0.0, '#2a3a4e');
    g.addColorStop(0.28, '#5f7791');
    g.addColorStop(0.45, '#b8c4cf');
    g.addColorStop(0.50, '#ffd8a8');
    g.addColorStop(0.56, '#c86f32');
    g.addColorStop(0.75, '#6b3616');
    g.addColorStop(1.0, '#1f0f06');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 512, 256);
    const sun = ctx.createRadialGradient(360, 118, 6, 360, 118, 76);
    sun.addColorStop(0, 'rgba(255, 244, 224, 0.95)');
    sun.addColorStop(0.4, 'rgba(255, 200, 130, 0.45)');
    sun.addColorStop(1, 'rgba(255, 180, 100, 0)');
    ctx.fillStyle = sun;
    ctx.fillRect(0, 0, 512, 256);
    const tex = new THREE.CanvasTexture(c);
    tex.mapping = THREE.EquirectangularReflectionMapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    const pmrem = new THREE.PMREMGenerator(renderer);
    const env = pmrem.fromEquirectangular(tex).texture;
    tex.dispose();
    pmrem.dispose();
    return env;
  }
  scene.environment = createDesertEnvTexture();

  // 电影级低角度夕阳布光 + 真实柔和阴影
  scene.add(new THREE.HemisphereLight(0x9ab2cc, 0x8a481e, 0.72));

  const keyLight = new THREE.DirectionalLight(0xffe0bc, 2.25);
  keyLight.position.set(6.5, 4.6, 5.2);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(1024, 1024);
  keyLight.shadow.camera.near = 1;
  keyLight.shadow.camera.far = 22;
  keyLight.shadow.camera.left = -4.2;
  keyLight.shadow.camera.right = 4.2;
  keyLight.shadow.camera.top = 3.2;
  keyLight.shadow.camera.bottom = -3.2;
  keyLight.shadow.bias = -0.0005;
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0xffbe80, 1.45);
  rimLight.position.set(-5.2, 3.2, -5.0);
  scene.add(rimLight);

  const fillLight = new THREE.DirectionalLight(0xaec4dc, 0.55);
  fillLight.position.set(-3.5, 4.5, 4.0);
  scene.add(fillLight);

  function createContactShadow() {
    const group = new THREE.Group();
    const shadowCatcher = new THREE.Mesh(
      new THREE.PlaneGeometry(14, 14),
      new THREE.ShadowMaterial({ color: 0x220e04, opacity: 0.44 }),
    );
    shadowCatcher.rotation.x = -Math.PI / 2;
    shadowCatcher.position.y = 0.002;
    shadowCatcher.receiveShadow = true;
    group.add(shadowCatcher);

    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(128, 128, 18, 128, 128, 122);
    g.addColorStop(0, 'rgba(18, 8, 2, 0.88)');
    g.addColorStop(0.5, 'rgba(34, 14, 4, 0.42)');
    g.addColorStop(1, 'rgba(34, 14, 4, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    const tex = new THREE.CanvasTexture(c);
    const aoPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(5.6, 2.95),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }),
    );
    aoPlane.rotation.x = -Math.PI / 2;
    aoPlane.position.y = 0.006;
    group.add(aoPlane);
    return group;
  }

  function createLightSpot(colorHex, w, h) {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(128, 128, 8, 128, 128, 124);
    g.addColorStop(0, colorHex);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    const tex = new THREE.CanvasTexture(c);
    const mat = new THREE.MeshBasicMaterial({
      map: tex, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = 0.012;
    return { mesh, mat };
  }

  const frontSpot = createLightSpot('rgba(235, 245, 255, 0.55)', 3.6, 2.2);
  frontSpot.mesh.position.set(3.2, 0.012, 0);
  const rearSpot = createLightSpot('rgba(229, 72, 77, 0.42)', 2.4, 1.8);
  rearSpot.mesh.position.set(-2.9, 0.012, 0);

  const chargeRingMat = new THREE.MeshBasicMaterial({
    color: 0xe8833a, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false,
  });
  const chargeRing = new THREE.Mesh(new THREE.RingGeometry(0.055, 0.085, 32), chargeRingMat);
  chargeRing.position.set(-1.55, 0.92, 0.92);

  // 状态与总成集合
  const vehicleLightMaterials = { front: new Set(), rear: new Set(), drl: new Set(), interior: new Set() };
  const doorActuators = new Map();
  const windowActuators = new Map();
  const interactiveMeshes = [];
  let sunroofActuator = null;
  let frunkActuator = null;
  let trunkActuator = null;
  let cabinDomeLight = null;

  function addWindowActuator(windowMeshes) {
    windowMeshes.forEach(({ key, mesh, material }) => {
      if (!windowActuators.has(key)) windowActuators.set(key, { meshes: [], progress: 0, target: 0 });
      windowActuators.get(key).meshes.push({
        mesh,
        baseY: mesh.position.y,
        material,
        closedOpacity: material.opacity ?? 0.78,
      });
    });
  }

  let vehicleState = {
    frontLights: false,
    rearLights: false,
    drl: false,
    interiorLight: false,
    doors: {},
    windows: {},
    sunroof: 0,
    frunk: false,
    trunk: false,
    charging: false,
    soc: 72,
    turnSignal: null,
  };

  function applyVehicleLights() {
    vehicleLightMaterials.front.forEach((m) => { m.emissiveIntensity = vehicleState.frontLights ? 2.6 : 0.02; });
    vehicleLightMaterials.rear.forEach((m) => { m.emissiveIntensity = vehicleState.rearLights ? 2.1 : 0.02; });
    vehicleLightMaterials.drl.forEach((m) => { m.emissiveIntensity = (vehicleState.drl || vehicleState.frontLights) ? 1.6 : 0.02; });
    vehicleLightMaterials.interior.forEach((m) => { m.emissiveIntensity = vehicleState.interiorLight ? 0.55 : 0.14; });
    if (cabinDomeLight) cabinDomeLight.intensity = vehicleState.interiorLight ? 3.4 : 1.85;
  }

  function applyVehicleActuatorTargets() {
    doorActuators.forEach((act, key) => { act.target = vehicleState.doors[key] ? 1 : 0; });
    windowActuators.forEach((act, key) => {
      const val = vehicleState.windows[key];
      const pct = val === true ? 100 : Math.max(0, Math.min(100, Number(val) || 0));
      act.target = pct / 100;
    });
    if (sunroofActuator) {
      const sv = vehicleState.sunroof;
      sunroofActuator.target = (sv === true ? 100 : Number(sv) || 0) > 0 ? 1 : 0;
    }
    if (frunkActuator) frunkActuator.target = vehicleState.frunk ? 1 : 0;
    if (trunkActuator) trunkActuator.target = vehicleState.trunk ? 1 : 0;
    if (chargeBadge) {
      chargeBadge.hidden = !vehicleState.charging;
      if (vehicleState.charging && chargeBadgeText) chargeBadgeText.textContent = `充电中 · ${vehicleState.soc}%`;
    }
    syncFallbackHotspots();
  }

  function syncFallbackHotspots() {
    if (!fallbackEl) return;
    const setOn = (part, on) => {
      const el = fallbackEl.querySelector(`[data-part="${part}"]`);
      if (el) el.classList.toggle('is-on', !!on);
    };
    setOn('frontLight', vehicleState.frontLights);
    setOn('rearLight', vehicleState.rearLights);
    setOn('door-FL', vehicleState.doors && vehicleState.doors.FL);
    setOn('window-FL', vehicleState.windows && Number(vehicleState.windows.FL) > 0);
    setOn('frunk', vehicleState.frunk);
    setOn('trunk', vehicleState.trunk);
    setOn('charge', vehicleState.charging);
  }

  function setVehicleState(state) {
    if (!state) return;
    vehicleState = {
      frontLights: Boolean(state.frontLights),
      rearLights: Boolean(state.rearLights),
      drl: Boolean(state.drl),
      interiorLight: Boolean(state.interiorLight),
      doors: state.doors || {},
      windows: state.windows || {},
      sunroof: state.sunroof || 0,
      frunk: Boolean(state.frunk),
      trunk: Boolean(state.trunk),
      charging: Boolean(state.ev && state.ev.battery && state.ev.battery.charging),
      soc: Math.round(Number((state.ev && state.ev.battery && state.ev.battery.soc) ?? state.batteryPct ?? 72)),
      turnSignal: state.turnSignal || null,
    };
    applyVehicleLights();
    applyVehicleActuatorTargets();
  }
  window.cockpitSetCar3dState = setVehicleState;
  if (window.cockpitVehicleState) setVehicleState(window.cockpitVehicleState);

  // ---------- 精确三角形平面裁剪（Sutherland-Hodgman，消除所有跨接缝三角形锯齿！） ----------
  function lerpVtx(a, b, t) {
    const nx = a.nx + (b.nx - a.nx) * t;
    const ny = a.ny + (b.ny - a.ny) * t;
    const nz = a.nz + (b.nz - a.nz) * t;
    const len = Math.hypot(nx, ny, nz) || 1;
    return {
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      z: a.z + (b.z - a.z) * t,
      nx: nx / len, ny: ny / len, nz: nz / len,
      u: a.u + (b.u - a.u) * t,
      v: a.v + (b.v - a.v) * t,
    };
  }

  function splitPolyByPlane(poly, axis, val, keepGreater) {
    const inside = [];
    const outside = [];
    const evalDist = (p) => (keepGreater ? p[axis] - val : val - p[axis]);
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      const da = evalDist(a);
      const db = evalDist(b);
      const aIn = da >= 0;
      const bIn = db >= 0;
      if (aIn) inside.push(a); else outside.push(a);
      if (aIn !== bIn) {
        const t = da / (da - db);
        const mid = lerpVtx(a, b, t);
        inside.push(mid);
        outside.push(mid);
      }
    }
    return [inside, outside];
  }

  function fanTriangulate(poly, outArr) {
    for (let i = 1; i + 1 < poly.length; i++) {
      outArr.push(poly[0], poly[i], poly[i + 1]);
    }
  }

  function buildGeoFromVerts(verts) {
    const pos = new Float32Array(verts.length * 3);
    const norm = new Float32Array(verts.length * 3);
    const uv = new Float32Array(verts.length * 2);
    for (let i = 0; i < verts.length; i++) {
      const v = verts[i];
      pos[i * 3] = v.x; pos[i * 3 + 1] = v.y; pos[i * 3 + 2] = v.z;
      norm[i * 3] = v.nx; norm[i * 3 + 1] = v.ny; norm[i * 3 + 2] = v.nz;
      uv[i * 2] = v.u; uv[i * 2 + 1] = v.v;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }

  // 对单个 Mesh 用精确 AABB 6 平面裁出目标部件（切边笔直光滑、零锯齿）
  function clipMeshExactByBoxes(mesh, normalizedModel, regions) {
    normalizedModel.updateMatrixWorld(true);
    mesh.updateWorldMatrix(true, false);
    const toModel = new THREE.Matrix4().copy(normalizedModel.matrixWorld).invert().multiply(mesh.matrixWorld);
    const invToModel = toModel.clone().invert();
    const normalMat = new THREE.Matrix3().getNormalMatrix(toModel);
    const invNormMat = new THREE.Matrix3().getNormalMatrix(invToModel);

    const src = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry;
    const pAttr = src.attributes.position;
    const nAttr = src.attributes.normal;
    const uAttr = src.attributes.uv;
    if (!pAttr || pAttr.count < 3) return new Map();

    const buckets = new Map(regions.map((r) => [r.key, []]));
    let remPolys = [];
    const vp = new THREE.Vector3();
    const vn = new THREE.Vector3();

    // 先把三角形转换到 normalizedModel 空间，快速判断哪些接触任意 region
    let anyTouched = false;
    for (let i = 0; i < pAttr.count; i += 3) {
      const tri = [];
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (let k = 0; k < 3; k++) {
        const idx = i + k;
        vp.fromBufferAttribute(pAttr, idx).applyMatrix4(toModel);
        if (nAttr) vn.fromBufferAttribute(nAttr, idx).applyMatrix3(normalMat).normalize();
        else vn.set(0, 1, 0);
        const u = uAttr ? uAttr.getX(idx) : 0;
        const v = uAttr ? uAttr.getY(idx) : 0;
        if (vp.x < minX) minX = vp.x; if (vp.x > maxX) maxX = vp.x;
        if (vp.y < minY) minY = vp.y; if (vp.y > maxY) maxY = vp.y;
        if (vp.z < minZ) minZ = vp.z; if (vp.z > maxZ) maxZ = vp.z;
        tri.push({ x: vp.x, y: vp.y, z: vp.z, nx: vn.x, ny: vn.y, nz: vn.z, u, v });
      }

      let curPolys = [tri];
      for (const r of regions) {
        if (maxX < r.x[0] || minX > r.x[1] || maxY < r.y[0] || minY > r.y[1] || maxZ < r.z[0] || minZ > r.z[1]) continue;
        const nextRem = [];
        const planes = [
          ['x', r.x[0], true], ['x', r.x[1], false],
          ['y', r.y[0], true], ['y', r.y[1], false],
          ['z', r.z[0], true], ['z', r.z[1], false],
        ];
        for (const poly of curPolys) {
          let insidePoly = poly;
          for (const [ax, val, gt] of planes) {
            if (insidePoly.length < 3) break;
            const [ins, out] = splitPolyByPlane(insidePoly, ax, val, gt);
            if (out.length >= 3) nextRem.push(out);
            insidePoly = ins;
          }
          if (insidePoly.length >= 3) {
            fanTriangulate(insidePoly, buckets.get(r.key));
            anyTouched = true;
          }
        }
        curPolys = nextRem;
        if (!curPolys.length) break;
      }
      for (const p of curPolys) remPolys.push(p);
    }

    if (!anyTouched) return new Map();

    // 将剩余几何体还原回原 mesh 局部空间
    const remVerts = [];
    for (const p of remPolys) fanTriangulate(p, remVerts);
    if (remVerts.length > 0) {
      const backVerts = remVerts.map((v) => {
        vp.set(v.x, v.y, v.z).applyMatrix4(invToModel);
        vn.set(v.nx, v.ny, v.nz).applyMatrix3(invNormMat).normalize();
        return { x: vp.x, y: vp.y, z: vp.z, nx: vn.x, ny: vn.y, nz: vn.z, u: v.u, v: v.v };
      });
      mesh.geometry = buildGeoFromVerts(backVerts);
    } else {
      mesh.visible = false;
    }

    const out = new Map();
    buckets.forEach((verts, key) => {
      if (verts.length >= 3) out.set(key, buildGeoFromVerts(verts));
    });
    return out;
  }

  function cloneDoubleSide(mat) {
    if (Array.isArray(mat)) return mat.map((m) => { const c = m.clone(); c.side = THREE.DoubleSide; return c; });
    const c = mat.clone(); c.side = THREE.DoubleSide; return c;
  }

  function tagInteractive(obj, partKey) {
    obj.traverse((child) => {
      if (child.isMesh) {
        child.userData.part = partKey;
        interactiveMeshes.push(child);
      }
    });
  }

  // 把完整原生门板整体挂入枢轴（原厂平滑门缝零改动）
  function attachWholeMeshToPivot(normalizedModel, mesh, pivot, hinge) {
    normalizedModel.updateMatrixWorld(true);
    mesh.updateWorldMatrix(true, false);
    const worldMat = mesh.matrixWorld.clone();
    const invPivot = new THREE.Matrix4().copy(normalizedModel.matrixWorld)
      .multiply(new THREE.Matrix4().makeTranslation(hinge.x, hinge.y, hinge.z)).invert();
    const relMat = invPivot.multiply(worldMat);
    if (mesh.parent) mesh.parent.remove(mesh);
    mesh.matrixAutoUpdate = true;
    relMat.decompose(mesh.position, mesh.quaternion, mesh.scale);
    mesh.material = cloneDoubleSide(mesh.material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    pivot.add(mesh);
  }

  // 车内马鞍棕真皮座椅、方向盘、悬浮中控屏与后备箱内衬
  function buildVisibleCabinInterior(normalizedModel) {
    const cabin = new THREE.Group();
    const leatherLight = new THREE.MeshStandardMaterial({ color: 0x8c5332, roughness: 0.62, metalness: 0.05 });
    const leatherBolster = new THREE.MeshStandardMaterial({ color: 0x4e2d1a, roughness: 0.68, metalness: 0.05 });
    const dashMat = new THREE.MeshStandardMaterial({ color: 0x2c2019, roughness: 0.58, metalness: 0.10 });
    const metalTrim = new THREE.MeshStandardMaterial({ color: 0xc8c2b8, roughness: 0.28, metalness: 0.85 });
    const screenMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, emissive: 0xe8833a, emissiveIntensity: 0.55, roughness: 0.2 });

    function makeSeat(xPos, zPos, isRear = false) {
      const seat = new THREE.Group();
      seat.position.set(xPos, 23, zPos);
      const cushion = new THREE.Mesh(new THREE.BoxGeometry(isRear ? 18 : 16.5, 4.2, isRear ? 15 : 16.5), leatherLight);
      cushion.position.set(0, 2.2, 0);
      seat.add(cushion);
      for (const sx of [-1, 1]) {
        const sideB = new THREE.Mesh(new THREE.BoxGeometry(2.2, 5.2, isRear ? 14 : 15.5), leatherBolster);
        sideB.position.set(sx * (isRear ? 8.6 : 7.8), 2.8, 0);
        seat.add(sideB);
      }
      const backGroup = new THREE.Group();
      backGroup.position.set(0, 4.2, -6.5);
      backGroup.rotation.x = -0.22;
      seat.add(backGroup);
      const backrest = new THREE.Mesh(new THREE.BoxGeometry(isRear ? 17.5 : 15.5, isRear ? 19 : 21, 3.8), leatherLight);
      backrest.position.set(0, 10, 0);
      backGroup.add(backrest);
      const headrest = new THREE.Mesh(new THREE.BoxGeometry(9.2, 6.2, 3.6), leatherLight);
      headrest.position.set(0, 25.0, 0.4);
      backGroup.add(headrest);
      return seat;
    }

    cabin.add(makeSeat(60, -90, false), makeSeat(30, -90, false), makeSeat(60, -126, true), makeSeat(30, -126, true));

    const dash = new THREE.Mesh(new THREE.BoxGeometry(56, 9, 14), dashMat);
    dash.position.set(45, 38, -64);
    cabin.add(dash);
    const consoleBox = new THREE.Mesh(new THREE.BoxGeometry(10.5, 11, 34), dashMat);
    consoleBox.position.set(45, 29, -86);
    cabin.add(consoleBox);
    const hmiScreen = new THREE.Mesh(new THREE.BoxGeometry(12.5, 7.6, 0.9), screenMat);
    hmiScreen.position.set(45, 45.2, -68);
    hmiScreen.rotation.x = -0.18;
    cabin.add(hmiScreen);

    const wheelGroup = new THREE.Group();
    wheelGroup.position.set(60, 42.5, -72);
    wheelGroup.rotation.x = 0.36;
    wheelGroup.add(new THREE.Mesh(new THREE.TorusGeometry(6.2, 0.85, 12, 28), leatherBolster));
    wheelGroup.add(new THREE.Mesh(new THREE.BoxGeometry(11.6, 1.1, 0.9), metalTrim));
    cabin.add(wheelGroup);

    const trunkFloor = new THREE.Mesh(new THREE.BoxGeometry(54, 2.4, 38), dashMat);
    trunkFloor.position.set(45, 25, -158);
    cabin.add(trunkFloor);
    const parcelShelf = new THREE.Mesh(new THREE.BoxGeometry(50, 1.2, 24), leatherBolster);
    parcelShelf.position.set(45, 41, -154);
    cabin.add(parcelShelf);

    cabinDomeLight = new THREE.PointLight(0xffe9cc, 1.85, 4.8, 1.35);
    cabinDomeLight.position.set(45, 56, -98);
    cabin.add(cabinDomeLight);

    normalizedModel.add(cabin);
  }

  // 在真实 ID.4 GLB 上执行精确平面裁切装配（原厂曲面 + 门把手/后视镜随门 + 零锯齿尾门）
  function buildRealID4Assemblies(gltfScene, normalizedModel) {
    const doorDefs = [
      { key: 'FL', part: 'door-FL', side: 'left',  wholeNode: 'Object_112', hinge: new THREE.Vector3(82, 34, -57),  trimRegion: { key: 'FL', x: [73, 92], y: [35, 64], z: [-104, -57] }, winRegion: { key: 'FL', x: [68, 86], y: [46, 65], z: [-104, -58] } },
      { key: 'FR', part: 'door-FR', side: 'right', wholeNode: null,         hinge: new THREE.Vector3(8,  34, -57),  trimRegion: { key: 'FR', x: [-2, 17], y: [35, 64], z: [-104, -57] }, winRegion: { key: 'FR', x: [4,  22], y: [46, 65], z: [-104, -58] } },
      { key: 'RL', part: 'door-RL', side: 'left',  wholeNode: 'Object_108', hinge: new THREE.Vector3(82, 35, -105), trimRegion: { key: 'RL', x: [73, 86], y: [35, 64], z: [-147, -106] }, winRegion: { key: 'RL', x: [68, 86], y: [46, 65], z: [-148, -105] } },
      { key: 'RR', part: 'door-RR', side: 'right', wholeNode: 'Object_114', hinge: new THREE.Vector3(8,  35, -105), trimRegion: { key: 'RR', x: [4,  17], y: [35, 64], z: [-147, -106] }, winRegion: { key: 'RR', x: [4,  22], y: [46, 65], z: [-148, -105] } },
    ];

    const movedWholeNodes = new Set();

    doorDefs.forEach((d) => {
      const pivot = new THREE.Group();
      pivot.name = `DoorAssembly_${d.key}`;
      pivot.position.copy(d.hinge);
      normalizedModel.add(pivot);

      if (d.wholeNode) {
        const mesh = gltfScene.getObjectByName(d.wholeNode);
        if (mesh && mesh.isMesh) {
          attachWholeMeshToPivot(normalizedModel, mesh, pivot, d.hinge);
          movedWholeNodes.add(d.wholeNode);
        }
      } else {
        // FR 右前门从 Object_111 中用精确平面裁剪切出，边缘笔直无锯齿
        const frSource = gltfScene.getObjectByName('Object_111');
        if (frSource && frSource.isMesh) {
          const parts = clipMeshExactByBoxes(frSource, normalizedModel, [{ key: 'FR', x: [4, 16], y: [17, 50], z: [-104.5, -57] }]);
          const geo = parts.get('FR');
          if (geo) {
            const m = new THREE.Mesh(geo, cloneDoubleSide(frSource.material));
            m.position.copy(d.hinge).negate();
            m.castShadow = true; m.receiveShadow = true;
            pivot.add(m);
          }
        }
      }

      // 棕皮内门板衬垫（收在门腔内侧，绝不穿模）
      const doorLen = 33;
      const innerCard = new THREE.Mesh(
        new THREE.BoxGeometry(1.1, 15, doorLen),
        new THREE.MeshStandardMaterial({ color: 0x5c3620, roughness: 0.65, metalness: 0.05 }),
      );
      innerCard.position.set(d.side === 'left' ? -4.4 : 4.4, -3.5, -(doorLen / 2 + 5.5));
      pivot.add(innerCard);

      doorActuators.set(d.key, {
        part: d.part,
        pivot,
        hinge: d.hinge,
        outwardSign: d.side === 'left' ? -1 : 1,
        progress: 0,
        velocity: 0,
        target: 0,
      });
    });

    // 后备箱尾门总成（车顶最高点铰链 Y=63.8, Z=-172.5；精确平面裁切 X[22..68], Y[30..64.5], Z[-194..-173]，避开下方后杠与两侧尾灯角，零锯齿、零漂浮碎片、零穿模！）
    const trunkHinge = new THREE.Vector3(45, 63.8, -172.5);
    const trunkPivot = new THREE.Group();
    trunkPivot.name = 'TrunkAssembly';
    trunkPivot.position.copy(trunkHinge);
    normalizedModel.add(trunkPivot);
    trunkActuator = { pivot: trunkPivot, hinge: trunkHinge, axis: 'x', maxAngle: 1.02, progress: 0, velocity: 0, target: 0 };

    // 前舱盖总成（风挡下沿铰链 Y=47.5, Z=-52；使用独立前盖 Object_116 或精确平面裁切）
    const frunkHinge = new THREE.Vector3(45, 47.5, -52);
    const frunkPivot = new THREE.Group();
    frunkPivot.name = 'FrunkAssembly';
    frunkPivot.position.copy(frunkHinge);
    normalizedModel.add(frunkPivot);
    frunkActuator = { pivot: frunkPivot, hinge: frunkHinge, axis: 'x', maxAngle: -0.58, progress: 0, velocity: 0, target: 0 };

    const trunkBox = { key: 'TRUNK', x: [22, 68], y: [30, 64.5], z: [-194, -173] };
    const frunkBox = { key: 'FRUNK', x: [18, 72], y: [37, 49], z: [-51, -5] };

    function createPlateMaterial(text) {
      const canvas = document.createElement('canvas');
      canvas.width = 512;
      canvas.height = 176;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#eef0ed';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.strokeStyle = '#75828a';
      ctx.lineWidth = 5;
      ctx.strokeRect(4, 4, canvas.width - 8, canvas.height - 8);
      ctx.fillStyle = '#263743';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '76px "STXingkai", "华文行楷", "KaiTi", "楷体", serif';
      ctx.fillText(text, canvas.width / 2, canvas.height / 2, canvas.width - 40);

      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      return new THREE.MeshStandardMaterial({
        map: texture,
        roughness: 0.72,
        metalness: 0.08,
        side: THREE.DoubleSide,
      });
    }

    function addLicensePlateLabels() {
      const plateMesh = gltfScene.getObjectByName('Object_179');
      if (!plateMesh || !plateMesh.isMesh) return;
      const plateParts = clipMeshExactByBoxes(plateMesh, normalizedModel, [
        { key: 'REAR_PLATE', x: [37.5, 52.5], y: [24, 31], z: [-192, -190] },
        { key: 'FRONT_PLATE', x: [37.5, 52.5], y: [18, 25], z: [-0.1, 0.1] },
      ]);
      plateParts.forEach((geometry, key) => {
        const plate = new THREE.Mesh(
          geometry,
          createPlateMaterial(key === 'REAR_PLATE' ? 'Tang' : '智舱新风队'),
        );
        plate.castShadow = false;
        plate.receiveShadow = true;
        normalizedModel.add(plate);
      });
      movedWholeNodes.add(plateMesh.name);
    }
    addLicensePlateLabels();

    // 精确裁切归位：门把手/后视镜/窗框饰条归入四门，后挡风与尾门中段归入尾门
    const handleAndTrimBoxes = doorDefs.map((d) => d.trimRegion);
    const mirrorMesh = gltfScene.getObjectByName('Object_141');
    if (mirrorMesh && mirrorMesh.isMesh) {
      const mParts = clipMeshExactByBoxes(mirrorMesh, normalizedModel, [
        { key: 'FL', x: [70, 92], y: [44, 56], z: [-76, -66] },
        { key: 'FR', x: [-2, 20], y: [44, 56], z: [-76, -66] },
      ]);
      mParts.forEach((geo, key) => {
        const act = doorActuators.get(key);
        if (!act) return;
        const m = new THREE.Mesh(geo, cloneDoubleSide(mirrorMesh.material));
        m.position.copy(act.hinge).negate();
        m.castShadow = true;
        act.pivot.add(m);
      });
    }

    // 侧窗玻璃 + 后挡风玻璃精确裁切归位
    ['Object_177', 'Object_178'].forEach((name) => {
      const mesh = gltfScene.getObjectByName(name);
      if (!mesh || !mesh.isMesh) return;
      const parts = clipMeshExactByBoxes(mesh, normalizedModel, [
        ...doorDefs.map((d) => d.winRegion),
        { key: 'TRUNK', x: [22, 68], y: [47, 64.5], z: [-192, -173] },
      ]);
      parts.forEach((geo, key) => {
        const mat = cloneDoubleSide(mesh.material);
        mat.transparent = true;
        mat.depthWrite = false;
        const pane = new THREE.Mesh(geo, mat);
        if (key === 'TRUNK') {
          pane.position.copy(trunkHinge).negate();
          trunkPivot.add(pane);
        } else {
          const act = doorActuators.get(key);
          if (act) {
            pane.position.copy(act.hinge).negate();
            act.pivot.add(pane);
            addWindowActuator([{ key, mesh: pane, material: mat }]);
          }
        }
      });
    });

    // 门把手（位于 BlackTrims / ChromeTrims / DarkChrome 的车门腰线区域）+ 尾门中段漆面/尾灯/尾标 + 前盖
    const trunkCandidateNames = new Set([
      'Object_119', 'Object_54', 'Object_55', 'Object_56', 'Object_57', 'Object_58', 'Object_59',
      'Object_82', 'Object_83', 'Object_142', 'Object_143', 'Object_144',
      'Object_45', 'Object_46', 'Object_50', 'Object_52',
    ]);
    const handleCandidateNames = new Set([
      'Object_34', 'Object_35', 'Object_43', 'Object_47', 'Object_53',
      'Object_65', 'Object_66', 'Object_67', 'Object_68', 'Object_71',
      'Object_86', 'Object_88', 'Object_89', 'Object_94', 'Object_96', 'Object_98', 'Object_99', 'Object_100',
      'Object_110', 'Object_111', 'Object_120', 'Object_121',
    ]);

    const rearLightNames = new Set([
      'Object_54', 'Object_55', 'Object_56', 'Object_57', 'Object_58', 'Object_59',
      'Object_106', 'Object_107', 'Object_142', 'Object_143', 'Object_144',
    ]);
    const rearLightTrunkMeshes = [];

    const allMeshes = [];
    gltfScene.traverse((o) => { if (o.isMesh && !movedWholeNodes.has(o.name)) allMeshes.push(o); });

    allMeshes.forEach((mesh) => {
      const boxes = [];
      if (handleCandidateNames.has(mesh.name)) boxes.push(...handleAndTrimBoxes);
      if (trunkCandidateNames.has(mesh.name)) boxes.push(trunkBox);
      if (mesh.name === 'Object_110' || mesh.name === 'Object_116') boxes.push(frunkBox);
      if (!boxes.length) return;

      const parts = clipMeshExactByBoxes(mesh, normalizedModel, boxes);
      parts.forEach((geo, key) => {
        const subMat = cloneDoubleSide(mesh.material);
        if (vehicleLightMaterials.rear.has(mesh.material)) {
          if (Array.isArray(subMat)) subMat.forEach((m) => trackLight(m, 'rear'));
          else trackLight(subMat, 'rear');
        }
        const sub = new THREE.Mesh(geo, subMat);
        sub.castShadow = true;
        sub.receiveShadow = true;
        if (key === 'TRUNK') {
          sub.position.copy(trunkHinge).negate();
          trunkPivot.add(sub);
          if (rearLightNames.has(mesh.name)) rearLightTrunkMeshes.push(sub);
        } else if (key === 'FRUNK') {
          sub.position.copy(frunkHinge).negate();
          frunkPivot.add(sub);
        } else {
          const act = doorActuators.get(key);
          if (act) {
            sub.position.copy(act.hinge).negate();
            act.pivot.add(sub);
          }
        }
      });
    });

    const roofMeshes = ['Object_174', 'Object_175'].map((n) => gltfScene.getObjectByName(n)).filter((m) => m && m.isMesh);
    if (roofMeshes.length) {
      sunroofActuator = { meshes: roofMeshes.map((m) => ({ m, baseY: m.position.y, baseZ: m.position.z })), progress: 0, target: 0 };
    }

    // 注册真实几何体直接射线拾取（点屏幕上哪扇门就精准命中那扇门，100% 不反向！）
    doorActuators.forEach((act) => tagInteractive(act.pivot, act.part));
    tagInteractive(trunkPivot, 'trunk');
    tagInteractive(frunkPivot, 'frunk');
    ['Object_132', 'Object_133', 'Object_134', 'Object_135', 'Object_136', 'Object_137'].forEach((n) => {
      const m = gltfScene.getObjectByName(n); if (m) tagInteractive(m, 'frontLight');
    });
    rearLightNames.forEach((n) => {
      const m = gltfScene.getObjectByName(n); if (m) tagInteractive(m, 'rearLight');
    });
    rearLightTrunkMeshes.forEach((m) => {
      m.userData.part = 'rearLight';
    });

    buildVisibleCabinInterior(normalizedModel);
    applyVehicleActuatorTargets();
  }

  // 液态丝缎钛银金属漆 + 墨镜隐私玻璃 + 精车轮毂与暗红卡钳
  const silverPaint = new THREE.MeshPhysicalMaterial({
    color: 0xb4bac2,
    metalness: 0.84,
    roughness: 0.27,
    clearcoat: 0.72,
    clearcoatRoughness: 0.16,
    envMapIntensity: 1.25,
  });

  function trackLight(mat, group) { vehicleLightMaterials[group].add(mat); return mat; }

  function themedMaterial(source) {
    const name = (source.name || '').toLowerCase();
    if (name.includes('dusk_blue_metallic') || name.endsWith('_mirrors')) return silverPaint;
    if (name.includes('windows')) {
      return new THREE.MeshPhysicalMaterial({
        color: 0x07090c,
        metalness: 0.18,
        roughness: 0.04,
        clearcoat: 1.0,
        clearcoatRoughness: 0.03,
        envMapIntensity: 1.85,
        transparent: true,
        opacity: 0.78,
        depthWrite: false,
      });
    }
    if (name.includes('tires')) return new THREE.MeshStandardMaterial({ color: 0x111316, roughness: 0.82, metalness: 0.05 });
    if (name.includes('rims1')) return new THREE.MeshStandardMaterial({ color: 0x22262b, metalness: 0.86, roughness: 0.24, envMapIntensity: 1.15 });
    if (name.includes('rims2') || name.includes('silver skid') || name.includes('silverskid')) {
      return new THREE.MeshPhysicalMaterial({ color: 0xd4dae0, metalness: 0.94, roughness: 0.14, clearcoat: 0.6, envMapIntensity: 1.35 });
    }
    if (name.includes('calipers')) {
      return new THREE.MeshPhysicalMaterial({ color: 0xb82428, metalness: 0.35, roughness: 0.28, clearcoat: 0.8 });
    }
    if (name.includes('black') || name.includes('grille') || name.includes('under carrier')) {
      return new THREE.MeshPhysicalMaterial({ color: 0x0d0f12, metalness: 0.22, roughness: 0.22, clearcoat: 0.82, envMapIntensity: 1.1 });
    }
    if (name.includes('chrome')) return new THREE.MeshStandardMaterial({ color: 0xd0d5da, metalness: 0.95, roughness: 0.14, envMapIntensity: 1.35 });
    if (name.includes('headlights')) {
      return trackLight(new THREE.MeshPhysicalMaterial({
        color: 0xeef4ff, emissive: 0xffffff, emissiveIntensity: 0.02, metalness: 0.1, roughness: 0.15, transparent: true, opacity: 0.92,
      }), 'front');
    }
    if (name.includes('brakelights') || name.includes('darkred') || name.includes('redmain') || name.includes('red1')) {
      const m = new THREE.MeshStandardMaterial({ color: 0x8a1c22, emissive: 0xe5484d, emissiveIntensity: 0.02, roughness: 0.28 });
      return name.includes('brakelights') ? trackLight(m, 'rear') : m;
    }
    if (name.includes('drl')) {
      return trackLight(new THREE.MeshStandardMaterial({ color: 0xdce6f5, emissive: 0xeef5ff, emissiveIntensity: 0.02, roughness: 0.2 }), 'drl');
    }
    if (name.includes('interior')) {
      return trackLight(new THREE.MeshStandardMaterial({ color: 0x754529, emissive: 0x5c3018, emissiveIntensity: 0.18, roughness: 0.65 }), 'interior');
    }
    return source;
  }

  function addChargePortHitbox(root) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.48, 0.3), new THREE.MeshBasicMaterial({ visible: false }));
    m.position.set(-1.45, 0.92, 0.92);
    m.userData.part = 'charge';
    root.add(m);
    interactiveMeshes.push(m);
  }

  // 特写镜头预设（modelRoot 局部系：+X 车头，-X 车尾，-Z 左/主驾，+Z 右/副驾）
  const PART_CAMERA_PRESETS = {
    'door-FL':    { cam: [0.35, 1.2, -2.65], look: [0.1, 0.86, -0.2], enterCabin: true },
    'door-FR':    { cam: [0.35, 1.2,  2.65], look: [0.1, 0.86,  0.2] },
    'door-RL':    { cam: [-0.85, 1.2, -2.65], look: [-0.7, 0.86, -0.2] },
    'door-RR':    { cam: [-0.85, 1.2,  2.65], look: [-0.7, 0.86,  0.2] },
    'trunk':      { cam: [-4.0, 1.65, -1.35], look: [-1.6, 0.95, 0] },
    'frunk':      { cam: [3.6,  1.65, -1.35], look: [1.4,  0.85, 0] },
    'frontLight': { cam: [3.7,  1.05, -1.55], look: [1.8,  0.72, 0] },
    'rearLight':  { cam: [-3.6, 1.15, -1.5],  look: [-1.8, 0.85, 0] },
    'charge':     { cam: [-1.95, 1.25, 2.35], look: [-1.4, 0.88, 0.8] },
  };

  let modelRoot = null;
  const defaultCamPos = new THREE.Vector3(3.15, 1.38, 5.55);
  const defaultLookAt = new THREE.Vector3(0.0, 0.82, 0.0);
  const currentLookAt = defaultLookAt.clone();
  let yaw = 2.68; // 经典左前 3/4 主驾侧视角
  let distance = 6.55;
  let lastInteractionAt = performance.now();
  let dragging = false;
  let dragMoved = false;
  let downX = 0, downY = 0, lastX = 0;
  let inFocus = false;
  let inCabin = false;
  let camAnim = null;

  function easeInOutCubic(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }

  function startCamTransition(toPos, toLook, durationMs = 920, onDone = null) {
    camAnim = {
      fromPos: camera.position.clone(),
      toPos: toPos.clone(),
      fromLook: currentLookAt.clone(),
      toLook: toLook.clone(),
      start: performance.now(),
      duration: durationMs,
      onDone,
    };
  }

  function resetCameraToOverview() {
    inFocus = false;
    inCabin = false;
    if (resetCamBtn) resetCamBtn.hidden = true;
    if (typeof window.cockpitOnCabinViewChange === 'function') window.cockpitOnCabinViewChange(false);
    startCamTransition(defaultCamPos, defaultLookAt, 900);
  }
  window.cockpitResetCarCamera = resetCameraToOverview;
  if (resetCamBtn) {
    resetCamBtn.addEventListener('pointerup', (e) => e.stopPropagation());
    resetCamBtn.onclick = (e) => { e.stopPropagation(); resetCameraToOverview(); };
  }

  function focusPart(partKey) {
    if (!modelRoot) return;
    const spec = PART_CAMERA_PRESETS[partKey];
    if (!spec) return;
    inFocus = true;
    const rotY = modelRoot.rotation.y;
    const toPos = new THREE.Vector3(...spec.cam).applyAxisAngle(new THREE.Vector3(0, 1, 0), rotY);
    const toLook = new THREE.Vector3(...spec.look).applyAxisAngle(new THREE.Vector3(0, 1, 0), rotY);

    if (spec.enterCabin) {
      const alreadyOpen = Boolean(vehicleState.doors && vehicleState.doors.FL);
      if (typeof window.cockpitOnCarPartClick === 'function') window.cockpitOnCarPartClick('door-FL');
      if (!alreadyOpen) {
        const cabinPos = new THREE.Vector3(0.08, 1.12, -0.34).applyAxisAngle(new THREE.Vector3(0, 1, 0), rotY);
        const cabinLook = new THREE.Vector3(1.15, 0.96, -0.25).applyAxisAngle(new THREE.Vector3(0, 1, 0), rotY);
        startCamTransition(cabinPos, cabinLook, 1020, () => {
          inCabin = true;
          if (typeof window.cockpitOnCabinViewChange === 'function') window.cockpitOnCabinViewChange(true);
        });
      } else {
        resetCameraToOverview();
      }
      return;
    }

    if (resetCamBtn) resetCamBtn.hidden = false;
    if (typeof window.cockpitOnCarPartClick === 'function') window.cockpitOnCarPartClick(partKey);
    startCamTransition(toPos, toLook, 900);
  }

  let lastFrameAt = 0;
  let lowFpsAccum = 0;

  function stepSpring(act, delta, stiffness = 28, damping = 9.8) {
    const force = (act.target - act.progress) * stiffness;
    act.velocity = (act.velocity + force * delta) * Math.exp(-damping * delta);
    act.progress = Math.max(0, Math.min(1.02, act.progress + act.velocity * delta));
    if (Math.abs(act.target - act.progress) < 0.001 && Math.abs(act.velocity) < 0.001) {
      act.progress = act.target;
      act.velocity = 0;
    }
  }

  function animateVehicleActuators(delta, now) {
    const s = 1 - Math.exp(-delta * 7.5);
    doorActuators.forEach((actuator) => {
      stepSpring(actuator, delta, 28, 9.8);
      actuator.pivot.rotation.y = actuator.outwardSign * actuator.progress * 0.91;
    });
    windowActuators.forEach((act) => {
      act.progress += (act.target - act.progress) * s;
      act.meshes.forEach(({ mesh, baseY, material, closedOpacity }) => {
        mesh.position.y = baseY - act.progress * 11.5;
        material.opacity = closedOpacity - closedOpacity * act.progress * 0.55;
      });
    });
    if (sunroofActuator) {
      sunroofActuator.progress += (sunroofActuator.target - sunroofActuator.progress) * s;
      sunroofActuator.meshes.forEach(({ m, baseY, baseZ }) => {
        m.position.y = baseY + sunroofActuator.progress * 1.2;
        m.position.z = baseZ - sunroofActuator.progress * 6.0;
      });
    }
    if (frunkActuator) {
      stepSpring(frunkActuator, delta, 24, 9.2);
      frunkActuator.pivot.rotation[frunkActuator.axis] = frunkActuator.progress * frunkActuator.maxAngle;
    }
    if (trunkActuator) {
      stepSpring(trunkActuator, delta, 22, 8.8);
      trunkActuator.pivot.rotation[trunkActuator.axis] = trunkActuator.progress * trunkActuator.maxAngle;
    }
    frontSpot.mat.opacity += ((vehicleState.frontLights ? 0.9 : 0) - frontSpot.mat.opacity) * s;
    rearSpot.mat.opacity += ((vehicleState.rearLights ? 0.85 : 0) - rearSpot.mat.opacity) * s;

    if (vehicleState.charging) {
      const pulse = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(now * 0.004));
      chargeRingMat.opacity = pulse;
      const sc = 0.92 + 0.16 * pulse;
      chargeRing.scale.set(sc, sc, 1);
    } else {
      chargeRingMat.opacity += (0 - chargeRingMat.opacity) * s;
    }

    if (vehicleState.turnSignal) {
      const blink = Math.floor(now / 420) % 2 === 0;
      vehicleLightMaterials.drl.forEach((m) => { m.emissiveIntensity = blink ? 2.4 : 0.05; });
    }
  }

  function resize() {
    if (degraded) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    renderer.setSize(rect.width, rect.height, false);
    const aspect = rect.width / rect.height;
    const baseFov = 26;
    const refAspect = 2.0;
    camera.aspect = aspect;
    camera.fov = aspect < refAspect
      ? THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(baseFov / 2)) * (refAspect / aspect)))
      : baseFov;
    camera.updateProjectionMatrix();
  }

  function render(now) {
    if (degraded || !pageActive || document.hidden) { rafId = null; return; }
    rafId = requestAnimationFrame(render);
    if (!modelRoot) return;
    const delta = lastFrameAt ? Math.min((now - lastFrameAt) / 1000, 0.1) : 0.016;
    lastFrameAt = now;

    if (delta > 0.052) {
      lowFpsAccum += delta;
      if (lowFpsAccum > 2.2) { activateFallback('检测到设备帧率较低 · 已自动降级为静态车图热区'); return; }
    } else {
      lowFpsAccum = Math.max(0, lowFpsAccum - delta * 0.5);
    }

    animateVehicleActuators(delta, now);

    if (camAnim) {
      const t = Math.min(1, (now - camAnim.start) / camAnim.duration);
      const e = easeInOutCubic(t);
      camera.position.lerpVectors(camAnim.fromPos, camAnim.toPos, e);
      currentLookAt.lerpVectors(camAnim.fromLook, camAnim.toLook, e);
      camera.lookAt(currentLookAt);
      if (t >= 1) {
        const done = camAnim.onDone;
        camAnim = null;
        if (done) done();
      }
    } else if (!inFocus && !inCabin) {
      if (!dragging && now - lastInteractionAt > 6000) {
        yaw += delta * 0.055;
        modelRoot.rotation.y = yaw;
      }
      const targetPos = new THREE.Vector3(distance * 0.48, 0.78 + distance * 0.1, distance * 0.85);
      camera.position.lerp(targetPos, 0.12);
      currentLookAt.lerp(defaultLookAt, 0.12);
      camera.lookAt(currentLookAt);
    }

    renderer.render(scene, camera);
  }

  function resumeLoop() {
    if (degraded || !pageActive || document.hidden || rafId) return;
    lastFrameAt = performance.now();
    rafId = requestAnimationFrame(render);
  }

  window.cockpitSet3dActive = (active) => {
    pageActive = !!active;
    if (pageActive) { resize(); resumeLoop(); }
    else if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && rafId) { cancelAnimationFrame(rafId); rafId = null; }
    else if (!document.hidden && pageActive) resumeLoop();
  });

  // 直接对真实 3D 零部件网格做 Raycast（防按钮穿透 + 所见即所得，永不反向）
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();

  canvas.addEventListener('pointerdown', (e) => {
    if (e.target !== canvas) return;
    lastInteractionAt = performance.now();
    dragging = true; dragMoved = false;
    downX = lastX = e.clientX; downY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging || !modelRoot || inCabin) return;
    lastInteractionAt = performance.now();
    if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6) dragMoved = true;
    if (!inFocus) {
      yaw += (e.clientX - lastX) * 0.007;
      modelRoot.rotation.y = yaw;
    }
    lastX = e.clientX;
  });
  canvas.addEventListener('pointerup', (e) => {
    if (e.target !== canvas) { dragging = false; return; }
    dragging = false;
    if (dragMoved || !modelRoot || inCabin) return;
    const rect = canvas.getBoundingClientRect();
    pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(interactiveMeshes, false);
    const hit = hits.find((h) => h.object.visible && h.object.userData && h.object.userData.part);
    if (hit) focusPart(hit.object.userData.part);
    else if (inFocus) resetCameraToOverview();
  });
  canvas.addEventListener('pointercancel', () => { dragging = false; });
  canvas.addEventListener('wheel', (e) => {
    if (inFocus || inCabin) return;
    e.preventDefault();
    lastInteractionAt = performance.now();
    distance = Math.min(8.2, Math.max(4.6, distance + e.deltaY * 0.004));
  }, { passive: false });

  if (fallbackEl) {
    fallbackEl.querySelectorAll('[data-part]').forEach((btn) => {
      btn.onclick = () => {
        const part = btn.dataset.part;
        if (typeof window.cockpitOnCarPartClick === 'function') window.cockpitOnCarPartClick(part);
        if (part === 'door-FL' && typeof window.cockpitOnCabinViewChange === 'function') window.cockpitOnCabinViewChange(true);
      };
    });
  }

  new ResizeObserver(resize).observe(frame);
  window.addEventListener('resize', resize);
  resize();

  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  loader.load(
    '/public/id4-model-fast.glb',
    (gltf) => {
      const normalizedModel = new THREE.Group();
      normalizedModel.add(gltf.scene);
      normalizedModel.updateMatrixWorld(true);

      let bounds = new THREE.Box3().setFromObject(normalizedModel);
      let size = bounds.getSize(new THREE.Vector3());
      if (size.x < size.z) normalizedModel.rotation.y = Math.PI / 2;
      normalizedModel.updateMatrixWorld(true);
      bounds = new THREE.Box3().setFromObject(normalizedModel);
      size = bounds.getSize(new THREE.Vector3());
      const center = bounds.getCenter(new THREE.Vector3());
      const scale = 4.584 / Math.max(size.x, size.z);
      normalizedModel.scale.setScalar(scale);
      normalizedModel.position.set(-center.x * scale, -bounds.min.y * scale, -center.z * scale);

      gltf.scene.traverse((obj) => {
        if (!obj.isMesh) return;
        obj.castShadow = true;
        obj.receiveShadow = true;
        if (Array.isArray(obj.material)) obj.material = obj.material.map(themedMaterial);
        else if (obj.material) obj.material = themedMaterial(obj.material);
      });

      buildRealID4Assemblies(gltf.scene, normalizedModel);

      modelRoot = new THREE.Group();
      modelRoot.rotation.y = yaw;
      modelRoot.add(normalizedModel, createContactShadow(), frontSpot.mesh, rearSpot.mesh, chargeRing);
      addChargePortHitbox(modelRoot);
      scene.add(modelRoot);
      camera.position.copy(defaultCamPos);
      camera.lookAt(defaultLookAt);
      applyVehicleLights();
      if (status) status.textContent = '大众 ID.4 实车 3D · 拖动旋转 · 点击任意车门/后备箱/前舱控制';
      resize();
      resumeLoop();
    },
    (ev) => {
      if (status && ev.total) status.textContent = `加载大众 ID.4 实车模型 ${Math.round((ev.loaded / ev.total) * 100)}%`;
    },
    () => {
      activateFallback('车模加载失败 · 已切换静态车图交互');
    },
  );
})();
