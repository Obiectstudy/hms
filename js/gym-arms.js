// 肩部、手臂。弯举和臂屈伸均从固定上臂推导前臂运动，避免肘跟着手一起跑。
import { X, Z, sides, add, sin, cos, up, unit } from './gym-model.js';
import { clip, front, stand, sit, hinge, reach, down, rope } from './gym-rig.js';

function militaryPress(m,t) {
  const clear = Math.max(0,(t-.49)/.51);
  stand(m,-6+6*clear,{nod:-4+4*clear});
  const bar = [14-12*clear,151+55*t,0];
  m.bar(bar,15,64);
  for (const s of sides) m.arm(s,add(bar,Z,s*26),[.5,-1,s*.43]);
}

function shoulderPress(m,t) {
  sit(m,-5);
  for (const s of sides) {
    const hand = add(m.shoulder(s),[10-8*t,30+30*t,s*(28-27*t)]);
    m.arm(s,hand,[.3,-1,s]);
    m.dumbbell(hand,Z);
  }
}

function frontRaise(m,t) {
  stand(m);
  for (const s of sides) {
    const a = 19+71*t;
    const p = reach(m,s,down(a-6),down(a+6));
    m.dumbbell(p,Z,7);
  }
}

function reverseFly(m,t) {
  hinge(m,77,9,-45);
  for (const s of sides) {
    const angle = -6+94*t;
    const arc = a => unit([-.1,-cos(a),s*sin(a)]);
    const p = reach(m,s,arc(angle+11),arc(angle-11));
    m.dumbbell(p,X,7);
  }
}

function facePull(m,t) {
  stand(m,-4);
  const hands = sides.map(s => {
    const hand = [55-46*t,158+7*t,s*(8+16*t)];
    m.arm(s,hand,[-.2,-.45,s]);
    return hand;
  });
  rope(m,[117,163,0],[86-54*t,160,0],hands);
}

function shrug(m,t) {
  const lift = 6.5*Math.min(1,t*1.24);
  stand(m,0,{shrug:lift,nod:5});
  const p = [16,88.5+lift,0];
  for (const s of sides) m.arm(s,add(p,Z,24*s));
  m.bar(p,14,61);
}

function curl(m,t,kind) {
  stand(m);
  const hammer = kind === 'hammer';
  for (const s of sides) {
    const angle = 18+131*t;
    const p = reach(m,s,unit([.13,-1,.24*s]),down(angle));
    if (kind === 'bar') {
      if (s===1) m.bar([p[0],p[1],0],12,54);
    } else {
      // 锤式握把随前臂旋转，始终与前臂方向垂直。
      m.dumbbell(p,hammer ? up(90-angle) : Z,7.5);
    }
  }
}

function pushdown(m,t) {
  stand(m,8);
  const hands = sides.map(s => {
    const a = 110-96*t;
    return reach(m,s,unit([-.03,-1,s*.14]),unit([sin(a),-cos(a),s*(-.46+.68*t)]));
  });
  const [x,y] = hands[0];
  // 分绳时中心扣更靠近双手，绳长不随角度变化。
  const gap = Math.sqrt(35**2-hands[0][2]**2);
  rope(m,[83,201,0],[x+gap*.55,y+gap*.835,0],hands);
}

function overhead(m,t) {
  stand(m);
  for (const s of sides) {
    const angle = -16-116*t;
    const hand = reach(m,s,unit([.045,1,-s*.08]),unit([sin(angle),cos(angle),-s*.33]));
    if (s===1) {
      const axis = up(angle);
      m.dumbbell(add([hand[0],hand[1],0],axis,6),axis,8.5);
    }
  }
}

export const arms = {
  'overhead-press': clip(militaryPress,'推起 下放',[[46,6],[77,7]]),
  'dumbbell-shoulder-press': clip(shoulderPress,'推起 下放',front),
  'front-raise': clip(frontRaise,'前举 下放',[[26,9],[71,13]],4800),
  'reverse-fly': clip(reverseFly,'展开 下放',[[-56,24],[30,17]],4800),
  'face-pull': clip(facePull,'后拉 还原',[[33,12],[-57,19]]),
  shrug: clip(shrug,'上提 下沉',front,4200),
  'barbell-curl': clip((m,t)=>curl(m,t,'bar'),'弯举 下放',[[40,8],[74,11]]),
  'dumbbell-curl': clip((m,t)=>curl(m,t,'dumbbell'),'弯举 下放',front),
  'hammer-curl': clip((m,t)=>curl(m,t,'hammer'),'弯举 下放'),
  'tricep-pushdown': clip(pushdown,'下压 还原'),
  'overhead-tricep-extension': clip(overhead,'屈肘 伸肘',[[18,5],[-47,10]]),
};
