/**
 * 健身模块数据层闸门（动作库 / 器械库 / 纯函数）。
 * 只验结构、自洽性与检索语义；不评判「某条要领是否专业」——那需要教练或康复师。
 * 与 js/foods.js 的对照断言放在 searchExercises 一节，用来钉住「照搬 searchFoods 契约」这件事。
 */
import { searchFoods, findFood } from '../js/foods.js';
import { getDemo, poseAt, phaseAt, cameraSamples } from '../js/gym-poses.js';
import { camera } from '../js/gym-scene.js';

const gym = await import('../js/gym.js');
const {
  EXERCISES, EQUIPMENT, EQUIPMENT_CATEGORIES,
  EXERCISE_GROUPS, EXERCISE_EQUIPMENT, EXERCISE_LEVELS, EXERCISE_TYPES,
  findExercise, findEquipment, searchExercises, exercisesByGroup, exercisesByEquipment,
  planWorkoutSummary, exerciseById,
} = gym;

const ids = (list) => list.map((x) => x.id);
const sameIds = (a, b) => JSON.stringify(ids(a)) === JSON.stringify(ids(b));

async function run() {
  const failures = [];
  let passed = 0;
  const check = (name, ok, detail = '') => {
    if (ok) { passed++; return; }
    failures.push({ name, error: detail || '断言失败' });
  };
  const warn = (name, ok, detail) => check(name, ok, detail);

  // ---------- 1. 动作库：总量与枚举 ----------
  check('EXERCISES 是数组', Array.isArray(EXERCISES), '实际类型 ' + typeof EXERCISES);
  if (!Array.isArray(EXERCISES)) return { passed, failed: failures.length, failures };
  check('动作总数 ≥ 40', EXERCISES.length >= 40, '实际 ' + EXERCISES.length);
  check('枚举清单长度正确（8 肌群 / 7 器械 / 3 难度 / 3 类型）',
    EXERCISE_GROUPS.length === 8 && EXERCISE_EQUIPMENT.length === 7 && EXERCISE_LEVELS.length === 3 && EXERCISE_TYPES.length === 3,
    JSON.stringify([EXERCISE_GROUPS.length, EXERCISE_EQUIPMENT.length, EXERCISE_LEVELS.length, EXERCISE_TYPES.length]));

  // ---------- 2. 每个动作字段齐全且类型正确 ----------
  const missing = [];
  for (const e of EXERCISES) {
    const ok = e && typeof e === 'object'
      && typeof e.id === 'string' && e.id.trim()
      && typeof e.name === 'string' && e.name.trim()
      && Array.isArray(e.aliases) && e.aliases.every((a) => typeof a === 'string' && a.trim())
      && typeof e.group === 'string' && e.group.trim()
      && Array.isArray(e.secondary) && e.secondary.every((a) => typeof a === 'string' && a.trim())
      && typeof e.equipment === 'string' && e.equipment.trim()
      && typeof e.level === 'string' && e.level.trim()
      && typeof e.type === 'string' && e.type.trim()
      && Array.isArray(e.cues) && e.cues.every((a) => typeof a === 'string' && a.trim())
      && Array.isArray(e.mistakes) && e.mistakes.every((a) => typeof a === 'string' && a.trim())
      && typeof e.breathing === 'string' && e.breathing.trim()
      && Array.isArray(e.alternatives) && e.alternatives.every((a) => typeof a === 'string' && a.trim());
    if (!ok) missing.push(e && e.id ? e.id : '(无名动作)');
  }
  check('每个动作 12 个字段齐全且类型正确', missing.length === 0, missing.slice(0, 6).join(', '));

  // 演示映射、无缝循环，以及供两个固定镜头使用的三维坐标。
  const demoIds = ids(EXERCISES);
  check('动作库的每个动作都可独立打开演示', demoIds.length >= 57 && demoIds.every(getDemo));
  const fingerprints = new Set();
  check('未知动作不使用其他动作的演示', !getDemo('unknown') && !getDemo('toString'));
  for (const id of demoIds) {
    const demo = getDemo(id);
    if (!demo) continue;
    const cycle = Array.from({ length: 33 }, (_, i) => poseAt(demo, i / 32));
    const first = JSON.stringify(cycle[0]);
    check(id + ' 首尾姿势一致且中途有动作', first === JSON.stringify(cycle[32])
      && [8,16,24].some(i => first !== JSON.stringify(cycle[i])));
    fingerprints.add(JSON.stringify(cycle[8]));
    check(id + ' 阶段标签覆盖全周期', demo.duration > 0 && (!demo.stops ||
      (demo.stops.length === demo.phases.length && demo.stops[0] === 0)) &&
      demo.phases.every((label,i) => label && phaseAt(demo,demo.stops?.[i] ?? i/demo.phases.length) === label)
      && phaseAt(demo,1) === demo.phases.at(-1));
    check(id + ' 每帧部件数一致且无无效坐标', cycle.every(parts =>
      parts.length === cycle[0].length && parts.every(({ at,x,y,z }) =>
        [at,x,y,z].every(axis => axis.length === 3 && axis.every(Number.isFinite)))));
    check(id + ' 肢体长度稳定、身体不穿过地面', cycle.every(parts => parts.every(part => {
      if (part.mesh === 'limb') {
        const len = 2*Math.hypot(...part.y);
        return Math.min(Math.abs(len-30.5),Math.abs(len-43.5)) < .1;
      }
      return part.mesh !== 'round' || part.color === 'shadow' ||
        part.at[1] - Math.hypot(part.x[1],part.y[1],part.z[1]) > -1.2;
    })));
    const samples = cameraSamples(demo);
    check(id + ' 两个镜头都能容纳完整周期', demo.views.length === 2 &&
      demo.views[0][0] !== demo.views[1][0] && demo.views.every(view => {
        const aspect = demo.wide ? 12/7 : 4/3;
        const { frame } = camera(samples,...view,aspect);
        const bounds = camera(cycle,...view,aspect).frame;
        return [0,1].every(i => frame[i+2]>0 &&
          (Math.abs(frame[i]-bounds[i])+1/bounds[i+2]/1.13)*frame[i+2] <= 1);
      }));
  }
  check('没有用同一套演示占位',fingerprints.size === demoIds.length);
  check('波比跳区分后跳、支撑、收腿和落地', [.24,.4,.5,.92].map(p =>
    phaseAt(getDemo('burpee'),p)).join('/') === '后跳/支撑/收腿/落地');

  check('group 全部落在枚举内',
    EXERCISES.every((e) => EXERCISE_GROUPS.includes(e.group)),
    EXERCISES.filter((e) => !EXERCISE_GROUPS.includes(e.group)).map((e) => e.id + ':' + e.group).join(', '));
  check('equipment 全部落在枚举内',
    EXERCISES.every((e) => EXERCISE_EQUIPMENT.includes(e.equipment)),
    EXERCISES.filter((e) => !EXERCISE_EQUIPMENT.includes(e.equipment)).map((e) => e.id + ':' + e.equipment).join(', '));
  check('level 全部落在枚举内',
    EXERCISES.every((e) => EXERCISE_LEVELS.includes(e.level)),
    EXERCISES.filter((e) => !EXERCISE_LEVELS.includes(e.level)).map((e) => e.id + ':' + e.level).join(', '));
  check('type 全部落在枚举内',
    EXERCISES.every((e) => EXERCISE_TYPES.includes(e.type)),
    EXERCISES.filter((e) => !EXERCISE_TYPES.includes(e.type)).map((e) => e.id + ':' + e.type).join(', '));

  check('要领 3~5 条', EXERCISES.every((e) => e.cues.length >= 3 && e.cues.length <= 5),
    EXERCISES.filter((e) => e.cues.length < 3 || e.cues.length > 5).map((e) => e.id + ':' + e.cues.length).join(', '));
  check('要领每条 ≥ 8 字（不是「注意姿势」这种废话）',
    EXERCISES.every((e) => e.cues.every((c) => c.length >= 8)),
    EXERCISES.flatMap((e) => e.cues.filter((c) => c.length < 8).map((c) => e.id + ':' + c)).slice(0, 5).join(' | '));
  check('常见错误 2~3 条', EXERCISES.every((e) => e.mistakes.length >= 2 && e.mistakes.length <= 3),
    EXERCISES.filter((e) => e.mistakes.length < 2 || e.mistakes.length > 3).map((e) => e.id + ':' + e.mistakes.length).join(', '));
  check('常见错误每条 ≥ 4 字', EXERCISES.every((e) => e.mistakes.every((c) => c.length >= 4)),
    EXERCISES.flatMap((e) => e.mistakes.filter((c) => c.length < 4).map((c) => e.id + ':' + c)).slice(0, 5).join(' | '));
  check('呼吸节奏非空（含「呼」字）', EXERCISES.every((e) => e.breathing.includes('呼')),
    EXERCISES.filter((e) => !e.breathing.includes('呼')).map((e) => e.id).join(', '));

  // ---------- 3. 引用完整性 / 唯一性 ----------
  const altMissing = [];
  const altNoSameGroup = [];
  for (const e of EXERCISES) {
    if (e.alternatives.length === 0) altMissing.push(e.id + ':无替代');
    for (const id of e.alternatives) {
      const target = exerciseById(id);
      if (!target) altMissing.push(e.id + '→' + id);
    }
    if (!e.alternatives.some((id) => exerciseById(id) && exerciseById(id).group === e.group)) altNoSameGroup.push(e.id);
  }
  check('alternatives 非空且都指向真实存在的 id', altMissing.length === 0, altMissing.slice(0, 8).join(', '));
  check('每个动作至少一条同肌群替代', altNoSameGroup.length === 0, altNoSameGroup.join(', '));
  const dupId = EXERCISES.map((e) => e.id).filter((v, i, a) => a.indexOf(v) !== i);
  check('动作 id 唯一', dupId.length === 0, [...new Set(dupId)].slice(0, 5).join(','));
  const dupName = EXERCISES.map((e) => e.name).filter((v, i, a) => a.indexOf(v) !== i);
  check('动作 name 唯一', dupName.length === 0, [...new Set(dupName)].slice(0, 5).join(','));
  check('动作 id 是英文小写短横线', EXERCISES.every((e) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(e.id)),
    EXERCISES.filter((e) => !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(e.id)).map((e) => e.id).join(','));
  check('aliases 不与自身 name 重复且组内不重复',
    EXERCISES.every((e) => e.aliases.every((a) => a !== e.name) && new Set(e.aliases).size === e.aliases.length),
    EXERCISES.filter((e) => e.aliases.some((a) => a === e.name)).map((e) => e.id).join(','));

  // ---------- 4. 覆盖度：每个肌群 / 每种器械 / 每档难度与类型都有动作 ----------
  const groupMissing = EXERCISE_GROUPS.filter((g) => EXERCISES.filter((e) => e.group === g).length < 3);
  check('8 个肌群每个至少 3 个动作', groupMissing.length === 0, groupMissing.join(','));
  const equipMissing = EXERCISE_EQUIPMENT.filter((k) => EXERCISES.filter((e) => e.equipment === k).length === 0);
  check('7 种器械都有对应动作', equipMissing.length === 0, equipMissing.join(','));
  check('三档难度都有动作', EXERCISE_LEVELS.every((l) => EXERCISES.some((e) => e.level === l)),
    EXERCISE_LEVELS.filter((l) => !EXERCISES.some((e) => e.level === l)).join(','));
  check('三种类型都有动作（含拉伸）', EXERCISE_TYPES.every((t) => EXERCISES.some((e) => e.type === t)),
    EXERCISE_TYPES.filter((t) => !EXERCISES.some((e) => e.type === t)).join(','));

  // ---------- 5. findExercise：精确名 > 精确别名 > 包含；查不到 null ----------
  check('精确名：深蹲 → back-squat', findExercise('深蹲')?.id === 'back-squat', String(findExercise('深蹲')?.id));
  check('精确名压过包含：硬拉 → deadlift（不是罗马尼亚硬拉）',
    findExercise('硬拉')?.id === 'deadlift', String(findExercise('硬拉')?.id));
  check('精确别名：卧推 → barbell-bench-press（杠铃卧推的别名）',
    findExercise('卧推')?.id === 'barbell-bench-press', String(findExercise('卧推')?.id));
  check('精确别名压过包含：引体 → pull-up（辅助引体向上只算包含）',
    findExercise('引体')?.id === 'pull-up', String(findExercise('引体')?.id));
  check('包含匹配：罗马尼亚 → romanian-deadlift（前缀）',
    findExercise('罗马尼亚')?.id === 'romanian-deadlift', String(findExercise('罗马尼亚')?.id));
  check('查询包含条目名：标准杠铃卧推 → barbell-bench-press',
    findExercise('标准杠铃卧推')?.id === 'barbell-bench-press', String(findExercise('标准杠铃卧推')?.id));
  check('脏输入不抛：null / undefined / 空串 / 纯空格 → null',
    findExercise(null) === null && findExercise(undefined) === null && findExercise('') === null && findExercise('   ') === null);
  check('查不到就 null（不给模糊错配）：太空漫步机 / 不存在的动作xyz',
    findExercise('太空漫步机') === null && findExercise('不存在的动作xyz') === null,
    JSON.stringify([findExercise('太空漫步机'), findExercise('不存在的动作xyz')]));
  check('单字输入不乱命中：深 / 卧 → null',
    findExercise('深') === null && findExercise('卧') === null,
    JSON.stringify([findExercise('深')?.id, findExercise('卧')?.id]));
  check('动作库不返回器械：椭圆仪 → null', findExercise('椭圆仪') === null, String(findExercise('椭圆仪')?.id));

  // ---------- 6. searchExercises：三参契约与 searchFoods 对齐 ----------
  check('空查询返回热门动作且遵守 limit',
    searchExercises('', 5).length === 5 && searchExercises(null, 3).length === 3 && searchExercises(undefined, 4).length === 4,
    JSON.stringify([searchExercises('', 5).length, searchExercises(null, 3).length]));
  check('limit = 0 → 空数组', searchExercises('深蹲', 0).length === 0 && searchExercises('', 0).length === 0);
  check('负 limit → 空数组', searchExercises('划船', -3).length === 0);
  check('无匹配 → 空数组', searchExercises('zzz没有这个动作', 10).length === 0);
  check('精确名排第一：深蹲 首位 back-squat',
    searchExercises('深蹲', 10)[0]?.id === 'back-squat', String(searchExercises('深蹲', 10)[0]?.id));
  const rowDefault = searchExercises('划船', 10);
  check('包含匹配成组返回：划船 ≥ 3 条', rowDefault.length >= 3, '实际 ' + rowDefault.length);
  const rowBoosted = searchExercises('划船', 10, { boost: ['坐姿划船'] });
  check('options.boost 命中前置：坐姿划船 从第 ' + (ids(rowDefault).indexOf('seated-row') + 1) + ' 位提到第 1 位',
    rowBoosted[0]?.id === 'seated-row', String(rowBoosted[0]?.id));
  check('boost 只是稳定分区：其余顺序不变',
    JSON.stringify(ids(rowBoosted)) === JSON.stringify(['seated-row', ...ids(rowDefault).filter((id) => id !== 'seated-row')]),
    JSON.stringify(ids(rowBoosted)));
  check('boost 缺省 / 两参 / 空对象 / 非法 boost 四种调用完全一致',
    sameIds(rowDefault, searchExercises('划船', 10, undefined))
    && sameIds(rowDefault, searchExercises('划船', 10, {}))
    && sameIds(rowDefault, searchExercises('划船', 10, { boost: '坐姿划船' }))
    && sameIds(rowDefault, searchExercises('划船', 10, { boost: [null, '', 42] })),
    '四次调用的 id 序列不一致');
  check('重复调用结果稳定（无随机）', sameIds(searchExercises('推', 20), searchExercises('推', 20)));
  check('搜索不会返回库外对象',
    searchExercises('a', 50).length === 0 || searchExercises('a', 50).every((e) => EXERCISES.includes(e)));

  // 与 foods 的同行为对照：同样的入参形状，两个库的行为必须一致
  const foodEmpty = searchFoods('', 5);
  const exEmpty = searchExercises('', 5);
  check('与 searchFoods 一致：空查询 → 热门列表（非空、长度 = limit）',
    foodEmpty.length === 5 && exEmpty.length === 5, JSON.stringify([foodEmpty.length, exEmpty.length]));
  check('与 searchFoods 一致：null 查询也不抛、返回热门',
    searchFoods(null, 4).length === 4 && searchExercises(null, 4).length === 4);
  check('与 searchFoods 一致：无匹配 → 空数组',
    searchFoods('zzz没有这个菜', 8).length === 0 && searchExercises('zzz没有这个动作', 8).length === 0);
  check('与 searchFoods 一致：limit=0 与负 limit → 空数组',
    searchFoods('鸡蛋', 0).length === 0 && searchExercises('深蹲', 0).length === 0
    && searchFoods('鸡蛋', -2).length === 0 && searchExercises('深蹲', -2).length === 0);
  check('与 searchFoods 一致：非法 boost 等价于不传 boost',
    JSON.stringify(ids(searchFoods('鸡蛋', 6, { boost: 42 }))) === JSON.stringify(ids(searchFoods('鸡蛋', 6)))
    && sameIds(searchExercises('深蹲', 6, { boost: 42 }), searchExercises('深蹲', 6)));
  check('与 searchFoods 一致：boost 命中项前置',
    searchFoods('鸡蛋', 6, { boost: ['鸡蛋'] })[0]?.name === '鸡蛋'
    && searchExercises('深蹲', 6, { boost: ['高脚杯深蹲'] })[0]?.id === 'goblet-squat',
    JSON.stringify([searchFoods('鸡蛋', 6, { boost: ['鸡蛋'] })[0]?.name, searchExercises('深蹲', 6, { boost: ['高脚杯深蹲'] })[0]?.id]));
  check('findFood 与 findExercise 同样「查不到就 null」',
    findFood('zzz没有这个菜') === null && findExercise('zzz没有这个动作') === null);

  // ---------- 7. 按肌群 / 器械筛选 ----------
  check('exercisesByGroup(胸) 全部是胸且非空',
    exercisesByGroup('胸').length > 0 && exercisesByGroup('胸').every((e) => e.group === '胸'),
    '实际 ' + exercisesByGroup('胸').length);
  check('exercisesByGroup 支持「腿部」这类叫法', sameIds(exercisesByGroup('腿部'), exercisesByGroup('腿')));
  check('exercisesByGroup 脏输入 → 空数组不抛',
    exercisesByGroup(null).length === 0 && exercisesByGroup(undefined).length === 0
    && exercisesByGroup('').length === 0 && exercisesByGroup('不存在').length === 0);
  check('exercisesByGroup 返回新数组（改它不影响库）', (() => {
    const list = exercisesByGroup('背');
    const before = EXERCISES.length;
    list.push({ id: 'fake' });
    return EXERCISES.length === before;
  })());
  check('exercisesByEquipment(绳索) 全部是绳索',
    exercisesByEquipment('绳索').length > 0 && exercisesByEquipment('绳索').every((e) => e.equipment === '绳索'));
  check('exercisesByEquipment 支持「龙门架」这类叫法', sameIds(exercisesByEquipment('龙门架'), exercisesByEquipment('绳索')));
  check('exercisesByEquipment 脏输入 → 空数组不抛',
    exercisesByEquipment(null).length === 0 && exercisesByEquipment('').length === 0 && exercisesByEquipment('不存在').length === 0);

  // ---------- 8. 器械库 ----------
  check('EQUIPMENT 是数组且 ≥ 12 种', Array.isArray(EQUIPMENT) && EQUIPMENT.length >= 12,
    '实际 ' + (Array.isArray(EQUIPMENT) ? EQUIPMENT.length : typeof EQUIPMENT));
  const eqMissing = [];
  for (const eq of EQUIPMENT) {
    const ok = eq && typeof eq === 'object'
      && typeof eq.id === 'string' && eq.id.trim()
      && typeof eq.name === 'string' && eq.name.trim()
      && Array.isArray(eq.aliases) && eq.aliases.every((a) => typeof a === 'string' && a.trim())
      && typeof eq.category === 'string' && eq.category.trim()
      && Array.isArray(eq.setup) && eq.setup.every((a) => typeof a === 'string' && a.trim())
      && Array.isArray(eq.usage) && eq.usage.every((a) => typeof a === 'string' && a.trim())
      && Array.isArray(eq.safety) && eq.safety.every((a) => typeof a === 'string' && a.trim())
      && Array.isArray(eq.targets) && eq.targets.every((a) => typeof a === 'string' && a.trim());
    if (!ok) eqMissing.push(eq && eq.id ? eq.id : '(无名器械)');
  }
  check('器械字段齐全且类型正确', eqMissing.length === 0, eqMissing.slice(0, 6).join(', '));
  check('器械 setup ≥ 2 条（怎么调）', EQUIPMENT.every((eq) => eq.setup.length >= 2),
    EQUIPMENT.filter((eq) => eq.setup.length < 2).map((eq) => eq.id).join(','));
  check('器械 usage 3~4 条（怎么用）', EQUIPMENT.every((eq) => eq.usage.length >= 3 && eq.usage.length <= 4),
    EQUIPMENT.filter((eq) => eq.usage.length < 3 || eq.usage.length > 4).map((eq) => eq.id + ':' + eq.usage.length).join(','));
  check('器械 safety 2~3 条（安全要点）', EQUIPMENT.every((eq) => eq.safety.length >= 2 && eq.safety.length <= 3),
    EQUIPMENT.filter((eq) => eq.safety.length < 2 || eq.safety.length > 3).map((eq) => eq.id + ':' + eq.safety.length).join(','));
  check('器械 targets 非空且都是已知部位',
    EQUIPMENT.every((eq) => eq.targets.length > 0 && eq.targets.every((t) => [...EXERCISE_GROUPS, '心肺'].includes(t))),
    EQUIPMENT.flatMap((eq) => eq.targets.filter((t) => ![...EXERCISE_GROUPS, '心肺'].includes(t)).map((t) => eq.id + ':' + t)).join(','));
  check('器械 category 落在枚举内', EQUIPMENT.every((eq) => EQUIPMENT_CATEGORIES.includes(eq.category)),
    EQUIPMENT.filter((eq) => !EQUIPMENT_CATEGORIES.includes(eq.category)).map((eq) => eq.id + ':' + eq.category).join(','));
  const eqDupId = EQUIPMENT.map((eq) => eq.id).filter((v, i, a) => a.indexOf(v) !== i);
  check('器械 id 唯一', eqDupId.length === 0, [...new Set(eqDupId)].slice(0, 5).join(','));
  const eqDupName = EQUIPMENT.map((eq) => eq.name).filter((v, i, a) => a.indexOf(v) !== i);
  check('器械 name 唯一', eqDupName.length === 0, [...new Set(eqDupName)].slice(0, 5).join(','));
  const requiredGear = ['史密斯机', '龙门架', '腿举机', '腿屈伸机', '腿弯举机', '坐姿推胸机', '高位下拉机', '坐姿划船机', '蝴蝶机', '深蹲架', '哑铃凳', '跑步机', '椭圆机', '划船机'];
  const absentGear = requiredGear.filter((name) => !findEquipment(name));
  check('任务点名的 ' + requiredGear.length + ' 种器械都能找到', absentGear.length === 0, absentGear.join(','));
  check('findEquipment 精确名：蝴蝶机 → pec-deck-machine', findEquipment('蝴蝶机')?.id === 'pec-deck-machine', String(findEquipment('蝴蝶机')?.id));
  check('findEquipment 别名：龙门架 → cable-crossover', findEquipment('龙门架')?.id === 'cable-crossover', String(findEquipment('龙门架')?.id));
  check('findEquipment 别名：太空漫步机 → elliptical（而 findExercise 对同一词返回 null）',
    findEquipment('太空漫步机')?.id === 'elliptical' && findExercise('太空漫步机') === null,
    JSON.stringify([findEquipment('太空漫步机')?.id, findExercise('太空漫步机')?.id ?? null]));
  check('findEquipment 脏输入 / 查不到 → null',
    findEquipment(null) === null && findEquipment(undefined) === null && findEquipment('') === null
    && findEquipment('不存在的器械zzz') === null);

  // ---------- 9. planWorkoutSummary ----------
  const zero = { totalSets: 0, totalReps: 0, totalVolume: 0, byGroup: {}, skipped: 0, counted: 0 };
  try {
    const one = planWorkoutSummary([{ exerciseId: 'back-squat', sets: 5, reps: 5, weightKg: 100 }]);
    check('单项汇总：5 组 × 5 次 × 100kg = 2500', one.totalSets === 5 && one.totalReps === 25 && one.totalVolume === 2500,
      JSON.stringify(one));
    check('单项汇总按肌群归组：腿 2500', one.byGroup['腿']?.volume === 2500 && one.byGroup['腿']?.sets === 5,
      JSON.stringify(one.byGroup));

    const mixed = [
      { exerciseId: 'barbell-bench-press', sets: 3, reps: 10, weightKg: 60 },
      { exerciseId: 'back-squat', sets: '4', reps: '8', weightKg: '100' },
      { exerciseId: 'plank', sets: 3, reps: 60 },
      null,
      'x',
      {},
      { sets: 3, reps: 5, weightKg: 20 },
      { exerciseId: 'no-such-exercise', sets: 3, reps: 5, weightKg: 20 },
      { exerciseId: 'back-squat', sets: -1, reps: 5, weightKg: 20 },
      { exerciseId: 'back-squat', sets: 3, reps: 5, weightKg: -20 },
      { exerciseId: 'back-squat', sets: '三组', reps: 5, weightKg: 20 },
      { exerciseId: 'back-squat', sets: NaN, reps: 5, weightKg: 20 },
      { exerciseId: 'back-squat', sets: 3, reps: Infinity, weightKg: 20 },
      { exerciseId: 'back-squat', sets: 0, reps: 5, weightKg: 20 },
      { exerciseId: 42, sets: 3, reps: 5, weightKg: 20 },
    ];
    const snapshot = JSON.stringify(mixed);
    const sum = planWorkoutSummary(mixed);
    check('混入脏数据不抛，全部是有限数',
      Number.isFinite(sum.totalSets) && Number.isFinite(sum.totalReps) && Number.isFinite(sum.totalVolume),
      JSON.stringify([sum.totalSets, sum.totalReps, sum.totalVolume]));
    check('脏数据逐项跳过，skipped = 12', sum.skipped === 12, '实际 ' + sum.skipped);
    check('有效项计数 counted = 3', sum.counted === 3, '实际 ' + sum.counted);
    check('有效项照常求和：sets 10 / reps 242 / volume 5000',
      sum.totalSets === 10 && sum.totalReps === 242 && sum.totalVolume === 5000, JSON.stringify(sum));
    check('脏数据不影响分组：胸 1800 / 腿 3200 / 核心 0（自重按 0kg 计）',
      sum.byGroup['胸']?.volume === 1800 && sum.byGroup['腿']?.volume === 3200 && sum.byGroup['核心']?.volume === 0,
      JSON.stringify(sum.byGroup));
    check('不修改入参', JSON.stringify(mixed) === snapshot);

    const empty = planWorkoutSummary([]);
    check('空数组 → 零值', JSON.stringify(empty) === JSON.stringify(zero), JSON.stringify(empty));
    check('null / undefined / 非数组 → 零值不抛',
      JSON.stringify(planWorkoutSummary(null)) === JSON.stringify(zero)
      && JSON.stringify(planWorkoutSummary(undefined)) === JSON.stringify(zero)
      && JSON.stringify(planWorkoutSummary('nope')) === JSON.stringify(zero)
      && JSON.stringify(planWorkoutSummary({})) === JSON.stringify(zero));
    check('全部脏数据 → 零值且 skipped = 条数', (() => {
      const r = planWorkoutSummary([null, {}, { exerciseId: 'x' }, { exerciseId: 'back-squat', sets: -2, reps: 5 }]);
      return r.totalVolume === 0 && r.counted === 0 && r.skipped === 4;
    })(), JSON.stringify(planWorkoutSummary([null, {}, { exerciseId: 'x' }, { exerciseId: 'back-squat', sets: -2, reps: 5 }])));
  } catch (e) {
    check('planWorkoutSummary 处理脏数据时抛异常（应为 0）', false, String(e && e.message || e));
  }

  return { passed, failed: failures.length, failures };
}

if (process.argv?.[1] && process.argv[1].endsWith('gym.test.mjs')) {
  const r = await run();
  for (const f of r.failures) console.log('  ✗ ' + f.name + ': ' + f.error);
  console.log('[gym] ' + r.passed + ' passed / ' + r.failed + ' failed');
  if (r.failed) process.exitCode = 1;
}

export { run };
