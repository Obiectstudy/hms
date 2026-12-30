import { el, clear, toast, openSheet, confirmDialog, fmtKcal, fmt1 } from '../js/ui.js';
import { sumItems } from '../js/nutrition.js';
import { logMeal, savePhoto, saveMealTemplate, rememberFoodCorrection } from '../js/store.js';
import { formatConfidenceHint } from '../js/food-parse.js';
import { applyFoodCorrections } from '../js/vision.js';
import { getDbName } from '../js/db.js';
import { SLOTS, slotLabel, askTemplateName, defaultSlot, slotOffsetOf, itemLabel } from './food-common.js';
import { rescaleItem, mergeToDish, mergeConfirmMessage, fiberMetaSuffix } from './food-portion.js';
import { openPickFoodSheet } from './food-picker.js';

/**
 * 「不对，改」的小表单：手写正确名字，或从食物库里挑一个（库里的写法能命中库值，营养更准）。
 * 返回纠正后的名字；取消 / 空名 / 挑菜又取消一律返回空串。
 */
function askCorrectedName(recognizedName) {
  const input = el('input', {
    className: 'input', type: 'text', value: '', placeholder: '例如：鸭蛋',
    attr: { maxlength: '30', 'aria-label': '正确的食物名' },
  });
  return openSheet({
    title: '不对，改',
    content: el('div', { className: 'col' },
      el('div', { className: 'muted', text: '模型认成了「' + recognizedName + '」。写下正确的名字，App 会记住，下次识别到同一个名字时自动采用。' }),
      el('label', { className: 'field' }, el('span', { className: 'field__label', text: '正确的食物名' }), input),
    ),
    actions: [
      { text: '从库里选', value: 'pick' },
      { text: '记住这个名字', value: 'save', primary: true },
      { text: '取消', value: null },
    ],
  }).then(async (value) => {
    if (value === 'pick') {
      const pick = await openPickFoodSheet({ title: '选正确的食物', mode: 'nameOnly' });
      return pick && pick.food ? String(pick.food.name || '').trim() : '';
    }
    if (value !== 'save') return '';
    return String(input.value || '').trim();
  });
}

/**
 * 把清单里的一条换成纠正后的名字并重算营养：
 * 与识别链路共用 vision.applyFoodCorrections（名字替换 + 查库重算 + 查不到时保留原值并标记），
 * 所以「改完立刻看到的值」与「下次识别自动采用的值」不会出现两套口径。
 * baseValues = 该条目当前的值：库里查不到纠正后的食物时原样保留（标 correctionMiss）。
 */
function correctedDraftItem(item, from, to) {
  const base = { name: from, grams: item.grams };
  for (const key of ['kcal', 'carb', 'protein', 'fat', 'fiber', 'sodium', 'confidence', 'kind']) {
    if (item[key] != null) base[key] = item[key];
  }
  let next = null;
  try {
    const [first] = applyFoodCorrections([base], [{ from, to }]).items;
    next = first && typeof first === 'object' ? first : null;
  } catch {
    next = null;
  }
  if (!next) return item;
  if (item.aiEstimated && next.correctionMiss) next.aiEstimated = true;
  return { ...next, grams: item.grams };
}

export function confidencePill(confidence) {
  if (confidence === 'high') return el('span', { className: 'pill pill--ok', text: '高置信' });
  if (confidence === 'low') return el('span', { className: 'pill pill--warn', text: '低置信' });
  return el('span', { className: 'pill', text: '中置信' });
}

function totalsBlock(items) {
  const t = sumItems(items);
  return el('div', { className: 'grid-2 totals' },
    el('div', { className: 'stat' },
      el('div', { className: 'stat__line' }, el('span', { className: 'stat__value stat__value--sm', text: fmtKcal(t.kcal) }), el('span', { className: 'stat__unit', text: 'kcal' })),
      el('div', { className: 'stat__label', text: '热量' }),
    ),
    el('div', { className: 'stat' },
      el('div', { className: 'stat__line' }, el('span', { className: 'stat__value stat__value--sm', text: fmt1(t.carb) }), el('span', { className: 'stat__unit', text: 'g' })),
      el('div', { className: 'stat__label', text: '碳水' }),
    ),
    el('div', { className: 'stat' },
      el('div', { className: 'stat__line' }, el('span', { className: 'stat__value stat__value--sm', text: fmt1(t.protein) }), el('span', { className: 'stat__unit', text: 'g' })),
      el('div', { className: 'stat__label', text: '蛋白质' }),
    ),
    el('div', { className: 'stat' },
      el('div', { className: 'stat__line' }, el('span', { className: 'stat__value stat__value--sm', text: fmt1(t.fat) }), el('span', { className: 'stat__unit', text: 'g' })),
      el('div', { className: 'stat__label', text: '脂肪' }),
    ),
  );
}

// 可编辑清单：改克数、删单项、整份合并成一道菜、实时合计、选餐次、保存。
// 返回 'saved' | 'add' | null。AI 识别与手动添加共用同一张表（只有标题/来源不同）。
export async function openDraftSheet(initialItems, meta) {
  // 在异步作用域先取偏移：内部的 content 回调不是 async，不能在里面 await。
  const owner = getDbName();
  const slotOffset = await slotOffsetOf();
  if (getDbName() !== owner) return null;
  const items = initialItems.map((i) => ({ ...i }));
  // 存套餐后让调用方重画饮食页（弹层挂在 body 上，重画不会把它冲掉）。
  const notifyTemplatesChanged = async () => {
    if (typeof meta.onTemplateSaved === 'function') await meta.onTemplateSaved();
  };
  return openSheet({
    title: meta.source === 'ai' ? '识别结果（可编辑）' : '确认食物',
    actions: [],
    content: ({ close }) => {
      const listNode = el('div', { className: 'list' });
      const totalsNode = el('div', {});
      const slotSelect = el('select', { className: 'select' },
        SLOTS.map((s) => el('option', { value: s.value, text: s.label })),
      );
      slotSelect.value = meta.slot || defaultSlot(slotOffset);

      // 「不对，改」（A）：把这一条换成用户写/选的名字，并把「识别出的原名 → 纠正名」记进 meta，
      // 下次识别到同一个原名时自动采用（归一化与 200 条上限都在 pure.js / store.js）。
      // 认错一次改一次，改完立刻按纠正后的食物重算；库里查不到则保留原值并在行内标注。
      const runCorrection = async (index) => {
        const current = items[index];
        if (!current || typeof current !== 'object') return;
        const from = typeof current.correctedFrom === 'string' && current.correctedFrom
          ? current.correctedFrom
          : itemLabel(current);
        if (!from) return;
        const to = await askCorrectedName(from);
        if (!to) return;
        if (to.trim().toLowerCase() === from.trim().toLowerCase()) return;
        try {
          await rememberFoodCorrection({ from, to });
        } catch (err) {
          toast('记住纠正失败：' + (err && err.message ? err.message : err), 'error');
          return;
        }
        items[index] = correctedDraftItem(current, from, to);
        toast('已记住「' + from + ' → ' + to + '」，下次识别会自动采用', 'ok');
        repaint();
      };

      const repaint = () => {
        clear(listNode);
        items.forEach((item, index) => {
          const grams = el('input', {
            className: 'input input--grams', type: 'number', inputmode: 'decimal',
            min: '1', max: '2000', step: '1', value: String(item.grams),
            attr: { 'aria-label': `${item.name} 克数` },
          });
          grams.addEventListener('change', () => {
            items[index] = rescaleItem(items[index], grams.value);
            grams.value = String(items[index].grams);
            repaint();
          });
          const del = el('button', {
            className: 'btn btn--ghost btn--sm btn--danger', text: '删',
            attr: { 'aria-label': `删除 ${item.name}` },
            onClick: () => { items.splice(index, 1); repaint(); },
          });
          // 纠正过的条目：名字已经是用户写法，这里把「原名 → 现名」摊开，查不到库值时说明营养仍是原值。
          const correctionNote = typeof item.correctedFrom === 'string' && item.correctedFrom
            ? (item.correctionMiss
              ? '已纠正：' + item.correctedFrom + ' → ' + item.name + '（库里没有这个食物，营养值仍是原值）'
              : '已纠正：' + item.correctedFrom + ' → ' + item.name)
            : '';
          const fix = el('button', {
            className: 'btn btn--ghost btn--sm', text: '不对，改',
            attr: { 'aria-label': '纠正「' + item.name + '」的识别结果' },
            onClick: () => {
              runCorrection(index).catch((err) => toast('纠正失败：' + (err && err.message ? err.message : err), 'error'));
            },
          });
          const confHint = formatConfidenceHint(item);
          listNode.appendChild(el('div', { className: 'list__item item-row' },
            el('div', { className: 'col item-row__main' },
              el('div', { className: 'row' },
                el('span', { className: 'strong', text: item.name }),
                item.aiEstimated ? el('span', { className: 'pill pill--warn', text: 'AI 估算' }) : null,
                item.confidence ? confidencePill(item.confidence) : null,
              ),
              el('div', { className: 'list__item--meta', text: `${fmtKcal(item.kcal)} kcal · 碳 ${fmt1(item.carb)} · 蛋 ${fmt1(item.protein)} · 脂 ${fmt1(item.fat)}${fiberMetaSuffix(item)}` }),
              confHint ? el('div', { className: 'muted', text: confHint }) : null,
              correctionNote ? el('div', { className: 'muted', text: correctionNote }) : null,
            ),
            el('div', { className: 'row item-row__edit' }, grams, el('span', { className: 'muted', text: 'g' }), fix, del),
          ));
        });
        clear(totalsNode);
        totalsNode.appendChild(totalsBlock(items));
      };
      repaint();

      // 模型常把一道家常菜拆成多个原料（鸡蛋 + 菠菜），这里给一条「还原成一道菜」的出口。
      const runMerge = async () => {
        if (!items.length) {
          toast('清单是空的，先加点食物', 'error');
          return;
        }
        const pick = await openPickFoodSheet({ title: '整份是一道菜', mode: 'dish' });
        if (!pick || !pick.food) return;
        const ok = await confirmDialog({
          title: '整份是一道菜？',
          message: mergeConfirmMessage(items.length, pick.food),
          okText: '替换',
        });
        if (!ok) return;
        const merged = mergeToDish(items, pick.food, pick.item && pick.item.grams);
        items.splice(0, items.length, ...merged);
        toast(`已记成一道菜：${items[0] ? items[0].name : ''}`, 'ok');
        repaint();
      };
      // 把这份清单固化下来，下次在饮食页一键记入。
      const saveAsTemplate = async () => {
        if (!items.length) {
          toast('清单是空的，先加点食物', 'error');
          return;
        }
        const name = await askTemplateName(`${slotLabel(slotSelect.value)}套餐`);
        if (!name) return;
        try {
          await saveMealTemplate({ name, slot: slotSelect.value, items: items.map((i) => ({ ...i })) });
          toast(`已存为套餐 · ${name}`, 'ok');
          await notifyTemplatesChanged();
        } catch (err) {
          toast(`保存套餐失败：${err && err.message ? err.message : err}`, 'error');
        }
      };

      const mergeBar = el('div', { className: 'merge-bar merge-bar--split' },
        el('button', {
          className: 'btn btn--ghost merge-bar__btn',
          text: '存为套餐',
          attr: { 'aria-label': '把这份清单存为常吃套餐' },
          onClick: () => {
            saveAsTemplate().catch((err) => toast(`保存套餐失败：${err && err.message ? err.message : err}`, 'error'));
          },
        }),
        el('button', {
          className: 'btn btn--ghost merge-bar__btn',
          text: '整份是一道菜',
          attr: { 'aria-label': '整份是一道菜：用库里的一道菜替换整个清单' },
          onClick: () => {
            runMerge().catch((err) => toast(`合并失败：${err && err.message ? err.message : err}`, 'error'));
          },
        }),
      );

      const saveBtn = el('button', { className: 'btn btn--primary btn--block', text: '保存到当日' });
      saveBtn.addEventListener('click', async () => {
        if (saveBtn.disabled || owner !== getDbName()) return;
        if (!items.length) {
          toast('清单是空的，先加点食物', 'error');
          return;
        }
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        try {
          let photoId;
          if (meta.photo) {
            // 存压缩后的图，避免把原图（数 MB）塞进 IndexedDB。
            photoId = await savePhoto(meta.photo.blob, meta.photo.mime);
          }
          if (owner !== getDbName()) return close(null);
          await logMeal({
            date: meta.date,
            slot: slotSelect.value,
            items: items.map((i) => ({ ...i })),
            photoId,
            source: meta.source,
            rawAiText: meta.raw || undefined,
          });
          toast('已保存到当日饮食', 'ok');
          close('saved');
        } catch (err) {
          toast(`保存失败：${err && err.message ? err.message : err}`, 'error');
          saveBtn.disabled = false;
          saveBtn.textContent = '保存到当日';
        }
      });

      return el('div', { className: 'col' },
        meta.raw ? el('details', { className: 'details' },
          el('summary', { className: 'muted', text: '查看模型原文' }),
          el('pre', { className: 'details__pre', text: meta.raw }),
        ) : null,
        mergeBar,
        listNode,
        totalsNode,
        el('div', { className: 'divider' }),
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '记到哪一餐' }), slotSelect),
        saveBtn,
        meta.source === 'manual' ? el('button', {
          className: 'btn btn--ghost btn--block', text: '继续添加',
          onClick: () => {
            meta.onContinue?.(items, slotSelect.value);
            close('add');
          },
        }) : null,
      );
    },
  });
}
