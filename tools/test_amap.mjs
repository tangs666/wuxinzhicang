// tools/test_amap.mjs — 高德导航连通小测试（独立程序，点一下就能验）
// 用法：
//   node tools/test_amap.mjs [目的地]            # 不带 Key：只验“没填 Key”的诊断
//   AMAP_WEB_KEY=你的Key node tools/test_amap.mjs [目的地]
//   AMAP_WEB_KEY=你的Key node tools/test_amap.mjs 合肥南站 智能推荐
// Key 只从环境变量 AMAP_WEB_KEY 读，绝不打印、不写入文件、不进日志；
// 服务跑起来后也可以在设置页→高德导航点“测试连通”，走的是同一套诊断（/api/amap_test）。
import { amapTest } from '../server.mjs';

const key = process.env.AMAP_WEB_KEY || '';
const dest = process.argv[2] || '合肥南站';
const strategy = process.argv[3] || '智能推荐';

const r = await amapTest(key, dest, strategy);
console.log(`高德连通测试：目的地 ${dest} / 策略 ${strategy}`);
console.log(`结果：${r.ok ? '调通了' : '没调通'}（原因：${r.reason || '无'}）`);
for (const s of r.steps || []) {
  console.log(`  [${s.ok ? '通过' : '失败'}] ${s.step}${s.http ? `（HTTP ${s.http}）` : ''}：${s.detail}`);
}
if (r.ok && r.route) {
  console.log(`路线：${r.route.distanceKm} 公里，约 ${r.route.minutes} 分钟，预计 ${r.route.eta} 到`);
  console.log(`道路：${(r.route.roads || []).join(' → ') || '（未返回路名）'}`);
}
if (!r.ok) console.log('下一步：按上面失败那一步的提示修（最常见是 Key 无效：确认是 lbs.amap.com 的 Web 服务 Key，不是 JS API Key）。');
process.exit(r.ok ? 0 : 1);
