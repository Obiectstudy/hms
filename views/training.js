// 只缓存界面输入。每次进入都从当前账号重读记录、计划、收藏与体重。
import { el, clear, toast } from '../js/ui.js';
import { localDateStr } from '../js/nutrition.js';
import { getDbName, onMutation } from '../js/db.js';
import { currentAccount, getTrainingPlans, getWorkoutSessions, getActiveWorkoutSession, startWorkoutFromPlan } from '../js/store.js';
import { render as renderExercise } from './exercise.js';
import { render as renderGym } from './gym.js';

const SUBTABS = [
  { key: 'log', label: '运动记录' },
  { key: 'library', label: '动作库' },
  { key: 'plans', label: '训练计划' },
];

const cacheByAccount = new Map();
let unsubscribe;
export function clearTrainingCache() {
  unsubscribe?.();
  cacheByAccount.clear();
}

async function trainingEntry(panel, switchTab, sessions, plans, owner) {
  const active = sessions.find(s => s.status === 'in_progress');
  const recent = sessions.filter(s => s.status === 'completed' && s.planId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const enabled = plans.filter(p => p.active && p.items.length);
  const plan = recent.map(s => enabled.find(p => p.id === s.planId)).find(Boolean)
    || enabled.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!active && !plan) return;
  const start = el('button', {
    type: 'button', className: 'btn btn--primary', text: active ? '继续训练' : '开始训练',
    onClick: async () => {
      if (start.disabled || owner !== getDbName()) return;
      start.disabled = true;
      try {
        if (!active && !await getActiveWorkoutSession() && owner === getDbName()) {
          await startWorkoutFromPlan(plan.id, localDateStr());
        }
        if (owner === getDbName()) await switchTab('plans');
      } catch (error) { toast(error.message, 'error'); }
      finally { start.disabled = false; }
    },
  });
  panel.appendChild(el('div', { className: 'card row row--between training-entry' },
    el('div', {},
      el('div', { className: 'muted', text: active ? '训练中 · 草稿已保存' : '最近计划' }),
      el('div', { className: 'strong', text: active ? active.planName : plan.name }),
    ), start,
  ));
}

export async function render(root, options = {}) {
  const owner = getDbName();
  const account = await currentAccount().catch(() => null);
  const params = window.HMS?.getRouteParams?.() || {};
  const candidate = params.tab || options.defaultTab || 'log';
  let activeTab = SUBTABS.some(t => t.key === candidate) ? candidate : 'log';
  const cache = cacheByAccount.get(owner) || { filters: {}, scroll: {} };
  cacheByAccount.set(owner, cache);
  const tabs = el('div', { className: 'training-tabs', attr: { role: 'tablist', 'aria-label': '训练功能切换' } });
  const stage = el('div', { className: 'training-stage' });
  const buttons = new Map();
  let generation = 0;
  async function switchTab(key, restore = true) {
    const token = ++generation;
    if (restore) cache.scroll[activeTab] = window.scrollY || 0;
    activeTab = key;
    for (const [name, btn] of buttons) {
      btn.classList.toggle('is-active', name === key);
      btn.setAttribute('aria-selected', String(name === key));
    }
    const panel = el('div', { className: 'training-panel col', attr: { role: 'tabpanel', 'data-panel': key } });
    if (key === 'log') {
      const date = localDateStr();
      if (cache.date !== date) { cache.date = date; cache.draft = {}; }
      const [sessions, plans] = await Promise.all([getWorkoutSessions(), getTrainingPlans()]);
      await trainingEntry(panel, switchTab, sessions, plans, owner);
      await renderExercise(panel, { draft: cache.draft, onSaved: () => { cache.draft = {}; } });
    } else if (key === 'library') {
      await renderGym(panel, cache.filters);
    } else {
      const plans = await import('./training-plans.js');
      if (token !== generation || getDbName() !== owner) return;
      await plans.render(panel, { switchTab, account });
    }
    if (token !== generation || getDbName() !== owner) return;
    clear(stage);
    stage.appendChild(panel);
    if (restore) window.scrollTo?.(0, cache.scroll[key] || 0);
  }
  for (const tab of SUBTABS) {
    const btn = el('button', {
      className: 'training-tab', type: 'button', text: tab.label,
      attr: { role: 'tab', 'data-tab': tab.key },
      onClick: () => { if (activeTab !== tab.key) switchTab(tab.key).catch(e => toast(e.message, 'error')); },
    });
    buttons.set(tab.key, btn);
    tabs.appendChild(btn);
  }
  root.appendChild(el('div', { className: 'h1', text: '训练' }));
  root.appendChild(tabs);
  root.appendChild(stage);
  unsubscribe?.();
  unsubscribe = onMutation(({ stores, dbName, date }) => {
    if (!root.isConnected) { unsubscribe?.(); return; }
    if (owner !== dbName || activeTab !== 'log' || (date && date > localDateStr())) return;
    if (stores.includes('weights')) return switchTab('log', false);
  });
  await switchTab(activeTab, false);
}
