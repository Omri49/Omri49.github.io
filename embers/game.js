// Embers — tiny multiplayer settlement survival POC.
// Networking: peer-to-peer WebRTC via Trystero (public Nostr relays for signaling only),
// so it runs from any static host such as GitHub Pages. One peer (lowest id) is the
// "host": it simulates zombies, day/night and settlement stats. Each player owns their
// own position/HP/inventory.
//
// Camera: over-the-shoulder third person in the world; crafting stations zoom into a
// first-person view where the craft happens in 3D (pottery wheel, carving stump).
// The settlement is a safe zone: the dead never get past the walls. The walls only
// grow when hunters bring back scrap.
import * as THREE from 'three';
import { joinRoom, selfId } from 'trystero';

const V3 = THREE.Vector3;
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const now = () => performance.now() / 1000;

// ---------- constants ----------
const BASE_R = 16;
const wallR = (s) => Math.min(40, BASE_R + (s.level - 1) * 4);
const expandNeed = (lvl) => ({ wood: 8 + lvl * 4, scrap: 2 + lvl * 2 });
const CYCLE = 150;            // seconds per full day
const NIGHT_START = 0.66, NIGHT_END = 0.97;
const isNight = (t) => t > NIGHT_START && t < NIGHT_END;
const COLORS = ['#e8743b', '#3b9ee8', '#e8d23b', '#b03be8', '#3be87a', '#e83b6c', '#3be8d9', '#ffffff'];
const CARRY = 12;

// ---------- seeded rng for a shared world layout ----------
function mulberry32(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const rnd = mulberry32(1337);

// ---------- renderer / scene ----------
const canvas = $('game');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x9fc7e8, 30, 95);
const camera = new THREE.PerspectiveCamera(60, 1, 0.05, 300);
const hemi = new THREE.HemisphereLight(0xcfe3ff, 0x4a3b2a, 0.9);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xffeedd, 1.6);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -35, right: 35, top: 35, bottom: -35, near: 1, far: 150 });
scene.add(sun, sun.target);
function resize() { renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); }
addEventListener('resize', resize); resize();

const mat = (color, extra = {}) => new THREE.MeshStandardMaterial({ color, flatShading: true, ...extra });
const box = (w, h, d, m) => { const o = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m); o.castShadow = o.receiveShadow = true; return o; };

const ground = new THREE.Mesh(new THREE.PlaneGeometry(260, 260), mat(0x5b7a3a));
ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true; scene.add(ground);
const dirt = new THREE.Mesh(new THREE.CircleGeometry(1, 64), mat(0x7a6244));
dirt.rotation.x = -Math.PI / 2; dirt.position.y = 0.01; dirt.receiveShadow = true; scene.add(dirt);

// ---------- world resources (same on every client thanks to the seed) ----------
const resources = [];
function placeRing(minR, maxR, angA = 0, angB = Math.PI * 2) {
  for (;;) {
    const a = lerp(angA, angB, rnd()), r = lerp(minR, maxR, rnd());
    const x = Math.cos(a) * r, z = Math.sin(a) * r;
    if (resources.every((o) => (o.x - x) ** 2 + (o.z - z) ** 2 > 6)) return [x, z];
  }
}
function makeTree() {
  const g = new THREE.Group();
  const trunk = box(0.5, 2, 0.5, mat(0x5a3d22)); trunk.position.y = 1; g.add(trunk);
  const crown = new THREE.Mesh(new THREE.ConeGeometry(1.6, 3.2, 6), mat(0x2f5d2a)); crown.position.y = 3.2; crown.castShadow = true; g.add(crown);
  g.userData.crown = crown; return g;
}
function makeBush() {
  const g = new THREE.Group();
  const b = new THREE.Mesh(new THREE.IcosahedronGeometry(0.9, 0), mat(0x3f7a33)); b.position.y = 0.7; b.castShadow = true; g.add(b);
  const berries = new THREE.Group();
  for (let i = 0; i < 7; i++) { const s = new THREE.Mesh(new THREE.SphereGeometry(0.13, 6, 4), mat(0xd0253a)); const a = i * 0.9; s.position.set(Math.cos(a) * 0.75, 0.6 + (i % 3) * 0.25, Math.sin(a) * 0.75); berries.add(s); }
  g.add(berries); g.userData.crown = berries; return g;
}
function makeClay() {
  const g = new THREE.Group();
  const pit = new THREE.Mesh(new THREE.CylinderGeometry(1.3, 1.5, 0.2, 8), mat(0xa0522d)); pit.position.y = 0.05; pit.receiveShadow = true; g.add(pit);
  const lump = new THREE.Mesh(new THREE.DodecahedronGeometry(0.45, 0), mat(0xb8653a)); lump.position.y = 0.35; g.add(lump);
  g.userData.crown = lump; return g;
}
function makeFlowers() {
  const g = new THREE.Group();
  const tuft = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.6, 0.08, 8), mat(0x4f8a3a)); tuft.position.y = 0.04; g.add(tuft);
  const heads = new THREE.Group(); const cols = [0xf2d43a, 0xe85a8a, 0xffffff, 0xb07ae8, 0xff8a3a];
  for (let i = 0; i < 7; i++) {
    const a = i * 0.9, r = 0.12 + (i % 3) * 0.12;
    const stem = box(0.03, 0.36, 0.03, mat(0x3d7a2e)); stem.position.set(Math.cos(a) * r, 0.2, Math.sin(a) * r); heads.add(stem);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.08, 6, 4), mat(cols[i % 5])); head.position.set(Math.cos(a) * r, 0.4, Math.sin(a) * r); heads.add(head);
  }
  g.add(heads); g.userData.crown = heads; return g;
}
function makeHerbs() {
  const g = new THREE.Group();
  const tuft = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.55, 0.08, 8), mat(0x4a7a33)); tuft.position.y = 0.04; g.add(tuft);
  const leaves = new THREE.Group();
  for (let i = 0; i < 9; i++) { const l = new THREE.Mesh(new THREE.ConeGeometry(0.07, 0.5, 4), mat(i % 2 ? 0x8fd16a : 0x6fb84e)); const a = i * 0.7; l.position.set(Math.cos(a) * 0.2, 0.3, Math.sin(a) * 0.2); l.rotation.set(Math.sin(a) * 0.4, 0, Math.cos(a) * 0.4); leaves.add(l); }
  g.add(leaves); g.userData.crown = leaves; return g;
}
const RES_DEF = {
  flowers: { make: makeFlowers, hits: 1, gives: 'flowers', amt: 2, regrow: 40, verb: 'Pick flowers' },
  herbs: { make: makeHerbs, hits: 1, gives: 'herbs', amt: 2, regrow: 45, verb: 'Gather herbs' },
  tree: { make: makeTree, hits: 4, gives: 'wood', amt: 2, regrow: 60, verb: 'Chop tree' },
  bush: { make: makeBush, hits: 1, gives: 'berries', amt: 3, regrow: 35, verb: 'Pick berries' },
  clay: { make: makeClay, hits: 3, gives: 'clay', amt: 2, regrow: 45, verb: 'Dig clay' },
};
function addRes(type, x, z) {
  const m = RES_DEF[type].make(); m.position.set(x, 0, z); m.rotation.y = rnd() * 6; scene.add(m);
  resources.push({ type, x, z, mesh: m, hits: 0, readyAt: 0, shake: 0 });
}
for (let i = 0; i < 150; i++) addRes('tree', ...placeRing(23, 100));
for (let i = 0; i < 40; i++) addRes('bush', ...placeRing(19, 55));
for (let i = 0; i < 14; i++) addRes('clay', ...placeRing(24, 45, 2.0, 2.9)); // a clay bank to the north-west
for (let i = 0; i < 30; i++) addRes('flowers', ...placeRing(19, 50)); // meadows
for (let i = 0; i < 24; i++) addRes('herbs', ...placeRing(22, 60));
const pond = new THREE.Mesh(new THREE.CircleGeometry(7, 24), mat(0x3a6d8c, { roughness: 0.2 }));
pond.rotation.x = -Math.PI / 2; pond.position.set(Math.cos(2.45) * 34, 0.03, Math.sin(2.45) * 34); scene.add(pond);

// ---------- settlement stations ----------
const stations = [
  { id: 'store', x: 0, z: -9, label: 'Storehouse' },
  { id: 'pottery', x: 8, z: -4, label: 'Pottery wheel' },
  { id: 'carve', x: -8, z: -4, label: 'Carving stump' },
  { id: 'bench', x: -7, z: 6, label: 'Carpenter bench' },
  { id: 'forge', x: 7, z: 6, label: 'Forge' },
  { id: 'build', x: 0, z: 11, label: "Builders' yard" },
];
const stationById = Object.fromEntries(stations.map((s) => [s.id, s]));
for (const s of stations) {
  const g = new THREE.Group(); g.position.set(s.x, 0, s.z);
  if (s.id === 'store') { const b = box(4, 2.6, 3, mat(0x8a6a42)); b.position.y = 1.3; g.add(b); const r = new THREE.Mesh(new THREE.ConeGeometry(3.1, 1.6, 4), mat(0x4a3322)); r.rotation.y = Math.PI / 4; r.position.y = 3.4; g.add(r); }
  else if (s.id === 'pottery') { const t = box(1.4, 0.8, 1.4, mat(0x6b4b2e)); t.position.y = 0.4; g.add(t); const w = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 0.1, 24), mat(0x7a5a3e)); w.position.y = 0.85; g.add(w); s.spin = w; const lump = new THREE.Mesh(new THREE.SphereGeometry(0.22, 10, 8), mat(0xb8653a)); lump.position.y = 1.0; lump.scale.y = 0.7; g.add(lump); s.lump = lump; }
  else if (s.id === 'carve') { const st = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.6, 0.8, 12), mat(0x6b4d2c)); st.position.y = 0.4; st.castShadow = true; g.add(st); const top = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 0.02, 12), mat(0xc9a66b)); top.position.y = 0.81; g.add(top); const blk = box(0.4, 0.6, 0.4, mat(0xb08850)); blk.position.y = 1.1; g.add(blk); s.lump = blk; }
  else if (s.id === 'bench') { const t = box(2.4, 0.9, 1.1, mat(0x9b7b4f)); t.position.y = 0.45; g.add(t); const saw = box(0.8, 0.05, 0.3, mat(0xaaaaaa)); saw.position.set(0.5, 0.95, 0); g.add(saw); }
  else if (s.id === 'forge') { const f = box(1.6, 1.2, 1.6, mat(0x555560)); f.position.y = 0.6; g.add(f); const fire = new THREE.Mesh(new THREE.SphereGeometry(0.4, 6, 4), mat(0xff6a00, { emissive: 0xff4400, emissiveIntensity: 1.5 })); fire.position.y = 1.3; g.add(fire); const pl = new THREE.PointLight(0xff6a2a, 6, 8); pl.position.y = 2; g.add(pl); }
  else { for (let i = 0; i < 5; i++) { const l = box(0.25, 0.25, 2.6, mat(0x6b5233)); l.position.set(-0.6 + (i % 3) * 0.3, 0.15 + Math.floor(i / 3) * 0.27, 0); g.add(l); } const st = box(0.2, 2.2, 0.2, mat(0x6b5233)); st.position.set(1.1, 1.1, 0); g.add(st); }
  scene.add(g);
}
// campfire
const campfire = new THREE.Group();
const flame = new THREE.Mesh(new THREE.ConeGeometry(0.5, 1.2, 6), mat(0xff8c1a, { emissive: 0xff5500, emissiveIntensity: 2 })); flame.position.y = 0.7; campfire.add(flame);
for (let i = 0; i < 6; i++) { const s = box(0.4, 0.3, 0.4, mat(0x666666)); s.position.set(Math.cos(i) * 0.9, 0.15, Math.sin(i) * 0.9); campfire.add(s); }
const fireLight = new THREE.PointLight(0xff8a3a, 10, 22); fireLight.position.y = 2; campfire.add(fireLight);
scene.add(campfire);
const EMB = 40, FLY = 60;
const embPos = new Float32Array(EMB * 3), flyPos = new Float32Array(FLY * 3), flyBase = [];
const embers = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(embPos, 3)),
  new THREE.PointsMaterial({ color: 0xffa040, size: 0.09, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
const flies = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(flyPos, 3)),
  new THREE.PointsMaterial({ color: 0xd8ff7a, size: 0.12, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
for (let i = 0; i < EMB; i++) embPos[i * 3 + 1] = Math.random() * 4;
for (let i = 0; i < FLY; i++) { const a = Math.random() * 6.28, r = 3 + Math.random() * 11; flyBase.push([Math.cos(a) * r, 0.6 + Math.random() * 2, Math.sin(a) * r, Math.random() * 6.28]); }
scene.add(embers, flies);
function tickParticles(dt, t, night) {
  for (let i = 0; i < EMB; i++) {
    let y = embPos[i * 3 + 1] + dt * (0.8 + (i % 5) * 0.25);
    if (y > 4.5) { y = 0.5; embPos[i * 3] = (Math.random() - 0.5) * 0.6; embPos[i * 3 + 2] = (Math.random() - 0.5) * 0.6; }
    embPos[i * 3] += Math.sin(t * 2 + i) * dt * 0.25; embPos[i * 3 + 1] = y;
  }
  embers.geometry.attributes.position.needsUpdate = true;
  flies.material.opacity += ((night ? 0.9 : 0) - flies.material.opacity) * Math.min(1, dt);
  if (flies.material.opacity > 0.01) {
    flyBase.forEach(([x, y, z, p], i) => { flyPos[i * 3] = x + Math.sin(t * 0.4 + p) * 1.2; flyPos[i * 3 + 1] = y + Math.sin(t * 0.9 + p * 2) * 0.4; flyPos[i * 3 + 2] = z + Math.cos(t * 0.5 + p) * 1.2; });
    flies.geometry.attributes.position.needsUpdate = true;
    flies.material.size = 0.1 + Math.sin(t * 3) * 0.03;
  }
}

// walls (rebuilt when the settlement expands)
const wallGroup = new THREE.Group(); scene.add(wallGroup);
const postMat = mat(0x6b4d2c);
let builtR = 0;
function rebuildWall(R) {
  if (R === builtR) return; builtR = R; wallGroup.clear();
  const n = Math.round((Math.PI * 2 * R) / 1.5);
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2; const h = 2.4 + ((i * 7) % 5) * 0.12;
    const p = box(0.55, h, 0.55, postMat); p.position.set(Math.cos(a) * R, h / 2, Math.sin(a) * R); wallGroup.add(p);
    const tip = new THREE.Mesh(new THREE.ConeGeometry(0.32, 0.5, 4), postMat); tip.position.set(Math.cos(a) * R, h + 0.25, Math.sin(a) * R); wallGroup.add(tip);
  }
  dirt.scale.set(R, R, 1);
}

// ---------- crafted things that live in the settlement ----------
const POT_N = 16, POT_H = 0.6;
function potGeo(prof) {
  const pts = [new THREE.Vector2(0, 0)];
  prof.forEach((r, i) => pts.push(new THREE.Vector2(Math.max(0.03, r), (i / (POT_N - 1)) * POT_H)));
  return new THREE.LatheGeometry(pts, 28);
}
const POT_SHAPES = {
  vase: (t) => (t < 0.75 ? 0.12 + 0.24 * Math.sin(Math.PI * (t / 0.75)) : 0.12 + (t - 0.75) * 0.55),
  jar: (t) => 0.27 + 0.13 * Math.sin(Math.PI * t) - 0.06 * t,
  jug: (t) => 0.2 + 0.17 * Math.sin(Math.PI * t * 0.9),
  cup: (t) => 0.16 + 0.1 * t,
};
const VS = 0.07; // carving voxel size
const CARVE = {
  arrows: {
    label: 'Arrows', icon: '🏹', cost: { wood: 2 }, dims: [3, 14, 3],
    target: (u, y, w) => (y <= 2 ? u === 0 || w === 0 : y <= 9 ? u === 0 && w === 0 : y <= 11 ? u === 0 || w === 0 : u === 0 && w === 0),
    blurb: 'Whittle a shaft, a pointed head and fletching. Hunters shoot them with right click.',
  },
  owl: {
    label: 'Owl statue', icon: '🦉', cost: { wood: 4 }, dims: [9, 13, 9],
    target: (u, y, w) => {
      if (w <= -2 && Math.abs(Math.abs(u) - 1.4) <= 0.6 && Math.abs(y - 9.5) <= 0.6) return false; // eyes
      if (y === 0 && u * u + w * w <= 12) return true;
      if ((u / 3.8) ** 2 + ((y - 4) / 4.3) ** 2 + (w / 3.4) ** 2 <= 1) return true;
      if (u * u + (y - 9.2) ** 2 + w * w <= 3.1 ** 2) return true;
      return y === 12 && Math.abs(w) <= 1 && (Math.abs(u) === 2 || Math.abs(u) === 3);
    },
    blurb: 'A watchful owl for the square. Raises morale.',
  },
  mushroom: {
    label: 'Mushroom statue', icon: '🍄', cost: { wood: 3 }, dims: [9, 11, 9],
    target: (u, y, w) => (y <= 6 && u * u + w * w <= 2.6) || (y >= 6 && u * u + (y - 6) ** 2 * 2 + w * w <= 4.4 ** 2),
    blurb: 'A big friendly mushroom. Raises morale.',
  },
};
const vidx = (dims, ix, iy, iz) => (iz * dims[1] + iy) * dims[0] + ix;
function voxelPos(dims, ix, iy, iz, out) { return out.set((ix - (dims[0] - 1) / 2) * VS, iy * VS + VS / 2, (iz - (dims[2] - 1) / 2) * VS); }
const voxGeo = new THREE.BoxGeometry(VS * 0.98, VS * 0.98, VS * 0.98);

let crafts = { pots: [], statues: [], tables: [] }; let craftsVer = 0; let potCounter = 0;
const CAPS = { pots: 18, statues: 10, tables: 8 };
function statueMesh(st) {
  const def = CARVE[st.kind]; const d = def.dims;
  const count = [...st.bits].filter((c) => c === '1').length;
  const im = new THREE.InstancedMesh(voxGeo, mat(0xb08850), Math.max(1, count)); im.castShadow = true;
  const m4 = new THREE.Matrix4(), p = new V3(); let k = 0;
  for (let iz = 0; iz < d[2]; iz++) for (let iy = 0; iy < d[1]; iy++) for (let ix = 0; ix < d[0]; ix++) {
    if (st.bits[vidx(d, ix, iy, iz)] !== '1') continue;
    m4.makeTranslation(voxelPos(d, ix, iy, iz, p)); im.setMatrixAt(k++, m4);
  }
  im.count = k;
  const g = new THREE.Group(); const ped = box(1.3, 0.4, 1.3, mat(0x777770)); ped.position.y = 0.2; g.add(ped);
  im.scale.setScalar(2.6); im.position.y = 0.4; g.add(im);
  return g;
}

const deco = new THREE.Group(); scene.add(deco);
let decoKey = '', potSpots = [], hoverables = [];
// fixed slots so the camp grows in a planned way, mirrored left/right as it fills
const mirror = (i, n) => (i % 2 ? n - 1 - Math.floor(i / 2) : Math.floor(i / 2));
function ringSlot(i, n, r, gap) { const a = Math.PI / 2 + gap + mirror(i, n) * (Math.PI * 2 - 2 * gap) / (n - 1); return [Math.cos(a) * r, Math.sin(a) * r]; }
const avenueSlot = (i) => [i % 2 ? 1.7 : -1.7, 3 + Math.floor(i / 2) * 0.95]; // flower pots line the path to the gate
const pctStr = (q) => (q != null ? ` · ${Math.round(q * 100)}%` : '');
function plantMesh(pl, topR) {
  const g = new THREE.Group(); g.position.y = POT_H - 0.02;
  if (pl.kind === 'flowers') {
    const cols = [0xf2d43a, 0xe85a8a, 0xffffff, 0xb07ae8, 0xff8a3a]; const c0 = pl.color % cols.length;
    for (let i = 0; i < 6; i++) {
      const a = i * 1.05, r = topR * 0.45 * ((i % 2) + 0.4);
      const stem = box(0.025, 0.4, 0.025, mat(0x3d7a2e)); stem.position.set(Math.cos(a) * r, 0.2, Math.sin(a) * r); g.add(stem);
      const head = new THREE.Mesh(new THREE.SphereGeometry(0.075, 6, 4), mat(cols[(c0 + (i % 3 === 0 ? 1 : 0)) % cols.length])); head.position.set(Math.cos(a) * r, 0.42, Math.sin(a) * r); g.add(head);
    }
  } else {
    for (let i = 0; i < 9; i++) { const l = new THREE.Mesh(new THREE.ConeGeometry(0.05, 0.38, 4), mat(i % 2 ? 0x8fd16a : 0x6fb84e)); const a = i * 0.7; l.position.set(Math.cos(a) * topR * 0.4, 0.17, Math.sin(a) * topR * 0.4); l.rotation.set(Math.sin(a) * 0.35, 0, Math.cos(a) * 0.35); g.add(l); }
  }
  g.userData.t0 = pl.t0; return g;
}
const growing = [];
function rebuildDeco(S) {
  const R = wallR(S); rebuildWall(R);
  const key = [S.level, craftsVer].join(',');
  if (key === decoKey) return; decoKey = key;
  deco.clear(); potSpots = []; hoverables = []; growing.length = 0;
  const huts = Math.min(1 + S.level * 2, 16);
  for (let i = 0; i < huts; i++) {
    const [x, z] = ringSlot(i, 16, R - 3.2, 0.45);
    const h = new THREE.Group(); h.position.set(x, 0, z);
    const b = box(2.2, 1.6, 2.2, mat(0x8d6e4a)); b.position.y = 0.8; h.add(b);
    const roof = new THREE.Mesh(new THREE.ConeGeometry(1.9, 1.3, 4), mat(0x5b3d2a)); roof.position.y = 2.2; roof.rotation.y = Math.PI / 4; h.add(roof);
    h.lookAt(0, 0, 0); deco.add(h);
  }
  crafts.pots.forEach((pt, i) => {
    const [x, z] = avenueSlot(i);
    const g = new THREE.Group(); g.position.set(x, 0, z); g.scale.setScalar(1.35);
    const p = new THREE.Mesh(potGeo(pt.p), mat([0xb0704a, 0xc98a5a, 0x9c5a3a][i % 3], { side: THREE.DoubleSide })); p.castShadow = true; g.add(p);
    if (pt.plant) { const pm = plantMesh(pt.plant, pt.p[POT_N - 1]); g.add(pm); if (pm.userData.t0) growing.push(pm); }
    const name = (pt.shape || 'pot').replace(/^./, (c) => c.toUpperCase());
    g.userData.tip = () => `🏺 ${name} · made by ${pt.by}${pctStr(pt.q)}\n` + (pt.plant ? (pt.plant.kind === 'flowers' ? `🌼 Flowers planted by ${pt.plant.by}` : `🌿 Herbs planted by ${pt.plant.by}`) : 'Empty — plant 🌼 or 🌿 from the wild');
    deco.add(g); hoverables.push(g); potSpots.push({ x, z, pot: pt });
  });
  crafts.tables.forEach((tb, i) => {
    const [x, z] = ringSlot(i, 8, 3.6, 0.6); const t = new THREE.Group(); t.position.set(x, 0, z);
    const top = box(1.4, 0.12, 0.8, mat(0xa47c4c)); top.position.y = 0.75; t.add(top);
    for (const [lx, lz] of [[-0.6, -0.3], [0.6, -0.3], [-0.6, 0.3], [0.6, 0.3]]) { const l = box(0.1, 0.7, 0.1, mat(0x6b4d2c)); l.position.set(lx, 0.35, lz); t.add(l); }
    t.lookAt(0, 0, 0); t.userData.tip = () => `🪑 Table · built by ${tb.by}${pctStr(tb.q)}`; deco.add(t); hoverables.push(t);
  });
  crafts.statues.forEach((st, i) => {
    const g = statueMesh(st); const [x, z] = ringSlot(i, 10, 6.2, 0.55);
    g.position.set(x, 0, z); g.lookAt(0, 0, 0);
    g.userData.tip = () => `${CARVE[st.kind].icon} ${CARVE[st.kind].label} · carved by ${st.by}${pctStr(st.q)}`;
    deco.add(g); hoverables.push(g);
  });
}
// hover anything someone made to see who made it
let hoverT = 0;
function tickHover(dt) {
  hoverT -= dt; if (hoverT > 0) return; hoverT = 0.08;
  const tip = $('tip');
  if (!started || me.busy || drag) { tip.style.display = 'none'; return; }
  ray.setFromCamera(locked() ? new THREE.Vector2(0, 0) : mouseNDC, camera); ray.far = 30;
  const hit = ray.intersectObjects(hoverables, true)[0];
  let o = hit?.object; while (o && !o.userData.tip) o = o.parent;
  if (!o) { tip.style.display = 'none'; return; }
  tip.textContent = o.userData.tip(); tip.style.display = 'block';
  const sx = locked() ? innerWidth / 2 : (mouseNDC.x + 1) / 2 * innerWidth, sy = locked() ? innerHeight / 2 : (1 - mouseNDC.y) / 2 * innerHeight;
  tip.style.left = sx + 16 + 'px'; tip.style.top = sy + 12 + 'px';
}

// ---------- characters ----------
function labelSprite(text, color) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 64; const x = c.getContext('2d');
  x.font = 'bold 30px system-ui'; x.textAlign = 'center'; x.fillStyle = 'rgba(0,0,0,.5)'; x.fillRect(8, 8, 240, 48);
  x.fillStyle = color; x.fillText(text, 128, 43);
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false }));
  s.scale.set(2.4, 0.6, 1); s.position.y = 2.5; return s;
}
function makeChar(color, zombie = false) {
  const g = new THREE.Group();
  const body = box(0.75, 0.9, 0.42, mat(zombie ? 0x4d5a3c : color)); body.position.y = 1.05; g.add(body);
  const head = box(0.45, 0.45, 0.45, mat(zombie ? 0x7ea36a : 0xe0b48c)); head.position.y = 1.75; g.add(head);
  const legs = [];
  for (const sx of [-0.2, 0.2]) { const l = box(0.25, 0.6, 0.3, mat(zombie ? 0x3a3a30 : 0x34404d)); l.geometry.translate(0, -0.3, 0); l.position.set(sx, 0.6, 0); g.add(l); legs.push(l); }
  const arms = [];
  for (const sx of [-0.5, 0.5]) { const a = box(0.2, 0.7, 0.2, mat(zombie ? 0x7ea36a : 0xe0b48c)); a.geometry.translate(0, -0.3, 0); a.position.set(sx, 1.45, 0); if (zombie) a.rotation.x = -1.4; g.add(a); arms.push(a); }
  let spear = null;
  if (!zombie) { spear = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 2.2, 5), mat(0x8a6a42)); spear.rotation.x = Math.PI / 2; spear.position.set(0.45, 1.15, 0.5); const tip = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.35, 4), mat(0xcccccc)); tip.position.y = 1.2; spear.add(tip); g.add(spear); }
  g.userData = { legs, arms, spear, walk: 0, body };
  scene.add(g); return g;
}
function animChar(g, moving, dt, swing = 9) {
  const u = g.userData; u.walk += moving ? dt * 10 : 0;
  const s = moving ? Math.sin(u.walk) * 0.6 : 0;
  u.legs[0].rotation.x = s; u.legs[1].rotation.x = -s;
  if (u.spear) { const k = Math.sin(clamp(swing, 0, 1) * Math.PI); u.spear.position.z = 0.5 + k * 0.9; u.arms[1].rotation.x = -0.6 - k * 0.8; u.arms[0].rotation.x = -s * 0.6; }
  else { u.arms[0].rotation.x = -1.4 + Math.sin(u.walk * 0.5) * 0.2; u.arms[1].rotation.x = -1.4 - Math.sin(u.walk * 0.5) * 0.2; }
}

// ---------- sound (synthesized, no audio files) ----------
let actx = null, muted = false;
function ac() { if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === 'suspended') actx.resume(); return actx; }
function tone(type, f0, f1, dur, vol, delay = 0) {
  const a = ac(), t = a.currentTime + delay, o = a.createOscillator(), g = a.createGain();
  o.type = type; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  o.connect(g).connect(a.destination); o.start(t); o.stop(t + dur + 0.02);
}
let noiseBuf = null;
function noise(dur, ftype, freq, vol) {
  const a = ac(), t = a.currentTime;
  if (!noiseBuf) { noiseBuf = a.createBuffer(1, a.sampleRate, a.sampleRate); const d = noiseBuf.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; }
  const src = a.createBufferSource(), f = a.createBiquadFilter(), g = a.createGain();
  src.buffer = noiseBuf; f.type = ftype; f.frequency.value = freq;
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  src.connect(f).connect(g).connect(a.destination); src.start(t, Math.random() * 0.5); src.stop(t + dur + 0.02);
}
function sfx(k, v = 1) {
  if (muted) return;
  try {
    if (k === 'chop') { noise(0.12, 'lowpass', 700, 0.5 * v); tone('sine', 140, 60, 0.15, 0.4 * v); }
    else if (k === 'pick') { tone('sine', 650, 950, 0.09, 0.2 * v); }
    else if (k === 'dig') { noise(0.18, 'lowpass', 320, 0.6 * v); }
    else if (k === 'carve') { noise(0.05, 'highpass', 2600, 0.12 * v); }
    else if (k === 'hammer') { tone('square', 900, 500, 0.06, 0.12 * v); noise(0.08, 'bandpass', 1800, 0.3 * v); }
    else if (k === 'swing') { noise(0.14, 'bandpass', 900, 0.18 * v); }
    else if (k === 'hit') { tone('square', 180, 70, 0.12, 0.15 * v); noise(0.07, 'lowpass', 900, 0.3 * v); }
    else if (k === 'kill') { tone('sawtooth', 220, 60, 0.45, 0.12 * v); }
    else if (k === 'shoot') { noise(0.08, 'highpass', 3000, 0.15 * v); tone('triangle', 500, 180, 0.2, 0.12 * v); }
    else if (k === 'hurt') { tone('sawtooth', 160, 90, 0.18, 0.15 * v); }
    else if (k === 'groan') { tone('sawtooth', 95 + Math.random() * 25, 60, 0.9, 0.05 * v); }
    else if (k === 'craft') { tone('sine', 660, 660, 0.5, 0.15 * v); tone('sine', 990, 990, 0.6, 0.12 * v, 0.12); tone('sine', 1320, 1320, 0.7, 0.08 * v, 0.24); }
    else if (k === 'store') { tone('triangle', 440, 520, 0.12, 0.12 * v); tone('triangle', 660, 700, 0.15, 0.1 * v, 0.08); }
  } catch {}
}

function sitPose(g, sit) { if (sit) { g.userData.legs.forEach((l) => (l.rotation.x = -1.5)); } }
// ---------- local player ----------
const emptyInv = () => ({ wood: 0, berries: 0, clay: 0, scrap: 0, flowers: 0, herbs: 0 });
const me = { name: '', color: COLORS[0], x: 0, z: 2, r: 0, yaw: Math.PI, pitch: 0.35, hp: 100, inv: emptyInv(), sit: false, swing: 9, swingCd: 0, hurtCd: 0, lastHurt: -99, dead: 0, busy: null, mesh: null };

// ---------- shared settlement state (authoritative on host) ----------
const freshState = () => ({ herbs: 0, flowers: 0, day: 1, time: 0.2, food: 30, foodCap: 60, morale: 10, arms: 0, arrows: 0, tables: 0, pots: 0, statues: 0, forged: 0, kills: 0, level: 1, exWood: 0, exScrap: 0 });
let S = freshState();
const zombies = new Map();      // id -> {id,x,z,hp,max,tx,tz,mesh,wander,hitFlash}
let zid = 0;

// ---------- networking ----------
let room = null, hostId = selfId;
const peers = new Map();       // id -> {name,color,x,z,r,hp,swing,mesh,tx,tz}
let sendP, sendW, sendAct, sendFeed, sendEv, sendChat;
const amHost = () => hostId === selfId;
// the host is whoever has been here longest, so newcomers never reset the settlement
let joinedAt = 0;
function electHost() {
  const c = [[joinedAt, selfId], ...[...peers].map(([id, p]) => [p.j ?? Infinity, id])];
  c.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1)); hostId = c[0][1];
}

function startNet(roomName) {
  try { room = joinRoom({ appId: 'embers-settlement-poc-v1' }, roomName); }
  catch (e) { console.warn('P2P unavailable, playing solo', e); return; }
  let getP, getW, getAct, getFeed, getEv;
  [sendP, getP] = room.makeAction('p');
  [sendW, getW] = room.makeAction('w');
  [sendAct, getAct] = room.makeAction('act');
  [sendFeed, getFeed] = room.makeAction('feed');
  [sendEv, getEv] = room.makeAction('ev');
  let getChat; [sendChat, getChat] = room.makeAction('chat');
  getChat((t, id) => { const p = peers.get(id); t = String(t).slice(0, 80); if (p?.mesh) showBubble(p.mesh, t); pushFeed(`💬 ${p?.name || '?'}: ${t}`); });
  room.onPeerJoin((id) => {
    if (!peers.has(id)) peers.set(id, { name: '…', color: '#fff', x: 0, z: 0, tx: 0, tz: 0, r: 0, hp: 100, swing: 9 });
    electHost();
  });
  room.onPeerLeave((id) => { const p = peers.get(id); if (p) { if (p.mesh) scene.remove(p.mesh); if (p.mesh) pushFeed(`👋 ${p.name} left.`); } peers.delete(id); electHost(); });
  getP((d, id) => {
    let p = peers.get(id);
    if (!p) { p = { x: d.x, z: d.z }; peers.set(id, p); electHost(); }
    if (!p.mesh || p.color !== d.c || p.name !== d.n) {
      if (p.mesh) scene.remove(p.mesh); else pushFeed(`🧍 ${d.n} arrived.`);
      p.mesh = makeChar(d.c); p.mesh.add(labelSprite(d.n, d.c)); p.x = d.x; p.z = d.z;
    }
    const newJ = p.j !== d.j;
    Object.assign(p, { name: d.n, color: d.c, tx: d.x, tz: d.z, r: d.r, hp: d.hp, swing: d.s ? 0 : p.swing, dead: d.dead, busy: d.b, j: d.j, sit: d.st });
    if (newJ) { const was = amHost(); electHost(); if (was && amHost()) { broadcastWorld(); sendEv({ k: 'allcrafts', crafts }, id); } }
  });
  getW((d, id) => {
    if (id !== hostId) return;
    S = d.S;
    const seen = new Set();
    for (const [i, x, z, hp, max] of d.z) {
      seen.add(i); let zz = zombies.get(i);
      if (!zz) { zz = { id: i, x, z, hp, max, mesh: makeChar(0, true), hitFlash: 0 }; zombies.set(i, zz); }
      if (hp < zz.hp) zz.hitFlash = 0.2;
      Object.assign(zz, { tx: x, tz: z, hp, max });
    }
    for (const [i, zz] of zombies) if (!seen.has(i)) { scene.remove(zz.mesh); zombies.delete(i); }
  });
  getAct((d, id) => { if (amHost()) hostAct(d, id); });
  getFeed((d) => pushFeed(d));
  getEv((d) => handleEv(d));
}

function toHost(msg) { if (amHost() || !sendAct) hostAct(msg, selfId); else sendAct(msg, hostId); }
function feedAll(msg) { pushFeed(msg); sendFeed?.(msg); }
function evAll(ev) { handleEv(ev); sendEv?.(ev); }
function handleEv(ev) {
  if (ev.k === 'kill' && ev.by === selfId) {
    sfx('kill');
    const got = 1 + (Math.random() < 0.35 ? 1 : 0) + (isNight(S.time) ? 1 : 0);
    me.inv.scrap = Math.min(CARRY, me.inv.scrap + got);
    toast(`+${got} scrap`);
  } else if (ev.k === 'craft') {
    const list = (crafts[ev.list] ||= []); list.push(ev.item); if (list.length > CAPS[ev.list]) list.shift(); craftsVer++;
  } else if (ev.k === 'plant') {
    const pot = crafts.pots.find((x) => x.id === ev.id); if (pot) { pot.plant = { ...ev.plant, t0: now() }; craftsVer++; }
  } else if (ev.k === 'allcrafts') { crafts = { pots: [], statues: [], tables: [], ...ev.crafts }; craftsVer++; }
}

// ---------- host simulation ----------
function nameOf(id) { return id === selfId ? me.name : peers.get(id)?.name || 'Someone'; }
function hostAct(d, from) {
  const who = nameOf(from); const q = clamp(d.q ?? 1, 0, 1); const pct = Math.round(q * 100);
  if (d.k === 'hit') {
    const z = zombies.get(d.id); if (!z) return;
    z.hp -= d.dmg; z.x += d.kx * 1.2; z.z += d.kz * 1.2;
    if (z.hp <= 0) { scene.remove(z.mesh); zombies.delete(d.id); S.kills++; evAll({ k: 'kill', by: from, id: d.id }); if (S.kills % 10 === 0) feedAll(`💀 ${S.kills} of the dead put down`); }
  } else if (d.k === 'shot') {
    S.arrows = Math.max(0, S.arrows - 1);
  } else if (d.k === 'deposit') {
    const before = S.food; S.food = Math.min(S.foodCap, S.food + d.n * 3);
    feedAll(`🫐 ${who} stored berries (+${Math.round(S.food - before)} food)`);
  } else if (d.k === 'pot') {
    S.pots++; S.foodCap += Math.round(6 + q * 8); S.morale += 1 + q * 2;
    evAll({ k: 'craft', list: 'pots', item: { id: selfId.slice(0, 4) + '-' + potCounter++, p: d.prof, by: who, q, shape: d.shape } });
    feedAll(`🏺 ${who} made a pot · ${pct}%`);
  } else if (d.k === 'table') {
    S.tables++; S.morale += 2 + q * 4;
    evAll({ k: 'craft', list: 'tables', item: { by: who, q } });
    feedAll(`🪑 ${who} built a table · ${pct}%`);
  } else if (d.k === 'plant') {
    const pot = crafts.pots.find((x) => x.id === d.id); if (!pot || pot.plant) return;
    const flowers = d.kind === 'flowers';
    if (flowers) { S.flowers++; S.morale += 3; } else S.herbs++;
    evAll({ k: 'plant', id: d.id, plant: { kind: flowers ? 'flowers' : 'herbs', by: who, color: d.color | 0 } });
    feedAll(flowers ? `🌼 ${who} planted flowers in ${pot.by}'s ${pot.shape || 'pot'}` : `🌿 ${who} planted herbs — the camp heals faster`);
  } else if (d.k === 'forge') {
    S.forged++; S.arms += 0.5 + q * 0.8;
    feedAll(`⚒️ ${who} forged spearheads · ${pct}%`);
  } else if (d.k === 'carve') {
    if (d.kind === 'arrows') { const n = Math.round(4 + q * 10); S.arrows += n; feedAll(`🏹 ${who} made ${n} arrows`); }
    else {
      S.statues++; S.morale += 2 + q * 5;
      evAll({ k: 'craft', list: 'statues', item: { kind: d.kind, bits: d.bits, by: who, q } });
      feedAll(`🗿 ${who} carved ${d.kind === 'owl' ? 'an' : 'a'} ${CARVE[d.kind].label.split(' ')[0].toLowerCase()} · ${pct}%`);
    }
  } else if (d.k === 'build') {
    const need = expandNeed(S.level);
    S.exWood = Math.min(need.wood, S.exWood + d.wood); S.exScrap = Math.min(need.scrap, S.exScrap + d.scrap);
    
    if (S.exWood >= need.wood && S.exScrap >= need.scrap) {
      S.level++; S.exWood = 0; S.exScrap = 0;
      feedAll(`🏘️ The walls grew! Level ${S.level}`);
    }
  }
}

let foodTick = 0, lastBroadcast = 0;
function hostSim(dt) {
  const wasNight = isNight(S.time);
  S.time += dt / CYCLE;
  if (S.time >= 1) { S.time -= 1; S.day++; feedAll(`☀️ Day ${S.day}`); }
  const night = isNight(S.time);
  if (night && !wasNight) feedAll('🌙 Night — safe inside, dangerous outside');
  const nPlayers = 1 + [...peers.values()].filter((p) => p.mesh).length;
  foodTick += dt;
  if (foodTick > 20) { foodTick = 0; S.food = Math.max(0, S.food - Math.ceil(nPlayers / 2)); }
  const R = wallR(S);
  // spawning
  const want = night ? Math.min(35, 8 + S.day * 2 + nPlayers * 3) : 5 + nPlayers * 2;
  if (zombies.size < want && Math.random() < dt * (night ? 2 : 0.5)) {
    const a = Math.random() * Math.PI * 2, r = R + 55 + Math.random() * 15;
    const id = selfId.slice(0, 4) + (zid++);
    const max = 30 + S.day * 5;
    zombies.set(id, { id, x: Math.cos(a) * r, z: Math.sin(a) * r, hp: max, max, mesh: makeChar(0, true), wander: a, hitFlash: 0 });
  }
  if (!night && zombies.size > want && Math.random() < dt * 0.6) { // stragglers crumble at dawn
    const e = [...zombies].find(([, z]) => Math.hypot(z.x, z.z) > R + 12);
    if (e) { scene.remove(e[1].mesh); zombies.delete(e[0]); }
  }
  // only players OUTSIDE the walls are prey
  const prey = [];
  if (!me.dead && Math.hypot(me.x, me.z) > R + 0.5) prey.push({ x: me.x, z: me.z });
  for (const p of peers.values()) if (p.mesh && !p.dead && Math.hypot(p.tx, p.tz) > R + 0.5) prey.push({ x: p.tx, z: p.tz });
  const speed = (night ? 3.0 : 2.0) + Math.min(S.day * 0.08, 1.2);
  for (const z of zombies.values()) {
    let best = null, bd = night ? 22 : 12;
    for (const p of prey) { const d = Math.hypot(p.x - z.x, p.z - z.z); if (d < bd) { bd = d; best = p; } }
    let gx, gz, sp = speed;
    if (best) { gx = best.x; gz = best.z; }
    else {
      const rz = Math.hypot(z.x, z.z);
      if (night && rz > R + 9) { gx = 0; gz = 0; sp *= 0.6; } // drawn toward the firelight…
      else { z.wander += (Math.random() - 0.5) * dt * 2; gx = z.x + Math.cos(z.wander) * 5; gz = z.z + Math.sin(z.wander) * 5; sp *= 0.35; }
    }
    const dx = gx - z.x, dz = gz - z.z; const d = Math.hypot(dx, dz) || 1;
    if (d > 0.9) { z.x += (dx / d) * sp * dt; z.z += (dz / d) * sp * dt; }
    const rz = Math.hypot(z.x, z.z); // …but never past the walls
    if (rz < R + 1.5) { z.x *= (R + 1.5) / rz; z.z *= (R + 1.5) / rz; z.wander = Math.atan2(z.z, z.x); }
    z.tx = z.x; z.tz = z.z;
  }
  const zs = [...zombies.values()];
  for (let i = 0; i < zs.length; i++) for (let j = i + 1; j < zs.length; j++) {
    const a = zs[i], b = zs[j]; const dx = b.x - a.x, dz = b.z - a.z, d = Math.hypot(dx, dz);
    if (d < 0.8 && d > 0.001) { const push = (0.8 - d) / 2; a.x -= dx / d * push; a.z -= dz / d * push; b.x += dx / d * push; b.z += dz / d * push; }
  }
}
function broadcastWorld() {
  if (!sendW) return;
  const zr = (n) => Math.round(n * 100) / 100;
  sendW({ S, z: [...zombies.values()].map((z) => [z.id, zr(z.x), zr(z.z), Math.round(z.hp), z.max]) });
}
let simLast = performance.now(), lastSendP = 0;
setInterval(() => { // timer, not rAF, so the host keeps simulating in a background tab
  const t = performance.now(); const dt = Math.min((t - simLast) / 1000, 1); simLast = t;
  if (!started) return;
  if (amHost()) { hostSim(dt); if (t - lastBroadcast > 100) { lastBroadcast = t; broadcastWorld(); } }
  if (sendP && t - lastSendP > 100) {
    lastSendP = t;
    sendP({ n: me.name, c: me.color, x: Math.round(me.x * 100) / 100, z: Math.round(me.z * 100) / 100, r: Math.round(me.r * 100) / 100, hp: Math.round(me.hp), s: me.swing < 0.15, dead: me.dead > 0, b: !!me.busy, j: joinedAt, st: me.sit });
  }
}, 50);

// ---------- input ----------
const keys = new Set();
const mouseNDC = new THREE.Vector2();
const ray = new THREE.Raycaster();
const locked = () => document.pointerLockElement === canvas;
let drag = null;
addEventListener('keydown', (e) => {
  if (document.activeElement?.tagName === 'INPUT') return;
  keys.add(e.code);
  if (!started) return;
  if (me.busy) { if (e.code === 'Escape') endBusy(false); else me.busy.key?.(e); return; }
  if (e.code === 'Enter') { e.preventDefault(); openChat(); return; }
  if (e.code === 'KeyC' && !e.repeat) me.sit = !me.sit;
  if (e.code === 'KeyE' && !e.repeat) interact();
  if (e.code === 'Space') { e.preventDefault(); attack(); }
  if (e.code === 'Tab') { e.preventDefault(); $('controls').style.display = 'block'; }
  if (e.code === 'KeyM') { muted = !muted; toast(muted ? '🔇 Muted' : '🔊 Sound on'); }
});
addEventListener('keyup', (e) => { keys.delete(e.code); me.busy?.keyup?.(e); if (e.code === 'Tab') $('controls').style.display = 'none'; });
addEventListener('blur', () => keys.clear());
addEventListener('mousemove', (e) => {
  mouseNDC.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  if (!me.busy && (locked() || drag)) {
    me.yaw -= e.movementX * (locked() ? 0.0025 : 0.005); me.pitch = clamp(me.pitch + e.movementY * (locked() ? 0.0025 : 0.004), -0.25, 1.1);
    if (drag) drag.moved += Math.abs(e.movementX) + Math.abs(e.movementY);
  }
  me.busy?.move?.(e);
});
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('mousedown', (e) => {
  if (!started) return;
  if (me.busy) { me.busy.down?.(e); return; }
  if (locked()) { if (e.button === 0) attack(); else if (e.button === 2) shoot(); return; }
  drag = { moved: 0, button: e.button }; // hold and drag to look; a quick click still attacks
});
addEventListener('mouseup', (e) => {
  me.busy?.up?.(e);
  if (drag && !me.busy && drag.moved < 6) { if (drag.button === 0) attack(); else if (drag.button === 2) shoot(); }
  drag = null;
});

function attack() {
  if (!started || me.dead || me.swingCd > 0 || me.busy) return;
  me.swing = 0; me.swingCd = 0.45; sfx('swing');
  const fx = Math.sin(me.r), fz = Math.cos(me.r);
  for (const z of zombies.values()) {
    const dx = z.x - me.x, dz = z.z - me.z, d = Math.hypot(dx, dz);
    if (d < 2.9 && (dx * fx + dz * fz) / (d || 1) > 0.35) { toHost({ k: 'hit', id: z.id, dmg: 12 + S.arms * 4, kx: dx / d, kz: dz / d }); z.hitFlash = 0.2; sfx('hit'); }
  }
}
// arrows: a shared stock the carvers fill up
const flying = [];
const arrowGeo = new THREE.CylinderGeometry(0.025, 0.025, 0.9, 4); arrowGeo.rotateX(Math.PI / 2);
function shoot() {
  if (me.dead || me.swingCd > 0) return;
  if (S.arrows <= 0) return toast('No arrows — carve some at the stump');
  me.swingCd = 0.6; S.arrows--; toHost({ k: 'shot' }); sfx('shoot');
  const dir = new V3(); camera.getWorldDirection(dir);
  const origin = new V3(me.x, 1.4, me.z);
  // aim along the camera ray; find the nearest zombie it passes close to
  let hit = null, best = 40;
  for (const z of zombies.values()) {
    const c = new V3(z.x, 1.1, z.z); const t = c.clone().sub(camera.position).dot(dir);
    if (t < 0 || t > 45) continue;
    const off = camera.position.clone().addScaledVector(dir, t).distanceTo(c);
    const dd = Math.hypot(z.x - me.x, z.z - me.z);
    if (off < 0.9 && dd < best) { best = dd; hit = z; }
  }
  const end = hit ? new V3(hit.x, 1.2, hit.z) : camera.position.clone().addScaledVector(dir, 40);
  const m = new THREE.Mesh(arrowGeo, mat(0xd9c39a)); m.position.copy(origin); m.lookAt(end); scene.add(m);
  flying.push({ m, from: origin, to: end, t: 0, dur: origin.distanceTo(end) / 45 });
  if (hit) { const d = Math.hypot(hit.x - me.x, hit.z - me.z) || 1; toHost({ k: 'hit', id: hit.id, dmg: 22 + S.arms * 4, kx: (hit.x - me.x) / d, kz: (hit.z - me.z) / d }); hit.hitFlash = 0.2; }
}

// ---------- interaction / gathering ----------
function nearest() {
  let best = null, bd = 2.8;
  for (const r of resources) { const d = Math.hypot(r.x - me.x, r.z - me.z) - (r.type === 'tree' ? 0.4 : 0.6); if (d < bd) { bd = d; best = { kind: 'res', r }; } }
  for (const s of stations) { const d = Math.hypot(s.x - me.x, s.z - me.z) - (s.id === 'store' ? 2.2 : 1.4); if (d < bd) { bd = d; best = { kind: 'st', s }; } }
  if (me.inv.flowers || me.inv.herbs) for (const sp of potSpots) { if (sp.pot.plant) continue; const d = Math.hypot(sp.x - me.x, sp.z - me.z) - 0.6; if (d < bd) { bd = d; best = { kind: 'pot', sp }; } }
  return best;
}
const needStr = (n) => Object.entries(n).map(([k, v]) => `${v} ${k}`).join(' + ');
const hasNeed = (n) => Object.entries(n).every(([k, v]) => me.inv[k] >= v);
const pay = (n) => { for (const [k, v] of Object.entries(n)) me.inv[k] -= v; };
const RECIPES = {
  pottery: { need: { clay: 3 }, title: 'Make a pot' },
  bench: { need: { wood: 4 }, title: 'Make a table' },
  forge: { need: { scrap: 2, wood: 1 }, title: 'Forge spearheads' },
};
// short prompts: '[E] ' marks an action you can take right now
const ICON = { wood: '🪵', clay: '🟤', berries: '🫐', flowers: '🌼', herbs: '🌿', scrap: '🔩' };
const costStr = (n) => Object.entries(n).map(([k, v]) => `${v}${ICON[k]}`).join(' ');
function promptText(t) {
  if (!t) return '';
  if (t.kind === 'res') { const r = t.r, def = RES_DEF[r.type]; if (now() < r.readyAt) return ''; return `[E] ${def.verb}`; }
  if (t.kind === 'pot') return `[E] Plant ${me.inv.flowers ? '🌼' : '🌿'} in ${t.sp.pot.by}'s ${t.sp.pot.shape || 'pot'}`;
  const s = t.s;
  if (s.id === 'store') return me.inv.berries ? '[E] Store berries' : 'Storehouse · bring 🫐';
  if (s.id === 'carve') return me.inv.wood >= 2 ? '[E] Carve' : 'Carving · bring 🪵';
  if (s.id === 'build') { const n = expandNeed(S.level); return `${me.inv.wood || me.inv.scrap ? '[E] ' : ''}Grow the walls · ${S.exWood}/${n.wood}🪵 ${S.exScrap}/${n.scrap}🔩`; }
  const rc = RECIPES[s.id];
  return hasNeed(rc.need) ? `[E] ${rc.title}` : `${s.label} · ${costStr(rc.need)}`;
}
function interact() {
  if (!started || me.dead) return;
  const t = nearest(); if (!t) return;
  if (t.kind === 'pot') {
    const kind = me.inv.flowers ? 'flowers' : 'herbs'; me.inv[kind]--;
    toHost({ k: 'plant', id: t.sp.pot.id, kind, color: Math.floor(Math.random() * 5) }); sfx('craft'); return;
  }
  if (t.kind === 'res') {
    const r = t.r, def = RES_DEF[r.type];
    if (now() < r.readyAt) return;
    if (me.inv[def.gives] >= CARRY) return toast(`Can't carry more ${def.gives}`);
    r.hits++; r.shake = 0.3; me.swing = 0; sfx(r.type === 'tree' ? 'chop' : r.type === 'clay' ? 'dig' : 'pick');
    if (r.hits >= def.hits) {
      r.hits = 0; r.readyAt = now() + def.regrow; r.mesh.userData.crown.visible = false;
      me.inv[def.gives] = Math.min(CARRY, me.inv[def.gives] + def.amt); toast(`+${def.amt} ${def.gives}`);
    }
    return;
  }
  const s = t.s;
  if (s.id === 'store') { if (me.inv.berries) { toHost({ k: 'deposit', n: me.inv.berries }); me.inv.berries = 0; sfx('store'); } return; }
  if (s.id === 'build') {
    const n = expandNeed(S.level); const wood = Math.min(me.inv.wood, n.wood - S.exWood), scrap = Math.min(me.inv.scrap, n.scrap - S.exScrap);
    if (!wood && !scrap) return toast('Bring wood or scrap');
    me.inv.wood -= wood; me.inv.scrap -= scrap; toHost({ k: 'build', wood, scrap }); sfx('store'); return;
  }
  if (s.id === 'carve') return carveMenu(s);
  if (s.id === 'pottery') return hasNeed(RECIPES.pottery.need) ? startPottery(s) : toast('Need 3 clay (by the pond)');
  const rc = RECIPES[s.id]; if (!hasNeed(rc.need)) return toast(`Need ${needStr(rc.need)}`);
  startHammer(s, rc);
}

// ---------- stations: first-person crafting ----------
// the camera leaves the shoulder and sits down at the station
function fpPose(s, lookY, dist, camY) {
  const d = Math.hypot(s.x, s.z) || 1; const dx = -s.x / d, dz = -s.z / d;
  return { pos: new V3(s.x + dx * dist, camY, s.z + dz * dist), look: new V3(s.x, lookY, s.z), sit: [s.x + dx * (dist + 0.3), s.z + dz * (dist + 0.3)] };
}
function openPanel(title, hint, { canvas: showCanvas = false } = {}) {
  $('mini').style.display = 'block'; $('miniTitle').textContent = title; $('miniHint').textContent = hint;
  $('miniInfo').textContent = ''; $('miniBtns').innerHTML = ''; $('miniCanvas').style.display = showCanvas ? 'block' : 'none';
}
function beginBusy(g) {
  document.exitPointerLock?.(); $('controls').style.display = 'none';
  me.busy = g; g.t = 0;
  if (g.pose) { me.x = g.pose.sit[0]; me.z = g.pose.sit[1]; me.r = Math.atan2(g.s.x - me.x, g.s.z - me.z); }
}
function endBusy(ok) {
  const g = me.busy; if (!g) return;
  if (ok && g.finish) g.finish();
  g.cleanup?.(); me.busy = null; $('mini').style.display = 'none';
  me.yaw = me.r + Math.PI; // keep looking the same way when you stand up
}
const finishKey = (e, g) => (e.code === 'Enter' || e.code === 'KeyE' || e.code === 'KeyF') && !e.repeat && g.t > 0.4;

// --- pottery: shape a spinning clay pot to match a ghost outline ---
// wet-clay texture: finger marks + throwing rings, so you can see it spin
const clayTex = (() => {
  const c = document.createElement('canvas'); c.width = 256; c.height = 64; const x = c.getContext('2d');
  x.fillStyle = '#b8653a'; x.fillRect(0, 0, 256, 64);
  for (let i = 0; i < 7; i++) { x.fillStyle = `rgba(80,35,15,${0.18 + (i % 3) * 0.08})`; x.fillRect(i * 37 + 6, 0, 3 + (i % 2) * 3, 64); }
  for (let y = 2; y < 64; y += 6) { x.fillStyle = 'rgba(255,215,170,.09)'; x.fillRect(0, y, 256, 2); }
  const t = new THREE.CanvasTexture(c); t.wrapS = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace; return t;
})();
function startPottery(s) {
  const shapes = Object.keys(POT_SHAPES); const shape = shapes[Math.floor(Math.random() * shapes.length)];
  const target = Array.from({ length: POT_N }, (_, i) => POT_SHAPES[shape](i / (POT_N - 1)));
  const prof = new Array(POT_N).fill(0.26);
  const base = new V3(s.x, 0.9, s.z);
  const clay = new THREE.Mesh(potGeo(prof), mat(0xffffff, { map: clayTex, side: THREE.DoubleSide, flatShading: false })); clay.position.copy(base); clay.castShadow = true;
  // the ghost is the target silhouette, drawn as two glowing lines facing you
  const ghost = new THREE.Group(); const gMat = new THREE.LineDashedMaterial({ color: 0xfff2a0, dashSize: 0.03, gapSize: 0.015, depthTest: false, transparent: true, opacity: 0.9 });
  for (const side of [-1, 1]) { const ln = new THREE.Line(new THREE.BufferGeometry().setFromPoints(target.map((r, i) => new V3(side * r, (i / (POT_N - 1)) * POT_H, 0))), gMat); ln.computeLineDistances(); ln.renderOrder = 10; ghost.add(ln); }
  ghost.position.copy(base);
  const hand = new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 8), mat(0xe0b48c)); hand.visible = false;
  scene.add(clay, ghost, hand); s.lump.visible = false;
  const g = { type: 'pottery', s, prof, target, down: false, pose: fpPose(s, 1.15, 1.65, 1.7) };
  ghost.rotation.y = Math.atan2(g.pose.pos.x - s.x, g.pose.pos.z - s.z);
  const score = () => clamp(1 - prof.reduce((a, r, i) => a + Math.abs(r - target[i]), 0) / POT_N / 0.09, 0, 1);
  openPanel(`Pottery · ${shape}`, 'Hold click and trace the dotted line · E done · Esc leave');
  g.down = (e) => { if (e.button === 0) g.held = true; };
  g.up = () => { g.held = false; };
  g.key = (e) => { if (finishKey(e, g)) endBusy(true); };
  const plane = new THREE.Plane(); const p = new V3(); const n = new V3();
  g.tick = (dt) => {
    clay.rotation.y += dt * 14; s.spin.rotation.y += dt * 14;
    camera.getWorldDirection(n); n.y = 0; n.normalize().negate(); plane.setFromNormalAndCoplanarPoint(n, base);
    ray.setFromCamera(mouseNDC, camera);
    if (ray.ray.intersectPlane(plane, p)) {
      const h = p.y - base.y; const lat = Math.hypot(p.x - base.x, p.z - base.z); const idx = (h / POT_H) * (POT_N - 1);
      const near = idx > -1.5 && idx < POT_N + 0.5 && lat < 0.7;
      hand.visible = near; hand.position.copy(p);
      if (g.held && near) {
        const want = clamp(lat, 0.06, 0.5); let changed = false;
        for (let i = 0; i < POT_N; i++) { const w = Math.exp(-((i - idx) ** 2) / (2 * 1.4 ** 2)); if (w < 0.02) continue; prof[i] += (want - prof[i]) * w * Math.min(1, dt * 5); changed = true; }
        if (changed) { clay.geometry.dispose(); clay.geometry = potGeo(prof); }
      }
    }
    $('miniInfo').innerHTML = `<b>${Math.round(score() * 100)}%</b>`;
  };
  g.finish = () => {
    const q = score(); pay(RECIPES.pottery.need);
    if (q < 0.15) toast('It collapsed…');
    else { toHost({ k: 'pot', q, shape, prof: prof.map((r) => Math.round(r * 100) / 100) }); sfx('craft'); }
  };
  g.cleanup = () => { scene.remove(clay, ghost, hand); clay.geometry.dispose(); s.lump.visible = true; };
  beginBusy(g);
}

// --- carving: whittle a wooden block, voxel by voxel ---
function carveMenu(s) {
  const g = { type: 'menu', s, pose: fpPose(s, 1.15, 1.75, 1.85) };
  openPanel('What will you carve?', 'Esc leave');
  const entries = Object.entries(CARVE);
  $('miniBtns').innerHTML = entries.map(([k, c], i) => `<button data-k="${k}">${i + 1} &nbsp;${c.icon} ${c.label} &nbsp;<small>${costStr(c.cost)}</small></button>`).join('');
  const pick = (k) => { if (!hasNeed(CARVE[k].cost)) return toast(`Need ${needStr(CARVE[k].cost)}`); me.busy = null; startCarve(k, s); };
  $('miniBtns').querySelectorAll('button').forEach((b) => (b.onclick = () => pick(b.dataset.k)));
  g.key = (e) => { const i = parseInt(e.key, 10) - 1; if (entries[i]) pick(entries[i][0]); };
  beginBusy(g);
}
const chips = [];
const chipGeo = new THREE.BoxGeometry(0.025, 0.012, 0.035), chipMat = mat(0xe3c18b);
function spawnChip(p) {
  const m = new THREE.Mesh(chipGeo, chipMat); m.position.copy(p);
  m.userData = { v: new V3((Math.random() - 0.5) * 1.6, 0.8 + Math.random() * 1.2, (Math.random() - 0.5) * 1.6), life: 0.9 };
  scene.add(m); chips.push(m);
}
function startCarve(kind, s) {
  const def = CARVE[kind]; const d = def.dims; const n = d[0] * d[1] * d[2];
  const holder = new THREE.Group(); holder.position.set(s.x, 0.82, s.z); scene.add(holder); s.lump.visible = false;
  const im = new THREE.InstancedMesh(voxGeo, new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true }), n); im.castShadow = true; holder.add(im);
  const alive = new Uint8Array(n).fill(1), tgt = new Uint8Array(n);
  const m4 = new THREE.Matrix4(), pv = new V3(), col = new THREE.Color();
  let tTotal = 0;
  for (let iz = 0; iz < d[2]; iz++) for (let iy = 0; iy < d[1]; iy++) for (let ix = 0; ix < d[0]; ix++) {
    const i = vidx(d, ix, iy, iz);
    tgt[i] = def.target(ix - (d[0] - 1) / 2, iy, iz - (d[2] - 1) / 2) ? 1 : 0; tTotal += tgt[i];
    im.setMatrixAt(i, m4.makeTranslation(voxelPos(d, ix, iy, iz, pv)));
  }
  // pencil guide: the finished shape, faintly visible through the wood
  const guideIdx = []; for (let i = 0; i < n; i++) if (tgt[i]) guideIdx.push(i);
  const guide = new THREE.InstancedMesh(voxGeo, new THREE.MeshBasicMaterial({ color: 0xfff0a0, transparent: true, opacity: 0.07, depthTest: false, depthWrite: false }), guideIdx.length);
  { const tm = new THREE.Matrix4(); guideIdx.forEach((vi, j) => { im.getMatrixAt(vi, tm); guide.setMatrixAt(j, tm); }); }
  guide.renderOrder = 10; holder.add(guide);
  let hint = true;
  const paint = () => { guide.visible = hint; for (let i = 0; i < n; i++) { const grain = 0.92 + ((i * 2654435761) % 97) / 97 * 0.1; col.setHex(hint && tgt[i] ? 0xe8c890 : 0xa77d4a).multiplyScalar(grain); im.setColorAt(i, col); } im.instanceColor.needsUpdate = true; };
  paint();
  const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
  const g = { type: 'carve', s, pose: fpPose(s, 0.82 + d[1] * VS * 0.5, 1.75, 1.85), held: false, lastCut: 0 };
  const score = () => {
    let kept = 0, removedNon = 0; for (let i = 0; i < n; i++) { if (tgt[i] && alive[i]) kept++; if (!tgt[i] && !alive[i]) removedNon++; }
    const a = kept / tTotal, b = removedNon / (n - tTotal); return { a, b, q: a * a * b };
  };
  openPanel(`${def.icon} ${def.label}`, 'Hold click to cut · A/D turn · H guide · E done · Esc leave');
  g.down = (e) => { if (e.button === 0) g.held = true; if (e.button === 2) g.turning = e.clientX; };
  g.up = (e) => { if (e.button === 0) g.held = false; if (e.button === 2) g.turning = null; };
  g.move = (e) => { if (g.turning != null) { holder.rotation.y += (e.clientX - g.turning) * 0.01; g.turning = e.clientX; } };
  g.key = (e) => { if (e.code === 'KeyH') { hint = !hint; paint(); } if (finishKey(e, g)) endBusy(true); };
  let sc = score();
  g.tick = (dt) => {
    if (keys.has('KeyA')) holder.rotation.y -= dt * 2; if (keys.has('KeyD')) holder.rotation.y += dt * 2;
    if (g.held && now() - g.lastCut > 0.03) {
      ray.setFromCamera(mouseNDC, camera); const hit = ray.intersectObject(im)[0];
      if (hit && hit.instanceId != null && alive[hit.instanceId]) {
        alive[hit.instanceId] = 0; im.setMatrixAt(hit.instanceId, ZERO); im.instanceMatrix.needsUpdate = true;
        spawnChip(hit.point); g.lastCut = now(); sc = score(); sfx('carve');
        if (tgt[hit.instanceId]) toast('Oops!');
      }
    }
    $('miniInfo').innerHTML = `<b>${Math.round(sc.q * 100)}%</b>`;
  };
  g.finish = () => {
    pay(def.cost); const { q } = score();
    if (q < 0.1) return toast('Firewood…');
    toHost({ k: 'carve', kind, q, bits: Array.from(alive).join('') }); sfx('craft');
  };
  g.cleanup = () => { scene.remove(holder); im.dispose(); s.lump.visible = true; };
  beginBusy(g);
}

// --- hammer timing (tables, forge) ---
const mc = $('miniCanvas'), mx = mc.getContext('2d');
function startHammer(s, rc) {
  const forge = s.id === 'forge';
  const g = { type: 'hammer', s, rc, strikes: [], total: forge ? 4 : 5, speed: forge ? 3.6 : 2.4, phase: Math.random() * 6, flash: 0, pose: fpPose(s, 1.0, 1.6, 1.65) };
  openPanel(rc.title, 'Space or click when the marker is centered', { canvas: true });
  const strike = () => {
    if (g.strikes.length >= g.total) return;
    const p = (Math.sin(g.phase) + 1) / 2; g.strikes.push(clamp(1 - Math.abs(p - 0.5) * 2.4, 0, 1)); g.flash = 0.2; g.speed *= 1.08; sfx('hammer');
    if (g.strikes.length >= g.total) setTimeout(() => me.busy === g && endBusy(true), 450);
  };
  g.key = (e) => { if (e.code === 'Space') { e.preventDefault(); strike(); } };
  g.down = (e) => { if (e.button === 0) strike(); };
  g.tick = (dt) => {
    g.phase += dt * g.speed; g.flash = Math.max(0, g.flash - dt);
    const W = mc.width; const p = (Math.sin(g.phase) + 1) / 2;
    mx.fillStyle = '#141318'; mx.fillRect(0, 0, W, mc.height);
    const grad = mx.createLinearGradient(30, 0, W - 30, 0); grad.addColorStop(0, '#5a2020'); grad.addColorStop(0.5, '#ffd36a'); grad.addColorStop(1, '#5a2020');
    mx.fillStyle = grad; mx.fillRect(30, 34, W - 60, 18);
    mx.fillStyle = '#fff'; mx.fillRect(30 + p * (W - 60) - 3, 24, 6, 38);
    if (forge) { mx.fillStyle = g.flash ? '#fff2b0' : '#ff7a2a'; mx.fillRect(130, 120, 160 - g.strikes.length * 12, 22 + g.strikes.length * 3); mx.fillStyle = '#555'; mx.fillRect(110, 150, 200, 30); }
    else {
      mx.fillStyle = '#a47c4c'; mx.fillRect(60, 150, 300, 30);
      for (let i = 0; i < g.total; i++) { const st = g.strikes[i]; const depth = st === undefined ? 0 : 14 * (0.3 + st * 0.7); mx.fillStyle = '#bbb'; mx.fillRect(85 + i * 60, 120 + depth, 6, 30 - depth); mx.fillRect(79 + i * 60, 116 + depth, 18, 5); }
    }
    mx.fillStyle = '#ddd'; mx.font = '16px system-ui'; mx.fillText(g.strikes.map((v) => (v > 0.8 ? '★' : v > 0.5 ? '●' : '○')).join(' '), 30, 90);
  };
  g.finish = () => {
    const q = g.strikes.reduce((a, b) => a + b, 0) / g.total; pay(rc.need);
    if (q < 0.15) toast('It fell apart…'); else { toHost({ k: forge ? 'forge' : 'table', q }); sfx('craft'); }
  };
  beginBusy(g);
}

// ---------- chat bubbles ----------
function showBubble(mesh, text) {
  if (mesh.userData.bubble) mesh.remove(mesh.userData.bubble);
  const c = document.createElement('canvas'); c.width = 512; c.height = 112; const x = c.getContext('2d');
  x.font = '28px system-ui'; const words = text.split(' '); const lines = ['']; for (const w of words) { const t = (lines.at(-1) + ' ' + w).trim(); if (x.measureText(t).width > 470 && lines.at(-1)) lines.push(w); else lines[lines.length - 1] = t; }
  const ls = lines.slice(0, 2); const wMax = Math.max(...ls.map((l) => x.measureText(l).width)) + 30;
  x.fillStyle = 'rgba(255,255,255,.92)'; x.beginPath(); x.roundRect(256 - wMax / 2, 4, wMax, ls.length * 36 + 16, 14); x.fill();
  x.fillStyle = '#111'; x.textAlign = 'center'; ls.forEach((l, i) => x.fillText(l, 256, 38 + i * 36));
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false })); s.scale.set(3.4, 0.75, 1); s.position.y = 3.1; s.renderOrder = 20;
  mesh.add(s); mesh.userData.bubble = s;
  setTimeout(() => { if (mesh.userData.bubble === s) { mesh.remove(s); mesh.userData.bubble = null; } }, 6000);
}
function openChat() { const c = $('chat'); c.style.display = 'block'; c.focus(); keys.clear(); }
function closeChat() { const c = $('chat'); c.value = ''; c.blur(); c.style.display = 'none'; }
$('chat').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.code === 'Escape') return closeChat();
  if (e.code !== 'Enter') return;
  const t = $('chat').value.trim().slice(0, 80); closeChat(); if (!t) return;
  showBubble(me.mesh, t); pushFeed(`💬 ${me.name}: ${t}`); sendChat?.(t);
});
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------- HUD ----------
const feedLines = [];
function pushFeed(msg) { if (!msg) return; feedLines.push({ msg, t: now() }); if (feedLines.length > 4) feedLines.shift(); }
let toastMsg = '', toastT = -9;
function toast(m) { toastMsg = m; toastT = now(); }
function hpRegen() {
  if (now() - me.lastHurt < 4) return 0;
  let r = (0.5 + S.morale * 0.06) * (1 + 0.15 * Math.min(S.herbs || 0, 10)); if (S.food <= 0) r *= 0.3; if (Math.hypot(me.x, me.z) < wallR(S)) r *= 2; if (me.sit && Math.hypot(me.x, me.z) < 5) r *= 1.5; return r;
}
const setHTML = (id, h) => { const el = $(id); if (el._h !== h) { el._h = h; el.innerHTML = h; } };
function hud() {
  const night = isNight(S.time); const n = expandNeed(S.level);
  const grow = ((S.exWood + S.exScrap) / (n.wood + n.scrap)) * 100;
  setHTML('top', `<span class="chip">${night ? '🌙' : '☀️'} Day ${S.day}</span>
    <span class="chip">🍖 ${Math.round(S.food)}</span><span class="chip">😊 ${Math.round(S.morale)}</span><span class="chip">🏹 ${S.arrows}</span>
    <span class="chip">🏘️ ${S.level} <span class="mini-bar"><i style="width:${grow}%"></i></span></span>`);
  const list = [[selfId, me.name, me.color, me.busy], ...[...peers].filter(([, p]) => p.mesh).map(([id, p]) => [id, p.name, p.color, p.busy])];
  setHTML('players', list.length > 1 ? list.map(([id, nm, c, b]) => `${b ? '🔨 ' : ''}${esc(nm)}${id === hostId ? ' 👑' : ''} <span style="color:${c}">●</span>`).join('<br>') : '<span style="opacity:.6">alone — 🔗 invite friends</span>');
  $('hp').firstChild.style.width = me.hp + '%';
  setHTML('slots', Object.entries(ICON).map(([k, ic]) => `<div class="slot${me.inv[k] ? '' : ' empty'}">${ic}<b>${me.inv[k]}</b></div>`).join(''));
  const outside = Math.hypot(me.x, me.z) > wallR(S);
  $('vignette').style.opacity = outside ? (night ? 0.9 : 0.45) : 0;
  $('home').style.display = outside && !me.busy ? 'block' : 'none';
  if (outside) { const rel = Math.atan2(-me.x, -me.z) - me.yaw; $('homeArrow').style.transform = `rotate(${-rel}rad)`; $('homeDist').textContent = Math.round(Math.hypot(me.x, me.z) - wallR(S)) + 'm'; }
  setHTML('feed', feedLines.map((f) => `<div style="opacity:${clamp(1 - (now() - f.t - 7) / 2, 0, 1)}">${esc(f.msg)}</div>`).join(''));
  setHTML('toast', toastMsg); $('toast').style.opacity = now() - toastT < 1.6 ? 1 : 0;
  const pt = me.busy || me.dead ? '' : promptText(nearest());
  $('prompt').style.display = pt ? 'block' : 'none';
  setHTML('prompt', pt.startsWith('[E] ') ? `<kbd>E</kbd>${esc(pt.slice(4))}` : esc(pt));
  $('cross').style.display = me.busy ? 'none' : 'block';
  $('hotbar').style.display = me.busy ? 'none' : 'flex';
}

// ---------- main loop ----------
let started = false, last = performance.now();
const sky = new THREE.Color(), dayC = new THREE.Color(0x9fc7e8), nightC = new THREE.Color(0x0a0f1e), duskC = new THREE.Color(0xd07a4a);
const camPos = new V3(0, 10, 10), camLook = new V3(), tmp = new V3();
let wasBusy = false, blendT = 1;
function frame(tNow) {
  requestAnimationFrame(frame);
  const dt = Math.min((tNow - last) / 1000, 0.1); last = tNow;
  // lighting from time of day
  const tt = S.time; let daylight;
  if (tt < NIGHT_START - 0.08) daylight = 1; else if (tt < NIGHT_START + 0.02) daylight = 1 - (tt - (NIGHT_START - 0.08)) / 0.1; else if (tt < NIGHT_END - 0.02) daylight = 0; else daylight = clamp((tt - (NIGHT_END - 0.02)) / 0.05, 0, 1);
  if (tt < 0.06) daylight = Math.min(daylight, 0.5 + tt * 8);
  sky.copy(nightC).lerp(daylight > 0.5 ? dayC : duskC, daylight > 0.5 ? daylight : daylight * 2 * 0.7);
  scene.background = sky; scene.fog.color.copy(sky);
  sun.intensity = 0.15 + daylight * 1.5; hemi.intensity = 0.3 + daylight * 0.65;
  fireLight.intensity = 10 + (1 - daylight) * 25 + Math.sin(tNow * 0.02) * 2; flame.scale.y = 1 + Math.sin(tNow * 0.015) * 0.15;
  if (me.busy?.type !== 'pottery') stationById.pottery.spin.rotation.y += dt;

  if (started) {
    const fx = Math.sin(me.yaw), fz = Math.cos(me.yaw); // camera forward (horizontal)
    if (me.dead > 0) {
      me.dead -= dt; $('dead').style.display = 'flex';
      if (me.dead <= 0) { me.dead = 0; me.hp = 60; me.x = (Math.random() - 0.5) * 6; me.z = 2; $('dead').style.display = 'none'; }
    } else if (!me.busy) {
      let f = 0, r = 0;
      if (keys.has('KeyW') || keys.has('ArrowUp')) f += 1; if (keys.has('KeyS') || keys.has('ArrowDown')) f -= 1;
      if (keys.has('KeyD')) r += 1; if (keys.has('KeyA')) r -= 1;
      if (keys.has('ArrowLeft')) me.yaw += dt * 2.2; if (keys.has('ArrowRight')) me.yaw -= dt * 2.2;
      const l = Math.hypot(f, r); const moving = l > 0;
      if (moving) me.sit = false;
      if (moving) { const sp = (keys.has('ShiftLeft') ? 8.5 : 5.5) * dt / l; me.x += (fx * f - fz * r) * sp; me.z += (fz * f + fx * r) * sp; }
      me.x = clamp(me.x, -110, 110); me.z = clamp(me.z, -110, 110);
      for (const res of resources) if (res.type === 'tree') { const dx = me.x - res.x, dz = me.z - res.z, d = Math.hypot(dx, dz); if (d < 0.8) { me.x = res.x + dx / d * 0.8; me.z = res.z + dz / d * 0.8; } }
      me.r = me.yaw;
      animChar(me.mesh, moving, dt, me.swing / 0.3); sitPose(me.mesh, me.sit);
    }
    me.swing += dt; me.swingCd -= dt;
    me.mesh.position.set(me.x, me.sit ? -0.42 : 0, me.z); me.mesh.rotation.y = me.r; me.mesh.visible = me.dead <= 0 && !me.busy;
    // the dead only reach you outside the walls
    me.hurtCd -= dt;
    if (!me.dead && me.hurtCd <= 0) for (const z of zombies.values()) if (Math.hypot(z.x - me.x, z.z - me.z) < 1.25) {
      me.hp -= 9; me.hurtCd = 0.7; me.lastHurt = now(); sfx('hurt');
      if (me.hp <= 0) { me.hp = 0; me.dead = 4; me.inv = emptyInv(); me.sit = false; endBusy(false); feedAll(`☠️ ${me.name} was overrun`); }
      break;
    }
    if (!me.dead) me.hp = Math.min(100, me.hp + hpRegen() * dt);
    // camera: shoulder view, or first person at a station
    if (!!me.busy !== wasBusy) { wasBusy = !!me.busy; blendT = 0; }
    blendT = Math.min(1, blendT + dt * 1.6);
    let wantPos, wantLook;
    if (me.busy?.pose) { wantPos = me.busy.pose.pos; wantLook = me.busy.pose.look; }
    else {
      const dist = 5.2, sh = 1.05, cp = Math.cos(me.pitch), spch = Math.sin(me.pitch);
      const rx = -fz, rz = fx; // right vector
      const piv = tmp.set(me.x + rx * sh, 2.0, me.z + rz * sh);
      wantPos = new V3(piv.x - fx * dist * cp, Math.max(0.4, piv.y + dist * spch), piv.z - fz * dist * cp);
      wantLook = new V3(piv.x + fx * 3 * cp, piv.y - 3 * spch + 0.3, piv.z + fz * 3 * cp);
    }
    const k = blendT < 1 ? 1 - Math.pow(0.02, dt) : 1 - Math.pow(1e-9, dt);
    camPos.lerp(wantPos, k); camLook.lerp(wantLook, k);
    camera.position.copy(camPos); camera.lookAt(camLook);
    sun.position.set(me.x + 20, 40, me.z + 10); sun.target.position.set(me.x, 0, me.z);
    me.busy?.tick?.(dt); if (me.busy) me.busy.t += dt;
  }
  // peers
  for (const p of peers.values()) if (p.mesh) {
    const ox = p.x, oz = p.z; p.x = lerp(p.x, p.tx, 1 - Math.pow(0.0001, dt)); p.z = lerp(p.z, p.tz, 1 - Math.pow(0.0001, dt));
    p.swing = (p.swing ?? 9) + dt;
    p.mesh.position.set(p.x, p.sit ? -0.42 : 0, p.z); p.mesh.rotation.y = p.r; p.mesh.visible = !p.dead;
    animChar(p.mesh, Math.hypot(p.x - ox, p.z - oz) > dt * 0.5, dt, p.busy ? (tNow / 400) % 1 : p.swing / 0.3); sitPose(p.mesh, p.sit);
  }
  // zombies
  for (const z of zombies.values()) {
    const ox = z.x, oz = z.z;
    if (!amHost()) { z.x = lerp(z.x, z.tx, 1 - Math.pow(0.001, dt)); z.z = lerp(z.z, z.tz, 1 - Math.pow(0.001, dt)); }
    const m = z.mesh; const dx = z.x - ox, dz = z.z - oz;
    if (Math.hypot(dx, dz) > 0.0005) m.rotation.y = Math.atan2(dx, dz);
    m.position.set(z.x, 0, z.z); animChar(m, true, dt * 0.6);
    z.hitFlash = Math.max(0, (z.hitFlash || 0) - dt);
    m.userData.body.material.emissive.setHex(z.hitFlash > 0 ? 0x993333 : 0x000000);
  }
  tickParticles(dt, tNow / 1000, isNight(S.time));
  // zombie groans nearby
  if (started && Math.random() < dt * 0.5) { let nd = 99; for (const z of zombies.values()) nd = Math.min(nd, Math.hypot(z.x - me.x, z.z - me.z)); if (nd < 18) sfx('groan', 1 - nd / 18); }
  // resources, chips, arrows
  for (const r of resources) {
    if (r.shake > 0) { r.shake -= dt; r.mesh.rotation.z = Math.sin(r.shake * 60) * r.shake * 0.3; } else r.mesh.rotation.z = 0;
    if (!r.mesh.userData.crown.visible && now() > r.readyAt) r.mesh.userData.crown.visible = true;
  }
  for (let i = chips.length - 1; i >= 0; i--) { const c = chips[i], u = c.userData; u.life -= dt; u.v.y -= 6 * dt; c.position.addScaledVector(u.v, dt); c.rotation.x += dt * 9; c.rotation.z += dt * 7; if (u.life <= 0 || c.position.y < 0) { scene.remove(c); chips.splice(i, 1); } }
  for (let i = flying.length - 1; i >= 0; i--) { const a = flying[i]; a.t += dt; a.m.position.lerpVectors(a.from, a.to, Math.min(1, a.t / a.dur)); if (a.t > a.dur + 0.5) { scene.remove(a.m); flying.splice(i, 1); } }
  rebuildDeco(S);
  tickHover(dt);
  for (const g of growing) g.scale.setScalar(Math.min(1, 0.15 + (now() - g.userData.t0) / 15));
  if (started) hud();
  renderer.render(scene, camera);
}
requestAnimationFrame(frame);

// ---------- join screen ----------
const params = new URLSearchParams(location.hash.slice(1));
$('room').value = params.get('room') || 'camp-' + Math.random().toString(36).slice(2, 7);
$('name').value = localStorage.getItem('embers-name') || ['Ash', 'Rook', 'Wren', 'Moss', 'Flint', 'Ember', 'Sage', 'Birch'][Math.floor(Math.random() * 8)];
$('join').onclick = () => {
  me.name = ($('name').value.trim() || 'Survivor').slice(0, 14); localStorage.setItem('embers-name', me.name);
  const roomName = $('room').value.trim() || 'camp';
  me.color = COLORS[(selfId.charCodeAt(0) + selfId.charCodeAt(1)) % COLORS.length];
  location.hash = 'room=' + encodeURIComponent(roomName);
  me.x = (Math.random() - 0.5) * 6; me.z = 1 + Math.random() * 3;
  me.mesh = makeChar(me.color);
  document.activeElement?.blur();
  $('overlay').classList.add('hidden'); $('invite').style.display = 'block'; $('invite').style.top = '44px';
  joinedAt = Date.now();
  startNet(roomName);
  started = true;
  $('controls').style.display = 'block'; setTimeout(() => { if (!keys.has('Tab')) $('controls').style.display = 'none'; }, 9000);
  
  window.__embers = { me, state: () => S, hostAct, interact, attack, nearest, zombies: () => zombies, stations, crafts: () => crafts, endBusy, camera, V3 };
};
$('invite').onclick = () => { navigator.clipboard?.writeText(location.href); $('invite').textContent = '✅ Link copied'; setTimeout(() => ($('invite').textContent = '🔗 Invite'), 2000); };
