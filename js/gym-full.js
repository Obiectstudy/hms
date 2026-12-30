// 全身动作使用完整周期区分起跳与落地、左右支撑和前后摆。
import { Z, sides, sin, cos, up, add, mix, unit } from './gym-model.js';
import { clip, mat, carry, hinge, ease, down } from './gym-rig.js';

function deadlift(m,t) {
  const a = 1-t;
  const tilt = 3+58*a;
  const hip = hinge(m,tilt,4+13*a,-6-74*a,15);
  const shoulder = add(hip,up(tilt),53);
  const x = 14+5*sin(180*a);
  const bar = [x,shoulder[1]-Math.sqrt(61**2-7**2-(x-shoulder[0])**2),0];
  m.bar(bar,22.5,65);
  for (const s of sides) m.arm(s,add(bar,Z,s*25));
}

function swing(m,t) {
  const fold = 1-ease(t,0,.65);
  const tilt = 3+61*fold;
  const hip = hinge(m,tilt,5+12*fold,-7-52*fold,24);
  const shoulder = add(hip,up(tilt),53);
  const direction = down(-35+114*t);
  const p = add(shoulder,direction,Math.sqrt(61**2-11**2));
  const weight = add(p,direction,20);
  m.disc(p,Z,1.9,20,'steel');
  for (const s of sides) {
    const hand = add(p,Z,s*7);
    m.arm(s,hand);
    m.rod(add(p,Z,s*10),add(weight,Z,s*5),1.9,'steel');
  }
  m.oval(weight,10,10,10,'iron');
  m.disc(weight,Z,4,19,'accent');
}

function burpee(m,t,p) {
  // 两次半蹲共用相同手掌落点。脚离地后再向后伸，回收后才抬手。
  const crouch = ease(p,0,.2)-ease(p,.62,.8);
  const plank = ease(p,.2,.36)-ease(p,.46,.62);
  const flight = ease(p,.74,.84)-ease(p,.84,.94);
  const land = ease(p,.86,.94)-ease(p,.94,1);
  const arc = sin(180*plank);
  const footLift = 28*arc;
  const angle = 65*crouch+6.6*plank+20*arc+12*land;
  const base = [-14*crouch-1.5*plank-6*land,94-54*crouch+6.15*plank+18*flight-13*land+17*arc,0];
  m.body(base,angle,{nod:-9*crouch});
  for (const s of sides) {
    const foot = [-98*plank,8.3+10.4*plank+footLift+18*flight,s*(17-8*plank)];
    m.leg(s,foot,90*plank,undefined,12*(1-plank));
    const overhead = ease(p,.63,.815)-ease(p,.84,1);
    const dir = down(177*overhead);
    const free = add(m.shoulder(s),unit(add(dir,Z,s*.16)),60.5);
    const contact = [34,5,s*30];
    const grip = ease(p,.16,.2)-ease(p,.62,.65);
    const shoulder = m.shoulder(s);
    const target = mix(free,contact,grip);
    const diff = add(target,shoulder,-1);
    const hand = add(shoulder,unit(diff),Math.min(60.9,Math.hypot(...diff)));
    m.arm(s,hand,[-1,.1,s*.9]);
  }
  mat(m,-13,229,90);
}

function walk(m,t,p) {
  const stride = 38;
  // 镜头跟随行走者。支撑脚匀速后移，地面刻度同速滚动，摆动脚抬起后再落地。
  const height = 92-2.5*cos(720*p);
  m.body([0,height,0],2);
  for (const s of sides) {
    const q = (p+(s===1?0:.5))%1;
    const swing = Math.max(0,2*q-1);
    const step = stride*(.5-2*q+2*ease(swing));
    const lift = sin(180*swing);
    m.leg(s,[step,8.3+11*lift,s*13],18*sin(360*swing));
  }
  carry(m,35);
  m.box([0,-1,0],166,2,86,'mat');
  m.oval([2,.1,0],42,.25,30,'shadow');
  for (let i=0;i<4;i++) {
    const x = ((i+2-2*p)%4-2)*stride;
    m.box([x,.1,36],4,.3,10,'white');
  }
}

export const full = {
  deadlift: clip(deadlift,'起杠 下放',[[31,9],[-44,14]],5000),
  'kettlebell-swing': clip(swing,'摆起 回摆',[[16,8],[55,12]],2900),
  burpee: clip(burpee,'下蹲 后跳 支撑 收腿 起身 起跳 落地',[[9,8],[42,15]],5100,false,[0,.2,.36,.46,.62,.76,.86]),
  'farmer-carry': clip(walk,'迈步 换步',[[28,10],[73,9]],1800),
};
