/**
 * ui-shell 的自动化冒烟套件（补齐 SPEC §10.1 里「视图层」的空白）。
 *
 * 运行方式（本机 pwsh / node 子进程均不可用，只能用 run_code）：
 *   const m = await import('file:///C:/Users/Administrator/Desktop/hms/tests/ui.smoke.mjs');
 *   await m.run();   // -> { passed, failed, failures: [{ name, error }] }
 * 直接执行本文件（node tests/ui.smoke.mjs）也会自己跑一遍。
 *
 * 为什么这么测：浏览器自动化在本机不可用，DOM / IndexedDB 没法真跑。
 * 这里用「最小 DOM + 最小 IndexedDB」把 views/*.js 的 render() 真正执行一遍，
 * 目的不是替代真机，而是把「视图渲染抛异常 / 空状态白屏 / 文本里漏出 NaN·undefined /
 * 关键数值没出现 / 无 Key 时误发请求」这类结构性错误挡在提交前。
 *
 * 约定：所有全局替换（document/window/Node/indexedDB/fetch）都在 run() 内建立并在
 * finally 里还原，且会重置 db.js 的单例连接，避免污染同进程的其他套件。
 */

import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

import * as store from '../js/store.js';
import * as nutrition from '../js/nutrition.js';
import * as db from '../js/db.js';

const VIEWS = ['dashboard', 'weight', 'food', 'exercise', 'water', 'settings', 'debug'];

// 期望的种子数据（改动种子函数时要同步这里）
const SEED = {
  weightKg: 68.4,
  intakeKcal: 624, // 232 + 320 + 72
  burned: 280,
  water: 1000,
  meals: 2,
  burnedLabel: '慢跑',
};

const failures = [];
let passed = 0;

function record(name, error) {
  failures.push({ name, error: error && error.message ? error.message : String(error) });
}

function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (err) {
    record(name, err);
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    record(name, err);
  }
}

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

function nodeText(node) {
  return node && typeof node.textOf === 'function' ? node.textOf() : '';
}

function findButton(root, label) {
  return root.walk().find((n) => (n.tagName === 'button' || n.tagName === 'label') && n.textOf() === label);
}

function fireClick(node, extra = {}) {
  const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, target: node, currentTarget: node, ...extra };
  for (const fn of node.listeners.click || []) fn(event);
  return event;
}

function fireInput(node) {
  for (const fn of node.listeners.input || []) fn({ target: node, preventDefault() {}, stopPropagation() {} });
}

/** select 的 change：和 input 分开，视图里两件事的语义不同（类型换档要重建强度下拉）。 */
function fireChange(node) {
  for (const fn of node.listeners.change || []) fn({ target: node, preventDefault() {}, stopPropagation() {} });
}

/** 指针事件：rulerPicker 用 pointerdown/move/up 覆盖触摸与鼠标，这里按同一形状投递。 */
function firePointer(node, type, extra = {}) {
  const event = {
    type,
    clientX: 0,
    clientY: 0,
    button: 0,
    pointerId: 1,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
    target: node,
    ...extra,
  };
  for (const fn of node.listeners[type] || []) fn(event);
  return event;
}

function fireKey(node, key) {
  const event = {
    key,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
    target: node,
  };
  for (const fn of node.listeners.keydown || []) fn(event);
  return event;
}

/** 按 className 精确取节点（刻度尺里 .ruler__strip 也含 "ruler" 前缀，不能用 includes）。 */
function byClass(root, className) {
  return root.walk().filter((n) => String(n.className).split(/\s+/).includes(className));
}

/** SVG 的 class 走 setAttribute，不落在 className 上，只能读属性。 */
function byAttrClass(root, className) {
  return root.walk().filter((n) => String(n.getAttribute('class') || '').split(/\s+/).includes(className));
}

/**
 * 伪造 APK 内置桥：version() 报本地 4/1.3.0，checkUpdate 异步回调 __hmsUpdate，
 * installUpdate 只记录参数（真机由原生侧去下载安装）。
 */
function fakeBridge(remote, calls) {
  return {
    version: () => JSON.stringify({ versionCode: 4, versionName: '1.3.0' }),
    checkUpdate() {
      calls.push('checkUpdate');
      setTimeout(() => {
        const win = globalThis.window;
        if (typeof win.__hmsUpdate === 'function') win.__hmsUpdate(remote);
        else calls.push('no-handler');
      }, 0);
    },
    installUpdate(payload) { calls.push({ install: payload }); },
  };
}

/** PWA 里没有桥：连同我们挂的两个全局回调一起清掉。 */
function dropBridge() {
  const win = globalThis.window;
  delete win.HmsBridge;
  delete win.__hmsUpdate;
  delete win.__hmsUpdateProgress;
}

/** 假 localStorage（Map 支撑）：能观察「有没有被写」和「有没有被删」。 */
function makeStorageBag(bag) {
  return {
    getItem: (key) => (bag.has(key) ? bag.get(key) : null),
    setItem: (key, value) => { bag.set(key, String(value)); },
    removeItem: (key) => { bag.delete(key); },
  };
}

/**
 * 「重启应用」的模拟：清后台重开 = js/update.js 重新加载，模块级的「稍后」内存随之清零。
 * Node 的 ESM 缓存按 URL 走，换一个 query 就是一份全新的模块实例（模块级变量全部回到初值），
 * 这比手工给某个 reset 函数更接近真机：重启后没有谁还记得上次那个 versionCode。
 */
let restartSeq = 0;
const restartModule = () => import('../js/update.js?restart=' + (restartSeq += 1));

/** 文本里不能漏出 undefined / NaN——这是模板拼接最常见的线上事故。 */
function assertNoLeak(text, label) {
  assert.ok(text.length > 0, `${label} 渲染出空文本`);
  assert.ok(!/\bundefined\b/.test(text), `${label} 文本漏出 undefined：${text.slice(0, 160)}`);
  assert.ok(!/\bNaN\b/.test(text), `${label} 文本漏出 NaN：${text.slice(0, 160)}`);
}

/* ---------------- 最小 DOM ---------------- */

function createDom() {
  const makeStyle = () => {
    const bag = {};
    return new Proxy(bag, { get: (t, k) => (k in t ? t[k] : ''), set: (t, k, v) => { t[k] = v; return true; } });
  };

  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.childNodes = [];
      this.attributes = {};
      this.dataset = {};
      this.listeners = {};
      this.style = makeStyle();
      this.className = '';
      this.id = '';
      this.parentNode = null;
      this.value = '';
      this.placeholder = '';
      this.type = '';
      this.disabled = false;
      this.files = null;
      this._text = '';
    }

    get textContent() { return this._text; }
    set textContent(value) { this._text = String(value); this.childNodes = []; }

    appendChild(child) { this.childNodes.push(child); child.parentNode = this; return child; }
    // 设置页导出走 <a download>.click()：没有它，备份提醒的「导出」在假 DOM 里会抛。
    click() {
      for (const fn of this.listeners.click || []) fn({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
    }
    replaceChildren(...kids) { this.childNodes = []; for (const kid of kids) this.appendChild(kid); }
    // 更新提示条落在「今日页最顶部」：异步回调要插到 firstChild 之前。
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      const index = this.childNodes.indexOf(ref);
      if (index < 0) return this.appendChild(child);
      this.childNodes.splice(index, 0, child);
      child.parentNode = this;
      return child;
    }
    removeChild(child) { this.childNodes = this.childNodes.filter((x) => x !== child); return child; }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key] ?? null; }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((x) => x !== fn); }
    get firstChild() { return this.childNodes[0] || null; }

    // ui.toast 的收尾动画用 classList；没有它，2.4s 后的定时器会在套件结束后抛
    // uncaught 异常，把 `node tests/all.mjs` 的退出码变成 1。这里补齐最小实现。
    get classList() {
      const self = this;
      const current = () => self.className.split(/\s+/).filter(Boolean);
      const write = (names) => { self.className = names.join(' '); };
      return {
        add: (...names) => { const list = current(); for (const name of names) if (!list.includes(name)) list.push(name); write(list); },
        remove: (...names) => write(current().filter((name) => !names.includes(name))),
        contains: (name) => current().includes(name),
        toggle: (name, force) => {
          const list = current();
          const has = list.includes(name);
          const want = force === undefined ? !has : Boolean(force);
          if (want && !has) list.push(name);
          write(want ? list : list.filter((item) => item !== name));
          return want;
        },
      };
    }

    textOf() {
      return [this._text, ...this.childNodes.map((child) => (child.textOf ? child.textOf() : String(child)))]
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
    }

    walk(out = []) {
      out.push(this);
      for (const child of this.childNodes) if (child.walk) child.walk(out);
      return out;
    }
  }

  const body = new FakeNode('body');
  const documentListeners = {};
  const doc = {
    body,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (ns, tag) => new FakeNode(tag),
    createTextNode: (text) => { const n = new FakeNode('#text'); n.textContent = String(text); return n; },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener(type, fn) { (documentListeners[type] = documentListeners[type] || []).push(fn); },
    removeEventListener(type, fn) { documentListeners[type] = (documentListeners[type] || []).filter((x) => x !== fn); },
  };
  // 回归断言要数 document 级监听器（弹层被切页丢下时不能留下 keydown 泄漏）
  const listenerCount = (type) => (documentListeners[type] || []).length;
  return { FakeNode, body, doc, listenerCount };
}

/* ---------------- 最小 IndexedDB ---------------- */

function createIndexedDb() {
  const clone = (value) => (typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value)));
  const opened = [];

  class FakeRequest {
    constructor(tx, run) {
      this.tx = tx; this.result = undefined; this.error = null; this._run = run; this._ok = null; this._err = null;
      if (tx) tx.pending += 1;
      setTimeout(() => this.fire(), 0);
    }
    set onsuccess(fn) { this._ok = fn; }
    set onerror(fn) { this._err = fn; }
    fire() {
      try { this.result = this._run(); } catch (err) { this.error = err; if (this._err) this._err(); if (this.tx) this.tx.settle(); return; }
      if (this._ok) this._ok();
      if (this.tx) this.tx.settle();
    }
  }

  class FakeStore {
    constructor(name, options = {}) {
      this.name = name; this.keyPath = options.keyPath; this.autoIncrement = !!options.autoIncrement;
      this.data = new Map(); this.indexes = new Map(); this.seq = 0;
    }
    createIndex(name, keyPath) { this.indexes.set(name, { keyPath }); }
    // 真实 IDB 在 autoIncrement + keyPath 时会把生成的 key 回写到对象上，这里必须一致，
    // 否则同日两条记录会落到同一个 undefined 键上互相覆盖。
    nextKey(obj) {
      if (this.keyPath) {
        const existing = obj[this.keyPath];
        if (existing != null) return existing;
        if (this.autoIncrement) { this.seq += 1; obj[this.keyPath] = this.seq; return this.seq; }
        throw new Error('keyPath 为空且未启用 autoIncrement');
      }
      this.seq += 1;
      return this.seq;
    }
    getAll() { return [...this.data.values()].map(clone); }
    get(key) { const value = this.data.get(key); return value === undefined ? undefined : clone(value); }
    put(obj) { const key = this.nextKey(obj); this.data.set(key, clone(obj)); return key; }
    delete(key) { this.data.delete(key); }
    clear() { this.data.clear(); }
    index(name) {
      const def = this.indexes.get(name);
      if (!def) throw new Error(`没有索引 ${name}`);
      const self = this;
      return {
        get(value) { for (const row of self.data.values()) if (row[def.keyPath] === value) return clone(row); return undefined; },
        getAll(value) { return [...self.data.values()].filter((row) => row[def.keyPath] === value).map(clone); },
      };
    }
  }

  class FakeTransaction {
    constructor(stores, mode) {
      this.stores = stores; this.mode = mode; this.pending = 0; this.settled = false; this.oncomplete = null; this.onerror = null; this.onabort = null;
    // 真实 IDB 里「一个请求都没发」的写事务照样会提交并触发 oncomplete；
    // 不补这一条，零请求的写事务（db.loadAll 传空数组时就会出现）会永远挂着，
    // 整套用例会被静默截断：进程 0 退出、连汇总都不打印。
    setTimeout(() => {
      if (this.pending !== 0 || this.settled) return;
      this.settled = true;
      setTimeout(() => { if (this.oncomplete) this.oncomplete(); }, 0);
    }, 0);
    }
    objectStore(name) {
      const store = this.stores[name];
      if (!store) throw new Error(`没有 store ${name}`);
      const tx = this;
      return {
        getAll: () => new FakeRequest(tx, () => store.getAll()),
        // 真实 IDBObjectStore.count()：导出备份要用它给照片计数（dumpAll 里的 photoCount）。
        count: () => new FakeRequest(tx, () => store.data.size),
        get: (key) => new FakeRequest(tx, () => store.get(key)),
        put: (obj) => new FakeRequest(tx, () => store.put(obj)),
        delete: (key) => new FakeRequest(tx, () => { store.delete(key); }),
        clear: () => { store.clear(); return new FakeRequest(tx, () => undefined); },
        index: (indexName) => ({
          get: (value) => new FakeRequest(tx, () => store.index(indexName).get(value)),
          getAll: (value) => new FakeRequest(tx, () => store.index(indexName).getAll(value)),
        }),
      };
    }
    settle() {
      this.pending -= 1;
      if (this.pending <= 0 && !this.settled) {
        this.settled = true;
        setTimeout(() => { if (this.oncomplete) this.oncomplete(); }, 0);
      }
    }
    abort() { this.settled = true; }
  }

  class FakeDb {
    constructor(name, version) {
      this.name = name; this.version = version; this.stores = new Map();
      this.objectStoreNames = { contains: (name2) => this.stores.has(name2) };
      this.onversionchange = null;
    }
    createObjectStore(name, options = {}) { const created = new FakeStore(name, options); this.stores.set(name, created); return created; }
    transaction(names, mode) {
      const list = Array.isArray(names) ? names : [names];
      const scoped = {};
      for (const name of list) {
        if (!this.stores.has(name)) throw new Error(`NotFoundError: ${name}`);
        scoped[name] = this.stores.get(name);
      }
      return new FakeTransaction(scoped, mode);
    }
    close() {}
  }

  const indexedDB = {
    open(name, version) {
      const database = new FakeDb(name, version);
      opened.push(database);
      const request = { result: database, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      setTimeout(() => {
        try {
          if (request.onupgradeneeded) request.onupgradeneeded();
        } catch (err) {
          request.error = err;
          if (request.onerror) request.onerror();
          return;
        }
        setTimeout(() => { if (request.onsuccess) request.onsuccess(); }, 0);
      }, 0);
      return request;
    },
  };

  return { indexedDB, opened };
}

/* ---------------- 全局替换与还原 ---------------- */

function setGlobal(key, value) {
  if (value === undefined) { delete globalThis[key]; return; }
  globalThis[key] = value;
}

function snapshotGlobals() {
  return {
    document: globalThis.document,
    window: globalThis.window,
    Node: globalThis.Node,
    indexedDB: globalThis.indexedDB,
    fetch: globalThis.fetch,
  };
}

function restoreGlobals(snapshot) {
  for (const [key, value] of Object.entries(snapshot)) setGlobal(key, value);
}

/* ---------------- 种子数据 ---------------- */

async function seed() {
  const today = nutrition.localDateStr();
  await store.saveProfile({ nickname: '小林', sex: 'male', birthday: '1990-03-05', heightCm: 172, activity: 'light', weightTargetKg: 65 });
  await store.saveSettings({ apiKey: '', model: 'qwen-vl-max', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' });
  await store.logWeight({ date: today, weightKg: SEED.weightKg, bodyFatPct: 18.5, note: '空腹' });
  await store.logWeight({ date: nutrition.daysAgo(7), weightKg: 69.2 });
  await store.logMeal({
    date: today,
    slot: 'lunch',
    source: 'manual',
    items: [
      { name: '米饭', grams: 200, kcal: 232, carb: 51.8, protein: 5.2, fat: 0.6 },
      { name: '宫保鸡丁', grams: 150, kcal: 320, carb: 12, protein: 22, fat: 20 },
    ],
  });
  await store.logMeal({
    date: today,
    slot: 'breakfast',
    source: 'ai',
    items: [{ name: '鸡蛋', grams: 50, kcal: 72, carb: 0.6, protein: 6.3, fat: 5, confidence: 'high' }],
  });
  await store.logExercise({ date: today, type: 'jog', minutes: 30, kcalBurned: SEED.burned, note: SEED.burnedLabel });
  await store.addWater(today, SEED.water);
  return today;
}

/* ---------------- 入口 ---------------- */

export async function run() {
  // 同一进程里重复调用时按次计分，避免计数累加把闸门的数字搅浑。
  passed = 0;
  failures.length = 0;
  const snapshot = snapshotGlobals();
  const dom = createDom();
  const fakeIdb = createIndexedDb();
  let fetchCalls = 0;
  let urlSnapshot = null;
  const roots = new Map();

  const loadView = async (name) => {
    const mod = await import(`../views/${name}.js`);
    assert.equal(typeof mod.render, 'function', `views/${name}.js 缺少 render 导出`);
    return mod;
  };

  const renderView = async (name, options) => {
    const mod = await loadView(name);
    const root = new dom.FakeNode('div');
    if (options === undefined) await mod.render(root);
    else await mod.render(root, options);
    roots.set(name, root);
    return root;
  };

  try {
    setGlobal('document', dom.doc);
    setGlobal('window', {
      location: { hash: '' },
      history: { replaceState() {} },
      addEventListener() {},
      removeEventListener() {},
      scrollTo() {},
      setTimeout,
      clearTimeout,
      document: dom.doc,
      HMS: { navigate() {}, refresh: async () => {} },
    });
    setGlobal('Node', dom.FakeNode);
    setGlobal('indexedDB', fakeIdb.indexedDB);
    // 视图若要发请求会走 globalThis.fetch；这里让它计数并直接失败，便于断言「没有发请求」。
    setGlobal('fetch', async () => {
      fetchCalls += 1;
      throw new Error('测试环境不应发出网络请求');
    });
    // 导出下载用 Blob + createObjectURL；假 DOM 只关心调用链不抛异常。
    urlSnapshot = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = () => 'blob:hms-smoke';
    URL.revokeObjectURL = () => {};

    const today = await seed();

    // ---- 1. 七个视图在有数据时都要能渲染 ----
    await checkAsync('dashboard 渲染', async () => {
      const root = await renderView('dashboard');
      const text = nodeText(root);
      assert.ok(root.childNodes.length > 0, '根节点没有子元素');
      assertNoLeak(text, 'dashboard');
      // B03 结构：紧凑首屏 + 热量 / 宏量营养素与目标（合并原每日目标卡）/ 体重·饮水·运动只读摘要 / 近 7 日趋势。
      for (const needle of ['今日总览', '热量', '碳水', '蛋白质', '脂肪', '钠', '宏量营养素与目标', '近 7 日趋势', '体重', '饮水', '运动']) {
        assert.ok(text.includes(needle), `缺少「${needle}」`);
      }
      assert.ok(text.includes(SEED.weightKg.toFixed(1)), `缺少最新体重 ${SEED.weightKg}`);
      assert.ok(text.includes(String(SEED.intakeKcal)), `缺少当日摄入 ${SEED.intakeKcal} kcal`);
      // 当日摄入的粒度仍在：宏量营养素卡里的碳水/蛋白质/脂肪读数来自 daySummary.intake
      const macroCard = byClass(root, 'card').find((n) => n.textOf().includes('宏量营养素'));
      assert.ok(macroCard, '今日页没有「宏量营养素」卡');
      const macroText = macroCard.textOf();
      const shownSummary = await store.daySummary(nutrition.localDateStr());
      for (const [label, value] of [['碳水', shownSummary.intake.carb], ['蛋白质', shownSummary.intake.protein], ['脂肪', shownSummary.intake.fat]]) {
        assert.ok(macroText.includes(label + ' ' + Number(value).toFixed(1)), label + ' 摄取量没有出现在宏量营养素卡里：' + macroText);
      }
    });

    await checkAsync('weight 渲染', async () => {
      const root = await renderView('weight');
      const text = nodeText(root);
      assert.ok(root.childNodes.length > 0, '根节点没有子元素');
      assertNoLeak(text, 'weight');
      for (const needle of ['体重', '30 天趋势', '历史记录', 'BMI']) {
        assert.ok(text.includes(needle), `缺少「${needle}」`);
      }
      assert.ok(text.includes(SEED.weightKg.toFixed(1)), `缺少体重值 ${SEED.weightKg}`);
      // 两条记录 + 7 天前那条应体现在折线/历史里
      assert.ok(text.includes('kg'), '缺少单位 kg');
    });

    await checkAsync('food 渲染', async () => {
      const root = await renderView('food');
      const text = nodeText(root);
      assert.ok(root.childNodes.length > 0, '根节点没有子元素');
      assertNoLeak(text, 'food');
      for (const needle of ['拍照识别', '手动添加', '米饭', '当日合计', '午餐']) {
        assert.ok(text.includes(needle), `缺少「${needle}」`);
      }
      assert.ok(text.includes(String(SEED.intakeKcal)), `当日合计缺少数值 ${SEED.intakeKcal}`);
    });

    await checkAsync('exercise 渲染', async () => {
      const root = await renderView('exercise');
      const text = nodeText(root);
      assert.ok(root.childNodes.length > 0, '根节点没有子元素');
      assertNoLeak(text, 'exercise');
      for (const needle of ['记录运动', '今日合计', SEED.burnedLabel, String(SEED.burned)]) {
        assert.ok(text.includes(needle), `缺少「${needle}」`);
      }
    });

    await checkAsync('water 渲染', async () => {
      const root = await renderView('water');
      const text = nodeText(root);
      assert.ok(root.childNodes.length > 0, '根节点没有子元素');
      assertNoLeak(text, 'water');
      for (const needle of ['今日饮水', '自定义', '撤销', String(SEED.water)]) {
        assert.ok(text.includes(needle), `缺少「${needle}」`);
      }
    });

    await checkAsync('settings 渲染', async () => {
      const root = await renderView('settings');
      const text = nodeText(root);
      assert.ok(root.childNodes.length > 0, '根节点没有子元素');
      assertNoLeak(text, 'settings');
      // B07 二级菜单总览应列出全部 7 个分项
      for (const needle of ['账号与同步', '个人档案', '目标与作息', '识别设置', '外观', '数据与备份', '关于']) {
        assert.ok(text.includes(needle), `设置一级菜单缺少「${needle}」`);
      }
      const visionRoot = await renderView('settings', { section: 'vision' });
      assertNoLeak(nodeText(visionRoot), 'settings(vision)');
      assert.ok(nodeText(visionRoot).includes('视觉识别'), '识别子页缺少「视觉识别」');
      // API Key 必须是密码框（明文展示会在真机上被旁人看到）
      const keyInput = visionRoot.walk().find((n) => n.tagName === 'input' && (n.type === 'password' || n.attributes.type === 'password'));
      assert.ok(keyInput, 'API Key 输入框不是 type=password');
      const dataRoot = await renderView('settings', { section: 'data' });
      assertNoLeak(nodeText(dataRoot), 'settings(data)');
      for (const needle of ['导出 JSON', '清空所有健康数据']) {
        assert.ok(nodeText(dataRoot).includes(needle), `数据子页缺少「${needle}」`);
      }
    });

    await checkAsync('debug 渲染', async () => {
      const root = await renderView('debug');
      const text = nodeText(root);
      assert.ok(root.childNodes.length > 0, '根节点没有子元素');
      assertNoLeak(text, 'debug');
      for (const needle of ['自检', '运行自检（安全项）', '导出 → 清空 → 导入']) {
        assert.ok(text.includes(needle), `缺少「${needle}」`);
      }
    });

    // ---- 1.5 体重刻度尺：纯函数 / 拖动改值 / 单位切换 ----
    await checkAsync('刻度尺纯函数：snapToStep / valueFromDrag / rulerTicks', async () => {
      const ui = await import('../js/ui.js');

      // 吸附：非整倍数就近取整、边界 clamp、非法输入不抛异常、浮点尾巴不漏到显示
      assert.equal(ui.snapToStep(68.44, 0.1, 20, 300), 68.4);
      assert.equal(ui.snapToStep(181.28, 0.1, 20, 300), 181.3);
      assert.equal(ui.snapToStep(0, 0.1, 20, 300), 20, '低于下限应 clamp 到 min');
      assert.equal(ui.snapToStep(9999, 0.1, 20, 300), 300, '高于上限应 clamp 到 max');
      assert.equal(ui.snapToStep(-5, 0.2, 40, 600), 40);
      assert.equal(ui.snapToStep(Number.NaN, 0.2, 40, 600), 40, 'NaN 应回落到下限');
      assert.equal(String(ui.snapToStep(181.2, 0.2, 40, 600)), '181.2', '0.2 网格上不应出现浮点尾巴');

      // 拖动换算：向右拖（deltaPx > 0）数值变小，向左拖变大，拖过头 clamp 到边界
      const pull = (deltaPx, startValue = 181.2) => ui.valueFromDrag({ startValue, deltaPx, pxPerStep: 8, step: 0.2, min: 40, max: 600 });
      assert.equal(pull(0), 181.2);
      assert.equal(pull(80), 179.2, '右拖 10 格应减 2 斤');
      assert.equal(pull(-80), 183.2, '左拖 10 格应加 2 斤');
      assert.equal(pull(8000), 40, '右拖过头应 clamp 到 min');
      assert.equal(pull(-24000), 600, '左拖过头应 clamp 到 max');

      // 刻度分层：label 一定也是 major，首尾都在，网格值不带浮点尾巴
      const ticks = ui.rulerTicks({ min: 0, max: 10, step: 0.5, majorEvery: 2, labelEvery: 4 });
      assert.equal(ticks.length, 21);
      assert.deepEqual(ticks[0], { value: 0, kind: 'label' });
      assert.equal(ticks[1].kind, 'minor');
      assert.equal(ticks[2].kind, 'major');
      assert.equal(ticks[4].kind, 'label');
      assert.deepEqual(ticks[ticks.length - 1], { value: 10, kind: 'label' });
      const jinTicks = ui.rulerTicks({ min: 40, max: 42, step: 0.2, majorEvery: 10, labelEvery: 25 });
      assert.equal(jinTicks.length, 11);
      assert.equal(jinTicks[0].value, 40);
      assert.equal(jinTicks[0].kind, 'label');
      assert.equal(jinTicks[10].value, 42);
      assert.equal(jinTicks[10].kind, 'major');
    });

    await checkAsync('weight 刻度尺拖动改值，保存后库里是 kg', async () => {
      const root = await renderView('weight');
      const ruler = root.walk().find((n) => String(n.className).split(/\s+/).includes('ruler') && n.getAttribute('role') === 'slider');
      assert.ok(ruler, '体重录入没有渲染刻度尺（role=slider）');
      assert.ok(byClass(ruler, 'ruler__pointer').length === 1, '刻度尺缺少中心固定指针');
      assert.ok(byClass(ruler, 'ruler__label').length > 3, '刻度尺缺少数字标签');
      assert.ok(byClass(ruler, 'ruler__tick--major').length > 10, '刻度尺缺少 major 刻度线');

      const valueNode = () => root.walk().find((n) => String(n.className).split(/\s+/).includes('weight-value'));
      assert.ok(valueNode(), '没有大号体重数字');
      const before = Number(valueNode().textOf());
      assert.equal(before, SEED.weightKg, '大号数字没按最近一次体重初始化');

      // 刻度条位移必须与数值同步（kg：20 起、0.1/格、8px/格 → 68.4 = 3872px）
      const strip = byClass(ruler, 'ruler__strip')[0];
      assert.ok(strip, '刻度尺缺少刻度条容器');
      assert.equal(strip.style.transform, 'translate3d(-3872px, 0, 0)', '刻度条初始位移不对');
      const labelTexts = byClass(ruler, 'ruler__label').map((n) => n.textOf());
      assert.ok(labelTexts.includes('25') && labelTexts.includes('30'), `刻度数字标签不对：${labelTexts.slice(0, 6)}`);

      // 默认 kg：step 0.1、8px/格。左拖 80px = +1.0kg，再左拖到 -200（累计 400px）= +5.0kg
      firePointer(ruler, 'pointerdown', { clientX: 200 });
      firePointer(ruler, 'pointermove', { clientX: 120 });
      const mid = Number(valueNode().textOf());
      assert.ok(mid > before, `拖动中数字没有实时变大：${before} → ${mid}`);
      assert.equal(mid, 69.4, `拖动中数字应吸附到网格：${mid}`);
      firePointer(ruler, 'pointermove', { clientX: -200 });
      firePointer(ruler, 'pointerup', { clientX: -200 });
      assert.equal(Number(valueNode().textOf()), 73.4, '左拖 400px 应加 5.0kg');
      assert.equal(strip.style.transform, 'translate3d(-4272px, 0, 0)', '松手后刻度条位置没跟上数值');
      assert.equal(ruler.getAttribute('aria-valuenow'), '73.4', 'aria-valuenow 没跟上拖动');

      // 键盘可达：← 减一格
      fireKey(ruler, 'ArrowLeft');
      assert.equal(Number(valueNode().textOf()), 73.3, '← 应减一个 step');

      fireClick(findButton(root, '保存体重'));
      await tick(140);
      // B05：同日覆盖前弹出二次确认，确认后才落库并销毁弹层。
      const overwriteModal = dom.body.childNodes.find((n) => n.className === 'modal-backdrop');
      assert.ok(overwriteModal, '同日保存体重前应弹出覆盖确认');
      assert.ok(overwriteModal.textOf().includes('覆盖已有体重记录？'), `覆盖确认标题不对：${overwriteModal.textOf()}`);
      assert.ok(overwriteModal.textOf().includes('68.4') && overwriteModal.textOf().includes('73.3'), `覆盖确认应显示新旧数值：${overwriteModal.textOf()}`);
      fireClick(findButton(overwriteModal, '确认覆盖'));
      await tick(140);
      assert.equal(dom.body.childNodes.some((n) => n.className === 'modal-backdrop'), false, '确认覆盖后弹层应关闭');
      const summary = await store.daySummary(today);
      assert.ok(summary.weight, '保存后当日没有体重记录');
      assert.equal(summary.weight.weightKg, 73.3, '落库值应等于大号数字（kg）');
      assertNoLeak(nodeText(root), 'weight(拖动后)');
    });

    await checkAsync('体重单位切换往返不漂移，键盘输入按当前单位换算入库', async () => {
      const root = await renderView('weight');
      const valueNode = () => root.walk().find((n) => String(n.className).split(/\s+/).includes('weight-value'));
      const chip = byClass(root, 'unit-chip')[0];
      assert.ok(chip, '没有单位 chip');
      assert.equal(chip.textOf(), 'kg', '默认单位应是 kg');

      const kgBefore = Number(valueNode().textOf());
      assert.equal(kgBefore, 73.3, '应沿用上一条用例存的体重');

      fireClick(chip);
      await tick(160);
      assert.equal(chip.textOf(), '斤', '点一下应切到斤');
      assert.equal(Number(valueNode().textOf()), 146.6, '切到斤应按换算显示（73.3kg → 146.6斤）');
      assert.equal((await store.getSettings()).weightUnit, 'jin', '单位选择没有写进设置');

      fireClick(chip);
      await tick(160);
      assert.equal(chip.textOf(), 'kg', '再点一下应切回 kg');
      const kgAfter = Number(valueNode().textOf());
      assert.ok(Math.abs(kgAfter - kgBefore) <= 0.05, `kg→斤→kg 出现漂移：${kgBefore} → ${kgAfter}`);
      assert.equal((await store.getSettings()).weightUnit, 'kg', '切回后设置没同步');

      // 切到键盘输入，按「斤」录入 181.2 → 库里必须是 90.6 kg
      fireClick(chip);
      await tick(160);
      const toggle = byClass(root, 'keypad-toggle')[0];
      assert.ok(toggle, '没有切键盘输入的按钮');
      fireClick(toggle);
      await tick(60);
      const numberInput = root.walk().find((n) => n.tagName === 'input'
        && String(n.className).split(/\s+/).includes('weight-input'));
      assert.ok(numberInput, '切到键盘模式后没有数字输入框');
      assert.equal(Number(numberInput.value), 146.6, '键盘框没有按当前单位预填');

      numberInput.value = '181.2';
      fireInput(numberInput);
      assert.equal(Number(valueNode().textOf()), 181.2, '键盘输入没有同步到大号数字');

      fireClick(findButton(root, '保存体重'));
      await tick(140);
      const overwriteModal = dom.body.childNodes.find((n) => n.className === 'modal-backdrop');
      assert.ok(overwriteModal, '按斤同日覆盖保存前应弹出覆盖确认');
      assert.ok(overwriteModal.textOf().includes('146.6') && overwriteModal.textOf().includes('181.2'), `覆盖确认应显示斤单位新旧值：${overwriteModal.textOf()}`);
      fireClick(findButton(overwriteModal, '确认覆盖'));
      await tick(140);
      assert.equal(dom.body.childNodes.some((n) => n.className === 'modal-backdrop'), false, '确认覆盖后弹层应关闭');
      const summary = await store.daySummary(today);
      assert.equal(summary.weight.weightKg, 90.6, '181.2 斤应存成 90.6 kg');

      // 今日页体重卡也要按设置单位显示（差值同样换算：21.4kg → 42.8斤）
      const dash = await renderView('dashboard');
      const dashText = nodeText(dash);
      assert.ok(dashText.includes('181.2'), `dashboard 没有按斤显示最近体重：${dashText.slice(0, 160)}`);
      assert.ok(dashText.includes('42.8'), `dashboard 的 7 天差值没有换算：${dashText.slice(0, 160)}`);
      assert.ok(dashText.includes('斤'), 'dashboard 缺少单位文案');

      await store.saveSettings({ weightUnit: 'jin' }); // 直接改设置，验证「下次打开」的初始单位
      const reopened = await renderView('weight');
      const reopenedChip = byClass(reopened, 'unit-chip')[0];
      assert.equal(reopenedChip.textOf(), '斤', '重新打开时应沿用设置里的单位');
      const reopenedValue = reopened.walk().find((n) => String(n.className).split(/\s+/).includes('weight-value'));
      assert.equal(Number(reopenedValue.textOf()), 181.2, '重新打开时应按设置单位显示最近体重');

      await store.saveSettings({ weightUnit: 'kg' }); // 复原，别把单位状态漏给后续用例
    });

    // ---- 1.7 7 日均线：折线叠加一条虚线，且原有刻度尺/历史/目标不回退 ----
    await checkAsync('weight 7 日均线：多一条虚线 path，刻度尺与历史仍在', async () => {
      const weightView = await import('../views/weight.js');
      // 有效点不足时均线是假信号：全 null 不能画线，也不能出图例
      assert.equal(weightView.buildAvgPath([{ value: 68, avg: null }, { value: 68.4, avg: null }]), '', '均线全空时不应产出路径');
      assert.ok(weightView.buildAvgPath([{ value: 68, avg: null }, { value: 68.4, avg: 68.2 }, { value: 68.1, avg: 68.1 }]).includes('L'), '均线路径应有折线段');

      // 补几个更早的点，让 7 日窗口真正滚起来（只有 2 个点时窗口内 < 2 个有效点）
      for (let d = 10; d >= 3; d -= 1) await store.logWeight({ date: nutrition.daysAgo(d), weightKg: 70 + (d % 3) * 0.1 });

      const root = await renderView('weight');
      const text = nodeText(root);
      assertNoLeak(text, 'weight(均线)');
      for (const needle of ['7 日均线', '每日', '历史记录', '目标体重进度']) {
        assert.ok(text.includes(needle), `均线版体重页缺少「${needle}」`);
      }

      const avgPaths = byAttrClass(root, 'chart__line--avg');
      assert.equal(avgPaths.length, 1, `均线虚线 path 数量不对：${avgPaths.length}`);
      const d = avgPaths[0].getAttribute('d') || '';
      assert.ok(d.startsWith('M'), `均线 path 没有起点：${d.slice(0, 40)}`);
      assert.ok(d.includes('L'), '均线 path 只有单点，画不出趋势');
      assert.ok(avgPaths[0].getAttribute('stroke-dasharray'), '均线 path 没有 stroke-dasharray，不是虚线');
      assert.ok(byAttrClass(root, 'chart__line').length >= 1, '每日折线不见了');
      assert.equal(byClass(root, 'ruler').length, 1, '滑动刻度尺被回退了');
      assert.ok(byClass(root, 'unit-chip').length === 1, 'kg/斤 切换被回退了');
    });

    // ---- 1.8 备份提醒：days >= 7 出现，点导出后消失 ----
    await checkAsync('dashboard 备份提醒：days >= 7 出现，导出后消失', async () => {
      const dashboardView = await import('../views/dashboard.js');
      assert.equal(dashboardView.needsBackupReminder({ hasData: true, days: null }), true, '从未备份应提醒');
      assert.equal(dashboardView.needsBackupReminder({ hasData: true, days: 7 }), true, '满 7 天应提醒');
      assert.equal(dashboardView.needsBackupReminder({ hasData: true, days: 6 }), false, '不足 7 天不应提醒');
      assert.equal(dashboardView.needsBackupReminder({ hasData: false, days: 30 }), false, '没有数据时不该提醒');

      // 直接改 meta 里的备份时间，构造「已 8 天没备份」。
      // 取 8 天前的中午而不是 now-8*24h：有夏令时的时区也不会被整点差推到 7/9 天。
      const exportedAt = nutrition.parseDateStr(nutrition.daysAgo(8));
      exportedAt.setHours(12, 0, 0, 0);
      await db.setMeta('lastExportedAt', exportedAt.getTime());
      const root = await renderView('dashboard');
      const bar = root.walk().find((n) => String(n.className).split(/\s+/).includes('backup-bar'));
      assert.ok(bar, 'days >= 7 时今日页顶部没有备份提醒条');
      assert.ok(bar.textOf().includes('已 8 天没备份'), `提醒文案不对：${bar.textOf()}`);
      assertNoLeak(nodeText(root), 'dashboard(备份提醒)');

      // 关闭只作用于这一次：重画后仍会提醒，不会被记成「永不提醒」
      fireClick(findButton(bar, '×'));
      assert.ok(!root.walk().some((n) => String(n.className).split(/\s+/).includes('backup-bar')), '点关闭后提醒条没有消失');
      const again = await renderView('dashboard');
      const barAgain = again.walk().find((n) => String(n.className).split(/\s+/).includes('backup-bar'));
      assert.ok(barAgain, '关闭被持久化了：重画后不应还提醒');

      fireClick(findButton(barAgain, '导出'));
      await tick(320);
      assert.ok(!again.walk().some((n) => String(n.className).split(/\s+/).includes('backup-bar')), '导出成功后提醒条没有消失');
      const status = await store.exportStatus();
      assert.equal(status.days, 0, '导出后没有记下备份时间');

      // 设置页「数据与备份」子页也要能看到上次备份时间（状态是异步读的，等一拍再断言）
      const settingsRoot = await renderView('settings', { section: 'data' });
      await tick(120);
      const settingsText = nodeText(settingsRoot);
      assert.ok(settingsText.includes('上次备份：今天'), `设置页没有显示上次备份：${settingsText.slice(0, 260)}`);
    });

    // ---- 1.9 应用内更新提示条：纯函数 / 只在有桥时渲染 / 安装与进度 ----
    await checkAsync('更新纯函数：parseBridgeJson 容错、isNewer 严格大于、shouldPrompt 忽略已稍后', async () => {
      const update = await import('../js/update.js');

      assert.deepEqual(update.parseBridgeJson('{"versionCode":5,"versionName":"1.4.0"}'), { versionCode: 5, versionName: '1.4.0' });
      assert.deepEqual(update.parseBridgeJson({ versionCode: 5 }), { versionCode: 5 }, '对象输入应原样接受');
      for (const bad of [null, undefined, '', '   ', 'not json', '{"versionCode":', '[1,2]', 'null', '"更新"', 42, true]) {
        assert.equal(update.parseBridgeJson(bad), null, `非法输入应返回 null：${String(bad)}`);
      }

      assert.equal(update.isNewer(4, 5), true, '远端 code 更大才是新版');
      assert.equal(update.isNewer(5, 5), false, '等值不算新版本');
      assert.equal(update.isNewer(5, 4), false, '远端更旧不提示');
      assert.equal(update.isNewer(4, 'abc'), false, '非法数字不算新版');
      assert.equal(update.isNewer(undefined, 5), false, '本地版本未知时不瞎提示');

      assert.equal(update.shouldPrompt({ ok: true, versionCode: 5 }, 0), true);
      assert.equal(update.shouldPrompt({ ok: true, versionCode: 5 }, '5'), false, '点过「稍后」的同一版本不再提示');
      assert.equal(update.shouldPrompt({ ok: true, versionCode: 6 }, 5), true, '换新版应再次提示');
      assert.equal(update.shouldPrompt({ ok: false, error: '网络错误' }, 0), false, '失败结果不提示');
      assert.equal(update.shouldPrompt({ versionName: '1.4.0' }, 0), false, '缺 versionCode 不提示');
      assert.equal(update.shouldPrompt(null, 0), false);

      assert.equal(update.DISMISS_KEY, 'hms.update.dismissed', '「稍后」的存储键改名了');
      assert.equal(typeof update.createUpdateBanner, 'function');
      assert.equal(typeof update.initUpdateBanner, 'function');
    });

    await checkAsync('dashboard 更新条：无桥不渲染；有桥时渲染并跟随下载进度', async () => {
      const calls = [];
      const win = globalThis.window;
      dropBridge();

      // PWA：不渲染、不请求、也不留下全局回调
      const plain = await renderView('dashboard');
      await tick(60);
      assert.equal(byClass(plain, 'update-bar').length, 0, 'PWA（无桥）里不应出现更新条');
      assert.equal(win.__hmsUpdate, undefined, '无桥时不应挂 __hmsUpdate');
      assert.equal(win.__hmsUpdateProgress, undefined, '无桥时不应挂 __hmsUpdateProgress');

      win.HmsBridge = fakeBridge({
        ok: true,
        versionCode: 5,
        versionName: '1.4.0',
        notes: '修复备份导出时文件名重复的问题',
        // 原生 HmsBridge 回调里是 url；apkUrl 是任务书里的另一种叫法，两种都要原样透传。
        url: 'https://example.com/dist/HMS-latest.apk',
        apkUrl: 'https://example.com/dist/HMS-latest.apk',
        sha256: 'abc123',
        size: 1710227,
      }, calls);

      try {
        const root = await renderView('dashboard');
        await tick(80);
        const bar = byClass(root, 'update-bar')[0];
        assert.ok(bar, '有桥且版本更新时，今日页顶部没有更新条');
        assert.equal(byClass(root, 'update-bar').length, 1, '更新条重复渲染');
        assert.ok(bar.textOf().includes('发现新版本 1.4.0'), `更新条文案不对：${bar.textOf()}`);
        assert.ok(bar.textOf().includes('修复备份导出时文件名重复的问题'), `更新条缺少 notes 副文案：${bar.textOf()}`);
        assert.equal(calls.filter((c) => c === 'checkUpdate').length, 1, '一次渲染应只 checkUpdate 一次');
        assertNoLeak(nodeText(root), 'dashboard(更新条)');

        // 原生侧重复回调不该插出第二条
        win.__hmsUpdate({ ok: true, versionCode: 6, versionName: '1.9.9', apkUrl: 'https://example.com/x.apk', sha256: 'xxx' });
        assert.equal(byClass(root, 'update-bar').length, 1, '重复回调插出了第二条更新条');

        const install = findButton(bar, '立即更新');
        assert.ok(install, '更新条没有「立即更新」按钮');
        fireClick(install);
        assert.equal(install.disabled, true, '点「立即更新」后按钮应禁用');
        assert.equal(install.textOf(), '准备中…', `准备中状态文案不对：${install.textOf()}`);

        const installCall = calls.find((c) => c && typeof c === 'object' && c.install);
        assert.ok(installCall, '点「立即更新」没有调用 HmsBridge.installUpdate');
        const sent = JSON.parse(installCall.install);
        assert.equal(sent.apkUrl, 'https://example.com/dist/HMS-latest.apk', 'installUpdate 参数丢了 apkUrl');
        assert.equal(sent.url, 'https://example.com/dist/HMS-latest.apk', 'installUpdate 参数丢了 url（原生实际字段名）');
        assert.equal(sent.sha256, 'abc123', 'installUpdate 参数丢了 sha256');

        win.__hmsUpdateProgress({ state: 'downloading', percent: 42 });
        assert.ok(install.textOf().includes('42%'), `下载进度没有落到按钮上：${install.textOf()}`);
        win.__hmsUpdateProgress('{"state":"verifying"}');
        assert.equal(install.textOf(), '校验中…', '校验状态文案不对');
        win.__hmsUpdateProgress({ state: 'opening' });
        assert.equal(install.textOf(), '正在打开安装…', '安装状态文案不对');
        win.__hmsUpdateProgress({ state: 'error', message: '签名校验失败' });
        assert.equal(install.disabled, false, '出错后按钮应恢复可点');
        assert.equal(install.textOf(), '立即更新', '出错后按钮文案应恢复');
        assert.ok(
          dom.body.childNodes.some((n) => String(n.className).split(/\s+/).includes('toast') && n.textOf().includes('签名校验失败')),
          '出错后没有 toast 错误原因',
        );
      } finally {
        dropBridge();
      }
    });

    await checkAsync('dashboard 更新条：「稍后」只在本次运行内生效，同版本不再打扰，换新版再提示', async () => {
      const calls = [];
      const win = globalThis.window;
      const previousStorage = globalThis.localStorage;
      const bag = new Map();
      globalThis.localStorage = {
        getItem: (key) => (bag.has(key) ? bag.get(key) : null),
        setItem: (key, value) => { bag.set(key, String(value)); },
        removeItem: (key) => { bag.delete(key); },
      };
      win.HmsBridge = fakeBridge({ ok: true, versionCode: 5, versionName: '1.4.0', apkUrl: 'https://example.com/a.apk', sha256: 'aaa' }, calls);

      try {
        const root = await renderView('dashboard');
        await tick(80);
        const bar = byClass(root, 'update-bar')[0];
        assert.ok(bar, '更新条没有出现（「稍后」用例的前置）');

        fireClick(findButton(bar, '稍后'));
        await tick(20);
        // 修死路：「稍后」只对本次运行有效，绝不能再落盘成「这个版本我永远不要了」。
        assert.equal(bag.has('hms.update.dismissed'), false, '点「稍后」仍把 versionCode 写进 localStorage（会变成永久压制）');
        assert.equal(byClass(root, 'update-bar').length, 0, '点「稍后」后更新条没有消失');

        const again = await renderView('dashboard');
        await tick(80);
        assert.equal(byClass(again, 'update-bar').length, 0, '同一版本被「稍后」后不应再提示');

        // 换新版：versionCode 6 应重新提示，且不显示旧版本号
        win.HmsBridge = fakeBridge({ ok: true, versionCode: 6, versionName: '1.5.0', apkUrl: 'https://example.com/b.apk', sha256: 'bbb' }, calls);
        const newer = await renderView('dashboard');
        await tick(80);
        const newerBar = byClass(newer, 'update-bar')[0];
        assert.ok(newerBar, '换新版后没有再次提示');
        assert.ok(newerBar.textOf().includes('1.5.0'), `新版本文案不对：${newerBar.textOf()}`);
        assert.ok(!newerBar.textOf().includes('1.4.0'), `换新版后仍显示旧版本号：${newerBar.textOf()}`);

        // 本机已是最新（versionCode 相等）：不提示
        win.HmsBridge = fakeBridge({ ok: true, versionCode: 4, versionName: '1.3.0', apkUrl: 'https://example.com/c.apk', sha256: 'ccc' }, calls);
        const same = await renderView('dashboard');
        await tick(80);
        assert.equal(byClass(same, 'update-bar').length, 0, 'versionCode 相等时不应提示');

        // 桥报失败 / 非法 JSON：同样不渲染
        win.HmsBridge = fakeBridge({ ok: false, error: '检查更新失败' }, calls);
        const failed = await renderView('dashboard');
        await tick(80);
        assert.equal(byClass(failed, 'update-bar').length, 0, '桥返回 ok:false 时不应渲染更新条');
        win.HmsBridge = fakeBridge('not json', calls);
        const broken = await renderView('dashboard');
        await tick(80);
        assert.equal(byClass(broken, 'update-bar').length, 0, '桥返回非法 JSON 时不应渲染更新条');
      } finally {
        dropBridge();
        if (previousStorage === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = previousStorage;
      }
    });

    await checkAsync('更新条与备份提醒条同时存在，互不覆盖', async () => {
      const calls = [];
      const win = globalThis.window;
      win.HmsBridge = fakeBridge({ ok: true, versionCode: 7, versionName: '1.6.0', apkUrl: 'https://example.com/d.apk', sha256: 'ddd' }, calls);
      try {
        const exportedAt = nutrition.parseDateStr(nutrition.daysAgo(9));
        exportedAt.setHours(12, 0, 0, 0);
        await db.setMeta('lastExportedAt', exportedAt.getTime());

        const root = await renderView('dashboard');
        await tick(80);
        assert.equal(byClass(root, 'update-bar').length, 1, '更新条不见了');
        assert.equal(byClass(root, 'backup-bar').length, 1, '备份提醒条不见了');
        assert.ok(
          root.firstChild && String(root.firstChild.className).split(/\s+/).includes('update-bar'),
          `更新条没有贴在今日页最顶部：${String(root.firstChild && root.firstChild.className)}`,
        );
        assert.ok(byClass(root, 'backup-bar')[0].textOf().includes('已 9 天没备份'), '备份提醒文案被更新条影响');

        // 关掉更新条不影响备份提醒
        fireClick(findButton(byClass(root, 'update-bar')[0], '稍后'));
        await tick(20);
        assert.equal(byClass(root, 'backup-bar').length, 1, '关掉更新条后备份提醒也被带走了');
      } finally {
        dropBridge();
        await store.markExported();
      }
    });

    // ---- 1.11 「稍后」只对本次运行有效 + 设置页「检查更新」能就地更新（用户踩到的死路） ----
    await checkAsync('更新条「稍后」：不写 localStorage、同一次运行不再弹、重启（模块内存清零）后同一版本会再次提示', async () => {
      const update = await import('../js/update.js');
      const win = globalThis.window;
      const previousStorage = globalThis.localStorage;
      const bag = new Map();
      globalThis.localStorage = makeStorageBag(bag);
      const remote = { ok: true, versionCode: 5, versionName: '1.4.0', url: 'https://example.com/a.apk', sha256: 'aaa' };
      update.clearDismissed();
      win.HmsBridge = fakeBridge(remote, []);
      try {
        // (a) 同一次运行内：点过「稍后」就不再打扰
        const root = await renderView('dashboard');
        await tick(80);
        const bar = byClass(root, 'update-bar')[0];
        assert.ok(bar, '前置：更新条没有出现');
        fireClick(findButton(bar, '稍后'));
        await tick(20);
        assert.equal(byClass(root, 'update-bar').length, 0, '点「稍后」后更新条没有消失');
        assert.equal(update.readDismissed(), 5, '「稍后」没有记住本次运行内被跳过的 versionCode');
        assert.equal(bag.has(update.DISMISS_KEY), false, '「稍后」不应再写 localStorage');
        const again = await renderView('dashboard');
        await tick(80);
        assert.equal(byClass(again, 'update-bar').length, 0, '同一次运行内同一版本不应再次弹出');

        // (b) 重启（= js/update.js 重新加载，清后台重开就是这个效果）：同一版本必须再次提示
        const restarted = await restartModule();
        assert.equal(restarted.readDismissed(), 0, '重启后「稍后」状态没有归零');
        const freshRoot = new dom.FakeNode('div');
        win.HmsBridge = fakeBridge(remote, []);
        const mounted = await restarted.initUpdateBanner({ mount: (node) => { freshRoot.appendChild(node); } });
        await tick(80);
        assert.ok(mounted, '重启后 initUpdateBanner 没有产出更新条');
        assert.equal(byClass(freshRoot, 'update-bar').length, 1, '重启后同一版本的更新条没有再次出现（用户的核心诉求）');
        assert.ok(
          byClass(freshRoot, 'update-bar')[0].textOf().includes('发现新版本 1.4.0'),
          `重启后更新条文案不对：${byClass(freshRoot, 'update-bar')[0].textOf()}`,
        );
      } finally {
        update.clearDismissed();
        dropBridge();
        if (previousStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = previousStorage;
      }
    });

    await checkAsync('旧的持久化「稍后」（localStorage）读到就清掉，且不再永久压制同一版本', async () => {
      const update = await import('../js/update.js');
      const win = globalThis.window;
      const previousStorage = globalThis.localStorage;
      const bag = new Map();
      globalThis.localStorage = makeStorageBag(bag);
      update.clearDismissed();
      try {
        // 老用户的现场：上一版点过「稍后」，localStorage 里躺着 5
        bag.set(update.DISMISS_KEY, '5');
        const restarted = await restartModule();
        assert.equal(restarted.readDismissed(), 0, '旧 localStorage 的值仍在压制提示');
        assert.equal(bag.has(update.DISMISS_KEY), false, '旧 localStorage 键没有被清掉');

        bag.set(update.DISMISS_KEY, '5');
        win.HmsBridge = fakeBridge({ ok: true, versionCode: 5, versionName: '1.4.0', url: 'https://example.com/a.apk', sha256: 'aaa' }, []);
        const root = await renderView('dashboard');
        await tick(80);
        assert.equal(byClass(root, 'update-bar').length, 1, '旧 localStorage 残留把同一版本的提示永久压住了');
        assert.equal(bag.has(update.DISMISS_KEY), false, '渲染后旧键仍留在 localStorage');
      } finally {
        update.clearDismissed();
        dropBridge();
        if (previousStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = previousStorage;
      }
    });

    await checkAsync('旧的「稍后」脏数据：非数字/负数/Infinity/空白都不抛异常、不压制提示、并被清掉', async () => {
      const update = await import('../js/update.js');
      const previousStorage = globalThis.localStorage;
      const bag = new Map();
      globalThis.localStorage = makeStorageBag(bag);
      update.clearDismissed();
      try {
        for (const dirty of ['abc', '-5', '1e309', '   ', '0x10', 'NaN', '999999999999999999999999']) {
          bag.set(update.DISMISS_KEY, dirty);
          assert.doesNotThrow(() => update.readDismissed(), `脏值 ${dirty} 让读取抛异常`);
          assert.equal(update.readDismissed(), 0, `脏值 ${dirty} 变成了抑制状态`);
          assert.equal(bag.has(update.DISMISS_KEY), false, `脏值 ${dirty} 没有被清掉`);
          assert.equal(
            update.shouldPrompt({ ok: true, versionCode: 5 }, update.readDismissed()),
            true,
            `脏值 ${dirty} 压住了新版本提示`,
          );
        }
        // 隐私模式（Safari / 无痕）：localStorage 整个会抛，也不能把页面带崩
        globalThis.localStorage = {
          getItem() { throw new Error('SecurityError'); },
          setItem() { throw new Error('SecurityError'); },
          removeItem() { throw new Error('SecurityError'); },
        };
        assert.doesNotThrow(() => update.readDismissed(), 'localStorage 抛异常时读取不应炸');
        assert.equal(update.readDismissed(), 0, 'localStorage 抛异常时不应产生抑制状态');
      } finally {
        update.clearDismissed();
        if (previousStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = previousStorage;
      }
    });

    await checkAsync('设置页「检查更新」：发现新版就地渲染可点动作，并走与今日页「立即更新」同一个安装入口', async () => {
      const update = await import('../js/update.js');
      const win = globalThis.window;
      const previousStorage = globalThis.localStorage;
      const bag = new Map();
      globalThis.localStorage = makeStorageBag(bag);
      update.clearDismissed();
      const remote = {
        ok: true,
        versionCode: 5,
        versionName: '1.4.0',
        url: 'https://example.com/dist/HMS-latest.apk',
        apkUrl: 'https://example.com/dist/HMS-latest.apk',
        sha256: 'abc123',
      };
      try {
        // 先在今日页拿到「立即更新」真实发出去的参数，作为「同一条安装路径」的基准
        const dashCalls = [];
        win.HmsBridge = fakeBridge(remote, dashCalls);
        const dash = await renderView('dashboard');
        await tick(80);
        const dashBar = byClass(dash, 'update-bar')[0];
        assert.ok(dashBar, '前置：今日页更新条没有出现');
        fireClick(findButton(dashBar, '立即更新'));
        const dashInstall = dashCalls.find((c) => c && typeof c === 'object' && c.install);
        assert.ok(dashInstall, '前置：今日页「立即更新」没有调用 installUpdate');
        const dashPayload = JSON.parse(dashInstall.install);

        // 用户已经在今日页点过「稍后」——设置页必须能自己把这条路重新打开
        update.dismissVersion(5);
        const settingsCalls = [];
        win.HmsBridge = fakeBridge(remote, settingsCalls);
        const root = await renderView('settings', { section: 'about' });
        const checkBtn = findButton(root, '检查更新');
        assert.ok(checkBtn, '设置页没有「检查更新」按钮');
        fireClick(checkBtn);
        await tick(80);

        const action = byClass(root, 'update-check')[0];
        assert.ok(action, '设置页没有渲染更新结果区');
        assert.ok(action.textOf().includes('发现新版本 1.4.0'), `设置页没有显示发现的版本号：${action.textOf()}`);
        const installBtn = root.walk().find((n) => n.tagName === 'button' && n.textOf() === '下载并安装');
        assert.ok(installBtn, '设置页只报了个版本号，没有给出可点的「下载并安装」');
        assert.equal(update.readDismissed(), 0, '设置页发现新版后没有清掉「稍后」的抑制状态');

        fireClick(installBtn);
        const settingsInstall = settingsCalls.find((c) => c && typeof c === 'object' && c.install);
        assert.ok(settingsInstall, '点「下载并安装」没有调用 installUpdate');
        const settingsPayload = JSON.parse(settingsInstall.install);
        assert.deepEqual(settingsPayload, dashPayload, '设置页的安装参数与今日页「立即更新」不一致（不是同一条路径）');
        assert.equal(settingsPayload.url, 'https://example.com/dist/HMS-latest.apk', '设置页安装参数丢了 url');
        assert.equal(settingsPayload.sha256, 'abc123', '设置页安装参数丢了 sha256');
        assert.equal(installBtn.disabled, true, '点「下载并安装」后按钮应禁用（防连点重复下载）');
        assert.equal(installBtn.textOf(), '准备中…', `安装中的按钮文案不对：${installBtn.textOf()}`);

        // 抑制状态被清掉后，今日页应当重新弹出同一版本
        win.HmsBridge = fakeBridge(remote, []);
        const back = await renderView('dashboard');
        await tick(80);
        assert.equal(byClass(back, 'update-bar').length, 1, '设置页清掉抑制状态后，今日页仍不弹同一版本');
      } finally {
        update.clearDismissed();
        dropBridge();
        if (previousStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = previousStorage;
      }
    });

    await checkAsync('设置页「检查更新」：没有原生桥时不给死按钮，而是说清怎么更新（iOS / 浏览器）', async () => {
      const update = await import('../js/update.js');
      dropBridge();
      try {
        const root = await renderView('settings', { section: 'about' });
        fireClick(findButton(root, '检查更新'));
        await tick(40);
        const action = byClass(root, 'update-check')[0];
        assert.ok(action, '设置页没有渲染更新结果区');
        assert.equal(
          root.walk().some((n) => n.tagName === 'button' && n.textOf() === '下载并安装'),
          false,
          '没有桥时不应渲染「下载并安装」按钮（点了没反应）',
        );
        assert.ok(action.textOf().includes('刷新'), `网页版的更新指引没有告诉用户刷新：${action.textOf()}`);
        assert.equal(update.isInstallAvailable(), false, '没有桥时应判定安装不可用');
        assert.ok(
          update.webUpdateGuidance({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1' }).includes('Safari'),
          'iOS 的更新指引没有指向 Safari',
        );
        assert.ok(
          update.webUpdateGuidance({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) Safari/604.1' }).includes('刷新'),
          'iOS 的更新指引没有说刷新',
        );
        assert.ok(update.webUpdateGuidance({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }).includes('刷新'), '浏览器指引没有说刷新');

        // 有桥但没有 installUpdate（老原生壳）：照样报出新版本，但不给点不动的按钮
        const win = globalThis.window;
        win.HmsBridge = {
          version: () => JSON.stringify({ versionCode: 4, versionName: '1.3.0' }),
          checkUpdate() {
            setTimeout(() => {
              if (typeof win.__hmsUpdate === 'function') win.__hmsUpdate({ ok: true, versionCode: 5, versionName: '1.4.0' });
            }, 0);
          },
        };
        const root2 = await renderView('settings', { section: 'about' });
        fireClick(findButton(root2, '检查更新'));
        await tick(80);
        const action2 = byClass(root2, 'update-check')[0];
        assert.ok(action2.textOf().includes('发现新版本 1.4.0'), `没有 installUpdate 时仍应报出发现的版本：${action2.textOf()}`);
        assert.equal(
          root2.walk().some((n) => n.tagName === 'button' && n.textOf() === '下载并安装'),
          false,
          '安装入口不可用时不应渲染「下载并安装」',
        );
        assert.ok(action2.textOf().includes('刷新'), '安装入口不可用时没有给替代指引');
      } finally {
        dropBridge();
      }
    });

    await checkAsync('设置页「检查更新」：已是最新版本时如实提示，且不给安装按钮', async () => {
      const win = globalThis.window;
      const calls = [];
      win.HmsBridge = fakeBridge({ ok: true, versionCode: 4, versionName: '1.3.0' }, calls);
      try {
        const root = await renderView('settings', { section: 'about' });
        fireClick(findButton(root, '检查更新'));
        await tick(80);
        const action = byClass(root, 'update-check')[0];
        assert.ok(action.textOf().includes('已是最新版本'), `没有如实提示已是最新：${action.textOf()}`);
        assert.ok(action.textOf().includes('1.3.0'), `「已是最新」没有带上当前版本号：${action.textOf()}`);
        assert.equal(
          root.walk().some((n) => n.tagName === 'button' && n.textOf() === '下载并安装'),
          false,
          '已是最新时不应出现安装按钮',
        );
        assert.equal(calls.filter((c) => c === 'checkUpdate').length, 1, '一次点击应只 checkUpdate 一次');
        assertNoLeak(nodeText(root), 'settings(检查更新)');
      } finally {
        dropBridge();
      }
    });

    // ---- 更新清单多地址回退：CloudBase 主源 + GitHub Pages 回退 ----
    await checkAsync('更新清单多地址：web 层逐个尝试、首个成功即停、全失败报次数、清单坏了与断网可区分、超时不挂死', async () => {
      const update = await import('../js/update.js');
      const urls = ['https://cloudbase.example/version.json', 'https://pages.example/version.json'];
      // 本地 4 / 1.3.0；这里只给 version()、不给 checkUpdate —— 等于老壳子，检查走 web 层
      const bridge = { version: () => JSON.stringify({ versionCode: 4, versionName: '1.3.0' }) };
      const body = (payload) => ({ ok: true, status: 200, json: async () => payload });
      const good = body({ versionCode: 5, versionName: '1.4.0', apkUrl: 'https://example.com/x.apk', sha256: 'abc' });

      // 默认顺序：CloudBase（国内直连）在前，GitHub Pages 作回退；地址列表归一不受传参形状影响
      assert.equal(update.MANIFEST_URLS.length, 2, '默认清单地址数量不对');
      assert.ok(update.MANIFEST_URLS[0].includes('tcloudbaseapp.com'), `主源不是 CloudBase：${update.MANIFEST_URLS[0]}`);
      assert.ok(update.MANIFEST_URLS[1].includes('github.io'), `回退源不是 GitHub Pages：${update.MANIFEST_URLS[1]}`);
      assert.deepEqual(update.manifestUrls(), update.MANIFEST_URLS.slice(), '不传地址时没有用默认列表');
      assert.deepEqual(update.manifestUrls(' https://x.example/v.json '), ['https://x.example/v.json'], '单个地址字符串没有归一');

      // (a) 第一个地址失败 → 自动试第二个并成功
      const seen = [];
      const fallback = await update.checkForUpdate({
        bridge,
        urls,
        manifestTimeoutMs: 200,
        fetchImpl: async (url) => {
          seen.push(url);
          if (url === urls[0]) throw new Error('断网');
          return good;
        },
      });
      assert.equal(fallback.status, 'new', `第一个地址失败后没有采用第二个地址的清单：${JSON.stringify(fallback)}`);
      assert.deepEqual(seen, urls, '第一个地址失败后应继续试第二个地址');
      assert.equal(fallback.remote && fallback.remote.versionCode, 5, '回退后没有用上第二个地址的清单内容');
      assert.equal(fallback.attempts, 2, '成功结果没有记下试过几个地址');

      // (b) 第一个地址成功就不再试第二个（spy 断言只请求了 1 次）
      const spy = [];
      const primary = await update.checkForUpdate({
        bridge,
        urls,
        manifestTimeoutMs: 200,
        fetchImpl: async (url) => { spy.push(url); return good; },
      });
      assert.equal(primary.status, 'new', '第一个地址成功却被判成失败');
      assert.equal(spy.length, 1, '第一个地址已经成功，不应再请求第二个地址');
      assert.deepEqual(spy, [urls[0]], '请求顺序不是「先主源」');

      // (c) 全部失败 → 错误态，且错误信息里能看出试过几个地址
      const offline = await update.checkForUpdate({
        bridge,
        urls,
        manifestTimeoutMs: 200,
        fetchImpl: async () => { throw new Error('断网'); },
      });
      assert.equal(offline.status, 'error', `全部地址失败时 status 不是错误态：${JSON.stringify(offline)}`);
      assert.equal(offline.kind, 'network', '全部地址连不上时没有标成网络问题');
      assert.ok(String(offline.error).includes('已试 2 个地址'), `错误信息没有说清试过几个地址：${offline.error}`);
      assert.ok(String(offline.error).includes('网络不通'), `网络失败没有说「网络不通」：${offline.error}`);

      // (d) 清单内容不解析（坏 JSON / 缺 versionCode）与「网络不通」可区分
      const brokenJson = await update.checkForUpdate({
        bridge,
        urls,
        manifestTimeoutMs: 200,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }),
      });
      const noCode = await update.checkForUpdate({
        bridge,
        urls,
        manifestTimeoutMs: 200,
        fetchImpl: async () => body({ versionName: '1.4.0' }),
      });
      assert.equal(brokenJson.status, 'error', '坏 JSON 没有落成错误态');
      assert.equal(brokenJson.kind, 'manifest', '坏 JSON 没有被识别成清单内容问题');
      assert.equal(noCode.status, 'error', '缺 versionCode 的清单被当成了可用清单');
      assert.equal(noCode.kind, 'manifest', '缺 versionCode 没有被识别成清单内容问题');
      assert.ok(String(brokenJson.error).includes('版本清单内容不对'), `清单内容问题没有说清是清单：${brokenJson.error}`);
      assert.notEqual(brokenJson.error, offline.error, '「清单坏了」与「网络不通」给出同一句话，用户分不出该做什么');
      assert.equal(String(offline.error).includes('清单'), false, '网络失败被说成了清单问题');

      // (e) 已是最新：status=latest，能拿到本地版本号（设置页据此显示「当前 x.y.z」）
      const same = await update.checkForUpdate({
        bridge,
        urls,
        manifestTimeoutMs: 200,
        fetchImpl: async () => body({ versionCode: 4, versionName: '1.3.0' }),
      });
      assert.equal(same.status, 'latest', `清单版本等于本地版本时没有判成最新：${JSON.stringify(same)}`);
      assert.equal(same.local && same.local.versionName, '1.3.0', '最新结果里丢了本地版本号');

      // (f) 超时：注入永不 resolve 的 fetch，短超时内必须返回，不能挂死
      const startedAt = Date.now();
      const stuck = await update.checkForUpdate({
        bridge,
        urls,
        manifestTimeoutMs: 20,
        fetchImpl: () => new Promise(() => {}),
      });
      const waited = Date.now() - startedAt;
      assert.equal(stuck.status, 'timeout', `永不 resolve 的请求没有走超时路径：${JSON.stringify(stuck)}`);
      assert.ok(waited < 2000, `超时路径挂了 ${waited}ms 才返回`);
      assert.ok(String(stuck.error).includes('已试 2 个地址'), `超时信息没有说清试过几个地址：${stuck.error}`);
    });

    await checkAsync('设置页「检查更新」：失败文案分清「网络不通（已试 N 个地址）」与「清单内容不对」，已是最新绝不报检查失败', async () => {
      const win = globalThis.window;
      try {
        // 原生桥报网络不通：设置页要把「试过几个地址」显示出来，而不是笼统「检查失败」
        win.HmsBridge = fakeBridge({ ok: false, error: '网络不通，无法检查更新（已试 2 个地址）', kind: 'network', attempts: 2 }, []);
        const root = await renderView('settings', { section: 'about' });
        fireClick(findButton(root, '检查更新'));
        await tick(80);
        const action = byClass(root, 'update-check')[0];
        assert.ok(action, '设置页没有渲染更新结果区');
        assert.ok(action.textOf().includes('网络不通，无法检查更新（已试 2 个地址）'), `设置页没有把失败原因说具体：${action.textOf()}`);
        assert.equal(action.textOf().includes('检查失败'), false, '网络不通被笼统地说成了「检查失败」');
        assertNoLeak(nodeText(root), 'settings(网络不通)');

        // 清单内容不对：同一位置说的是「清单」而不是「网络」，两类失败不能混成一句
        win.HmsBridge = fakeBridge({ ok: false, error: '版本清单内容不对：缺少 versionCode（已试 2 个地址）', kind: 'manifest', attempts: 2 }, []);
        const root2 = await renderView('settings', { section: 'about' });
        fireClick(findButton(root2, '检查更新'));
        await tick(80);
        const action2 = byClass(root2, 'update-check')[0];
        assert.ok(action2.textOf().includes('版本清单内容不对'), `清单问题没有说成清单问题：${action2.textOf()}`);
        assert.equal(action2.textOf().includes('网络不通'), false, '清单问题被说成了网络问题');

        // 已是最新：显示当前版本，且不得出现「检查失败」
        win.HmsBridge = fakeBridge({ ok: true, latest: true, versionCode: 4, versionName: '1.3.0' }, []);
        const root3 = await renderView('settings', { section: 'about' });
        fireClick(findButton(root3, '检查更新'));
        await tick(80);
        const action3 = byClass(root3, 'update-check')[0];
        assert.ok(action3.textOf().includes('已是最新版本（当前 1.3.0）'), `已是最新时没有给出当前版本：${action3.textOf()}`);
        assert.equal(action3.textOf().includes('检查失败'), false, '已是最新却报了「检查失败」（用户看到的正是这个 bug）');

        // 老壳子（把「已是最新」当 ok:false 回传）：也不能落成「检查失败」
        win.HmsBridge = fakeBridge({ ok: false, error: '已是最新版本 1.3.0' }, []);
        const root4 = await renderView('settings', { section: 'about' });
        fireClick(findButton(root4, '检查更新'));
        await tick(80);
        const action4 = byClass(root4, 'update-check')[0];
        assert.ok(action4.textOf().includes('已是最新版本'), `老壳子的「已是最新」被当成了失败：${action4.textOf()}`);
        assert.equal(action4.textOf().includes('检查失败'), false, '老壳子的「已是最新」被报成了「检查失败」');
      } finally {
        dropBridge();
      }
    });

    // ---- 2. 手动添加整链：搜索 → 定克数 → 加入清单 → 落库 ----
    await checkAsync('food 手动添加链路', async () => {
      let root = roots.get('food');
      if (!root) root = await renderView('food');
      const before = await store.daySummary(today);

      const addButton = findButton(root, '手动添加');
      assert.ok(addButton, '找不到「手动添加」按钮');
      fireClick(addButton);
      await tick(120);

      const sheet = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop');
      assert.ok(sheet, '没有弹出手动添加层');
      const search = sheet.walk().find((n) => n.tagName === 'input' && (n.type === 'search' || n.attributes.type === 'search'));
      assert.ok(search, '没有搜索输入框');
      fireInput(search); // 空查询应给热门条目
      await tick(280);
      assert.ok(sheet.walk().some((n) => n.className === 'list__item pick-item'), '空查询没有给出热门食物');

      search.value = '米饭';
      fireInput(search);
      await tick(280);
      const hits = sheet.walk().filter((n) => n.className === 'list__item pick-item');
      assert.ok(hits.length > 0, '搜索「米饭」没有命中');
      fireClick(hits[0]);
      await tick(60);

      const grams = sheet.walk().find((n) => n.tagName === 'input' && (n.type === 'number' || n.attributes.type === 'number'));
      assert.ok(grams, '选中食物后没有克数输入框');
      grams.value = '150';
      fireInput(grams);
      const addToList = findButton(sheet, '加入清单');
      assert.ok(addToList, '没有「加入清单」按钮');
      fireClick(addToList);
      await tick(160);

      const draft = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop' && n.textOf().includes('确认食物'));
      assert.ok(draft, '没有进入可编辑清单');
      const saveButton = findButton(draft, '保存到当日');
      assert.ok(saveButton, '清单里没有保存按钮');
      fireClick(saveButton);
      await tick(320);

      const after = await store.daySummary(today);
      assert.equal(after.meals.length, before.meals.length + 1, '保存后餐次数没有增加');
      const saved = after.meals.find((meal) => (meal.items || []).some((item) => item.grams === 150));
      assert.ok(saved, '没有找到刚保存的 150g 条目');
      assert.equal(saved.source, 'manual', '手动添加的来源应记为 manual');
      assert.ok(after.intake.kcal > before.intake.kcal, '保存后当日摄入没有增加');
      assert.ok(!dom.body.childNodes.some((n) => n.className === 'sheet-backdrop'), '保存后弹层没有关闭');
      assert.equal(fetchCalls, 0, '手动添加不应发出网络请求');
    });

    // ---- 2.5 「整份是一道菜」：识别把一道菜拆成原料时一键还原 ----
    await checkAsync('food 整份是一道菜：2 项清单合并成 1 项', async () => {
      const foodView = await import('../views/food.js');
      const foodsMod = await import('../js/foods.js');
      // 数据侧还在补 kind，测试不能绑死某一条：优先真菜，退化为任意已知条目。
      const target = foodsMod.FOODS.find((f) => f.kind === 'dish') || foodsMod.FOODS.find((f) => f.name === '米饭');
      assert.ok(target, '食物库里找不到可用于合并的条目');

      const two = [
        { name: '鸡蛋', grams: 50, kcal: 72, carb: 0.8, protein: 6.7, fat: 4.4, confidence: 'high' },
        { name: '菠菜', grams: 100, kcal: 28, carb: 4.5, protein: 2.6, fat: 0.3 },
      ];
      const done = foodView.openDraftSheet(two, { date: today, source: 'ai', slot: 'lunch' });
      await tick(60);

      const draft = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop' && n.textOf().includes('识别结果'));
      assert.ok(draft, '没有弹出识别结果清单');
      const rows = () => draft.walk().filter((n) => n.className === 'list__item item-row');
      assert.equal(rows().length, 2, '识别清单应有 2 项');

      const mergeButton = findButton(draft, '整份是一道菜');
      assert.ok(mergeButton, '识别清单里没有「整份是一道菜」入口');
      fireClick(mergeButton);
      await tick(160);

      const pickSheet = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop' && n.textOf().includes('选一道菜'));
      assert.ok(pickSheet, '点击合并入口后没有打开选菜弹层');

      const search = pickSheet.walk().find((n) => n.tagName === 'input' && (n.type === 'search' || n.attributes.type === 'search'));
      assert.ok(search, '选菜弹层没有搜索框');
      search.value = target.name;
      fireInput(search);
      await tick(280);

      const hit = pickSheet.walk()
        .filter((n) => n.className === 'list__item pick-item')
        .find((n) => n.textOf().startsWith(target.name));
      assert.ok(hit, `搜索「${target.name}」没有命中`);
      fireClick(hit);
      await tick(60);

      const gramsInput = pickSheet.walk().find((n) => n.tagName === 'input' && (n.type === 'number' || n.attributes.type === 'number'));
      assert.ok(gramsInput, '选中食物后没有份量输入框');
      const grams = Number(gramsInput.value);
      assert.ok(grams > 0, '份量默认值不是正数');

      const useButton = findButton(pickSheet, '就用这道菜');
      assert.ok(useButton, '选菜弹层没有确认按钮');
      fireClick(useButton);
      await tick(120);

      const modal = dom.body.childNodes.find((n) => n.className === 'modal-backdrop');
      assert.ok(modal, '合并前没有二次确认');
      assert.ok(modal.textOf().includes(`当前 2 项将被替换成「${target.name}」`), `二次确认文案不对：${modal.textOf()}`);
      fireClick(findButton(modal, '替换'));
      await tick(120);

      assert.equal(rows().length, 1, '合并后清单应只剩 1 项');
      const expected = nutrition.scaleFood(target.per100g, grams);
      const mergedText = rows()[0].textOf();
      assert.ok(mergedText.includes(target.name), `合并后名称不是菜名：${mergedText}`);
      assert.ok(mergedText.includes(String(expected.kcal)), `合并后 kcal 不等于 scaleFood 结果 ${expected.kcal}：${mergedText}`);

      fireClick(findButton(draft, '保存到当日'));
      assert.equal(await done, 'saved', '保存后没有返回 saved');
      await tick(80);

      const summary = await store.daySummary(today);
      // 同一天可能已有别的同 foodId 记录（前一个用例刚存过米饭），只认最后写入的那条。
      const saved = summary.meals.filter((meal) => (meal.items || []).some((it) => it.foodId === target.id)).pop();
      assert.ok(saved, '落库后找不到合并出来的那一条');
      const item = saved.items.find((it) => it.foodId === target.id);
      assert.equal(item.name, target.name, '落库名称不是菜名');
      assert.equal(item.grams, grams, '落库克数不是选中的默认份量');
      assert.equal(item.kcal, expected.kcal, '落库 kcal 不等于 scaleFood 结果');
    });

    await checkAsync('food 手动清单同样能整份合并', async () => {
      const root = await renderView('food');
      fireClick(findButton(root, '手动添加'));
      await tick(140);

      const pickSheet = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop');
      assert.ok(pickSheet, '没有弹出手动添加层');
      const search = pickSheet.walk().find((n) => n.tagName === 'input' && (n.type === 'search' || n.attributes.type === 'search'));
      search.value = '鸡蛋';
      fireInput(search);
      await tick(280);
      const hit = pickSheet.walk().filter((n) => n.className === 'list__item pick-item')
        .find((n) => n.textOf().startsWith('鸡蛋'));
      assert.ok(hit, '搜索「鸡蛋」没有命中');
      fireClick(hit);
      await tick(60);
      fireClick(findButton(pickSheet, '加入清单'));
      await tick(160);

      const draft = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop' && n.textOf().includes('确认食物'));
      assert.ok(draft, '没有进入手动清单');
      const mergeButton = findButton(draft, '整份是一道菜');
      assert.ok(mergeButton, '手动清单里没有「整份是一道菜」入口');
      fireClick(mergeButton);
      await tick(160);

      const dishSheet = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop' && n.textOf().includes('选一道菜'));
      assert.ok(dishSheet, '手动清单点合并后没有打开选菜弹层');

      const dishSearch = dishSheet.walk().find((n) => n.tagName === 'input' && (n.type === 'search' || n.attributes.type === 'search'));
      dishSearch.value = '米饭';
      fireInput(dishSearch);
      await tick(280);
      const dishHit = dishSheet.walk().filter((n) => n.className === 'list__item pick-item')
        .find((n) => n.textOf().startsWith('米饭'));
      assert.ok(dishHit, '选菜弹层搜索「米饭」没有命中');
      fireClick(dishHit);
      await tick(60);
      fireClick(findButton(dishSheet, '就用这道菜'));
      await tick(120);
      const modal = dom.body.childNodes.find((n) => n.className === 'modal-backdrop');
      assert.ok(modal, '手动清单合并前没有二次确认');
      assert.ok(modal.textOf().includes('当前 1 项将被替换成「米饭」'), `二次确认文案不对：${modal.textOf()}`);
      fireClick(findButton(modal, '替换'));
      await tick(120);

      const rows = draft.walk().filter((n) => n.className === 'list__item item-row');
      assert.equal(rows.length, 1, '手动清单合并后应只剩 1 项');
      assert.ok(rows[0].textOf().includes('米饭'), `手动清单合并后名称不对：${rows[0].textOf()}`);

      // 收尾：关掉清单，不留残留弹层影响后续用例
      fireClick(findButton(draft, '×'));
      await tick(60);
      assert.ok(!dom.body.childNodes.some((n) => n.className === 'sheet-backdrop'), '关闭后仍有残留弹层');
    });

    await checkAsync('菜品优先展示并渲染「菜」徽标', async () => {
      const foodView = await import('../views/food.js');
      const dish = { id: 'test-dish', name: '菠菜炒鸡蛋', kind: 'dish', per100g: { kcal: 90, carb: 3, protein: 7, fat: 6 }, unit: { name: '1 盘', grams: 300 } };
      const ingredient = { id: 'test-egg', name: '鸡蛋', per100g: { kcal: 144, carb: 1.5, protein: 13.3, fat: 8.8 }, unit: { name: '1 个', grams: 50 } };

      const ordered = foodView.orderFoodsForPick([ingredient, dish]);
      assert.deepEqual(ordered.map((f) => f.id), ['test-dish', 'test-egg'], '菜品没有排到搜索结果前面');

      const row = foodView.renderPickRow(dish, () => {});
      const badge = row.walk().find((n) => String(n.className).includes('pill--dish'));
      assert.ok(badge, '菜品行没有「菜」徽标');
      assert.equal(badge.textOf(), '菜', '徽标文字不是「菜」');
      const plain = foodView.renderPickRow(ingredient, () => {});
      assert.ok(!plain.walk().some((n) => String(n.className).includes('pill--dish')), '原料行不该有「菜」徽标');

      assert.equal(foodView.pickDefaultGrams(dish), 300, '选中菜品时份量默认值应取 unit.grams');
      const detailText = row.textOf();
      assert.ok(detailText.includes('1 盘'), `搜索行没有显示单位名：${detailText}`);

      const merged = foodView.mergeToDish([ingredient, { name: '菠菜', grams: 100, kcal: 28 }], dish);
      const expected = nutrition.scaleFood(dish.per100g, 300);
      assert.equal(merged.length, 1, '合并后应只有 1 项');
      assert.equal(merged[0].name, '菠菜炒鸡蛋');
      assert.equal(merged[0].grams, 300);
      assert.equal(merged[0].foodId, 'test-dish');
      assert.equal(merged[0].kcal, expected.kcal, '合并数值没有走 nutrition.scaleFood');
      assert.equal(merged[0].carb, expected.carb);
    });

    await checkAsync('food.kind 缺失时按原料处理不抛异常', async () => {
      const foodView = await import('../views/food.js');
      const legacy = { id: 'legacy-food', name: '老数据食物', per100g: { kcal: 100, carb: 10, protein: 5, fat: 2 } };
      assert.equal(foodView.isDish(legacy), false, '缺 kind 应判定为原料');
      assert.equal(foodView.isDish(null), false);
      assert.doesNotThrow(() => foodView.renderPickRow(legacy, () => {}), '缺 kind 的行渲染抛异常');
      assert.equal(foodView.pickDefaultGrams(legacy), 100, '无单位的原料默认 100g');
      assert.equal(foodView.defaultDishGrams({ name: '无单位菜', kind: 'dish', per100g: {} }), 200, '菜无单位时默认 200g');

      const ordered = foodView.orderFoodsForPick([legacy, { id: 'd', name: '某菜', kind: 'dish', per100g: {} }]);
      assert.equal(ordered.length, 2);
      assert.equal(ordered[0].id, 'd');

      const merged = foodView.mergeToDish([{ name: '鸡蛋', grams: 50, kcal: 72 }], legacy);
      assert.equal(merged.length, 1, '旧数据也能合并');
      assert.equal(merged[0].name, '老数据食物');
      assert.equal(merged[0].grams, 200, '旧数据无 unit 时默认 200g');
      assert.equal(merged[0].kcal, nutrition.scaleFood(legacy.per100g, 200).kcal);
    });

    // ---- 2.6 常吃套餐：点 chip 记入当前日期对应餐次 ----
    await checkAsync('food 常吃套餐：点 chip 后当日餐次 +1，可删除', async () => {
      const foodView = await import('../views/food.js');
      // chip 上限 6 个；缺名字的脏套餐直接过滤
      assert.equal(foodView.visibleTemplates(Array.from({ length: 8 }, (_, i) => ({ id: String(i), name: `套餐${i}` }))).length, 6, '套餐 chip 最多显示 6 个');
      assert.equal(foodView.visibleTemplates([null, { id: 'x' }, { id: 'y', name: '有名字' }]).length, 1, '缺 name 的套餐应被过滤');

      const template = await store.saveMealTemplate({
        name: '测试午餐套餐',
        slot: 'lunch',
        items: [{ name: '套餐测试饭', grams: 150, kcal: 321, carb: 20, protein: 30, fat: 10 }],
      });
      assert.ok(template && template.id, 'saveMealTemplate 没有返回套餐');

      const root = await renderView('food');
      const chip = root.walk().find((n) => String(n.className).split(/\s+/).includes('tpl-chip__main'));
      assert.ok(chip, '日期条下方没有渲染常吃套餐 chip');
      assert.ok(chip.textOf().includes('测试午餐套餐'), `chip 没有显示套餐名：${chip.textOf()}`);
      assert.ok(chip.textOf().includes('321'), `chip 没有显示套餐总热量：${chip.textOf()}`);

      const before = await store.daySummary(today);
      fireClick(chip);
      await tick(220);
      const after = await store.daySummary(today);
      assert.equal(after.meals.length, before.meals.length + 1, '点套餐后餐次数没有 +1');
      const added = after.meals.filter((meal) => (meal.items || []).some((it) => it.name === '套餐测试饭')).pop();
      assert.ok(added, '落库后找不到套餐记入的条目');
      assert.equal(added.slot, 'lunch', '套餐没有记入它自己的餐次');
      assert.equal(after.intake.kcal, before.intake.kcal + 321, '热量没有按套餐累加');
      assert.ok(
        dom.body.childNodes.some((n) => String(n.className).split(/\s+/).includes('toast') && n.textOf().includes('已记入 · 测试午餐套餐')),
        '没有「已记入 · 套餐名」的 toast',
      );
      // 连点会产生多条：允许重复记入
      const reopened = await renderView('food');
      const chipAgain = reopened.walk().find((n) => String(n.className).split(/\s+/).includes('tpl-chip__main'));
      fireClick(chipAgain);
      await tick(220);
      assert.equal((await store.daySummary(today)).meals.length, after.meals.length + 1, '连点第二次没有产生新记录');

      // 删除套餐：二次确认后才真的删，无套餐时整块不渲染
      const forDelete = await renderView('food');
      const del = forDelete.walk().find((n) => String(n.className).split(/\s+/).includes('tpl-chip__del'));
      assert.ok(del, '套餐 chip 没有删除入口');
      fireClick(del);
      await tick(80);
      const modal = dom.body.childNodes.find((n) => n.className === 'modal-backdrop');
      assert.ok(modal, '删除套餐没有二次确认');
      fireClick(findButton(modal, '删除'));
      await tick(220);
      assert.equal((await store.getMealTemplates()).length, 0, '确认后套餐没有被删除');
      // 无套餐 + 当天 ≥2 餐：卡片改叫「整日套餐」，只留「把今天存为整日套餐」入口——
      // 那正是新用户要做的第一个动作，整块不渲染等于没有入口。
      const cleared = await renderView('food');
      assert.ok(!nodeText(cleared).includes('常吃套餐'), '没有套餐时不应再显示「常吃套餐」标题');
      assert.ok(nodeText(cleared).includes('整日套餐'), '无套餐但当天已有 ≥2 餐时应渲染整日套餐卡片');
      assert.ok(findButton(cleared, '把今天存为整日套餐'), '整日套餐卡片缺少存入口');
      assert.equal(byClass(cleared, 'tpl-chip').length, 0, '没有套餐时不该有 chip');
      // 无套餐 + 当天 <2 餐：整块不渲染（翻到前一天，那里一餐都没有）
      fireClick(findButton(cleared, '‹ 前一天'));
      await tick(300);
      assert.ok(!nodeText(cleared).includes('整日套餐'), '当天 <2 餐时不应渲染整日套餐卡片');
      assert.ok(!findButton(cleared, '把今天存为整日套餐'), '当天 <2 餐时不应出现存入口');
    });

    // ---- 2.65 存为套餐：草稿弹层起名 → 落库 → 饮食页出现 chip ----
    await checkAsync('food 存为套餐：草稿弹层起名后可在饮食页看到', async () => {
      const foodView = await import('../views/food.js');
      const done = foodView.openDraftSheet(
        [{ name: '番茄炒蛋', grams: 200, kcal: 210, carb: 8, protein: 12, fat: 14 }],
        { date: today, source: 'manual', slot: 'lunch' },
      );
      await tick(80);
      const draft = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop');
      assert.ok(draft, '没有弹出可编辑清单');
      const saveAsTemplate = findButton(draft, '存为套餐');
      assert.ok(saveAsTemplate, '草稿弹层缺少「存为套餐」入口');
      fireClick(saveAsTemplate);
      await tick(100);

      const nameSheet = dom.body.childNodes.filter((n) => n.className === 'sheet-backdrop').pop();
      assert.ok(nameSheet && nameSheet.textOf().includes('存为套餐'), '起名弹层没有打开');
      const nameInput = nameSheet.walk().find((n) => n.tagName === 'input' && n.type === 'text');
      assert.ok(nameInput, '起名弹层没有输入框');
      assert.equal(nameInput.value, '午餐套餐', `默认套餐名应按餐次建议：${nameInput.value}`);
      nameInput.value = '我的常吃套餐';
      fireClick(findButton(nameSheet, '保存套餐'));
      await tick(180);

      const saved = await store.getMealTemplates();
      assert.equal(saved.length, 1, '存为套餐后没有落库');
      assert.equal(saved[0].name, '我的常吃套餐', '落库的套餐名不对');
      assert.equal(saved[0].slot, 'lunch', '落库的餐次不对');
      assert.equal(saved[0].items[0].name, '番茄炒蛋', '落库的条目不对');

      const root = await renderView('food');
      assert.ok(nodeText(root).includes('我的常吃套餐'), '存完套餐后饮食页没有显示 chip');

      // 收尾：删套餐 + 关草稿，别把状态漏给后续用例
      await store.deleteMealTemplate(saved[0].id);
      fireClick(findButton(draft, '×'));
      await tick(60);
      assert.equal(await done, null, '关闭草稿应返回 null');
      assert.equal((await store.getMealTemplates()).length, 0, '收尾没有删掉套餐');
    });

    // ---- 2.7 最近吃过：点一下直接进份量编辑，默认克数取上次 ----
    await checkAsync('food 最近吃过：点一下进入份量编辑', async () => {
      const expected = await store.recentFoodItems(8);
      assert.ok(expected.length > 0, '种子数据下 recentFoodItems 为空');

      const root = await renderView('food');
      fireClick(findButton(root, '手动添加'));
      await tick(260);
      const sheet = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop');
      assert.ok(sheet, '没有弹出手动添加层');
      assert.ok(sheet.textOf().includes('最近吃过'), '手动添加层里没有「最近吃过」');
      // 默认折叠成一行：先点开折叠行，再看条目
      const head = sheet.walk().find((n) => String(n.className).split(/\s+/).includes('recent-head'));
      assert.ok(head, '最近吃过没有折叠行');
      fireClick(head);

      const rows = sheet.walk().filter((n) => String(n.className).split(/\s+/).includes('recent-item'));
      assert.equal(rows.length, expected.length, `最近吃过的条数不对：${rows.length} / ${expected.length}`);
      assert.ok(rows[0].textOf().includes(expected[0].name), `第一条不是最近吃的：${rows[0].textOf()}`);
      assert.ok(rows[0].textOf().includes(expected[0].lastDate), '没有显示上次日期');

      fireClick(rows[0]);
      await tick(80);
      const grams = sheet.walk().find((n) => n.tagName === 'input' && (n.type === 'number' || n.attributes.type === 'number'));
      assert.ok(grams, '点最近吃过没有进入份量编辑');
      assert.equal(Number(grams.value), Number(expected[0].item.grams), '默认克数不是上次的克数');
      assert.ok(sheet.textOf().includes(String(expected[0].item.kcal)), `份量预览没有按上次的营养值算：${sheet.textOf().slice(0, 160)}`);

      // 改克数后加入清单：数值按比例缩放，落到可编辑清单里
      grams.value = String(Number(expected[0].item.grams) * 2);
      fireInput(grams);
      fireClick(findButton(sheet, '加入清单'));
      await tick(160);
      const draft = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop' && n.textOf().includes('确认食物'));
      assert.ok(draft, '最近吃过后没有进入可编辑清单');
      const row = draft.walk().find((n) => String(n.className).split(/\s+/).includes('item-row'));
      assert.ok(row && row.textOf().includes(expected[0].name), '清单里没有最近吃过的条目');
      fireClick(findButton(draft, '×'));
      await tick(80);
    });

    // ---- 2.75 手动添加层：搜索框在最上，「最近吃过」折成一行 ----
    await checkAsync('food 手动添加层：搜索框在「最近吃过」之前', async () => {
      const root = await renderView('food');
      fireClick(findButton(root, '手动添加'));
      await tick(260);
      const sheet = dom.body.childNodes.filter((n) => n.className === 'sheet-backdrop').pop();
      assert.ok(sheet, '没有弹出手动添加层');

      const nodes = sheet.walk();
      const search = nodes.find((n) => n.tagName === 'input' && (n.type === 'search' || n.attributes.type === 'search'));
      const head = nodes.find((n) => String(n.className).split(/\s+/).includes('recent-head'));
      assert.ok(search, '手动添加层没有搜索框');
      assert.ok(head, '最近吃过没有折叠行');
      assert.ok(nodes.indexOf(search) < nodes.indexOf(head), '搜索框在 DOM 中不在「最近吃过」之前');
      assert.ok(head.textOf().includes('最近吃过'), `折叠行文案不对：${head.textOf()}`);
      assert.ok(/最近吃过 \(\d+\)/.test(head.textOf()), `折叠行没有条数：${head.textOf()}`);

      fireClick(findButton(sheet, '×'));
      await tick(60);
      assert.ok(!dom.body.childNodes.some((n) => n.className === 'sheet-backdrop'), '收尾时搜索弹层没关掉');
    });

    // ---- 2.76 最近吃过：默认折叠成一行，点开出现条目，再点收起 ----
    await checkAsync('food 最近吃过：默认折叠一行，点开出现条目，再点收起', async () => {
      const expected = await store.recentFoodItems(8);
      assert.ok(expected.length > 0, '种子数据下 recentFoodItems 为空');

      const root = await renderView('food');
      fireClick(findButton(root, '手动添加'));
      await tick(260);
      const sheet = dom.body.childNodes.filter((n) => n.className === 'sheet-backdrop').pop();
      assert.ok(sheet, '没有弹出手动添加层');

      const rows = () => sheet.walk().filter((n) => String(n.className).split(/\s+/).includes('recent-item'));
      const head = sheet.walk().find((n) => String(n.className).split(/\s+/).includes('recent-head'));
      assert.ok(head, '最近吃过没有折叠行');
      assert.equal(head.getAttribute('aria-expanded'), 'false', '最近吃过默认不是折叠状态');
      assert.equal(rows().length, 0, '折叠时不应渲染条目');

      fireClick(head);
      assert.equal(head.getAttribute('aria-expanded'), 'true', '点开后没有展开态');
      assert.equal(rows().length, expected.length, `展开后的条数不对：${rows().length} / ${expected.length}`);
      assert.ok(head.textOf().includes('▲'), `展开后没有可见的状态提示：${head.textOf()}`);

      fireClick(head);
      assert.equal(rows().length, 0, '再点一次没有收起');
      assert.ok(head.textOf().includes('▼'), `收起后没有回到折叠态：${head.textOf()}`);

      fireClick(findButton(sheet, '×'));
      await tick(60);
    });

    // ---- 2.78 搜索 boost：最近添加过的食物排在前面（history first） ----
    /** 当前最上层的手动添加层（本段用例在 3.x 的 topSheet 之前，直接按 body 取）。 */
    const lastSheet = () => dom.body.childNodes.filter((n) => String(n.className).split(/\s+/).includes('sheet-backdrop')).pop() || null;
    /** 搜索结果行的食物名（renderPickRow 把名字放在 .strong 里）。 */
    const pickRowName = (row) => {
      const strong = byClass(row, 'strong')[0];
      return strong ? strong.textOf() : '';
    };
    const pickItemNames = (sheet) => byClass(sheet, 'pick-item').map(pickRowName);
    const openPickSheetForTest = async () => {
      const root = await renderView('food');
      const btn = findButton(root, '手动添加');
      assert.ok(btn, '找不到「手动添加」按钮');
      fireClick(btn);
      await tick(320);
      const sheet = lastSheet();
      assert.ok(sheet, '没有弹出手动添加层');
      return sheet;
    };
    const typeSearch = async (sheet, keyword) => {
      const input = sheet.walk().find((n) => n.tagName === 'input' && (n.type === 'search' || n.attributes.type === 'search'));
      assert.ok(input, '手动添加层没有搜索框');
      input.value = keyword;
      fireInput(input);
      await tick(320);
    };

    await checkAsync('food 连选两项后继续搜索再关闭，餐次、克数和未保存的清单保持不变', async () => {
      const before = (await store.daySummary(today)).meals.length;
      const sheet = await openPickSheetForTest();
      for (const [name, grams] of [['米饭', 150], ['鸡蛋', 50]]) {
        await typeSearch(sheet, name);
        const row = byClass(sheet, 'pick-item').find(n => pickRowName(n) === name);
        assert.ok(row, name + ' 未匹配');
        fireClick(row);
        const field = byClass(sheet, 'portion-detail')[0].walk().find(n => n.tagName === 'input');
        field.value = String(grams);
        fireInput(field);
        fireClick(findButton(sheet, '加入并继续'));
      }
      const review = byClass(sheet, 'basket-review')[0];
      assert.ok(review.textOf().includes('2 项'));
      fireClick(review);
      await tick(180);
      const draft = lastSheet();
      draft.walk().find(n => n.tagName === 'select').value = 'dinner';
      fireClick(findButton(draft, '继续添加'));
      await tick(160);
      fireClick(findButton(lastSheet(), '×'));
      await tick(180);
      const restored = lastSheet();
      assert.ok(restored.textOf().includes('米饭') && restored.textOf().includes('鸡蛋'));
      assert.equal(restored.walk().find(n => n.tagName === 'input').value, '150');
      assert.equal(restored.walk().find(n => n.tagName === 'select').value, 'dinner');
      fireClick(findButton(restored, '×'));
      await tick(90);
      assert.equal((await store.daySummary(today)).meals.length, before);
    });

    await checkAsync('food 搜索缺项：点按才估算，确认份量后保存，同名复用不再请求', async () => {
      const previousFetch = globalThis.fetch;
      const settings = await store.getSettings();
      let calls = 0, saved;
      const name = '测试专用无馅大饼甲乙';
      try {
        globalThis.fetch = async () => {
          calls++;
          const per100g = { kcal: 260, carb: 50, protein: 9, fat: 3, sodium: 270 };
          return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ per100g }) } }] }) };
        };
        await store.saveSettings({ apiKey: 'test-only' });
        const sheet = await openPickSheetForTest();
        await typeSearch(sheet, name);
        assert.equal(calls, 0);
        fireClick(findButton(sheet, 'AI 估算营养'));
        await tick(100);
        assert.equal(calls, 1);
        const grams = sheet.walk().find(n => n.tagName === 'input' && (n.type === 'number' || n.attributes.type === 'number'));
        grams.value = '150';
        fireInput(grams);
        assert.ok(sheet.textOf().includes('390 kcal'));
        fireClick(findButton(sheet, '加入清单'));
        await tick(160);
        const draft = dom.body.childNodes.find(n => n.className === 'sheet-backdrop' && n.textOf().includes('确认食物'));
        assert.ok(draft.textOf().includes('AI 估算'));
        fireClick(findButton(draft, '保存到当日'));
        await tick(300);
        saved = (await store.daySummary(today)).meals.find(m => m.items.some(item => item.name === name));
        assert.ok(saved.items[0].aiEstimated);
        assert.equal(saved.items[0].kcal, 390);
        assert.equal(saved.items[0].sodium, 405);
        assert.equal(saved.items[0].fiber, undefined);
        const again = await openPickSheetForTest();
        await typeSearch(again, name);
        const reuse = again.walk().find(n => n.tagName === 'button' && n.textOf().includes('用上次的估算'));
        fireClick(reuse);
        assert.ok(again.textOf().includes('390 kcal'));
        assert.equal(calls, 1);
        fireClick(findButton(again, '×'));
        await tick(80);
      } finally {
        globalThis.fetch = previousFetch;
        await store.saveSettings(settings);
        if (saved) await store.deleteMeal(saved.id);
      }
    });

    await checkAsync('food 手动添加层：搜索时最近吃过的食物排在前面（boost）', async () => {
      const foodsMod = await import('../js/foods.js');
      const foodView = await import('../views/food.js');
      const recentName = '豆腐皮';
      const baseline = foodView.orderFoodsForPick(foodsMod.searchFoods('豆腐', 20)).map((f) => f.name);
      assert.ok(baseline.includes('豆腐干') && baseline.includes(recentName), '前置条件不成立：豆腐搜索结果里没有豆腐干/豆腐皮');
      assert.ok(baseline.indexOf('豆腐干') < baseline.indexOf(recentName), '前置条件不成立：豆腐皮本来就排在豆腐干前面：' + baseline.slice(0, 12).join('|'));

      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [{ name: recentName, grams: 100, kcal: 300, carb: 10, protein: 20, fat: 15 }] });
      try {
        const sheet = await openPickSheetForTest();
        const recent = (await store.recentFoodItems(8)).map((e) => e.name);
        assert.ok(recent.includes(recentName), '最近吃过的名字里没有刚记的条目：' + recent.join('|'));

        await typeSearch(sheet, '豆腐');
        const names = pickItemNames(sheet);
        const expected = foodView.orderFoodsForPick(foodsMod.searchFoods('豆腐', 20, { boost: recent })).map((f) => f.name);
        assert.deepEqual(names, expected, '搜索结果没有按最近吃过的 boost 排序：' + names.slice(0, 12).join('|'));
        assert.ok(names.indexOf(recentName) >= 0, '搜索结果里找不到最近吃过的「豆腐皮」');
        assert.ok(names.indexOf(recentName) < names.indexOf('豆腐干'),
          `最近吃过的「豆腐皮」没有排到「豆腐干」前面：${names.slice(0, 12).join('|')}`);

        // 空搜索走既有逻辑：热门口径不因 boost 变化
        await typeSearch(sheet, '');
        assert.deepEqual(pickItemNames(sheet), foodView.orderFoodsForPick(foodsMod.searchFoods('', 20)).map((f) => f.name),
          '空搜索被 boost 影响了（应完全走既有逻辑）');
        fireClick(findButton(sheet, '×'));
        await tick(80);
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 手动添加层：recentFoodItems 抛错时搜索照常（降级为不 boost）', async () => {
      const foodsMod = await import('../js/foods.js');
      const foodView = await import('../views/food.js');
      const root = await renderView('food');
      await db.getAll('meals'); // 先确保连接指向当前库
      const dbName = db.getDbName();
      const openedDb = fakeIdb.opened.filter((d) => d.name === dbName).pop();
      assert.ok(openedDb, '假 IDB 里没有当前库');
      const mealsStore = openedDb.stores.get('meals');
      assert.ok(mealsStore, '当前库没有 meals store');
      // 把 meals 表摘掉：recentFoodItems() 会真的 reject（不是 mock 出来的异常）
      openedDb.stores.delete('meals');
      try {
        fireClick(findButton(root, '手动添加'));
        await tick(320);
        const sheet = lastSheet();
        assert.ok(sheet, '最近吃过读不到时手动添加层没打开');
        assert.equal(nodeText(sheet).includes('最近吃过'), false, '最近吃过读不到时不该渲染折叠行');
        await typeSearch(sheet, '豆腐');
        const names = pickItemNames(sheet);
        assert.ok(names.length > 0, '降级后搜索结果空了');
        assert.deepEqual(names, foodView.orderFoodsForPick(foodsMod.searchFoods('豆腐', 20)).map((f) => f.name),
          'recentFoodItems 抛错后搜索结果被影响（应降级为完全不加 boost）');
        fireClick(findButton(sheet, '×'));
        await tick(80);
      } finally {
        openedDb.stores.set('meals', mealsStore);
      }
    });

    // ---- 2.77 今日餐次：用户要求从今日页移除（餐次列表只在饮食页）。
    // 原断言是「默认折成一行，点开出现逐餐行」，现在折叠行本身不存在了 —— 这是需求变更：
    // 断言翻成「今日页没有折叠行 / 没有逐餐列表」，同时在饮食页把同一批餐次钉住（数据没丢）。
    await checkAsync('dashboard 今日页不再有餐次折叠块；餐次数据在饮食页完整可读', async () => {
      const summary = await store.daySummary(today);
      assert.ok(summary.meals.length >= 2, '当天餐次不足，无法验证餐次数据的去留');

      const root = await renderView('dashboard');
      const dashText = nodeText(root);
      assert.equal(byClass(root, 'meal-fold').length, 0, '今日页仍在渲染餐次折叠行');
      assert.equal(byClass(root, 'meal-fold__list').length, 0, '今日页仍在渲染逐餐列表');
      assert.ok(!dashText.includes('今日餐次'), '今日页仍留着「今日餐次」标题：' + dashText.slice(0, 240));
      assert.ok(!findButton(root, '去记录'), '今日页仍留着餐次块的「去记录」按钮');

      // 数据层没动：同一批餐次在饮食页照常可读（逐餐 + 条目名 + 热量）
      const foodRoot = await renderView('food');
      const foodText = nodeText(foodRoot);
      for (const meal of summary.meals) {
        const label = { breakfast: '早餐', lunch: '午餐', dinner: '晚餐', snack: '加餐' }[meal.slot];
        assert.ok(foodText.includes(label), '饮食页缺少「' + label + '」餐次：' + foodText.slice(0, 200));
        for (const item of (Array.isArray(meal.items) ? meal.items : [])) {
          assert.ok(foodText.includes(item.name), '饮食页缺少条目「' + item.name + '」');
        }
      }
      const foodRows = byClass(foodRoot, 'list__item');
      assert.ok(foodRows.length >= summary.meals.length, '饮食页的条目行数少于当天餐次条目数：' + foodRows.length);
    });

    // ---- 2.775 用户决策（结构变更）：今日页三块删除后的完整验收 ----
    // 删掉的是**今日页上的展示**；数据层与专页一个字不动。这一组断言两件事：
    // ① 今日页上确实没有饮水 / 运动 / 今日餐次，也没有留下孤立标题；
    // ② 同一批数据在饮水页 / 运动页 / 饮食页照常可读（跨页一致性）。
    const cardTitlesOf = (root) => byClass(root, 'card').map((card) => {
      const head = card.childNodes.find((n) => n && String(n.className).split(/\s+/).includes('card__head'));
      const title = head ? head.walk().find((n) => String(n.className).split(/\s+/).includes('card__title')) : null;
      return title ? title.textOf() : '';
    }).filter(Boolean);

    await checkAsync('dashboard 结构变更：饮水 / 运动 / 今日餐次三块在今日页确实不存在，且没有孤立标题', async () => {
      const summary = await store.daySummary(today);
      assert.ok(summary.meals.length >= 2, '前置：当天至少两餐，才能证明餐次块的消失不是「没菜所以不渲染」');
      assert.ok(summary.exercises.length >= 1, '前置：当天有运动记录，才能证明运动块的消失不是「没数据所以不渲染」');
      assert.ok(Number(summary.water) > 0, '前置：当天有水量，才能证明饮水块的消失不是「没数据所以不渲染」');

      const root = await renderView('dashboard');
      const text = nodeText(root);

      // ① B03 卡片骨架：3 张主卡（热量 / 宏量营养素与目标 / 近 7 日趋势）+ 3 个只读摘要小卡（体重 / 饮水 / 运动），无今日餐次与孤立标题
      const titles = cardTitlesOf(root);
      for (const banished of ['饮水', '运动', '今日餐次']) {
        assert.ok(!titles.includes(banished), '今日页仍有一张标题为「' + banished + '」的卡：' + titles.join(' | '));
      }
      assert.deepEqual(titles, ['热量', '宏量营养素与目标', '近 7 日趋势'],
        '今日页主卡片清单变了（B03 骨架：热量 / 宏量营养素与目标 / 近 7 日趋势）：' + titles.join(' | '));
      const miniIds = byClass(root, 'dash-mini-card').map((n) => n.getAttribute('data-card-id'));
      assert.deepEqual(miniIds, ['weight', 'water', 'training'], '只读摘要条应包含体重 / 饮水 / 运动：' + miniIds.join(','));

      // ② 写入口与旧餐次特征仍不许出现在今日页（饮水 1000 ml 只读摘要卡允许展示）
      for (const gone of ['今日餐次', '去饮水页', '+250 ml', '去记录']) {
        assert.ok(!text.includes(gone), '今日页仍出现「' + gone + '」：' + text.slice(0, 300));
      }
      assert.equal(byClass(root, 'meal-fold').length, 0, '今日页仍有一个折叠行（今日餐次的折叠开关）');
      const recordBtns = root.walk().filter((n) => n.tagName === 'button' && n.textOf() === '记录');
      assert.equal(recordBtns.length, 0, '首页保持只读，不应出现直接写入口按钮「记录」，实测 ' + recordBtns.length);

      // ③ 没有孤立标题：每张卡都有正文，每个标题都不落单
      for (const card of byClass(root, 'card')) {
        const body = card.childNodes.filter((n) => n && !String(n.className).split(/\s+/).includes('card__head'));
        assert.ok(body.length > 0, '今日页有一张只有标题没有正文的卡：' + card.textOf().slice(0, 120));
      }
      // ④ 页面不留空白：卡片之间没有空节点
      for (const child of root.childNodes) {
        if (child && child.tagName && child.tagName !== '#text') {
          assert.ok(String(child.className).split(/\s+/).length > 0, '今日页根节点上挂着无类名的空节点');
        }
      }
    });

    await checkAsync('跨页一致性：被今日页删掉的三块，数据仍在饮水页 / 运动页 / 饮食页各自可读可写', async () => {
      const summary = await store.daySummary(today);
      const goals = await store.getGoals();
      const waterTarget = Number(goals.waterMl) || 2000;

      // 饮水页：水量读数 + 加量入口 + 目标
      const waterRoot = await renderView('water');
      const waterText = nodeText(waterRoot);
      assert.ok(waterText.includes('今日饮水'), '饮水页没有「今日饮水」：' + waterText.slice(0, 160));
      assert.ok(waterText.includes(String(Number(summary.water))), '饮水页读不到当日水量 ' + summary.water);
      assert.ok(waterText.includes(String(waterTarget)), '饮水页读不到目标水量 ' + waterTarget);
      assert.ok(findButton(waterRoot, '+250'), '饮水页没有 +250 按钮（写入口丢了）');

      // 运动页：今日合计（当日消耗）+ 记录入口
      const exerciseRoot = await renderView('exercise');
      const exerciseText = nodeText(exerciseRoot);
      assert.ok(exerciseText.includes('今日合计'), '运动页没有「今日合计」：' + exerciseText.slice(0, 160));
      assert.ok(exerciseText.includes(String(Math.round(Number(summary.burned) || 0))),
        '运动页读不到当日消耗 ' + summary.burned);
      assert.ok(findButton(exerciseRoot, '保存运动'), '运动页没有「保存运动」入口（写入口丢了）');

      // 饮食页：逐餐 + 当日合计
      const foodRoot = await renderView('food');
      const foodText = nodeText(foodRoot);
      assert.ok(foodText.includes('当日合计'), '饮食页没有「当日合计」：' + foodText.slice(0, 160));
      for (const meal of summary.meals) {
        for (const item of (Array.isArray(meal.items) ? meal.items : [])) {
          assert.ok(foodText.includes(item.name), '饮食页读不到条目「' + item.name + '」');
        }
      }
    });

    // ---- 2.78 整日套餐 chip：点一下把 meals 里每一餐都记入当天 ----
    await checkAsync('food 整日套餐 chip：点一下把每一餐都记入当天', async () => {
      const dayTpl = await store.saveDayTemplate({
        name: '测试整日套餐',
        meals: [
          { slot: 'breakfast', items: [{ name: '整日早餐蛋', grams: 50, kcal: 78, carb: 1, protein: 6, fat: 5 }] },
          { slot: 'lunch', items: [{ name: '整日午餐饭', grams: 200, kcal: 260, carb: 58, protein: 5, fat: 1 }] },
          { slot: 'dinner', items: [{ name: '整日晚餐菜', grams: 150, kcal: 180, carb: 8, protein: 12, fat: 10 }] },
        ],
      });
      assert.ok(dayTpl && dayTpl.id, 'saveDayTemplate 没有返回套餐');

      const root = await renderView('food');
      const chip = byClass(root, 'tpl-chip__main').find((n) => n.textOf().includes('测试整日套餐'));
      assert.ok(chip, '饮食页没有渲染整日套餐 chip');
      assert.ok(chip.textOf().includes('518'), `chip 没有显示总热量：${chip.textOf()}`);
      assert.ok(chip.textOf().includes('早+午+晚'), `chip 没有显示餐次副标题：${chip.textOf()}`);

      const before = await store.daySummary(today);
      fireClick(chip);
      await tick(260);
      const after = await store.daySummary(today);
      assert.equal(after.meals.length, before.meals.length + 3, '整日套餐没有按 meals 数量增加餐次');
      assert.equal(after.intake.kcal, before.intake.kcal + 518, '整日套餐的热量没有全部累加');
      for (const [slot, name] of [['breakfast', '整日早餐蛋'], ['lunch', '整日午餐饭'], ['dinner', '整日晚餐菜']]) {
        const hit = after.meals.filter((m) => m.slot === slot && (m.items || []).some((it) => it.name === name)).pop();
        assert.ok(hit, `整日套餐没有把 ${slot} 记入当天`);
      }
      assert.ok(
        dom.body.childNodes.some((n) => String(n.className).split(/\s+/).includes('toast') && n.textOf().includes('已记入 3 餐 · 测试整日套餐')),
        '没有「已记入 3 餐 · 套餐名」的 toast',
      );

      await store.deleteMealTemplate(dayTpl.id);
      assert.equal((await store.getMealTemplates()).length, 0, '收尾没有删掉整日套餐');
    });

    // ---- 2.79 把今天存为整日套餐：不足 2 餐给提示，足够时落库为 kind=day ----
    await checkAsync('food 把今天存为整日套餐：不足时提示，足够时落库', async () => {
      await store.saveMealTemplate({
        name: '入口测试套餐',
        slot: 'snack',
        items: [{ name: '入口测试坚果', grams: 20, kcal: 120, carb: 3, protein: 4, fat: 10 }],
      });

      // 不足 2 餐：切到没有任何记录的昨天，点入口只提示、不弹命名表单
      const root = await renderView('food');
      fireClick(findButton(root, '‹ 前一天'));
      await tick(200);
      const entry = findButton(root, '把今天存为整日套餐');
      assert.ok(entry, '套餐卡片头没有「把今天存为整日套餐」入口');
      fireClick(entry);
      await tick(140);
      assert.ok(
        dom.body.childNodes.some((n) => String(n.className).split(/\s+/).includes('toast') && n.textOf().includes('今天还没有足够的餐次可存')),
        '当天餐次不足时没有给提示',
      );
      assert.equal((await store.getMealTemplates()).length, 1, '当天餐次不足时不应写入整日套餐');

      // 足够 2 餐：今天的饮食页 → 命名弹层 → 落库
      const todayRoot = await renderView('food');
      const entryToday = findButton(todayRoot, '把今天存为整日套餐');
      assert.ok(entryToday, '今天的饮食页没有整日套餐入口');
      fireClick(entryToday);
      await tick(140);
      const nameSheet = dom.body.childNodes.filter((n) => n.className === 'sheet-backdrop').pop();
      assert.ok(nameSheet && nameSheet.textOf().includes('存为整日套餐'), '没有打开整日套餐命名弹层');
      const input = nameSheet.walk().find((n) => n.tagName === 'input' && n.type === 'text');
      assert.ok(input, '命名弹层没有输入框');
      assert.equal(input.value, '工作日常餐', `整日套餐的默认名不对：${input.value}`);
      fireClick(findButton(nameSheet, '保存套餐'));
      await tick(240);

      const saved = (await store.getMealTemplates()).filter((t) => t.kind === 'day');
      assert.equal(saved.length, 1, '足够餐次时没有落库整日套餐');
      assert.equal(saved[0].name, '工作日常餐', '落库的整日套餐名不对');
      assert.ok(saved[0].meals.length >= 2, `整日套餐的餐次不足 2：${saved[0].meals.length}`);
      const slots = saved[0].meals.map((m) => m.slot);
      assert.ok(slots.includes('breakfast') && slots.includes('lunch'), `当天餐次没有按 slot 分组：${slots.join('/')}`);

      // 收尾：删掉两个套餐，别把状态漏给后续用例
      for (const t of await store.getMealTemplates()) await store.deleteMealTemplate(t.id);
      assert.equal((await store.getMealTemplates()).length, 0, '收尾没有删掉套餐');
    });

    // ---- 3. 无 API Key：走「去设置」引导，绝不发请求 ----
    await checkAsync('food 无 API Key 时给引导且不发请求', async () => {
      const root = await renderView('food');
      const text = nodeText(root);
      assert.ok(text.includes('未配置 Key'), '没有显示未配置 Key 的提示');
      assertNoLeak(text, 'food(无 Key)');

      const camera = findButton(root, '拍照识别');
      assert.ok(camera, '找不到拍照入口');
      const fileInput = camera.walk().find((n) => n.tagName === 'input' && (n.type === 'file' || n.attributes.type === 'file'));
      assert.ok(fileInput, '拍照入口里没有 file input');
      assert.equal(fileInput.attributes.capture, 'environment', 'file input 缺少 capture=environment');

      const event = fireClick(camera);
      assert.ok(event.defaultPrevented, '无 Key 时没有阻止打开文件选择器');
      await tick(80);

      const sheet = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop' && n.textOf().includes('还没配置识别服务'));
      assert.ok(sheet, '无 Key 时没有弹出引导');
      assert.ok(sheet.textOf().includes('去配置识别'), '引导里缺少「去配置识别」');
      assert.ok(sheet.textOf().includes('先手动添加'), '引导里缺少「先手动添加」');
      assert.equal(fetchCalls, 0, '无 Key 时不应发出任何网络请求');

      const cancel = findButton(sheet, '取消');
      if (cancel) fireClick(cancel);
      await tick(40);
    });

    // ---- 3.5 份量单位：详情层 chip / 无单位退化 / 搜索行主单位 / 已存条目参照 ----
    await checkAsync('food 份量单位 chip：点第二个后克数=grams、预览随之变化', async () => {
      const foodView = await import('../views/food.js');
      const fake = {
        id: 'test-multi-unit',
        name: '测试鸡腿',
        per100g: { kcal: 200, carb: 0, protein: 20, fat: 12 },
        units: [
          { name: '1 只（去皮，去骨）', grams: 90 },
          { name: '1 只（带骨）', grams: 120 },
        ],
      };
      const panel = foodView.renderPortionDetail(fake, {});
      const chips = byClass(panel, 'portion-chip--unit');
      assert.equal(chips.length, 2, `应渲染 2 个单位 chip，实际 ${chips.length}`);
      assert.ok(chips[0].textOf().includes('1 只（去皮，去骨）'), `chip 缺少单位名：${chips[0].textOf()}`);
      assert.ok(chips[0].textOf().includes('90g'), `chip 没写明这个单位多少克：${chips[0].textOf()}`);
      assert.ok(chips[1].textOf().includes('120g'), `第二个 chip 没写明克数：${chips[1].textOf()}`);
      assert.ok(panel.textOf().includes('1 拳 ≈ 150g · 1 掌心 ≈ 100g · 1 汤匙 ≈ 15g'), '缺少目测参考文案');

      const input = panel.walk().find((n) => n.tagName === 'input' && n.type === 'number');
      assert.ok(input, '详情层没有克数输入框');
      assert.equal(Number(input.value), 90, '默认克数应取第一个单位');
      const preview = () => byClass(panel, 'portion-preview')[0].textOf();
      assert.ok(chips[0].className.split(/\s+/).includes('is-active'), '默认 chip 没有选中态');

      const before = preview();
      fireClick(chips[1]);
      assert.equal(Number(input.value), 120, '点 chip 后克数输入框没有填成该单位的 grams');
      assert.ok(chips[1].className.split(/\s+/).includes('is-active'), '点击后第二个 chip 没有选中态');
      assert.ok(!chips[0].className.split(/\s+/).includes('is-active'), '旧 chip 的选中态没撤掉');
      const after = preview();
      assert.notEqual(after, before, '热量预览没有随单位变化');
      assert.ok(after.includes(String(nutrition.scaleFood(fake.per100g, 120).kcal)), `预览热量不对：${after}`);

      // 手动改克数：选中态跟随输入，不留错挂的 chip
      input.value = '90';
      fireInput(input);
      assert.ok(chips[0].className.split(/\s+/).includes('is-active'), '手动改回 90g 后第一个 chip 应重新选中');
    });

    await checkAsync('food 无 units 食物：不渲染 chip 区且不抛异常', async () => {
      const foodView = await import('../views/food.js');
      const legacy = { id: 'test-no-unit', name: '无单位食物', per100g: { kcal: 100, carb: 10, protein: 5, fat: 2 } };
      let panel;
      assert.doesNotThrow(() => { panel = foodView.renderPortionDetail(legacy, {}); }, '无 units 的食物渲染详情抛异常了');
      assert.equal(byClass(panel, 'portion-units').length, 0, '无 units 时不应渲染 chip 区');
      assert.equal(byClass(panel, 'portion-chip').length, 0, '无 units 时不应有任何 chip');
      const input = panel.walk().find((n) => n.tagName === 'input' && n.type === 'number');
      assert.ok(input, '无 units 时克数输入框不见了');
      assert.equal(Number(input.value), 100, '无 units 的原料默认 100g');
      input.value = '150';
      assert.doesNotThrow(() => fireInput(input), '无 units 时手动改克数抛异常');
      assert.ok(byClass(panel, 'portion-preview')[0].textOf().includes('150'), '无 units 时预览没有按克数换算');

      assert.deepEqual(foodView.unitsOf(legacy), [], '无 units 的 unitsOf 应返回空数组');
      assert.equal(foodView.itemUnitHint({ foodId: 'test-no-unit', grams: 100 }), '', '无单位条目不应给参照');
      assert.doesNotThrow(() => foodView.renderPickRow(legacy, () => {}), '无 units 的搜索行渲染抛异常');
    });

    await checkAsync('food 搜索行显示主单位（foodUnits[0]），且只占元信息一行', async () => {
      const foodView = await import('../views/food.js');
      const fake = {
        id: 'test-row-unit',
        name: '测试多单位饭',
        per100g: { kcal: 116, carb: 25.9, protein: 2.6, fat: 0.3 },
        units: [{ name: '1 碗', grams: 200 }, { name: '1 大碗', grams: 320 }],
      };
      const row = foodView.renderPickRow(fake, () => {});
      const text = row.textOf();
      assert.ok(text.includes('1 碗 ≈ 200g'), `搜索行没有主单位文案：${text}`);
      assert.ok(!text.includes('1 大碗'), '搜索行只应显示主单位，不该平铺全部单位');
      assert.equal(byClass(row, 'list__item--meta').length, 1, '主单位应并进元信息一行，避免撑高行高');
      const plain = foodView.renderPickRow({ id: 'test-row-plain', name: '无单位食物', per100g: { kcal: 100 } }, () => {});
      assert.ok(!plain.textOf().includes('≈'), '无单位食物的搜索行不应显示份量参照');

      // 真实搜索链路：库里有单位的食物，结果行同样带主单位
      const foodsMod = await import('../js/foods.js');
      const target = foodsMod.FOODS.find((f) => f && f.name && foodView.unitsOf(f).length);
      assert.ok(target, '食物库里找不到带单位的食物');
      const unit = foodView.unitsOf(target)[0];
      const root = await renderView('food');
      fireClick(findButton(root, '手动添加'));
      await tick(160);
      const sheet = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop');
      assert.ok(sheet, '没有弹出手动添加层');
      const search = sheet.walk().find((n) => n.tagName === 'input' && (n.type === 'search' || n.attributes.type === 'search'));
      search.value = target.name;
      fireInput(search);
      await tick(280);
      const hit = sheet.walk().filter((n) => n.className === 'list__item pick-item')
        .find((n) => n.textOf().startsWith(target.name));
      assert.ok(hit, `搜索「${target.name}」没有命中`);
      assert.ok(hit.textOf().includes(`${unit.name} ≈ ${unit.grams}g`), `搜索结果行没有主单位：${hit.textOf()}`);
      fireClick(findButton(sheet, '×'));
      await tick(60);
      assert.ok(!dom.body.childNodes.some((n) => n.className === 'sheet-backdrop'), '收尾时搜索弹层没关掉');
    });

    await checkAsync('food 已保存条目：接近单位才显示 ≈1 碗，差距大不显示', async () => {
      const foodView = await import('../views/food.js');
      const foodsMod = await import('../js/foods.js');
      const single = foodsMod.FOODS.find((f) => f && f.name && foodView.unitsOf(f).length === 1);
      assert.ok(single, '食物库里找不到单单位食物');
      const unit = foodView.unitsOf(single)[0];

      assert.equal(foodView.unitHintFor(unit.grams, [unit]), `≈${unit.name}`, '正好的克数应给参照');
      assert.equal(foodView.unitHintFor(Math.round(unit.grams * 1.1), [unit]), `≈${unit.name}`, '±15% 内应给参照');
      assert.equal(foodView.unitHintFor(Math.round(unit.grams * 1.3), [unit]), '', '超过 ±15% 不应给参照');
      assert.equal(foodView.unitHintFor(unit.grams, []), '', '没有单位时不给参照');

      const nearName = `参照测试近-${single.id}`;
      const farName = `参照测试远-${single.id}`;
      const macros = { kcal: 100, carb: 10, protein: 5, fat: 3 };
      const farGrams = Math.round(unit.grams * 2);
      assert.ok(farGrams > unit.grams * 1.15, '测试用的「远」克数没有拉开差距');
      await store.logMeal({
        date: today, slot: 'snack', source: 'manual',
        items: [{ name: nearName, grams: unit.grams, foodId: single.id, ...macros }],
      });
      await store.logMeal({
        date: today, slot: 'snack', source: 'manual',
        items: [{ name: farName, grams: farGrams, foodId: single.id, ...macros }],
      });

      const root = await renderView('food');
      const rows = byClass(root, 'list__item');
      const nearRow = rows.find((n) => n.textOf().includes(nearName));
      assert.ok(nearRow, '餐次列表里找不到接近单位的那条');
      assert.ok(nearRow.textOf().includes(`≈${unit.name}`), `接近单位时应显示参照：${nearRow.textOf()}`);
      const farRow = rows.find((n) => n.textOf().includes(farName));
      assert.ok(farRow, '餐次列表里找不到差距大的那条');
      assert.ok(!farRow.textOf().includes('≈'), `差距大时不该显示参照：${farRow.textOf()}`);
    });

    await checkAsync('food 编辑已有条目的份量层：单位 chip 可点并换算克数', async () => {
      const foodView = await import('../views/food.js');
      const foodsMod = await import('../js/foods.js');
      const single = foodsMod.FOODS.find((f) => f && f.name && foodView.unitsOf(f).length === 1);
      assert.ok(single, '食物库里找不到单单位食物');
      const unit = foodView.unitsOf(single)[0];
      const name = `份量编辑测试-${single.id}`;
      await store.logMeal({
        date: today, slot: 'snack', source: 'manual',
        items: [{ name, grams: Math.round(unit.grams * 2), foodId: single.id, kcal: 100, carb: 10, protein: 5, fat: 3 }],
      });
      const root = await renderView('food');
      const row = byClass(root, 'list__item').find((n) => n.textOf().includes(name));
      assert.ok(row, '餐次列表里找不到测试条目');
      fireClick(findButton(row, '修改'));
      await tick(100);

      const sheet = dom.body.childNodes.find((n) => n.className === 'sheet-backdrop');
      assert.ok(sheet, '点「修改」没有打开编辑层');
      const chips = byClass(sheet, 'portion-chip--unit');
      assert.equal(chips.length, 1, `编辑层应渲染该食物的 1 个单位 chip：${chips.length}`);
      assert.ok(chips[0].textOf().includes(`${unit.grams}g`), `编辑层 chip 没写明克数：${chips[0].textOf()}`);
      const input = sheet.walk().find((n) => n.tagName === 'input' && (n.type === 'number' || n.attributes.type === 'number'));
      assert.ok(input, '编辑层没有克数输入框');
      fireClick(chips[0]);
      assert.equal(Number(input.value), unit.grams, '点单位 chip 后克数没有换算成该单位');
      assert.ok(byClass(sheet, 'portion-preview')[0].textOf().includes('kcal'), '编辑层预览没有刷新');

      fireClick(findButton(sheet, '取消'));
      await tick(80);
      assert.ok(!dom.body.childNodes.some((n) => n.className === 'sheet-backdrop'), '取消后编辑层没有关闭');
    });

    // ---- 3.8.5 「修改」面板：改克数 / 替换食物 / 删除这一项 ----
    // 弹层挂在 body 上：每个用例先清场，让「提示了什么」的断言只看本用例。
    const clearCaseOverlays = () => {
      dom.body.childNodes = dom.body.childNodes.filter((n) => !/^(toast|sheet-backdrop|modal-backdrop)(\s|$)/.test(String(n.className)));
    };
    const topSheet = () => dom.body.childNodes.filter((n) => String(n.className).split(/\s+/).includes('sheet-backdrop')).pop() || null;
    const topDialog = () => dom.body.childNodes.filter((n) => String(n.className).split(/\s+/).includes('modal-backdrop')).pop() || null;
    const caseToasts = () => dom.body.childNodes.filter((n) => String(n.className).split(/\s+/).includes('toast')).map((n) => n.textOf());
    const foodRow = (root, needle) => byClass(root, 'list__item').find((n) => n.textOf().includes(needle)) || null;
    // 异步写库 + 重画：轮询到条件成立为止，避免固定 tick 在大机器上偶发偏短。
    const waitFor = async (fn, tries = 40) => {
      for (let i = 0; i < tries; i += 1) {
        const value = await fn();
        if (value) return value;
        await tick(50);
      }
      return null;
    };
    const openModifyPanel = async (root, needle) => {
      const row = foodRow(root, needle);
      assert.ok(row, '餐次列表里找不到「' + needle + '」');
      fireClick(findButton(row, '修改'));
      await tick(80);
      return topSheet();
    };
    // 复用既有的食物搜索弹层：输名字 → 点命中行 → 加入清单（= close({ food, item })）。
    const pickFoodInSheet = async (sheet, foodName) => {
      const search = sheet.walk().find((n) => n.tagName === 'input' && (n.type === 'search' || n.attributes.type === 'search'));
      assert.ok(search, '食物搜索弹层里没有搜索框');
      search.value = foodName;
      fireInput(search);
      await tick(280);
      const hit = sheet.walk().filter((n) => n.className === 'list__item pick-item').find((n) => n.textOf().startsWith(foodName));
      assert.ok(hit, '搜索「' + foodName + '」没有命中');
      fireClick(hit);
      await tick(60);
      fireClick(findButton(sheet, '加入清单'));
      await tick(200);
    };
    const mealById = async (id) => (await store.daySummary(today)).meals.find((m) => m.id === id) || null;

    await checkAsync('food 条目操作按钮：文案是「修改」', async () => {
      clearCaseOverlays();
      const name = '修改按钮文案';
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [{ name, grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 }] });
      try {
        const root = await renderView('food');
        const row = foodRow(root, name);
        assert.ok(row, '餐次列表里找不到测试条目');
        assert.ok(findButton(row, '修改'), '条目上的操作按钮不是「修改」');
        assert.equal(findButton(row, '份量'), undefined, '条目上还留着旧的「份量」按钮');
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 修改面板：克数输入 / 单位 chip / 营养预览 / 替换食物 / 删除这一项 同时在', async () => {
      clearCaseOverlays();
      const foodView = await import('../views/food.js');
      const foodsMod = await import('../js/foods.js');
      const single = foodsMod.FOODS.find((f) => f && f.name && foodView.unitsOf(f).length === 1);
      assert.ok(single, '食物库里找不到单单位食物');
      const name = '面板内容测试';
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [{ name, grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3, foodId: single.id }] });
      try {
        const root = await renderView('food');
        const sheet = await openModifyPanel(root, name);
        assert.ok(sheet, '点「修改」没有打开面板');
        assert.ok(sheet.textOf().includes('修改 · ' + name), '面板标题不对：' + sheet.textOf().slice(0, 80));
        assert.equal(byClass(sheet, 'portion-chip--unit').length, 1, '面板里没有该食物的单位 chip');
        assert.ok(sheet.walk().some((n) => n.tagName === 'input' && (n.type === 'number' || n.attributes.type === 'number')), '面板里没有克数输入');
        assert.equal(byClass(sheet, 'portion-preview').length, 1, '面板里没有营养预览');
        assert.ok(findButton(sheet, '替换食物'), '面板里没有「替换食物」入口');
        const delBtn = findButton(sheet, '删除这一项');
        assert.ok(delBtn, '面板里没有「删除这一项」');
        assert.ok(delBtn.className.includes('btn--danger'), '「删除这一项」不是危险操作样式的按钮：' + delBtn.className);
        assert.ok(!delBtn.className.includes('btn--primary'), '「删除这一项」被做成了主按钮：' + delBtn.className);
        fireClick(findButton(sheet, '取消'));
        await tick(80);
        assert.ok(!topSheet(), '取消后面板没有关闭');
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 修改面板：改克数只重算这一项的营养', async () => {
      clearCaseOverlays();
      const nameA = '改克数测试A';
      const other = { name: '改克数测试B', grams: 80, kcal: 88, carb: 9, protein: 4, fat: 2 };
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [
        { name: nameA, grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 },
        { ...other },
      ] });
      try {
        const root = await renderView('food');
        const sheet = await openModifyPanel(root, nameA);
        assert.ok(sheet, '点「修改」没有打开面板');
        const input = sheet.walk().find((n) => n.tagName === 'input' && (n.type === 'number' || n.attributes.type === 'number'));
        assert.ok(input, '面板里没有克数输入框');
        input.value = '250';
        fireInput(input);
        fireClick(findButton(sheet, '保存'));
        const saved = await waitFor(async () => {
          const row = await mealById(mealId);
          return row && row.items[0] && row.items[0].grams === 250 ? row : null;
        });
        assert.ok(saved, '保存之后这一项的克数没有落库');
        assert.equal(saved.items[0].name, nameA, '改克数改到了别的条目上');
        assert.equal(saved.items[0].grams, 250, '克数没有保存');
        assert.equal(saved.items[0].kcal, 250, 'kcal 没有按新克数重算：' + saved.items[0].kcal);
        assert.equal(saved.items[0].carb, 25, '碳水没有按新克数重算：' + saved.items[0].carb);
        assert.equal(saved.items[0].protein, 12.5, '蛋白质没有按新克数重算：' + saved.items[0].protein);
        assert.equal(saved.items[0].fat, 7.5, '脂肪没有按新克数重算：' + saved.items[0].fat);
        assert.deepEqual(saved.items[1], other, '同餐的其它项被改动了');
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 修改面板：删除中间一项后其余项顺序与内容不变', async () => {
      clearCaseOverlays();
      const A = { name: '删除测试A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const B = { name: '删除测试B', grams: 150, kcal: 200, carb: 20, protein: 10, fat: 6 };
      const C = { name: '删除测试C', grams: 60, kcal: 33, carb: 3, protein: 2, fat: 1 };
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [A, B, C] });
      try {
        const root = await renderView('food');
        const sheet = await openModifyPanel(root, B.name);
        assert.ok(sheet, '点「修改」没有打开面板');
        fireClick(findButton(sheet, '删除这一项'));
        await tick(80);
        const dialog = topDialog();
        assert.ok(dialog, '「删除这一项」没有二次确认');
        fireClick(findButton(dialog, '删除'));
        const saved = await waitFor(async () => {
          const row = await mealById(mealId);
          return row && row.items.length === 2 ? row : null;
        });
        assert.ok(saved, '删中间一项把整餐删掉了');
        assert.deepEqual(saved.items, [A, C], '删除后的条目不是 [A, C]');
        assert.ok(caseToasts().some((t) => t.includes('已删除这一项')), '没有「已删除这一项」的提示：' + caseToasts().join(' | '));
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 修改面板：删掉最后一项时整餐一起移除', async () => {
      clearCaseOverlays();
      const name = '最后一项测试';
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [{ name, grams: 120, kcal: 150, carb: 30, protein: 3, fat: 1 }] });
      const root = await renderView('food');
      const sheet = await openModifyPanel(root, name);
      assert.ok(sheet, '点「修改」没有打开面板');
      fireClick(findButton(sheet, '删除这一项'));
      await tick(80);
      const dialog = topDialog();
      assert.ok(dialog, '「删除这一项」没有二次确认');
      assert.ok(dialog.textOf().includes('最后一项'), '最后一项的确认框没有说明整餐会一起删掉：' + dialog.textOf());
      fireClick(findButton(dialog, '删除'));
      const gone = await waitFor(async () => ((await mealById(mealId)) ? null : true));
      assert.ok(gone, '删最后一项没有把整餐删掉');
      assert.ok(caseToasts().some((t) => t.includes('已删除最后一项，整餐已移除')), '提示文案不对：' + caseToasts().join(' | '));
    });

    await checkAsync('food 修改面板：替换食物后克数保留、营养与 name/foodId 按新食物重算', async () => {
      clearCaseOverlays();
      const foodView = await import('../views/food.js');
      const foodsMod = await import('../js/foods.js');
      const target = foodsMod.FOODS.find((f) => f && f.name && f.per100g && foodView.unitsOf(f).length === 1);
      assert.ok(target, '食物库里找不到单单位食物');
      const before = { name: '替换食物测试', grams: 150, kcal: 300, carb: 30, protein: 15, fat: 9, note: '这条备注要留着' };
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [{ ...before }] });
      try {
        const root = await renderView('food');
        const sheet = await openModifyPanel(root, before.name);
        assert.ok(sheet, '点「修改」没有打开面板');
        fireClick(findButton(sheet, '替换食物'));
        await tick(120);
        const pickSheet = dom.body.childNodes.find((n) => String(n.className).split(/\s+/).includes('sheet-backdrop') && n.textOf().includes('换成别的食物'));
        assert.ok(pickSheet, '「替换食物」没有调起既有的食物搜索弹层');
        await pickFoodInSheet(pickSheet, target.name);
        const saved = await waitFor(async () => {
          const row = await mealById(mealId);
          return row && row.items[0] && row.items[0].foodId === target.id ? row : null;
        });
        assert.ok(saved, '替换之后 name/foodId 没有换成新食物');
        const next = saved.items[0];
        const expect = nutrition.scaleFood(target.per100g, 150);
        assert.equal(next.name, target.name, 'name 没有换成新食物');
        assert.equal(next.foodId, target.id, 'foodId 没有换成新食物');
        assert.equal(next.grams, 150, '替换后没有保留面板里的克数');
        assert.equal(next.kcal, expect.kcal, 'kcal 没有按新食物重算：' + next.kcal + ' / ' + expect.kcal);
        assert.equal(next.carb, expect.carb, '碳水没有按新食物重算：' + next.carb + ' / ' + expect.carb);
        assert.equal(next.protein, expect.protein, '蛋白质没有按新食物重算：' + next.protein + ' / ' + expect.protein);
        assert.equal(next.fat, expect.fat, '脂肪没有按新食物重算：' + next.fat + ' / ' + expect.fat);
        // 手选条目的合并点契约：confidence 必须被清掉（手工挑选没有「识别置信度」），note 等其它字段原样保留
        assert.equal('confidence' in foodView.replaceMealItem(before, target, 150), false, '替换后仍带 confidence（手选食物不该有识别置信度）');
        assert.equal(foodView.replaceMealItem(before, target, 150).note, '这条备注要留着', '替换把 note 等其它字段弄丢了');
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 修改面板：替换时克数越界（5000g）回落到新食物的默认份量', async () => {
      clearCaseOverlays();
      const foodView = await import('../views/food.js');
      const foodsMod = await import('../js/foods.js');
      const target = foodsMod.FOODS.find((f) => f && f.name && f.per100g && foodView.unitsOf(f).length === 1);
      assert.ok(target, '食物库里找不到单单位食物');
      const before = { name: '越界克数测试', grams: 150, kcal: 300, carb: 30, protein: 15, fat: 9 };
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [{ ...before }] });
      try {
        const root = await renderView('food');
        const sheet = await openModifyPanel(root, before.name);
        assert.ok(sheet, '点「修改」没有打开面板');
        const input = sheet.walk().find((n) => n.tagName === 'input' && (n.type === 'number' || n.attributes.type === 'number'));
        assert.ok(input, '面板里没有克数输入框');
        input.value = '5000';
        fireInput(input);
        fireClick(findButton(sheet, '替换食物'));
        await tick(120);
        const pickSheet = dom.body.childNodes.find((n) => String(n.className).split(/\s+/).includes('sheet-backdrop') && n.textOf().includes('换成别的食物'));
        assert.ok(pickSheet, '「替换食物」没有调起既有的食物搜索弹层');
        await pickFoodInSheet(pickSheet, target.name);
        const expectGrams = foodView.pickDefaultGrams(target);
        const saved = await waitFor(async () => {
          const row = await mealById(mealId);
          return row && row.items[0] && row.items[0].foodId === target.id ? row : null;
        });
        assert.ok(saved, '替换没有落库');
        const expect = nutrition.scaleFood(target.per100g, expectGrams);
        assert.equal(saved.items[0].grams, expectGrams, '越界克数没有回落到默认份量：' + saved.items[0].grams + ' / ' + expectGrams);
        assert.equal(saved.items[0].kcal, expect.kcal, '默认份量下的 kcal 不对：' + saved.items[0].kcal + ' / ' + expect.kcal);
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 脏条目防御：items 混 null/42 时列表照常渲染、按索引定位到正确条目', async () => {
      clearCaseOverlays();
      const A = { name: '脏条目测试A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const B = { name: '脏条目测试B', grams: 90, kcal: 90, carb: 9, protein: 4, fat: 2 };
      const id = 9101;
      await db.getAll('meals'); // 先确保连接指向当前库
      const dbName = db.getDbName();
      const openedDb = fakeIdb.opened.filter((d) => d.name === dbName).pop();
      assert.ok(openedDb, '假 IDB 里没有当前库');
      const raw = openedDb.stores.get('meals');
      raw.seq = Math.max(raw.seq, id);
      raw.data.set(id, structuredClone({ id, date: today, slot: 'snack', source: 'manual', createdAt: Date.now(), items: [null, A, 42, B] }));
      try {
        const root = await renderView('food');
        const rowA = foodRow(root, A.name);
        const rowB = foodRow(root, B.name);
        assert.ok(rowA && rowB, '脏条目混进 items 后正常条目没有渲染出来');
        assert.ok(!/\bundefined\b/.test(nodeText(root)), '脏条目把 undefined 漏上了屏');
        // 索引仍对应原始数组位置：A 在 index 1、B 在 index 3
        let sheet = await openModifyPanel(root, A.name);
        assert.ok(sheet && sheet.textOf().includes('修改 · ' + A.name), '按索引定位错了条目：' + (sheet ? sheet.textOf().slice(0, 80) : '没有面板'));
        fireClick(findButton(sheet, '取消'));
        await tick(80);
        sheet = await openModifyPanel(root, B.name);
        assert.ok(sheet && sheet.textOf().includes('修改 · ' + B.name), '按索引定位错了条目：' + (sheet ? sheet.textOf().slice(0, 80) : '没有面板'));
        const input = sheet.walk().find((n) => n.tagName === 'input' && (n.type === 'number' || n.attributes.type === 'number'));
        input.value = '111';
        fireInput(input);
        fireClick(findButton(sheet, '保存'));
        const saved = await waitFor(async () => {
          const row = await mealById(id);
          return row && row.items.length === 2 && row.items[1].grams === 111 ? row : null;
        });
        assert.ok(saved, '脏条目那一餐没有按索引更新成功');
        assert.equal(saved.items[0].name, A.name, '改克数改到了别的条目上');
        assert.equal(saved.items[0].grams, 100, '不该被改动的 A 被改了：' + saved.items[0].grams);
        assert.equal(saved.items[1].name, B.name, '索引不再对应原始数组位置');
        assert.equal(saved.items[1].grams, 111, 'B 的克数没有保存');
      } finally {
        raw.data.delete(id);
      }
    });

    // ---- 3.8.6 膳食纤维：只显示摄取量（用户决策：不加每日目标），缺数据不撒谎 ----
    await checkAsync('food 纤维口径：缺数据不累加、全缺时说「暂无数据」、脏值不当已知', async () => {
      const foodView = await import('../views/food.js');
      const t = foodView.fiberTotals([{ fiber: 6.2 }, { name: '无数据' }, null, 42, { fiber: 'abc' }, { fiber: 0 }]);
      assert.equal(t.total, 4, 'total 只应数对象条目：' + t.total);
      assert.equal(t.known, 2, 'known 只应数有限数值：' + t.known);
      assert.equal(t.value, 6.2, '只应累加已知值：' + t.value);
      assert.equal(t.missing, 2, 'missing 口径不对：' + t.missing);
      assert.equal(foodView.fiberSummaryText(t), '6.2 g（部分食物无数据）', '汇总文案不对：' + foodView.fiberSummaryText(t));
      assert.equal(foodView.fiberSummaryText(foodView.fiberTotals([{ name: '只有无数据' }])), '暂无数据', '一条纤维数据都没有时应说「暂无数据」');
      assert.equal(foodView.fiberSummaryText(foodView.fiberTotals([])), '', '一条条目都没有时整行不该渲染');
      assert.equal(foodView.fiberMetaSuffix({ fiber: null }), '', 'fiber 为 null 时条目行不该有纤维片段');
      assert.equal(foodView.fiberMetaSuffix({ name: 'x' }), '', '缺 fiber 键时条目行不该有纤维片段');
      assert.equal(foodView.fiberMetaSuffix({ fiber: 3 }), ' / 纤 3.0', '条目行片段不对');
      assert.equal(foodView.fiberPreviewSuffix({ fiber: 3 }), ' · 膳食纤维 3.0g', '预览片段不对');
      assert.equal(foodView.fiberPreviewSuffix({ fiber: null }), '', '缺数据时预览不该出现纤维');
      assert.equal(foodView.fiberSubtotalSuffix([{ fiber: 1 }]), ' · 纤 1.0', '每餐小计片段不对');
      assert.equal(foodView.fiberSubtotalSuffix([{ name: '无数据' }]), '', '每餐小计全缺数据时什么都不加');
    });

// ---- 3.8.7 作息偏移：默认餐次整体后移（新疆作息：14:00 午饭 / 21:30 晚饭） ----
await checkAsync('作息偏移：默认餐次按偏移整体后移，10:30 不再被记成午餐', async () => {
  const foodView = await import('../views/food.js');
  const at = (h, m) => h * 60 + m;
  assert.equal(foodView.defaultSlot(0, at(9, 59)), 'breakfast', '09:59 应为早餐');
  assert.equal(foodView.defaultSlot(0, at(10, 0)), 'lunch', '10:00 应为午餐');
  assert.equal(foodView.defaultSlot(0, at(15, 0)), 'dinner', '15:00 应为晚餐');
  assert.equal(foodView.defaultSlot(0, at(21, 0)), 'snack', '21:00 应为加餐');
  assert.equal(foodView.defaultSlot(120, at(10, 30)), 'breakfast', '新疆 10:30 的早饭被记成了午餐');
  assert.equal(foodView.defaultSlot(120, at(14, 0)), 'lunch', '14:00 应为午餐');
  assert.equal(foodView.defaultSlot(120, at(21, 30)), 'dinner', '21:30 应为晚餐');
  assert.equal(foodView.defaultSlot(120, at(14, 0)), foodView.defaultSlot(0, at(12, 0)), '偏移语义应与整体平移等价');
  assert.equal(foodView.defaultSlot(NaN, at(10, 30)), 'lunch', 'NaN 偏移应回落 0');
  assert.equal(foodView.defaultSlot('abc', at(10, 30)), 'lunch', '非法字符串偏移应回落 0');
  assert.equal(foodView.defaultSlot(null, at(10, 30)), 'lunch', 'null 偏移应回落 0');
});


    await checkAsync('food 条目行显示纤维，缺 fiber 的条目不出「纤 0」', async () => {
      clearCaseOverlays();
      // 名字里不能带「纤」字：下面要按「整行文本里有没有纤」断言，名字自带这个字会把断言变成假信号。
      const withFiber = { name: '条目有数据', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3, fiber: 6.2 };
      const without = { name: '条目无数据', grams: 80, kcal: 88, carb: 9, protein: 4, fat: 2 };
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [withFiber, without] });
      try {
        const root = await renderView('food');
        const rowA = foodRow(root, withFiber.name);
        const rowB = foodRow(root, without.name);
        assert.ok(rowA && rowB, '餐次列表里找不到测试条目');
        assert.ok(rowA.textOf().includes('碳 10.0 / 蛋 5.0 / 脂 3.0 / 纤 6.2'), '有条目的行没有追加纤维：' + rowA.textOf());
        assert.ok(!rowB.textOf().includes('纤'), '没有 fiber 数据的条目不该出现纤维：' + rowB.textOf());
        // 只抓「正好是 0」：纤 0.3 这种真有数据的不算（0.3% 的纤维不是 0）。
        assert.ok(!/纤 0(\.0)?(?![.\d])/.test(nodeText(root)), '缺数据的条目被写成了「纤 0」');
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 修改面板预览含纤维，缺数据时预览不出现纤维', async () => {
      clearCaseOverlays();
      const withFiber = { name: '预览纤维A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3, fiber: 6.2 };
      const without = { name: '预览纤维B', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [withFiber, without] });
      try {
        let root = await renderView('food');
        let sheet = await openModifyPanel(root, withFiber.name);
        assert.ok(sheet, '点「修改」没有打开面板');
        let preview = byClass(sheet, 'portion-preview')[0];
        assert.ok(preview.textOf().includes('膳食纤维 6.2g'), '面板预览没有追加纤维：' + preview.textOf());
        fireClick(findButton(sheet, '取消'));
        await tick(80);

        root = await renderView('food');
        sheet = await openModifyPanel(root, without.name);
        assert.ok(sheet, '点「修改」没有打开面板');
        preview = byClass(sheet, 'portion-preview')[0];
        assert.ok(!preview.textOf().includes('纤维'), '缺数据的面板预览不该出现纤维：' + preview.textOf());
        assertNoLeak(preview.textOf(), 'portion-preview(无纤维)');
        fireClick(findButton(sheet, '取消'));
        await tick(80);
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 每餐小计追加纤维，部分食物缺数据时明确标注', async () => {
      clearCaseOverlays();
      const withFiber = { name: '小计纤维A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3, fiber: 4.4 };
      const without = { name: '小计纤维B', grams: 100, kcal: 120, carb: 12, protein: 6, fat: 4 };
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [withFiber, without] });
      try {
        const root = await renderView('food');
        const summary = await store.daySummary(today);
        const snacks = [];
        for (const meal of summary.meals) {
          if (meal.slot !== 'snack') continue;
          for (const item of (Array.isArray(meal.items) ? meal.items : [])) snacks.push(item);
        }
        const expect = nutrition.round1(snacks.reduce((sum, item) => sum + (item && item.fiber != null && Number.isFinite(Number(item.fiber)) ? Number(item.fiber) : 0), 0));
        const heading = byClass(root, 'h2').find((n) => n.textOf().startsWith('加餐'));
        assert.ok(heading, '找不到「加餐」的小计行');
        assert.ok(heading.textOf().includes('纤 ' + expect.toFixed(1)), '每餐小计没有追加纤维：' + heading.textOf());
        assert.ok(heading.textOf().includes('（部分食物无数据）'), '每餐小计没有标注缺数据：' + heading.textOf());
        assert.equal(byClass(root, 'h2').filter((n) => n.textOf().startsWith('加餐')).length, 1, '加餐小计行应恰好一条');
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 当日合计追加纤维：只累加已知值，缺数据的条目明确标注', async () => {
      clearCaseOverlays();
      const extra = { name: '当日纤维项', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3, fiber: 7.3 };
      const mealId = await store.logMeal({ date: today, slot: 'dinner', source: 'manual', items: [extra] });
      try {
        const root = await renderView('food');
        const summary = await store.daySummary(today);
        const all = [];
        for (const meal of summary.meals) for (const item of (Array.isArray(meal.items) ? meal.items : [])) all.push(item);
        const expect = nutrition.round1(all.reduce((sum, item) => sum + (item && item.fiber != null && Number.isFinite(Number(item.fiber)) ? Number(item.fiber) : 0), 0));
        const text = nodeText(root);
        assert.ok(text.includes('膳食纤维'), '当日合计缺少「膳食纤维」');
        assert.ok(text.includes(expect.toFixed(1) + ' g（部分食物无数据）'), '当日合计的纤维文案不对，期望 ' + expect.toFixed(1) + ' g（部分食物无数据）');
        assertNoLeak(text, 'food(含纤维)');
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 当日合计：一条纤维数据都没有时说「暂无数据」，不报 0', async () => {
      clearCaseOverlays();
      const yesterday = nutrition.daysAgo(1);
      const mealId = await store.logMeal({ date: yesterday, slot: 'snack', source: 'manual', items: [{ name: '昨天无数据项', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 }] });
      try {
        const root = await renderView('food');
        fireClick(findButton(root, '‹ 前一天'));
        await tick(300);
        const text = nodeText(root);
        assert.ok(text.includes('昨天无数据项'), '没有翻到前一天：' + text.slice(0, 160));
        assert.ok(text.includes('膳食纤维'), '当日合计缺少「膳食纤维」');
        assert.ok(text.includes('暂无数据'), '一条纤维数据都没有时应说「暂无数据」：' + text.slice(0, 200));
        assert.ok(!/纤 0(\.0)?(?![.\d])/.test(text), '缺数据被写成了「纤 0」：' + text.slice(0, 200));
        assert.equal(foodRow(root, '昨天无数据项').textOf().includes('纤'), false, '缺数据的条目行不该出现纤维');
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('dashboard 宏量营养素显示膳食纤维：按不少于语义展示进度且不误标「已超」', async () => {
      clearCaseOverlays();
      const extra = { name: '今日页纤维项', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3, fiber: 7.3 };
      const mealId = await store.logMeal({ date: today, slot: 'dinner', source: 'manual', items: [extra] });
      try {
        const t = await store.currentDailyTargets();
        const summary = await store.daySummary(today);
        const all = [];
        for (const meal of summary.meals) for (const item of (Array.isArray(meal.items) ? meal.items : [])) all.push(item);
        const expect = nutrition.round1(all.reduce((sum, item) => sum + (item && item.fiber != null && Number.isFinite(Number(item.fiber)) ? Number(item.fiber) : 0), 0));
        const dash = await renderView('dashboard');
        const row = byClass(dash, 'macro').find((n) => n.textOf().includes('膳食纤维'));
        assert.ok(row, '今日页宏量营养素里没有膳食纤维');
        const fiberRounded = Math.round(Number(t.fiber.g) * 10) / 10;
        const fiberTargetText = Number.isInteger(fiberRounded) ? String(fiberRounded) : fiberRounded.toFixed(1);
        assert.ok(row.textOf().includes(expect.toFixed(1) + ' / ' + fiberTargetText + ' g'), '今日页纤维值不对：' + row.textOf());
        assert.ok(row.textOf().includes('部分食物无数据'), '缺数据的条数没有标注：' + row.textOf());
        assert.equal(byClass(row, 'bar').length, 1, 'B03 合并目标卡中纤维应有下限型进度条');
        assert.ok(!row.textOf().includes('已超'), '纤维是下限型目标，不应写成「已超」：' + row.textOf());
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    // ---- 3.8.8 每日营养素目标（比例 + 克数）与每餐分配 ----
    // 用户决策：指南(2022)口径 + 蛋白质按 g/kg + 纤维/钠纳入目标 + 目标要落到每一餐。
    // 断言口径（两条互相独立）：
    //   ① 真实链路：渲染文本里的每个读数都与 currentDailyTargets() 的返回值逐项对齐；
    //   ② 受控注入：render(root, { targets }) 喂一份视图算不出来的目标，钉住「视图不按 BM/TDEE 重算」。
    const gramsText = (n) => {
      const r = Math.round(Number(n) * 10) / 10;
      return Number.isInteger(r) ? String(r) : r.toFixed(1);
    };
    // B03 已将「每日目标」合并进「宏量营养素与目标」卡的 <details> 折叠区。
    const targetCardOf = (root) => byClass(root, 'card').find((n) => n.textOf().includes('宏量营养素与目标')) || null;
    const targetRowOf = (card, label) => byClass(card, 'target-row').find((n) => n.textOf().includes(label)) || null;
    const mealCardOf = (root, name) => byClass(root, 'card').find((c) => {
      const text = c.textOf();
      return text.includes(name) && text.includes('删整餐');
    }) || null;
    // 与视图同口径的求和：只累加已知值（缺字段的条目不参与），避免把「没数据」算成 0
    const sumOfKey = (meals, key) => nutrition.round1((Array.isArray(meals) ? meals : []).reduce((acc, meal) => acc
      + (Array.isArray(meal.items) ? meal.items : []).reduce((s, item) => s
        + (item && item[key] != null && Number.isFinite(Number(item[key])) ? Number(item[key]) : 0), 0), 0));

    await checkAsync('dashboard 每日目标表：热量与三大宏量同时给出克数与比例（读数取自 currentDailyTargets）', async () => {
      clearCaseOverlays();
      assert.equal(typeof store.currentDailyTargets, 'function', '前置：store.currentDailyTargets 必须导出（冻结接口）');
      const t = await store.currentDailyTargets();
      const dash = await renderView('dashboard');
      const text = nodeText(dash);
      assertNoLeak(text, 'dashboard(每日目标)');
      const card = targetCardOf(dash);
      assert.ok(card, '今日页没有「每日目标」卡：' + text.slice(0, 240));
      const cardText = card.textOf();
      assert.ok(cardText.includes('热量 ' + Math.round(t.calorieTarget) + ' kcal'),
        '每日目标卡缺热量读数：' + cardText.slice(0, 240));
      for (const [label, key] of [['碳水', 'carb'], ['蛋白质', 'protein'], ['脂肪', 'fat']]) {
        const want = label + ' ' + gramsText(t[key].g) + ' g · ' + Math.round(t[key].pct) + '%';
        assert.ok(cardText.includes(want), label + ' 没有同时给出克数与比例，期望「' + want + '」：' + cardText.slice(0, 300));
      }
      for (const label of ['热量', '碳水', '蛋白质', '脂肪']) {
        assert.ok(targetRowOf(card, label), '每日目标表缺「' + label + '」行：' + cardText.slice(0, 300));
      }
    });

    // 用户决策（结构变更）：钠从「每日目标」卡移进「宏量营养素」卡，与碳水/蛋白质/脂肪并列。
    // 原断言是「每日目标卡里纤维与钠各有进度条」，现在钠的进度条在宏量营养素卡里 —— 方向与读数一条不松。
    await checkAsync('dashboard 宏量营养素：纤维与钠各有进度条（钠与碳水/蛋白/脂肪同卡），钠超上限时提示「已超」而不是算作达标', async () => {
      clearCaseOverlays();
      const overItem = { name: '目标进度测试项', grams: 100, kcal: 300, carb: 10, protein: 20, fat: 10, fiber: 6.5, sodium: 2500 };
      const mealId = await store.logMeal({ date: today, slot: 'dinner', source: 'manual', items: [overItem] });
      try {
        const t = await store.currentDailyTargets();
        const summary = await store.daySummary(today);
        const fiberValue = sumOfKey(summary.meals, 'fiber');
        const sodiumValue = sumOfKey(summary.meals, 'sodium');
        assert.ok(sodiumValue > t.sodium.mg, '前置：本用例的钠摄入应超过上限，实际 ' + sodiumValue + ' / ' + t.sodium.mg);

        const dash = await renderView('dashboard');
        const card = byClass(dash, 'card').find((n) => n.textOf().includes('宏量营养素'));
        assert.ok(card, '今日页没有「宏量营养素」卡');
        const fiberRow = byClass(card, 'macro').find((n) => n.textOf().includes('膳食纤维')) || null;
        const sodiumRow = byClass(card, 'macro').find((n) => n.textOf().includes('钠')) || null;
        assert.ok(fiberRow, '宏量营养素卡里没有膳食纤维行：' + card.textOf().slice(0, 300));
        assert.ok(sodiumRow, '宏量营养素卡里没有钠行：' + card.textOf().slice(0, 300));
        assert.equal(byClass(fiberRow, 'bar').length, 1, 'B03 合并目标卡里纤维应有下限进度条');
        assert.equal(byClass(sodiumRow, 'bar').length, 1, '钠没有进度条：' + sodiumRow.textOf());
        assert.ok(fiberRow.textOf().includes(fiberValue.toFixed(1) + ' / ' + gramsText(t.fiber.g) + ' g'),
          '纤维读数不对，期望 ' + fiberValue.toFixed(1) + ' / ' + gramsText(t.fiber.g) + ' g：' + fiberRow.textOf());
        assert.ok(sodiumRow.textOf().includes(sodiumValue.toFixed(1) + ' / ' + gramsText(t.sodium.mg) + ' mg'),
          '钠进度读数不对，期望 ' + sodiumValue.toFixed(1) + ' / ' + gramsText(t.sodium.mg) + ' mg：' + sodiumRow.textOf());

        // 方向：钠是「不超过」型目标，超了必须说超了，不许出现「达标」这种越多越好的口径
        const sodiumText = sodiumRow.textOf();
        assert.ok(sodiumText.includes('已超'), '钠超上限却没有提示「已超」：' + sodiumText);
        assert.ok(sodiumText.includes('上限'), '钠超上限的文案没有说明它是上限型目标：' + sodiumText);
        assert.ok(!sodiumText.includes('达标'), '钠超上限时不该出现「达标」：' + sodiumText);
        assert.equal(byClass(sodiumRow, 'bar__fill')[0].style.background, 'var(--warn)', '钠超上限时进度条没有换成警示色');
        // 纤维是「不少于」型：不写成「已超」
        assert.ok(!fiberRow.textOf().includes('已超'), '纤维没到目标却被写成「已超」：' + fiberRow.textOf());

        // 钠在合并卡中只出现一行，不重复写入 <details> 目标明细
        const tCard = targetCardOf(dash);
        assert.ok(tCard, '今日页没有「宏量营养素与目标」卡');
        const details = tCard.walk().find((n) => n.tagName === 'details');
        assert.ok(details && !details.textOf().includes('钠'), '钠不应在 <details> 目标明细中重复出现：' + (details ? details.textOf() : ''));
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('dashboard 推算依据行：按目标方向 · 蛋白 g/kg · 热量调整，逐字取自 basis', async () => {
      clearCaseOverlays();
      const t = await store.currentDailyTargets();
      const dash = await renderView('dashboard');
      const card = targetCardOf(dash);
      assert.ok(card, '今日页没有「每日目标」卡');
      const kindLabel = { cut: '减脂', maintain: '维持', bulk: '增肌' }[t.basis.goalKind];
      assert.ok(kindLabel, '前置：basis.goalKind 应是 cut/maintain/bulk，实际 ' + t.basis.goalKind);
      const want = [
        '按' + kindLabel + '目标',
        '蛋白 ' + gramsText(t.basis.gPerKg) + ' g/kg',
        t.basis.calorieAdjustPct !== 0
          ? '热量 ' + (t.basis.calorieAdjustPct > 0 ? '+' : '−') + gramsText(Math.abs(t.basis.calorieAdjustPct)) + '%'
          : null,
      ].filter(Boolean).join(' · ');
      assert.ok(card.textOf().includes(want), '推算依据行与 basis 不一致，期望「' + want + '」：' + card.textOf().slice(0, 300));
    });

    await checkAsync('dashboard 受控注入：目标读数全部来自 currentDailyTargets 的返回值（视图不重算）', async () => {
      clearCaseOverlays();
      const controlled = {
        calorieTarget: 1234,
        protein: { g: 78.9, pct: 33, gPerKg: 1.1 },
        fat: { g: 41.1, pct: 30 },
        carb: { g: 165.4, pct: 37 },
        fiber: { g: 21.5 },
        sodium: { mg: 2345 },
        water: { ml: 1900 },
        basis: { goalKind: 'bulk', gPerKg: 1.1, calorieAdjustPct: 10 },
      };
      const dashView = await import('../views/dashboard.js');
      const root = new dom.FakeNode('div');
      await dashView.render(root, { targets: controlled });
      const card = targetCardOf(root);
      assert.ok(card, '注入受控目标后今日页没有「每日目标」卡：' + nodeText(root).slice(0, 200));
      const text = card.textOf();
      assert.ok(text.includes('热量 1234 kcal'), '热量没有取自注入值：' + text.slice(0, 240));
      assert.ok(text.includes('碳水 165.4 g · 37%'), '碳水没有同时给出注入的克数与比例：' + text.slice(0, 240));
      assert.ok(text.includes('蛋白质 78.9 g · 33%'), '蛋白质没有取自注入值（g/kg 口径的克数）：' + text.slice(0, 240));
      assert.ok(text.includes('脂肪 41.1 g · 30%'), '脂肪没有取自注入值：' + text.slice(0, 240));
      assert.ok(text.includes('按增肌目标 · 蛋白 1.1 g/kg · 热量 +10%'), '推算依据没有取自注入的 basis：' + text.slice(0, 240));
      // 1234 / 78.9 / 165.4 都不可能由本机 profile/goals/体重算出来：视图若自己重算就会露馅
      const real = await store.currentDailyTargets();
      assert.notEqual(Math.round(real.calorieTarget), 1234, '前置：受控值不能与本机目标撞车');
      assert.ok(!text.includes(Math.round(real.calorieTarget) + ' kcal'), '注入受控值后仍显示本机目标（视图在重算）：' + text.slice(0, 240));
    });

    await checkAsync('dashboard 目标降级：接口抛错 / 返回空 / 脏值时不崩、不上屏 NaN 或 undefined', async () => {
      clearCaseOverlays();
      const dashView = await import('../views/dashboard.js');
      assert.equal(await dashView.dailyTargetsOrNull(async () => { throw new Error('boom'); }), null,
        'currentDailyTargets 抛错时应降级成 null，而不是把异常抛给渲染');
      assert.equal(await dashView.dailyTargetsOrNull(async () => null), null, '返回 null 时应降级');
      const loaded = await dashView.dailyTargetsOrNull();
      assert.ok(dashView.normalizeDailyTargets(loaded), '默认载入路径应拿得到可用目标（不抛）');
      for (const bad of [{}, { calorieTarget: NaN }, { calorieTarget: 0 }, { calorieTarget: 'abc' }, 'x', 42, [], null, undefined]) {
        assert.equal(dashView.normalizeDailyTargets(bad), null, '不可用的目标值应降级：' + JSON.stringify(bad));
      }
      assert.ok(dashView.normalizeDailyTargets({ calorieTarget: 1800 }), '正常目标不该被降级');
      for (const bad of [null, {}, { calorieTarget: NaN }, { calorieTarget: 0 }, { calorieTarget: 'abc' }]) {
        const root = new dom.FakeNode('div');
        await dashView.render(root, { targets: bad });
        const text = nodeText(root);
        assert.ok(root.childNodes.length > 0, '目标坏值时今日页白屏');
        assertNoLeak(text, 'dashboard(目标坏值 ' + JSON.stringify(bad) + ')');
        assert.ok(!/Infinity/.test(text), '目标坏值时上屏了 Infinity：' + text.slice(0, 200));
        assert.ok(text.includes('目标数据暂不可用'), '目标坏值时没有给一句说明：' + text.slice(0, 200));
      }
      // 半截脏值（热量可用、纤维/钠不可用）：能算的行照常画，坏的行不画进度、不拼 NaN
      const partial = new dom.FakeNode('div');
      await dashView.render(partial, { targets: { calorieTarget: 1800, carb: { g: 200, pct: 50 }, fiber: { g: NaN }, sodium: { mg: 'x' } } });
      const partialText = nodeText(partial);
      assertNoLeak(partialText, 'dashboard(目标半截脏值)');
      assert.ok(!/Infinity/.test(partialText), '半截脏值上屏了 Infinity：' + partialText.slice(0, 200));
      const partialCard = targetCardOf(partial);
      assert.ok(partialCard, '半截脏值下没有渲染目标卡');
      assert.ok(partialCard.textOf().includes('热量 1800 kcal'), '可用的目标行被脏值连坐：' + partialCard.textOf().slice(0, 240));
      assert.ok(partialCard.textOf().includes('碳水 200 g · 50%'), '可用的宏量行被脏值连坐：' + partialCard.textOf().slice(0, 240));
      assert.ok(!partialCard.textOf().includes('NaN'), '半截脏值把 NaN 拼进了目标卡：' + partialCard.textOf().slice(0, 240));
    });

    await checkAsync('food 每餐卡片显示该餐目标与「已记 / 目标」，snack 不显示目标行', async () => {
      clearCaseOverlays();
      assert.equal(typeof nutrition.mealTargetsOf, 'function', '前置：nutrition.mealTargetsOf 必须导出（冻结接口）');
      const t = await store.currentDailyTargets();
      const summary = await store.daySummary(today);
      const root = await renderView('food');
      for (const slot of ['breakfast', 'lunch']) {
        const meal = summary.meals.find((m) => m.slot === slot);
        assert.ok(meal && Array.isArray(meal.items) && meal.items.length, '前置：种子里应有 ' + slot + ' 记录');
        const target = nutrition.mealTargetsOf(t, slot);
        assert.ok(target, '前置：' + slot + ' 应能算出该餐目标');
        const card = mealCardOf(root, meal.items[0].name);
        assert.ok(card, '找不到 ' + slot + ' 的餐卡：' + nodeText(root).slice(0, 200));
        const cardText = card.textOf();
        assert.ok(cardText.includes('目标 ' + Math.round(target.kcal) + ' kcal'), slot + ' 没有显示该餐目标：' + cardText.slice(0, 240));
        assert.ok(cardText.includes('蛋白 ' + gramsText(target.proteinG) + ' g'), slot + ' 没有显示该餐蛋白目标：' + cardText.slice(0, 240));
        assert.ok(cardText.includes('已记 ' + nutrition.sumItems(meal.items).kcal + ' / 目标 ' + Math.round(target.kcal) + ' kcal'),
          slot + ' 没有显示「已记 / 目标」对比：' + cardText.slice(0, 240));
      }
      assert.equal(nutrition.mealTargetsOf(t, 'snack'), null, '前置：snack 不分配目标');
      const snackId = await store.logMeal({
        date: today, slot: 'snack', source: 'manual',
        items: [{ name: '加餐对比测试项', grams: 100, kcal: 150, carb: 10, protein: 5, fat: 5 }],
      });
      try {
        const root2 = await renderView('food');
        const snackCard = mealCardOf(root2, '加餐对比测试项');
        assert.ok(snackCard, '找不到加餐餐卡');
        const snackText = snackCard.textOf();
        assert.ok(!snackText.includes('目标'), 'snack 不该出现目标行（也不许写 0 或 —）：' + snackText);
        assert.ok(!snackText.includes('已记'), 'snack 不该出现「已记 / 目标」：' + snackText);
      } finally {
        await store.deleteMeal(snackId);
      }
    });

    await checkAsync('food 受控注入：每餐目标随注入的 targets 变化；目标坏值时整行不渲染', async () => {
      clearCaseOverlays();
      assert.equal(typeof nutrition.mealTargetsOf, 'function', '前置：nutrition.mealTargetsOf 必须导出（冻结接口）');
      const controlled = {
        calorieTarget: 1000,
        protein: { g: 60, pct: 24, gPerKg: 1.0 },
        fat: { g: 27.8, pct: 25 },
        carb: { g: 127.5, pct: 51 },
        fiber: { g: 25 },
        sodium: { mg: 2000 },
        water: { ml: 1500 },
        basis: { goalKind: 'cut', gPerKg: 1.0, calorieAdjustPct: -20 },
      };
      const foodView = await import('../views/food.js');
      const summary = await store.daySummary(today);
      const lunch = summary.meals.find((m) => m.slot === 'lunch');
      assert.ok(lunch && Array.isArray(lunch.items) && lunch.items.length, '前置：种子里应有午餐记录');
      const controlledTarget = nutrition.mealTargetsOf(controlled, 'lunch');
      const realTarget = nutrition.mealTargetsOf(await store.currentDailyTargets(), 'lunch');
      assert.ok(controlledTarget && realTarget, '前置：午餐两侧都应算得出目标');
      assert.notEqual(Math.round(controlledTarget.kcal), Math.round(realTarget.kcal), '前置：受控餐次目标应与本机不同');

      const root = new dom.FakeNode('div');
      await foodView.render(root, { targets: controlled });
      const card = mealCardOf(root, lunch.items[0].name);
      assert.ok(card, '受控注入后找不到午餐餐卡');
      assert.ok(card.textOf().includes('目标 ' + Math.round(controlledTarget.kcal) + ' kcal'),
        '每餐目标没有取自注入值：' + card.textOf().slice(0, 240));
      assert.ok(!card.textOf().includes('目标 ' + Math.round(realTarget.kcal) + ' kcal'),
        '每餐目标仍显示本机值（视图在重算）：' + card.textOf().slice(0, 240));

      for (const bad of [null, {}, { calorieTarget: NaN }, { calorieTarget: 0 }]) {
        const badRoot = new dom.FakeNode('div');
        await foodView.render(badRoot, { targets: bad });
        const text = nodeText(badRoot);
        assert.ok(badRoot.childNodes.length > 0, '目标坏值时饮食页白屏');
        assertNoLeak(text, 'food(目标坏值 ' + JSON.stringify(bad) + ')');
        assert.ok(!/目标 \d+ kcal/.test(text), '目标坏值时仍渲染了每餐目标行：' + text.slice(0, 240));
      }
    });

    // ---- 3.8.7 餐内「已添加」列表直删：不用先进「修改」面板，二次确认与面板内删除同源 ----
    await checkAsync('food 列表直删：条目上有紧凑删除入口，取消后一项都不动', async () => {
      clearCaseOverlays();
      const A = { name: '直删测试A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const B = { name: '直删测试B', grams: 80, kcal: 88, carb: 9, protein: 4, fat: 2 };
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [A, B] });
      try {
        const root = await renderView('food');
        const row = foodRow(root, A.name);
        assert.ok(row, '餐次列表里找不到测试条目');
        const delBtn = findButton(row, '删');
        assert.ok(delBtn, '条目行上没有紧凑的删除入口');
        assert.ok(delBtn.className.includes('btn--sm'), '删除入口不是紧凑按钮：' + delBtn.className);
        assert.ok(delBtn.className.includes('btn--danger'), '删除入口不是危险操作样式：' + delBtn.className);
        assert.ok(findButton(row, '修改'), '「修改」入口被删入口挤掉了');

        fireClick(delBtn);
        await tick(80);
        const dialog = topDialog();
        assert.ok(dialog, '列表直删没有二次确认');
        assert.ok(dialog.textOf().includes('删除这一项？'), '确认框标题不对：' + dialog.textOf());
        assert.ok(dialog.textOf().includes(A.name), '确认框没有说明删的是哪一项：' + dialog.textOf());
        fireClick(findButton(dialog, '取消'));
        await tick(80);
        const after = await mealById(mealId);
        assert.ok(after && after.items.length === 2, '取消后条目被删掉了');
        assert.deepEqual(after.items, [A, B], '取消后条目内容变了');
        assert.ok(!caseToasts().some((t) => t.includes('已删除')), '取消也弹了删除提示：' + caseToasts().join(' | '));
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 列表直删：确认后删中间项，其余项顺序与内容不变', async () => {
      clearCaseOverlays();
      const A = { name: '直删中间A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const B = { name: '直删中间B', grams: 150, kcal: 200, carb: 20, protein: 10, fat: 6 };
      const C = { name: '直删中间C', grams: 60, kcal: 33, carb: 3, protein: 2, fat: 1 };
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [A, B, C] });
      try {
        const root = await renderView('food');
        fireClick(findButton(foodRow(root, B.name), '删'));
        await tick(80);
        const dialog = topDialog();
        assert.ok(dialog, '列表直删没有二次确认');
        fireClick(findButton(dialog, '删除'));
        const saved = await waitFor(async () => {
          const row = await mealById(mealId);
          return row && row.items.length === 2 ? row : null;
        });
        assert.ok(saved, '删中间一项把整餐删掉了');
        assert.deepEqual(saved.items, [A, C], '删除后的条目不是 [A, C]');
        assert.ok(caseToasts().some((t) => t.includes('已删除这一项')), '没有「已删除这一项」的提示：' + caseToasts().join(' | '));
      } finally {
        await store.deleteMeal(mealId);
      }
    });

    await checkAsync('food 列表直删：删最后一项连整餐一起删，提示与「修改」面板逐字一致', async () => {
      clearCaseOverlays();
      const name = '直删最后一项';
      const mealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: [{ name, grams: 120, kcal: 150, carb: 30, protein: 3, fat: 1 }] });
      const root = await renderView('food');
      fireClick(findButton(foodRow(root, name), '删'));
      await tick(80);
      const dialog = topDialog();
      assert.ok(dialog, '列表直删没有二次确认');
      assert.ok(dialog.textOf().includes('最后一项'), '最后一项的确认框没有说明整餐会一起删掉：' + dialog.textOf());
      fireClick(findButton(dialog, '删除'));
      const gone = await waitFor(async () => ((await mealById(mealId)) ? null : true));
      assert.ok(gone, '列表直删最后一项没有把整餐删掉');
      assert.ok(caseToasts().some((t) => t.includes('已删除最后一项，整餐已移除')), '提示文案与面板不一致：' + caseToasts().join(' | '));
    });

    await checkAsync('food 列表直删：确认文案与「修改」面板内删除逐字一致', async () => {
      clearCaseOverlays();
      const name = '逐字一致测试';
      const items = [{ name, grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 }, { name: '逐字一致陪衬', grams: 50, kcal: 50, carb: 5, protein: 2, fat: 1 }];
      const listMealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: items.map((i) => ({ ...i })) });
      const panelMealId = await store.logMeal({ date: today, slot: 'snack', source: 'manual', items: items.map((i) => ({ ...i })) });
      try {
        let root = await renderView('food');
        fireClick(findButton(foodRow(root, name), '删'));
        await tick(80);
        const listText = topDialog().textOf();
        fireClick(findButton(topDialog(), '取消'));
        await tick(80);

        root = await renderView('food');
        const sheet = await openModifyPanel(root, name);
        assert.ok(sheet, '点「修改」没有打开面板');
        fireClick(findButton(sheet, '删除这一项'));
        await tick(80);
        const panelText = topDialog().textOf();
        fireClick(findButton(topDialog(), '取消'));
        await tick(80);
        assert.ok(listText.includes(name), '确认文案里没有条目名：' + listText);
        assert.equal(listText, panelText, '列表直删与面板删除的确认文案不一致');
      } finally {
        await store.deleteMeal(listMealId);
        await store.deleteMeal(panelMealId);
      }
    });

    await checkAsync('food 列表直删：脏条目（null/42）混进 items 时按原始索引定位', async () => {
      clearCaseOverlays();
      const A = { name: '直删脏A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const B = { name: '直删脏B', grams: 90, kcal: 90, carb: 9, protein: 4, fat: 2 };
      const id = 9102;
      await db.getAll('meals');
      const dbName = db.getDbName();
      const openedDb = fakeIdb.opened.filter((d) => d.name === dbName).pop();
      assert.ok(openedDb, '假 IDB 里没有当前库');
      const raw = openedDb.stores.get('meals');
      raw.seq = Math.max(raw.seq, id);
      raw.data.set(id, structuredClone({ id, date: today, slot: 'snack', source: 'manual', createdAt: Date.now(), items: [null, A, 42, B] }));
      try {
        const root = await renderView('food');
        const rowB = foodRow(root, B.name);
        assert.ok(rowB, '脏条目混进 items 后正常条目没有渲染出来');
        assert.ok(!/\bundefined\b/.test(nodeText(root)), '脏条目把 undefined 漏上了屏');
        fireClick(findButton(rowB, '删'));
        await tick(80);
        const dialog = topDialog();
        assert.ok(dialog, '列表直删没有二次确认');
        assert.ok(!/undefined/.test(dialog.textOf()), '确认框漏出 undefined：' + dialog.textOf());
        fireClick(findButton(dialog, '删除'));
        const saved = await waitFor(async () => {
          const row = await mealById(id);
          return row && row.items.length === 1 ? row : null;
        });
        assert.ok(saved, '脏条目那一餐没有按索引删成功');
        assert.deepEqual(saved.items.map((it) => it.name), [A.name], '删掉的不是原始数组位置上的那一条');
      } finally {
        raw.data.delete(id);
      }
    });

    // ---- 3.8.8 套餐原地编辑：改的是原套餐（标题/说明/二次确认都要说清，没有退路） ----
    const mealTemplateByName = async (name) => (await store.getMealTemplates()).filter((t) => t.name === name);
    const mealTemplateDrop = async (name) => {
      for (const t of await mealTemplateByName(name)) await store.deleteMealTemplate(t.id);
    };
    /** 打开某个套餐的编辑层：chip 上的「编辑」→ 弹层。返回弹层节点。 */
    const openMealTemplateEditor = async (name) => {
      const root = await renderView('food');
      const chip = byClass(root, 'tpl-chip').find((n) => n.textOf().includes(name));
      assert.ok(chip, '套餐 chip 里找不到「' + name + '」（chip 上限 6 个，或套餐没落库）');
      const btn = findButton(chip, '编辑');
      assert.ok(btn, '套餐「' + name + '」没有编辑入口');
      fireClick(btn);
      await tick(140);
      const sheet = topSheet();
      assert.ok(sheet && sheet.textOf().includes('编辑套餐 · ' + name), '编辑层没打开：' + (sheet ? sheet.textOf().slice(0, 100) : '没有弹层'));
      return sheet;
    };
    /** 打开某个整日套餐的编辑层：chip 上的「编辑」→ 弹层。返回弹层节点。 */
    const openDayTemplateEditor = async (name) => {
      const root = await renderView('food');
      const chip = byClass(root, 'tpl-chip').find((n) => n.textOf().includes(name));
      assert.ok(chip, '整日套餐 chip 里找不到「' + name + '」（chip 上限 6 个，或套餐没落库）');
      const btn = findButton(chip, '编辑');
      assert.ok(btn, '整日套餐「' + name + '」没有编辑入口');
      fireClick(btn);
      await tick(140);
      const sheet = topSheet();
      assert.ok(sheet && sheet.textOf().includes('编辑整日套餐 · ' + name), '整日套餐编辑层没打开：' + (sheet ? sheet.textOf().slice(0, 100) : '没有弹层'));
      return sheet;
    };
    /** 编辑层里的某一餐块：每餐一个 day-meal，按餐次标题定位（找不到返回 null）。 */
    const dayMealBlock = (sheet, label) => (sheet ? byClass(sheet, 'day-meal').find((n) => n.textOf().includes(label)) || null : null);

    await checkAsync('food 套餐 chip：单餐套餐有「编辑」入口，编辑层说明会更新原套餐', async () => {
      clearCaseOverlays();
      const name = '编辑入口套餐';
      await mealTemplateDrop(name);
      await store.saveMealTemplate({ name, slot: 'lunch', items: [{ name: '入口项', grams: 150, kcal: 200, carb: 40, protein: 5, fat: 1 }] });
      try {
        const root = await renderView('food');
        const chip = byClass(root, 'tpl-chip').find((n) => n.textOf().includes(name));
        assert.ok(chip, '套餐 chip 没有渲染');
        const editBtn = findButton(chip, '编辑');
        assert.ok(editBtn, '套餐 chip 上没有「编辑」入口');
        assert.ok(editBtn.className.includes('btn--sm'), '编辑入口不是紧凑按钮：' + editBtn.className);
        assert.ok(findButton(chip, '×'), '套餐 chip 上的删除入口被挤掉了');

        fireClick(editBtn);
        await tick(140);
        const sheet = topSheet();
        assert.ok(sheet, '点「编辑」没有打开编辑层');
        assert.ok(sheet.textOf().includes('编辑套餐 · ' + name), '编辑层标题不对：' + sheet.textOf().slice(0, 90));
        assert.ok(sheet.textOf().includes('保存后原套餐会被更新'), '编辑层没有说明会更新原套餐：' + sheet.textOf().slice(0, 140));
        assert.ok(sheet.textOf().includes('入口项'), '编辑层没有列出套餐里的条目');
        assert.ok(findButton(sheet, '保存到原套餐'), '编辑层没有保存入口');
        assert.ok(findButton(sheet, '加食物'), '编辑层没有「加食物」入口');
        fireClick(findButton(sheet, '取消'));
        await tick(80);
        assert.ok(!topSheet(), '取消后编辑层没有关闭');
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 套餐编辑参数：templateEditPayload 带原套餐 id（原地更新）', async () => {
      const foodView = await import('../views/food.js');
      const template = { id: '4242', name: '参数套餐', slot: 'dinner', items: [{ name: '旧项', grams: 100, kcal: 100, carb: 1, protein: 1, fat: 1 }] };
      const items = [{ name: '新项', grams: 50, kcal: 50, carb: 1, protein: 1, fat: 1 }];
      const payload = foodView.templateEditPayload(template, items);
      assert.deepEqual(Object.keys(payload).sort(), ['id', 'items', 'name', 'slot'], '保存参数字段不对：' + Object.keys(payload).join(','));
      assert.equal(payload.id, '4242', '保存参数没带原套餐 id（编辑结果会变成另一个套餐）');
      assert.equal(payload.name, '参数套餐', '保存参数把套餐名弄丢了');
      assert.equal(payload.slot, 'dinner', '保存参数把餐次弄丢了');
      assert.deepEqual(payload.items.map((i) => i.name), ['新项'], '保存参数的条目不对');
      assert.notEqual(payload.items, items, '保存参数应复制条目数组');
      assert.notEqual(payload.items[0], items[0], '保存参数应复制条目对象');
    });

    await checkAsync('food 套餐编辑：删一项后保存 → 带 id 原地覆盖（套餐数不变、id 不变）', async () => {
      clearCaseOverlays();
      const name = '原地编辑套餐';
      const A = { name: '套餐项A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const B = { name: '套餐项B', grams: 50, kcal: 60, carb: 6, protein: 3, fat: 2 };
      await mealTemplateDrop(name);
      const created = await store.saveMealTemplate({ name, slot: 'lunch', items: [A, B] });
      try {
        const sheet = await openMealTemplateEditor(name);
        const rowB = byClass(sheet, 'list__item').find((n) => n.textOf().includes(B.name));
        assert.ok(rowB, '编辑层里没有条目 B');
        fireClick(findButton(rowB, '删'));
        await tick(80);
        assert.equal(topSheet().textOf().includes(B.name), false, '删掉条目后编辑层列表没刷新');

        fireClick(findButton(topSheet(), '保存到原套餐'));
        await tick(120);
        const dialog = topDialog();
        assert.ok(dialog, '保存前没有二次确认');
        assert.ok(dialog.textOf().includes('更新原套餐'), '确认框没有说清是更新原套餐：' + dialog.textOf());
        fireClick(findButton(dialog, '更新'));
        const saved = await waitFor(async () => {
          const hit = (await store.getMealTemplates()).find((t) => t.name === name);
          return hit && hit.items.length === 1 ? hit : null;
        });
        assert.ok(saved, '保存后原套餐的条目没有更新');
        assert.equal(saved.id, created.id, '保存后套餐 id 变了（不是原地更新，而是派生了一份）');
        assert.equal((await mealTemplateByName(name)).length, 1, '保存后同名套餐出现了多份');
        assert.deepEqual(saved.items.map((i) => i.name), [A.name], '删掉的那一项还在，或顺序不对');
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 套餐编辑：加食物后保存 → 条目按顺序追加', async () => {
      clearCaseOverlays();
      const foodView = await import('../views/food.js');
      const foodsMod = await import('../js/foods.js');
      const target = foodsMod.FOODS.find((f) => f && f.name && f.per100g && foodView.unitsOf(f).length === 1);
      assert.ok(target, '食物库里找不到单单位食物');
      const name = '加食物套餐';
      await mealTemplateDrop(name);
      await store.saveMealTemplate({ name, slot: 'lunch', items: [{ name: '原有项', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 }] });
      try {
        const sheet = await openMealTemplateEditor(name);
        fireClick(findButton(sheet, '加食物'));
        await tick(160);
        const pickSheet = topSheet();
        assert.ok(pickSheet && pickSheet !== sheet, '点「加食物」没有调起既有的食物搜索弹层');
        assert.ok(pickSheet.textOf().includes('加进套餐'), '搜索弹层标题不对：' + pickSheet.textOf().slice(0, 80));
        await pickFoodInSheet(pickSheet, target.name);
        const editor = topSheet();
        assert.ok(editor.textOf().includes(target.name), '加完食物后编辑层没有出现新条目：' + editor.textOf().slice(0, 160));
        fireClick(findButton(editor, '保存到原套餐'));
        await tick(120);
        fireClick(findButton(topDialog(), '更新'));
        const saved = await waitFor(async () => {
          const hit = (await store.getMealTemplates()).find((t) => t.name === name);
          return hit && hit.items.length === 2 ? hit : null;
        });
        assert.ok(saved, '加食物后没有落库');
        assert.deepEqual(saved.items.map((i) => i.name), ['原有项', target.name], '加进去的条目顺序不对');
        const expected = nutrition.scaleFood(target.per100g, foodView.pickDefaultGrams(target));
        assert.equal(saved.items[1].kcal, expected.kcal, '新条目没有按库值换算：' + saved.items[1].kcal + ' / ' + expected.kcal);
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 套餐编辑：删到 0 项时拒绝保存并给中文原因', async () => {
      clearCaseOverlays();
      const name = '空套餐测试';
      await mealTemplateDrop(name);
      await store.saveMealTemplate({ name, slot: 'lunch', items: [{ name: '唯一项', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 }] });
      try {
        const sheet = await openMealTemplateEditor(name);
        const row = byClass(sheet, 'list__item').find((n) => n.textOf().includes('唯一项'));
        assert.ok(row, '编辑层里没有唯一项');
        fireClick(findButton(row, '删'));
        await tick(80);
        assert.equal(topSheet().textOf().includes('唯一项'), false, '删掉唯一一项后列表没刷新');
        fireClick(findButton(topSheet(), '保存到原套餐'));
        await tick(120);
        assert.ok(!topDialog(), '空套餐不该走到二次确认');
        assert.ok(caseToasts().some((t) => t.includes('至少要留一项')), '空套餐没有给中文原因：' + caseToasts().join(' | '));
        const hit = (await store.getMealTemplates()).find((t) => t.name === name);
        assert.ok(hit && hit.items.length === 1, '空套餐被写库了');
        assert.ok(topSheet(), '空套餐被拒后编辑层不该关掉（用户还要能加回来）');
        fireClick(findButton(topSheet(), '取消'));
        await tick(80);
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 套餐编辑：保存前二次确认，取消则原套餐一个字节不动', async () => {
      clearCaseOverlays();
      const name = '取消保存套餐';
      const A = { name: '取消项A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const B = { name: '取消项B', grams: 50, kcal: 60, carb: 6, protein: 3, fat: 2 };
      await mealTemplateDrop(name);
      const created = await store.saveMealTemplate({ name, slot: 'lunch', items: [A, B] });
      try {
        const sheet = await openMealTemplateEditor(name);
        const rowB = byClass(sheet, 'list__item').find((n) => n.textOf().includes(B.name));
        assert.ok(rowB, '编辑层里没有条目 B');
        fireClick(findButton(rowB, '删'));
        await tick(80);
        fireClick(findButton(topSheet(), '保存到原套餐'));
        await tick(120);
        const dialog = topDialog();
        assert.ok(dialog, '保存前没有二次确认');
        fireClick(findButton(dialog, '取消'));
        await tick(140);
        const after = (await store.getMealTemplates()).find((t) => t.name === name);
        assert.ok(after, '原套餐不见了');
        assert.equal(after.id, created.id, '取消后套餐 id 变了');
        assert.deepEqual(after.items, [A, B], '取消后原套餐被改动了');
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 套餐编辑：整日套餐也有「编辑」入口，打开的是整日套餐编辑层（保存接口是 saveDayTemplate）', async () => {
      clearCaseOverlays();
      const name = '整日套餐可编辑';
      await mealTemplateDrop(name);
      await store.saveDayTemplate({ name, meals: [
        { slot: 'breakfast', items: [{ name: '整日早项', grams: 50, kcal: 78, carb: 1, protein: 6, fat: 5 }] },
        { slot: 'lunch', items: [{ name: '整日午项', grams: 200, kcal: 260, carb: 58, protein: 5, fat: 1 }] },
      ] });
      try {
        const root = await renderView('food');
        const chip = byClass(root, 'tpl-chip').find((n) => n.textOf().includes(name));
        assert.ok(chip, '整日套餐 chip 没有渲染');
        assert.ok(findButton(chip, '编辑'), '整日套餐没有「编辑」入口');
        assert.ok(chip.walk().some((n) => String(n.className).split(/\s+/).includes('tpl-chip__del')), '整日套餐的删除入口不见了');
        fireClick(findButton(chip, '编辑'));
        await tick(140);
        const sheet = topSheet();
        assert.ok(sheet, '点「编辑」没有打开整日套餐编辑层');
        assert.ok(sheet.textOf().includes('编辑整日套餐 · ' + name), '打开的编辑层标题不对：' + sheet.textOf().slice(0, 90));
        assert.equal(byClass(sheet, 'day-meal').length, 2, '编辑层没有按模板里的餐次数渲染');
        fireClick(findButton(sheet, '取消'));
        await tick(80);
        assert.ok(!topSheet(), '取消后编辑层没有关闭');
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 整日套餐 chip：「编辑」入口 + 编辑层按餐次列出条目', async () => {
      clearCaseOverlays();
      const name = '整日编辑入口';
      await mealTemplateDrop(name);
      await store.saveDayTemplate({ name, meals: [
        { slot: 'breakfast', items: [{ name: '早项', grams: 50, kcal: 78, carb: 1, protein: 6, fat: 5 }] },
        { slot: 'lunch', items: [{ name: '午项', grams: 200, kcal: 260, carb: 58, protein: 5, fat: 1 }] },
      ] });
      try {
        const root = await renderView('food');
        const chip = byClass(root, 'tpl-chip').find((n) => n.textOf().includes(name));
        assert.ok(chip, '整日套餐 chip 没有渲染');
        const editBtn = findButton(chip, '编辑');
        assert.ok(editBtn, '整日套餐 chip 上没有「编辑」入口');
        assert.ok(editBtn.className.includes('btn--sm'), '编辑入口不是紧凑按钮：' + editBtn.className);
        assert.ok(findButton(chip, '×'), '整日套餐 chip 上的删除入口被挤掉了');

        fireClick(editBtn);
        await tick(140);
        const sheet = topSheet();
        assert.ok(sheet, '点「编辑」没有打开整日套餐编辑层');
        assert.ok(sheet.textOf().includes('编辑整日套餐 · ' + name), '编辑层标题不对：' + sheet.textOf().slice(0, 90));
        assert.ok(sheet.textOf().includes('保存后原套餐会被更新（不会另存一份）'), '编辑层没有说明会更新原套餐：' + sheet.textOf().slice(0, 140));
        const morning = dayMealBlock(sheet, '早餐');
        const noon = dayMealBlock(sheet, '午餐');
        assert.ok(morning && morning.textOf().includes('早项'), '编辑层没有按餐次列出条目（早餐）');
        assert.ok(noon && noon.textOf().includes('午项'), '编辑层没有按餐次列出条目（午餐）');
        assert.ok(findButton(morning, '加食物'), '早餐块缺少「加食物」入口');
        assert.ok(findButton(noon, '加食物'), '午餐块缺少「加食物」入口');
        assert.ok(findButton(morning, '删整餐'), '早餐块缺少「删整餐」入口');
        assert.ok(findButton(noon, '删整餐'), '午餐块缺少「删整餐」入口');
        const row = byClass(sheet, 'list__item').find((n) => n.textOf().includes('早项'));
        assert.ok(row && findButton(row, '删'), '条目行缺少「删」入口');
        fireClick(findButton(sheet, '取消'));
        await tick(80);
        assert.ok(!topSheet(), '取消后编辑层没有关闭');
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 整日套餐编辑：删条目要二次确认，保存后只更新那一餐的条目', async () => {
      clearCaseOverlays();
      const name = '整日删条目';
      const A = { name: '整删A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const B = { name: '整删B', grams: 50, kcal: 60, carb: 6, protein: 3, fat: 2 };
      const C = { name: '整留C', grams: 80, kcal: 88, carb: 8, protein: 4, fat: 2 };
      await mealTemplateDrop(name);
      const created = await store.saveDayTemplate({ name, meals: [
        { slot: 'lunch', items: [A, B] },
        { slot: 'dinner', items: [C] },
      ] });
      try {
        const sheet = await openDayTemplateEditor(name);
        const rowB = byClass(sheet, 'list__item').find((n) => n.textOf().includes(B.name));
        assert.ok(rowB, '编辑层里没有条目 B');
        fireClick(findButton(rowB, '删'));
        await tick(80);
        const dialog = topDialog();
        assert.ok(dialog, '删条目没有二次确认');
        assert.ok(dialog.textOf().includes('删除这一项？'), '删条目的确认框不是既有那套：' + dialog.textOf());
        assert.ok(dialog.textOf().includes(B.name), '确认框没有说明删的是哪一项：' + dialog.textOf());
        fireClick(findButton(dialog, '删除'));
        await tick(100);
        assert.equal(topSheet().textOf().includes(B.name), false, '确认后编辑层列表没刷新');

        fireClick(findButton(topSheet(), '保存到原套餐'));
        await tick(120);
        const saveDialog = topDialog();
        assert.ok(saveDialog, '保存前没有二次确认');
        assert.ok(saveDialog.textOf().includes('更新原套餐'), '确认框没有说清是更新原套餐：' + saveDialog.textOf());
        assert.ok(saveDialog.textOf().includes('不会另存一份'), '确认框没有说清不会另存一份：' + saveDialog.textOf());
        fireClick(findButton(saveDialog, '更新'));
        const saved = await waitFor(async () => {
          const hit = (await store.getMealTemplates()).find((t) => t.name === name);
          return hit && hit.meals.length === 2 && hit.meals[0].items.length === 1 ? hit : null;
        });
        assert.ok(saved, '保存后那一餐的条目没有更新');
        assert.equal(saved.id, created.id, '保存后套餐 id 变了（不是原地更新，而是派生了一份）');
        assert.equal((await mealTemplateByName(name)).length, 1, '保存后同名套餐出现了多份');
        assert.deepEqual(saved.meals.map((m) => m.slot), ['lunch', 'dinner'], '另一餐不该消失');
        assert.deepEqual(saved.meals[0].items.map((i) => i.name), [A.name], '删掉的那一项还在，或顺序不对');
        assert.deepEqual(saved.meals[1].items.map((i) => i.name), [C.name], '别的一餐被连带改动');
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 整日套餐编辑：给某一餐加食物（复用食物搜索弹层），保存后追加到那一餐', async () => {
      clearCaseOverlays();
      const foodView = await import('../views/food.js');
      const foodsMod = await import('../js/foods.js');
      const target = foodsMod.FOODS.find((f) => f && f.name && f.per100g && foodView.unitsOf(f).length === 1);
      assert.ok(target, '食物库里找不到单单位食物');
      const name = '整日加食物';
      await mealTemplateDrop(name);
      await store.saveDayTemplate({ name, meals: [
        { slot: 'breakfast', items: [{ name: '整加早项', grams: 50, kcal: 78, carb: 1, protein: 6, fat: 5 }] },
        { slot: 'lunch', items: [{ name: '整加午项', grams: 200, kcal: 260, carb: 58, protein: 5, fat: 1 }] },
      ] });
      try {
        const sheet = await openDayTemplateEditor(name);
        const noon = dayMealBlock(sheet, '午餐');
        assert.ok(noon, '编辑层里没有午餐块');
        fireClick(findButton(noon, '加食物'));
        await tick(180);
        const pickSheet = topSheet();
        assert.ok(pickSheet && pickSheet !== sheet, '点「加食物」没有调起既有的食物搜索弹层');
        assert.ok(pickSheet.textOf().includes('加进午餐'), '搜索弹层标题没有指向那一餐：' + pickSheet.textOf().slice(0, 60));
        await pickFoodInSheet(pickSheet, target.name);
        const editor = topSheet();
        assert.ok(editor && editor !== pickSheet, '选完食物后没有回到编辑层');
        assert.ok(dayMealBlock(editor, '午餐').textOf().includes(target.name), '加完食物后那一餐没有出现新条目');
        assert.equal(dayMealBlock(editor, '早餐').textOf().includes(target.name), false, '新食物被加到了别的餐次');

        fireClick(findButton(editor, '保存到原套餐'));
        await tick(120);
        fireClick(findButton(topDialog(), '更新'));
        const saved = await waitFor(async () => {
          const hit = (await store.getMealTemplates()).find((t) => t.name === name);
          const lunch = hit && hit.meals.find((m) => m.slot === 'lunch');
          return lunch && lunch.items.length === 2 ? hit : null;
        });
        assert.ok(saved, '加食物后没有落库');
        assert.deepEqual(saved.meals.find((m) => m.slot === 'lunch').items.map((i) => i.name), ['整加午项', target.name], '加进去的条目顺序不对');
        assert.equal(saved.meals.find((m) => m.slot === 'breakfast').items.length, 1, '早餐被连带改动');
        assert.equal(saved.meals.length, 2, '餐次数不该变化');
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 整日套餐编辑：删整餐要二次确认，保存后那一餐从套餐里消失', async () => {
      clearCaseOverlays();
      const name = '整日删整餐';
      await mealTemplateDrop(name);
      const created = await store.saveDayTemplate({ name, meals: [
        { slot: 'breakfast', items: [{ name: '整删早项', grams: 50, kcal: 78, carb: 1, protein: 6, fat: 5 }] },
        { slot: 'lunch', items: [{ name: '整删午项', grams: 200, kcal: 260, carb: 58, protein: 5, fat: 1 }] },
        { slot: 'dinner', items: [{ name: '整删晚项', grams: 150, kcal: 180, carb: 20, protein: 12, fat: 6 }] },
      ] });
      try {
        const sheet = await openDayTemplateEditor(name);
        const dinner = dayMealBlock(sheet, '晚餐');
        assert.ok(dinner, '编辑层里没有晚餐块');
        fireClick(findButton(dinner, '删整餐'));
        await tick(80);
        const dialog = topDialog();
        assert.ok(dialog, '删整餐没有二次确认');
        assert.ok(dialog.textOf().includes('删除这一餐？'), '删整餐的确认框不是既有那套：' + dialog.textOf());
        assert.ok(dialog.textOf().includes('晚餐'), '确认框没有说明删的是哪一餐：' + dialog.textOf());
        fireClick(findButton(dialog, '删除'));
        await tick(100);
        assert.equal(dayMealBlock(topSheet(), '晚餐'), null, '确认后编辑层没有移除那一餐');
        assert.ok(dayMealBlock(topSheet(), '午餐'), '别的餐次被连带删掉了');

        fireClick(findButton(topSheet(), '保存到原套餐'));
        await tick(120);
        fireClick(findButton(topDialog(), '更新'));
        const saved = await waitFor(async () => {
          const hit = (await store.getMealTemplates()).find((t) => t.name === name);
          return hit && hit.meals.length === 2 ? hit : null;
        });
        assert.ok(saved, '删整餐后没有落库');
        assert.deepEqual(saved.meals.map((m) => m.slot), ['breakfast', 'lunch'], '删掉的餐次还在，或顺序不对');
        assert.equal(saved.id, created.id, '保存后套餐 id 变了（不是原地更新）');
        assert.equal((await mealTemplateByName(name)).length, 1, '保存后同名套餐出现了多份');
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 整日套餐编辑：所有餐都删光时拒绝保存（中文原因、不写库、弹层不关）', async () => {
      clearCaseOverlays();
      const name = '整日空套餐';
      await mealTemplateDrop(name);
      const created = await store.saveDayTemplate({ name, meals: [
        { slot: 'breakfast', items: [{ name: '空早项', grams: 50, kcal: 78, carb: 1, protein: 6, fat: 5 }] },
        { slot: 'lunch', items: [{ name: '空午项', grams: 200, kcal: 260, carb: 58, protein: 5, fat: 1 }] },
      ] });
      try {
        await openDayTemplateEditor(name);
        for (const label of ['早餐', '午餐']) {
          fireClick(findButton(dayMealBlock(topSheet(), label), '删整餐'));
          await tick(80);
          fireClick(findButton(topDialog(), '删除'));
          await tick(100);
        }
        assert.equal(byClass(topSheet(), 'day-meal').length, 0, '两餐都删完了还有餐块残留');
        fireClick(findButton(topSheet(), '保存到原套餐'));
        await tick(140);
        assert.ok(!topDialog(), '空套餐不该走到二次确认');
        assert.ok(caseToasts().some((t) => t.includes('至少要留一餐')), '空套餐没有给中文原因：' + caseToasts().join(' | '));
        const hit = (await store.getMealTemplates()).find((t) => t.name === name);
        assert.ok(hit && hit.meals.length === 2, '空套餐被写库了');
        assert.equal(hit.id, created.id, '被拒的保存不该改到原套餐');
        assert.ok(topSheet(), '空套餐被拒后编辑层不该关掉（用户还要能加回来）');
        fireClick(findButton(topSheet(), '取消'));
        await tick(80);
        assert.ok(!topSheet(), '取消后编辑层没有关闭');
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 整日套餐编辑：只剩一餐时保存被数据层拒（至少两餐），不写库、弹层不关', async () => {
      clearCaseOverlays();
      const name = '整日剩一餐';
      await mealTemplateDrop(name);
      const created = await store.saveDayTemplate({ name, meals: [
        { slot: 'breakfast', items: [{ name: '剩早项', grams: 50, kcal: 78, carb: 1, protein: 6, fat: 5 }] },
        { slot: 'lunch', items: [{ name: '剩午项', grams: 200, kcal: 260, carb: 58, protein: 5, fat: 1 }] },
      ] });
      try {
        const sheet = await openDayTemplateEditor(name);
        fireClick(findButton(dayMealBlock(sheet, '午餐'), '删整餐'));
        await tick(80);
        fireClick(findButton(topDialog(), '删除'));
        await tick(100);
        assert.equal(byClass(topSheet(), 'day-meal').length, 1, '前置条件不成立：应只剩一餐');
        fireClick(findButton(topSheet(), '保存到原套餐'));
        await tick(120);
        fireClick(findButton(topDialog(), '更新'));
        await tick(220);
        assert.ok(caseToasts().some((t) => t.includes('整日套餐至少要两餐')), '只剩一餐时没有给数据层的中文原因：' + caseToasts().join(' | '));
        const hit = (await store.getMealTemplates()).find((t) => t.name === name);
        assert.ok(hit && hit.meals.length === 2, '只剩一餐的套餐被写库了');
        assert.equal(hit.id, created.id, '被拒的保存不该改到原套餐');
        assert.ok(topSheet(), '被拒后编辑层不该关掉（用户还要能加回来）');
        fireClick(findButton(topSheet(), '取消'));
        await tick(80);
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 整日套餐编辑：保存前二次确认，取消则原套餐一个字节不动', async () => {
      clearCaseOverlays();
      const name = '整日取消保存';
      const A = { name: '取消整A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const B = { name: '取消整B', grams: 50, kcal: 60, carb: 6, protein: 3, fat: 2 };
      await mealTemplateDrop(name);
      const created = await store.saveDayTemplate({ name, meals: [
        { slot: 'lunch', items: [A, B] },
        { slot: 'dinner', items: [{ name: '取消整晚', grams: 80, kcal: 88, carb: 8, protein: 4, fat: 2 }] },
      ] });
      try {
        const before = (await store.getMealTemplates()).find((t) => t.name === name);
        const sheet = await openDayTemplateEditor(name);
        fireClick(findButton(dayMealBlock(sheet, '晚餐'), '删整餐'));
        await tick(80);
        fireClick(findButton(topDialog(), '删除'));
        await tick(100);
        assert.equal(dayMealBlock(topSheet(), '晚餐'), null, '删整餐没有生效（前置条件不成立）');
        fireClick(findButton(topSheet(), '保存到原套餐'));
        await tick(120);
        const dialog = topDialog();
        assert.ok(dialog, '保存前没有二次确认');
        fireClick(findButton(dialog, '取消'));
        await tick(140);
        const after = (await store.getMealTemplates()).find((t) => t.name === name);
        assert.ok(after, '原套餐不见了');
        assert.equal(after.id, created.id, '取消后套餐 id 变了');
        assert.deepEqual(after, before, '取消后原套餐被改动了');
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 整日套餐编辑参数：dayTemplateEditPayload 带原套餐 id，且丢掉空餐', async () => {
      const foodView = await import('../views/food.js');
      const template = { id: '4243', name: '参数整日', kind: 'day', meals: [
        { slot: 'breakfast', items: [{ name: '旧早', grams: 50, kcal: 78, carb: 1, protein: 6, fat: 5 }] },
        { slot: 'lunch', items: [{ name: '旧午', grams: 200, kcal: 260, carb: 58, protein: 5, fat: 1 }] },
      ] };
      const meals = [
        { slot: 'breakfast', items: [{ name: '新早', grams: 60, kcal: 90, carb: 1, protein: 7, fat: 6 }] },
        { slot: 'lunch', items: [] },
        { slot: 'dinner', items: [{ name: '新晚', grams: 100, kcal: 133, carb: 2, protein: 20, fat: 3 }] },
      ];
      const payload = foodView.dayTemplateEditPayload(template, meals);
      assert.deepEqual(Object.keys(payload).sort(), ['id', 'meals', 'name'], '保存参数字段不对：' + Object.keys(payload).join(','));
      assert.equal(payload.id, '4243', '保存参数没带原套餐 id（编辑结果会变成另一个套餐）');
      assert.equal(payload.name, '参数整日', '保存参数把套餐名弄丢了');
      assert.deepEqual(payload.meals.map((m) => m.slot), ['breakfast', 'dinner'], '某一餐删到 0 项后没有被丢弃');
      assert.deepEqual(payload.meals.map((m) => m.items.map((i) => i.name)), [['新早'], ['新晚']], '保存参数的条目不对');
      assert.notEqual(payload.meals, meals, '保存参数应复制餐次数组');
      assert.notEqual(payload.meals[0].items, meals[0].items, '保存参数应复制条目数组');
      assert.notEqual(payload.meals[0].items[0], meals[0].items[0], '保存参数应复制条目对象');
      const empty = foodView.dayTemplateEditPayload(template, [{ slot: 'lunch', items: [] }, { slot: 'dinner' }]);
      assert.deepEqual(empty.meals, [], '全空的套餐应归一成空 meals（由调用方拒绝保存）');
      assert.equal(empty.id, '4243', '空套餐的保存参数同样带 id（拒绝逻辑在调用方）');

      // 复制条目只做浅拷贝、不挑字段：既有条目上的 fiber/sodium/foodId 等不能在这一步被丢掉
      const keep = foodView.dayTemplateEditPayload(template, [{
        slot: 'lunch',
        items: [{ name: '带字段', grams: 100, kcal: 100, carb: 1, protein: 1, fat: 1, fiber: 3.2, sodium: 400, foodId: 'f-1', confidence: 'high' }],
      }, { slot: 'dinner', items: [{ name: '凑两餐', grams: 80, kcal: 60, carb: 1, protein: 1, fat: 1 }] }]);
      assert.equal(keep.meals[0].items[0].fiber, 3.2, '保存参数把纤维弄丢了');
      assert.equal(keep.meals[0].items[0].sodium, 400, '保存参数把钠弄丢了');
      assert.equal(keep.meals[0].items[0].foodId, 'f-1', '保存参数把食物 id 弄丢了');
      assert.equal(keep.meals[0].items[0].confidence, 'high', '保存参数把置信度弄丢了');
    });


    // ---- 3.8.9 套餐改名：带 id 原地改那一条（不是派生第二个套餐） ----
    /** 编辑层里的「套餐名」输入框（aria-label 固定，两类编辑层共用同一个控件形状）。 */
    const nameInputOf = (sheet) => sheet.walk().find((n) => n.tagName === 'input' && n.getAttribute('aria-label') === '套餐名');
    /** chip 上的套餐名文案（.tpl-chip__name）。 */
    const chipNames = (root) => byClass(root, 'tpl-chip').map((n) => (byClass(n, 'tpl-chip__name')[0] || n).textOf());
    const mealKindCount = async () => (await store.getMealTemplates()).filter((t) => t.kind !== 'day').length;
    const openEditorFromChip = async (root, name, expectTitle) => {
      const chip = byClass(root, 'tpl-chip').find((n) => n.textOf().includes(name));
      assert.ok(chip, '套餐 chip 里找不到「' + name + '」');
      fireClick(findButton(chip, '编辑'));
      await tick(140);
      const sheet = topSheet();
      assert.ok(sheet && sheet.textOf().includes(expectTitle + name), '编辑层没打开：' + (sheet ? sheet.textOf().slice(0, 90) : '没有弹层'));
      return sheet;
    };

    await checkAsync('food 套餐改名：单餐套餐改名后 id 不变、套餐数不变、chip 文案立即更新', async () => {
      clearCaseOverlays();
      const oldName = '改名前单餐';
      const newName = '改名后单餐';
      const otherName = '旁观的单餐';
      for (const n of [oldName, newName, otherName]) await mealTemplateDrop(n);
      const A = { name: '改名项A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const created = await store.saveMealTemplate({ name: oldName, slot: 'lunch', items: [A] });
      const other = await store.saveMealTemplate({ name: otherName, slot: 'dinner', items: [A] });
      try {
        const root = await renderView('food');
        const kindCountBefore = await mealKindCount();
        const sheet = await openEditorFromChip(root, oldName, '编辑套餐 · ');
        const input = nameInputOf(sheet);
        assert.ok(input, '编辑层没有套餐名输入框（aria-label=套餐名）');
        assert.ok(sheet.textOf().includes('套餐名'), '编辑层没有「套餐名」标签：' + sheet.textOf().slice(0, 120));
        assert.equal(input.value, oldName, '套餐名输入框的默认值不是当前名字：' + input.value);

        input.value = newName;
        fireClick(findButton(sheet, '保存到原套餐'));
        await tick(120);
        const dialog = topDialog();
        assert.ok(dialog, '改名保存前没有二次确认');
        assert.ok(dialog.textOf().includes('更新原套餐'), '确认框没有说清是更新原套餐：' + dialog.textOf());
        assert.ok(dialog.textOf().includes(newName), '确认框没有带上新名字：' + dialog.textOf());
        fireClick(findButton(dialog, '更新'));
        const saved = await waitFor(async () => (await store.getMealTemplates()).find((t) => t.name === newName));
        assert.ok(saved, '改名没有落库');
        assert.equal(saved.id, created.id, '改名后套餐 id 变了（不是原地改，而是派生了一份）');
        assert.ok(!(await store.getMealTemplates()).some((t) => t.name === oldName), '旧名字的套餐还在（改名等于派生了一份）');
        assert.equal(await mealKindCount(), kindCountBefore, '改名后套餐数变了');
        const otherAfter = (await store.getMealTemplates()).find((t) => t.name === otherName);
        assert.ok(otherAfter, '旁观的套餐被改名弄丢了');
        assert.equal(otherAfter.id, other.id, '改名把另一个套餐的 id 也改了');
        assert.deepEqual(otherAfter.items.map((i) => i.name), [A.name], '改名动了另一个套餐的条目');

        // 同一个 root 上等 reload 画完：chip 文案必须自己更新（不经任何手工重渲染）
        const chips = await waitFor(async () => {
          const now = chipNames(root);
          return now.includes(newName) ? now : null;
        });
        assert.ok(chips, '保存后 chip 文案没有立即更新（reload 路径没跑）：' + chipNames(root).join('|'));
        assert.ok(!chips.includes(oldName), '保存后旧名字的 chip 还在：' + chips.join('|'));
      } finally {
        for (const n of [oldName, newName, otherName]) await mealTemplateDrop(n);
      }
    });

    await checkAsync('food 套餐改名：空名/纯空白被拒（中文原因、不写库、弹层不关）', async () => {
      clearCaseOverlays();
      const name = '拒空名单餐';
      await mealTemplateDrop(name);
      await store.saveMealTemplate({ name, slot: 'lunch', items: [{ name: '拒空项', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 }] });
      try {
        const root = await renderView('food');
        const sheet = await openEditorFromChip(root, name, '编辑套餐 · ');
        const input = nameInputOf(sheet);
        assert.ok(input, '编辑层没有套餐名输入框');
        const before = await store.getMealTemplates();
        let toastSeen = 0;
        for (const bad of ['', '   ', '\u3000\u3000']) {
          input.value = bad;
          fireClick(findButton(sheet, '保存到原套餐'));
          await tick(120);
          assert.ok(!topDialog(), `名字填「${bad}」时不该走到二次确认`);
          const toasts = caseToasts();
          assert.ok(toasts.length > toastSeen, `名字填「${bad}」时没有任何提示`);
          const last = toasts[toasts.length - 1];
          assert.ok(last.includes('套餐名') && last.includes('不能为空'), `空名的提示不是中文原因：${last}`);
          toastSeen = toasts.length;
          assert.ok(topSheet() && findButton(topSheet(), '保存到原套餐'), `名字填「${bad}」被拒后编辑层不该关掉`);
        }
        assert.deepEqual(await store.getMealTemplates(), before, '空名被拒后还是写库了');
        assert.ok((await store.getMealTemplates()).some((t) => t.name === name), '原套餐被空名覆盖掉了');
        fireClick(findButton(topSheet(), '取消'));
        await tick(80);
        assert.ok(!topSheet(), '取消后编辑层没有关闭');
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 套餐改名：改名 + 改条目一起保存，两者都生效', async () => {
      clearCaseOverlays();
      const oldName = '改名兼改项';
      const newName = '改名兼改项后';
      for (const n of [oldName, newName]) await mealTemplateDrop(n);
      const A = { name: '兼改A', grams: 100, kcal: 100, carb: 10, protein: 5, fat: 3 };
      const B = { name: '兼改B', grams: 50, kcal: 60, carb: 6, protein: 3, fat: 2 };
      const created = await store.saveMealTemplate({ name: oldName, slot: 'lunch', items: [A, B] });
      try {
        const root = await renderView('food');
        const sheet = await openEditorFromChip(root, oldName, '编辑套餐 · ');
        const rowB = byClass(sheet, 'list__item').find((n) => n.textOf().includes(B.name));
        assert.ok(rowB, '编辑层里没有条目 B');
        fireClick(findButton(rowB, '删'));
        await tick(80);
        const input = nameInputOf(sheet);
        assert.ok(input, '编辑层没有套餐名输入框');
        input.value = newName;
        fireClick(findButton(topSheet(), '保存到原套餐'));
        await tick(120);
        fireClick(findButton(topDialog(), '更新'));
        const saved = await waitFor(async () => (await store.getMealTemplates()).find((t) => t.name === newName));
        assert.ok(saved, '改名 + 改条目一起保存后没有落库');
        assert.equal(saved.id, created.id, '改名 + 改条目后套餐 id 变了');
        assert.deepEqual(saved.items.map((i) => i.name), [A.name], '改条目没生效（或顺序不对）');
        assert.ok(!(await store.getMealTemplates()).some((t) => t.name === oldName), '旧名字的套餐还在');
      } finally {
        for (const n of [oldName, newName]) await mealTemplateDrop(n);
      }
    });

    await checkAsync('food 整日套餐改名：id 不变、套餐数不变、chip 文案立即更新', async () => {
      clearCaseOverlays();
      const oldName = '改名前整日';
      const newName = '改名后整日';
      for (const n of [oldName, newName]) await mealTemplateDrop(n);
      const created = await store.saveDayTemplate({ name: oldName, meals: [
        { slot: 'breakfast', items: [{ name: '早改项', grams: 50, kcal: 78, carb: 1, protein: 6, fat: 5 }] },
        { slot: 'lunch', items: [{ name: '午改项', grams: 200, kcal: 260, carb: 58, protein: 5, fat: 1 }] },
      ] });
      try {
        const root = await renderView('food');
        const before = await store.getMealTemplates();
        const sheet = await openEditorFromChip(root, oldName, '编辑整日套餐 · ');
        const input = nameInputOf(sheet);
        assert.ok(input, '整日套餐编辑层没有套餐名输入框');
        assert.equal(input.value, oldName, '整日套餐名输入框的默认值不是当前名字：' + input.value);
        input.value = newName;
        fireClick(findButton(sheet, '保存到原套餐'));
        await tick(120);
        const dialog = topDialog();
        assert.ok(dialog, '整日套餐改名保存前没有二次确认');
        assert.ok(dialog.textOf().includes(newName), '确认框没有带上新名字：' + dialog.textOf());
        fireClick(findButton(dialog, '更新'));
        const saved = await waitFor(async () => (await store.getMealTemplates()).find((t) => t.name === newName));
        assert.ok(saved, '整日套餐改名没有落库');
        assert.equal(saved.id, created.id, '整日套餐改名后 id 变了（不是原地改）');
        assert.equal((await store.getMealTemplates()).length, before.length, '整日套餐改名后套餐总数变了');
        assert.deepEqual(saved.meals.map((m) => m.slot), ['breakfast', 'lunch'], '改名把餐次弄丢了');
        assert.ok(!(await store.getMealTemplates()).some((t) => t.name === oldName), '旧名字的整日套餐还在');
        const chips = await waitFor(async () => {
          const now = chipNames(root);
          return now.includes(newName) ? now : null;
        });
        assert.ok(chips, '整日套餐保存后 chip 文案没有立即更新：' + chipNames(root).join('|'));
        assert.ok(!chips.includes(oldName), '整日套餐保存后旧名字的 chip 还在：' + chips.join('|'));
      } finally {
        for (const n of [oldName, newName]) await mealTemplateDrop(n);
      }
    });

    await checkAsync('food 整日套餐改名：空名/纯空白被拒（中文原因、不写库、弹层不关）', async () => {
      clearCaseOverlays();
      const name = '拒空名整日';
      await mealTemplateDrop(name);
      await store.saveDayTemplate({ name, meals: [
        { slot: 'breakfast', items: [{ name: '拒早', grams: 50, kcal: 78, carb: 1, protein: 6, fat: 5 }] },
        { slot: 'lunch', items: [{ name: '拒午', grams: 200, kcal: 260, carb: 58, protein: 5, fat: 1 }] },
      ] });
      try {
        const root = await renderView('food');
        const sheet = await openEditorFromChip(root, name, '编辑整日套餐 · ');
        const input = nameInputOf(sheet);
        assert.ok(input, '整日套餐编辑层没有套餐名输入框');
        const before = await store.getMealTemplates();
        input.value = ' \u3000 ';
        fireClick(findButton(sheet, '保存到原套餐'));
        await tick(120);
        assert.ok(!topDialog(), '整日套餐空名不该走到二次确认');
        const toasts = caseToasts();
        const last = toasts[toasts.length - 1] || '';
        assert.ok(last.includes('套餐名') && last.includes('不能为空'), '整日套餐空名的提示不是中文原因：' + last);
        assert.deepEqual(await store.getMealTemplates(), before, '整日套餐空名被拒后还是写库了');
        assert.ok(topSheet() && findButton(topSheet(), '保存到原套餐'), '整日套餐空名被拒后编辑层不该关掉');
        fireClick(findButton(topSheet(), '取消'));
        await tick(80);
      } finally {
        await mealTemplateDrop(name);
      }
    });

    await checkAsync('food 整日套餐改名：改名 + 删一餐一起保存，两者都生效', async () => {
      clearCaseOverlays();
      const oldName = '改名兼删餐';
      const newName = '改名兼删餐后';
      for (const n of [oldName, newName]) await mealTemplateDrop(n);
      const created = await store.saveDayTemplate({ name: oldName, meals: [
        { slot: 'breakfast', items: [{ name: '兼早', grams: 50, kcal: 78, carb: 1, protein: 6, fat: 5 }] },
        { slot: 'lunch', items: [{ name: '兼午', grams: 200, kcal: 260, carb: 58, protein: 5, fat: 1 }] },
        { slot: 'dinner', items: [{ name: '兼晚', grams: 120, kcal: 160, carb: 2, protein: 24, fat: 4 }] },
      ] });
      try {
        const root = await renderView('food');
        const sheet = await openEditorFromChip(root, oldName, '编辑整日套餐 · ');
        fireClick(findButton(dayMealBlock(sheet, '晚餐'), '删整餐'));
        await tick(80);
        fireClick(findButton(topDialog(), '删除'));
        await tick(100);
        assert.equal(dayMealBlock(topSheet(), '晚餐'), null, '删整餐没有生效（前置条件不成立）');
        const input = nameInputOf(topSheet());
        assert.ok(input, '整日套餐编辑层没有套餐名输入框');
        input.value = newName;
        fireClick(findButton(topSheet(), '保存到原套餐'));
        await tick(120);
        fireClick(findButton(topDialog(), '更新'));
        const saved = await waitFor(async () => (await store.getMealTemplates()).find((t) => t.name === newName));
        assert.ok(saved, '整日套餐改名 + 删餐后没有落库');
        assert.equal(saved.id, created.id, '整日套餐改名 + 删餐后 id 变了');
        assert.deepEqual(saved.meals.map((m) => m.slot), ['breakfast', 'lunch'], '删掉的那一餐还在，或顺序不对');
        assert.deepEqual(saved.meals.map((m) => m.items.map((i) => i.name)), [['兼早'], ['兼午']], '其他餐的条目被连带改动');
      } finally {
        for (const n of [oldName, newName]) await mealTemplateDrop(n);
      }
    });

    // ---- 3.9 BMI 可视化：四档小人 / 指针百分比 / 边界提示 ----
    // 前面的用例拖过刻度尺、存过别的体重；这一段依赖种子状态（今天 68.4kg / 172cm），
    // 先把它钉回去（logWeight 按日期覆盖），免得断言跟着跑过的用例漂。
    await store.logWeight({ date: today, weightKg: SEED.weightKg });
    await checkAsync('weight BMI 区块：四档小人 + 当前档位高亮 + 指针百分比', async () => {
      const weightView = await import('../views/weight.js');
      const root = await renderView('weight');
      assertNoLeak(nodeText(root), 'weight(BMI)');

      // 种子：172cm / 68.4kg → 23.1（正常）
      const bmiValue = nutrition.bmi({ weightKg: SEED.weightKg, heightCm: 172 });
      assert.equal(bmiValue, 23.1, `种子数据下 BMI 应为 23.1：${bmiValue}`);

      const panel = byClass(root, 'bmi-panel');
      assert.equal(panel.length, 1, `BMI 区块应恰好一个：${panel.length}`);
      // 旧的「BMI + 药丸标签」一行必须已经换掉，不能两套并存
      assert.ok(!byClass(root, 'pill').some((n) => n.textOf().includes('BMI')), '旧的 BMI 药丸标签仍在');
      assert.equal(byClass(panel[0], 'bmi-value__num')[0].textOf(), '23.1', 'BMI 大号数值不对');
      assert.equal(byClass(panel[0], 'bmi-value__unit')[0].textOf(), 'BMI', '大号数值缺少 BMI 单位');

      // 四档小人：每档一个圆头 + 躯干/双臂/双腿三条 path，只有当前档位带 is-active
      const figures = byClass(panel[0], 'bmi-figure');
      assert.equal(figures.length, 4, `体态小人应为 4 档：${figures.length}`);
      assert.deepEqual(figures.map((n) => n.textOf()), ['偏瘦', '正常', '超重', '肥胖']);
      const active = figures.filter((n) => String(n.className).split(/\s+/).includes('is-active'));
      assert.equal(active.length, 1, `当前档位应恰好高亮一个：${active.length}`);
      assert.equal(active[0].textOf(), '正常', `高亮档位应与 bmiClass 一致：${active[0].textOf()}`);
      const drawn = byAttrClass(figures[0], 'bmi-body-line');
      assert.equal(drawn.length, 4, `小人应有 4 条描线（头 + 躯干 + 双臂 + 双腿）：${drawn.length}`);
      assert.equal(drawn.filter((n) => n.tagName === 'circle').length, 1, '小人缺少圆头');
      assert.equal(drawn.filter((n) => n.tagName === 'path').length, 3, '小人缺少躯干/双臂/双腿 path');
      assert.equal(byAttrClass(figures[3], 'bmi-body-line').length, 4, '四档小人应共用同一套骨架');
      // 骨架按档位变宽：肥胖档的肩宽必须大于偏瘦档，否则四条线看起来一模一样
      const shoulderOf = (node) => Number(/M (-?[\d.]+) /.exec(byAttrClass(node, 'bmi-body-line')[1].getAttribute('d'))[1]);
      assert.ok(Math.abs(shoulderOf(figures[3])) > Math.abs(shoulderOf(figures[0])), '肥胖档小人没有比偏瘦档更宽');

      // 指针位置 = (BMI − 14) / (34 − 14) × 100%，保留 1 位；端点与越界夹取
      const marker = byClass(panel[0], 'bmi-marker');
      assert.equal(marker.length, 1, '区间条缺少气泡指针');
      assert.equal(weightView.bmiScalePos(bmiValue), 45.5, `23.1 应对应 45.5%：${weightView.bmiScalePos(bmiValue)}`);
      assert.equal(marker[0].style.left, '45.5%', `指针位置不对：${marker[0].style.left}`);
      assert.equal(weightView.bmiScalePos(14), 0, '14 应对应 0%');
      assert.equal(weightView.bmiScalePos(18.5), 22.5, '18.5 应对应 22.5%');
      assert.equal(weightView.bmiScalePos(24), 50, '24 应对应 50%');
      assert.equal(weightView.bmiScalePos(28), 70, '28 应对应 70%');
      assert.equal(weightView.bmiScalePos(34), 100, '34 应对应 100%');
      assert.equal(weightView.bmiScalePos(9), 0, '低于 14 应夹到 0%');
      assert.equal(weightView.bmiScalePos(40), 100, '高于 34 应夹到 100%');
      assert.equal(weightView.bmiScalePos(Number.NaN), 0, '非法值不该算出 NaN%');
      assert.equal(byClass(marker[0], 'bmi-bubble')[0].textOf(), '23.1', '气泡没有显示当前 BMI');

      // 刻度与区间条同源：每个刻度落在自己的百分比上（指针因此对得上刻度）
      const ticks = byClass(panel[0], 'bmi-tick');
      assert.deepEqual(ticks.map((n) => n.textOf()), ['14', '18.5', '24', '28', '34']);
      assert.deepEqual(ticks.map((n) => n.style.left), ['0%', '22.5%', '50%', '70%', '100%'], '刻度位置与区间边界不对齐');
      const segs = byClass(panel[0], 'bmi-seg');
      assert.equal(segs.length, 4, `区间条应分 4 段：${segs.length}`);
      assert.deepEqual(segs.map((n) => n.style.width), ['22.5%', '27.5%', '20%', '30%'], '四段宽度不对');
      assert.deepEqual(byClass(panel[0], 'bmi-band').map((n) => n.textOf()), ['偏瘦', '正常', '超重', '肥胖']);
      assert.ok(nodeText(root).includes('区间后段'), '23.1 在正常档 83.6% 处，应显示「区间后段」');
    });

    await checkAsync('weight BMI 区块：上下两条边界提示与 bmiGaps 同源', async () => {
      const weightView = await import('../views/weight.js');
      const root = await renderView('weight');
      const text = nodeText(root);

      const gaps = nutrition.bmiGaps(23.1, 172);
      assert.deepEqual(gaps, { lower: { label: '偏瘦', kg: 13.6 }, upper: { label: '超重', kg: 2.7 } }, 'bmiGaps 结果与预期不符');
      assert.equal(byClass(root, 'bmi-gap').length, 2, '上下两条边界提示都要显示');
      assert.ok(text.includes('距「超重」还差 2.7 kg'), `缺少上边界提示：${text.slice(0, 240)}`);
      assert.ok(text.includes('距「偏瘦」还有 13.6 kg'), '缺少下边界提示');

      // 前 / 中 / 后段按档位内的相对位置算：<35% 前段、35–65% 中段、>65% 后段
      assert.equal(weightView.bmiBandPhase(18.5), '前段', '刚进正常档应是前段');
      assert.equal(weightView.bmiBandPhase(20.4), '前段', '34.5% 仍是前段');
      assert.equal(weightView.bmiBandPhase(20.5), '中段', '36.4% 进入中段');
      assert.equal(weightView.bmiBandPhase(23.1), '后段', '83.6% 是后段');
      assert.equal(weightView.bmiBandPhase(25), '前段', '超重档的 25% 是前段');
      assert.equal(weightView.bmiBandPhase(26), '中段', '超重档的一半是中段');
      assert.equal(weightView.bmiBandPhase(Number.NaN), '中段', '非法值回落到中段而不是 NaN');
    });

    await checkAsync('weight BMI 区块：缺身高或体重时整块不渲染', async () => {
      const weightView = await import('../views/weight.js');
      // 纯函数层：身高/体重缺一都返回 null，绝不产出 0 / NaN 的区块
      assert.equal(weightView.bmiPanel(SEED.weightKg, 0), null, '没有身高时不该出区块');
      assert.equal(weightView.bmiPanel(SEED.weightKg, Number.NaN), null, '身高非法时不该出区块');
      assert.equal(weightView.bmiPanel(0, 172), null, '没有体重时不该出区块');
      assert.equal(weightView.bmiPanel(null, 172), null, '体重为空时不该出区块');

      // DOM 层：把档案身高抹掉，整页不应再出现 BMI 区块
      const profile = await store.getProfile();
      assert.equal(Number(profile.heightCm), 172, '种子档案应带 172cm 身高');
      await store.saveProfile({ ...profile, heightCm: 0 });
      const noHeight = await renderView('weight');
      assert.equal(byClass(noHeight, 'bmi-panel').length, 0, '没有身高时仍渲染了 BMI 区块');
      assert.ok(!nodeText(noHeight).includes('BMI'), '没有身高时不该出现 BMI 字样');
      assert.equal(byClass(noHeight, 'bmi-figure').length, 0, '没有身高时不该有体态小人');
      // 还原档案，后面的用例还要用
      await store.saveProfile(profile);
      const restored = await renderView('weight');
      assert.equal(byClass(restored, 'bmi-panel').length, 1, '恢复身高后 BMI 区块没有回来');
    });

    // ---- 3.925 用户决策（需求 3）：体重页「最新」控件里小人下方的解释字样删除 + 历史记录改滚动容器 ----
    await checkAsync('weight 最新控件：小人下方那行解释字样已删除，BMI 面板其余元素一个不少', async () => {
      const weightView = await import('../views/weight.js');
      const root = await renderView('weight');
      const panel = byClass(root, 'bmi-panel');
      assert.equal(panel.length, 1, 'BMI 区块应恰好一个：' + panel.length);

      // ① 那行说明文字（含它的容器类）在整页里都不许再出现
      assert.equal(byClass(root, 'bmi-hint').length, 0, 'BMI 面板里仍有 .bmi-hint 容器（小人下方那行解释没删干净）');
      const panelText = panel[0].textOf();
      assert.ok(!panelText.includes('小人对应你的 BMI 区间'), '小人下方的解释字样仍在：' + panelText.slice(-160));
      assert.ok(!panelText.includes('线条越宽'), '小人下方解释字样的残句仍在：' + panelText.slice(-160));
      assert.ok(!panelText.includes('重新描一遍线'), '小人下方解释字样的残句仍在：' + panelText.slice(-160));

      // ② 小人本身与阶段线条必须保留（用户明确：只删说明，不删小人）
      assert.equal(byClass(panel[0], 'bmi-figure').length, 4, '体态小人被连带删掉了：' + byClass(panel[0], 'bmi-figure').length);
      assert.equal(byAttrClass(panel[0], 'bmi-body-line').length, 16, '四档小人的描线（头 + 躯干 + 双臂 + 双腿）少了几条');
      // ③ BMI 面板其余元素同样一个不少
      assert.equal(byClass(panel[0], 'bmi-value__num')[0].textOf(), '23.1', 'BMI 大号数值丢了');
      assert.equal(byClass(panel[0], 'bmi-marker').length, 1, '区间条气泡指针丢了');
      assert.equal(byClass(panel[0], 'bmi-tick').length, 5, '刻度丢了');
      assert.equal(byClass(panel[0], 'bmi-seg').length, 4, '区间条分段丢了');
      assert.equal(byClass(panel[0], 'bmi-band').length, 4, '区间条文字档位丢了');
      assert.equal(byClass(panel[0], 'bmi-gap').length, 2, '上下边界提示丢了');
      assert.ok(panelText.includes('处于'), '档位文案丢了：' + panelText.slice(0, 160));
      // 纯函数层的契约也没动
      assert.equal(weightView.bmiPanel(SEED.weightKg, 0), null, '没有身高时 bmiPanel 仍应返回 null');
      assert.ok(weightView.bmiPanel(SEED.weightKg, 172), 'bmiPanel 不应被这次改动影响');
    });

    await checkAsync('weight 历史记录：滚动容器（固定高度 + overflow-y:auto），行数与内容与改动前一致', async () => {
      const fsMod = await import('node:fs');
      // 与视图同口径的显示文本：设置默认 kg（前面的用例已复原），fmt1 = 一位小数
      const unit = (await store.getSettings()).weightUnit === 'jin' ? 'jin' : 'kg';
      const label = nutrition.weightUnitLabel(unit);
      const fmt1Unit = (w) => nutrition.kgToUnit(w.weightKg, unit).toFixed(1) + ' ' + label;
      const uiModLocal = await import('../js/ui.js');
      const metaOf = (w) => [uiModLocal.fmtDateCN(w.date), w.bodyFatPct != null ? `体脂 ${Number(w.bodyFatPct).toFixed(1)}%` : '', w.note || '']
        .filter(Boolean).join(' · ');
      // 之前这段用例补过 10~3 天前的点，历史里应有 12 条（种子里 2 条 + 8 条 + 前面用例补的）。
      const weights = await store.recentWeights(60);
      const sorted = weights.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));

      const root = await renderView('weight');
      const historyCard = byClass(root, 'card').find((n) => {
        const head = n.childNodes.find((c) => c && String(c.className).split(/\s+/).includes('card__head'));
        const title = head ? head.walk().find((c) => String(c.className).split(/\s+/).includes('card__title')) : null;
        return title && title.textOf() === '历史记录';
      });
      assert.ok(historyCard, '体重页没有「历史记录」卡');

      // ① 滚动容器：历史列表带 .list--scroll，且是「固定高度 + 纵向可滚」
      const scrollers = byClass(historyCard, 'list--scroll');
      assert.equal(scrollers.length, 1, '历史记录没有滚动容器（.list--scroll）：' + historyCard.textOf().slice(0, 160));
      const list = scrollers[0];
      assert.ok(String(list.className).split(/\s+/).includes('list'), '滚动容器丢了 .list 基础样式');
      assert.equal(byClass(historyCard, 'list').length, 1, '历史记录卡里应恰好一个列表');

      // 样式表里必须真的写着「固定高度 + overflow-y:auto + 移动端顺滑滚动」
      const cssText = fsMod.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
      const rule = /\.list--scroll\s*\{([^}]*)\}/.exec(cssText);
      assert.ok(rule, 'styles.css 里没有 .list--scroll 规则（只加类名不生效）');
      const decl = rule[1].replace(/\/\*[\s\S]*?\*\//g, '');
      assert.ok(/max-height:\s*\d+(px|rem|em|vh)/.test(decl), '.list--scroll 没有固定高度（max-height）：' + decl.trim());
      assert.ok(/overflow-y:\s*auto/.test(decl), '.list--scroll 不是纵向可滚（overflow-y: auto）：' + decl.trim());
      assert.ok(/-webkit-overflow-scrolling:\s*touch/.test(decl), '.list--scroll 缺少 -webkit-overflow-scrolling: touch（移动端不顺滑）：' + decl.trim());
      // 高度要落在「约 5~6 行」：每行 ≈ 56px（10px 上下内边距 + 两行文字），5~6 行 ≈ 280~340px
      const maxHeight = Number(/(?:max-height):\s*(\d+)px/.exec(decl)?.[1]);
      assert.ok(maxHeight >= 280 && maxHeight <= 340, '滚动容器高度不是约 5~6 行（' + maxHeight + 'px，期望 280~340）');

      // ② 行数与内容与改动前一致：滚动只改观感，不改渲染出来的行
      const rows = byClass(list, 'list__item');
      assert.equal(rows.length, sorted.length, '历史行数与库里的记录数不一致：' + rows.length + ' / ' + sorted.length);
      assert.ok(rows.length >= 2, '历史行数太少，证明不了滚动容器装得下：' + rows.length);
      const rowTextOf = (n) => {
        const main = n.childNodes.find((c) => c && String(c.className).split(/\s+/).includes('list__item--main'));
        assert.ok(main, '历史行缺少 .list__item--main：' + n.textOf());
        const value = main.childNodes.find((c) => c && String(c.className).split(/\s+/).includes('strong'));
        const meta = main.childNodes.find((c) => c && String(c.className).split(/\s+/).includes('list__item--meta'));
        return (value ? value.textOf() : '') + ' · ' + (meta ? meta.textOf() : '');
      };
      assert.deepEqual(
        rows.map(rowTextOf),
        sorted.map((w) => fmt1Unit(w) + ' · ' + metaOf(w)),
        '历史行的顺序或内容被这次改动动过了',
      );
      // 顺序：倒序（最新在上）—— 原实现就是倒序，这次一条都不许变
      const dates = sorted.map((w) => w.date);
      assert.deepEqual(dates, dates.slice().sort().reverse(), '前置：库里数据本身应按倒序排列');
      // ③ 60 天窗口逻辑没被绕过：recentWeights(60) 仍是数据源
      assert.equal(rows.length, weights.length, '行数必须等于 recentWeights(60) 的条数（60 天窗口逻辑不许改）');
    });

    // ---- 3.95 运动页：类型分组 / 强度档位 / 净消耗 ----
    await checkAsync('exercise 强度档位：每个类型记住上次的选择', async () => {
      const bag = new Map();
      const previous = globalThis.localStorage;
      globalThis.localStorage = {
        getItem: (k) => (bag.has(k) ? bag.get(k) : null),
        setItem: (k, v) => { bag.set(k, String(v)); },
        removeItem: (k) => { bag.delete(k); },
      };
      try {
        let root = await renderView('exercise');
        const typeSel = () => byClass(root, 'type-field')[0].walk().find((n) => n.tagName === 'select');
        const intSel = () => byClass(root, 'intensity-field')[0].walk().find((n) => n.tagName === 'select');

        typeSel().value = 'bike';
        fireChange(typeSel());
        assert.equal(intSel().value, 'road', '骑行第一次进来应是数据侧的中档（公路车）');

        intSel().value = 'commute';
        fireChange(intSel());
        assert.equal(bag.get('hms.ex.intensity.bike'), 'commute', '选了通勤档却没有记住');

        root = await renderView('exercise');
        typeSel().value = 'bike';
        fireChange(typeSel());
        assert.equal(intSel().value, 'commute', '重新进入运动页没有恢复上次的档位');

        typeSel().value = 'jog';
        fireChange(typeSel());
        assert.equal(intSel().value, 'steady', '没选过的类型该回到默认档，不该被骑行的记忆串味');
      } finally {
        if (previous === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = previous;
      }
    });

    await checkAsync('exercise 类型下拉：EXERCISE_TYPES 全量 + 按 group 分组', async () => {
      const root = await renderView('exercise');
      const field = byClass(root, 'type-field')[0];
      assert.ok(field, '运动页没有类型字段');
      const select = field.walk().find((n) => n.tagName === 'select');
      assert.ok(select, '类型字段里没有 select');

      assert.ok(nutrition.EXERCISE_TYPES.length >= 20, `类型不足 20 种：${nutrition.EXERCISE_TYPES.length}`);
      const groups = field.walk().filter((n) => n.tagName === 'optgroup');
      assert.deepEqual(
        groups.map((n) => n.getAttribute('label')),
        [...new Set(nutrition.EXERCISE_TYPES.map((t) => t.group))],
        'optgroup 的分组与顺序应照 EXERCISE_TYPES',
      );
      assert.ok(groups.length >= 3, `分组太少：${groups.length}`);

      const options = groups.flatMap((g) => g.walk().filter((n) => n.tagName === 'option'));
      assert.deepEqual(
        options.map((n) => n.value),
        nutrition.EXERCISE_TYPES.map((t) => t.value),
        '下拉里的类型与 EXERCISE_TYPES 不一致',
      );
      assert.ok(options.every((n) => n.textOf().length > 0), '有类型没有中文标签');
      assert.equal(select.value, nutrition.EXERCISE_TYPES[0].value, '类型下拉的初值应为第一项');
    });

    await checkAsync('exercise 强度下拉：带 intensities 的类型才出现，估算随档位变化', async () => {
      const root = await renderView('exercise');
      const hintText = () => byClass(root, 'estimate-hint')[0].textOf();
      const typeSelect = byClass(root, 'type-field')[0].walk().find((n) => n.tagName === 'select');
      const minutes = root.walk().find((n) => n.tagName === 'input' && n.type === 'number');
      minutes.value = '30';
      fireInput(minutes);

      // 不带档位的类型（椭圆机）：整块强度下拉不出现
      typeSelect.value = 'elliptical';
      fireChange(typeSelect);
      assert.equal(byClass(root, 'intensity-field').length, 0, '椭圆机没有档位，不该出现强度下拉');
      assert.equal(hintText(), '估算 137 kcal（椭圆机 · 30 分钟 · 净消耗）', `无档位类型的文案不对：${hintText()}`);

      // 带档位的类型（骑行，5 档）：出现强度下拉，默认取 met 与该类型默认 met 相同的一档
      const bike = nutrition.EXERCISE_TYPES.find((t) => t.value === 'bike');
      typeSelect.value = 'bike';
      fireChange(typeSelect);
      const field = byClass(root, 'intensity-field');
      assert.equal(field.length, 1, '骑行有 5 档，应出现强度下拉');
      assert.equal(field[0].walk().find((n) => n.tagName === 'span').textOf(), '强度 / 配速');
      const intensitySelect = field[0].walk().find((n) => n.tagName === 'select');
      assert.deepEqual(
        intensitySelect.walk().filter((n) => n.tagName === 'option').map((n) => n.value),
        bike.intensities.map((i) => i.value),
        '强度选项应来自该类型的 intensities',
      );
      assert.equal(intensitySelect.value, 'road', `默认档位应取 met=8 那一档：${intensitySelect.value}`);
      assert.equal(hintText(), `估算 239 kcal（骑行 · ${bike.intensities.find((i) => i.value === 'road').label} · 30 分钟 · 净消耗）`, `默认档位文案不对：${hintText()}`);

      // 换档位：估算数值随之变化
      intensitySelect.value = 'spin';
      fireChange(intensitySelect);
      assert.equal(hintText(), `估算 257 kcal（骑行 · ${bike.intensities.find((i) => i.value === 'spin').label} · 30 分钟 · 净消耗）`, `换档位后文案不对：${hintText()}`);
      assert.notEqual(
        nutrition.estimateBurn({ type: 'bike', minutes: 30, weightKg: 68.4, intensity: 'road' }),
        nutrition.estimateBurn({ type: 'bike', minutes: 30, weightKg: 68.4, intensity: 'spin' }),
        '两个档位的估算值不该相同',
      );

      // 换回不带到档位的类型：下拉整块收回
      typeSelect.value = 'yoga';
      fireChange(typeSelect);
      assert.equal(byClass(root, 'intensity-field').length, 0, '瑜伽没有档位，强度下拉应收回');
      assert.equal(hintText(), '估算 51 kcal（瑜伽 · 30 分钟 · 净消耗）', `换类型后文案不对：${hintText()}`);
    });

    await checkAsync('exercise 估算走净消耗口径：同一输入小于旧的 met×kg×h', async () => {
      const root = await renderView('exercise');
      const hintText = () => byClass(root, 'estimate-hint')[0].textOf();
      const typeSelect = byClass(root, 'type-field')[0].walk().find((n) => n.tagName === 'select');
      const minutes = root.walk().find((n) => n.tagName === 'input' && n.type === 'number');
      minutes.value = '30';
      fireInput(minutes);
      typeSelect.value = 'bike';
      fireChange(typeSelect);

      const net = nutrition.estimateBurn({ type: 'bike', minutes: 30, weightKg: SEED.weightKg, intensity: 'road' });
      const gross = Math.round(nutrition.exerciseMet('bike', 'road') * SEED.weightKg * 0.5);
      assert.equal(net, 239, `净消耗应为 (8−1)×68.4×0.5 = 239：${net}`);
      assert.equal(gross, 274, `旧口径应为 8×68.4×0.5 = 274：${gross}`);
      assert.ok(net < gross, `净消耗 ${net} 必须小于总消耗 ${gross}`);
      assert.equal(net, Math.round((nutrition.exerciseMet('bike', 'road') - 1) * SEED.weightKg * 0.5), '净消耗公式应扣掉 1 个 MET');
      assert.ok(hintText().includes('239'), `页面估算没有用净消耗：${hintText()}`);
      assert.ok(!hintText().includes('274'), `页面出现的还是旧口径的总额：${hintText()}`);
      assert.ok(hintText().includes('净消耗'), '文案没有写明净消耗口径');
      assert.ok(nodeText(root).includes('不含基础代谢'), '页面顶部没有说明净消耗口径');
      assert.ok(nodeText(root).includes(`按当前体重 ${SEED.weightKg} kg`), '页面顶部没有写明估算用的体重');
    });

    await checkAsync('exercise 保存：类型 / 强度 / 净消耗一起落库，列表显示中文标签', async () => {
      const root = await renderView('exercise');
      const typeSelect = byClass(root, 'type-field')[0].walk().find((n) => n.tagName === 'select');
      const minutes = root.walk().find((n) => n.tagName === 'input' && n.type === 'number');
      minutes.value = '30';
      fireInput(minutes);
      typeSelect.value = 'bike';
      fireChange(typeSelect);
      const intensitySelect = byClass(root, 'intensity-field')[0].walk().find((n) => n.tagName === 'select');
      intensitySelect.value = 'spin';
      fireChange(intensitySelect);

      fireClick(findButton(root, '保存运动'));
      await tick(220);
      const after = await store.daySummary(today);
      const saved = after.exercises.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
      assert.ok(saved, '保存后当天没有新增运动记录');
      assert.equal(saved.type, 'bike', '落库类型不对');
      assert.equal(saved.intensity, 'spin', 'intensity 没有一起落库');
      assert.equal(saved.minutes, 30, '落库时长不对');
      assert.equal(saved.kcalBurned, 257, `落库的应是净消耗估算值：${saved.kcalBurned}`);
      assert.ok(
        dom.body.childNodes.some((n) => String(n.className).split(/\s+/).includes('toast') && n.textOf().includes('运动已记录')),
        '保存后没有 toast 反馈',
      );

      const listed = await renderView('exercise');
      assert.ok(nodeText(listed).includes('骑行'), '列表没有显示中文类型标签');
      assert.ok(
        nodeText(listed).includes(nutrition.EXERCISE_TYPES.find((t) => t.value === 'bike').intensities.find((i) => i.value === 'spin').label),
        '列表没有带上档位名',
      );
      await store.deleteExercise(saved.id);
      assert.equal((await store.daySummary(today)).exercises.some((e) => e.id === saved.id), false, '收尾没有删掉测试记录');
    });

    await checkAsync('exercise 历史记录：旧 type 值（bike 等）仍渲染中文标签', async () => {
      const exerciseView = await import('../views/exercise.js');
      for (const legacyType of ['walk', 'jog', 'bike', 'swim', 'strength', 'other']) {
        const label = exerciseView.exerciseLabel(legacyType, '');
        assert.ok(label && !/[A-Za-z]/.test(label), `旧 type=${legacyType} 没有中文标签：${label}`);
      }
      assert.ok(exerciseView.exerciseLabel('bike', 'road').startsWith('骑行 · '), '带档位的记录应显示「类型 · 档位」');
      assert.equal(exerciseView.exerciseLabel('unknown-type', ''), '运动', '未知类型回落到「运动」');
      assert.equal(exerciseView.exerciseLabel('bike', 'not-a-real-intensity'), '骑行', '档位对不上时不硬贴一个名字');

      // 落一条旧形状的记录（type=bike，没有 intensity）：列表里仍要是「骑行」
      await store.logExercise({ date: today, type: 'bike', minutes: 20, kcalBurned: 100, note: '旧记录' });
      const root = await renderView('exercise');
      const text = nodeText(root);
      assert.ok(text.includes('骑行'), `旧记录 type=bike 没有中文标签：${text.slice(0, 300)}`);
      assert.ok(text.includes('旧记录'), '旧记录的备注没有渲染');
      assert.ok(!text.includes('bike ·'), '列表里漏出了英文 type 值');
      // 收尾：按备注找回这条（logExercise 返回的是 key，不是带 id 的记录）
      for (const row of (await store.daySummary(today)).exercises) {
        if (row.note === '旧记录') await store.deleteExercise(row.id);
      }
      assert.equal((await store.daySummary(today)).exercises.some((row) => row.note === '旧记录'), false, '收尾没有删掉旧记录用例');
    });

    // ---- 3.96 运动页「今日记录」：模式图（内联 SVG）+ 醒目消耗量 ----
    // 用户需求：「今日记录增加时变成运动模式图画加上消耗量的模式展示」。
    // 这一节只新增断言：钉住 24 种类型各有专属图、兜底不崩、条目结构与消耗量口径、
    // 旧记录仍显示中文、图标是装饰（读屏读不到 path 数据）、合计卡与条目求和一致、
    // 以及「消耗量必须比辅助信息醒目」这条视觉要求（读 styles.css 的字号/字重）。
    const EX_ICON_NOTE = '图标用例';
    const exCssText = (await import('node:fs')).readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    const exCssBlock = (selector) => {
      const re = new RegExp('(?:^|\\n)' + selector.split('.').join('\\.') + '\\s*\\{([^}]*)\\}');
      const hit = re.exec(exCssText);
      return hit ? hit[1].replace(/\/\*[\s\S]*?\*\//g, '') : null;
    };
    const exRows = (root, text) => byClass(root, 'ex-item')
      .filter((node) => (text ? node.textOf().includes(text) : true));
    const exDropRows = async (text) => {
      for (const row of (await store.daySummary(today)).exercises) {
        if (String(row.note || '') === text) await store.deleteExercise(row.id);
      }
    };

    await checkAsync('exercise 今日记录：24 种类型各有专属模式图（非空 SVG，且不是兜底图）', async () => {
      const view = await import('../views/exercise.js');
      const values = nutrition.EXERCISE_TYPES.map((t) => t.value);
      assert.equal(values.length, 24, '前置：运动类型应为 24 种：' + values.length);
      assert.deepEqual(view.exerciseIconKeys().slice().sort(), values.slice().sort(), '图标表与 EXERCISE_TYPES 不是一一对应（漏配或多配）');

      for (const value of values) await store.logExercise({ date: today, type: value, minutes: 10, kcalBurned: 10, note: EX_ICON_NOTE });
      const root = await renderView('exercise');
      const rows = exRows(root, EX_ICON_NOTE);
      assert.equal(rows.length, 24, '24 条记录没有各自渲染成一行：' + rows.length);
      const seen = [];
      for (const row of rows) {
        const value = row.getAttribute('data-type');
        seen.push(value);
        const slot = byClass(row, 'ex-item__icon')[0];
        assert.ok(slot, 'type=' + value + ' 的条目没有图标位');
        assert.equal(slot.getAttribute('data-icon'), value, 'type=' + value + ' 用的不是自己的模式图（实际 ' + slot.getAttribute('data-icon') + '）');
        const svgs = row.walk().filter((n) => n.tagName === 'svg');
        assert.equal(svgs.length, 1, 'type=' + value + ' 的条目应有且只有一张内联 SVG：' + svgs.length);
        const drawn = svgs[0].walk().filter((n) => n !== svgs[0] && ['g', 'path', 'circle', 'line', 'ellipse', 'rect', 'polyline'].includes(n.tagName));
        assert.ok(drawn.length >= 2, 'type=' + value + ' 的 SVG 是空的（只有一层壳）：' + drawn.length);
      }
      assert.deepEqual(seen.slice().sort(), values.slice().sort(), '有类型没有渲染出来');
      await exDropRows(EX_ICON_NOTE);
      assert.equal((await store.daySummary(today)).exercises.some((row) => row.note === EX_ICON_NOTE), false, '收尾没有清掉图标用例');
    });

    await checkAsync('exercise 今日记录：未知类型回落「其他」模式图，不崩也不留空', async () => {
      const view = await import('../views/exercise.js');
      assert.equal(view.exerciseIconKey('kayak-2027'), 'other', '没配图的类型应落到兜底的 other');
      assert.equal(view.exerciseIconKey(''), 'other', '空 type 应落到兜底');
      assert.equal(view.exerciseIconKey(null), 'other', 'null type 应落到兜底');
      assert.equal(view.exerciseIconKey(undefined), 'other', 'undefined type 应落到兜底');
      const fallback = view.exerciseIcon('kayak-2027');
      assert.ok(fallback.childNodes.length > 0, '兜底图标的 SVG 是空的');
      assert.ok(fallback.walk().some((n) => ['path', 'circle'].includes(n.tagName)), '兜底图标没有任何图元');

      await store.logExercise({ date: today, type: 'kayak-2027', minutes: 20, kcalBurned: 88, note: EX_ICON_NOTE });
      try {
        const root = await renderView('exercise');
        const row = exRows(root, EX_ICON_NOTE)[0];
        assert.ok(row, '未知类型的记录没有渲染出来');
        assert.equal(byClass(row, 'ex-item__icon')[0].getAttribute('data-icon'), 'other', '未知类型没有用兜底图');
        assert.ok(row.walk().some((n) => n.tagName === 'svg' && n.childNodes.length > 0), '未知类型的条目留了空白图标');
        assert.ok(byClass(row, 'ex-item__name')[0].textOf().includes('运动'), '未知类型没有回落成「运动」：' + byClass(row, 'ex-item__name')[0].textOf());
        assert.ok(nodeText(row).includes('−88'), '未知类型条目的消耗量不对：' + nodeText(row));
      } finally {
        await exDropRows(EX_ICON_NOTE);
      }
    });

    await checkAsync('exercise 今日记录：一条 = 模式图 + 中文名 + 时长 + 消耗量 + 删除', async () => {
      const root = await renderView('exercise');
      const row = exRows(root, SEED.burnedLabel)[0];
      assert.ok(row, '种子记录（jog / 慢跑）没有渲染成 .ex-item');
      assert.ok(String(row.className).split(/\s+/).includes('list__item'), '条目丢了既有类名 list__item');
      assert.equal(byClass(row, 'ex-item__icon').length, 1, '条目没有图标位');
      const name = byClass(row, 'ex-item__name')[0];
      assert.ok(name, '条目没有名称行');
      assert.equal(name.textOf(), '跑步 · 30 分钟', '名称行应是「类型 · 时长」：' + name.textOf());
      const kcal = byClass(row, 'ex-item__kcal-num')[0];
      assert.ok(kcal, '条目没有消耗量数值');
      assert.equal(kcal.textOf(), '−' + SEED.burned, '消耗量数值不对：' + kcal.textOf());
      assert.equal(byClass(row, 'ex-item__kcal-unit')[0].textOf(), 'kcal', '消耗量没有单位');
      assert.equal(byClass(row, 'list__item--main').filter((n) => n === byClass(row, 'list__item--main')[0]).length, 1, '条目丢了 .list__item--main');
      assert.ok(findButton(row, '删除'), '条目丢了删除按钮');
      // 图标在名字左边、消耗量在名字同一行的右侧
      const kids = row.childNodes.filter((n) => n && String(n.className).split(/\s+/).includes('ex-item__icon'));
      assert.equal(kids.length, 1, '图标的直接父节点不是条目本身');
      const line = byClass(row, 'ex-item__row')[0];
      assert.ok(line, '条目没有名字/消耗量的同一行容器');
      assert.equal(byClass(line, 'ex-item__name').length, 1, '名称不在同一行里');
      assert.equal(byClass(line, 'ex-item__kcal-num').length, 1, '消耗量不在同一行里');
    });

    await checkAsync('exercise 今日记录：消耗量文本 = estimateBurn 的估算值，档位进「强度：」行', async () => {
      const burn = nutrition.estimateBurn({ type: 'swim', minutes: 45, weightKg: SEED.weightKg, intensity: 'fast' });
      assert.ok(burn > 0, '前置：估算值应为正：' + burn);
      await store.logExercise({ date: today, type: 'swim', minutes: 45, kcalBurned: burn, intensity: 'fast', note: EX_ICON_NOTE });
      try {
        const root = await renderView('exercise');
        const row = exRows(root, EX_ICON_NOTE)[0];
        assert.equal(byClass(row, 'ex-item__kcal-num')[0].textOf(), '−' + burn, '消耗量没有用 estimateBurn 的结果：' + byClass(row, 'ex-item__kcal-num')[0].textOf() + ' / 期望 ' + burn);
        assert.equal(byClass(row, 'ex-item__name')[0].textOf(), '游泳 · 45 分钟', '名称行与时长不对：' + byClass(row, 'ex-item__name')[0].textOf());
        const meta = byClass(row, 'ex-item__meta')[0];
        assert.ok(meta, '带档位的记录没有辅助行');
        assert.ok(meta.textOf().includes('强度：快速'), '辅助行没有「强度：」：' + meta.textOf());
        assert.ok(nodeText(row).includes('游泳'), '条目没有中文类型名');
      } finally {
        await exDropRows(EX_ICON_NOTE);
      }
    });

    await checkAsync('exercise 今日记录：旧记录（walk / bike）仍显示中文名，不露英文 type', async () => {
      await store.logExercise({ date: today, type: 'walk', minutes: 25, kcalBurned: 60, note: EX_ICON_NOTE });
      await store.logExercise({ date: today, type: 'bike', minutes: 40, kcalBurned: 200, note: EX_ICON_NOTE });
      try {
        const root = await renderView('exercise');
        const rows = exRows(root, EX_ICON_NOTE);
        assert.equal(rows.length, 2, '旧记录没有各自渲染成一行：' + rows.length);
        const byType = (value) => rows.find((row) => row.getAttribute('data-type') === value);
        assert.equal(byClass(byType('walk'), 'ex-item__name')[0].textOf(), '走路 · 25 分钟', '旧 walk 记录没有显示中文名');
        assert.equal(byClass(byType('bike'), 'ex-item__name')[0].textOf(), '骑行 · 40 分钟', '旧 bike 记录没有显示中文名');
        const text = nodeText(root);
        assert.ok(!/walk ·/.test(text) && !/bike ·/.test(text), '列表里漏出了英文 type 值');
        assert.equal(byClass(byType('walk'), 'ex-item__icon')[0].getAttribute('data-icon'), 'walk', '旧记录的图标位没有按 type 对上');
        assert.equal(byClass(byType('bike'), 'ex-item__icon')[0].getAttribute('data-icon'), 'bike', '旧骑行记录的图标位没有按 type 对上');
      } finally {
        await exDropRows(EX_ICON_NOTE);
      }
    });

    await checkAsync('exercise 模式图是装饰：aria-hidden，条目文本里没有 SVG path 数据', async () => {
      const root = await renderView('exercise');
      const row = exRows(root, SEED.burnedLabel)[0];
      const slot = byClass(row, 'ex-item__icon')[0];
      assert.equal(slot.getAttribute('aria-hidden'), 'true', '图标容器没有 aria-hidden');
      const svg = row.walk().find((n) => n.tagName === 'svg');
      assert.ok(svg, '条目里没有 svg');
      assert.equal(svg.getAttribute('aria-hidden'), 'true', 'svg 没有 aria-hidden');
      const text = nodeText(row);
      // path 数据的特征：命令字母紧跟坐标数字（如 M26 / L23.6 / q5.6）。注意别误伤「kcal 18」这种正常文本。
      assert.ok(!/[MLCQAZmlhtcsqaz]-?\d/.test(text), '条目文本里漏进了 SVG 的 path 数据：' + text);
      assert.ok(!/d=|viewBox|<path|<svg/.test(text), '条目文本里漏进了 SVG 源码：' + text);
      assert.ok(text.includes('跑步') && text.includes('30 分钟') && text.includes('kcal'), '去读屏的文本缺信息：' + text);
      // 图标不许引外部资源：没有 <image>/<use>/<img>，属性里也没有 URL
      const rowNodes = row.walk();
      assert.equal(rowNodes.filter((n) => ['image', 'use', 'img'].includes(n.tagName)).length, 0, '图标里出现了外部引用节点');
      for (const node of rowNodes) {
        for (const value of Object.values(node.attributes || {})) {
          assert.ok(!/https?:|\/\/|data:|\.svg|\.png/i.test(String(value)), '图标属性里出现了外部资源：' + value);
        }
      }
    });

    await checkAsync('exercise 今日合计：分布图形存在，且总消耗 = 条目消耗量求和', async () => {
      const summary = await store.daySummary(today);
      assert.ok(summary.exercises.length >= 1, '前置：当天应有运动记录');
      const root = await renderView('exercise');
      const summaryCard = byClass(root, 'card').find((card) => {
        const head = (card.childNodes || []).find((n) => n && String(n.className).split(/\s+/).includes('card__head'));
        const title = head ? head.walk().find((n) => String(n.className).split(/\s+/).includes('card__title')) : null;
        return title && title.textOf() === '今日合计';
      });
      assert.ok(summaryCard, '运动页没有「今日合计」卡');
      assert.ok(nodeText(summaryCard).includes(String(Math.round(Number(summary.burned) || 0))), '合计卡没有显示总消耗：' + nodeText(summaryCard));

      const burnedNums = byClass(root, 'ex-item__kcal-num').map((n) => Number(String(n.textOf()).replace('−', '')));
      assert.equal(burnedNums.length, summary.exercises.length, '条目数与库里的记录数不一致：' + burnedNums.length);
      const total = burnedNums.reduce((a, b) => a + b, 0);
      assert.equal(total, summary.burned, '条目消耗量之和与 daySummary.burned 不一致：' + total + ' / ' + summary.burned);

      const bar = byClass(summaryCard, 'ex-summary__bar')[0];
      assert.ok(bar, '合计卡没有按种类分布的汇总条形');
      assert.equal(bar.getAttribute('aria-hidden'), 'true', '汇总条形是纯图形，应 aria-hidden');
      const segs = byClass(bar, 'ex-summary__seg');
      assert.ok(segs.length >= 1, '汇总条形没有任何分段');
      const widths = segs.map((seg) => Number(String(seg.style.width).replace('%', '')));
      assert.ok(widths.every((w) => Number.isFinite(w) && w > 0), '分段宽度不是正数：' + widths.join(','));
      assert.ok(Math.abs(widths.reduce((a, b) => a + b, 0) - 100) < 0.5, '分段宽度之和不是 100%：' + widths.join(','));
      const dots = byClass(summaryCard, 'ex-summary__dot');
      assert.ok(dots.length >= 1, '合计卡没有图例圆点序列');
      assert.ok(nodeText(summaryCard).includes('共 ' + summary.exercises.length + ' 次'), '合计卡没有显示次数：' + nodeText(summaryCard));
    });

    await checkAsync('exercise 今日记录：删除能力保留（二次确认后真的删掉，列表跟着少一条）', async () => {
      await store.logExercise({ date: today, type: 'yoga', minutes: 15, kcalBurned: 30, note: EX_ICON_NOTE });
      let root = await renderView('exercise');
      const row = exRows(root, EX_ICON_NOTE)[0];
      assert.ok(row, '前置：待删除的记录没有渲染出来');
      const before = (await store.daySummary(today)).exercises.length;
      fireClick(findButton(row, '删除'));
      await tick(40);
      const dialog = dom.body.childNodes.filter((n) => String(n.className).split(/\s+/).includes('modal-backdrop')).pop() || null;
      assert.ok(dialog, '点删除没有出现二次确认');
      assert.ok(dialog.textOf().includes('瑜伽 · 15 分钟'), '确认框没有说明删的是哪一条：' + dialog.textOf());
      fireClick(findButton(dialog, '删除'));
      await tick(220);
      const after = await store.daySummary(today);
      assert.equal(after.exercises.length, before - 1, '确认后记录没有被删掉：' + after.exercises.length);
      assert.equal(after.exercises.some((item) => item.note === EX_ICON_NOTE), false, '删掉的是别的记录');
      root = await renderView('exercise');
      assert.equal(exRows(root, EX_ICON_NOTE).length, 0, '删掉的记录还留在列表里');
    });

    await checkAsync('exercise 模式图：同一 group 内笔触 / viewBox 一致，跨组才换风格', async () => {
      const view = await import('../views/exercise.js');
      const byGroup = new Map();
      for (const type of nutrition.EXERCISE_TYPES) {
        const svg = view.exerciseIcon(type.value);
        assert.equal(svg.getAttribute('viewBox'), '0 0 48 48', 'type=' + type.value + ' 的 viewBox 不统一');
        assert.equal(svg.getAttribute('aria-hidden'), 'true', 'type=' + type.value + ' 的 svg 没有 aria-hidden');
        const ink = svg.childNodes.find((n) => n.tagName === 'g');
        assert.ok(ink, 'type=' + type.value + ' 的图标没有笔触层');
        const brush = {
          stroke: ink.getAttribute('stroke'),
          width: ink.getAttribute('stroke-width'),
          cap: ink.getAttribute('stroke-linecap'),
          join: ink.getAttribute('stroke-linejoin'),
        };
        assert.equal(brush.stroke, 'currentColor', 'type=' + type.value + ' 的线条没走 currentColor（颜色被写死在 SVG 里）');
        if (!byGroup.has(type.group)) byGroup.set(type.group, []);
        byGroup.get(type.group).push([type.value, brush]);
      }
      for (const [group, list] of byGroup) {
        const [firstValue, first] = list[0];
        for (const [value, brush] of list) {
          assert.deepEqual(brush, first, '「' + group + '」组内笔触不一致：' + value + ' ≠ ' + firstValue);
        }
      }
      const signatures = new Set([...byGroup.values()].map((list) => JSON.stringify(list[0][1])));
      assert.ok(signatures.size >= 3, '各组笔触几乎一样（分组等于没做）：' + signatures.size);
    });

    await checkAsync('exercise 模式图：44px 浅紫圆形底 + 居中（CSS 真的写着，不是只挂类名）', async () => {
      const iconBody = exCssBlock('.ex-item__icon');
      assert.ok(iconBody, 'styles.css 里没有 .ex-item__icon 规则（只加类名不生效）');
      const size = Number(/width:\s*(\d+)px/.exec(iconBody)?.[1]);
      assert.ok(size >= 40 && size <= 48, '图标圆底不在 40~48px：' + size);
      assert.ok(/height:\s*\d+px/.test(iconBody), '图标圆底没有固定高度：' + iconBody.trim());
      assert.ok(/border-radius:\s*(999px|50%)/.test(iconBody), '图标底不是圆形：' + iconBody.trim());
      assert.ok(/background:\s*var\(--brand-soft\)/.test(iconBody), '图标底没有用 --brand-soft 浅紫：' + iconBody.trim());
      assert.ok(/align-items:\s*center/.test(iconBody) && /justify-content:\s*center/.test(iconBody), '图标没有居中：' + iconBody.trim());
      const svgBody = exCssBlock('.ex-icon');
      assert.ok(svgBody, 'styles.css 里没有 .ex-icon 规则');
      assert.ok(/width:\s*\d+px/.test(svgBody), '.ex-icon 没有尺寸：' + svgBody.trim());

      const root = await renderView('exercise');
      const slot = byClass(root, 'ex-item__icon')[0];
      assert.ok(slot, '渲染出来的条目没有 .ex-item__icon');
      assert.equal(byClass(slot, 'ex-icon').length, 0, 'svg 的 class 走 setAttribute，不该落在 className 上');
      assert.equal(byAttrClass(slot, 'ex-icon').length, 1, '图标容器里没有 .ex-icon 的 svg');
    });

    await checkAsync('exercise 消耗量醒目性：字号 / 字重明显大于辅助信息（CSS 层钉死）', async () => {
      const kcalBody = exCssBlock('.ex-item__kcal-num');
      const metaBody = exCssBlock('.list__item--meta');
      assert.ok(kcalBody, 'styles.css 里没有 .ex-item__kcal-num 规则');
      assert.ok(metaBody, 'styles.css 里没有 .list__item--meta 规则');
      const kcalSize = Number(/font-size:\s*([\d.]+)px/.exec(kcalBody)?.[1]);
      const metaSize = Number(/font-size:\s*([\d.]+)px/.exec(metaBody)?.[1]);
      const kcalWeight = Number(/font-weight:\s*(\d+)/.exec(kcalBody)?.[1] || 400);
      const metaWeight = Number(/font-weight:\s*(\d+)/.exec(metaBody)?.[1] || 400);
      assert.ok(kcalSize >= 18, '消耗量字号只有 ' + kcalSize + 'px，不够醒目（应 ≥18px）');
      assert.ok(kcalSize - metaSize >= 5, '消耗量字号（' + kcalSize + 'px）没有明显大于辅助信息（' + metaSize + 'px）');
      assert.ok(kcalWeight >= 700, '消耗量字重只有 ' + kcalWeight + '，不够醒目');
      assert.ok(kcalWeight > metaWeight, '消耗量字重没有大于辅助信息：' + kcalWeight + ' / ' + metaWeight);
      assert.ok(/color:\s*var\(--brand-ink\)/.test(kcalBody), '消耗量没有用主色文字色区分：' + kcalBody.trim());

      // DOM 层：消耗量与辅助信息是两个不同节点，且各自挂着自己的类名
      const root = await renderView('exercise');
      const row = exRows(root, SEED.burnedLabel)[0];
      assert.equal(byClass(row, 'ex-item__kcal-num').length, 1, '条目里消耗量节点不唯一');
      assert.equal(byClass(row, 'ex-item__meta').length, 1, '条目里辅助行节点不唯一');
      assert.notEqual(byClass(row, 'ex-item__kcal-num')[0], byClass(row, 'ex-item__meta')[0], '消耗量与辅助信息是同一个节点');
    });

    await checkAsync('exercise 今日合计：分布聚合对空 / 坏输入不产出垃圾', async () => {
      const view = await import('../views/exercise.js');
      assert.deepEqual(view.exerciseDistribution([]), [], '空列表不该有分布项');
      assert.deepEqual(view.exerciseDistribution(null), [], 'null 不该崩，也不该有分布项');
      assert.equal(view.burnedOfItem({ kcalBurned: Infinity }), 0, 'Infinity 应兜底为 0');
      assert.equal(view.burnedOfItem({ kcalBurned: -5 }), 0, '负数应兜底为 0');
      assert.equal(view.burnedOfItem({ kcalBurned: 'abc' }), 0, '非数字应兜底为 0');
      assert.equal(view.burnedOfItem({ kcalBurned: 12.6 }), 13, '小数应取整');
      const dirty = view.exerciseDistribution([
        { id: 1, type: null, minutes: 'abc', kcalBurned: Infinity },
        { id: 2, type: 'jog', minutes: 30, kcalBurned: -5 },
        { id: 3, type: 'jog', minutes: 30, kcalBurned: 120 },
      ]);
      assert.equal(dirty.length, 2, '按类型聚合的组数不对：' + JSON.stringify(dirty));
      assert.ok(dirty.every((entry) => Number.isFinite(entry.kcal) && entry.kcal >= 0), '坏数据被算进了分布：' + JSON.stringify(dirty));
      assert.equal(dirty[0].value, 'jog', '消耗最高的组应排在前面');
      assert.equal(dirty[0].kcal, 120, 'jog 的合计应是 120（−5 与 Infinity 都按 0 处理）');
      assert.equal(dirty[0].label, '跑步', '分布项的标签应是中文名');
      assert.equal(dirty[1].key, 'other', '未知类型应落到 other 图标键');
    });

    // ---- 3.97 整日套餐入口：无套餐 + 当天 ≥2 餐也要可达 ----
    await checkAsync('food 整日套餐入口：无套餐且当天 ≥2 餐仍渲染，<2 餐整块不渲染', async () => {
      for (const template of await store.getMealTemplates()) await store.deleteMealTemplate(template.id);
      assert.equal((await store.getMealTemplates()).length, 0, '起点应是「一个套餐都没有」');
      const summary = await store.daySummary(today);
      assert.ok(summary.meals.length >= 2, `种子数据当天应已有 ≥2 餐：${summary.meals.length}`);

      const root = await renderView('food');
      const text = nodeText(root);
      assert.equal(byClass(root, 'template-card').length, 1, '无套餐 + 当天 ≥2 餐时应渲染套餐卡片');
      assert.ok(text.includes('整日套餐'), '卡片标题应为「整日套餐」而不是空无内容的「常吃套餐」');
      assert.ok(!text.includes('常吃套餐'), '一个套餐都没有时不该说「常吃套餐」');
      assert.ok(findButton(root, '把今天存为整日套餐'), '整日套餐卡片缺少「把今天存为整日套餐」入口');
      assert.equal(byClass(root, 'tpl-chip').length, 0, '没有套餐时不该有 chip');

      // 翻到前一天（一餐都没有）：整块不渲染
      fireClick(findButton(root, '‹ 前一天'));
      await tick(300);
      const yesterdayText = nodeText(root);
      assert.ok(yesterdayText.includes('这一天还没有饮食记录'), `没翻到前一天：${yesterdayText.slice(0, 160)}`);
      assert.equal(byClass(root, 'template-card').length, 0, '当天 <2 餐时不该渲染套餐卡片');
      assert.ok(!yesterdayText.includes('整日套餐'), '当天 <2 餐时不该出现「整日套餐」');
      assert.ok(!findButton(root, '把今天存为整日套餐'), '当天 <2 餐时不该出现存入口');
      assert.ok(!yesterdayText.includes('常吃套餐'), '当天 <2 餐时不该出现「常吃套餐」');
    });

    // ---- 4. 空数据态：不能白屏、不能 NaN ----
    await checkAsync('空数据时 dashboard 不白屏', async () => {
      await store.clearAllData();
      const root = await renderView('dashboard');
      const text = nodeText(root);
      assert.ok(root.childNodes.length > 0, '空数据时根节点没有子元素');
      assertNoLeak(text, 'dashboard(空)');
      // 用户决策（结构变更）：今日页不再有餐次块，所以「今天还没有饮食记录」这条空态引导随块一起消失；
      // 空数据下今日页该有体重「未记录」+ 页面骨架 + 宏量营养素与目标卡（钠照常存在，只是说「暂无数据」）。
      for (const needle of ['未记录', '今日总览', '宏量营养素与目标', '钠']) {
        assert.ok(text.includes(needle), `空状态缺少「${needle}」`);
      }
      assert.ok(!text.includes('今日餐次'), '空数据下今日页仍留着「今日餐次」标题：' + text.slice(0, 240));
      const dashMacroEmpty = byClass(root, 'card').find((n) => n.textOf().includes('宏量营养素'));
      assert.ok(dashMacroEmpty, '空数据下今日页没有宏量营养素卡');
      assert.ok(dashMacroEmpty.textOf().includes('暂无钠数据'), '空数据下钠行没有说「暂无钠数据」：' + dashMacroEmpty.textOf());
      // 缺数据不是 0：主数值位必须是「暂无数据」，也不许画 0% 的假进度（那会被读成「今天没吃钠」）
      const emptySodium = byClass(dashMacroEmpty, 'macro').find((n) => n.textOf().startsWith('钠 ')) || null;
      assert.ok(emptySodium, '空数据下宏量营养素卡里没有钠行：' + dashMacroEmpty.textOf().slice(0, 240));
      assert.ok(emptySodium.textOf().includes('暂无数据'), '空数据下钠行主数值位没有说「暂无数据」：' + emptySodium.textOf());
      assert.ok(!emptySodium.textOf().includes('0.0'), '空数据下钠行仍在画 0.0：' + emptySodium.textOf());
      assert.equal(byClass(emptySodium, 'bar').length, 0, '空数据下钠行画了假进度条：' + emptySodium.textOf());
    });

    await checkAsync('空数据时 weight 不白屏', async () => {
      const root = await renderView('weight');
      const text = nodeText(root);
      assert.ok(root.childNodes.length > 0, '空数据时根节点没有子元素');
      assertNoLeak(text, 'weight(空)');
      assert.ok(text.includes('还没有体重数据') || text.includes('暂无历史记录'), '空状态缺少引导文案');
      assert.ok(text.includes('保存体重'), '空状态仍应能录入');
    });

    await checkAsync('空数据时 water / exercise / food 同样可用', async () => {
      for (const name of ['water', 'exercise', 'food']) {
        const root = await renderView(name);
        assertNoLeak(nodeText(root), `${name}(空)`);
        assert.ok(root.childNodes.length > 0, `${name} 空数据时白屏`);
      }
    });

    // ---- 4.1 缺数据不是 0：钠行三态（全缺 / 部分缺 / 完整）----
    // 食物库多数条目没有 sodium 字段。若把缺失照常画成 0.0，用户会读成「今天完全没摄入钠」，
    // 真相是「数据未知」—— 与膳食纤维「缺数据不显示纤 0」同一条红线（见 views/dashboard.js 的 sodiumRow）。
    await checkAsync('dashboard 钠行三态：全缺说「暂无数据」不画假进度 / 部分缺标注已知和 / 完整数据带进度条，都不影响碳水蛋白脂肪', async () => {
      clearCaseOverlays();
      const dashView = await import('../views/dashboard.js');
      const targets = {
        calorieTarget: 1800,
        carb: { g: 200, pct: 50 }, protein: { g: 90, pct: 20 }, fat: { g: 60, pct: 30 },
        fiber: { g: 25 }, sodium: { mg: 2000 },
      };
      const renderDash = async () => {
        const root = new dom.FakeNode('div');
        await dashView.render(root, { targets });
        return root;
      };
      const macroCardOf = (root) => {
        const card = byClass(root, 'card').find((n) => n.textOf().includes('宏量营养素'));
        assert.ok(card, '今日页没有宏量营养素卡：' + nodeText(root).slice(0, 200));
        return card;
      };
      const rowOf = (card, label) => {
        const row = byClass(card, 'macro').find((n) => n.textOf().startsWith(label + ' ')) || null;
        assert.ok(row, '宏量营养素卡里没有「' + label + '」行：' + card.textOf().slice(0, 300));
        return row;
      };
      // 回归保护：钠的特判不许连累碳水 / 蛋白质 / 脂肪（读数与进度条都要与 daySummary 的摄入一致）
      const assertMacrosIntact = (card, intake, stage) => {
        for (const [label, key, target] of [['碳水', 'carb', '200'], ['蛋白质', 'protein', '90'], ['脂肪', 'fat', '60']]) {
          const row = rowOf(card, label);
          assert.ok(row.textOf().includes(intake[key].toFixed(1) + ' / ' + target + ' g'),
            stage + '：钠的特判把「' + label + '」读数带歪了（期望 ' + intake[key].toFixed(1) + ' / ' + target + ' g）：' + row.textOf());
          assert.equal(byClass(row, 'bar').length, 1, stage + '：「' + label + '」的进度条被钠的特判连累丢了');
        }
      };
      const noSodium = { name: '钠缺数据测试项', grams: 100, kcal: 200, carb: 30, protein: 10, fat: 5 };
      const withSodium = { name: '钠有数据测试项', grams: 100, kcal: 200, carb: 30, protein: 10, fat: 5, sodium: 480 };
      let missMealId = null;
      let knownMealId = null;
      try {
        // ① 全部缺数据：当天有餐次，但一条 sodium 都没有
        missMealId = await store.logMeal({ date: today, slot: 'lunch', source: 'manual', items: [{ ...noSodium }] });
        const rootA = await renderDash();
        const cardA = macroCardOf(rootA);
        const sodiumA = rowOf(cardA, '钠');
        const textA = sodiumA.textOf();
        assert.ok(textA.includes('暂无数据'), '①钠全缺：主数值位没有说「暂无数据」：' + textA);
        assert.ok(!textA.includes('0.0'), '①钠全缺：仍画了 0.0（会被读成「今天没吃钠」）：' + textA);
        assert.ok(textA.includes('/ 2000 mg'), '①钠全缺：丢了上限口径（应仍显示 / 2000 mg）：' + textA);
        assert.ok(textA.includes('食物库暂无这项数据'), '①钠全缺：没有保留说明行：' + textA);
        assert.equal(byClass(sodiumA, 'bar').length, 0, '①钠全缺：画了假进度条：' + textA);
        assert.equal(byClass(sodiumA, 'bar__fill').length, 0, '①钠全缺：画了假的 0% 填充：' + textA);
        assertMacrosIntact(cardA, (await store.daySummary(today)).intake, '①钠全缺');

        // ② 部分条目有钠数据：报已知值之和，并标注「（部分食物无数据）」
        knownMealId = await store.logMeal({ date: today, slot: 'dinner', source: 'manual', items: [{ ...withSodium }] });
        const rootB = await renderDash();
        const cardB = macroCardOf(rootB);
        const sodiumB = rowOf(cardB, '钠');
        const textB = sodiumB.textOf();
        assert.ok(textB.includes('480.0 / 2000 mg'), '②钠部分缺：主数值应为已知和 480.0 / 2000 mg：' + textB);
        assert.ok(textB.includes('（部分食物无数据）'), '②钠部分缺：没有标注「（部分食物无数据）」：' + textB);
        assert.ok(!textB.includes('暂无数据'), '②钠部分缺：有已知值却仍说「暂无数据」：' + textB);
        assert.equal(byClass(sodiumB, 'bar').length, 1, '②钠部分缺：已知值应带进度条：' + textB);
        assertMacrosIntact(cardB, (await store.daySummary(today)).intake, '②钠部分缺');

        // ③ 完整数据：所有条目都有 sodium → 照常 X / 上限 + 进度条，不再提缺数据
        await store.deleteMeal(missMealId);
        missMealId = null;
        const rootC = await renderDash();
        const cardC = macroCardOf(rootC);
        const sodiumC = rowOf(cardC, '钠');
        const textC = sodiumC.textOf();
        assert.ok(textC.includes('480.0 / 2000 mg'), '③钠完整：主数值不对：' + textC);
        assert.ok(!textC.includes('部分食物无数据'), '③钠完整：不该再说「部分食物无数据」：' + textC);
        assert.ok(!textC.includes('暂无数据'), '③钠完整：不该说「暂无数据」：' + textC);
        assert.equal(byClass(sodiumC, 'bar').length, 1, '③钠完整：没有进度条：' + textC);
        assert.equal(byClass(sodiumC, 'bar__fill')[0].style.width, '24%',
          '③钠完整：进度条宽度不对（480 / 2000 应为 24%）：' + byClass(sodiumC, 'bar__fill')[0].style.width);
        assertMacrosIntact(cardC, (await store.daySummary(today)).intake, '③钠完整');
      } finally {
        if (missMealId != null) await store.deleteMeal(missMealId);
        if (knownMealId != null) await store.deleteMeal(knownMealId);
      }
    });

    // ---- 5. iOS 安装引导（Safari → 分享 → 添加到主屏幕）与存储持久化 ----
    // 每个用例都 import 一份新的 app.js（query 不同 → 独立模块实例）：模块内「只挂一次」的引用不跨用例串味，
    // 否则「standalone 下不出现」可能因为上一层已经挂过而假通过。
    let iosSeq = 0;
    const freshApp = () => import('../app.js?iosCase=' + (iosSeq += 1));
    const hintNodes = () => dom.body.childNodes.filter((n) => String(n.className).split(/\s+/).includes('ios-hint'));
    const clearHints = () => { for (const n of [...hintNodes()]) n.remove(); };
    const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
    const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';

    /** 假 UA / 假 matchMedia / 假 localStorage：注入 → 断言 → 无条件还原（含 Node 只读的 navigator 描述符）。 */
    const withIosEnv = async (fn) => {
      const win = globalThis.window;
      const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      const prevStorage = globalThis.localStorage;
      const prevMatchMedia = win.matchMedia;
      const prevNavOnWin = win.navigator;
      const prevBridge = win.HmsBridge;
      const bag = new Map();
      const setNav = (value) => Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
      const setUa = (ua, extra = {}) => { const nav = { userAgent: ua, ...extra }; setNav(nav); win.navigator = nav; return nav; };
      globalThis.localStorage = {
        getItem: (key) => (bag.has(key) ? bag.get(key) : null),
        setItem: (key, value) => { bag.set(key, String(value)); },
        removeItem: (key) => { bag.delete(key); },
      };
      win.matchMedia = () => ({ matches: false });
      try {
        return await fn({ win, bag, setUa });
      } finally {
        clearHints();
        if (prevBridge === undefined) delete win.HmsBridge; else win.HmsBridge = prevBridge;
        if (prevMatchMedia === undefined) delete win.matchMedia; else win.matchMedia = prevMatchMedia;
        if (prevNavOnWin === undefined) delete win.navigator; else win.navigator = prevNavOnWin;
        if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
        if (prevStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevStorage;
      }
    };

    await checkAsync('iOS 安装引导：iPhone Safari 非 standalone 下出现在页面最顶部', async () => {
      await withIosEnv(async ({ setUa }) => {
        const app = await freshApp(); // import 时环境是中性桌面 UA，boot() 自己不会弹提示
        setUa(IPHONE_UA);
        assert.equal(app.shouldShowIosHint(), true, 'iPhone Safari 非 standalone 应显示安装引导');
        const hint = app.setupIosInstallHint();
        assert.ok(hint, 'setupIosInstallHint 没有返回提示条节点');
        assert.equal(hintNodes().length, 1, '提示条应恰好插入一个');
        assert.equal(dom.body.childNodes[0], hint, '提示条应插在文档最前面（顶部通栏）');
        assert.ok(hint.textOf().includes('添加到主屏幕'), '提示文案不对：' + hint.textOf());
        assert.ok(hint.textOf().includes('分享'), '提示条没有告诉用户点「分享」');
        assert.ok(findButton(hint, '×'), '提示条缺少关闭按钮');
        assert.equal(app.setupIosInstallHint(), null, '已经挂上时不应重复插入');
        assert.equal(hintNodes().length, 1, '重复调用后提示条数量应仍为 1');
      });
    });

    await checkAsync('iOS 安装引导：standalone（display-mode / navigator.standalone）下绝不出现', async () => {
      await withIosEnv(async ({ win, setUa }) => {
        const app = await freshApp();
        setUa(IPHONE_UA);
        win.matchMedia = () => ({ matches: true });
        assert.equal(app.shouldShowIosHint(), false, 'display-mode: standalone 下不应显示');
        assert.equal(app.setupIosInstallHint(), null, 'display-mode: standalone 下不应插入提示条');
        assert.equal(hintNodes().length, 0, 'standalone 下页面里不应有提示条');
        win.matchMedia = () => ({ matches: false });
        win.navigator = { userAgent: IPHONE_UA, standalone: true };
        assert.equal(app.shouldShowIosHint(), false, 'navigator.standalone 下不应显示');
        assert.equal(app.setupIosInstallHint(), null, 'navigator.standalone 下不应插入提示条');
        assert.equal(hintNodes().length, 0, 'navigator.standalone 下页面里不应有提示条');
      });
    });

    await checkAsync('iOS 安装引导：点关闭后记住，重开页面也不再出现', async () => {
      await withIosEnv(async ({ bag, setUa }) => {
        const app = await freshApp();
        setUa(IPHONE_UA);
        const hint = app.setupIosInstallHint();
        assert.ok(hint, '前置：iPhone Safari 非 standalone 应先出现提示条');
        fireClick(findButton(hint, '×'));
        assert.equal(bag.get('hms.ios.hint.dismissed'), '1', '关闭没有把标记写进 localStorage');
        assert.equal(hintNodes().length, 0, '关闭后提示条没有从页面上移除');
        assert.equal(app.shouldShowIosHint(), false, '关闭后不应再显示');
        assert.equal(app.setupIosInstallHint(), null, '关闭后不应再插入提示条');

        // 刷新 = 另起一份实例，但标记还在：依然不能出现
        const reopened = await freshApp();
        assert.equal(reopened.shouldShowIosHint(), false, '重开页面后（标记还在）不应再显示');
        assert.equal(reopened.setupIosInstallHint(), null, '重开页面后不应插入提示条');
        assert.equal(hintNodes().length, 0, '重开页面后页面里不应出现提示条');
      });
    });

    await checkAsync('iOS 安装引导：非 iOS 与 APK 内不出现（iPadOS 桌面 UA 仍算 iOS）', async () => {
      await withIosEnv(async ({ win, setUa }) => {
        const app = await freshApp();
        for (const ua of [
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Mobile Safari/537.36',
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36',
          MAC_UA,
        ]) {
          setUa(ua);
          assert.equal(app.shouldShowIosHint(), false, '非 iOS 不应显示引导：' + ua.slice(0, 40));
        }
        assert.equal(app.setupIosInstallHint(), null, '非 iOS 不应插入提示条');
        assert.equal(hintNodes().length, 0, '非 iOS 页面里不应有提示条');
        // iPadOS 13+ 默认发桌面 UA，靠多点触控与真 Mac 区分
        setUa(MAC_UA, { maxTouchPoints: 5 });
        assert.equal(app.shouldShowIosHint(), true, 'iPadOS 桌面 UA（多点触控）应显示引导');
        // APK 内走原生桥，不做 Web 安装引导
        win.HmsBridge = {};
        assert.equal(app.shouldShowIosHint(), false, 'APK 内不应显示 Web 安装引导');
        assert.equal(app.setupIosInstallHint(), null, 'APK 内不应插入提示条');
      });
    });

    await checkAsync('存储持久化：调用 navigator.storage.persist()，不可用或失败都不抛异常', async () => {
      await withIosEnv(async () => {
        const app = await freshApp();
        const calls = [];
        const setNav = (value) => Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
        setNav({ storage: { persist: async () => { calls.push(1); return true; } } });
        assert.equal(await app.requestPersistentStorage(), true, 'persist() 返回 true 时应回报已授予');
        assert.equal(calls.length, 1, 'persist() 没有被调用');
        // Safari 不一定有 storage.persist：静默跳过，不能抛
        setNav({ storage: {} });
        assert.equal(await app.requestPersistentStorage(), false, '没有 persist 时应静默返回 false');
        setNav({});
        assert.equal(await app.requestPersistentStorage(), false, '没有 navigator.storage 时应静默返回 false');
        // 拒绝 / 抛异常都不能冒泡出去（否则会打断启动）
        setNav({ storage: { persist: async () => { throw new Error('persist 被拒绝'); } } });
        assert.equal(await app.requestPersistentStorage(), false, 'persist() 抛错时应吞掉并返回 false');
      });
    });

    // ---- 6. 本地多账号：启动就绪 / 账号页 / 切换 / 新建 / 改名 / 删除 ----
    // 账号目录在 localStorage，账号数据在各自的 IndexedDB 库。每个用例给一份干净的
    // localStorage 并在结束后还原，避免目录跨用例串味。
    const accountsMod = await import('../js/accounts.js');
    const accountView = await import('../views/account.js');

    const makeStorage = (bag) => ({
      getItem: (key) => (bag.has(key) ? bag.get(key) : null),
      setItem: (key, value) => { bag.set(key, String(value)); },
      removeItem: (key) => { bag.delete(key); },
      clear: () => { bag.clear(); },
      key: (index) => [...bag.keys()][index] ?? null,
      get length() { return bag.size; },
    });

    const withStorage = async (fn) => {
      const previous = globalThis.localStorage;
      const bag = new Map();
      globalThis.localStorage = makeStorage(bag);
      try {
        return await fn(bag);
      } finally {
        if (previous === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = previous;
      }
    };

    /** 清掉上一用例留下的 toast / 弹层：让「提示了什么」的断言只看本用例。 */
    const clearOverlays = () => {
      dom.body.childNodes = dom.body.childNodes.filter((n) => !/^(toast|sheet-backdrop|modal-backdrop)(\s|$)/.test(String(n.className)));
    };
    const overlays = (className) => dom.body.walk().filter((n) => String(n.className).split(/\s+/).includes(className));
    const toasts = () => overlays('toast').map((n) => n.textOf());
    const latestOverlay = (className) => overlays(className).pop() || null;
    const buttonsWithText = (root2, label) => root2.walk().filter((n) => n.tagName === 'button' && n.textOf() === label);
    const accountRow = (root2, needle) => byClass(root2, 'account-row').find((row) => row.textOf().includes(needle)) || null;
    const rowButton = (row, label) => (row ? buttonsWithText(row, label)[0] || null : null);

    await checkAsync('账号启动：首屏渲染前账号就绪，老用户升级后数据仍在（升级无感）', async () => {
      await withStorage(async (bag) => {
        clearOverlays();
        assert.equal(accountsMod.listAccounts().length, 0, '前置：目录里不该有账号');

        // 老用户：老库 hms 里已经有档案与体重记录（升级前就存在）
        await store.logWeight({ date: '2001-01-01', weightKg: 70 });
        const profileBefore = await store.getProfile();
        assert.ok(profileBefore && profileBefore.nickname, '前置：老库里应该有档案');
        const openedBefore = fakeIdb.opened.length;

        // app.js 第一次向 document 要渲染宿主的那一刻，看它看到的库名与账号是什么
        const originalGetById = dom.doc.getElementById;
        const seen = [];
        dom.doc.getElementById = (id) => {
          if (id === 'view') seen.push({ dbName: db.getDbName(), active: accountsMod.getActiveAccount() });
          return originalGetById(id);
        };
        try {
          const app = await freshApp(); // 导入即 boot()
          await app.boot();             // 同一个幂等流程，等到它结束再看
          await tick();

          assert.ok(seen.length >= 1, 'boot 从没走到首屏渲染');
          assert.ok(seen[0].active, '首屏渲染时账号还没就绪');
          assert.equal(seen[0].dbName, 'hms', '首屏渲染时库名不是老库：' + seen[0].dbName);
          assert.equal(seen[0].active.dbName, 'hms', '老用户应该认领老库 hms');

          const account = accountsMod.getActiveAccount();
          assert.equal(accountsMod.listAccounts().length, 1, '升级后应恰好登记一个账号');
          assert.equal(db.getDbName(), account.dbName, '库名没有指向当前账号');
          assert.equal(fakeIdb.opened.length, openedBefore, '老用户升级不该重开数据库（重开就看不到老数据了）');

          assert.deepEqual(await store.getProfile(), profileBefore, '升级后档案变了');
          assert.ok((await db.dumpAll()).weights.some((w) => w.date === '2001-01-01'), '升级后历史记录丢了');

          assert.ok(bag.has(accountsMod.CATALOG_KEY), '账号目录没有写进 localStorage');
          assert.equal(bag.get(accountsMod.ACTIVE_KEY), account.id, '当前账号没有写进 localStorage');
        } finally {
          dom.doc.getElementById = originalGetById;
        }
      });
    });

    await checkAsync('账号启动：账号库打不开时降级回老库继续渲染，且只提示一次', async () => {
      await withStorage(async (bag) => {
        clearOverlays();
        // 当前账号指向一个打不开的库（模拟账号库损坏）
        bag.set(accountsMod.CATALOG_KEY, JSON.stringify([
          { id: 'legacy-1', name: '本机', dbName: 'hms', createdAt: 1 },
          { id: 'broken-1', name: '家人', dbName: 'hms-u-broken', createdAt: 2 },
        ]));
        bag.set(accountsMod.ACTIVE_KEY, 'broken-1');

        // 上一次会话把库名钉在了别的账号上（不是当前账号的库），启动时这一步必须失败
        await db.setDbName('hms-u-stale');
        const previousIdb = globalThis.indexedDB;
        globalThis.indexedDB = { open() { throw new Error('模拟账号库打不开'); } };
        const originalGetById = dom.doc.getElementById;
        let viewAsked = 0;
        dom.doc.getElementById = (id) => {
          if (id === 'view') viewAsked += 1;
          return originalGetById(id);
        };
        try {
          const app = await freshApp(); // 导入即 boot()：这一条链自己就该降级
          await app.boot();
          await app.boot();
          await tick(50);
          assert.ok(viewAsked > 0, '降级后没有继续渲染首屏（白屏）');
          assert.equal(db.getDbName(), 'hms', '降级后库名没有回到老库：' + db.getDbName());
          assert.equal(toasts().filter((t) => t.includes('账号初始化失败')).length, 1, '降级提示应该恰好一次');
          // 前面的调用都已结束，再单独跑一次账号流程：结论必须还是「打不开就降级」
          assert.equal(await app.prepareAccounts(), null, '账号库打不开时应降级并返回 null');
          assert.equal(db.getDbName(), 'hms', '降级后库名没有回到老库：' + db.getDbName());
          await app.prepareAccounts();
          assert.equal(toasts().filter((t) => t.includes('账号初始化失败')).length, 1, '重复启动不该重复提示');
        } finally {
          dom.doc.getElementById = originalGetById;
          globalThis.indexedDB = previousIdb;
        }
        await assert.doesNotReject(() => store.getProfile(), '存储恢复后仍应能继续读写');
      });
    });

    await checkAsync('账号页：渲染当前账号与账号列表，行数 = listAccounts().length', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const second = await accountsMod.createAccount({ name: '家人' });
        assert.notEqual(second.dbName, accountsMod.LEGACY_DB_NAME, '前置：新账号不该认领老库');

        await store.logWeight({ date: '2001-02-01', weightKg: 71 });
        const expectedWeights = (await db.dumpAll()).weights.length;

        const root = await renderView('account');
        const text = nodeText(root);
        assert.ok(root.childNodes.length > 0, '账号页白屏');
        assertNoLeak(text, 'account');
        assert.equal(byClass(root, 'account-row').length, accountsMod.listAccounts().length, '列表行数与 listAccounts() 不一致');
        assert.equal(byClass(root, 'account-row').length, 2, '应该是「本机 + 家人」两行');
        assert.ok(text.includes('本机'), '没有显示当前账号名');
        assert.ok(text.includes('本机老数据'), '当前账号缺少「本机老数据」标识');
        assert.ok(text.includes('新建的账号'), '新账号缺少「新建的账号」标识');
        assert.ok(text.includes('数据只存在这台设备'), '缺少「数据只存在这台设备」');
        assert.ok(accountRow(root, '家人'), '列表里少了第二个账号');

        // 数据规模：4 个统计格，取得到就是真条数，取不到才是「—」
        const stats = byClass(root, 'stat');
        assert.equal(stats.length, 4, '数据规模应有 4 项');
        for (const node of stats) assert.ok(/^(\d+|—)/.test(node.textOf()), '数据规模不是条数也不是「—」：' + node.textOf());
        const weightStat = stats.find((node) => node.textOf().includes('体重'));
        assert.equal((weightStat.textOf().match(/^\d+/) || [])[0], String(expectedWeights), '体重条数不对：' + weightStat.textOf());
      });
    });

    await checkAsync('账号页：点另一个账号 → 切换生效 → 整页重渲染且当前账号变了', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const second = await accountsMod.createAccount({ name: '家人' });

        const win = globalThis.window;
        const previousRefresh = win.HMS.refresh;
        let renders = 0;
        let latest = null;
        const root = new dom.FakeNode('div');
        // app.js 的 refresh() 会换一个全新的 .page 重画：这里按同样的语义重画一份
        win.HMS.refresh = async () => {
          renders += 1;
          latest = new dom.FakeNode('div');
          await accountView.render(latest);
        };
        try {
          await accountView.render(root);
          const row = accountRow(root, '家人');
          assert.ok(row, '列表里没有「家人」这一行');
          fireClick(byClass(row, 'account-row__main')[0]);
          await tick(120);

          assert.equal(renders, 1, '切换后没有走 app.js 的整页重新渲染');
          assert.equal(accountsMod.getActiveAccount().id, second.id, '当前账号没有切过去');
          assert.equal(db.getDbName(), second.dbName, '库名没有跟着账号切：' + db.getDbName());
          assert.ok(latest, '重新渲染没有产出新页面');
          const activeRow = byClass(latest, 'account-row--active');
          assert.equal(activeRow.length, 1, '重渲染后没有唯一的「当前账号」行');
          assert.ok(activeRow[0].textOf().includes('家人'), '重渲染后当前账号不是「家人」：' + activeRow[0].textOf());
          assert.ok(toasts().some((t) => t.includes('已切换到 家人')), '没有提示「已切换到 家人」：' + toasts().join(' | '));
        } finally {
          win.HMS.refresh = previousRefresh;
        }
      });
    });

    await checkAsync('账号页：新建账号走弹层，空名报中文错，成功后自动切过去', async () => {
      await withStorage(async () => {
        clearOverlays();
        const root = await renderView('account'); // 首次渲染顺便认领老库
        assert.equal(accountsMod.listAccounts().length, 1, '前置：先只有本机账号');

        fireClick(findButton(root, '新建账号'));
        await tick(30);
        const sheet = latestOverlay('sheet-backdrop');
        assert.ok(sheet, '点「新建账号」没有弹出输入名称的弹层');
        const input = sheet.walk().find((n) => n.tagName === 'input');
        assert.ok(input, '弹层里没有名称输入框');

        // 空名：中文报错原样显示，弹层不关，也不该建出账号
        input.value = '   ';
        fireClick(buttonsWithText(sheet, '创建并切换')[0]);
        await tick(40);
        assert.ok(toasts().some((t) => t.includes('账号名称不能为空')), '空名没有显示「账号名称不能为空」：' + toasts().join(' | '));
        assert.equal(accountsMod.listAccounts().length, 1, '空名不该建出账号');
        assert.ok(latestOverlay('sheet-backdrop'), '空名后弹层被关掉了，用户没法改名字');

        // 正常名字：建号 → 自动切过去 → 提示从空数据开始
        input.value = '家人';
        fireClick(buttonsWithText(sheet, '创建并切换')[0]);
        await tick(200);
        const list = accountsMod.listAccounts();
        assert.equal(list.length, 2, '没有建出账号 [' + toasts().join(' | ') + ']');
        const created = list.find((a) => a.name === '家人');
        assert.ok(created, '目录里没有「家人」');
        assert.equal(accountsMod.getActiveAccount().id, created.id, '新建后没有自动切过去');
        assert.equal(db.getDbName(), created.dbName, '新账号的库名没有生效：' + db.getDbName());
        assert.ok(toasts().some((t) => t.includes('新账号从空数据开始')), '缺少「新账号从空数据开始」：' + toasts().join(' | '));
        assert.equal(latestOverlay('sheet-backdrop'), null, '建号成功后弹层没有关掉');
      });
    });

    await checkAsync('账号页：认领 hms 的老账号删除按钮禁用，并给出原因文案', async () => {
      await withStorage(async () => {
        clearOverlays();
        const root = await renderView('account');
        const row = accountRow(root, '本机老数据');
        assert.ok(row, '没有渲染出认领老库的账号行');
        const removeBtn = rowButton(row, '删除');
        assert.ok(removeBtn, '老账号没有删除按钮');
        assert.equal(removeBtn.disabled, true, '老账号的删除按钮没有禁用');
        assert.equal(removeBtn.getAttribute('aria-disabled'), 'true', '禁用的删除按钮缺少 aria-disabled');
        assert.ok(row.textOf().includes('本机数据所在账号不能删除'), '缺少禁用原因文案：' + row.textOf());
        // 数据层也拦得住：按钮被绕过也删不掉本机数据所在的账号
        await assert.rejects(() => accountsMod.removeAccount(accountsMod.getActiveAccount().id), /本机数据所在账号不能删除/);
        assert.equal(accountsMod.listAccounts().length, 1, '删除被拒绝后目录不该变');
      });
    });

    await checkAsync('账号页：登录入口是真的（不再是禁用占位），表单只在弹层里出现', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const calls = [];
        const transport = {
          register: async (args) => { calls.push(args); return { ok: false, error: 'server-error', message: '不该发请求' }; },
          login: async (args) => { calls.push(args); return { ok: false, error: 'server-error', message: '不该发请求' }; },
          reset: async () => { calls.push(1); return { ok: false, error: 'server-error', message: '不该发请求' }; },
          pull: async () => ({ ok: false, error: 'server-error', message: '不该发请求' }),
          push: async () => ({ ok: false, error: 'server-error', message: '不该发请求' }),
        };
        const root = new dom.FakeNode('div');
        await accountView.render(root, { baseUrl: 'https://cloud.test/api', transport });
        const login = buttonsWithText(root, '登录')[0];
        assert.ok(login, '没有登录入口');
        assert.equal(login.disabled, false, '登录入口不该是禁用的');
        assert.equal(root.walk().some((n) => n.tagName === 'form'), false, '登录入口不该在页面上放表单');
        assert.equal(root.walk().filter((n) => n.tagName === 'input').length, 0, '页面上不该有输入框（表单只在弹层里）');
        fireClick(login);
        await tick();
        const sheet = latestOverlay('sheet-backdrop');
        assert.ok(sheet, '点登录之后没有弹出表单');
        const inputs = byClass(sheet, 'input');
        assert.equal(inputs.length, 2, '登录弹层应该有用户名 / 密码两个输入框');
        assert.equal(inputs[1].type, 'password', '密码框应该是 password 类型');
        assert.equal(calls.length, 0, '还没提交就不该发请求');
        fireClick(buttonsWithText(sheet, '取消')[0]);
        await tick();
        assert.equal(latestOverlay('sheet-backdrop'), null, '取消后弹层应该关掉');
      });
    });

    await checkAsync('账号页：改名 —— 空名报中文错，成功后列表与当前账号都换新名字', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const root = await renderView('account');
        const row = accountRow(root, '本机');
        fireClick(rowButton(row, '改名'));
        await tick(30);
        const sheet = latestOverlay('sheet-backdrop');
        assert.ok(sheet, '点「改名」没有弹出弹层');
        const input = sheet.walk().find((n) => n.tagName === 'input');
        assert.equal(input.value, '本机', '改名弹层没有带出当前名字');

        input.value = '';
        fireClick(buttonsWithText(sheet, '保存名称')[0]);
        await tick(40);
        assert.ok(toasts().some((t) => t.includes('账号名称不能为空')), '空名没有报「账号名称不能为空」');
        assert.equal(accountsMod.getActiveAccount().name, '本机', '空名不该改掉名字');

        input.value = '家里';
        fireClick(buttonsWithText(sheet, '保存名称')[0]);
        await tick(60);
        assert.equal(accountsMod.getActiveAccount().name, '家里', '改名没有生效 [' + toasts().join(' | ') + ']');
        assert.ok(toasts().some((t) => t.includes('已改名为 家里')), '没有提示改名成功：' + toasts().join(' | '));

        const again = await renderView('account');
        const names = byClass(again, 'account-row__name').map((n) => n.textOf());
        assert.deepEqual(names, ['家里'], '重渲染后列表没有用新名字：' + names.join(' | '));
      });
    });

    await checkAsync('账号页：删除走二次确认，删掉当前账号后自动切回本机账号', async () => {
      await withStorage(async () => {
        clearOverlays();
        const legacy = await accountsMod.ensureDefaultAccount();
        const second = await accountsMod.createAccount({ name: '家人' });
        await store.switchAccount(second.id); // 当前账号 = 家人
        const root = await renderView('account');
        fireClick(rowButton(accountRow(root, '家人'), '删除'));
        await tick(30);

        const dialog = latestOverlay('modal-backdrop');
        assert.ok(dialog, '点删除没有二次确认');
        assert.ok(dialog.textOf().includes('该账号的数据会从本机删除，且无法恢复'), '确认文案没说清后果：' + dialog.textOf());

        // 先取消：账号必须还在
        fireClick(buttonsWithText(dialog, '取消')[0]);
        await tick(40);
        assert.equal(accountsMod.listAccounts().length, 2, '取消删除后账号不该消失');
        assert.equal(latestOverlay('modal-backdrop'), null, '取消后确认框没有关掉');

        fireClick(rowButton(accountRow(root, '家人'), '删除'));
        await tick(30);
        fireClick(buttonsWithText(latestOverlay('modal-backdrop'), '删除')[0]);
        await tick(120);
        assert.equal(accountsMod.listAccounts().length, 1, '删除后目录里还剩账号');
        assert.equal(accountsMod.getActiveAccount().id, legacy.id, '删掉当前账号后没有自动切回本机账号');
        assert.equal(db.getDbName(), 'hms', '自动切回后库名不是老库：' + db.getDbName());
        assert.ok(toasts().some((t) => t.includes('已切回')), '没有提示已切回哪个账号：' + toasts().join(' | '));
      });
    });

    await checkAsync('账号页：localStorage 不可用时仍能渲染（空目录走引导，不白屏）', async () => {
      clearOverlays();
      const previousStorage = globalThis.localStorage;
      delete globalThis.localStorage;
      try {
        const root = await renderView('account');
        const text = nodeText(root);
        assertNoLeak(text, 'account(无 localStorage)');
        assert.equal(accountsMod.listAccounts().length, 0, '前置：没有 localStorage 时目录为空');
        assert.equal(byClass(root, 'account-row').length, 0, '目录为空时不该有账号行');
        assert.ok(text.includes('还没有可切换的账号'), '空目录缺少引导文案');
        assert.ok(text.includes('本机'), '没有 localStorage 时当前账号应回落本机');
      } finally {
        if (previousStorage !== undefined) globalThis.localStorage = previousStorage;
      }
    });

    await checkAsync('账号页：数据规模取不到时显示「—」，不白屏也不漏 NaN', async () => {
      await withStorage(async () => {
        clearOverlays();
        const previousIdb = globalThis.indexedDB;
        db.resetDbConnection(); // 丢掉缓存的连接，下一次读必须真的去开库
        globalThis.indexedDB = { open() { throw new Error('模拟数据库打不开'); } };
        try {
          const root = await renderView('account');
          const text = nodeText(root);
          assertNoLeak(text, 'account(统计失败)');
          const stats = byClass(root, 'stat');
          assert.equal(stats.length, 4, '数据规模应有 4 项');
          for (const node of stats) assert.equal(node.textOf().slice(0, 1), '—', '取不到条数时应显示「—」：' + node.textOf());
          assert.ok(text.includes('本机'), '统计失败也不该丢掉当前账号名');
        } finally {
          globalThis.indexedDB = previousIdb;
        }
      });
    });

    await checkAsync('设置页账号入口：显示当前账号名，点击跳 #/account', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        accountsMod.renameAccount(accountsMod.getActiveAccount().id, '家里');

        const win = globalThis.window;
        const previousNavigate = win.HMS.navigate;
        const navigated = [];
        win.HMS.navigate = (hash) => { navigated.push(hash); };
        try {
          const root = await renderView('settings');
          const entry = root.walk().find((n) => n.tagName === 'button' && n.getAttribute('data-section') === 'account');
          assert.ok(entry, '设置页没有账号入口');
          assert.ok(entry.textOf().includes('账号'), '入口缺少「账号」字样');
          assert.ok(entry.textOf().includes('家里'), '入口右侧没有显示当前账号名：' + entry.textOf());
          fireClick(entry);
          assert.deepEqual(navigated, ['#/account'], '账号入口没有跳到 #/account');

          // B07 一级菜单 7 个分项齐全
          const text = nodeText(root);
          assertNoLeak(text, 'settings(账号入口)');
          for (const needle of ['账号与同步', '个人档案', '目标与作息', '识别设置', '外观', '数据与备份', '关于']) {
            assert.ok(text.includes(needle), '设置一级菜单分项丢了：' + needle);
          }
        } finally {
          win.HMS.navigate = previousNavigate;
        }
      });
    });

    await checkAsync('路由：ROUTES 里有 account、不进底部 tab，refresh() 能把 #/account 渲染出来', async () => {
      await withStorage(async () => {
        clearOverlays();
        const win = globalThis.window;
        const view = new dom.FakeNode('div');
        const originalGetById = dom.doc.getElementById;
        const previousHash = win.location.hash;
        dom.doc.getElementById = (id) => (id === 'view' ? view : originalGetById(id));
        win.location.hash = '#/account';
        try {
          const app = await freshApp();
          assert.equal(typeof app.ROUTES.account, 'function', 'ROUTES 里没有 account 路由');
          assert.equal(app.TAB_ROUTES.includes('account'), false, 'account 不该占底部 tab');
          await app.refresh();
          await tick(60);
          await app.refresh();
          await tick(60);
          const text = nodeText(view);
          assert.ok(text.includes('账号'), 'refresh() 没有渲染出账号页：' + text.slice(0, 120));
          assert.ok(byClass(view, 'account-row').length >= 1, '渲染出来的账号页里没有账号行');
        } finally {
          dom.doc.getElementById = originalGetById;
          win.location.hash = previousHash;
        }
      });
    });



    // ---- 7. 云同步界面：未配置降级 / 注册 / 登录 / 找回密码 / 退出 / 同步状态 ----
    // 云端一律用注入的假 transport（绝不真发请求）：断言只看「调了哪些接口、带了什么参数、界面说了什么」。
    const syncMod = await import('../js/sync.js');
    const cloudConfig = await import('../js/cloud-config.js');
    const cloudTransport = await import('../js/cloud-transport.js');

    const CLOUD_URL = 'https://cloud.test/api';

    /** 假 transport：按名字查 handlers，调用记录进 calls（handlers 可中途替换，用来模拟「云端又更新了」）。 */
    function fakeTransport(handlers = {}) {
      const calls = [];
      const make = (name) => async (args) => {
        calls.push({ name, args });
        const handler = handlers[name];
        if (typeof handler !== 'function') return { ok: false, error: 'not-implemented', message: name + ' 未实现' };
        return handler(args);
      };
      return { calls, handlers, register: make('register'), login: make('login'), reset: make('reset'), pull: make('pull'), push: make('push') };
    }

    const sheetOf = () => latestOverlay('sheet-backdrop');
    const clickIn = (container, label) => {
      const btn = container ? buttonsWithText(container, label)[0] : null;
      assert.ok(btn, '找不到「' + label + '」按钮');
      fireClick(btn);
      return btn;
    };
    const clickSheet = (label) => clickIn(sheetOf(), label);
    const fillSheet = (values) => {
      const sheet = sheetOf();
      assert.ok(sheet, '当前没有打开的弹层');
      const inputs = byClass(sheet, 'input');
      assert.equal(inputs.length, values.length, '弹层应有 ' + values.length + ' 个输入框，实际 ' + inputs.length);
      inputs.forEach((input, index) => { input.value = values[index]; });
    };
    const renderCloud = async (transport, overrides = {}) => {
      const node = new dom.FakeNode('div');
      await accountView.render(node, { baseUrl: CLOUD_URL, transport, ...overrides });
      return node;
    };

    /** 云端那份数据：拉取覆盖本机时就长这样（一条体重 + 一份档案）。 */
    const REMOTE_PAYLOAD = {
      app: 'hms',
      schemaVersion: 1,
      meta: { profile: { nickname: '云端用户', sex: 'male', birthday: '1990-01-01', heightCm: 170, activity: 'light' } },
      weights: [{ id: 1, date: '2010-10-10', weightKg: 58.5, createdAt: 1700000000000 }],
      meals: [],
      exercises: [],
      waters: [],
      photoCount: 0,
    };

    /** 走一遍真实登录（填弹层 → 点登录 → 等异步跑完 → 重新渲染），返回重新渲染后的页面。 */
    async function loginWith(transport, username = 'xiaolin', password = 'sup3rsecret') {
      const root = await renderCloud(transport);
      clickIn(root, '登录');
      await tick();
      fillSheet([username, password]);
      clickSheet('登录');
      await tick(80);
      return renderCloud(transport);
    }

    await checkAsync('2.3.4 训练界面：空组拦截、暂停恢复、确认完成、改时长不双记', async () => {
      await withStorage(async () => {
        clearOverlays();
        const original = await accountsMod.ensureDefaultAccount();
        const account = await accountsMod.createAccount({ name: '训练流程' });
        await store.switchAccount(account.id);
        try {
          const plans = await import('../views/training-plans.js');
          const root = new dom.FakeNode('div');
          await store.startQuickWorkout('barbell-bench-press');
          await plans.render(root);
          clickIn(root, '完成训练');
          await tick(20);
          assert.ok(toasts().some(t => t.includes('有效组')));
          assert.equal((await db.getAll('exercises')).length, 0);
          clickIn(root, '暂停训练');
          await tick(40);
          assert.ok((await store.getActiveWorkoutSession()).pausedAt);
          clickIn(root, '继续计时');
          await tick(40);
          assert.equal((await store.getActiveWorkoutSession()).pausedAt, null);
          const weight = byClass(root, 'input').find(n => n.placeholder === 'kg');
          weight.value = '25';
          clickIn(root, '完成');
          clickIn(root, '完成训练');
          await tick(50);
          fillSheet(['35']);
          clickSheet('确认完成');
          await tick(70);
          assert.equal((await store.getActiveWorkoutSession()), null);
          assert.equal((await db.getAll('exercises'))[0].minutes, 35);
          clickIn(root, '改时长');
          await tick();
          fillSheet(['15']);
          clickSheet('保存修改');
          await tick(70);
          assert.deepEqual((await db.getAll('exercises')).map(r => r.minutes), [15]);
        } finally { await store.switchAccount(original.id); }
      });
    });

    await checkAsync('2.3.4 云同步：本机到期不发请求，保留绑定和恢复码，过期响应不清新会话', async () => {
      await withStorage(async () => {
        clearOverlays();
        const { id } = await accountsMod.ensureDefaultAccount();
        cloudConfig.writeCloudAuth(id, { username: 'xiaolin', token: 'old', expiresAt: Date.now() - 1, serverId: '2' });
        const fake = fakeTransport();
        const root = await renderCloud(fake);
        assert.ok(nodeText(root).includes('登录已失效') && !nodeText(root).includes('已登录'));
        assert.equal(buttonsWithText(root, '重新登录').length, 1);
        assert.equal(buttonsWithText(root, '导出本机备份').length, 1);
        assert.equal(buttonsWithText(root, '立即同步').length, 0);
        assert.equal(fake.calls.length, 0);
        assert.equal(cloudConfig.readCloudAuth(id).serverId, '2');
        assert.equal(cloudConfig.readCloudAuth(id).token, '');
        cloudConfig.writeCloudAuth(id, { token: 'fresh', pendingRecoveryCode: 'pending' });
        cloudConfig.expireCloudSession(id, 'old');
        assert.equal(cloudConfig.readCloudAuth(id).token, 'fresh');
        cloudConfig.expireCloudSession(id, 'fresh');
        assert.equal(cloudConfig.readCloudAuth(id).pendingRecoveryCode, 'pending');
      });
    });

    await checkAsync('2.3.4 重登其他云账号时保留原绑定，绝不上传本机记录', async () => {
      await withStorage(async () => {
        clearOverlays();
        const { id } = await accountsMod.ensureDefaultAccount();
        cloudConfig.writeCloudAuth(id, { username: 'original', serverId: '2', token: 'old', expiresAt: 1 });
        const fake = fakeTransport({ login: () => ({ ok: true, userId: 3, token: 'other' }) });
        const root = await renderCloud(fake);
        clickIn(root, '重新登录');
        await tick();
        fillSheet(['another', 'test-password']);
        clickSheet('登录');
        await tick(30);
        assert.ok(toasts().some(t => t.includes('原云账号')));
        assert.deepEqual(fake.calls.map(c => c.name), ['login']);
        assert.equal(cloudConfig.readCloudAuth(id).serverId, '2');
        assert.equal(cloudConfig.readCloudAuth(id).token, '');
        clickSheet('取消');
        await tick();
      });
    });

    await checkAsync('2.3.4 云同步：非 JSON 的 HTTP 401 仍应提示重新登录', async () => {
      const transport = cloudTransport.createCloudTransport({ baseUrl: CLOUD_URL,
        fetchImpl: async () => ({ status: 401, ok: false, text: async () => 'Unauthorized' }) });
      assert.equal((await transport.pull({ token: 'expired' })).error, 'unauthorized');
    });

    await checkAsync('2.3.4 云同步：复现 536 条待同步记录，401 后原账号重登从 rev 1 自动上传到 rev 2', async () => {
      await withStorage(async () => {
        clearOverlays();
        const original = await accountsMod.ensureDefaultAccount();
        const account = await accountsMod.createAccount({ name: '回归测试' });
        await store.switchAccount(account.id);
        const lengths = data => ['weights', 'meals', 'exercises', 'waters'].map(key => data[key].length);
        try {
          const records = (length, fields) => Array.from({ length }, (_, i) => ({
            id: i + 1, date: new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10), ...fields,
          }));
          await db.loadAll({ weights: records(49, { weightKg: 70 }), waters: records(63, { ml: 250 }),
            meals: records(279, { items: [{ name: '米饭', grams: 120, kcal: 140 }] }),
            exercises: records(145, { type: 'walk', minutes: 10, kcalBurned: 30 }) }, 'replace');
          await store.setSyncState({ rev: 1, savedAt: 1700000000000, checksum: 'old-state' });
          cloudConfig.writeCloudAuth(account.id, { token: 'expired', username: 'xiaolin', serverId: '2' });
          const fake = fakeTransport({
            pull: ({ token }) => token === 'expired' ? { ok: false, error: 'unauthorized', message: '登录已失效，请重新登录' }
              : { ok: true, rev: 1, payload: REMOTE_PAYLOAD, savedAt: 1700000000000 },
            login: () => ({ ok: true, userId: 2, token: 'new', expiresAt: Date.now() + 60000 }),
            push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
          });
          const root = await renderCloud(fake);
          assert.ok(nodeText(root).includes('536 条'));
          clickIn(root, '立即同步');
          await tick(180);
          assert.equal((await store.getSyncState()).rev, 1);
          assert.ok(!nodeText(root).includes('已登录'));
          assert.deepEqual(lengths(await db.dumpAll()), [49, 279, 145, 63]);
          clickIn(root, '重新登录');
          await tick();
          assert.equal(byClass(sheetOf(), 'input')[0].value, 'xiaolin');
          fillSheet(['xiaolin', 'test-password']);
          clickSheet('登录');
          await tick(250);
          assert.deepEqual(fake.calls.map(c => c.name), ['pull', 'login', 'pull', 'push']);
          const sent = fake.calls.at(-1).args;
          assert.equal(sent.token, 'new');
          assert.equal(sent.baseRev, 1);
          assert.deepEqual(lengths((await syncMod.decodePayloadFromCloud(sent.payload)).payload), [49, 279, 145, 63]);
          assert.equal((await store.getSyncState()).rev, 2);
          assert.deepEqual(lengths(await db.dumpAll()), [49, 279, 145, 63]);
          assert.equal(cloudConfig.readCloudAuth(account.id).needsLogin, false);
        } finally {
          window.HMS.cloud?.cancel?.();
          delete window.HMS.cloud;
          await store.switchAccount(original.id);
        }
      });
    });

    await checkAsync('2.3.4 云同步：自动上传遇到网络异常保留会话，401 才暂停，停止重复请求', async () => {
      await withStorage(async () => {
        clearOverlays();
        const { id } = await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        cloudConfig.writeCloudAuth(id, { username: 'xiaolin', serverId: '2', token: 'current' });
        const fake = fakeTransport({
          pull: () => ({ ok: true, rev: 0, payload: {} }),
          push: () => ({ ok: false, error: 'network' }),
        });
        await renderCloud(fake);
        const scheduler = window.HMS.cloud;
        try {
          scheduler.schedule('local-change');
          await scheduler.flush();
          assert.equal(cloudConfig.readCloudAuth(id).token, 'current');
          fake.handlers.push = () => ({ ok: false, status: 401 });
          scheduler.schedule('local-change');
          await scheduler.flush();
          assert.equal(cloudConfig.readCloudAuth(id).needsLogin, true);
          assert.equal((await store.getSyncState()).rev, 0);
          scheduler.schedule('local-change');
          await scheduler.flush();
          assert.deepEqual(fake.calls.map(c => c.name), ['pull', 'push', 'pull', 'push']);
        } finally { scheduler.cancel(); delete window.HMS.cloud; }
      });
    });

    await checkAsync('云同步：baseUrl 为空时显示「未配置」，零请求、不影响本地功能', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.logWeight({ date: '2004-04-04', weightKg: 64 });
        const fake = fakeTransport();
        const fetchBefore = fetchCalls;
        const root = new dom.FakeNode('div');
        await accountView.render(root, { baseUrl: '', transport: fake });
        const text = nodeText(root);
        assertNoLeak(text, 'account(云未配置)');
        assert.ok(text.includes('云同步未配置'), '缺少「云同步未配置」说明：' + text.slice(0, 200));
        assert.equal(fake.calls.length, 0, '未配置时不该调用任何云端接口');
        assert.equal(fetchCalls, fetchBefore, '未配置时不该发出网络请求');
        assert.equal(buttonsWithText(root, '登录').length, 0, '未配置时不该有登录按钮');
        assert.equal(buttonsWithText(root, '注册').length, 0, '未配置时不该有注册按钮');
        assert.equal(buttonsWithText(root, '立即同步').length, 0, '未配置时不该有同步按钮');
        assert.ok(byClass(root, 'account-row').length >= 1, '未配置时账号列表也要正常');
        assert.ok((await db.dumpAll()).weights.some((w) => w.date === '2004-04-04'), '未配置不该影响本机数据');
      });
    });

    await checkAsync('云同步：注册成功展示恢复码，× 关掉会再弹一次，必须点「我已保存」', async () => {
      await withStorage(async () => {
        clearOverlays();
        const account = await accountsMod.ensureDefaultAccount();
        const fake = fakeTransport({ register: () => ({ ok: true, userId: 'u_1001', recoveryCode: 'RC-ABCD-1234' }) });
        const root = await renderCloud(fake);

        clickIn(root, '注册');
        await tick();
        fillSheet(['xiaolin', 'sup3rsecret', 'sup3rsecret']);
        clickSheet('注册');
        await tick(40);

        assert.deepEqual(fake.calls.map((c) => c.name), ['register'], '注册只该调一次 register');
        assert.equal(fake.calls[0].args.username, 'xiaolin');
        assert.equal(fake.calls[0].args.password, 'sup3rsecret');

        let sheet = sheetOf();
        assert.ok(sheet, '注册成功后没有弹出恢复码');
        const codeText = nodeText(sheet);
        assert.ok(codeText.includes('RC-ABCD-1234'), '恢复码没有显示出来：' + codeText.slice(0, 200));
        assert.ok(codeText.includes('只出现一次'), '没有说明恢复码只出现一次');
        assert.ok(codeText.includes('忘了密码只能靠它'), '没有说明忘了密码只能靠恢复码');
        assert.ok(byClass(sheet, 'cloud-code__value')[0], '恢复码缺少专用展示块');

        // 用 × 关掉：恢复码不能就这么丢了 —— 必须再弹一次并提醒
        fireClick(byClass(sheet, 'sheet__close')[0]);
        await tick(20);
        assert.ok(toasts().some((t) => t.includes('请点「我已保存」')), '关闭恢复码时没有提醒：' + toasts().join(' | '));
        sheet = sheetOf();
        assert.ok(sheet && nodeText(sheet).includes('RC-ABCD-1234'), '关掉之后恢复码弹层没有回来');

        clickSheet('我已保存');
        await tick(60);
        assert.equal(byClass(dom.body, 'cloud-code').length, 0, '点「我已保存」之后恢复码展示块应该消失');
        assert.equal(accountsMod.listAccounts()[0].serverId, 'u_1001', '注册后 serverId 没有写回账号目录');
        assert.equal(cloudConfig.readCloudAuth(account.id).serverId, 'u_1001');
        assert.equal(cloudConfig.readCloudAuth(account.id).token, '', '注册不返回令牌，本机不该凭空多一个 token');
        assert.deepEqual(fake.calls.map((c) => c.name), ['register'], '注册后不该自动同步');
        assert.ok(toasts().some((t) => t.includes('注册成功')), '缺少注册成功提示：' + toasts().join(' | '));

        // 顺手带出登录框，用户名已填好（注册不返回令牌，得再登录一次）
        const loginSheet = sheetOf();
        assert.ok(loginSheet && nodeText(loginSheet).includes('登录云账号'), '注册后没有带出登录框');
        assert.equal(byClass(loginSheet, 'input')[0].value, 'xiaolin', '登录框没有预填用户名');
        clickSheet('取消');
        await tick();
        assert.equal(sheetOf(), null, '取消后弹层应该关掉');
      });
    });

    await checkAsync('云同步：注册后没确认的恢复码留在本机，卡片能提醒并再看一次', async () => {
      await withStorage(async () => {
        clearOverlays();
        const account = await accountsMod.ensureDefaultAccount();
        const fake = fakeTransport();
        // 模拟「注册完就切走了」：恢复码留在本机，但还没点「我已保存」
        cloudConfig.writeCloudAuth(account.id, { serverId: 'u_pending', username: 'xiaolin', pendingRecoveryCode: 'RC-PENDING-9' });
        cloudConfig.bindAccountServerId(account.id, 'u_pending'); // 注册时是同一步写入的

        const root = await renderCloud(fake);
        const warn = byClass(root, 'cloud-warn').find((node) => node.textOf().includes('还没确认保存'));
        assert.ok(warn, '缺少「恢复码还没确认保存」提醒：' + nodeText(root).slice(0, 200));
        assert.equal(buttonsWithText(root, '查看恢复码').length, 1, '缺少「查看恢复码」入口');

        clickIn(root, '查看恢复码');
        await tick();
        const sheet = sheetOf();
        assert.ok(sheet && nodeText(sheet).includes('RC-PENDING-9'), '重新查看时没有显示恢复码');
        fireClick(byClass(sheet, 'sheet__close')[0]); // 想关掉也不行，必须点「我已保存」
        await tick(20);
        assert.ok(toasts().some((t) => t.includes('请点「我已保存」')), '关闭恢复码时没有提醒：' + toasts().join(' | '));
        clickSheet('我已保存');
        await tick(60);

        assert.equal(cloudConfig.readCloudAuth(account.id).pendingRecoveryCode, '', '确认后本机不该再留着恢复码');
        assert.equal(accountsMod.listAccounts()[0].serverId, 'u_pending', '账号绑定不该受恢复码确认影响');
        const after = await renderCloud(fake);
        assert.equal(byClass(after, 'cloud-warn').filter((node) => node.textOf().includes('还没确认保存')).length, 0, '确认后提醒应该消失');
        assert.equal(fake.calls.length, 0, '这条路径不该发任何请求');
      });
    });

    await checkAsync('云同步：登录成功记录 serverId / token，并立刻同步一次（空云端 → 上传本机数据）', async () => {
      await withStorage(async () => {
        clearOverlays();
        const account = await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        await store.logWeight({ date: '2001-08-08', weightKg: 67 });
        const fake = fakeTransport({
          login: () => ({ ok: true, token: 'tok-login', userId: 'u_2002', expiresAt: Date.now() + 86400000 }),
          pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
          push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
        });
        const shown = await loginWith(fake);

        assert.deepEqual(fake.calls.map((c) => c.name), ['login', 'pull', 'push'], '登录后应该是 login → pull → push');
        assert.equal(fake.calls[1].args.token, 'tok-login', 'pull 没有带上登录令牌');
        assert.equal(fake.calls[2].args.baseRev, 0, '第一次上传的 baseRev 应该是 0');
        assert.ok(Array.isArray(fake.calls[2].args.payload.weights), '上传载荷里应该有本机体重数据');
        assert.ok(fake.calls[2].args.payload.weights.some((w) => w.date === '2001-08-08'), '上传的载荷不含刚写的记录');

        assert.equal(accountsMod.listAccounts()[0].serverId, 'u_2002', 'serverId 没有写回账号目录（accounts.listAccounts 读不到）');
        const auth = cloudConfig.readCloudAuth(account.id);
        assert.equal(auth.token, 'tok-login', '令牌没有留在本机');
        assert.equal(auth.username, 'xiaolin');
        assert.equal(auth.serverId, 'u_2002');

        const state = await store.getSyncState();
        assert.equal(state.rev, 1, '上传成功后 rev 应该记成 1');
        assert.ok(state.checksum, '上传成功后应该记下内容校验和锚点');
        assert.ok(state.savedAt > 0, '上传成功后应该记下同步时间');
        assert.ok(toasts().some((t) => t.includes('已登录：xiaolin')), '缺少登录提示：' + toasts().join(' | '));
        assert.ok(toasts().some((t) => t.includes('已上传本机数据')), '缺少上传提示：' + toasts().join(' | '));

        const text = nodeText(shown);
        assertNoLeak(text, 'account(已登录)');
        assert.ok(text.includes('已登录'), '同步卡片没有显示登录状态');
        assert.ok(byClass(shown, 'account-row').some((row) => row.textOf().includes('已登录 xiaolin')), '账号行没有显示云端登录状态');
        assert.ok(text.includes('已全部同步'), '刚推完应该显示「已全部同步」：' + text.slice(0, 200));
      });
    });

    await checkAsync('云同步：状态卡片显示上次同步时间 / rev / 数据规模 / 未同步改动，并有「立即同步」', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        await store.logWeight({ date: '2001-09-09', weightKg: 66 });
        const fake = fakeTransport({
          login: () => ({ ok: true, token: 'tok-state', userId: 'u_state' }),
          pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
          push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
        });
        const shown = await loginWith(fake);

        const rowText = (label) => {
          const row = byClass(shown, 'cloud-status__row').find((r) => r.textOf().includes(label));
          assert.ok(row, '状态卡片缺少「' + label + '」一行');
          return row.textOf();
        };
        assert.ok(/\d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}/.test(rowText('上次同步')), '上次同步时间格式不对：' + rowText('上次同步'));
        assert.ok(rowText('云端版本').includes('rev 1'), '云端版本不对：' + rowText('云端版本'));
        assert.ok(/本机数据 \d+ 条 · [\d.]+ (B|KB|MB)/.test(rowText('本机数据')), '数据规模不对：' + rowText('本机数据'));
        assert.ok(rowText('本机改动').includes('已全部同步'), '刚推完应显示已同步：' + rowText('本机改动'));
        assert.equal(buttonsWithText(shown, '立即同步').length, 1, '缺少「立即同步」按钮');
        assert.equal(byClass(shown, 'cloud-card').length, 1, '云同步卡片缺少稳定的结构性 class');

        // 本机又改了 → 标记变成「有未同步改动」
        await store.logWeight({ date: '2001-10-10', weightKg: 65 });
        const dirty = await renderCloud(fake);
        assert.ok(nodeText(dirty).includes('有未同步改动'), '本机改动后没有显示未同步标记：' + nodeText(dirty).slice(0, 200));
      });
    });

    // ---- 7b. 上传体积与压缩：卡片要如实说明「这次上传会发出去多少字节」 ----

    /** 确定性伪随机串：造「压不动的大载荷」用（xorshift32，gzip 压不下去）。 */
    const randomText = (size, alphabet) => {
      const chars = alphabet || 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      let state = 0x2f6e2b1;
      const out = [];
      for (let i = 0; i < size; i += 1) {
        state ^= (state << 13) >>> 0;
        state >>>= 0;
        state ^= state >>> 17;
        state ^= (state << 5) >>> 0;
        state >>>= 0;
        out.push(chars[state % chars.length]);
      }
      return out.join('');
    };

    await checkAsync('云同步：卡片显示「上传体积 / 上限」，小数据不报超限', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        await store.logWeight({ date: '2001-11-01', weightKg: 69 });
        const fake = fakeTransport({
          login: () => ({ ok: true, token: 'tok-size', userId: 'u_size' }),
          pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
          push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
        });
        const shown = await renderCloud(fake);

        const row = byClass(shown, 'cloud-status__row').find((r) => r.textOf().includes('上传体积'));
        assert.ok(row, '卡片缺少「上传体积」一行：' + nodeText(shown).slice(0, 300));
        assert.ok(/[\d.]+ (B|KB|MB) \/ 上限 [\d.]+ (B|KB|MB)/.test(row.textOf()), '上传体积格式不对：' + row.textOf());
        assert.equal(row.textOf().includes('已压缩'), false, '这点数据还够不着压缩阈值');
        assert.equal(byClass(shown, 'cloud-warn').filter((n) => n.textOf().includes('上限')).length, 0, '小数据不该报超限');
        assertNoLeak(nodeText(shown), 'account(上传体积)');
      });
    });

    await checkAsync('云同步：大而可压的数据走压缩上传（卡片标注「已压缩」，上传体是 { __gz }）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        // 大且高度可压缩：真实场景里是「攒了两个月的记录」，这里用重复串代替
        await db.setMeta('bulk', { blob: '米饭-午餐-2026-03-01;'.repeat(6000) });
        try {
          const fake = fakeTransport({
            login: () => ({ ok: true, token: 'tok-gz', userId: 'u_gz' }),
            pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
            push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
          });
          const shown = await loginWith(fake); // 登录后立刻同步一次：这次应该压缩上传

          const row = byClass(shown, 'cloud-status__row').find((r) => r.textOf().includes('上传体积'));
          assert.ok(row && row.textOf().includes('已压缩'), '卡片应该标注已压缩：' + (row ? row.textOf() : '没有这一行'));
          assert.equal(byClass(shown, 'cloud-warn').filter((n) => n.textOf().includes('上限')).length, 0, '压得下的数据不该报超限');

          const pushes = fake.calls.filter((c) => c.name === 'push');
          assert.equal(pushes.length, 1, '压缩后的数据应该照常上传：' + JSON.stringify(fake.calls.map((c) => c.name)));
          const payload = pushes[0].args.payload;
          assert.deepEqual(Object.keys(payload), ['__gz'], '上传体应该是 { __gz } 包装：' + JSON.stringify(payload).slice(0, 60));
          assert.equal(typeof payload.__gz, 'string');
          const decoded = await syncMod.decodePayloadFromCloud(payload);
          assert.equal(decoded.ok, true, '上传的压缩体必须能被解回来：' + decoded.message);
          assert.ok(decoded.payload.meta.bulk.blob.startsWith('米饭-午餐-2026-03-01'), '解回来的数据必须完好');
          assert.ok(toasts().some((t) => t.includes('已上传本机数据')), '缺少上传成功提示：' + toasts().join(' | '));
        } finally {
          await db.del('meta', 'bulk');
        }
      });
    });

    await checkAsync('云同步：没有 CompressionStream 的环境要说明「不支持压缩上传」，同步仍然可用', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        await store.logWeight({ date: '2001-11-11', weightKg: 68 });
        const savedCompress = Object.getOwnPropertyDescriptor(globalThis, 'CompressionStream');
        const savedDecompress = Object.getOwnPropertyDescriptor(globalThis, 'DecompressionStream');
        delete globalThis.CompressionStream;
        delete globalThis.DecompressionStream;
        try {
          const fake = fakeTransport({
            login: () => ({ ok: true, token: 'tok-nogz', userId: 'u_nogz' }),
            pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
            push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
          });
          const shown = await loginWith(fake);

          assert.ok(nodeText(shown).includes('不支持压缩上传'), '卡片没有说明压缩不可用：' + nodeText(shown).slice(0, 300));
          const row = byClass(shown, 'cloud-status__row').find((r) => r.textOf().includes('上传体积'));
          assert.ok(row && row.textOf().includes('上限'), '老环境也要显示上传体积');
          assert.equal(row.textOf().includes('已压缩'), false, '老环境压不了');

          const pushes = fake.calls.filter((c) => c.name === 'push');
          assert.equal(pushes.length, 1, '老环境也必须能同步（回退成不压缩）');
          assert.ok(Array.isArray(pushes[0].args.payload.weights), '回退时上传的是原样 JSON：' + JSON.stringify(pushes[0].args.payload).slice(0, 80));
          assert.ok(pushes[0].args.payload.weights.some((w) => w.date === '2001-11-11'), '上传的载荷不含刚写的记录');
          assert.ok(toasts().some((t) => t.includes('已上传本机数据')), '缺少上传成功提示：' + toasts().join(' | '));
        } finally {
          if (savedCompress) Object.defineProperty(globalThis, 'CompressionStream', savedCompress);
          if (savedDecompress) Object.defineProperty(globalThis, 'DecompressionStream', savedDecompress);
        }
      });
    });

    await checkAsync('云同步：本机数据超限 → 不发请求、给中文原因、本机数据与锚点都不动', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        const bulk = randomText(260 * 1024);
        await db.setMeta('bulk', { blob: bulk });
        try {
          const fake = fakeTransport({
            login: () => ({ ok: true, token: 'tok-big', userId: 'u_big' }),
            pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
            push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
          });
          const shown = await loginWith(fake); // 登录后立刻同步一次：这次必须被前置拦下

          assert.equal(fake.calls.filter((c) => c.name === 'push').length, 0, '超限时不该发出上传请求');
          const toastText = toasts().join(' | ');
          assert.ok(toastText.includes('上限'), '超限提示没给中文原因：' + toastText);
          assert.equal(toastText.includes('网络不可用'), false, '不能退化成「网络不可用」：' + toastText);
          assert.equal((await store.getSyncState()).rev, 0, '超限时锚点不该被改写');
          const kept = await db.getMeta('bulk', null);
          assert.ok(kept && kept.blob === bulk, '本机数据必须原样保留');

          const warn = byClass(shown, 'cloud-warn').find((n) => n.textOf().includes('上限'));
          assert.ok(warn, '卡片没有给出超限警告：' + nodeText(shown).slice(0, 300));
          assert.ok(warn.textOf().includes('导出备份'), '超限警告要给出下一步：' + warn.textOf());
          assertNoLeak(nodeText(shown), 'account(超限)');
        } finally {
          await db.del('meta', 'bulk');
        }
      });
    });


    await checkAsync('云同步：「立即同步」推成功 → rev 递增、锚点更新、标记回到已同步', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        const fake = fakeTransport({
          login: () => ({ ok: true, token: 'tok-push', userId: 'u_push' }),
          pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
          push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
        });
        await loginWith(fake);
        assert.equal((await store.getSyncState()).rev, 1);

        await store.logWeight({ date: '2002-02-02', weightKg: 64 });
        const dirty = await renderCloud(fake);
        clickIn(dirty, '立即同步');
        await tick(80);

        const state = await store.getSyncState();
        assert.equal(state.rev, 2, '第二次上传后 rev 应该是 2');
        const pushes = fake.calls.filter((c) => c.name === 'push');
        assert.equal(pushes.length, 2, '应该推了两次');
        assert.equal(pushes[0].args.baseRev, 0, '第一次上传的 baseRev 应该是 0');
        assert.equal(pushes[1].args.baseRev, 1, '第二次上传应该以 rev 1 为基线');
        assert.equal(pushes[1].args.token, 'tok-push');
        assert.ok(pushes[1].args.payload.weights.some((w) => w.date === '2002-02-02'), '第二次上传没带上新记录');
        assert.equal(state.checksum, syncMod.checksum(await store.getSyncPayload()), '锚点校验和应该等于当前本机内容');

        const after = await renderCloud(fake);
        assert.ok(nodeText(after).includes('已全部同步'), '推完应该回到已同步');
        assert.ok(nodeText(after).includes('rev 2'), '界面上的 rev 没更新：' + nodeText(after).slice(0, 200));
        assert.ok(toasts().some((t) => t.includes('已上传本机数据（云端 rev 2）')), '缺少上传提示：' + toasts().join(' | '));
      });
    });

    await checkAsync('云同步：远端更新且本机没改动 → 拉取覆盖本机', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.logWeight({ date: '2005-05-05', weightKg: 61 });
        await store.clearSyncState();
        const fake = fakeTransport({
          login: () => ({ ok: true, token: 'tok-pull', userId: 'u_pull' }),
          pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
          push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
        });
        const shown = await loginWith(fake);
        assert.equal((await store.getSyncState()).rev, 1);

        // 另一台设备在云端又写了一次：rev=2，本机自上次同步后一个字节都没动
        fake.handlers.pull = () => ({ ok: true, rev: 2, savedAt: 1700000000000, payload: REMOTE_PAYLOAD });
        clickIn(shown, '立即同步');
        await tick(250); // 这条路径要 loadAll + 重新 dump，比纯 push 多一倍往返

        assert.equal(fake.calls.filter((c) => c.name === 'push').length, 1, '本机没改动时不该再上传');
        const state = await store.getSyncState();
        assert.equal(state.rev, 2, '拉取成功后 rev 应该记成 2');
        assert.equal(state.savedAt, 1700000000000, '同步时间应该用云端那份的时间');
        const dump = await db.dumpAll();
        assert.ok(dump.weights.some((w) => w.date === '2010-10-10'), '云端数据没有落到本机');
        assert.ok(!dump.weights.some((w) => w.date === '2005-05-05'), '本机旧数据应被云端覆盖');
        assert.equal((await store.getProfile()).nickname, '云端用户', '档案没有跟着快照恢复');
        assert.ok(toasts().some((t) => t.includes('已用云端数据')), '缺少拉取提示：' + toasts().join(' | '));

        const after = await renderCloud(fake);
        const sizeRow = byClass(after, 'cloud-status__row').find((r) => r.textOf().includes('本机数据'));
        assert.ok(sizeRow.textOf().includes('1 条'), '覆盖后数据规模应反映云端那份：' + sizeRow.textOf());
        assert.ok(nodeText(after).includes('已全部同步'), '拉完锚点应该对齐');
      });
    });

    await checkAsync('云同步：两边都改过 → 先存冲突副本再覆盖，界面提示「存在冲突副本」', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        await db.del('meta', 'conflictBackup');
        const fake = fakeTransport({
          login: () => ({ ok: true, token: 'tok-conflict', userId: 'u_conflict' }),
          pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
          push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
        });
        const shown = await loginWith(fake);

        // 本机改了（锚点还停在 rev 1），云端也涨到 3 → conflict-pull
        await store.logWeight({ date: '2006-06-06', weightKg: 63 });
        await db.setMeta('marker', 'local-only');
        fake.handlers.pull = () => ({ ok: true, rev: 3, savedAt: 1700000000001, payload: REMOTE_PAYLOAD });
        clickIn(shown, '立即同步');
        await tick(40);
        clickIn(latestOverlay('modal-backdrop'), '保留本机');
        await tick(70);
        assert.equal((await store.getSyncState()).rev, 1);
        assert.equal(await db.getMeta('conflictBackup', null), null);
        assert.ok((await db.dumpAll()).weights.some(w => w.date === '2006-06-06'));
        const auto = window.HMS.cloud;
        auto.schedule('local-change');
        assert.equal((await auto.flush()).error, 'needs-confirmation');
        assert.equal((await store.getSyncState()).rev, 1);
        assert.ok((await db.dumpAll()).weights.some(w => w.date === '2006-06-06'));
        clickIn(await renderCloud(fake), '立即同步');
        await tick(50);
        clickIn(latestOverlay('modal-backdrop'), '备份并拉取');
        await tick(250); // 先写冲突副本再 loadAll，链路最长

        const backup = await db.getMeta('conflictBackup', null);
        assert.ok(syncMod.isConflictBackup(backup), '没有生成冲突副本：' + JSON.stringify(backup).slice(0, 160));
        assert.ok(backup.payload.weights.some((w) => w.date === '2006-06-06'), '冲突副本里应该是被覆盖掉的那份本机数据');
        assert.equal(backup.payload.meta.marker, 'local-only', '冲突副本应该是整份本机快照');
        assert.ok(syncMod.checksum(backup.payload), '副本内容要能再算校验和');

        const state = await store.getSyncState();
        assert.equal(state.rev, 3, '覆盖后 rev 应该记成 3');
        const dump = await db.dumpAll();
        assert.ok(!dump.weights.some((w) => w.date === '2006-06-06'), '冲突时本机应被云端覆盖（副本已留存）');
        assert.ok(dump.weights.some((w) => w.date === '2010-10-10'), '云端数据没有落到本机');
        assert.ok(toasts().some((t) => t.includes('冲突副本')), '缺少冲突提示：' + toasts().join(' | '));

        const after = await renderCloud(fake);
        const warn = byClass(after, 'cloud-warn')[0];
        assert.ok(warn, '界面上没有冲突副本提示');
        assert.ok(warn.textOf().includes('存在冲突副本'), '冲突副本提示文案不对：' + warn.textOf());
        assertNoLeak(nodeText(after), 'account(冲突副本)');
      });
    });

    await checkAsync('云同步：push 撞 409 → 界面说清「云端已有更新（rev N）」，本机数据一个字节不动', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        await db.del('meta', 'conflictBackup');
        const fake = fakeTransport({
          login: () => ({ ok: true, token: 'tok-409', userId: 'u_409' }),
          pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
          push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
        });
        const shown = await loginWith(fake);
        assert.equal((await store.getSyncState()).rev, 1);

        // 本机改了，但云端被别人推到了 rev 7（本机锚点还停在 1）→ 上传必撞 409
        await store.logWeight({ date: '2007-07-07', weightKg: 62 });
        fake.handlers.push = () => ({ ok: false, error: 'rev-conflict', rev: 7 });
        const dirty = await renderCloud(fake);
        clickIn(dirty, '立即同步');
        await tick(80);

        const toastText = toasts().join(' | ');
        assert.ok(toastText.includes('云端已有更新（rev 7）'), '409 提示没说清服务器当前 rev：' + toastText);
        assert.ok(toastText.includes('冲突副本'), '409 提示没告诉用户下一步会先备份：' + toastText);
        const state = await store.getSyncState();
        assert.equal(state.rev, 1, '409 之后本机锚点不该被改写');
        assert.ok((await db.dumpAll()).weights.some((w) => w.date === '2007-07-07'), '409 之后本机数据不该动');
        assert.equal(await db.getMeta('conflictBackup', null), null, '409 阶段还不该生成冲突副本');
      });
    });

    await checkAsync('云同步：网络失败 → 一句中文，本机数据与 rev 都不动；页面还能继续用', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        const fake = fakeTransport({
          login: () => ({ ok: true, token: 'tok-net', userId: 'u_net' }),
          pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
          push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
        });
        const shown = await loginWith(fake);
        await store.logWeight({ date: '2008-08-08', weightKg: 60 });

        fake.handlers.pull = () => ({ ok: false, error: 'network', message: '网络不可用，请检查网络后重试' });
        const dirty = await renderCloud(fake);
        clickIn(dirty, '立即同步');
        await tick(80);

        assert.ok(toasts().some((t) => t.includes('网络不可用，请检查网络后重试')), '网络失败没有可读中文：' + toasts().join(' | '));
        assert.equal((await store.getSyncState()).rev, 1, '网络失败不该改本机锚点');
        assert.ok((await db.dumpAll()).weights.some((w) => w.date === '2008-08-08'), '网络失败不该动本机数据');
        assertNoLeak(nodeText(dirty), 'account(网络失败)');
        assert.ok(byClass(dirty, 'account-row').length >= 1, '网络失败后账号列表还要在');
      });
    });

    await checkAsync('云同步：退出登录只清令牌，本机数据与绑定记录都留着', async () => {
      await withStorage(async () => {
        clearOverlays();
        const account = await accountsMod.ensureDefaultAccount();
        await store.logWeight({ date: '2009-09-09', weightKg: 59 });
        const fake = fakeTransport({
          login: () => ({ ok: true, token: 'tok-logout', userId: 'u_logout' }),
          pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
          push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
        });
        const shown = await loginWith(fake);
        const before = await db.dumpAll();

        clickIn(shown, '退出登录');
        await tick();
        const modal = latestOverlay('modal-backdrop');
        assert.ok(modal, '退出登录没有二次确认');
        assert.ok(nodeText(modal).includes('本机数据仍在'), '确认框没有写明「本机数据仍在」：' + nodeText(modal));
        clickIn(modal, '退出登录');
        await tick(60);

        const auth = cloudConfig.readCloudAuth(account.id);
        assert.equal(auth.token, '', '退出登录后本机不该还留着令牌');
        assert.equal(auth.serverId, 'u_logout', 'serverId 是账号绑定信息，退出登录不该丢');
        assert.equal(accountsMod.listAccounts()[0].serverId, 'u_logout', '账号目录里的 serverId 不该被清掉');
        const after = await db.dumpAll();
        assert.deepEqual(after.weights, before.weights, '退出登录动了本机体重数据');
        assert.deepEqual(after.meals, before.meals, '退出登录动了本机饮食数据');
        assert.ok(toasts().some((t) => t.includes('本机数据未动')), '缺少「本机数据未动」提示：' + toasts().join(' | '));

        const back = await renderCloud(fake);
        assert.ok(buttonsWithText(back, '登录').length >= 1, '退出后应该能重新登录');
        assert.equal(buttonsWithText(back, '立即同步').length, 0, '退出后不该再显示同步按钮');
        assert.ok(nodeText(back).includes('数据只存在这台设备'), '退出后应说明数据仍在这台设备');
      });
    });

    await checkAsync('云同步：找回密码（用户名 + 恢复码 + 新密码）→ 重置成功后带出登录框', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const fake = fakeTransport({ reset: () => ({ ok: true }) });
        const root = await renderCloud(fake);

        clickIn(root, '找回密码');
        await tick();
        assert.ok(nodeText(sheetOf()).includes('忘了密码只能靠它'), '找回密码弹层没有说明恢复码的作用');
        fillSheet(['xiaolin', 'RC-ABCD-1234', 'brandnewpass']);
        clickSheet('重置密码');
        await tick(60);

        assert.equal(fake.calls.length, 1, '重置密码只该调一次 reset');
        assert.deepEqual(fake.calls[0].args, { username: 'xiaolin', recoveryCode: 'RC-ABCD-1234', newPassword: 'brandnewpass' });
        assert.ok(toasts().some((t) => t.includes('密码已重置，请用新密码登录')), '缺少重置提示：' + toasts().join(' | '));
        const loginSheet = sheetOf();
        assert.ok(loginSheet && nodeText(loginSheet).includes('登录云账号'), '重置后没有带出登录框');
        assert.equal(byClass(loginSheet, 'input')[0].value, 'xiaolin', '登录框没有预填用户名');
        clickSheet('取消');
        await tick();
      });
    });

    await checkAsync('云同步：表单校验在后端之前拦下（用户名 / 密码 / 两次不一致），零请求', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const fake = fakeTransport({ register: () => ({ ok: false, error: 'unauthorized', message: '这个用户名已经被占用了' }) });
        const root = await renderCloud(fake);

        clickIn(root, '注册');
        await tick();
        fillSheet(['ab', 'sup3rsecret', 'sup3rsecret']);
        clickSheet('注册');
        await tick(20);
        assert.equal(fake.calls.length, 0, '用户名不合法时不该发请求');
        assert.ok(toasts().some((t) => t.includes('用户名需 3–32 位')), '缺少用户名校验提示：' + toasts().join(' | '));

        fillSheet(['xiaolin', 'short', 'short']);
        clickSheet('注册');
        await tick(20);
        assert.equal(fake.calls.length, 0, '密码太短时不该发请求');
        assert.ok(toasts().some((t) => t.includes('密码至少 8 位')), '缺少密码校验提示：' + toasts().join(' | '));

        fillSheet(['xiaolin', 'sup3rsecret', 'sup3rsecrET']);
        clickSheet('注册');
        await tick(20);
        assert.equal(fake.calls.length, 0, '两次密码不一致时不该发请求');
        assert.ok(toasts().some((t) => t.includes('两次输入的密码不一致')), '缺少两次密码校验提示：' + toasts().join(' | '));

        // 校验通过才发请求；后端的中文报错原样显示，弹层保持打开让用户改
        fillSheet(['xiaolin', 'sup3rsecret', 'sup3rsecret']);
        clickSheet('注册');
        await tick(40);
        assert.equal(fake.calls.length, 1, '校验通过后应该发一次注册请求');
        assert.ok(toasts().some((t) => t.includes('这个用户名已经被占用了')), '后端中文报错没有原样显示：' + toasts().join(' | '));
        assert.ok(sheetOf(), '后端报错时弹层应保持打开');
        clickSheet('取消');
        await tick();
      });
    });

    await checkAsync('传输层：409 带 rev、非 JSON / 网络异常 / 超时都归一成中文，未配置连 fetchImpl 都不调', async () => {
      const sent = [];
      const jsonFetch = (payload, status = 200) => async (url, options) => {
        sent.push({ url, options, body: JSON.parse(options.body) });
        return { ok: status < 400, status, json: async () => payload };
      };

      const ok = cloudTransport.createCloudTransport({ baseUrl: CLOUD_URL, fetchImpl: jsonFetch({ rev: 4 }) });
      const pushed = await ok.push({ token: 'tok', baseRev: 1, payload: { a: 1 } });
      assert.deepEqual(pushed, { ok: true, rev: 4 });
      assert.equal(sent[0].url, CLOUD_URL + '/push', '推送地址不对：' + sent[0].url);
      assert.equal(sent[0].options.method, 'POST');
      assert.deepEqual(sent[0].body, { token: 'tok', baseRev: 1, payload: { a: 1 } });

      const conflict = cloudTransport.createCloudTransport({ baseUrl: CLOUD_URL, fetchImpl: jsonFetch({ error: 'rev-conflict', rev: 9 }, 409) });
      const got = await conflict.push({ token: 'tok', baseRev: 1, payload: { a: 1 } });
      assert.equal(got.ok, false);
      assert.equal(got.error, 'rev-conflict');
      assert.equal(got.rev, 9, '409 要把服务器当前 rev 带出来');

      const notJson = cloudTransport.createCloudTransport({
        baseUrl: CLOUD_URL,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error('不是 JSON'); } }),
      });
      const broken = await notJson.pull({ token: 'tok' });
      assert.equal(broken.error, 'network', '非 JSON 响应应归一成 network');
      assert.ok(/[\u4e00-\u9fa5]/.test(broken.message), '错误提示必须是中文：' + broken.message);

      const boom = cloudTransport.createCloudTransport({ baseUrl: CLOUD_URL, fetchImpl: async () => { throw new Error('断网了'); } });
      const network = await boom.login({ username: 'xiaolin', password: 'sup3rsecret' });
      assert.equal(network.ok, false);
      assert.equal(network.error, 'network');
      assert.ok(network.message.includes('网络'), '网络错误要说人话：' + network.message);

      const timeout = cloudTransport.createCloudTransport({
        baseUrl: CLOUD_URL,
        fetchImpl: async () => { const err = new Error('超时'); err.name = 'TimeoutError'; throw err; },
      });
      const late = await timeout.pull({ token: 'tok' });
      assert.equal(late.error, 'network');
      assert.ok(late.message.includes('超时'), '超时要说清是超时：' + late.message);

      let called = 0;
      const off = cloudTransport.createCloudTransport({
        baseUrl: '   ',
        fetchImpl: async () => { called += 1; return { ok: true, status: 200, json: async () => ({}) }; },
      });
      const offResult = await off.register({ username: 'xiaolin', password: 'sup3rsecret' });
      assert.equal(offResult.ok, false);
      assert.equal(called, 0, '未配置时不该发请求');
      assert.ok(offResult.message.includes('未配置'), '未配置要说清是未配置：' + offResult.message);
    });

    // 合并后 js/cloud-transport.js 只是 js/cloud-api.js 的薄适配：下面两条专盯「委托真的发生了」。
    await checkAsync('传输层：委托证据（一）——URL 与请求形状逐字段等于 cloud-api 自己发出的请求', async () => {
      const cloudApi = await import('../js/cloud-api.js');
      const paths = cloudApi.CLOUD_API_PATHS;
      const sent = [];
      const spy = async (url, options) => {
        sent.push({ url, options });
        return { ok: true, status: 200, json: async () => ({ rev: 4 }) };
      };
      const transport = cloudTransport.createCloudTransport({ baseUrl: CLOUD_URL, fetchImpl: spy });

      await transport.register({ username: ' xiaolin ', password: 'sup3rsecret' });
      await transport.login({ username: 'xiaolin', password: 'sup3rsecret' });
      await transport.reset({ username: 'xiaolin', recoveryCode: 'rc-1', newPassword: 'sup3rsecret2' });
      await transport.pull({ token: 'tok' });
      await transport.push({ token: 'tok', baseRev: 1, payload: { a: 1 } });

      assert.deepEqual(
        sent.map((s) => s.url),
        [paths.register, paths.login, paths.reset, paths.pull, paths.push].map((p) => CLOUD_URL + p),
        '五个接口的地址必须是 base + CLOUD_API_PATHS：' + sent.map((s) => s.url).join(' | '),
      );
      assert.deepEqual(JSON.parse(sent[0].options.body), { username: 'xiaolin', password: 'sup3rsecret' }, '注册体形状不对：' + sent[0].options.body);

      // 同一个 push：transport 发出的 method / headers / body 与直接调 cloud-api 逐字段一致
      const direct = [];
      const directSpy = async (url, options) => {
        direct.push({ url, options });
        return { ok: true, status: 200, json: async () => ({ rev: 4 }) };
      };
      await cloudApi.createCloudApi({ baseUrl: CLOUD_URL, fetchImpl: directSpy }).push('tok', 1, { a: 1 });
      const mine = sent[4].options;
      const theirs = direct[0].options;
      assert.equal(sent[4].url, direct[0].url, '两个入口必须打到同一个 URL');
      assert.equal(mine.method, 'POST');
      assert.deepEqual(JSON.parse(mine.body), { token: 'tok', baseRev: 1, payload: { a: 1 } }, '推送体形状不对：' + mine.body);
      assert.deepEqual(
        { method: mine.method, headers: mine.headers, body: mine.body },
        { method: theirs.method, headers: theirs.headers, body: theirs.body },
        'transport 的请求形状必须与 cloud-api 逐字段一致（连 headers 键名都一样，说明不是自己拼的）',
      );
    });

    await checkAsync('传输层：委托证据（二）——适配层没有第二份 HTTP 实现，409 的字段来自 CloudApiError', async () => {
      const cloudApi = await import('../js/cloud-api.js');
      const { readFileSync } = await import('node:fs');
      const src = readFileSync(new URL('../js/cloud-transport.js', import.meta.url), 'utf8');
      assert.ok(/import\s*\{\s*createCloudApi\s*\}\s*from\s*'\.\/cloud-api\.js'/.test(src), '适配层必须 import cloud-api.js 的 createCloudApi');
      for (const smell of ['fetch(', 'JSON.parse', 'JSON.stringify', 'AbortController', 'Content-Type', "'/register'", "'/login'", "'/reset'", "'/pull'", "'/push'"]) {
        assert.ok(!src.includes(smell), '适配层不该再写一份 HTTP（出现了 ' + smell + '）');
      }

      const conflictFetch = async () => ({ ok: false, status: 409, json: async () => ({ error: 'rev-conflict', rev: 9 }) });
      const got = await cloudTransport
        .createCloudTransport({ baseUrl: CLOUD_URL, fetchImpl: conflictFetch })
        .push({ token: 'tok', baseRev: 1, payload: { a: 1 } });
      let thrown = null;
      try {
        await cloudApi.createCloudApi({ baseUrl: CLOUD_URL, fetchImpl: conflictFetch }).push('tok', 1, { a: 1 });
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown instanceof cloudApi.CloudApiError, 'cloud-api 对 409 应抛 CloudApiError');
      assert.equal(got.error, thrown.code, 'rev-conflict 必须取自 CloudApiError.code');
      assert.equal(got.rev, thrown.rev, 'rev 必须取自 CloudApiError.rev');
      assert.equal(got.status, thrown.status, 'status 必须取自 CloudApiError.status');
    });

    await checkAsync('同步：syncDigestOf 与 store.getSyncPayload 同形（易变字段抹除规则不许漂）', async () => {
      await withStorage(async () => {
        await accountsMod.ensureDefaultAccount();
        await store.logWeight({ date: '2011-11-11', weightKg: 70 });
        await db.del('meta', 'lastExportedAt');
        await store.setSyncState({ rev: 5, savedAt: 1700000000000, checksum: 'deadbeef' });
        const digest = syncMod.syncDigestOf(await db.dumpAll());
        assert.equal('syncState' in digest.payload.meta, false, 'syncState 不该进数据体');
        assert.equal('lastExportedAt' in digest.payload.meta, false, 'lastExportedAt 不该进数据体');
        assert.equal('exportedAt' in digest.payload, false, 'exportedAt 不该进数据体');
        // 只读：算指纹不该顺手记一笔「上次备份」（那会把设置页的备份提醒静默关掉）。
        // 这条必须排在 getSyncPayload 之前 —— 那个函数自己就会写 lastExportedAt。
        assert.equal(await db.getMeta('lastExportedAt', null), null, 'syncDigestOf 不该写 meta');
        const payload = await store.getSyncPayload();
        assert.deepEqual(digest.payload, payload, 'syncDigestOf 与 getSyncPayload 内容不一致');
        assert.equal(digest.checksum, syncMod.checksum(payload));
        await store.clearSyncState();
      });
    });

    await checkAsync('同步：runSyncOnce 八条决策路径的返回值（真实 store/db + 假 transport，绝不抛）', async () => {
      await withStorage(async () => {
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        await db.del('meta', 'conflictBackup');
        const storage = {
          dumpAll: db.dumpAll,
          getSyncState: store.getSyncState,
          setSyncState: store.setSyncState,
          loadAll: db.loadAll,
          getMeta: db.getMeta,
          setMeta: db.setMeta,
        };
        let remoteRev = 0;
        let remotePayload = {};
        const makeTransport = (overrides = {}) => ({
          async pull() { return { ok: true, rev: remoteRev, savedAt: remoteRev ? 1700000000000 : 0, payload: remotePayload }; },
          async push({ baseRev, payload }) { remoteRev = baseRev + 1; remotePayload = payload; return { ok: true, rev: remoteRev }; },
          ...overrides,
        });
        const run = (overrides) => syncMod.runSyncOnce({ accountId: 'acc', transport: makeTransport(overrides), token: 'tok', storage });
        const log = [];

        log.push(await syncMod.runSyncOnce({ accountId: 'acc', transport: makeTransport(), token: '', storage })); // 没登录
        log.push(await syncMod.runSyncOnce({ accountId: 'acc', transport: makeTransport(), token: 'tok' })); // 没接上存储

        await store.logWeight({ date: '2012-12-12', weightKg: 72 });
        log.push(await syncMod.runSyncOnce({ accountId: 'acc', transport: makeTransport(), token: 'tok', now: () => 1000, storage })); // push
        log.push(await syncMod.runSyncOnce({ accountId: 'acc', transport: makeTransport(), token: 'tok', now: () => 2000, storage })); // none

        remoteRev = 5;
        remotePayload = REMOTE_PAYLOAD;
        log.push(await syncMod.runSyncOnce({ accountId: 'acc', transport: makeTransport(), token: 'tok', now: () => 3000, storage })); // pull

        await store.logWeight({ date: '2013-01-01', weightKg: 71 });
        remoteRev = 6;
        log.push(await syncMod.runSyncOnce({ accountId: 'acc', transport: makeTransport(), token: 'tok', now: () => 4000, storage })); // conflict-pull

        await store.logWeight({ date: '2013-02-02', weightKg: 70 });
        log.push(await run({ async push() { return { ok: false, error: 'rev-conflict', rev: 9 }; } })); // 409
        log.push(await run({ async pull() { return { ok: false, error: 'network', message: '网络不可用，请检查网络后重试' }; } })); // 网络失败

        const shape = log.map((item) => ({ ok: item.ok, action: item.action, rev: item.rev, error: item.error, message: item.message }));
        assert.deepEqual(shape.map((item) => item.action), ['failed', 'failed', 'push', 'none', 'pull', 'conflict-pull', 'push', 'failed']);
        assert.deepEqual(shape.map((item) => item.ok), [false, false, true, true, true, true, false, false]);
        assert.deepEqual(shape.map((item) => item.error), ['unauthorized', 'no-storage', undefined, undefined, undefined, undefined, 'rev-conflict', 'network']);
        assert.deepEqual(shape.map((item) => item.rev), [0, 0, 1, 1, 5, 6, 9, 6]);
        assert.equal(shape[0].message, '还没登录：请先用云账号登录，再同步');
        assert.ok(shape[1].message.includes('存储接口'));
        assert.equal(shape[2].message, '已上传本机数据（云端 rev 1）');
        assert.equal(shape[3].message, '本机与云端已一致，无需同步');
        assert.equal(shape[4].message, '已用云端数据（rev 5）覆盖本机');
        assert.equal(shape[5].message, '本机改动已存成冲突副本，并已用云端数据（rev 6）覆盖本机');
        assert.equal(log[5].backupAt, 4000, 'conflict-pull 要回报冲突副本的存盘时间');
        assert.equal(shape[6].message, '云端已有更新（rev 9），本机改动还没上传：再点「立即同步」可选择保留本机，或保存冲突副本后拉取云端');
        assert.equal(shape[7].message, '网络不可用，请检查网络后重试');
      });
    });

    await checkAsync('同步调度：本机改动后防抖 5 秒合并成一次；未登录时静默跳过', async () => {
      let time = 0;
      let seq = 0;
      const tasks = new Map();
      const clock = {
        now: () => time,
        setTimer: (fn, ms) => { seq += 1; tasks.set(seq, { at: time + ms, fn }); return seq; },
        clearTimer: (id) => { tasks.delete(id); },
      };
      const dueAt = (limit) => {
        const due = [...tasks.entries()].filter((entry) => entry[1].at <= limit).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) return;
        tasks.delete(due[0]);
        time = due[1].at;
        due[1].fn();
      };

      const contexts = [null]; // 第一次触发 = 未登录
      const ran = [];
      const results = [];
      const scheduler = syncMod.createSyncScheduler({
        delayMs: 5000,
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        resolveContext: () => contexts.shift() ?? null,
        runner: async (context) => { ran.push(context.token); return { ok: true, action: 'push', rev: 1, message: 'ok' }; },
        onResult: (result) => results.push(result),
      });

      scheduler.schedule('未登录');
      assert.equal(scheduler.pending(), true);
      dueAt(5000);
      await scheduler.whenIdle();
      assert.equal(ran.length, 0, '未登录时不该跑同步');
      assert.equal(results.length, 0, '跳过的触发不该产生结果');

      contexts.push({ accountId: 'a1', transport: {}, token: 'tok-sched' });
      scheduler.schedule('c1');
      time += 1000;
      scheduler.schedule('c2');
      assert.equal(tasks.size, 1, '连续改动应只留一个定时器');
      dueAt(9000);
      assert.equal(ran.length, 0, '不到 5 秒不该触发（第二次 schedule 会把计时重置）');
      dueAt(11000);
      await scheduler.whenIdle();
      assert.deepEqual(ran, ['tok-sched'], '防抖后应该只同步一次');
      assert.equal(scheduler.pending(), false);
      assert.equal(results.length, 1);

      contexts.push({ accountId: 'a1', transport: {}, token: 'tok-flush' });
      scheduler.schedule('flush');
      scheduler.flush();
      await scheduler.whenIdle();
      assert.deepEqual(ran, ['tok-sched', 'tok-flush'], 'flush() 应该立刻同步一次');
    });

    // ---- 8. 自动同步接线（缺口 4）：写数据 → 防抖 5 秒 → 一次上传 ----
    // 接线在 db.js 的写入口（onMutation）+ app.js 的 setupAutoSync；
    // 静默窗口（应用快照 / 导入备份 / 清空数据）由 db.js 的 withMutedMutations 保证。

    /** 可控假时钟 + 定时器队列：注入 createSyncScheduler 后 5 秒窗口能确定性推进。 */
    const makeClock = () => {
      let time = 0;
      let seq = 0;
      const tasks = new Map();
      return {
        now: () => time,
        setTimer: (fn, ms) => {
          seq += 1;
          tasks.set(seq, { at: time + ms, fn });
          return seq;
        },
        clearTimer: (id) => {
          tasks.delete(id);
        },
        advance(ms) {
          const target = time + ms;
          for (;;) {
            const due = [...tasks.entries()].filter((entry) => entry[1].at <= target).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due) break;
            tasks.delete(due[0]);
            time = due[1].at;
            due[1].fn();
          }
          time = target;
        },
        live: () => tasks.size,
      };
    };

    await checkAsync('云同步：真实登录 + 真实上传的 payload 里搜不到 apiKey（其它设置仍在）', async () => {
      const FAKE_UPLOAD_KEY = 'sk-live-DEADBEEF-0123456789';
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        await store.saveSettings({ apiKey: FAKE_UPLOAD_KEY, model: 'qwen3-vl-plus', weightUnit: 'jin' });
        await store.logWeight({ date: '2017-07-07', weightKg: 61 });

        // 前置：本机 dump 里确实带着密钥（它只该留在本机）
        const localDump = await db.dumpAll();
        assert.ok(JSON.stringify(localDump).includes(FAKE_UPLOAD_KEY), '前置：本机数据里应该有密钥');
        assert.deepEqual(localDump.meta.settings, { apiKey: FAKE_UPLOAD_KEY, model: 'qwen3-vl-plus', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', weightUnit: 'jin' });

        const fake = fakeTransport({
          login: () => ({ ok: true, token: 'tok-secret', userId: 'u_secret' }),
          pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
          push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
        });
        await loginWith(fake); // 登录成功立刻同步一次（这条链路会真的上传）

        const pushes = fake.calls.filter((c) => c.name === 'push');
        assert.equal(pushes.length, 1, '登录后应该上传一次，实际：' + JSON.stringify(fake.calls.map((c) => c.name)));
        const sent = pushes[0].args.payload;
        assert.equal(JSON.stringify(sent).includes(FAKE_UPLOAD_KEY), false, '上传内容里不许出现密钥串');
        assert.equal('apiKey' in sent.meta.settings, false, 'settings.apiKey 必须被剥掉');
        assert.deepEqual(sent.meta.settings, { model: 'qwen3-vl-plus', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', weightUnit: 'jin' }, '其它设置必须还在');
        assert.ok(sent.weights.some((w) => w.date === '2017-07-07'), '业务数据不能跟着丢');

        // 剥离是给「上云的那份」做的：本机设置与 getSyncPayload 都不受影响
        assert.equal((await store.getSettings()).apiKey, FAKE_UPLOAD_KEY, '本机密钥不能被剥离动作改掉');
        const payload = await store.getSyncPayload();
        assert.equal(JSON.stringify(payload).includes(FAKE_UPLOAD_KEY), false, 'getSyncPayload 同样要剥过');
        assert.equal(payload.meta.settings.model, 'qwen3-vl-plus');
        assert.equal(payload.meta.settings.weightUnit, 'jin');
      });
    });

    await checkAsync('自动同步：账号页装上调度器后，写一条体重就挂上 5 秒防抖（真实链路）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        delete globalThis.window.HMS.cloud;
        try {
          const fake = fakeTransport({
            login: () => ({ ok: true, token: 'tok-auto-real', userId: 'u_auto' }),
            pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
            push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
          });
          await loginWith(fake); // 登录成功后账号页会装 window.HMS.cloud

          const cloud = globalThis.window.HMS.cloud;
          assert.ok(cloud && typeof cloud.schedule === 'function', '已配置且已登录时必须装上调度器');
          assert.equal(cloud.pending(), false, '刚登录完不该有待触发的同步');

          const callsBefore = fake.calls.length;
          await store.logWeight({ date: '2012-12-01', weightKg: 62 });
          assert.equal(cloud.pending(), true, '写一条体重后应该挂上防抖定时器');
          assert.equal(fake.calls.length, callsBefore, '防抖窗口内不该立刻发请求');

          cloud.cancel();
          assert.equal(cloud.pending(), false, '取消后不该还挂着定时器');
        } finally {
          delete globalThis.window.HMS.cloud;
        }
      });
    });

    await checkAsync('自动同步：两次写入推进 5 秒只上传一次（假时钟）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        delete globalThis.window.HMS.cloud;
        const clock = makeClock();
        const ran = [];
        // 顺序要紧：freshApp() 会跑 boot()，而 boot() 会重建 window.HMS —— 必须在它之后再装调度器
        const app = await freshApp();
        const scheduler = syncMod.createSyncScheduler({
          delayMs: 5000,
          now: clock.now,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
          resolveContext: () => ({ accountId: 'acc', transport: {}, token: 'tok-auto', storage: {} }),
          runner: async (context) => {
            ran.push(context.token);
            return { ok: true, action: 'push', rev: 1, message: '已上传本机数据' };
          },
        });
        globalThis.window.HMS.cloud = {
          schedule: (reason) => scheduler.schedule(reason),
          flush: () => scheduler.flush(),
          cancel: () => scheduler.cancel(),
          pending: () => scheduler.pending(),
        };
        const off = await app.setupAutoSync();
        try {
          await store.logWeight({ date: '2013-05-05', weightKg: 66 });
          assert.equal(scheduler.pending(), true, '写数据后应挂上防抖');
          assert.deepEqual(ran, [], '不到 5 秒不该上传');

          clock.advance(3000);
          await store.logWeight({ date: '2013-05-06', weightKg: 65 }); // 窗口内再写一次
          clock.advance(4999);
          assert.deepEqual(ran, [], '第二次写入会把 5 秒窗口重置');
          assert.equal(scheduler.pending(), true);

          clock.advance(1);
          await scheduler.whenIdle();
          assert.deepEqual(ran, ['tok-auto'], '连续写入只能合并成一次上传');
          assert.equal(scheduler.pending(), false);
        } finally {
          off?.();
          delete globalThis.window.HMS.cloud;
        }
      });
    });

    await checkAsync('自动同步：导入备份期间静默，导入之后照常通知', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        delete globalThis.window.HMS.cloud;
        const scheduled = [];
        // 先 import：boot() 会重建 window.HMS，调度器必须在这之后再挂上去
        const app = await freshApp();
        globalThis.window.HMS.cloud = {
          schedule: (reason) => scheduled.push(reason),
          flush() {},
          cancel() {},
          pending: () => false,
        };
        const off = await app.setupAutoSync();
        try {
          await store.importJSON({
            meta: {
              profile: { nickname: '导入的' },
              settings: { apiKey: 'key-from-backup', model: '导入模型' },
              mealTemplates: [{ id: '1', name: '导入套餐', slot: 'breakfast', items: [{ name: '鸡蛋', kcal: 90 }] }],
            },
            weights: [{ date: '2014-04-04', weightKg: 61 }],
            meals: [],
            exercises: [],
            waters: [],
          }, 'replace');

          assert.equal(scheduled.length, 0, '导入备份期间不该触发自动同步');
          const dump = await db.dumpAll();
          assert.ok(dump.weights.some((w) => w.date === '2014-04-04'), '导入本身要真的落库');
          assert.equal((await store.getSettings()).model, '导入模型', '设置跟着备份走');
          assert.deepEqual((await store.getMealTemplates()).map((t) => t.name), ['导入套餐'], '套餐跟着备份走');

          await store.logWeight({ date: '2014-04-05', weightKg: 60 });
          assert.ok(scheduled.length >= 1 && scheduled.every((r) => r === 'local-change'), '导入结束后正常写入仍要通知：' + JSON.stringify(scheduled));
        } finally {
          off?.();
          delete globalThis.window.HMS.cloud;
        }
      });
    });

    await checkAsync('自动同步：应用远端快照期间静默（拉下来不会立刻推回去）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        await db.del('meta', 'conflictBackup');
        delete globalThis.window.HMS.cloud;
        const scheduled = [];
        // 先 import：boot() 会重建 window.HMS，调度器必须在这之后再挂上去
        const app = await freshApp();
        globalThis.window.HMS.cloud = {
          schedule: (reason) => scheduled.push(reason),
          flush() {},
          cancel() {},
          pending: () => false,
        };
        const off = await app.setupAutoSync();
        try {
          const storage = {
            dumpAll: db.dumpAll,
            getSyncState: store.getSyncState,
            setSyncState: store.setSyncState,
            loadAll: db.loadAll,
            getMeta: db.getMeta,
            setMeta: db.setMeta,
          };
          const pushes = [];
          await store.logWeight({ date: '2015-06-06', weightKg: 63 });
          scheduled.length = 0; // 前面这条写入本来就该通知，这里只看同步链路本身

          // 先推一次，让锚点和本机内容对齐（否则后面那次是 conflict-pull）
          const pushed = await syncMod.runSyncOnce({
            accountId: 'acc',
            token: 'tok',
            storage,
            transport: {
              async pull() { return { ok: true, rev: 0, savedAt: 0, payload: {} }; },
              async push(args) { pushes.push(args); return { ok: true, rev: 1 }; },
            },
          });
          assert.equal(pushed.action, 'push');
          assert.equal(scheduled.length, 0, '上传写锚点期间也必须静默（锚点不算本机改动）');

          const remotePayload = {
            app: 'hms',
            schemaVersion: 1,
            meta: { settings: { model: '云端模型' }, profile: { nickname: '云端用户' } },
            weights: [{ id: 1, date: '2010-10-10', weightKg: 58.5, createdAt: 1 }],
            meals: [],
            exercises: [],
            waters: [],
            photoCount: 0,
          };
          const pulled = await syncMod.runSyncOnce({
            accountId: 'acc',
            token: 'tok',
            storage,
            transport: {
              async pull() { return { ok: true, rev: 7, savedAt: 1700000000000, payload: remotePayload }; },
              async push(args) { pushes.push(args); return { ok: true, rev: 8 }; },
            },
          });
          assert.equal(pulled.action, 'pull');
          assert.equal(pushes.length, 1, '拉取不该顺带再上传一次');
          assert.equal(scheduled.length, 0, '应用快照 + 写锚点期间必须静默，否则就是回环');

          const dump = await db.dumpAll();
          assert.ok(dump.weights.some((w) => w.date === '2010-10-10'), '云端数据要落到本机');
          assert.ok(!dump.weights.some((w) => w.date === '2015-06-06'), '本机数据应被云端覆盖');
          assert.equal(dump.meta.settings.model, '云端模型', '设置跟着快照恢复');
          assert.equal((await store.getSyncState()).rev, 7, '锚点要记成 rev 7');

          // 静默是有作用域的，不是永久关掉
          await store.logWeight({ date: '2015-06-07', weightKg: 62 });
          assert.ok(scheduled.length >= 1 && scheduled.every((r) => r === 'local-change'), '快照落地后正常写入仍要通知：' + JSON.stringify(scheduled));
        } finally {
          off?.();
          delete globalThis.window.HMS.cloud;
        }
      });
    });

    await checkAsync('自动同步：未配置 / 未登录时零调用零请求（没有调度器就什么都不做）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        delete globalThis.window.HMS.cloud;
        const app = await freshApp();
        delete globalThis.window.HMS.cloud; // boot() 重建了 window.HMS，这里确保「未装调度器」的前置成立
        const off = await app.setupAutoSync();
        try {
          const fetchBefore = fetchCalls;

          // 未配置：账号页只给说明，不装调度器
          const unconfigured = new dom.FakeNode('div');
          await accountView.render(unconfigured, { baseUrl: '', transport: fakeTransport() });
          assert.equal(globalThis.window.HMS.cloud, undefined, '未配置时不该有调度器');
          await store.logWeight({ date: '2016-06-01', weightKg: 60 });
          assert.equal(fetchCalls, fetchBefore, '未配置时写数据不许发请求');

          // 已配置但没登录：同样不装调度器
          await renderCloud(fakeTransport());
          assert.equal(globalThis.window.HMS.cloud, undefined, '未登录时不该有调度器');
          await store.logWeight({ date: '2016-06-02', weightKg: 59 });
          assert.equal(fetchCalls, fetchBefore, '未登录时写数据不许发请求');

          const dump = await db.dumpAll();
          assert.ok(dump.weights.some((w) => w.date === '2016-06-02'), '本机写入不受影响');
        } finally {
          off?.();
          delete globalThis.window.HMS.cloud;
        }

    /* ------------------------------------------------------------------
     * 回归：tests/fuzz.ui.mjs 找到的界面/状态机缺陷 —— 每条 finding 都留一条永久断言
     * （顺序：并发写入 → 成功提示可见性 → 弹层收尾 → 脏记录渲染 → 同步自洽）
     * ------------------------------------------------------------------ */

    /** 假 document 默认的 querySelectorAll 是空实现；清场断言需要它真的按 class 找节点。 */
    const withRealQuerySelector = async (fn) => {
      const previousQuery = dom.doc.querySelector;
      const previousAll = dom.doc.querySelectorAll;
      const matchesPart = (node, part) => (part.startsWith('.')
        ? String(node.className).split(/\s+/).includes(part.slice(1))
        : String(node.tagName).toLowerCase() === part.toLowerCase());
      const findAll = (selector) => {
        const parts = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
        return dom.body.walk().filter((n) => n !== dom.body && parts.some((part) => matchesPart(n, part)));
      };
      dom.doc.querySelectorAll = findAll;
      dom.doc.querySelector = (selector) => findAll(selector)[0] || null;
      try {
        return await fn();
      } finally {
        dom.doc.querySelector = previousQuery;
        dom.doc.querySelectorAll = previousAll;
      }
    };

    /** 把原始记录塞进当前库（绕过 store 归一化，专门造半截写入那种脏数据），返回注入用的 store。 */
    const injectRaw = async (storeName, row) => {
      await db.getAll(storeName); // 先确保连接已经指向当前库
      const name = db.getDbName();
      const candidates = fakeIdb.opened.filter((d) => d.name === name);
      const database = candidates[candidates.length - 1];
      assert.ok(database, '假 IDB 里没有库 ' + name);
      const raw = database.stores.get(storeName);
      assert.ok(raw, '库 ' + name + ' 里没有 store ' + storeName);
      raw.seq = Math.max(raw.seq, Number(row.id) || 0);
      raw.data.set(row.id, structuredClone(row));
      return raw;
    };

    await checkAsync('并发回归：同一 tick 两次 addWater 都记账（store 层读-改-写必须原子）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const date = '1998-08-08'; // 专用日期：不碰其他用例的今日水量
        await store.setWater(date, 0);
        const twice = await Promise.all([store.addWater(date, 250), store.addWater(date, 250)]);
        const after = await store.getWater(date);
        assert.equal(after, 500, '两次并发 +250 只记了 ' + after + ' ml：读-改-写互相覆盖，丢了一次写入');
        assert.deepEqual(twice, [250, 500], '两次调用的返回值应是各自那一刻的最终值，实际 ' + JSON.stringify(twice));
        // 增减交错也要串行：串行化必须覆盖任意顺序的增量，而不是只挡住「两次都是加」
        await Promise.all([store.addWater(date, 100), store.addWater(date, -50), store.addWater(date, 20)]);
        const mixed = await store.getWater(date);
        assert.equal(mixed, 570, '并发加/减混合后水量 = ' + mixed + '，期望 570');
        assert.equal((await db.getAllByIndex('waters', 'by_date', date)).length, 1, '同日并发写入留下了多条记录（应始终 1 条）');
        await store.setWater(date, 0);
      });
    });

    await checkAsync('并发回归：饮水页「+250」同一 tick 连点两次 = +500，且提交期间置灰、成功提示活过重绘', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const uiMod = await import('../js/ui.js');
        const waterView = await loadView('water');
        const today = nutrition.localDateStr();
        await store.setWater(today, 0);
        const win = globalThis.window;
        const previousRefresh = win.HMS.refresh;
        // 与 app.js 的 renderRoute 同序：先清场（摘弹层、保留 toast），再重画
        win.HMS.refresh = async () => { uiMod.clearOverlays(); };
        try {
          const root = new dom.FakeNode('div');
          await waterView.render(root);
          const plus = findButton(root, '+250');
          assert.ok(plus, '饮水页没有 +250 按钮');
          fireClick(plus);
          fireClick(plus); // 同一 tick 的第二次点击：也要记账（原子写入），不能用去抖丢掉
          await Promise.resolve(); // 置灰发生在当前任务之后的微任务里
          assert.equal(plus.disabled, true, '提交期间 +250 按钮没有置灰：用户看不到「正在提交」，只会反复点');
          await tick(300);
          const after = await store.getWater(today);
          assert.equal(after, 500, '同一 tick 连点两次 +250 只记了 ' + after + ' ml，期望 500');
          assert.ok(toasts().some((t) => t.includes('已记录 250ml')), '紧接着的重绘把成功提示吃掉了：' + toasts().join(' | '));
          assert.equal(plus.disabled, false, '提交结束后按钮没有恢复可点');
        } finally {
          win.HMS.refresh = previousRefresh;
          await store.setWater(today, 0);
        }
      });
    });

    // 用户决策（结构变更）：今日页的饮水块（含「+250 ml」快捷按钮）已移除，写入口只在饮水页。
    // 原断言是「今日页连点两次 +250 ml = +500」；现在断言今日页不再有该写入口，
    // 而「同一 tick 连点都记账」这条原子性契约由饮水页那一条（上面 3 行）继续钉住，口径一条没松。
    await checkAsync('并发回归：今日页不再有饮水写入口（「+250 ml」已移除），水量仍只由饮水页写入', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const dashboardView = await loadView('dashboard');
        const today = nutrition.localDateStr();
        await store.setWater(today, 400);
        const win = globalThis.window;
        const previousRefresh = win.HMS.refresh;
        win.HMS.refresh = async () => {};
        try {
          const root = new dom.FakeNode('div');
          await dashboardView.render(root);
          // 实际渲染出来的按钮逐个上屏，失败时能直接看出是哪个节点漏了（不靠 blank check 猜）。
          const renderedButtons = root.walk().filter((n) => n.tagName === 'button').map((n) => n.textOf());
          const plusOutside = renderedButtons.filter((label) => label.includes('+250'));
          assert.equal(plusOutside.length, 0, '今日页仍渲染着「+250 ml」快捷按钮（饮水块没删干净）：' + renderedButtons.join(' | '));
          const toWaterBtn = renderedButtons.filter((label) => label.includes('去饮水页'));
          assert.equal(toWaterBtn.length, 0, '今日页仍渲染着「去饮水页」按钮（旧饮水块没删干净）：' + renderedButtons.join(' | '));
          const miniWater = root.walk().find((n) => n.tagName === 'button' && n.getAttribute('data-card-id') === 'water');
          assert.ok(miniWater, 'B03 只读饮水摘要跳转卡缺失');
          assert.equal(byClass(root, 'card').filter((n) => n.textOf().startsWith('饮水')).length, 0, '今日页仍有一张标题为「饮水」的卡');
          await tick(200);
          assert.equal(await store.getWater(today), 400, '今日页渲染/点击过程中私自改了水量');
        } finally {
          win.HMS.refresh = previousRefresh;
          await store.setWater(today, 0);
        }
      });
    });

    await checkAsync('回归：重绘清场不摘 .toast（成功提示要活过同一次 refresh），弹层必须被摘掉', async () => {
      const uiMod = await import('../js/ui.js');
      const win = globalThis.window;
      const hmsBefore = win.HMS;
      const app = await freshApp(); // 真实 app.js：清场只有一份实现，断言的就是它调的那份
      try {
        await withRealQuerySelector(async () => {
          clearOverlays();
          const sheet = uiMod.openSheet({ title: '测试弹层', content: null });
          const node = uiMod.toast('已记录 250ml', 'ok');
          assert.equal(node.parentNode, dom.body, '前置：toast 没有挂到 body 上');
          assert.equal(dom.doc.querySelectorAll('.sheet-backdrop').length, 1, '前置：弹层没有挂上');
          await app.clearOverlays();
          assert.equal(dom.doc.querySelectorAll('.sheet-backdrop').length, 0, '清场没有摘掉弹层节点');
          assert.equal(node.parentNode, dom.body, '清场把 .toast 一起摘掉了：成功提示一帧都画不出来（用户只在出错时看得到提示）');
          assert.equal(await sheet, null, '弹层没有收到收尾通知：那个 Promise 永远挂着');
        });
      } finally {
        win.HMS = hmsBefore; // freshApp() 会跑 boot()，把 window.HMS 换掉 —— 还回去
      }
    });

    // ---- 9. 动效第一批（进度增长 / 数字滚动 / 错峰入场 / 点击手感） ----
    // 本机假 DOM 没有 requestAnimationFrame —— 这正是红线 2 的降级环境，默认就只能测「不动」。
    // 需要「动效开启」的用例统一用 installFrames() 临时注入可控 rAF，用完无条件还原。

    const uiMotion = await import('../js/ui.js');

    /** 可控 rAF：只入队不执行，由测试逐帧推进（时序完全确定，不受机器快慢影响）。 */
    const installFrames = () => {
      const queue = [];
      const prev = globalThis.requestAnimationFrame;
      globalThis.requestAnimationFrame = (fn) => { queue.push(fn); return queue.length; };
      return {
        queue,
        restore() {
          if (prev === undefined) delete globalThis.requestAnimationFrame;
          else globalThis.requestAnimationFrame = prev;
        },
      };
    };

    /** 临时假 matchMedia：matches=true 模拟系统「减弱动态效果」。 */
    const withReducedMotion = async (matches, fn) => {
      const prev = globalThis.matchMedia;
      globalThis.matchMedia = (query) => ({ matches, media: String(query), addEventListener() {}, removeEventListener() {} });
      try {
        return await fn();
      } finally {
        if (prev === undefined) delete globalThis.matchMedia;
        else globalThis.matchMedia = prev;
      }
    };

    const delayOf = (node) => Number(String(node.style.animationDelay).replace('ms', '')) || 0;

    await checkAsync('动效降级：没有 requestAnimationFrame 时 motionAllowed() 恒为 false', async () => {
      assert.equal(typeof globalThis.requestAnimationFrame, 'undefined', '前置：本机假 DOM 不该有 requestAnimationFrame');
      assert.equal(uiMotion.motionAllowed(), false, '没有 rAF 时总闸必须是 false（否则视图会挂上永远不会走的动画类）');
    });

    await checkAsync('动效降级：无 rAF 时 countUp / staggerEnter 全部直接呈现终值', async () => {
      const number = dom.doc.createElement('div');
      uiMotion.countUp(number, 0, 1234, (v) => String(Math.round(v)));
      assert.equal(number.textContent, '1234', '降级时 countUp 没有立刻把终值写进 DOM');
      assert.equal(String(number.className).includes('hms-count'), false, '降级时不该挂 .hms-count');
      assert.equal(number.style.transform, '', '降级时不该写内联 transform（否则元素会停在半路上）');
      assert.equal(number.style.opacity, '', '降级时不该动透明度');

      const cards = [dom.doc.createElement('div'), dom.doc.createElement('div')];
      assert.equal(uiMotion.staggerEnter(cards), 0, '降级时 staggerEnter 必须返回 0');
      assert.equal(cards.some((n) => String(n.className).includes('hms-enter')), false, '降级时不该给卡片挂入场类');
      assert.equal(cards.some((n) => n.style.animationDelay), false, '降级时不该写 animation-delay');
    });

    await checkAsync('动效降级：命中 prefers-reduced-motion: reduce（即使有 rAF）也一律不动', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(true, async () => {
          assert.equal(uiMotion.motionAllowed(), false, '系统开启减弱动效时总闸必须是 false');
          const number = dom.doc.createElement('div');
          uiMotion.countUp(number, 0, 987, (v) => String(Math.round(v)));
          assert.equal(number.textContent, '987', '减弱动效时 countUp 没有立刻呈现终值');
          assert.equal(frames.queue.length, 0, '减弱动效时不该排任何帧回调');
          assert.equal(String(number.className).includes('hms-count'), false, '减弱动效时不该挂 .hms-count');
          const card = dom.doc.createElement('div');
          assert.equal(uiMotion.staggerEnter([card]), 0, '减弱动效时错峰入场必须关掉');
          assert.equal(String(card.className).includes('hms-enter'), false, '减弱动效时不该给卡片挂入场类');
        });
        // 同一个环境把开关拨回来：证明上面挡住的是「用户意愿」，不是「能力」
        await withReducedMotion(false, async () => {
          assert.equal(uiMotion.motionAllowed(), true, '有 rAF 且未开启减弱动效时总闸应打开（对照组）');
        });
      } finally {
        frames.restore();
      }
    });

    await checkAsync('动效红线：countUp 之后立即读文本 = 终值（同步，任何中间值都不许进 DOM）', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          assert.equal(uiMotion.motionAllowed(), true, '前置：这个用例要动效开启');
          const number = dom.doc.createElement('div');
          number.textContent = '0';
          uiMotion.countUp(number, 0, 1234, (v) => String(Math.round(v)));
          assert.equal(number.textContent, '1234', 'countUp 后立即读到的不是终值：数字滚动把中间值写进了 DOM');
          const money = dom.doc.createElement('div');
          uiMotion.countUp(money, 1000, 87.5, (v) => Number(v).toFixed(1));
          assert.equal(money.textContent, '87.5', '小数终值没有同步写入');
          // 视觉层确实挂上了（否则「滚动」就成了空话），但它不参与文字
          assert.ok(String(number.className).split(/\s+/).includes('hms-count'), '动效开启时应挂视觉层 .hms-count');
          assert.ok(String(number.style.transform).includes('translate3d'), '起始位移应只写在 transform 上');
          assert.equal(number.style.opacity, '0.35', '起始透明度应只写在 opacity 上');
        });
      } finally {
        frames.restore();
      }
      // 红线的另一半：降级路径同样必须「同步读 = 终值」，不能因为不动就卡在中间值上。
      const degraded = dom.doc.createElement('div');
      uiMotion.countUp(degraded, 0, 456, (v) => String(Math.round(v)));
      assert.equal(degraded.textContent, '456', '降级时 countUp 也必须立即呈现终值');
    });

    await checkAsync('动效红线：逐帧推进也永远读到终值（帧回调只碰 transform/opacity）', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          const number = dom.doc.createElement('div');
          uiMotion.countUp(number, 0, 1234, (v) => String(Math.round(v)));
          const seen = [number.textContent];
          let guard = 0;
          while (frames.queue.length && guard < 20) {
            guard += 1;
            frames.queue.shift()(16 * guard);
            seen.push(number.textContent);
          }
          assert.ok(guard >= 1, '动效开启时应至少排了一个帧回调');
          assert.deepEqual([...new Set(seen)], ['1234'], '逐帧读到了非终值：' + seen.join(' / '));
          assert.equal(number.style.transform, '', '帧推进后应摘掉起始位移');
          assert.equal(number.style.opacity, '', '帧推进后应摘掉起始透明度');
          assert.equal(number.textContent, '1234', '帧推进后文字被改动了');
        });
      } finally {
        frames.restore();
      }
    });

    await checkAsync('动效预算：staggerEnter 条目数 > maxItems(50) 时整批不加动画类', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          assert.equal(uiMotion.motionAllowed(), true, '前置：这个用例要动效开启（否则「不加类」测不出是阈值挡的还是降级挡的）');
          const many = Array.from({ length: 60 }, () => dom.doc.createElement('div'));
          assert.equal(uiMotion.staggerEnter(many), 0, '60 条 > 50 时应整批关掉，实际挂了 ' + many.filter((n) => String(n.className).includes('hms-enter')).length + ' 个');
          assert.equal(many.some((n) => String(n.className).includes('hms-enter')), false, '超过 maxItems 仍挂了入场类');
          assert.equal(many.some((n) => n.style.animationDelay), false, '超过 maxItems 仍写了 animation-delay');
        });
      } finally {
        frames.restore();
      }
    });

    await checkAsync('动效预算：阈值语义是「> maxItems 才关」（正好 50 条仍然动，自定义阈值同样生效）', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          const exact = Array.from({ length: 50 }, () => dom.doc.createElement('div'));
          assert.equal(uiMotion.staggerEnter(exact), 50, '正好 50 条时应全部挂上（阈值是 > 不是 >=）');
          const custom = Array.from({ length: 4 }, () => dom.doc.createElement('div'));
          assert.equal(uiMotion.staggerEnter(custom, { maxItems: 3 }), 0, '自定义 maxItems=3 时 4 条应整批关掉');
          assert.equal(custom.some((n) => String(n.className).includes('hms-enter')), false);
        });
      } finally {
        frames.restore();
      }
    });

    await checkAsync('动效错峰：正常时逐项 animation-delay 递增（默认 40ms，可覆盖）', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          const cards = Array.from({ length: 6 }, () => dom.doc.createElement('div'));
          assert.equal(uiMotion.staggerEnter(cards), 6);
          assert.deepEqual(cards.map((n) => n.style.animationDelay), ['0ms', '40ms', '80ms', '120ms', '160ms', '200ms'], '延迟不是逐项递增');
          assert.equal(cards.every((n) => String(n.className).split(/\s+/).includes('hms-enter')), true, '每一项都要挂 .hms-enter');
          const fast = Array.from({ length: 3 }, () => dom.doc.createElement('div'));
          uiMotion.staggerEnter(fast, { stepMs: 25 });
          assert.deepEqual(fast.map((n) => n.style.animationDelay), ['0ms', '25ms', '50ms'], 'stepMs 覆盖没生效');
          const single = dom.doc.createElement('div');
          assert.equal(uiMotion.staggerEnter([single], { stepMs: 0 }), 1, '单张卡片也要正常处理');
          assert.equal(single.style.animationDelay, '0ms', 'stepMs=0 时不该出现 NaN 延迟');
        });
      } finally {
        frames.restore();
      }
    });

    await checkAsync('动效红线：进度条的目标值同步写入（aria-valuenow 与填充宽度读到的都是终值）', async () => {
      const check = (barNode, label) => {
        assert.equal(barNode.getAttribute('aria-valuenow'), '25', label + '：aria-valuenow 不是同步的百分比终值');
        assert.equal(byClass(barNode, 'bar__fill')[0].style.width, '25%', label + '：进度条宽度不是同步的终值');
      };
      check(uiMotion.bar({ value: 250, max: 1000 }), '降级态');
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          check(uiMotion.bar({ value: 250, max: 1000 }), '动效态');
        });
      } finally {
        frames.restore();
      }
    });

    await checkAsync('动效红线：进度环的圆弧长度同步写入（stroke-dasharray 读到的就是终值）', async () => {
      const dashOf = (ringNode) => {
        const circle = ringNode.walk().find((n) => String(n.getAttribute('class') || '').split(/\s+/).includes('ring__value'));
        return circle ? String(circle.getAttribute('stroke-dasharray') || '') : '';
      };
      const expected = 2 * Math.PI * 52 * 0.25;
      const dash = dashOf(uiMotion.ring({ value: 300, max: 1200 }));
      assert.ok(dash, '环的圆弧没有 stroke-dasharray');
      assert.ok(Math.abs(Number(dash.split(' ')[0]) - expected) < 0.01, '环的圆弧长度不是同步终值：' + dash);
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          assert.equal(dashOf(uiMotion.ring({ value: 300, max: 1200 })), dash, '动效开启后圆弧长度变了（动效只许影响视觉）');
        });
      } finally {
        frames.restore();
      }
    });

    await checkAsync('动效接线：今日页在动效开启下渲染，既有文本读数仍是终值 + 卡片错峰生效', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const today = nutrition.localDateStr();
        // 降级态先测：这一步不能有任何 rAF 注入（否则测的就不是降级路径了）
        const plain = await renderView('dashboard');
        const summary = await store.daySummary(today);
        const intake = Math.round(summary.intake.kcal);
        assert.equal(String(plain.className).split(/\s+/).includes('hms-motion'), false, '降级态不该挂 .hms-motion');
        assert.ok(nodeText(plain).includes(String(intake)), '降级态今日页读不到摄入终值 ' + intake);

        const frames = installFrames();
        try {
          await withReducedMotion(false, async () => {
            const root = new dom.FakeNode('div');
            const dashboardView = await loadView('dashboard');
            await dashboardView.render(root);
            const text = nodeText(root);
            assert.ok(String(root.className).split(/\s+/).includes('hms-motion'), '动效开启时今日页没有打开动效作用域');
            assert.ok(text.includes(String(intake)), '动效开启后今日页读到的不是终值：' + text.slice(0, 200));
            const entered = byClass(root, 'hms-enter');
            // B03：3 张 .card（热量 / 宏量营养素与目标 / 近 7 日趋势）+ 3 个只读摘要小卡（体重 / 饮水 / 运动）= 6 块错峰入场。
            const pageCards = byClass(root, 'card');
            const miniCards = byClass(root, 'dash-mini-card');
            assert.equal(pageCards.length, 3, '今日页主卡片数应为 3（热量 / 宏量营养素与目标 / 近 7 日趋势），实测 ' + pageCards.length);
            assert.equal(miniCards.length, 3, '今日页摘要小卡数应为 3（体重 / 饮水 / 运动），实测 ' + miniCards.length);
            assert.equal(entered.length, pageCards.length + miniCards.length, '今日页卡片没有全部错峰入场，实测 ' + entered.length + ' / ' + (pageCards.length + miniCards.length));
            const delays = entered.map(delayOf);
            assert.deepEqual(delays, entered.map((_, i) => i * 40), '入场延迟不是逐项递增：' + delays.join(','));
          });
        } finally {
          frames.restore();
        }
      });
    });

    await checkAsync('动效接线：饮食页在动效开启下渲染，当日合计仍读到终值', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const today = nutrition.localDateStr();
        const mealId = await store.logMeal({
          date: today, slot: 'dinner', source: 'manual',
          items: [{ name: '动效读数餐', grams: 100, kcal: 432, carb: 10, protein: 5, fat: 3 }],
        });
        const frames = installFrames();
        try {
          await withReducedMotion(false, async () => {
            const root = new dom.FakeNode('div');
            const foodView = await loadView('food');
            await foodView.render(root);
            const summary = await store.daySummary(today);
            const intake = Math.round(summary.intake.kcal);
            const text = nodeText(root);
            assert.ok(String(root.className).split(/\s+/).includes('hms-motion'), '动效开启时饮食页没有打开动效作用域');
            assert.ok(text.includes('当日合计'), '前置：饮食页没渲染出来');
            assert.ok(text.includes(String(intake)), '动效开启后饮食页读到的不是终值 ' + intake + '：' + text.slice(0, 240));
            assert.ok(text.includes('动效读数餐'), '前置：这一餐没有上屏');
          });
        } finally {
          frames.restore();
          await store.deleteMeal(mealId);
        }
      });
    });

    await checkAsync('动效预算：饮食页卡片 >50 张时实测整批不做错峰（页面级）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const today = nutrition.localDateStr();
        const made = [];
        for (let i = 0; i < 55; i += 1) {
          made.push(await store.logMeal({
            date: today, slot: 'snack', source: 'manual',
            items: [{ name: '错峰实测 ' + i, grams: 100, kcal: 10, carb: 1, protein: 1, fat: 1 }],
          }));
        }
        const frames = installFrames();
        try {
          await withReducedMotion(false, async () => {
            const root = new dom.FakeNode('div');
            const foodView = await loadView('food');
            await foodView.render(root);
            const mealCards = byClass(root, 'card').filter((c) => c.textOf().includes('删整餐'));
            assert.ok(mealCards.length > 50, '前置：饮食页卡片数应 >50，实测 ' + mealCards.length);
            assert.equal(byClass(root, 'hms-enter').length, 0, '超过 50 张卡片仍做了错峰入场（餐卡 ' + mealCards.length + ' 张，整页 ' + byClass(root, 'hms-enter').length + ' 张挂了动画类）');
            assert.ok(nodeText(root).includes('当日合计'), '前置：饮食页没渲染出来');
          });
        } finally {
          frames.restore();
          for (const id of made) await store.deleteMeal(id);
        }
      });
    });

    /* ------------------------------------------------------------------
     * 动效第二批：达标反馈（toast 对勾）· 页面切换过渡 · 其余页面接入（armPageMotion 收口）
     * ------------------------------------------------------------------ */

    const readText = (await import('node:fs')).readFileSync;
    const cssText = readText(new URL('../styles.css', import.meta.url), 'utf8');
    const uiText = readText(new URL('../js/ui.js', import.meta.url), 'utf8');
    const viewText = (name) => readText(new URL('../views/' + name + '.js', import.meta.url), 'utf8');
    const classListOf = (node) => String(node && node.className ? node.className : '').split(/\s+/).filter(Boolean);
    const ghostCount = () => dom.body.childNodes.filter((n) => classListOf(n).includes('page-ghost')).length;
    const dropGhosts = () => {
      dom.body.childNodes = dom.body.childNodes.filter((n) => !classListOf(n).includes('page-ghost'));
    };

    /** 临时把 #view 换成可检查的节点；收尾时还原 getElementById / hash / window.HMS 并摘掉淡出层。 */
    const withRouteHost = async (hash, fn) => {
      const win = globalThis.window;
      const view = new dom.FakeNode('div');
      const originalGetById = dom.doc.getElementById;
      const previousHash = win.location.hash;
      const previousHms = win.HMS;
      dom.doc.getElementById = (id) => (id === 'view' ? view : originalGetById(id));
      win.location.hash = hash;
      try {
        return await fn(view, win);
      } finally {
        dom.doc.getElementById = originalGetById;
        win.location.hash = previousHash;
        win.HMS = previousHms;
        dropGhosts();
      }
    };

    await checkAsync('动效第二批：记录成功的 toast 挂 .hms-toast-ok（文本与出现时机一字未改）', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          const node = uiMotion.toast('已记录 250ml', 'ok');
          assert.deepEqual(
            classListOf(node).sort(),
            ['hms-toast-ok', 'toast', 'toast--ok'],
            '成功提示的视觉类不对：' + classListOf(node).join(' '),
          );
          assert.equal(node.textContent, '已记录 250ml', 'toast 文本被改了（对勾必须是 CSS 伪元素，不能进文本）');
          assert.equal(node.getAttribute('role'), 'status', 'toast 的无障碍角色变了');
          assert.equal(node.style.opacity, '', '对勾不该靠内联透明度实现');
          assert.equal(node.style.transform, '', '对勾不该靠内联位移实现');
          assert.equal(classListOf(node).includes('toast--out'), false, '提示一出现就带退场类：出现时机被改了');
          node.remove();
        });
      } finally {
        frames.restore();
      }
    });

    await checkAsync('动效第二批降级：没有 rAF 时 toast 不带动效类、不留半透明残留', async () => {
      assert.equal(typeof globalThis.requestAnimationFrame, 'undefined', '前置：本机假 DOM 没有 rAF');
      const node = uiMotion.toast('已记录 250ml', 'ok');
      assert.deepEqual(classListOf(node), ['toast', 'toast--ok'], '降级时仍挂了动效类：' + classListOf(node).join(' '));
      assert.equal(node.textContent, '已记录 250ml', '降级时提示文本变了');
      assert.equal(node.style.opacity, '', '降级时写了内联透明度：会留下一个永远半透明的提示');
      assert.equal(node.style.transform, '', '降级时写了内联位移');
      node.remove();
    });

    await checkAsync('动效第二批：只有 ok 类型的 toast 挂对勾（info / error 保持原样）', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          const info = uiMotion.toast('已删除', 'info');
          const bad = uiMotion.toast('保存失败', 'error');
          assert.equal(classListOf(info).includes('hms-toast-ok'), false, '普通提示也挂了达标反馈类');
          assert.equal(classListOf(bad).includes('hms-toast-ok'), false, '错误提示也挂了达标反馈类');
          assert.equal(info.textContent, '已删除', '普通提示文本变了');
          assert.equal(bad.textContent, '保存失败', '错误提示文本变了');
          info.remove();
          bad.remove();
        });
      } finally {
        frames.restore();
      }
    });

    await checkAsync('动效第二批：对勾由 CSS 伪元素承担（只在 .hms-toast-ok 下生效 + 减弱动效归零）', async () => {
      assert.ok(/\.hms-toast-ok::before\s*\{/.test(cssText), 'styles.css 里没有 .hms-toast-ok::before 规则');
      assert.ok(/@keyframes hms-check-pop\s*\{/.test(cssText), 'styles.css 里没有对勾弹入的 keyframes');
      assert.ok(/content:\s*'✓'/.test(cssText), '对勾不是伪元素画的：toast 文本会多出一个字符');
      assert.ok(/hms-toast-ok::before[^}]*animation:\s*hms-check-pop/.test(cssText), '伪元素没有挂弹入动画');
      const reduced = cssText.slice(cssText.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
      assert.ok(reduced.includes('.hms-toast-ok::before'), '减弱动效的归零清单里漏了对勾');
    });

    await checkAsync('动效第二批：armPageMotion 收口到 js/ui.js —— 挂作用域 + 下一帧摘掉进度起点', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          const node = new dom.FakeNode('div');
          assert.equal(uiMotion.armPageMotion(node), 1, '动效开启时 armPageMotion 应返回 1');
          assert.deepEqual(
            classListOf(node).sort(),
            ['hms-grow-pending', 'hms-motion'],
            '作用域类没有一次挂全：' + classListOf(node).join(' '),
          );
          assert.equal(frames.queue.length, 1, '没有排「摘掉进度起点」的帧回调');
          frames.queue.shift()(16);
          assert.deepEqual(classListOf(node), ['hms-motion'], '帧回调没有摘掉 .hms-grow-pending（进度条会永远停在 0）');
        });
      } finally {
        frames.restore();
      }
    });

    await checkAsync('动效第二批：armPageMotion 降级 —— 无 rAF 一个类都不挂，也不排帧', async () => {
      const node = new dom.FakeNode('div');
      assert.equal(uiMotion.armPageMotion(node), 0, '降级时 armPageMotion 应返回 0');
      assert.equal(classListOf(node).length, 0, '降级时挂了作用域类：' + classListOf(node).join(' '));
      assert.equal(uiMotion.armPageMotion(null), 0, '传 null 时应安全返回 0');
    });

    await checkAsync('动效第二批：dashboard / food 不再自带副本，全部走 ui.js 的同一份 armPageMotion', async () => {
      assert.equal(typeof uiMotion.armPageMotion, 'function', 'js/ui.js 没有导出 armPageMotion');
      assert.ok(/export function armPageMotion\s*\(/.test(uiText), 'js/ui.js 里没有 armPageMotion 的实现');
      for (const name of ['dashboard', 'food']) {
        const source = viewText(name);
        assert.ok(/armPageMotion/.test(source), name + '.js 没有用 armPageMotion');
        assert.equal(/function armPageMotion\s*\(/.test(source), false, name + '.js 里还留着一份本地 armPageMotion（副本没有收口）');
        assert.ok(/from '\.\.\/js\/ui\.js'/.test(source), name + '.js 没有从 js/ui.js 引入辅助');
      }
    });

    await checkAsync('动效第二批：点击手感仍由 .hms-motion 作用域提供（:active 缩放 + 页面挂类）', async () => {
      assert.ok(/\.hms-motion \.btn:active\s*\{[^}]*var\(--motion-press\)/.test(cssText), 'styles.css 里没有 .hms-motion .btn:active 的按下缩放');
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          const node = new dom.FakeNode('div');
          assert.equal(uiMotion.armPageMotion(node), 1);
          assert.ok(classListOf(node).includes('hms-motion'), 'armPageMotion 没有挂 .hms-motion：点击手感与进度起点都不会生效');
        });
      } finally {
        frames.restore();
      }
    });

    await checkAsync('动效第二批：切页时旧页变淡出层、新页挂 .hms-page-enter（全 CSS，不 await 动画）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await withRouteHost('#/water', async (view) => {
          const frames = installFrames();
          try {
            await withReducedMotion(false, async () => {
              const app = await freshApp();
              await tick(120); // boot() 的首屏
              await app.refresh(); // 第一次切换（会留下一个淡出层）
              await tick(420); // 等它按兜底定时器被摘掉
              assert.equal(ghostCount(), 0, '前置：上一轮淡出层没有收尾');
              const first = view.childNodes[0];
              assert.ok(first, '切页后 #view 里没有页面容器');
              assert.ok(classListOf(first).includes('hms-page-enter'), '动效开启时新页没有挂 .hms-page-enter');
              await app.refresh();
              assert.equal(view.childNodes.length, 1, '切页后 #view 里留下了旧页：内容只属于当前页，实际 ' + view.childNodes.length + ' 个');
              assert.notEqual(view.childNodes[0], first, '切页后还是同一个页面容器');
              const ghosts = dom.body.childNodes.filter((n) => classListOf(n).includes('page-ghost'));
              assert.equal(ghosts.length, 1, '旧页没有被搬去做淡出层（ghost 数 ' + ghosts.length + '）');
              assert.equal(ghosts[0], first, '淡出层不是上一页那个节点');
              assert.equal(ghosts[0].getAttribute('aria-hidden'), 'true', '淡出层没有 aria-hidden：读屏会把旧页再念一遍');
              await tick(420);
              assert.equal(ghostCount(), 0, '淡出层没有被摘掉：body 上永久留了一个半透明的旧页');
            });
          } finally {
            frames.restore();
          }
        });
      });
    });

    await checkAsync('动效第二批降级：没有 rAF 时切页不挂过渡类、也不产生淡出层', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await withRouteHost('#/water', async (view) => {
          assert.equal(typeof globalThis.requestAnimationFrame, 'undefined', '前置：假 DOM 没有 rAF');
          const app = await freshApp();
          await tick(120);
          await app.refresh();
          const page = view.childNodes[0];
          assert.ok(page, '降级时没有渲染出页面');
          assert.equal(classListOf(page).includes('hms-page-enter'), false, '降级时仍挂了 .hms-page-enter（会跑一段永远不结束的动画）');
          assert.ok(classListOf(page).includes('fade-in'), '降级时基线里的 .fade-in 丢了');
          await app.refresh();
          assert.equal(view.childNodes.length, 1, '降级时 #view 里不只剩当前页');
          assert.equal(ghostCount(), 0, '降级时不该产生淡出层（body 上多了旧页节点）');
        });
      });
    });

    await checkAsync('动效第二批：切页后内容立即可读 —— 不等动画，150ms 内读到的就是终值', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const today = nutrition.localDateStr();
        const goals = await store.getGoals();
        const target = Number(goals.waterMl) || 2000;
        const summary = await store.daySummary(today);
        const water = Number(summary.water) || 0;
        const expectedPct = Math.min(100, Math.round((water / target) * 100)) + '%';
        await withRouteHost('#/water', async (view) => {
          const frames = installFrames();
          try {
            await withReducedMotion(false, async () => {
              const app = await freshApp();
              await tick(120);
              await app.refresh(); // 预热：首屏与动态 import 都已完成
              const started = Date.now();
              const pending = app.refresh();
              await Promise.race([pending, tick(150)]);
              const cost = Date.now() - started;
              const page = view.childNodes[0];
              assert.ok(page, '切页后 #view 里没有页面容器');
              const text = nodeText(page);
              assert.ok(text.includes('今日饮水'), '切页 ' + cost + 'ms 后仍读不到内容：渲染被绑在动画结束上（异步过渡）：' + text.slice(0, 120));
              assert.ok(text.includes(String(water)), '切页后读到的不是终值：' + text.slice(0, 160));
              assert.ok(text.includes(expectedPct), '切页后百分比不是终值（期望 ' + expectedPct + '）：' + text.slice(0, 160));
              await pending;
              assert.ok(nodeText(view.childNodes[0]).includes(String(water)), '渲染完成后水量不再是终值');
            });
          } finally {
            frames.restore();
          }
        });
      });
    });

    await checkAsync('动效第二批：切换后 #view 里只有当前页内容（旧页不掺进来）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await withRouteHost('#/water', async (view, win) => {
          const frames = installFrames();
          try {
            await withReducedMotion(false, async () => {
              const app = await freshApp();
              await tick(120);
              await app.refresh();
              assert.ok(nodeText(view).includes('今日饮水'), '前置：先渲染的是饮水页');
              win.location.hash = '#/weight';
              await app.refresh();
              const text = nodeText(view);
              assert.ok(text.includes('每天同一时间称重'), '切到体重页后 #view 里读不到体重页内容：' + text.slice(0, 120));
              assert.equal(text.includes('今日饮水'), false, '#view 里还掺着上一页（饮水页）的内容');
            });
          } finally {
            frames.restore();
          }
        });
      });
    });

    await checkAsync('动效第二批：体重页接入（卡片错峰 + 进度起点 + 当前体重终值）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const weights = await store.recentWeights(60);
        const stats = nutrition.weightStats(weights);
        const settings = await store.getSettings();
        const unit = settings && settings.weightUnit === 'jin' ? 'jin' : 'kg';
        const latestText = stats.latest == null ? null : nutrition.kgToUnit(stats.latest, unit).toFixed(1);
        const frames = installFrames();
        try {
          await withReducedMotion(false, async () => {
            const root = await renderView('weight');
            assert.ok(classListOf(root).includes('hms-motion'), '体重页没有打开动效作用域');
            assert.ok(classListOf(root).includes('hms-grow-pending'), '体重页没有进度起点（目标进度条不会生长）');
            const entered = byClass(root, 'hms-enter');
            assert.ok(entered.length >= 4, '体重页卡片没有错峰入场，实测 ' + entered.length + ' 张');
            assert.deepEqual(entered.map(delayOf), entered.map((_, i) => i * 40), '入场延迟不是逐项递增：' + entered.map(delayOf).join(','));
            const text = nodeText(root);
            assert.ok(text.includes('记录') && text.includes('历史记录'), '前置：体重页没渲染出来');
            if (latestText) {
              assert.ok(text.includes(latestText), '体重页读到的不是终值 ' + latestText + '：' + text.slice(0, 160));
              const counted = byClass(root, 'hms-count');
              assert.ok(counted.some((n) => n.textOf() === latestText), '当前体重没有走数字滚动（或终值没同步落地）');
            }
          });
        } finally {
          frames.restore();
        }
      });
    });

    await checkAsync('动效第二批：体重页历史 >50 行时只把卡片交给错峰（行不参与，阈值不被行数带崩）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const rows = [];
        for (let i = 1; i <= 60; i += 1) {
          rows.push({
            id: 9100 + i,
            date: nutrition.daysAgo(i),
            weightKg: 60 + (i % 40) * 0.1,
            createdAt: Date.now() - i * 1000,
          });
        }
        const raw = await injectRaw('weights', rows[0]);
        for (const row of rows.slice(1)) raw.data.set(row.id, structuredClone(row));
        try {
          const frames = installFrames();
          try {
            await withReducedMotion(false, async () => {
              const root = await renderView('weight');
              const listRows = byClass(root, 'list__item');
              assert.ok(listRows.length > 50, '前置：历史行数应 >50，实测 ' + listRows.length);
              const entered = byClass(root, 'hms-enter');
              assert.equal(entered.length, byClass(root, 'card').length, '错峰入场的对象必须正好是本页卡片（>50 的行被塞进去会整批关掉），实际 ' + entered.length + ' 个');
              assert.ok(entered.length >= 4 && entered.length <= 50, '卡片错峰没有生效或数量不合理：' + entered.length);
            });
          } finally {
            frames.restore();
          }
        } finally {
          for (const row of rows) raw.data.delete(row.id);
        }
      });
    });

    await checkAsync('动效第二批：运动页接入（卡片错峰 + 今日合计终值）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const today = nutrition.localDateStr();
        const summary = await store.daySummary(today);
        const burned = Math.round(Number(summary.burned) || 0);
        const frames = installFrames();
        try {
          await withReducedMotion(false, async () => {
            const root = await renderView('exercise');
            assert.ok(classListOf(root).includes('hms-motion'), '运动页没有打开动效作用域');
            const entered = byClass(root, 'hms-enter');
            assert.equal(entered.length, 3, '运动页三张卡片没有全部错峰入场，实测 ' + entered.length + ' 张');
            const text = nodeText(root);
            assert.ok(text.includes(String(burned)), '运动页读到的今日合计不是终值 ' + burned + '：' + text.slice(0, 160));
            const counted = byClass(root, 'hms-count');
            assert.ok(counted.some((n) => n.textOf() === String(burned)), '今日合计没有走数字滚动（或终值没同步落地）');
          });
        } finally {
          frames.restore();
        }
      });
    });

    await checkAsync('动效第二批：饮水页接入（卡片错峰 + 进度环起点 + 百分比终值）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const today = nutrition.localDateStr();
        const goals = await store.getGoals();
        const target = Number(goals.waterMl) || 2000;
        const summary = await store.daySummary(today);
        const water = Number(summary.water) || 0;
        const frames = installFrames();
        try {
          await withReducedMotion(false, async () => {
            const root = await renderView('water');
            assert.ok(classListOf(root).includes('hms-motion'), '饮水页没有打开动效作用域');
            assert.ok(classListOf(root).includes('hms-grow-pending'), '饮水页没有进度起点（进度环不会生长）');
            const entered = byClass(root, 'hms-enter');
            assert.equal(entered.length, 2, '饮水页两张卡片没有全部错峰入场，实测 ' + entered.length + ' 张');
            const circle = root.walk().find((n) => String(n.getAttribute('class') || '').split(/\s+/).includes('ring__value'));
            if (circle) {
              const expected = 2 * Math.PI * 52 * Math.min(1, Math.max(0, water / target));
              const dash = String(circle.getAttribute('stroke-dasharray') || '').split(' ')[0];
              assert.ok(Math.abs(Number(dash) - expected) < 0.01, '进度环的弧长不是同步终值：' + dash + ' vs ' + expected);
            }
            const pct = Math.min(100, Math.round((water / target) * 100)) + '%';
            assert.ok(nodeText(root).includes(pct), '饮水页百分比不是终值 ' + pct + '：' + nodeText(root).slice(0, 160));
          });
        } finally {
          frames.restore();
        }
      });
    });

    // ---- 3.11 视觉体系（OtterLife 参考）：设计令牌 / 卡片网格 / 胶囊 Tab / 进度条回归 ----
    // 这一节**只新增**断言：既有断言一条都没有改。它盯两件事 ——
    //   ① 新视觉层真的挂上了（令牌、网格类、胶囊 Tab、设置页分组行）；
    //   ② 新样式没有把既有结构改坏（card / card__head / bar / ring / 动效契约一个不少）。

    // 本节自带读取器：上面的 cssText / classListOf 都在更内层的作用域里，这里不依赖它们。
    const fsForVisual = await import('node:fs');
    const visualCss = fsForVisual.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    const appSource = fsForVisual.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
    const clsOf = (node) => String(node && node.className ? node.className : '').split(/\s+/).filter(Boolean);
    const cssBlock = (selector) => {
      const re = new RegExp('(?:^|\\n)' + selector.split('.').join('\\.') + '\\s*\\{([^}]*)\\}');
      const m = re.exec(visualCss);
      return m ? m[1].replace(/\/\*[\s\S]*?\*\//g, '') : null;
    };
    const tokenOf = (name) => {
      const m = new RegExp('--' + name + ':\\s*([^;]+);').exec(visualCss);
      return m ? m[1].trim().toLowerCase() : null;
    };

    await checkAsync('视觉体系：OtterLife 设计令牌齐全（主色紫 / 渐变底 / 绿 / 橙 / 28px 圆角）', async () => {
      const expected = [
        ['brand', '#7b6cf6'],
        ['brand-2', '#6857e8'],
        ['brand-soft', '#ede9fe'],
        ['bg-top', '#f6f5fc'],
        ['bg-bottom', '#efeff7'],
        ['ok', '#22c55e'],
        ['warn', '#f59e0b'],
        ['line', '#f0eef8'],
        ['ring-track', '#f1effa'],
        ['surface-2', '#f3f2fa'],
        ['text', '#1f2430'],
        ['radius', '28px'],
      ];
      for (const [name, value] of expected) {
        assert.equal(tokenOf(name), value, '设计令牌 --' + name + ' 不是参考稿的值（实际 ' + tokenOf(name) + '，期望 ' + value + '）');
      }
    });

    await checkAsync('视觉体系：设计令牌真的被引用（改回旧色而没人用等于没改）', async () => {
      for (const ref of ['var(--brand)', 'var(--brand-2)', 'var(--brand-ink)', 'var(--brand-soft)', 'var(--bg-top)', 'var(--bg-bottom)', 'var(--line)', 'var(--ring-track)', 'var(--surface-2)', 'var(--radius)']) {
        assert.ok(visualCss.includes(ref), '设计令牌 ' + ref + ' 在样式表里一次都没有被引用');
      }
      assert.ok(/linear-gradient\(\s*180deg[^)]*var\(--bg-top\)[^)]*var\(--bg-bottom\)/.test(visualCss), '页面底色不是 --bg-top → --bg-bottom 的 180deg 渐变');
      const cardBody = cssBlock('.card');
      assert.ok(cardBody, 'styles.css 里找不到 .card 规则');
      assert.ok(/border-radius:\s*var\(--radius\)/.test(cardBody), '.card 的圆角没有引用 --radius：' + cardBody.trim().slice(0, 120));
      assert.equal(/box-shadow:\s*var\(--shadow\)/.test(cardBody), false, '卡片又用上了 --shadow 投影（设计要求几乎无阴影、靠底色对比）');
    });

    await checkAsync('视觉体系：次要文字令牌 --text-dim 存在（按 ≥4.5:1 取深灰，不退回浅灰）', async () => {
      assert.ok(/--text-dim:\s*#[0-9A-Fa-f]{6};/.test(visualCss), 'styles.css 里没有 --text-dim 这个次要文字令牌');
      const dim = tokenOf('text-dim');
      assert.ok(/^#[0-9a-f]{6}$/.test(dim || ''), '--text-dim 不是 6 位十六进制色：' + dim);
      assert.equal(/--text-2:\s*var\(--text-dim\)/.test(visualCss), true, '--text-2 没有指向 --text-dim（两套灰会各自漂移）');
      // 说明：本套件没有 CSS 引擎，算不了真实对比度，只能钉住取值不退回低对比度的浅灰。
      assert.notEqual(dim, '#9ca3af', '--text-dim 退回了 #9CA3AF（白卡上只有 2.5:1，低于 4.5:1 的门槛）');
    });

    await checkAsync('视觉体系：今日页根节点挂上双列网格，3 张整行主卡 + 3 个只读摘要小卡', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const root = await renderView('dashboard');
        assert.ok(clsOf(root).includes('dash-grid'), '今日页根节点没有挂 .dash-grid：双列网格不会生效');
        const cards = byClass(root, 'card');
        assert.equal(cards.length, 3, '今日页 .card 数量变了：' + cards.length);
        assert.equal(byClass(root, 'card--span2').length, 4, '整行铺满的元素应为 4（3 张主卡 + 1 条摘要条）');
        assert.equal(byClass(root, 'dash-mini-card').length, 3, '摘要条内小卡数不是 3（体重 / 饮水 / 运动）');
        assert.equal(cards.filter((c) => clsOf(c).includes('dash-grid')).length, 0, '网格类挂错了节点：它只能挂在页面根节点上');
      });
    });

    await checkAsync('视觉体系回归：今日页卡片结构未变（主卡是页面直接子节点、card__head 是卡的直接子节点）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const root = await renderView('dashboard');
        const directCards = (root.childNodes || []).filter((n) => n && clsOf(n).includes('card'));
        assert.equal(directCards.length, 3, '主卡片不再是页面根节点的直接子节点：' + directCards.length);
        for (const card of directCards) {
          const head = (card.childNodes || []).find((n) => n && clsOf(n).includes('card__head'));
          assert.ok(head, '有卡片丢了直接子节点 .card__head：' + card.textOf().slice(0, 60));
          const title = (head.childNodes || []).find((n) => n && clsOf(n).includes('card__title'));
          assert.ok(title, '.card__head 里没有直接子节点 .card__title：' + head.textOf().slice(0, 60));
        }
      });
    });

    await checkAsync('视觉体系回归：进度条 .bar / .bar__fill 结构与尺寸仍是旧的（8px 轨道、999px 圆角）', async () => {
      const barBody = cssBlock('.bar');
      assert.ok(barBody, 'styles.css 里没有 .bar 规则');
      assert.ok(/height:\s*8px/.test(barBody), '.bar 轨道高度不是 8px：' + barBody.trim().slice(0, 120));
      assert.ok(/border-radius:\s*999px/.test(barBody), '.bar 轨道不是 999px 圆角：' + barBody.trim().slice(0, 120));
      assert.ok(/background:\s*var\(--ring-track\)/.test(barBody), '.bar 轨道没有用 --ring-track 底色');
      assert.ok(cssBlock('.bar__fill'), 'styles.css 里没有 .bar__fill 规则');
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const root = await renderView('dashboard');
        const bars = byClass(root, 'bar');
        // 碳水 / 蛋白质 / 脂肪三行永远有进度条；钠与纤维只在数据齐备时才画（缺数据不是 0）。
        assert.ok(bars.length >= 3, '今日页进度条太少（宏量三行都没了？）：' + bars.length);
        for (const barNode of bars) {
          const fills = byClass(barNode, 'bar__fill');
          assert.equal(fills.length, 1, '.bar 下必须有且只有一个 .bar__fill');
          assert.ok(String(fills[0].style.width || '').endsWith('%'), '.bar__fill 的宽度不再是百分比终值');
        }
      });
    });

    await checkAsync('视觉体系回归：进度环 .ring 的内部结构未变（svg / track / value / center 一个不少）', async () => {
      const trackBody = cssBlock('.ring__track');
      assert.ok(trackBody, 'styles.css 里没有 .ring__track 规则');
      assert.ok(/stroke:\s*var\(--ring-track\)/.test(trackBody), '.ring__track 的底色没有用 --ring-track');
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const root = await renderView('dashboard');
        const rings = byClass(root, 'ring');
        assert.equal(rings.length, 1, '今日页应有且只有一个进度环：' + rings.length);
        const ringNode = rings[0];
        assert.equal(byAttrClass(ringNode, 'ring__svg').length, 1, '.ring 里没有 .ring__svg');
        assert.equal(byAttrClass(ringNode, 'ring__track').length, 1, '.ring 里没有 .ring__track');
        const ringNum = byClass(ringNode, 'ring__num');
        assert.equal(ringNum.length, 1, '.ring__center 里没有 .ring__num');
        // ring() 只在百分比 > 0 时画弧（0 值不留一个孤立圆头），所以这里跟着读数走。
        const hasArc = Number(ringNum[0].textOf()) > 0;
        assert.equal(byAttrClass(ringNode, 'ring__value').length, hasArc ? 1 : 0, '弧线存在性与环中心读数不一致（' + ringNum[0].textOf() + '）');
        assert.equal(byClass(ringNode, 'ring__center').length, 1, '.ring 里没有 .ring__center');
      });
    });

    await checkAsync('视觉体系：底部 Tab 栏是白色胶囊，选中项主色实心（类名沿用既有 .tabbar / .tab / .tab--active）', async () => {
      const innerBody = cssBlock('.tabbar__inner');
      assert.ok(innerBody, 'styles.css 里没有 .tabbar__inner 规则');
      assert.ok(/border-radius:\s*999px/.test(innerBody), '.tabbar__inner 不是胶囊（缺 999px 圆角）');
      assert.ok(/grid-auto-flow:\s*column/.test(innerBody), '.tabbar__inner 没有按项数自适应列（grid-auto-flow: column）');
      assert.ok(/background:\s*var\(--surface\)/.test(innerBody), '.tabbar__inner 不是白底胶囊');
      const tabBody = cssBlock('.tab');
      assert.ok(tabBody, 'styles.css 里没有 .tab 规则');
      assert.ok(/font-size:\s*12px/.test(tabBody), '.tab 不是 12px 文字');
      const activeBody = cssBlock('.tab--active');
      assert.ok(activeBody, 'styles.css 里没有 .tab--active 规则');
      assert.ok(/background:\s*var\(--brand-2\)/.test(activeBody), '选中态不是主色实心（缺 background: var(--brand-2)）');
      assert.ok(/color:\s*var\(--on-brand\)/.test(activeBody), '选中态文字不是 --on-brand');
      assert.ok(/font-weight:\s*700/.test(activeBody), '选中态文字没有加粗');
    });

    // ---- 3.12 底部胶囊栏横向溢出回归（「390 宽度下第 5 个入口不见了」那次事故）----
    // 只新增断言，既有断言一条都没改。这一节钉住不变量：胶囊宽度只由可用宽度（视口 - 安全区留白）决定。
    //   ① 胶囊容器收口（min-width: 0 + overflow: hidden），内容再多也撑不宽；
    //   ② 单个 Tab 放开 auto 最小尺寸，不会反向把轨道顶宽；
    //   ③ 标签单行省略，长文案不会横向撞出胶囊；
    //   ④ 横向留白与宽度上限都在小屏可接受区间内。
    const pxNumbers = (body) => (String(body).match(/(\d+(?:\.\d+)?)px/g) || []).map((v) => parseFloat(v));

    await checkAsync('视觉体系回归：底部胶囊收口（.tabbar__inner 有 min-width: 0 且 overflow: hidden）', async () => {
      const innerBody = cssBlock('.tabbar__inner');
      assert.ok(innerBody, 'styles.css 里没有 .tabbar__inner 规则');
      assert.ok(/min-width:\s*0(px)?\s*;/.test(innerBody), '.tabbar__inner 没有 min-width: 0：内容会反向把胶囊撑宽');
      assert.ok(/overflow:\s*hidden\s*;/.test(innerBody), '.tabbar__inner 没有 overflow: hidden：溢出的入口会画到胶囊外');
      assert.equal(/overflow:\s*visible\s*;/.test(innerBody), false, '.tabbar__inner 又改回 overflow: visible 了');
    });

    await checkAsync('视觉体系回归：单个 Tab 不会撑宽轨道（.tab 有 min-width: 0，没退回 auto）', async () => {
      const tabBody = cssBlock('.tab');
      assert.ok(tabBody, 'styles.css 里没有 .tab 规则');
      assert.ok(/min-width:\s*0(px)?\s*;/.test(tabBody), '.tab 没有 min-width: 0：grid 项的 auto 最小宽度会把胶囊顶出去');
      assert.equal(/min-width:\s*auto\s*;/.test(tabBody), false, '.tab 的 min-width 又退回 auto 了');
    });

    await checkAsync('视觉体系回归：Tab 标签单行省略（.tab span 有 max-width: 100% / overflow: hidden / ellipsis / nowrap）', async () => {
      const spanBody = cssBlock('.tab span');
      assert.ok(spanBody, 'styles.css 里没有 .tab span 规则');
      assert.ok(/max-width:\s*100%\s*;/.test(spanBody), '.tab span 没有 max-width: 100%：长标签会横向溢出');
      assert.ok(/overflow:\s*hidden\s*;/.test(spanBody), '.tab span 没有 overflow: hidden');
      assert.ok(/text-overflow:\s*ellipsis\s*;/.test(spanBody), '.tab span 没有 text-overflow: ellipsis');
      assert.ok(/white-space:\s*nowrap\s*;/.test(spanBody), '.tab span 没有 white-space: nowrap');
    });

    await checkAsync('视觉体系回归：底部栏横向留白 ≤ 20px 且跟 safe-area 走（不挤占 5 个入口的宽度）', async () => {
      const barBody = cssBlock('.tabbar');
      assert.ok(barBody, 'styles.css 里没有 .tabbar 规则');
      const pad = /padding:\s*([^;]+);/.exec(barBody);
      assert.ok(pad, '.tabbar 没有 padding（横向留白无从判定）');
      assert.ok(/env\(safe-area-inset-left\)/.test(pad[1]) && /env\(safe-area-inset-right\)/.test(pad[1]), '.tabbar 的左右留白没有跟 safe-area 走');
      for (const n of pxNumbers(pad[1])) {
        assert.ok(n <= 20, '.tabbar 留白里出现 ' + n + 'px，超过 20px 上限：会挤掉 5 个入口的可用宽度');
      }
    });

    await checkAsync('视觉体系回归：胶囊宽度上限 ≤ 560px 且列宽用 minmax(0, 1fr)（5 项等分不撑宽）', async () => {
      const innerBody = cssBlock('.tabbar__inner');
      assert.ok(innerBody, 'styles.css 里没有 .tabbar__inner 规则');
      const maxW = /max-width:\s*(\d+(?:\.\d+)?)px/.exec(innerBody);
      assert.ok(maxW, '.tabbar__inner 没有 px 宽度上限');
      assert.ok(parseFloat(maxW[1]) <= 560, '.tabbar__inner 的 max-width 是 ' + maxW[1] + 'px，超过 560px 的小屏上限');
      assert.ok(/grid-auto-columns:\s*minmax\(\s*0(px)?\s*,\s*1fr\s*\)/.test(innerBody), '.tabbar__inner 的列宽不再是 minmax(0, 1fr)：内容会反向撑宽胶囊');
    });

    await checkAsync('视觉体系回归：app.js 的 Tab 契约没被动过（找 .tab、切 tab--active）', async () => {
      const appText = appSource;
      assert.ok(appText.includes("document.querySelectorAll('.tab')"), 'app.js 不再按 .tab 找节点：胶囊样式就挂不上');
      assert.ok(appText.includes("classList.toggle('tab--active'"), 'app.js 不再切换 .tab--active：选中态失效');
      assert.ok(appText.includes("'page fade-in hms-page-enter'"), 'app.js 的页面容器类名被改了（过渡与样式都依赖它）');
    });

    await checkAsync('视觉体系：设置页二级菜单 + 子页分组白卡（卡片仍叫 .card）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const menuRoot = await renderView('settings');
        assert.equal(byClass(menuRoot, 'settings-menu').length, 1, '设置一级页缺少 .settings-menu');
        assert.equal(byClass(menuRoot, 'settings-menu__item').length, 7, '设置一级页分项数不是 7');
        const visionRoot = await renderView('settings', { section: 'vision' });
        const dataRoot = await renderView('settings', { section: 'data' });
        const aboutRoot = await renderView('settings', { section: 'about' });
        assert.ok(byClass(visionRoot, 'set-group').length + byClass(dataRoot, 'set-group').length + byClass(aboutRoot, 'set-group').length >= 3, '设置子页缺少分组白卡（.set-group）');
        assert.ok(byClass(visionRoot, 'set-row').length >= 2, '识别子页缺少 .set-row');
        await tick(200);
      });
    });

    await checkAsync('视觉体系回归：动效契约一个字没改（变量 / 点击手感 / 进度生长 / 入场 / 弧长）', async () => {
      for (const name of ['--motion-dur-fast:', '--motion-dur:', '--motion-dur-slow:', '--motion-ease:', '--motion-enter-y:', '--motion-press:']) {
        assert.ok(visualCss.includes(name), '动效变量缺失：' + name);
      }
      assert.ok(/\.hms-motion \.btn:active\s*\{[^}]*var\(--motion-press\)/.test(visualCss), '点击手感（.hms-motion .btn:active）被改坏了');
      assert.ok(/\.hms-motion\.hms-grow-pending \.bar__fill\s*\{\s*transform:\s*scaleX\(0\)/.test(visualCss), '进度条的起点（scaleX(0)）被改坏了');
      assert.ok(/\.hms-motion \.hms-enter\s*\{\s*animation:\s*hms-enter/.test(visualCss), '卡片错峰入场（.hms-motion .hms-enter）被改坏了');
      assert.ok(/\.hms-motion \.hms-ring-arc\s*\{\s*animation:\s*hms-ring-grow/.test(visualCss), '环的弧长生长（.hms-ring-arc）被改坏了');
    });

    await checkAsync('视觉体系回归：prefers-reduced-motion 整批归零仍在文件末尾', async () => {
      const at = visualCss.lastIndexOf('@media (prefers-reduced-motion: reduce)');
      assert.ok(at > 0, 'styles.css 里没有 prefers-reduced-motion: reduce 区块');
      const reduced = visualCss.slice(at);
      assert.ok(reduced.includes('.hms-motion .hms-ring-arc'), '减弱动效清单里漏了环的终态');
      assert.ok(reduced.includes('.hms-fold--closed'), '减弱动效清单里漏了折叠终态');
      assert.ok(reduced.includes('.sheet-backdrop.hms-sheet-out'), '减弱动效清单里漏了弹层退场');
      assert.ok(at > visualCss.lastIndexOf('@keyframes hms-sheet-out'), '减弱动效区块被挪到了文件中间：后面的新规则会盖掉它');
    });


    await checkAsync('动效第二批：设置页接入（卡片错峰 + 页面作用域）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const frames = installFrames();
        try {
          await withReducedMotion(false, async () => {
            const root = await renderView('settings');
            assert.ok(classListOf(root).includes('hms-motion'), '设置页没有打开动效作用域（按钮就没有点击手感）');
            const entered = byClass(root, 'hms-enter');
            assert.equal(entered.length, 1, '设置一级菜单卡没有入场，实测 ' + entered.length + ' 张');
            const text = nodeText(root);
            assert.ok(text.includes('个人档案') && text.includes('关于'), '前置：设置页没渲染出来');
            assertNoLeak(text, 'settings(动效第二批)');
            const visionSub = await renderView('settings', { section: 'vision' });
            assert.ok(classListOf(visionSub).includes('hms-motion'), '设置子页没有打开动效作用域');
            assert.ok(byClass(visionSub, 'hms-enter').length >= 2, '设置识别子页卡片没有错峰入场');
          });
        } finally {
          frames.restore();
        }
      });
    });

    await checkAsync('动效第二批：账号页接入（卡片错峰 + 数据规模数字的终值）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const frames = installFrames();
        try {
          await withReducedMotion(false, async () => {
            const root = await renderView('account');
            assert.ok(classListOf(root).includes('hms-motion'), '账号页没有打开动效作用域');
            const entered = byClass(root, 'hms-enter');
            assert.ok(entered.length >= 3, '账号页卡片没有错峰入场，实测 ' + entered.length + ' 张');
            const text = nodeText(root);
            assert.ok(text.includes('当前账号') && text.includes('账号列表'), '前置：账号页没渲染出来');
            const counted = byClass(root, 'hms-count');
            assert.ok(counted.every((n) => n.textOf() !== '—'), '未知条数也被当成可滚动数字了');
            assertNoLeak(text, 'account(动效第二批)');
          });
        } finally {
          frames.restore();
        }
      });
    });


/* ------------------------------------------------------------------
     * 动效第三批：进度环弧长生长 · 弹层开合 · 折叠缓动 · 低端机降级
     * 实现先于测试落地，本轮只补断言。每一条都用变异自检验证过「改成坏实现就会红」
     * （自检记录见提交说明：环终态不复位 offset / deviceMemory 缺失也判低端）。
     * ------------------------------------------------------------------ */

    /** 环的值圆弧：SVG 的 class 走 setAttribute（ui.js 的 svg() 只写属性），只能读 getAttribute。 */
    const ringCircleOf = (node) => (node ? node.walk().find((n) => String(n.getAttribute('class') || '').split(/\s+/).includes('ring__value')) || null : null);
    /** SVG 的 style 也是属性串（不是对象）：svg() 对每个 attrs 都 setAttribute。 */
    const styleAttrOf = (node) => String((node && node.getAttribute('style')) || '');
    /** 动画起点：ring() 把「让弧完全不可见」的 offset 写进 --hms-ring-from，交给 keyframes 的 from 去读。 */
    const ringFromOf = (circle) => {
      const m = /--hms-ring-from:\s*(-?[\d.]+)px/.exec(styleAttrOf(circle));
      return m ? Number(m[1]) : null;
    };
    /** 元素「自身」的 stroke-dashoffset：属性或内联样式里出现过才算；都没有 = 默认 0 = 终态。 */
    const ringOffsetOf = (circle) => {
      const attr = circle.getAttribute('stroke-dashoffset');
      if (attr != null) return Number(attr);
      const inline = /stroke-dashoffset:\s*(-?[\d.]+)/.exec(styleAttrOf(circle));
      return inline ? Number(inline[1]) : 0;
    };
    const attachedToBody = (node) => dom.body.childNodes.includes(node);
    /** 环的最终读数：弧长、中心数字、是否进了弧长生长、起点值。 */
    const ringReadingOf = (root) => {
      const circle = ringCircleOf(root);
      const num = root.walk().find((n) => String(n.className).split(/\s+/).includes('ring__num'));
      return {
        has: Boolean(circle),
        dash: circle ? String(circle.getAttribute('stroke-dasharray') || '') : '',
        num: num ? num.textOf() : '',
        arc: circle ? String(circle.getAttribute('class')).split(/\s+/).includes('hms-ring-arc') : false,
        from: circle ? ringFromOf(circle) : null,
      };
    };

    // 【1】弧长的既有契约（stroke-dasharray = 终值）在动效态下必须同样成立 —— 与既有的
    // 「动效红线：进度环的圆弧长度同步写入」是同一条契约的第二道保护：那一条只比了降级态，这里把动效态也钉住。
    await checkAsync('动效第三批【1】：stroke-dasharray 在动效态仍是终值（弧长 + 整圈空隙），与降级态逐字相同', async () => {
      const r = 52;
      const circumference = 2 * Math.PI * r;
      const expected = circumference * 0.4;
      const dashOf = (node) => {
        const circle = ringCircleOf(node);
        return circle ? String(circle.getAttribute('stroke-dasharray') || '') : '';
      };
      const plain = dashOf(uiMotion.ring({ value: 400, max: 1000 }));
      const frames = installFrames();
      try {
        await withReducedMotion(false, () => {
          const dash = dashOf(uiMotion.ring({ value: 400, max: 1000 }));
          assert.equal(dash, plain, '动效开启后 stroke-dasharray 变了：' + dash + ' vs ' + plain + '（弧长被拿去当动画量了）');
          const parts = dash.split(' ').map(Number);
          assert.ok(Math.abs(parts[0] - expected) < 0.01, '弧长不是终值 ' + expected.toFixed(2) + '：' + dash);
          assert.ok(Math.abs(parts[1] - circumference) < 0.01, '空隙不是一整圈周长 ' + circumference.toFixed(2) + '：' + dash);
        });
      } finally {
        frames.restore();
      }
    });

    // 【2】弧长生长的两条红线：起点让弧（连圆头）完全不可见；元素自身的 offset 恒为 0（终态）。
    await checkAsync('动效第三批【2】：动效态起点把整段弧推到不可见，元素自身 stroke-dashoffset 仍是 0（动画不跑就是终态）', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, () => {
          const node = uiMotion.ring({ value: 500, max: 1000 });
          const circle = ringCircleOf(node);
          assert.ok(circle, '动效态没有画出值圆弧');
          assert.ok(String(circle.getAttribute('class')).split(/\s+/).includes('hms-ring-arc'), '动效态没有挂 .hms-ring-arc（弧长动画根本没接上）');
          const dash = Number(String(circle.getAttribute('stroke-dasharray')).split(' ')[0]);
          const from = ringFromOf(circle);
          assert.ok(from != null, '动效态没有写 --hms-ring-from：keyframes 的起点无所可读');
          assert.ok(from > dash, '起点 offset ' + from + ' 没有越过弧长 ' + dash.toFixed(2) + '：第一帧就能看到一段弧');
          assert.ok(from >= dash + 12 - 0.01, '起点没有把两端圆头（各半个线宽，共 12）一起推出去：起点会留两个圆点');
          assert.equal(ringOffsetOf(circle), 0, '元素自身带着非 0 的 stroke-dashoffset：动画没跑成时环会永远不可见');
          const at = cssText.indexOf('@keyframes hms-ring-grow');
          assert.ok(at >= 0, 'styles.css 里没有 hms-ring-grow 关键帧');
          const keyframes = cssText.slice(at, cssText.indexOf('\n}', at) + 2);
          assert.ok(/from\s*\{[^}]*stroke-dashoffset:\s*var\(--hms-ring-from,\s*0\)/.test(keyframes), '关键帧起点不是读 --hms-ring-from（也没有 0 兜底）：' + keyframes);
          assert.ok(/to\s*\{[^}]*stroke-dashoffset:\s*0/.test(keyframes), '关键帧终点不是 0：动画跑完弧会停在不可见处');
        });
      } finally {
        frames.restore();
      }
    });

    // 【3】降级（无 rAF）：一条动效都不许碰环，且绝不能留下一个不可见的环。
    await checkAsync('动效第三批【3】降级：无 rAF 时环直接是终态（无 arc 类、无起点变量、offset=0）', async () => {
      assert.equal(typeof globalThis.requestAnimationFrame, 'undefined', '前置：本机假 DOM 没有 rAF，这一条必须在降级环境里跑');
      const circle = ringCircleOf(uiMotion.ring({ value: 300, max: 1200 }));
      assert.ok(circle, '降级时没有画出值圆弧');
      assert.equal(String(circle.getAttribute('class')).split(/\s+/).includes('hms-ring-arc'), false, '降级时仍挂了 .hms-ring-arc（会跑一段永远不结束的动画）');
      assert.equal(ringFromOf(circle), null, '降级时仍写了 --hms-ring-from');
      assert.equal(ringOffsetOf(circle), 0, '降级时 offset 不是 0：留下一个看不见的环（用户只看到空环）');
      const dash = Number(String(circle.getAttribute('stroke-dasharray')).split(' ')[0]);
      assert.ok(Math.abs(dash - 2 * Math.PI * 52 * 0.25) < 0.01, '降级时弧长不是终值：' + dash);
    });

    // 【4】视图可以按需关掉单个环（grow:false）；值为 0 时不画弧 —— 动效态下这两条同样成立。
    await checkAsync('动效第三批【4】：动效态下 grow:false 仍是静态终值，pct=0 仍不画弧', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, () => {
          const off = ringCircleOf(uiMotion.ring({ value: 800, max: 1000, grow: false }));
          assert.ok(off, 'grow:false 时没有画出值圆弧');
          assert.equal(String(off.getAttribute('class')).split(/\s+/).includes('hms-ring-arc'), false, 'grow:false 仍挂了弧长动画类');
          assert.equal(ringFromOf(off), null, 'grow:false 仍写了 --hms-ring-from');
          assert.equal(ringOffsetOf(off), 0, 'grow:false 时元素自身 offset 不是 0');
          assert.equal(ringCircleOf(uiMotion.ring({ value: 0, max: 1000 })), null, '值为 0 时画出了圆弧：圆头会留下一个孤立圆点');
          assert.ok(nodeText(uiMotion.ring({ value: 0, max: 1000 })).includes('0'), '值为 0 时中心数字丢了');
        });
      } finally {
        frames.restore();
      }
    });

    // 【5】两页实测：动效开着渲染时，环的弧长与中心数字必须与降级态逐字一致，且等于终值。
    await checkAsync('动效第三批【5】：饮水页 / 今日页的环 —— 弧长与中心数字在动效态与降级态逐字一致，且是终值', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const today = nutrition.localDateStr();
        const goals = await store.getGoals();
        const target = Number(goals.waterMl) || 2000;
        const before = await store.daySummary(today);
        const waterBefore = Number(before.water) || 0;
        const netBefore = Math.round(Number(before.intake.kcal) - Number(before.burned));
        let fillerId = null;
        try {
          await store.setWater(today, 800);
          // 今日页的环画的是「净热量」：净热量 <= 0 时 pct=0，环里没有弧 —— 那样「数值未变」就成了空话，先垫一餐。
          if (!(netBefore > 0)) {
            fillerId = await store.logMeal({
              date: today, slot: 'snack', source: 'manual',
              items: [{ name: '环终值测试餐', grams: 100, kcal: 600, carb: 1, protein: 1, fat: 1 }],
            });
          }
          assert.equal(typeof globalThis.requestAnimationFrame, 'undefined', '前置：先在降级环境里取一组基准读数');
          const plainWater = ringReadingOf(await renderView('water'));
          const plainDash = ringReadingOf(await renderView('dashboard'));
          const frames = installFrames();
          let motionWater;
          let motionDash;
          try {
            await withReducedMotion(false, async () => {
              motionWater = ringReadingOf(await renderView('water'));
              motionDash = ringReadingOf(await renderView('dashboard'));
            });
          } finally {
            frames.restore();
          }
          const expectedDash = 2 * Math.PI * 52 * Math.min(1, Math.max(0, 800 / target));
          assert.equal(motionWater.arc, true, '饮水页动效态没有进入弧长生长（.hms-ring-arc 缺失）');
          assert.equal(plainWater.arc, false, '降级态不该挂 .hms-ring-arc');
          assert.equal(motionWater.dash, plainWater.dash, '动效改变了饮水页环的 stroke-dasharray：' + motionWater.dash + ' vs ' + plainWater.dash);
          assert.ok(Math.abs(Number(plainWater.dash.split(' ')[0]) - expectedDash) < 0.01, '饮水页环弧长不是终值 ' + expectedDash.toFixed(2) + '：' + plainWater.dash);
          assert.equal(motionWater.num, plainWater.num, '动效改变了饮水页环的中心数字：' + motionWater.num + ' vs ' + plainWater.num);
          assert.equal(plainWater.num, '800', '饮水页环中心显示的不是当前水量 800：' + plainWater.num);
          assert.ok(motionDash.has, '前置：今日页消费环没有画出来（净热量 <= 0），本用例无从比较');
          assert.equal(motionDash.arc, true, '今日页动效态没有进入弧长生长');
          assert.equal(motionDash.dash, plainDash.dash, '动效改变了今日页环的 stroke-dasharray：' + motionDash.dash + ' vs ' + plainDash.dash);
          assert.equal(motionDash.num, plainDash.num, '动效改变了今日页环的中心数字：' + motionDash.num + ' vs ' + plainDash.num);
          assertNoLeak(motionDash.num, 'dashboard(环中心)');
        } finally {
          await store.setWater(today, waterBefore);
          if (fillerId != null) await store.deleteMeal(fillerId);
        }
      });
    });

    // 【6】弹层开：开启有过渡类；关闭时 Promise 先 settle，退场动画后跑（谁都不许等动画）。
    await checkAsync('动效第三批【6】：弹层开启挂 .hms-sheet-in；关闭时 Promise 先 settle、退场类后挂、animationend 才摘点', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, async () => {
          clearOverlays();
          let settled = false;
          let value;
          const pending = uiMotion.openSheet({
            title: '退场时序测试',
            content: uiMotion.el('div', { text: '内容' }),
            actions: [{ text: '完成', value: 'done', primary: true }],
          }).then((v) => { settled = true; value = v; });
          const backdrop = dom.body.childNodes.find((n) => classListOf(n).includes('sheet-backdrop'));
          assert.ok(backdrop, '弹层没有挂到 body 上');
          assert.ok(classListOf(backdrop).includes('hms-sheet-in'), '开启时没有过渡类 .hms-sheet-in：开合动画没接上');
          fireClick(findButton(backdrop, '完成'));
          assert.equal(settled, false, '前置：点击后同步读到 settled 应为 false（resolve 走微任务）');
          await pending;
          assert.equal(value, 'done', '弹层没有把点击值交给调用方');
          assert.equal(attachedToBody(backdrop), true, 'Promise 已经 resolve，节点却被同步摘掉了：退场动画没生效，或被塞进了 resolve 之前');
          assert.ok(classListOf(backdrop).includes('hms-sheet-out'), '关闭时没有挂退场类 .hms-sheet-out');
          assert.equal(backdrop.getAttribute('aria-hidden'), 'true', '退场中的弹层没有 aria-hidden：读屏还会再念一遍已经 resolve 的弹层');
          const handlers = backdrop.listeners.animationend || [];
          assert.equal(handlers.length, 1, '退场没有登记 animationend（实为 ' + handlers.length + ' 个）：只能等兜底定时器');
          for (const fn of handlers) fn({ type: 'animationend' });
          assert.equal(attachedToBody(backdrop), false, 'animationend 到达后节点没有被摘掉');
          clearOverlays();
        });
      } finally {
        frames.restore();
      }
    });

    // 【7】弹层降级：无 rAF = 第三批之前的行为，一毫秒都不多留、不留孤儿。
    await checkAsync('动效第三批【7】降级：无 rAF 时弹层关闭立刻摘节点（不留过渡类、body 上无孤儿）', async () => {
      assert.equal(typeof globalThis.requestAnimationFrame, 'undefined', '前置：假 DOM 没有 rAF，这一条必须在降级环境里跑');
      clearOverlays();
      const overflowBefore = dom.body.style.overflow;
      const pending = uiMotion.openSheet({ title: '降级弹层', content: uiMotion.el('div', { text: '内容' }), actions: [{ text: '关闭', value: 1 }] });
      const backdrop = dom.body.childNodes.find((n) => classListOf(n).includes('sheet-backdrop'));
      assert.ok(backdrop, '降级时弹层没有挂上');
      assert.equal(classListOf(backdrop).includes('hms-sheet-in'), false, '降级时仍挂了开启过渡类：' + classListOf(backdrop).join(' '));
      fireClick(findButton(backdrop, '关闭'));
      assert.equal(await pending, 1, '降级时弹层没有交出点击值');
      assert.equal(attachedToBody(backdrop), false, '降级时节点没有在同一个 tick 被摘掉（残留动画空壳）');
      assert.equal(classListOf(backdrop).includes('hms-sheet-out'), false, '降级时仍挂了退场类');
      assert.equal(overlays('sheet-backdrop').length, 0, 'body 上仍有 sheet-backdrop 孤儿节点');
      assert.equal(dom.body.style.overflow, overflowBefore, '降级时滚动锁没有复原');
    });

    // 【8】兜底定时器：动画事件永远不来（被打断 / 标签页被隐藏）时，节点仍然会被摘掉。
    await checkAsync('动效第三批【8】：退场动画事件不来时，兜底定时器仍然把节点摘掉（不留孤儿）', async () => {
      const frames = installFrames();
      const realSetTimeout = globalThis.setTimeout;
      const timers = [];
      try {
        await withReducedMotion(false, async () => {
          clearOverlays();
          let backdrop;
          let value;
          globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms: Number(ms) || 0 }); return timers.length; };
          try {
            const pending = uiMotion.openSheet({ title: '兜底定时器', content: null, actions: [{ text: '关', value: 'x' }] });
            backdrop = dom.body.childNodes.find((n) => classListOf(n).includes('sheet-backdrop'));
            fireClick(findButton(backdrop, '关'));
            value = await pending; // 只等微任务：被替换的 setTimeout 不参与 resolve
          } finally {
            globalThis.setTimeout = realSetTimeout;
          }
          assert.equal(value, 'x', '前置：弹层没有交出点击值');
          assert.equal(attachedToBody(backdrop), true, '前置：动画事件没来之前节点应还在做退场');
          const fallback = timers.filter((t) => t.ms > 0);
          assert.equal(fallback.length, 1, '退场没有登记兜底定时器（动画被打断时节点会永远留在 body 上）：' + JSON.stringify(timers.map((t) => t.ms)));
          assert.ok(fallback[0].ms <= 1000, '兜底定时器太长（' + fallback[0].ms + 'ms）：被打断的退场会让节点压在 body 上很久');
          fallback[0].fn(); // 只推进这一条，不跑真实时钟
          assert.equal(attachedToBody(backdrop), false, '兜底定时器到点后节点没有被摘掉');
          for (const fn of backdrop.listeners.animationend || []) fn({ type: 'animationend' }); // 迟到的动画事件：不能再动一次
          assert.equal(attachedToBody(backdrop), false, '迟到的 animationend 把已摘的节点又处理了一遍');
          clearOverlays();
        });
      } finally {
        globalThis.setTimeout = realSetTimeout;
        frames.restore();
      }
    });

    // 【9】折叠：内容「展开即可读」，缓动只决定露出多少；收起必须同步不可读。
    await checkAsync('动效第三批【9】：折叠展开后同一 tick 即可读，起点 0fr 由下一帧摘掉；收起后不可读', async () => {
      const frames = installFrames();
      try {
        await withReducedMotion(false, () => {
          const slot = new dom.FakeNode('div');
          const fold = uiMotion.revealFold(slot, uiMotion.el('div', { text: '午餐 · 552 kcal' }));
          assert.ok(nodeText(slot).includes('午餐 · 552 kcal'), '展开后同一 tick 读不到内容：可读性被绑在动画上了');
          assert.ok(classListOf(fold.node).includes('hms-fold--anim'), '动效态没有过渡类（grid-template-rows 补间不会发生）');
          assert.ok(classListOf(fold.node).includes('hms-fold--closed'), '起点不是 0fr：内容会先整段闪出来再补间');
          const inner = byClass(fold.node, 'hms-fold__inner')[0];
          assert.ok(inner, '内容没有包进 .hms-fold__inner：缺 overflow:hidden，收起时会溢出到卡片外');
          assert.equal(inner.childNodes.length, 1, '折叠内层没有正好包住一段内容');
          assert.equal(frames.queue.length, 1, '没有排「摘掉 0fr 起点」的帧回调');
          frames.queue.shift()(16);
          assert.equal(classListOf(fold.node).includes('hms-fold--closed'), false, '帧回调没有摘掉 0fr 起点（内容永远是收起的）');
          assert.ok(nodeText(slot).includes('午餐 · 552 kcal'), '帧回调之后内容丢了');
          fold.close();
          assert.equal(nodeText(slot).includes('午餐 · 552 kcal'), false, '收起后内容仍可读：退场空壳留在了无障碍树里');
          assert.equal(slot.childNodes.length, 0, '收起后节点没摘干净：剩 ' + slot.childNodes.length + ' 个');
        });
      } finally {
        frames.restore();
      }
    });

    // 【10】折叠降级：瞬时开合，一个缓动类都不挂。
    await checkAsync('动效第三批【10】降级：折叠瞬时开合（不挂缓动类、不排帧、内容照样立即可读）', async () => {
      assert.equal(typeof globalThis.requestAnimationFrame, 'undefined', '前置：假 DOM 没有 rAF');
      const slot = new dom.FakeNode('div');
      const fold = uiMotion.revealFold(slot, uiMotion.el('div', { text: '早餐 · 72 kcal' }));
      assert.deepEqual(classListOf(fold.node), ['hms-fold'], '降级时仍挂了缓动类：' + classListOf(fold.node).join(' '));
      assert.ok(nodeText(slot).includes('早餐 · 72 kcal'), '降级时内容不可读');
      fold.close();
      assert.equal(slot.childNodes.length, 0, '降级时收起没有瞬时摘除');
      assert.equal(nodeText(slot).includes('早餐 · 72 kcal'), false, '降级时收起后内容仍可读');
    });

    // 【11】折叠接线（页面级）：用户要求把「今日餐次」从今日页移除，所以本用例从「展开/收起时序」
    // 翻成「今日页在动效态下确实没有这个折叠块，同一批餐次在饮食页照常可读」。
    // 折叠本身的时序契约仍由上面那条页面无关的折叠用例（hms-fold 槽位）逐条钉住。
    await checkAsync('动效第三批【11】：今日页在动效态下不再有餐次折叠块；同一批餐次在饮食页仍可读（动效不拖时序）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const today = nutrition.localDateStr();
        const mealId = await store.logMeal({
          date: today, slot: 'lunch', source: 'manual',
          items: [{ name: '米饭', grams: 200, kcal: 232, carb: 51.8, protein: 5.2, fat: 0.6 }],
        });
        const frames = installFrames();
        try {
          await withReducedMotion(false, async () => {
            const root = await renderView('dashboard');
            assert.ok(classListOf(root).includes('hms-motion'), '前置：动效作用域没有打开');
            assert.equal(byClass(root, 'meal-fold').length, 0, '动效态下今日页又出现了餐次折叠开关');
            assert.equal(byClass(root, 'meal-fold__list').length, 0, '动效态下今日页又出现了逐餐列表');
            const foodRoot = await renderView('food');
            assert.ok(nodeText(foodRoot).includes('米饭'), '餐次条目在饮食页读不到（数据被结构变更连坐了）：' + nodeText(foodRoot).slice(0, 160));
          });
        } finally {
          frames.restore();
          await store.deleteMeal(mealId);
        }
      });
    });

    // 【12】低端机降级：只有「系统明确报出 <= 2GB」才关动效；缺失 / 非数字 / 没有 navigator 都不许误降级。
    await checkAsync('动效第三批【12】：deviceMemory 2/0.5 判低端，8/4 照常动，缺失与非数字不误降级（并传导到环）', async () => {
      const frames = installFrames();
      const navigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      const setNavigator = (value) => {
        if (value === undefined) { delete globalThis.navigator; return; }
        Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true, enumerable: true });
      };
      try {
        await withReducedMotion(false, async () => {
          setNavigator({ deviceMemory: 2 });
          assert.equal(uiMotion.motionAllowed(), false, 'deviceMemory=2 没有判定为低端机');
          setNavigator({ deviceMemory: 0.5 });
          assert.equal(uiMotion.motionAllowed(), false, 'deviceMemory=0.5 没有判定为低端机');
          setNavigator({ deviceMemory: 8 });
          assert.equal(uiMotion.motionAllowed(), true, 'deviceMemory=8 被误判成低端机（主力机动效被永久关掉）');
          setNavigator({ deviceMemory: 4 });
          assert.equal(uiMotion.motionAllowed(), true, 'deviceMemory=4 被误判成低端机');
          setNavigator({});
          assert.equal(uiMotion.motionAllowed(), true, 'deviceMemory 字段缺失被误降级（Safari / Firefox 至今没有这个 API：这会把好设备一律关掉动效）');
          setNavigator({ deviceMemory: 'abc' });
          assert.equal(uiMotion.motionAllowed(), true, 'deviceMemory 非数字被误降级');
          setNavigator(undefined);
          assert.equal(uiMotion.motionAllowed(), true, '环境里根本没有 navigator 时被误降级');
          // 判据必须真的传导到环上，而不是只影响总闸
          setNavigator({ deviceMemory: 2 });
          const lowEnd = ringCircleOf(uiMotion.ring({ value: 500, max: 1000 }));
          assert.equal(String(lowEnd.getAttribute('class')).split(/\s+/).includes('hms-ring-arc'), false, '低端机上的环仍挂了弧长动画');
          assert.equal(ringFromOf(lowEnd), null, '低端机上仍写了 --hms-ring-from');
          setNavigator({ deviceMemory: 8 });
          const good = ringCircleOf(uiMotion.ring({ value: 500, max: 1000 }));
          assert.equal(String(good.getAttribute('class')).split(/\s+/).includes('hms-ring-arc'), true, '正常设备上的环没有弧长动画：降级判据把好设备一起打掉了');
        });
      } finally {
        if (navigatorDesc) Object.defineProperty(globalThis, 'navigator', navigatorDesc);
        else delete globalThis.navigator;
        frames.restore();
      }
    });

    // 【13】源码保护：ring() 的 stroke-dasharray 赋值处必须仍是终值，防止将来有人为了动画把它改成动态量。
    await checkAsync('动效第三批【13】源码保护：ring() 的 stroke-dasharray 赋值仍是「终值弧长 + 整圈空隙」', async () => {
      const assignments = [...uiText.matchAll(/'stroke-dasharray':\s*([^,\n]+)/g)].map((m) => m[1].trim());
      assert.ok(assignments.length >= 1, 'js/ui.js 里找不到 stroke-dasharray 的赋值');
      // 反引号与 $ 都拆开拼：这条断言要求赋值处**逐字**是「模板 + dash + 空格 + circumference」。
      const bt = String.fromCharCode(96);
      const expectedAssign = bt + '$' + '{dash} ' + '$' + '{circumference}' + bt;
      assert.deepEqual([...new Set(assignments)], [expectedAssign], 'stroke-dasharray 的赋值不再是「终值弧长 + 整圈空隙」：' + JSON.stringify(assignments));
      assert.ok(/const\s+circumference\s*=\s*2\s*\*\s*Math\.PI\s*\*\s*r;/.test(uiText), '周长不再由半径算出');
      assert.ok(/const\s+dash\s*=\s*circumference\s*\*\s*pct;/.test(uiText), '弧长不再直接由 pct 算出（被换成动画量了）');
      assert.ok(/const\s+growFrom\s*=\s*dash\s*\+\s*RING_STROKE;/.test(uiText), '起点值不再是 dash + 线宽（圆头会露在起点外）');
      // 声明级检查：注释里讲 stroke-dasharray 是对的，但**任何一条声明**都不许碰它。
      const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
      const batchStart = cssText.indexOf('动效（第三批');
      assert.ok(batchStart > 0, 'styles.css 里找不到第三批动效节');
      assert.equal(stripComments(cssText.slice(batchStart)).includes('stroke-dasharray'), false, '第三批动效节的声明里出现了 stroke-dasharray：弧长会被动画改掉');
      const growAt = cssText.indexOf('@keyframes hms-ring-grow');
      const growBlock = growAt < 0 ? '' : cssText.slice(growAt, cssText.indexOf('\n}', growAt) + 2);
      assert.equal(stripComments(growBlock).includes('stroke-dasharray'), false, 'hms-ring-grow 关键帧碰了 stroke-dasharray（只许补 stroke-dashoffset）');
    });

    // 【14】减弱动效：环 / 折叠 / 弹层退场都必须被钉在终态，旧的「整环缩放」实现不许回来。
    await checkAsync('动效第三批【14】：减弱动效把环钉在终态（offset 0），旧的整环缩放实现已删除', async () => {
      const reduced = cssText.slice(cssText.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
      assert.ok(/\.hms-motion \.hms-ring-arc\s*\{[^}]*stroke-dashoffset:\s*0\s*!important/.test(reduced), '减弱动效清单里没有把环的 stroke-dashoffset 归零：环会停在不可见处');
      assert.ok(reduced.includes('.hms-fold--closed'), '减弱动效清单里漏了折叠终态（收起时会漏出内容）');
      assert.ok(reduced.includes('.sheet-backdrop.hms-sheet-out'), '减弱动效清单里漏了弹层退场（会跑一段 280ms 的空动画）');
      assert.equal(/\.hms-motion \.ring__svg\s*\{/.test(cssText), false, '环又回到了整体缩放的旧实现（弧长生长被撤销了）');
      assert.ok(/\.hms-motion \.hms-ring-arc\s*\{\s*animation:\s*hms-ring-grow/.test(cssText), '.hms-ring-arc 没有挂 hms-ring-grow 动画');
    });

    await checkAsync('回归：切页丢下弹层时弹层要走完收尾（监听器/滚动锁/Promise 都回到基线）', async () => {
      const uiMod = await import('../js/ui.js');
      clearOverlays();
      const overflowBefore = dom.body.style.overflow;
      const listenersBefore = dom.listenerCount('keydown'); // 前面的用例可能留下监听器：只断言本用例的相对变化
      const sheet = uiMod.openSheet({ title: '测试弹层', content: null });
      assert.equal(dom.listenerCount('keydown'), listenersBefore + 1, '前置：打开弹层应多出 1 个 keydown 监听器，实际 ' + dom.listenerCount('keydown'));
      uiMod.clearOverlays(); // app.js 的 renderRoute 第一件事就是这个
      assert.equal(dom.listenerCount('keydown'), listenersBefore, '切页清场后 document 上还残留 ' + (dom.listenerCount('keydown') - listenersBefore) + ' 个 keydown 监听器');
      assert.equal(dom.body.style.overflow, overflowBefore, '切页清场后 body 的滚动锁没有复原');
      assert.equal(await sheet, null, '被切走的弹层没有收尾：Promise 永挂（输入内容/照片引用一起挂着）');
    });

    await checkAsync('回归：meals.items 里混进 null/非对象条目，今日页照常渲染（不整页崩、不上屏脏值）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        const dashboardView = await loadView('dashboard');
        const today = nutrition.localDateStr();
        const storeBefore = await db.getAll('meals');
        const injected = [
          { id: 9001, date: today, slot: 'lunch', source: 'manual', createdAt: Date.now(), items: [null] },
          { id: 9002, date: today, slot: 'dinner', source: 'manual', createdAt: Date.now(), items: [42] },
          { id: 9003, date: today, slot: 'snack', source: 'manual', createdAt: Date.now(), items: null },
        ];
        const raw = await injectRaw('meals', injected[0]);
        for (const row of injected.slice(1)) raw.data.set(row.id, structuredClone(row));
        try {
          const visible = await db.getAllByIndex('meals', 'by_date', today);
          assert.equal(visible.filter((m) => m.id >= 9001).length, 3, '前置：脏记录没有真的进库');
          const root = new dom.FakeNode('div');
          await dashboardView.render(root); // 修前：TypeError → 整页变成「这个页面加载失败了」
          const text = nodeText(root);
          assert.ok(!text.includes('这个页面加载失败了'), '一条脏记录让整页崩了：' + text.slice(0, 200));
          assert.ok(text.includes('今日总览'), '脏记录下今日页没有正常内容：' + text.slice(0, 200));
          assertNoLeak(text, 'dashboard(脏 meals)');
        } finally {
          for (const row of injected) raw.data.delete(row.id);
          const after = await db.getAll('meals');
          assert.equal(after.length, storeBefore.length, '清理脏记录后库里的条数没有回到原样');
        }
      });
    });


    // ---- 3.9 设置页「识别偏好」：参照物提示开关 + 纠正记录清空（修两条单向死路） ----
    // 死路 1：点过「不再提示」后 UI 上再没有打开入口；死路 2：纠正记错后没有清空入口。
    /** 用例前后把两处 meta 还原，避免污染后面的用例（本套件的库是跨用例共享的）。 */
    const withVisionMeta = async (fn) => {
      const prefsBefore = await store.getVisionPrefs().catch(() => null);
      const correctionsBefore = await store.getFoodCorrections().catch(() => null);
      try {
        return await fn();
      } finally {
        await store.saveVisionPrefs({ refHint: prefsBefore ? prefsBefore.refHint : true }).catch(() => {});
        await store.saveFoodCorrections(correctionsBefore || []).catch(() => {});
        clearOverlays();
      }
    };
    const visionToggle = (root) => findButton(root, '打开参照物提示') || findButton(root, '关闭参照物提示') || null;
    const clearCorrectionsButton = (root) => findButton(root, '清空纠正记录') || null;

    await checkAsync('设置页「识别偏好」：参照物提示关→开→关双向可切，且每次切换都写回 meta.visionPrefs', async () => {
      await withVisionMeta(async () => {
        clearOverlays();
        // 前置：用户之前点过「不再提示」，现在界面上必须还有入口能把它打开。
        await store.saveVisionPrefs({ refHint: false });
        const root = await renderView('settings', { section: 'vision' });
        let text = nodeText(root);
        assert.ok(text.includes('识别偏好'), '设置页没有「识别偏好」区：' + text.slice(0, 220));
        assert.ok(text.includes('参照物提示'), '「识别偏好」区没有参照物提示那一行：' + text.slice(0, 220));
        assert.ok(text.includes('当前：关'), '关掉后状态没有显示「当前：关」：' + text.slice(0, 260));
        const openBtn = findButton(root, '打开参照物提示');
        assert.ok(openBtn, '关掉后没有「打开参照物提示」入口（单向死路）：' + text.slice(0, 260));
        assert.equal(openBtn.getAttribute('aria-pressed'), 'false', '关断时 aria-pressed 不是 false：' + openBtn.getAttribute('aria-pressed'));

        // 关 → 开
        fireClick(openBtn);
        await tick(120);
        assert.equal((await store.getVisionPrefs()).refHint, true, '点「打开参照物提示」后没有把 refHint=true 写回 meta.visionPrefs');
        text = nodeText(root);
        assert.ok(text.includes('当前：开'), '点开后状态行没有跟着变成「当前：开」：' + text.slice(0, 260));
        const closeBtn = findButton(root, '关闭参照物提示');
        assert.ok(closeBtn, '点开后按钮文案没有变成「关闭参照物提示」：' + text.slice(0, 260));
        assert.equal(closeBtn.getAttribute('aria-pressed'), 'true', '开启时 aria-pressed 不是 true');
        assert.ok(toasts().some((t) => t.includes('已开启参照物提示')), '打开后没有成功提示：' + toasts().join(' | '));

        // 开 → 关（同一条入口必须双向都通）
        fireClick(closeBtn);
        await tick(120);
        assert.equal((await store.getVisionPrefs()).refHint, false, '再点「关闭参照物提示」没有把 refHint=false 写回');
        text = nodeText(root);
        assert.ok(text.includes('当前：关'), '再关掉后状态行没有回到「当前：关」：' + text.slice(0, 260));
        assert.ok(findButton(root, '打开参照物提示'), '再关掉后入口没有回到「打开参照物提示」');
        assert.ok(toasts().some((t) => t.includes('已关闭参照物提示')), '关闭后没有成功提示：' + toasts().join(' | '));
        assertNoLeak(text, 'settings(识别偏好/开关)');
      });
    });

    await checkAsync('设置页「识别偏好」：纠正条数可读、清空要二次确认、清空后归零且按钮置灰', async () => {
      await withVisionMeta(async () => {
        clearOverlays();
        await store.saveFoodCorrections([]);
        let root = await renderView('settings', { section: 'vision' });
        assert.ok(nodeText(root).includes('已完成 0 条纠正'), '没有记录时条数读数不对：' + nodeText(root).slice(0, 260));
        const idleBtn = clearCorrectionsButton(root);
        assert.ok(idleBtn, '「识别偏好」区没有「清空纠正记录」按钮');
        assert.equal(idleBtn.disabled, true, '0 条时「清空纠正记录」仍可点（就是个点了没反应的按钮）');

        // 记 3 条纠正（含一条与识别名同键的覆盖，归一化后仍是 3 条）
        await store.rememberFoodCorrection({ from: '米饭', to: '蛋炒饭' });
        await store.rememberFoodCorrection({ from: '鸡蛋', to: '鸭蛋' });
        await store.rememberFoodCorrection({ from: '豆腐', to: '豆干' });
        assert.equal((await store.getFoodCorrections()).length, 3, '前置：库里应有 3 条纠正');
        root = await renderView('settings', { section: 'vision' });
        assert.ok(nodeText(root).includes('已完成 3 条纠正'), '3 条纠正时读数不对：' + nodeText(root).slice(0, 260));
        const btn = clearCorrectionsButton(root);
        assert.equal(btn.disabled, false, '有 3 条纠正时「清空纠正记录」仍然置灰');

        // 点清空：必须先出二次确认，且确认前一条都不许删
        fireClick(btn);
        await tick(100);
        const dialog = topDialog();
        assert.ok(dialog, '「清空纠正记录」没有二次确认');
        assert.ok(nodeText(dialog).includes('3 条'), '确认框没有写明要清掉 3 条：' + nodeText(dialog));
        assert.equal((await store.getFoodCorrections()).length, 3, '确认框还没点确认，纠正记录已经被删了');
        fireClick(findButton(dialog, '取消'));
        await tick(100);
        assert.equal(topDialog(), null, '点取消后确认框没有关掉');
        assert.equal((await store.getFoodCorrections()).length, 3, '点取消后纠正记录被删了');
        assert.equal(clearCorrectionsButton(root).disabled, false, '取消后清空按钮没有回到可点状态');

        // 再来一次，这次确认清空
        fireClick(clearCorrectionsButton(root));
        await tick(100);
        const dialog2 = topDialog();
        assert.ok(dialog2, '第二次点清空没有二次确认');
        fireClick(findButton(dialog2, '确认清空'));
        await tick(140);
        assert.equal((await store.getFoodCorrections()).length, 0, '确认清空后库里仍留着纠正记录');
        const text = nodeText(root);
        assert.ok(text.includes('已完成 0 条纠正'), '清空后条数没有变成 0：' + text.slice(0, 260));
        assert.ok(toasts().some((t) => t.includes('纠正记录已清空')), '清空后没有 toast：' + toasts().join(' | '));
        assert.equal(clearCorrectionsButton(root).disabled, true, '清空后按钮仍可点（0 条时点了没反应）');
        assertNoLeak(text, 'settings(识别偏好/清空)');
      });
    });

    await checkAsync('设置页「识别偏好」：meta 里是脏数据时按默认渲染（开 / 0 条），不崩不上屏 undefined', async () => {
      await withVisionMeta(async () => {
        clearOverlays();
        await db.setMeta('visionPrefs', 'oops');
        await db.setMeta('foodCorrections', { from: '米饭', to: '蛋炒饭' }); // 对象不是数组：整表丢掉
        const root = await renderView('settings', { section: 'vision' });
        const text = nodeText(root);
        assert.ok(text.includes('当前：开'), '脏 visionPrefs 没有回落默认「开」：' + text.slice(0, 260));
        assert.ok(text.includes('已完成 0 条纠正'), '脏 foodCorrections 没有回落 0 条：' + text.slice(0, 260));
        assert.equal(clearCorrectionsButton(root).disabled, true, '脏数据下「清空纠正记录」仍可点');
        assertNoLeak(text, 'settings(识别偏好/脏数据)');
        assert.ok(findButton(root, '关闭参照物提示'), '脏数据下没有开关入口：' + text.slice(0, 260));
      });
    });

    await checkAsync('回归：手动同步成功后同一张卡片立刻显示「已全部同步」（状态行与 toast 自洽）', async () => {
      await withStorage(async () => {
        clearOverlays();
        await accountsMod.ensureDefaultAccount();
        await store.clearSyncState();
        const account = await accountsMod.getActiveAccount();
        cloudConfig.writeCloudAuth(account.id, { username: 'xiaolin', serverId: 'u_rel', token: 'tok-rel' });
        const fake = fakeTransport({
          pull: () => ({ ok: true, rev: 0, savedAt: 0, payload: {} }),
          push: ({ baseRev }) => ({ ok: true, rev: baseRev + 1 }),
        });
        const root = await renderCloud(fake);
        assert.ok(nodeText(root).includes('有未同步改动'), '前置：应显示「有未同步改动」：' + nodeText(root).slice(0, 200));
        clearOverlays();
        clickIn(root, '立即同步');
        await tick(400);
        const pushes = fake.calls.filter((c) => c.name === 'push');
        assert.equal(pushes.length, 1, '点一次「立即同步」应上传一次：' + JSON.stringify(fake.calls.map((c) => c.name)));
        assert.ok(toasts().some((t) => t.includes('已上传本机数据')), '缺少上传成功提示：' + toasts().join(' | '));
        const text = nodeText(root);
        assert.ok(text.includes('已全部同步'), '同步成功后同一张卡片没有跟着刷新（文案停在同步前）：' + text.slice(0, 240));
        assert.ok(!text.includes('尚未同步'), '同一次同步后 toast 说已上传、状态行还说「尚未同步」：' + text.slice(0, 240));
      });
    });

      });
    });



    /* ------------------------------------------------------------------
     * 健身模块（第 6 个 tab）：路由 / 动作库 / 器械库 / 弹层详解（非跳转）
     * 数据层 js/gym.js 已由 tests/gym.test.mjs 覆盖，这里只测界面与交互。
     * ------------------------------------------------------------------ */
    const gymMod = await import('../views/gym.js');
    const gymData = await import('../js/gym.js');
    const gymUiMod = await import('../js/ui.js');
    const gymFs = await import('node:fs');
    const gymHtml = gymFs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const gymSource = gymFs.readFileSync(new URL('../views/gym.js', import.meta.url), 'utf8');
    const gymClasses = (n) => String(n && n.className ? n.className : '').split(/\s+/).filter(Boolean);
    const gymItems = (root) => root.walk().filter((n) => gymClasses(n).includes('gym-item'));
    const gymSheets = () => dom.body.childNodes.filter((n) => gymClasses(n).includes('sheet-backdrop'));
    const gymSheet = () => gymSheets().pop() || null;
    const gymSheetPart = (className) => {
      const sheet = gymSheet();
      return sheet ? (sheet.walk().find((n) => gymClasses(n).includes(className)) || null) : null;
    };
    const gymSheetTitle = () => { const t = gymSheetPart('sheet__title'); return t ? t.textOf() : ''; };
    const gymButton = (root, label) => root.walk().find((n) => n.tagName === 'button' && n.textOf() === label) || null;
    const gymNamed = (root, name) => gymItems(root).find((n) => n.textOf().includes(name)) || null;
    const gymHit = (root, name) => { const node = gymNamed(root, name); assert.ok(node, '没有找到条目 ' + name); fireClick(node); return node; };
    const gymCloseSheets = () => { gymUiMod.clearOverlays(); };
    const gymMakeStorage = () => {
      const bag = new Map();
      return {
        getItem: (k) => (bag.has(k) ? bag.get(k) : null),
        setItem: (k, v) => { bag.set(k, String(v)); },
        removeItem: (k) => { bag.delete(k); },
        clear: () => { bag.clear(); },
        key: (i) => [...bag.keys()][i] ?? null,
        get length() { return bag.size; },
      };
    };
    let gymCase = 0;

    await checkAsync('健身：路由 #/gym 深链接可达（ROUTES 有 gym、TAB_ROUTES 为 5 项且训练在第 4 项、refresh() 打开动作库）', async () => {
      const previousStorage = globalThis.localStorage;
      globalThis.localStorage = gymMakeStorage();
      const view = new dom.FakeNode('div');
      const originalGetById = dom.doc.getElementById;
      const previousHash = globalThis.window.location.hash;
      dom.doc.getElementById = (id) => (id === 'view' ? view : originalGetById(id));
      globalThis.window.location.hash = '#/gym';
      try {
        const app = await import('../app.js?gymCase=' + (gymCase += 1));
        assert.equal(typeof app.ROUTES.gym, 'function', 'ROUTES 里没有 gym 路由');
        assert.equal(app.TAB_ROUTES.length, 5, 'TAB_ROUTES 不是 5 项：' + app.TAB_ROUTES.join(','));
        assert.equal(app.TAB_ROUTES[3], 'training', '训练不在第 4 个 tab 位：' + app.TAB_ROUTES.join(','));
        await app.refresh();
        await tick(60);
        const text = nodeText(view);
        assert.ok(text.includes('动作库') && text.includes('健身'), 'refresh() 没有渲染出训练动作库：' + text.slice(0, 120));
        assert.ok(gymItems(view).length >= 1, '健身页没有动作条目');
        assert.equal(byClass(view, 'gym-seg').length, 1, '健身页没有动作 / 器械切换');
      } finally {
        dom.doc.getElementById = originalGetById;
        globalThis.window.location.hash = previousHash;
        if (previousStorage === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = previousStorage;
      }
    });

    await checkAsync('健身：底部 5 个 Tab（index.html 里 5 个 .tab，训练指向 #/training 且图标 aria-hidden）', async () => {
      const tabs = [...gymHtml.matchAll(/<a class="tab" href="([^"]+)" data-route="([^"]*)"/g)].map((m) => ({ href: m[1], route: m[2] }));
      assert.equal(tabs.length, 5, 'index.html 里的 tab 数量不是 5：' + JSON.stringify(tabs));
      const trainingTab = tabs.find((t) => t.route === 'training');
      assert.ok(trainingTab, '底部 tab 里没有 training 入口：' + JSON.stringify(tabs));
      assert.equal(trainingTab.href, '#/training', '训练 tab 的 href 不对：' + trainingTab.href);
      const blocks = gymHtml.split('<a class="tab"').slice(1);
      assert.equal(blocks.length, 5, 'tab 节点数不对：' + blocks.length);
      for (const block of blocks) {
        assert.ok(block.includes('aria-hidden="true"'), 'tab 图标没有 aria-hidden：' + block.slice(0, 80));
        assert.ok(/<span>[^<]+<\/span>/.test(block), 'tab 没有文字标签：' + block.slice(0, 80));
      }
    });

    await checkAsync('健身：动作页渲染（大标题 + 副标题 + 空搜索给热门动作 + 条目可聚焦）', async () => {
      gymCloseSheets();
      const root = await renderView('gym');
      const text = nodeText(root);
      assert.ok(root.childNodes.length > 0, '根节点没有子元素');
      assertNoLeak(text, 'gym');
      assert.ok(text.includes('健身'), '缺少大标题「健身」：' + text.slice(0, 120));
      assert.ok(text.includes(gymData.EXERCISES.length + ' 个动作'), '副标题没有动作数：' + text.slice(0, 120));
      assert.ok(text.includes(gymData.EQUIPMENT.length + ' 种器械'), '副标题没有器械数：' + text.slice(0, 120));
      assert.ok(text.includes('热门动作'), '空搜索没有显示热门：' + text.slice(0, 200));
      const items = gymItems(root);
      assert.equal(items.length, 10, '空搜索应显示 10 个热门动作，实际 ' + items.length);
      assert.ok(items.every((n) => n.tagName === 'button'), '动作条目不是可聚焦的 button');
      assert.ok(items.some((n) => n.textOf().includes('深蹲')), '热门动作里没有深蹲：' + items.map((n) => n.textOf()).join(' | ').slice(0, 160));
      // 肌群筛选 chips 用 EXERCISE_GROUPS，选中态走 is-active
      const chips = byClass(root, 'gym-chip').map((n) => n.textOf());
      for (const group of gymData.EXERCISE_GROUPS) assert.ok(chips.includes(group), '缺少肌群 chip：' + group);
      assert.ok(byClass(root, 'gym-chip').filter((n) => n.className.includes('is-active')).length === 1, '默认应只有一个选中的 chip');
    });

    await checkAsync('健身：肌群 chip 筛选生效（点「腿」只剩腿日动作，再点一次回到全部）', async () => {
      gymCloseSheets();
      const root = await renderView('gym');
      const legChip = byClass(root, 'gym-chip').find((n) => n.textOf() === '腿');
      assert.ok(legChip, '没有「腿」这个 chip');
      fireClick(legChip);
      const items = gymItems(root);
      const expected = gymData.exercisesByGroup('腿').length;
      assert.equal(items.length, expected, '腿日动作数不对：' + items.length + ' ≠ ' + expected);
      assert.ok(items.every((n) => n.textOf().includes('腿')), '筛选后混进了别的肌群：' + items.map((n) => n.textOf()).join(' | ').slice(0, 160));
      const again = byClass(root, 'gym-chip').find((n) => n.textOf() === '腿');
      fireClick(again);
      assert.equal(gymItems(root).length, 10, '再点一次没有回到全部/热门：' + gymItems(root).length);
    });

    await checkAsync('健身：搜索输入即搜（「卧推」有结果、无结果给空状态）', async () => {
      gymCloseSheets();
      const root = await renderView('gym');
      const input = root.walk().find((n) => n.tagName === 'input');
      assert.ok(input, '没有搜索框');
      input.value = '卧推';
      fireInput(input);
      const hits = gymItems(root);
      assert.ok(hits.length >= 2, '「卧推」搜索结果太少：' + hits.length);
      assert.ok(hits.every((n) => n.textOf().includes('卧推')), '搜索结果里混入了不相关的动作：' + hits.map((n) => n.textOf()).join(' | ').slice(0, 160));
      assert.ok(nodeText(root).includes('搜到 ' + hits.length), '结果计数没跟着更新：' + nodeText(root).slice(0, 200));
      input.value = 'zzzz-不存在的动作';
      fireInput(input);
      assert.equal(gymItems(root).length, 0, '无结果时不该还有条目');
      assert.ok(nodeText(root).includes('没有匹配的动作'), '无结果时没有空状态：' + nodeText(root).slice(0, 200));
    });

    await checkAsync('健身：区分热门与全部、无冗余只看演示、支持器械搜索与清空筛选', async () => {
      gymCloseSheets();
      const root = await renderView('gym');
      assert.equal(gymButton(root, '只看演示'), null, '全部动作已有演示时不应再显示「只看演示」筛选');
      const featuredBtn = gymButton(root, '热门 (10)');
      const allBtn = gymButton(root, '全部 (' + gymData.EXERCISES.length + ')');
      assert.ok(featuredBtn && allBtn, '缺少热门/全部切换按钮');
      assert.equal(gymItems(root).length, 10, '默认热门 10 个');
      fireClick(allBtn);
      assert.equal(gymItems(root).length, gymData.EXERCISES.length, '全部应显示 57 个动作');
      assert.equal(byClass(root, 'gym-demo-label').length, gymData.EXERCISES.length, '每个动作应有播放入口标识');
      fireClick(gymButton(root, '胸'));
      assert.equal(gymItems(root).length, gymData.exercisesByGroup('胸').length);
      const input = root.walk().find(n => n.tagName === 'input');
      input.value = '俯卧撑';
      fireInput(input);
      assert.equal(gymItems(root).length, 2);
      assert.ok(gymNamed(root, '跪姿俯卧撑'));
      gymHit(root, '俯卧撑');
      assert.equal(byClass(gymSheet(), 'gym-player').length, 0);
      assert.ok(gymSheet().textOf().includes(gymData.exerciseById('push-up').cues[0]));
      gymCloseSheets();
      // 器械搜索（「龙门架」可匹配绳索动作）与清空筛选
      fireClick(gymButton(root, '清空筛选'));
      assert.equal(gymItems(root).length, gymData.EXERCISES.length, '清空筛选后在「全部」下应恢复 57 个');
      input.value = '龙门架';
      fireInput(input);
      assert.ok(gymItems(root).length >= 1, '按器械别名「龙门架」搜索应命中绳索动作');
      input.value = '卧推';
      fireInput(input);
      assert.ok(gymItems(root).length >= 3);
      assert.ok(gymNamed(root, '杠铃卧推'));
      assert.ok(gymNamed(root, '哑铃卧推'));
      fireClick(featuredBtn);
      input.value = '';
      fireInput(input);
      assert.equal(gymItems(root).length, 10, '切回热门应恢复 10 个');
    });

    await checkAsync('健身：点动作条目 → openSheet 弹层（不换路由），要领/常见错误/呼吸节奏/替代动作都在', async () => {
      gymCloseSheets();
      const root = await renderView('gym');
      const before = globalThis.window.location.hash;
      gymHit(root, '杠铃卧推');
      const sheet = gymSheet();
      assert.ok(sheet, '点条目后没有弹出 sheet-backdrop 弹层');
      assert.equal(globalThis.window.location.hash, before, '打开详解时路由被改了（应当是弹层，非跳转）');
      assert.equal(gymSheetTitle(), '杠铃卧推', '弹层标题不是动作名：' + gymSheetTitle());
      const text = sheet.textOf();
      assertNoLeak(text, 'gym(动作弹层)');
      for (const needle of ['要领', '常见错误', '呼吸节奏', '替代动作', '辅助肌群']) {
        assert.ok(text.includes(needle), '弹层缺「' + needle + '」：' + text.slice(0, 240));
      }
      const exercise = gymData.exerciseById('barbell-bench-press');
      assert.ok(text.includes(exercise.cues[0]), '要领正文没有渲染：' + text.slice(0, 240));
      assert.ok(text.includes(exercise.mistakes[0]), '常见错误正文没有渲染：' + text.slice(0, 240));
      assert.ok(text.includes(exercise.breathing.slice(0, 12)), '呼吸节奏正文没有渲染：' + text.slice(0, 240));
      // 弹层里的示意图同样是内联 SVG，且对读屏器隐藏
      const art = byAttrClass(sheet, 'gym-icon');
      assert.ok(art.length >= 1, '弹层里没有示意图');
      assert.ok(art.every((n) => n.getAttribute('aria-hidden') === 'true'), '弹层示意图没有 aria-hidden');
    });

    await checkAsync('健身：替代动作可再跳（弹层内换一条详解，路由不变、弹层数仍是 1）', async () => {
      gymCloseSheets();
      const root = await renderView('gym');
      const before = globalThis.window.location.hash;
      gymHit(root, '杠铃卧推');
      const alt = byClass(gymSheet(), 'gym-alt').find((n) => n.textOf() === '哑铃卧推');
      assert.ok(alt, '弹层里没有「哑铃卧推」替代入口：' + byClass(gymSheet(), 'gym-alt').map((n) => n.textOf()).join(','));
      fireClick(alt);
      assert.equal(gymSheetTitle(), '哑铃卧推', '替代动作没有跳到另一条详解：' + gymSheetTitle());
      assert.ok(gymSheet().textOf().includes('要领'), '新弹层里没有要领');
      assert.equal(gymSheets().length, 1, '替代跳转后残留了多个弹层：' + gymSheets().length);
      assert.equal(globalThis.window.location.hash, before, '替代跳转改了路由');
      // 滚动锁：跳转后新一代弹层仍然锁着；全部关掉后必须回到空串（关一个开一个不能把 body 永久锁死）
      assert.equal(dom.body.style.overflow, 'hidden', '替代跳转后新弹层没有锁住 body 滚动');
      gymCloseSheets();
      assert.equal(dom.body.style.overflow, '', '关闭全部弹层后 body 滚动锁没有释放：' + dom.body.style.overflow);
    });

    await checkAsync('健身：器械 tab 切换（页面内切换，不换路由；器械 15 种 + 分类 chips）', async () => {
      gymCloseSheets();
      const root = await renderView('gym');
      const before = globalThis.window.location.hash;
      const seg = gymButton(root, '器械');
      assert.ok(seg, '没有「器械」切换按钮');
      fireClick(seg);
      assert.equal(globalThis.window.location.hash, before, '切到器械库时路由被改了');
      const items = gymItems(root);
      assert.equal(items.length, gymData.EQUIPMENT.length, '器械条目数不对：' + items.length);
      assert.ok(nodeText(root).includes('共 ' + gymData.EQUIPMENT.length + ' 种器械'), '器械计数不对：' + nodeText(root).slice(0, 200));
      const chips = byClass(root, 'gym-chip').map((n) => n.textOf());
      for (const category of gymData.EQUIPMENT_CATEGORIES) assert.ok(chips.includes(category), '缺少器械分类 chip：' + category);
      assert.ok(items.some((n) => n.textOf().includes('史密斯机')), '器械列表里没有史密斯机');
      const back = gymButton(root, '动作');
      fireClick(back);
      assert.equal(gymItems(root).length, 10, '切回动作没有回到热门：' + gymItems(root).length);
    });

    await checkAsync('健身：器械分类 chip 筛选（有氧器械只剩 3 种）', async () => {
      gymCloseSheets();
      const root = await renderView('gym');
      fireClick(gymButton(root, '器械'));
      const chip = byClass(root, 'gym-chip').find((n) => n.textOf() === '有氧器械');
      assert.ok(chip, '没有「有氧器械」chip');
      fireClick(chip);
      const items = gymItems(root);
      const expected = gymData.EQUIPMENT.filter((e) => e.category === '有氧器械').length;
      assert.equal(items.length, expected, '有氧器械数量不对：' + items.length + ' ≠ ' + expected);
      assert.ok(items.some((n) => n.textOf().includes('跑步机')), '有氧器械里没有跑步机：' + items.map((n) => n.textOf()).join(' | '));
    });

    await checkAsync('健身：器械弹层四段齐全（怎么调 / 怎么用 / 安全要点 / 练什么）', async () => {
      gymCloseSheets();
      const root = await renderView('gym');
      fireClick(gymButton(root, '器械'));
      gymHit(root, '史密斯机');
      const sheet = gymSheet();
      assert.ok(sheet, '点器械条目后没有弹出弹层');
      assert.equal(gymSheetTitle(), '史密斯机', '器械弹层标题不对：' + gymSheetTitle());
      const text = sheet.textOf();
      assertNoLeak(text, 'gym(器械弹层)');
      for (const needle of ['怎么调', '怎么用', '安全要点', '练什么']) {
        assert.ok(text.includes(needle), '器械弹层缺「' + needle + '」：' + text.slice(0, 260));
      }
      const equipment = gymData.equipmentById('smith-machine');
      assert.ok(text.includes(equipment.setup[0]), '怎么调正文没有渲染：' + text.slice(0, 260));
      assert.ok(text.includes(equipment.usage[0]), '怎么用正文没有渲染：' + text.slice(0, 260));
      assert.ok(text.includes(equipment.safety[0]), '安全要点正文没有渲染：' + text.slice(0, 260));
      for (const target of equipment.targets) assert.ok(text.includes(target), '练什么里缺：' + target);
    });

    await checkAsync('健身：未知 id 不崩（openExerciseDetail / openEquipmentDetail 返回 null，不弹空弹层）', async () => {
      gymCloseSheets();
      assert.equal(gymMod.openExerciseDetail('no-such-exercise'), null, '未知动作 id 没有返回 null');
      assert.equal(gymMod.openEquipmentDetail('no-such-equipment'), null, '未知器械 id 没有返回 null');
      assert.equal(gymSheets().length, 0, '未知 id 也弹出了弹层');
      // 兜底示意图：没配图的肌群 / 分类照样返回一张可渲染的 svg
      for (const key of ['不存在的肌群', '', null]) {
        const svg = gymMod.exerciseIllustration(key);
        assert.equal(svg.tagName, 'svg', '兜底示意图不是 svg：' + key);
        assert.equal(svg.getAttribute('aria-hidden'), 'true', '兜底示意图没有 aria-hidden');
      }
      assert.equal(gymMod.equipmentIllustration('不存在的分类').getAttribute('aria-hidden'), 'true', '器械兜底示意图没有 aria-hidden');
      // 列表侧的脏输入同样不抛：未知肌群 / 未知分类 / 空查询
      assert.ok(gymMod.exerciseList({ group: '不存在的肌群' }).length > 0, '未知肌群不该把列表清空');
      assert.equal(gymMod.equipmentList({ category: '不存在的分类' }).length, gymData.EQUIPMENT.length, '未知分类应退回全部器械');
    });

    await checkAsync('健身：示意图覆盖 8 个肌群 + 3 类器械，且 SVG 全部 aria-hidden', async () => {
      gymCloseSheets();
      for (const group of gymData.EXERCISE_GROUPS) {
        assert.ok(gymMod.EXERCISE_ART_KEYS.includes(group), '肌群没有专属示意图：' + group + '（现有 ' + gymMod.EXERCISE_ART_KEYS.join(',') + '）');
      }
      for (const category of gymData.EQUIPMENT_CATEGORIES) {
        assert.ok(gymMod.EQUIPMENT_ART_KEYS.includes(category), '器械分类没有专属示意图：' + category + '（现有 ' + gymMod.EQUIPMENT_ART_KEYS.join(',') + '）');
      }
      const root = await renderView('gym');
      const icons = byAttrClass(root, 'gym-thumb-svg');
      assert.equal(icons.length, 10, '热门列表里应有 10 张静态 SVG 缩略图，实际 ' + icons.length);
      for (const icon of icons) {
        assert.equal(icon.getAttribute('aria-hidden'), 'true', '列表示意图没有 aria-hidden');
        assert.equal(icon.getAttribute('viewBox'), '0 0 44 44', '缩略图 viewBox 不是 44×44');
        assert.ok(icon.childNodes.length >= 1, '示意图是空的：没有图元');
      }
      // 每个肌群画出来的是不同的图（不是同一个兜底图凑数）
      const shapesOf = (group) => gymMod.exerciseIllustration(group).childNodes[0].childNodes
        .map((n) => n.tagName + ':' + (n.getAttribute('d') || (n.getAttribute('x1') || '') + (n.getAttribute('cy') || '')))
        .join('|');
      const fingerprints = gymData.EXERCISE_GROUPS.map((group) => shapesOf(group));
      assert.equal(new Set(fingerprints).size, gymData.EXERCISE_GROUPS.length, '有肌群共用了同一张示意图');
    });

    await checkAsync('健身：界面层只用内联 SVG（不拼 innerHTML、不引外部资源），示意图走 createElementNS', async () => {
      assert.equal(/\.innerHTML\s*=/.test(gymSource), false, 'views/gym.js 里出现了 innerHTML 赋值');
      assert.equal(gymSource.includes('<img'), false, 'views/gym.js 里出现了 <img>');
      assert.equal(/src\s*=/.test(gymSource), false, 'views/gym.js 里出现了 src= 外链');
      assert.ok(gymSource.includes('createElementNS'), '示意图不是用 createElementNS 手绘的');
      assert.ok(gymSource.includes("'aria-hidden': 'true'"), '示意图上没有 aria-hidden');
      assert.ok(gymSource.includes('openSheet'), '详解没有复用 js/ui.js 的 openSheet 弹层');
      assert.equal(/await\s+openSheet/.test(gymSource), false, '弹层 Promise 被 await 了：动画会挡住交互');
    });

    await checkAsync('周报：上周趋势只含上周，切换最近 30 天后再返回保持周次', async () => {
      const reports = await import('../views/reports.js');
      const { weekRangeOf, shiftWeek } = await import('../js/reports.js');
      const today = nutrition.localDateStr();
      const last = weekRangeOf(shiftWeek(weekRangeOf(today).start, -1));
      const root = new dom.FakeNode('div');
      await reports.render(root);
      fireClick(findButton(root, '‹ 上一周'));
      await tick(180);
      assert.ok(root.textOf().includes(last.start + ' ~ ' + last.end));
      fireClick(findButton(root, '最近 30 天'));
      await tick(180);
      assert.ok(root.textOf().includes(nutrition.daysAgo(29) + ' ~ ' + today));
      fireClick(findButton(root, '所选周'));
      await tick(180);
      assert.ok(root.textOf().includes(last.start + ' ~ ' + last.end));
    });

    await checkAsync('回归：训练→运动记录连续保存两次不置灰，且今日记录即时刷新', async () => {
      const trainingView = await import('../views/training.js');
      const uiMod = await import('../js/ui.js');
      trainingView.clearTrainingCache();
      const win = globalThis.window;
      const previousRefresh = win.HMS.refresh;
      const today = nutrition.localDateStr();
      const beforeIds = new Set(((await store.daySummary(today)).exercises || []).map((x) => x.id));
      const root = new dom.FakeNode('div');
      win.HMS.refresh = async () => {
        uiMod.clear(root);
        await trainingView.render(root, { defaultTab: 'log' });
      };
      const addedIds = [];
      try {
        await trainingView.render(root, { defaultTab: 'log' });
        const fillMinutes = (val) => {
          const input = root.walk().find((n) => n.tagName === 'input'
            && (n.type === 'number' || n.attributes.type === 'number')
            && (n.placeholder === '例如 30' || n.attributes.placeholder === '例如 30'));
          assert.ok(input, '找不到时长输入框');
          input.value = String(val);
          fireInput(input);
        };
        // 第 1 次记录
        fillMinutes(20);
        const btn1 = findButton(root, '保存运动');
        assert.ok(btn1 && !btn1.disabled, '首次保存前「保存运动」应可点击');
        fireClick(btn1);
        await tick(160);
        let after1 = ((await store.daySummary(today)).exercises || []).filter((x) => !beforeIds.has(x.id));
        assert.equal(after1.length, 1, '第 1 条运动应已写入');

        // 第 2 次记录：刷新后的「保存运动」不得置灰，且第 1 条已出现在界面上
        const btn2 = findButton(root, '保存运动');
        assert.ok(btn2, '保存后找不到「保存运动」按钮');
        assert.equal(btn2.disabled, false, '第 1 次保存后「保存运动」按钮卡在 disabled');
        assert.ok(nodeText(root).includes('20 分钟'), '第 1 次保存后运动记录列表没有刷新');

        fillMinutes(35);
        fireClick(btn2);
        await tick(160);
        const after2 = ((await store.daySummary(today)).exercises || []).filter((x) => !beforeIds.has(x.id));
        assert.equal(after2.length, 2, '第 2 条运动应已写入');
        for (const row of after2) addedIds.push(row.id);
        assert.equal(findButton(root, '保存运动').disabled, false, '第 2 次保存后「保存运动」仍应可点击');
        assert.ok(nodeText(root).includes('35 分钟'), '第 2 次保存后运动记录列表没有刷新');
      } finally {
        win.HMS.refresh = previousRefresh;
        trainingView.clearTrainingCache();
        for (const id of addedIds) await store.deleteExercise(id).catch(() => {});
      }
    });

  } finally {
    if (urlSnapshot) {
      if (typeof urlSnapshot.create === 'function') URL.createObjectURL = urlSnapshot.create;
      else delete URL.createObjectURL;
      if (typeof urlSnapshot.revoke === 'function') URL.revokeObjectURL = urlSnapshot.revoke;
      else delete URL.revokeObjectURL;
    }
    // 先让 db.js 丢掉缓存的连接，再还原全局，否则后续套件会拿到这个假数据库。
    try {
      const database = await db.openDb();
      if (database && typeof database.onversionchange === 'function') database.onversionchange();
    } catch {
      /* 连不上就不用重置 */
    }
    restoreGlobals(snapshot);
  }

  const result = { passed, failed: failures.length, failures };
  console.log(`[ui.smoke] passed=${result.passed} failed=${result.failed}`);
  for (const failure of result.failures) console.log(`  FAIL ${failure.name}: ${failure.error}`);
  return result;
}

const isMain = (() => {
  try {
    const entry = process?.argv?.[1];
    return Boolean(entry) && pathToFileURL(entry).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (isMain) {
  const result = await run();
  if (result.failed > 0) process.exitCode = 1;
}
