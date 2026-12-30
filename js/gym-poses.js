// 一次演示由起始姿势、动作幅度和镜头组成。只为已绘制的动作注册 ID。
import { figure, Z, sides, up, ahead, sin, cos, add, mul } from './gym-model.js';
import { upper } from './gym-upper.js';
import { arms } from './gym-arms.js';
import { lower } from './gym-lower.js';
import { core } from './gym-core.js';
import { full } from './gym-full.js';
import { pullBar } from './gym-rig.js';

function squat(m, t) {
  // 小腿绕固定脚踝转动，大腿绕膝转动；由杠铃的竖直轨迹反推躯干角度。
  const shin = up(4 + 31*t);
  const thigh = up(-6 - 85*t);
  const spread = 1 + 6*t;
  // 膝盖沿脚尖方向外移，扣除横向距离后保持大腿和小腿长度不变。
  const knee = mul(shin,Math.sqrt(43.5**2 - spread**2));
  const hip = add(add([0,8.3,0],knee),thigh,Math.sqrt(43.5**2 - (8+spread)**2));
  const angle = (Math.asin((3-hip[0])/Math.hypot(53,10)) + Math.atan2(10,53))*180/Math.PI;
  m.body(hip,angle,{ nod: -angle*.56 });
  const bar = add(add(hip,up(angle),53),ahead(angle),-10);
  m.bar(bar,18);
  for (const s of sides) {
    const foot = [0,8.3,s*17];
    m.leg(s,foot,0,add(add(foot,knee),Z,s*spread),16);
    m.arm(s,add(bar,Z,43*s),[-.45,-1,0]);
  }
  m.oval([4,0,0],41,.25,44,'shadow');
}

function benchPress(m, t) {
  m.bench(-82,24,44);
  m.body([9,55,0],-90);
  // 下放时从肩线上方移向胸部，最低点腕肘上下对齐。
  const bar = [-44+16*t*t,112-43*t,0];
  m.bar(bar,17);
  for (const s of sides) {
    m.leg(s,[54,8.3,24*s]);
    m.arm(s,add(bar,Z,38*s),[0,-1,0]);
  }
  m.oval([-5,0,0],87,.25,38,'shadow');
}

function pullUp(m, t) {
  // 手始终落在同一根横杆上，身体上移，屈膝收小腿。
  pullBar(m);
  m.body([-6-4*t,111+56*t,0],-7*t,{ nod: -5 });
  for (const s of sides) {
    m.arm(s,[0,222,35*s],[-.22,-1,s*.63]);
    const knee = add(m.hip(s),up(1),-43.5);
    m.leg(s,add(knee,up(38),-43.5),58,knee);
  }
}

function lateralRaise(m, t) {
  m.body([0,94,0],0);
  for (const s of sides) {
    const angle = 10 + 78*t;
    const axis = [cos(9),0,-s*sin(9)];
    const reach = a => [sin(9)*sin(a),-cos(a),s*cos(9)*sin(a)];
    const elbow = add(m.shoulder(s),reach(angle+5),30.5);
    const hand = add(elbow,reach(angle-5),30.5);
    m.leg(s,[0,8.3,14*s]);
    m.arm(s,hand,null,elbow);
    m.dumbbell(hand,axis,7.5);
  }
  m.oval([2,0,0],39,.25,45,'shadow');
}

function pushUp(m, t) {
  // 脚尖和掌根不移动，肩、髋、脚踝在同一直线上。
  const tilt = 71.6 + 18*t;
  const axis = up(tilt);
  const ankle = [-78,18.7,0];
  m.body(add(ankle,axis,87),tilt);
  for (const s of sides) {
    const foot = add(ankle,Z,9*s);
    m.leg(s,foot,90,add(foot,axis,43.5));
    const hand = [53,5,30*s];
    m.arm(s,hand,[-1,.3,s*.92]);
    m.oval(add(hand,[5,-2.6,0]),10,2.25,4.6,'skin');
  }
  m.box([0,-.9,0],218,1.8,80,'mat');
  m.oval([-4,.1,0],91,.25,26,'shadow');
}

// 镜头参数为绕人物的水平角和俯角。标签描述当前运动阶段，不设训练处方。
const demos = new Map([
  ...Object.entries({ ...upper, ...arms, ...lower, ...core, ...full }),
  ['back-squat', { pose: squat, phases: ['下蹲','起身'], views: [[43,7],[90,9]], duration: 4200 }],
  ['barbell-bench-press', { pose: benchPress, phases: ['下放','推起'], views: [[45,13],[-33,18]], duration: 4000, wide: true }],
  ['pull-up', { pose: pullUp, phases: ['上拉','下放'], views: [[74,4],[34,4]], duration: 4200 }],
  ['lateral-raise', { pose: lateralRaise, phases: ['侧举','下放'], views: [[79,6],[39,9]], duration: 6000 }],
  ['push-up', { pose: pushUp, phases: ['下放','撑起'], views: [[13,10],[54,17]], duration: 3600, wide: true }],
]);

export function getDemo(id) {
  return demos.get(id);
}

export function poseAt(demo, progress) {
  const m = figure();
  const p = progress % 1;
  const t = .5 - .5*cos(360*p);
  demo.pose(m,t,p);
  return m.parts;
}

export function phaseAt(demo, progress) {
  const { phases, stops } = demo;
  const index = stops ? stops.filter(start => progress >= start).length - 1
    : Math.floor(progress*phases.length);
  return phases[Math.max(0,Math.min(index,phases.length-1))];
}

// 交替动作和跳跃的极值可能落在后半段，取景覆盖完整周期和每个阶段边界。
export function cameraSamples(demo) {
  const stops = new Set(Array.from({length:24},(_,i)=>i/24));
  for (const p of demo.stops || []) stops.add(p);
  return Array.from(stops, p => poseAt(demo,p));
}
