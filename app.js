// 应用外壳（SPEC §5.7）：哈希路由 + tabbar 高亮 + 统一错误卡片。
// 顶层不碰 window/document，浏览器入口在文件末尾的 boot() 里。

export const ROUTES = {
  '': () => import('./views/dashboard.js'),
  'weight': () => import('./views/weight.js'),
  'food': () => import('./views/food.js'),
  'training': () => import('./views/training.js'),
  // 兼容旧深链接：#/exercise → 训练/运动记录；#/gym → 训练/动作库
  'exercise': () => import('./views/training.js').then((mod) => ({
    render: (root) => mod.render(root, { defaultTab: 'log' }),
  })),
  'gym': () => import('./views/training.js').then((mod) => ({
    render: (root) => mod.render(root, { defaultTab: 'library' }),
  })),
  'water': () => import('./views/water.js'),
  'reports': () => import('./views/reports.js'),
  'settings': () => import('./views/settings.js'),
  'account': () => import('./views/account.js'),
  'debug': () => import('./views/debug.js'),
};

// 底部主导航 5 项（B02）：今日 / 体重 / 饮食 / 训练 / 饮水
export const TAB_ROUTES = ['', 'weight', 'food', 'training', 'water'];

function activeTabRouteOf(route) {
  if (route === 'exercise' || route === 'gym') return 'training';
  return TAB_ROUTES.includes(route) ? route : null;
}

let renderToken = 0;

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function parseRoute(hash) {
  const raw = String(hash || '').replace(/^#/, '').replace(/^\/+/, '').split('?')[0].replace(/\/+$/, '');
  return Object.prototype.hasOwnProperty.call(ROUTES, raw) ? raw : (raw === '' ? '' : null);
}

/** 解析当前 hash 的查询参数（如 #/settings?section=vision&date=2026-12-20）。 */
export function getRouteParams(hash) {
  const src = String(hash !== undefined ? hash : (typeof window !== 'undefined' && window.location ? window.location.hash : ''));
  const idx = src.indexOf('?');
  const out = {};
  if (idx < 0) return out;
  const query = src.slice(idx + 1);
  if (!query) return out;
  const params = new URLSearchParams(query);
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

function normalizeHash(hash) {
  const raw = String(hash == null ? '' : hash).trim().replace(/^#/, '').replace(/^\/+/, '');
  return raw ? `#/${raw}` : '#/';
}

export function navigate(hash) {
  const normalized = normalizeHash(hash);
  if (window.location.hash === normalized) {
    refresh();
    return;
  }
  window.location.hash = normalized;
}

export async function refresh() {
  await renderRoute();
}

/**
 * js/ui.js 的模块句柄：清场要用它，页面切换过渡的总闸（ui.motionAllowed()）也要用它。
 * 加载一次就记住，避免每次切页都重新 import（ESM 本身有缓存，这里省的是 await 的微任务）。
 */
let uiModule = null;

async function loadUi() {
  if (uiModule) return uiModule;
  try {
    uiModule = await import('./js/ui.js');
  } catch (error) {
    uiModule = null;
    if (typeof console !== 'undefined') console.warn('[HMS] ui.js 加载失败，动效按关闭处理：', error);
  }
  return uiModule;
}

/**
 * 切页清场：委托给 js/ui.js 里的唯一一份实现（每个弹层先走完自己的 finish()，
 * 再摘掉残留节点；.toast 不在清理范围内 —— 它 2.9s 自删，见 ui.clearOverlays 的注释）。
 * ui.js 是动态加载的，所以这里是 async：renderRoute 里 await 之后必须重新核对渲染令牌。
 */
export async function clearOverlays() {
  const ui = await loadUi();
  if (ui && typeof ui.clearOverlays === 'function') {
    ui.clearOverlays();
    return;
  }
  for (const node of document.querySelectorAll('.sheet-backdrop, .modal-backdrop')) node.remove();
  document.body.style.overflow = '';
}

/* ---------- 页面切换过渡（纯 CSS，同步完成，绝不 await 动画） ---------- */
// 旧页淡出 + 新页淡入。关键点：这里没有任何 await / 定时等待 ——
// 旧页只是被挪到 body 上做一层「ghost」，淡出交给 CSS keyframes，动画收尾再把它摘掉；
// 新页的淡入也是 CSS。所以 mod.render() 返回时内容已经在 #view 里，读文本立刻是终值。

/** 旧页淡出时长（与 styles.css 的 --motion-dur-route 一致，超时兜底再多给一点）。 */
const PAGE_OUT_MS = 240;

/**
 * 把上一页挪到 body 上做淡出层。
 * 为什么挪走而不是留在 #view 里：#view 的内容必须只有当前页 —— 读文本 / 数卡片 /
 * 自动化断言都只看当前页，旧内容不许掺进来。
 * 移除有两条路：animationend（动画真的跑完）与兜底定时器（动画被关掉 / 老 WebView 不派事件），
 * 谁先到谁摘，绝不把 ghost 永久留在 body 上。
 */
function detachLeavingPage(host) {
  const leaving = host && host.childNodes ? host.childNodes[0] : null;
  if (!leaving || !leaving.classList || typeof document === 'undefined' || !document.body) return;
  leaving.classList.add('page-ghost');
  leaving.setAttribute('aria-hidden', 'true');
  document.body.appendChild(leaving);
  let done = false;
  const drop = () => {
    if (done) return;
    done = true;
    if (typeof leaving.remove === 'function') leaving.remove();
    else if (leaving.parentNode) leaving.parentNode.removeChild(leaving);
  };
  if (typeof leaving.addEventListener === 'function') leaving.addEventListener('animationend', drop);
  setTimeout(drop, PAGE_OUT_MS + 80);
}

function errorCard(error) {
  const message = error && error.message ? error.message : String(error);
  const card = make('div', 'card col');
  card.appendChild(make('div', 'h2', '这个页面加载失败了'));
  card.appendChild(make('div', 'muted', message));
  const retry = make('button', 'btn btn--primary btn--block', '重试');
  retry.addEventListener('click', () => { refresh(); });
  const home = make('button', 'btn btn--ghost btn--block', '回到今日');
  home.addEventListener('click', () => { navigate('#/'); });
  card.appendChild(retry);
  card.appendChild(home);
  return card;
}

async function renderRoute() {
  // 启动链是异步的：宿主里已经没有 document 时静默退出，不往外抛未处理的异常。
  const host = typeof document === 'undefined' ? null : document.getElementById('view');
  if (!host) return;
  const token = ++renderToken;
  const route = parseRoute(window.location.hash);

  await clearOverlays();
  // 清场是异步的（要动态加载 ui.js）：期间又有人触发了新的渲染就交给它，别再动 DOM。
  if (token !== renderToken) return;

  if (route == null) {
    // 未知路由不做静默兜底，先给一次明确跳转再渲染今日，避免用户看到空白。
    window.location.hash = '#/';
    return;
  }

  // 页面切换过渡的总闸：ui.js 已经在（或刚）加载完，用它的 motionAllowed() 判定，
  // 没有 rAF / 减弱动效 / .hms-motion-off 时整段过渡都不发生，页面就是静态的终态。
  const motion = Boolean(uiModule && typeof uiModule.motionAllowed === 'function' && uiModule.motionAllowed());
  // 旧页淡出：只在动效允许时做，而且只是「挪走 + CSS 淡出」，不等它结束。
  if (motion) detachLeavingPage(host);

  // 每次渲染都换一个全新的 .page 容器：上一轮若还在 await 后追加节点，
  // 只会写进已被移除的旧容器，不会污染新页面。
  // .hms-page-enter 只有动效允许时才挂（CSS 里它的 keyframes 比 .fade-in 更具体，会接管淡入）。
  const page = make('div', motion ? 'page fade-in hms-page-enter' : 'page fade-in');
  host.replaceChildren(page);

  const activeTab = activeTabRouteOf(route);
  for (const tab of document.querySelectorAll('.tab')) {
    tab.classList.toggle('tab--active', activeTab != null && tab.dataset.route === activeTab);
  }

  try {
    const mod = await ROUTES[route]();
    if (token !== renderToken) return;
    if (!mod || typeof mod.render !== 'function') throw new Error('视图模块缺少 render 导出');
    await mod.render(page);
    if (token !== renderToken) return;
    window.scrollTo({ top: 0, behavior: 'auto' });
  } catch (error) {
    if (token !== renderToken) return;
    page.replaceChildren(errorCard(error));
    if (typeof console !== 'undefined') console.error('[HMS] 视图渲染失败：', error);
  }
}

async function probeStorage() {
  const banner = document.getElementById('banner');
  if (!banner) return;
  try {
    const store = await import('./js/store.js');
    await store.getProfile();
  } catch (error) {
    banner.hidden = false;
    banner.textContent = '浏览器存储不可用（隐私模式下常见），数据无法保存。请用普通窗口打开。';
    if (typeof console !== 'undefined') console.warn('[HMS] IndexedDB 不可用：', error);
  }
}

function registerServiceWorker() {
  // APK 内资源本来就在安装包里，Service Worker 没有收益，反而会：升级 APK 后
  // 首次打开仍由旧 SW 提供旧页面（缓存优先），导致新代码要等第二次启动才生效。
  if (window.HmsBridge) return;
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((error) => {
      if (typeof console !== 'undefined') console.warn('[HMS] Service Worker 注册失败：', error);
    });
  });
}

// ---------- iOS 安装引导（Safari → 分享 → 添加到主屏幕）----------
// iOS 没有 beforeinstallprompt，只能在 Safari 里用文案引导；已经全屏运行（standalone）时绝不出现。

export const IOS_HINT_DISMISSED_KEY = 'hms.ios.hint.dismissed';

function readDismissed(storage) {
  try {
    return Boolean(storage && storage.getItem(IOS_HINT_DISMISSED_KEY));
  } catch {
    return false; // 隐私模式下 localStorage 会抛，当成「没关过」也不算事故
  }
}

function writeDismissed(storage) {
  try {
    if (storage) storage.setItem(IOS_HINT_DISMISSED_KEY, '1');
  } catch {
    /* 存不下就只在本次会话里生效 */
  }
}

function isIosSafari(userAgent, maxTouchPoints) {
  if (/iPad|iPhone|iPod/.test(userAgent)) return true;
  // iPadOS 13+ 默认发桌面 UA（Macintosh），靠触点数把它和真 Mac 区分开。
  return /Macintosh/.test(userAgent) && Number(maxTouchPoints) > 1;
}

function inStandaloneDisplay(win) {
  try {
    if (win.navigator && win.navigator.standalone) return true; // iOS Safari 的老属性
  } catch {
    /* 某些 WebView 里取这个属性会抛 */
  }
  try {
    if (typeof win.matchMedia === 'function') return win.matchMedia('(display-mode: standalone)').matches === true;
  } catch {
    /* 不支持 matchMedia 时按「非 standalone」处理 */
  }
  return false;
}

export function shouldShowIosHint(env = {}) {
  const win = env.win ?? (typeof window !== 'undefined' ? window : null);
  const nav = env.nav ?? (typeof navigator !== 'undefined' ? navigator : null);
  const storage = env.storage !== undefined ? env.storage : (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!win || !nav) return false;
  if (win.HmsBridge) return false; // APK 内走原生桥，不需要安装引导
  if (inStandaloneDisplay(win)) return false;
  if (!isIosSafari(String(nav.userAgent || ''), nav.maxTouchPoints)) return false;
  return !readDismissed(storage);
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function createIosHint(doc, onClose) {
  const create = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const box = create('div', 'ios-hint');
  box.setAttribute('role', 'note');

  const icon = doc.createElementNS(SVG_NS, 'svg');
  icon.setAttribute('class', 'ios-hint__icon');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  for (const d of ['M12 3.6v11', 'M8.1 7.5 12 3.6l3.9 3.9', 'M5.6 12.6v6a1.8 1.8 0 0 0 1.8 1.8h9.2a1.8 1.8 0 0 0 1.8-1.8v-6']) {
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    icon.appendChild(path);
  }

  const text = create('div', 'ios-hint__text');
  text.appendChild(create('div', 'ios-hint__title', '添加到主屏幕，像 App 一样全屏使用'));
  text.appendChild(create('div', 'ios-hint__sub', '点 Safari 底部的「分享」→「添加到主屏幕」'));

  const close = create('button', 'ios-hint__close', '×');
  close.setAttribute('type', 'button');
  close.setAttribute('aria-label', '关闭安装引导');
  close.addEventListener('click', onClose);

  box.appendChild(icon);
  box.appendChild(text);
  box.appendChild(close);
  return box;
}

let iosHintNode = null;

export function setupIosInstallHint(env = {}) {
  const doc = env.doc ?? (typeof document !== 'undefined' ? document : null);
  if (!doc || !doc.body) return null;
  if (!shouldShowIosHint(env)) return null;
  if (iosHintNode && iosHintNode.isConnected !== false) return null; // 同一次会话里只挂一次
  const storage = env.storage !== undefined ? env.storage : (typeof localStorage !== 'undefined' ? localStorage : null);

  let node = null;
  const dismiss = () => {
    writeDismissed(storage);
    if (node && typeof node.remove === 'function') node.remove();
    else if (node && node.parentNode) node.parentNode.removeChild(node);
  };
  node = createIosHint(doc, dismiss);
  iosHintNode = node;
  // 插到文档最前面：和 #banner 一样是页面顶部的通栏提示位。
  doc.body.insertBefore(node, doc.body.firstChild);
  return node;
}

// ---------- 存储持久化 ----------
// iOS 只在「添加到主屏幕」之后才可能授予持久化；拿不到也不能影响渲染，所以只记日志。
export async function requestPersistentStorage() {
  try {
    if (typeof navigator === 'undefined') return false;
    const storage = navigator.storage;
    if (!storage || typeof storage.persist !== 'function') return false;
    const granted = await storage.persist();
    if (typeof console !== 'undefined') console.info('[HMS] 持久化存储：', granted ? '已授予' : '未授予');
    return Boolean(granted);
  } catch (error) {
    if (typeof console !== 'undefined') console.warn('[HMS] 持久化存储请求失败：', error);
    return false;
  }
}

// 老库名：账号层拿不到时也要回到用户数据所在的那个库。
const LEGACY_FALLBACK_DB = 'hms';
const ACCOUNT_DEGRADE_MESSAGE = '账号初始化失败，已继续使用本机数据';

let accountNoticeShown = false;

/** 降级提示只出现一次：boot 重跑或多处调用都不该刷屏。 */
async function notifyAccountDegrade(message) {
  if (typeof console !== 'undefined') console.warn('[HMS]', message);
  if (accountNoticeShown) return;
  accountNoticeShown = true;
  try {
    const ui = await import('./js/ui.js');
    ui.toast(message, 'error');
  } catch {
    /* 连提示都挂不出来时也已经降级继续跑了 */
  }
}

/**
 * 账号就绪。必须早于第一次渲染：库名跟着账号走，渲染在前就会把首屏读到别的库上。
 * 任何一步失败都降级回老库 hms 继续跑（绝不白屏），并只提示一次。
 */
export async function prepareAccounts() {
  try {
    const [accounts, db] = await Promise.all([import('./js/accounts.js'), import('./js/db.js')]);
    const account = await accounts.ensureDefaultAccount();
    const name = accounts.dbNameForAccount(account);
    if (db.getDbName() !== name) await db.setDbName(name);
    return account;
  } catch (error) {
    try {
      const db = await import('./js/db.js');
      if (db.getDbName() !== LEGACY_FALLBACK_DB) await db.setDbName(LEGACY_FALLBACK_DB);
    } catch {
      /* 存储整体不可用：probeStorage 的横幅已经在提示了 */
    }
    await notifyAccountDegrade(`${ACCOUNT_DEGRADE_MESSAGE}（${error && error.message ? error.message : error}）`);
    return null;
  }
}

// ---------- 自动同步接线 ----------
/**
 * 写数据 → 防抖调度器（5 秒窗口内的连续写入合并成一次上传）。
 *
 * db.js 是唯一的写入口，注册在那里的通知在每次落库后回调这里；调度器本身由账号页
 * 在「网关已配置且已登录」时装到 window.HMS.cloud 上，所以这里每次都是惰性看一眼：
 * 没有它就立刻返回 —— 未配置 / 未登录时零请求，也不建任何定时器。
 * 应用远端快照 / 导入备份 / 清空数据期间的静默由 db.js 的 withMutedMutations 保证（这里不重复判断）。
 * 返回值是注销函数，测试与账号切换时可以摘掉。
 */
export async function setupAutoSync(env = {}) {
  const win = env.win ?? (typeof window !== 'undefined' ? window : null);
  if (!win) return null;
  const db = env.db ?? (await import('./js/db.js'));
  return db.onMutation(() => {
    const cloud = win.HMS && win.HMS.cloud;
    if (!cloud || typeof cloud.schedule !== 'function') return;
    cloud.schedule('local-change');
  });
}

async function syncThemeFromStore() {
  try {
    const [ui, store] = await Promise.all([loadUi(), import('./js/store.js')]);
    const settings = await store.getSettings();
    if (ui && typeof ui.applyTheme === 'function') {
      ui.applyTheme({ themeMode: settings.themeMode, themeAccent: settings.themeAccent });
    }
  } catch { /* 主题同步失败不影响启动 */ }
}

function applyCachedTheme() {
  try {
    const mode = localStorage.getItem('hms.themeMode') || 'light';
    const accent = localStorage.getItem('hms.themeAccent') || 'purple';
    if (typeof document !== 'undefined' && document.documentElement) {
      if (mode === 'system') document.documentElement.removeAttribute('data-theme');
      else document.documentElement.setAttribute('data-theme', mode);
      document.documentElement.setAttribute('data-accent', accent);
    }
  } catch { /* 忽略 */ }
}

export function boot() {
  window.HMS = { navigate, refresh, getRouteParams };
  applyCachedTheme();
  window.addEventListener('hashchange', () => { renderRoute(); });
  registerServiceWorker();
  probeStorage();
  // 不 await：通知注册是异步的（要加载 db.js），晚一点挂上也不影响正确性
  setupAutoSync().catch((error) => {
    if (typeof console !== 'undefined') console.warn('[HMS] 自动同步接线失败：', error);
  });
  requestPersistentStorage(); // 不 await：拿不到持久化也不能挡住首屏
  setupIosInstallHint();
  if (!window.location.hash) {
    // 用 replaceState 补默认路由，避免多一次 hashchange 触发两遍渲染。
    try {
      window.history.replaceState(null, '', '#/');
    } catch {
      window.location.hash = '#/';
    }
  }
  // 账号先就绪，再渲染首屏；prepareAccounts 自己吞掉失败，这里只兜底一次。
  return prepareAccounts().then(() => {
    syncThemeFromStore();
    // 冷启动时无需先打开账号页才能同步。
    import('./views/account.js').then(m => {
      if (!window.HMS.cloud) m.installCloudScheduler();
    }).catch(() => {});
    return renderRoute();
  }, (error) => {
    if (typeof console !== 'undefined') console.error('[HMS] 启动失败：', error);
    return renderRoute();
  });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  boot().catch((error) => {
    if (typeof console !== 'undefined') console.error('[HMS] 启动失败：', error);
  });
}
