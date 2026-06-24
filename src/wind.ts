import * as THREE from 'three';

// Surface nanite swarm — particles distributed on the orb's sphere surface
// (with subtle radial wobble), acting as the body of the orb itself rather
// than a surrounding cloud. Cyan/white cyber palette. Triangle-shaped sprites.
// Radial offset is driven by breath / talk / retract-tract, so the entire
// swarm visibly contracts and expands with the orb's breathing.

const COUNT = 24000;

const VERT = /* glsl */ `
  precision highp float;

  attribute vec3 aBase;          // stable position on unit sphere
  attribute vec3 aSeed;          // per-particle randoms
  attribute float aSize;

  uniform float uTime;
  uniform float uEnergy;         // 0..1, smoothed talkEnergy
  uniform float uCoupling;       // signed shell radial velocity
  uniform float uBreath;         // -1..1 idle pulse
  uniform float uRadius;         // base orb radius
  uniform float uAssembly;       // 0..1 (entrance)
  uniform vec3  uPointer;        // local-space pointer direction (unit-ish)
  uniform float uPointerStrength;// 0..1, fades on enter/leave
  uniform mat4 uOrbMatrix;

  varying float vSpeed;
  varying float vLife;
  varying float vRot;

  // 3D noise — cheap hash-based.
  vec3 hash33(vec3 p) {
    p = vec3(dot(p, vec3(127.1, 311.7, 74.7)),
             dot(p, vec3(269.5, 183.3, 246.1)),
             dot(p, vec3(113.5, 271.9, 124.6)));
    return -1.0 + 2.0 * fract(sin(p) * 43758.5453123);
  }
  float vnoise(vec3 p) {
    vec3 i = floor(p); vec3 f = fract(p);
    vec3 u = f * f * (3.0 - 2.0 * f);
    float n = 0.0;
    for (int x = 0; x < 2; x++)
      for (int y = 0; y < 2; y++)
        for (int z = 0; z < 2; z++) {
          vec3 g = vec3(x, y, z);
          float h = dot(hash33(i + g), f - g);
          float w = mix(1.0 - u.x, u.x, g.x)
                  * mix(1.0 - u.y, u.y, g.y)
                  * mix(1.0 - u.z, u.z, g.z);
          n += h * w;
        }
    return n;
  }

  void main() {
    // Base = stable sphere position. Tangential drift via noise so swarm
    // crawls across surface but doesn't fly off.
    vec3 base = normalize(aBase);
    float n1 = vnoise(base * 2.5 + vec3(uTime * 0.18, 0.0, 0.0));
    float n2 = vnoise(base * 2.5 + vec3(0.0, uTime * 0.21, 0.0));
    vec3 tangent = normalize(cross(base, vec3(n1, n2, 0.7)));
    vec3 bitangent = cross(base, tangent);
    float drift = mix(0.012, 0.035, uEnergy);
    vec3 surfacePos = base
      + tangent * (n1 * drift)
      + bitangent * (n2 * drift);
    surfacePos = normalize(surfacePos);

    // Radial offset — breath + talk + hard coupling to shell velocity + tiny per-particle wobble.
    float wobble = vnoise(surfacePos * 5.0 + vec3(uTime * 0.6, 0.0, 0.0)) * 0.012;
    float breathPush = uBreath * 0.04 + uEnergy * 0.06;
    float radialPush = uCoupling * 0.4 + breathPush + wobble;
    // Pointer push — particles near the cursor lift off the surface (radial) +
    // get nudged tangentially away from the cursor like a finger parting them.
    float pdot = dot(surfacePos, normalize(uPointer));
    float prox = smoothstep(0.55, 0.98, pdot);
    radialPush += prox * uPointerStrength * 0.18;
    vec3 pointerTan = normalize(surfacePos - normalize(uPointer) * pdot + vec3(1e-5));
    float tanPush = prox * uPointerStrength * 0.08;
    float r = uRadius + radialPush;
    // Entrance: particles scattered far out and converge to the surface.
    float startR = uRadius * (1.6 + aSeed.z * 0.8);
    r = mix(startR, r, smoothstep(0.0, 1.0, uAssembly));

    vec3 finalLocal = surfacePos * r + pointerTan * tanPush;
    vec4 world = uOrbMatrix * vec4(finalLocal, 1.0);
    vec4 mv = viewMatrix * world;
    gl_Position = projectionMatrix * mv;

    vSpeed = clamp(abs(uCoupling) * 1.5 + uEnergy * 0.4, 0.0, 1.5);
    vLife = 0.6 + 0.4 * sin(uTime * 0.7 + aSeed.x * 13.0);
    vRot  = aSeed.x * 6.2831853 + uTime * (0.5 + aSeed.y * 0.8);

    float sizeBoost = mix(0.85, 1.35, uEnergy);
    gl_PointSize = aSize * sizeBoost * (200.0 / -mv.z);
  }
`;

const FRAG = /* glsl */ `
  precision highp float;

  varying float vSpeed;
  varying float vLife;
  varying float vRot;
  uniform float uEnergy;

  void main() {
    // Rotated triangle nanite sprite. Hard edges; density carries the read.
    vec2 p = (gl_PointCoord - 0.5) * 2.0;
    p.y = -p.y;
    float c = cos(vRot), s = sin(vRot);
    p = vec2(c*p.x - s*p.y, s*p.x + c*p.y);
    float d1 = p.y + 0.5;
    float d2 = -0.866 * p.x - 0.5 * p.y + 0.5;
    float d3 =  0.866 * p.x - 0.5 * p.y + 0.5;
    if (d1 < 0.0 || d2 < 0.0 || d3 < 0.0) discard;
    float edge = min(d1, min(d2, d3));
    float alpha = smoothstep(0.0, 0.08, edge);

    // Deep red → bright red. No silver/pink — outer reads pure red.
    vec3 deep  = vec3(0.55, 0.10, 0.08);
    vec3 mid   = vec3(0.95, 0.20, 0.14);
    vec3 hot   = vec3(1.00, 0.32, 0.18);
    float t = clamp(vSpeed * 0.7 + uEnergy * 0.45, 0.0, 1.0);
    vec3 col = mix(deep, mid, smoothstep(0.0, 0.55, t));
    col      = mix(col,  hot, smoothstep(0.5,  1.0, t));

    float hdr = mix(0.28, 0.6, uEnergy) * vLife;
    gl_FragColor = vec4(col * hdr, alpha * 0.55);
  }
`;

export class Wind {
  readonly points: THREE.Points;
  readonly material: THREE.ShaderMaterial;
  private readonly uniforms: Record<string, THREE.IUniform>;

  constructor(orbRadius: number, _unused: number) {
    void _unused;
    const geometry = new THREE.BufferGeometry();
    const base = new Float32Array(COUNT * 3);
    const seeds = new Float32Array(COUNT * 3);
    const sizes = new Float32Array(COUNT);
    // Fibonacci sphere — even distribution across the surface.
    const PHI = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < COUNT; i++) {
      const y = 1 - (i / (COUNT - 1)) * 2;
      const r = Math.sqrt(1 - y * y);
      const t = PHI * i;
      base[i*3+0] = Math.cos(t) * r;
      base[i*3+1] = y;
      base[i*3+2] = Math.sin(t) * r;
      seeds[i*3+0] = Math.random();
      seeds[i*3+1] = Math.random();
      seeds[i*3+2] = Math.random();
      sizes[i] = 1.2 + Math.random() * 2.4;
    }
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(COUNT * 3), 3));
    geometry.setAttribute('aBase',  new THREE.BufferAttribute(base, 3));
    geometry.setAttribute('aSeed',  new THREE.BufferAttribute(seeds, 3));
    geometry.setAttribute('aSize',  new THREE.BufferAttribute(sizes, 1));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), orbRadius * 4);

    this.uniforms = {
      uTime:            { value: 0 },
      uEnergy:          { value: 0 },
      uCoupling:        { value: 0 },
      uBreath:          { value: 0 },
      uRadius:          { value: orbRadius },
      uAssembly:        { value: 1 },
      uPointer:         { value: new THREE.Vector3(0, 1, 0) },
      uPointerStrength: { value: 0 },
      uOrbMatrix:       { value: new THREE.Matrix4() },
    };
    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(geometry, this.material);
    this.points.frustumCulled = false;
  }

  update(_dt: number, time: number, energy: number, coupling: number, breath: number, assembly: number, orb: THREE.Object3D, visible: number): void {
    void _dt;
    this.uniforms.uTime.value = time;
    this.uniforms.uEnergy.value = energy;
    this.uniforms.uCoupling.value = coupling;
    this.uniforms.uBreath.value = breath;
    this.uniforms.uAssembly.value = assembly;
    (this.uniforms.uOrbMatrix.value as THREE.Matrix4).copy(orb.matrixWorld);
    this.points.visible = visible > 0.001 && assembly > 0.02;
  }

  setPointer(localDir: THREE.Vector3 | null, strength: number): void {
    if (localDir) (this.uniforms.uPointer.value as THREE.Vector3).copy(localDir);
    this.uniforms.uPointerStrength.value = strength;
  }
}
