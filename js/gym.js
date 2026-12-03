// 健身模块数据层：动作库 + 器械使用说明 + 纯函数。
// 视图（views/gym.js）与路由在下一轮实现；本文件不碰 DOM、不读存储、不发网络请求，可在 Node 里直接测。
//
// 数据口径：
// - 动作技术要点按 ACSM《Guidelines for Exercise Testing and Prescription》与 NSCA《Essentials of
//   Strength Training and Conditioning》里的通用技术原则整理：脊柱中立、肩胛稳定、关节对位、
//   全程可控、不憋气。面向普通健身人群的通用建议，不替代康复或医疗指导。
// - 中文名用国内健身房通用叫法，英文缩写与俗称放 aliases。
// - 动作 id 是英文小写短横线；alternatives 指向真实存在的 id，且至少一条同肌群替代。
//
// 检索语义与 js/foods.js 的 findFood / searchFoods 保持一致（直接复用它的 normalizeName），
// 这样两个库里「搜同一个词」的归一口径完全一致。

import { normalizeName } from './foods.js';

// 允许枚举：动作主肌群 / 器械 / 难度 / 类型。测试按这四个清单校验数据。
export const EXERCISE_GROUPS = ['胸', '背', '肩', '腿', '臀', '核心', '手臂', '全身'];
export const EXERCISE_EQUIPMENT = ['杠铃', '哑铃', '器械', '绳索', '自重', '弹力带', '壶铃'];
export const EXERCISE_LEVELS = ['入门', '进阶', '高级'];
export const EXERCISE_TYPES = ['复合', '孤立', '拉伸'];

// 非标准叫法 → 枚举值（检索容错，不改数据本身）。
const GROUP_ALIASES = {
  胸部: '胸', 背部: '背', 肩部: '肩', 腿部: '腿', 下肢: '腿', 臀部: '臀', 髋: '臀',
  腹部: '核心', 腹肌: '核心', 核心区: '核心', 手臂部: '手臂', 全身性: '全身',
};
const EQUIPMENT_ALIASES = {
  杠铃类: '杠铃', 哑铃类: '哑铃', 固定器械: '器械', 器械类: '器械', 无器械: '自重',
  徒手: '自重', 自重训练: '自重', 阻力带: '弹力带', 弹力绳: '弹力带', 龙门架: '绳索',
  拉力器: '绳索', 绳索类: '绳索', 壶铃类: '壶铃',
};

const round1 = (n) => Math.round((Number(n) + Number.EPSILON) * 10) / 10;

export const EXERCISES = [
  // ---------- 胸 ----------
  {
    id: 'barbell-bench-press',
    name: '杠铃卧推',
    aliases: ['平板卧推', '卧推'],
    group: '胸',
    secondary: ['肱三头肌', '三角肌前束'],
    equipment: '杠铃',
    level: '进阶',
    type: '复合',
    cues: [
      '躺下后先把肩胛骨向后向下收紧顶在凳面上，臀部始终贴凳',
      '握距略宽于肩，杠铃落到乳头下方 1~2 厘米，最低点前臂垂直于地面',
      '双脚踩实地面，把杠往脚的方向压，形成上下肢对抗的稳定',
      '推起时肘部与躯干保持约 45~70 度夹角，顶端不锁死肘关节',
    ],
    mistakes: [
      '耸肩、肩胛骨前伸，让肩关节替胸大肌发力',
      '杠铃落到胸口后靠弹跳起杠，最低点失去控制',
      '臀部离凳、腰部过度反弓，把卧推做成了下斜推',
    ],
    breathing: '下放时吸气，推起过最难点时呼气；大重量可在顶端换气，全程不憋气超过 3 秒',
    alternatives: ['dumbbell-bench-press', 'push-up'],
  },
  {
    id: 'dumbbell-bench-press',
    name: '哑铃卧推',
    aliases: ['哑铃平板卧推'],
    group: '胸',
    secondary: ['肱三头肌', '三角肌前束'],
    equipment: '哑铃',
    level: '进阶',
    type: '复合',
    cues: [
      '哑铃下放到上臂与躯干约 45 度、肘部略低于胸，别再往下砸',
      '顶端两只哑铃不要相撞，留一点距离让胸持续吃力',
      '肩胛骨收紧下沉、双脚踩实，臀部不离凳',
      '手腕保持中立，哑铃柄压在掌根，不要向后折腕',
    ],
    mistakes: [
      '下放过深，肩前侧被拉扯',
      '顶端两只哑铃相撞泄力',
      '手腕后折，力量压在腕关节而不是胸肌上',
    ],
    breathing: '下放时吸气，推起时呼气',
    alternatives: ['barbell-bench-press', 'incline-bench-press'],
  },
  {
    id: 'incline-bench-press',
    name: '上斜卧推',
    aliases: ['上斜杠铃卧推', '上斜板卧推'],
    group: '胸',
    secondary: ['三角肌前束', '肱三头肌'],
    equipment: '杠铃',
    level: '进阶',
    type: '复合',
    cues: [
      '靠背调到 30~45 度，超过 45 度就变成肩推了',
      '杠铃落点在锁骨下方，肘部略收，前臂在最低点垂直地面',
      '上背贴凳、肩胛骨收紧，双脚踩实',
      '不要为了推起而把腰拱起来，肋骨保持下沉',
    ],
    mistakes: [
      '凳子角度太大，三角肌前束全程代偿',
      '杠铃落点太高压到喉咙和肩前侧',
      '腰部离凳，用反弓换行程',
    ],
    breathing: '下放时吸气，推起时呼气',
    alternatives: ['dumbbell-bench-press', 'push-up'],
  },
  {
    id: 'push-up',
    name: '俯卧撑',
    aliases: ['伏地挺身', '标准俯卧撑'],
    group: '胸',
    secondary: ['肱三头肌', '三角肌前束', '核心'],
    equipment: '自重',
    level: '入门',
    type: '复合',
    cues: [
      '双手略宽于肩、指尖朝前，掌根在肩正下方稍外侧',
      '从头到脚跟一条直线，腹部和臀部同时收紧',
      '胸口下降到离地约一拳，肘部向后约 45 度而不是完全外展',
      '推起时把地面推远、肩胛骨前伸顶出去',
    ],
    mistakes: [
      '塌腰撅臀，腰椎代偿',
      '手肘完全外展成 T 字，肩关节吃劲',
      '只做半程，头先探下去而胸口没降',
    ],
    breathing: '下放时吸气，推起时呼气',
    alternatives: ['knee-push-up', 'dumbbell-bench-press'],
  },
  {
    id: 'knee-push-up',
    name: '跪姿俯卧撑',
    aliases: ['半程俯卧撑'],
    group: '胸',
    secondary: ['肱三头肌', '三角肌前束'],
    equipment: '自重',
    level: '入门',
    type: '复合',
    cues: [
      '膝盖着地、小腿抬起交叉，从膝到肩保持一条直线',
      '双手略宽于肩，掌根在肩正下方',
      '胸口降到接近地面再推起，臀部不要向后坐',
      '全程收紧腹部，避免塌腰',
    ],
    mistakes: [
      '只靠手臂小幅抖动，胸口几乎没动',
      '臀部后坐，把动作折叠成鞠躬',
      '塌腰让下背代偿',
    ],
    breathing: '下放时吸气，推起时呼气',
    alternatives: ['push-up', 'cable-fly'],
  },
  {
    id: 'cable-fly',
    name: '绳索夹胸',
    aliases: ['龙门架夹胸', '绳索飞鸟'],
    group: '胸',
    secondary: ['三角肌前束'],
    equipment: '绳索',
    level: '进阶',
    type: '孤立',
    cues: [
      '两侧滑轮调到略高于肩，双脚前后站稳、身体前倾约 10~15 度',
      '手肘保持固定的小角度，靠大臂向内合拢而不是屈肘',
      '合拢时双手在胸前交叉挤压 1 秒',
      '回放到胸肌有拉伸感即停，不要让配重片撞到底',
    ],
    mistakes: [
      '用肘关节屈伸当推举做',
      '重量过大靠身体前后摆',
      '回放幅度过大，拉扯肩关节前侧',
    ],
    breathing: '合拢时呼气，回放时吸气',
    alternatives: ['pec-deck', 'dumbbell-bench-press'],
  },
  {
    id: 'pec-deck',
    name: '蝴蝶机夹胸',
    aliases: ['蝴蝶机', '坐姿夹胸'],
    group: '胸',
    secondary: ['三角肌前束'],
    equipment: '器械',
    level: '入门',
    type: '孤立',
    cues: [
      '座椅高度调到把手与乳头齐平',
      '后背与后脑贴住靠垫，肩胛骨收紧',
      '前臂贴住靠垫匀速合拢，肘部略低于肩',
      '回放到胸肌有拉伸感即停，不让配重砸底',
    ],
    mistakes: [
      '座椅过高或过低，肩关节被顶住',
      '靠惯性甩重量',
      '回放超过肩关节舒适范围',
    ],
    breathing: '合拢时呼气，回放时吸气',
    alternatives: ['cable-fly', 'push-up'],
  },
  {
    id: 'dip',
    name: '双杠臂屈伸',
    aliases: ['双杠撑体', '臂屈伸'],
    group: '胸',
    secondary: ['肱三头肌', '三角肌前束'],
    equipment: '自重',
    level: '高级',
    type: '复合',
    cues: [
      '双手撑杠后先沉肩把身体撑稳，再开始下放',
      '身体略前倾、肘部向后约 30 度，不要完全外展',
      '下放到上臂与地面平行即止，肩不适就减小幅度',
      '推起时把身体推离杠，顶端不耸肩',
    ],
    mistakes: [
      '下放过深，肩关节被过度伸展',
      '靠踢腿摆动借力',
      '耸肩缩颈，重量全压在斜方肌上',
    ],
    breathing: '下放时吸气，推起时呼气',
    alternatives: ['push-up', 'close-grip-bench'],
  },
  {
    id: 'doorway-chest-stretch',
    name: '门框胸肌拉伸',
    aliases: ['胸肌拉伸'],
    group: '胸',
    secondary: ['三角肌前束'],
    equipment: '自重',
    level: '入门',
    type: '拉伸',
    cues: [
      '前臂贴住门框，肘部略高于肩',
      '同侧脚向前迈半步，重心前移直到胸前有拉伸感',
      '保持 20~30 秒不憋气，再换边',
      '拉伸感应该在胸肌，肩关节前侧出现刺痛就退回一点',
    ],
    mistakes: [
      '肘部过低，只拉到肩前而不是胸肌',
      '弹震式前后晃',
      '憋气用力压，越压越僵',
    ],
    breathing: '缓慢深吸气，呼气时把重心再前移一点',
    alternatives: ['pec-deck', 'cable-fly'],
  },

  // ---------- 背 ----------
  {
    id: 'pull-up',
    name: '引体向上',
    aliases: ['正手引体向上', '引体'],
    group: '背',
    secondary: ['肱二头肌', '核心'],
    equipment: '自重',
    level: '进阶',
    type: '复合',
    cues: [
      '正握略宽于肩，悬垂时先沉肩把肩胛骨向下收紧再拉',
      '想象用肘部往腰的方向拉、胸口靠近杠',
      '拉到下巴过杠或上胸接近杠',
      '下放有控制地到手臂接近伸直，最后不完全放松肩',
    ],
    mistakes: [
      '踢腿摆动借力',
      '耸肩、只用手臂拉',
      '下放直接掉，肩关节被拉扯',
    ],
    breathing: '上拉时呼气，下放时吸气',
    alternatives: ['assisted-pull-up', 'lat-pulldown'],
  },
  {
    id: 'assisted-pull-up',
    name: '辅助引体向上',
    aliases: ['弹力带引体向上', '弹力带引体'],
    group: '背',
    secondary: ['肱二头肌'],
    equipment: '弹力带',
    level: '入门',
    type: '复合',
    cues: [
      '弹力带套在杠上，单膝或脚掌踩住带子',
      '先沉肩再拉，轨迹与标准引体一致',
      '拉不动时换更细的助力带，而不是加大摆动',
      '下放同样要慢，用 2 秒回到起始位',
    ],
    mistakes: [
      '带子踩得太短，靠弹力把人弹上去',
      '蹬腿蹿上去，助力带变成弹射器',
      '只做上拉半程',
    ],
    breathing: '上拉时呼气，下放时吸气',
    alternatives: ['lat-pulldown', 'pull-up'],
  },
  {
    id: 'lat-pulldown',
    name: '高位下拉',
    aliases: ['下拉', '高位下拉机'],
    group: '背',
    secondary: ['肱二头肌'],
    equipment: '器械',
    level: '入门',
    type: '复合',
    cues: [
      '大腿卡在挡垫下，躯干后仰约 10~15 度并保持住',
      '握距略宽于肩，先沉肩再拉',
      '把横杆拉到锁骨位置，肘部向下向后',
      '回放到手臂接近伸直、肩胛骨上提，让背阔肌充分拉长',
    ],
    mistakes: [
      '后仰过大，把下拉做成划船',
      '拉到颈后，肩关节前侧受压',
      '用手臂甩重量、身体上下起伏',
    ],
    breathing: '下拉时呼气，回放时吸气',
    alternatives: ['pull-up', 'seated-row'],
  },
  {
    id: 'barbell-row',
    name: '杠铃划船',
    aliases: ['俯身杠铃划船', '杠铃俯身划船'],
    group: '背',
    secondary: ['肱二头肌', '核心'],
    equipment: '杠铃',
    level: '进阶',
    type: '复合',
    cues: [
      '屈髋俯身约 45 度，背部保持中立、核心收紧',
      '杠铃拉到下腹（肚脐附近），肘部沿身体两侧向后',
      '顶端夹紧肩胛骨 1 秒，再控制下放',
      '下放时让肩胛骨前伸、背阔肌拉长，但不塌腰',
    ],
    mistakes: [
      '圆背拉起，腰椎压力大',
      '用腰部甩起重量',
      '拉得太高到胸口，变成耸肩',
    ],
    breathing: '拉起时呼气，下放时吸气；下一组前先吸气收紧核心',
    alternatives: ['dumbbell-row', 'seated-row'],
  },
  {
    id: 'dumbbell-row',
    name: '哑铃单臂划船',
    aliases: ['单臂划船', '哑铃划船'],
    group: '背',
    secondary: ['肱二头肌', '三角肌后束'],
    equipment: '哑铃',
    level: '入门',
    type: '复合',
    cues: [
      '一手一膝撑凳，背部与地面接近平行、不塌腰',
      '哑铃从肩正下方拉到髋部旁，肘部贴身向后',
      '顶端停 1 秒挤背，再慢放到手臂伸直',
      '先动肩胛骨，再动手臂',
    ],
    mistakes: [
      '上身随哑铃旋转甩动',
      '耸肩，用斜方肌上部发力',
      '肘部外展，把哑铃拉向大腿外侧',
    ],
    breathing: '拉起时呼气，下放时吸气',
    alternatives: ['barbell-row', 'seated-row'],
  },
  {
    id: 'seated-row',
    name: '坐姿划船',
    aliases: ['坐姿绳索划船', '绳索划船'],
    group: '背',
    secondary: ['肱二头肌', '三角肌后束'],
    equipment: '器械',
    level: '入门',
    type: '复合',
    cues: [
      '胸口贴住挡垫或坐直不塌腰，膝盖微屈',
      '把手拉到腹部，肘部贴身向后',
      '顶端夹紧肩胛骨，肩膀不耸',
      '回放时肩胛骨前伸、背阔肌拉长，躯干不前倾后倒',
    ],
    mistakes: [
      '靠上身前后晃借力',
      '耸肩，脖子跟着用力',
      '只用手臂拉、肩胛骨不动',
    ],
    breathing: '拉时呼气，回放时吸气',
    alternatives: ['barbell-row', 'lat-pulldown'],
  },
  {
    id: 'straight-arm-pulldown',
    name: '直臂下压',
    aliases: ['直臂下拉'],
    group: '背',
    secondary: ['肱三头肌', '核心'],
    equipment: '绳索',
    level: '进阶',
    type: '孤立',
    cues: [
      '面对高位滑轮站立，双手握杆，手臂几乎伸直',
      '保持肘部固定的小角度，用大臂把杆从头上拉到髋部',
      '拉到髋部时挤背 1 秒，感受背阔肌收紧',
      '回放时让手臂升到耳朵附近，肩胛骨跟着上提',
    ],
    mistakes: [
      '变成三头下压，靠肘关节屈伸',
      '重量过大用腰前后摆',
      '耸肩，斜方肌抢走了目标肌群的活',
    ],
    breathing: '下拉时呼气，回放时吸气',
    alternatives: ['lat-pulldown', 'dumbbell-row'],
  },
  {
    id: 'back-extension',
    name: '山羊挺身',
    aliases: ['罗马椅挺身', '下背伸展'],
    group: '背',
    secondary: ['臀', '腿'],
    equipment: '器械',
    level: '入门',
    type: '孤立',
    cues: [
      '罗马椅高度调到髋骨上缘略高于靠垫',
      '双手抱胸，脊柱保持中立起落',
      '起身到身体与腿成一条直线即停，不刻意后仰',
      '下放到底让髋屈，感受臀部和腿后侧拉伸',
    ],
    mistakes: [
      '起身过度后仰，挤压腰椎',
      '靠惯性快速上下甩',
      '圆背起身，腰椎替臀腿受力',
    ],
    breathing: '下放时吸气，起身时呼气',
    alternatives: ['barbell-row', 'glute-bridge'],
  },
  {
    id: 'cat-cow',
    name: '猫牛式',
    aliases: ['猫式伸展', '猫牛'],
    group: '背',
    secondary: ['核心'],
    equipment: '自重',
    level: '入门',
    type: '拉伸',
    cues: [
      '四点跪姿，手在肩下、膝在髋下',
      '吸气时坐骨向后、胸口向前，腰椎自然下沉',
      '呼气时尾骨内卷、背部拱起，下巴微收',
      '从骨盆开始逐节活动脊柱，动作跟着呼吸走',
    ],
    mistakes: [
      '只在腰上大幅晃动，颈椎跟着甩',
      '憋气做完一组',
      '手肘锁死，肩膀代偿',
    ],
    breathing: '吸气塌腰抬头，呼气拱背低头，一吸一呼为一组',
    alternatives: ['back-extension', 'doorway-chest-stretch'],
  },
// ---------- 肩 ----------
  {
    id: 'overhead-press',
    name: '站姿杠铃推举',
    aliases: ['杠铃肩推', '军事推举', '肩推'],
    group: '肩',
    secondary: ['肱三头肌', '核心'],
    equipment: '杠铃',
    level: '进阶',
    type: '复合',
    cues: [
      '杠铃放在锁骨上、握距略宽于肩，最低点前臂垂直地面',
      '收紧臀部与核心，肋骨下沉不塌腰',
      '杠铃沿脸部前方垂直推起，接近伸直时把头穿过杠下',
      '下放回到锁骨位置，手腕全程中立',
    ],
    mistakes: [
      '腰部过度反弓，把杠推成了斜上',
      '借腿蹬地借力（那已经是借力推举）',
      '杠铃绕到脑后，肩关节别着劲',
    ],
    breathing: '推起时呼气，下放时吸气；大重量起杠前深吸气收紧核心',
    alternatives: ['dumbbell-shoulder-press', 'lateral-raise'],
  },
  {
    id: 'dumbbell-shoulder-press',
    name: '哑铃肩推',
    aliases: ['坐姿哑铃推举', '哑铃推举'],
    group: '肩',
    secondary: ['肱三头肌'],
    equipment: '哑铃',
    level: '入门',
    type: '复合',
    cues: [
      '靠背调到 80~90 度，哑铃放耳侧、肘部略前于身体',
      '推起时两只哑铃走略向内的弧线，顶端不相撞',
      '下放到上臂与地面平行或略低，前臂始终垂直',
      '腰背贴住靠垫，不拱腰',
    ],
    mistakes: [
      '下放过低，肩关节被过度外旋',
      '拱腰借力，腰椎代偿',
      '手腕后折压腕',
    ],
    breathing: '推起时呼气，下放时吸气',
    alternatives: ['overhead-press', 'lateral-raise'],
  },
  {
    id: 'lateral-raise',
    name: '哑铃侧平举',
    aliases: ['侧平举'],
    group: '肩',
    secondary: ['斜方肌'],
    equipment: '哑铃',
    level: '入门',
    type: '孤立',
    cues: [
      '站姿微屈膝，哑铃在身体两侧、肘部保持微屈',
      '用肩带动把哑铃抬到与肩同高，肘略高于手',
      '抬到肩高即停，不要继续耸肩上抬',
      '下放用 3 秒慢放，感受三角肌中束',
    ],
    mistakes: [
      '耸肩，用斜方肌把哑铃提起来',
      '甩身体借力，哑铃靠惯性上去',
      '抬过肩还继续转腕，变成倒水',
    ],
    breathing: '抬起时呼气，下放时吸气',
    alternatives: ['dumbbell-shoulder-press', 'front-raise'],
  },
  {
    id: 'front-raise',
    name: '哑铃前平举',
    aliases: ['前平举'],
    group: '肩',
    secondary: ['胸'],
    equipment: '哑铃',
    level: '入门',
    type: '孤立',
    cues: [
      '站直、核心收紧，哑铃放在体前大腿前侧',
      '手臂接近伸直，把哑铃抬到与肩同高',
      '抬到肩高即停，不甩腰',
      '下放用 2~3 秒控制',
    ],
    mistakes: [
      '身体后仰把哑铃甩起来',
      '抬过肩继续向上',
      '耸肩，斜方肌抢走了目标肌群的活',
    ],
    breathing: '抬起时呼气，下放时吸气',
    alternatives: ['lateral-raise', 'overhead-press'],
  },
  {
    id: 'reverse-fly',
    name: '俯身飞鸟',
    aliases: ['反向飞鸟', '俯身侧平举'],
    group: '肩',
    secondary: ['斜方肌', '三角肌后束'],
    equipment: '哑铃',
    level: '进阶',
    type: '孤立',
    cues: [
      '屈髋俯身至上身接近水平，背部保持中立',
      '哑铃在胸下、肘部微屈，手臂向两侧展开',
      '展开到与肩同高、肩胛骨夹紧 1 秒',
      '下放有控制，不让哑铃自由落体',
    ],
    mistakes: [
      '用腰甩起，背部没吃到力',
      '耸肩，斜方肌抢走了目标肌群的活',
      '重量过大，把动作做成划船',
    ],
    breathing: '展开时呼气，回放时吸气',
    alternatives: ['face-pull', 'lateral-raise'],
  },
  {
    id: 'face-pull',
    name: '绳索面拉',
    aliases: ['面拉'],
    group: '肩',
    secondary: ['斜方肌', '三角肌后束'],
    equipment: '绳索',
    level: '入门',
    type: '孤立',
    cues: [
      '滑轮调到与脸同高，双手握绳、掌心相对',
      '把绳子拉向脸，肘部抬到与肩同高并向外展开',
      '拉到最紧时双手在耳侧、肩胛骨夹紧 1 秒',
      '回放有控制，让肩胛骨前伸',
    ],
    mistakes: [
      '重量过大用腰后仰',
      '肘部下垂，把面拉做成划船',
      '拉得太低到胸口',
    ],
    breathing: '拉时呼气，回放时吸气',
    alternatives: ['reverse-fly', 'lateral-raise'],
  },
  {
    id: 'shrug',
    name: '耸肩，斜方肌抢走了目标肌群的活',
    aliases: ['杠铃耸肩', '斜方肌耸肩'],
    group: '肩',
    secondary: ['斜方肌'],
    equipment: '杠铃',
    level: '入门',
    type: '孤立',
    cues: [
      '站直握杠，手臂伸直垂在体前',
      '只让肩膀垂直向上耸，不要转圈',
      '顶端停 1~2 秒，再完全放下让斜方肌拉长',
      '下巴微收，不向前探头',
    ],
    mistakes: [
      '转肩绕圈，肩关节磨损',
      '靠屈肘把杠提起来',
      '幅度太小只抖一下',
    ],
    breathing: '上耸时呼气，下放时吸气',
    alternatives: ['face-pull', 'reverse-fly'],
  },

  // ---------- 腿 ----------
  {
    id: 'back-squat',
    name: '深蹲',
    aliases: ['杠铃深蹲', '后蹲'],
    group: '腿',
    secondary: ['臀', '核心'],
    equipment: '杠铃',
    level: '进阶',
    type: '复合',
    cues: [
      '杠铃放在斜方肌上部（高杠）或三角肌后束上（低杠），双手锁住杠铃',
      '双脚与肩同宽，脚尖向外 15~30 度',
      '髋膝同时屈，膝盖方向始终跟脚尖一致，蹲到大腿与地面平行或略低',
      '全程背部中立、核心收紧，脚掌三点（大脚趾、小脚趾、脚跟）压地起身',
    ],
    mistakes: [
      '膝盖内扣，膝关节受力不均',
      '起身时臀部先起、上身过度前倾（早安式）',
      '脚跟离地，或者只蹲四分之一幅度',
    ],
    breathing: '下蹲前深吸气收紧核心，起身过最难点时呼气',
    alternatives: ['goblet-squat', 'leg-press'],
  },
  {
    id: 'goblet-squat',
    name: '高脚杯深蹲',
    aliases: ['哑铃深蹲', '杯式深蹲'],
    group: '腿',
    secondary: ['臀', '核心'],
    equipment: '哑铃',
    level: '入门',
    type: '复合',
    cues: [
      '双手捧住哑铃一端贴在胸前，肘部向下',
      '双脚略宽于肩，脚尖外展',
      '髋向后坐、膝盖跟脚尖同向打开，蹲到肘部接近膝盖内侧',
      '起身时脚掌压地、胸口保持抬起',
    ],
    mistakes: [
      '哑铃离身体太远，上身被迫前倾',
      '膝盖内扣，膝关节受力不均',
      '起身先抬臀，腰先累',
    ],
    breathing: '下蹲时吸气，起身时呼气',
    alternatives: ['back-squat', 'lunge'],
  },
  {
    id: 'leg-press',
    name: '腿举',
    aliases: ['倒蹬', '腿举机'],
    group: '腿',
    secondary: ['臀'],
    equipment: '器械',
    level: '入门',
    type: '复合',
    cues: [
      '背与臀部完全贴住靠垫，腰部不留空隙',
      '双脚与肩同宽踩在踏板中部，脚尖略外',
      '下放到膝关节约 90 度，臀部始终不离垫',
      '推起时膝盖不锁死，方向跟脚尖一致',
    ],
    mistakes: [
      '下放过深，骨盆卷起、腰椎离垫',
      '顶端把膝盖锁死',
      '膝盖内扣，内侧受力过大',
    ],
    breathing: '下放时吸气，推起时呼气',
    alternatives: ['back-squat', 'bulgarian-split-squat'],
  },
  {
    id: 'leg-extension',
    name: '坐姿腿屈伸',
    aliases: ['腿屈伸', '腿屈伸机'],
    group: '腿',
    secondary: [],
    equipment: '器械',
    level: '入门',
    type: '孤立',
    cues: [
      '靠背调到膝关节对准器械转轴',
      '挡垫放在小腿下端、脚背上方',
      '伸膝到腿接近伸直即停，顶端停 1 秒',
      '下放用 2~3 秒控制，不让配重撞底',
    ],
    mistakes: [
      '重量过大，靠身体上抬借力',
      '顶端猛甩膝盖',
      '座椅没调好，膝关节不在转轴上',
    ],
    breathing: '伸直时呼气，下放时吸气',
    alternatives: ['leg-press', 'lunge'],
  },
  {
    id: 'leg-curl',
    name: '俯卧腿弯举',
    aliases: ['腿弯举', '腿弯举机'],
    group: '腿',
    secondary: ['臀'],
    equipment: '器械',
    level: '入门',
    type: '孤立',
    cues: [
      '俯卧时膝关节对准转轴',
      '挡垫贴在跟腱上方，不要压脚背',
      '屈膝把挡垫拉向臀部，顶端停 1 秒',
      '下放用 3 秒控制，腿不完全放松',
    ],
    mistakes: [
      '臀部翘起借力',
      '重量过大甩腿',
      '下放让配重砸底',
    ],
    breathing: '屈膝时呼气，下放时吸气',
    alternatives: ['romanian-deadlift', 'leg-extension'],
  },
  {
    id: 'bulgarian-split-squat',
    name: '保加利亚分腿蹲',
    aliases: ['保加利亚蹲', '单腿蹲'],
    group: '腿',
    secondary: ['臀', '核心'],
    equipment: '哑铃',
    level: '进阶',
    type: '复合',
    cues: [
      '后脚脚背搭在凳上，前脚向前迈出约一大步',
      '上身略前倾，重心压在前脚全脚掌',
      '下蹲到前腿大腿接近水平，前膝不过度前移',
      '起身靠前脚压地与臀部发力，后腿不蹬',
    ],
    mistakes: [
      '前脚离凳太近，膝盖压力过大',
      '身体左右摇晃',
      '后腿替前腿发力',
    ],
    breathing: '下蹲时吸气，起身时呼气',
    alternatives: ['lunge', 'goblet-squat'],
  },
  {
    id: 'lunge',
    name: '箭步蹲',
    aliases: ['哑铃箭步蹲', '弓步蹲'],
    group: '腿',
    secondary: ['臀', '核心'],
    equipment: '哑铃',
    level: '入门',
    type: '复合',
    cues: [
      '站直、双手持哑铃自然下垂',
      '一条腿向前迈出一大步，前膝与脚尖同向',
      '下蹲到后膝接近地面、前腿大腿接近水平',
      '前脚全脚掌压地起身回到站姿，再换边',
    ],
    mistakes: [
      '步子太小，膝盖超过脚尖太多',
      '身体左右倾斜',
      '后膝直接砸地',
    ],
    breathing: '下蹲时吸气，起身时呼气',
    alternatives: ['bulgarian-split-squat', 'goblet-squat'],
  },
  {
    id: 'calf-raise',
    name: '站姿提踵',
    aliases: ['提踵', '踮脚'],
    group: '腿',
    secondary: [],
    equipment: '器械',
    level: '入门',
    type: '孤立',
    cues: [
      '前脚掌踩在踏板边缘，脚跟悬空',
      '下放到脚跟低于前脚掌，感受跟腱拉伸',
      '提踵到最高点停 1 秒，再慢放 2~3 秒',
      '膝盖保持微屈但不屈伸借力',
    ],
    mistakes: [
      '靠膝盖弹动，小腿没吃满',
      '幅度太小，只抖一下',
      '脚尖过度内旋或外旋',
    ],
    breathing: '提踵时呼气，下放时吸气',
    alternatives: ['leg-press', 'lunge'],
  },
  {
    id: 'romanian-deadlift',
    name: '罗马尼亚硬拉',
    aliases: ['直腿硬拉', 'RDL'],
    group: '腿',
    secondary: ['臀', '核心'],
    equipment: '杠铃',
    level: '进阶',
    type: '复合',
    cues: [
      '站直握杠，膝盖微屈并保持这个角度不变',
      '髋向后推，杠铃贴着大腿下滑到膝下或小腿中部',
      '背部中立、肩胛骨收紧，感受腿后侧被拉长',
      '起身靠臀部向前顶，杠铃贴腿回到站直',
    ],
    mistakes: [
      '越做越屈膝，变成了硬拉或深蹲',
      '圆背，腰椎代偿',
      '杠铃离身体太远，腰部吃力',
    ],
    breathing: '下放时吸气，起身时呼气',
    alternatives: ['leg-curl', 'back-squat'],
  },
  {
    id: 'standing-hamstring-stretch',
    name: '站姿腿后侧拉伸',
    aliases: ['腘绳肌拉伸', '腿后侧拉伸'],
    group: '腿',
    secondary: [],
    equipment: '自重',
    level: '入门',
    type: '拉伸',
    cues: [
      '一条腿伸直、脚跟放在矮凳上，脚尖回勾',
      '髋部折叠、胸口向脚尖方向靠近，背保持直',
      '到大腿后侧有拉伸感即停，保持 20~30 秒',
      '支撑腿微屈站稳，别锁死膝盖',
    ],
    mistakes: [
      '弓背去够脚尖',
      '弹震式下压，容易拉伤',
      '憋气，肌肉反而更紧',
    ],
    breathing: '缓慢深呼吸，呼气时把幅度加深一点',
    alternatives: ['leg-curl', 'romanian-deadlift'],
  },

  // ---------- 臀 ----------
  {
    id: 'hip-thrust',
    name: '杠铃臀推',
    aliases: ['臀推', '臀冲'],
    group: '臀',
    secondary: ['腿', '核心'],
    equipment: '杠铃',
    level: '进阶',
    type: '复合',
    cues: [
      '上背（肩胛骨下缘）靠在凳边，杠铃垫好护垫压在髋部',
      '双脚与肩同宽，脚跟离臀约一掌半',
      '顶起时收下巴、肋骨下沉，顶到肩髋膝成一条直线',
      '顶端夹臀 1 秒，下放有控制，不让杠铃砸地',
    ],
    mistakes: [
      '靠腰部反弓顶起',
      '脚放得太远，腿后侧替臀部发力',
      '幅度过大，腰椎过伸',
    ],
    breathing: '顶起时呼气，下放时吸气',
    alternatives: ['glute-bridge', 'step-up'],
  },
  {
    id: 'glute-bridge',
    name: '臀桥',
    aliases: ['自重臀桥'],
    group: '臀',
    secondary: ['核心'],
    equipment: '自重',
    level: '入门',
    type: '孤立',
    cues: [
      '仰卧屈膝，脚跟离臀约一掌',
      '收紧腹部，先把下背贴地再顶髋',
      '顶到肩、髋、膝成一条直线，夹臀 1~2 秒',
      '下放时臀部轻触地面即起，不停顿太久',
    ],
    mistakes: [
      '用腰发力顶成反弓',
      '脚离臀太远，腿后侧代偿',
      '幅度太小，臀部没真正收缩',
    ],
    breathing: '顶起时呼气，下放时吸气',
    alternatives: ['hip-thrust', 'cable-kickback'],
  },
  {
    id: 'cable-kickback',
    name: '绳索后踢腿',
    aliases: ['后踢腿', '绳索臀踢'],
    group: '臀',
    secondary: ['腿'],
    equipment: '绳索',
    level: '入门',
    type: '孤立',
    cues: [
      '脚踝绑带接低位滑轮，身体略前倾扶稳',
      '支撑腿微屈，工作腿向后上方蹬直',
      '顶端夹臀 1 秒，腰不塌',
      '回放有控制，不让配重把腿拉走',
    ],
    mistakes: [
      '靠腰后仰甩腿',
      '幅度过大，腰椎过伸',
      '支撑腿锁死，膝盖被别住',
    ],
    breathing: '后踢时呼气，回放时吸气',
    alternatives: ['glute-bridge', 'hip-thrust'],
  },
  {
    id: 'hip-abduction',
    name: '坐姿髋外展',
    aliases: ['髋外展', '夹腿机'],
    group: '臀',
    secondary: [],
    equipment: '器械',
    level: '入门',
    type: '孤立',
    cues: [
      '坐姿，背贴靠垫，双腿外侧贴住挡垫',
      '用臀部外侧发力把双腿向外打开',
      '打开到最大幅度停 1 秒',
      '回收用 2 秒控制，不让配重撞底',
    ],
    mistakes: [
      '身体前倾借力',
      '靠惯性快速开合',
      '重量过大，只做小幅抖动',
    ],
    breathing: '外展时呼气，回收时吸气',
    alternatives: ['cable-kickback', 'glute-bridge'],
  },
  {
    id: 'step-up',
    name: '台阶登阶',
    aliases: ['登阶', '箱上登阶'],
    group: '臀',
    secondary: ['腿', '核心'],
    equipment: '哑铃',
    level: '入门',
    type: '复合',
    cues: [
      '箱子高度以踩上去时膝盖约 90 度为宜',
      '一只脚整只踩上箱面，另一只脚留在原地',
      '靠踩箱那条腿的臀部与腿部发力站起，后腿不蹬地',
      '上去后慢慢退下，左右交替',
    ],
    mistakes: [
      '后腿蹬地借力',
      '箱子太高，膝盖压力大',
      '身体前倾塌腰',
    ],
    breathing: '上台阶时呼气，下台阶时吸气',
    alternatives: ['hip-thrust', 'bulgarian-split-squat'],
  },
// ---------- 核心 ----------
  {
    id: 'plank',
    name: '平板支撑',
    aliases: ['平板撑', '肘撑'],
    group: '核心',
    secondary: ['肩', '臀'],
    equipment: '自重',
    level: '入门',
    type: '孤立',
    cues: [
      '肘部在肩正下方，前臂平行贴地',
      '从头到脚跟一条直线，腹部与臀部同时收紧',
      '主动把肋骨向下收，别塌腰也别撅臀',
      '保持均匀呼吸，肩胛骨向后向下稳住',
    ],
    mistakes: [
      '塌腰，让腰椎代偿',
      '撅臀省力，核心没参与',
      '憋气耸肩，肩颈代偿',
    ],
    breathing: '全程鼻吸口呼、均匀呼吸，不憋气',
    alternatives: ['side-plank', 'dead-bug'],
  },
  {
    id: 'side-plank',
    name: '侧平板支撑',
    aliases: ['侧支撑'],
    group: '核心',
    secondary: ['肩', '臀'],
    equipment: '自重',
    level: '入门',
    type: '孤立',
    cues: [
      '肘部在肩正下方，身体侧向、双脚叠放',
      '把髋部顶高，从头到脚一条直线',
      '另一只手叉腰或指向天花板',
      '每侧 20~40 秒，保持均匀呼吸',
    ],
    mistakes: [
      '髋部下沉，侧腹没发力',
      '身体前后旋转',
      '肩部塌陷，重量全压在肩关节上',
    ],
    breathing: '均匀呼吸，不憋气',
    alternatives: ['plank', 'dead-bug'],
  },
  {
    id: 'crunch',
    name: '卷腹',
    aliases: ['仰卧卷腹'],
    group: '核心',
    secondary: [],
    equipment: '自重',
    level: '入门',
    type: '孤立',
    cues: [
      '仰卧屈膝，双手轻放耳侧或胸前，不抱头拉颈',
      '呼气时把胸骨向骨盆卷起，肩胛骨离地即可',
      '下放时逐节贴回地面，腹肌保持张力',
      '幅度小而可控，不靠惯性',
    ],
    mistakes: [
      '用手抱头拽颈椎',
      '靠惯性大幅起身（做成了仰卧起坐）',
      '下放时完全放松',
    ],
    breathing: '卷起时呼气，下放时吸气',
    alternatives: ['cable-crunch', 'hanging-leg-raise'],
  },
  {
    id: 'hanging-leg-raise',
    name: '悬垂举腿',
    aliases: ['吊杠举腿', '单杠举腿'],
    group: '核心',
    secondary: ['手臂'],
    equipment: '自重',
    level: '高级',
    type: '复合',
    cues: [
      '悬垂握杠，先沉肩收紧核心，避免身体摆荡',
      '屈膝把腿抬到骨盆高度以上，再慢慢伸直',
      '抬腿时尾骨向上卷，用腹肌而不是髋屈肌甩',
      '下放用 2~3 秒控制，不直接掉腿',
    ],
    mistakes: [
      '身体前后摆荡',
      '只抬到大腿水平',
      '耸肩，肩关节被动拉伸',
    ],
    breathing: '抬腿时呼气，下放时吸气',
    alternatives: ['cable-crunch', 'crunch'],
  },
  {
    id: 'dead-bug',
    name: '死虫式',
    aliases: ['死虫'],
    group: '核心',
    secondary: ['臀'],
    equipment: '自重',
    level: '入门',
    type: '孤立',
    cues: [
      '仰卧，双手指向天花板、髋膝各 90 度',
      '下背贴地，腰与地面的空隙压到最小，再伸出对侧手脚',
      '伸到接近地面但不碰地，回到起始再换边',
      '全程腹部收紧、腰不离地',
    ],
    mistakes: [
      '腰离地拱起，核心没锁住',
      '动作太快靠惯性',
      '屏气，腹压失控',
    ],
    breathing: '伸出手脚时呼气，回收时吸气',
    alternatives: ['plank', 'crunch'],
  },
  {
    id: 'cable-crunch',
    name: '绳索卷腹',
    aliases: ['跪姿绳索卷腹'],
    group: '核心',
    secondary: [],
    equipment: '绳索',
    level: '进阶',
    type: '孤立',
    cues: [
      '跪在高位滑轮前，双手握绳放在头两侧',
      '髋部固定不动，靠腹部收缩把胸口卷向膝盖',
      '卷到底停 1 秒挤腹肌',
      '回放用 3 秒控制，让腹肌拉长但腰不塌',
    ],
    mistakes: [
      '用髋部前后坐，把动作做成体前屈',
      '手臂拉绳子代替腹肌',
      '重量过大塌腰',
    ],
    breathing: '卷下时呼气，回放时吸气',
    alternatives: ['crunch', 'hanging-leg-raise'],
  },
  {
    id: 'russian-twist',
    name: '俄罗斯转体',
    aliases: ['坐姿转体', '负重转体'],
    group: '核心',
    secondary: ['背'],
    equipment: '哑铃',
    level: '进阶',
    type: '复合',
    cues: [
      '坐姿屈膝、上身后倾约 45 度，背保持直',
      '双手持哑铃或抱拳在胸前',
      '以胸椎带动左右转体，骨盆尽量稳定',
      '转到一侧停一下再回中，速度慢于呼吸',
    ],
    mistakes: [
      '只甩手臂不转躯干',
      '圆背，腰椎代偿',
      '重量过大失去控制',
    ],
    breathing: '转向一侧时呼气，回中时吸气',
    alternatives: ['cable-crunch', 'crunch'],
  },

  // ---------- 手臂 ----------
  {
    id: 'barbell-curl',
    name: '杠铃弯举',
    aliases: ['站姿杠铃弯举', '二头弯举'],
    group: '手臂',
    secondary: [],
    equipment: '杠铃',
    level: '入门',
    type: '孤立',
    cues: [
      '站直握杠、握距与肩同宽，肘部贴近身体两侧',
      '只屈肘把杠弯举到肩前，上臂不前移',
      '顶端停一下挤二头肌，下放用 2~3 秒到手臂接近伸直',
      '手腕保持中立，不后折',
    ],
    mistakes: [
      '用腰前后晃甩起',
      '肘部前移，变成肩前举',
      '下放直接掉，离心段全丢了',
    ],
    breathing: '弯举时呼气，下放时吸气',
    alternatives: ['dumbbell-curl', 'hammer-curl'],
  },
  {
    id: 'dumbbell-curl',
    name: '哑铃弯举',
    aliases: ['哑铃交替弯举', '交替弯举'],
    group: '手臂',
    secondary: [],
    equipment: '哑铃',
    level: '入门',
    type: '孤立',
    cues: [
      '站直或坐姿，哑铃自然下垂、掌心向前',
      '肘部固定贴身，屈肘把哑铃举到肩前',
      '举到前臂接近垂直地面即可，不追求碰到肩',
      '下放用 2 秒控制，可左右交替',
    ],
    mistakes: [
      '身体摆动借力',
      '肘部向外抬，肩前束代偿',
      '手腕后折，力量压在腕关节',
    ],
    breathing: '弯举时呼气，下放时吸气',
    alternatives: ['barbell-curl', 'hammer-curl'],
  },
  {
    id: 'hammer-curl',
    name: '锤式弯举',
    aliases: ['锤式哑铃弯举'],
    group: '手臂',
    secondary: [],
    equipment: '哑铃',
    level: '入门',
    type: '孤立',
    cues: [
      '掌心相对握哑铃（中立握），肘部贴身',
      '屈肘举到肩前，全程拇指朝上',
      '顶端停 1 秒，下放用 2~3 秒',
      '肩膀不耸、上臂不前后摆',
    ],
    mistakes: [
      '用肩带起，二头肌没吃满',
      '身体明显后仰借力',
      '幅度太小，只做半程',
    ],
    breathing: '弯举时呼气，下放时吸气',
    alternatives: ['dumbbell-curl', 'barbell-curl'],
  },
  {
    id: 'tricep-pushdown',
    name: '绳索下压',
    aliases: ['三头下压', '绳索臂屈伸'],
    group: '手臂',
    secondary: [],
    equipment: '绳索',
    level: '入门',
    type: '孤立',
    cues: [
      '面对高位滑轮，双手握绳或直杆，肘部夹紧体侧',
      '只伸肘把把手下压到大腿前，肘部不前移',
      '底端把绳子向两侧分开、三头肌收紧 1 秒',
      '回放到前臂略高于水平，肘部始终固定',
    ],
    mistakes: [
      '肘部前后摆动，把动作做成划船',
      '身体前倾压重量',
      '手腕弯曲代偿',
    ],
    breathing: '下压时呼气，回放时吸气',
    alternatives: ['close-grip-bench', 'overhead-tricep-extension'],
  },
  {
    id: 'overhead-tricep-extension',
    name: '过顶臂屈伸',
    aliases: ['颈后臂屈伸', '哑铃过顶臂屈伸'],
    group: '手臂',
    secondary: ['肩'],
    equipment: '哑铃',
    level: '入门',
    type: '孤立',
    cues: [
      '坐姿或站姿，双手托住一只哑铃举过头顶',
      '肘部朝前、贴近耳侧，上臂固定',
      '只屈肘把哑铃下放到颈后，前臂活动',
      '伸肘回到头顶，底端不完全锁死',
    ],
    mistakes: [
      '肘部向外张开',
      '腰部反弓借力',
      '下放过快，拉到肩关节',
    ],
    breathing: '伸肘时呼气，下放时吸气',
    alternatives: ['tricep-pushdown', 'close-grip-bench'],
  },
  {
    id: 'close-grip-bench',
    name: '窄距卧推',
    aliases: ['窄握卧推'],
    group: '手臂',
    secondary: ['胸', '肩'],
    equipment: '杠铃',
    level: '进阶',
    type: '复合',
    cues: [
      '握距与肩同宽（不是越窄越好），手腕中立',
      '下放时肘部贴身向后，杠铃落到胸骨下段',
      '推起时肘部保持内收，顶端不锁死',
      '肩胛骨收紧、双脚踩实',
    ],
    mistakes: [
      '握距过窄压手腕',
      '肘部外展，变成普通卧推',
      '杠铃弹胸，最低点失去控制',
    ],
    breathing: '下放时吸气，推起时呼气',
    alternatives: ['tricep-pushdown', 'overhead-tricep-extension'],
  },

  // ---------- 全身 ----------
  {
    id: 'deadlift',
    name: '硬拉',
    aliases: ['传统硬拉', '杠铃硬拉'],
    group: '全身',
    secondary: ['背', '臀', '腿', '核心'],
    equipment: '杠铃',
    level: '高级',
    type: '复合',
    cues: [
      '杠铃在脚掌中部上方，小腿贴近杠',
      '屈髋屈膝下蹲握杠，背部中立、胸口朝前',
      '起杠前先把杠铃拉紧（拉掉间隙），再脚掌压地、髋膝同时伸展',
      '杠铃全程贴腿，站直时夹臀不后仰',
    ],
    mistakes: [
      '圆背起杠，腰椎先受力',
      '杠铃离身体太远',
      '站直时腰过度后仰',
    ],
    breathing: '起杠前深吸气收紧核心，锁定后呼气；每组重新建立呼吸',
    alternatives: ['kettlebell-swing', 'farmer-carry'],
  },
  {
    id: 'kettlebell-swing',
    name: '壶铃摆动',
    aliases: ['壶铃摆荡', '壶铃荡'],
    group: '全身',
    secondary: ['臀', '核心', '背'],
    equipment: '壶铃',
    level: '进阶',
    type: '复合',
    cues: [
      '壶铃放在身前一步，双手握柄、髋向后推把它荡起来',
      '动力来自髋部快速伸展，手臂只是绳子',
      '壶铃摆到胸口高度即停，不靠肩抬',
      '回摆时让壶铃从两腿之间穿过，髋再向后坐',
    ],
    mistakes: [
      '用手臂抬壶铃（变成前平举）',
      '靠腰伸展、膝盖锁死',
      '回摆时圆背，腰椎被拽着走',
    ],
    breathing: '髋伸展上摆时短促呼气，回摆时吸气',
    alternatives: ['deadlift', 'burpee'],
  },
  {
    id: 'burpee',
    name: '波比跳',
    aliases: ['立卧撑'],
    group: '全身',
    secondary: ['腿', '核心', '肩'],
    equipment: '自重',
    level: '进阶',
    type: '复合',
    cues: [
      '站姿开始，下蹲双手撑地',
      '双脚向后跳成俯卧撑位（可加一个俯卧撑），核心收紧不塌腰',
      '收腿跳回蹲位，再向上跳起、手臂过头',
      '落地屈膝缓冲，节奏稳定不抢时间',
    ],
    mistakes: [
      '塌腰进入平板位',
      '落地膝盖直挺挺砸地',
      '只求快，动作幅度缩水',
    ],
    breathing: '跳起时呼气，落地与下蹲时吸气',
    alternatives: ['kettlebell-swing', 'push-up'],
  },
  {
    id: 'farmer-carry',
    name: '农夫行走',
    aliases: ['农夫走路', '负重行走'],
    group: '全身',
    secondary: ['手臂', '核心', '背'],
    equipment: '哑铃',
    level: '入门',
    type: '复合',
    cues: [
      '双手各持一只重哑铃或壶铃，站直、肩胛骨微收',
      '收紧核心、肋骨下沉，步幅小而稳',
      '走 20~40 米或 30~60 秒，身体不左右倾',
      '放下时屈髋屈膝，背保持中立',
    ],
    mistakes: [
      '耸肩塌背，重量全压在脖子上',
      '身体左右晃，重量左右甩',
      '弯腰直接放下重量',
    ],
    breathing: '全程均匀呼吸，不憋气',
    alternatives: ['kettlebell-swing', 'deadlift'],
  },
];

export const EQUIPMENT_CATEGORIES = ['自由重量', '固定器械', '有氧器械'];

// 器械库：how to set up（怎么调）/ usage（怎么用）/ safety（安全要点）/ targets（练什么）。
export const EQUIPMENT = [
  {
    id: 'smith-machine',
    name: '史密斯机',
    aliases: ['史密斯架', '史密斯'],
    category: '固定器械',
    setup: [
      '挂钩高度调到站直时略低于肩，起杠不用踮脚',
      '安全卡扣设在动作最低点下方 1~2 指，力竭时能被接住',
      '两侧杠铃片对称加载，重量一致',
    ],
    usage: [
      '旋转手腕解锁挂钩，把杠铃从挂钩取下来',
      '沿导轨下放再推起，落点与轨迹由导轨决定',
      '结束时在最低点把杠铃转回挂钩，确认挂稳再松手',
    ],
    safety: [
      '没设安全卡扣不要上重量',
      '不要只在一侧加铃片',
      '上斜卧推时凳面角度要与导轨方向对齐，否则杠铃会顶到架子',
    ],
    targets: ['胸', '肩', '腿', '臀', '手臂'],
  },
  {
    id: 'cable-crossover',
    name: '龙门架（绳索）',
    aliases: ['龙门架', '绳索架', '大飞鸟机', '绳索训练器'],
    category: '固定器械',
    setup: [
      '两侧滑轮高度按动作调：夹胸略高于肩，面拉与脸同高，直臂下压放最高档',
      '配重销插在配重片上，先插小重量确认整段行程',
      '换对应的把手（直杆 / 绳索 / 单手把）',
    ],
    usage: [
      '站到两柱中间，一脚前一脚后站稳',
      '握住把手走到起始位，先让配重离地绷紧',
      '完成动作时用腿和核心稳住身体，不靠配重带动',
      '结束时控制回放，别让配重砸底',
    ],
    safety: [
      '配重销要插到底，避免配重片脱落',
      '回放不让配重砸底，绳索才不容易断',
      '单侧动作左右都要练，避免两侧不平衡',
    ],
    targets: ['胸', '背', '肩', '手臂', '臀', '核心'],
  },
  {
    id: 'leg-press-machine',
    name: '腿举机',
    aliases: ['倒蹬机', '腿举器'],
    category: '固定器械',
    setup: [
      '靠背调到臀部贴紧、腰部不留空隙',
      '脚位放在踏板中部、与肩同宽，脚尖略外',
      '配重销插好，先从小重量试完整活动范围',
    ],
    usage: [
      '坐好、背臀贴垫，双手握把手',
      '双脚蹬起踏板解锁安全杆',
      '下放到膝关节约 90 度，再蹬回到接近伸直',
      '结束时先挂回安全杆再下器械',
    ],
    safety: [
      '膝盖不要在顶端锁死',
      '下放不要让骨盆卷起、腰椎离垫',
      '解锁和复位安全杆要在稳定状态下做',
    ],
    targets: ['腿', '臀'],
  },
  {
    id: 'leg-extension-machine',
    name: '坐姿腿屈伸机',
    aliases: ['腿屈伸机', '腿屈伸器'],
    category: '固定器械',
    setup: [
      '靠背前后调到膝关节对准器械转轴',
      '挡垫高度调到小腿下端、脚踝上方',
      '配重销插好，先试小重量',
    ],
    usage: [
      '坐好、背贴靠垫、双手握把手',
      '伸膝把挡垫抬起，到接近伸直停 1 秒',
      '慢放回起始位，不让配重撞底',
    ],
    safety: [
      '顶端不要猛甩膝盖',
      '重量大到身体离开靠垫，说明太重了',
      '膝关节有伤时减小活动范围',
    ],
    targets: ['腿'],
  },
  {
    id: 'leg-curl-machine',
    name: '俯卧腿弯举机',
    aliases: ['腿弯举机', '腿弯举器'],
    category: '固定器械',
    setup: [
      '俯卧时膝关节对准转轴',
      '挡垫贴在跟腱上方，不要压脚背',
      '配重销插好，先试小重量',
    ],
    usage: [
      '俯卧、髋部贴垫、双手握住把手',
      '屈膝把挡垫拉向臀部，顶端停 1 秒',
      '慢放 2~3 秒回到起始位',
    ],
    safety: [
      '臀部不要翘起借力',
      '下放不要让配重砸底',
      '腰保持中立，别过伸',
    ],
    targets: ['腿', '臀'],
  },
  {
    id: 'chest-press-machine',
    name: '坐姿推胸机',
    aliases: ['推胸机', '坐姿推胸器'],
    category: '固定器械',
    setup: [
      '座椅高度调到把手与乳头齐平',
      '靠背调到手臂推直时肩膀不前倾',
      '配重销插好，先试小重量',
    ],
    usage: [
      '坐好、背臀贴垫，双脚踩地',
      '握住把手向前推，肘部不完全锁死',
      '控制回放到胸肌有拉伸感',
    ],
    safety: [
      '座椅过高会压肩，宁可调低一点',
      '不要耸肩推',
      '回放不要让配重砸底',
    ],
    targets: ['胸', '肩', '手臂'],
  },
  {
    id: 'lat-pulldown-machine',
    name: '高位下拉机',
    aliases: ['高位下拉器', '下拉机'],
    category: '固定器械',
    setup: [
      '大腿挡垫高度调到能卡住大腿',
      '座椅高度调到坐下后手臂伸直能握到横杆',
      '配重销插好，先试小重量',
    ],
    usage: [
      '坐好，大腿卡在挡垫下',
      '握横杆、先沉肩再下拉到锁骨位置',
      '控制回放到手臂接近伸直',
    ],
    safety: [
      '不要拉到颈后',
      '不要靠后仰甩重量',
      '回放别让配重砸底',
    ],
    targets: ['背', '手臂'],
  },
  {
    id: 'seated-row-machine',
    name: '坐姿划船机',
    aliases: ['坐姿划船器', '坐姿拉力器'],
    category: '固定器械',
    setup: [
      '座椅高度调到把手大致在腹部高度',
      '胸垫调到手臂推直时不离开垫子',
      '配重销插好，先试小重量',
    ],
    usage: [
      '脚踩踏板、膝盖微屈、胸口贴垫',
      '拉把手到腹部，肘部贴身向后',
      '控制回放到背阔肌拉长',
    ],
    safety: [
      '不要用腰后仰去拉',
      '回放别让配重砸底',
      '胸垫不要压得太靠前，影响呼吸就往前调一点',
    ],
    targets: ['背', '手臂', '肩'],
  },
  {
    id: 'pec-deck-machine',
    name: '蝴蝶机',
    aliases: ['夹胸机', '蝴蝶机夹胸器'],
    category: '固定器械',
    setup: [
      '座椅高度调到把手与肩（或乳头）齐平',
      '前臂垫角度调到肘部略低于肩',
      '配重销插好，先试小重量',
    ],
    usage: [
      '坐好、背贴靠垫',
      '前臂贴住靠垫向内合拢',
      '慢放回起始位，胸肌有拉伸感即停',
    ],
    safety: [
      '肩前侧有刺痛就减小幅度',
      '不要靠惯性甩',
      '配重别砸底',
    ],
    targets: ['胸', '肩'],
  },
  {
    id: 'squat-rack',
    name: '深蹲架',
    aliases: ['力量架', '深蹲架带保护杠', '深蹲龙门架'],
    category: '自由重量',
    setup: [
      '挂钩高度调到起杠时略低于肩',
      '保护杠（安全杆）调到深蹲最低点下方',
      '杠铃片对称加载，卡箍扣紧',
    ],
    usage: [
      '走到杠下，杠放在斜方肌上，双手锁住杠铃',
      '起杠后退两步站稳，调整脚位',
      '完成后向前走回挂钩，放杠确认挂稳',
    ],
    safety: [
      '保护杠是必须项，尤其独自训练时',
      '起杠和放杠都要确认挂钩到位',
      '不要在架子外做力竭组',
    ],
    targets: ['腿', '臀', '背', '肩'],
  },
  {
    id: 'adjustable-bench',
    name: '可调哑铃凳',
    aliases: ['哑铃凳', '训练凳', '平凳'],
    category: '自由重量',
    setup: [
      '靠背角度调到目标角度：平躺 0 度、上斜 30~45 度、坐姿 80~90 度',
      '角度插销完全插到位并锁紧',
      '确认四脚着地、凳面稳定',
    ],
    usage: [
      '躺下后肩胛骨收紧顶住凳面',
      '双脚踩实地面，臀部不离凳',
      '做完把哑铃放回架上再起身',
    ],
    safety: [
      '插销没插到位可能突然塌背',
      '不要举着哑铃起身或躺下',
      '大重量建议有人保护',
    ],
    targets: ['胸', '肩', '手臂', '背'],
  },
  {
    id: 'treadmill',
    name: '跑步机',
    aliases: ['电动跑步机', '走步机'],
    category: '有氧器械',
    setup: [
      '上机前速度和坡度归零',
      '急停夹夹在衣服上',
      '鞋带系紧，别穿拖鞋或凉鞋',
    ],
    usage: [
      '先慢走 3~5 分钟热身',
      '逐步加速到目标配速，身体保持直立不扶扶手',
      '结束时先降速再按停止键',
    ],
    safety: [
      '不要在跑带上突然跳上跳下',
      '急停夹要夹在身上，摔倒时能拉停',
      '出现头晕或胸闷立即降速并扶稳',
    ],
    targets: ['腿', '臀', '核心', '心肺'],
  },
  {
    id: 'elliptical',
    name: '椭圆机',
    aliases: ['椭圆仪', '太空漫步机'],
    category: '有氧器械',
    setup: [
      '阻力和坡度先调到最低',
      '手柄高度调到自然握持不耸肩',
      '有程序模式时先输入体重和时长',
    ],
    usage: [
      '双脚整只脚掌踩实踏板',
      '用腿带动、手臂配合前后推拉',
      '保持 20~40 分钟中低强度，呼吸能说短句',
    ],
    safety: [
      '不要只用脚尖踩踏板',
      '阻力过大时膝盖容易内扣',
      '上下机扶稳扶手',
    ],
    targets: ['腿', '臀', '核心', '心肺'],
  },
  {
    id: 'rowing-machine',
    name: '划船机',
    aliases: ['室内划船机', '赛艇机', '测功仪'],
    category: '有氧器械',
    setup: [
      '脚踏绑带调到脚掌中部并绑紧',
      '阻力档（damper）先从 3~5 档开始',
      '确认滑轨顺畅、无异物',
    ],
    usage: [
      '起始位：屈膝、手臂前伸、背部中立',
      '发力顺序是蹬腿、身体后倾、再拉手',
      '回程反序：先伸手臂、再前倾身体、最后屈膝',
    ],
    safety: [
      '顺序错了腰会很吃力（先拉手再蹬腿）',
      '全程不要圆背',
      '结束时先放松阻力再下机',
    ],
    targets: ['背', '腿', '核心', '手臂', '心肺'],
  },
  {
    id: 'pull-up-bar',
    name: '单杠',
    aliases: ['引体向上杆', '门上单杠'],
    category: '自由重量',
    setup: [
      '门框式单杠确认承重与安装牢固',
      '高度调到悬垂时脚能离地、跳下安全',
      '检查卡扣或膨胀结构是否锁紧',
    ],
    usage: [
      '正握略宽于肩，悬垂后先沉肩',
      '上拉到下巴过杠',
      '控制下放到手臂接近伸直',
    ],
    safety: [
      '每次使用前拉一拉确认不松动',
      '不要做摆荡、甩腿动作',
      '下方垫软垫，避免脱手跌落',
    ],
    targets: ['背', '手臂', '核心'],
  },
];

// 空查询时的「热门动作」：与 foods.js 的 HOT_FOODS 同一意图——搜索框还没输入时先给常练的。
const FEATURED_IDS = ['back-squat', 'barbell-bench-press', 'deadlift', 'pull-up', 'plank', 'dumbbell-row', 'lateral-raise', 'glute-bridge', 'leg-press', 'crunch'];
const FEATURED = FEATURED_IDS.map((id) => EXERCISES.find((e) => e.id === id)).filter(Boolean);

const EXERCISE_BY_ID = new Map(EXERCISES.map((e) => [e.id, e]));
const EQUIPMENT_BY_ID = new Map(EQUIPMENT.map((e) => [e.id, e]));

// 同分排序用：复合动作优先于孤立、拉伸排最后（对应 searchFoods 里「菜品优先于原料」的那一档）。
const TYPE_RANK = { 复合: 0, 孤立: 1, 拉伸: 2 };

export function exerciseById(id) {
  if (typeof id !== 'string') return null;
  return EXERCISE_BY_ID.get(id.trim()) || null;
}

export function equipmentById(id) {
  if (typeof id !== 'string') return null;
  return EQUIPMENT_BY_ID.get(id.trim()) || null;
}

function pickGroup(value) {
  const key = normalizeName(value);
  if (!key) return '';
  return GROUP_ALIASES[key] || key;
}

function pickEquipmentKind(value) {
  const key = normalizeName(value);
  if (!key) return '';
  return EQUIPMENT_ALIASES[key] || key;
}

/**
 * 名称解析（findExercise / findEquipment 共用同一套）：
 * 精确名(1000) > 精确别名(800) > 输入包含条目名(400+n) > 条目名包含输入(200+q)。
 * 后两档都要求两边长度 >= 2，所以「深」「ab」这种一个字的输入不会乱命中。
 * 同分时短名字优先，再按库内顺序；一条都没命中返回 null —— 不做模糊兜底。
 */
function findRecord(records, query) {
  const q = normalizeName(query);
  if (!q) return null;
  let best = null;
  let bestScore = 0;
  let bestLen = Infinity;
  for (const record of records) {
    const names = [record.name, ...(record.aliases || [])]
      .map((value, i) => [normalizeName(value), i === 0])
      .filter(([name]) => Boolean(name));
    for (const [name, isOwnName] of names) {
      let score = 0;
      if (name === q) score = isOwnName ? 1000 : 800;
      else if (q.length >= 2 && name.length >= 2 && q.includes(name)) score = 400 + name.length;
      else if (name.length >= 2 && q.length >= 2 && name.includes(q)) score = 200 + q.length;
      if (score > bestScore || (score === bestScore && score > 0 && name.length < bestLen)) {
        bestScore = score;
        bestLen = name.length;
        best = record;
      }
    }
  }
  return bestScore > 0 ? best : null;
}

export function findExercise(query) {
  return findRecord(EXERCISES, query);
}

export function findEquipment(query) {
  return findRecord(EQUIPMENT, query);
}

/** boost 的比较口径：只做大小写与空白归一（与 foods.js 的 boostKeyOf 一致）。 */
function boostKeyOf(value) {
  return typeof value === 'string' ? value.toLowerCase().replace(/[\s\u3000]+/g, '') : '';
}

/** boost 归一化：非数组 / 非法 → 空集合，调用方因此完全走默认排序。 */
function boostKeys(options) {
  const raw = options && typeof options === 'object' ? options.boost : null;
  if (!Array.isArray(raw)) return new Set();
  const keys = new Set();
  for (const value of raw) {
    const key = boostKeyOf(value);
    if (key) keys.add(key);
  }
  return keys;
}

/** 一条动作算不算命中 boost：本名或别名落在集合里就算。 */
function isBoosted(exercise, keys) {
  for (const value of [exercise.name, ...(exercise.aliases || [])]) {
    const key = boostKeyOf(value);
    if (key && keys.has(key)) return true;
  }
  return false;
}

/**
 * 检索：分数 0 精确 / 1 前缀 / 2 包含 / 3 输入包含条目名；同分时复合先于孤立、短名优先、再按库内顺序。
 * options.boost（可选）：练过的动作名，命中项整体前置；两批内部都保持上面这套排序。
 * boost 缺省 / 空 / 非法时走的还是原来那条路径（同一批对象、同一顺序）。
 * 空查询返回热门动作（与 searchFoods 的空查询行为一致）。
 */
export function searchExercises(query, limit = 20, options) {
  const max = Math.max(0, Number(limit) || 0);
  const q = normalizeName(query);
  if (!q) return FEATURED.slice(0, max);
  const scored = [];
  for (let index = 0; index < EXERCISES.length; index++) {
    const exercise = EXERCISES[index];
    const names = [exercise.name, ...(exercise.aliases || [])].map(normalizeName).filter(Boolean);
    let score = Infinity;
    for (const name of names) {
      let s = Infinity;
      if (name === q) s = 0;
      else if (name.startsWith(q)) s = 1;
      else if (name.includes(q)) s = 2;
      else if (q.includes(name) && name.length >= 2) s = 3;
      if (s < score) score = s;
    }
    if (score !== Infinity) {
      scored.push({ exercise, score, index, len: normalizeName(exercise.name).length, typeRank: TYPE_RANK[exercise.type] ?? 9 });
    }
  }
  scored.sort((a, b) => a.score - b.score || a.typeRank - b.typeRank || a.len - b.len || a.index - b.index);
  const keys = boostKeys(options);
  let ordered = scored;
  if (keys.size) {
    const hit = [];
    const rest = [];
    for (const one of scored) (isBoosted(one.exercise, keys) ? hit : rest).push(one);
    ordered = hit.concat(rest);
  }
  return ordered.slice(0, max).map((one) => one.exercise);
}

export function exercisesByGroup(group) {
  const key = pickGroup(group);
  if (!key) return [];
  return EXERCISES.filter((e) => e.group === key);
}

export function exercisesByEquipment(equipment) {
  const key = pickEquipmentKind(equipment);
  if (!key) return [];
  return EXERCISES.filter((e) => e.equipment === key);
}

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 训练计划汇总：items = [{ exerciseId, sets, reps, weightKg }]。
 * 输出 { totalSets, totalReps, totalVolume, byGroup, skipped, counted }，
 * byGroup[肌群] = { sets, reps, volume }，volume = 组数 × 次数 × 重量(kg)。
 * 脏数据（非对象 / 缺 exerciseId / id 不在库里 / 组数次数非正数或非数字 / 重量为负）逐项跳过并记 skipped，
 * 一项都不 throw —— 视图直接渲染即可。weightKg 缺省按 0（自身体重动作）处理，不算脏数据。
 */
export function planWorkoutSummary(items) {
  const summary = { totalSets: 0, totalReps: 0, totalVolume: 0, byGroup: {}, skipped: 0, counted: 0 };
  if (!Array.isArray(items)) return summary;
  for (const item of items) {
    const source = item && typeof item === 'object' ? item : null;
    const exercise = source && typeof source.exerciseId === 'string' ? exerciseById(source.exerciseId) : null;
    const sets = source ? toFiniteNumber(source.sets) : null;
    const reps = source ? toFiniteNumber(source.reps) : null;
    const weight = source && source.weightKg !== undefined && source.weightKg !== null ? toFiniteNumber(source.weightKg) : 0;
    if (!exercise || sets === null || sets <= 0 || reps === null || reps <= 0 || weight === null || weight < 0) {
      summary.skipped += 1;
      continue;
    }
    const volume = sets * reps * weight;
    summary.counted += 1;
    summary.totalSets += sets;
    summary.totalReps += sets * reps;
    summary.totalVolume += volume;
    const bucket = summary.byGroup[exercise.group] || { sets: 0, reps: 0, volume: 0 };
    bucket.sets += sets;
    bucket.reps += sets * reps;
    bucket.volume += volume;
    summary.byGroup[exercise.group] = bucket;
  }
  summary.totalSets = round1(summary.totalSets);
  summary.totalReps = round1(summary.totalReps);
  summary.totalVolume = round1(summary.totalVolume);
  for (const key of Object.keys(summary.byGroup)) {
    const bucket = summary.byGroup[key];
    summary.byGroup[key] = { sets: round1(bucket.sets), reps: round1(bucket.reps), volume: round1(bucket.volume) };
  }
  return summary;
}
