// Procedural glTF authoring for orb.glb.
// Emits two meshes: `core` (icosphere with 7 viseme morph targets) and `shell`
// (unindexed icosphere with per-vertex _origin and _scatter custom attributes
// driving the shell crystallization in the runtime vertex shader).
//
// Run: `node build-orb.mjs` → writes public/orb.glb

import { Document, NodeIO } from '@gltf-transform/core';
import { mkdirSync } from 'node:fs';

// ---------- icosphere ----------
function icosphere(detail) {
  const t = (1 + Math.sqrt(5)) / 2;
  let verts = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ].map(v => normalize(v));
  let faces = [
    [0,11,5],[0,5,1],[0,1,7],[0,7,10],[0,10,11],
    [1,5,9],[5,11,4],[11,10,2],[10,7,6],[7,1,8],
    [3,9,4],[3,4,2],[3,2,6],[3,6,8],[3,8,9],
    [4,9,5],[2,4,11],[6,2,10],[8,6,7],[9,8,1],
  ];
  for (let i = 0; i < detail; i++) {
    const cache = new Map();
    const next = [];
    const midpoint = (a, b) => {
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      let m = cache.get(key);
      if (m !== undefined) return m;
      const va = verts[a], vb = verts[b];
      const mid = normalize([(va[0]+vb[0])/2, (va[1]+vb[1])/2, (va[2]+vb[2])/2]);
      m = verts.length;
      verts.push(mid);
      cache.set(key, m);
      return m;
    };
    for (const [a, b, c] of faces) {
      const ab = midpoint(a, b);
      const bc = midpoint(b, c);
      const ca = midpoint(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = next;
  }
  return { verts, faces };
}
function normalize([x, y, z]) {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

// ---------- core: indexed icosphere d=3 with morph targets ----------
const core = icosphere(3);
const corePos = new Float32Array(core.verts.length * 3);
const coreNrm = new Float32Array(core.verts.length * 3);
for (let i = 0; i < core.verts.length; i++) {
  const [x, y, z] = core.verts[i];
  corePos[i*3+0] = x; corePos[i*3+1] = y; corePos[i*3+2] = z;
  coreNrm[i*3+0] = x; coreNrm[i*3+1] = y; coreNrm[i*3+2] = z;
}
const coreIdx = new Uint32Array(core.faces.length * 3);
for (let i = 0; i < core.faces.length; i++) {
  coreIdx[i*3+0] = core.faces[i][0];
  coreIdx[i*3+1] = core.faces[i][1];
  coreIdx[i*3+2] = core.faces[i][2];
}

// Visemes as scale matrices applied to rest pose; delta = (S - I) * pos.
// Subtle on an abstract orb; meant to read as speech motion, not lips.
const visemes = {
  rest: [1.00, 1.00, 1.00],
  AA:   [1.18, 0.92, 1.00],   // wide horizontal stretch
  EE:   [0.92, 1.18, 1.00],   // tall vertical stretch
  OH:   [0.95, 0.95, 1.15],   // forward bulge
  OO:   [0.88, 0.88, 1.08],   // puckered (narrow + slight forward)
  MM:   [0.96, 0.96, 0.96],   // compressed (closed mouth)
  FV:   [1.05, 0.96, 1.08],   // upper-asymmetric forward bias
};
const visemeOrder = ['rest', 'AA', 'EE', 'OH', 'OO', 'MM', 'FV'];

function morphDelta(scale) {
  const d = new Float32Array(corePos.length);
  for (let i = 0; i < core.verts.length; i++) {
    const [x, y, z] = core.verts[i];
    d[i*3+0] = (scale[0] - 1) * x;
    d[i*3+1] = (scale[1] - 1) * y;
    d[i*3+2] = (scale[2] - 1) * z;
  }
  return d;
}

// ---------- shell: unindexed icosphere d=1, per-segment scatter ----------
const shellSrc = icosphere(1);
const shellVertCount = shellSrc.faces.length * 3;
const shellPos = new Float32Array(shellVertCount * 3);
const shellNrm = new Float32Array(shellVertCount * 3);
const shellOrigin = new Float32Array(shellVertCount * 3);
const shellScatter = new Float32Array(shellVertCount * 3);

// Deterministic PRNG so the asset is reproducible.
let seed = 0xC0FFEE;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0xFFFFFFFF;
};
for (let f = 0; f < shellSrc.faces.length; f++) {
  const [ia, ib, ic] = shellSrc.faces[f];
  const va = shellSrc.verts[ia], vb = shellSrc.verts[ib], vc = shellSrc.verts[ic];
  // Face center used as the segment origin reference (shared by all 3 verts).
  const cx = (va[0]+vb[0]+vc[0])/3, cy = (va[1]+vb[1]+vc[1])/3, cz = (va[2]+vb[2]+vc[2])/3;
  const cn = normalize([cx, cy, cz]);
  // Scatter dir: outward along face normal + a randomized tangential kick.
  const jx = (rand()*2-1), jy = (rand()*2-1), jz = (rand()*2-1);
  const tan = normalize([
    jx - cn[0]*(jx*cn[0]+jy*cn[1]+jz*cn[2]),
    jy - cn[1]*(jx*cn[0]+jy*cn[1]+jz*cn[2]),
    jz - cn[2]*(jx*cn[0]+jy*cn[1]+jz*cn[2]),
  ]);
  const mag = 1.4 + rand() * 1.2;
  const scatter = [
    cn[0] * mag * 0.85 + tan[0] * mag * 0.5,
    cn[1] * mag * 0.85 + tan[1] * mag * 0.5,
    cn[2] * mag * 0.85 + tan[2] * mag * 0.5,
  ];
  const verts = [va, vb, vc];
  for (let k = 0; k < 3; k++) {
    const i = f*3 + k;
    const v = verts[k];
    shellPos[i*3+0] = v[0]; shellPos[i*3+1] = v[1]; shellPos[i*3+2] = v[2];
    shellNrm[i*3+0] = cn[0]; shellNrm[i*3+1] = cn[1]; shellNrm[i*3+2] = cn[2];
    shellOrigin[i*3+0] = v[0]; shellOrigin[i*3+1] = v[1]; shellOrigin[i*3+2] = v[2];
    shellScatter[i*3+0] = scatter[0]; shellScatter[i*3+1] = scatter[1]; shellScatter[i*3+2] = scatter[2];
  }
}

// ---------- assemble glTF document ----------
const doc = new Document();
const buffer = doc.createBuffer();

const acc = (arr, type, normalized = false) => {
  const a = doc.createAccessor()
    .setType(type)
    .setArray(arr)
    .setBuffer(buffer);
  if (normalized) a.setNormalized(true);
  return a;
};

// Core primitive.
const corePosAcc = acc(corePos, 'VEC3');
const coreNrmAcc = acc(coreNrm, 'VEC3');
const coreIdxAcc = acc(coreIdx, 'SCALAR');
const corePrim = doc.createPrimitive()
  .setAttribute('POSITION', corePosAcc)
  .setAttribute('NORMAL', coreNrmAcc)
  .setIndices(coreIdxAcc);
for (const name of visemeOrder) {
  const target = doc.createPrimitiveTarget(name)
    .setAttribute('POSITION', acc(morphDelta(visemes[name]), 'VEC3'));
  corePrim.addTarget(target);
}
const coreMesh = doc.createMesh('core').addPrimitive(corePrim);
coreMesh.setExtras({ targetNames: visemeOrder });

// Shell primitive (unindexed, custom attributes for scatter).
const shellPrim = doc.createPrimitive()
  .setAttribute('POSITION', acc(shellPos, 'VEC3'))
  .setAttribute('NORMAL', acc(shellNrm, 'VEC3'))
  .setAttribute('_ORIGIN', acc(shellOrigin, 'VEC3'))
  .setAttribute('_SCATTER', acc(shellScatter, 'VEC3'));
const shellMesh = doc.createMesh('shell').addPrimitive(shellPrim);

const coreNode = doc.createNode('core').setMesh(coreMesh);
const shellNode = doc.createNode('shell').setMesh(shellMesh);
const root = doc.createNode('orb').addChild(coreNode).addChild(shellNode);
const scene = doc.createScene('orb').addChild(root);
doc.getRoot().setDefaultScene(scene);

mkdirSync('public', { recursive: true });
await new NodeIO().write('public/orb.glb', doc);

console.log('wrote public/orb.glb');
console.log(`  core: ${core.verts.length} verts, ${core.faces.length} tris, ${visemeOrder.length} morph targets`);
console.log(`  shell: ${shellVertCount} verts, ${shellSrc.faces.length} segments`);
