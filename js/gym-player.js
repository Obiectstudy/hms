// 只在动作弹层打开时申请一个绘制上下文。没有 WebGL 时由调用方展示原有图文。
import { el, motionAllowed } from './ui.js';
import { getDemo, poseAt, phaseAt, cameraSamples } from './gym-poses.js';
import { camera, createScene } from './gym-scene.js';

export function createDemoPlayer(exercise, onUnavailable) {
  const demo = getDemo(exercise.id);
  if (!demo || typeof requestAnimationFrame !== 'function') return null;
  const canvas = el('canvas', {
    className: 'gym-player__art', width: 960, height: demo.wide ? 560 : 720,
    attr: { role: 'img', 'aria-label': exercise.name + '动态示意，' + demo.phases.join('、') },
  });
  let scene;
  try {
    scene = createScene(canvas);
  } catch {
    return null;
  }
  if (!scene) return null;

  const play = el('button', { className: 'gym-player__play', type: 'button' });
  const phase = el('span', { className: 'gym-player__phase' });
  const seek = el('input', {
    className: 'gym-player__seek', type: 'range',
    attr: { min: '0', max: '1000', step: '1', 'aria-label': '演示进度' },
  });
  const speed = el('button', {
    className: 'gym-player__speed', type: 'button', text: '慢放',
    attr: { 'aria-pressed': 'false' },
  });
  const view = el('button', { className: 'gym-player__view', type: 'button', text: '换视角' });
  const player = el('div', { className: 'gym-player', attr: { 'data-demo': exercise.id } },
    canvas, seek, el('div', { className: 'gym-player__controls' }, play, phase, speed, view));

  let time = 0, last = null, raf = null, angle = 0, rate = 1;
  let playing = motionAllowed(), closed = false;
  let activeView;
  const samples = cameraSamples(demo);
  const cameras = demo.views.map(view => camera(samples, ...view, canvas.width/canvas.height));
  function frame() {
    if (closed) return;
    try {
      if (activeView !== angle) {
        scene.view(cameras[angle]);
        activeView = angle;
      }
      scene.draw(poseAt(demo, time));
    } catch {
      fail();
      return;
    }
    const label = phaseAt(demo,time);
    // 静态支撑保持身形，随着呼吸提示起伏，暂停与拖动时也同步。
    if (demo.phases[0] === '吸气') {
      phase.style.setProperty('--breath',String(.5-.5*Math.cos(time*2*Math.PI)));
    }
    if (phase.textContent !== label) phase.textContent = label;
    seek.value = String(Math.round(time*1000));
    seek.style.setProperty('--played', time*100 + '%');
    seek.setAttribute('aria-valuetext', label + ' ' + Math.round(time*100) + '%');
  }
  function tick(now) {
    if (closed || !playing || document.hidden) return;
    if (last == null) last = now;
    // 控制在约 30 帧/秒；切回前台时不追补后台的帧。
    if (now - last >= 31) {
      time = (time + Math.min(now-last,100)*rate/demo.duration) % 1;
      last = now;
      frame();
    }
    if (!closed) raf = requestAnimationFrame(tick);
  }
  function update() {
    if (raf != null) cancelAnimationFrame(raf);
    last = raf = null;
    if (closed) return;
    play.setAttribute('aria-label', playing ? '暂停演示' : '播放演示');
    play.setAttribute('data-playing', String(playing));
    if (playing && !document.hidden) raf = requestAnimationFrame(tick);
  }
  function dispose() {
    if (closed) return;
    closed = true;
    update();
    document.removeEventListener('visibilitychange',update);
    canvas.removeEventListener('webglcontextlost',fail);
    scene.dispose();
  }
  function fail() {
    dispose();
    player.remove();
    onUnavailable();
  }
  play.addEventListener('click', () => { playing = !playing; update(); });
  speed.addEventListener('click', () => {
    rate = rate === 1 ? .5 : 1;
    speed.setAttribute('aria-pressed', String(rate === .5));
    speed.textContent = rate === .5 ? '0.5×' : '慢放';
  });
  view.addEventListener('click', () => {
    angle = (angle + 1) % demo.views.length;
    frame();
  });
  seek.addEventListener('input', () => {
    playing = false;
    update();
    time = Number(seek.value)/1000;
    frame();
  });
  canvas.addEventListener('webglcontextlost',fail);
  document.addEventListener('visibilitychange',update);
  frame();
  update();
  return closed ? null : { player, dispose };
}
