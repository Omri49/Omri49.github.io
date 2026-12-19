// Embers — tiny multiplayer settlement survival POC.
// Networking: see net.js. Messages go through a small relay server; the peer who has been here longest is the
// "host": it simulates zombies, day/night and settlement stats. Each player owns their
// own position/HP/inventory.
//
// Camera: over-the-shoulder third person in the world; crafting stations zoom into a
// first-person view where the craft happens in 3D (pottery wheel, carving stump).
// The settlement is a safe zone: the dead never get past the walls. The walls only
// grow when hunters bring back scrap.
import * as THREE from 'three';
import { joinRoom, selfId, net } from './net.js?v=10';

const V3 = THREE.Vector3;
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const now = () => performance.now() / 1000;

// ---------- constants ----------
const BASE_R = 16;
const wallR = (s) => Math.min(40, BASE_R + (s.level - 1) * 4);
const expandNeed = (lvl) => ({ wood: 8 + lvl * 4, scrap: 2 + lvl * 2 });
const CYCLE = 480;            // seconds per full day: about 5.5 min of light, 2.5 of night
const NIGHT_START = 0.66, NIGHT_END = 0.97;
const isNight = (t) => t > NIGHT_START && t < NIGHT_END;
const COLORS = ['#e8743b', '#3b9ee8', '#e8d23b', '#b03be8', '#3be87a', '#e83b6c', '#3be8d9', '#ffffff'];
const CARRY = 12, BUCKET = 6;
const DRY = CYCLE * 2;        // seconds until a watered plant wilts (two days)
let touch = matchMedia('(pointer: coarse)').matches || (navigator.maxTouchPoints > 0 && Math.min(innerWidth, innerHeight) < 600);
const setTouch = () => { touch = true; document.body.classList.add('touch'); };
if (touch) setTouch();

// ---------- seeded rng for a shared world layout ----------
function mulberry32(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const rnd = mulberry32(1337);

// ---------- renderer / scene ----------
const canvas = $('game');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
// resolution follows the machine: drops when frames run long, climbs back when there is room
const maxPR = Math.min(devicePixelRatio, 1.5); let quality = 1, slow = 0, quick = 0, ceiling = 1;
renderer.setPixelRatio(maxPR);
let avgMs = 16, firstMs = 0, tuning = true;
function tuneQuality(ms) {
  if (!tuning || ms > 250) return; // over 250 is a tab switch, not a slow frame
  avgMs += (ms - avgMs) * 0.03;
  slow = ms > 19.5 ? slow + ms : Math.max(0, slow - ms * 2); quick = ms < 17.6 ? quick + ms : 0;
  if (slow > 900 && quality > 0.55) {
    if (quality > 0.95) firstMs = avgMs;
    else if (quality < 0.75 && avgMs > firstMs * 0.92) { tuning = false; quality = 1; renderer.setPixelRatio(maxPR); return; } // fewer pixels didn't help (say, a phone locked to 30), so stay sharp
    ceiling = quality - 0.05; quality = Math.max(0.55, quality - 0.15);
  } else if (quick > 6000 && quality + 0.1 <= ceiling) quality += 0.1; // never back to a level that was too slow
  else return;
  slow = quick = 0; renderer.setPixelRatio(maxPR * quality);
}
renderer.shadowMap.enabled = true;
const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x9fc7e8, 30, 95);
const camera = new THREE.PerspectiveCamera(60, 1, 0.05, 300);
const hemi = new THREE.HemisphereLight(0xcfe3ff, 0x4a3b2a, 0.9);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xffeedd, 1.6);
sun.castShadow = true;
sun.shadow.mapSize.set(touch ? 768 : 1280, touch ? 768 : 1280);
renderer.shadowMap.autoUpdate = false; let shadowT = 0; // redrawn ~20 times a second instead of every frame
Object.assign(sun.shadow.camera, { left: -35, right: 35, top: 35, bottom: -35, near: 1, far: 150 });
scene.add(sun, sun.target);
function resize() { renderer.setSize(innerWidth, innerHeight); 
  camera.aspect = innerWidth / innerHeight;
  camera.fov = clamp(THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(0.42) / camera.aspect)), 60, 85); // widen on tall phone screens
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize); resize();

const mat = (color, extra = {}) => new THREE.MeshLambertMaterial({ color, flatShading: true, ...extra }); // Lambert: much cheaper per pixel
// Every mesh costs the CPU a draw call, so things that never move on their own are melted into one
// mesh, with their colors stored in the vertices.
const bakedMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
function meltable(o) { const m = o.material; return o.isMesh && !o.isInstancedMesh && m.isMeshLambertMaterial && !m.map && !m.transparent && !m.vertexColors && m.side === THREE.FrontSide && m.emissive.getHex() === 0; }
function melt(list, root) {
  root.updateWorldMatrix(true, true); const inv = root.matrixWorld.clone().invert(), m4 = new THREE.Matrix4(), pos = [], nor = [], col = [];
  for (const o of list) {
    const g = (o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone()).applyMatrix4(m4.multiplyMatrices(inv, o.matrixWorld)), c = o.material.color;
    pos.push(g.attributes.position.array); nor.push(g.attributes.normal.array); for (let i = 0; i < g.attributes.position.count; i++) col.push(c.r, c.g, c.b);
  }
  const join = (parts) => { const a = new Float32Array(parts.reduce((n, q) => n + q.length, 0)); let k = 0; for (const q of parts) { a.set(q, k); k += q.length; } return a; };
  return new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(join(pos), 3)).setAttribute('normal', new THREE.BufferAttribute(join(nor), 3)).setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
}
function bake(root, keep = [], material = bakedMat) {
  const list = []; (function walk(o) { if (keep.includes(o)) return; if (o !== root && meltable(o)) list.push(o); o.children.forEach(walk); })(root);
  if (!list.length) return null;
  const m = new THREE.Mesh(melt(list, root), material); m.castShadow = m.receiveShadow = true; m.userData.baked = true;
  for (const o of list) { for (const c of [...o.children]) if (!list.includes(c)) root.attach(c); } for (const o of list) o.removeFromParent();
  root.add(m); return m;
}
const clearBaked = (g) => { g.traverse((o) => { if (o.userData.baked) o.geometry.dispose(); }); g.clear(); };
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
  resources.push({ type, x, z, ry: rnd() * 6, full: true, hits: 0, readyAt: 0, shake: 0 });
}
const resObj = new THREE.Object3D();
function drawRes(r) { // push one plant's pose to the graphics card
  const k = RES_DEF[r.type]; resObj.position.set(r.x, 0, r.z); resObj.rotation.set(0, r.ry, r.shake > 0 ? Math.sin(r.shake * 60) * r.shake * 0.3 : 0);
  resObj.scale.setScalar(1); resObj.updateMatrix(); k.base?.setMatrixAt(r.idx, resObj.matrix);
  if (!r.full) { resObj.scale.setScalar(0); resObj.updateMatrix(); } k.crown.setMatrixAt(r.idx, resObj.matrix);
  if (k.base) k.base.instanceMatrix.needsUpdate = true; k.crown.instanceMatrix.needsUpdate = true;
}
function plantWorld() {
  for (const [type, k] of Object.entries(RES_DEF)) {
    const list = resources.filter((r) => r.type === type), proto = k.make(), crown = proto.userData.crown, parts = [[], []];
    (function walk(o, c) { c = c || o === crown; if (o.isMesh) parts[c ? 1 : 0].push(o); o.children.forEach((q) => walk(q, c)); })(proto, false);
    const inst = (l) => { if (!l.length) return null; const m = new THREE.InstancedMesh(melt(l, proto), bakedMat, list.length); m.castShadow = type === 'tree' || type === 'bush'; m.receiveShadow = true; scene.add(m); return m; };
    k.base = inst(parts[0]); k.crown = inst(parts[1]); list.forEach((r, i) => { r.idx = i; drawRes(r); });
  }
}
for (let i = 0; i < 150; i++) addRes('tree', ...placeRing(23, 100));
for (let i = 0; i < 40; i++) addRes('bush', ...placeRing(19, 55));
for (let i = 0; i < 14; i++) addRes('clay', ...placeRing(24, 45, 2.0, 2.9)); // a clay bank to the north-west
for (let i = 0; i < 30; i++) addRes('flowers', ...placeRing(19, 50)); // meadows
for (let i = 0; i < 24; i++) addRes('herbs', ...placeRing(22, 60));
const pond = new THREE.Mesh(new THREE.CircleGeometry(7, 24), mat(0x3a6d8c));
const POND = { x: Math.cos(2.45) * 34, z: Math.sin(2.45) * 34, r: 7 };
pond.rotation.x = -Math.PI / 2; pond.position.set(Math.cos(2.45) * 34, 0.03, Math.sin(2.45) * 34); scene.add(pond);

// ---------- the ruins: a far-off place for hunting trips ----------
const RUIN = { x: 62, z: -54 };
const BRUTE_R = 5, BRUTE_WIND = 1.0;      // slam radius, and the warning before it lands
for (let i = resources.length - 1; i >= 0; i--) if (Math.hypot(resources[i].x - RUIN.x, resources[i].z - RUIN.z) < 17) resources.splice(i, 1);
plantWorld();
const ruinWalls = []; // [x0, z0, x1, z1] boxes you can't walk through
const crates = [];
let chest;
{
  const g = new THREE.Group(); scene.add(g);
  const stone = mat(0x77756f), dark = mat(0x5c5a56), wood = mat(0x7a5a36);
  const floor = new THREE.Mesh(new THREE.CircleGeometry(15, 24), mat(0x6a685f)); floor.rotation.x = -Math.PI / 2; floor.position.set(RUIN.x, 0.015, RUIN.z); floor.receiveShadow = true; g.add(floor);
  const wall = (x, z, w, d, h, m = stone) => { const b = box(w, h, d, m); b.position.set(RUIN.x + x, h / 2, RUIN.z + z); g.add(b); ruinWalls.push([RUIN.x + x - w / 2, RUIN.z + z - d / 2, RUIN.x + x + w / 2, RUIN.z + z + d / 2]); };
  // a broken outline with gaps to slip through
  for (const [x, w, h] of [[-9.5, 3, 2.6], [-6.5, 3, 1.5], [0, 4, 3.2], [3.2, 2.4, 2], [9, 4, 2.8]]) wall(x, -10, w, 0.9, h);
  for (const [x, w, h] of [[-9, 4, 2.2], [-5.8, 2.4, 1.1], [6, 3, 1.7], [9.5, 3, 3]]) wall(x, 10, w, 0.9, h);
  for (const [z, d, h] of [[-6.5, 5, 2.9], [-2.8, 2.4, 1.3], [6.5, 5, 2.3]]) wall(-11, z, 0.9, d, h);
  for (const [z, d, h] of [[-4, 4, 2], [5, 4, 2.7], [8, 2, 1.4]]) wall(11, z, 0.9, d, h);
  // the old tower, tall enough to spot from a distance
  wall(8, -7, 3.6, 3.6, 13, dark); wall(8, -7, 4.4, 4.4, 1.2, stone);
  for (const [x, z, h] of [[-1.5, -1.5, 1.6], [1.5, -1.5, 0.8], [1.5, 1.5, 2], [-1.5, 1.5, 1.1]]) { const b = box(0.9, h, 0.9, stone); b.position.set(RUIN.x + 8 + x, 13 + h / 2, RUIN.z - 7 + z); g.add(b); }
  for (const [x, z, r] of [[-4, 4, 0.8], [4, 6, 0.6], [-7, -3, 0.7], [2, -7, 0.9]]) { const rock = new THREE.Mesh(new THREE.DodecahedronGeometry(r, 0), dark); rock.position.set(RUIN.x + x, r * 0.4, RUIN.z + z); rock.castShadow = true; g.add(rock); }
  for (const [x, z] of [[-9, -8], [-9, 8], [9, 8], [3, -8.3]]) {
    const c = new THREE.Group(); c.position.set(RUIN.x + x, 0, RUIN.z + z); c.rotation.y = x;
    const b = box(1, 0.8, 1, wood); b.position.y = 0.4; c.add(b); const lid = box(1.1, 0.12, 1.1, mat(0x5a3d22)); lid.position.y = 0.86; c.add(lid);
    c.userData.lid = lid; g.add(c); crates.push({ x: RUIN.x + x, z: RUIN.z + z, mesh: c });
  }
  const c = new THREE.Group(); c.position.set(RUIN.x + 4.6, 0, RUIN.z - 5.5); c.rotation.y = -0.6;
  const b = box(1.6, 0.8, 1, mat(0x6b3f22)); b.position.y = 0.4; c.add(b);
  const lid = box(1.7, 0.3, 1.1, mat(0x8a5a2a)); lid.geometry.translate(0, 0.15, 0.55); lid.position.set(0, 0.8, -0.55); c.add(lid);
  const lock = box(0.25, 0.3, 0.1, mat(0xe0b040, { emissive: 0xe0a020, emissiveIntensity: 0.5 })); lock.position.set(0, 0.75, 0.55); c.add(lock);
  c.userData = { lid, lock }; g.add(c); bake(g, [c, ...crates.map((q) => q.mesh)]); for (const q of crates) bake(q.mesh, [q.mesh.userData.lid]); bake(c, [lid, lock]); chest = { x: RUIN.x + 4.6, z: RUIN.z - 5.5, mesh: c };
}
function ruinCollide(o, rad = 0.45) {
  if (Math.hypot(o.x - RUIN.x, o.z - RUIN.z) > 20) return;
  for (const [x0, z0, x1, z1] of ruinWalls) {
    const a = x0 - rad, b = x1 + rad, c = z0 - rad, d = z1 + rad;
    if (o.x <= a || o.x >= b || o.z <= c || o.z >= d) continue;
    const l = o.x - a, r = b - o.x, t = o.z - c, u = d - o.z, m = Math.min(l, r, t, u); // push out the nearest side
    if (m === l) o.x = a; else if (m === r) o.x = b; else if (m === t) o.z = c; else o.z = d;
  }
}
const isBrute = (z) => String(z.id).startsWith('brute-');
const theBrute = () => [...zombies.values()].find(isBrute);
function makeBrute() {
  const g = makeChar(0, true); g.scale.setScalar(2.1);
  g.traverse((o) => { if (o.isMesh) o.material.color.multiplyScalar(0.72); });
  for (const sx of [-1, 1]) for (let i = 0; i < 2; i++) { const k = new THREE.Mesh(new THREE.ConeGeometry(0.08, 0.35, 4), mat(0xd8cfb8)); k.position.set(sx * (0.28 + i * 0.16), 1.6 - i * 0.12, 0); k.rotation.z = -sx * 0.6; g.add(k); }
  for (const sx of [-0.1, 0.1]) { const e = box(0.08, 0.06, 0.02, mat(0xff5030, { emissive: 0xff4020, emissiveIntensity: 2 })); e.position.set(sx, 1.8, 0.235); g.add(e); }
  return g;
}
// slams: a red circle fills up on the ground, then it hits anyone still inside
const slams = [];
function startSlam(x, z) {
  const g = new THREE.Group(); g.position.set(x, 0.05, z); g.rotation.x = -Math.PI / 2;
  const m = new THREE.MeshBasicMaterial({ color: 0xff3a20, transparent: true, opacity: 0.35, depthWrite: false });
  const fill = new THREE.Mesh(new THREE.CircleGeometry(BRUTE_R, 40), m); fill.position.z = 0.01; g.add(fill);
  g.add(new THREE.Mesh(new THREE.RingGeometry(BRUTE_R - 0.15, BRUTE_R, 48), new THREE.MeshBasicMaterial({ color: 0xff5030, transparent: true, opacity: 0.9 })));
  scene.add(g); slams.push({ x, z, g, fill, t: 0 });
}
function tickSlams(dt) {
  for (let i = slams.length - 1; i >= 0; i--) {
    const q = slams[i]; q.t += dt; q.fill.scale.setScalar(clamp(q.t / BRUTE_WIND, 0.01, 1));
    if (q.t < BRUTE_WIND) continue;
    scene.remove(q.g); slams.splice(i, 1);
    const dx = me.x - q.x, dz = me.z - q.z, d = Math.hypot(dx, dz) || 1;
    if (d < 45) sfx('slam', 1 - d / 50);
    if (d < 45) for (let k = 0; k < 22; k++) { const a = k * 0.286; spawnChip(new V3(q.x + Math.cos(a) * 2.5, 0.2, q.z + Math.sin(a) * 2.5)); }
    if (!me.dead && d < BRUTE_R) { me.x += dx / d * 2.5; me.z += dz / d * 2.5; hurt(34); }
  }
}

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
  else if (s.id === 'forge') { const f = box(1.6, 1.2, 1.6, mat(0x555560)); f.position.y = 0.6; g.add(f); const fire = new THREE.Mesh(new THREE.SphereGeometry(0.4, 6, 4), mat(0xff6a00, { emissive: 0xff4400, emissiveIntensity: 1.5 })); fire.position.y = 1.3; g.add(fire); s.coals = fire; }
  else { for (let i = 0; i < 5; i++) { const l = box(0.25, 0.25, 2.6, mat(0x6b5233)); l.position.set(-0.6 + (i % 3) * 0.3, 0.15 + Math.floor(i / 3) * 0.27, 0); g.add(l); } const st = box(0.2, 2.2, 0.2, mat(0x6b5233)); st.position.set(1.1, 1.1, 0); g.add(st); }
  bake(g, [s.spin, s.lump].filter(Boolean)); scene.add(g);
}
// campfire
const campfire = new THREE.Group();
const flame = new THREE.Mesh(new THREE.ConeGeometry(0.5, 1.2, 6), mat(0xff8c1a, { emissive: 0xff5500, emissiveIntensity: 2 })); flame.position.y = 0.7; campfire.add(flame);
for (let i = 0; i < 6; i++) { const s = box(0.4, 0.3, 0.4, mat(0x666666)); s.position.set(Math.cos(i) * 0.9, 0.15, Math.sin(i) * 0.9); campfire.add(s); }
const fireLight = new THREE.PointLight(0xff8a3a, 10, 22); fireLight.position.y = 2; campfire.add(fireLight);
bake(campfire); scene.add(campfire);
const fireStation = { id: 'fire', x: 0, z: 0, label: 'Campfire' }, signStation = { id: 'sign', x: 0, z: BASE_R, label: 'Sign' };
stations.push(fireStation, signStation);
// the settlement's name, on a board over the gate (readable from both sides)
const sign = new THREE.Group(); scene.add(sign);
const signCanvas = document.createElement('canvas'); signCanvas.width = 1024; signCanvas.height = 200;
const signTex = new THREE.CanvasTexture(signCanvas); signTex.colorSpace = THREE.SRGBColorSpace;
{
  for (const x of [-2.9, 2.9]) { const post = box(0.35, 4.6, 0.35, mat(0x5a3d22)); post.position.set(x, 2.3, 0); sign.add(post); }
  const board = box(6, 1.2, 0.16, mat(0x7a5230)); board.position.y = 4; sign.add(board); bake(sign);
  for (const side of [1, -1]) {
    const f = new THREE.Mesh(new THREE.PlaneGeometry(5.9, 1.15), new THREE.MeshLambertMaterial({ map: signTex, emissive: 0xffffff, emissiveMap: signTex, emissiveIntensity: 0.25 }));
    f.position.set(0, 4, side * 0.09); if (side < 0) f.rotation.y = Math.PI; sign.add(f);
  }
}
let signKey = '';
function updateSign(name, R) {
  const key = name + '|' + R; if (key === signKey) return; signKey = key;
  sign.position.z = signStation.z = R;
  const x = signCanvas.getContext('2d'); x.fillStyle = '#7a5230'; x.fillRect(0, 0, 1024, 200);
  x.strokeStyle = 'rgba(40,20,8,.35)'; x.lineWidth = 4; for (const y of [52, 100, 148]) { x.beginPath(); x.moveTo(0, y); x.lineTo(1024, y + 4); x.stroke(); }
  let px = 116; do { px -= 6; x.font = `bold ${px}px Georgia, serif`; } while (x.measureText(name).width > 960 && px > 30);
  x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillStyle = '#ffe2ae'; x.fillText(name, 512, 104); signTex.needsUpdate = true;
}
function makeDeer() {
  const g = new THREE.Group(), brown = mat(0x9a6a3c);
  const body = box(0.5, 0.55, 1.2, mat(0x9a6a3c)); body.position.y = 1; g.add(body);
  const neck = box(0.25, 0.65, 0.28, brown); neck.position.set(0, 1.45, 0.6); neck.rotation.x = 0.4; g.add(neck);
  const head = box(0.28, 0.28, 0.5, brown); head.position.set(0, 1.8, 0.85); g.add(head);
  const tail = box(0.14, 0.2, 0.1, mat(0xf2e6d0)); tail.position.set(0, 1.15, -0.64); g.add(tail);
  for (const sx of [-1, 1]) for (const [len, y, tilt] of [[0.5, 2.1, 0.5], [0.28, 2.2, 1.1]]) { const a = box(0.05, len, 0.05, mat(0xd9c7a0)); a.position.set(sx * 0.2, y, 0.75); a.rotation.z = -sx * tilt; g.add(a); }
  const legs = [];
  for (const [x, z] of [[-0.17, 0.45], [0.17, -0.45], [0.17, 0.45], [-0.17, -0.45]]) { const l = box(0.12, 0.75, 0.12, brown); l.geometry.translate(0, -0.37, 0); l.position.set(x, 0.75, z); g.add(l); legs.push(l); }
  bake(g, [body, ...legs]);
  g.userData = { legs, body, walk: 0 }; scene.add(g); return g;
}
const EMB = 40, FLY = 60;
const embPos = new Float32Array(EMB * 3), flyPos = new Float32Array(FLY * 3), flyBase = [];
const embers = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(embPos, 3)),
  new THREE.PointsMaterial({ color: 0xffa040, size: 0.09, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
const flies = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(flyPos, 3)),
  new THREE.PointsMaterial({ color: 0xd8ff7a, size: 0.12, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
for (let i = 0; i < EMB; i++) embPos[i * 3 + 1] = Math.random() * 4;
for (let i = 0; i < FLY; i++) { const a = Math.random() * 6.28, r = 3 + Math.random() * 11; flyBase.push([Math.cos(a) * r, 0.6 + Math.random() * 2, Math.sin(a) * r, Math.random() * 6.28]); }
scene.add(embers, flies);
// sun, moon and stars ride along with the camera, so the sky itself tells the time
const skyG = new THREE.Group(); scene.add(skyG);
const skyDisc = (size, color) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(size, size), new THREE.MeshBasicMaterial({ color, fog: false, transparent: true, depthWrite: false })); m.renderOrder = -5; skyG.add(m); return m; };
const sunDisc = skyDisc(15, 0xfff0b8), moonDisc = skyDisc(11, 0xe6ecff);
for (const [x, y, k] of [[-2, 2, 2.4], [2.4, -1, 1.7], [-1, -2.8, 1.2]]) { const c = new THREE.Mesh(new THREE.PlaneGeometry(k, k), new THREE.MeshBasicMaterial({ color: 0xbcc6e0, fog: false, transparent: true, depthWrite: false })); c.position.set(x, y, 0.1); c.renderOrder = -4; moonDisc.add(c); }
const stars = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ color: 0xffffff, size: 2, sizeAttenuation: false, fog: false, transparent: true, depthWrite: false })); stars.renderOrder = -6; skyG.add(stars);
{ const a = []; for (let i = 0; i < 320; i++) { const u = Math.random() * Math.PI * 2, y = 0.08 + Math.random() * 0.9, q = Math.sqrt(1 - y * y); a.push(Math.cos(u) * q * 170, y * 170, Math.sin(u) * q * 170); } stars.geometry.setAttribute('position', new THREE.Float32BufferAttribute(a, 3)); }
const lightDir = new V3(), warm = new THREE.Color(0xff9a55), white = new THREE.Color(0xffffff);
const arc = (k, out) => { const a = clamp(k, -0.08, 1.08) * Math.PI; return out.set(Math.cos(a), Math.sin(a) * 0.8, 0.42).normalize(); }; // k: 0 rising, 1 setting
function tickSky(t, daylight) {
  skyG.position.copy(camera.position);
  const dayK = (t >= NIGHT_END ? t - 1 : t) / (NIGHT_START + 0.03) + 0.04, nightK = (t - NIGHT_START) / (NIGHT_END - NIGHT_START);
  arc(dayK, sunDisc.position).multiplyScalar(165); arc(nightK, moonDisc.position).multiplyScalar(165);
  sunDisc.lookAt(camera.position); moonDisc.lookAt(camera.position);
  const low = clamp(1 - Math.min(dayK, 1 - dayK) * 5, 0, 1); sunDisc.material.color.set(0xfff0b8).lerp(warm, low); sun.color.copy(white).lerp(warm, low * 0.7 * daylight);
  sunDisc.visible = daylight > 0.02; sunDisc.material.opacity = Math.min(1, daylight * 2);
  const mo = clamp((1 - daylight) * 1.3 - 0.2, 0, 1); moonDisc.visible = stars.visible = mo > 0.01; moonDisc.material.opacity = mo; for (const c of moonDisc.children) c.material.opacity = mo; stars.material.opacity = mo * 0.85;
  arc(clamp(daylight > 0.02 ? dayK : nightK, 0.2, 0.8), lightDir); // kept off the horizon so shadows don't run forever
}
// ---------- Soot, the camp cat. Everyone works out the same spot from the shared clock ----------
const cat = (() => {
  const g = new THREE.Group(), fur = mat(0x4a4652), pale = mat(0xe9e2d6), eye = new THREE.MeshBasicMaterial({ color: 0xbfe86a });
  const body = box(0.3, 0.28, 0.66, fur); body.position.y = 0.36; g.add(body); const bib = box(0.2, 0.2, 0.04, pale); bib.position.set(0, 0.34, 0.34); g.add(bib);
  const head = box(0.3, 0.27, 0.26, fur); head.position.set(0, 0.6, 0.4); g.add(head); const nose = box(0.12, 0.08, 0.05, pale); nose.position.set(0, 0.54, 0.54); g.add(nose);
  for (const q of [-1, 1]) { const ear = new THREE.Mesh(new THREE.ConeGeometry(0.075, 0.15, 4), fur); ear.position.set(q * 0.09, 0.79, 0.4); g.add(ear); }
  const eyes = new THREE.Group(); for (const q of [-1, 1]) { const e = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.05, 0.02), eye); e.position.set(q * 0.08, 0.64, 0.535); eyes.add(e); } g.add(eyes);
  const tail = box(0.07, 0.07, 0.5, fur); tail.geometry.translate(0, 0, -0.25); tail.position.set(0, 0.46, -0.32); tail.rotation.x = 0.7; g.add(tail);
  const legs = [[-0.1, 0.24], [0.1, -0.24], [0.1, 0.24], [-0.1, -0.24]].map(([x, z]) => { const l = box(0.08, 0.26, 0.08, fur); l.geometry.translate(0, -0.13, 0); l.position.set(x, 0.26, z); g.add(l); return l; });
  bake(g, [eyes, tail, ...legs]); g.scale.setScalar(1.25); g.visible = false; scene.add(g);
  g.userData = { legs, tail, eyes, walk: 0, pal: null, palT: -99, pet: -99, down: 0 };
  g.userData.tip = () => { const f = catFav(); return `🐈 Soot${f ? `\nLikes ${f.n} best` : ''}`; };
  return g;
})();
const catFav = () => Object.entries(S.cat?.p || {}).map(([id, v]) => ({ id, ...v })).sort((a, b) => b.c - a.c)[0];
const findPlayer = (id) => (id === pid ? me : [...peers.values()].find((p) => p.mesh && p.pid === id));
function catGoal() {
  const u = cat.userData, inCamp = (p) => p && !p.dead && Math.hypot(p.x, p.z) < wallR(S) - 2;
  if (now() - u.palT < 25) { const p = findPlayer(u.pal); if (inCamp(p)) return [p.x, p.z, 1.3]; } // tags along after being petted
  if (isNight(S.time)) { const f = catFav(), p = f && findPlayer(f.id); return p && p.sit && Math.hypot(p.x, p.z) < 5.5 ? [p.x, p.z, 0.95] : [1.9, 1.5, 0.1]; }
  const slot = Math.floor((S.day + S.time) * CYCLE / 40), pick = Math.abs(Math.imul(slot + 11, 2654435761) >> 8);
  const spots = [[1.9, 1.5, 0.1], ...potSpots.map((q) => [q.x, q.z, 1.1]), ...stations.filter((q) => ['pottery', 'bench', 'carve', 'store'].includes(q.id)).map((q) => [q.x, q.z, q.id === 'store' ? 4.2 : 3])];
  return spots[pick % spots.length];
}
function tickCat(dt, tNow) {
  const u = cat.userData, p = cat.position; if (!started) return;
  const [gx, gz, stop] = catGoal(); if (!cat.visible) { cat.visible = true; p.set(gx + stop, 0, gz); }
  let dx = gx - p.x, dz = gz - p.z; const d = Math.hypot(dx, dz), go = d > stop + (u.moving ? 0.1 : 0.7); u.moving = go;
  if (go) {
    const sp = Math.min(d > 7 ? 5 : 2.6, (d - stop) * 5) * dt; p.x += dx / d * sp; p.z += dz / d * sp;
    const r = Math.hypot(p.x, p.z); if (r < 1.9) { const a = Math.atan2(p.z, p.x) + dt * 1.6; p.x = Math.cos(a) * 1.95; p.z = Math.sin(a) * 1.95; } // around the fire, not through it
    let turn = Math.atan2(dx, dz) - cat.rotation.y; turn = Math.atan2(Math.sin(turn), Math.cos(turn)); cat.rotation.y += turn * Math.min(1, dt * 8); u.walk += dt * (d > 7 ? 18 : 11);
  }
  const nap = !go && isNight(S.time) && now() - u.pet > 4; u.down = lerp(u.down, go ? 0 : 1, Math.min(1, dt * 4));
  p.y = -0.24 * u.down; u.eyes.visible = !nap && (tNow % 4200) > 130;
  u.legs.forEach((l, i) => (l.rotation.x = go ? Math.sin(u.walk + (i < 2 ? 0 : Math.PI)) * 0.6 : 0));
  u.tail.rotation.y = nap ? 1.5 : Math.sin(tNow * 0.003) * 0.5; u.tail.rotation.x = lerp(0.7, -0.05, u.down);
}
// ---------- survivors: hunters lead them home, and what people make at home helps them settle ----------
const FOLK_NAMES = ['Juno', 'Tamsin', 'Oren', 'Pike', 'Marlow', 'Ines', 'Bram', 'Suki', 'Dov', 'Hazel', 'Quill', 'Nadia', 'Fenn', 'Odette', 'Koa', 'Runa'];
const FOLK_LOOK = [[0x6f7f5a, 0x3a2a1c], [0x8a5560, 0x1d1a1a], [0x56708a, 0xa8743a], [0x8c7440, 0x6a3a22], [0x6a5a86, 0xd0c8b8], [0x4f7f78, 0x2a2320]];
const JOBS = { garden: ['🌱', 'Waters the plants'], cook: ['🍲', 'Keeps the pot full'], fletch: ['🏹', 'Makes arrows'], wood: ['🪵', 'Gathers wood for the walls'] };
// what would make it feel like home: [icon, words, the thing someone made (or true)]
const LIKES = {
  pot: ['🏺', 'a pot', () => crafts.pots.at(-1)], flowers: ['🌼', 'some flowers', () => crafts.pots.find((q) => q.plant?.kind === 'flowers' && wetOf(q) > 0)?.plant], table: ['🪑', 'a table', () => crafts.tables.at(-1)],
  statue: ['🦉', 'a carving', () => crafts.statues.at(-1)], paint: ['🎨', 'a painted pot', () => crafts.pots.find((q) => q.paint)], song: ['🎶', 'some music', () => S.songDay && S.songDay >= S.day - 1],
};
const folkRoom = () => Math.min(CAPS.folk, 1 + S.level * 2), settled = (f) => !!S.happy?.[f.id];
const pick = (a) => a[Math.floor(Math.random() * a.length)];
let folkT = 0; const chores = {};
function simFolk(dt, R, prey) { // host only
  let L = S.lost;
  if (!L && crafts.folk.length < folkRoom() && S.age > (S.lostAt ?? 45)) {
    const a = Math.random() * 6.28, r = Math.min(92, R + 24 + Math.random() * 22), x = Math.cos(a) * r, z = Math.sin(a) * r;
    if (Math.hypot(x - RUIN.x, z - RUIN.z) > 24 && Math.hypot(x - POND.x, z - POND.z) > POND.r + 4) {
      const taken = crafts.folk.map((f) => f.name), have = crafts.folk.map((f) => f.job), likes = Object.keys(LIKES), missing = likes.filter((k) => !LIKES[k][2]()), free = Object.keys(JOBS).filter((j) => !have.includes(j));
      L = S.lost = { id: 'f' + selfId.slice(0, 4) + Date.now().toString(36), name: pick(FOLK_NAMES.filter((n) => !taken.includes(n))), look: Math.floor(Math.random() * FOLK_LOOK.length), like: pick(missing.length ? missing : likes), job: pick(free.length ? free : Object.keys(JOBS)), x, z, by: null };
      feedAll('🆘 Someone out there lit a flare');
    }
  }
  if (L?.by) {
    const p = findPlayer(L.by), px = p && (p.tx ?? p.x), pz = p && (p.tz ?? p.z), d = p ? Math.hypot(px - L.x, pz - L.z) : 99; L.t = (L.t || 0) + dt;
    if (!p || p.dead > 0 || p.dead === true || d > 26) { L.by = null; feedAll(`🆘 ${L.name} lost sight of you and is waiting`); }
    else {
      if (d > 1.9) { const sp = Math.min(6, (d - 1.7) * 5) * dt; L.x += (px - L.x) / d * sp; L.z += (pz - L.z) / d * sp; ruinCollide(L); }
      if (Math.hypot(L.x, L.z) < R - 1.5) {
        evAll({ k: 'craft', list: 'folk', item: { id: L.id, name: L.name, look: L.look, like: L.like, job: L.job, by: L.who, day: S.day } });
        S.lost = null; S.lostAt = S.age + CYCLE * 0.6; S.morale += 3; feedAll(`🏡 ${L.who} brought ${L.name} home`); evAll({ k: 'folk', id: L.id });
      } else if (L.t > 4 && [...zombies.values()].some((z) => Math.hypot(z.x - L.x, z.z - L.z) < 1.3)) { L.by = null; feedAll(`😨 ${L.name} is hiding · clear the dead and try again`); }
      else prey.push({ x: L.x, z: L.z });
    }
  }
  folkT += dt; if (folkT < 2) return; const step = folkT; folkT = 0;
  for (const f of crafts.folk) {
    if (!settled(f)) {
      const thing = LIKES[f.like][2](); if (!thing) continue;
      (S.happy ||= {})[f.id] = 1; S.morale += 3; evAll({ k: 'folk', id: f.id }); feedAll(`💛 ${f.name} feels at home${thing.by ? `, thanks to ${thing.by}` : ''}`); continue;
    }
    chores[f.id] = (chores[f.id] || 0) + step; if (chores[f.id] < 30) continue; chores[f.id] = 0;
    if (f.job === 'cook') S.food = Math.min(S.foodCap, S.food + 1);
    else if (f.job === 'fletch') { if (S.arrows < 20) S.arrows++; }
    else if (f.job === 'wood') { if (S.exWood < expandNeed(S.level).wood - 1) S.exWood++; } // never the last log: finishing a wall is for players
    else { const dry = crafts.pots.filter((q) => q.plant && wetOf(q) < 0.5).sort((a, b) => wetOf(a) - wetOf(b))[0]; if (dry) (S.wet ||= {})[dry.id] = 1; }
  }
}
function makeFolk(f) {
  const [shirt, hair] = FOLK_LOOK[f.look % FOLK_LOOK.length], g = makeChar(shirt), u = g.userData; u.spear.removeFromParent();
  const h = box(0.5, 0.16, 0.5, mat(hair)); h.position.y = 2; g.add(h); const back = box(0.5, 0.36, 0.12, mat(hair)); back.position.set(0, 1.82, -0.22); g.add(back);
  for (const q of [-0.1, 0.1]) { const e = box(0.06, 0.07, 0.02, mat(0x221a16)); e.position.set(q, 1.78, 0.23); g.add(e); }
  bake(g, [...u.legs, ...u.arms]); g.scale.setScalar(0.94); return g;
}
const emojiMat = (ch) => { const c = document.createElement('canvas'); c.width = c.height = 96; const x = c.getContext('2d'); x.fillStyle = 'rgba(255,255,255,.92)'; x.beginPath(); x.arc(48, 44, 38, 0, 7); x.arc(30, 84, 7, 0, 7); x.fill(); x.font = '42px system-ui'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillStyle = '#111'; x.fillText(ch, 48, 48); return new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false }); };
const folk = new Map(); let lostMesh = null, lostId = null;
const flare = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.5, 60, 6, 1, true), new THREE.MeshBasicMaterial({ color: 0xff5a4a, transparent: true, opacity: 0.5, fog: false, depthWrite: false, side: THREE.DoubleSide })); flare.visible = false; scene.add(flare);
function poseFolk(g, go, sit, dt, t) {
  const u = g.userData; u.walk += go ? dt * 10 : 0; const k = go ? Math.sin(u.walk) * 0.6 : 0; u.legs[0].rotation.x = sit ? -1.5 : k; u.legs[1].rotation.x = sit ? -1.5 : -k;
  u.arms[0].rotation.x = sit ? -0.7 : -k; u.arms[1].rotation.x = sit ? -0.7 : u.wave > t ? -2.8 + Math.sin(t * 0.012) * 0.35 : k; g.position.y = sit ? -0.42 : 0;
}
function turnTo(g, dx, dz, dt) { let a = Math.atan2(dx, dz) - g.rotation.y; a = Math.atan2(Math.sin(a), Math.cos(a)); g.rotation.y += a * Math.min(1, dt * 7); }
function folkGoal(f, i) { // like Soot: worked out from the shared clock, so everyone sees the same
  if (isNight(S.time)) { const a = 0.5 + i * 0.785; return [Math.cos(a) * 4.6, Math.sin(a) * 4.6, 0.1, 1]; }
  const slot = Math.floor((S.day + S.time) * CYCLE / 30 + i * 0.37), r = Math.abs(Math.imul(slot * 31 + i * 7 + 3, 2654435761) >> 8), at = (id, d) => { const q = stations.find((v) => v.id === id); return [q.x, q.z, d]; };
  if (f.job === 'garden' && potSpots.length && r % 4) { const q = potSpots[r % potSpots.length]; return [q.x, q.z, 1.3]; }
  const spots = { garden: [at('pottery', 3)], cook: [at('store', 4), [0, 0, 2.6]], fletch: [at('bench', 2.6), at('rack', 2.6)], wood: [at('build', 2.6), at('carve', 2.6)] }[f.job];
  const a = r % 628 / 100; return r % 5 === 0 ? [Math.cos(a) * 8, Math.sin(a) * 8, 0.2] : spots[r % spots.length];
}
function tickFolk(dt, tNow) {
  if (!started) return; const L = S.lost;
  if (lostId !== (L?.id ?? null)) { if (lostMesh && !folk.has(lostId)) scene.remove(lostMesh); lostId = L?.id ?? null; lostMesh = L ? makeFolk(L) : null; lostMesh?.position.set(L.x, 0, L.z); }
  flare.visible = !!L && !L.by;
  if (L) {
    const g = lostMesh, ox = g.position.x, oz = g.position.z, k = 1 - Math.pow(0.0005, dt); g.position.x = lerp(ox, L.x, k); g.position.z = lerp(oz, L.z, k);
    const dx = g.position.x - ox, dz = g.position.z - oz, go = Math.hypot(dx, dz) > dt * 0.6; if (go) turnTo(g, dx, dz, dt); poseFolk(g, go, !L.by, dt, tNow);
    flare.position.set(L.x, 30, L.z + 0.9); flare.material.opacity = (0.42 + Math.sin(tNow * 0.005) * 0.16) * clamp((Math.hypot(L.x - me.x, L.z - me.z) - 3) / 22, 0.12, 1);
  }
  const ids = new Set();
  crafts.folk.forEach((f, i) => {
    ids.add(f.id); let g = folk.get(f.id); const [gx, gz, stop, sit] = folkGoal(f, i);
    if (!g) {
      g = makeFolk(f); folk.set(f.id, g); const from = arrivedAt.get(f.id); if (from) g.position.set(from[0], 0, from[1]); else g.position.set(gx + stop, 0, gz);
      const th = new THREE.Sprite(emojiMat(LIKES[f.like][0])); th.scale.setScalar(0.75); th.position.y = 2.75; g.add(th); g.userData.thought = th;
      g.userData.tip = () => `${f.name} · brought home by ${f.by}\n` + (settled(f) ? `${JOBS[f.job][0]} ${JOBS[f.job][1]}` : `Wishes for ${LIKES[f.like][1]} ${LIKES[f.like][0]}`); hoverables.push(g);
    }
    const u = g.userData, p = g.position, dx = gx - p.x, dz = gz - p.z, d = Math.hypot(dx, dz), go = d > stop + (u.go ? 0.1 : 0.8); u.go = go;
    if (go) {
      const sp = Math.min(2.4, (d - stop) * 4) * dt; p.x += dx / d * sp; p.z += dz / d * sp; turnTo(g, dx, dz, dt);
      const r = Math.hypot(p.x, p.z); if (r < 2.3) { const a = Math.atan2(p.z, p.x) + dt * 1.2; p.x = Math.cos(a) * 2.35; p.z = Math.sin(a) * 2.35; }
    } else { // look at whoever is close, and wave the first time
      const near = Math.hypot(me.x - p.x, me.z - p.z) < 3.5 && !me.dead; if (near && !sit) { turnTo(g, me.x - p.x, me.z - p.z, dt); if (!u.met) u.wave = tNow + 1600; } else turnTo(g, sit ? -p.x : dx, sit ? -p.z : dz, dt); u.met = near || (u.met && Math.hypot(me.x - p.x, me.z - p.z) < 9);
    }
    poseFolk(g, go, sit && !go, dt, tNow); u.thought.visible = !settled(f) && !u.bubble && Math.hypot(me.x - p.x, me.z - p.z) < 16; u.thought.position.y = 2.75 + Math.sin(tNow * 0.003 + i) * 0.06;
  });
  for (const [id, g] of folk) if (!ids.has(id)) { scene.remove(g); folk.delete(id); hoverables = hoverables.filter((q) => q !== g); }
}
const arrivedAt = new Map(); // where a newcomer was standing when they moved in, so they don't jump
function folkSay(f) {
  const g = folk.get(f.id); if (!g) return; g.userData.wave = performance.now() + 1200; sfx('pick', 0.6);
  showBubble(g, settled(f) ? pick([`${f.by} found me out there. I won't forget it.`, 'First place I sleep through the night.', 'Soot sat on my lap today.', 'You can smell the fire from the trees. Smells like home.', 'Out there I only counted days. Here I forget to.']) : `${LIKES[f.like][1].replace(/^./, (c) => c.toUpperCase())} would make it feel like home ${LIKES[f.like][0]}`);
}
function hearts(p, y = 1.9) { for (let i = 0; i < 4; i++) { const n = new THREE.Sprite(heartMat.clone()); n.scale.setScalar(0.4); n.position.set(p.x + (Math.random() - 0.5) * 0.7, y + i * 0.22, p.z + (Math.random() - 0.5) * 0.7); n.userData = { t: 0, ph: Math.random() * 6 }; scene.add(n); rising.push(n); } }
function onFolk(ev) { const at = folk.get(ev.id)?.position || (lostId === ev.id && lostMesh?.position); if (at) { hearts(at); if (Math.hypot(at.x - me.x, at.z - me.z) < 30) sfx('craft', 0.7); } }
const heartMat = (() => { const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d'); x.font = '44px system-ui'; x.textAlign = 'center'; x.fillText('❤️', 32, 48); return new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false }); })();
function onPet(ev) {
  const u = cat.userData; u.pal = ev.by; u.palT = u.pet = now(); sfx('purr', clamp(1 - Math.hypot(cat.position.x - me.x, cat.position.z - me.z) / 12, 0, 1));
  for (let i = 0; i < 3; i++) { const n = new THREE.Sprite(heartMat.clone()); n.scale.setScalar(0.4); n.position.set(cat.position.x + (Math.random() - 0.5) * 0.6, 0.9 + i * 0.25, cat.position.z + (Math.random() - 0.5) * 0.6); n.userData = { t: 0, ph: Math.random() * 6 }; scene.add(n); rising.push(n); }
}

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
  if (R === builtR) return; builtR = R; clearBaked(wallGroup);
  const n = Math.round((Math.PI * 2 * R) / 1.5);
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2; const h = 2.4 + ((i * 7) % 5) * 0.12;
    const p = box(0.55, h, 0.55, postMat); p.position.set(Math.cos(a) * R, h / 2, Math.sin(a) * R); wallGroup.add(p);
    const tip = new THREE.Mesh(new THREE.ConeGeometry(0.32, 0.5, 4), postMat); tip.position.set(Math.cos(a) * R, h + 0.25, Math.sin(a) * R); wallGroup.add(tip);
  }
  bake(wallGroup); dirt.scale.set(R, R, 1);
}

// ---------- crafted things that live in the settlement ----------
const POT_N = 16, POT_H = 0.6;
function potGeo(prof) {
  const pts = [new THREE.Vector2(0, 0)];
  prof.forEach((r, i) => pts.push(new THREE.Vector2(Math.max(0.03, r), (i / (POT_N - 1)) * POT_H)));
  return new THREE.LatheGeometry(pts, 28);
}
// paint is a little grid wrapped around the pot; '.' is bare clay
const PW = 48, PH = 16;
const PAINTS = ['#f4ead8', '#2a2422', '#d9a036', '#3f7fd0', '#c8382e', '#3fae7a', '#8a55c4', '#f2c531'];
const PAINTS_FREE = 3; // earth colors; the rest come from the chest in the ruins
const paintOk = (t) => typeof t === 'string' && t.length === PW * PH && /^[.0-7]+$/.test(t) && /[0-7]/.test(t);
function drawPaint(ctx, paint, base) {
  ctx.fillStyle = base; ctx.fillRect(0, 0, PW, PH);
  for (let i = 0; i < PW * PH; i++) if (paint[i] !== '.') { ctx.fillStyle = PAINTS[+paint[i]]; ctx.fillRect(i % PW, PH - 1 - Math.floor(i / PW), 1, 1); }
}
function paintTexture(paint, base) {
  const c = document.createElement('canvas'); c.width = PW; c.height = PH; const ctx = c.getContext('2d'); drawPaint(ctx, paint, base);
  const t = new THREE.CanvasTexture(c); t.magFilter = THREE.NearestFilter; t.colorSpace = THREE.SRGBColorSpace; t.userData = { ctx }; return t;
}
const paintCache = new Map(); // the camp is rebuilt often, so keep each pot's texture
const potTexture = (pt, base) => { if (!paintCache.has(pt.id)) paintCache.set(pt.id, paintTexture(pt.paint, base)); return paintCache.get(pt.id); };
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
// gifts: made for someone to carry, and they remember what happened to them
Object.assign(CARVE, {
  spear: {
    label: 'Spear', icon: '🗡️', cost: { wood: 3 }, dims: [5, 11, 3], color: 0xc9a26a,
    target: (u, y, w) => { const h = y <= 2 ? 0 : y === 3 ? 1 : y <= 7 ? 2 : y <= 9 ? 1 : 0; return Math.abs(u) <= h && (w === 0 || (Math.abs(u) < h && y <= 8)); },
  },
  lantern: {
    label: 'Lantern', icon: '🏮', cost: { wood: 3 }, dims: [7, 9, 7], color: 0x8a5f35,
    target: (u, y, w) => { const m = Math.max(Math.abs(u), Math.abs(w)); return y === 6 ? m <= 3 : y === 7 ? m <= 1 : y === 8 ? m === 0 : m <= 2; },
    glow: (u, y, w) => y >= 1 && y <= 5 && !(Math.abs(u) === 2 && Math.abs(w) === 2),
  },
  charm: {
    label: 'Heart charm', icon: '💛', cost: { wood: 2 }, dims: [7, 7, 3], color: 0xd9a441,
    target: (u, y, w) => { const a = Math.abs(u), ok = y === 6 ? a >= 1 && a <= 2 : a <= Math.min(3, y); return ok && (w === 0 || (a <= 2 && y >= 2 && y <= 5)); },
  },
});
const GEAR = { spear: 'spear', lantern: 'lantern', charm: 'charm' };
const vidx = (dims, ix, iy, iz) => (iz * dims[1] + iy) * dims[0] + ix;
function voxelPos(dims, ix, iy, iz, out) { return out.set((ix - (dims[0] - 1) / 2) * VS, iy * VS + VS / 2, (iz - (dims[2] - 1) / 2) * VS); }
const voxGeo = new THREE.BoxGeometry(VS * 0.98, VS * 0.98, VS * 0.98);

const noCrafts = () => ({ pots: [], statues: [], tables: [], trophies: [], gear: [], wall: [], lamps: [], folk: [] });
let crafts = noCrafts(); let craftsVer = 0; let potCounter = 0;
const CAPS = { pots: 18, statues: 10, tables: 8, trophies: 6, gear: 99, wall: 8, lamps: 30, folk: 8 };
const RACK = 8;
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

function gearMesh(it, display = false) {
  const def = CARVE[it.kind], d = def.dims, g = new THREE.Group(), p = new V3(), m4 = new THREE.Matrix4(), lists = [[], []];
  for (let iz = 0; iz < d[2]; iz++) for (let iy = 0; iy < d[1]; iy++) for (let ix = 0; ix < d[0]; ix++)
    if (it.bits[vidx(d, ix, iy, iz)] === '1') lists[def.glow?.(ix - (d[0] - 1) / 2, iy, iz - (d[2] - 1) / 2) ? 1 : 0].push(voxelPos(d, ix, iy, iz, p).clone());
  lists.forEach((l, gl) => {
    if (!l.length) return;
    const im = new THREE.InstancedMesh(voxGeo, gl ? mat(0xffc860, { emissive: 0xffa030, emissiveIntensity: 1.6 }) : mat(def.color), l.length);
    l.forEach((v, i) => im.setMatrixAt(i, m4.makeTranslation(v))); im.castShadow = !gl; g.add(im);
  });
  if (display && it.kind === 'spear') { const sh = box(0.06, 0.5, 0.06, mat(0x8a6a42)); sh.position.y = -0.24; g.add(sh); }
  return g;
}
const deco = new THREE.Group(); scene.add(deco);
const LAMP_R = 7; // the dead stay out of this circle
const lampGlow = new THREE.MeshBasicMaterial({ color: 0xffc766, fog: false }); // seen through the fog, so a trail shows from far away
const poolGeo = new THREE.CircleGeometry(LAMP_R, 40);
const poolMat = new THREE.MeshBasicMaterial({ color: 0xffa040, transparent: true, opacity: 0.1, depthWrite: false, blending: THREE.AdditiveBlending });
const lampLights = Array.from({ length: touch ? 1 : 2 }, () => { const l = new THREE.PointLight(0xffa850, 0, 13); scene.add(l); return l; }); // shared by the nearest lamps
const S0 = () => S;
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
  bake(g, [], new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true })); // its own material, so it can turn brown
  g.userData.t0 = pl.t0; return g;
}
const growing = [];
function rebuildDeco(S) {
  const R = wallR(S); rebuildWall(R);
  const key = [S.level, craftsVer].join(',');
  if (key === decoKey) return; decoKey = key;
  clearBaked(deco); potSpots = []; const hutG = new THREE.Group(); hoverables = [cat, ...folk.values()]; growing.length = 0;
  const huts = Math.min(1 + S.level * 2, 16);
  for (let i = 0; i < huts; i++) {
    const [x, z] = ringSlot(i, 16, R - 3.2, 0.45);
    const h = new THREE.Group(); h.position.set(x, 0, z);
    const b = box(2.2, 1.6, 2.2, mat(0x8d6e4a)); b.position.y = 0.8; h.add(b);
    const roof = new THREE.Mesh(new THREE.ConeGeometry(1.9, 1.3, 4), mat(0x5b3d2a)); roof.position.y = 2.2; roof.rotation.y = Math.PI / 4; h.add(roof);
    h.lookAt(0, 0, 0); hutG.add(h);
  }
  bake(hutG); deco.add(hutG);
  crafts.pots.forEach((pt, i) => {
    const [x, z] = avenueSlot(i);
    const g = new THREE.Group(); g.position.set(x, 0, z); g.scale.setScalar(1.35);
    const p = new THREE.Mesh(potGeo(pt.p), pt.paint ? mat(0xffffff, { map: potTexture(pt, '#b0704a'), side: THREE.DoubleSide }) : mat([0xb0704a, 0xc98a5a, 0x9c5a3a][i % 3], { side: THREE.DoubleSide })); p.castShadow = true; g.add(p);
    if (pt.plant) { const pm = plantMesh(pt.plant, pt.p[POT_N - 1]); g.add(pm); pm.userData.pot = pt; growing.push(pm); }
    const name = (pt.shape || 'pot').replace(/^./, (c) => c.toUpperCase());
    g.userData.tip = () => `🏺 ${name} · made by ${pt.by}${pctStr(pt.q)}\n` + (pt.plant ? (pt.plant.kind === 'flowers' ? `🌼 Flowers planted by ${pt.plant.by}` : `🌿 Herbs planted by ${pt.plant.by}`) + (wetOf(pt) <= 0 ? '\n🥀 Wilted · needs water' : '') : 'Empty — plant 🌼 or 🌿 from the wild');
    deco.add(g); hoverables.push(g); potSpots.push({ x, z, pot: pt });
  });
  crafts.tables.forEach((tb, i) => {
    const [x, z] = ringSlot(i, 8, 3.6, 0.6); const t = new THREE.Group(); t.position.set(x, 0, z);
    const top = box(1.4, 0.12, 0.8, mat(0xa47c4c)); top.position.y = 0.75; t.add(top);
    for (const [lx, lz] of [[-0.6, -0.3], [0.6, -0.3], [-0.6, 0.3], [0.6, 0.3]]) { const l = box(0.1, 0.7, 0.1, mat(0x6b4d2c)); l.position.set(lx, 0.35, lz); t.add(l); }
    bake(t); t.lookAt(0, 0, 0); t.userData.tip = () => `🪑 Table · built by ${tb.by}${pctStr(tb.q)}`; deco.add(t); hoverables.push(t);
  });
  for (const l of crafts.lamps) {
    const g = new THREE.Group(); g.position.set(l.x, 0, l.z);
    const post = box(0.16, 2.6, 0.16, mat(0x5a3d22)); post.position.y = 1.3; g.add(post); const arm = box(0.7, 0.1, 0.1, mat(0x5a3d22)); arm.position.set(0.25, 2.5, 0); g.add(arm);
    const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.42, 0.34), lampGlow); lamp.position.set(0.5, 2.12, 0); g.add(lamp);
    for (const y of [1.88, 2.36]) { const c = box(0.44, 0.07, 0.44, mat(0x3a2a1c)); c.position.set(0.5, y, 0); g.add(c); }
    bake(g);
    const pool = new THREE.Mesh(poolGeo, poolMat); pool.rotation.x = -Math.PI / 2; pool.position.y = 0.03; g.add(pool);
    g.userData.tip = () => { const n = S0().lamp?.[l.id] || 0; return `🏮 Lantern · put up by ${l.by}` + (n ? `\nLed people home ${n} time${n > 1 ? 's' : ''}` : ''); };
    deco.add(g); hoverables.push(g);
  }
  crafts.trophies.forEach((tr, i) => { // brute skulls on poles, either side of the gate
    const x = (i % 2 ? 1 : -1) * (3.7 + Math.floor(i / 2) * 1.1), g = new THREE.Group(); g.position.set(x, 0, Math.sqrt((R - 1.1) ** 2 - x * x));
    const pole = box(0.14, 2.3, 0.14, mat(0x5a3d22)); pole.position.y = 1.15; g.add(pole);
    const bone = mat(0xe6dcc4), hole = mat(0x1c1512);
    const skull = box(0.6, 0.5, 0.55, bone); skull.position.y = 2.5; g.add(skull); const jaw = box(0.42, 0.18, 0.42, bone); jaw.position.set(0, 2.18, -0.05); g.add(jaw);
    for (const sx of [-0.14, 0.14]) { const e = box(0.14, 0.14, 0.04, hole); e.position.set(sx, 2.52, -0.28); g.add(e); const h = new THREE.Mesh(new THREE.ConeGeometry(0.08, 0.4, 4), bone); h.position.set(sx * 2.4, 2.85, 0); h.rotation.z = -sx * 3; g.add(h); }
    bake(g); g.userData.tip = () => `🏆 Brute · brought down by ${tr.by}\nDay ${tr.day}`; deco.add(g); hoverables.push(g);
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
  const hit = ray.intersectObjects([...hoverables, ...rackHover], true)[0];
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
  if (zombie) for (const l of [...legs, ...arms]) l.castShadow = false; // the torso's shadow is enough for a crowd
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
    else if (k === 'purr') { for (let i = 0; i < 14; i++) tone('triangle', 52, 44, 0.06, 0.16 * v, i * 0.075); }
    else if (k === 'water') { noise(0.35, 'bandpass', 1100, 0.3 * v); tone('sine', 420, 760, 0.18, 0.08 * v, 0.1); }
    else if (k === 'drink') { for (let i = 0; i < 3; i++) tone('sine', 300 + i * 80, 480 + i * 80, 0.1, 0.15 * v, i * 0.13); }
    else if (k === 'slam') { tone('sine', 90, 30, 0.5, 0.6 * v); noise(0.35, 'lowpass', 400, 0.7 * v); }
    else if (k === 'sizzle') { noise(0.5, 'highpass', 3500, 0.14 * v); }
    else if (k === 'store') { tone('triangle', 440, 520, 0.12, 0.12 * v); tone('triangle', 660, 700, 0.15, 0.1 * v, 0.08); }
  } catch {}
}

function sitPose(g, sit) { if (sit) { g.userData.legs.forEach((l) => (l.rotation.x = -1.5)); } }
// ---------- local player ----------
const emptyInv = () => ({ wood: 0, berries: 0, clay: 0, scrap: 0, flowers: 0, herbs: 0, water: 0, meat: 0 });
const me = { name: '', color: COLORS[0], x: 0, z: 2, r: 0, yaw: Math.PI, pitch: 0.35, hp: 100, inv: emptyInv(), sit: false, swing: 9, swingCd: 0, hurtCd: 0, lastHurt: -99, dead: 0, busy: null, mesh: null };

// ---------- shared settlement state (authoritative on host) ----------
const pid = (() => { let v = localStorage.getItem('embers-pid'); if (!v) localStorage.setItem('embers-pid', (v = Math.random().toString(36).slice(2, 10))); return v; })(); // stays the same between visits
const freshState = () => ({ age: 0, gear: {}, lamp: {}, paints: PAINTS_FREE, brutes: 0, bruteDay: 1, chest: false, loot: [], name: '', potions: 0, wet: {}, day: 1, time: 0.2, food: 30, foodCap: 60, morale: 10, arms: 0, arrows: 0, tables: 0, pots: 0, statues: 0, forged: 0, kills: 0, level: 1, exWood: 0, exScrap: 0 });
let S = freshState();
const zombies = new Map();      // id -> {id,x,z,hp,max,tx,tz,mesh,wander,hitFlash}
const deer = new Map();         // same shape as zombies, but they run away
let zid = 0;
const huntable = () => [...zombies.values(), ...deer.values()];
const wetOf = (pot) => S.wet?.[pot.id] ?? 1;                 // 1 = just watered, 0 = wilted
const blooming = (kind) => crafts.pots.filter((p) => p.plant?.kind === kind && wetOf(p) > 0).length;
const wiltedFlowers = () => crafts.pots.filter((p) => p.plant?.kind === 'flowers' && wetOf(p) <= 0).length;
const moraleNow = () => Math.max(0, S.morale - 3 * wiltedFlowers());
let roomLabel = 'Camp';
const campName = () => S.name || roomLabel;

// ---------- gifts ----------
// crafts.gear holds what was made; S.gear[id] holds where it is and what it has been through:
// h holder (pid, or null = on the rack), x/z where it was dropped, nm name, car who carried it, w wear 0..1
const logOf = (it) => S.gear?.[it.id] || {};
const carriedBy = (who) => (who ? crafts.gear.filter((it) => logOf(it).h === who) : []);
const mine = (kind) => carriedBy(pid).find((it) => it.kind === kind);
const onRack = () => crafts.gear.filter((it) => { const L = logOf(it); return !L.h && L.x == null; });
const dropped = () => crafts.gear.filter((it) => logOf(it).x != null);
const gearName = (it, L = logOf(it)) => (L.nm ? `“${L.nm}”` : `${it.by}'s ${GEAR[it.kind]}`);
const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;
function deeds(it, L = logOf(it)) {
  const o = [];
  if (L.zk) o.push(plural(L.zk, 'zombie')); // not L.z, which is where it was dropped
  if (L.b) o.push(plural(L.b, 'Brute')); if (L.d) o.push(`${L.d} deer`);
  if (L.n) o.push(plural(L.n, 'night') + ' outside'); if (L.hits) o.push(`took ${plural(L.hits, 'hit')}`); if (L.f) o.push(`lost and found ${L.f}×`);
  return o.join(' · ');
}
function story(it, L = logOf(it)) {
  const a = [`${CARVE[it.kind].icon} ${gearName(it, L)}${pctStr(it.q)}`];
  if (L.nm) a.push(`Made by ${it.by}`); if (L.car?.length) a.push(`Carried by ${L.car.join(' & ')}`);
  const d = deeds(it, L); if (d) a.push(d); if (L.saved) a.push(`Broke saving ${L.saved}'s life`);
  return a.join('\n');
}
const rackG = new THREE.Group(), wallG = new THREE.Group(), rackItems = new THREE.Group(), wallItems = new THREE.Group(), dropG = new THREE.Group();
const rackStation = { id: 'rack', x: -5.4, z: -8.2, label: 'Gift rack' }; stations.push(rackStation);
let rackHover = [], gearKey = '';
{
  const w = mat(0x6b4b2e), dk = mat(0x4f3722);
  for (const x of [-1.7, 1.7]) { const b = box(0.16, 2.6, 0.16, w); b.position.set(x, 1.3, 0); rackG.add(b); }
  for (const y of [1.45, 2.5]) { const b = box(3.6, 0.12, 0.12, w); b.position.y = y; rackG.add(b); }
  const board = box(3.9, 2.3, 0.14, dk); board.position.y = 1.65; wallG.add(board);
  for (const x of [-1.8, 1.8]) { const b = box(0.18, 2.9, 0.18, w); b.position.set(x, 1.45, 0); wallG.add(b); }
  const top = box(4.3, 0.14, 0.7, w); top.position.y = 2.95; wallG.add(top);
  rackG.position.set(rackStation.x, 0, rackStation.z); wallG.position.set(5.4, 0, -8.2);
  rackG.add(rackItems); wallG.add(wallItems); for (const g of [rackG, wallG]) { g.lookAt(0, 0, 0); scene.add(g); } scene.add(dropG);
  bake(rackG); bake(wallG);
  wallG.userData.tip = () => (crafts.wall.length ? '📖 Wall of stories' : '📖 Wall of stories\nGifts that wear out hang here'); rackG.userData.tip = () => '🎁 Gift rack';
}
const beamMat = new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.35, depthWrite: false, fog: false });
function rebuildGear() {
  const key = craftsVer + '|' + crafts.gear.map((it) => { const L = logOf(it); return it.id + (L.h || '') + (L.x ?? ''); }).join();
  if (key === gearKey) return; gearKey = key;
  rackItems.clear(); wallItems.clear(); dropG.clear(); rackHover = [rackG, wallG];
  const hang = (list, parent, z) => list.slice(0, 8).forEach((it, i) => {
    const m = gearMesh(it, true), L = parent === wallItems ? it.log : undefined; m.position.set(-1.25 + (i % 4) * 0.83, i < 4 ? 1.75 : 0.7, z); m.scale.setScalar(0.85);
    m.userData.tip = () => story(it, L); parent.add(m); rackHover.push(m);
  });
  hang(onRack(), rackItems, 0.14); hang(crafts.wall, wallItems, 0.2);
  for (const it of dropped()) {
    const L = logOf(it), m = gearMesh(it, true); m.position.set(L.x, 0.5, L.z); m.rotation.z = 0.4; m.userData.tip = () => story(it); dropG.add(m); rackHover.push(m);
    const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 30, 6, 1, true), beamMat); beam.position.set(L.x, 15, L.z); dropG.add(beam);
  }
}
// show what someone carries on their body
function wearGear(mesh, who) {
  const list = carriedBy(who), key = list.map((it) => it.id).join(), u = mesh.userData; if (u.gearKey === key) return; u.gearKey = key;
  (u.worn || []).forEach((m) => m.removeFromParent());
  u.worn = list.map((it) => {
    const m = gearMesh(it);
    if (it.kind === 'spear') { m.position.y = 0.95; u.spear.add(m); } else if (it.kind === 'lantern') { m.scale.setScalar(0.7); m.position.set(0, -1.1, 0.05); u.arms[0].add(m); } else { m.scale.setScalar(0.55); m.position.set(0, 0.05, 0.25); u.body.add(m); }
    return m;
  });
}
// --- host side ---
const pidOf = (id) => (id === selfId ? pid : peers.get(id)?.pid);
const gearById = (id) => crafts.gear.find((it) => it.id === id);
function giveTo(it, who, name) {
  const L = (S.gear[it.id] ||= {}); delete L.x; delete L.z; L.h = who; L.car ||= [];
  if (name && !L.car.includes(name)) L.car = [...L.car, name].slice(-5);
}
const toRack = (it) => { const L = (S.gear[it.id] ||= {}); L.h = null; delete L.x; delete L.z; };
function retire(it) {
  const log = { ...logOf(it) }; delete log.h; delete log.x; delete log.z; delete S.gear[it.id];
  evAll({ k: 'retire', id: it.id, log });
  feedAll(log.saved ? `💛 ${gearName(it, log)} broke saving ${log.saved}'s life` : `📖 ${gearName(it, log)} wore out · its story hangs on the wall`);
}
function wear(it, amount) { const L = S.gear[it.id]; if (!L) return; L.w = Math.round(((L.w || 0) + amount) * 1e4) / 1e4; if (L.w >= 1) retire(it); }
function creditKill(who, field, amount) { const it = carriedBy(who).find((x) => x.kind === 'spear'); if (it) { const L = S.gear[it.id]; L[field] = (L[field] || 0) + 1; wear(it, amount); } }
function gearAct(d, from, who) {
  const p = pidOf(from), it = gearById(d.id), has = (w, kind) => carriedBy(w).some((x) => x.kind === kind);
  if (d.k === 'gmake') {
    const def = CARVE[d.kind]; if (!GEAR[d.kind] || typeof d.bits !== 'string' || !/^[01]+$/.test(d.bits) || d.bits.length !== def.dims[0] * def.dims[1] * def.dims[2] || it) return;
    while (crafts.gear.length >= RACK) retire(onRack()[0] || crafts.gear[0]); // room for new stories
    const item = { id: String(d.id).slice(0, 24), kind: d.kind, bits: d.bits, by: who, q: clamp(d.q, 0, 1) };
    S.gear[item.id] = { h: null }; evAll({ k: 'craft', list: 'gear', item }); if (p && !has(p, d.kind)) giveTo(item, p, null);
    return feedAll(`${def.icon} ${who} carved a ${GEAR[d.kind]} · ${Math.round(item.q * 100)}%`);
  }
  if (d.k === 'gdrop') { for (const x of carriedBy(p)) { const L = S.gear[x.id]; L.h = null; L.x = d.x; L.z = d.z; feedAll(`📍 ${gearName(x)} fell with ${who}`); } return; }
  if (!it) return; const L = (S.gear[it.id] ||= {});
  if (d.k === 'gname') { const nm = String(d.name || '').trim().slice(0, 18); if (nm && it.by === who) L.nm = nm; }
  else if (d.k === 'gtake') {
    if (L.h || !p) return;
    if (L.x != null) { L.f = (L.f || 0) + 1; feedAll(`🎒 ${who} brought back ${gearName(it)}`); if (has(p, it.kind)) return toRack(it); }
    const old = carriedBy(p).find((x) => x.kind === it.kind); if (old) toRack(old);
    giveTo(it, p, who);
  } else if (d.k === 'gput') { if (L.h === p) toRack(it); }
  else if (d.k === 'ggive') {
    const to = [...peers].find(([, x]) => x.pid === d.to)?.[0] || (d.to === pid ? selfId : null);
    if (L.h !== p || !to || has(d.to, it.kind)) return;
    giveTo(it, d.to, nameOf(to)); evAll({ k: 'gift', to: d.to, by: who, what: `${CARVE[it.kind].icon} ${gearName(it)}` }); feedAll(`🎁 ${who} gave ${nameOf(to)} ${gearName(it)}`);
  } else if (d.k === 'ghit') { if (L.h === p) { L.hits = (L.hits || 0) + 1; wear(it, 1 / 30); } }
  else if (d.k === 'gsave') { if (L.h === p) { L.saved = who; retire(it); } }
}
let gearTick = 0; const trips = new Map();
function simGear(dt, R) {
  gearTick += dt; if (gearTick < 0.5) return; const step = gearTick; gearTick = 0;
  const here = [{ p: pid, n: me.name, x: me.x, z: me.z, dead: me.dead > 0 }, ...[...peers.values()].filter((p) => p.mesh && p.pid).map((p) => ({ p: p.pid, n: p.name, x: p.tx, z: p.tz, dead: p.dead }))];
  for (const it of crafts.gear) { const L = (S.gear[it.id] ||= { h: null }); if (L.h && !here.some((x) => x.p === L.h)) toRack(it); } // its carrier left, so it waits for them on the rack
  for (const q of here) {
    const r = Math.hypot(q.x, q.z), t = trips.get(q.p) || { far: 0, used: new Set() }; trips.set(q.p, t);
    if (q.dead) { trips.delete(q.p); continue; }
    if (r > R) {
      t.far = Math.max(t.far, r - R);
      for (const l of crafts.lamps) if (l.pid !== q.p && Math.hypot(l.x - q.x, l.z - q.z) < LAMP_R) t.used.add(l.id);
      const lan = isNight(S.time) && carriedBy(q.p).find((it) => it.kind === 'lantern');
      if (lan) { const L = S.gear[lan.id]; if (L.ln !== S.day) { L.ln = S.day; L.n = (L.n || 0) + 1; } wear(lan, step / 230); }
    } else {
      if (t.far > 12 && t.used.size) {
        const by = new Set(); for (const l of crafts.lamps) if (t.used.has(l.id)) { S.lamp[l.id] = (S.lamp[l.id] || 0) + 1; by.add(l.by); }
        if (by.size) feedAll(`🏮 ${[...by].join(' & ')}'s lanterns led ${q.n} home`);
      }
      trips.delete(q.p);
    }
  }
}

// ---------- comfort: the more different things a camp has, the better you rest ----------
const comforts = () => [['🏺', crafts.pots.length], ['🎨', crafts.pots.some((x) => x.paint)], ['🌼', blooming('flowers')], ['🌿', blooming('herbs')], ['🪑', crafts.tables.length], ['🦉', crafts.statues.some((x) => x.kind === 'owl')], ['🍄', crafts.statues.some((x) => x.kind === 'mushroom')], ['🏆', crafts.trophies.length], ['📖', crafts.wall.length], ['🎶', S.songDay === S.day], ['🍖', S.food >= 40]];
const comfort = () => comforts().filter(([, on]) => on).length;
const REST_T = 8, atFire = () => Math.hypot(me.x, me.z) < 5.5, rested = () => (me.rested || 0) > now();
function tickRest(dt) {
  if (!me.sit || me.dead || me.busy || !atFire()) { me.restT = 0; return; }
  const was = me.restT || 0; me.restT = was + dt; if (me.restT < REST_T) return;
  me.rested = now() + 60 + comfort() * 30; // topped up for as long as you stay
  if (was < REST_T) { did('rest'); toast('✨ Rested · stronger, faster, heals quicker'); sfx('craft'); }
}
// ---------- music by the fire: a five-note scale, so anything anyone plays fits together ----------
const SCALE = [220, 261.6, 293.7, 329.6, 392, 440, 523.3, 587.3];
const INSTR = ['🪈', '🪕', '🥁'];
const NOTE_COL = ['#ff7a5c', '#ffa64d', '#ffd24d', '#b8e05a', '#5ad6a0', '#5ab8f0', '#8f8cf5', '#e07ae0'];
const isCozy = () => started && me.sit && !me.busy && !me.dead && atFire();
let instr = 0; const rising = [], floaters = [];
function sound(inst, i, v) {
  if (muted || v <= 0.02) return;
  try {
    const f = SCALE[i];
    if (inst === 0) { tone('sine', f * 2, f * 2, 0.75, 0.2 * v); tone('triangle', f * 2.005, f * 2, 0.5, 0.05 * v); noise(0.06, 'bandpass', 2400, 0.04 * v); }
    else if (inst === 1) { tone('triangle', f, f, 1.1, 0.26 * v); tone('sine', f * 2, f * 2, 0.5, 0.08 * v); }
    else if (i < 4) { tone('sine', 150 - i * 12, 48, 0.28, 0.5 * v); noise(0.05, 'lowpass', 500, 0.2 * v); }
    else { noise(0.07 + (i - 4) * 0.03, 'bandpass', 900 + (i - 4) * 900, 0.35 * v); }
  } catch {}
}
const noteMats = NOTE_COL.map((c) => {
  const k = document.createElement('canvas'); k.width = k.height = 64; const x = k.getContext('2d');
  x.font = 'bold 54px system-ui'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillStyle = c; x.fillText('♪', 32, 34);
  return new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(k), transparent: true, depthWrite: false });
});
function playNote(i) {
  if (!isCozy()) return; const ev = { k: 'note', i, inst: instr, id: selfId };
  handleEv(ev); sendEv?.(ev); did('music');
}
let jam = 0, jamAt = 0, jamWho = new Set();
function onNote(ev) {
  lastNote = now();
  const i = clamp(ev.i | 0, 0, 7), inst = clamp(ev.inst | 0, 0, 2), m = ev.id === selfId ? me.mesh : peers.get(ev.id)?.mesh; if (!m) return;
  sound(inst, i, clamp(1 - Math.hypot(me.x, me.z) / 45, 0, 1));
  if (rising.length < 60) { const n = new THREE.Sprite(noteMats[i].clone()); n.scale.setScalar(0.45); n.position.set(m.position.x + (Math.random() - 0.5) * 0.6, 1.9, m.position.z + (Math.random() - 0.5) * 0.6); n.userData = { t: 0, ph: Math.random() * 6 }; scene.add(n); rising.push(n); }
  if (!amHost() || now() < jamAt) return;
  jamWho.add(nameOf(ev.id)); jam += jamWho.size > 1 ? 1.5 : 1; // together it builds faster
  if (jam < 32) return;
  const who = [...jamWho].join(' & '); S.morale += 2 + jamWho.size; S.songDay = S.day; jam = 0; jamWho = new Set(); jamAt = now() + 60;
  evAll({ k: 'skylights', n: Math.floor(Math.random() * 1e6) }); feedAll(`🎶 ${who} played until the lanterns rose`);
}
const skyGeo = new THREE.BoxGeometry(0.5, 0.65, 0.5);
function skylights(seed) {
  const r = mulberry32(seed | 0); // everyone sees the same ones
  for (let i = 0; i < (touch ? 24 : 40); i++) {
    const m = new THREE.Mesh(skyGeo, new THREE.MeshBasicMaterial({ color: [0xffc766, 0xffa850, 0xff8f5a, 0xffe09a][i % 4], transparent: true, fog: false })), a = r() * 6.28, d = 2 + r() * 11;
    m.position.set(Math.cos(a) * d, -1 - r() * 14, Math.sin(a) * d); m.userData = { t: 0, v: 1.1 + r() * 0.8, ph: r() * 6.28 }; scene.add(m); floaters.push(m);
  }
  if (!me.dead && Math.hypot(me.x, me.z) < wallR(S)) { me.rested = Math.max(me.rested || 0, now()) + 60; toast('🏮 What a night · rested for longer'); }
  sfx('craft');
}
function tickMusic(dt) {
  jam = Math.max(0, jam - dt * 0.35); if (!jam) jamWho.clear();
  for (let i = rising.length - 1; i >= 0; i--) { const n = rising[i], u = n.userData; u.t += dt; n.position.y += dt * 0.9; n.position.x += Math.sin(u.t * 3 + u.ph) * dt * 0.4; n.material.opacity = clamp(2 - u.t, 0, 1); if (u.t > 2) { scene.remove(n); n.material.dispose(); rising.splice(i, 1); } }
  for (let i = floaters.length - 1; i >= 0; i--) { const m = floaters[i], u = m.userData; u.t += dt; m.position.y += u.v * dt; m.position.x += Math.sin(u.t * 0.4 + u.ph) * dt * 0.35; m.position.z += Math.cos(u.t * 0.3 + u.ph) * dt * 0.3; m.rotation.y += dt * 0.3; m.visible = m.position.y > 0.3; m.material.opacity = clamp((42 - u.t) / 8, 0, 1); if (u.t > 42) { scene.remove(m); m.material.dispose(); floaters.splice(i, 1); } }
}
$('notes').innerHTML = NOTE_COL.map((c, i) => `<button data-n="${i}" style="background:${c}">${i + 1}</button>`).join('') + `<button id="instr">${INSTR[0]}</button>`;
const nextInstr = () => { instr = (instr + 1) % 3; $('instr').textContent = INSTR[instr]; };
$('notes').addEventListener('pointerdown', (e) => { const b = e.target.closest('button'); if (!b) return; e.preventDefault(); e.stopPropagation(); if (b.id === 'instr') nextInstr(); else playNote(+b.dataset.n); });

// ---------- wishes: one small next step for homebodies, one for hunters ----------
const doneWishes = new Set(readJSON('embers-did') || []);
let hintsOff = localStorage.getItem('embers-hints') === 'off';
const closest = (type) => { let b = null, bd = 1e9; for (const r of resources) if (r.type === type && now() >= r.readyAt) { const d = Math.hypot(r.x - me.x, r.z - me.z); if (d < bd) { bd = d; b = r; } } return b; };
const WISHES = [
  ['🏡', [
    ['wood', 'Chop a tree outside', () => closest('tree')],
    ['carve', 'Carve something', () => (me.inv.wood >= 2 ? stationById.carve : closest('tree'))],
    ['rest', 'Rest by the fire', () => fireStation],
    ['music', 'Sit and play a tune', () => fireStation],
    ['pot', 'Make a pot', () => (me.inv.clay >= 3 ? stationById.pottery : closest('clay'))],
    ['plant', 'Plant something in a pot', () => (me.inv.flowers || me.inv.herbs ? potSpots.find((q) => !q.pot.plant) : closest('flowers'))],
    ['gift', 'Carve a gift 🗡️ 🏮 💛', () => (me.inv.wood >= 3 ? stationById.carve : closest('tree'))],
  ]],
  ['🏹', [
    ['zombie', 'Take down a zombie', () => null],
    ['scrap', 'Bring scrap to the builders', () => (me.inv.scrap ? stationById.build : null)],
    ['rescue', 'Follow the red flare', () => (S.lost && !S.lost.by ? S.lost : null)],
    ['lamp', 'Put up a lantern outside', () => null],
    ['loot', 'Search the ruins', () => crates[0]],
    ['brute', 'Beat the Brute', () => null],
  ]],
];
const wishOf = (t) => WISHES[t][1].find(([k]) => !doneWishes.has(k));
function did(k) {
  if (doneWishes.has(k)) return; const was = WISHES.some((_, t) => wishOf(t)?.[0] === k);
  doneWishes.add(k); try { localStorage.setItem('embers-did', JSON.stringify([...doneWishes])); } catch {}
  if (was && !hintsOff) sfx('pick');
}
const DID = { pot: 'pot', carve: 'carve', plant: 'plant', lamp: 'lamp', loot: 'loot', lead: 'rescue' };
function noteDeed(m) { if (DID[m.k]) did(DID[m.k]); if (m.k === 'gmake') { did('carve'); did('gift'); } if (m.k === 'build' && m.scrap) did('scrap'); }
const marker = new THREE.Mesh(new THREE.ConeGeometry(0.28, 0.55, 4), new THREE.MeshBasicMaterial({ color: 0xffd27a, fog: false })); marker.rotation.x = Math.PI; marker.visible = false; scene.add(marker);
function tickWishes(tNow) {
  const on = started && !hintsOff && !me.busy && !me.dead && !isCozy();
  // point at the homebody step; once those are done, at the hunter one
  const w = on && (wishOf(0) || wishOf(1)), at = w && w[2](); marker.visible = !!at;
  if (at) { marker.position.set(at.x, (at.type === 'tree' ? 5.8 : at === fireStation || at.type || at.pot ? 2.6 : 3.2) + Math.sin(tNow * 0.004) * 0.2, at.z); marker.rotation.y = tNow * 0.002; }
}
function wishHTML() { return WISHES.map(([ic], t) => { const w = wishOf(t); return w ? `<span class="chip">${ic} ${w[1]}</span>` : ''; }).join(''); }
$('wishes').addEventListener('click', () => { hintsOff = true; localStorage.setItem('embers-hints', 'off'); toast('Tips hidden'); });

// ---------- lantern trails ----------
const LAMP_COST = { wood: 3, scrap: 1 };
const lampNear = (x, z, r) => crafts.lamps.some((l) => Math.hypot(l.x - x, l.z - z) < r);
const canLamp = () => started && !me.busy && !me.dead && hasNeed(LAMP_COST) && Math.hypot(me.x, me.z) > wallR(S) + 3 && Math.hypot(me.x - RUIN.x, me.z - RUIN.z) > 27 && !lampNear(me.x, me.z, 9);
function placeLamp() {
  if (!started || me.busy || me.dead) return;
  if (!hasNeed(LAMP_COST)) return toast(`A lantern needs ${costStr(LAMP_COST)}`);
  if (!canLamp()) return toast(Math.hypot(me.x, me.z) <= wallR(S) + 3 ? 'Put lanterns up outside the walls' : lampNear(me.x, me.z, 9) ? 'Too close to another lantern' : 'Not this close to the ruins');
  pay(LAMP_COST); const r2 = (v) => Math.round(v * 100) / 100; sfx('hammer');
  toHost({ k: 'lamp', x: r2(me.x + Math.sin(me.yaw) * 1.6), z: r2(me.z + Math.cos(me.yaw) * 1.6) });
}
const myLight = () => crafts.lamps.reduce((a, l) => a + (l.pid === pid ? S.lamp?.[l.id] || 0 : 0), 0);
const litKey = (r) => 'embers-lit:' + r;

// ---------- saving: every player keeps a copy of the camp in their own browser ----------
// When people meet again, the copy that has lived longest (S.age) wins.
const campKey = (r) => 'embers-camp:' + r, bagKey = (r) => 'embers-bag:' + r;
function readJSON(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }
let awayTold = false, mySave = null, offered = false, gotCrafts = false;
const packCamp = () => ({ S, crafts: JSON.parse(JSON.stringify(crafts, (k, v) => (k === 't0' ? undefined : v))) });
function adoptCamp(c) {
  S = { ...freshState(), ...c.S }; delete S.sleep; crafts = { ...noCrafts(), ...c.crafts }; craftsVer++; if (S.lost) S.lost.by = null;
  for (const p of crafts.pots) if (p.plant) delete p.plant.t0;
}
function saveCamp() {
  if (!started) return;
  try {
    localStorage.setItem(bagKey(roomLabel), JSON.stringify(me.inv));
    if (!amHost() && !gotCrafts) return;                                // don't have the whole camp yet
    if ((readJSON(campKey(roomLabel))?.S?.age || 0) > S.age) return;    // never replace a longer-lived copy
    if (awayTold) localStorage.setItem(litKey(roomLabel), myLight());
    localStorage.setItem(campKey(roomLabel), JSON.stringify({ at: Date.now(), ...packCamp() }));
  } catch (e) { console.warn('could not save the camp', e); }
}
setInterval(saveCamp, 8000);
addEventListener('pagehide', saveCamp);
document.addEventListener('visibilitychange', () => { if (document.hidden) saveCamp(); });
function savedCamps() {
  const out = [];
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith('embers-camp:')) { const c = readJSON(k); if (c?.S) out.push({ room: k.slice(12), name: c.S.name || k.slice(12), day: c.S.day, at: c.at || 0 }); } } } catch {}
  return out.sort((a, b) => b.at - a.at);
}

// ---------- networking ----------
let room = null, hostId = selfId;
const peers = new Map();       // id -> {name,color,x,z,r,hp,swing,mesh,tx,tz}
let sendP, sendW, sendAct, sendFeed, sendEv, sendChat;
const amHost = () => hostId === selfId;
// the host is whoever has been here longest, so newcomers never reset the settlement
let joinedAt = 0, clockSkew = 0;
function electHost() {
  const c = [[joinedAt, selfId], ...[...peers].map(([id, p]) => [p.j ?? Infinity, id])];
  c.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1)); hostId = c[0][1];
}

let welcomed = false;
function syncMobs(map, list, make) {
  const seen = new Set();
  for (const [i, x, z, hp, max] of list) {
    seen.add(i); let m = map.get(i);
    // a heading is set so these keep moving if this player becomes host later
    if (!m) { m = { id: i, x, z, hp, max, mesh: make(i), hitFlash: 0, wander: Math.random() * 6.28 }; map.set(i, m); }
    if (hp < m.hp) m.hitFlash = 0.2;
    Object.assign(m, { tx: x, tz: z, hp, max });
  }
  for (const [i, m] of map) if (!seen.has(i)) { scene.remove(m.mesh); map.delete(i); }
}
function startNet(roomName) {
  room = joinRoom(roomName, { hello: ({ skew, first, gap }) => {
    if (first) joinedAt += skew; // everyone counts from the server's clock, so a wrong computer clock can't steal the camp
    else if (gap > 8000) joinedAt = Date.now() + skew; // away too long: whoever stayed keeps the camp
    clockSkew = skew; electHost();
  } });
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
    Object.assign(p, { name: d.n, color: d.c, tx: d.x, tz: d.z, r: d.r, hp: d.hp, swing: d.s ? 0 : p.swing, dead: d.dead, busy: d.b, j: d.j, sit: d.st, pid: d.pid });
    p.seen = now();
    if (newJ) { const was = amHost(); electHost(); if (was && amHost()) { broadcastWorld(); sendEv({ k: 'allcrafts', crafts }, id); } }
  });
  getW((d, id) => {
    if (id !== hostId) return;
    if (mySave && !offered) { offered = true; if (mySave.S.age > d.S.age + 5) sendAct({ k: 'restore', S: mySave.S, crafts: mySave.crafts }, id); }
    S = d.S;
    syncMobs(zombies, d.z, (i) => (isBrute({ id: i }) ? makeBrute() : makeChar(0, true))); syncMobs(deer, d.d || [], makeDeer);
    if (!welcomed) { welcomed = true; pushFeed(`🪧 Welcome to ${campName()}`); }
  });
  getAct((d, id) => { if (amHost()) hostAct(d, id); });
  getFeed((d) => pushFeed(d));
  getEv((d) => handleEv(d));
}

function toHost(msg) { noteDeed(msg); if (amHost() || !sendAct) hostAct(msg, selfId); else sendAct(msg, hostId); }
function feedAll(msg) { pushFeed(msg); sendFeed?.(msg); }
function evAll(ev) { handleEv(ev); sendEv?.(ev); }
function handleEv(ev) {
  if (ev.k === 'folk') return onFolk(ev);
  if (ev.k === 'craft' && ev.list === 'folk' && lostMesh && lostId === ev.item.id) arrivedAt.set(ev.item.id, [lostMesh.position.x, lostMesh.position.z]);
  if (ev.k === 'pet') return onPet(ev);
  if (ev.k === 'kill' && ev.by === selfId) {
    sfx('kill'); did(String(ev.id).startsWith('brute-') ? 'brute' : 'zombie');
    const got = 1 + (Math.random() < 0.35 ? 1 : 0) + (isNight(S.time) ? 1 : 0);
    me.inv.scrap = Math.min(CARRY, me.inv.scrap + got);
    toast(`+${got} scrap`);
  } else if (ev.k === 'craft') {
    const list = (crafts[ev.list] ||= []); list.push(ev.item); if (list.length > CAPS[ev.list]) list.shift(); craftsVer++;
  } else if (ev.k === 'plant') {
    const pot = crafts.pots.find((x) => x.id === ev.id); if (pot) { pot.plant = { ...ev.plant, t0: now() }; craftsVer++; }
  } else if (ev.k === 'allcrafts') { 
    crafts = { ...noCrafts(), ...ev.crafts }; craftsVer++; gotCrafts = true; paintCache.clear();
    for (const p of crafts.pots) if (p.plant) delete p.plant.t0; // growth timer belongs to the sender's clock
  } else if (ev.k === 'retire') {
    const i = crafts.gear.findIndex((x) => x.id === ev.id); if (i < 0) return;
    const [it] = crafts.gear.splice(i, 1); crafts.wall.push({ ...it, log: ev.log }); if (crafts.wall.length > CAPS.wall) crafts.wall.shift(); craftsVer++;
  } else if (ev.k === 'gift') {
    if (ev.to === pid) { toast(`🎁 ${ev.by} gave you ${ev.what}`); sfx('craft'); }
  } else if (ev.k === 'note') { onNote(ev);
  } else if (ev.k === 'skylights') { skylights(ev.n);
  } else if (ev.k === 'slam') {
    startSlam(ev.x, ev.z); const b = theBrute(); if (b) b.slamAt = now();
  } else if (ev.k === 'got' && ev.to === selfId) {
    me.inv.scrap = Math.min(CARRY, me.inv.scrap + ev.scrap); toast(`+${ev.scrap} scrap`); sfx(ev.chest ? 'craft' : 'pick');
  } else if (ev.k === 'meat' && ev.by === selfId) {
    me.inv.meat = Math.min(CARRY, me.inv.meat + 2); toast('+2 meat · cook it at the campfire'); sfx('pick');
  } else if (ev.k === 'heal' && ev.to === selfId) {
    if (!me.dead) me.hp = Math.min(100, me.hp + 50); toast('🧪 +50 health'); sfx('drink');
  } else if (ev.k === 'feast') {
    if (!me.dead && Math.hypot(me.x, me.z) < wallR(S)) { me.hp = Math.min(100, me.hp + 15 + 25 * ev.q); toast('🍖 A warm meal for everyone'); sfx('store'); }
  }
}

// ---------- host simulation ----------
function nameOf(id) { return id === selfId ? me.name : peers.get(id)?.name || 'Someone'; }
const GACTS = new Set(['gmake', 'gname', 'gtake', 'gput', 'ggive', 'gdrop', 'ghit', 'gsave']);
function hostAct(d, from) {
  const who = nameOf(from); const q = clamp(d.q ?? 1, 0, 1); const pct = Math.round(q * 100);
  if (GACTS.has(d.k)) return gearAct(d, from, who);
  if (d.k === 'lead') {
    const L = S.lost; if (!L || L.by) return; L.by = pidOf(from); L.who = who; L.t = 0; return;
  }
  if (d.k === 'pet') {
    const C = (S.cat ||= { p: {}, day: 0 }), id = pidOf(from); (C.p[id] ||= { c: 0 }).c++; C.p[id].n = who;
    if (C.day !== S.day) { C.day = S.day; S.morale++; } // a happy cat cheers the camp once a day
    return evAll({ k: 'pet', by: id });
  }
  if (d.k === 'hit') {
    const z = zombies.get(d.id) || deer.get(d.id); if (!z) return;
    const kb = isBrute(z) ? 0.08 : 1.2; z.hp -= d.dmg; z.x += d.kx * kb; z.z += d.kz * kb;
    if (isBrute(z)) { (z.hitBy ||= new Set()).add(who); if (d.m) (z.hitPids ||= new Set()).add(pidOf(from)); }
    if (z.hp <= 0 && deer.has(d.id)) { scene.remove(z.mesh); deer.delete(d.id); evAll({ k: 'meat', by: from }); if (d.m) creditKill(pidOf(from), 'd', 1 / 40); }
    else if (z.hp <= 0 && isBrute(z)) {
      scene.remove(z.mesh); zombies.delete(d.id); S.kills++; S.brutes++; S.chest = true; S.bruteDay = S.day + 1; S.morale += 4;
      const by = [...z.hitBy].join(' & '); for (const w of z.hitPids || []) creditKill(w, 'b', 0.25);
      evAll({ k: 'kill', by: from, id: d.id }); evAll({ k: 'craft', list: 'trophies', item: { by, day: S.day } }); feedAll(`🏆 ${by} brought down the Brute!`);
    } else if (z.hp <= 0) { if (d.m) creditKill(pidOf(from), 'zk', 1 / 30); scene.remove(z.mesh); zombies.delete(d.id); S.kills++; evAll({ k: 'kill', by: from, id: d.id }); if (S.kills % 10 === 0) feedAll(`💀 ${S.kills} of the dead put down`); }
  } else if (d.k === 'shot') {
    S.arrows = Math.max(0, S.arrows - 1);
  } else if (d.k === 'deposit') {
    const before = S.food; S.food = Math.min(S.foodCap, S.food + d.n * 3);
    feedAll(`🫐 ${who} stored berries (+${Math.round(S.food - before)} food)`);
  } else if (d.k === 'pot') {
    const paint = paintOk(d.paint) ? d.paint : undefined;
    S.pots++; S.foodCap += Math.round(6 + q * 8); S.morale += 1 + q * 2 + (paint ? 1.5 : 0);
    evAll({ k: 'craft', list: 'pots', item: { id: selfId.slice(0, 4) + '-' + potCounter++, p: d.prof, by: who, q, shape: d.shape, paint } });
    feedAll(`🏺 ${who} made a ${paint ? 'painted ' : ''}pot · ${pct}%`);
  } else if (d.k === 'table') {
    S.tables++; S.morale += 2 + q * 4;
    evAll({ k: 'craft', list: 'tables', item: { by: who, q } });
    feedAll(`🪑 ${who} built a table · ${pct}%`);
  } else if (d.k === 'plant') {
    const pot = crafts.pots.find((x) => x.id === d.id); if (!pot || pot.plant) return;
    const flowers = d.kind === 'flowers';
    if (flowers) S.morale += 3;
    S.wet[d.id] = 1;
    evAll({ k: 'plant', id: d.id, plant: { kind: flowers ? 'flowers' : 'herbs', by: who, color: d.color | 0 } });
    feedAll(flowers ? `🌼 ${who} planted flowers in ${pot.by}'s ${pot.shape || 'pot'}` : `🌿 ${who} planted herbs — the camp heals faster`);
  } else if (d.k === 'restore') {
    if (!(d.S?.age > S.age) || !Array.isArray(d.crafts?.pots)) return;
    adoptCamp(d); evAll({ k: 'allcrafts', crafts: packCamp().crafts }); broadcastWorld(); feedAll(`📜 ${who} remembered this camp · day ${S.day}`);
  } else if (d.k === 'lamp') {
    if (!Number.isFinite(d.x) || !Number.isFinite(d.z) || lampNear(d.x, d.z, 6)) return;
    evAll({ k: 'craft', list: 'lamps', item: { id: selfId.slice(0, 4) + Date.now().toString(36), x: d.x, z: d.z, by: who, pid: pidOf(from) } });
    for (const id in S.lamp) if (!crafts.lamps.some((l) => l.id === id)) delete S.lamp[id];
    feedAll(`🏮 ${who} lit the way`);
  } else if (d.k === 'loot') {
    if (!crates[d.i] || S.loot.includes(d.i)) return;
    S.loot.push(d.i); evAll({ k: 'got', to: from, scrap: 2 });
  } else if (d.k === 'chest') {
    if (!S.chest) return; S.chest = false;
    const fresh = S.paints < PAINTS.length; if (fresh) S.paints++;
    evAll({ k: 'got', to: from, scrap: fresh ? 4 : 8, chest: true }); feedAll(fresh ? `🎨 ${who} found a new paint color for the potters` : `🔩 ${who} emptied the old chest`);
  } else if (d.k === 'water') {
    const pot = crafts.pots.find((x) => x.id === d.id); if (!pot?.plant) return;
    S.wet[d.id] = 1; feedAll(`💧 ${who} watered ${pot.plant.by}'s ${pot.plant.kind}`);
  } else if (d.k === 'cook') {
    if (d.kind === 'meat') {
      S.food = Math.min(S.foodCap, S.food + 6 + q * 14); S.morale += 1 + q;
      evAll({ k: 'feast', q }); feedAll(`🍖 ${who} cooked venison · the camp eats`);
    } else { const n = q > 0.65 ? 2 : 1; S.potions += n; feedAll(`🧪 ${who} brewed ${n} potion${n > 1 ? 's' : ''}`); }
  } else if (d.k === 'drink') {
    if (S.potions > 0) { S.potions--; evAll({ k: 'heal', to: from }); }
  } else if (d.k === 'name') {
    const nm = String(d.name || '').trim().slice(0, 22); if (nm) { S.name = nm; feedAll(`🪧 ${who} named this place ${nm}`); }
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

let wetTick = 0;
function simPlants(dt) {
  wetTick += dt; if (wetTick < 2) return; const step = wetTick / DRY; wetTick = 0;
  const wet = {};
  for (const p of crafts.pots) if (p.plant) {
    const was = wetOf(p); wet[p.id] = Math.max(0, Math.round((was - step) * 1e4) / 1e4);
    if (was > 0 && wet[p.id] === 0) feedAll(`🥀 ${p.plant.by}'s ${p.plant.kind} need water`);
  }
  S.wet = wet;
}
function simDeer(dt, R, people) {
  if (deer.size < 5 && Math.random() < dt * 0.4) {
    const a = Math.random() * 6.28, r = R + 14 + Math.random() * 30, id = 'd' + selfId.slice(0, 4) + (zid++);
    deer.set(id, { id, x: Math.cos(a) * r, z: Math.sin(a) * r, hp: 22, max: 22, mesh: makeDeer(), wander: a, hitFlash: 0, scared: 0 });
  }
  for (const d of deer.values()) {
    let near = null, nd = 9; for (const p of people) { const q = Math.hypot(p.x - d.x, p.z - d.z); if (q < nd) { nd = q; near = p; } }
    if (near || d.hp < (d.seenHp ?? d.hp)) d.scared = 2;
    d.seenHp = d.hp;
    if (near) d.wander = Math.atan2(d.z - near.z, d.x - near.x);
    d.scared = (d.scared || 0) - dt; d.wander += (Math.random() - 0.5) * dt * 2;
    const sp = d.scared > 0 ? 6.8 : Math.sin(simLast / 2500 + d.wander) > 0.2 ? 1.2 : 0; // bolts slower than a sprint, else grazes
    d.x += Math.cos(d.wander) * sp * dt; d.z += Math.sin(d.wander) * sp * dt;
    const r = Math.hypot(d.x, d.z), lo = R + 2, hi = 95;
    if (r < lo || r > hi) { const k = (r < lo ? lo : hi) / r; d.x *= k; d.z *= k; d.wander = Math.atan2(d.z, d.x) + (r < lo ? 0 : Math.PI); }
    d.tx = d.x; d.tz = d.z;
  }
}
function simBrute(dt, people, nPlayers) {
  let b = theBrute();
  if (!b) {
    if (S.day < S.bruteDay || people.some((p) => Math.hypot(p.x - RUIN.x, p.z - RUIN.z) < 30)) return; // never appears on top of someone
    const max = 380 + 160 * (nPlayers - 1) + 40 * Math.min(S.brutes, 8), id = 'brute-' + selfId.slice(0, 4) + (zid++);
    b = { id, x: RUIN.x, z: RUIN.z, hp: max, max, mesh: makeBrute(), wander: 0, hitFlash: 0 }; zombies.set(id, b); S.loot = []; S.chest = false;
    return;
  }
  let near = null, nd = 18;
  for (const p of people) { const d = Math.hypot(p.x - b.x, p.z - b.z); if (d < nd && Math.hypot(p.x - RUIN.x, p.z - RUIN.z) < 26) { nd = d; near = p; } }
  b.cd = (b.cd ?? 1) - dt; b.wind = (b.wind || 0) - dt;
  if (b.wind <= 0) {
    if (near && nd < 3.6 && b.cd <= 0) { b.wind = BRUTE_WIND + 0.35; b.cd = 2.9; evAll({ k: 'slam', x: Math.round(b.x * 100) / 100, z: Math.round(b.z * 100) / 100 }); }
    else {
      const gx = near ? near.x : RUIN.x, gz = near ? near.z : RUIN.z, dx = gx - b.x, dz = gz - b.z, d = Math.hypot(dx, dz);
      if (d > (near ? 2.2 : 0.5)) { const sp = near ? 4.1 : 2; b.x += dx / d * sp * dt; b.z += dz / d * sp * dt; }
    }
  }
  if (!near) { b.hp = Math.min(b.max, b.hp + dt * 25); if (b.hp === b.max) b.hitBy = b.hitPids = null; } // walk away and it recovers
  b.tx = b.x; b.tz = b.z;
}
let foodTick = 0, lastBroadcast = 0;
let lastNote = -99, sleepT = 0;
function hostSim(dt) {
  const wasNight = isNight(S.time);
  // when everyone rests by the fire (and nobody is playing music), the night hurries past
  const folk = [{ x: me.x, z: me.z, sit: me.sit && !me.busy, dead: me.dead > 0 }, ...[...peers.values()].filter((p) => p.mesh).map((p) => ({ x: p.tx, z: p.tz, sit: p.sit && !p.busy, dead: p.dead }))];
  const abed = folk.filter((p) => p.sit && !p.dead && Math.hypot(p.x, p.z) < 5.5).length;
  sleepT = wasNight && abed === folk.length && now() - lastNote > 12 ? sleepT + dt : 0;
  S.sleep = [abed, folk.length, sleepT > 4 ? 1 : 0];
  S.time += dt * (S.sleep[2] ? 10 : 1) / CYCLE; S.age += dt;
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
    const e = [...zombies].find(([, z]) => !isBrute(z) && Math.hypot(z.x, z.z) > R + 12);
    if (e) { scene.remove(e[1].mesh); zombies.delete(e[0]); }
  }
  // only players OUTSIDE the walls are prey
  const prey = [];
  if (!me.dead && Math.hypot(me.x, me.z) > R + 0.5) prey.push({ x: me.x, z: me.z, lit: !!mine('lantern') });
  for (const p of peers.values()) if (p.mesh && !p.dead && Math.hypot(p.tx, p.tz) > R + 0.5) prey.push({ x: p.tx, z: p.tz, lit: carriedBy(p.pid).some((it) => it.kind === 'lantern') });
  simPlants(dt); simDeer(dt, R, prey); simBrute(dt, prey, nPlayers); simGear(dt, R);
  simFolk(dt, R, prey);
  const hunted = prey.filter((p) => !lampNear(p.x, p.z, LAMP_R - 1)); // standing in lantern light is safe
  const speed = (night ? 3.0 : 2.0) + Math.min(S.day * 0.08, 1.2);
  for (const z of zombies.values()) {
    if (isBrute(z)) continue;
    let best = null, bd = night ? 22 : 12;
    for (const p of hunted) { const d = Math.hypot(p.x - z.x, p.z - z.z) * (p.lit ? 1.8 : 1); if (d < bd) { bd = d; best = p; } }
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
    for (const l of crafts.lamps) { const lx = z.x - l.x, lz = z.z - l.z, ld = Math.hypot(lx, lz) || 0.01; if (ld < LAMP_R) { z.x = l.x + lx / ld * LAMP_R; z.z = l.z + lz / ld * LAMP_R; z.wander = Math.atan2(lz, lx); } }
    z.tx = z.x; z.tz = z.z;
  }
  const zs = [...zombies.values()];
  for (let i = 0; i < zs.length; i++) for (let j = i + 1; j < zs.length; j++) {
    const a = zs[i], b = zs[j]; if (isBrute(a) || isBrute(b)) continue; const dx = b.x - a.x, dz = b.z - a.z, d = Math.hypot(dx, dz);
    if (d < 0.8 && d > 0.001) { const push = (0.8 - d) / 2; a.x -= dx / d * push; a.z -= dz / d * push; b.x += dx / d * push; b.z += dz / d * push; }
  }
}
function broadcastWorld() {
  if (!sendW) return;
  const zr = (n) => Math.round(n * 100) / 100;
  const pack = (m) => [...m.values()].map((z) => [z.id, zr(z.x), zr(z.z), Math.round(z.hp), z.max]);
  sendW({ S, z: pack(zombies), d: pack(deer) });
}
let simLast = performance.now(), lastSendP = 0;
let lastP = '', lastPT = 0;
function netTick() {
  const t = performance.now(), away = t - simLast > 8000; const dt = Math.min((t - simLast) / 1000, 1); simLast = t;
  if (!started) return;
  if (away && peers.size) { joinedAt = Date.now() + clockSkew; for (const p of peers.values()) p.seen = now(); electHost(); } // this device slept, so others carried on
  for (const [id, p] of peers) if (p.mesh && now() - (p.seen ?? now()) > 8) { scene.remove(p.mesh); pushFeed(`👋 ${p.name} left.`); peers.delete(id); electHost(); }
  if (amHost()) { hostSim(dt); if (t - lastBroadcast > 100) { lastBroadcast = t; broadcastWorld(); } }
  if (sendP && t - lastSendP > 100) {
    lastSendP = t;
    const mine = { n: me.name, c: me.color, x: Math.round(me.x * 100) / 100, z: Math.round(me.z * 100) / 100, r: Math.round(me.r * 100) / 100, hp: Math.round(me.hp), s: me.swing < 0.15, dead: me.dead > 0, b: !!me.busy, j: joinedAt, st: me.sit, pid }, same = JSON.stringify(mine);
    if (same !== lastP || t - lastPT > 1000) { lastP = same; lastPT = t; sendP(mine); } // standing still sends once a second
  }
}
try { // a worker's timer keeps its pace when the tab is in the background, so the host's camp doesn't stall
  const w = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 50)'], { type: 'text/javascript' }))); w.onmessage = netTick;
} catch { setInterval(netTick, 50); }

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
  if (me.busy) { if (e.code === 'Escape') endBusy(false); else { if (e.code === 'KeyE') e.preventDefault(); me.busy.key?.(e); } return; }
  if (e.code === 'Enter') { e.preventDefault(); openChat(); return; }
  if (!e.repeat && /^Digit[1-9]$/.test(e.code) && isCozy()) { if (e.code === 'Digit9') nextInstr(); else playNote(+e.code[5] - 1); return; }
  if (e.code === 'KeyQ' && !e.repeat) drink();
  if (e.code === 'KeyL' && !e.repeat) placeLamp();
  if (e.code === 'KeyC' && !e.repeat) me.sit = !me.sit;
  if (e.code === 'KeyE' && !e.repeat) { e.preventDefault(); interact(); } // or the E lands in the naming box
  if (e.code === 'Space') { e.preventDefault(); attack(); }
  if (e.code === 'Tab') { e.preventDefault(); $('controls').style.display = 'block'; }
  if (e.code === 'KeyM') { muted = !muted; toast(muted ? '🔇 Muted' : '🔊 Sound on'); }
});
addEventListener('keyup', (e) => { keys.delete(e.code); me.busy?.keyup?.(e); if (e.code === 'Tab') $('controls').style.display = 'none'; });
addEventListener('blur', () => { keys.clear(); resetTouch(); });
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

// ---------- touch: left thumb walks, right thumb looks, buttons act ----------
const joy = { id: null, x: 0, y: 0, ox: 0, oy: 0 }; let lookT = null, craftT = null;
function resetTouch() { joy.id = null; joy.x = joy.y = 0; lookT = craftT = drag = null; $('nub').style.transform = ''; $('stick').style.cssText = ''; }
const setNDC = (t) => mouseNDC.set((t.clientX / innerWidth) * 2 - 1, -(t.clientY / innerHeight) * 2 + 1);
canvas.addEventListener('touchstart', (e) => {
  e.preventDefault(); if (!touch) setTouch(); if (!started) return;
  if (document.activeElement === $('chat')) closeChat();
  for (const t of e.changedTouches) {
    if (me.busy) { if (craftT === null) { craftT = t.identifier; setNDC(t); me.busy.down?.({ button: 0, clientX: t.clientX }); } continue; }
    if (joy.id === null && t.clientX < innerWidth * 0.45 && t.clientY > innerHeight * 0.35) {
      Object.assign(joy, { id: t.identifier, ox: t.clientX, oy: t.clientY }); $('stick').style.cssText = `left:${t.clientX - 55}px;top:${t.clientY - 55}px;bottom:auto;opacity:1`;
    } else if (!lookT) lookT = { id: t.identifier, x: t.clientX, y: t.clientY, moved: 0 };
  }
}, { passive: false });
canvas.addEventListener('touchmove', (e) => {
  e.preventDefault();
  for (const t of e.changedTouches) {
    if (t.identifier === craftT) { setNDC(t); me.busy?.move?.({ clientX: t.clientX }); }
    else if (t.identifier === joy.id) {
      let dx = (t.clientX - joy.ox) / 48, dy = (t.clientY - joy.oy) / 48; const l = Math.hypot(dx, dy); if (l > 1) { dx /= l; dy /= l; }
      joy.x = dx; joy.y = dy; $('nub').style.transform = `translate(${dx * 38}px,${dy * 38}px)`;
    } else if (lookT && t.identifier === lookT.id) {
      const dx = t.clientX - lookT.x, dy = t.clientY - lookT.y; lookT.x = t.clientX; lookT.y = t.clientY; lookT.moved += Math.abs(dx) + Math.abs(dy);
      me.yaw -= dx * 0.007; me.pitch = clamp(me.pitch + dy * 0.005, -0.25, 1.1);
      if (lookT.moved > 8) mouseNDC.set(9, 9); // looking around hides the "who made this" note
    }
  }
}, { passive: false });
function touchEnd(e) {
  for (const t of e.changedTouches) {
    if (t.identifier === craftT) { craftT = null; me.busy?.up?.({ button: 0 }); }
    else if (t.identifier === joy.id) { joy.id = null; joy.x = joy.y = 0; $('nub').style.transform = ''; $('stick').style.cssText = ''; }
    else if (lookT && t.identifier === lookT.id) { if (lookT.moved <= 8) setNDC(t); lookT = null; } // a tap on something shows its maker
  }
}
canvas.addEventListener('touchend', touchEnd); canvas.addEventListener('touchcancel', touchEnd);
const press = (id, fn) => $(id).addEventListener('pointerdown', (e) => { e.preventDefault(); if (started) fn(); });
press('bHit', () => attack()); press('bBow', () => shoot()); press('bPot', () => drink()); press('bLamp', () => placeLamp());
press('bSit', () => { if (!me.busy) me.sit = !me.sit; }); press('bMute', () => { muted = !muted; $('bMute').textContent = muted ? '🔇' : '🔊'; });
for (const [id, fn] of [['bUse', () => interact()], ['bChat', () => openChat()]]) $(id).addEventListener('click', () => started && fn()); // real clicks, so phones allow the keyboard
press('actDone', () => { if (me.busy?.t > 0.4) endBusy(true); }); press('actLeave', () => endBusy(false)); press('actH', () => me.busy?.key?.({ code: 'KeyH' }));
for (const [id, code] of [['actL', 'KeyA'], ['actR', 'KeyD']]) { press(id, () => keys.add(code)); for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) $(id).addEventListener(ev, () => keys.delete(code)); }
$('miniCanvas').addEventListener('pointerdown', (e) => { e.preventDefault(); me.busy?.down?.({ button: 0 }); });

function attack() {
  if (!started || me.dead || me.swingCd > 0 || me.busy) return;
  me.swing = 0; me.swingCd = 0.45; sfx('swing');
  const fx = Math.sin(me.r), fz = Math.cos(me.r), sp = mine('spear');
  for (const z of huntable()) {
    const dx = z.x - me.x, dz = z.z - me.z, d = Math.hypot(dx, dz);
    if (d < (isBrute(z) ? 3.8 : 2.9) && (dx * fx + dz * fz) / (d || 1) > 0.35) { toHost({ k: 'hit', id: z.id, m: 1, dmg: (12 + S.arms * 4 + (sp ? 4 + 8 * sp.q : 0)) * (rested() ? 1.2 : 1), kx: dx / d, kz: dz / d }); z.hitFlash = 0.2; sfx('hit'); }
  }
}
// arrows: a shared stock the carvers fill up
const flying = [];
const arrowGeo = new THREE.CylinderGeometry(0.025, 0.025, 0.9, 4); arrowGeo.rotateX(Math.PI / 2);
function shoot() {
  if (!started || me.busy || me.dead || me.swingCd > 0) return;
  if (S.arrows <= 0) return toast('No arrows — carve some at the stump');
  me.swingCd = 0.6; if (!amHost()) S.arrows--; toHost({ k: 'shot' }); sfx('shoot'); // the host counts its own shot in hostAct
  const dir = new V3(); camera.getWorldDirection(dir);
  const origin = new V3(me.x, 1.4, me.z);
  // aim along the camera ray; find the nearest zombie it passes close to
  let hit = null, best = 40; const assist = touch ? 1.7 : 0.9; // thumbs get a little help
  for (const z of huntable()) {
    const big = isBrute(z), c = new V3(z.x, big ? 2.2 : 1.1, z.z); const t = c.clone().sub(camera.position).dot(dir);
    if (t < 0 || t > 45) continue;
    const off = camera.position.clone().addScaledVector(dir, t).distanceTo(c);
    const dd = Math.hypot(z.x - me.x, z.z - me.z);
    if (off < assist + (big ? 0.9 : 0) && dd < best) { best = dd; hit = z; }
  }
  const end = hit ? new V3(hit.x, isBrute(hit) ? 2.2 : 1.2, hit.z) : camera.position.clone().addScaledVector(dir, 40);
  const m = new THREE.Mesh(arrowGeo, mat(0xd9c39a)); m.position.copy(origin); m.lookAt(end); scene.add(m);
  flying.push({ m, from: origin, to: end, t: 0, dur: origin.distanceTo(end) / 45 });
  if (hit) { const d = Math.hypot(hit.x - me.x, hit.z - me.z) || 1; toHost({ k: 'hit', id: hit.id, dmg: (22 + S.arms * 4) * (rested() ? 1.2 : 1), kx: (hit.x - me.x) / d, kz: (hit.z - me.z) / d }); hit.hitFlash = 0.2; }
}

function hurt(dmg) {
  const c = mine('charm');
  if (c) {
    dmg *= 0.85 - 0.2 * c.q;
    if (me.hp - dmg <= 0) { me.hp = 35; me.lastHurt = now(); toast(`💛 ${gearName(c)} saved your life`); sfx('craft'); toHost({ k: 'gsave', id: c.id }); if (S.gear[c.id]) S.gear[c.id].h = null; return; }
    toHost({ k: 'ghit', id: c.id });
  }
  me.hp -= dmg; me.lastHurt = now(); sfx('hurt');
  if (me.hp <= 0) { toHost({ k: 'gdrop', x: Math.round(me.x * 10) / 10, z: Math.round(me.z * 10) / 10 }); me.rested = 0; me.hp = 0; me.dead = 4; me.inv = emptyInv(); me.sit = false; endBusy(false); feedAll(`☠️ ${me.name} was overrun`); }
}
function drink() {
  if (!started || me.dead || now() < (me.drinkAt || 0)) return;
  if (me.hp >= 99) return toast('Already healthy');
  if (S.potions <= 0) return toast('No potions · brew some at the campfire');
  me.drinkAt = now() + 1; toHost({ k: 'drink' });
}

// ---------- interaction / gathering ----------
function nearest() {
  let best = null, bd = 2.8;
  for (const r of resources) { const d = Math.hypot(r.x - me.x, r.z - me.z) - (r.type === 'tree' ? 0.4 : 0.6); if (d < bd) { bd = d; best = { kind: 'res', r }; } }
  { const d = Math.hypot(POND.x - me.x, POND.z - me.z) - POND.r; if (me.inv.water < BUCKET && d < Math.min(bd, 1.5)) { bd = Math.max(d, 0.5); best = { kind: 'pond' }; } }
  crates.forEach((c, i) => { if (S.loot.includes(i)) return; const d = Math.hypot(c.x - me.x, c.z - me.z) - 0.6; if (d < bd) { bd = d; best = { kind: 'crate', i }; } });
  if (S.chest || theBrute()) { const d = Math.hypot(chest.x - me.x, chest.z - me.z) - 0.8; if (d < bd) { bd = d; best = { kind: 'chest' }; } }
  for (const s of stations) {
    if (s.id === 'fire' && !me.inv.meat && me.inv.herbs < 2) continue; // only a station when you have something to cook
    const d = Math.hypot(s.x - me.x, s.z - me.z) - (s.id === 'store' ? 2.2 : s.id === 'fire' ? 0.8 : 1.4); if (d < bd) { bd = d; best = { kind: 'st', s }; } }
  for (const sp of potSpots) { if (sp.pot.plant ? wetOf(sp.pot) > 0.6 : !(me.inv.flowers || me.inv.herbs)) continue; const d = Math.hypot(sp.x - me.x, sp.z - me.z) - 0.6; if (d < bd) { bd = d; best = { kind: 'pot', sp }; } }
  for (const it of dropped()) { const L = logOf(it), d = Math.hypot(L.x - me.x, L.z - me.z) - 0.5; if (d < bd) { bd = d; best = { kind: 'drop', it }; } }
  const catD = cat.visible && now() - (me.petAt ?? -99) > 15 ? Math.hypot(cat.position.x - me.x, cat.position.z - me.z) : 99; if (catD < 1.3) return { kind: 'cat' };
  if (S.lost && !S.lost.by && Math.hypot(S.lost.x - me.x, S.lost.z - me.z) < 2.8) return { kind: 'lost' };
  if (!best || !promptText(best).startsWith('[E] ')) { // a chat beats a station you can't use yet
    if (!me.sit) for (const f of crafts.folk) { const g = folk.get(f.id); if (g && now() - (g.userData.said ?? -99) > 12 && Math.hypot(g.position.x - me.x, g.position.z - me.z) < 2) return { kind: 'folk', f }; }
  }
  if (!best) { // hand something over, when nothing else is in reach
    const bag = carriedBy(pid);
    if (bag.length) for (const p of peers.values()) { if (!p.mesh || !p.pid || p.dead || Math.hypot(p.x - me.x, p.z - me.z) > 2.4) continue; const theirs = carriedBy(p.pid), it = bag.find((x) => !theirs.some((y) => y.kind === x.kind)); if (it) return { kind: 'give', it, p }; }
    if (catD < 2.2) return { kind: 'cat' };
    if (atFire() && !me.sit && ((me.rested || 0) < now() + 30 || isNight(S.time))) best = { kind: 'rest' };
  }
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
const ICON = { wood: '🪵', clay: '🟤', berries: '🫐', flowers: '🌼', herbs: '🌿', water: '💧', meat: '🥩', scrap: '🔩' };
const costStr = (n) => Object.entries(n).map(([k, v]) => `${v}${ICON[k]}`).join(' ');
function promptText(t) {
  if (!t) return '';
  if (t.kind === 'res') { const r = t.r, def = RES_DEF[r.type]; if (now() < r.readyAt) return ''; return `[E] ${def.verb}`; }
  if (t.kind === 'drop') return `[E] Pick up ${gearName(t.it)}`;
  if (t.kind === 'give') return `[E] Give ${CARVE[t.it.kind].icon} to ${t.p.name}`;
  if (t.kind === 'lost') return `[E] Lead ${S.lost?.name} home`;
  if (t.kind === 'folk') return `[E] Talk to ${t.f.name}`;
  if (t.kind === 'cat') return '[E] Pet Soot';
  if (t.kind === 'rest') return '[E] Rest by the fire';
  if (t.kind === 'crate') return '[E] Search';
  if (t.kind === 'chest') return S.chest ? '[E] Open the chest' : 'Locked · beat the Brute';
  if (t.kind === 'pond') return '[E] Fill bucket';
  if (t.kind === 'pot' && t.sp.pot.plant) return me.inv.water ? `[E] Water the ${t.sp.pot.plant.kind}` : 'Thirsty · bring 💧 from the pond';
  if (t.kind === 'pot') return `[E] Plant ${me.inv.flowers ? '🌼' : '🌿'} in ${t.sp.pot.by}'s ${t.sp.pot.shape || 'pot'}`;
  const s = t.s;
  if (s.id === 'fire') return '[E] Cook';
  if (s.id === 'rack') return '[E] Gift rack';
  if (s.id === 'sign') return '[E] Name this place';
  if (s.id === 'store') return me.inv.berries ? '[E] Store berries' : 'Storehouse · bring 🫐';
  if (s.id === 'carve') return me.inv.wood >= 2 ? '[E] Carve' : 'Carving · bring 🪵';
  if (s.id === 'build') { const n = expandNeed(S.level); return `${me.inv.wood || me.inv.scrap ? '[E] ' : ''}Grow the walls · ${S.exWood}/${n.wood}🪵 ${S.exScrap}/${n.scrap}🔩`; }
  const rc = RECIPES[s.id];
  return hasNeed(rc.need) ? `[E] ${rc.title}` : `${s.label} · ${costStr(rc.need)}`;
}
function interact() {
  if (!started || me.dead) return;
  const t = nearest(); if (!t) return;
  if (t.kind === 'drop') { sfx('pick'); return toHost({ k: 'gtake', id: t.it.id }); }
  if (t.kind === 'give') return toHost({ k: 'ggive', id: t.it.id, to: t.p.pid });
  if (t.kind === 'lost') { sfx('craft', 0.6); return toHost({ k: 'lead' }); }
  if (t.kind === 'folk') { folk.get(t.f.id).userData.said = now(); return folkSay(t.f); }
  if (t.kind === 'cat') { me.petAt = now(); return toHost({ k: 'pet' }); }
  if (t.kind === 'rest') { me.sit = true; return; }
  if (t.kind === 'crate') { if (me.inv.scrap >= CARRY) return toast("Can't carry more scrap"); return toHost({ k: 'loot', i: t.i }); }
  if (t.kind === 'chest') return S.chest ? toHost({ k: 'chest' }) : toast('Beat the Brute first');
  if (t.kind === 'pond') { me.inv.water = BUCKET; toast('💧 Bucket filled'); sfx('water'); return; }
  if (t.kind === 'pot' && t.sp.pot.plant) {
    if (!me.inv.water) return toast('Fetch water from the pond');
    me.inv.water--; (S.wet ||= {})[t.sp.pot.id] = 1; toHost({ k: 'water', id: t.sp.pot.id }); sfx('water');
    for (let i = 0; i < 14; i++) spawnChip(new V3(t.sp.x + (Math.random() - 0.5) * 0.5, 1.2, t.sp.z + (Math.random() - 0.5) * 0.5), dropMat);
    return;
  }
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
      r.hits = 0; r.readyAt = now() + def.regrow; r.full = false; drawRes(r);
      me.inv[def.gives] = Math.min(CARRY, me.inv[def.gives] + def.amt); if (def.gives === 'wood') did('wood'); toast(`+${def.amt} ${def.gives}`);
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
  if (s.id === 'fire') return cookMenu(s);
  if (s.id === 'rack') return rackMenu(s);
  if (s.id === 'sign') return openChat('name');
  if (s.id === 'carve') return carveMenu(s);
  if (s.id === 'pottery') return hasNeed(RECIPES.pottery.need) ? startPottery(s) : toast('Need 3 clay (by the pond)');
  const rc = RECIPES[s.id]; if (!hasNeed(rc.need)) return toast(`Need ${needStr(rc.need)}`);
  if (s.id === 'forge') startForge(s, rc); else startHammer(s, rc);
}

// ---------- stations: first-person crafting ----------
// the camera leaves the shoulder and sits down at the station
function fpPose(s, lookY, dist, camY) {
  const d = Math.hypot(s.x, s.z) || 1; const dx = -s.x / d, dz = -s.z / d;
  return { pos: new V3(s.x + dx * dist, camY, s.z + dz * dist), look: new V3(s.x, lookY, s.z), sit: [s.x + dx * (dist + 0.3), s.z + dz * (dist + 0.3)] };
}
function openPanel(title, hint, { canvas: showCanvas = false, done = false, turn = false, touchHint = '' } = {}) {
  $('mini').style.display = 'block'; $('miniTitle').textContent = title; $('miniHint').textContent = touch ? touchHint : hint;
  $('actDone').style.display = done ? '' : 'none'; for (const id of ['actL', 'actR', 'actH']) $(id).style.display = turn ? '' : 'none';
  setHTML('miniInfo', ''); $('miniBtns').innerHTML = ''; $('miniCanvas').style.display = showCanvas ? 'block' : 'none';
}
function beginBusy(g) {
  document.exitPointerLock?.(); $('controls').style.display = 'none'; keys.clear(); resetTouch();
  me.busy = g; g.t = 0;
  if (g.pose) { me.x = g.pose.sit[0]; me.z = g.pose.sit[1]; me.r = Math.atan2(g.s.x - me.x, g.s.z - me.z); }
}
function endBusy(ok) {
  const g = me.busy; if (!g) return;
  if (ok && g.finish) g.finish();
  g.cleanup?.(); me.busy = null; $('mini').style.display = 'none';
  me.yaw = me.r; // keep looking the same way when you stand up
  if (ok) g.next?.();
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
  openPanel(`Pottery · ${shape}`, 'Hold click and trace the dotted line · E done · Esc leave', { done: true, touchHint: 'Drag along the dotted line' });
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
    setHTML('miniInfo', `<b>${Math.round(score() * 100)}%</b>`);
  };
  g.finish = () => {
    const q = score(); pay(RECIPES.pottery.need);
    if (q < 0.15) toast('It collapsed…');
    else { sfx('craft'); g.next = () => startPainting(s, { q, shape, prof: prof.map((r) => Math.round(r * 100) / 100) }); }
  };
  g.cleanup = () => { scene.remove(clay, ghost, hand); clay.geometry.dispose(); s.lump.visible = true; };
  beginBusy(g);
}

// --- painting: hold the brush still and the turning pot draws the line for you ---
function startPainting(s, pot) {
  const cells = new Array(PW * PH).fill('.'), tex = paintTexture(cells, '#c27a50'), base = new V3(s.x, 0.9, s.z);
  const clay = new THREE.Mesh(potGeo(pot.prof), mat(0xffffff, { map: tex, side: THREE.DoubleSide, flatShading: false })); clay.position.copy(base); clay.castShadow = true;
  const brush = new THREE.Group(), tipMat = mat(0xffffff), tipM = new THREE.Mesh(new THREE.ConeGeometry(0.022, 0.07, 8), tipMat); tipM.rotation.x = -Math.PI / 2; tipM.position.z = 0.035; brush.add(tipM);
  const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.016, 0.35, 8), mat(0x8a6a42)); handle.rotation.x = Math.PI / 2; handle.position.z = 0.24; brush.add(handle); brush.visible = false;
  scene.add(clay, brush); s.lump.visible = false;
  const g = { type: 'painting', s, pose: fpPose(s, 1.15, 1.45, 1.55), color: 0, spin: true, last: null };
  openPanel('Paint it', 'Hold click to paint · Space stop the wheel · E done', { done: true, touchHint: 'Hold to paint' });
  $('miniBtns').innerHTML = `<div class="paints">${PAINTS.map((c, i) => `<button data-i="${i}" style="background:${c}">${i < S.paints ? '' : '🔒'}</button>`).join('')}<button id="pSpin">⏸</button><button id="pClear">↺</button></div>`;
  const pick = (i) => {
    if (i >= S.paints) return toast('🔒 Hunters can find this color in the ruins');
    g.color = i; tipMat.color.set(PAINTS[i]); $('miniBtns').querySelectorAll('[data-i]').forEach((b) => b.classList.toggle('sel', +b.dataset.i === i));
  };
  const spin = () => { g.spin = !g.spin; $('pSpin').textContent = g.spin ? '⏸' : '▶'; };
  $('miniBtns').querySelectorAll('[data-i]').forEach((b) => (b.onclick = () => { pick(+b.dataset.i); b.blur(); }));
  $('pSpin').onclick = (e) => { spin(); e.currentTarget.blur(); }; $('pClear').onclick = (e) => { cells.fill('.'); redraw(); e.currentTarget.blur(); };
  const redraw = () => { drawPaint(tex.userData.ctx, cells, '#c27a50'); tex.needsUpdate = true; };
  pick(0);
  g.down = (e) => { if (e.button === 0) { g.held = true; g.last = null; } };
  g.up = () => { g.held = false; };
  g.key = (e) => { if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) spin(); } else if (/^Digit[1-8]$/.test(e.code)) pick(+e.code[5] - 1); else if (finishKey(e, g)) endBusy(true); };
  const at = new THREE.Vector2(), q = new THREE.Quaternion(), fwd = new V3(0, 0, 1);
  const dab = (x, y, turn) => { // paint where this screen point touches the pot
    clay.rotation.y = turn; clay.updateMatrixWorld(); ray.setFromCamera(at.set(x, y), camera); const h = ray.intersectObject(clay)[0]; if (!h) return null;
    if (g.held) { const r = clamp(Math.floor(h.uv.y * PH), 1, PH - 1), c = Math.floor(h.uv.x * PW); for (const k of [0, 1]) cells[r * PW + (c + k) % PW] = String(g.color); }
    return h;
  };
  g.tick = (dt) => {
    const from = clay.rotation.y, to = from + (g.spin ? dt * 1.8 : 0), prev = g.last || mouseNDC, steps = g.held ? 6 : 1; let h;
    for (let i = 1; i <= steps; i++) { const t = i / steps; h = dab(lerp(prev.x, mouseNDC.x, t), lerp(prev.y, mouseNDC.y, t), lerp(from, to, t)); } // fill gaps on quick strokes
    s.spin.rotation.y = clay.rotation.y; g.last = mouseNDC.clone(); if (g.held) redraw();
    brush.visible = !!h; if (h) { brush.position.copy(h.point); brush.quaternion.copy(q.setFromUnitVectors(fwd, tmp.copy(camera.position).sub(h.point).normalize())); }
  };
  // leaving early keeps the pot too, with whatever is on it
  g.cleanup = () => { toHost({ k: 'pot', ...pot, paint: cells.join('') }); sfx('craft'); scene.remove(clay, brush); clay.geometry.dispose(); tex.dispose(); s.lump.visible = true; };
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
function rackMenu(s) {
  const g = { type: 'menu', s, pose: fpPose(s, 1.5, 3.4, 1.9) }, rows = [...carriedBy(pid).map((it) => ['gput', 'Hang up', it]), ...onRack().map((it) => ['gtake', 'Take', it])];
  openPanel('🎁 Gift rack', 'Esc leave'); if (!rows.length) setHTML('miniInfo', 'Empty · carve a 🗡️ 🏮 or 💛 at the stump');
  $('miniBtns').innerHTML = rows.map(([, verb, it], i) => `<button data-i="${i}">${verb} ${CARVE[it.kind].icon} ${esc(gearName(it))} <small>${esc(deeds(it) || 'no story yet')}</small></button>`).join('');
  const pick = (i) => { if (!rows[i]) return; toHost({ k: rows[i][0], id: rows[i][2].id }); sfx('pick'); endBusy(true); };
  $('miniBtns').querySelectorAll('button').forEach((b) => (b.onclick = () => pick(+b.dataset.i)));
  g.key = (e) => { const i = parseInt(e.key, 10) - 1; if (i >= 0) pick(i); };
  beginBusy(g);
}
const chips = [];
const chipGeo = new THREE.BoxGeometry(0.025, 0.012, 0.035), chipMat = mat(0xe3c18b);
const dropMat = mat(0x6fc3ff), sparkMat = new THREE.MeshBasicMaterial({ color: 0xffc040 });
function spawnChip(p, material = chipMat) {
  const m = new THREE.Mesh(chipGeo, material); if (material === dropMat) m.scale.setScalar(2); m.position.copy(p);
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
  openPanel(`${def.icon} ${def.label}`, 'Hold click to cut · A/D turn · H guide · E done · Esc leave', { done: true, turn: true, touchHint: 'Drag to cut' });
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
    setHTML('miniInfo', `<b>${Math.round(sc.q * 100)}%</b>`);
  };
  g.finish = () => {
    pay(def.cost); const { q } = score();
    if (q < 0.1) return toast('Firewood…');
    const bits = Array.from(alive).join(''); sfx('craft');
    if (!GEAR[kind]) return toHost({ k: 'carve', kind, q, bits });
    const id = selfId.slice(0, 4) + Date.now().toString(36); toHost({ k: 'gmake', id, kind, q, bits });
    g.next = () => { gearToName = id; openChat('gear'); }; // sign it, or press Esc to leave it unnamed
  };
  g.cleanup = () => { scene.remove(holder); im.dispose(); s.lump.visible = true; };
  beginBusy(g);
}

// --- cooking over the campfire: act when it turns golden ---
const DISHES = {
  meat: { icon: '🍖', label: 'Roast venison', cost: { meat: 1 }, steps: ['Flip it when golden', 'Take it off when golden'], speed: 0.24, cols: [0xd9606a, 0xd9942e, 0x21140e] },
  potion: { icon: '🧪', label: 'Healing potion', cost: { herbs: 2 }, steps: ['Stir when it glows', 'Stir again', 'Bottle it'], speed: 0.34, cols: [0x4d6b4a, 0x7dff9a, 0x2a2f1c] },
};
function firePose() {
  const d = Math.hypot(me.x, me.z) || 1, dx = d > 0.1 ? me.x / d : 0, dz = d > 0.1 ? me.z / d : 1;
  return { pos: new V3(dx * 2.3, 2.15, dz * 2.3), look: new V3(0, 1.3, 0), sit: [dx * 2.6, dz * 2.6] };
}
function cookMenu(s) {
  openPanel('What will you cook?', 'Esc leave');
  const entries = Object.entries(DISHES), g = { type: 'menu', s, pose: firePose() };
  const pick = (k) => { if (!hasNeed(DISHES[k].cost)) return toast(`Need ${needStr(DISHES[k].cost)}`); me.busy = null; startCook(k, s); };
  $('miniBtns').innerHTML = entries.map(([k, c], i) => `<button data-k="${k}">${i + 1} &nbsp;${c.icon} ${c.label} &nbsp;<small>${costStr(c.cost)}</small></button>`).join('');
  $('miniBtns').querySelectorAll('button').forEach((b) => (b.onclick = () => pick(b.dataset.k)));
  g.key = (e) => { const i = parseInt(e.key, 10) - 1; if (entries[i]) pick(entries[i][0]); };
  beginBusy(g);
}
function startCook(kind, s) {
  const def = DISHES[kind], pose = firePose(), rig = new THREE.Group(); rig.rotation.y = Math.atan2(pose.pos.x, pose.pos.z); rig.position.y = 1.45; scene.add(rig);
  const wood = mat(0x5a3d22), food = new THREE.Group(); rig.add(food);
  for (const x of [-0.85, 0.85]) { const st = box(0.07, 1.5, 0.07, wood); st.position.set(x, -0.7, 0); rig.add(st); }
  rig.add(box(1.8, 0.05, 0.05, wood));
  const faces = [0, 1].map(() => new THREE.MeshStandardMaterial({ color: def.cols[0], roughness: 0.5 }));
  if (kind === 'meat') {
    for (const i of [0, 1]) { const h = new THREE.Mesh(new THREE.SphereGeometry(0.3, 20, 12, 0, Math.PI), faces[i]); h.scale.set(1.35, 0.85, 0.85); if (i) h.rotation.y = Math.PI; food.add(h); const k = new THREE.Mesh(new THREE.SphereGeometry(0.2, 16, 10, 0, Math.PI), faces[i]); k.scale.x = 1.5; if (i) k.rotation.y = Math.PI; k.position.x = 0.36; food.add(k); }
    const bone = mat(0xf0e6d2); const shaft = box(0.4, 0.09, 0.09, bone); shaft.position.x = 0.75; food.add(shaft);
    for (const y of [-0.06, 0.06]) { const b = new THREE.Mesh(new THREE.SphereGeometry(0.085, 10, 8), bone); b.position.set(0.95, y, 0); food.add(b); }
    for (const z of [-1, 1]) for (let i = 0; i < 3; i++) { const m = box(0.03, 0.26, 0.02, mat(0x4a2614)); m.position.set(-0.2 + i * 0.17, 0, z * (0.245 + (i === 1 ? 0.01 : 0))); m.rotation.z = 0.35; food.add(m); }
  } else {
    food.add(new THREE.Mesh(new THREE.SphereGeometry(0.42, 20, 12, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2), mat(0x33343a, { side: THREE.DoubleSide, flatShading: false })));
    const brew = new THREE.Mesh(new THREE.CircleGeometry(0.4, 24), faces[0]); brew.rotation.x = -Math.PI / 2; brew.position.y = -0.03; food.add(brew);
    const spoon = box(0.05, 0.6, 0.05, wood); spoon.position.set(0.18, 0.2, 0); spoon.rotation.z = -0.35; food.add(spoon);
  }
  const GOLD = 0.7, cA = new THREE.Color(), cB = new THREE.Color();
  const tint = (d) => (d < GOLD ? cA.setHex(def.cols[0]).lerp(cB.setHex(def.cols[1]), (d / GOLD) ** 2) : cA.setHex(def.cols[1]).lerp(cB.setHex(def.cols[2]), clamp((d - GOLD - 0.08) / 0.3, 0, 1)));
  const g = { type: 'cook', s, pose, step: 0, heat: 0, scores: [], turn: 0, spin: 0 };
  openPanel(`${def.icon} ${def.label}`, 'Space or click at the golden moment · Esc leave', { touchHint: 'Tap at the golden moment' });
  const act = () => {
    if (g.step >= def.steps.length || g.t < 0.4 || g.heat < 0.12) return;
    g.scores.push(clamp(1.1 - Math.abs(g.heat - GOLD) / 0.28, 0, 1)); g.step++; g.heat = 0; g.turn += Math.PI; sfx('sizzle');
    for (let i = 0; i < 6; i++) spawnChip(new V3((Math.random() - 0.5) * 0.4, 1.6, (Math.random() - 0.5) * 0.4));
    if (g.step >= def.steps.length) setTimeout(() => me.busy === g && endBusy(true), 500);
  };
  g.key = (e) => { if (!e.repeat && (e.code === 'Space' || e.code === 'KeyE' || e.code === 'Enter')) { e.preventDefault(); act(); } };
  g.down = (e) => { if (e.button === 0) act(); };
  g.tick = (dt) => {
    g.spin = lerp(g.spin, g.turn, 1 - Math.pow(0.001, dt)); food.rotation.y = g.spin;
    if (g.step >= def.steps.length) return;
    g.heat += dt * def.speed * (1 + g.step * 0.2); if (g.heat > 1.1) return act(); // burnt: it moves on without you
    const m = kind === 'meat' ? faces[g.step % 2] : faces[0]; m.color.copy(tint(g.heat));
    m.emissive.copy(m.color); m.emissiveIntensity = clamp(1 - Math.abs(g.heat - GOLD) / 0.12, 0, 1) * 0.6;
    setHTML('miniInfo', `${def.steps[g.step]}<div class="heat"><i style="left:${Math.min(98, g.heat * 90)}%"></i></div>`);
  };
  g.finish = () => {
    const q = g.scores.reduce((a, b) => a + b, 0) / def.steps.length; pay(def.cost);
    if (q < 0.15) toast('Burnt…'); else { toHost({ k: 'cook', kind, q }); sfx('craft'); }
  };
  g.cleanup = () => scene.remove(rig);
  beginBusy(g);
}

// --- forge: hit whatever sticks out past the line, while the metal is hot ---
const SPEAR_W = [0.05, 0.07, 0.15, 0.17, 0.13, 0.085, 0.035]; // half-widths of a finished spearhead, socket to point
const FORGE_L = 1.15, COLD = 0.28;
function startForge(s, rc) {
  const N = SPEAR_W.length, w = SPEAR_W.map((t, i) => t + 0.055 + ((i * 3 + Math.floor(Math.random() * 3)) % 3) * 0.05), excess = w.reduce((a, v, i) => a + v - SPEAR_W[i], 0);
  const d = Math.hypot(s.x, s.z), ix = -s.x / d, iz = -s.z / d, Y = 1.36; // toward camp, where you stand
  const rig = new THREE.Group(); rig.position.set(s.x + ix * 0.55, Y, s.z + iz * 0.55); rig.rotation.y = Math.atan2(ix, iz); scene.add(rig);
  const anvil = box(1.5, 0.16, 0.75, mat(0x3c3f48)); anvil.position.y = -0.13; rig.add(anvil); const foot = box(0.8, 0.5, 0.45, mat(0x2c2e35)); foot.position.y = -0.45; rig.add(foot);
  const SEG = 48, geo = new THREE.BoxGeometry(FORGE_L, 0.07, 1, SEG, 1, 1), base = geo.attributes.position.array.slice(), n = geo.attributes.position.count;
  geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  const metal = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true })); rig.add(metal);
  const at = (arr, x) => { const f = clamp((x / FORGE_L + 0.5) * (N - 1), 0, N - 1), i = Math.min(N - 2, Math.floor(f)), t = f - i; return lerp(arr[i], arr[i + 1], t * t * (3 - 2 * t)); };
  const pts = (side) => Array.from({ length: SEG + 1 }, (_, i) => { const x = (i / SEG - 0.5) * FORGE_L; return new V3(x, 0.05, side * at(SPEAR_W, x)); });
  const lineMat = new THREE.LineDashedMaterial({ color: 0xffffff, dashSize: 0.035, gapSize: 0.018, depthTest: false, transparent: true });
  const outline = new THREE.Line(new THREE.BufferGeometry().setFromPoints([...pts(1), ...pts(-1).reverse(), pts(1)[0]]), lineMat); outline.computeLineDistances(); outline.renderOrder = 10; rig.add(outline);
  const hammer = new THREE.Group(), head = box(0.16, 0.15, 0.26, mat(0x8a8f99)), grip = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.03, 0.75, 8), mat(0x7a5530));
  grip.rotation.x = Math.PI / 2; grip.position.z = 0.45; hammer.add(head, grip); rig.add(hammer);
  const g = { type: 'forge', s, w, heat: 1, seg: 3, swing: 9, pose: { pos: new V3(s.x + ix * 1.65, 2.75, s.z + iz * 1.65), look: new V3(s.x + ix * 0.5, Y, s.z + iz * 0.5), sit: [s.x + ix * 1.9, s.z + iz * 1.9] } };
  openPanel('⚒️ Spearhead', 'Click what sticks out past the line · E done · Esc leave', { done: true, touchHint: 'Tap what sticks out past the line' });
  $('miniBtns').innerHTML = '<button id="heatBtn">🔥 Hold to heat</button>'; const hb = $('heatBtn');
  hb.addEventListener('pointerdown', (e) => { e.preventDefault(); g.heating = true; }); for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) hb.addEventListener(ev, () => (g.heating = false));
  const over = (i) => w[i] - SPEAR_W[i], score = () => clamp(1 - w.reduce((a, v, i) => a + Math.abs(v - SPEAR_W[i]), 0) / excess, 0, 1);
  const plane = new THREE.Plane(new V3(0, 1, 0), -Y - 0.04), p = new V3(), hot = new THREE.Color(), cold = new THREE.Color(0x4a2a28), c = new THREE.Color();
  const aim = () => { ray.setFromCamera(mouseNDC, camera); if (!ray.ray.intersectPlane(plane, p)) return false; rig.worldToLocal(p); if (Math.abs(p.x) > FORGE_L / 2 + 0.1 || Math.abs(p.z) > 0.45) return false; g.seg = clamp(Math.round((p.x / FORGE_L + 0.5) * (N - 1)), 0, N - 1); return true; };
  const hit = () => {
    if (g.over || g.t < 0.3 || g.heating || !aim()) return; g.swing = 0; sfx('hammer');
    if (g.heat < COLD) return;
    const i = g.seg, o = over(i);
    if (o > 0.004) w[i] = o < 0.065 ? SPEAR_W[i] : w[i] - 0.05; else { w[i] = Math.max(0.015, w[i] - 0.03); g.thin = 1; }
    g.heat = Math.max(0, g.heat - 0.035);
    for (let k = 0; k < 9; k++) spawnChip(rig.localToWorld(new V3((i / (N - 1) - 0.5) * FORGE_L, 0.06, (Math.random() - 0.5) * 0.2)), sparkMat);
    if (w.every((v, k) => v - SPEAR_W[k] < 0.004)) { g.over = true; setTimeout(() => me.busy === g && endBusy(true), 700); }
  };
  g.down = (e) => { if (e.button === 0) hit(); };
  g.key = (e) => { if (e.code === 'Space') { e.preventDefault(); g.heating = true; } else if (finishKey(e, g)) endBusy(true); };
  g.keyup = (e) => { if (e.code === 'Space') g.heating = false; };
  g.tick = (dt) => {
    g.heat = clamp(g.heat + dt * (g.heating ? 0.7 : g.over ? 0 : -0.06), 0, 1); g.swing += dt; g.thin = Math.max(0, (g.thin || 0) - dt);
    const k = 1 - Math.pow(0.001, dt); metal.position.z = outline.position.z = lerp(metal.position.z, g.heating ? -0.42 : 0, k); metal.position.y = lerp(metal.position.y, g.heating ? 0.1 : 0, k); outline.visible = !g.heating;
    const on = !touch && aim(), P = geo.attributes.position.array, C = geo.attributes.color.array, pulse = 0.5 + Math.sin(now() * 7) * 0.5;
    for (let i = 0; i < n; i++) {
      const x = base[i * 3], half = at(w, x), seg = clamp(Math.round((x / FORGE_L + 0.5) * (N - 1)), 0, N - 1); P[i * 3 + 2] = Math.sign(base[i * 3 + 2]) * half;
      hot.setHex(0xe0521c); if (over(seg) > 0.004) hot.lerp(c.setHex(0xffd84a), 0.45 + pulse * 0.4); // what still needs a hit glows yellow
      c.copy(cold).lerp(hot, clamp((g.heat - 0.12) / 0.4, 0, 1)); if (on && seg === g.seg) c.lerp(hot.setHex(0xffffff), 0.25); if (base[i * 3 + 1] < 0) c.multiplyScalar(0.5);
      C[i * 3] = c.r; C[i * 3 + 1] = c.g; C[i * 3 + 2] = c.b;
    }
    geo.attributes.position.needsUpdate = geo.attributes.color.needsUpdate = true;
    const t = g.swing, down = t < 0.07 ? t / 0.07 : t < 0.3 ? 1 - (t - 0.07) / 0.23 : 0;
    hammer.position.set((g.seg / (N - 1) - 0.5) * FORGE_L, lerp(0.42, 0.11, down), 0.05); hammer.rotation.x = lerp(-0.7, 0, down); hammer.visible = !g.heating;
    const chill = g.heat < COLD && !g.heating; hb.style.background = chill ? (pulse > 0.5 ? '#e0602a' : '#8a3a1c') : '';
    s.coals.scale.setScalar(g.heating ? 1.25 + pulse * 0.1 : 1);
    setHTML('miniInfo', `<b>${Math.round(score() * 100)}%</b>${chill ? ' · too cold' : g.thin ? ' · too thin!' : ''}<div class="heatbar"><i style="width:${Math.round(g.heat * 100)}%"></i></div>`);
  };
  g.finish = () => { const q = score(); pay(rc.need); if (q < 0.15) toast('It fell apart…'); else { toHost({ k: 'forge', q }); sfx('craft'); toast('⚒️ Everyone hits harder now'); } };
  g.cleanup = () => { scene.remove(rig); geo.dispose(); s.coals.scale.setScalar(1); };
  beginBusy(g);
}

// --- hammer timing (tables) ---
const mc = $('miniCanvas'), mx = mc.getContext('2d');
function startHammer(s, rc) {
  const g = { type: 'hammer', s, rc, strikes: [], total: 5, speed: 2.4, phase: Math.random() * 6, flash: 0, pose: fpPose(s, 1.0, 1.6, 1.65) };
  openPanel(rc.title, 'Space or click when the marker is centered', { canvas: true, touchHint: 'Tap when the marker is centered' });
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
    {
      mx.fillStyle = '#a47c4c'; mx.fillRect(60, 150, 300, 30);
      for (let i = 0; i < g.total; i++) { const st = g.strikes[i]; const depth = st === undefined ? 0 : 14 * (0.3 + st * 0.7); mx.fillStyle = '#bbb'; mx.fillRect(85 + i * 60, 120 + depth, 6, 30 - depth); mx.fillRect(79 + i * 60, 116 + depth, 18, 5); }
    }
    mx.fillStyle = '#ddd'; mx.font = '16px system-ui'; mx.fillText(g.strikes.map((v) => (v > 0.8 ? '★' : v > 0.5 ? '●' : '○')).join(' '), 30, 90);
  };
  g.finish = () => {
    const q = g.strikes.reduce((a, b) => a + b, 0) / g.total; pay(rc.need);
    if (q < 0.15) toast('It fell apart…'); else { toHost({ k: 'table', q }); sfx('craft'); }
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
let chatMode = 'chat', gearToName = null;
function openChat(mode = 'chat') {
  const c = $('chat'); chatMode = mode; c.value = mode === 'name' ? S.name : ''; c.maxLength = mode === 'name' ? 22 : mode === 'gear' ? 18 : 80;
  c.placeholder = mode === 'name' ? 'Name your settlement' : mode === 'gear' ? 'Give it a name (or skip)' : 'Say something…';
  document.exitPointerLock?.(); c.style.display = 'block'; c.focus(); keys.clear(); resetTouch();
}
function closeChat() { const c = $('chat'); c.style.display = 'none'; c.value = ''; c.blur(); }
$('chat').addEventListener('blur', () => { $('chat').style.display = 'none'; });
$('chat').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Escape') return closeChat();
  if (e.key !== 'Enter') return; // phone keyboards only report e.key
  const t = $('chat').value.trim().slice(0, $('chat').maxLength), mode = chatMode; closeChat(); if (!t) return;
  if (mode === 'name') return toHost({ k: 'name', name: t });
  if (mode === 'gear') return toHost({ k: 'gname', id: gearToName, name: t });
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
  let r = (0.5 + moraleNow() * 0.06) * (1 + 0.15 * Math.min(blooming('herbs'), 10)); if (S.food <= 0) r *= 0.3; if (Math.hypot(me.x, me.z) < wallR(S)) r *= 2; if (me.sit && Math.hypot(me.x, me.z) < 5) r *= 1.5; if (rested()) r *= 1.5; return r;
}
const setHTML = (id, h) => { const el = $(id); if (el._h !== h) { el._h = h; el.innerHTML = h; } };
const leftOf = (t) => (isNight(t) ? (NIGHT_END - t) / (NIGHT_END - NIGHT_START) : 1 - ((t >= NIGHT_END ? t - 1 : t) + 1 - NIGHT_END) / (NIGHT_START + 1 - NIGHT_END)); // how much of this day or night remains
function hud() {
  const night = isNight(S.time); const n = expandNeed(S.level);
  const grow = ((S.exWood + S.exScrap) / (n.wood + n.scrap)) * 100;
  setHTML('top', `<span class="chip"><span class="clock${night ? ' n' : ''}" style="--p:${Math.round(leftOf(S.time) * 50) * 2}%"><i>${night ? '🌙' : '☀️'}</i></span> Day ${S.day}</span>
    <span class="chip">🍖 ${Math.round(S.food)}</span><span class="chip">😊 ${Math.round(moraleNow())}</span><span class="chip">🏹 ${S.arrows}</span>${S.potions ? `<span class="chip">🧪 ${S.potions}</span>` : ''}
    <span class="chip">🏘️ ${S.level} <span class="mini-bar"><i style="width:${grow}%"></i></span></span>`);
  const list = [[selfId, me.name, me.color, me.busy], ...[...peers].filter(([, p]) => p.mesh).map(([id, p]) => [id, p.name, p.color, p.busy])];
  setHTML('players', list.length > 1 ? list.map(([id, nm, c, b]) => `${b ? '🔨 ' : ''}${esc(nm)}${id === hostId ? ' 👑' : ''} <span style="color:${esc(c)}">●</span>`).join('<br>') : net.state === 'off' ? '⚠️ reconnecting…' : net.state === 'full' ? '⚠️ this camp is full' : net.state === 'connecting' ? '<span style="opacity:.6">connecting…</span>' : '<span style="opacity:.6">alone — 🔗 invite friends</span>');
  $('hp').firstChild.style.width = me.hp + '%';
  setHTML('slots', Object.entries(ICON).filter(([k]) => me.inv[k]).map(([k, ic]) => `<div class="slot">${ic}<b>${me.inv[k]}</b></div>`).join('') + carriedBy(pid).map((it) => `<div class="slot gear">${CARVE[it.kind].icon}<span class="wear"><i style="width:${Math.round((1 - (logOf(it).w || 0)) * 100)}%"></i></span></div>`).join(''));
  const left = Math.ceil((me.rested || 0) - now());
  const bed = S.sleep || [0, 1, 0], dozing = night && me.sit && atFire() && me.restT >= REST_T;
  setHTML('rest', dozing && (bed[2] || bed[0] < bed[1]) ? (bed[2] ? '💤 The night drifts by' : `💤 ${bed[0]}/${bed[1]} resting · all rest to skip the night`) : me.restT > 0 && me.restT < REST_T ? `Resting… ${Math.floor(me.restT / REST_T * 100)}%` : left > 0 ? `✨ ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : '');
  const lampOk = canLamp(); $('lampHint').style.display = lampOk && !touch ? 'block' : 'none'; $('bLamp').style.display = lampOk ? '' : 'none';
  const outside = Math.hypot(me.x, me.z) > wallR(S);
  $('vignette').style.opacity = outside ? (night ? 0.9 : 0.45) : 0;
  $('home').style.display = outside && !me.busy ? 'block' : 'none';
  if (outside) { const rel = Math.atan2(-me.x, -me.z) - me.yaw; $('homeArrow').style.transform = `rotate(${-rel}rad)`; $('homeDist').textContent = Math.round(Math.hypot(me.x, me.z) - wallR(S)) + 'm';
    const rx = RUIN.x - me.x, rz = RUIN.z - me.z; $('ruinArrow').style.transform = `rotate(${-(Math.atan2(rx, rz) - me.yaw)}rad)`; $('ruinDist').textContent = Math.round(Math.hypot(rx, rz)) + 'm';
    const lost = dropped().map((it) => { const L = logOf(it); return [Math.hypot(L.x - me.x, L.z - me.z), L]; }).sort((a, b) => a[0] - b[0])[0]; $('lostBox').style.display = lost ? 'inline' : 'none';
    if (lost) { $('lostArrow').style.transform = `rotate(${-(Math.atan2(lost[1].x - me.x, lost[1].z - me.z) - me.yaw)}rad)`; $('lostDist').textContent = Math.round(lost[0]) + 'm'; } }
  const sos = S.lost && !S.lost.by; $('sosBox').style.display = sos ? 'inline' : 'none'; $('ruinBox').style.display = sos && touch ? 'none' : 'inline';
  if (outside && sos) { const qx = S.lost.x - me.x, qz = S.lost.z - me.z; $('sosArrow').style.transform = `rotate(${-(Math.atan2(qx, qz) - me.yaw)}rad)`; $('sosDist').textContent = Math.round(Math.hypot(qx, qz)) + 'm'; }
  const brute = theBrute(), fight = brute && !me.busy && Math.hypot(brute.x - me.x, brute.z - me.z) < 28;
  $('boss').style.display = fight ? 'block' : 'none'; if (fight) $('boss').lastChild.firstChild.style.width = clamp(brute.hp / brute.max, 0, 1) * 100 + '%';
  setHTML('feed', feedLines.map((f) => `<div style="opacity:${clamp(1 - (now() - f.t - 7) / 2, 0, 1)}">${esc(f.msg)}</div>`).join(''));
  setHTML('toast', toastMsg); $('toast').style.opacity = now() - toastT < 1.6 ? 1 : 0;
  const pt = me.busy || me.dead ? '' : promptText(nearest());
  const cozy = isCozy(); $('notes').style.display = cozy ? 'flex' : 'none'; document.body.classList.toggle('cozy', cozy);
  $('wishes').style.display = hintsOff || me.busy || fight || cozy ? 'none' : 'flex'; setHTML('wishes', wishHTML());
  $('prompt').style.display = pt || cozy ? 'block' : 'none';
  $('prompt').classList.toggle('pill', cozy);
  if (cozy) setHTML('prompt', `Comfort ${comfort()} &nbsp;${comforts().map(([ic, on]) => `<span style="${on ? '' : 'opacity:.35;filter:grayscale(1)'}">${ic}</span>`).join(' ')}`);
  else setHTML('prompt', pt.startsWith('[E] ') ? `<kbd>${touch ? '✋' : 'E'}</kbd>${esc(pt.slice(4))}` : esc(pt));
  $('cross').style.display = me.busy ? 'none' : 'block';
  $('hotbar').style.display = me.busy ? 'none' : 'flex';
  document.body.classList.toggle('busy', !!me.busy); $('bUse').classList.toggle('on', pt.startsWith('[E] ')); $('bPot').style.display = S.potions ? '' : 'none';
}

// ---------- main loop ----------
let started = false, last = performance.now();
const sky = new THREE.Color(), dayC = new THREE.Color(0x9fc7e8), nightC = new THREE.Color(0x0a0f1e), duskC = new THREE.Color(0xd07a4a);
const camPos = new V3(0, 10, 10), camLook = new V3(), tmp = new V3();
let wasBusy = false, blendT = 1, hudT = 0;
function frame(tNow) {
  requestAnimationFrame(frame);
  const dt = Math.min((tNow - last) / 1000, 0.1); if (started && !document.hidden) tuneQuality(tNow - last); last = tNow;
  // lighting from time of day
  const tt = S.time; let daylight;
  if (tt < NIGHT_START - 0.08) daylight = 1; else if (tt < NIGHT_START + 0.02) daylight = 1 - (tt - (NIGHT_START - 0.08)) / 0.1; else if (tt < NIGHT_END - 0.02) daylight = 0; else daylight = clamp((tt - (NIGHT_END - 0.02)) / 0.05, 0, 1);
  if (tt < 0.06) daylight = Math.min(daylight, 0.5 + tt * 8);
  sky.copy(nightC).lerp(daylight > 0.5 ? dayC : duskC, daylight > 0.5 ? daylight : daylight * 2 * 0.7);
  scene.background = sky; scene.fog.color.copy(sky);
  sun.intensity = 0.15 + daylight * 1.5; hemi.intensity = 0.3 + daylight * 0.65;
  fireLight.intensity = 10 + (1 - daylight) * 25 + Math.sin(tNow * 0.02) * 2; flame.scale.y = 1 + Math.sin(tNow * 0.015) * 0.15 + Math.min(rising.length, 12) * 0.06;
  if (!['pottery', 'painting'].includes(me.busy?.type)) stationById.pottery.spin.rotation.y += dt;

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
      const stick = Math.hypot(joy.x, joy.y); if (stick > 0.15) { f = -joy.y; r = joy.x; }
      const l = Math.hypot(f, r); const moving = l > 0;
      if (moving) me.sit = false;
      if (moving) { const sp = (keys.has('ShiftLeft') || stick > 0.92 ? 8.5 : 5.5 * (stick > 0.15 ? Math.max(0.4, stick) : 1)) * (rested() ? 1.08 : 1) * dt / l; me.x += (fx * f - fz * r) * sp; me.z += (fz * f + fx * r) * sp; }
      me.x = clamp(me.x, -110, 110); me.z = clamp(me.z, -110, 110);
      for (const res of resources) if (res.type === 'tree') { const dx = me.x - res.x, dz = me.z - res.z, d = Math.hypot(dx, dz); if (d < 0.8) { me.x = res.x + dx / d * 0.8; me.z = res.z + dz / d * 0.8; } }
      ruinCollide(me); me.r = me.yaw;
      animChar(me.mesh, moving, dt, me.swing / 0.3); sitPose(me.mesh, me.sit);
    }
    me.swing += dt; me.swingCd -= dt;
    me.mesh.position.set(me.x, me.sit ? -0.42 : 0, me.z); me.mesh.rotation.y = me.r; me.mesh.visible = me.dead <= 0 && !me.busy;
    // the dead only reach you outside the walls
    me.hurtCd -= dt;
    if (!me.dead && me.hurtCd <= 0) for (const z of zombies.values()) if (!isBrute(z) && Math.hypot(z.x - me.x, z.z - me.z) < 1.25) { me.hurtCd = 0.7; hurt(9); break; }
    tickSlams(dt); tickRest(dt); wearGear(me.mesh, pid);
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
    shadowT -= dt; if (shadowT <= 0) { shadowT = touch ? 0.08 : 0.05; renderer.shadowMap.needsUpdate = true; sun.position.set(me.x + lightDir.x * 46, lightDir.y * 46, me.z + lightDir.z * 46); sun.target.position.set(me.x, 0, me.z); }
    me.busy?.tick?.(dt); if (me.busy) me.busy.t += dt;
  }
  // peers
  for (const p of peers.values()) if (p.mesh) {
    const ox = p.x, oz = p.z; p.x = lerp(p.x, p.tx, 1 - Math.pow(0.0001, dt)); p.z = lerp(p.z, p.tz, 1 - Math.pow(0.0001, dt));
    p.swing = (p.swing ?? 9) + dt;
    p.mesh.position.set(p.x, p.sit ? -0.42 : 0, p.z); p.mesh.rotation.y = p.r; p.mesh.visible = !p.dead;
    animChar(p.mesh, Math.hypot(p.x - ox, p.z - oz) > dt * 0.5, dt, p.busy ? (tNow / 400) % 1 : p.swing / 0.3); sitPose(p.mesh, p.sit); wearGear(p.mesh, p.pid);
  }
  // zombies
  for (const z of zombies.values()) {
    const ox = z.x, oz = z.z;
    if (!amHost()) { z.x = lerp(z.x, z.tx, 1 - Math.pow(0.001, dt)); z.z = lerp(z.z, z.tz, 1 - Math.pow(0.001, dt)); }
    const m = z.mesh; const dx = z.x - ox, dz = z.z - oz;
    if (Math.hypot(dx, dz) > 0.0005) m.rotation.y = Math.atan2(dx, dz);
    m.position.set(z.x, 0, z.z); m.visible = Math.hypot(z.x - me.x, z.z - me.z) < 92; if (!m.visible) continue; // lost in the fog anyway
    animChar(m, !isBrute(z) || Math.hypot(dx, dz) > dt * 0.5, dt * (isBrute(z) ? 0.5 : 0.6));
    if (z.slamAt && now() - z.slamAt < 1.35) { const t = now() - z.slamAt, up = t < BRUTE_WIND ? -1.4 - 1.6 * Math.min(1, t / 0.6) : lerp(-3, -0.5, Math.min(1, (t - BRUTE_WIND) / 0.1)); m.userData.arms.forEach((a) => (a.rotation.x = up)); }
    z.hitFlash = Math.max(0, (z.hitFlash || 0) - dt);
    m.userData.body.material.emissive.setHex(z.hitFlash > 0 ? 0x993333 : 0x000000);
  }
  for (const d of deer.values()) {
    const ox = d.mesh.position.x, oz = d.mesh.position.z;
    if (!amHost()) { d.x = lerp(d.x, d.tx, 1 - Math.pow(0.001, dt)); d.z = lerp(d.z, d.tz, 1 - Math.pow(0.001, dt)); }
    const u = d.mesh.userData, dx = d.x - ox, dz = d.z - oz; u.v = lerp(u.v || 0, Math.min(Math.hypot(dx, dz) / Math.max(dt, 0.004), 9), Math.min(1, dt * 8));
    if (Math.hypot(dx, dz) > 0.002) d.mesh.rotation.y = Math.atan2(dx, dz);
    u.walk += u.v * dt * 2.2; const sw = u.v > 0.3 ? Math.sin(u.walk) * 0.6 : 0; u.legs.forEach((l, i) => (l.rotation.x = i < 2 ? sw : -sw));
    d.mesh.position.set(d.x, u.v > 4 ? Math.abs(Math.sin(u.walk)) * 0.25 : 0, d.z);
    d.hitFlash = Math.max(0, (d.hitFlash || 0) - dt); u.body.material.emissive.setHex(d.hitFlash > 0 ? 0x993333 : 0);
  }
  tickParticles(dt, tNow / 1000, isNight(S.time));
  // zombie groans nearby
  if (started && Math.random() < dt * 0.5) { let nd = 99; for (const z of zombies.values()) nd = Math.min(nd, Math.hypot(z.x - me.x, z.z - me.z)); if (nd < 18) sfx('groan', 1 - nd / 18); }
  // resources, chips, arrows
  for (const r of resources) {
    if (r.shake > 0) { r.shake -= dt; drawRes(r); }
    if (!r.full && now() > r.readyAt) { r.full = true; drawRes(r); }
  }
  for (let i = chips.length - 1; i >= 0; i--) { const c = chips[i], u = c.userData; u.life -= dt; u.v.y -= 6 * dt; c.position.addScaledVector(u.v, dt); c.rotation.x += dt * 9; c.rotation.z += dt * 7; if (u.life <= 0 || c.position.y < 0) { scene.remove(c); chips.splice(i, 1); } }
  for (let i = flying.length - 1; i >= 0; i--) { const a = flying[i]; a.t += dt; a.m.position.lerpVectors(a.from, a.to, Math.min(1, a.t / a.dur)); if (a.t > a.dur + 0.5) { scene.remove(a.m); flying.splice(i, 1); } }
  crates.forEach((c, i) => { c.mesh.userData.lid.visible = !S.loot?.includes(i); });
  { const u = chest.mesh.userData, open = S.day < S.bruteDay && !S.chest; u.lid.rotation.x = lerp(u.lid.rotation.x, open ? -1.8 : 0, Math.min(1, dt * 5)); u.lock.visible = !open; }
  rebuildDeco(S); rebuildGear(); tickMusic(dt); tickWishes(tNow);
  poolMat.opacity = 0.05 + (1 - daylight) * 0.14; beamMat.opacity = 0.25 + Math.sin(tNow * 0.003) * 0.12;
  { // the few real lights go to whatever glows closest: hand lanterns first, then lamps
    const src = [];
    if (started && mine('lantern')) src.push([0, me.x, me.z, 1.3]);
    for (const p of peers.values()) if (p.mesh && carriedBy(p.pid).some((it) => it.kind === 'lantern')) src.push([Math.hypot(p.x - me.x, p.z - me.z), p.x, p.z, 1.3]);
    for (const l of crafts.lamps) src.push([Math.hypot(l.x - me.x, l.z - me.z), l.x, l.z, 2.2]);
    src.sort((a, b) => a[0] - b[0]);
    lampLights.forEach((l, i) => { const q = src[i]; l.intensity = q ? (1 - daylight) * 16 + 1 : 0; if (q) l.position.set(q[1], q[3], q[2]); });
  }
  tickHover(dt);
  for (const g of growing) {
    const u = g.userData, dry = wetOf(u.pot) <= 0, size = u.t0 ? clamp(0.15 + (now() - u.t0) / 15, 0.15, 1) : 1;
    u.droop = lerp(u.droop ?? (dry ? 1 : 0), dry ? 1 : 0, Math.min(1, dt * 2)); // sag when thirsty, perk up when watered
    g.scale.set(size, size * (1 - 0.5 * u.droop), size); g.rotation.z = 0.45 * u.droop;
    if (u.dry !== dry) { u.dry = dry; g.traverse((o) => { if (!o.isMesh) return; o.userData.c ??= o.material.color.getHex(); o.material.color.setHex(dry ? 0x7d6a45 : o.userData.c); }); }
  }
  tickSky(tt, daylight); tickCat(dt, tNow); tickFolk(dt, tNow);
  updateSign(campName(), wallR(S));
  hudT -= dt; if (started && hudT <= 0) { hudT = 0.066; hud(); }
  renderer.render(scene, camera);
}
requestAnimationFrame(frame);

// ---------- join screen ----------
const params = new URLSearchParams(location.hash.slice(1));
const newRoom = () => 'camp-' + Math.random().toString(36).slice(2, 7);
const camps = savedCamps().slice(0, 3);
$('room').value = params.get('room') || camps[0]?.room || newRoom();
function showCamps() {
  if (!camps.length) return;
  $('camps').innerHTML = [...camps.map((c) => [c.room, `${esc(c.name)} · day ${c.day}`]), ['', '+ New']].map(([r, label]) => `<button data-r="${esc(r)}" class="${r === $('room').value ? 'sel' : ''}">${label}</button>`).join('');
  $('camps').querySelectorAll('button').forEach((b) => (b.onclick = () => { $('room').value = b.dataset.r || newRoom(); showCamps(); }));
}
showCamps(); $('room').addEventListener('input', showCamps);
addEventListener('hashchange', () => { // an invite link opened in a tab that already has the game
  const r = new URLSearchParams(location.hash.slice(1)).get('room'); if (!r) return;
  if (!started) { $('room').value = r; showCamps(); } else if (r !== roomLabel) location.reload();
});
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
  roomLabel = roomName; joinedAt = Date.now();
  mySave = readJSON(campKey(roomName)); if (mySave?.S && mySave.crafts) { adoptCamp(mySave); mySave = structuredClone(packCamp()); } else mySave = null; // a copy, since the live one keeps changing
  { const bag = readJSON(bagKey(roomName)); if (bag) for (const k in me.inv) me.inv[k] = clamp(bag[k] | 0, 0, CARRY); } try { ac(); } catch {}
  startNet(roomName);
  setTimeout(() => { // lanterns keep working for others while you're gone
    const n = myLight() - (+localStorage.getItem(litKey(roomName)) || 0); awayTold = true;
    if (n > 0) pushFeed(`🏮 While you were away, your lanterns led people home ${plural(n, 'time')}`);
  }, 6000);
  started = true; document.body.classList.add('playing');
  $('controls').style.display = 'block'; setTimeout(() => { if (!keys.has('Tab')) $('controls').style.display = 'none'; }, 9000);
  
  window.__embers = { me, state: () => S, hostAct, interact, attack, nearest, zombies: () => zombies, stations, crafts: () => crafts, endBusy, camera, V3, deer: () => deer, amHost, blooming, moraleNow, joy, theBrute, RUIN, crates, chest, saveCamp, shoot, mouseNDC, pid, carriedBy, mine, onRack, dropped, logOf, story, comfort, rested, placeLamp, canLamp, peers, hurt, CARVE, playNote, floaters, rising, renderer, scene, quality: () => quality, RES_DEF, resources, marker, doneWishes, net, room: () => room, host: () => hostId, selfId, folk, simFolk, showBubble, cat, sunDisc, moonDisc, hostSim, leftOf };
};
$('invite').onclick = () => { if (touch && navigator.share) { navigator.share({ title: 'Embers', url: location.href }).catch(() => {}); return; } navigator.clipboard?.writeText(location.href); $('invite').textContent = '✅ Link copied'; setTimeout(() => ($('invite').textContent = '🔗 Invite'), 2000); };
