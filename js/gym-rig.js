// 共用支撑点与器械。人物面向 +X，脚踝离地约 8.3 cm。
import { X, Y, Z, sides, up, ahead, add, mul, cos, unit } from './gym-model.js';

export const side = [[16,8],[61,12]];
export const front = [[66,7],[23,11]];
export const floor = [[14,12],[-38,24]];
export function clip(pose, labels, views = side, duration = 4400, wide = false, stops) {
  return { pose, phases: labels.split(' '), views, duration, wide, stops };
}

export function ease(p, start=0, end=1) {
  return .5 - .5*cos(180*Math.max(0,Math.min(1,(p-start)/(end-start))));
}

export function mat(m, x=0, length=215, width=76) {
  m.box([x,-1,0],length,2,width,'mat');
  m.oval([x,.1,0],length*.41,.24,width*.35,'shadow');
}

export function stand(m, tilt=0, options={}, width=14) {
  m.body([0,94,0],tilt,options);
  for (const s of sides) m.leg(s,[0,8.3,s*width]);
  m.oval([2,0,0],39,.25,width+27,'shadow');
}

// 靠垫上缘按躯干角度定位，使用同一个髋部基准，避免人物陷入椅背。
export function backrest(m, base, tilt, length=77) {
  const center = add(add(base,up(tilt),length/2),ahead(tilt),-16);
  m.box(center,8,length,34,'iron',tilt);
  m.box(add(center,ahead(tilt),-5),3,length-4,8,'steel',tilt);
}
export function sit(m, tilt=-6) {
  const hip = [0,54,0];
  m.bench(-13,33,43);
  backrest(m,hip,tilt);
  m.body(hip,tilt);
  for (const s of sides) m.leg(s,[50,8.3,16*s]);
}

export function palms(m, x, width, out=.75) {
  for (const s of sides) {
    const p = [x,5,s*width];
    m.arm(s,p,[-1,.3,s*out]);
    m.oval(add(p,[5,-2.6,0]),10,2.25,4.6,'skin');
  }
}

export function carry(m, width=31) {
  for (const s of sides) {
    const delta = width-18;
    const hand = add(m.shoulder(s),[0,-Math.sqrt(61**2-delta**2),s*delta]);
    m.arm(s,hand);
    m.dumbbell(hand,X);
  }
}

export function crossArms(m, tilt) {
  for (const s of sides) {
    const hand = add(add(m.shoulder(-s),ahead(tilt),14),up(tilt),-9+5*s);
    m.arm(s,hand,add(ahead(tilt),up(tilt),-1));
  }
}

export function handle(m, hand, axis=Y) {
  m.disc(hand,axis,2.3,16,'ink');
  for (const s of sides) m.disc(add(hand,axis,s*7),axis,2.5,2,'accent');
}

// 滑轮沿立柱定位，钢索另一端跟随动作握点。
export function pulley(m, hub, end, height=hub[1]+10, postX) {
  const [x,y,z] = hub;
  const post = postX ?? x + (x < 0 ? -7 : 7);
  if (postX != null) m.rod([post,y,z],hub,3,'steel');
  m.box([post,height/2,z],6,height,7,'chrome');
  m.box([post,2,z],26,4,13,'steel');
  m.box([post,y,z],8,12,8,'steel');
  m.disc(hub,Z,5,6,'iron');
  m.disc(hub,Z,2,7,'accent');
  m.rod(hub,end,1,'steel');
}

export function rope(m, hub, end, hands) {
  pulley(m,hub,end);
  m.oval(end,2.7,2.7,2.7,'accent');
  for (const hand of hands) {
    m.rod(end,hand,1.65,'ink');
    const direction = unit(add(hand,end,-1));
    m.disc(add(hand,direction,5),direction,3,4,'accent');
  }
}

export function pullBar(m) {
  m.disc([0,222,0],Z,1.9,132,'iron');
  for (const s of sides) {
    m.disc([0,222,35*s],Z,2.35,17,'steel');
    m.disc([0,222,61*s],Z,2.5,3,'accent');
    m.rod([0,222,64*s],[0,239,64*s],2.3,'iron');
  }
}

export function hinge(m, tilt=69, shin=11, thigh=-44, width=14) {
  const knee = add([0,8.3,0],up(shin),43.5);
  const base = add(knee,up(thigh),Math.sqrt(43.5**2-(width-9)**2));
  m.body(base,tilt);
  for (const s of sides) m.leg(s,[0,8.3,s*width],0,add(knee,Z,s*width));
  m.oval([0,0,0],49,.25,width+24,'shadow');
  return base;
}

// 由肩关节出发，前后两段各长 30.5 cm。
export function reach(m,s,upper,lower) {
  const elbow = add(m.shoulder(s),upper,30.5);
  const hand = add(elbow,lower,30.5);
  m.arm(s,hand,null,elbow);
  return hand;
}
export const down = a => mul(up(-a),-1);
