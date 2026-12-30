/**
 * 无头浏览器移动端验证脚本（Z01）：
 * 使用本地 Chrome/Edge --headless=new + 隔离 user-data-dir + 本地临时 HTTP 服务 + CDP，
 * 绝不操纵用户桌面窗口，绝不联网提交测试记录。
 *
 * 用法：
 *   node tools/verify-mobile.mjs --stage stage-a
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const stageIdx = args.indexOf('--stage');
const STAGE = stageIdx >= 0 && args[stageIdx + 1] ? args[stageIdx + 1] : 'stage-a';
const OUT_DIR = path.join(ROOT, 'shots', 'verify', STAGE);
fs.mkdirSync(OUT_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function findBrowser() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      if (urlPath === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      const filePath = path.resolve(ROOT, '.' + (urlPath === '/' ? '/index.html' : urlPath));
      if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
      fs.readFile(filePath, (err, buf) => {
        if (err) { res.writeHead(404); res.end('not found'); return; }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        res.end(buf);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else {
        this.events.push(msg);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { this.ws.close(); } catch { /* 忽略 */ }
  }
}

async function waitForJson(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timeout waiting for ${url}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browserBin = findBrowser();
if (!browserBin) {
  console.error('No local Chrome/Edge found.');
  process.exit(2);
}

const { server, url: baseUrl } = await startStaticServer();
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hms-verify-'));
const debugPort = 9300 + Math.floor(Math.random() * 500);

const child = spawn(browserBin, [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-sync',
  `--user-data-dir=${profileDir}`,
  `--remote-debugging-port=${debugPort}`,
  'about:blank',
], { stdio: 'ignore' });

const checks = [];
const errors = [];

try {
  const versionInfo = await waitForJson(`http://127.0.0.1:${debugPort}/json/list`);
  const pageTarget = versionInfo.find((t) => t.type === 'page') || versionInfo[0];
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.ready;

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  await cdp.send('Log.enable');

  cdp.ws.addEventListener('message', (evt) => {
    const msg = JSON.parse(String(evt.data));
    if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params?.exceptionDetails?.text || 'exceptionThrown');
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      errors.push(`console.error: ${text}`);
    }
  });

  // 屏蔽任何非 localhost 请求，禁止测试期间联网
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'http*' }] });
  cdp.ws.addEventListener('message', (evt) => {
    const msg = JSON.parse(String(evt.data));
    if (msg.method !== 'Fetch.requestPaused') return;
    const reqUrl = msg.params?.request?.url || '';
    if (reqUrl.startsWith(baseUrl)) {
      cdp.send('Fetch.continueRequest', { requestId: msg.params.requestId }).catch(() => {});
    } else {
      cdp.send('Fetch.failRequest', { requestId: msg.params.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    }
  });

  const viewports = [
    { name: '320x660', width: 320, height: 660 },
    { name: '360x800', width: 360, height: 800 },
    { name: '390x844', width: 390, height: 844 },
    { name: '430x932', width: 430, height: 932 },
  ];

  const evalJson = async (expression) => {
    const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval error');
    return r.result?.value;
  };

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.send('Page.navigate', { url: `${baseUrl}/#/` });
  await sleep(1600);

  // 1. 检查 Service Worker 注册与离线可用
  const swState = await evalJson(`(async () => {
    if (!('serviceWorker' in navigator)) return { ok: false, reason: 'no-sw' };
    const reg = await navigator.serviceWorker.ready;
    return { ok: Boolean(reg && reg.active), scope: reg?.scope, state: reg?.active?.state };
  })()`);
  checks.push({ name: 'sw-registered', ...swState });

  // 2. 注入模拟业务数据（测试 A01/A04/A05/A06/A07 & 布局）
  await evalJson(`(async () => {
    const store = await import('./js/store.js');
    const nut = await import('./js/nutrition.js');
    const today = nut.localDateStr();
    const yesterday = nut.daysAgo(1);
    await store.saveProfile({ nickname: '测试用户', sex: 'male', birthday: '1995-05-01', heightCm: 175, activity: 'moderate', weightTargetKg: 74 });
    await store.saveGoals({ calorieTarget: 1800, carbPct: 50, proteinPct: 25, fatPct: 25, waterMl: 2000, weightTargetKg: 74, goalKind: 'cut' });
    await store.logWeight({ date: yesterday, weightKg: 78.5 });
    await store.logMeal({ date: today, slot: 'lunch', source: 'manual', items: [{ name: '模拟餐', grams: 500, kcal: 1500, carb: 180, protein: 90, fat: 40 }] });
    await store.logExercise({ date: today, type: 'jog', minutes: 30, kcalBurned: 300 });
    await store.addWater(today, 200);
    await store.addWater(today, 350);
    return true;
  })()`);

  // 3. 多路由 + 多视口溢出检测与截图
  const routes = [
    { hash: '#/', slug: 'home' },
    { hash: '#/food', slug: 'food' },
    { hash: '#/weight', slug: 'weight' },
    { hash: '#/training', slug: 'training' },
    { hash: '#/training?tab=plans', slug: 'training-plans' },
    { hash: '#/reports', slug: 'reports' },
    { hash: '#/exercise', slug: 'exercise' },
    { hash: '#/gym', slug: 'gym' },
    { hash: '#/water', slug: 'water' },
    { hash: '#/settings', slug: 'settings' },
    { hash: '#/settings?section=appearance', slug: 'settings-appearance' },
    { hash: '#/settings?section=vision', slug: 'settings-vision' },
    { hash: '#/settings?section=data', slug: 'settings-data' },
    { hash: '#/settings?section=about', slug: 'settings-about' },
  ];

  // 路由切换 + 390x844 截图 + 320x660 溢出检测
  for (const vp of viewports) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 2, mobile: true });
    for (const r of routes) {
      await cdp.send('Page.navigate', { url: `${baseUrl}/${r.hash}` });
      await sleep(350);
      const metrics = await evalJson(`(() => ({
        scrollW: document.documentElement.scrollWidth,
        clientW: document.documentElement.clientWidth,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        text: (document.getElementById('view')?.innerText || ''),
      }))()`);
      checks.push({
        name: `viewport-${vp.name}-${r.slug}`,
        ok: !metrics.overflow && metrics.text.length > 0,
        scrollW: metrics.scrollW,
        clientW: metrics.clientW,
      });
      if (vp.name === '390x844' || (vp.name === '320x660' && r.slug === 'home')) {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(OUT_DIR, `${r.slug}-${vp.name}.png`), Buffer.from(shot.data, 'base64'));
      }
      if (vp.name === '390x844') {
        if (r.slug === 'home') {
          checks.push({ name: 'a07-home-net', ok: metrics.text.includes('净摄入') && metrics.text.includes('1200') && metrics.text.includes('600') && metrics.text.includes('67%') });
        }
        if (r.slug === 'food') {
          checks.push({ name: 'a07-food-total', ok: metrics.text.includes('总摄入') && metrics.text.includes('1500') && metrics.text.includes('83%') });
          checks.push({ name: 'a06-food-manual-primary', ok: metrics.text.includes('搜索食物') && metrics.text.includes('手动添加') &&
            (await evalJson(`(() => { const more = document.querySelector('.food-more'); if (!more) return false; more.open = true;
              const ok = more.innerText.includes('配置识别') && more.innerText.includes('文字快录'); more.open = false; return ok; })()`)) });
        }
        if (r.slug === 'exercise') {
          checks.push({ name: 'a01-exercise-yesterday-weight', ok: metrics.text.includes('78.5') });
        }
        if (r.slug === 'water') {
          checks.push({ name: 'a04-water-undo-350', ok: metrics.text.includes('撤销 350ml') });
        }
        if (r.slug === 'gym') {
          checks.push({ name: 'a05-gym-featured-all', ok: metrics.text.includes('热门 (10)') && metrics.text.includes('全部 (57)') && !metrics.text.includes('只看演示') });
        }
        if (r.slug === 'reports') {
          checks.push({ name: 'd01-reports-rendered', ok: metrics.text.includes('本周摘要') && metrics.text.includes('有效') && metrics.text.includes('最近 30 天') && metrics.text.includes('所选周') });
        }
        if (r.slug === 'training-plans') {
          checks.push({ name: 'c02-training-plans-rendered', ok: metrics.text.includes('训练计划') && metrics.text.includes('训练历史') });
        }
        if (r.slug === 'settings-about') {
          checks.push({ name: 'a03-settings-privacy', ok: !metrics.text.includes('不上传任何服务器') && metrics.text.includes('仅本机') && metrics.text.includes('云同步') && metrics.text.includes('压缩照片') && metrics.text.includes('点击 AI 估算') && metrics.text.includes('食物名') });
        }
        if (r.slug === 'settings') {
          checks.push({ name: 'b07-settings-menu', ok: metrics.text.includes('账号与同步') && metrics.text.includes('外观') && metrics.text.includes('数据与备份') });
        }
        if (r.slug === 'home') {
          checks.push({ name: 'b02-five-tabs', ok: (await evalJson(`document.querySelectorAll('.tab').length`)) === 5 });
        }
        if (r.slug === 'gym') {
          checks.push({ name: 'b06-gym-thumbs', ok: (await evalJson(`document.querySelectorAll('.gym-thumb-svg').length`)) >= 10 });
        }
      }
    }
  }

  // 4. 深色模式截图验证（B01）
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.send('Page.navigate', { url: `${baseUrl}/#/` });
  await sleep(300);
  await evalJson(`document.documentElement.setAttribute('data-theme', 'dark')`);
  await sleep(150);
  const darkShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT_DIR, 'home-dark-390x844.png'), Buffer.from(darkShot.data, 'base64'));
  await evalJson(`document.documentElement.removeAttribute('data-theme')`);

  // 5. 离线重开验证（先回首页，启用 SW + 阻断网络后 reload）
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.send('Page.navigate', { url: `${baseUrl}/#/` });
  await sleep(300);
  await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await cdp.send('Page.reload', { ignoreCache: false });
  await sleep(900);
  const offlineOk = await evalJson(`(() => ({
    len: (document.getElementById('view')?.innerText || '').length,
    hasNet: (document.getElementById('view')?.innerText || '').includes('净摄入'),
  }))()`);
  checks.push({ name: 'offline-sw-reload', ok: offlineOk.len > 20 && offlineOk.hasNet, ...offlineOk });

  cdp.close();
} finally {
  child.kill('SIGKILL');
  server.close();
  try {
    const resolved = fs.realpathSync(profileDir);
    if (path.dirname(resolved) === fs.realpathSync(os.tmpdir()) && path.basename(resolved).startsWith('hms-verify-')) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  } catch { /* 忽略 */ }
}

const failed = checks.filter((c) => !c.ok);
console.log(JSON.stringify({ stage: STAGE, outDir: OUT_DIR, total: checks.length, failed: failed.length, failures: failed, consoleErrors: errors }, null, 2));
if (failed.length || errors.length) process.exitCode = 1;
