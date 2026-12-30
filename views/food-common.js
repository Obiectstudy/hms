import { el, openSheet, fmtKcal } from '../js/ui.js';
import { slotFromMinutes } from '../js/nutrition.js';
import { getSettings } from '../js/store.js';

export const SLOTS = [
  { value: 'breakfast', label: '早餐' },
  { value: 'lunch', label: '午餐' },
  { value: 'dinner', label: '晚餐' },
  { value: 'snack', label: '加餐' },
];
export function slotLabel(slot) {
  const hit = SLOTS.find((s) => s.value === slot);
  return hit ? hit.label : '餐次';
}

function numText(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  const r = Math.round(v * 10) / 10;
  if (!Number.isFinite(r)) return '';
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/** 目标行：`目标 600 kcal · 蛋白 45 g`（蛋白缺数据就不编，只留热量）。没有目标返回空串。 */
export function mealTargetText(target) {
  const kcal = Number(target && target.kcal);
  if (!Number.isFinite(kcal) || kcal <= 0) return '';
  const parts = [`目标 ${fmtKcal(kcal)} kcal`];
  if (target && target.proteinG != null) parts.push(`蛋白 ${numText(target.proteinG)} g`);
  return parts.join(' · ');
}

/** 对比行：`已记 520 / 目标 600 kcal`；没有目标就没有对比（snack / 降级时整块不渲染）。 */
export function mealRecordedText(recordedKcal, target) {
  const kcal = Number(target && target.kcal);
  if (!Number.isFinite(kcal) || kcal <= 0) return '';
  return `已记 ${fmtKcal(recordedKcal)} / 目标 ${fmtKcal(kcal)} kcal`;
}

/* ---------- 常吃套餐（SPEC §7 饮食：一键记入 + 存为套餐） ---------- */

/** 弹层里的小表单：只收一个套餐名，空名视为取消。title/hint 让整日套餐复用同一张表单。 */
export function askTemplateName(defaultName, { title = '存为套餐', hint = '存下来以后，在饮食页点一下就能把这份清单记入当天；同名套餐会被覆盖' } = {}) {
  const input = el('input', {
    className: 'input', type: 'text', value: String(defaultName || ''), placeholder: '例如：午餐套餐',
    attr: { maxlength: '20' },
  });
  return openSheet({
    title,
    content: el('div', { className: 'col' },
      el('div', { className: 'muted', text: hint }),
      el('label', { className: 'field' }, el('span', { className: 'field__label', text: '套餐名' }), input),
    ),
    actions: [{ text: '保存套餐', value: 'save', primary: true }, { text: '取消', value: null }],
  }).then((value) => (value === 'save' ? String(input.value || '').trim() : ''));
}

/**
 * 默认餐次：按用户设置的「作息偏移」整体后移判定。
 * 偏移为正 = 作息整体后移（新疆约 +2 小时）：10:30 的早饭不会被记成午餐。
 * minutesOfDay 只用于测试注入；不传则取当前时刻。
 */
export function defaultSlot(offsetMinutes = 0, minutesOfDay) {
  const now = new Date();
  const m = Number.isFinite(Number(minutesOfDay)) ? Number(minutesOfDay) : now.getHours() * 60 + now.getMinutes();
  return slotFromMinutes(m, Number.isFinite(Number(offsetMinutes)) ? Number(offsetMinutes) : 0);
}

/** 读作息偏移；设置读不到或字段缺失一律回落 0——不允许因为读设置失败而让"记饮食"中断。 */
export async function slotOffsetOf() {
  try {
    const s = await getSettings();
    const v = s ? Number(s.slotOffsetMinutes) : 0;
    return Number.isFinite(v) ? v : 0;
  } catch (err) {
    return 0;
  }
}

/** 条目在界面上的名字：脏记录（缺 name / 非字符串）不给 undefined，退化成空串。 */
export function itemLabel(item) {
  return item && typeof item === 'object' && typeof item.name === 'string' ? item.name.trim() : '';
}
