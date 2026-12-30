import { el, clear, openSheet, fmtKcal } from '../js/ui.js';
import { sumItems } from '../js/nutrition.js';
import { getSettings, recentFoodItems } from '../js/store.js';
import { estimateFoodByName, checkEstimateNutrition } from '../js/vision.js';
import * as foodsLib from '../js/foods.js';
import { unitsOf, foodById, mainUnitText, renderPortionDetail, isDish, orderFoodsForPick } from './food-portion.js';

const { searchFoods } = foodsLib;
const RECENT_LIMIT = 8;

/**
 * 最近吃过的条目 → 详情层需要的「类食物」对象。
 * 营养值按上次的克数折回每 100g；真正的换算仍走 baseItem，避免二次取整漂移。
 * 条目带 foodId 且能对上库内食物时，把常用份量一并带过去，最近吃过的详情层同样能选单位。
 */
export function recentToFood(entry) {
  const item = (entry && entry.item) || {};
  const grams = Number(item.grams) > 0 ? Number(item.grams) : 100;
  const per100g = {};
  for (const key of ['kcal', 'carb', 'protein', 'fat', 'fiber', 'sodium']) {
    if (item[key] == null) continue;
    per100g[key] = (Number(item[key]) || 0) * 100 / grams;
  }
  const out = {
    id: item.foodId,
    name: String((entry && entry.name) || item.name || '食物'),
    per100g,
  };
  if (item.aiEstimated) out.aiEstimated = true;
  const food = foodById(item.foodId);
  if (food) out.units = unitsOf(food);
  return out;
}

/** 搜索结果单行：菜品带「菜」徽标，原料不带；主单位并进元信息行，保持两行以内。 */
export function renderPickRow(food, onPick) {
  const meta = [`${fmtKcal(food.per100g && food.per100g.kcal)} kcal / 100g`];
  const unitText = mainUnitText(food);
  if (unitText) meta.push(unitText);
  return el('button', {
    className: 'list__item pick-item', type: 'button',
    onClick: onPick,
  },
    el('div', { className: 'list__item--main' },
      el('div', { className: 'row' },
        el('span', { className: 'strong', text: food.name }),
        isDish(food) ? el('span', { className: 'pill pill--dish', text: '菜' }) : null,
      ),
      el('div', { className: 'list__item--meta', text: meta.join(' · ') }),
    ),
    el('span', { className: 'muted', text: '选择' }),
  );
}

/**
 * 最近吃过的条目 → 搜索 boost 的名字集合。
 * 脏返回（非数组 / 条目名字不是字符串）一律当空：这个名字集合只用来「排前面」，
 * 任何一个用例都不该因为历史数据长歪而让搜索报错。
 */
export function recentNamesForBoost(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  for (const entry of entries) {
    const name = entry && typeof entry === 'object' ? entry.name : '';
    if (typeof name === 'string' && name.trim()) out.push(name);
  }
  return out;
}

// AI 和用户手填共用每 100 g 编辑器，确认后仍走原来的份量与餐次流程。
function nutritionEditor(food, onApply) {
  const fields = [
    ['kcal', '热量 (kcal)'], ['carb', '碳水 (g)'], ['protein', '蛋白质 (g)'],
    ['fat', '脂肪 (g)'], ['fiber', '纤维 (g)'], ['sodium', '钠 (mg)'],
  ];
  const grid = el('div', { className: 'grid-2' });
  const inputs = {};
  for (const [key, label] of fields) {
    const input = el('input', {
      className: 'input', type: 'number', inputmode: 'decimal', min: '0', step: 'any',
      value: food.per100g[key] ?? '', placeholder: ['fiber', 'sodium'].includes(key) ? '可选' : '必填',
    });
    inputs[key] = input;
    grid.appendChild(el('label', { className: 'field' }, el('span', { className: 'field__label', text: label }), input));
  }
  const error = el('div', { className: 'muted trend-up', attr: { role: 'alert' } });
  return el('div', { className: 'col' },
    el('div', { className: 'strong', text: '每 100 g 营养值' }), grid, error,
    el('button', {
      className: 'btn btn--ghost btn--block', type: 'button', text: '确认营养值',
      onClick: () => {
        const values = {};
        for (const [key, input] of Object.entries(inputs)) {
          if (input.value !== '') values[key] = Number(input.value);
        }
        const per100g = checkEstimateNutrition(values);
        if (!per100g) {
          error.textContent = '请核对每 100 g 的热量、碳水、蛋白质和脂肪，注意单位与数值是否相符';
          return;
        }
        onApply({ ...food, per100g });
      },
    }),
  );
}

function estimatePanel(keyword, { previous, onSelect, onSettings }) {
  const panel = el('div', { className: 'col estimate-panel' });
  const status = el('div', { className: 'muted', attr: { role: 'status' } });
  let controller;
  const cancel = () => {
    controller?.abort();
    controller = null;
  };
  const reset = () => {
    cancel();
    clear(panel);
    status.textContent = '';
    if (previous) {
      panel.appendChild(el('button', {
        className: 'btn btn--primary btn--block', type: 'button',
        text: '用上次的估算 · ' + fmtKcal(previous.item.kcal) + ' kcal / ' + previous.item.grams + ' g',
        onClick: () => onSelect(recentToFood(previous), previous.item.grams),
      }));
    }
    const estimate = el('button', {
      className: previous ? 'btn btn--ghost btn--block' : 'btn btn--primary btn--block', type: 'button',
      text: previous ? '重新用 AI 估算' : 'AI 估算营养',
      onClick: async () => {
        if (controller) return;
        const active = new AbortController();
        controller = active;
        clear(panel);
        status.textContent = '正在估算「' + keyword + '」…';
        panel.appendChild(status);
        panel.appendChild(el('button', { className: 'btn btn--ghost', type: 'button', text: '取消估算', onClick: reset }));
        try {
          const settings = await getSettings();
          if (active.signal.aborted) return;
          if (!settings?.apiKey?.trim()) {
            reset();
            status.textContent = '未配置 API Key，可在「设置 → 识别设置」中填写，或直接手填营养值。';
            if (onSettings) panel.appendChild(el('button', { className: 'btn btn--ghost', type: 'button', text: '去配置识别', onClick: onSettings }));
            return;
          }
          const food = await estimateFoodByName(keyword, { ...settings, signal: active.signal });
          if (!active.signal.aborted) onSelect(food, 100);
        } catch (err) {
          if (active.signal.aborted) return;
          reset();
          status.textContent = err.message || '估算失败，请重试';
        }
      },
    });
    panel.appendChild(estimate);
    panel.appendChild(el('div', { className: 'muted', text: 'AI 估算会将食物名发送到识别服务，可能产生费用。可补充做法，如「少油家常大饼」。' }));
    panel.appendChild(status);
    panel.appendChild(el('button', {
      className: 'btn btn--ghost btn--block', type: 'button', text: '手填营养值',
      onClick: () => {
        clear(panel);
        panel.appendChild(nutritionEditor({ name: keyword, per100g: {} }, (food) => onSelect(food, 100)));
        panel.appendChild(el('button', { className: 'btn btn--ghost', type: 'button', text: '返回', onClick: reset }));
      },
    }));
  };
  reset();
  return { panel, cancel };
}

// 食物搜索 + 份量选择，解析为 { food, item }（item 为按克数算好的 MealItem）或 null。
// mode === 'dish' 时给的是「整份替换」语境：文案改成挑一道菜，数据侧没菜时也照常可选原料。
export function openPickFoodSheet({ title = '手动添加', mode = 'pick', onSettings, basket = null, focusSearch = false } = {}) {
  let timer = 0, pending = null, disposed = false;
  const stop = () => {
    window.clearTimeout(timer);
    pending?.cancel();
    pending = null;
  };
  const isDishMode = mode === 'dish';
  return openSheet({
    title,
    actions: [],
    content: ({ close }) => {
      const search = el('input', { className: 'input', type: 'search', attr: { maxlength: '60', 'aria-label': '搜索食物' }, placeholder: isDishMode ? '搜索菜名，如「菠菜炒鸡蛋」' : '搜索食物，如「米饭」「鸡蛋」' });
      const results = el('div', { className: 'list pick-list' });
      const fallback = el('div', { className: 'estimate-fallback' });
      const review = basket && el('button', {
        className: 'btn btn--primary basket-review', type: 'button',
        onClick: () => close({ review: true }),
      });
      const updateBasket = () => {
        if (!review) return;
        review.hidden = !basket.length;
        review.textContent = `查看清单 · ${basket.length} 项 · ${fmtKcal(sumItems(basket).kcal)} kcal`;
      };
      updateBasket();
      const history = new Map();
      const keyOf = name => name.trim().toLowerCase().replace(/\s+/g, '');
      const offerEstimate = (keyword) => {
        const previous = history.get(keyOf(keyword));
        pending = estimatePanel(keyword, {
          previous, onSettings: basket?.length ? null : onSettings,
          onSelect: (food, grams) => {
            clear(results);
            showDetail(food, { grams, editable: true });
          },
        });
        fallback.appendChild(pending.panel);
      };
      const detail = el('div', { className: 'col' });
      const recentBox = el('div', { className: 'col recent-block' });

      // options.grams 覆盖默认份量（最近吃过用上次的克数）；
      // options.baseItem 有值时按它等比缩放，保住上次记录里的原始数值。
      const showDetail = (food, options = {}) => {
        stop();
        search.blur?.();
        results.hidden = true;
        recentBox.hidden = true;
        search.closest?.('.sheet__body')?.scrollTo?.(0, 0);
        clear(fallback);
        clear(detail);
        detail.appendChild(el('button', {
          type: 'button', className: 'btn btn--ghost btn--sm',
          text: '‹ 返回搜索结果',
          onClick: () => { clear(detail); runSearch(); },
        }));
        detail.appendChild(renderPortionDetail(food, {
          baseItem: options.baseItem || null,
          grams: options.grams,
          dishMode: isDishMode,
          onEdit: options.editable ? (grams) => {
            clear(detail);
            detail.appendChild(nutritionEditor(food, next => showDetail(next, { grams, editable: true })));
            detail.appendChild(el('button', { className: 'btn btn--ghost', text: '取消修改', onClick: () => showDetail(food, { grams, editable: true }) }));
          } : null,
          onNext: basket ? (item) => {
            basket.push(item);
            updateBasket();
            search.value = '';
            clear(detail);
            runSearch();
            search.focus?.();
          } : null,
          onSubmit: (item) => close({ food, item }),
        }));
      };

      // 搜索 boost 用的名字（历史添加过的排前面）。读不到就一直是空数组：搜索照常，只是不 boost。
      let boostNames = [];

      // 「最近吃过」：无数据整块不渲染；默认折叠成一行，点开才 inline 展开。
      // 折叠时不建行节点，弹层一打开不会先被 8 条历史占满一屏。
      const showRecent = (entries) => {
        if (isDishMode) return;
        if (!Array.isArray(entries) || !entries.length) return;
        const rows = entries.slice(0, RECENT_LIMIT);
        const list = el('div', { className: 'list recent-list' });
        for (const entry of rows) {
          const item = entry.item || {};
          list.appendChild(el('button', {
            className: 'list__item recent-item',
            type: 'button',
            attr: { 'aria-label': `编辑 ${entry.name} 的份量` },
            onClick: () => showDetail(recentToFood(entry), { grams: item.grams, baseItem: item }),
          },
            el('div', { className: 'list__item--main' },
              el('div', { className: 'strong', text: entry.name }),
              el('div', { className: 'list__item--meta', text: `上次 ${entry.lastDate} · ${fmtKcal(item.kcal)} kcal / ${fmtKcal(item.grams)} g` }),
            ),
            el('span', { className: 'muted', text: '份量' }),
          ));
        }
        const caret = el('span', { className: 'recent-head__caret', text: '▼', attr: { 'aria-hidden': 'true' } });
        const toggle = el('button', {
          className: 'recent-head',
          type: 'button',
          attr: { 'aria-expanded': 'false', 'aria-label': `展开最近吃过（${rows.length} 条）` },
          onClick: () => {
            const open = toggle.getAttribute('aria-expanded') !== 'true';
            toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
            toggle.setAttribute('aria-label', `${open ? '收起' : '展开'}最近吃过（${rows.length} 条）`);
            caret.textContent = open ? '▲' : '▼';
            if (open) recentBox.appendChild(list);
            else list.remove();
          },
        },
          el('span', { text: `最近吃过 (${rows.length})` }),
          caret,
        );
        clear(recentBox);
        recentBox.appendChild(toggle);
      };

      // 只读一次最近吃过：折叠区用它渲染，搜索用它做 boost。
      // 抛错 / 脏返回只影响这两处「锦上添花」的部分 —— 搜索本身绝不能被它带崩。
      const loadRecent = async () => {
        let entries = [];
        try {
          entries = await recentFoodItems(200);
        } catch {
          entries = [];
        }
        if (disposed) return;
        for (const entry of Array.isArray(entries) ? entries : []) {
          if (entry?.item?.aiEstimated && entry.item.grams > 0 && typeof entry.name === 'string') history.set(keyOf(entry.name), entry);
        }
        boostNames = recentNamesForBoost(Array.isArray(entries) ? entries.slice(0, RECENT_LIMIT) : []);
        showRecent(entries);
        // 名字晚到：用户已经开始搜了，就按新的 boost 重画一次。
        if (search.value.trim() && !pending && !detail.childNodes.length) runSearch();
      };

      const runSearch = () => {
        results.hidden = false;
        results.scrollTop = 0;
        search.closest?.('.sheet__body')?.scrollTo?.(0, 0);
        const keyword = search.value.trim();
        recentBox.hidden = !!keyword;
        // 只在搜索框有内容时 boost；空搜索走既有热门口径（不受历史影响）。
        const options = keyword && boostNames.length ? { boost: boostNames } : undefined;
        const foods = orderFoodsForPick(searchFoods(keyword, 20, options));
        stop();
        clear(results);
        clear(fallback);
        const exact = foods.some(food => [food.name, ...(food.aliases || [])].some(name => keyOf(name) === keyOf(keyword)));
        if (!foods.length) {
          results.appendChild(el('div', { className: 'muted', text: '食物库未找到匹配项' }));
        }
        if (mode !== 'nameOnly' && keyword && !exact && keyword.length <= 60) {
          if (!foods.length) offerEstimate(keyword);
          else if (keyword.length >= 2) fallback.appendChild(el('button', {
            className: 'btn btn--ghost btn--block', type: 'button', text: '没有想找的？按完整名称估算',
            onClick: () => { clear(fallback); clear(results); offerEstimate(keyword); },
          }));
        }
        for (const food of foods) {
          results.appendChild(renderPickRow(food, () => showDetail(food)));
        }
      };

      // 输入即筛，200ms 防抖避免每敲一个字都重排 100+ 条。
      search.addEventListener('input', () => {
        stop();
        clear(detail);
        clear(fallback);
        clear(results);
        timer = window.setTimeout(runSearch, 200);
      });
      runSearch();
      loadRecent();
      if (focusSearch) queueMicrotask(() => { if (!disposed) search.focus?.(); });

      return el('div', { className: 'col food-picker' },
        search,
        el('div', { className: 'muted', text: isDishMode ? '选一道菜，整份清单会替换成它（菜品排在前面）' : mode === 'nameOnly' ? '从内置食物库选择正确的名称' : '营养按克数换算，找不到时可用 AI 估算' }),
        results,
        fallback,
        detail,
        recentBox,
        review,
      );
    },
  }).finally(() => { disposed = true; stop(); });
}
