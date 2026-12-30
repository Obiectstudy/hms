// 核心与脊柱动作。固定支撑面，分开处理屈伸、轴向转体和交替伸展。
import { X, Y, Z, sides, sin, cos, up, ahead, add, mul, rotate, unit } from './gym-model.js';
import { clip, floor, mat, down, pullBar, palms, rope, reach, ease } from './gym-rig.js';

function catCow(m,t) {
  const bend = -19+48*t;
  m.body([-24,49.5,0],73,{curved:true,bend,nod:-18+40*t});
  for (const s of sides) {
    const knee = [-24,6,s*9];
    m.leg(s,[-67.4,9,s*9],163,knee);
  }
  palms(m,26,21,.35);
  mat(m,-5,173);
}

function plank(m,t) {
  const tilt = 83;
  const ankle = [-74,18.7,0];
  const axis = up(tilt);
  m.body(add(ankle,axis,87),tilt,{breath:.95*t});
  for (const s of sides) {
    const foot = add(ankle,Z,s*9);
    m.leg(s,foot,90,add(foot,axis,43.5));
    const elbow = add(m.shoulder(s),Y,-30.5);
    m.arm(s,add(elbow,X,30.5),null,elbow);
    m.oval(add(elbow,[35,-2.6,0]),9,2.3,4.5,'skin');
  }
  mat(m,8,222);
}

function sidePlank(m,t) {
  // 先在人物坐标系完成侧撑，再将肩线转至竖直、躯干斜向上。
  m.body([0,0,0],0,{breath:t});
  for (const s of sides) m.leg(s,[0,-86.96,s*6.3],0,[0,-43.48,s*7.65]);
  const angle = 16.8;
  const vertical = [0,sin(angle),cos(angle)];
  reach(m,1,vertical,vertical);
  const elbow = add(m.shoulder(-1),vertical,-30.5);
  m.arm(-1,add(elbow,X,30.5),null,elbow);
  const base = [-1,12.5+87*sin(angle),0];
  const turn = ([x,y,z]) => [y*cos(angle)-z*sin(angle),y*sin(angle)+z*cos(angle),x];
  for (const part of m.parts) {
    part.at = add(base,turn(part.at));
    for (const k of ['x','y','z']) part[k] = turn(part[k]);
  }
  mat(m,0,211,89);
}

function crunch(m,t) {
  const tilt = -90+16*t;
  const bend = 16*t;
  m.body([0,12.5,0],tilt,{curved:true,bend,nod:11*t});
  for (const s of sides) {
    m.leg(s,[54,8.3,15*s]);
    const hand = add(add(m.shoulder(s),up(tilt+bend),18),[3,0,-s*6]);
    m.arm(s,hand,[-.2,.36,s]);
  }
  mat(m,-6,187,121);
}

function hanging(m,t) {
  pullBar(m);
  const angle = -10*t;
  const base = add([-4,164,0],up(angle),-53);
  m.body(base,angle,{nod:6*t});
  for (const s of sides) {
    m.arm(s,[0,222,35*s],[-1,0,s]);
    const knee = add(m.hip(s),down(3+112*t),43.5);
    m.leg(s,add(knee,down(-6-5*t),43.5),33,knee);
  }
}

function deadBug(m,t,p) {
  m.body([0,12.5,0],-90);
  for (const s of sides) {
    const a = ease(p,0,.25)-ease(p,.25,.5);
    const b = ease(p,.5,.75)-ease(p,.75,1);
    const arm = s===1?a:b;
    const leg = s===1?b:a;
    reach(m,s,up(-86*arm),up(-84*arm));
    const knee = add(m.hip(s),up(81*leg),43.5);
    m.leg(s,add(knee,down(90*leg),43.5),-4*leg,knee);
  }
  mat(m,-11,233);
}

function cableCrunch(m,t) {
  const tilt = 10+51*t;
  const bend = 4+27*t;
  m.body([0,49.5,0],tilt,{curved:true,bend,nod:14});
  const hands = sides.map(s => {
    m.leg(s,[-43.4,9,s*9],163,[0,6,s*9]);
    const hand = add(add(add(m.shoulder(s),up(tilt+bend),16),ahead(tilt+bend),8),Z,-s*5);
    m.arm(s,hand,add(ahead(tilt+bend),Z,s*.5));
    return hand;
  });
  const [x,y] = hands[0];
  const direction = unit([87-x,184-y,0]);
  rope(m,[87,184,0],add([x,y,0],direction,31),hands);
  mat(m,0,158);
}

function twist(m,t,p) {
  const base = [0,11.5,0], axis = up(-45);
  m.body(base,-45,{nod:14});
  const weight = add(add(base,axis,39),ahead(-45),40);
  m.dumbbell(weight,Z);
  for (const s of sides) m.arm(s,add(weight,Z,s*9),add(mul(axis,-1),Z,s*.79));
  // 以腰部为轴只转动上身、双臂与哑铃。骨盆和双腿保持原位。
  rotate(m.parts.slice(1),base,axis,46*sin(360*p));
  for (const s of sides) m.leg(s,[65,8.3,s*14]);
  mat(m,8,196,113);
}

export const core = {
  'cat-cow': clip(catCow,'拱背 展胸',[[8,7],[43,17]],6800,true),
  plank: clip(plank,'吸气 呼气',floor,5200,true),
  'side-plank': clip(sidePlank,'吸气 呼气',[[8,8],[48,15]],5200,true),
  crunch: clip(crunch,'卷起 下放',floor,4000,true),
  'hanging-leg-raise': clip(hanging,'抬膝 下放',[[24,7],[57,11]],4600),
  'dead-bug': clip(deadBug,'伸展 还原 换侧 还原',[[20,22],[-36,40]],8200,true),
  'cable-crunch': clip(cableCrunch,'卷起 还原',[[12,10],[54,16]],5400),
  'russian-twist': clip(twist,'转体 回中 换侧 回中',[[59,21],[7,27]],6300,true),
};
