import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export type OrbState = 'entering' | 'idle' | 'talking';
export type Viseme = 'rest' | 'AA' | 'EE' | 'OH' | 'OO' | 'MM' | 'FV';

// Critically-damped spring; one tiny utility.
// ponytail: inlined formula from threejs-procedural-animation skill.
interface Spring { value: number; vel: number; }
const spring = (s: Spring, target: number, stiff: number, damp: number, dt: number) => {
  const accel = (target - s.value) * stiff - s.vel * damp;
  s.vel += accel * dt;
  s.value += s.vel * dt;
};

// ---------- core (dim cyan inner glow — depth occlusion + soft volumetric pulse) ----------
const CORE_NOISE = /* glsl */ `
  float hash13(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.yzx + 19.19);
    return fract((p.x + p.y) * p.z);
  }
  float vnoise(vec3 p) {
    vec3 i = floor(p), f = fract(p);
    vec3 u = f * f * (3.0 - 2.0 * f);
    float n000 = hash13(i + vec3(0.0,0.0,0.0));
    float n100 = hash13(i + vec3(1.0,0.0,0.0));
    float n010 = hash13(i + vec3(0.0,1.0,0.0));
    float n110 = hash13(i + vec3(1.0,1.0,0.0));
    float n001 = hash13(i + vec3(0.0,0.0,1.0));
    float n101 = hash13(i + vec3(1.0,0.0,1.0));
    float n011 = hash13(i + vec3(0.0,1.0,1.0));
    float n111 = hash13(i + vec3(1.0,1.0,1.0));
    float nx00 = mix(n000, n100, u.x);
    float nx10 = mix(n010, n110, u.x);
    float nx01 = mix(n001, n101, u.x);
    float nx11 = mix(n011, n111, u.x);
    float nxy0 = mix(nx00, nx10, u.y);
    float nxy1 = mix(nx01, nx11, u.y);
    return mix(nxy0, nxy1, u.z);
  }
  float fbm(vec3 p) {
    float s = 0.0, a = 0.5;
    for (int i = 0; i < 4; i++) { s += a * vnoise(p); p *= 2.05; a *= 0.5; }
    return s;
  }
`;

const SHELL_DECLS = /* glsl */ `
  attribute vec3 _origin;
  attribute vec3 _scatter;
  uniform float uAssembly;
  uniform float uBreath;
  uniform float uTalk;
  uniform float uShellTime;
`;
const SHELL_TRANSFORM = /* glsl */ `
  vec3 startPos = _origin + _scatter;
  vec3 restPos  = _origin;
  vec3 basePos  = mix(startPos, restPos, uAssembly);
  vec3 radial   = normalize(_origin);
  float pulse   = uBreath * 0.04 + uTalk * 0.10 * sin(uShellTime * 6.0 + length(_origin) * 9.0);
  transformed   = basePos + radial * pulse;
`;

// Tiny GLSL utility for additive emissive line/ring/node materials.
const ADDITIVE_VERT = /* glsl */ `
  uniform float uPulseScale;
  void main() {
    vec3 p = position * uPulseScale;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;
const ADDITIVE_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;
  void main() { gl_FragColor = vec4(uColor * uIntensity, 1.0); }
`;
// Cybernetic dot ring — torus broken into N discrete glowing dots around its
// circumference. uDotCount sets the number; each dot has a soft glow center
// (smooth radial falloff in both U around-ring and V across-tube).
const SOFT_RING_VERT = /* glsl */ `
  uniform float uPulseScale;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    vec3 p = position * uPulseScale;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;
const SOFT_RING_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uIntensity;
  uniform float uDotCount;
  varying vec2 vUv;
  void main() {
    // u around the ring → segment [0..1) per dot.
    float seg = fract(vUv.x * uDotCount);
    // Distance to segment center, normalized [0..1].
    float du = abs(seg - 0.5) * 2.0;
    // Distance to tube center along v.
    float dv = abs(vUv.y - 0.5) * 2.0;
    // 2D radial distance — circular dot in (seg-u, tube-v) space.
    float d = sqrt(du * du + dv * dv);
    // Hard-ish dot with soft halo.
    float core = 1.0 - smoothstep(0.0, 0.55, d);
    float halo = 1.0 - smoothstep(0.4, 1.0, d);
    float a = core * 1.0 + halo * 0.35;
    if (a < 0.01) discard;
    gl_FragColor = vec4(uColor * uIntensity * a, a * 0.95);
  }
`;

export class Orb {
  readonly group = new THREE.Group();
  private core!: THREE.Mesh;
  private shell!: THREE.Mesh;
  private coreMat!: THREE.MeshStandardMaterial;
  private shellMat!: THREE.MeshPhysicalMaterial;
  // Each ring orbits around its own plane normal (local Z after initial tilt).
  // `spin` = signed angular velocity in rad/s around that local axis; signs and
  // magnitudes are varied so the three rings read as independent orbits.
  // `wobble` slowly precesses the orientation itself for a planetary feel.
  private rings: Array<{
    mesh: THREE.Mesh;
    spin: number;
    wobbleAxis: THREE.Vector3;
    wobbleRate: number;
  }> = [];
  private ringMat!: THREE.ShaderMaterial;

  private morphIndex = new Map<Viseme, number>();

  private coreUniforms!: {
    uTime: { value: number };
    uIgnition: { value: number };
    uBreath: { value: number };
    uTalk: { value: number };
  };
  private shellUniforms!: {
    uAssembly: { value: number };
    uBreath: { value: number };
    uTalk: { value: number };
    uShellTime: { value: number };
  };

  state: OrbState = 'idle';
  private sIgnition: Spring = { value: 0, vel: 0 };
  private sAssembly: Spring = { value: 1, vel: 0 };
  private sScale: Spring    = { value: 1, vel: 0 };
  private sTalk: Spring     = { value: 0, vel: 0 };
  private sWind: Spring     = { value: 0, vel: 0 };
  private sVisible: Spring  = { value: 1, vel: 0 };

  private targetIgnition = 1;
  private targetAssembly = 1;
  private targetScale = 1;
  private targetTalk = 0;
  private targetVisible = 1;

  private enterT = -1;

  private prevShellRadial = 0;
  shellRadialVelocity = 0;
  windEnergy = 0;
  time = 0;
  breath = 0;
  assembly = 1;

  async load(url: string): Promise<void> {
    const loader = new GLTFLoader();
    const gltf = await loader.loadAsync(url);
    const root = gltf.scene;

    const core = root.getObjectByName('core') as THREE.Mesh | undefined;
    const shell = root.getObjectByName('shell') as THREE.Mesh | undefined;
    if (!core || !shell) throw new Error('orb.glb missing core/shell mesh');
    this.core = core;
    this.shell = shell;

    const extras = (core.geometry as THREE.BufferGeometry).userData as
      | { targetNames?: string[] } | undefined;
    const names = (core as unknown as { morphTargetDictionary?: Record<string, number> }).morphTargetDictionary
      ?? extras?.targetNames?.reduce<Record<string, number>>((acc, n, i) => (acc[n] = i, acc), {});
    if (!names) throw new Error('core mesh has no morph targets');
    for (const [name, idx] of Object.entries(names)) {
      this.morphIndex.set(name as Viseme, idx);
    }

    this.coreMat = this.buildCoreMaterial();
    this.shellMat = this.buildShellMaterial();
    core.material = this.coreMat;
    shell.material = this.shellMat;
    shell.frustumCulled = false;
    core.frustumCulled = false;

    // ---------- holographic layers — rings only; wireframe/grid/network removed per ask ----------
    this.buildRings();

    this.group.add(root);
    for (const r of this.rings) this.group.add(r.mesh);
  }

  // ---------- core: dim cyan inner glow + volumetric pulse (depth occluder) ----------
  private buildCoreMaterial(): THREE.MeshStandardMaterial {
    const mat = new THREE.MeshStandardMaterial({
      color: 0x140404,
      roughness: 0.35,
      metalness: 0.0,
      emissive: new THREE.Color(0xff3a20),
      emissiveIntensity: 0.0,
    });
    const u = {
      uTime: { value: 0 },
      uIgnition: { value: 0 },
      uBreath: { value: 0 },
      uTalk: { value: 0 },
    };
    this.coreUniforms = u;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = u.uTime;
      shader.uniforms.uIgnition = u.uIgnition;
      shader.uniforms.uBreath = u.uBreath;
      shader.uniforms.uTalk = u.uTalk;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n varying vec3 vLocalPos;`)
        .replace('#include <morphtarget_vertex>', `#include <morphtarget_vertex>\n vLocalPos = transformed;`);
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vLocalPos;
           uniform float uTime;
           uniform float uIgnition;
           uniform float uBreath;
           uniform float uTalk;
           ${CORE_NOISE}`
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
           vec3 np = vLocalPos * 1.4 + vec3(uTime * 0.25, uTime * 0.18, -uTime * 0.32);
           float churn = fbm(np);
           float pulse = 0.5 + 0.5 * sin(uTime * 1.1 + churn * 6.28);
           float energy = mix(0.4, 1.0, churn) * mix(0.6, 1.3, pulse);
           float talkBoost = 1.0 + uTalk * 0.9;
           // Dim red → bright red ember. Skip white — outer halo stays red.
           vec3 dim   = vec3(0.45, 0.10, 0.06);  // unignited dim red
           vec3 ember = vec3(0.95, 0.18, 0.10);  // ignited bright red
           vec3 emit  = mix(dim, ember, smoothstep(0.0, 1.0, uIgnition));
           totalEmissiveRadiance = emit * energy * talkBoost * (0.22 + 0.55 * uIgnition);`
        );
    };
    return mat;
  }

  // ---------- shell: faint containment bubble (the real read is the wireframe) ----------
  private buildShellMaterial(): THREE.MeshPhysicalMaterial {
    const mat = new THREE.MeshPhysicalMaterial({
      color: 0x1a0808,
      roughness: 0.6,
      metalness: 0.0,
      transmission: 0.6,
      thickness: 0.5,
      ior: 1.3,
      transparent: true,
      opacity: 0.10,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const u = {
      uAssembly: { value: 1 },
      uBreath: { value: 0 },
      uTalk: { value: 0 },
      uShellTime: { value: 0 },
    };
    this.shellUniforms = u;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uAssembly = u.uAssembly;
      shader.uniforms.uBreath = u.uBreath;
      shader.uniforms.uTalk = u.uTalk;
      shader.uniforms.uShellTime = u.uShellTime;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${SHELL_DECLS}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n${SHELL_TRANSFORM}`);
    };
    return mat;
  }

  // ---------- rings — 3 spinning toruses at varied orientations ----------
  private buildRings(): void {
    // Soft light rings — thick torus, alpha peaks at tube center, fades to
    // zero at edges so they read as glowing light bands, not hard rims.
    // Three rings, three tints — light red, pink, pale rose.
    const tints = [
      new THREE.Color(0xff3040),   // deep red
      new THREE.Color(0xff5060),   // mid red
      new THREE.Color(0xff7888),   // light red
    ];
    const configs = [
      // r, tube, dotCount, initial tilt, signed spin (rad/s around local Z), wobble axis + rate
      { r: 1.35, tube: 0.030, dots: 36, rot: new THREE.Euler(0, 0, 0),
        spin:  0.55,  wobbleAxis: new THREE.Vector3(1, 0, 0).normalize(), wobbleRate: 0.06 },
      { r: 1.50, tube: 0.024, dots: 48, rot: new THREE.Euler(Math.PI/2.4, Math.PI/6, 0),
        spin: -0.38, wobbleAxis: new THREE.Vector3(0, 1, 0.4).normalize(), wobbleRate: 0.09 },
      { r: 1.65, tube: 0.020, dots: 60, rot: new THREE.Euler(-Math.PI/3, Math.PI/2.2, 0),
        spin:  0.72,  wobbleAxis: new THREE.Vector3(0.6, 0, 1).normalize(), wobbleRate: 0.05 },
    ];
    // Stash per-material so update() can set intensity; share the shader def.
    const mats: THREE.ShaderMaterial[] = [];
    for (let i = 0; i < configs.length; i++) {
      const c = configs[i];
      const m = new THREE.ShaderMaterial({
        uniforms: {
          uColor:      { value: tints[i] },
          uIntensity:  { value: 0.9 },
          uPulseScale: { value: 1.0 },
          uDotCount:   { value: c.dots },
        },
        vertexShader: SOFT_RING_VERT,
        fragmentShader: SOFT_RING_FRAG,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      });
      mats.push(m);
      // High tubular segment count → dots stay round even at 60 dots.
      const geo = new THREE.TorusGeometry(c.r, c.tube, 16, c.dots * 8);
      const mesh = new THREE.Mesh(geo, m);
      mesh.rotation.copy(c.rot);
      this.rings.push({ mesh, spin: c.spin, wobbleAxis: c.wobbleAxis, wobbleRate: c.wobbleRate });
    }
    // Use one of them as the "ringMat" for shared intensity updates — but
    // actually each has its own uniform now; rewrite update to loop.
    this.ringMat = mats[0]; // kept for type compatibility
    this.ringMats = mats;
  }
  private ringMats: THREE.ShaderMaterial[] = [];

  // ---------- public API ----------
  playEntrance(): void {
    this.state = 'entering';
    this.enterT = 0;
    this.targetIgnition = 0;
    this.targetAssembly = 0;
    this.targetScale = 0;
    this.targetTalk = 0;
    this.targetVisible = 0;
    this.sIgnition.value = 0; this.sIgnition.vel = 0;
    this.sAssembly.value = 0; this.sAssembly.vel = 0;
    this.sScale.value = 0.001; this.sScale.vel = 0;
    this.sVisible.value = 0; this.sVisible.vel = 0;
    this.sWind.value = 0; this.sWind.vel = 0;
  }

  setTalkEnergy(t: number): void {
    this.targetTalk = Math.max(0, Math.min(1, t));
    this.state = this.targetTalk > 0.02 ? 'talking' : 'idle';
  }

  playViseme(name: Viseme, value = 1): void {
    if (!this.core) return;
    const influences = (this.core as THREE.Mesh).morphTargetInfluences;
    if (!influences) return;
    for (let i = 0; i < influences.length; i++) influences[i] = 0;
    const idx = this.morphIndex.get(name);
    if (idx !== undefined) influences[idx] = value;
  }

  update(dt: number): void {
    this.time += dt;

    if (this.enterT >= 0) {
      const t = this.enterT;
      const ease = (a: number, b: number, x: number) => {
        const k = Math.max(0, Math.min(1, (x - a) / (b - a)));
        return k * k * (3 - 2 * k);
      };
      const lightBloom    = ease(0.0, 1.0, t);
      const ignition      = ease(0.7, 1.6, t);
      const crystallize   = ease(1.0, 2.2, t);
      const windFade      = ease(1.2, 2.6, t);

      this.targetScale = lightBloom;
      this.targetVisible = lightBloom;
      this.targetIgnition = ignition;
      this.targetAssembly = crystallize;
      this.sWind.value = Math.max(this.sWind.value, windFade * 0.15);

      this.enterT += dt;
      if (t > 2.8) {
        this.enterT = -1;
        this.state = 'idle';
        this.targetScale = 1;
        this.targetVisible = 1;
        this.targetIgnition = 1;
        this.targetAssembly = 1;
      }
    }

    const baseBreath = Math.sin(this.time * 1.2) * 0.5;
    const microNoise = Math.sin(this.time * 7.3 + Math.cos(this.time * 0.7) * 2.1) * 0.06;
    const talkPulseRate = 6.0 + this.sTalk.value * 6.0;
    const talkPulse = Math.sin(this.time * talkPulseRate) * this.sTalk.value * 0.6;
    const breath = baseBreath + microNoise + talkPulse;

    spring(this.sIgnition, this.targetIgnition, 60, 14, dt);
    spring(this.sAssembly, this.targetAssembly, 38, 11, dt);
    spring(this.sScale,    this.targetScale,    50, 13, dt);
    spring(this.sTalk,     this.targetTalk,     45, 11, dt);
    spring(this.sVisible,  this.targetVisible,  55, 14, dt);
    const windTarget = Math.max(this.sWind.value * 0.95, this.sTalk.value);
    spring(this.sWind, windTarget, 22, 8, dt);
    this.windEnergy = this.sWind.value;

    const radialNow = this.sAssembly.value + breath * 0.05 + this.sTalk.value * 0.10;
    this.shellRadialVelocity = (radialNow - this.prevShellRadial) / Math.max(dt, 1e-4);
    this.prevShellRadial = radialNow;
    this.breath = breath;
    this.assembly = this.sAssembly.value;

    // Push to uniforms.
    this.coreUniforms.uTime.value = this.time;
    this.coreUniforms.uIgnition.value = this.sIgnition.value;
    this.coreUniforms.uBreath.value = breath;
    this.coreUniforms.uTalk.value = this.sTalk.value;
    this.coreMat.emissiveIntensity = (0.32 + 0.95 * this.sIgnition.value) * (1.0 + this.sTalk.value * 0.45);

    this.shellUniforms.uAssembly.value = this.sAssembly.value;
    this.shellUniforms.uBreath.value = breath;
    this.shellUniforms.uTalk.value = this.sTalk.value;
    this.shellUniforms.uShellTime.value = this.time;
    this.shellMat.opacity = 0.10 * this.sAssembly.value;
    this.shellMat.transmission = 0.55 * this.sAssembly.value;

    // Hologram layers — pulse with breath, intensity tracks ignition + talk.
    const pulseScale = 1.0 + breath * 0.02 + this.sTalk.value * 0.04;
    const ignVis = this.sIgnition.value;
    const ringIntensity = 0.35 + 1.1 * ignVis + this.sTalk.value * 0.6;
    for (const m of this.ringMats) {
      m.uniforms.uPulseScale.value = pulseScale;
      m.uniforms.uIntensity.value = ringIntensity;
    }
    for (const r of this.rings) {
      r.mesh.visible = this.sAssembly.value > 0.05;
      r.mesh.scale.setScalar(pulseScale);
      // Orbit around the ring's own plane normal (local Z after tilt).
      r.mesh.rotateZ(r.spin * dt);
      // Slow precession of the orientation itself — wobble in world space.
      r.mesh.rotateOnWorldAxis(r.wobbleAxis, r.wobbleRate * dt);
    }

    const s = this.sScale.value;
    this.group.scale.set(s, s, s);

    this.coreMat.visible = this.sVisible.value > 0.001;
  }
}
