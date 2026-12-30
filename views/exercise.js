// 运动页（SPEC §7「运动」）：MET 估算净消耗（不含基础代谢），可手改。
import { el, clear, toast, confirmDialog, emptyState, fmtKcal, fmtDateCN, fmtTime, staggerEnter, armPageMotion, countUp } from '../js/ui.js';
import { localDateStr, EXERCISE_TYPES, estimateBurn, kgToUnit, weightUnitLabel } from '../js/nutrition.js';
import { daySummary, latestWeightOnOrBefore, getSettings, logExercise, deleteExercise } from '../js/store.js';

/* ---------- 运动模式图（纯内联 SVG，不引任何外部资源） ----------
 * 24 种类型各一张 48×48 的手绘线稿；没有 <img src>、没有 <use href>、没有网络请求。
 * 统一约定：
 *  1. viewBox 一律 0 0 48 48，内容留在 4~44 的方框里（图标圆底 44px，居中）。
 *  2. 线条色走 stroke="currentColor"：颜色由 CSS 的 .ex-item__icon 决定，SVG 里不写死颜色。
 *  3. 「组」决定笔触：同一 group 共用线宽 / 端点 / 拐角（ICON_BRUSH）——组内风格一致，
 *     组与组之间才换风格（力量最粗最方、其他最细最圆）。
 *  4. 未知 / 没配图的 value → 兜底到「其他」的通用图标（运动脉冲），既不崩也不留白。
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_BRUSH = {
  有氧: { width: 2.6, cap: 'round', join: 'round' },
  户外: { width: 2.2, cap: 'round', join: 'round' },
  力量: { width: 3, cap: 'square', join: 'miter' },
  球类: { width: 2.4, cap: 'round', join: 'round' },
  其他: { width: 2, cap: 'round', join: 'round' },
};

const ICON_FALLBACK = 'other';

// 分布条 / 图例只有 4 档主色（--brand / --brand-2 / --brand-3 / --brand-deep），超出循环使用。
const SUMMARY_SHADES = 4;

const icCircle = (cx, cy, r) => ['circle', { cx, cy, r }];
/** 实心小点（太极的两个眼、攀岩支点、音符头）：唯一允许 fill 的元素。 */
const icDot = (cx, cy, r) => ['circle', { cx, cy, r, fill: 'currentColor', stroke: 'none' }];
const icLine = (x1, y1, x2, y2) => ['line', { x1, y1, x2, y2 }];
const icPath = (d) => ['path', { d }];
const icEllipse = (cx, cy, rx, ry) => ['ellipse', { cx, cy, rx, ry }];
const icGroup = (attr, kids) => ['g', attr, kids];

/**
 * 一张图 = 一串图元。图元写法：[tag, attrs, children?]。
 * 每张图 3~6 个图元：44px 的圆里再多就糊成一团。
 */
const ICON_SHAPES = {
  /* ---- 有氧（线宽 2.6，圆头圆角） ---- */
  walk: [
    icCircle(26, 9.6, 3.5),
    icPath('M26 13.4 L23.6 24.4'),
    icPath('M25 16.6 L18.8 21'),
    icPath('M25.4 17.4 L31 20.6'),
    icPath('M23.6 24.4 L27.6 32 L24.8 39.4'),
    icPath('M23.6 24.4 L19 31 L13.8 36.4'),
  ],
  jog: [
    icCircle(29, 9, 3.4),
    icPath('M29 12.8 L24.6 23.4'),
    icPath('M27.4 15.6 L32.8 18.6 L30.4 23.2'),
    icPath('M26.6 16.6 L20.8 18.6 L22.6 22.2'),
    icPath('M24.6 23.4 L31.2 28.6 L30 37.4'),
    icPath('M24.6 23.4 L18.4 28.4 L21.8 33.8'),
  ],
  swim: [
    icCircle(27, 12.6, 3.4),
    icPath('M23.8 14.6 L17.6 17.6'),
    icPath('M27.6 15.4 L34.4 13'),
    icPath('M6 30 q5.6 -4.6 11.2 0 t11.2 0 t11.2 0'),
    icPath('M6 37.6 q5.6 -4.6 11.2 0 t11.2 0 t11.2 0'),
  ],
  rope: [
    icCircle(24, 13.4, 3.4),
    icPath('M24 17 L24 26.6'),
    icPath('M24 19.4 L17.6 24.2'),
    icPath('M24 19.4 L30.4 24.2'),
    icPath('M24 26.6 L20.6 32 L21.2 39.4'),
    icPath('M24 26.6 L27.4 32 L26.8 39.4'),
    icPath('M17.6 24.2 C9 9 39 9 30.4 24.2'),
    icDot(17.6, 24.2, 1.5),
    icDot(30.4, 24.2, 1.5),
  ],
  elliptical: [
    icLine(6, 40, 42, 40),
    icCircle(12.4, 28.6, 6),
    icPath('M18 24.4 L30 24.4'),
    icPath('M30 24.4 L34 12.4'),
    icPath('M34 12.4 L39 12.4'),
    icPath('M24 24.4 L27.4 33'),
    icPath('M21.4 33 L32.6 33'),
  ],
  rower: [
    icPath('M7.5 26.5 L40.5 26.5 L33.5 37 L14.5 37 Z'),
    icPath('M14 26.5 L8.4 16.6'),
    icPath('M34 26.5 L39.6 16.6'),
    icPath('M6 41.4 q4.5 -3.4 9 0 t9 0 t9 0'),
  ],
  stairs: [
    icPath('M6 39.6 L6 33.6 L14 33.6 L14 27.6 L22 27.6 L22 21.6 L30 21.6 L30 15.6 L42 15.6'),
    icPath('M36 11 L36 4'),
    icPath('M33.2 6.8 L36 4 L38.8 6.8'),
  ],
  hiit: [
    icPath('M27.6 6 L14.4 26.6 L22.6 26.6 L20.4 41.6 L33.6 21 L25.4 21 Z'),
    icPath('M9.6 10.4 L14 14.8'),
    icPath('M7 21.6 L11.6 21.6'),
    icPath('M38.4 33.6 L34 29.2'),
  ],
  dance: [
    icCircle(19, 11, 3.4),
    icPath('M19 14.4 L22 24.4'),
    icPath('M19.6 17.4 L11.6 13.4'),
    icPath('M20.6 18.6 L29.6 20.8'),
    icPath('M22 24.4 L17 31.4 L21.2 39'),
    icPath('M22 24.4 L29 30 L33.4 37'),
    icDot(34, 12, 2.1),
    icPath('M36.1 12 L36.1 5.2 L39.6 6.8'),
  ],

  /* ---- 户外（线宽 2.2，圆头圆角） ---- */
  hike: [
    icPath('M4 39.4 L16 15 L26 30 L31 22 L44 39.4 Z'),
    icCircle(36.4, 10.4, 3),
    icPath('M7.6 36.4 C12 34.6 15 35.6 18.6 32.4'),
  ],
  bike: [
    icCircle(13, 31, 7.2),
    icCircle(35, 31, 7.2),
    icPath('M13 31 L21.6 18 L30.4 18 L35 31'),
    icPath('M21.6 18 L24.6 31 L35 31'),
    icPath('M21.6 18 L18.6 13.6'),
    icPath('M15.2 13.6 L21 13.6'),
    icPath('M30.4 18 L32.8 12.6'),
    icPath('M29.4 12.6 L36 12.6'),
  ],
  climb: [
    // 不对称岩壁：右侧一块外悬（overhang），避免读成「皇冠」
    icPath('M6 39.6 L6 20 L9.4 13.4 L15.6 17.8 L19.8 8.6 L26.6 14.6 L32.4 7.4 L39.6 16 L43 12.6 L43 39.6'),
    icDot(13, 27, 1.8),
    icDot(28.4, 25.6, 1.8),
    icDot(21, 35, 1.8),
  ],
  ski: [
    icPath('M10 12 q-1 -5 4.4 -4 L38.4 37'),
    icPath('M38 12 q1 -5 -4.4 -4 L9.6 37'),
  ],
  skate: [
    icPath('M7 21.4 L14 26.4 L34 26.4 L41 21.4'),
    icLine(16.4, 26.4, 16.4, 29),
    icLine(31.6, 26.4, 31.6, 29),
    icCircle(16.4, 32.4, 2.9),
    icCircle(31.6, 32.4, 2.9),
  ],

  /* ---- 力量（线宽 3，方头直角：最「硬」的一组） ---- */
  strength: [
    icLine(11, 24, 37, 24),
    icLine(11, 15.6, 11, 32.4),
    icLine(16.4, 12, 16.4, 36),
    icLine(37, 15.6, 37, 32.4),
    icLine(31.6, 12, 31.6, 36),
  ],

  /* ---- 球类（线宽 2.4；球体一律空心轮廓，靠内部结构区分） ---- */
  badminton: [
    icGroup({ transform: 'rotate(-30 19 17)' }, [
      icEllipse(19, 17, 8.4, 10.4),
      icLine(10.6, 17, 27.4, 17),
      icLine(19, 6.6, 19, 27.4),
      icLine(13.4, 9.8, 24.6, 24.2),
      icLine(24.6, 9.8, 13.4, 24.2),
    ]),
    icPath('M25 25.4 L36.4 37'),
  ],
  pingpong: [
    icCircle(18, 19, 9),
    icPath('M24.4 25.4 L35.4 36.4'),
    icCircle(35, 12, 3.4),
  ],
  basketball: [
    icCircle(24, 24, 15),
    icLine(24, 9, 24, 39),
    icPath('M14 12.4 C24 19 24 29 14 35.6'),
    icPath('M34 12.4 C24 19 24 29 34 35.6'),
  ],
  soccer: [
    icCircle(24, 24, 15),
    icPath('M24 16.4 L31 20.8 L28.4 28.6 L19.6 28.6 L17 20.8 Z'),
    icPath('M31 20.8 L37.6 17.6'),
    icPath('M28.4 28.6 L32.8 36.4'),
    icPath('M19.6 28.6 L15.2 36.4'),
    icPath('M17 20.8 L10.4 17.6'),
    icPath('M24 16.4 L24 9.2'),
  ],
  tennis: [
    icCircle(24, 24, 15),
    icPath('M15.4 11.2 C23.4 19.2 23.4 28.8 15.4 36.8'),
    icPath('M32.6 11.2 C24.6 19.2 24.6 28.8 32.6 36.8'),
  ],

  /* ---- 其他（线宽 2，最细最轻的一组） ---- */
  yoga: [
    icCircle(24, 12.2, 3.5),
    icPath('M24 15.7 L24 25.8'),
    icPath('M24 19 Q16.4 20.6 13 26.6'),
    icPath('M24 19 Q31.6 20.6 35 26.6'),
    icPath('M11.6 36 C16 28.6 21 27.4 24 32 C27 27.4 32 28.6 36.4 36'),
  ],
  pilates: [
    icLine(5.6, 39.6, 42.4, 39.6),
    icCircle(10.8, 30.2, 2.9),
    icPath('M13.7 31.6 L24.4 34'),
    icPath('M24.4 34 L34.8 23.4'),
    icPath('M30.4 26 L34.8 23.4 L35.6 28.6'),
    icPath('M16.6 32.2 L21.6 28.4'),
  ],
  taichi: [
    icCircle(24, 24, 15),
    icPath('M24 9 A7.5 7.5 0 0 1 24 24 A7.5 7.5 0 0 0 24 39'),
    icDot(24, 16.5, 2),
    icDot(24, 31.5, 2),
  ],
  other: [
    icCircle(24, 24, 15),
    icPath('M9.6 24 L16.6 24 L20.6 15.6 L27 32.4 L31 24 L38.4 24'),
  ],
};

/** 该 type 用的图标键：没配图就落到「其他」，新增类型不会白屏也不会崩。 */
export function exerciseIconKey(value) {
  const key = typeof value === 'string' ? value : '';
  return Object.prototype.hasOwnProperty.call(ICON_SHAPES, key) ? key : ICON_FALLBACK;
}

/** 配了图标的类型键（测试用来钉住「24 种全都有专属图」）。 */
export function exerciseIconKeys() {
  return Object.keys(ICON_SHAPES);
}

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

/**
 * 运动模式图：返回一个 <svg> 节点（纯装饰，aria-hidden）。
 * 笔触按 type 所属 group 取，所以组内风格天然一致；未知 type 走「其他」的画笔。
 */
export function exerciseIcon(value) {
  const key = exerciseIconKey(value);
  const shapes = ICON_SHAPES[key] || ICON_SHAPES[ICON_FALLBACK];
  const hit = findType(key);
  const brush = ICON_BRUSH[(hit && hit.group) || ''] || ICON_BRUSH['其他'];
  const root = svgEl('svg', {
    viewBox: '0 0 48 48',
    class: 'ex-icon',
    role: 'presentation',
    focusable: 'false',
    'aria-hidden': 'true',
  });
  const ink = svgEl('g', {
    class: 'ex-icon__ink',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': brush.width,
    'stroke-linecap': brush.cap,
    'stroke-linejoin': brush.join,
  });
  for (const shape of shapes) ink.appendChild(buildShape(shape));
  root.appendChild(ink);
  return root;
}

/** 单条记录的净消耗（取整、非负）：坏数据一律 0，绝不上屏 NaN / Infinity / 负数。 */
export function burnedOfItem(item) {
  const value = Number(item && item.kcalBurned);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** 按运动种类聚合（消耗降序）：今日合计卡的分布条与图例都从这里出。 */
export function exerciseDistribution(exercises) {
  const groups = new Map();
  for (const item of Array.isArray(exercises) ? exercises : []) {
    const value = item && typeof item.type === 'string' ? item.type : '';
    const entry = groups.get(value) || {
      value,
      key: exerciseIconKey(value),
      label: exerciseLabel(value, ''),
      kcal: 0,
      count: 0,
    };
    entry.kcal += burnedOfItem(item);
    entry.count += 1;
    groups.set(value, entry);
  }
  return [...groups.values()].sort((a, b) => (b.kcal - a.kcal) || (b.count - a.count) || a.label.localeCompare(b.label));
}

/* ---------- 类型 / 强度 ---------- */

function findType(value) {
  return EXERCISE_TYPES.find((t) => t && t.value === value) || null;
}

/** 类型按 group 分组；组与组内顺序都照 EXERCISE_TYPES 的声明顺序（optgroup 用）。 */
export function groupExerciseTypes(types) {
  const groups = new Map();
  for (const type of Array.isArray(types) ? types : []) {
    if (!type || !type.value) continue;
    const key = type.group || '其他';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(type);
  }
  return [...groups.entries()].map(([label, list]) => ({ label, list }));
}

/** 该类型的强度档位；没有 intensities 的类型返回空数组（界面就不出强度下拉）。 */
export function intensitiesOf(type) {
  const hit = findType(type);
  return hit && Array.isArray(hit.intensities) ? hit.intensities : [];
}

/** 默认档位：met 与该类型默认 met 相同的那一档（数据侧默认就是中档），没有就第一档。 */
export function defaultIntensityOf(type) {
  const list = intensitiesOf(type);
  if (!list.length) return '';
  const hit = findType(type);
  const same = list.find((item) => Number(item.met) === Number(hit.met));
  return (same || list[0]).value;
}

const INTENSITY_MEMO_PREFIX = 'hms.ex.intensity.';

/**
 * 记住每个运动类型上次选的强度档位。
 * 常骑车的人均速基本固定（比如城市里 15–18km/h 对应通勤档），
 * 不该每次记一次运动都重新选一遍。
 */
export function rememberedIntensity(type) {
  try {
    const saved = globalThis.localStorage && globalThis.localStorage.getItem(INTENSITY_MEMO_PREFIX + type);
    if (saved && intensitiesOf(type).some((item) => item.value === saved)) return saved;
  } catch {
    // 隐私模式或存储被禁用：退回默认档，不影响记录。
  }
  return '';
}

export function rememberIntensity(type, intensity) {
  try {
    if (intensity) globalThis.localStorage.setItem(INTENSITY_MEMO_PREFIX + type, intensity);
  } catch {
    // 存不下就算了，功能本身不依赖它。
  }
}

/** 强度档位的中文名（没有档位 / 档位对不上 → 空串）；列表的「强度：」行与 exerciseLabel 共用。 */
export function intensityName(type, intensity) {
  const found = intensitiesOf(type).find((item) => item.value === intensity);
  return found ? found.label : '';
}

/** 标签：旧记录（walk/jog/bike/swim/strength/other）照样查得到中文；带档位时补上档位名。 */
export function exerciseLabel(type, intensity) {
  const hit = findType(type);
  const base = hit ? hit.label : '运动';
  const found = intensityName(type, intensity);
  return found ? `${base} · ${found}` : base;
}

export async function render(root, options = {}) {
  const date = localDateStr();
  const [summary, latest, settings] = await Promise.all([
    daySummary(date),
    latestWeightOnOrBefore(date).catch(() => null),
    getSettings().catch(() => null),
  ]);
  const weightUnit = settings && settings.weightUnit === 'jin' ? 'jin' : 'kg';
  const unitLabel = weightUnitLabel(weightUnit);
  const hasWeight = Boolean(latest && Number(latest.weightKg) > 0);
  // 没有历史有效体重时用 65kg 作为估算默认值，并明确提示及提供录入入口。
  const weightKg = hasWeight ? Number(latest.weightKg) : 65;
  const shownWeight = weightUnit === 'jin' ? kgToUnit(weightKg, 'jin') : weightKg;
  const weightSourceText = hasWeight
    ? (latest.date === date
      ? `按当前体重 ${shownWeight} ${unitLabel} 估算净消耗（不含基础代谢），可手动修改`
      : `按当前体重 ${shownWeight} ${unitLabel}（最近记录 ${fmtDateCN(latest.date)}）估算净消耗（不含基础代谢），可手动修改`)
    : `按默认估算体重 ${shownWeight} ${unitLabel}（尚未记录体重）估算净消耗（不含基础代谢），可手动修改`;

  root.appendChild(el('div', { className: 'col' },
    el('div', { className: 'card__title', text: '快速记运动' }),
    el('div', { className: 'muted', text: weightSourceText }),
    !hasWeight
      ? el('div', { className: 'row' },
        el('button', {
          className: 'btn btn--ghost btn--sm',
          text: '去记录体重',
          onClick: () => window.HMS.navigate('#/weight'),
        }),
      )
      : null,
  ));

  const typeSelect = el('select', { className: 'select' },
    groupExerciseTypes(EXERCISE_TYPES).map((group) => el('optgroup', { attr: { label: group.label } },
      group.list.map((type) => el('option', { value: type.value, text: type.label })),
    )),
  );
  // 初值必须写死：空值会掉进「未知类型」的兜底 MET，估算就跟界面显示的类型对不上。
  if (EXERCISE_TYPES.length) typeSelect.value = EXERCISE_TYPES[0].value;

  const minutesInput = el('input', { className: 'input', type: 'number', inputmode: 'numeric', min: '1', max: '600', step: '1', placeholder: '例如 30' });
  const kcalInput = el('input', { className: 'input', type: 'number', inputmode: 'numeric', min: '0', step: '1', placeholder: '自动估算' });
  const noteInput = el('input', { className: 'input', type: 'text', placeholder: '可选，如「晚饭后快走」' });
  const estimateHint = el('div', { className: 'muted estimate-hint', text: '' });
  const intensitySlot = el('div', { className: 'intensity-slot' });
  let intensitySelect = null;

  const intensityValue = () => (intensitySelect ? intensitySelect.value : '');

  const estimate = () => {
    const minutes = Number(minutesInput.value);
    if (!Number.isFinite(minutes) || minutes <= 0) return null;
    return estimateBurn({ type: typeSelect.value, minutes, weightKg, intensity: intensityValue() });
  };

  const refreshEstimate = () => {
    const kcal = estimate();
    kcalInput.placeholder = kcal == null ? '自动估算' : `自动估算 ${kcal} kcal`;
    estimateHint.textContent = kcal == null
      ? '填写时长后按净消耗估算'
      : `估算 ${kcal} kcal（${exerciseLabel(typeSelect.value, intensityValue())} · ${minutesInput.value} 分钟 · 净消耗）`;
  };

  /** 选中类型有档位才出现下拉；每次按新类型重算默认档位，不留上一个类型的档位。 */
  const syncIntensity = () => {
    clear(intensitySlot);
    intensitySelect = null;
    const list = intensitiesOf(typeSelect.value);
    if (!list.length) return;
    const select = el('select', { className: 'select' },
      list.map((item) => el('option', { value: item.value, text: item.label })),
    );
    select.value = rememberedIntensity(typeSelect.value) || defaultIntensityOf(typeSelect.value);
    select.addEventListener('change', () => {
      rememberIntensity(typeSelect.value, select.value);
      refreshEstimate();
    });
    intensitySelect = select;
    intensitySlot.appendChild(el('label', { className: 'field intensity-field' },
      el('span', { className: 'field__label', text: '强度 / 配速' }), select));
  };

  typeSelect.addEventListener('change', () => { syncIntensity(); refreshEstimate(); });
  minutesInput.addEventListener('input', refreshEstimate);
  const draft = options.draft || {};
  if (draft.type) typeSelect.value = draft.type;
  for (const [name, field] of Object.entries({ minutes: minutesInput, kcal: kcalInput, note: noteInput })) {
    field.value = draft[name] ?? '';
    field.addEventListener('input', () => { draft[name] = field.value; });
  }
  typeSelect.addEventListener('change', () => { draft.type = typeSelect.value; });
  syncIntensity();
  refreshEstimate();

  const saveBtn = el('button', { className: 'btn btn--primary btn--block', text: '保存运动' });
  saveBtn.addEventListener('click', async () => {
    if (saveBtn.disabled) return;
    const minutes = Number(minutesInput.value);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 600) {
      toast('时长请填写 1~600 分钟', 'error');
      minutesInput.focus();
      return;
    }
    const auto = estimate();
    const manual = kcalInput.value === '' ? null : Number(kcalInput.value);
    const kcalBurned = Number.isFinite(manual) ? Math.max(0, Math.round(manual)) : (auto == null ? 0 : auto);
    saveBtn.disabled = true;
    try {
      await logExercise({
        date,
        type: typeSelect.value,
        minutes,
        kcalBurned,
        note: noteInput.value.trim() || undefined,
        intensity: intensityValue() || undefined,
      });
      options.onSaved?.();
      toast('运动已记录', 'ok');
      if (typeof options.onMutated === 'function') options.onMutated();
      await window.HMS.refresh();
    } catch (err) {
      toast(`保存失败：${err && err.message ? err.message : err}`, 'error');
    } finally {
      saveBtn.disabled = false;
    }
  });

  root.appendChild(el('div', { className: 'card col' },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '记录运动' }),
      el('div', { className: 'muted', text: fmtDateCN(date) }),
    ),
    el('label', { className: 'field type-field' }, el('span', { className: 'field__label', text: '类型' }), typeSelect),
    intensitySlot,
    el('div', { className: 'grid-2' },
      el('label', { className: 'field' }, el('span', { className: 'field__label', text: '时长 (分钟)' }), minutesInput),
      el('label', { className: 'field' }, el('span', { className: 'field__label', text: '消耗 (kcal)' }), kcalInput),
    ),
    estimateHint,
    el('label', { className: 'field' }, el('span', { className: 'field__label', text: '备注' }), noteInput),
    saveBtn,
  ));

  const exercises = Array.isArray(summary.exercises) ? summary.exercises : [];
  // 今日合计：countUp 先把终值同步写进 DOM（滚动只是视觉层），降级时就是一个静态数字。
  const burnedNode = el('span', { className: 'stat__value', text: fmtKcal(summary.burned) });
  countUp(burnedNode, 0, summary.burned, fmtKcal);
  const totalCard = el('div', { className: 'card col' },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '今日合计' }),
      el('div', { className: 'stat__line' },
        burnedNode,
        el('span', { className: 'stat__unit', text: 'kcal' }),
      ),
    ),
  );
  // 汇总图形：按运动种类分布的细圆角条形 + 图例。
  // 条形是纯图形层（aria-hidden），文字信息由图例和「共 N 次」那一行承担。
  const distribution = exerciseDistribution(exercises);
  if (distribution.length) {
    const totalKcal = distribution.reduce((sum, entry) => sum + entry.kcal, 0);
    const share = distribution.filter((entry) => entry.kcal > 0);
    totalCard.appendChild(el('div', { className: 'ex-summary' },
      share.length
        ? el('div', { className: 'ex-summary__bar', attr: { 'aria-hidden': 'true' } },
          share.map((entry, index) => el('span', {
            className: `ex-summary__seg ex-summary__seg--${(index % SUMMARY_SHADES) + 1}`,
            style: { width: `${((entry.kcal / totalKcal) * 100).toFixed(2)}%` },
          })),
        )
        : null,
      el('div', { className: 'ex-summary__legend' },
        distribution.map((entry, index) => el('span', { className: 'ex-summary__chip' },
          el('span', { className: `ex-summary__dot ex-summary__dot--${(index % SUMMARY_SHADES) + 1}` }),
          el('span', { className: 'ex-summary__chip-text', text: `${entry.label} ${fmtKcal(entry.kcal)}` }),
        )),
      ),
      el('div', { className: 'muted ex-summary__meta', text: `共 ${exercises.length} 次 · ${distribution.length} 种运动` }),
    ));
  }
  root.appendChild(totalCard);

  const listCard = el('div', { className: 'card' },
    el('div', { className: 'card__head' },
      el('div', { className: 'card__title', text: '今日记录' }),
      el('div', { className: 'muted', text: `${exercises.length} 条` }),
    ),
  );
  if (!exercises.length) {
    listCard.appendChild(emptyState('今天还没有运动记录', '填一条', () => minutesInput.focus()));
  } else {
    const list = el('div', { className: 'list' });
    for (const item of exercises.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))) {
      // 类型标签按 EXERCISE_TYPES 查，旧记录里的 walk/jog/bike… 仍然显示中文。
      // 名字行只放「类型 · 时长」，档位挪到辅助行（强度：…），避免一行里同一个词出现两次。
      const typeLabel = exerciseLabel(item.type, '');
      const minutes = Number(item.minutes);
      const minutesText = Number.isFinite(minutes) && minutes > 0
        ? `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} 分钟`
        : '';
      const createdAt = Number(item.createdAt);
      const metaText = [
        intensityName(item.type, item.intensity) ? `强度：${intensityName(item.type, item.intensity)}` : '',
        Number.isFinite(createdAt) && createdAt > 0 ? fmtTime(createdAt) : '',
        item.note ? String(item.note) : '',
      ].filter(Boolean).join(' · ');
      const headline = minutesText ? `${typeLabel} · ${minutesText}` : typeLabel;
      const del = el('button', { className: 'btn btn--ghost btn--sm btn--danger', text: '删除' });
      del.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: '删除这条运动记录？',
          message: headline,
          okText: '删除',
        });
        if (!ok) return;
        try {
          await deleteExercise(item.id);
          toast('已删除', 'ok');
          if (typeof options.onMutated === 'function') options.onMutated();
          await window.HMS.refresh();
        } catch (err) {
          toast(`删除失败：${err && err.message ? err.message : err}`, 'error');
        }
      });
      // 一条记录 = 模式图（装饰）+ 名字/时长 + 醒目消耗量 + 辅助行 + 删除。
      list.appendChild(el('div', {
        className: 'list__item ex-item',
        attr: { 'data-type': String(item.type || '') },
      },
        el('div', {
          className: 'ex-item__icon',
          attr: { 'data-icon': exerciseIconKey(item.type), 'aria-hidden': 'true' },
        }, exerciseIcon(item.type)),
        el('div', { className: 'list__item--main ex-item__body' },
          el('div', { className: 'ex-item__row' },
            el('div', { className: 'ex-item__name strong', text: headline }),
            el('div', { className: 'ex-item__kcal' },
              el('span', { className: 'ex-item__kcal-num', text: `−${burnedOfItem(item)}` }),
              el('span', { className: 'ex-item__kcal-unit', text: 'kcal' }),
            ),
          ),
          metaText ? el('div', { className: 'list__item--meta ex-item__meta', text: metaText }) : null,
        ),
        del,
      ));
    }
    listCard.appendChild(list);
  }
  root.appendChild(listCard);

  // 动效接线（与今日页 / 饮食页同一套）：卡片错峰入场（>50 张整批关掉）+ 页面作用域（点击手感）。
  staggerEnter(Array.from(root.childNodes || []).filter((node) => node.classList && node.classList.contains('card')), { stepMs: 40 });
  armPageMotion(root);
}