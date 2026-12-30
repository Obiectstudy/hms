import { el, toast, fmtKcal, fmt1 } from '../js/ui.js';
import { round1, scaleFood as scalePer100g } from '../js/nutrition.js';
import * as foodsLib from '../js/foods.js';

// 已有条目改克数时按原比例缩放：库值已在识别/添加时算好，这里不重新查库。
export function rescaleItem(item, grams) {
  const next = Math.max(1, Math.min(2000, Math.round(Number(grams) || 0)));
  const ratio = Number(item.grams) > 0 ? next / Number(item.grams) : 0;
  const out = { ...item, grams: next };
  for (const key of ['kcal', 'carb', 'protein', 'fat', 'fiber', 'sodium']) {
    if (item[key] == null) continue;
    const scaled = Number(item[key]) * ratio;
    out[key] = key === 'kcal' ? Math.round(scaled) : round1(scaled);
  }
  return out;
}

function clampGrams(value) {
  return Math.max(1, Math.min(2000, Math.round(Number(value) || 0)));
}

/* ---------- 份量单位（数据层 foodUnits + 旧 unit 字段） ---------- */

// 目测参考：没有厨房秤时的兜底口径，单位层与保存条目层共用同一句文案。
export const PORTION_REF_TEXT = '1 拳 ≈ 150g · 1 掌心 ≈ 100g · 1 汤匙 ≈ 15g';
// 拍照前的可选提示（B）：画面里放个参照物，模型才有把「一碗」折算成克数的锚。
export const PHOTO_REF_HINT = '放一个参照物（手掌 / 饭碗 / 硬币）能提高估重准确度';
// 克数离常用份量超过这个比例就不给「≈1 碗」参照，避免误导。
const UNIT_HINT_TOLERANCE = 0.15;

/** 单位归一化：缺 name 或克数非正的脏数据直接丢掉，界面不因数据层扩展而报错。 */
function normalizeUnits(list) {
  const out = [];
  const seen = new Set();
  for (const unit of Array.isArray(list) ? list : []) {
    if (!unit) continue;
    const grams = Math.round(Number(unit.grams));
    const name = String(unit.name == null ? '' : unit.name).trim();
    if (!name || !Number.isFinite(grams) || grams <= 0) continue;
    const key = `${name}|${grams}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, grams: clampGrams(grams) });
  }
  return out;
}

/**
 * 份量单位清单。优先数据层 foodUnits(food)；并行扩展尚未落地（或它抛错）时
 * 按同一签名退化到旧字段 unit，保证视图层不因数据侧中间状态整页白屏。
 */
export function unitsOf(food) {
  if (!food) return [];
  if (typeof foodsLib.foodUnits === 'function') {
    try {
      return normalizeUnits(foodsLib.foodUnits(food));
    } catch {
      /* 数据层脏数据不该炸界面，继续走旧字段 */
    }
  }
  return normalizeUnits(Array.isArray(food.units) ? food.units : [food.unit]);
}

export function foodById(id) {
  if (!id || !Array.isArray(foodsLib.FOODS)) return null;
  return foodsLib.FOODS.find((food) => food && food.id === id) || null;
}

/** 克数接近某个常用份量（±15%）时才返回「≈1 碗」；否则返回空串。 */
export function unitHintFor(grams, units) {
  const value = Number(grams);
  if (!Number.isFinite(value) || value <= 0) return '';
  let best = null;
  let bestDiff = Infinity;
  for (const unit of Array.isArray(units) ? units : []) {
    const unitGrams = Number(unit && unit.grams);
    if (!Number.isFinite(unitGrams) || unitGrams <= 0) continue;
    const diff = Math.abs(value - unitGrams) / unitGrams;
    if (diff <= UNIT_HINT_TOLERANCE && diff < bestDiff) {
      best = unit;
      bestDiff = diff;
    }
  }
  return best ? `≈${best.name}` : '';
}

/** 已保存条目：能按 foodId 对上库内食物且克数接近某个单位时给参照，取不到就不显示。 */
export function itemUnitHint(item) {
  const food = foodById(item && item.foodId);
  if (!food) return '';
  return unitHintFor(item.grams, unitsOf(food));
}

/** 搜索行主单位文案：`1 碗 ≈ 200g`；无单位返回空串。 */
export function mainUnitText(food) {
  const unit = unitsOf(food)[0];
  return unit ? `${unit.name} ≈ ${unit.grams}g` : '';
}

/**
 * 份量 chip 排：点一下把克数填成该单位并刷新预览，选中态用品牌色。
 * 没有单位时返回 null（调用方不渲染 chip 区，退化为纯克数输入）。
 */
export function renderUnitChips({ units, lastGrams, grams, onChange } = {}) {
  const list = normalizeUnits(units);
  const last = Number(lastGrams) > 0 ? clampGrams(lastGrams) : 0;
  if (!list.length) return null;

  const buttons = [];
  const activate = (key) => {
    for (const btn of buttons) {
      const on = btn.dataset.key === key;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  };
  const choose = (key, value) => {
    if (grams) grams.value = String(value);
    activate(key);
    if (typeof onChange === 'function') onChange();
  };
  const row = el('div', { className: 'portion-units chips' });

  list.forEach((unit, index) => {
    const btn = el('button', {
      className: 'portion-chip portion-chip--unit',
      type: 'button',
      dataset: { key: `unit-${index}`, grams: unit.grams },
      attr: { 'aria-label': `${unit.name}，${unit.grams} 克`, 'aria-pressed': 'false' },
      onClick: () => choose(`unit-${index}`, unit.grams),
    },
      el('span', { className: 'portion-chip__name', text: unit.name }),
      el('span', { className: 'portion-chip__g', text: `${unit.grams}g` }),
    );
    buttons.push(btn);
    row.appendChild(btn);
  });

  const quick = el('button', {
    className: 'portion-chip portion-chip--quick',
    type: 'button',
    dataset: { key: 'quick-100', grams: 100 },
    attr: { 'aria-label': '100 克', 'aria-pressed': 'false' },
    onClick: () => choose('quick-100', 100),
  }, el('span', { text: '100g' }));
  buttons.push(quick);
  row.appendChild(quick);

  if (last) {
    const lastBtn = el('button', {
      className: 'portion-chip portion-chip--last',
      type: 'button',
      dataset: { key: 'last', grams: last },
      attr: { 'aria-label': `上次 ${last} 克`, 'aria-pressed': 'false' },
      onClick: () => choose('last', last),
    }, el('span', { text: `上次 ${last}g` }));
    buttons.push(lastBtn);
    row.appendChild(lastBtn);
  }

  // 初始/实时选中态：克数与某颗 chip 完全一致才高亮，不替用户猜单位。
  const sync = () => {
    const value = Number(grams && grams.value);
    const hit = buttons.find((btn) => Number(btn.dataset.grams) === value);
    activate(hit ? hit.dataset.key : null);
  };
  sync();
  return { node: row, sync };
}

/**
 * 份量详情面板：食物名 + 单位 chip + 克数输入 + 实时营养预览 + 目测参考。
 * onSubmit(item) 由调用方接到「加入清单 / 就用这道菜」的收尾（关闭弹层等）。
 */
export function renderPortionDetail(food, options = {}) {
  const baseItem = options.baseItem || null;
  const defaultGrams = Number(options.grams) > 0 ? clampGrams(options.grams) : pickDefaultGrams(food);
  const grams = el('input', {
    className: 'input', type: 'number', inputmode: 'decimal', min: '1', max: '2000', step: '1',
    value: String(defaultGrams), attr: { 'aria-label': `${food.name} 克数` },
  });
  const preview = el('div', { className: 'muted portion-preview' });
  const itemAt = (value) => (baseItem ? rescaleItem(baseItem, value) : scaleFood(food, value));
  const updatePreview = () => {
    const item = itemAt(grams.value);
    // 纤维只在条目真有数据时追加：缺数据不显示，也不写「膳食纤维 0g」。
    preview.textContent = `${fmtKcal(item.kcal)} kcal · 碳水 ${fmt1(item.carb)}g · 蛋白质 ${fmt1(item.protein)}g · 脂肪 ${fmt1(item.fat)}g${fiberPreviewSuffix(item)}${item.sodium != null ? ' · 钠 ' + fmt1(item.sodium) + ' mg' : ''}`;
  };
  const chipRow = renderUnitChips({
    units: unitsOf(food),
    lastGrams: baseItem && baseItem.grams,
    grams,
    onChange: updatePreview,
  });
  grams.addEventListener('input', () => {
    updatePreview();
    if (chipRow) chipRow.sync();
  });
  updatePreview();

  const submit = (callback) => {
    const value = Number(grams.value);
    if (!Number.isFinite(value) || value <= 0) {
      toast('请填写克数', 'error');
      return;
    }
    if (typeof callback === 'function') callback(itemAt(value));
  };

  return el('div', { className: 'col portion-detail' },
    el('div', { className: 'row row--between portion-heading' },
      el('div', { className: 'row' },
        el('span', { className: 'strong', text: food.name }),
        isDish(food) ? el('span', { className: 'pill pill--dish', text: '菜' }) : null,
      ),
      el('span', { className: 'muted', text: `每 100g ${fmtKcal(food.per100g && food.per100g.kcal)} kcal` }),
    ),
    food.aiEstimated ? el('div', { className: 'muted' },
      el('span', { className: 'pill pill--warn', text: 'AI 估算' }),
      ' ' + (food.assumption || '按常见做法估算') + ' · 仅供参考，请核对用量。',
    ) : null,
    chipRow ? chipRow.node : null,
    el('label', { className: 'field' }, el('span', { className: 'field__label', text: '克数' }), grams),
    preview,
    options.onEdit ? el('button', { className: 'btn btn--ghost btn--sm', text: '修改每 100 g 营养值', onClick: () => options.onEdit(grams.value) }) : null,
    el('div', { className: 'portion-ref', text: PORTION_REF_TEXT }),
    el('div', { className: 'portion-actions' },
      options.onNext ? el('button', { className: 'btn btn--ghost', text: '加入并继续', onClick: () => submit(options.onNext) }) : null,
      el('button', { className: 'btn btn--primary', text: options.dishMode ? '就用这道菜' : '加入清单', onClick: () => submit(options.onSubmit) }),
    ),
  );
}

// 复合菜在数据侧用 kind === 'dish' 标记（另一人并行补数据，字段可能暂时缺失）。
// 判定只认这一个字段：缺失 / 其它值一律按原料处理，不抛错。
export function isDish(food) {
  return Boolean(food && food.kind === 'dish');
}

/** 整份克数：优先第一个常用单位（1 盘 ≈ 300g），缺省 200g。 */
export function defaultDishGrams(food) {
  const unit = unitsOf(food)[0];
  return unit ? clampGrams(unit.grams) : 200;
}

/** 选中食物时份量框默认值：菜品按整份算，原料沿用首个单位或 100g。 */
export function pickDefaultGrams(food) {
  const unit = unitsOf(food)[0];
  if (unit) return clampGrams(unit.grams);
  return isDish(food) ? 200 : 100;
}

/** 搜索结果排序：菜品整体前置，两组内保持库内相对顺序。 */
export function orderFoodsForPick(foods) {
  const list = Array.isArray(foods) ? foods.filter(Boolean) : [];
  return [...list.filter(isDish), ...list.filter((food) => !isDish(food))];
}

// 每 100g 数值换算到实际克数（计算统一走 nutrition.scaleFood，避免两套公式漂移）。
function scaleFood(food, grams) {
  const g = clampGrams(grams);
  const p = (food && food.per100g) || {};
  const scaled = scalePer100g(p, g);
  const item = {
    // 缺名字的食物（自定义 / 脏数据）不能把 undefined 漏进条目：渲染层会显示 undefined 字面量
    name: typeof food.name === 'string' ? food.name : '',
    grams: g,
    kcal: scaled.kcal,
    carb: scaled.carb,
    protein: scaled.protein,
    fat: scaled.fat,
    foodId: food.id,
  };
  if (food.aiEstimated) item.aiEstimated = true;
  if (p.fiber != null) item.fiber = scaled.fiber;
  if (p.sodium != null) item.sodium = scaled.sodium;
  return item;
}

/** 整份合并：把清单里的全部条目换成选中的这一道菜（保留数组引用，调用方原地替换）。 */
export function mergeToDish(items, food, grams) {
  const current = Array.isArray(items) ? items : [];
  if (!food) return current.map((item) => ({ ...item }));
  const g = Number(grams) > 0 ? clampGrams(grams) : defaultDishGrams(food);
  return [scaleFood(food, g)];
}

export function mergeConfirmMessage(itemCount, food) {
  const name = food && food.name ? food.name : '这道菜';
  return `当前 ${Math.max(0, Number(itemCount) || 0)} 项将被替换成「${name}」`;
}

/**
 * 替换条目：用户手选了一个新食物，把这一项换成它。
 * 克数沿用「修改」面板里的当前值；越界（<1 或 >2000）时回落到新食物的默认份量。
 * 营养按新食物的每 100g 重算，name/foodId 跟着换，confidence 记手选的「高」；
 * note 等其它字段原样保留（新食物缺 fiber/sodium 就不继承旧值，免得张冠李戴）。
 * 注：替换成手选食物后**不写 confidence**——那个字段表达的是「AI 识别的可信度」，
 * 手工挑选没有识别过程，标一个置信度反而是噪音；同时数据层白名单（js/pure.js 的 CONFIDENCE）
 * 只收 high/medium/low，写「高」会在归一化时被滤掉，等于两处都不一致。
 */
export function replaceMealItem(item, food, grams) {
  const base = item && typeof item === 'object' ? item : {};
  const value = Number(grams);
  const keep = Number.isFinite(value) && value >= 1 && value <= 2000 ? clampGrams(value) : pickDefaultGrams(food);
  const merged = { ...base, ...scaleFood(food, keep) };
  delete merged.confidence;
  if (!food.aiEstimated) delete merged.aiEstimated;
  const per100g = (food && food.per100g) || {};
  if (per100g.fiber == null) delete merged.fiber;
  if (per100g.sodium == null) delete merged.sodium;
  return merged;
}

/* ---------- 膳食纤维（SPEC §7 饮食：只显示摄取量，不设每日目标） ---------- */

/**
 * 条目的纤维算不算「有数据」：null / 缺省 = 不知道，0 是「确实为 0」。
 * 不知道就不显示 —— 把缺数据显示成「纤 0」等于替食物库撒谎；
 * 非数字（手改过的脏库）同样算不知道，Number('abc') 之类折成 0 也是假数据。
 */
export function hasFiber(item) {
  if (!item || typeof item !== 'object' || item.fiber == null) return false;
  return Number.isFinite(Number(item.fiber));
}

/** 条目行 meta 的纤维片段：` / 纤 6.2`；没有数据返回空串（不是 ` / 纤 0`）。 */
export function fiberMetaSuffix(item) {
  return hasFiber(item) ? ` / 纤 ${fmt1(item.fiber)}` : '';
}

/** 营养预览的纤维片段：` · 膳食纤维 6.2g`；没有数据返回空串。 */
export function fiberPreviewSuffix(item) {
  return hasFiber(item) ? ` · 膳食纤维 ${fmt1(item.fiber)}g` : '';
}

/**
 * 汇总纤维：只累加已知值，并把「有多少条缺数据」一起带出来。
 * known = 0 时 value 是 null —— 界面据此说「暂无数据」，而不是报一个看起来像
 * 「一点纤维都没吃」的 0。total 只数对象条目，半截写入的脏记录不算一项。
 */
export function fiberTotals(items) {
  let total = 0;
  let known = 0;
  let sum = 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    total += 1;
    if (!hasFiber(item)) continue;
    known += 1;
    sum += Number(item.fiber);
  }
  return { value: known > 0 ? round1(sum) : null, known, total, missing: total - known };
}

/**
 * 汇总处的一句话：`6.2 g（部分食物无数据）` / `6.2 g` / `暂无数据`。
 * 这一天一条条目都没有时返回空串：整行不渲染，比写一个「暂无数据」占位干净。
 */
export function fiberSummaryText(totals) {
  const t = totals || {};
  const total = Number(t.total) || 0;
  const known = Number(t.known) || 0;
  if (!total) return '';
  if (!known) return '暂无数据';
  return `${fmt1(t.value)} g${Number(t.missing) > 0 ? '（部分食物无数据）' : ''}`;
}

/** 每餐小计（「午餐 · 620 kcal」那一行）的纤维片段：一条数据都没有就什么都不加。 */
export function fiberSubtotalSuffix(items) {
  const t = fiberTotals(items);
  if (!t.known) return '';
  return ` · 纤 ${fmt1(t.value)}${t.missing > 0 ? '（部分食物无数据）' : ''}`;
}
