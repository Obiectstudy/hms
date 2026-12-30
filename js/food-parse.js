/**
 * 饮食本地解析纯函数层（B04）：
 * - 中文自然语言快录（如「两个鸡蛋、一杯牛奶、一个馒头」）
 * - 营养标签换算（每 100g vs 每份、kJ vs kcal、mg vs g 钠）
 * - 置信提示格式化（不虚构置信度）
 *
 * 硬约束：零 DOM、零网络、零存储；优先本地解析，未识别项如实列出供手填。
 */
import { round1, scaleFood } from './nutrition.js';
import { findFood, searchFoods, foodUnits } from './foods.js';

export const KJ_PER_KCAL = 4.184;

const CN_DIGIT = {
  零: 0, 一: 1, 壹: 1, 二: 2, 贰: 2, 两: 2, 俩: 2,
  三: 3, 叁: 3, 四: 4, 肆: 4, 五: 5, 伍: 5,
  六: 6, 陆: 6, 七: 7, 柒: 7, 八: 8, 捌: 8, 九: 9, 玖: 9,
};

const UNIT_FALLBACK_GRAMS = {
  克: 1, g: 1, G: 1, 毫升: 1, ml: 1, mL: 1, ML: 1,
  两: 50, 斤: 500, 公斤: 1000, 千克: 1000, kg: 1000,
  个: 60, 颗: 50, 只: 80, 枚: 50,
  杯: 250, 碗: 200, 盘: 250, 份: 200, 盒: 250, 瓶: 330, 听: 330, 罐: 330,
  片: 35, 根: 80, 条: 100, 块: 60, 勺: 15, 汤匙: 15, 茶匙: 5, 瓣: 20, 把: 30, 袋: 100, 包: 100,
};

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 解析中文或阿拉伯数字（支持「半」「十」「十二」「1.5」「两」）。 */
export function parseChineseNumber(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  if (s === '半') return 0.5;
  if (s === '一个半') return 1.5;
  if (s.endsWith('半') && s.length > 1) {
    const base = parseChineseNumber(s.slice(0, -1));
    return base != null ? base + 0.5 : null;
  }
  if (s === '十') return 10;
  if (s.includes('十')) {
    const [left, right] = s.split('十');
    const tens = left === '' ? 1 : (CN_DIGIT[left] ?? null);
    const ones = right === '' ? 0 : (CN_DIGIT[right] ?? null);
    if (tens == null || ones == null) return null;
    const total = tens * 10 + ones;
    return total > 0 ? total : null;
  }
  if (s in CN_DIGIT && CN_DIGIT[s] > 0) return CN_DIGIT[s];
  return null;
}

function splitPhrases(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, '、')
    .split(/[、,，;；+＋]+|\s+和\s+|\s+与\s+|\s+加\s+/)
    .flatMap((part) => part.trim().split(/(?<=[克g碗盘个颗只杯片根份盒瓶])\s+(?=[半一二两三四五六七八九十\d])|(?<=[^\s])和(?=半|[一二两三四五六七八九十\d])/))
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 匹配数量+单位+食物名，如「两个鸡蛋」「150g米饭」「一杯牛奶」。 */
const PHRASE_RE = /^([半一二两三四五六七八九十\d]+(?:\.\d+)?)\s*(千克|公斤|毫升|汤匙|茶匙|kg|mL|ML|ml|克|g|G|斤|个|颗|只|枚|杯|碗|盘|份|盒|瓶|听|罐|片|根|条|块|勺|瓣|把|袋|包)?\s*(?:的)?\s*(.+)$/;
const SUFFIX_RE = /^(.+?)\s*([半一二两三四五六七八九十\d]+(?:\.\d+)?)\s*(千克|公斤|毫升|汤匙|茶匙|kg|mL|ML|ml|克|g|G|斤|个|颗|只|枚|杯|碗|盘|份|盒|瓶|听|罐|片|根|条|块|勺|瓣|把|袋|包)$/;

function unitGramsFor(food, unitName) {
  if (unitName === '克' || unitName === 'g' || unitName === 'G' || unitName === '毫升' || unitName === 'ml' || unitName === 'mL' || unitName === 'ML') {
    return { grams: 1, matchedUnit: unitName };
  }
  if (unitName === '两') return { grams: 50, matchedUnit: '两' };
  if (unitName === '斤') return { grams: 500, matchedUnit: '斤' };
  if (unitName === '公斤' || unitName === '千克' || unitName === 'kg') return { grams: 1000, matchedUnit: 'kg' };
  const units = food ? foodUnits(food) : [];
  if (unitName && units.length) {
    const exact = units.find((u) => u.name.includes(unitName));
    if (exact) return { grams: exact.grams, matchedUnit: exact.name };
  }
  if (!unitName && units.length) {
    return { grams: units[0].grams, matchedUnit: units[0].name };
  }
  const fallback = unitName ? UNIT_FALLBACK_GRAMS[unitName] : (units[0]?.grams ?? 100);
  return { grams: fallback || 100, matchedUnit: unitName || '份' };
}

/**
 * 解析中文自然语言餐次文本：
 * 返回 { items: MealItem[], unrecognized: Array<{ raw, name, count, unit }> }。
 * 未识别的食物不虚构热量，交由界面提示用户手动搜索或填营养标签。
 */
export function parseChineseMealText(input) {
  const phrases = splitPhrases(input);
  const items = [];
  const unrecognized = [];

  for (const raw of phrases) {
    let count = 1;
    let unit = '';
    let name = raw;

    const m1 = PHRASE_RE.exec(raw);
    const m2 = !m1 ? SUFFIX_RE.exec(raw) : null;
    if (m1) {
      const parsedCount = parseChineseNumber(m1[1]);
      if (parsedCount != null) {
        count = parsedCount;
        unit = m1[2] || '';
        name = m1[3].trim();
      }
    } else if (m2) {
      const parsedCount = parseChineseNumber(m2[2]);
      if (parsedCount != null) {
        name = m2[1].trim();
        count = parsedCount;
        unit = m2[3] || '';
      }
    }

    if (!name) continue;
    const food = findFood(name) || searchFoods(name, 1)[0] || null;
    if (!food) {
      unrecognized.push({ raw, name, count, unit });
      continue;
    }
    const { grams: perUnit, matchedUnit } = unitGramsFor(food, unit);
    const grams = Math.max(1, Math.min(2000, Math.round(count * perUnit)));
    const scaled = scaleFood(food.per100g || {}, grams);
    const item = {
      name: food.name,
      grams,
      kcal: scaled.kcal,
      carb: scaled.carb,
      protein: scaled.protein,
      fat: scaled.fat,
      foodId: food.id,
      parsedSource: 'text',
      portionLabel: `${count}${unit || '份'}（约 ${matchedUnit}）`,
      rawPhrase: raw,
    };
    if (food.per100g?.fiber != null) item.fiber = scaled.fiber;
    if (food.per100g?.sodium != null) item.sodium = scaled.sodium;
    items.push(item);
  }

  return { items, unrecognized };
}

/**
 * 营养标签换算（纯本地）：
 * 区分每 100g / 每份、kJ / kcal、mg / g 钠。
 * 不虚构缺失项；遇到负数、零份重或与 4/4/9 明显冲突时返回中文 warnings。
 */
export function parseNutritionLabel({
  name = '',
  basis = 'per100g',
  servingGrams = 100,
  intakeGrams,
  energyValue,
  energyUnit = 'kcal',
  carb,
  protein,
  fat,
  fiber,
  sodium,
  sodiumUnit = 'mg',
} = {}) {
  const warnings = [];
  const labelName = String(name || '').trim() || '标签食物';
  const isPerServing = basis === 'perServing';
  const baseGrams = isPerServing ? num(servingGrams) : 100;
  if (!(baseGrams > 0)) {
    return { ok: false, error: '每份克数必须大于 0', warnings };
  }
  const rawEnergy = energyValue === '' || energyValue == null ? NaN : Number(energyValue);
  if (!Number.isFinite(rawEnergy) || rawEnergy < 0) {
    return { ok: false, error: '请填写有效的能量数值', warnings };
  }
  const kcalBase = energyUnit === 'kJ' ? rawEnergy / KJ_PER_KCAL : rawEnergy;
  const factor = 100 / baseGrams;

  const optionalNum = (v) => {
    if (v === '' || v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const carbBase = optionalNum(carb) ?? 0;
  const proteinBase = optionalNum(protein) ?? 0;
  const fatBase = optionalNum(fat) ?? 0;
  const fiberBase = optionalNum(fiber);
  const sodiumRaw = optionalNum(sodium);
  const sodiumMgBase = sodiumRaw == null ? null : (sodiumUnit === 'g' ? sodiumRaw * 1000 : sodiumRaw);

  const per100g = {
    kcal: Math.round(kcalBase * factor),
    carb: round1(carbBase * factor),
    protein: round1(proteinBase * factor),
    fat: round1(fatBase * factor),
  };
  if (fiberBase != null) per100g.fiber = round1(fiberBase * factor);
  if (sodiumMgBase != null) per100g.sodium = round1(sodiumMgBase * factor);

  const macroKcal = per100g.carb * 4 + per100g.protein * 4 + per100g.fat * 9;
  if (macroKcal > 0 && per100g.kcal > 0) {
    const diffRatio = Math.abs(macroKcal - per100g.kcal) / Math.max(per100g.kcal, 30);
    if (diffRatio > 0.3) {
      warnings.push(`标签能量（${per100g.kcal} kcal/100g）与三大宏量估算（${Math.round(macroKcal)} kcal/100g）偏差较大，请核对单位是否为 kJ/kcal`);
    }
  }
  if (per100g.carb + per100g.protein + per100g.fat > 102) {
    warnings.push('每 100g 碳水+蛋白+脂肪合计超过 100g，请核对是否误填了整份数值');
  }

  const grams = Math.max(1, Math.min(2000, Math.round(num(intakeGrams, isPerServing ? baseGrams : 100) || 100)));
  const scaled = scaleFood(per100g, grams);
  const item = {
    name: labelName,
    grams,
    kcal: scaled.kcal,
    carb: scaled.carb,
    protein: scaled.protein,
    fat: scaled.fat,
    parsedSource: 'label',
  };
  if (per100g.fiber != null) item.fiber = scaled.fiber;
  if (per100g.sodium != null) item.sodium = scaled.sodium;

  return {
    ok: true,
    item,
    per100g,
    warnings,
    basisSummary: `${isPerServing ? `每份 ${baseGrams}g` : '每 100g'} · ${energyUnit === 'kJ' ? `${rawEnergy} kJ ≈ ${Math.round(kcalBase)} kcal` : `${Math.round(kcalBase)} kcal`}${sodiumMgBase != null ? ` · 钠 ${round1(sodiumMgBase)} mg` : ''}`,
  };
}

/** 可编辑置信/来源提示：仅展示真实来源，绝不虚构置信度分数。 */
export function formatConfidenceHint(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.confidence === 'high') return 'AI 识别 · 置信较高（仍建议核对份量）';
  if (item.confidence === 'medium') return 'AI 识别 · 置信中等（建议核对菜名与克数）';
  if (item.confidence === 'low') return 'AI 识别 · 置信偏低（请重点核对）';
  if (item.parsedSource === 'label') return '按营养标签换算';
  if (item.parsedSource === 'text') return '本地文字解析（请核对克数与单位）';
  return '';
}
