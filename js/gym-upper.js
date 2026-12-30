// 胸背动作。卧推变式共享凳面，分别限定握距、下落点和前臂方向。
import { X, Y, Z, sides, sin, cos, up, ahead, add, mul, mix, unit } from './gym-model.js';
import { clip, front, floor, mat, stand, backrest, sit, palms, handle, pulley, hinge,
  crossArms, pullBar, reach, down } from './gym-rig.js';

function press(m,t,kind) {
  const inclined = kind === 'incline';
  const narrow = kind === 'narrow';
  const dumbbell = kind === 'dumbbell';
  const tilt = inclined ? -56 : -90;
  const base = [9,55,0];
  if (inclined) {
    m.bench(-3,30,44);
    backrest(m,base,tilt,83);
  } else m.bench(-82,24,44);
  m.body(base,tilt);
  const shoulder = add(base,up(tilt),53);
  const grip = dumbbell ? 16+24*t : narrow ? 21 : 38;
  const drop = narrow ? 26 : inclined ? 14 : dumbbell ? 21 : 16;
  const hand = add(shoulder,[drop*t*t,(narrow||dumbbell?60:57)*(1-t)+(inclined?8:14)*t,0]);
  if (!dumbbell) m.bar(hand,17);
  for (const s of sides) {
    m.leg(s,[54,8.3,24*s]);
    const p = add(hand,Z,s*grip);
    m.arm(s,p,[.24,-1,s*(narrow?.19:.34)]);
    if (dumbbell) m.dumbbell(p,[sin(20),0,s*cos(20)]);
  }
  m.oval([-5,0,0],87,.25,38,'shadow');
}

function kneePress(m,t) {
  const angle = 52.6 + 30.4*t;
  const axis = up(angle);
  const knee = [-34,6,0];
  m.body(add(knee,axis,43.5),angle);
  for (const s of sides) {
    const anchor = add(knee,Z,s*11);
    const foot = add(anchor,unit([-1,.73,-s*.46]),43.5);
    m.leg(s,foot,49,anchor);
  }
  palms(m,45,29);
  mat(m,0,210);
}

function fly(m,t) {
  m.body([0,89,0],12);
  for (const s of sides) {
    m.leg(s,[s*29,8.3,s*14],0);
    const angle = 6 + 110*Math.min(1,t*1.13);
    const sweep = a => unit([sin(a),-.16+s*.1*t,s*cos(a)]);
    const hand = reach(m,s,sweep(angle-13),sweep(angle+13));
    handle(m,hand);
    pulley(m,[-42,159,116*s],hand);
  }
  m.oval([3,0,0],57,.25,39,'shadow');
}

function pecDeck(m,t) {
  sit(m,0);
  m.box([-25,79,0],7,158,9,'steel');
  m.box([-9,156,0],37,5,45,'steel');
  for (const s of sides) {
    const pivot = m.shoulder(s);
    const d = [sin(6+100*t),0,s*cos(6+100*t)];
    const elbow = add(add(pivot,d,30),Y,-5.5);
    const hand = add(elbow,Y,30.5);
    m.arm(s,hand,null,elbow);
    const pad = add(add(elbow,Y,12),d,6);
    m.disc(pad,Y,5,23,'steel');
    const hinge = [pad[0],156,pad[2]];
    m.rod([0,156,s*18],hinge,2.6,'iron');
    m.rod(hinge,pad,2.3,'chrome');
    m.rod(add(pad,Y,18),hand,2,'accent');
  }
}

function dips(m,t) {
  const tilt = 10+12*t;
  const shoulder = [4+25*t,181-29*t,0];
  m.body(add(shoulder,up(tilt),-53),tilt,{nod:-tilt*.6});
  for (const s of sides) {
    m.disc([0,122,30*s],X,2.5,84,'iron');
    m.disc([0,122,30*s],X,2.8,21,'steel');
    m.rod([-40,122,30*s],[-40,28,30*s],2.6,'chrome');
    m.arm(s,[0,122,30*s],[-1,0,.3*s]);
    const knee = add(m.hip(s),down(8),43.5);
    m.leg(s,add(knee,down(-48),43.5),55,knee);
  }
}

function doorway(m,t) {
  const a = Math.min(1,t*1.5);
  const base = [-5+10*a,90-2*a,0];
  m.body(base,5*a);
  m.box([1,96,54],12,192,8,'chrome');
  m.box([1,162,48],13,53,4,'steel');
  m.leg(1,[22,8.3,13]);
  m.leg(-1,[-20,8.3,-13]);
  const [x,y] = m.shoulder(1);
  const elbow = [-6,y+Math.sqrt(30.5**2-(x+6)**2-25**2),43];
  m.arm(1,add(elbow,Y,30.5),null,elbow);
  reach(m,-1,down(-4),down(10));
  m.oval([3,0,0],49,.25,32,'shadow');
}

function assisted(m,t) {
  pullBar(m);
  m.body([-6-4*t,111+56*t,0],-7*t,{nod:-5});
  for (const s of sides) {
    m.arm(s,[0,222,35*s],[-.22,-1,s*.63]);
    const knee = add(m.hip(s),down(s===1?15:1),43.5);
    m.leg(s,add(knee,down(-38),43.5),58,knee);
    if (s===1) {
      const anchor = [0,222,23];
      m.disc(anchor,Z,3,4,'accent');
      for (const d of sides) m.rod(anchor,add(knee,[d*6,-5,6]),1.5,'accent');
      m.disc(add(knee,[0,-5,6]),X,1.5,12,'accent');
    }
  }
}

function latPull(m,t) {
  m.bench(-17,32,44);
  m.body([0,55,0],-13);
  const bar = [7,161-52*t,0];
  pulley(m,[8,195,0],bar,201,77);
  m.rod([77,63,0],[28,63,0],2.3,'steel');
  m.disc(bar,Z,1.8,102,'chrome');
  m.disc([28,63,0],Z,6,49,'iron');
  for (const s of sides) {
    m.leg(s,[48,8.3,s*15]);
    const hand = add(bar,Z,36*s);
    handle(m,hand,Z);
    m.arm(s,hand,[-.42,-1,s*.7]);
  }
}

function barRow(m,t) {
  const hip = hinge(m,48,9,-37);
  const top = add(add(hip,up(48),23),ahead(48),15);
  const bar = mix(add(add(hip,up(48),53),Y,-60),top,t);
  m.bar(bar,16);
  for (const s of sides) m.arm(s,add(bar,Z,s*26),[-1,.2,s*.28]);
}

function singleRow(m,t) {
  m.bench(-36,72,44,29);
  m.body([0,93.5,13],81);
  m.leg(-1,[-43.5,50,4],80,[0,50,4]);
  m.leg(1,[-3,8.3,36]);
  m.arm(-1,[68,49,1],[-1,0,-1]);
  const p = [52-39*t,41.5+45*t,38];
  m.arm(1,p,[-1,1,.22]);
  m.dumbbell(p,X);
}

function seatedRow(m,t) {
  m.bench(-20,30,24);
  m.body([0,35,0],0);
  const grip = [60-45*t,81-23*t,0];
  pulley(m,[115,65,0],grip,101);
  m.disc(grip,Z,1.7,33,'chrome');
  for (const s of sides) {
    m.leg(s,[82,19,16*s],-70);
    m.box([90,23,s*16],5,36,21,'iron',20);
    m.rod([90,10,s*16],[122,4,0],2.6,'steel');
    const hand = add(grip,Z,15*s);
    handle(m,hand);
    m.arm(s,hand,[-1,-.55,s*.53]);
  }
}

function straightPull(m,t) {
  hinge(m,23,6,-19);
  const angle = 134-109*t;
  for (const s of sides) {
    const pos = reach(m,s,down(angle-6),down(angle+6));
    if (s===1) {
      const bar = [pos[0],pos[1],0];
      m.disc(bar,Z,1.8,54,'chrome');
      pulley(m,[106,215,0],bar);
    }
  }
}

function extension(m,t) {
  const hip = [0,87,0];
  const tilt = 45+65*t;
  m.body(hip,tilt);
  crossArms(m,tilt);
  const knee = add(hip,up(45),-43.5);
  const heel = add(knee,up(45),-43.5);
  for (const s of sides) m.leg(s,add(heel,Z,9*s),45,add(knee,Z,9*s));
  m.box([-38,3,0],100,6,32,'iron');
  m.rod([-26,4,0],[-5,69,0],5,'steel');
  m.box([-6,65,0],15,36,45,'iron',45);
  m.box([-62,14,0],31,6,39,'steel',45);
  m.disc([-65,38,0],Z,6,39,'iron');
  m.rod([-65,38,0],[-78,4,0],3,'chrome');
}

const benchViews = [[42,14],[-32,21]];
export const upper = {
  'dumbbell-bench-press': clip((m,t)=>press(m,t,'dumbbell'),'下放 推起',benchViews,4200,true),
  'incline-bench-press': clip((m,t)=>press(m,t,'incline'),'下放 推起',[[28,9],[66,12]]),
  'close-grip-bench': clip((m,t)=>press(m,t,'narrow'),'下放 推起',benchViews,4200,true),
  'knee-push-up': clip(kneePress,'下放 推起',floor,4000,true),
  'cable-fly': clip(fly,'合拢 还原',[[75,8],[39,27]],4800),
  'pec-deck': clip(pecDeck,'合拢 打开',front),
  dip: clip(dips,'下放 撑起'),
  'doorway-chest-stretch': clip(doorway,'前移 保持 还原',[[117,10],[37,18]],7400,false,[0,.31,.69]),
  'assisted-pull-up': clip(assisted,'上拉 下放',[[57,5],[19,6]]),
  'lat-pulldown': clip(latPull,'下拉 还原',[[26,6],[-59,9]]),
  'barbell-row': clip(barRow,'上拉 下放',[[32,12],[-48,21]]),
  'dumbbell-row': clip(singleRow,'上拉 下放',[[13,13],[52,20]],4600,true),
  'seated-row': clip(seatedRow,'后拉 还原',[[9,11],[51,21]],4400,true),
  'straight-arm-pulldown': clip(straightPull,'下压 还原'),
  'back-extension': clip(extension,'俯身 起身',[[12,9],[44,17]]),
};
