// 小型正交投影绘制器。共用旋转体网格，姿势帧只更新部件的局部坐标系。
import { sin, cos, dot } from './gym-model.js';

const vertex = `
  attribute vec3 point, normal;
  uniform mat3 basis;
  uniform vec3 center, right, up;
  uniform mediump vec3 eye;
  uniform vec4 frame;
  varying mediump vec3 N;
  void main() {
    vec3 p = basis * point + center;
    vec3 size2 = vec3(dot(basis[0],basis[0]),dot(basis[1],basis[1]),dot(basis[2],basis[2]));
    N = normalize(basis * (normal / size2));
    vec2 xy = vec2(dot(p,right),dot(p,up));
    gl_Position = vec4((xy-frame.xy)*frame.zw, -dot(p,eye)*.002, 1.);
  }
`;
const fragment = `
  precision mediump float;
  varying vec3 N;
  uniform vec3 tint, eye;
  void main() {
    vec3 n = normalize(N);
    float light = dot(n, normalize(vec3(.32,.92,.25)));
    float rim = pow(max(0., 1. - abs(dot(n,eye))), 3.);
    vec3 rgb = tint * (.87 + .16 * light) + vec3(.055,.05,.08) * (light+1.)*.5;
    gl_FragColor = vec4(rgb + vec3(.13,.12,.18)*rim, 1.);
  }
`;

// 每一行依次是沿长轴的位置和半径。首尾封口，法线取轮廓切线的垂线。
const profiles = {
  round: Array.from({ length: 15 }, (_, i) => [-cos(i*180/14), sin(i*180/14)]),
  pipe: [[-1,0],[-1,.92],[-.9,1],[.9,1],[1,.92],[1,0]],
  limb: [[-1,0],[-1,.62],[-.76,.9],[-.38,1],[.2,.85],[.88,.6],[1,.55],[1,0]],
  shorts: [[-1,0],[-1,.65],[-.68,1],[.22,.92],[1,.81],[1,0]],
  sleeve: [[-1,0],[-1,.92],[-.65,1],[1,.91],[1,0]],
  shirt: [[-1,0],[-1,.8],[-.78,.78],[-.46,.73],[-.16,.76],[.36,.97],[.61,1],[.8,.98],[.95,.85],[1,.62],[1,0]],
};

function geometry() {
  const data = [], meshes = {};
  const start = (name, from) => { meshes[name] = [from, data.length / 6 - from]; };
  const rings = 24;
  for (const [key, path] of Object.entries(profiles)) {
    const from = data.length / 6;
    function emit(i, k) {
      const [y,r] = path[i];
      const [a,b] = path[Math.max(i-1,0)];
      const [c,d] = path[Math.min(i+1,path.length-1)];
      const x = cos(k*360/rings), z = sin(k*360/rings);
      data.push(r*x,y,r*z, x*(c-a),b-d,z*(c-a));
    }
    for (let i = 0; i < path.length-1; i++) {
      for (let k = 0; k < rings; k++) {
        emit(i,k); emit(i+1,k); emit(i,k+1);
        emit(i,k+1); emit(i+1,k); emit(i+1,k+1);
      }
    }
    start(key,from);
  }
  const from = data.length / 6;
  for (let i = 0; i < 3; i++) {
    for (const sign of [-1,1]) {
      const n = [0,0,0]; n[i] = sign;
      for (const [x,y] of [[1,1],[-1,1],[-1,-1],[-1,-1],[1,-1],[1,1]]) {
        const p = [...n];
        p[(i+1)%3] = x; p[(i+2)%3] = y;
        data.push(...p,...n);
      }
    }
  }
  start('box',from);
  return { meshes, vertices: new Float32Array(data) };
}

// 取完整周期的包围盒，锁定镜头，避免运动时画面忽大忽小。
export function camera(samples, angle, elevation, aspect) {
  const right = [cos(angle),0,-sin(angle)];
  const up = [-sin(angle)*sin(elevation),cos(elevation),-cos(angle)*sin(elevation)];
  const eye = [sin(angle)*cos(elevation),sin(elevation),cos(angle)*cos(elevation)];
  function bounds(axis) {
    let lo = Infinity, hi = -Infinity;
    for (const parts of samples) for (const { mesh,at,x,y,z } of parts) {
      const dx = dot(x,axis), dy = dot(y,axis), dz = dot(z,axis);
      const extent = mesh === 'box' ? Math.abs(dx)+Math.abs(dy)+Math.abs(dz)
        : mesh === 'round' ? Math.hypot(dx,dy,dz) : Math.hypot(dx,dz)+Math.abs(dy);
      const p = dot(at,axis);
      lo = Math.min(lo,p-extent);
      hi = Math.max(hi,p+extent);
    }
    return [lo,hi];
  }
  const [l,r] = bounds(right), [b,t] = bounds(up);
  const h = Math.max(t-b,(r-l)/aspect)*1.13;
  return { right, up, eye, frame: [(l+r)/2, (t+b)/2, 2/(aspect*h), 2/h] };
}

let model;
export function createScene(canvas) {
  const gl = canvas.getContext('webgl', { antialias: true, alpha: true, powerPreference: 'low-power' });
  if (!gl) return null;
  const program = gl.createProgram();
  const buffer = gl.createBuffer();
  const dispose = () => {
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  };
  for (const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader,source);
    gl.compileShader(shader);
    gl.attachShader(program,shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {
    dispose();
    return null;
  }
  gl.useProgram(program);
  gl.enable(gl.DEPTH_TEST);
  model ??= geometry();
  gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
  gl.bufferData(gl.ARRAY_BUFFER,model.vertices,gl.STATIC_DRAW);
  for (const [name,offset] of [['point',0],['normal',12]]) {
    const loc = gl.getAttribLocation(program,name);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc,3,gl.FLOAT,false,24,offset);
  }
  const at = name => gl.getUniformLocation(program,name);
  const center = at('center'), tint = at('tint'), basis = at('basis');
  const style = getComputedStyle(document.documentElement);
  const palette = new Map();
  function rgb(color) {
    if (!palette.has(color)) {
      const value = style.getPropertyValue('--gym-' + color).trim();
      const hex = parseInt(value.slice(1),16);
      palette.set(color, [hex>>16,(hex>>8)&255,hex&255].map(v=>v/255));
    }
    return palette.get(color);
  }
  function view({right,up,eye,frame}) {
    gl.uniform3fv(at('right'),right);
    gl.uniform3fv(at('up'),up);
    gl.uniform3fv(at('eye'),eye);
    gl.uniform4fv(at('frame'),frame);
  }
  function draw(parts) {
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    for (const {mesh,color,at,x,y,z} of parts) {
      gl.uniform3fv(center,at);
      gl.uniform3fv(tint,rgb(color));
      gl.uniformMatrix3fv(basis,false,[...x,...y,...z]);
      gl.drawArrays(gl.TRIANGLES,...model.meshes[mesh]);
    }
  }
  return { draw, view, dispose };
}
