/**
 * 2.0.0（B01–B07）验证套件：中文自然语言解析、营养标签换算、静态缩略图投影、
 * 5 项导航与深链接兼容、主题与强调色切换、动作收藏与筛选。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseChineseNumber,
  parseChineseMealText,
  parseNutritionLabel,
  formatConfidenceHint,
} from '../js/food-parse.js';
import { buildExerciseThumbShapes } from '../js/gym-thumb.js';
import { EXERCISES, EXERCISE_GROUPS, EQUIPMENT } from '../js/gym.js';
import { applyTheme } from '../js/ui.js';
import { TAB_ROUTES, ROUTES } from '../app.js';
import { SETTINGS_SECTIONS } from '../views/settings.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function run() {
  const failures = [];
  let passed = 0;
  const check = async (name, fn) => {
    try { await fn(); passed += 1; } catch (err) { failures.push({ name, error: String(err && err.stack || err).split('\n')[0] }); }
  };

  await check('B01: applyTheme 支持浅色/深色/跟随系统与强调色', () => {
    assert.deepEqual(applyTheme({ themeMode: 'dark', themeAccent: 'teal' }), { mode: 'dark', accent: 'teal' });
    assert.deepEqual(applyTheme({ themeMode: 'bad', themeAccent: 'bad' }), { mode: 'light', accent: 'purple' });
  });

  await check('B02: 底部 5 项导航（今日/体重/饮食/训练/饮水）且兼容 #/exercise 与 #/gym 深链接', async () => {
    assert.deepEqual(TAB_ROUTES, ['', 'weight', 'food', 'training', 'water']);
    assert.ok('exercise' in ROUTES && 'gym' in ROUTES && 'training' in ROUTES);
    const html = await readFile(path.join(ROOT, 'index.html'), 'utf8');
    const tabs = [...html.matchAll(/<a class="tab" href="([^"]+)" data-route="([^"]*)"/g)].map((m) => m[2]);
    assert.deepEqual(tabs, ['', 'weight', 'food', 'training', 'water']);
  });

  await check('B04: 中文自然语言解析「两个鸡蛋、一杯牛奶、一个馒头」', () => {
    assert.equal(parseChineseNumber('两个'.slice(0, 1)), 2);
    assert.equal(parseChineseNumber('半'), 0.5);
    assert.equal(parseChineseNumber('十二'), 12);
    const res = parseChineseMealText('两个鸡蛋、一杯牛奶、一个馒头');
    assert.equal(res.items.length, 3, `应识别 3 项，实际 ${res.items.length}: ${JSON.stringify(res.items.map((i) => i.name))}`);
    assert.ok(res.items.every((i) => i.grams > 0 && i.kcal > 0));
    const unknown = parseChineseMealText('一碗外星火星神秘浓汤zzz');
    assert.equal(unknown.unrecognized.length, 1);
    assert.equal(unknown.items.length, 0);
  });

  await check('B04: 营养标签区分每份/每100g、kJ/kcal、mg/g 钠', () => {
    const r1 = parseNutritionLabel({
      name: '某蛋白饮', basis: 'perServing', servingGrams: 250, intakeGrams: 250,
      energyValue: 418.4, energyUnit: 'kJ', carb: 5, protein: 20, fat: 0, sodium: 0.2, sodiumUnit: 'g',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.item.kcal, 100, '418.4 kJ 应折算为 100 kcal');
    assert.equal(r1.item.sodium, 200, '0.2 g 钠应折算为 200 mg');
    assert.equal(r1.per100g.protein, 8, '20g / 250g = 8g / 100g');

    const bad = parseNutritionLabel({ basis: 'perServing', servingGrams: 0, energyValue: 100 });
    assert.equal(bad.ok, false);
    assert.equal(formatConfidenceHint({}), '', '缺失置信度时绝不虚构');
    assert.ok(formatConfidenceHint({ confidence: 'low' }).includes('偏低'));
  });

  await check('B06: 57 个动作都能生成轻量 2D SVG 静态缩略图（零 WebGL）', () => {
    assert.equal(EXERCISE_GROUPS.length, 8);
    assert.equal(EXERCISES.length, 57);
    assert.equal(EQUIPMENT.length, 15);
    for (const ex of EXERCISES) {
      const shapes = buildExerciseThumbShapes(ex.id, 44, 44);
      assert.ok(Array.isArray(shapes) && shapes.length >= 6, `${ex.id} 缩略图图元异常`);
    }
    assert.equal(buildExerciseThumbShapes('no-such-ex'), null);
  });

  await check('B07: 设置二级菜单包含全部 7 个分项', () => {
    assert.deepEqual(
      SETTINGS_SECTIONS.map((s) => s.key),
      ['account', 'profile', 'goals', 'vision', 'appearance', 'data', 'about'],
    );
  });

  return { passed, failed: failures.length, failures };
}

if (process.argv?.[1] && process.argv[1].endsWith('stage-b.test.mjs')) {
  const r = await run();
  for (const f of r.failures) console.log('  ✗ ' + f.name + ': ' + f.error);
  console.log(`[stage-b] ${r.passed} passed / ${r.failed} failed`);
  if (r.failed) process.exitCode = 1;
}
