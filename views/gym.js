// 健身页（第 6 个 tab）：动作库 + 器械库。详解一律在既有 openSheet 弹层里展开 —— 不跳页面、不换路由。
// 数据层 js/gym.js 只读：本文件不改数据、不落库、不发网络请求、不引任何外部资源。
// 列表用内联 SVG，详情按动作 ID 加载本地动态示意。
import { el, clear, toast, openSheet, emptyState, armPageMotion } from '../js/ui.js';
import { getDemo } from '../js/gym-poses.js';
import { createDemoPlayer } from '../js/gym-player.js';
import { renderExerciseThumb } from '../js/gym-thumb.js';
import { getFavoriteExercises, toggleFavoriteExercise } from '../js/store.js';
import {
  EXERCISES,
  EQUIPMENT,
  EXERCISE_GROUPS,
  EXERCISE_EQUIPMENT,
  EXERCISE_LEVELS,
  EQUIPMENT_CATEGORIES,
  exerciseById,
  equipmentById,
  searchExercises,
  exercisesByGroup,
} from '../js/gym.js';

/* ---------- 内联 SVG 示意图（示意，不是解剖图） ----------
 * 与 views/exercise.js 的 24 张模式图同一套约定：
 *  1. viewBox 一律 0 0 48 48，内容留在 4~44 的方框里；
 *  2. 线条色走 stroke="currentColor"，颜色由 CSS（.gym-item__icon / .gym-sheet__art）决定；
 *  3. 纯装饰：svg 上带 aria-hidden="true"，读屏器只读文字，不读图形；
 *  4. 一个 key 没配图不崩：落到兜底图（动作 → 全身，器械 → 自由重量）。
 * 一张图 4~9 个图元：44px 的方框里再多就糊成一团。
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

const icLine = (x1, y1, x2, y2) => ['line', { x1, y1, x2, y2 }];
const icPath = (d) => ['path', { d }];
const icCircle = (cx, cy, r) => ['circle', { cx, cy, r }];

/** 每个肌群一张代表性动作示意图（8 个，键与 EXERCISE_GROUPS 一一对应）。 */
const EXERCISE_ART = {
  // 胸：仰卧卧推 —— 凳面 + 躺姿躯干 + 双手把杠铃推起
  胸: [
    icPath('M6 33 L30 33'),
    icCircle(34, 29, 3.2),
    icPath('M11 29 L28 29'),
    icPath('M16 29 L18 16'),
    icPath('M25 29 L23 16'),
    icLine(9, 14, 32, 14),
    icLine(10, 9.4, 10, 18.6),
    icLine(31, 9.4, 31, 18.6),
  ],
  // 背：引体向上 —— 单杠 + 悬垂的身体 + 屈起的双腿
  背: [
    icLine(7, 8, 41, 8),
    icCircle(24, 17, 3.4),
    icPath('M20.6 15 L17 8'),
    icPath('M27.4 15 L31 8'),
    icPath('M24 20.4 L24 31'),
    icPath('M24 31 L18 36 L18 42'),
    icPath('M24 31 L30 36 L30 42'),
  ],
  // 肩：站姿推举 —— 头顶上方的杠铃 + 举起的双臂
  肩: [
    icCircle(24, 20, 3.4),
    icPath('M24 23.4 L24 35'),
    icPath('M24 26 L15 20 L15 11'),
    icPath('M24 26 L33 20 L33 11'),
    icLine(8.6, 10, 39.4, 10),
    icLine(9.6, 5.4, 9.6, 14.6),
    icLine(38.4, 5.4, 38.4, 14.6),
    icPath('M24 35 L19 42'),
    icPath('M24 35 L29 42'),
  ],
  // 腿：颈后深蹲 —— 斜方肌上的杠铃 + 下蹲的腿
  腿: [
    icCircle(24, 12, 3.4),
    icPath('M24 15.4 L24 27'),
    icLine(12, 16, 36, 16),
    icLine(12, 11.4, 12, 20.6),
    icLine(36, 11.4, 36, 20.6),
    icPath('M24 27 L16 31 L16 40'),
    icPath('M24 27 L32 31 L32 40'),
  ],
  // 臀：臀桥 / 髋推 —— 地面 + 抬起的髋部弧线 + 压在髋上的杠铃
  臀: [
    icPath('M4 37 L44 37'),
    icPath('M10 37 C13 23 21 19 27 25 C31 29 33 32 33 37'),
    icCircle(8.6, 32.4, 3.2),
    icLine(14, 19, 26, 19),
    icLine(14, 15.4, 14, 22.6),
    icLine(26, 15.4, 26, 22.6),
  ],
  // 核心：平板支撑 —— 前臂撑地 + 一条直的躯干 + 脚尖撑地
  核心: [
    icPath('M4 39.4 L44 39.4'),
    icCircle(38, 27, 3.2),
    icPath('M34 29.6 L12 34'),
    icPath('M12 34 L9 39'),
    icPath('M34 29.6 L33 39'),
  ],
  // 手臂：哑铃弯举 —— 屈起的肘 + 手里的哑铃
  手臂: [
    icCircle(19, 11, 3.4),
    icPath('M19 14.4 L19 27'),
    icPath('M19 27 L15 39'),
    icPath('M19 27 L23 39'),
    icPath('M19 18 L26 22 L24 14'),
    icCircle(24, 12, 2.4),
  ],
  // 全身：壶铃摆动 —— 壶铃 + 铰链的身体
  全身: [
    icPath('M4 39.4 L44 39.4'),
    icCircle(33, 15, 5.2),
    icPath('M29.6 11.4 A5.2 5.2 0 0 1 36.4 11.4'),
    icCircle(15, 12.6, 3.2),
    icPath('M15 15.8 L17 26'),
    icPath('M17 26 L12 38'),
    icPath('M17 26 L22 38'),
    icPath('M17 19 L27 16'),
  ],
};

/** 每个器械分类一张示意图（3 个，键与 EQUIPMENT_CATEGORIES 一一对应）。 */
const EQUIPMENT_ART = {
  // 自由重量：杠铃 / 哑铃 —— 杆 + 两侧铃片
  自由重量: [
    icLine(9, 24, 39, 24),
    icLine(9.6, 14, 9.6, 34),
    icLine(14.6, 17, 14.6, 31),
    icLine(38.4, 14, 38.4, 34),
    icLine(33.4, 17, 33.4, 31),
  ],
  // 固定器械：框架 + 配重片 + 滑轮绳索
  固定器械: [
    icPath('M9 8 L35 8 L35 41 L9 41 Z'),
    icLine(15, 17, 22, 17),
    icLine(15, 22, 22, 22),
    icLine(15, 27, 22, 27),
    icCircle(29, 16, 2.6),
    icPath('M29 18.6 L29 26 L24 26'),
  ],
  // 有氧器械：跑步机 —— 斜跑带 + 立柱 + 控制台
  有氧器械: [
    icPath('M6 38 L33 34'),
    icPath('M10 38.4 L10 42'),
    icPath('M31 34.4 L31 42'),
    icPath('M33 34 L36 20'),
    icPath('M30 20 L42 20'),
  ],
};

const ART_FALLBACK = { exercise: '全身', equipment: '自由重量' };

function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    node.setAttribute(key, String(value));
  }
  return node;
}

function buildShape(shape) {
  const [tag, attrs, children] = shape;
  const node = svgEl(tag, attrs);
  if (Array.isArray(children)) for (const child of children) node.appendChild(buildShape(child));
  return node;
}

/** 一张示意图：<svg viewBox="0 0 48 48" aria-hidden="true"> + 一组共用笔触的图元。 */
function illustration(shapes) {
  const rootNode = svgEl('svg', {
    viewBox: '0 0 48 48',
    class: 'gym-icon',
    role: 'presentation',
    focusable: 'false',
    'aria-hidden': 'true',
  });
  const ink = svgEl('g', {
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2.4,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });
  for (const shape of shapes) ink.appendChild(buildShape(shape));
  rootNode.appendChild(ink);
  return rootNode;
}

/** 动作示意图：按肌群取图，没配图落到「全身」。 */
export function exerciseIllustration(group) {
  const key = Object.prototype.hasOwnProperty.call(EXERCISE_ART, group) ? group : ART_FALLBACK.exercise;
  return illustration(EXERCISE_ART[key] || EXERCISE_ART[ART_FALLBACK.exercise]);
}

/** 器械示意图：按分类取图，没配图落到「自由重量」。 */
export function equipmentIllustration(category) {
  const key = Object.prototype.hasOwnProperty.call(EQUIPMENT_ART, category) ? category : ART_FALLBACK.equipment;
  return illustration(EQUIPMENT_ART[key] || EQUIPMENT_ART[ART_FALLBACK.equipment]);
}

/** 已配图的键（测试用来钉住「8 个肌群 + 3 类器械全都有专属示意图」）。 */
export const EXERCISE_ART_KEYS = Object.keys(EXERCISE_ART);
export const EQUIPMENT_ART_KEYS = Object.keys(EQUIPMENT_ART);

/* ---------- 详解弹层（非跳转：全部在既有 openSheet 里展开） ---------- */

const listOf = (items, className = 'gym-sheet__list') => el('ul', { className },
  (Array.isArray(items) ? items : []).filter(Boolean).map((text) => el('li', { className: 'gym-sheet__li', text: String(text) })),
);

function section(title, body) {
  return el('div', { className: 'gym-sheet__sec' },
    el('div', { className: 'gym-sheet__h', text: title }),
    body,
  );
}

const tagPill = (text, modifier = '') => el('span', { className: 'pill ' + modifier, text: String(text) });

/** 动作详解正文：要领 / 常见错误 / 呼吸节奏 / 替代动作（可点进另一个动作的详解）。 */
function exerciseDetailBody(exercise, close, register, onFavoriteChange) {
  const body = el('div', { className: 'gym-sheet' });
  const art = el('span', { className: 'gym-sheet__art' }, exerciseIllustration(exercise.group));
  const guidance = el('div', { className: 'gym-sheet__guide' });
  const details = el('details', { className: 'gym-notes' },
    el('summary', { text: '动作要领与常见错误' }), guidance);
  const demo = createDemoPlayer(exercise, () => {
    // 绘制上下文在播放中丢失时，恢复静态图标和完整说明。
    art.hidden = false;
    details.open = true;
  });
  if (demo) {
    register(demo.dispose);
    body.appendChild(demo.player);
    art.hidden = true;
  }
  body.appendChild(el('div', { className: 'gym-sheet__hero' },
    art,
    el('div', { className: 'gym-sheet__tags' },
      tagPill(exercise.group, 'pill--group'),
      tagPill(exercise.equipment),
      tagPill(exercise.level, 'pill--ok'),
      tagPill(exercise.type),
    ),
  ));

  if (Array.isArray(exercise.secondary) && exercise.secondary.length) {
    guidance.appendChild(el('div', { className: 'gym-sheet__p muted', text: '辅助肌群：' + exercise.secondary.join('、') }));
  }

  guidance.appendChild(section('要领', listOf(exercise.cues)));
  guidance.appendChild(section('常见错误', listOf(exercise.mistakes, 'gym-sheet__list gym-sheet__list--warn')));
  guidance.appendChild(section('呼吸节奏', el('div', { className: 'gym-sheet__p', text: String(exercise.breathing || '全程均匀呼吸，不憋气') })));

  // B06：突出「开始训练」与「收藏」入口（同步挂载，收藏状态异步回填，保持弹层零延迟打开）
  const favBtn = el('button', {
    className: 'btn btn--ghost btn--sm',
    type: 'button',
    text: '☆ 收藏',
    attr: { 'aria-pressed': 'false' },
  });
  let isFav = false;
  const paintFav = (flag) => {
    isFav = Boolean(flag);
    favBtn.textContent = isFav ? '★ 已收藏' : '☆ 收藏';
    favBtn.className = `btn ${isFav ? 'btn--primary' : 'btn--ghost'} btn--sm`;
    favBtn.setAttribute('aria-pressed', String(isFav));
  };
  getFavoriteExercises().then((list) => paintFav(list.includes(exercise.id))).catch(() => {});
  favBtn.addEventListener('click', async () => {
    try {
      const next = await toggleFavoriteExercise(exercise.id);
      paintFav(next.includes(exercise.id));
      if (typeof onFavoriteChange === 'function') onFavoriteChange(next);
    } catch (err) {
      toast(`收藏失败：${err && err.message ? err.message : err}`, 'error');
    }
  });
  const startTrainBtn = el('button', {
    className: 'btn btn--primary btn--sm',
    type: 'button',
    text: '开始训练',
    onClick: () => {
      close();
      if (typeof window !== 'undefined' && window.HMS) {
        window.HMS.navigate(`#/training?tab=plans&exerciseId=${encodeURIComponent(exercise.id)}`);
      }
    },
  });
  body.appendChild(el('div', { className: 'row' }, startTrainBtn, favBtn));
  body.appendChild(demo ? details : guidance);

  // 替代动作：点一下换成本弹层里的另一条详解（close 当前的、同一套 openSheet 再开一条）。
  const alts = (Array.isArray(exercise.alternatives) ? exercise.alternatives : [])
    .map((id) => exerciseById(id))
    .filter(Boolean);
  body.appendChild(section('替代动作', alts.length
    ? el('div', { className: 'gym-sheet__alts' }, alts.map((alt) => el('button', {
      className: 'chip gym-alt',
      type: 'button',
      text: alt.name,
      attr: { 'data-id': alt.id },
      onClick: () => {
        close();
        openExerciseDetail(alt.id);
      },
    })))
    : el('div', { className: 'gym-sheet__p muted', text: '暂无替代动作' })));

  return body;
}

/** 器械详解正文：怎么调 / 怎么用 / 安全要点 / 练什么。 */
function equipmentDetailBody(equipment) {
  const body = el('div', { className: 'gym-sheet' });

  body.appendChild(el('div', { className: 'gym-sheet__hero' },
    el('span', { className: 'gym-sheet__art' }, equipmentIllustration(equipment.category)),
    el('div', { className: 'gym-sheet__tags' },
      tagPill(equipment.category, 'pill--group'),
      ...(Array.isArray(equipment.aliases) ? equipment.aliases.slice(0, 2).map((alias) => tagPill(alias)) : []),
    ),
  ));

  body.appendChild(section('怎么调', listOf(equipment.setup)));
  body.appendChild(section('怎么用', listOf(equipment.usage)));
  body.appendChild(section('安全要点', listOf(equipment.safety, 'gym-sheet__list gym-sheet__list--warn')));
  body.appendChild(section('练什么', (Array.isArray(equipment.targets) && equipment.targets.length)
    ? el('div', { className: 'gym-sheet__alts' }, equipment.targets.map((target) => tagPill(target, 'pill--ok')))
    : el('div', { className: 'gym-sheet__p muted', text: '通用器械' })));

  // 刻意不 await 任何东西：内容在 openSheet 里同步入树，打开即可读。
  return body;
}

/**
 * 打开一个动作的详解弹层。未知 id 直接返回 null（不抛、不弹空弹层）。
 * 返回 openSheet 的 Promise（关闭时 settle），调用方不需要等它。
 */
export function openExerciseDetail(id, options = {}) {
  const exercise = exerciseById(id);
  if (!exercise) return null;
  let dispose;
  const sheet = openSheet({
    title: exercise.name,
    content: ({ close }) => exerciseDetailBody(exercise, close, (cleanup) => { dispose = cleanup; }, options.onFavoriteChange),
  });
  sheet.then(() => dispose?.());
  return sheet;
}

/** 打开一个器械的详解弹层。未知 id 同样返回 null。 */
export function openEquipmentDetail(id) {
  const equipment = equipmentById(id);
  if (!equipment) return null;
  return openSheet({
    title: equipment.name,
    content: () => equipmentDetailBody(equipment),
  });
}

/* ---------- 列表条目 ---------- */

function exerciseItem(exercise, { isFav = false, onFavoriteChange } = {}) {
  const thumb = renderExerciseThumb(exercise.id, 44);
  return el('button', {
    className: 'gym-item',
    type: 'button',
    attr: { 'data-id': exercise.id },
    onClick: () => { openExerciseDetail(exercise.id, { onFavoriteChange }); },
  },
    el('span', { className: 'gym-item__icon' }, thumb || exerciseIllustration(exercise.group)),
    el('span', { className: 'gym-item__main' },
      el('span', { className: 'gym-item__title' },
        el('span', { className: 'gym-item__name', text: `${isFav ? '★ ' : ''}${exercise.name}` }),
        getDemo(exercise.id) ? el('span', { className: 'gym-demo-label', text: '▶ 演示' }) : null,
      ),
      el('span', { className: 'gym-item__tags' },
        tagPill(exercise.group, 'pill--group'),
        tagPill(exercise.equipment),
        tagPill(exercise.level),
      ),
      el('span', { className: 'gym-item__meta', text: exercise.type }),
    ),
    el('span', { className: 'gym-item__chev', text: '›', attr: { 'aria-hidden': 'true' } }),
  );
}

function equipmentItem(equipment) {
  return el('button', {
    className: 'gym-item',
    type: 'button',
    attr: { 'data-id': equipment.id },
    onClick: () => { openEquipmentDetail(equipment.id); },
  },
    el('span', { className: 'gym-item__icon' }, equipmentIllustration(equipment.category)),
    el('span', { className: 'gym-item__main' },
      el('span', { className: 'gym-item__name', text: equipment.name }),
      el('span', { className: 'gym-item__tags' },
        tagPill(equipment.category, 'pill--group'),
        tagPill((equipment.targets || []).slice(0, 2).join(' / ') || '通用'),
      ),
      el('span', { className: 'gym-item__meta', text: '器械详解' }),
    ),
    el('span', { className: 'gym-item__chev', text: '›', attr: { 'aria-hidden': 'true' } }),
  );
}

/* ---------- 检索 / 筛选（纯函数，界面与测试共用同一口径） ---------- */

function normalize(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/[\s\u3000]+/g, '');
}

/** 动作库是否全部都配有双视角演示（动态计算）。 */
export function hasAllDemos() {
  return EXERCISES.length > 0 && EXERCISES.every((item) => Boolean(getDemo(item.id)));
}

/** 器械关键字匹配：同时检查器械名称与器械库别名（如「龙门架」匹配「绳索」）。 */
function matchesEquipmentQuery(exercise, term) {
  if (!term) return false;
  const eqName = normalize(exercise.equipment);
  if (eqName.includes(term)) return true;
  return EQUIPMENT.some((eq) => {
    const names = [eq.name, ...(eq.aliases || [])].map(normalize);
    return names.some((n) => n.includes(term)) && (eqName.includes(normalize(eq.name)) || (eq.aliases || []).some((a) => normalize(a) === eqName));
  });
}

/** 默认展示热门动作（scope='featured'），切换到 'all' 或筛选/搜索时覆盖完整动作库。 */
export function exerciseList({ query = '', group = '', level = '', equipment = '', favOnly = false, favIds = [], scope = 'featured', demosOnly = false } = {}) {
  const q = String(query || '').trim();
  const key = EXERCISE_GROUPS.includes(group) ? group : '';
  const lv = EXERCISE_LEVELS.includes(level) ? level : '';
  const eq = EXERCISE_EQUIPMENT.includes(equipment) ? equipment : '';
  const favSet = new Set(Array.isArray(favIds) ? favIds : []);
  const showAll = scope === 'all' || demosOnly || Boolean(lv || eq || favOnly);
  if (!q && !key && !showAll) return searchExercises('', 20);
  if (!q && key && !demosOnly && !lv && !eq && !favOnly) return exercisesByGroup(key);
  const term = normalize(q);
  const base = q ? searchExercises(q, EXERCISES.length) : EXERCISES;
  const seen = new Set(base.map((item) => item.id));
  const extra = q
    ? EXERCISES.filter((item) => !seen.has(item.id) && matchesEquipmentQuery(item, term))
    : [];
  const found = base.concat(extra);
  return found.filter((item) => {
    if (key && item.group !== key) return false;
    if (lv && item.level !== lv) return false;
    if (eq && item.equipment !== eq) return false;
    if (favOnly && !favSet.has(item.id)) return false;
    if (!demosOnly) return true;
    // 演示需与查询的动作或器械一致，避免「哑铃卧推」通过短别名「卧推」命中杠铃动作。
    return Boolean(getDemo(item.id))
      && (!term || [item.name, ...item.aliases].some((name) => normalize(name).includes(term)) || matchesEquipmentQuery(item, term));
  });
}

/** 器械列表：名称 / 别名子串匹配（空查询给全部），再按分类收窄。 */
export function equipmentList({ query = '', category = '' } = {}) {
  const q = normalize(query);
  const key = EQUIPMENT_CATEGORIES.includes(category) ? category : '';
  return EQUIPMENT.filter((item) => {
    if (key && item.category !== key) return false;
    if (!q) return true;
    return [item.name, ...(item.aliases || [])].some((name) => normalize(name).includes(q));
  });
}

/* ---------- 页面 ---------- */

export async function render(root, filters = {}) {
  const featuredCount = searchExercises('', EXERCISES.length).length;
  const allDemosReady = hasAllDemos();
  let favIds = await getFavoriteExercises().catch(() => []);
  const state = filters.mode ? filters : Object.assign(filters, { mode: 'exercise', scope: 'featured', group: '', level: '', equipment: '', favOnly: false, category: '', query: '', demosOnly: false });

  root.appendChild(el('div', { className: 'col' },
    el('div', { className: 'h1', text: '健身' }),
    el('div', { className: 'muted', text: EXERCISES.length + ' 个动作 · ' + EQUIPMENT.length + ' 种器械，' + (allDemosReady ? '全部动作均含双视角演示' : '点开动作看演示') }),
  ));

  // 动作 / 器械 切换：页面内切换，不换路由（详解也一律走弹层）。
  const segAction = el('button', {
    className: 'gym-seg__btn is-active',
    type: 'button',
    text: '动作',
    attr: { 'data-mode': 'exercise', 'aria-selected': 'true' },
  });
  const segGear = el('button', {
    className: 'gym-seg__btn',
    type: 'button',
    text: '器械',
    attr: { 'data-mode': 'equipment', 'aria-selected': 'false' },
  });
  root.appendChild(el('div', { className: 'gym-seg', attr: { role: 'tablist', 'aria-label': '动作库 / 器械库' } }, segAction, segGear));

  const search = el('input', {
    className: 'input gym-search',
    type: 'search',
    placeholder: '搜动作、别名或器械，如「卧推」「哑铃」',
    attr: { 'aria-label': '搜索动作', autocomplete: 'off' },
  });
  root.appendChild(search);

  const scopeFeatured = el('button', {
    className: 'chip gym-scope-btn is-active',
    type: 'button',
    text: '热门 (' + featuredCount + ')',
    attr: { 'data-scope': 'featured', 'aria-pressed': 'true' },
    onClick: () => { state.scope = 'featured'; paintScope(); paintList(); },
  });
  const scopeAll = el('button', {
    className: 'chip gym-scope-btn',
    type: 'button',
    text: '全部 (' + EXERCISES.length + ')',
    attr: { 'data-scope': 'all', 'aria-pressed': 'false' },
    onClick: () => { state.scope = 'all'; state.favOnly = false; paintScope(); paintList(); },
  });
  const scopeFav = el('button', {
    className: 'chip gym-scope-btn',
    type: 'button',
    text: '★ 收藏 (' + favIds.length + ')',
    attr: { 'data-scope': 'fav', 'aria-pressed': 'false' },
    onClick: () => { state.favOnly = !state.favOnly; paintScope(); paintList(); },
  });
  const scopeRow = el('div', { className: 'row gym-scope-row', attr: { role: 'group', 'aria-label': '动作范围' } }, scopeFeatured, scopeAll, scopeFav);
  root.appendChild(scopeRow);

  const levelSelect = el('select', { className: 'select', attr: { 'aria-label': '按难度筛选' } },
    el('option', { value: '', text: '全部难度' }),
    EXERCISE_LEVELS.map((lv) => el('option', { value: lv, text: lv })),
  );
  levelSelect.addEventListener('change', () => { state.level = levelSelect.value; paintList(); });
  const equipSelect = el('select', { className: 'select', attr: { 'aria-label': '按器械筛选' } },
    el('option', { value: '', text: '全部器械' }),
    EXERCISE_EQUIPMENT.map((eq) => el('option', { value: eq, text: eq })),
  );
  equipSelect.addEventListener('change', () => { state.equipment = equipSelect.value; paintList(); });
  const extraFilters = el('div', { className: 'grid-2' }, levelSelect, equipSelect);
  root.appendChild(extraFilters);

  const chips = el('div', { className: 'chips gym-chips', attr: { role: 'group', 'aria-label': '筛选' } });
  const caption = el('div', { className: 'muted gym-caption' });
  const resetFilters = () => {
    state.query = '';
    search.value = '';
    state.level = '';
    state.equipment = '';
    state.favOnly = false;
    levelSelect.value = '';
    equipSelect.value = '';
    if (isExercise()) state.group = '';
    else state.category = '';
    state.demosOnly = false;
    paintScope();
    paintChips();
    paintList();
  };
  const clearBtn = el('button', {
    className: 'btn btn--ghost btn--sm gym-clear-filter',
    type: 'button',
    text: '清空筛选',
    hidden: true,
    onClick: resetFilters,
  });
  // 全部动作均已配齐演示时移除冗余「只看演示」筛选，保留清晰的播放入口。
  const demos = !allDemosReady ? el('button', {
    className: 'gym-demo-filter', text: '只看演示', type: 'button',
    attr: { 'aria-pressed': 'false' },
    onClick: () => { state.demosOnly = !state.demosOnly; paintList(); },
  }) : null;
  const list = el('div', { className: 'gym-list' });
  root.appendChild(chips);
  root.appendChild(el('div', { className: 'row row--between' }, caption, el('div', { className: 'row' }, clearBtn, demos)));
  root.appendChild(list);

  const isExercise = () => state.mode === 'exercise';

  function paintScope() {
    const active = isExercise();
    scopeRow.hidden = !active;
    extraFilters.hidden = !active;
    const isFeatured = state.scope === 'featured' && !state.favOnly;
    scopeFeatured.className = 'chip gym-scope-btn' + (isFeatured ? ' is-active' : '');
    scopeAll.className = 'chip gym-scope-btn' + (state.scope === 'all' && !state.favOnly ? ' is-active' : '');
    scopeFav.className = 'chip gym-scope-btn' + (state.favOnly ? ' is-active' : '');
    scopeFav.textContent = '★ 收藏 (' + favIds.length + ')';
    scopeFeatured.setAttribute('aria-pressed', String(isFeatured));
    scopeAll.setAttribute('aria-pressed', String(state.scope === 'all' && !state.favOnly));
    scopeFav.setAttribute('aria-pressed', String(state.favOnly));
  }

  function paintChips() {
    clear(chips);
    const all = el('button', {
      className: 'chip gym-chip' + ((isExercise() ? !state.group : !state.category) ? ' is-active' : ''),
      type: 'button',
      text: '全部',
      attr: { 'data-key': '' },
      onClick: () => { if (isExercise()) state.group = ''; else state.category = ''; paintChips(); paintList(); },
    });
    chips.appendChild(all);
    const keys = isExercise() ? EXERCISE_GROUPS : EQUIPMENT_CATEGORIES;
    const active = isExercise() ? state.group : state.category;
    for (const key of keys) {
      chips.appendChild(el('button', {
        className: 'chip gym-chip' + (active === key ? ' is-active' : ''),
        type: 'button',
        text: key,
        attr: { 'data-key': key },
        onClick: () => {
          if (isExercise()) state.group = state.group === key ? '' : key;
          else state.category = state.category === key ? '' : key;
          paintChips();
          paintList();
        },
      }));
    }
  }

  function paintList() {
    clear(list);
    const query = state.query;
    const trimmed = String(query).trim();
    const hasFilter = Boolean(trimmed || (isExercise() ? (state.group || state.level || state.equipment || state.favOnly) : state.category) || state.demosOnly);
    const items = isExercise()
      ? exerciseList({ query, group: state.group, level: state.level, equipment: state.equipment, favOnly: state.favOnly, favIds, scope: state.scope, demosOnly: state.demosOnly })
      : equipmentList({ query, category: state.category });
    const noun = isExercise() ? '个动作' : '种器械';

    clearBtn.hidden = !hasFilter;
    if (demos) {
      demos.hidden = !isExercise();
      demos.setAttribute('aria-pressed', String(state.demosOnly));
    }
    paintScope();
    if (isExercise() && state.demosOnly) {
      caption.textContent = '动作演示 · 共 ' + items.length + ' 个动作';
    } else if (isExercise() && state.favOnly) {
      caption.textContent = '收藏动作 · 共 ' + items.length + ' ' + noun;
    } else if (isExercise() && !trimmed && !state.group && !state.level && !state.equipment && state.scope === 'featured') {
      caption.textContent = '热门动作 · 共 ' + items.length + ' ' + noun;
    } else if (isExercise() && !trimmed && !state.group && !state.level && !state.equipment && state.scope === 'all') {
      caption.textContent = '全部动作 · 共 ' + items.length + ' ' + noun;
    } else if (trimmed) {
      caption.textContent = '搜到 ' + items.length + ' ' + noun;
    } else {
      caption.textContent = '共 ' + items.length + ' ' + noun;
    }

    if (!items.length) {
      list.appendChild(emptyState(isExercise() && state.favOnly
        ? '还没有收藏的动作，点开任意动作即可收藏'
        : isExercise() && state.demosOnly
          ? '没有匹配的演示，换个关键词或肌群试试'
          : '没有匹配的' + (isExercise() ? '动作' : '器械') + '，换个说法试试', hasFilter ? '清空筛选' : null, hasFilter ? resetFilters : null));
      return;
    }
    const favSet = new Set(favIds);
    for (const item of items) {
      list.appendChild(isExercise()
        ? exerciseItem(item, { isFav: favSet.has(item.id), onFavoriteChange: (next) => { favIds = next; paintScope(); paintList(); } })
        : equipmentItem(item));
    }
  }

  function paintMode(restore = false) {
    const active = isExercise();
    segAction.className = 'gym-seg__btn' + (active ? ' is-active' : '');
    segGear.className = 'gym-seg__btn' + (active ? '' : ' is-active');
    segAction.setAttribute('aria-selected', active ? 'true' : 'false');
    segGear.setAttribute('aria-selected', active ? 'false' : 'true');
    search.placeholder = active ? '搜动作、别名或器械，如「卧推」「哑铃」' : '搜器械，如「史密斯」「跑步机」';
    search.setAttribute('aria-label', active ? '搜索动作' : '搜索器械');
    if (!restore) state.query = '';
    search.value = state.query;
    levelSelect.value = state.level;
    equipSelect.value = state.equipment;
    paintScope();
    paintChips();
    paintList();
  }

  segAction.addEventListener('click', () => { if (state.mode !== 'exercise') { state.mode = 'exercise'; paintMode(); } });
  segGear.addEventListener('click', () => { if (state.mode !== 'equipment') { state.mode = 'equipment'; paintMode(); } });
  search.addEventListener('input', () => {
    state.query = String(search.value || '');
    paintList();
  });

  paintMode(true);
  // 动效只挂「点击手感」的作用域；列表内容同步入树，读文本永远是终值。
  armPageMotion(root);
}
