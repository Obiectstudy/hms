/**
 * 动作库静态缩略图生成器（B06）：
 * 直接复用 gym-poses.js 的 poseAt() 与 gym-scene.js 的 camera() 做轻量 2D 正交投影 SVG。
 * 零 WebGL 上下文、零网络请求、按 ID 缓存；列表页即使渲染 57 个动作也不创建播放器。
 */
import { getDemo, poseAt, cameraSamples } from './gym-poses.js';
import { camera } from './gym-scene.js';
import { dot } from './gym-model.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const thumbCache = new Map();

// 与 styles.css 的 --gym-* 保持同源，走 CSS 变量以自动适配深浅主题！
const COLOR_VAR = {
  jersey: 'var(--gym-jersey)',
  trim: 'var(--gym-trim)',
  skin: 'var(--gym-skin)',
  hair: 'var(--gym-hair)',
  ink: 'var(--gym-ink)',
  steel: 'var(--gym-steel)',
  iron: 'var(--gym-iron)',
  chrome: 'var(--gym-chrome)',
  accent: 'var(--gym-accent)',
  white: 'var(--gym-white)',
  shadow: 'var(--gym-shadow)',
  mat: 'var(--gym-mat)',
};

function project(p, cam, w, h) {
  const x = (dot(p, cam.right) - cam.frame[0]) * cam.frame[2];
  const y = (dot(p, cam.up) - cam.frame[1]) * cam.frame[3];
  return [((x + 1) * 0.5) * w, ((1 - y) * 0.5) * h];
}

function addVec(a, b, s = 1) {
  return [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
}

/** 生成 64×64 缩略图数据描述（纯数据，便于 Node 单测）。 */
export function buildExerciseThumbShapes(id, width = 64, height = 64) {
  const demo = getDemo(id);
  if (!demo) return null;
  const key = `${id}:${width}x${height}`;
  if (thumbCache.has(key)) return thumbCache.get(key);

  const aspect = width / height;
  const samples = cameraSamples(demo);
  const view = demo.views?.[0] || [45, 10];
  const cam = camera(samples, view[0], view[1], aspect);
  const parts = poseAt(demo, 0.25);

  const projected = parts.map((part) => {
    const depth = dot(part.at, cam.eye);
    const fill = COLOR_VAR[part.color] || 'var(--gym-steel)';
    if (part.mesh === 'round' || part.color === 'shadow') {
      const [cx, cy] = project(part.at, cam, width, height);
      const rx = Math.max(1.2, Math.hypot(dot(part.x, cam.right), dot(part.y, cam.right), dot(part.z, cam.right)) * cam.frame[2] * width * 0.5);
      const ry = Math.max(0.8, Math.hypot(dot(part.x, cam.up), dot(part.y, cam.up), dot(part.z, cam.up)) * cam.frame[3] * height * 0.5);
      return {
        tag: 'ellipse',
        depth: part.color === 'shadow' ? -9999 : depth,
        opacity: part.color === 'shadow' ? '0.45' : null,
        attrs: { cx: cx.toFixed(1), cy: cy.toFixed(1), rx: rx.toFixed(1), ry: ry.toFixed(1), fill },
      };
    }
    const p1 = project(addVec(part.at, part.y, -1), cam, width, height);
    const p2 = project(addVec(part.at, part.y, 1), cam, width, height);
    const thickness = Math.max(
      1.8,
      Math.hypot(dot(part.x, cam.right), dot(part.z, cam.right)) * cam.frame[2] * width * 0.85,
    );
    return {
      tag: 'line',
      depth: part.color === 'mat' ? -9998 : depth,
      opacity: null,
      attrs: {
        x1: p1[0].toFixed(1),
        y1: p1[1].toFixed(1),
        x2: p2[0].toFixed(1),
        y2: p2[1].toFixed(1),
        stroke: fill,
        'stroke-width': Math.min(18, thickness).toFixed(1),
        'stroke-linecap': part.mesh === 'box' ? 'butt' : 'round',
      },
    };
  });

  projected.sort((a, b) => a.depth - b.depth);
  thumbCache.set(key, projected);
  return projected;
}

/** 生成静态 SVG 节点（无 WebGL，随深浅主题自动变色）。 */
export function renderExerciseThumb(id, size = 52) {
  const shapes = buildExerciseThumbShapes(id, size, size);
  if (!shapes || typeof document === 'undefined') return null;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('class', 'gym-thumb-svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const s of shapes) {
    const node = document.createElementNS(SVG_NS, s.tag);
    for (const [k, v] of Object.entries(s.attrs)) node.setAttribute(k, v);
    if (s.opacity) node.setAttribute('opacity', s.opacity);
    svg.appendChild(node);
  }
  return svg;
}
