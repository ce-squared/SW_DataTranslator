// Clay Context Viewer v0.1 — Studio Wainui
// Scene convention: Y up, X = east, Z = -north, metres, local origin (NZTM origin kept in meta).
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { createLazPerf } from 'laz-perf';
import lazWasm from '../node_modules/laz-perf/lib/web/laz-perf.wasm';
import { readPoints, parseHeader, nztmToLatLon, latLonToNztm, mergePoints } from './las.js';
import { LINZ, catalogUrl, parseCatalog, tileIndexUrl, tilesFromIndex, linzQuery, linzGeojsonLink, overpassUrl, OVERPASS } from './fetchdata.js';
import { readShp } from './shp.js';
import { readDbf } from './dbf.js';
import { readPolyJson } from './geojson.js';
import appIcon from './icon.png';
import { buildClay, ROOF_PRESETS } from './process.js';
import { newAcc, terrainGrid, buildCoarse, splitDetail } from './terrain.js';
import { installProject } from './project.js';
import { installLots } from './lots.js';
import { installExtras } from './extras.js';
import { collect, toDAE, toSTL, toOBJ as objOf } from './export3d.js';
import { rasterise, toGeoTIFF, toASC, toXYZ, NZTM_PRJ } from './dem.js';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = document.createElement(tag); Object.assign(e, props); kids.forEach(k => e.append(k)); return e; };

// ------------------------------------------------------------------ state
const S = {
  meta: null, origin: [0, 0, 0],
  layers: [],            // {id, name, kind:'context'|'points'|'proposal', object, color, visible, note}
  selected: null, views: [], eye: false, pickEye: false,
  treeShade: true, tree: { size: 0.7, opacity: 0.9, fill: 1 }, detail: 600, acc: null, hole: null, terrain: null, roof: 'medium', veg: 'trees', shade: { on: false, exist: '#b9bbbf', tree: '#8fae8a', treeSplit: false, add: '#4f86d6', beyond: '#7b2d8b', key: true, crisp: 50 }, site: [], pickSite: false, shp: { outlines: null, titles: null, osm: null },
  sun: { on: true, date: '2026-06-21', minutes: 12 * 60 + 30, az: 0, alt: 45 },
};
const CONTEXT_STYLE = {
  ground: { label: 'Ground', color: '#ecebe6', note: 'measured' },
  roofs: { label: 'Roofs', color: '#f4f3ef', note: 'measured' },
  walls: { label: 'Walls', color: '#f4f3ef', note: 'inferred' },
  verandah: { label: 'Verandahs / canopies', color: '#e9a27f', note: 'top measured' },
  titles: { label: 'Title boundaries', color: '#6d727a', note: 'LINZ' },
  treepts: { label: 'Trees (points)', color: '#aeb89c', note: 'measured' },
  canopy: { label: 'Trees (solid)', color: '#e3e6dc', note: 'part inferred' },
  trunks: { label: 'Trunks', color: '#d9d6cc', note: 'inferred' },
  far_ground: { label: 'Wider area: ground', color: '#e7e6e1', note: 'simplified' },
  far_buildings: { label: 'Wider area: buildings', color: '#eeede9', note: 'simplified' },
};

// ------------------------------------------------------------------ three setup
const canvas = $('gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
const scene = new THREE.Scene(); scene.background = new THREE.Color('#f3f2ee');
const camera = new THREE.PerspectiveCamera(40, 1, 0.5, 6000);
camera.position.set(300, 300, 300);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true; controls.dampingFactor = 0.12; controls.maxPolarAngle = Math.PI * 0.499;
controls.screenSpacePanning = false;

const hemi = new THREE.HemisphereLight(0xffffff, 0xb9b6ae, 1.15); scene.add(hemi);
const sun = new THREE.DirectionalLight(0xffffff, 2.2); sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096); sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.35; sun.shadow.radius = 2;
scene.add(sun, sun.target);

const world = new THREE.Group(); scene.add(world);
const gizmo = new TransformControls(camera, canvas);
gizmo.setSpace('world');
const gizmoHelper = gizmo.getHelper ? gizmo.getHelper() : gizmo; scene.add(gizmoHelper);
gizmo.addEventListener('dragging-changed', e => { controls.enabled = !e.value; });
gizmo.addEventListener('objectChange', () => { constrain(); syncTransformUI(); dirty(); });

let needs = true; const dirty = () => { needs = true; };
controls.addEventListener('change', dirty);
function resize() {
  const w = canvas.parentElement.clientWidth, h = canvas.parentElement.clientHeight;
  renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); dirty();
}
new ResizeObserver(resize).observe(canvas.parentElement);
// Coloured shade: three renders of the same view (all shadows / proposals not casting / no shadows) are compared
// pixel by pixel, so shade that only exists because of a proposal can be tinted differently from existing shade.
const RT = []; const quadScene = new THREE.Scene(), quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const quadMat = new THREE.ShaderMaterial({
  uniforms: { tA: { value: null }, tB: { value: null }, tC: { value: null }, tE: { value: null }, tD: { value: null }, uTreeOn: { value: 0 }, uTree: { value: new THREE.Color() }, uEnv: { value: 0 }, uExist: { value: new THREE.Color() }, uAdd: { value: new THREE.Color() }, uBeyond: { value: new THREE.Color() } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }',
  fragmentShader: `varying vec2 vUv; uniform sampler2D tA, tB, tC, tE, tD; uniform float uEnv, uTreeOn; uniform vec3 uExist, uAdd, uBeyond, uTree;
    void main(){ vec3 a = texture2D(tA, vUv).rgb, b = texture2D(tB, vUv).rgb, c = texture2D(tC, vUv).rgb, e = texture2D(tE, vUv).rgb; const vec3 L = vec3(.2126, .7152, .0722);
      float ex = smoothstep(.015, .06, dot(c - b, L)), ad = smoothstep(.015, .06, dot(b - a, L));
      float inEnv = uEnv > .5 ? smoothstep(.015, .06, dot(b - e, L)) : 1.;
      vec3 col = c * mix(vec3(1.), uExist, ex); if (uTreeOn > .5) { float tr = smoothstep(.015, .06, dot(texture2D(tD, vUv).rgb - b, L)); col = mix(col, c * uTree, tr); } col = mix(col, c * uAdd, ad * inEnv); col = mix(col, c * uBeyond, ad * (1. - inEnv));
      gl_FragColor = vec4(col, 1.);
      #include <colorspace_fragment>
    }`, depthTest: false, depthWrite: false, toneMapped: false });
quadScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), quadMat));
// Shade by source. Four renders of the same view are compared pixel by pixel:
//   A everything casts | B proposals do not cast | E proposals do not cast but the complying envelope does | C no shadows.
// Existing shade = lit in C, shaded in B. Additional = lit in B, shaded in A; of that, shade the envelope would also cast
// is "within envelope", the rest is "beyond envelope".
function drawScene() {
  const props = S.layers.filter(l => l.kind === 'proposal' && l.visible), env = S.layers.find(l => l.kind === 'envelope' && l.active);
  if (!S.shade.on || !S.sun.on || !sun.visible) { renderer.setRenderTarget(null); renderer.render(scene, camera); return; }
  const canopy = S.shade.treeSplit && S.treeShade ? S.layers.find(l => l.id === 'canopy') : null;
  const sz = renderer.getDrawingBufferSize(new THREE.Vector2()), nT = canopy ? 5 : env ? 4 : 3;
  for (let i = 0; i < nT; i++) { if (!RT[i]) RT[i] = new THREE.WebGLRenderTarget(sz.x, sz.y, { type: THREE.HalfFloatType, samples: 4 }); if (RT[i].width !== sz.x || RT[i].height !== sz.y) RT[i].setSize(sz.x, sz.y); }
  const cast = (v) => props.forEach(l => l.object.traverse(o => { if (o.isMesh) o.castShadow = v; }));
  renderer.setRenderTarget(RT[0]); renderer.render(scene, camera);
  cast(false); renderer.setRenderTarget(RT[1]); renderer.render(scene, camera);
  if (env) { env.caster.castShadow = true; renderer.setRenderTarget(RT[3]); renderer.render(scene, camera); env.caster.castShadow = false; }
  if (canopy) { const tc = (v) => canopy.object.traverse(o => { if (o.isMesh) o.castShadow = v; }); tc(false); renderer.setRenderTarget(RT[4]); renderer.render(scene, camera); tc(true); }   // D: neither proposals nor trees cast
  cast(true);
  sun.castShadow = false; renderer.setRenderTarget(RT[2]); renderer.render(scene, camera); sun.castShadow = true;
  const u = quadMat.uniforms; u.tA.value = RT[0].texture; u.tB.value = RT[1].texture; u.tC.value = RT[2].texture; u.tE.value = env ? RT[3].texture : RT[1].texture; u.uEnv.value = env ? 1 : 0; u.tD.value = canopy ? RT[4].texture : RT[1].texture; u.uTreeOn.value = canopy ? 1 : 0; u.uTree.value.set(S.shade.tree);
  u.uExist.value.set(S.shade.exist); u.uAdd.value.set(S.shade.add); u.uBeyond.value.set(S.shade.beyond);
  renderer.setRenderTarget(null); renderer.render(quadScene, quadCam);
}
(function loop() { requestAnimationFrame(loop); controls.update(); if (needs) { needs = false; drawScene(); updateNorthArrow(); } })();

// Opacity for any layer, kept by layer id so a rebuilt model keeps it. Envelopes take the value as their own opacity.
// ------------------------------------------------------------------ existing buildings: pick, delete, restore
// Every roof, wall and verandah triangle is tagged with the building it belongs to (from the building map the model was
// built from). Deleting a building drops its triangles from the drawing and from the shadows; nothing is rebuilt.
const BLD_LAYERS = ['roofs', 'walls', 'verandah'];
function bAt(x, y, rad) { const B = S.blab; if (!B) return 0; const j0 = Math.floor(x / B.cell), i0 = Math.floor(y / B.cell);
  for (let r = 0; r <= rad; r++) for (let di = -r; di <= r; di++) for (let dj = -r; dj <= r; dj++) { if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue; const i = i0 + di, j = j0 + dj; if (i < 0 || j < 0 || i >= B.H || j >= B.W) continue; const v = B.lab[i * B.W + j]; if (v) return v; } return 0; }
function tagBuildings(nodes) {
  for (const n of nodes) { if (!BLD_LAYERS.includes(n.name)) continue; const g = n.geometry, P = g.attributes.position.array, I = g.index.array, nt = I.length / 3, tb = new Int32Array(nt), rad = n.name === 'verandah' ? 16 : n.name === 'walls' ? 2 : 1;
    for (let t = 0; t < nt; t++) { let x = 0, y = 0; for (let e = 0; e < 3; e++) { const v = I[t * 3 + e]; x += P[v * 3]; y -= P[v * 3 + 2]; } tb[t] = bAt(x / 3, y / 3, rad); }
    g.userData.triB = tb; g.userData.fullIdx = I.slice(); }
  // carry deletions over to the new model by position
  if (S.removedB && S.removedB.length) for (const r of S.removedB) r.id = bAt(r.pt[0], r.pt[1], 2);
  applyRemoved(nodes);
}
// building under a picked triangle, from its own corners (triangle order changes when the pick tree is rebuilt, so never look up by face number)
function bldOfFace(mesh, f) { const g = mesh.geometry, u = g.userData;
  // the building ids saved per triangle (also in projects), found by the triangle's own three corners
  if (u.triB && u.fullIdx) { if (!u.keyB) { u.keyB = new Map(); const I = u.fullIdx; for (let t = 0; t < u.triB.length; t++) if (u.triB[t]) u.keyB.set(triKey(I[t * 3], I[t * 3 + 1], I[t * 3 + 2]), u.triB[t]); } const id = u.keyB.get(triKey(f.a, f.b, f.c)); if (id) return id; }
  const P = g.attributes.position.array; let x = 0, y = 0; for (const v of [f.a, f.b, f.c]) { x += P[v * 3]; y -= P[v * 3 + 2]; } let n = mesh; while (n && !BLD_LAYERS.includes(n.name)) n = n.parent; const nm = n ? n.name : mesh.name; return bAt(x / 3, y / 3, nm === 'verandah' ? 16 : nm === 'walls' ? 2 : 1); }
function triKey(a, b, c) { if (a > b) [a, b] = [b, a]; if (b > c) [b, c] = [c, b]; if (a > b) [a, b] = [b, a]; return a + ',' + b + ',' + c; }
function bldMeshes(nodes) { const out = []; for (const n of nodes || S.layers.filter(l => l.kind === 'context').map(l => l.object)) n.traverse(o => { if (o.isMesh && o.geometry.userData.triB) out.push(o); }); return out; }
function applyRemoved(nodes) {
  const gone = new Set((S.removedB || []).map(r => r.id).filter(Boolean));
  for (const m of bldMeshes(nodes)) { const g = m.geometry, full = g.userData.fullIdx, tb = g.userData.triB, keep = [], map = [];
    for (let t = 0; t < tb.length; t++) if (!gone.has(tb[t])) { keep.push(full[t * 3], full[t * 3 + 1], full[t * 3 + 2]); map.push(t); }
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(keep), 1)); if (g.boundsTree) g.computeBoundsTree(); }
  dirty(); renderRemoved();
}
let bSel = null, bHi = null;
function selectBuilding(id) {
  if (bHi) { bHi.removeFromParent(); bHi.geometry.dispose(); bHi = null; } bSel = id || null; $('bldEdit').hidden = !bSel; if (!bSel) { dirty(); return; }
  select(null); S.onSelectProposal?.(); const pos = []; let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
  for (const m of bldMeshes()) { const g = m.geometry, P = g.attributes.position.array, I = g.userData.fullIdx, tb = g.userData.triB; for (let t = 0; t < tb.length; t++) if (tb[t] === bSel) for (let e = 0; e < 3; e++) { const v = I[t * 3 + e]; pos.push(P[v * 3], P[v * 3 + 1] + 0.03, P[v * 3 + 2]); x0 = Math.min(x0, P[v * 3]); x1 = Math.max(x1, P[v * 3]); y0 = Math.min(y0, -P[v * 3 + 2]); y1 = Math.max(y1, -P[v * 3 + 2]); } }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  bHi = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: '#e0663a', transparent: true, opacity: 0.55, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 })); bHi.raycast = () => {}; bHi.renderOrder = 6; world.add(bHi);
  let area = 0, inPt = null; const B = S.blab; if (B) { let cells = 0; for (let k = 0; k < B.lab.length; k++) if (B.lab[k] === bSel) cells++; area = cells * B.cell * B.cell; }
  else for (const m of bldMeshes()) { let n = m; while (n && !BLD_LAYERS.includes(n.name)) n = n.parent; if ((n ? n.name : m.name) !== 'roofs') continue; const g = m.geometry, P = g.attributes.position.array, I = g.userData.fullIdx, tb = g.userData.triB;
    for (let t = 0; t < tb.length; t++) if (tb[t] === bSel) { const [a1, b1, c1] = [I[t * 3], I[t * 3 + 1], I[t * 3 + 2]], ax = P[a1 * 3], ay = -P[a1 * 3 + 2], bx = P[b1 * 3], by = -P[b1 * 3 + 2], cx = P[c1 * 3], cy = -P[c1 * 3 + 2]; area += Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2; if (!inPt) inPt = [(ax + bx + cx) / 3, (ay + by + cy) / 3]; } }
  $('bldInfo').textContent = `Existing building, about ${Math.round(area)} m² footprint, ${Math.round(x1 - x0)} × ${Math.round(y1 - y0)} m.`; S.bldSel = { id: bSel, pt: inPt || [(x0 + x1) / 2, (y0 + y1) / 2] }; dirty();
}
function deleteBuilding() {
  if (!bSel) return; S.removedB = S.removedB || []; const B = S.blab; let pt = S.bldSel.pt;
  if (B) { for (let k = 0; k < B.lab.length; k++) if (B.lab[k] === bSel) { const i = (k / B.W) | 0, j = k - i * B.W; pt = [(j + 0.5) * B.cell, (i + 0.5) * B.cell]; break; } }      // a point inside it, for finding it again after a rebuild
  S.removedB.push({ id: bSel, pt, label: `Building ${S.removedB.length + 1}`, area: +($('bldInfo').textContent.match(/about (\d+)/)?.[1] || 0) }); selectBuilding(null); applyRemoved(); toast('Building deleted. Restore it from the list in the Select tool.', 5000);
}
function renderRemoved() { const box = $('bldRemoved'); if (!box) return; box.replaceChildren(); const R = S.removedB || []; $('bldRemovedBox').hidden = !R.length; $('bldRemovedN').textContent = R.length;
  R.forEach((r, k) => { const b = el('button', { textContent: 'Restore', style: 'flex:none' }); b.onclick = () => { R.splice(k, 1); applyRemoved(); }; box.append(el('div', { className: 'layer' }, el('span', { className: 'lname', textContent: `${r.label}${r.area ? `, ${r.area} m²` : ''}${r.id ? '' : ' (not found in this model)'}` }), b)); }); }
function applyStyle(L) {
  const op = L.opacity ?? 1; S.layerOp = S.layerOp || {}; S.layerOp[L.id] = op;
  L.object.traverse(o => { const m = o.material; if (!m) return; for (const x of Array.isArray(m) ? m : [m]) { const u = x.userData; if (u.op0 == null) { u.op0 = x.opacity; u.tr0 = x.transparent; u.dw0 = x.depthWrite; }
    if (o.userData.envShell) { x.opacity = op; x.transparent = true; } else if (L.id === 'lotenv') x.opacity = Math.min(1, 0.3 + op);
    else { x.opacity = u.op0 * op; x.transparent = u.tr0 || op < 0.999; x.depthWrite = op < 0.999 ? false : u.dw0; } x.needsUpdate = true; } });
  dirty();
}
function applyVis(L) {
  if (L.id === 'canopy') {                                   // hidden canopy can still cast tree shade
    const cast = S.treeShade && S.sun.on; L.object.visible = L.visible || cast;
    L.object.traverse(o => { if (o.isMesh) { o.material.colorWrite = L.visible; o.material.depthWrite = L.visible; } });
  } else L.object.visible = L.visible;
}
let discTex = null;
function disc() { if (discTex) return discTex; const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d'); g.fillStyle = '#fff'; g.beginPath(); g.arc(32, 32, 30, 0, 7); g.fill(); discTex = new THREE.CanvasTexture(c); return discTex; }
function setupTreePoints(o, color) {                         // o: THREE.Points with position + (shade | color)
  const g = o.geometry, src = g.userData.src || { pos: g.attributes.position.array, shade: g.attributes.shade ? g.attributes.shade.array : Float32Array.from({ length: g.attributes.position.count }, (_, i) => g.attributes.color ? g.attributes.color.array[i * 3] : 1) };
  g.userData.src = src; const n = src.shade.length, m = S.tree.fill, pos = new Float32Array(n * m * 3), col = new Float32Array(n * m * 3); let seed = 12345;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let i = 0, o2 = 0; i < n; i++) for (let k = 0; k < m; k++, o2 += 3) {      // copy 0 is the measured return; the rest are jittered fill
    const r = k ? 0.45 * Math.sqrt(rnd()) : 0, a = rnd() * 6.2832, dy = k ? (rnd() - 0.5) * 0.6 : 0;
    pos[o2] = src.pos[i * 3] + r * Math.cos(a); pos[o2 + 1] = src.pos[i * 3 + 1] + dy; pos[o2 + 2] = src.pos[i * 3 + 2] + r * Math.sin(a);
    const s = 0.55 + 0.45 * src.shade[i]; col[o2] = col[o2 + 1] = col[o2 + 2] = s;
  }
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(col, 3)); g.computeBoundingSphere();
  o.material = new THREE.PointsMaterial({ color, size: S.tree.size, sizeAttenuation: true, vertexColors: true, map: disc(), alphaTest: 0.5 * S.tree.opacity, transparent: S.tree.opacity < 1, opacity: S.tree.opacity, depthWrite: S.tree.opacity >= 1 });
  o.castShadow = false; o.receiveShadow = false; o.raycast = () => {};
}
const clay = (color) => new THREE.MeshStandardMaterial({ color, roughness: 1, metalness: 0, flatShading: true, side: THREE.DoubleSide });

// ------------------------------------------------------------------ helpers
const sceneBox = () => { const b = new THREE.Box3(); S.layers.filter(l => l.kind === 'context').forEach(l => b.expandByObject(l.object)); return b; };
const toNZTM = (p) => ({ e: S.origin[0] + p.x, n: S.origin[1] - p.z, rl: p.y });
const fromNZTM = (e, n, rl) => new THREE.Vector3(e - S.origin[0], rl, -(n - S.origin[1]));
const ray = new THREE.Raycaster(); ray.firstHitOnly = true;
function groundAt(x, z) {
  const g = S.layers.find(l => l.id === 'ground'); if (!g) return null;
  ray.set(new THREE.Vector3(x, 5000, z), new THREE.Vector3(0, -1, 0));
  const hit = ray.intersectObject(g.object, true)[0]; return hit ? hit.point.y : null;
}
function pick(ev, objs) {
  const r = canvas.getBoundingClientRect();
  const m = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(m, camera);
  return ray.intersectObjects(objs, true)[0] || null;
}
const solids = () => S.layers.filter(l => l.kind !== 'points' && l.visible).map(l => l.object);
function toast(msg, ms = 3500) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, ms); }

// ------------------------------------------------------------------ loading
function installContext(nodes, meta, label) {
  S.layers.filter(l => l.kind === 'context').forEach(removeLayer);
  S.meta = meta; S.origin = meta.origin_nztm || [0, 0, 0];
  for (const node of nodes) {
    const st = CONTEXT_STYLE[node.name] || { label: node.name, color: '#f1f0ec', note: '' };
    node.traverse(o => {
      if (o.isPoints) return setupTreePoints(o, st.color);
      if (o.isLine) { o.material = new THREE.LineBasicMaterial({ color: st.color }); o.raycast = () => {}; return; }
      if (!o.isMesh) return;
      o.geometry.computeVertexNormals(); o.geometry.computeBoundsTree();
      o.material = clay(st.color); o.castShadow = true; o.receiveShadow = true;
    });
    world.add(node);
    const L = { id: node.name, name: st.label, kind: 'context', object: node, color: st.color, visible: true, note: st.note };
    S.layers.push(L);
  }
  const hasPts = S.layers.some(l => l.id === 'treepts'); $('treeMode').value = hasPts ? 'points' : 'solid'; $('treeBox').hidden = !S.layers.some(l => l.id === 'canopy');
  setTreeMode();
  const geo = meta.geo || {};
  $('ctxInfo').textContent = meta.name ? `${meta.name} · ${Math.round(meta.extent_m?.[0])} × ${Math.round(meta.extent_m?.[1])} m` : (label || 'Context loaded');
  $('ctxCap').textContent = geo.captured ? `LiDAR captured ${geo.captured}` : '';
  $('empty').hidden = true; $('hideInferred').checked = false;
  renderReport(); frameAll(); fitShadow(); updateSun(); renderLayers();
  if (S.onContext) S.onContext();
}
async function loadContext(buf, label) {
  const gltf = await new GLTFLoader().parseAsync(buf, '');
  S.pts = null; $('roofBox').hidden = true; installContext([...gltf.scene.children], gltf.scene.userData || {}, label);
}
const busy = (msg) => new Promise(r => { $('busy').hidden = !msg; $('busyMsg').textContent = msg || ''; requestAnimationFrame(() => setTimeout(r, 0)); });
async function loadLidar(file) {
  try {
    await busy('Reading ' + file.name + '…');
    const pts = await readPoints(await file.arrayBuffer(), () => createLazPerf({ wasmBinary: lazWasm }), busy);
    await busy('Building the terrain grid…'); const big = Math.max(pts.header.max[0] - pts.header.min[0], pts.header.max[1] - pts.header.min[1]) > 800;
    S.lidarRef = null; const sp = splitDetail(pts, S.detail, big ? 2 : 1); S.pts = sp.pts; S.acc = sp.acc; S.hole = sp.hole; S.terrain = terrainGrid(sp.acc); S.ptsName = file.name; await rebuild(true);
    if (sp.hole) toast(`Large tile: full detail for the central ${Math.round(sp.hole[2])} m, simplified ground and buildings beyond.`, 8000);
  } catch (e) { console.error(e); toast('Could not process ' + file.name + ': ' + (e.message || e), 9000); }
  finally { await busy(''); }
}
// Several tiles dropped together are joined into one area. bbox (NZTM [minE, minN, maxE, maxN]) is optional.
async function loadLidarFiles(files, bbox) {
  try {
    let e0 = Infinity, n0 = Infinity; for (const f of files) { const h = parseHeader(await f.slice(0, 65536).arrayBuffer()); e0 = Math.min(e0, h.min[0]); n0 = Math.min(n0, h.min[1]); }
    const org = bbox ? [Math.floor(bbox[0]), Math.floor(bbox[1])] : [Math.floor(e0), Math.floor(n0)], parts = [];
    for (let i = 0; i < files.length; i++) { await busy(`Reading tile ${i + 1} of ${files.length}…`); const p = await readPoints(await files[i].arrayBuffer(), () => createLazPerf({ wasmBinary: lazWasm }), busy, { origin: org, bbox }); if (p.n) parts.push(p); }
    if (!parts.length) throw new Error('none of the tiles has points in that area');
    const pts = mergePoints(parts); let x1 = 0, y1 = 0; for (let k = 0; k < pts.n; k += 97) { if (pts.x[k] > x1) x1 = pts.x[k]; if (pts.y[k] > y1) y1 = pts.y[k]; }
    await busy('Building the terrain grid…'); S.lidarRef = null; const sp = splitDetail(pts, S.detail, Math.max(x1, y1) > 800 ? 2 : 1); S.pts = sp.pts; S.acc = sp.acc; S.hole = sp.hole; S.terrain = terrainGrid(sp.acc); S.ptsName = files[0].name.replace(/\.(laz|las)$/i, '') + (files.length > 1 ? `_and_${files.length - 1}_more.laz` : '.laz'); await rebuild(true);
    if (sp.hole) toast(`Large area: full detail for the central ${Math.round(sp.hole[2])} m, simplified ground and buildings beyond.`, 8000);
  } catch (e) { console.error(e); toast('Could not process the tiles: ' + (e.message || e), 9000); }
  finally { await busy(''); }
}
async function rebuild(first) {
  const pts = S.pts; if (!pts) return;
  try {
    const view = first ? null : { pos: camera.position.clone(), tgt: controls.target.clone() };
    const ext = S.hole ? [S.hole[2], S.hole[3]] : null, near = (p) => !ext || p.rings.some(r => { for (let k = 0; k < r.length; k += 2) if (r[k] > -60 && r[k + 1] > -60 && r[k] < ext[0] + 60 && r[k + 1] < ext[1] + 60) return true; return false; });
    const local0 = (polys) => polys && polys.map(p => ({ attrs: p.attrs, rings: p.rings.map(r => { const o = new Float64Array(r.length); for (let k = 0; k < r.length; k += 2) { o[k] = r[k] - pts.origin[0]; o[k + 1] = r[k + 1] - pts.origin[1]; } return o; }) })), local = (polys) => { const l = local0(polys); return l && l.filter(near); };
    const out = await buildClay(pts, { ...(ROOF_PRESETS[S.roof] || {}), vegMode: S.veg, ...(S.roofMethod ? { roofMethod: S.roofMethod } : {}), outlines: local(S.shp.outlines), titles: local(S.shp.titles), osm: local(S.shp.osm) }, busy);
    const name = S.ptsName.replace(/\.(laz|las)$/i, '');
    const geo = { captured: pts.captured, timezone: 'Pacific/Auckland' };
    if (pts.isNZTM) { const g = nztmToLatLon(pts.origin[0] + out.extent[0] / 2, pts.origin[1] + out.extent[1] / 2); geo.lat = g.lat; geo.lon = g.lon; geo.grid_convergence_deg = g.convergence; }
    else if (first) toast('This file is not in NZTM2000, so sun angles use a default Waikato location. Check before relying on shadows.', 9000);
    const meta = { name, source: S.ptsName, origin_nztm: pts.origin, extent_m: out.extent, geo, report: out.report, params: out.params };
    if (first && !(S.shp.outlines && S.shp.outlines.length) && !(S.shp.osm && S.shp.osm.length)) setTimeout(() => toast('No building outlines were used, so walls follow the 0.5 m LiDAR grid and look stepped on streets that run at an angle. Add LINZ building outlines (or fetch the area again) for straight walls.', 14000), 2500);
    const nodes = Object.entries(out.meshes).filter(([, m]) => m.idx.length).map(([k, m]) => {
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(m.pos, 3)); g.setIndex(new THREE.BufferAttribute(m.idx, 1));
      const mesh = new THREE.Mesh(g); mesh.name = k; return mesh;
    });
    if (out.buildings) { S.blab = out.buildings; tagBuildings(nodes); }
    if (out.treePoints.shade.length) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(out.treePoints.pos, 3)); g.setAttribute('shade', new THREE.BufferAttribute(out.treePoints.shade, 1)); const p = new THREE.Points(g); p.name = 'treepts'; nodes.splice(3, 0, p); }
    if (out.titleLines && out.titleLines.length) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(out.titleLines, 3)); const l = new THREE.LineSegments(g); l.name = 'titles'; nodes.push(l); }
    if (S.hole && S.terrain) { await busy('Building the wider area…'); const co = buildCoarse(S.terrain, S.hole); meta.report.wider_area_buildings_m2 = co.building_m2; meta.full_extent_m = [S.terrain.W * S.terrain.cell, S.terrain.H * S.terrain.cell];
      for (const [k, m] of [['far_ground', co.ground], ['far_buildings', co.buildings]]) if (m.idx.length) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(m.pos, 3)); g.setIndex(new THREE.BufferAttribute(m.idx, 1)); const mesh = new THREE.Mesh(g); mesh.name = k; nodes.push(mesh); } }
    $('roofBox').hidden = false; $('relinkBox').hidden = true; installContext(nodes, meta, name); installPoints(out.points.pos, out.points.cls);
    if (view) { camera.position.copy(view.pos); controls.target.copy(view.tgt); dirty(); }
  } finally { await busy(''); }
}
async function loadShp(file, kind, dbf) {
  const rows = dbf ? readDbf(await dbf.arrayBuffer()) : null;
  await installPolys(file.name, readShp(await file.arrayBuffer(), rows), kind);
}
async function loadJsonPolys(file, kind) { await installPolys(file.name, readPolyJson(await file.text()), kind); }
async function installPolys(name, parsed, kind) {
  const { polys, isLatLon } = parsed; if (parsed.osm) kind = kind || 'osm';
  if (isLatLon) for (const p of polys) for (const r of p.rings) for (let k = 0; k < r.length; k += 2) { const [e, n] = latLonToNztm(r[k + 1], r[k]); r[k] = e; r[k + 1] = n; }
  kind = kind || (/title|parcel|propert|boundar|cadast/i.test(name) ? 'titles' : /osm|openstreetmap|overpass/i.test(name) ? 'osm' : /build|outline|footprint/i.test(name) ? 'outlines' : null);
  if (!kind) { S.pendingPolys = { name, parsed: { polys, isLatLon: false } }; $('shpAsk').hidden = false; $('shpAskName').textContent = name; return; }
  S.shp[kind] = polys; renderInputs();
  if (S.pts) { try { await rebuild(false); } finally { await busy(''); } } else toast(`${polys.length} ${kind === 'titles' ? 'property boundaries' : kind === 'osm' ? 'OSM buildings' : 'building outlines'} loaded. They will be used when you add the point cloud.`, 6000);
}
function renderInputs() {
  const box = $('inputs'); box.replaceChildren();
  for (const [k, label] of [['outlines', 'LINZ building outlines'], ['osm', 'OSM buildings'], ['titles', 'Property boundaries']]) { if (!S.shp[k]) continue; const x = el('button', { className: 'x', textContent: '×', title: 'Remove' }); x.onclick = () => { S.shp[k] = null; renderInputs(); if (S.pts) rebuild(false); }; box.append(el('div', { className: 'rrow' }, el('span', { textContent: `${label}: ${S.shp[k].length.toLocaleString('en-NZ')} polygons` }), x)); }
}
function setTreeMode() {
  const m = $('treeMode').value, pts = S.layers.find(l => l.id === 'treepts'), can = S.layers.find(l => l.id === 'canopy');
  if (pts) pts.visible = m !== 'solid' && m !== 'none'; if (can) can.visible = m === 'solid' || m === 'both';
  const tr = S.layers.find(l => l.id === 'trunks'); if (tr) tr.visible = m !== 'none';
  S.layers.forEach(applyVis); renderLayers(); dirty();
}
function restyleTrees(refill) {
  const L = S.layers.find(l => l.id === 'treepts'); if (!L) return;
  L.object.traverse(o => { if (!o.isPoints) return; if (refill) return setupTreePoints(o, L.color); const mt = o.material; mt.size = S.tree.size; mt.opacity = S.tree.opacity; mt.transparent = S.tree.opacity < 1; mt.depthWrite = S.tree.opacity >= 1; mt.alphaTest = 0.5 * S.tree.opacity; mt.needsUpdate = true; }); dirty();
}
function renderReport() {
  const r = S.meta?.report, box = $('report'); box.replaceChildren(); $('reportWrap').hidden = !r; if (!r) return;
  const n = (v) => Number(v).toLocaleString('en-NZ');
  const rows = [['Points read', n(r.points_in)], ['Noise removed (classified)', n(r.noise_classified)], ['Noise removed (height check)', n(r.noise_height_filter ?? 0)],
    ['Buildings', n(r.buildings)], ...(r.osm_outlines_added != null ? [['OSM outlines added where LINZ has none', n(r.osm_outlines_added)]] : []), ...(r.outlines_in_tile != null ? [['LINZ outlines in tile', n(r.outlines_in_tile)], ['Outlines with no LiDAR building (not built)', n(r.outlines_without_lidar_building)], ['LiDAR buildings with no outline', n(r.lidar_only_buildings)]] : []), ...(r.verandah_m2 != null ? [['Verandahs / canopies', n(r.verandah_m2) + ' m² in ' + n(r.verandah_runs) + ' runs']] : []), ...(r.road_parcels_excluded ? [['Road / rail / hydro parcels set aside', n(r.road_parcels_excluded)]] : []), ['Parapets on outer walls', r.parapet_wall_m != null ? n(r.parapet_wall_m) + ' m' : '–'], ['Parapets between roofs', r.parapet_between_roofs_m != null ? n(r.parapet_between_roofs_m) + ' m' : '–'], ...(r.parapet_raked_runs ? [['Raked parapet runs (gables)', n(r.parapet_raked_runs)]] : []), ...(r.open_land_parcels != null ? [['Parcels treated as open land (reserve / road)', n(r.open_land_parcels)]] : []), ['Roof facets', r.roof_facets != null ? n(r.roof_facets) : '–'], ['Trees with trunk', n(r.trees)], ['Crown underside measured', r.crown_underside_measured_pct != null ? r.crown_underside_measured_pct + '% of canopy' : '–'],
    ['“Vegetation” reclassified as building (parapets, eaves)', n(r.vegetation_points_reclassified_as_building ?? r.veg_points_dropped_at_buildings ?? 0)], ['Footprint added from those', r.footprint_m2_added_from_parapets != null ? n(r.footprint_m2_added_from_parapets) + ' m²' : '–'], ['Low vegetation patches removed', n(r.low_vegetation_patches_removed ?? r.clutter_blobs_dropped ?? 0)], ['Patches with no high vegetation removed', n(r.patches_without_high_vegetation_removed ?? 0)]];
  for (const [k, v] of rows) box.append(el('div', { className: 'rrow' }, el('span', { textContent: k }), el('b', { textContent: v })));
}
function loadPoints(buf) {
  const dv = new DataView(buf);
  if (String.fromCharCode(...new Uint8Array(buf, 0, 4)) !== 'PTS1') throw new Error('Not a PTS1 point file');
  const n = dv.getUint32(4, true), xyz = new Float32Array(buf.slice(8, 8 + n * 12)), cls = new Uint8Array(buf, 8 + n * 12, n), pos = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { pos[i * 3] = xyz[i * 3]; pos[i * 3 + 1] = xyz[i * 3 + 2]; pos[i * 3 + 2] = -xyz[i * 3 + 1]; }
  installPoints(pos, cls);
}
function installPoints(pos, cls) {
  const n = cls.length, col = new Float32Array(n * 3);
  const C = { 2: [0.62, 0.56, 0.47], 3: [0.55, 0.72, 0.42], 4: [0.38, 0.62, 0.33], 5: [0.2, 0.47, 0.25], 6: [0.74, 0.36, 0.3] };
  for (let i = 0; i < n; i++) { const c = C[cls[i]] || [0.5, 0.5, 0.5]; col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2]; }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const p = new THREE.Points(g, new THREE.PointsMaterial({ size: 1.6, sizeAttenuation: false, vertexColors: true }));
  S.layers.filter(l => l.kind === 'points').forEach(removeLayer);
  world.add(p); p.userData.cls = cls;
  S.layers.push({ id: 'points', name: `Point cloud (${(n / 1e6).toFixed(2)} M)`, kind: 'points', object: p, color: null, visible: false, note: 'cleaned, by class' });
  p.visible = false; renderLayers(); dirty();
}
let propCount = 0;
async function loadProposal(file) {
  const ext = file.name.split('.').pop().toLowerCase(); const buf = await file.arrayBuffer();
  let obj;
  if (ext === 'obj') obj = new OBJLoader().parse(new TextDecoder().decode(buf));
  else if (ext === 'stl') obj = new THREE.Mesh(new STLLoader().parse(buf));
  else if (ext === 'glb' || ext === 'gltf') obj = (await new GLTFLoader().parseAsync(buf, '')).scene;
  else throw new Error('Unsupported model type: .' + ext);
  addProposal(obj, file.name.replace(/\.[^.]+$/, ''), ext === 'glb' || ext === 'gltf' ? 'y' : 'z');
}
function addProposal(obj, name, up = 'z', unit = 1) {
  const color = '#d9482b';
  obj.traverse(o => { if (o.isMesh) { if (!o.geometry.attributes.normal) o.geometry.computeVertexNormals(); o.material = clay(color); o.castShadow = true; o.receiveShadow = true; } });
  // Shadow rendering nudges each surface along its normal, so a model exported inside-out would shade itself.
  // A closed, consistently wound mesh has positive volume; if this one is negative, turn its normals round.
  obj.traverse(o => { if (!o.isMesh) return; const g = o.geometry, p = g.attributes.position, ix = g.index, nT = (ix ? ix.count : p.count) / 3; let vol = 0; const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    for (let t = 0; t < nT; t++) { const i0 = ix ? ix.getX(t * 3) : t * 3, i1 = ix ? ix.getX(t * 3 + 1) : t * 3 + 1, i2 = ix ? ix.getX(t * 3 + 2) : t * 3 + 2; a.fromBufferAttribute(p, i0); b.fromBufferAttribute(p, i1); c.fromBufferAttribute(p, i2); vol += a.dot(b.cross(c)); }
    if (vol < 0) { const n = g.attributes.normal; for (let i = 0; i < n.array.length; i++) n.array[i] = -n.array[i]; n.needsUpdate = true; } });
  const inner = new THREE.Group(); inner.add(obj);           // axis + unit conversion, recentred on base
  const pivot = new THREE.Group(); pivot.add(inner); pivot.name = name;
  const L = { id: 'p' + (++propCount), name, kind: 'proposal', object: pivot, inner, raw: obj, color, visible: true, note: 'proposed', up, unit };
  applyImportFrame(L);
  // place at the centre of the current view, on the ground
  const t = controls.target; const gy = groundAt(t.x, t.z);
  pivot.position.set(t.x, gy ?? t.y, t.z);
  world.add(pivot); S.layers.push(L); select(L); renderLayers(); dirty();
  const s = new THREE.Box3().setFromObject(pivot).getSize(new THREE.Vector3());
  toast(`${name}: ${s.x.toFixed(1)} × ${s.z.toFixed(1)} m, ${s.y.toFixed(1)} m high. Check the size reads right — change units if not.`, 6000);
}
function applyImportFrame(L) {
  const { inner, raw } = L;
  raw.position.set(0, 0, 0); inner.rotation.set(L.up === 'z' ? -Math.PI / 2 : 0, 0, 0); inner.scale.setScalar(L.unit); inner.position.set(0, 0, 0);
  inner.updateMatrixWorld(true);
  const parentInv = new THREE.Matrix4().copy(L.object.matrixWorld).invert();
  const b = new THREE.Box3();
  raw.traverse(o => { if (o.isMesh) { o.geometry.computeBoundingBox(); b.union(o.geometry.boundingBox.clone().applyMatrix4(new THREE.Matrix4().multiplyMatrices(parentInv, o.matrixWorld))); } });
  const c = b.getCenter(new THREE.Vector3());
  inner.position.set(-c.x, -b.min.y, -c.z);                  // pivot = centre of the model's base
}
function removeLayer(L) {
  if (S.selected === L) select(null);
  L.object.removeFromParent(); L.object.traverse?.(o => { o.geometry?.dispose?.(); o.material?.dispose?.(); });
  S.layers.splice(S.layers.indexOf(L), 1); renderLayers(); dirty();
}
async function handleFiles(files) {
  files = await X.takeFiles([...files]); if (!files.length) return;
  files = [...files].sort((a, b) => (/\.(shp|geojson|json)$/i.test(b.name) ? 1 : 0) - (/\.(shp|geojson|json)$/i.test(a.name) ? 1 : 0));       // outlines first, so one rebuild covers them
  const laz = files.find(f => /\.(laz|las)$/i.test(f.name)), hold = S.pts; if (laz) S.pts = null;
  const lazs = files.filter(f => /\.(laz|las)$/i.test(f.name)); if (lazs.length > 1) { const first = files.filter(f => /\.(shp|geojson|json|dbf)$/i.test(f.name)); for (const f of first) { try { const ext = f.name.split('.').pop().toLowerCase(); if (ext === 'shp') await loadShp(f, null, files.find(d => /\.dbf$/i.test(d.name) && d.name.replace(/\.dbf$/i, '').toLowerCase() === f.name.replace(/\.shp$/i, '').toLowerCase())); else if (ext !== 'dbf' && !/demo/i.test(f.name)) await loadJsonPolys(f); } catch (e) { toast('Could not load ' + f.name + ': ' + e.message, 6000); } } await loadLidarFiles(lazs); files = files.filter(f => !lazs.includes(f) && !first.includes(f)); }
  for (const f of files) {
    try {
      const ext = f.name.split('.').pop().toLowerCase();
      if (ext === 'lazproj') { await PRJ.openProject(f); return; }
      if (ext === 'dxf') { await LOTS.importDxf(f); continue; }
      if (ext === 'bin') loadPoints(await f.arrayBuffer());
      else if (ext === 'glb' && /_clay\.glb$/i.test(f.name)) await loadContext(await f.arrayBuffer(), f.name);
      else if (ext === 'glb' && !S.layers.some(l => l.kind === 'context')) await loadContext(await f.arrayBuffer(), f.name);
      else if (ext === 'laz' || ext === 'las') await loadLidar(f);
      else if (ext === 'shp') await loadShp(f, null, files.find(d => /\.dbf$/i.test(d.name) && d.name.replace(/\.dbf$/i, '').toLowerCase() === f.name.replace(/\.shp$/i, '').toLowerCase()));
      else if (ext === 'geojson' || (ext === 'json' && !/demo/i.test(f.name))) await loadJsonPolys(f);
      else if (['dbf', 'shx', 'prj', 'cpg', 'qix', 'sbn', 'sbx', 'xml', 'txt', 'vrt', 'zip'].includes(ext)) continue;
      else await loadProposal(f);
    } catch (e) { console.error(e); toast('Could not load ' + f.name + ': ' + e.message, 6000); }
  }
  await X.afterFiles();
}

// ------------------------------------------------------------------ layers UI
function renderLayers() {
  renderKey();
  const box = $('layers'); box.replaceChildren(); S.layerShut = S.layerShut || {}; let lastG = null;
  const groupOf = (L) => L.kind === 'context' || L.kind === 'points' ? 'Context model' : 'Proposals and site', order = (L) => groupOf(L) === 'Context model' ? 0 : 1;
  for (const L of S.layers.slice().sort((p, q) => order(p) - order(q))) {
    const G = groupOf(L); if (G !== lastG) { lastG = G; const n = S.layers.filter(x => groupOf(x) === G), h = el('div', { className: 'lgroup' + (S.layerShut[G] ? ' shut' : '') }, el('span', { textContent: G }), el('span', { className: 'note', textContent: `${n.filter(x => x.visible).length} of ${n.length} shown` })); h.onclick = () => { S.layerShut[G] = !S.layerShut[G]; renderLayers(); }; box.append(h); }
    if (S.layerShut[G]) continue;
    if (L.opacity == null && S.layerOp && S.layerOp[L.id] != null && S.layerOp[L.id] !== 1) { L.opacity = S.layerOp[L.id]; applyStyle(L); }
    const row = el('div', { className: 'layer' + (S.selected === L ? ' sel' : '') });
    const vis = el('input', { type: 'checkbox', checked: L.visible, title: 'Show / hide' });
    vis.onchange = () => { L.visible = vis.checked; applyVis(L); if (S.selected === L && !L.visible) select(null); dirty(); };
    row.append(vis);
    if (L.color) {
      const sw = el('input', { type: 'color', value: L.color, title: 'Colour' });
      sw.oninput = () => { L.color = sw.value; renderKey(); L.object.traverse(o => { if (o.isMesh || o.isPoints || o.isLine) o.material.color.set(sw.value); }); dirty(); };
      row.append(sw);
    } else row.append(el('span', { className: 'swatchless' }));
    const nm = el('span', { className: 'lname', textContent: L.name });
    row.append(nm, el('span', { className: 'note', textContent: L.note || '' }));
    S.layerOpen = S.layerOpen || {}; const more = el('button', { className: 'x lmore' + (S.layerOpen[L.id] ? ' on' : ''), textContent: '⋯', title: 'Opacity' }); more.onclick = () => { S.layerOpen[L.id] = !S.layerOpen[L.id]; renderLayers(); }; row.append(more);
    if (L.kind === 'proposal' && !L.lot) {
      nm.onclick = () => select(L); nm.classList.add('click');
      const del = el('button', { className: 'x', textContent: '×', title: 'Remove layer' }); del.onclick = () => removeLayer(L); row.append(del);
    }
    box.append(row);
    if (S.layerOpen[L.id]) { const op = L.opacity ?? 1, sl = el('input', { type: 'range', min: 0.05, max: 1, step: 0.05, value: op, style: 'flex:1' }), val = el('span', { className: 'note', textContent: Math.round(op * 100) + '%', style: 'width:34px;text-align:right' });
      sl.oninput = () => { L.opacity = +sl.value; val.textContent = Math.round(L.opacity * 100) + '%'; applyStyle(L); }; box.append(el('div', { className: 'layer', style: 'padding-left:24px' }, el('span', { className: 'note', textContent: 'Opacity', style: 'width:48px' }), sl, val)); }
  }
  $('noProp').hidden = S.layers.some(l => l.kind === 'proposal');
}
$('clayAll').onclick = () => { S.layers.filter(l => l.kind === 'context').forEach(l => { l.color = '#f4f3ef'; l.object.traverse(o => { if (o.isMesh || o.isPoints || o.isLine) o.material.color.set(l.color); }); }); renderLayers(); dirty(); };
$('hideInferred').onchange = (e) => { S.layers.filter(l => l.note === 'inferred').forEach(l => { l.visible = !e.target.checked; applyVis(l); }); renderLayers(); dirty(); };
$('treeMode').onchange = setTreeMode;
$('shpO').onclick = () => { $('shpAsk').hidden = true; installPolys(S.pendingPolys.name, S.pendingPolys.parsed, 'outlines'); };
$('shpT').onclick = () => { $('shpAsk').hidden = true; installPolys(S.pendingPolys.name, S.pendingPolys.parsed, 'titles'); };
$('treeSize').oninput = e => { S.tree.size = +e.target.value; restyleTrees(); };
$('treeOp').oninput = e => { S.tree.opacity = +e.target.value; restyleTrees(); };
$('treeFill').onchange = e => { S.tree.fill = +e.target.value; restyleTrees(true); };
$('treeShade').onchange = e => { S.treeShade = e.target.checked; S.layers.forEach(applyVis); dirty(); };
$('vegMode').onchange = e => { S.veg = e.target.value; rebuild(false).catch(err => toast('Rebuild failed: ' + err.message)); };
$('roofPreset').onchange = e => { S.roof = e.target.value; rebuild(false).catch(err => toast('Rebuild failed: ' + err.message)); };

// ------------------------------------------------------------------ proposal transform
function select(L) {
  if (L) S.onSelectProposal?.(); S.selected = L; if (L) { gizmo.attach(L.object); setMode(S.mode || 'translate'); } else gizmo.detach();
  $('xform').hidden = !L; if (L) { $('pUp').value = L.up; $('pUnit').value = String(L.unit); $('pName').textContent = L.name; }
  syncTransformUI(); renderLayers(); dirty();
}
function setMode(m) {
  S.mode = m; gizmo.setMode(m);
  gizmo.showX = m !== 'rotate'; gizmo.showZ = m !== 'rotate'; gizmo.showY = true;
  document.querySelectorAll('[data-mode]').forEach(b => b.classList.toggle('on', b.dataset.mode === m)); dirty();
}
function constrain() {
  const o = S.selected?.object; if (!o) return;
  o.rotation.x = 0; o.rotation.z = 0;
  if (S.mode === 'scale') { const s = [o.scale.x, o.scale.y, o.scale.z]; const k = s.find(v => Math.abs(v - S.lastScale) > 1e-6) ?? s[0]; o.scale.setScalar(Math.max(0.001, k)); }
  S.lastScale = o.scale.x;
}
function syncTransformUI() {
  const o = S.selected?.object; if (!o) return; const p = toNZTM(o.position);
  $('pE').value = p.e.toFixed(2); $('pN').value = p.n.toFixed(2); $('pRL').value = p.rl.toFixed(2);
  $('pRot').value = (((-THREE.MathUtils.radToDeg(o.rotation.y)) % 360 + 360) % 360).toFixed(1);
  $('pScale').value = o.scale.x.toFixed(3);
  const g = groundAt(o.position.x, o.position.z); $('pAGL').textContent = g == null ? '' : `base is ${(o.position.y - g).toFixed(2)} m above ground at pivot`;
}
function readTransformUI() {
  const o = S.selected?.object; if (!o) return;
  o.position.copy(fromNZTM(+$('pE').value, +$('pN').value, +$('pRL').value));
  o.rotation.set(0, -THREE.MathUtils.degToRad(+$('pRot').value), 0); o.scale.setScalar(Math.max(0.001, +$('pScale').value || 1)); S.lastScale = o.scale.x;
  syncTransformUI(); dirty();
}
['pE', 'pN', 'pRL', 'pRot', 'pScale'].forEach(id => $(id).onchange = readTransformUI);
document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => setMode(b.dataset.mode));
$('pDrop').onclick = () => { const o = S.selected?.object; if (!o) return; const g = groundAt(o.position.x, o.position.z); if (g != null) { o.position.y = g; syncTransformUI(); dirty(); } };
$('pUp').onchange = () => { const L = S.selected; if (!L) return; L.up = $('pUp').value; applyImportFrame(L); dirty(); };
$('pUnit').onchange = () => { const L = S.selected; if (!L) return; L.unit = +$('pUnit').value; applyImportFrame(L); dirty(); };
$('pDeselect').onclick = () => select(null);

// ------------------------------------------------------------------ sun
function tzOffsetMin(utcMs, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map(x => [x.type, x.value]));
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - utcMs) / 60000;
}
export function sunPosition(utcMs, lat, lon) {
  const rad = Math.PI / 180, n = utcMs / 86400000 + 2440587.5 - 2451545.0;
  const L = (280.460 + 0.9856474 * n) % 360, g = ((357.528 + 0.9856003 * n) % 360) * rad;
  const lam = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * rad, eps = (23.439 - 0.0000004 * n) * rad;
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam)), dec = Math.asin(Math.sin(eps) * Math.sin(lam));
  const gmst = (18.697374558 + 24.06570982441908 * n) % 24, ha = (gmst * 15 + lon) * rad - ra, la = lat * rad;
  const alt = Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(ha));
  const az = Math.atan2(-Math.sin(ha), Math.tan(dec) * Math.cos(la) - Math.sin(la) * Math.cos(ha));
  return { az: (az / rad + 360) % 360, alt: alt / rad };
}
let shadowFit = { c: new THREE.Vector3(), r: 400 };
function fitShadow() {
  const b = sceneBox(); if (b.isEmpty()) return;
  const sp = b.getBoundingSphere(new THREE.Sphere()); shadowFit = { c: sp.center, r: sp.radius };
  if (sp.radius > 600 && renderer.capabilities.maxTextureSize >= 8192 && sun.shadow.mapSize.x < 8192) { sun.shadow.mapSize.set(8192, 8192); if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; } }
  const c = sun.shadow.camera; c.left = -sp.radius; c.right = sp.radius; c.top = sp.radius; c.bottom = -sp.radius; c.near = 1; c.far = sp.radius * 4; c.updateProjectionMatrix();
}
function updateSun() {
  const geo = S.meta?.geo || {}; const lat = geo.lat ?? -37.8, lon = geo.lon ?? 175.3, tz = geo.timezone || 'Pacific/Auckland';
  const [y, m, d] = S.sun.date.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, S.sun.minutes); const utc = guess - tzOffsetMin(guess, tz) * 60000;
  const p = sunPosition(utc, lat, lon); S.sun.az = p.az; S.sun.alt = p.alt; S.sun.utc = utc;
  const azGrid = (p.az - (geo.grid_convergence_deg || 0)) * Math.PI / 180, al = p.alt * Math.PI / 180;
  const dir = new THREE.Vector3(Math.sin(azGrid) * Math.cos(al), Math.sin(al), -Math.cos(azGrid) * Math.cos(al));
  const up = p.alt > 0.5 && S.sun.on;
  sun.visible = up; sun.target.position.copy(shadowFit.c); sun.position.copy(shadowFit.c).addScaledVector(dir, shadowFit.r * 2);
  // keep lit ground at a constant brightness whatever the sun height, so shadow studies compare like for like
  sun.intensity = Math.min(1.4 / Math.max(Math.sin(al), 0.05), 3.2);
  hemi.intensity = !S.sun.on ? 2.9 : (up ? 1.75 : 1.2);
  const hh = String(Math.floor(S.sun.minutes / 60)).padStart(2, '0'), mm = String(S.sun.minutes % 60).padStart(2, '0');
  const off = tzOffsetMin(utc, tz); S.sun.label = `${d} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${y}, ${hh}:${mm} ${off === 780 ? 'NZDT' : off === 720 ? 'NZST' : 'UTC' + (off >= 0 ? '+' : '') + off / 60}`;
  renderKey();
  $('sunTime').textContent = `${hh}:${mm}`;
  $('sunInfo').textContent = p.alt > 0 ? `Sun azimuth ${p.az.toFixed(1)}° true, altitude ${p.alt.toFixed(1)}°` : 'Sun is below the horizon';
  dirty();
}
$('sunOn').onchange = e => { S.sun.on = e.target.checked; S.layers.forEach(applyVis); updateSun(); };
$('sunDate').onchange = e => { if (e.target.value) { S.sun.date = e.target.value; updateSun(); } };
$('sunMin').oninput = e => { S.sun.minutes = +e.target.value; updateSun(); };
document.querySelectorAll('[data-day]').forEach(b => b.onclick = () => { const y = S.sun.date.slice(0, 4); S.sun.date = `${y}-${b.dataset.day}`; $('sunDate').value = S.sun.date; updateSun(); });
document.querySelectorAll('[data-time]').forEach(b => b.onclick = () => { S.sun.minutes = +b.dataset.time * 60; $('sunMin').value = S.sun.minutes; updateSun(); });

function keyItems() {
  const out = [], vis = (id) => S.layers.find(l => l.id === id && l.visible);
  for (const l of S.layers) if (l.kind === 'proposal' && l.visible) out.push({ label: l.name, color: l.color });
  const envL = S.layers.find(l => l.kind === 'envelope' && l.active);
  if (S.shade.on && S.sun.on && sun.visible) { out.push({ label: S.shade.treeSplit && S.treeShade ? 'Existing shade from buildings and land' : 'Existing shade', color: S.shade.exist }); if (S.shade.treeSplit && S.treeShade && S.layers.some(l => l.id === 'canopy')) out.push({ label: 'Existing shade from trees', color: S.shade.tree }); if (S.layers.some(l => l.kind === 'proposal' && l.visible)) { if (envL) { out.push({ label: 'Additional shade within complying envelope', color: S.shade.add }); out.push({ label: 'Additional shade beyond complying envelope', color: S.shade.beyond }); } else out.push({ label: 'Additional shade from proposal', color: S.shade.add }); } }
  else if (S.sun.on && sun.visible) out.push({ label: 'Shade', color: '#a9a8a2' });
  if (S.site.length && S.layers.find(l => l.kind === 'site' && l.visible)) out.push({ label: 'Site', color: '#1f6f8b', line: true });
  if (envL && envL.visible) out.push({ label: 'Complying envelope (as entered)', color: '#6d8fb3' });
  if (vis('verandah')) out.push({ label: 'Verandah / canopy', color: vis('verandah').color });
  if (vis('titles')) out.push({ label: 'Title boundary', color: vis('titles').color, line: true });
  if (vis('treepts') || vis('canopy')) out.push({ label: 'Existing trees (LiDAR)', color: (vis('treepts') || vis('canopy')).color });
  for (const l of S.layers) if (l.keyLabel && l.visible) out.push({ label: l.keyLabel, color: l.color, line: !!l.keyLine });
  if (S.extraKey) out.push(...S.extraKey());
  return out;
}
function renderKey() {
  const box = $('key'), items = S.shade.key && S.layers.length ? keyItems() : []; box.replaceChildren(); box.hidden = !items.length;
  for (const it of items) { const sw = el('span', { className: it.line ? 'ksw line' : 'ksw' }); sw.style.background = it.color; box.append(el('div', { className: 'krow' }, sw, el('span', { textContent: it.label }))); }
}
function applyCrisp() {
  const t = S.shade.crisp / 100, max = renderer.capabilities.maxTextureSize, size = (t > 0.55 || shadowFit.r > 600) && max >= 8192 ? 8192 : 4096, type = THREE.PCFShadowMap;
  sun.shadow.radius = 4 * (1 - t) + 0.25; sun.shadow.normalBias = 0.45; sun.shadow.bias = -0.0006;
  if (sun.shadow.mapSize.x !== size) { sun.shadow.mapSize.set(size, size); if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; } }
  if (renderer.shadowMap.type !== type) { renderer.shadowMap.type = type; if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; } scene.traverse(o => { if (o.material && o.isMesh) o.material.needsUpdate = true; }); }
  dirty();
}
$('shadeOn').onchange = e => { S.shade.on = e.target.checked; renderKey(); dirty(); };
$('shadeExist').oninput = e => { S.shade.exist = e.target.value; renderKey(); dirty(); };
$('shadeAdd').oninput = e => { S.shade.add = e.target.value; renderKey(); dirty(); };
$('shadeBeyond').oninput = e => { S.shade.beyond = e.target.value; renderKey(); dirty(); };
$('keyOn').onchange = e => { S.shade.key = e.target.checked; renderKey(); };
$('crisp').oninput = e => { S.shade.crisp = +e.target.value; applyCrisp(); };
// Tools: a toolbar button shows its settings in the panel; clicking the active one again returns to the project summary.
function showTool(name) { document.querySelectorAll('[data-tabbtn]').forEach(x => x.classList.toggle('on', x.dataset.tabbtn === name)); document.querySelectorAll('[data-tab]').forEach(sec => sec.classList.toggle('tabhide', sec.dataset.tab !== name)); $('infoPane').hidden = !!name; S.tool = name || null; S.onTool?.(name); $('toolPane').scrollTop = 0; if (document.body.classList.contains('collapsed') && name) toggleSide(false); }
document.querySelectorAll('[data-tabbtn]').forEach(b => b.onclick = () => showTool(b.classList.contains('on') ? null : b.dataset.tabbtn));

// ------------------------------------------------------------------ views
function frameAll() {
  const b = sceneBox(); if (b.isEmpty()) return; const c = b.getCenter(new THREE.Vector3()), s = b.getSize(new THREE.Vector3());
  const r = Math.max(s.x, s.z); leaveEye();
  controls.target.copy(c); camera.position.set(c.x - r * 0.25, c.y + r * 0.6, c.z + r * 0.85); camera.near = 0.5; camera.updateProjectionMatrix(); dirty();
}
// True north in scene axes. Scene -z is grid north; true north is turned from it by the grid convergence.
function trueNorth() { const g = (S.meta?.geo?.grid_convergence_deg || 0) * Math.PI / 180; return new THREE.Vector3(Math.sin(-g), 0, -Math.cos(-g)); }
function planView() {
  leaveEye(); const b = sceneBox(); if (b.isEmpty()) return; const t = controls.target.clone(), tn = trueNorth();
  const dist = camera.position.distanceTo(t); camera.position.set(t.x - tn.x * dist * 1e-4, t.y + dist, t.z - tn.z * dist * 1e-4); dirty();   // a hair south of overhead, so true north is up
}
// screen angle of true north (radians clockwise from up), for the north arrow
function northAngle(cam = camera) { const t = controls.target, tn = trueNorth(), a = t.clone().project(cam), b = t.clone().addScaledVector(tn, 20).project(cam); return Math.atan2(b.x - a.x, (b.y - a.y) * (cam.aspect ? 1 / cam.aspect : 1)); }
function drawNorth(g, cx, cy, size, ang) {
  g.save(); g.translate(cx, cy); g.save(); g.rotate(ang); g.fillStyle = '#26282b'; g.strokeStyle = '#26282b'; g.lineWidth = Math.max(1, size * 0.06); g.lineJoin = 'round';
  g.beginPath(); g.moveTo(0, -size * 0.5); g.lineTo(size * 0.22, size * 0.32); g.lineTo(0, size * 0.18); g.closePath(); g.fill();
  g.beginPath(); g.moveTo(0, -size * 0.5); g.lineTo(-size * 0.22, size * 0.32); g.lineTo(0, size * 0.18); g.closePath(); g.stroke(); g.restore();
  g.font = `600 ${Math.round(size * 0.34)}px system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = '#26282b';
  g.fillText('N', Math.sin(ang) * size * 0.8, -Math.cos(ang) * size * 0.8); g.restore();
}
function updateNorthArrow() { const c = $('northCv'); if (!c || !S.meta) return; const g = c.getContext('2d'); g.clearRect(0, 0, c.width, c.height); drawNorth(g, c.width / 2, c.height / 2 + 6, 30, northAngle()); }
function enterEye(pt) {
  S.eye = true; S.pickEye = false; canvas.style.cursor = '';
  const fwd = new THREE.Vector3(); camera.getWorldDirection(fwd); fwd.y = 0; fwd.normalize();
  camera.position.set(pt.x, pt.y + (+$('eyeH').value || 1.6), pt.z); controls.target.copy(camera.position).addScaledVector(fwd, 0.5);
  controls.maxPolarAngle = Math.PI * 0.95; controls.enableZoom = false; controls.enablePan = false; controls.rotateSpeed = -0.35;
  camera.near = 0.2; camera.updateProjectionMatrix(); $('eyeBtn').classList.add('on'); $('eyeBtn').textContent = 'Leave eye level';
  toast('Eye-level view. Drag to look around. Click "Leave eye level" to return.'); dirty();
}
function leaveEye() {
  if (!S.eye) return; S.eye = false; controls.maxPolarAngle = Math.PI * 0.499; controls.enableZoom = true; controls.enablePan = true; controls.rotateSpeed = 1;
  const fwd = new THREE.Vector3(); camera.getWorldDirection(fwd); controls.target.copy(camera.position).addScaledVector(fwd, 60);
  camera.position.y += 40; camera.near = 0.5; camera.updateProjectionMatrix(); $('eyeBtn').classList.remove('on'); $('eyeBtn').textContent = 'Stand at a point…'; dirty();
}
$('eyeBtn').onclick = () => { if (S.eye) return leaveEye(); S.pickEye = true; canvas.style.cursor = 'crosshair'; toast('Click the ground where you want to stand.'); };
$('viewAll').onclick = frameAll; $('viewPlan').onclick = planView;
$('lens').onchange = e => { camera.fov = 2 * Math.atan(12 / +e.target.value) * 180 / Math.PI; camera.updateProjectionMatrix(); dirty(); };
$('saveView').onclick = () => {
  S.views.push({ name: `View ${S.views.length + 1}`, pos: camera.position.clone(), tgt: controls.target.clone(), fov: camera.fov, eye: S.eye }); renderViews();
};
function renderViews() {
  const box = $('views'); box.replaceChildren();
  S.views.forEach((v, i) => {
    const b = el('button', { className: 'chip', textContent: v.name });
    b.onclick = () => { if (S.eye && !v.eye) leaveEye(); camera.position.copy(v.pos); controls.target.copy(v.tgt); camera.fov = v.fov; camera.updateProjectionMatrix(); dirty(); };
    b.oncontextmenu = (e) => { e.preventDefault(); S.views.splice(i, 1); renderViews(); };
    b.title = 'Click to go to view. Right-click to delete.'; box.append(b);
  });
}
let downAt = null;
canvas.addEventListener('pointerdown', e => { downAt = [e.clientX, e.clientY]; });
canvas.addEventListener('pointerup', e => {
  if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4 || gizmo.dragging) return;
  if (S.pickEye) { const h = pick(e, solids()); if (h) enterEye(h.point); return; }
  if (S.pickSite) { const h = pick(e, solids()); if (h) pickSite(h.point, e.shiftKey); return; }
  if (S.pickHook && S.pickHook(e)) return;
  const props = S.layers.filter(l => l.kind === 'proposal' && l.visible && !l.lot);
  const h = pick(e, props.map(l => l.object));
  if (!h && S.tool === 'select') { const bm = bldMeshes().filter(m => { let v = true; m.traverseAncestors(a => { if (!a.visible) v = false; }); return v && m.visible; }), hb = pick(e, bm); if (hb && hb.face) { const id = bldOfFace(hb.object, hb.face); if (id) { selectBuilding(id); return; } } selectBuilding(null); }
  if (h) { const L = props.find(l => { let o = h.object; while (o) { if (o === l.object) return true; o = o.parent; } return false; }); if (L && L !== S.selected) select(L); }
});
let lastMove = 0;
canvas.addEventListener('pointermove', e => {
  const now = performance.now(); if (now - lastMove < 60 || e.buttons) return; lastMove = now;
  const h = pick(e, solids()); if (!h) { $('coords').textContent = ''; return; }
  const p = toNZTM(h.point); $('coords').textContent = `E ${p.e.toFixed(1)}   N ${p.n.toFixed(1)}   RL ${p.rl.toFixed(1)} m (NZTM / NZVD2016)`;
});
window.addEventListener('keydown', e => {
  if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
  if (e.key === 'g' || e.key === 'w') setMode('translate'); if (e.key === 'r' || e.key === 'e') setMode('rotate'); if (e.key === 's') setMode('scale');
  if (e.key === 'Escape') { select(null); S.pickEye = false; endSitePick(); canvas.style.cursor = ''; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && S.selected && !S.selected.lot) { e.preventDefault(); deleteProp(S.selected); }
});
// proposed building models: hide, or delete to a list that can be restored this session (a saved project leaves deleted ones out)
S.trashP = [];
function showLayer(L) { L.visible = true; applyVis(L); renderLayers(); dirty(); }
function hideProp(L) { select(null); L.visible = false; applyVis(L); renderLayers(); S.onTool?.('select'); toast(`${L.name} hidden. Tick it in Layers, or pick it in the Select tool, to show it again.`, 5000); }
function deleteProp(L) { select(null); L.object.removeFromParent(); S.layers.splice(S.layers.indexOf(L), 1); S.trashP.push(L); renderLayers(); renderTrash(); S.onTool?.('select'); dirty(); toast(`${L.name} deleted. Restore it from the Select tool.`, 5000); }
function restoreProp(L) { S.trashP.splice(S.trashP.indexOf(L), 1); world.add(L.object); S.layers.push(L); renderLayers(); renderTrash(); S.onTool?.('select'); dirty(); }
function clearTrash() { for (const L of S.trashP) L.object.traverse?.(o => { o.geometry?.dispose?.(); o.material?.dispose?.(); }); S.trashP = []; renderTrash(); }
function renderTrash() { const box = $('propTrash'); if (!box) return; box.replaceChildren(); $('propTrashBox').hidden = !S.trashP.length;
  for (const L of S.trashP) { const b = el('button', { textContent: 'Restore', style: 'flex:none' }); b.onclick = () => restoreProp(L); box.append(el('div', { className: 'layer' }, el('span', { className: 'lname', textContent: L.name }), b)); } }
$('pHide').onclick = () => S.selected && hideProp(S.selected); $('pDel').onclick = () => S.selected && deleteProp(S.selected);

// ------------------------------------------------------------------ export
async function exportPNG() {
  const [w, h] = $('expSize').value.split('x').map(Number);
  const old = { pr: renderer.getPixelRatio(), size: renderer.getSize(new THREE.Vector2()), aspect: camera.aspect, giz: gizmoHelper.visible };
  gizmoHelper.visible = false; renderer.setPixelRatio(1); renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
  drawScene();
  const strip = $('expCap').checked ? Math.round(h * 0.052) : 0;
  const c = document.createElement('canvas'); c.width = w; c.height = h + strip; const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(renderer.domElement, 0, 0);
  if (strip) {
    const geo = S.meta?.geo || {}, fs = Math.round(strip * 0.27);
    g.fillStyle = '#26282b'; g.font = `600 ${fs}px system-ui, sans-serif`; g.textBaseline = 'middle';
    const l1 = [$('expTitle').value || S.meta?.name || 'Context model', S.sun.on && S.sun.alt > 0 ? `Sun: ${S.sun.label} (az ${S.sun.az.toFixed(0)}°, alt ${S.sun.alt.toFixed(0)}°)` : 'No sun shading'].join('   ·   ');
    g.fillText(l1, fs, h + strip * 0.32);
    g.font = `400 ${fs}px system-ui, sans-serif`; g.fillStyle = '#5b5f66';
    g.fillText(`Indicative massing model from public LiDAR${geo.captured ? ' captured ' + geo.captured : ''} (LINZ / OpenTopography, CC BY 4.0). Walls, trunks, tree undersides and ground under buildings are inferred. Not a visual simulation.`, fs, h + strip * 0.72);
  }
  if (S.shade.key) {                                          // key, bottom right of the image
    const items = keyItems(), fs = Math.round(h * 0.014), pad = fs, sw = fs * 1.5, lh = fs * 1.9; g.font = `400 ${fs}px system-ui, sans-serif`;
    const bw = Math.max(...items.map(i => g.measureText(i.label).width)) + sw + pad * 3, bh = items.length * lh + pad * 1.4, bx = w - bw - pad * 1.5, by = h - bh - pad * 1.5;
    if (items.length) { g.fillStyle = 'rgba(255,255,255,0.92)'; g.fillRect(bx, by, bw, bh); g.strokeStyle = '#c9c7c0'; g.lineWidth = 1; g.strokeRect(bx + .5, by + .5, bw, bh); g.textBaseline = 'middle';
      items.forEach((it, i) => { const y = by + pad * 0.7 + lh * (i + 0.5); g.fillStyle = it.color; if (it.line) g.fillRect(bx + pad, y - 1, sw, Math.max(2, fs * 0.15)); else { g.fillRect(bx + pad, y - sw * 0.35, sw, sw * 0.7); g.strokeStyle = '#9a9891'; g.strokeRect(bx + pad + .5, y - sw * 0.35 + .5, sw, sw * 0.7); } g.fillStyle = '#26282b'; g.fillText(it.label, bx + pad * 2 + sw, y); }); }
  }
  if (S.overlay) S.overlay(g, w, h);
  drawNorth(g, w - Math.round(h * 0.05), Math.round(h * 0.07), Math.round(h * 0.05), northAngle());
  renderer.setPixelRatio(old.pr); renderer.setSize(old.size.x, old.size.y, false); camera.aspect = old.aspect; camera.updateProjectionMatrix(); gizmoHelper.visible = old.giz; dirty();
  const blob = await new Promise(r => c.toBlob(r, 'image/png'));
  await saveFile(`${(S.meta?.name || 'context').replace(/\W+/g, '_')}_${stamp()}.png`, blob, 'Image saved.');
}
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
async function saveFile(filename, blob, okMsg) {
  try {
    const dl = window.claude?.use ? await window.claude.use('downloads') : null;
    if (dl) { await dl.save({ filename, data: blob }); toast(okMsg); return; }
  } catch (err) { if (err?.code === 'declined') return; console.warn(err); }
  const a = el('a', { href: URL.createObjectURL(blob), download: filename }); document.body.append(a); a.click(); a.remove();
}
function zipStore(files) {                                   // minimal uncompressed zip: [{name, data: Uint8Array}]
  const T = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (u) => { let c = ~0; for (let i = 0; i < u.length; i++) c = T[(c ^ u[i]) & 255] ^ (c >>> 8); return ~c >>> 0; };
  const parts = [], cd = []; let off = 0; const enc = new TextEncoder();
  for (const f of files) {
    const nm = enc.encode(f.name), c = crc(f.data), h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint32(14, c, true); h.setUint32(18, f.data.length, true); h.setUint32(22, f.data.length, true); h.setUint16(26, nm.length, true);
    parts.push(new Uint8Array(h.buffer), nm, f.data);
    const d = new DataView(new ArrayBuffer(46)); d.setUint32(0, 0x02014b50, true); d.setUint16(4, 20, true); d.setUint16(6, 20, true); d.setUint32(16, c, true); d.setUint32(20, f.data.length, true); d.setUint32(24, f.data.length, true); d.setUint16(28, nm.length, true); d.setUint32(42, off, true);
    cd.push(new Uint8Array(d.buffer), nm); off += 30 + nm.length + f.data.length;
  }
  const cdSize = cd.reduce((a, u) => a + u.length, 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, cdSize, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...cd, new Uint8Array(e.buffer)], { type: 'application/zip' });
}
async function exportModel() {
  const ctx = S.layers.filter(l => l.kind === 'context' && l.visible); if (!S.meta || !ctx.length) return toast('Load a context first.');
  const fmt = $('m3Fmt').value, m = S.meta, geo = m.geo || {}, enc = new TextEncoder();
  const pick = [...ctx, ...($('m3Prop').checked ? S.layers.filter(l => l.kind === 'proposal' && l.visible) : [])];
  await busy('Preparing 3D model…');
  const gc = +$('m3Gnd').value, gl = gc ? pick.find(l => l.id === 'ground') : null;
  const meshes = collect(pick.filter(l => l !== gl).map(l => ({ name: l.name || CONTEXT_STYLE[l.id]?.label || l.id, color: l.color || CONTEXT_STYLE[l.id]?.color, objects: [l.object] })), world);
  if (gl) { // ground resampled onto a regular grid (same sampling as the elevation grid export)
    const R = rasterise({ objects: [gl.object], world, origin: S.origin, cell: gc, bounds: null }), pos = new Float32Array(R.W * R.H * 3), idx = [], ox = R.E0 - S.origin[0], oy = R.N1 - S.origin[1];
    for (let i = 0; i < R.H; i++) for (let j = 0; j < R.W; j++) { const k = i * R.W + j; pos[k * 3] = ox + (j + 0.5) * gc; pos[k * 3 + 1] = oy - (i + 0.5) * gc; pos[k * 3 + 2] = R.Z[k]; }
    const ok = (k) => R.Z[k] !== -9999;
    for (let i = 0; i + 1 < R.H; i++) for (let j = 0; j + 1 < R.W; j++) { const a = i * R.W + j, b = a + 1, c = a + R.W, d = c + 1;   // rows run north to south: keep faces pointing up
      if (ok(a) && ok(c) && ok(b)) idx.push(a, c, b); if (ok(b) && ok(c) && ok(d)) idx.push(b, c, d); }
    const map = new Int32Array(R.W * R.H).fill(-1), P2 = []; for (let t = 0; t < idx.length; t++) { const k = idx[t]; if (map[k] < 0) { map[k] = P2.length / 3; P2.push(pos[k * 3], pos[k * 3 + 1], pos[k * 3 + 2]); } idx[t] = map[k]; }   // keep only vertices that are used
    meshes.unshift({ name: 'Ground', color: CONTEXT_STYLE.ground.color, pos: Float32Array.from(P2), idx: Uint32Array.from(idx) }); }
  busy(null); if (!meshes.length) return toast('Nothing visible to export.');
  const tris = meshes.reduce((a, q) => a + q.idx.length / 3, 0);
  const readme = [`3D model: ${m.name}`, `Source: ${m.source}${geo.captured ? ', LiDAR captured ' + geo.captured : ''} (LINZ / OpenTopography, CC BY 4.0)`, '',
    'Units: metres. Axes: X east, Y north, Z up (NZVD2016 heights).', `Local origin in NZTM2000: E ${m.origin_nztm[0]}, N ${m.origin_nztm[1]}. Add these to X and Y to georeference.`, '',
    gl ? `Ground resampled to a ${gc} m grid (heights sampled at cell centres from the full model).` : 'Ground at full model detail.',
    `Objects (one per layer): ${meshes.map(q => `${q.name} (${q.idx.length / 3} triangles)`).join(', ')}.`, 'Measured: ground, roof facets, canopy top. Inferred: walls, trunks, tree undersides, ground under buildings and canopy.',
    'Roofs are simplified to flat facets. Indicative massing only, not a survey and not a visual simulation.', '', 'Processing report:', JSON.stringify(m.report, null, 1)].join('\n');
  const base = m.name.replace(/\W+/g, '_'), title = `${m.name} clay context model`;
  if (fmt === 'dae') await saveFile(`${base}_sketchup.zip`, zipStore([{ name: `${base}.dae`, data: enc.encode(toDAE(meshes, title)) }, { name: 'README.txt', data: enc.encode(readme) }]), `Model saved (${tris.toLocaleString()} triangles).`);
  else if (fmt === 'stl') await saveFile(`${base}_stl.zip`, zipStore([...meshes.map((q, k) => ({ name: `${base}_${String(k + 1).padStart(2, '0')}_${q.name.replace(/\W+/g, '_')}.stl`, data: toSTL(q) })), { name: 'README.txt', data: enc.encode(readme) }]), 'Model saved.');
  else await saveFile(`${base}_obj.zip`, zipStore([{ name: `${base}.obj`, data: enc.encode(objOf(meshes, title)) }, { name: 'README.txt', data: enc.encode(readme) }]), 'Model saved.');
  S.last3D = { fmt, layers: meshes.map(q => q.name), tris };
}
$('m3Fmt').onchange = () => { $('m3Gnd').value = $('m3Fmt').value === 'dae' ? '2' : '0'; };
$('expModel').onclick = () => exportModel().catch(e => toast('Export failed: ' + e.message));
$('demBtn').onclick = () => exportDEM().catch(e => { busy(null); toast('Export failed: ' + e.message, 6000); });
async function exportDEM() {
  if (!S.meta) return toast('Load a context first.');
  const surf = $('demSurf').value, cell = +$('demCell').value, wide = $('demArea').value === 'wide', fmt = $('demFmt').value;
  const ids = ['ground', ...(wide ? ['far_ground'] : []), ...(surf !== 'dtm' ? ['roofs', 'verandah', 'canopy', ...(wide ? ['far_buildings'] : [])] : [])];
  const objs = S.layers.filter(l => ids.includes(l.id)).map(l => l.object);
  if (surf === 'dsmp') for (const L of S.layers) if (L.kind === 'proposal' && L.visible) objs.push(L.object);
  let bounds = null; if (!wide) { const g = S.layers.find(l => l.id === 'ground'); if (g) { const bb = new THREE.Box3().setFromObject(g.object); bounds = { x0: bb.min.x, x1: bb.max.x, y0: -bb.max.z, y1: -bb.min.z }; } }
  await busy('Building elevation grid…'); await new Promise(r => setTimeout(r, 30));
  const R = rasterise({ objects: objs, world, origin: S.origin, cell, bounds });
  const base = `${S.meta.name.replace(/\W+/g, '_')}_${surf === 'dtm' ? 'DTM' : surf === 'dsm' ? 'DSM' : 'DSM_proposals'}_${String(cell).replace('.', 'p')}m`, enc = new TextEncoder();
  busy(null);
  if (fmt === 'tif') await saveFile(base + '.tif', new Blob([toGeoTIFF(R)], { type: 'image/tiff' }), 'Elevation grid saved.');
  else if (fmt === 'asc') await saveFile(base + '.zip', zipStore([{ name: base + '.asc', data: enc.encode(toASC(R)) }, { name: base + '.prj', data: enc.encode(NZTM_PRJ) }]), 'Elevation grid saved.');
  else await saveFile(base + '.xyz', new Blob([toXYZ(R)], { type: 'text/plain' }), 'Elevation points saved.');
  S.lastDEM = { W: R.W, H: R.H, E0: R.E0, N1: R.N1, filled: R.filled };
}
$('expBtn').onclick = () => exportPNG().catch(e => toast('Export failed: ' + e.message));

// ------------------------------------------------------------------ drop + boot
const dz = document.body;
dz.addEventListener('dragover', e => { e.preventDefault(); $('drop').hidden = false; });
dz.addEventListener('dragleave', e => { if (e.relatedTarget === null) $('drop').hidden = true; });
dz.addEventListener('drop', e => { e.preventDefault(); $('drop').hidden = true; handleFiles([...e.dataTransfer.files]); });
$('file').onchange = e => { handleFiles([...e.target.files]); e.target.value = ''; };
$('addBtn').onclick = () => $('file').click(); $('emptyBtn').onclick = () => $('file').click();
$('sunDate').value = S.sun.date; $('sunMin').value = S.sun.minutes;
resize(); applyCrisp(); updateSun(); renderLayers();

// Start blank. The demo is offered on the start screen only when demo data sits beside the page.
async function loadDemo() {
  try {
    await busy('Loading the Cambridge demo…');
    const cfg = await (await fetch('demo.json')).json(), r = await fetch(cfg.context); if (!r.ok) throw new Error('demo not found');
    await loadContext(await r.arrayBuffer(), 'demo');
  } catch (e) { toast('The demo is not available here.'); } finally { await busy(''); }
}
$('startFetch').onclick = openFetch; $('startDemo').onclick = loadDemo;
fetch('demo.json', { method: 'HEAD' }).then(r => { if (r.ok) $('startDemo').hidden = false; }).catch(() => {});
// Desktop app: own icon and window size when installed; an install button where the Claude desktop app offers one.
const drawIcon = () => appIcon; { const f = document.getElementById('fav'); if (f) f.href = appIcon; }                              // supplied 256 px PNG, embedded at build time
(async () => {
  try {
    const d = window.claude?.use ? await window.claude.use('desktop') : null; if (!d) return;
    if (d.window && d.app?.dock) {
      d.app.dock.setIcon(drawIcon()).catch(() => {});
      const mac = (await d.os.platform().catch(() => '')) === 'darwin';
      if (mac) document.body.classList.add('macapp');        // no system title bar on macOS: the app draws its own drag strip
      d.window.setOptions(mac ? { titleBarStyle: 'hiddenInset', dragHeight: 30, width: 1500, height: 950, minWidth: 1000, minHeight: 650 } : { width: 1500, height: 950, minWidth: 1000, minHeight: 650 }).catch(() => {});
    } else if (d.install && (await d.install.state()) === 'available') {
      const b = $('installBtn'); b.hidden = false; b.onclick = () => d.install.request().then(r => { if (r === 'installed') b.hidden = true; }).catch(() => toast('Could not start the install. Use "Install as app" in the artifact menu instead.', 7000));
    }
  } catch (e) { console.warn(e); }
})();

// ------------------------------------------------------------------ site, complying envelope, diagram sets (S-SAM)
const pipRings = (rings, x, y) => { let c = false; for (const r of rings) for (let n = r.length / 2, a = 0, b = n - 1; a < n; b = a++) { const xa = r[2 * a], ya = r[2 * a + 1], xb = r[2 * b], yb = r[2 * b + 1]; if ((ya > y) !== (yb > y) && x < (xb - xa) * (y - ya) / (yb - ya) + xa) c = !c; } return c; };
const inAny = (polys, e, n) => polys.some(p => pipRings(p.rings, e, n));
function startSitePick() {
  if (!S.shp.titles) return toast('Add property boundaries first (LINZ property titles), then pick the site.', 6000);
  S.pickSite = true; canvas.style.cursor = 'crosshair'; $('siteBtn').classList.add('on'); $('siteBtn').textContent = 'Done picking';
  toast('Click a parcel to make it the site. Shift-click adds or removes parcels. Esc or "Done picking" to finish.', 6000);
}
function endSitePick() { S.pickSite = false; canvas.style.cursor = ''; const b = $('siteBtn'); if (b) { b.classList.remove('on'); b.textContent = S.site.length ? 'Change site…' : 'Pick site…'; } }
$('siteBtn').onclick = () => S.pickSite ? endSitePick() : startSitePick();
function pickSite(pt, add) {
  const q = toNZTM(pt), hit = S.shp.titles.find(p => pipRings(p.rings, q.e, q.n)); if (!hit) return toast('No parcel there.');
  if (!add) S.site = [hit]; else { const i = S.site.indexOf(hit); if (i >= 0) S.site.splice(i, 1); else S.site.push(hit); }
  drawSite(); if (!add) endSitePick();
}
function siteLabel(p) { const a = p.attrs || {}; return a.appellation || a.title_no || a.titles || a.TITLE_NO || a.APPELLATIO || a.id || ''; }
function drawSite() {
  S.layers.filter(l => l.kind === 'site').forEach(removeLayer);
  const info = $('siteInfo');
  if (!S.site.length) { info.textContent = ''; renderLayers(); return; }
  let area = 0; for (const p of S.site) for (const r of p.rings) { let a2 = 0; for (let n = r.length / 2, a = 0, b = n - 1; a < n; b = a++) a2 += r[2 * b] * r[2 * a + 1] - r[2 * a] * r[2 * b + 1]; area += a2 / 2; }
  info.textContent = `${S.site.map(siteLabel).filter(Boolean).join(', ') || S.site.length + ' parcel(s)'} · about ${Math.round(Math.abs(area)).toLocaleString('en-NZ')} m²`;
  // a flat ribbon draped on the ground, so it reads at any zoom
  const pos = [], idx = [], w = 0.35;
  for (const p of S.site) for (const r of p.rings) for (let n = r.length / 2, a = 0; a < n - 1; a++) {
    const e0 = r[2 * a], n0 = r[2 * a + 1], e1 = r[2 * a + 2], n1 = r[2 * a + 3], len = Math.hypot(e1 - e0, n1 - n0), parts = Math.max(1, Math.ceil(len / 2));
    for (let k = 0; k < parts; k++) {
      const ea = e0 + (e1 - e0) * k / parts, na = n0 + (n1 - n0) * k / parts, eb = e0 + (e1 - e0) * (k + 1) / parts, nb = n0 + (n1 - n0) * (k + 1) / parts;
      const ox = -(nb - na) / (len / parts) * w / 2, oy = (eb - ea) / (len / parts) * w / 2, A = fromNZTM(ea, na, 0), B = fromNZTM(eb, nb, 0);
      const ga = (groundAt(A.x, A.z) ?? 0) + 0.15, gb = (groundAt(B.x, B.z) ?? 0) + 0.15, v = pos.length / 3;
      pos.push(A.x + ox, ga, A.z - oy, A.x - ox, ga, A.z + oy, B.x - ox, gb, B.z + oy, B.x + ox, gb, B.z - oy); idx.push(v, v + 1, v + 2, v, v + 2, v + 3);
    }
  }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx);
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: '#1f6f8b', side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -4 })); m.raycast = () => {};
  const grp = new THREE.Group(); grp.add(m); world.add(grp);
  S.layers.push({ id: 'site', name: 'Site boundary', kind: 'site', object: grp, color: '#1f6f8b', visible: true, note: 'LINZ' }); renderLayers(); dirty();
}

// Complying envelope: the volume the plan's bulk and location standards allow, from values the user enters.
// Height = min(ground + max height, for each boundary: ground at that boundary + recession height + tan(angle) x distance),
// excluding yards. Road boundaries are those with no parcel on the far side. Nothing here is pre-filled from any plan.
function envInputs() {
  const v = (id) => { const t = $(id).value.trim(); return t === '' ? null : Number(t); };
  return { maxH: v('envH'), rpH: v('envRPh'), rpA: v('envRPa'), road: $('envRoad').checked, front: v('envFront') || 0, side: v('envSide') || 0 };
}
async function buildEnvelope() {
  const P = envInputs();
  if (!S.site.length) return toast('Pick the site first.');
  if (P.maxH == null || !(P.maxH > 0)) return toast('Enter the maximum height from the plan.');
  if ((P.rpH == null) !== (P.rpA == null)) return toast('Enter both the recession plane height and angle, or neither.');
  await busy('Building complying envelope…');
  try {
    const ox = S.origin[0], oy = S.origin[1], polys = S.site.map(p => ({ rings: p.rings.map(r => { const o = new Float64Array(r.length); for (let k = 0; k < r.length; k += 2) { o[k] = r[k] - ox; o[k + 1] = r[k + 1] - oy; } return o; }) }));
    const titlesL = S.shp.titles;
    // boundary edges of the site (shared edges between picked parcels are dropped), tagged road / other
    const edges = [];
    for (const p of polys) for (const r of p.rings) for (let n = r.length / 2, a = 0; a < n - 1; a++) {
      const x0 = r[2 * a], y0 = r[2 * a + 1], x1 = r[2 * a + 2], y1 = r[2 * a + 3], L = Math.hypot(x1 - x0, y1 - y0); if (L < 0.05) continue;
      const mx = (x0 + x1) / 2, my = (y0 + y1) / 2, nx = -(y1 - y0) / L * 0.4, ny = (x1 - x0) / L * 0.4;
      const inA = polys.some(q => pipRings(q.rings, mx + nx, my + ny)), inB = polys.some(q => pipRings(q.rings, mx - nx, my - ny)); if (inA && inB) continue;
      const out = inA ? [mx - nx, my - ny] : [mx + nx, my + ny], nbr = titlesL.find(q => pipRings(q.rings, out[0] + ox, out[1] + oy)), road = !nbr || /road|street|hydro|railway/i.test(nbr.attrs?.parcel_intent || '');
      const gs = []; for (let t = 0; t <= Math.ceil(L); t++) { const f = Math.min(1, t / Math.max(1, Math.ceil(L))); gs.push(groundAt(x0 + (x1 - x0) * f, -(y0 + (y1 - y0) * f)) ?? 0); }
      edges.push({ x0, y0, x1, y1, L, road, gs });
    }
    let minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9, area = 0; for (const p of polys) for (const r of p.rings) for (let k = 0; k < r.length; k += 2) { minx = Math.min(minx, r[k]); maxx = Math.max(maxx, r[k]); miny = Math.min(miny, r[k + 1]); maxy = Math.max(maxy, r[k + 1]); }
    area = (maxx - minx) * (maxy - miny); const c = Math.min(1, Math.max(0.25, Math.sqrt(area / 60000)));
    const GW = Math.ceil((maxx - minx) / c) + 1, GH = Math.ceil((maxy - miny) / c) + 1, tanA = P.rpA != null ? Math.tan(P.rpA * Math.PI / 180) : 0;
    const inside = new Uint8Array(GW * GH);
    const near = (x, y, e) => { const dx = e.x1 - e.x0, dy = e.y1 - e.y0, t = Math.max(0, Math.min(1, ((x - e.x0) * dx + (y - e.y0) * dy) / (e.L * e.L))); return [Math.hypot(x - (e.x0 + t * dx), y - (e.y0 + t * dy)), t]; };
    for (let i = 0; i < GH; i++) for (let j = 0; j < GW; j++) {
      const x = minx + (j + 0.5) * c, y = miny + (i + 0.5) * c; if (!polys.some(q => pipRings(q.rings, x, y))) continue;
      let ok = true; for (const e of edges) { const [d] = near(x, y, e); if (d < (e.road ? P.front : P.side)) { ok = false; break; } } if (ok) inside[i * GW + j] = 1;
    }
    const VW = GW + 1, H = new Float32Array(VW * (GH + 1)).fill(NaN), G = new Float32Array(VW * (GH + 1)).fill(NaN);
    const need = new Uint8Array(VW * (GH + 1)); for (let i = 0; i < GH; i++) for (let j = 0; j < GW; j++) if (inside[i * GW + j]) { need[i * VW + j] = need[i * VW + j + 1] = need[(i + 1) * VW + j] = need[(i + 1) * VW + j + 1] = 1; }
    for (let i = 0; i <= GH; i++) for (let j = 0; j <= GW; j++) {
      const k = i * VW + j; if (!need[k]) continue; const x = minx + j * c, y = miny + i * c, g = groundAt(x, -y) ?? 0; let h = g + P.maxH;
      if (P.rpH != null) for (const e of edges) { if (e.road && !P.road) continue; const [d, t] = near(x, y, e), gi = t * (e.gs.length - 1), g0 = e.gs[Math.floor(gi)], g1 = e.gs[Math.min(e.gs.length - 1, Math.floor(gi) + 1)], gb = g0 + (g1 - g0) * (gi - Math.floor(gi)); h = Math.min(h, gb + P.rpH + tanA * d); }
      H[k] = Math.max(h, g); G[k] = g - 0.2;
    }
    const pos = [], idx = []; const V = new Int32Array(VW * (GH + 1)).fill(-1), Vg = new Int32Array(VW * (GH + 1)).fill(-1);
    const vt = (k) => { if (V[k] < 0) { const i = (k / VW) | 0, j = k - i * VW; V[k] = pos.length / 3; pos.push(minx + j * c, H[k], -(miny + i * c)); } return V[k]; };
    const vg = (k) => { if (Vg[k] < 0) { const i = (k / VW) | 0, j = k - i * VW; Vg[k] = pos.length / 3; pos.push(minx + j * c, G[k], -(miny + i * c)); } return Vg[k]; };
    for (let i = 0; i < GH; i++) for (let j = 0; j < GW; j++) {
      if (!inside[i * GW + j]) continue; const a = i * VW + j, b = a + 1, d = a + VW, e2 = d + 1;
      idx.push(vt(a), vt(e2), vt(b), vt(a), vt(d), vt(e2));
      const wall = (p, q) => idx.push(vt(p), vg(p), vg(q), vt(p), vg(q), vt(q));
      if (i === 0 || !inside[(i - 1) * GW + j]) wall(b, a); if (i === GH - 1 || !inside[(i + 1) * GW + j]) wall(d, e2);
      if (j === 0 || !inside[i * GW + j - 1]) wall(a, d); if (j === GW - 1 || !inside[i * GW + j + 1]) wall(e2, b);
    }
    if (!idx.length) return toast('The yards leave no buildable area on this site.');
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); geo.setIndex(idx); geo.computeVertexNormals();
    // caster: invisible, casts only in the envelope render pass; shell: what you see, translucent
    const caster = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, side: THREE.DoubleSide })); caster.castShadow = false; caster.receiveShadow = false; caster.raycast = () => {};
    const shell = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: '#6d8fb3', transparent: true, opacity: 0.18, depthWrite: false, side: THREE.DoubleSide })); shell.raycast = () => {};
    const edgesL = new THREE.LineSegments(new THREE.EdgesGeometry(geo, 35), new THREE.LineBasicMaterial({ color: '#4d6f93', transparent: true, opacity: 0.6 })); edgesL.raycast = () => {};
    const grp = new THREE.Group(); grp.add(caster, shell, edgesL);
    S.layers.filter(l => l.kind === 'envelope').forEach(removeLayer); world.add(grp);
    const roads = edges.filter(e => e.road).length;
    S.layers.push({ id: 'envelope', name: 'Complying envelope', kind: 'envelope', object: grp, caster, color: null, visible: $('envShow').checked, active: true, note: 'as entered', params: P, cell: c });
    grp.visible = true; shell.visible = edgesL.visible = $('envShow').checked;
    S.envNote = `Envelope: max height ${P.maxH} m` + (P.rpH != null ? `; recession plane ${P.rpH} m + ${P.rpA}° from ${P.road ? 'all' : 'non-road'} boundaries` : '') + (P.front ? `; road yard ${P.front} m` : '') + (P.side ? `; other yards ${P.side} m` : '') + ` (values as entered; ${c.toFixed(2)} m grid)`;
    $('envInfo').textContent = `${edges.length} boundary edges, ${roads} treated as road. ${S.envNote}`;
    if (!S.shade.on) { S.shade.on = true; $('shadeOn').checked = true; }
    renderLayers(); dirty();
  } finally { await busy(''); }
}
$('envBuild').onclick = () => buildEnvelope().catch(e => toast('Envelope failed: ' + e.message, 7000));
$('envShow').onchange = e => { const L = S.layers.find(l => l.kind === 'envelope'); if (!L) return; L.visible = e.target.checked; L.object.children[1].visible = L.object.children[2].visible = L.visible; renderLayers(); dirty(); };

// Diagram sets: Practice Note 1 dates (6.3) and times (7.1 summary, 7.2 hourly from an hour after sunrise to an hour before sunset).
const PN_DATES = [['06-21', 'Winter solstice', 'Jun'], ['09-23', 'Spring equinox', 'Sep'], ['12-22', 'Summer solstice', 'Dec'], ['03-21', 'Autumn equinox', 'Mar']];
function sunTimes(dateStr) {                                     // sunrise and sunset in local minutes
  const geo = S.meta?.geo || {}, lat = geo.lat ?? -37.8, lon = geo.lon ?? 175.3, tz = geo.timezone || 'Pacific/Auckland', [y, m, d] = dateStr.split('-').map(Number);
  let rise = null, set = null; for (let mins = 240; mins <= 1320; mins += 2) { const g = Date.UTC(y, m - 1, d, 0, mins), u = g - tzOffsetMin(g, tz) * 60000, alt = sunPosition(u, lat, lon).alt; if (alt > -0.83 && rise == null) rise = mins; if (alt > -0.83) set = mins; }
  return { rise, set };
}
function diagramTimes(dateStr) {
  const mode = $('dsTimes').value;
  if (mode === 'summary') return [570, 750, 930];
  if (mode === 'custom') return $('dsCustom').value.split(/[,\s]+/).map(t => t.trim()).filter(Boolean).map(t => { const m = t.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/i); if (!m) return null; let h = +m[1]; const mi = +(m[2] || 0); if (m[3] && /pm/i.test(m[3]) && h < 12) h += 12; if (m[3] && /am/i.test(m[3]) && h === 12) h = 0; return h * 60 + mi; }).filter(v => v != null);
  const { rise, set } = sunTimes(dateStr); const out = []; for (let h = Math.ceil((rise + 60) / 60); h * 60 <= set - 60; h++) out.push(h * 60); return out;
}
const fmtTime = (mins) => { const h = Math.floor(mins / 60), m = mins % 60, h12 = ((h + 11) % 12) + 1; return `${h12}${m ? ':' + String(m).padStart(2, '0') : ''}${h < 12 ? 'am' : 'pm'}`; };
function renderFrame(w, h) {                                    // the current view at w x h, as a canvas
  const old = { pr: renderer.getPixelRatio(), size: renderer.getSize(new THREE.Vector2()), aspect: camera.aspect, giz: gizmoHelper.visible };
  gizmoHelper.visible = false; renderer.setPixelRatio(1); renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); drawScene();
  const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(renderer.domElement, 0, 0);
  const ang = northAngle();
  renderer.setPixelRatio(old.pr); renderer.setSize(old.size.x, old.size.y, false); camera.aspect = old.aspect; camera.updateProjectionMatrix(); gizmoHelper.visible = old.giz; dirty();
  return { canvas: c, north: ang };
}
function drawKey(g, x, y, fs, items, maxW) {
  const sw = fs * 1.5, lh = fs * 1.8; g.font = `400 ${fs}px system-ui, sans-serif`; g.textBaseline = 'middle'; g.textAlign = 'left';
  items.forEach((it, i) => { const yy = y + lh * (i + 0.5); g.fillStyle = it.color; if (it.line) g.fillRect(x, yy - 1.5, sw, 3); else { g.fillRect(x, yy - sw * 0.35, sw, sw * 0.7); g.strokeStyle = '#9a9891'; g.lineWidth = 1; g.strokeRect(x + .5, yy - sw * 0.35 + .5, sw, sw * 0.7); } g.fillStyle = '#26282b'; g.fillText(it.label, x + sw + fs * 0.6, yy, maxW); });
  return items.length * lh;
}
async function exportDiagramSet() {
  if (!S.meta) return toast('Load a context first.');
  const dates = S.study ? S.study.dates : PN_DATES.filter(([md]) => $('ds' + md.replace('-', '')).checked); if (!dates.length) return toast('Tick at least one date.');
  const year = S.sun.date.slice(0, 4), keep = { date: S.sun.date, minutes: S.sun.minutes, shadeOn: S.shade.on }, files = [], enc = new TextEncoder();
  const SW = 3307, SH = 2339, M = 90, head = 150, foot = 300, title = $('expTitle').value || S.meta.name, geo = S.meta.geo || {};
  try {
    const jobs = []; for (const [md, label, mon, full] of dates) { const ds = full || `${year}-${md}`, all = S.study ? S.study.times(ds) : diagramTimes(ds), pages = Math.ceil(all.length / 15); for (let pg = 0; pg < pages; pg++) jobs.push([md, label, mon, ds, all.slice(pg * 15, pg * 15 + 15), pg + 1, pages]); }
    for (const [md, label, mon, dateStr, times, pg, pages] of jobs) {
      // grid that gives the largest frames at the view's own proportions
      const gap = 30, availW = SW - 2 * M, availH = SH - head - foot - 2 * M, asp = Math.max(1, Math.min(2, camera.aspect || 1.5)); let cols = 1, rows = 1, fw = 0, fh = 0;
      for (let cc = 1; cc <= times.length; cc++) { const rr = Math.ceil(times.length / cc); let w2 = (availW - gap * (cc - 1)) / cc, h2 = (availH - gap * (rr - 1)) / rr; if (w2 / h2 > asp) w2 = h2 * asp; else h2 = w2 / asp; if (w2 * h2 > fw * fh) { cols = cc; rows = rr; fw = Math.floor(w2); fh = Math.floor(h2); } }
      const ox0 = M + Math.floor((availW - (cols * fw + gap * (cols - 1))) / 2);
      const sheet = document.createElement('canvas'); sheet.width = SW; sheet.height = SH; const g = sheet.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, SW, SH);
      let tzLab = '', north = 0;
      for (let t = 0; t < times.length; t++) {
        await busy(`Rendering ${label}, ${fmtTime(times[t])} (${t + 1} of ${times.length})…`);
        S.sun.date = dateStr; S.sun.minutes = times[t]; updateSun(); tzLab = S.sun.label.split(' ').pop();
        const { canvas: fr, north: na } = renderFrame(Math.min(2400, fw * 2), Math.round(Math.min(2400, fw * 2) * fh / fw)); north = na;
        const cx = ox0 + (t % cols) * (fw + gap), cy = M + head + Math.floor(t / cols) * (fh + gap);
        g.drawImage(fr, cx, cy, fw, fh); g.strokeStyle = '#c9c7c0'; g.lineWidth = 2; g.strokeRect(cx, cy, fw, fh);
        g.fillStyle = 'rgba(255,255,255,0.9)'; g.fillRect(cx + 12, cy + 12, 250, 56); g.fillStyle = '#26282b'; g.font = '600 34px system-ui, sans-serif'; g.textBaseline = 'middle'; g.textAlign = 'left';
        g.fillText(`${fmtTime(times[t])} ${tzLab}`, cx + 26, cy + 40);
        if (S.sun.alt <= 0) { g.fillStyle = '#9a2b2b'; g.fillText('sun below horizon', cx + 26, cy + 100); }
      }
      g.fillStyle = '#26282b'; g.textAlign = 'left'; g.textBaseline = 'alphabetic'; g.font = '700 56px system-ui, sans-serif'; g.fillText(title, M, M + 62);
      g.font = '400 40px system-ui, sans-serif'; g.fillStyle = '#41454b'; g.fillText(`Shading diagrams · ${label} ${parseInt(md.slice(3))} ${mon} (${tzLab})${pages > 1 ? ` · sheet ${pg} of ${pages}` : ''}`, M, M + 120);
      const fy = SH - M - foot + 30; drawNorth(g, SW - M - 70, fy + 90, 110, north);
      const items = keyItems(), half = Math.ceil(items.length / 2); drawKey(g, M, fy, 30, items.slice(0, half), 700); drawKey(g, M + 760, fy, 30, items.slice(half), 700);
      g.font = '400 27px system-ui, sans-serif'; g.fillStyle = '#5b5f66'; g.textAlign = 'left'; g.textBaseline = 'alphabetic';
      const lines = [`Context: public LiDAR${geo.captured ? ' captured ' + geo.captured : ''} (LINZ / OpenTopography, CC BY 4.0)${S.shp.outlines ? '; LINZ building outlines' : ''}${S.shp.titles ? '; LINZ property boundaries' : ''}. Roofs simplified to planes; walls, parapets and verandahs partly inferred.`,
        `Sun position for latitude ${geo.lat?.toFixed(4) ?? '?'}°, longitude ${geo.lon?.toFixed(4) ?? '?'}°; clock times in ${tzLab}. ${S.envNote ? S.envNote + '.' : ''} True north arrow shown. Indicative only; read with the methodology statement.`];
      { const tx = M + 1560, tw = SW - M - 220 - tx; let yy = fy + 30; for (const para of lines) { let line = ''; for (const word of para.split(' ')) { const t2 = line ? line + ' ' + word : word; if (g.measureText(t2).width > tw) { g.fillText(line, tx, yy); yy += 38; line = word; } else line = t2; } if (line) { g.fillText(line, tx, yy); yy += 38; } yy += 10; } }
      const blob = await new Promise(r => sheet.toBlob(r, 'image/png')); files.push({ name: `${String(files.length + 1).padStart(2, '0')}_${label.replace(/\s+/g, '_')}_${md}${pages > 1 ? '_sheet' + pg : ''}.png`, data: new Uint8Array(await blob.arrayBuffer()) });
    }
    const props = S.layers.filter(l => l.kind === 'proposal').map(l => l.name), rep = S.meta.report || {};
    const stmt = ['METHODOLOGY STATEMENT (draft for the shading diagram producer to complete and confirm)', '',
      'a. Prepared by: [NAME], [QUALIFICATIONS], [COMPANY]',
      'b. Prepared in accordance with UDIA Practice Note 1: Shading Description: [CONFIRM]',
      'c. Software: SW Data Translator (Studio Wainui tool built on three.js), sun position computed from latitude/longitude and NZ local time.',
      'd. Information and inputs:',
      `   - Terrain and context: ${S.meta.source || 'LiDAR point cloud'}${geo.captured ? ', captured ' + geo.captured : ''}, LINZ via OpenTopography (CC BY 4.0). Coordinates NZTM2000, heights NZVD2016.`,
      `   - Roof planes fitted to the LiDAR building returns${rep.roof_fit_rms_m != null ? ' (RMS fit ' + rep.roof_fit_rms_m + ' m)' : ''}; walls, parapets, verandahs, ground under buildings and tree undersides are partly inferred.`,
      `   - Building outlines: ${S.shp.outlines ? 'LINZ NZ Building Outlines' : 'traced from the LiDAR'}. Boundaries: ${S.shp.titles ? 'LINZ property boundaries' : 'none'}.`,
      `   - Proposal model(s): ${props.length ? props.join(', ') : 'none'} [SOURCE / AUTHOR]`,
      `   - ${S.envNote || 'No complying envelope modelled.'} Plan provisions relied on: [PLAN, RULE REFERENCES - CHECK]`,
      `   - Trees: ${S.treeShade ? 'existing trees from LiDAR cast shade (solid crowns, overstates shade)' : 'not modelled for shade'}.`,
      `   - Dates: ${dates.map(d => d[1] + ' ' + parseInt(d[0].slice(3)) + ' ' + d[2]).join('; ')} (${year}). Times: ${S.study ? S.study.timesLabel : $('dsTimes').selectedOptions[0].textContent}.`,
      '   - Other parties providing input: [LIST]',
      '', 'Accuracy: indicative massing from public LiDAR; not survey grade. Validate against [CAD PACKAGE] for any boundary-critical question.'].join('\n');
    files.push({ name: 'methodology_statement.txt', data: enc.encode(stmt) });
    await saveFile(`${(S.meta.name || 'site').replace(/\W+/g, '_')}_shading_diagrams.zip`, zipStore(files), 'Diagram set saved.');
  } finally { S.sun.date = keep.date; S.sun.minutes = keep.minutes; $('sunDate').value = keep.date; $('sunMin').value = keep.minutes; updateSun(); await busy(''); }
}
$('dsBtn').onclick = () => exportDiagramSet().catch(e => toast('Diagram export failed: ' + e.message, 7000));
$('dsTimes').onchange = e => { $('dsCustomRow').hidden = e.target.value !== 'custom'; };

// ------------------------------------------------------------------ get data for an area (desktop app downloads; browser gets links)
let desk = null;
async function desktopApi() { if (desk !== null) return desk; if (window.lazDesktop) return (desk = window.lazDesktop); try { const d = window.claude?.use ? await window.claude.use('desktop') : null; desk = d?.childProcess && d?.fs ? d : false; } catch { desk = false; } return desk; }
function parseLocation(t) {
  const nums = (t.match(/-?\d+(?:\.\d+)?/g) || []).map(Number); if (nums.length < 2) return null;
  let [a, b] = nums;
  if (Math.abs(a) > 1e5 && Math.abs(b) > 1e5) { const e = a < b ? a : b, n = a < b ? b : a; return { e, n }; }   // NZTM easting/northing, either order
  if (a > 0 && b < 0) [a, b] = [b, a];                                                                            // lon, lat given -> lat, lon
  if (a < -30 && a > -48 && b > 165 && b < 180) { const [e, n] = latLonToNztm(a, b); return { e, n }; }
  return null;
}
function fetchBox() {
  const loc = parseLocation($('fLoc').value), half = Math.max(50, Math.min(1250, (+$('fSize').value || 400) / 2)); if (!loc) return null;
  return [loc.e - half, loc.n - half, loc.e + half, loc.n + half];
}
function openFetch() {
  $('fetchPanel').hidden = false;
  if (S.meta && !$('fLoc').value) { const t = toNZTM(controls.target); $('fLoc').value = `${t.e.toFixed(0)}, ${t.n.toFixed(0)}`; }
  desktopApi().then(d => { $('fDesk').hidden = !d; $('fWeb').hidden = !!d; });
}
$('fetchBtn').onclick = openFetch; $('fClose').onclick = () => { $('fetchPanel').hidden = true; };
$('fLinks').onclick = () => {                                     // browser fallback: show links to open
  const b = fetchBox(); if (!b) return toast('Enter a location: latitude, longitude (e.g. -37.8949, 175.4709) or NZTM easting, northing.', 7000);
  const box = $('fLinkList'); box.replaceChildren();
  const add = (label, url) => { const a = el('a', { href: url, textContent: label, target: '_blank', rel: 'noopener' }); box.append(el('div', { className: 'rrow' }, a)); };
  add('LINZ building outlines (GeoJSON)', linzGeojsonLink(LINZ.outlines, b)); add('LINZ property titles (GeoJSON)', linzGeojsonLink(LINZ.parcels, b)); add('OpenStreetMap buildings (JSON, save with "osm" in the name)', overpassUrl(b)); add('Find LiDAR on OpenTopography', 'https://portal.opentopography.org/dataCatalog');
  box.append(el('p', { className: 'hint', textContent: 'Save each file, then drop the LAZ and both GeoJSON files onto the viewer together.' }));
};
async function runProc(d, cmd, args) {
  return new Promise((res, rej) => { const p = d.childProcess.spawn(cmd, args); let err = ''; p.stderr.on('data', c => { err += c; }); p.on('error', rej); p.on('exit', code => code === 0 ? res() : rej(new Error(`${cmd} failed (${code}): ${err.slice(0, 300)}`))); });
}
async function curlTo(d, url, path) { if (d.download) return d.download(url, path); await runProc(d, 'curl', ['-L', '-f', '-sS', '-A', 'SW-Data-Translator/0.5 (Studio Wainui)', '--retry', '2', '--connect-timeout', '20', '-o', path, url]); }
async function readBuf(d, path) { const u = await d.fs.readFile(path); return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength); }
$('fFind').onclick = async () => {
  const d = await desktopApi(); if (!d) return; const b = fetchBox(); if (!b) return toast('Enter a location: latitude, longitude or NZTM easting, northing.', 7000);
  try {
    const st = d.permissions ? await d.permissions.state('full-access') : 'granted'; if (st !== 'granted') { const r = await d.permissions.request(['full-access']); if (r['full-access'] !== 'granted') return toast('SW Data Translator needs file and download access to fetch data. You can allow it in the app\'s Permissions.', 8000); }
    await busy('Finding LiDAR datasets for this area…');
    const tmp = (await d.os.tmpdir()).replace(/\\/g, '/') + '/lazviewer_catalog.json'; await curlTo(d, catalogUrl(b), tmp);
    const list = parseCatalog(JSON.parse(await d.fs.readFile(tmp, 'utf8'))); S.fetchList = list;
    const sel = $('fSet'); sel.replaceChildren(); for (const ds of list) sel.append(el('option', { value: ds.short, textContent: `${ds.name} (${ds.period.replace(' / ', ' to ')})` }));
    $('fStep2').hidden = !list.length; if (!list.length) toast('No LiDAR point clouds on OpenTopography cover that area.', 7000);
  } catch (e) { toast('Search failed: ' + e.message, 9000); } finally { await busy(''); }
};
// Where a fetched model's LiDAR came from: dataset, area and detail size. Enough to get the same points again (from the
// tiles kept in the data folder if they are still there, otherwise by downloading), so a project file need not carry them.
async function lidarFromRef(d, ref, dir) {
  const b = ref.bbox, short = ref.dataset;
  await busy('Reading the tile index…'); const ti = `${dir}/${short}_TileIndex.zip`; if (!(await d.fs.exists(ti))) await curlTo(d, tileIndexUrl(short), ti);
  const urls = await tilesFromIndex(await readBuf(d, ti), b, latLonToNztm); if (!urls.length) throw new Error('No tiles of that dataset cover the area.');
  if (urls.length > 40) throw new Error(`${urls.length} tiles cover this area; make it smaller (40 tiles at most).`);
  const size = b[2] - b[0], det = Math.min(ref.detail || 600, size), two = size > det * 1.25, cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
  const dbox = two ? [Math.floor(cx - det / 2), Math.floor(cy - det / 2), Math.floor(cx - det / 2) + det, Math.floor(cy - det / 2) + det] : null, org = dbox ? [dbox[0], dbox[1]] : [Math.floor(b[0]), Math.floor(b[1])];
  const acc = newAcc(b[0] - org[0], b[1] - org[1], b[2] - org[0], b[3] - org[1], size > 800 ? 2 : 1);
  const parts = [];
  for (let i = 0; i < urls.length; i++) {
    const fn = `${dir}/${urls[i].split('/').pop()}`;
    if (!(await d.fs.exists(fn))) { await busy(`Downloading LiDAR tile ${i + 1} of ${urls.length} (can take a minute)…`); await curlTo(d, urls[i], fn); }
    await busy(`Reading tile ${i + 1} of ${urls.length}…`);
    parts.push(await readPoints(await readBuf(d, fn), () => createLazPerf({ wasmBinary: lazWasm }), busy, { origin: org, bbox: b, acc, detail: dbox }));
  }
  return { parts, acc, dbox, det, urls };
}
// A project opened without its LiDAR: fetch the points again so the model rules can be changed. The saved model is left as it is.
async function relinkLidar() {
  const ref = S.lidarRef; if (!ref) return; const d = await desktopApi(); if (!d) return toast('Fetching LiDAR needs the desktop app.', 6000);
  try {
    const home = (await d.os.homedir()).replace(/\\/g, '/'), dir = `${home}/LAZ Viewer/${String(ref.name).replace(/[^\w\- ]+/g, '_')}`; await d.fs.mkdir(dir, { recursive: true });
    const { parts, acc, urls } = await lidarFromRef(d, ref, dir), pts = mergePoints(parts), o = S.origin;
    if (Math.abs(pts.origin[0] - o[0]) > 0.01 || Math.abs(pts.origin[1] - o[1]) > 0.01) throw new Error('the fetched tiles do not line up with the saved model');
    S.pts = pts; S.acc = acc; $('roofBox').hidden = false; $('relinkBox').hidden = true;
    toast(`LiDAR linked again: ${urls.length} tile(s), ${(pts.n / 1e6).toFixed(2)} M points from ${ref.datasetName}. The model is unchanged until you change a roof or vegetation setting; it is then rebuilt with this version's rules.`, 12000);
  } catch (e) { toast('Could not fetch the LiDAR again: ' + (e.message || e), 10000); } finally { await busy(''); }
}
$('relinkBtn').onclick = relinkLidar;
$('fGo').onclick = async () => {
  const d = await desktopApi(); if (!d) return; const b = fetchBox(); if (!b) return; const short = $('fSet').value;
  try {
    const home = (await d.os.homedir()).replace(/\\/g, '/'), name = ($('fName').value.trim() || `site_${Math.round((b[0] + b[2]) / 2)}_${Math.round((b[1] + b[3]) / 2)}`).replace(/[^\w\- ]+/g, '_');
    const dir = `${home}/LAZ Viewer/${name}`; await d.fs.mkdir(dir, { recursive: true });
    const ref = { source: 'OpenTopography', dataset: short, datasetName: $('fSet').selectedOptions[0]?.textContent || short, bbox: b, detail: +$('fDetail').value || 600, name };
    const { parts, acc, dbox, det, urls } = await lidarFromRef(d, ref, dir);
    const polys = {};
    for (const [k, base] of [['outlines', LINZ.outlines], ['titles', LINZ.parcels]]) {
      await busy(`Downloading LINZ ${k === 'titles' ? 'property titles' : 'building outlines'}…`); const feats = [];
      for (let off = 0; off < 20000; off += 2000) { const f = `${dir}/${k}_${off}.json`; await curlTo(d, linzQuery(base, b, off), f); const j = JSON.parse(await d.fs.readFile(f, 'utf8')); if (j.error) throw new Error(j.error.message || 'LINZ service error'); feats.push(...(j.features || [])); if (!j.exceededTransferLimit) break; }
      await d.fs.writeFile(`${dir}/${k === 'titles' ? 'titles' : 'outlines'}.json`, JSON.stringify({ features: feats }));
      const parsed = readPolyJson({ features: feats }); polys[k] = parsed.polys;
    }
    { await busy('Downloading OpenStreetMap buildings…'); polys.osm = null; let why = '';
      for (const base of OVERPASS) { try { const f = `${dir}/osm_buildings.json`; await curlTo(d, overpassUrl(b, base), f); const parsed = readPolyJson(await d.fs.readFile(f, 'utf8')); for (const p of parsed.polys) for (const r of p.rings) for (let k = 0; k < r.length; k += 2) { const [e, n] = latLonToNztm(r[k + 1], r[k]); r[k] = e; r[k + 1] = n; } polys.osm = parsed.polys; break; } catch (e) { why = e.message || String(e); } }
      if (!polys.osm) toast(`OpenStreetMap buildings could not be downloaded (${why.slice(0, 140)}). Carrying on with LINZ and LiDAR only.`, 9000); }
    S.shp.outlines = polys.outlines; S.shp.titles = polys.titles; S.shp.osm = polys.osm; renderInputs();
    S.pts = mergePoints(parts); S.acc = acc; S.hole = dbox ? [0, 0, det, det] : null; S.terrain = terrainGrid(acc); S.ptsName = `${name}.laz`; S.lidarRef = ref; S.site = []; drawSite();
    await rebuild(true); $('fetchPanel').hidden = true;
    const nets = await X.fetchSavedNetworks(false).catch(() => null);
    toast(`Loaded ${urls.length} LiDAR tile(s), ${polys.outlines.length} building outlines and ${polys.titles.length} property titles${nets && nets.got.length ? ', plus ' + nets.got.length + ' network layer(s)' : ''}. Files saved in ${dir}.${nets && nets.needKey.length ? ' Add your API key for ' + nets.needKey.join(', ') + ' (Map layers tool, Add a layer) to get its pipe layers.' : ''}`, 13000);
  } catch (e) { toast('Download failed: ' + e.message, 10000); } finally { await busy(''); }
};

// Sidebar: button or the \ key hides it, for a full-window view
function toggleSide(force) {
  const c = force ?? !document.body.classList.contains('collapsed'); document.body.classList.toggle('collapsed', c);
  const b = $('sideBtn'); b.textContent = c ? '›' : '‹'; b.title = (c ? 'Show panel' : 'Hide panel') + ' ( \\ )'; resize();
}
$('sideBtn').onclick = () => toggleSide();
window.addEventListener('keydown', e => { if (e.key === '\\' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); toggleSide(); } });
const X = installExtras({ S, THREE, scene, world, camera, controls, renderer, sun, dirty, busy, toast, saveFile, zipStore, el, $, updateSun, sunTimes, fmtTime, renderFrame, keyItems, drawKey, drawNorth, northAngle, groundAt, fromNZTM, toNZTM, renderLayers, renderKey, installContext, removeLayer, desktopApi, curlTo, readBuf, nztmToLatLon, latLonToNztm, readShpPolys: readShp, readDbf, clay, applyVis, tzOffsetMin, sunPosition, stamp, frameAll, fitShadow, handleFiles: (f) => handleFiles(f), exportPNG: () => exportPNG(), openFetch: () => openFetch(), loadDemo: () => loadDemo(), toggleSide: () => toggleSide() });
// ------------------------------------------------------------------ panel behaviour: folding sections, the layers split, project summary, status bar
{ const KEY = 'lazviewer.ui'; let ui = {}; try { ui = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { /* fresh */ } const keep = () => { try { localStorage.setItem(KEY, JSON.stringify(ui)); } catch { /* storage unavailable */ } };
  ui.shut = ui.shut || {}; document.querySelectorAll('aside section[data-tab] > h2, #xform > h2').forEach(h => { const id = h.textContent.trim().split('·')[0].trim(), sec = h.parentElement; if (ui.shut[id]) sec.classList.add('shut'); h.onclick = () => { sec.classList.toggle('shut'); ui.shut[id] = sec.classList.contains('shut'); keep(); }; });
  const aside = document.querySelector('aside'), setSplit = (px) => { const H = aside.clientHeight || 600, v = Math.max(70, Math.min(H - 120, px)); aside.style.setProperty('--layers', v + 'px'); ui.layers = v / H; };
  if (ui.layers > 0) requestAnimationFrame(() => setSplit(ui.layers * (aside.clientHeight || 600)));
  $('split').addEventListener('pointerdown', e => { e.preventDefault(); const move = (ev) => setSplit(aside.getBoundingClientRect().bottom - ev.clientY - 4), up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); keep(); }; window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); });
  $('startOpen').onclick = () => $('prjFile').click();
  (async () => { const v = window.lazDesktop?.version ? 'Version ' + await window.lazDesktop.version() : 'Browser version'; $('stVer').textContent = v; $('startVer').textContent = v; })();
}
function renderInfo() {
  if ($('infoPane').hidden || document.body.classList.contains('collapsed')) return;
  const rows = (id, list) => { const box = $(id); box.replaceChildren(...list.filter(Boolean).map(([k, v, cls]) => el('div', { className: cls || '' }, el('span', { textContent: k }), el('span', { textContent: v })))); };
  const m = S.meta, n = (v) => Math.round(v).toLocaleString('en-NZ'); $('stName').textContent = m ? `${m.name || 'Model'} · ${n(m.extent_m?.[0] || 0)} × ${n(m.extent_m?.[1] || 0)} m` : 'No model loaded';
  if (!m) { rows('infoProject', [['Model', 'none loaded']]); rows('infoCrs', []); rows('infoHealth', []); return; }
  const full = m.full_extent_m, props = S.layers.filter(l => l.kind === 'proposal' && !l.lot).length, F = S.flood?.sets?.length || 0, maps = (S.areas?.length || 0) + (S.nets?.length || 0);
  rows('infoProject', [['Name', m.name || '–'], ['Detailed area', `${n(m.extent_m[0])} × ${n(m.extent_m[1])} m`], full ? ['Wider area', `${n(full[0])} × ${n(full[1])} m`] : null, ['LiDAR', m.geo?.captured ? `captured ${m.geo.captured}` : 'capture date not in the file'], S.lidarRef ? ['Source', S.lidarRef.datasetName] : null,
    ['Proposals', `${props} building${props === 1 ? '' : 's'}, ${(S.lots || []).filter(l => l.type === 'lot').length} lot${(S.lots || []).filter(l => l.type === 'lot').length === 1 ? '' : 's'}`], ['Flood layers', String(F)], ['Map layers', String(maps)]]);
  const o = S.origin || [0, 0]; rows('infoCrs', [['Horizontal', 'NZTM2000 (EPSG:2193), metres'], ['Model origin', `${n(o[0])} E, ${n(o[1])} N`], m.geo?.lat != null ? ['Centre', `${m.geo.lat.toFixed(5)}, ${m.geo.lon.toFixed(5)}`] : null, m.geo?.grid_convergence_deg != null ? ['Grid north', `${m.geo.grid_convergence_deg.toFixed(2)}° from true north`] : null, ['Heights', 'as in the LiDAR file; check its vertical datum'], ['DXF lots', 'Mount Eden 2000 or NZTM2000']]);
  const ctx = S.layers.filter(l => l.kind === 'context').length, o2 = S.shp.outlines?.length, t2 = S.shp.titles?.length;
  rows('infoHealth', [['Model', ctx ? `${ctx} layers built` : 'not built', ctx ? 'ok' : 'warn'], ['Model rules', S.pts ? 'can be changed' : S.lidarRef ? 'locked: LiDAR can be fetched again' : 'locked: saved without LiDAR', S.pts ? 'ok' : 'warn'], ['Outlines', o2 ? `${n(o2)} building outlines` : 'none: buildings from LiDAR alone', o2 ? 'ok' : 'warn'],
    ['Titles', t2 ? `${n(t2)} property titles` : 'none: verandah, envelope and lot checks limited', t2 ? 'ok' : 'warn'], ['OpenStreetMap', S.shp.osm?.length ? `${n(S.shp.osm.length)} buildings` : 'not loaded', S.shp.osm?.length ? 'ok' : ''], ['Terrain grid', S.terrain ? 'yes: flood tools available' : 'none: indicative flood tools unavailable', S.terrain ? 'ok' : 'warn'],
    ['Shadows', S.sun.on ? (S.shade.on ? 'on, coloured by source' : 'on') : 'off', ''], (S.removedB || []).length ? ['Deleted', `${S.removedB.length} existing building${S.removedB.length === 1 ? '' : 's'} (Select tool to restore)`, 'warn'] : null]);
}
setInterval(renderInfo, 900);
const LOTS = installLots({ S, $, el, toast, busy, world, dirty, groundAt, clay, removeLayer, renderLayers, renderKey, latLonToNztm, tab: X.tab, gizmo, select, pick, solids, applyStyle, showLayer });
$('zoomAll').onclick = frameAll; window.addEventListener('keydown', e => { if (e.key === 'Home' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); frameAll(); } });
showTool(null);
const PRJ = installProject({ LOTS, clearTrash, applyRemoved: () => applyRemoved(), selectBuilding: (id) => selectBuilding(id), S, THREE, $, toast, busy, camera, controls, dirty, X, saveFile, showRelink: () => { const r = S.lidarRef, on = !S.pts && !!r; $('relinkBox').hidden = !on; if (on) $('relinkInfo').textContent = `Model rules are locked: this project was saved without its LiDAR points. They came from ${r.datasetName} (${r.source}).`; }, installContext, installPoints, addProposal, removeLayer, select, drawSite, renderInputs, buildEnvelope, applyVis, renderViews, renderLayers, updateSun });
$('bldDel').onclick = deleteBuilding; $('bldDone').onclick = () => selectBuilding(null); $('bldRestoreAll').onclick = () => { S.removedB = []; applyRemoved(); };
window.addEventListener('keydown', e => { if (!bSel || /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return; if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteBuilding(); } else if (e.key === 'Escape') selectBuilding(null); });
window.__app = { getHi: () => bHi, X, PRJ, LOTS, deleteProp, hideProp, restoreProp, showTool, renderInfo, renderLayers, selectBuilding, deleteBuilding, applyRemoved, tagBuildings, loadLidarFiles,  S, handleFiles, loadDemo, rebuild, pickSite, buildEnvelope, exportDiagramSet, planView, northAngle, sunTimes, diagramTimes, fromNZTM, addProposal, THREE, select, exportPNG, enterEye, groundAt, camera, controls, updateSun, sunPosition };
