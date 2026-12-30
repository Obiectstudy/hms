// 下肢动作。地面、垫面和器械轴均使用固定世界坐标，先求足或膝，再定位负重。
import { X, Y, Z, sides, sin, cos, up, ahead, add, joint } from './gym-model.js';
import { clip, floor, front, ease, mat, backrest, carry, hinge, pulley, down } from './gym-rig.js';

function goblet(m,t) {
  const shin = up(5+26*t);
  const knee = add([0,8.3,0],shin,Math.sqrt(43.5**2-(6*t)**2));
  const hip = add(knee,up(-9-83*t),Math.sqrt(43.5**2-(11+6*t)**2));
  const lean = 4+25*t;
  m.body(hip,lean,{nod:-lean*.55});
  const weight = add(add(hip,up(lean),37),ahead(lean),22);
  m.dumbbell(weight,up(lean),9);
  for (const s of sides) {
    m.leg(s,[0,8.3,20*s],0,add(knee,Z,(20+6*t)*s),21);
    m.arm(s,add(add(weight,up(lean),7),Z,s*7),[.12,-1,s*.12]);
  }
  m.oval([4,0,0],41,.25,44,'shadow');
}

function grips(m,p) {
  for (const s of sides) {
    const hand = add(p,Z,28*s);
    m.arm(s,hand,[-1,0,.5*s]);
    m.disc(hand,X,2.1,24,'ink');
    m.rod(add(hand,X,-10),[p[0]-10,6,28*s],2.2,'steel');
  }
}

function legPress(m,t) {
  const base = [0,47,0];
  const axis = up(50);
  const ankle = add(base,axis,85-24*t);
  const plate = add(ankle,axis,8.3);
  m.body(base,-49);
  m.bench(-20,19,36);
  backrest(m,base,-49,81);
  grips(m,[8,46,0]);
  for (const s of sides) {
    const foot = add(ankle,Z,16*s);
    m.leg(s,foot,-130,joint(m.hip(s),foot,[-.7,1,s*.27],43.5),8);
    const track = [38,17,36*s];
    m.rod(track,[17,3,36*s],3.5,'steel');
    m.rod([17,3,36*s],[76,3,36*s],3.5,'steel');
    m.rod([76,3,36*s],add(track,axis,50),3,'chrome');
    m.rod(track,add(track,axis,104),3.5,'steel');
    const slide = add(track,axis,78-24*t);
    m.disc(slide,axis,5,18,'chrome');
    m.rod(slide,add(plate,Z,31*s),3.7,'iron');
    m.disc(add(slide,Z,s*6),Z,16,8,'iron');
    m.disc(add(slide,Z,s*11),Z,4,4,'accent');
  }
  m.box(add(plate,axis,2.5),64,5,67,'iron',-130);
  for (let i=-2;i<=2;i++) m.box(add(plate,ahead(-130),10*i),1.6,1.2,59,'steel',-130);
}

// 护垫随小腿转动，与器械转轴的距离恒定。
function roller(m,pivot,pad) {
  m.disc(pad,Z,6,46,'iron');
  for (const s of sides) {
    m.rod(add(pad,Z,s*23),add(pivot,Z,s*23),3,'steel');
    m.disc(add(pivot,Z,s*23),Z,5,4,'steel');
    m.disc(add(pivot,Z,s*25),Z,2.4,2,'accent');
    m.disc(add(pad,Z,s*23),Z,3,2,'accent');
  }
}

function legExtension(m,t) {
  const a = -4+89*t;
  const hip = [0,65,0];
  const pivot = [43.5,65,0];
  m.body(hip,-9);
  m.bench(-16,40,54);
  backrest(m,hip,-9);
  grips(m,[10,60,0]);
  for (const s of sides) {
    const knee = add(pivot,Z,s*9);
    m.leg(s,add(knee,down(a),43.5),-a,knee);
  }
  roller(m,pivot,add(add(pivot,down(a),35),ahead(-a),11));
  m.disc([43.5,54,0],Z,3,46,'steel');
}

function legCurl(m,t) {
  const a = 7+111*t;
  const pivot = [-43.5,66,0];
  m.bench(-39,60,54);
  m.body([0,66,0],90,{nod:-14});
  for (const s of sides) {
    const knee = add(pivot,Z,s*9);
    m.leg(s,add(knee,ahead(a),-43.5),90+a,knee);
    const p = [74,35,s*21];
    m.arm(s,p,[1,.15,.7*s]);
    m.rod([52,48,s*13],p,2.5,'steel');
    m.disc(p,Y,2.3,16,'ink');
  }
  roller(m,pivot,add(add(pivot,ahead(a),-35),up(a),11));
  m.disc([-43.5,54,0],Z,3,46,'steel');
}

function split(m,t) {
  m.bench(-61,-28,39);
  m.body([3+12*t,84-34*t,0],11+11*t);
  m.leg(1,[43,8.3,12]);
  m.leg(-1,[-44,48,-12],162);
  carry(m,32);
  m.oval([16,0,0],66,.25,34,'shadow');
}

function lunge(m,t,p) {
  const side = p < .5 ? 1 : -1;
  const q = 1-Math.abs(4*p%2-1);
  const step = ease(q,0,.57);
  const drop = ease(q,.28,1);
  const lift = 9*sin(180*step);
  const pitch = 58*drop;
  const rear = [16-16*cos(pitch)+6*sin(pitch),8.3*cos(pitch)+17*sin(pitch),-side*13];
  m.body([19*step+26*drop,94-13*step-32*drop,0],7*drop);
  for (const s of sides) {
    if (s===side) m.leg(s,[83*step,8.3+lift,s*13],-10*sin(180*step));
    else m.leg(s,rear,pitch);
  }
  carry(m);
  m.oval([42,0,0],77,.25,41,'shadow');
}

function calfRaise(m,t) {
  const a = -13+47*t;
  const x = 13-13*cos(a)+6*sin(a);
  const y = 20+8.3*cos(a)+13*sin(a);
  m.box([24,10,0],34,20,52,'iron');
  m.box([24,19,0],34,2,52,'steel');
  m.body([x,y+85.7,0],0);
  m.box([-22,93,0],6,186,9,'chrome');
  m.box([-22,y+149,0],9,20,12,'steel');
  m.disc([-22,y+149,0],Z,3,44,'iron');
  for (const s of sides) {
    m.leg(s,[x,y,14*s],a);
    m.box([x,y+149,s*18],32,10,13,'iron');
    m.rod([-22,y+149,s*18],[x+21,y+149,s*18],2.5,'steel');
    const p = [x+21,y+134,s*18];
    m.rod([x+21,y+149,s*18],p,2,'chrome');
    m.arm(s,p,[0,-1,s*.4]);
  }
}

function romanian(m,t) {
  // 小腿和大腿的角度差保持 18°。
  const tilt = 3+68*t;
  const base = hinge(m,tilt,6-16*t,-12-16*t);
  const shoulder = add(base,up(tilt),53);
  const x = 14-9*t;
  const bar = [x,shoulder[1]-Math.sqrt(61**2-(shoulder[0]-x)**2-7**2),0];
  m.bar(bar,19);
  for (const s of sides) m.arm(s,add(bar,Z,25*s));
}

function hamstring(m,t) {
  const a = Math.min(1,t*1.5);
  m.box([66,18,12],33,36,33,'iron');
  m.box([66,35,12],34,3,34,'steel');
  m.body([0,92,0],7+44*a);
  m.leg(-1,[0,8.3,-13]);
  m.leg(1,[71,45,12],-53);
  for (const s of sides) m.arm(s,[11,89,17*s],[-1,0,s*.5]);
  m.oval([22,0,0],61,.25,36,'shadow');
}

function bridge(m,t,loaded) {
  const a = Math.min(1,t*1.16);
  const anchor = loaded ? [-48,55,0] : [-53,12.5,0];
  const tilt = loaded ? -54-36*a : -90-24*a;
  const hip = add(anchor,up(tilt),-53);
  if (loaded) m.bench(-82,-39,43,58);
  else mat(m,-11,202,86);
  m.body(hip,tilt,{nod:loaded?14+5*a:-tilt-90+14*a});
  const bar = add(hip,ahead(tilt),16);
  if (loaded) {
    m.bar(bar,16,62);
    m.disc(bar,Z,5.5,37,'ink');
  }
  for (const s of sides) {
    m.leg(s,[loaded?48:35,8.3,s*14]);
    m.arm(s,loaded?add(bar,Z,s*30):[4,5,s*32],[0,-1,s]);
  }
}

function kickback(m,t) {
  m.body([0,94,0],29);
  m.leg(-1,[0,8.3,-14]);
  const leg = down(-12-45*t);
  const foot = add(m.hip(1),leg,87);
  m.leg(1,foot,4+43*t,add(m.hip(1),leg,43.5));
  const strap = add(foot,leg,-8);
  m.disc(strap,leg,6,8,'iron');
  m.disc(strap,leg,6.2,2,'accent');
  pulley(m,[70,13,10],strap,148);
  m.disc([77,131,0],Z,2.3,60,'steel');
  for (const s of sides) m.arm(s,[77,131,s*20],[-1,-1,.4*s]);
  m.oval([0,0,0],51,.25,31,'shadow');
}

function abduction(m,t) {
  const angle = 5+41*t;
  m.bench(-15,28,43,46);
  const base = [0,54,0];
  m.body(base,-6);
  backrest(m,base,-6);
  grips(m,[-6,51,0]);
  for (const s of sides) {
    const dir = [cos(angle),0,s*sin(angle)];
    const knee = add(m.hip(s),dir,43.5);
    const foot = add(knee,[4,-43.3,0]);
    m.leg(s,foot,0,knee,angle);
    const pad = add(add(m.hip(s),dir,37),[-sin(angle),0,s*cos(angle)],12);
    m.disc(pad,Y,5.5,23,'iron');
    const elbow = [pad[0],17,pad[2]];
    m.rod(pad,elbow,2.5,'steel');
    m.rod(elbow,[0,17,s*9],3,'chrome');
    m.disc(elbow,Y,4,4,'accent');
    m.disc(add(foot,Y,-8),dir,2,31,'steel');
  }
}

function stepUp(m,t,p) {
  m.box([47,19,0],47,38,61,'iron');
  m.box([47,37,0],48,3,62,'steel');
  m.box([47,34,0],47,2,62,'accent');
  const side = p<.5?1:-1;
  const q = 1-Math.abs(4*p%2-1);
  const plant = ease(q,0,.32);
  const lift = ease(q,.32,1);
  const base = [-8+11*plant+37*ease(lift,0,.8),94-5*plant+43*lift,0];
  m.body(base,19*(plant-lift));
  for (const s of sides) {
    const v = s===side ? plant : lift;
    const x = -8+48*ease(v,.22,1);
    const y = 8.3+38.5*v+20*sin(180*v);
    m.leg(s,[x,y,s*14],(s===side?-9:20)*sin(180*v));
  }
  carry(m,35);
  m.oval([22,0,0],65,.25,40,'shadow');
}

export const lower = {
  'goblet-squat': clip(goblet,'下蹲 起身',front),
  'leg-press': clip(legPress,'下放 蹬起',[[10,8],[41,24]],4600,true),
  'leg-extension': clip(legExtension,'伸膝 下放'),
  'leg-curl': clip(legCurl,'屈膝 下放',floor,5200,true),
  'bulgarian-split-squat': clip(split,'下蹲 起身',[[16,9],[56,13]]),
  lunge: clip(lunge,'迈步 下蹲 起身 并步 迈步 下蹲 起身 并步',[[16,10],[-43,11]],9000),
  'calf-raise': clip(calfRaise,'提踵 下放'),
  'romanian-deadlift': clip(romanian,'屈髋 起身',[[33,9],[-50,13]]),
  'standing-hamstring-stretch': clip(hamstring,'前倾 保持 还原',undefined,7400,false,[0,.31,.69]),
  'hip-thrust': clip((m,t)=>bridge(m,t,true),'顶髋 下放',[[29,12],[-37,19]],4400,true),
  'glute-bridge': clip((m,t)=>bridge(m,t,false),'顶髋 下放',floor,4400,true),
  'cable-kickback': clip(kickback,'后踢 还原'),
  'hip-abduction': clip(abduction,'外展 回收',[[72,21],[34,16]]),
  'step-up': clip(stepUp,'抬脚 登阶 退下 并步 换侧 登阶 退下 并步',[[22,10],[63,12]],9600,false,
    [0,.08,.25,.42,.5,.58,.75,.92]),
};
