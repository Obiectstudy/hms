// 动作插画的立体模型。单位约为厘米，x 朝前、y 向上、z 沿双肩。
// 每个部件都用中心和三条局部半轴描述，动作、取景和渲染共用同一组坐标。
export const X = [1, 0, 0];
export const Y = [0, 1, 0];
export const Z = [0, 0, 1];
export const sides = [-1, 1];
export const sin = a => Math.sin(a * Math.PI / 180);
export const cos = a => Math.cos(a * Math.PI / 180);
export const up = a => [sin(a), cos(a), 0];
export const ahead = a => [cos(a), -sin(a), 0];
export const add = ([x, y, z], [a, b, c], n = 1) => [x + n*a, y + n*b, z + n*c];
export const mul = ([x, y, z], n) => [x*n, y*n, z*n];
export const mix = (a, b, t) => add(a, add(b, a, -1), t);
export const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
export const cross = ([x,y,z], [a,b,c]) => [y*c-z*b, z*a-x*c, x*b-y*a];
export const unit = a => mul(a, 1 / (Math.hypot(...a) || 1));

// 在同一个局部坐标系内旋转关节、衣物和器械，保持握点不变。
export function rotate(parts, origin, axis, angle) {
  const c = cos(angle), s = sin(angle);
  const turn = v => add(add(mul(v,c),cross(axis,v),s),axis,dot(axis,v)*(1-c));
  for (const part of parts) {
    part.at = add(origin,turn(add(part.at,origin,-1)));
    for (const key of ['x','y','z']) part[key] = turn(part[key]);
  }
}

// 用起点、固定的接触点及关节弯曲方向求肘/膝位置，避免手脚随身体漂移。
export function joint(a, b, hint, length) {
  const v = add(b, a, -1);
  const axis = unit(v);
  const normal = unit(add(hint, axis, -dot(axis, hint)));
  return add(mix(a, b, .5), normal, Math.sqrt(Math.max(0, length*length - dot(v, v)/4)));
}

export function figure() {
  const parts = [];
  function shape(mesh, color, at, x, y, z) {
    parts.push({ mesh, color, at, x, y, z });
  }
  function oval(p, x, y, z, color, tilt = 0) {
    shape('round', color, p, mul(ahead(tilt), x), mul(up(tilt), y), mul(Z, z));
  }
  function rod(a, b, r, color, mesh = 'pipe', width = r) {
    const half = mul(add(b, a, -1), .5);
    if (dot(half, half) < .0001) return;
    const axis = unit(half);
    const front = unit(cross(axis, Math.abs(dot(axis, Z)) > .98 ? X : Z));
    shape(mesh, color, mix(a, b, .5), mul(front, r), half, mul(cross(front, axis), width));
  }
  function disc(p, axis, radius, length, color) {
    rod(add(p, axis, -length/2), add(p, axis, length/2), radius, color);
  }
  function box(p, x, y, z, color, tilt = 0) {
    shape('box', color, p, mul(ahead(tilt), x/2), mul(up(tilt), y/2), mul(Z, z/2));
  }
  function dumbbell(p, axis = Z, r = 8) {
    disc(p, axis, 1.5, 24, 'chrome');
    for (const s of sides) {
      disc(add(p, axis, s*9), axis, r, 6, 'iron');
      disc(add(p, axis, s*11.5), axis, r*.78, 1.4, 'ink');
      disc(add(p, axis, s*12), axis, r*.36, 1.4, 'accent');
    }
  }
  function bar(p, r = 17, span = 71) {
    disc(p, Z, 1.55, 2*(span+12), 'chrome');
    for (const s of sides) {
      const plate = add(p, Z, s*span);
      disc(plate, Z, r, 7, 'iron');
      disc(add(plate, Z, 3*s), Z, r*.84, 1.6, 'ink');
      disc(add(plate, Z, 4*s), Z, r*.55, 1.3, 'iron');
      disc(add(plate, Z, 5*s), Z, r*.26, 2, 'accent');
      disc(add(plate, Z, 9*s), Z, 2.7, 7, 'chrome');
    }
  }
  function bench(left, right, top, width = 33) {
    const x = (left + right) / 2;
    box([x,top-4,0], right-left, 8, width, 'iron');
    box([x,top-8,0], right-left-2, 2, width-2, 'trim');
    for (const foot of [left+9,right-9]) {
      box([foot,(top-9)/2,0], 6, top-9, 7, 'steel');
      box([foot,2.5,0], 9, 5, width+5, 'ink');
    }
  }
  let pelvis, shoulders;
  const hip = s => add(pelvis, Z, s*9);
  const shoulder = s => add(shoulders, Z, s*18);
  // tilt 为躯干相对竖直的前倾角，nod 为头部相对躯干的角度。
  function body(base, tilt, { nod = 0, shrug = 0, bend = 0, curved = false, breath = 0 } = {}) {
    pelvis = base;
    const spine = up(tilt+bend), front = ahead(tilt+bend);
    shoulders = add(base, up(tilt), 53);
    const offset = (p, f, h, w) => add(add(add(p, front, f), spine, h), Z, w);
    oval(base, 11.2, 11, 17, 'ink', tilt);
    if (curved) {
      // 用圆弧分段表示胸腰椎屈伸。骨盆、躯干中点、肩线各有独立的切线方向。
      const radii = [16,15.6,15.4,16.2,18,19.9,20.4,19.6,17];
      let p = base;
      for (let i=0; i<8; i++) {
        const dir = up(tilt + bend*((i+.5)/4-1));
        const q = add(p,dir,53/8);
        rod(add(p,dir,-1.8),add(q,dir,i===7?3:1.8),radii[i]*.61,'jersey','pipe',radii[i]);
        p = q;
      }
      shoulders = p;
    } else {
      rod(add(base,spine,2), add(shoulders,spine,4), 12.4+breath, 'jersey', 'shirt', 20.6);
    }
    const lower = up(tilt-bend);
    rod(add(base,lower,1), add(base,lower,4), 11.2, 'ink', 'pipe', 16);
    // 胸前两道白色斜纹与领口
    for (const n of [5, 8]) rod(offset(shoulders,11.8+breath,-8,n),offset(shoulders,11+breath,-4,n-2),.82,'white');
    disc(add(shoulders,spine,3),spine,8,3,'trim');
    const headUp = up(tilt+bend+nod), gaze = ahead(tilt+bend+nod);
    const head = add(add(shoulders,spine,7),headUp,12);
    rod(shoulders,head,5.9,'skin');
    function detail(f, h, w, rx, ry, rz, color) {
      oval(add(add(add(head,gaze,f),headUp,h),Z,w),rx,ry,rz,color,tilt+bend+nod);
    }
    detail(0,0,0,10.1,12.2,9.6,'skin');
    detail(3,-4,0,7.5,8.5,8.5,'skin');
    detail(10,-2,0,2,2.1,1.7,'skin');
    detail(-2,5,0,10.8,9.2,10.2,'hair');
    detail(-6,.5,0,6.6,9.2,9.6,'hair');
    detail(5,9,-2,7.4,5.4,8,'hair');
    detail(4,8,4,7.4,5.4,5.8,'hair');
    for (const s of sides) {
      detail(-.6,-1,9.3*s,2.2,3.2,1.4,'skin');
      detail(9.5,.6,4.1*s,.85,1.13,.86,'hair');
      detail(9,2.9,4.1*s,.85,.45,1.65,'hair');
    }
    if (shrug) shoulders = add(shoulders,spine,shrug);
  }
  function arm(s, hand, hint = [-1,-.4,0], elbow = joint(shoulder(s),hand,hint,30.5)) {
    const start = shoulder(s);
    const wrist = mix(elbow, hand, .82);
    oval(start,7.4,7.5,7.4,'jersey');
    rod(start,elbow,6.5,'skin','limb');
    rod(start,mix(start,elbow,.4),7.5,'jersey','sleeve');
    rod(mix(start,elbow,.37),mix(start,elbow,.43),7,'trim');
    oval(elbow,4.35,4.35,4.35,'skin');
    rod(elbow,hand,5.2,'skin','limb');
    rod(mix(elbow,hand,.71),wrist,3.9,'ink');
    rod(wrist,hand,4.6,'skin','round');
    oval(hand,4.65,4.75,4.45,'skin');
  }
  function leg(s, foot, angle = 0, knee = joint(hip(s),foot,X,43.5), toeOut = 0) {
    const start = hip(s);
    rod(start,knee,10.1,'skin','limb');
    rod(add(start,unit(add(start,knee,-1)),3),mix(start,knee,.68),11,'ink','shorts');
    rod(mix(start,knee,.61),mix(start,knee,.66),9,'steel');
    oval(knee,6,6,6,'skin');
    rod(knee,foot,6.9,'skin','limb');
    rod(mix(knee,foot,.65),foot,5.2,'white','sleeve');
    rod(mix(knee,foot,.7),mix(knee,foot,.74),5.35,'jersey');
    const toe = add(mul(ahead(angle),cos(toeOut)),Z,s*sin(toeOut));
    const sole = up(angle), side = cross(toe,sole);
    function shoe(x,y,rx,ry,rz,color) {
      shape('round',color,add(add(foot,toe,x),sole,y),mul(toe,rx),mul(sole,ry),mul(side,rz));
    }
    shoe(5,-5.9,13.6,2.45,5.9,'white');
    shoe(1,-1,9,6.2,6,'trim');
    shoe(8,-3,10.4,4.3,6.1,'jersey');
    shoe(5,-2,3.1,1.5,6.3,'white');
  }
  return { parts, rod, disc, oval, box, dumbbell, bar, bench, body, hip, shoulder, leg, arm };
}
