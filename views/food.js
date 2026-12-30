import { el, clear, toast, openSheet, confirmDialog, emptyState, fmtKcal, fmt1, fmtDateCN, bar, armPageMotion, staggerEnter, countUp } from '../js/ui.js';
import * as nutritionApi from '../js/nutrition.js';
import { localDateStr, parseDateStr, sumItems } from '../js/nutrition.js';
import * as storeApi from '../js/store.js';
import { getSettings, getGoals, daySummary, logMeal, getMealTemplates, saveMealTemplate, saveDayTemplate, deleteMealTemplate, recentFoodItems, getFoodCorrections, saveFoodCorrections, getVisionPrefs, saveVisionPrefs, currentAccount } from '../js/store.js';
import { calorieComparison } from '../js/pure.js';
import { parseChineseMealText, parseNutritionLabel } from '../js/food-parse.js';
import { fileToDataUrl, analyzeFoodPhoto, MODEL_CANDIDATES } from '../js/vision.js';
import { getDbName } from '../js/db.js';
import { SLOTS, slotLabel, askTemplateName, defaultSlot, slotOffsetOf, itemLabel } from './food-common.js';
import { rescaleItem, PHOTO_REF_HINT, fiberMetaSuffix, fiberTotals, fiberSummaryText, fiberSubtotalSuffix } from './food-portion.js';
import { openPickFoodSheet } from './food-picker.js';
import { openDraftSheet } from './food-draft.js';
import { confirmRemoveItem, confirmRemoveMeal, renderMealCard } from './food-meals.js';

// 保持原有页面模块的公开接口。
export { mealTargetText, mealRecordedText, defaultSlot } from './food-common.js';
export { PORTION_REF_TEXT, PHOTO_REF_HINT, unitsOf, unitHintFor, itemUnitHint, renderPortionDetail, isDish, defaultDishGrams, pickDefaultGrams, orderFoodsForPick, mergeToDish, mergeConfirmMessage, replaceMealItem, hasFiber, fiberMetaSuffix, fiberPreviewSuffix, fiberTotals, fiberSummaryText, fiberSubtotalSuffix } from './food-portion.js';
export { recentToFood, renderPickRow, recentNamesForBoost } from './food-picker.js';
export { openDraftSheet } from './food-draft.js';

const go = (hash) => window.HMS.navigate(hash);

// 跳转识别设置时暂存未保存草稿（按账号+日期隔离），返回饮食页后自动恢复。
const DRAFT_STASH_KEY = 'hms.food.pendingDraft';
let memoryDraftStash = null;

function validDateStr(v) {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

export function visionSettingsHash(date) {
  const qs = validDateStr(date) ? `&date=${encodeURIComponent(date)}` : '';
  return `#/settings?section=vision&returnTo=food${qs}`;
}

export function stashFoodDraft({ accountId, date, slot, items, source = 'manual' }) {
  if (!Array.isArray(items) || !items.length || !validDateStr(date)) return;
  const payload = { accountId: accountId || 'default', date, slot: slot || 'snack', source, items: items.map((i) => ({ ...i })), savedAt: Date.now() };
  memoryDraftStash = payload;
  try { globalThis.sessionStorage?.setItem(DRAFT_STASH_KEY, JSON.stringify(payload)); } catch { /* 内存兜底 */ }
}

export function takeFoodDraft({ accountId, date }) {
  let raw = memoryDraftStash;
  if (!raw) {
    try {
      const txt = globalThis.sessionStorage?.getItem(DRAFT_STASH_KEY);
      if (txt) raw = JSON.parse(txt);
    } catch { raw = null; }
  }
  if (!raw || typeof raw !== 'object') return null;
  if ((raw.accountId || 'default') !== (accountId || 'default')) return null;
  if (date && raw.date !== date) return null;
  memoryDraftStash = null;
  try { globalThis.sessionStorage?.removeItem(DRAFT_STASH_KEY); } catch { /* 忽略 */ }
  return Array.isArray(raw.items) && raw.items.length ? raw : null;
}

// 常吃套餐的 chip 上限：横条只放一屏，超出的靠删除旧套餐腾位置。
export const MAX_TEMPLATE_CHIPS = 6;
// 整日套餐至少要覆盖 2 餐：早餐 + 午餐才叫「这一天」。
const MIN_DAY_TEMPLATE_MEALS = 2;

function shiftDate(dateStr, delta) {
  const d = parseDateStr(dateStr);
  d.setDate(d.getDate() + delta);
  return localDateStr(d);
}

/* ---------- 该餐目标（用户决策：目标要落到每一餐） ---------- */

/** 每日目标载入守卫（与 dashboard 同口径）：接口未落地 / 读库抛错 → null。fetcher 只用于测试注入。 */
export async function dailyTargetsOrNull(fetcher) {
  const load = typeof fetcher === 'function'
    ? fetcher
    : (typeof storeApi.currentDailyTargets === 'function' ? () => storeApi.currentDailyTargets() : null);
  if (!load) return null;
  try {
    return await load();
  } catch (error) {
    if (typeof console !== 'undefined') console.warn('[HMS] 每日目标不可用：', error);
    return null;
  }
}

/**
 * 该餐目标：接口未落地 / slot 非法 / 目标脏值 → null（调用方整行不渲染，不写 0 或 —）。
 * 'snack'（加餐）不在分配表里，接口本身就返回 null —— 这里不替它编一个数。
 */
export function mealTargetOf(targets, slot) {
  if (typeof nutritionApi.mealTargetsOf !== 'function') return null;
  try {
    const t = nutritionApi.mealTargetsOf(targets, slot);
    if (!t || typeof t !== 'object') return null;
    const kcal = Number(t.kcal);
    if (!Number.isFinite(kcal) || kcal <= 0) return null;
    const proteinG = Number(t.proteinG);
    return { kcal, proteinG: Number.isFinite(proteinG) && proteinG > 0 ? proteinG : null };
  } catch (error) {
    return null;
  }
}

/** 只渲染前 6 个；脏数据（缺 name）直接丢掉，不占位。 */
export function visibleTemplates(templates) {
  const list = Array.isArray(templates) ? templates.filter((t) => t && t.name) : [];
  return list.slice(0, MAX_TEMPLATE_CHIPS);
}

/**
 * 套餐在 chip 上要显示的总热量：单餐看 items，整日看每一餐的 items，
 * 与当日合计走同一套求和口径。
 */
export function templateKcal(template) {
  const items = [];
  if (template && template.kind === 'day') {
    for (const meal of Array.isArray(template.meals) ? template.meals : []) {
      for (const item of Array.isArray(meal && meal.items) ? meal.items : []) items.push(item);
    }
  } else {
    for (const item of Array.isArray(template && template.items) ? template.items : []) items.push(item);
  }
  return sumItems(items).kcal;
}

/** 整日套餐的副标题：把覆盖到的餐次缩写连起来（早+午+晚），一眼看出这一天有哪些餐。 */
export function dayTemplateSlots(template) {
  const meals = Array.isArray(template && template.meals) ? template.meals : [];
  return meals.map((meal) => slotLabel(meal && meal.slot).replace('餐', '')).join('+');
}

async function recordTemplate(template, date, reload) {
  try {
    if (template && template.kind === 'day') {
      const meals = Array.isArray(template.meals) ? template.meals : [];
      // 整日套餐逐餐记入：每餐一条记录，与手动记一餐完全同构。
      for (const meal of meals) {
        await logMeal({
          date,
          slot: meal.slot,
          source: 'manual',
          items: (meal.items || []).map((item) => ({ ...item })),
        });
      }
      toast(`已记入 ${meals.length} 餐 · ${template.name}`, 'ok');
    } else {
      await logMeal({
        date,
        slot: template.slot,
        source: 'manual',
        items: (template.items || []).map((item) => ({ ...item })),
      });
      toast(`已记入 · ${template.name}`, 'ok');
    }
    await reload();
  } catch (err) {
    toast(`记入失败：${err && err.message ? err.message : err}`, 'error');
  }
}

/** 当天已有餐次按 slot 归并：同餐次的多条记录合成一份清单，空餐次直接不出现。 */
export function groupDayMeals(meals) {
  const out = [];
  for (const slot of SLOTS) {
    const items = [];
    for (const meal of Array.isArray(meals) ? meals : []) {
      if (!meal || meal.slot !== slot.value) continue;
      for (const item of Array.isArray(meal.items) ? meal.items : []) items.push({ ...item });
    }
    if (items.length) out.push({ slot: slot.value, items });
  }
  return out;
}

/** 把当天已有餐次存成整日套餐：不足 2 餐只提示，不落库（saveDayTemplate 同样会拒）。 */
async function saveTodayAsDayTemplate(date, reload) {
  let summary;
  try {
    summary = await daySummary(date);
  } catch (err) {
    toast(`读取当天饮食失败：${err && err.message ? err.message : err}`, 'error');
    return;
  }
  const meals = groupDayMeals(summary && summary.meals);
  if (meals.length < MIN_DAY_TEMPLATE_MEALS) {
    toast('今天还没有足够的餐次可存', 'error');
    return;
  }
  const name = await askTemplateName('工作日常餐', {
    title: '存为整日套餐',
    hint: '存下来以后，点一下就能把这一天的每一餐都记入当天；同名套餐会被覆盖',
  });
  if (!name) return;
  try {
    await saveDayTemplate({ name, meals });
    toast(`已存为整日套餐 · ${name}`, 'ok');
    await reload();
  } catch (err) {
    toast(`保存整日套餐失败：${err && err.message ? err.message : err}`, 'error');
  }
}

async function removeTemplate(template, reload) {
  const ok = await confirmDialog({
    title: '删除这个套餐？',
    message: `「${template.name}」删除后需要重新保存，已记入的记录不受影响。`,
    okText: '删除',
  });
  if (!ok) return;
  try {
    await deleteMealTemplate(template.id);
    toast('套餐已删除', 'ok');
    await reload();
  } catch (err) {
    toast(`删除失败：${err && err.message ? err.message : err}`, 'error');
  }
}

/* ---------- 套餐原地编辑（改的是原套餐，不是派生一份新的） ---------- */

/**
 * 套餐名校验：去首尾空白后为空就要拒绝（返回中文原因，空串表示通过）。
 * 视图层在写库前先问它，所以空名既不会落库、也不会把弹层关掉。
 */
export function templateNameError(value) {
  return String(value ?? '').trim() ? '' : '套餐名不能为空，请填一个名字再保存';
}

/**
 * 保存参数：带 id 交给数据层「原地更新原套餐」（不带 id 会按新套餐落库，等于派生一份）。
 * name 可传新名字（编辑层里的套餐名输入框）；不传（undefined）时沿用原套餐名，向后兼容。
 * 名字由调用方先过 templateNameError，再传进来（这里只做去空白）。
 */
export function templateEditPayload(template, items, name) {
  const t = template && typeof template === 'object' ? template : {};
  const nextName = typeof name === 'string' ? name.trim() : t.name;
  return {
    id: t.id,
    name: nextName,
    slot: t.slot,
    items: (Array.isArray(items) ? items : []).map((item) => ({ ...item })),
  };
}

/**
 * 整日套餐的保存参数：与单餐套餐同一份契约 —— 带 id 交给数据层「原地更新原套餐」。
 * 编辑层允许把某一餐删到 0 项，但落库的套餐不留空餐次（与 normalizeDayMeals 同一口径），
 * 所以空餐在这里就被丢掉；全空时 meals 为空数组，由调用方当场拒绝保存。
 * name 可传新名字；不传（undefined）时沿用原套餐名，向后兼容（空名校验同样在调用方）。
 */
export function dayTemplateEditPayload(template, meals, name) {
  const t = template && typeof template === 'object' ? template : {};
  const out = [];
  for (const meal of Array.isArray(meals) ? meals : []) {
    if (!meal || typeof meal !== 'object') continue;
    const items = (Array.isArray(meal.items) ? meal.items : [])
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({ ...item }));
    if (!items.length) continue;
    out.push({ slot: meal.slot, items });
  }
  return { id: t.id, name: typeof name === 'string' ? name.trim() : t.name, meals: out };
}

/** 编辑层里的一行：条目名 + 营养（含纤维）+ 删。 */
function renderTemplateEditRow(item, onRemove) {
  return el('div', { className: 'list__item item-row' },
    el('div', { className: 'col item-row__main' },
      el('div', { className: 'strong', text: itemLabel(item) }),
      el('div', { className: 'list__item--meta', text: `${fmtKcal(item.kcal)} kcal · 碳 ${fmt1(item.carb)} / 蛋 ${fmt1(item.protein)} / 脂 ${fmt1(item.fat)}${fiberMetaSuffix(item)}` }),
    ),
    el('button', {
      className: 'btn btn--ghost btn--sm btn--danger', text: '删',
      attr: { 'aria-label': `从套餐里删掉 ${itemLabel(item) || '这一项'}` },
      onClick: onRemove,
    }),
  );
}

/**
 * 编辑套餐：改名字 / 删条目 / 加食物，保存时按 id 原地覆盖原套餐。
 * 原地覆盖没有退路（数据层不留旧版本），所以标题、说明与保存前的二次确认三处都要说清这一点。
 * 改名同样走原套餐那一条（id 不变、不派生第二份）：空名当场拒绝，不写库也不关层。
 * 整日套餐（kind === 'day'）不走这里：它没有 items，改的是每一餐（见 editDayTemplateFlow）。
 */
async function editTemplateFlow(template, reload) {
  // 只留能渲染的对象条目：脏记录进不了编辑层，也就不会原样写回去。
  const items = (Array.isArray(template.items) ? template.items : [])
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({ ...item }));

  const action = await openSheet({
    title: `编辑套餐 · ${template.name}`,
    actions: [],
    content: ({ close }) => {
      // 套餐名可改：默认值就是当前名字，保存时和新条目一起提交（仍然只是更新原套餐那一条）。
      const nameInput = el('input', {
        className: 'input', type: 'text', value: String(template.name || ''), placeholder: '套餐名',
        attr: { maxlength: '20', 'aria-label': '套餐名' },
      });
      const listNode = el('div', { className: 'list' });
      const totalNode = el('div', { className: 'muted' });
      const repaint = () => {
        clear(listNode);
        items.forEach((item, index) => {
          listNode.appendChild(renderTemplateEditRow(item, () => { items.splice(index, 1); repaint(); }));
        });
        totalNode.textContent = `共 ${items.length} 项 · ${fmtKcal(sumItems(items).kcal)} kcal`;
      };
      repaint();

      const addFood = async () => {
        const pick = await openPickFoodSheet({ title: '加进套餐' });
        if (!pick || !pick.item) return;
        items.push(pick.item);
        repaint();
      };

      // 保存按钮放在内容里而不是 openSheet 的 actions 上：空套餐时要在弹层内直接拒绝，
      // 不能一点就把弹层关掉（actions 一旦被点就 resolve 收摊，没有挽回的余地）。
      const saveBtn = el('button', { className: 'btn btn--primary btn--block', text: '保存到原套餐' });
      saveBtn.addEventListener('click', async () => {
        // 名字先校验：空名在这里就被拦下（给中文原因），既不写库也不关层。
        const nextName = String(nameInput.value || '').trim();
        const nameProblem = templateNameError(nextName);
        if (nameProblem) {
          toast(nameProblem, 'error');
          return;
        }
        if (!items.length) {
          toast('套餐里至少要留一项食物，空套餐不能保存', 'error');
          return;
        }
        const ok = await confirmDialog({
          title: '更新原套餐？',
          message: nextName === template.name
            ? `「${template.name}」会被这 ${items.length} 项覆盖，原套餐不会另存一份。`
            : `「${template.name}」会被这 ${items.length} 项覆盖并改名为「${nextName}」，原套餐不会另存一份。`,
          okText: '更新',
        });
        if (!ok) return;
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        try {
          await saveMealTemplate(templateEditPayload(template, items, nextName));
          toast(`套餐已更新 · ${nextName}`, 'ok');
          close('saved');
          await reload();
        } catch (err) {
          toast(`保存套餐失败：${err && err.message ? err.message : err}`, 'error');
          saveBtn.disabled = false;
          saveBtn.textContent = '保存到原套餐';
        }
      });

      return el('div', { className: 'col' },
        el('div', { className: 'muted', text: '保存后原套餐会被更新（不会另存一份），先确认条目再保存。' }),
        el('label', { className: 'field' },
          el('span', { className: 'field__label', text: '套餐名' }),
          nameInput,
        ),
        el('div', { className: 'divider' }),
        listNode,
        totalNode,
        el('button', {
          className: 'btn btn--ghost btn--block', text: '加食物',
          attr: { 'aria-label': `往 ${template.name} 里加一样食物` },
          onClick: () => { addFood().catch((err) => toast(`添加失败：${err && err.message ? err.message : err}`, 'error')); },
        }),
        saveBtn,
        el('button', { className: 'btn btn--ghost btn--block', text: '取消', onClick: () => close(null) }),
      );
    },
  });
  return action;
}

/**
 * 编辑整日套餐：改名字 / 删条目 / 每餐加食物 / 删整餐，保存时按 id 原地覆盖原套餐。
 * 与单餐套餐同一套语义（见 editTemplateFlow）：弹层里不放 actions，空套餐在弹层内直接拒绝，
 * 改名同样只更新原套餐那一条（id 不变、不派生第二份），空名当场拒绝。
 * 某一餐被删到 0 项时餐块先留在层里（用户还能往这一餐加回来），保存时由 dayTemplateEditPayload
 * 丢弃 —— 落库的套餐里不留空餐次，与全站「不留空餐次」一致。
 */
async function editDayTemplateFlow(template, reload) {
  // 每餐一份可编辑副本：脏记录（非对象条目）进不了编辑层，也就不会原样写回去。
  const meals = (Array.isArray(template.meals) ? template.meals : [])
    .filter((meal) => meal && typeof meal === 'object')
    .map((meal) => ({
      slot: meal.slot,
      items: (Array.isArray(meal.items) ? meal.items : [])
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({ ...item })),
    }));

  const action = await openSheet({
    title: `编辑整日套餐 · ${template.name}`,
    actions: [],
    content: ({ close }) => {
      // 套餐名可改：默认值就是当前名字，保存时和每一餐一起提交（仍然只是更新原套餐那一条）。
      const nameInput = el('input', {
        className: 'input', type: 'text', value: String(template.name || ''), placeholder: '套餐名',
        attr: { maxlength: '20', 'aria-label': '套餐名' },
      });
      const mealBox = el('div', { className: 'col' });
      const totalNode = el('div', { className: 'muted' });

      // 重画整层：每餐一个块（餐次标题 + 删整餐 / 条目行 + 删 / 加食物）。
      // 用到的 removeItem / removeMeal / addFood 在下面定义，重画时一定已经就绪。
      const repaint = () => {
        clear(mealBox);
        for (const meal of meals) {
          const rows = el('div', { className: 'list' });
          meal.items.forEach((item, index) => {
            // index 始终是这一餐原始 items 数组里的位置 —— 与餐卡列表直删/「修改」面板同一套索引语义。
            rows.appendChild(renderTemplateEditRow(item, () => {
              removeItem(meal, index).catch((err) => toast(`删除失败：${err && err.message ? err.message : err}`, 'error'));
            }));
          });
          mealBox.appendChild(el('div', { className: 'col day-meal' },
            el('div', { className: 'row day-meal__head' },
              el('span', { className: 'strong', text: slotLabel(meal.slot) }),
              el('button', {
                className: 'btn btn--ghost btn--sm btn--danger',
                type: 'button',
                text: '删整餐',
                attr: { 'aria-label': `从套餐里删掉${slotLabel(meal.slot)}` },
                onClick: () => { removeMeal(meal).catch((err) => toast(`删除失败：${err && err.message ? err.message : err}`, 'error')); },
              }),
            ),
            rows,
            el('button', {
              className: 'btn btn--ghost btn--block',
              type: 'button',
              text: '加食物',
              attr: { 'aria-label': `往${slotLabel(meal.slot)}加一样食物` },
              onClick: () => { addFood(meal).catch((err) => toast(`添加失败：${err && err.message ? err.message : err}`, 'error')); },
            }),
            el('div', { className: 'divider' }),
          ));
        }
        if (!meals.length) {
          mealBox.appendChild(el('div', { className: 'empty', text: '所有餐次都被删掉了：整日套餐至少要留一餐才能保存。' }));
        }
        const items = [];
        for (const meal of meals) for (const item of meal.items) items.push(item);
        totalNode.textContent = `共 ${meals.length} 餐 · ${items.length} 项 · ${fmtKcal(sumItems(items).kcal)} kcal`;
      };

      // 删条目：确认框与提示文案沿用全站那一套（confirmRemoveItem），删除只改这一层，
      // 落库发生在「保存到原套餐」之后。
      const removeItem = async (meal, index) => {
        const items = meal.items;
        const item = items[index];
        // 脏记录防御：非对象条目没有可删的内容，提示一句就退（索引仍是原始数组位置）。
        if (!item || typeof item !== 'object') {
          toast('这一项读不出来，刷新后再试', 'error');
          return;
        }
        if (!(await confirmRemoveItem(item, index, items))) return;
        items.splice(index, 1);
        repaint();
      };

      // 删整餐：二次确认与餐卡列表同源；删到一餐不剩时保存会被拒绝（数据层也守着「至少要两餐」）。
      const removeMeal = async (meal) => {
        if (!(await confirmRemoveMeal(meal))) return;
        const index = meals.indexOf(meal);
        if (index >= 0) meals.splice(index, 1);
        repaint();
      };

      // 加食物：复用既有的食物搜索弹层，选中的条目直接进这一餐，保存时才落库。
      const addFood = async (meal) => {
        const pick = await openPickFoodSheet({ title: `加进${slotLabel(meal.slot)}` });
        if (!pick || !pick.item) return;
        meal.items.push(pick.item);
        repaint();
      };

      repaint();

      // 保存按钮放在内容里而不是 openSheet 的 actions 上：空套餐时要在弹层内直接拒绝，
      // 不能一点就把弹层关掉（actions 一旦被点就 resolve 收摊，没有挽回的余地）。
      const saveBtn = el('button', { className: 'btn btn--primary btn--block', text: '保存到原套餐' });
      saveBtn.addEventListener('click', async () => {
        // 名字先校验：空名在这里就被拦下（给中文原因），既不写库也不关层。
        const nextName = String(nameInput.value || '').trim();
        const nameProblem = templateNameError(nextName);
        if (nameProblem) {
          toast(nameProblem, 'error');
          return;
        }
        // 保存参数由唯一的纯函数产出：某一餐删到 0 项在这里被丢弃，全空则当场拒绝（不写库、不关层）。
        const payload = dayTemplateEditPayload(template, meals, nextName);
        if (!payload.meals.length) {
          toast('整日套餐至少要留一餐，空套餐不能保存', 'error');
          return;
        }
        const ok = await confirmDialog({
          title: '更新原套餐？',
          message: nextName === template.name
            ? `「${template.name}」会被这 ${payload.meals.length} 餐覆盖，原套餐不会另存一份。`
            : `「${template.name}」会被这 ${payload.meals.length} 餐覆盖并改名为「${nextName}」，原套餐不会另存一份。`,
          okText: '更新',
        });
        if (!ok) return;
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        try {
          await saveDayTemplate(payload);
          toast(`整日套餐已更新 · ${nextName}`, 'ok');
          close('saved');
          await reload();
        } catch (err) {
          toast(`保存整日套餐失败：${err && err.message ? err.message : err}`, 'error');
          saveBtn.disabled = false;
          saveBtn.textContent = '保存到原套餐';
        }
      });

      return el('div', { className: 'col' },
        el('div', { className: 'muted', text: '保存后原套餐会被更新（不会另存一份），先确认每一餐的条目再保存。' }),
        el('label', { className: 'field' },
          el('span', { className: 'field__label', text: '套餐名' }),
          nameInput,
        ),
        el('div', { className: 'divider' }),
        mealBox,
        totalNode,
        saveBtn,
        el('button', { className: 'btn btn--ghost btn--block', text: '取消', onClick: () => close(null) }),
      );
    },
  });
  return action;
}

/**
 * 常吃套餐横条：单餐与整日两类共用一行。
 * 一个套餐都没有时不能整块消失：当天已有 ≥2 餐的话，「把今天存为整日套餐」正是新用户
 * 要做的第一个动作，藏起来等于没有入口——这时标题改成「整日套餐」并只留那个入口，
 * 免得空无一物的「常吃套餐」误导人。当天不足 2 餐才整块不渲染，不留空白。
 */
function renderTemplateCard(templates, date, reload, dayMealCount) {
  const list = visibleTemplates(templates);
  const canSaveDay = Number(dayMealCount) >= MIN_DAY_TEMPLATE_MEALS;
  if (!list.length && !canSaveDay) return null;
  const row = el('div', { className: 'tpl-row' });
  for (const template of list) {
    const isDay = template.kind === 'day';
    const sub = isDay ? dayTemplateSlots(template) : '';
    row.appendChild(el('div', { className: 'tpl-chip' },
      el('button', {
        className: 'tpl-chip__main',
        type: 'button',
        attr: { 'aria-label': `${isDay ? '记入整日套餐' : '记入套餐'} ${template.name}` },
        onClick: () => { recordTemplate(template, date, reload).catch((err) => toast(`记入失败：${err && err.message ? err.message : err}`, 'error')); },
      },
        el('span', { className: 'tpl-chip__name', text: template.name }),
        el('span', { className: 'tpl-chip__kcal', text: `${fmtKcal(templateKcal(template))} kcal` }),
        sub ? el('span', { className: 'tpl-chip__sub', text: sub }) : null,
      ),
      // 两类套餐都能原地编辑：单餐改 items，整日改每一餐的 meals（各自一套保存接口）。
      el('button', {
        className: 'btn btn--ghost btn--sm',
        type: 'button',
        text: '编辑',
        attr: { 'aria-label': `${isDay ? '编辑整日套餐' : '编辑套餐'} ${template.name}` },
        onClick: () => {
          if (isDay) {
            editDayTemplateFlow(template, reload).catch((err) => toast(`编辑整日套餐失败：${err && err.message ? err.message : err}`, 'error'));
            return;
          }
          editTemplateFlow(template, reload).catch((err) => toast(`编辑套餐失败：${err && err.message ? err.message : err}`, 'error'));
        },
      }),
      el('button', {
        className: 'tpl-chip__del',
        type: 'button',
        text: '×',
        attr: { 'aria-label': `删除套餐 ${template.name}` },
        onClick: () => { removeTemplate(template, reload).catch((err) => toast(`删除失败：${err && err.message ? err.message : err}`, 'error')); },
      }),
    ));
  }
  return el('div', { className: 'card col template-card' },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: list.length ? '常吃套餐' : '整日套餐' }),
      el('button', {
        className: 'btn btn--ghost btn--sm tpl-save-day',
        type: 'button',
        text: '把今天存为整日套餐',
        onClick: () => { saveTodayAsDayTemplate(date, reload).catch((err) => toast(`保存整日套餐失败：${err && err.message ? err.message : err}`, 'error')); },
      }),
    ),
    list.length ? row : null,
  );
}

function dataUrlToBlob(dataUrl, mime = 'image/jpeg') {
  const [head, body] = String(dataUrl).split(',');
  const isBase64 = /;base64$/i.test(head || '');
  const raw = isBase64 ? atob(body || '') : decodeURIComponent(body || '');
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

// 带可取消遮罩的异步任务：返回 { value } | { error } | { cancelled }。
async function withLoading(title, task) {
  let closeSheet = null;
  const sheetPromise = openSheet({
    title,
    actions: [{ text: '取消', value: 'cancel' }],
    content: ({ close }) => {
      closeSheet = close;
      return el('div', { className: 'col center loading' },
        el('div', { className: 'spinner', attr: { 'aria-hidden': 'true' } }),
        el('div', { className: 'muted', text: '正在识别食物，通常 5~20 秒' }),
      );
    },
  }).then(() => ({ type: 'cancel' }));
  const taskPromise = Promise.resolve()
    .then(task)
    .then((value) => ({ type: 'ok', value }), (error) => ({ type: 'error', error }));
  const first = await Promise.race([sheetPromise, taskPromise]);
  if (closeSheet) closeSheet(null);
  // analyzeFoodPhoto 没有 AbortSignal 参数，取消只能丢弃在途结果；界面上的取消立即生效。
  if (first.type === 'cancel') return { cancelled: true };
  return first;
}

// 无 Key 时不进请求，直接给直达识别设置的出口并保留原日期/草稿（A06）。
async function offerApiKeyHelp(date, reload, draftContext = null) {
  const action = await openSheet({
    title: '还没配置识别服务',
    content: el('div', { className: 'col' },
      el('div', { className: 'muted', text: '拍照识别需要阿里百炼 DashScope API Key。Key 仅保存在本机 IndexedDB；拍照识别发送压缩照片，点击 AI 估算只发送输入的食物名。无需 Key 也可先手动添加。' }),
    ),
    actions: [
      { text: '先手动添加', value: 'manual', primary: true },
      { text: '去配置识别', value: 'settings' },
      { text: '取消', value: null },
    ],
  });
  if (action === 'settings') {
    if (draftContext && Array.isArray(draftContext.items) && draftContext.items.length) {
      const account = await currentAccount().catch(() => null);
      stashFoodDraft({ accountId: account?.id, date, slot: draftContext.slot, items: draftContext.items, source: draftContext.source });
    }
    go(visionSettingsHash(date));
  }
  if (action === 'manual') await manualFlow(date, reload);
}

async function startPhoto(file, date, reload) {
  const settings = await getSettings();
  const apiKey = (settings && settings.apiKey ? String(settings.apiKey) : '').trim();
  if (!apiKey) {
    await offerApiKeyHelp(date, reload);
    return;
  }

  const attempt = async (currentFile) => {
    const prep = await withLoading('正在处理照片…', () => fileToDataUrl(currentFile));
    if (prep.cancelled) { toast('已取消', 'info'); return; }
    if (prep.error) {
      toast(`照片处理失败：${prep.error.message || prep.error}`, 'error');
      return;
    }
    const compressed = prep.value;
    // 纠错映射与新识别的正确顺序：先读映射 → 识别时按映射改名字 → 用改后的名字查库算营养（vision 层统一做）。
    // 参照物提示开关只影响请求里那一段提示词，关掉后照常识别。
    const [visionPrefs, corrections] = await Promise.all([getVisionPrefs(), getFoodCorrections()]);
    const run = await withLoading('正在识别食物…', () => analyzeFoodPhoto(currentFile, {
      apiKey,
      model: settings.model,
      baseUrl: settings.baseUrl,
      refHint: visionPrefs.refHint,
      corrections,
    }));
    if (run.cancelled) {
      toast('已取消识别，照片没有上传结果', 'info');
      return;
    }
    if (run.error) {
      const message = run.error && run.error.message ? run.error.message : String(run.error);
      const raw = run.error && (run.error.raw || run.error.rawText);
      const actions = [
        { text: '重试', value: 'retry', primary: true },
        { text: '手动添加', value: 'manual' },
        { text: '取消', value: null },
      ];
      if (/401|403|无效|未开通|权限/i.test(message)) {
        actions.unshift({ text: '去设置检查 Key', value: 'settings', primary: true });
      }
      const action = await openSheet({
        title: '识别失败',
        content: el('div', { className: 'col' },
          el('div', { className: 'error-text', text: message }),
          /404|模型|model/i.test(message)
            ? el('div', { className: 'muted', text: `可在设置里切换模型后重试，候选：${MODEL_CANDIDATES.join(' / ')}` })
            : null,
          raw ? el('details', { className: 'details' },
            el('summary', { className: 'muted', text: '查看模型原文' }),
            el('pre', { className: 'details__pre', text: String(raw) }),
          ) : null,
          el('div', { className: 'muted', text: '照片还在本机，可直接重试，或手动录入这一餐。' }),
        ),
        actions,
      });
      if (action === 'retry') await attempt(currentFile);
      if (action === 'manual') await manualFlow(date, reload);
      if (action === 'settings') go('#/settings');
      return;
    }

    // 这次识别采用过纠正映射时，usedAt 会被刷新：把新的 LRU 顺序落库，下一次淘汰才按「最近用过」算。
    // 写失败不影响本次识别结果（识别值已经在手上）。
    if (run.value && Array.isArray(run.value.corrections)
      && JSON.stringify(run.value.corrections) !== JSON.stringify(corrections)) {
      try {
        await saveFoodCorrections(run.value.corrections);
      } catch {
        // 记不住采用时间只影响淘汰顺序，不打断识别
      }
    }

    const items = (run.value && Array.isArray(run.value.items)) ? run.value.items : [];
    if (!items.length) {
      toast('没识别出食物，换个角度重拍或手动添加', 'error');
      return;
    }
    const saved = await openDraftSheet(items, {
      date,
      source: 'ai',
      raw: run.value.raw,
      slot: defaultSlot(await slotOffsetOf()),
      onTemplateSaved: reload,
      photo: compressed && compressed.dataUrl
        ? { blob: dataUrlToBlob(compressed.dataUrl, compressed.mime || 'image/jpeg'), mime: compressed.mime || 'image/jpeg' }
        : { blob: currentFile, mime: currentFile.type || 'image/jpeg' },
    });
    if (saved === 'saved') await reload();
  };

  await attempt(file);
}

async function manualFlow(date, reload, initial = null, focusSearch = false, slot) {
  const owner = getDbName();
  const route = window.location?.hash;
  let picked = initial ? (Array.isArray(initial) ? initial : [initial]).map(item => ({ ...item })) : [];
  let searchFirst = !initial;
  while (owner === getDbName()) {
    if (searchFirst) {
      const pick = await openPickFoodSheet({
        basket: picked, focusSearch, onSettings: () => go(visionSettingsHash(date)),
      });
      if (owner !== getDbName() || window.location?.hash !== route) return;
      if (pick?.item) picked.push(pick.item);
      // 关闭选择器只取消本次搜索，已有条目仍回到原餐次复核。
      if (!picked.length) return;
    }
    searchFirst = true;
    const action = await openDraftSheet(picked, {
      date, source: 'manual', slot, onTemplateSaved: reload,
      onContinue: (items, currentSlot) => { picked = items; slot = currentSlot; },
    });
    if (action === 'saved') { await reload(); return; }
    if (action === 'add') continue;
    return;
  }
}

/* ---------- B04 高效录入：复制昨日餐次 / 常吃推荐 / 中文文字快录 / 营养标签 ---------- */

async function copyYesterdayFlow(date, reload) {
  const yesterday = shiftDate(date, -1);
  const ySummary = await daySummary(yesterday);
  const meals = Array.isArray(ySummary.meals) ? ySummary.meals : [];
  if (!meals.length) {
    toast(`${fmtDateCN(yesterday)} 没有可复制的餐次`, 'info');
    return;
  }
  const checks = meals.map((m) => ({
    meal: m,
    input: el('input', { type: 'checkbox', checked: true, attr: { 'aria-label': `复制${slotLabel(m.slot)}` } }),
  }));
  const scaleSelect = el('select', { className: 'select', attr: { 'aria-label': '份量倍率' } },
    [0.5, 1, 1.25, 1.5, 2].map((v) => el('option', { value: String(v), text: `${v}× 份量` })),
  );
  scaleSelect.value = '1';
  let saving = false;
  const action = await openSheet({
    title: `复制昨日餐次（${fmtDateCN(yesterday)}）`,
    content: ({ close }) => {
      const btn = el('button', { className: 'btn btn--primary btn--block', text: '确认复制到当日' });
      btn.addEventListener('click', async () => {
        if (saving) return;
        const selected = checks.filter((c) => c.input.checked).map((c) => c.meal);
        if (!selected.length) { toast('请至少选择一餐', 'error'); return; }
        const mult = Number(scaleSelect.value) || 1;
        saving = true;
        btn.disabled = true;
        try {
          for (const meal of selected) {
            const nextItems = (meal.items || []).map((it) => rescaleItem(it, Math.round((Number(it.grams) || 100) * mult)));
            await logMeal({ date, slot: meal.slot, items: nextItems, source: 'manual' });
          }
          toast(`已复制 ${selected.length} 餐（${mult}×）`, 'ok');
          close('saved');
          await reload(date);
        } catch (err) {
          toast(`复制失败：${err && err.message ? err.message : err}`, 'error');
          saving = false;
          btn.disabled = false;
        }
      });
      return el('div', { className: 'col' },
        el('div', { className: 'muted', text: '勾选要复制的餐次并确认份量倍率，不会重复保存。' }),
        checks.map(({ meal, input }) => el('label', { className: 'row row--between detail-row' },
          el('span', { className: 'row' },
            input,
            el('span', { text: `${slotLabel(meal.slot)} · ${((meal.items || []).map((i) => i.name).join('、')).slice(0, 18)}` }),
          ),
          el('span', { className: 'muted', text: `${fmtKcal(sumItems(meal.items || []).kcal)} kcal` }),
        )),
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '份量倍率' }), scaleSelect),
        btn,
      );
    },
    actions: [{ text: '取消', value: null }],
  });
  void action;
}

async function quickTextFlow(date, reload) {
  const input = el('textarea', {
    className: 'input',
    placeholder: '例如：两个鸡蛋、一杯牛奶、一个馒头',
    attr: { rows: '3', 'aria-label': '输入这一餐吃了什么' },
  });
  const preview = el('div', { className: 'col' });
  let lastParsed = { items: [], unrecognized: [] };
  const paintPreview = () => {
    clear(preview);
    lastParsed = parseChineseMealText(input.value);
    if (!lastParsed.items.length && !lastParsed.unrecognized.length) {
      preview.appendChild(el('div', { className: 'muted', text: '纯本地解析，不调用外部接口；未识别项可随后手动补填。' }));
      return;
    }
    for (const it of lastParsed.items) {
      preview.appendChild(el('div', { className: 'detail-row' },
        el('span', { text: `${it.name} · ${it.grams}g（${it.portionLabel || ''}）` }),
        el('span', { className: 'muted', text: `${it.kcal} kcal` }),
      ));
    }
    if (lastParsed.unrecognized.length) {
      preview.appendChild(el('div', {
        className: 'muted trend-up',
        text: `未识别（不会虚构数值，请手填）：${lastParsed.unrecognized.map((u) => u.raw).join('、')}`,
      }));
    }
  };
  input.addEventListener('input', paintPreview);
  paintPreview();

  const choice = await openSheet({
    title: '文字快录（本地解析）',
    content: el('div', { className: 'col' },
      input,
      preview,
    ),
    actions: [
      { text: '确认份量并继续', value: 'confirm', primary: true },
      { text: '取消', value: null },
    ],
  });
  if (choice !== 'confirm') return;
  if (!lastParsed.items.length) {
    toast('未识别到食物，请换个说法或手动添加', 'error');
    return;
  }
  await manualFlow(date, reload, lastParsed.items);
}

async function nutritionLabelFlow(date, reload) {
  const nameIn = el('input', { className: 'input', type: 'text', placeholder: '例如：无糖酸奶' });
  const basisSel = el('select', { className: 'select' },
    el('option', { value: 'per100g', text: '每 100g / 100ml' }),
    el('option', { value: 'perServing', text: '每份' }),
  );
  const servingIn = el('input', { className: 'input', type: 'number', inputmode: 'decimal', value: '100', placeholder: '每份克数' });
  const intakeIn = el('input', { className: 'input', type: 'number', inputmode: 'decimal', value: '100', placeholder: '实际食用克数' });
  const energyIn = el('input', { className: 'input', type: 'number', inputmode: 'decimal', placeholder: '能量值' });
  const energyUnit = el('select', { className: 'select' },
    el('option', { value: 'kcal', text: 'kcal（千卡）' }),
    el('option', { value: 'kJ', text: 'kJ（千焦）' }),
  );
  const carbIn = el('input', { className: 'input', type: 'number', inputmode: 'decimal', placeholder: 'g' });
  const proteinIn = el('input', { className: 'input', type: 'number', inputmode: 'decimal', placeholder: 'g' });
  const fatIn = el('input', { className: 'input', type: 'number', inputmode: 'decimal', placeholder: 'g' });
  const fiberIn = el('input', { className: 'input', type: 'number', inputmode: 'decimal', placeholder: '可选 g' });
  const sodiumIn = el('input', { className: 'input', type: 'number', inputmode: 'decimal', placeholder: '可选' });
  const sodiumUnit = el('select', { className: 'select' },
    el('option', { value: 'mg', text: 'mg（毫克）' }),
    el('option', { value: 'g', text: 'g（克）' }),
  );
  const hint = el('div', { className: 'muted', text: '填好后自动按 1 kcal = 4.184 kJ、1 g 钠 = 1000 mg 折算。' });
  const paintHint = () => {
    const res = parseNutritionLabel({
      name: nameIn.value, basis: basisSel.value, servingGrams: servingIn.value,
      intakeGrams: intakeIn.value, energyValue: energyIn.value, energyUnit: energyUnit.value,
      carb: carbIn.value, protein: proteinIn.value, fat: fatIn.value,
      fiber: fiberIn.value, sodium: sodiumIn.value, sodiumUnit: sodiumUnit.value,
    });
    if (!res.ok) { hint.textContent = res.error; return; }
    hint.textContent = `${res.basisSummary} → 实食 ${res.item.grams}g：${res.item.kcal} kcal` + (res.warnings.length ? ` · ⚠ ${res.warnings[0]}` : '');
  };
  for (const node of [nameIn, basisSel, servingIn, intakeIn, energyIn, energyUnit, carbIn, proteinIn, fatIn, fiberIn, sodiumIn, sodiumUnit]) {
    node.addEventListener('input', paintHint);
    node.addEventListener('change', paintHint);
  }
  const choice = await openSheet({
    title: '营养标签换算录入',
    content: el('div', { className: 'col' },
      el('label', { className: 'field' }, el('span', { className: 'field__label', text: '食物名' }), nameIn),
      el('div', { className: 'grid-2' },
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '标注基准' }), basisSel),
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '每份克数' }), servingIn),
      ),
      el('div', { className: 'grid-2' },
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '能量' }), energyIn),
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '能量单位' }), energyUnit),
      ),
      el('div', { className: 'grid-3' },
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '碳水(g)' }), carbIn),
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '蛋白(g)' }), proteinIn),
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '脂肪(g)' }), fatIn),
      ),
      el('div', { className: 'grid-3' },
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '纤维(g)' }), fiberIn),
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '钠' }), sodiumIn),
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '钠单位' }), sodiumUnit),
      ),
      el('label', { className: 'field' }, el('span', { className: 'field__label', text: '实际食用克数' }), intakeIn),
      hint,
    ),
    actions: [
      { text: '加入确认清单', value: 'add', primary: true },
      { text: '取消', value: null },
    ],
  });
  if (choice !== 'add') return;
  const res = parseNutritionLabel({
    name: nameIn.value, basis: basisSel.value, servingGrams: servingIn.value,
    intakeGrams: intakeIn.value, energyValue: energyIn.value, energyUnit: energyUnit.value,
    carb: carbIn.value, protein: proteinIn.value, fat: fatIn.value,
    fiber: fiberIn.value, sodium: sodiumIn.value, sodiumUnit: sodiumUnit.value,
  });
  if (!res.ok) { toast(res.error, 'error'); return; }
  await manualFlow(date, reload, [res.item]);
}

async function frequentFoodsFlow(date, reload) {
  const entries = await recentFoodItems(12).catch(() => []);
  if (!entries.length) {
    toast('暂无常吃记录，先手动或拍照添加一餐', 'info');
    return;
  }
  const picked = await openSheet({
    title: '常吃推荐',
    content: ({ close }) => el('div', { className: 'list' }, entries.map((entry) => {
      const it = entry.item || {};
      return el('button', {
        className: 'list__item pick-item',
        type: 'button',
        onClick: () => close(it),
      },
        el('div', { className: 'list__item--main' },
          el('div', { className: 'strong', text: entry.name }),
          el('div', { className: 'list__item--meta', text: `上次 ${entry.lastDate} · ${it.grams}g · ${fmtKcal(it.kcal)} kcal` }),
        ),
        el('span', { className: 'muted', text: '选用' }),
      );
    })),
    actions: [{ text: '取消', value: null }],
  });
  if (!picked) return;
  await manualFlow(date, reload, [{ ...picked }]);
}

async function paint(root, date, reload, targets) {
  const today = localDateStr();
  const [summary, settings, goals, templates, visionPrefs, recent] = await Promise.all([
    daySummary(date), getSettings(), getGoals(), getMealTemplates(), getVisionPrefs(), recentFoodItems(6).catch(() => []),
  ]);

  const hasKey = Boolean(settings && settings.apiKey && String(settings.apiKey).trim());
  root.appendChild(el('div', { className: 'row row--between' },
    el('div', { className: 'h1', text: '饮食' }),
    date !== today ? el('button', { className: 'btn btn--ghost btn--sm', text: '回到今天', onClick: () => reload(today) }) : null,
  ));

  // 错峰入场的对象：本页所有卡片。条目数 > 50 时 staggerEnter 整批关掉
  // （500 餐的极端场景下既不挂类也不写 animation-delay，见 tests/fuzz.ui.mjs 的计时用例）。
  const cards = [];
  const mountCard = (card) => { cards.push(card); root.appendChild(card); return card; };

  root.appendChild(el('div', { className: 'date-nav' },
    el('button', { className: 'btn btn--ghost btn--sm', text: '‹ 前一天', onClick: () => reload(shiftDate(date, -1)) }),
    el('span', { className: 'strong', text: fmtDateCN(date) }),
    el('button', { className: 'btn btn--ghost btn--sm', text: '后一天 ›', disabled: date >= today,
      onClick: () => { if (date < today) reload(shiftDate(date, 1)); } }),
  ));

  // 日期条下方：常吃套餐。没有套餐且当天不足 2 餐时整块不渲染，不留空白。
  const templateCard = renderTemplateCard(templates, date, reload, groupDayMeals(summary.meals).length);

  // 相机/相册各一个 label 包 input：label 点击即原生打开选择器，没有额外的用户手势损耗。
  const cameraInput = el('input', { className: 'hidden-file', type: 'file', accept: 'image/*', attr: { capture: 'environment' } });
  const albumInput = el('input', { className: 'hidden-file', type: 'file', accept: 'image/*' });
  const onPick = (input) => async () => {
    const file = input.files && input.files[0];
    input.value = '';
    if (file) await startPhoto(file, date, reload);
  };
  cameraInput.addEventListener('change', onPick(cameraInput));
  albumInput.addEventListener('change', onPick(albumInput));
  const guardKey = (event) => {
    if (hasKey) return;
    event.preventDefault();
    offerApiKeyHelp(date, reload);
  };
  const cameraLabel = el('label', { className: `btn ${hasKey ? 'btn--primary' : 'btn--ghost'} btn--block` }, cameraInput, '拍照识别');
  const albumLabel = el('label', { className: 'btn btn--ghost btn--block' }, albumInput, '从相册选择');
  const manualBtn = el('button', {
    className: `btn ${hasKey ? 'btn--ghost' : 'btn--primary'} btn--block`,
    text: '手动添加',
    onClick: () => manualFlow(date, reload),
  });
  cameraLabel.addEventListener('click', guardKey);
  albumLabel.addEventListener('click', guardKey);

  // 拍照前的可选参照物提示（B）：只在有 Key 且用户没关掉时出现一行，关掉的选择记在 meta.visionPrefs。
  // 提示只是建议：用户不放参照物照常识别，请求里那一段提示词也说明了「没有参照物就正常估计」。
  const refHintNode = hasKey && visionPrefs.refHint ? el('div', { className: 'row row--between' },
    el('div', { className: 'muted', text: PHOTO_REF_HINT }),
    el('button', {
      className: 'btn btn--ghost btn--sm', text: '不再提示',
      attr: { 'aria-label': '关闭参照物提示' },
      onClick: async () => {
        try {
          await saveVisionPrefs({ refHint: false });
          toast('已关闭参照物提示', 'ok');
          await reload(date);
        } catch (err) {
          toast('关闭提示失败：' + (err && err.message ? err.message : err), 'error');
        }
      },
    }),
  ) : null;
  const setupVisionBtn = !hasKey ? el('button', {
    className: 'btn btn--ghost btn--sm',
    text: '配置识别',
    onClick: () => go(visionSettingsHash(date)),
  }) : null;
  const search = el('button', {
    type: 'button', className: 'food-search', attr: { 'aria-label': '搜索食物' },
    onClick: () => manualFlow(date, reload, null, true),
  }, el('span', { className: 'search-icon', attr: { 'aria-hidden': 'true' } }), '搜索食物，如大饼、鸡蛋');
  const actionCard = el('div', { className: 'card col food-actions' },
    search,
    el('div', { className: 'food-action-grid' },
      hasKey ? cameraLabel : manualBtn,
      hasKey ? manualBtn : cameraLabel,
    ),
    refHintNode,
    recent?.length ? el('div', { className: 'col' },
      el('div', { className: 'muted', text: '最近吃过 · 按上次份量添加' }),
      el('div', { className: 'recent-scroll' }, recent.map(({ item, name }) =>
        el('button', { className: 'recent-pick', type: 'button', onClick: () => manualFlow(date, reload, item) },
          el('span', { className: 'strong', text: name }),
          el('span', { className: 'muted', text: `${item.aiEstimated ? 'AI 估算 · ' : ''}${fmtKcal(item.grams)} g · ${fmtKcal(item.kcal)} kcal` }),
        ))),
    ) : null,
    el('details', { className: 'food-more' },
      el('summary', { text: templateCard ? '更多记录方式与套餐' : '更多记录方式' }),
      el('div', { className: 'food-quick-grid' },
      albumLabel, setupVisionBtn ? el('div', { className: 'row' }, setupVisionBtn, el('span', { className: 'muted', text: '未配置 Key' })) : null,
      el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '复制昨日餐次', onClick: () => { copyYesterdayFlow(date, reload); } }),
      el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '常吃推荐', onClick: () => { frequentFoodsFlow(date, reload); } }),
      el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '文字快录', onClick: () => { quickTextFlow(date, reload); } }),
      el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '营养标签', onClick: () => { nutritionLabelFlow(date, reload); } }),
      ),
      templateCard,
    ),
  );
  mountCard(actionCard);

  const meals = Array.isArray(summary.meals) ? summary.meals : [];
  if (!meals.length) {
    mountCard(el('div', { className: 'card' },
      emptyState(
        '这一天还没有饮食记录',
        hasKey ? '拍照识别第一餐' : '手动添加第一餐',
        () => {
          if (hasKey) cameraInput.click();
          else manualFlow(date, reload);
        },
      ),
    ));
  } else {
    for (const slot of SLOTS) {
      const group = meals.filter((m) => m.slot === slot.value);
      if (!group.length) continue;
      const slotItems = [];
      for (const groupMeal of group) {
        for (const item of (Array.isArray(groupMeal.items) ? groupMeal.items : [])) slotItems.push(item);
      }
      root.appendChild(el('div', { className: 'h2', text: `${slot.label} · ${group.reduce((s, m) => s + sumItems(m.items || []).kcal, 0)} kcal${fiberSubtotalSuffix(slotItems)}` }));
      // 目标按餐次算一次（同一餐次的多条记录共用同一份目标），snack 拿到的是 null。
      const slotTarget = mealTargetOf(targets, slot.value);
      for (const meal of group) mountCard(renderMealCard(meal, reload, slotTarget));
    }
  }

  const intake = summary.intake || { kcal: 0, carb: 0, protein: 0, fat: 0 };
  // 当日纤维：只累加有数据的条目，缺数据的条数一并带出来给用户一句实话。
  const dayItems = [];
  for (const dayMeal of meals) {
    for (const item of (Array.isArray(dayMeal.items) ? dayMeal.items : [])) dayItems.push(item);
  }
  const fiberText = fiberSummaryText(fiberTotals(dayItems));
  const cal = calorieComparison({
    intakeKcal: intake.kcal,
    burnedKcal: summary.burned,
    calorieTarget: Math.max(1, Number(targets?.calorieTarget || goals.calorieTarget) || 1),
  });
  const ratioText = !meals.length && cal.intake === 0
    ? '暂无记录 · 目标的 0%'
    : (cal.isIntakeOver
      ? `总摄入已超出 ${fmtKcal(cal.overIntake)} kcal（目标的 ${cal.intakePct}%）`
      : `目标的 ${cal.intakePct}%（还差 ${fmtKcal(cal.remainingIntake)} kcal）`);
  // 总摄入：文字由 countUp 同步写成终值（滚动只是视觉层）；动效关闭时就是 fmtKcal 的结果。
  const totalIntakeNode = el('span', { className: 'stat__value', text: fmtKcal(cal.intake) });
  countUp(totalIntakeNode, 0, cal.intake, fmtKcal);
  mountCard(el('div', { className: 'card col' },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '当日合计' }),
      el('div', { className: 'muted', text: `运动消耗 ${fmtKcal(cal.burned)} kcal` }),
    ),
    el('div', { className: 'row row--between' },
      el('div', { className: 'stat' },
        el('div', { className: 'stat__line' },
          totalIntakeNode,
          el('span', { className: 'stat__unit', text: 'kcal' }),
        ),
        el('div', { className: 'stat__label', text: '总摄入' }),
      ),
      el('div', { className: 'col align-end' },
        el('div', { className: 'label', text: '碳水 / 蛋白质 / 脂肪' }),
        el('div', { className: 'strong', text: `${fmt1(intake.carb)} / ${fmt1(intake.protein)} / ${fmt1(intake.fat)} g` }),
        // 用户决策：纤维只报摄取量，不给每日目标 —— 所以这里没有进度条。
        fiberText ? el('div', { className: 'label', text: '膳食纤维' }) : null,
        fiberText ? el('div', { className: 'strong', text: fiberText }) : null,
      ),
    ),
    bar({ value: cal.intake, max: cal.target, color: cal.isIntakeOver ? 'var(--warn)' : 'var(--brand)' }),
    el('div', { className: `muted${cal.isIntakeOver ? ' trend-up' : ''}`, text: ratioText }),
    el('div', { className: 'muted', text: '口径：总摄入不含运动消耗；今日页按「净摄入 = 总摄入 − 运动消耗」统计。' }),
  ));

  // 卡片错峰入场：> 50 张（极端库）时整批关掉，避免 500 个 animation-delay 一起排队。
  staggerEnter(cards, { stepMs: 40 });
}

/**
 * targets 只用于测试注入（钉住「每餐目标全部来自 currentDailyTargets()」这条契约）；
 * 生产路径不传，走 store.currentDailyTargets()。注意：目标拿到之后才调 paint ——
 * content: ({ close }) => … 这类非 async 回调里绝不能出现 await（整页语法错误）。
 */
export async function render(root, options = {}) {
  const params = (typeof window !== 'undefined' && window.HMS && typeof window.HMS.getRouteParams === 'function')
    ? window.HMS.getRouteParams()
    : {};
  let date = validDateStr(params.date) ? params.date : localDateStr();
  let seq = 0;
  const injected = options && 'targets' in options ? options.targets : undefined;
  const reload = async (nextDate) => {
    if (nextDate) date = nextDate;
    const current = ++seq;
    // 连点套餐、快速切日期都会并发触发 reload：先画到临时容器，最后一次整体替换，
    // 否则两次 paint 交错会把整页内容追加两遍。
    const staging = el('div');
    // 目标只读 + 失败降级：取不到就没有每餐目标行，饮食页其余部分照常。
    const targets = injected !== undefined ? injected : await dailyTargetsOrNull(() => storeApi.currentDailyTargets(date));
    await paint(staging, date, reload, targets);
    if (current !== seq) return;
    const kids = Array.from(staging.childNodes);
    clear(root);
    for (const child of kids) root.appendChild(child);
    // 内容真正挂到 root 之后才打开作用域：进度条 / 环要在同一帧里从起点长到终值。
    armPageMotion(root);
  };
  await reload();
  // 若从设置页返回且存有未保存草稿，自动恢复编辑弹层不丢草稿。
  const account = await currentAccount().catch(() => null);
  const stashed = takeFoodDraft({ accountId: account?.id, date });
  if (stashed && stashed.items.length) {
    if (!stashed.source || stashed.source === 'manual') {
      manualFlow(date, reload, stashed.items, false, stashed.slot).catch(e => toast(e.message, 'error'));
      return;
    }
    openDraftSheet(stashed.items, {
      date: stashed.date,
      source: stashed.source || 'manual',
      slot: stashed.slot,
      onTemplateSaved: reload,
    }).then((action) => { if (action === 'saved') reload(); }).catch(() => {});
  }
}
