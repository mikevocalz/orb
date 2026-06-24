import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

import { Orb, type Viseme } from './orb';
import { Wind } from './wind';
import { attachLipsync } from './lipsync';

// Surface any startup error to the page (top-level await in this module
// blanks the page silently on rejection otherwise).
function showError(e: unknown): void {
  console.error('[orb] startup failed:', e);
  const div = document.createElement('div');
  div.style.cssText = 'position:fixed;inset:0;padding:24px;background:#100;color:#f88;font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;overflow:auto;z-index:9999';
  div.textContent = '[orb] startup failed:\n\n' + (e instanceof Error ? `${e.message}\n\n${e.stack}` : String(e));
  document.body.appendChild(div);
}
window.addEventListener('error', (ev) => showError(ev.error ?? ev.message));
window.addEventListener('unhandledrejection', (ev) => showError(ev.reason));

// ---------- renderer ----------
// WebGPU detection: three's WebGPU backend wraps legacy ShaderMaterial /
// MeshPhysicalMaterial.onBeforeCompile opaquely (via NodeMaterial.fromMaterial)
// and doesn't reliably preserve the shader-chunk injections this orb depends
// on. WebGL2 path is the working one; WebGPU upgrade would require porting
// both materials to TSL nodes (~200 LoC, separate work). Log and continue.
// ponytail: one path, fully working > two paths, one of them broken.
if ('gpu' in navigator) console.info('[orb] WebGPU detected — running WebGL2 path for shader-injection fidelity.');

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.55;
renderer.outputColorSpace = THREE.SRGBColorSpace;
document.body.appendChild(renderer.domElement);

// ---------- scene ----------
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x02030a);
scene.fog = new THREE.FogExp2(0x02030a, 0.06);

const camera = new THREE.PerspectiveCamera(34, window.innerWidth / window.innerHeight, 0.1, 200);
camera.position.set(0, 0.3, 6.5);

// IBL — RoomEnvironment is free, no assets to ship. Gives PBR transmission /
// iridescence something real to refract.
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

// Red rim lights — match the orb palette so reflections don't go cool.
const keyLight = new THREE.PointLight(0xff4030, 4, 18, 2);
keyLight.position.set(2.2, 1.6, 2.4);
scene.add(keyLight);
const fillLight = new THREE.PointLight(0xa02030, 2.5, 22, 2);
fillLight.position.set(-2.6, -0.8, 2.0);
scene.add(fillLight);

// ---------- starfield background ----------
{
  const N = 2400;
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(N * 3);
  const col = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    // Distribute on a far shell.
    const r = 40 + Math.random() * 70;
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    pos[i*3+0] = r * Math.sin(phi) * Math.cos(theta);
    pos[i*3+1] = r * Math.sin(phi) * Math.sin(theta);
    pos[i*3+2] = r * Math.cos(phi);
    // Cool blue-violet stars with occasional warm one.
    const warm = Math.random() < 0.08;
    if (warm) { col[i*3+0] = 1.0; col[i*3+1] = 0.6; col[i*3+2] = 0.4; }
    else      { col[i*3+0] = 0.7; col[i*3+1] = 0.78; col[i*3+2] = 1.0; }
  }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const starMat = new THREE.PointsMaterial({
    size: 1.4, sizeAttenuation: false, vertexColors: true,
    transparent: true, opacity: 0.85, depthWrite: false,
  });
  scene.add(new THREE.Points(geo, starMat));
}

// ---------- orb + wind ----------
const orb = new Orb();
await orb.load('/orb.glb');
scene.add(orb.group);

const wind = new Wind(/* orbRadius */ 1.0, /* fieldRadius */ 1.55);
scene.add(wind.points);

// ---------- post: bloom + chromatic aberration + vignette + grain ----------
const composer = new EffectComposer(renderer);
composer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
composer.setSize(window.innerWidth, window.innerHeight);
composer.addPass(new RenderPass(scene, camera));

const bloom = new UnrealBloomPass(
  new THREE.Vector2(window.innerWidth, window.innerHeight),
  /* strength */ 0.10,
  /* radius */ 0.25,
  /* threshold */ 1.5,
);
composer.addPass(bloom);

// Cinematic finishing pass — chromatic aberration + vignette + split-tone + grain.
// Operates in linear color (data is HDR linear at this point); kept gentle so
// bloom contributions don't blow out after the final tone-map in OutputPass.
const cinematicPass = new ShaderPass({
  uniforms: {
    tDiffuse:  { value: null },
    uTime:     { value: 0 },
    uChroma:   { value: 0.0022 },
    uVignette: { value: 1.0 },
    uGrain:    { value: 0.03 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uChroma;
    uniform float uVignette;
    uniform float uGrain;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    void main() {
      vec2 uv = vUv;
      vec2 off = (uv - 0.5);
      float r = texture2D(tDiffuse, uv + off * uChroma).r;
      float g = texture2D(tDiffuse, uv).g;
      float b = texture2D(tDiffuse, uv - off * uChroma).b;
      vec3 col = vec3(r, g, b);
      float v = smoothstep(0.95, 0.25, length(off) * uVignette);
      col *= mix(0.62, 1.0, v);
      // Red bias on bright pixels — kills bloom desaturation pushing red→pink-white.
      float luma = dot(col, vec3(0.299, 0.587, 0.114));
      float redBias = smoothstep(0.5, 1.1, luma);
      col.g *= mix(1.0, 0.55, redBias);
      col.b *= mix(1.0, 0.40, redBias);
      float n = hash(uv * vec2(1920.0, 1080.0) + fract(uTime)) - 0.5;
      col += n * uGrain;
      gl_FragColor = vec4(col, 1.0);
    }
  `,
});
composer.addPass(cinematicPass);
composer.addPass(new OutputPass());

// ---------- controls ----------
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.minDistance = 4.0;
controls.maxDistance = 14;
controls.autoRotate = false;

// ---------- resize ----------
window.addEventListener('resize', () => {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h);
  composer.setSize(w, h);
  bloom.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
});

// ---------- UI ----------
document.querySelectorAll<HTMLButtonElement>('#ui button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const a = btn.dataset.action;
    const v = btn.dataset.viseme as Viseme | undefined;
    if (a === 'entrance') orb.playEntrance();
    else if (a === 'talk-low')  orb.setTalkEnergy(0.25);
    else if (a === 'talk-mid')  orb.setTalkEnergy(0.55);
    else if (a === 'talk-high') orb.setTalkEnergy(0.9);
    else if (a === 'idle')      orb.setTalkEnergy(0);
    if (v) orb.playViseme(v);
  });
});

// Optional: pipe a global <audio>#orb-audio through wawa-lipsync if present.
const audioEl = document.querySelector<HTMLAudioElement>('#orb-audio');
if (audioEl) {
  attachLipsync(orb, audioEl).catch((e) => console.warn('[orb] lipsync attach failed:', e));
}

// Expose for console / external drivers.
declare global {
  interface Window {
    orb: Orb;
    playEntrance: () => void;
    setTalkEnergy: (t: number) => void;
    playViseme: (v: Viseme) => void;
  }
}
window.orb = orb;
window.playEntrance = () => orb.playEntrance();
window.setTalkEnergy = (t) => orb.setTalkEnergy(t);
window.playViseme = (v) => orb.playViseme(v);

// ---------- pointer interaction (touch / mouse) ----------
// ponytail: ray vs sphere at orb center, no Raycaster overhead.
const pointer = {
  ndc: new THREE.Vector2(0, 0),
  active: false,
  strengthTarget: 0,
  strengthCurrent: 0,
  localHit: new THREE.Vector3(0, 1, 0),
};
const tmpRayOrigin = new THREE.Vector3();
const tmpRayDir = new THREE.Vector3();
const tmpInv = new THREE.Matrix4();
const tmpWorldHit = new THREE.Vector3();

function updatePointer(ev: PointerEvent) {
  pointer.ndc.x = (ev.clientX / window.innerWidth) * 2 - 1;
  pointer.ndc.y = -(ev.clientY / window.innerHeight) * 2 + 1;
  pointer.active = true;
  pointer.strengthTarget = 1;
}
renderer.domElement.addEventListener('pointermove', updatePointer);
renderer.domElement.addEventListener('pointerdown', updatePointer);
renderer.domElement.addEventListener('pointerleave', () => { pointer.strengthTarget = 0; });

function raycastSphere(): boolean {
  // Build a ray from camera through pointer NDC, intersect a sphere at the
  // orb's world center, radius = current scaled radius (~1 * orb.group.scale).
  tmpRayOrigin.copy(camera.position);
  tmpRayDir.set(pointer.ndc.x, pointer.ndc.y, 0.5).unproject(camera).sub(camera.position).normalize();
  const orbCenter = orb.group.position; // origin in this scene; left general
  const R = orb.group.scale.x * 1.05;   // slightly above surface
  const oc = tmpWorldHit.copy(tmpRayOrigin).sub(orbCenter);
  const b = oc.dot(tmpRayDir);
  const c = oc.lengthSq() - R * R;
  const disc = b * b - c;
  if (disc < 0) return false;
  const t = -b - Math.sqrt(disc);
  if (t < 0) return false;
  tmpWorldHit.copy(tmpRayDir).multiplyScalar(t).add(tmpRayOrigin);
  // Convert world hit → orb local space (normalized direction).
  tmpInv.copy(orb.group.matrixWorld).invert();
  tmpWorldHit.applyMatrix4(tmpInv).normalize();
  pointer.localHit.copy(tmpWorldHit);
  return true;
}

// ---------- main loop ----------
const clock = new THREE.Clock();
function frame() {
  const dt = Math.min(clock.getDelta(), 1 / 30); // clamp post-tab-wake
  const t = clock.elapsedTime;

  orb.update(dt);
  // Pointer push — smoothed strength, hits sphere only when pointer is over it.
  const hit = pointer.active ? raycastSphere() : false;
  const want = hit ? pointer.strengthTarget : 0;
  pointer.strengthCurrent += (want - pointer.strengthCurrent) * Math.min(1, dt * 8);
  wind.setPointer(hit ? pointer.localHit : null, pointer.strengthCurrent);

  // Surface swarm — radial pos driven by breath + retract/tract from the orb.
  const windVisible = (orb.state === 'entering' ? orb.assembly : 1.0);
  wind.update(dt, t, orb.windEnergy, orb.shellRadialVelocity, orb.breath, orb.assembly, orb.group, windVisible);

  controls.update();
  (cinematicPass.uniforms as { uTime: { value: number } }).uTime.value = t;
  composer.render();
  requestAnimationFrame(frame);
}

// Auto-play the arrival on load.
orb.playEntrance();
frame();
