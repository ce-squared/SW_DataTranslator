// SW Data Translator (formerly LAZ Viewer) v0.2 additions: flood (model import, flow paths, rain simulation), pipe networks, time stamp and day bar,
// shadow study setup, frame and video export, desktop-app menu hooks. Wired into main.js through installExtras(ctx).
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { readTiff, parseAsc, classifyName, prepGrid, fillAndFlow, rainOnGrid } from './flood.js';
import { terrainAt, buildCoarse } from './terrain.js';
import { unzip } from './unzip.js';
import { makeVideo } from './video.js';
import { NETWORK_SOURCES } from './networks.js';

const DEPTH = [[0.1, '#cfeaf6', 'under 0.1 m'], [0.3, '#8ccbea', '0.1 – 0.3 m'], [0.5, '#4a9ad6', '0.3 – 0.5 m'], [1.0, '#1f5fb3', '0.5 – 1.0 m'], [Infinity, '#0c2c78', 'over 1.0 m']];
const VEL = [[0.5, '#fde8a4', 'under 0.5 m/s'], [1.0, '#f8b155', '0.5 – 1 m/s'], [2.0, '#e6602b', '1 – 2 m/s'], [Infinity, '#9f1629', 'over 2 m/s']];
const PATH = [[5, '#86bde8', 'Overland flow path'], [25, '#3b7dd0', 'Larger flow path (5× the threshold)'], [Infinity, '#153c93', 'Main flow path (25× the threshold)']];
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const PN = [['06-21', 'Winter solstice'], ['09-23', 'Spring equinox'], ['12-22', 'Summer solstice'], ['03-21', 'Autumn equinox']];

export function installExtras(C) {
  const { S, THREE, world, $, el, toast, busy, dirty } = C;
  Object.assign(S, { flood: { sets: [], active: null, frame: 0, mode: 'depth', max: false, playing: null }, nets: [], areas: [], stampOn: true, barOn: true, study: null });
  const fileOf = (name, data) => new File([data], name);
  let deferred = [];

  // ================================================================ files
  async function takeFiles(files) {
    const all = [];
    for (const f of files) { if (/\.zip$/i.test(f.name)) { try { const z = await unzip(new Uint8Array(await f.arrayBuffer())); for (const [n, d] of Object.entries(z)) all.push(fileOf(n.split('/').pop(), d)); } catch (e) { toast('Could not open ' + f.name + ': ' + e.message, 7000); } } else all.push(f); }
    const mine = [], keep = [];
    for (const f of all) {
      const ext = f.name.split('.').pop().toLowerCase();
      if (['tif', 'tiff', 'asc'].includes(ext)) { mine.push({ f, as: 'flood' }); continue; }
      if (ext === 'geojson' || (ext === 'json' && !/demo/i.test(f.name))) { try { const j = JSON.parse(await f.text()); if (isLineJson(j)) { mine.push({ f, as: 'net', j }); continue; } } catch { /* main.js reports it */ } }
      if (ext === 'shp') { const dv = new DataView(await f.slice(0, 100).arrayBuffer()); if ([1, 3, 11, 13, 21, 23].includes(dv.getInt32(32, true))) { mine.push({ f, as: 'net' }); continue; } }
      keep.push(f);
    }
    deferred.push(...mine);
    if (!keep.some(f => /\.(laz|las|glb)$/i.test(f.name))) await afterFiles();       // nothing that changes the context is coming: handle now
    return keep;
  }
  async function afterFiles() {
    const mine = deferred; deferred = []; if (!mine.length) return;
    try {
      const fl = mine.filter(m => m.as === 'flood').map(m => m.f); if (fl.length) await importFlood(fl);
      for (const m of mine.filter(m => m.as === 'net')) { try { addNetwork(m.f.name, m.j ? parseLineJson(m.j) : parseShpLines(await m.f.arrayBuffer())); } catch (e) { toast('Could not read ' + m.f.name + ': ' + e.message, 7000); } }
    } finally { await busy(''); }
  }

  // ================================================================ flood: sets and display
  // A set: { name, kind: 'model' | 'sim' | 'paths', indicative, e0, n0 (NZTM of the SW corner), W, H, dx,
  //          frames: [{ t, label, depth, vel }], dScale, max: { depth, vel }, acc, thr, zsrc (model terrain) }
  const cur = () => S.flood.active;
  function groundFn(set) {
    const z = set.zsrc; if (z) return (e, n) => { const j = Math.floor((e - z.e0) / z.dx), i = Math.floor((n - z.n0) / z.dx); if (j < 0 || i < 0 || j >= z.W || i >= z.H) return NaN; return z.data[i * z.W + j]; };
    return (e, n) => S.terrain ? terrainAt(S.terrain, e - S.origin[0], n - S.origin[1]) : C.groundAt(e - S.origin[0], -(n - S.origin[1]));
  }
  function buildMesh(set) {
    if (set.mesh) { set.mesh.removeFromParent(); set.mesh.geometry.dispose(); set.mesh.material.map.dispose(); set.mesh.material.dispose(); }
    const { W, H, dx } = set, s = Math.max(1, Math.ceil(Math.sqrt(W * H / 320000))), w2 = Math.floor((W - 1) / s) + 1, h2 = Math.floor((H - 1) / s) + 1, pos = new Float32Array(w2 * h2 * 3), uv = new Float32Array(w2 * h2 * 2), base = new Float32Array(w2 * h2), g = groundFn(set); let zlast = 0;
    for (let i = 0; i < h2; i++) for (let j = 0; j < w2; j++) { const k = i * w2 + j, e = set.e0 + (j * s + 0.5) * dx, n = set.n0 + (i * s + 0.5) * dx; let z = set.zs ? set.zs[(i * s) * W + j * s] : g(e, n); if (!(z === z) || z == null) z = zlast; zlast = z; base[k] = z;
      pos[k * 3] = e - S.origin[0]; pos[k * 3 + 1] = z; pos[k * 3 + 2] = -(n - S.origin[1]); uv[k * 2] = (j * s + 0.5) / W; uv[k * 2 + 1] = (i * s + 0.5) / H; }
    const idx = new Uint32Array((w2 - 1) * (h2 - 1) * 6); let q = 0;
    for (let i = 0; i < h2 - 1; i++) for (let j = 0; j < w2 - 1; j++) { const a = i * w2 + j; idx[q++] = a; idx[q++] = a + 1; idx[q++] = a + w2 + 1; idx[q++] = a; idx[q++] = a + w2 + 1; idx[q++] = a + w2; }
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2)); geo.setIndex(new THREE.BufferAttribute(idx, 1));
    const tex = new THREE.DataTexture(new Uint8Array(W * H * 4), W, H, THREE.RGBAFormat); tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearFilter; tex.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }));
    mesh.raycast = () => {}; mesh.renderOrder = 5; mesh.frustumCulled = false; set.mesh = mesh; set.base = base; set.step = s; set.w2 = w2; set.h2 = h2; world.add(mesh);
  }
  function fieldOf(set, what) {                              // -> [array, scale] for the frame or maximum on show
    const F = S.flood, fr = set.frames[Math.min(F.frame, set.frames.length - 1)], useMax = F.max || !set.frames.length;
    if (what === 'vel') return useMax ? [set.max.vel, 1] : [fr.vel, set.dScale]; return useMax ? [set.max.depth, 1] : [fr.depth, set.dScale];
  }
  function applyFlood() {
    const F = S.flood; for (const s of F.sets) if (s.mesh) s.mesh.visible = s === F.active && s.visible !== false;
    const set = F.active; if (!set || !set.mesh) { dirty(); return; }
    const { W, H } = set, N = W * H, px = set.mesh.material.map.image.data, paths = F.mode === 'paths' && set.acc, vel = F.mode === 'vel' && (set.max.vel || set.frames[0]?.vel);
    const [dep, dsc] = set.kind === 'paths' ? [set.max.depth, 1] : fieldOf(set, 'depth'), [vv, vsc] = vel ? fieldOf(set, 'vel') : [null, 1];
    const cls = (vel ? VEL : DEPTH).map(c => [c[0], hex(c[1])]), pc = PATH.map(c => [c[0], hex(c[1])]), dmin = set.kind === 'model' ? 0.005 : 0.05, lo = cls[0][1];
    for (let c = 0; c < N; c++) {
      const d = dep ? dep[c] * dsc : 0, o = c * 4; let col = null;
      if (d > dmin) { const v = vel ? (vv ? vv[c] * vsc : 0) : d; for (const k of cls) if (v < k[0]) { col = k[1]; break; } }
      if (paths && !col && set.acc[c] >= set.thr) { const r = set.acc[c] / set.thr; for (const k of pc) if (r < k[0]) { col = k[1]; break; } }
      if (col) { px[o] = col[0]; px[o + 1] = col[1]; px[o + 2] = col[2]; px[o + 3] = 215; } else { px[o] = lo[0]; px[o + 1] = lo[1]; px[o + 2] = lo[2]; px[o + 3] = 0; }
    }
    set.mesh.material.map.needsUpdate = true;
    const pos = set.mesh.geometry.attributes.position, s = set.step;
    for (let i = 0; i < set.h2; i++) for (let j = 0; j < set.w2; j++) { const k = i * set.w2 + j, d = dep ? dep[(i * s) * W + j * s] * dsc : 0; pos.array[k * 3 + 1] = set.base[k] + (d > 0 ? d : 0) + 0.12; }
    pos.needsUpdate = true; renderFloodUI(); C.renderKey(); dirty();
  }
  function frameLabel(set, i) { const fr = set.frames[i]; if (!fr) return ''; if (fr.label) return fr.label; const m = Math.round(fr.t - set.frames[0].t); return `T+${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; }
  function addSet(set) {
    set.visible = true; const F = S.flood, same = F.sets.findIndex(s => s.name === set.name); if (same >= 0) removeSet(F.sets[same]);
    F.sets.push(set); F.active = set; F.frame = set.kind === 'model' ? Math.max(0, set.frames.length >> 1) : set.frames.length - 1; F.max = !set.frames.length; F.mode = set.kind === 'paths' ? 'paths' : 'depth';
    buildMesh(set); applyFlood(); C.renderKey();
  }
  function removeSet(set) { const F = S.flood; if (set.mesh) { set.mesh.removeFromParent(); set.mesh.geometry.dispose(); set.mesh.material.map.dispose(); set.mesh.material.dispose(); } F.sets.splice(F.sets.indexOf(set), 1); if (F.active === set) F.active = F.sets[F.sets.length - 1] || null; applyFlood(); C.renderKey(); }
  function renderFloodUI() {
    const F = S.flood, box = $('flSets'), set = F.active; box.replaceChildren();
    for (const s of F.sets) { const r = el('input', { type: 'radio', name: 'flset', checked: s === set }); r.onchange = () => { F.active = s; F.frame = Math.min(F.frame, Math.max(0, s.frames.length - 1)); F.mode = s.kind === 'paths' ? 'paths' : 'depth'; F.max = !s.frames.length; applyFlood(); C.renderKey(); };
      const v = el('input', { type: 'checkbox', checked: s.visible !== false, title: 'Show' }); v.onchange = () => { s.visible = v.checked; applyFlood(); C.renderKey(); };
      const x = el('button', { className: 'x', textContent: '×', title: 'Remove' }); x.onclick = () => removeSet(s);
      box.append(el('div', { className: 'layer' }, r, v, el('span', { className: 'lname', textContent: s.name, title: s.name }), el('span', { className: 'note', textContent: s.indicative ? 'indicative' : 'model' }), x)); }
    $('flCtl').hidden = !set; if (!set) return;
    const sh = $('flShow'); sh.replaceChildren(); const opt = (v, t) => sh.append(el('option', { value: v, textContent: t, selected: F.mode === v }));
    if (set.kind === 'paths') opt('paths', 'Flow paths and ponding'); else { opt('depth', 'Depth'); if (set.max.vel || set.frames[0]?.vel) opt('vel', 'Velocity'); }
    const many = set.frames.length > 1; $('flTime').hidden = !many; $('flMaxRow').hidden = !many || !set.max.depth; $('flMax').checked = F.max;
    if (many) { const r = $('flFrame'); r.max = set.frames.length - 1; r.value = F.frame; r.disabled = F.max; $('flLabel').textContent = F.max ? 'Maximum' : frameLabel(set, F.frame); }
    $('flExp').hidden = !many;
  }
  $('flShow').onchange = e => { S.flood.mode = e.target.value; applyFlood(); C.renderKey(); };
  $('flFrame').oninput = e => { S.flood.frame = +e.target.value; applyFlood(); };
  $('flMax').onchange = e => { S.flood.max = e.target.checked; applyFlood(); };
  $('flPlay').onclick = () => { const F = S.flood; if (F.playing) { clearInterval(F.playing); F.playing = null; $('flPlay').textContent = '▶'; return; } $('flPlay').textContent = '❚❚'; F.max = false;
    F.playing = setInterval(() => { const s = cur(); if (!s || s.frames.length < 2) return; F.frame = (F.frame + 1) % s.frames.length; applyFlood(); }, 350); };

  // ---------------------------------------------------------------- flood: import model results
  function ensureContext(asc, name) {                        // no LiDAR loaded: the model's own terrain becomes the ground
    if (S.meta || !asc) return;
    const mn = asc.data.reduce((a, v) => v === v && v < a ? v : a, Infinity), dem = asc.data.map(v => v === v ? v : mn), tg = { x0: 0, y0: 0, cell: asc.dx, W: asc.W, H: asc.H, dem, bld: new Uint8Array(asc.W * asc.H), top: new Float32Array(asc.W * asc.H) };
    const co = buildCoarse(tg, null), g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(co.ground.pos, 3)); g.setIndex(new THREE.BufferAttribute(co.ground.idx, 1));
    const mesh = new THREE.Mesh(g); mesh.name = 'ground'; const ext = [asc.W * asc.dx, asc.H * asc.dx], ll = C.nztmToLatLon(asc.e0 + ext[0] / 2, asc.n0 + ext[1] / 2);
    S.pts = null; S.acc = null; S.hole = null; S.terrain = tg;
    C.installContext([mesh], { name, source: name + ' (model terrain grid)', origin_nztm: [asc.e0, asc.n0, 0], extent_m: ext, geo: { lat: ll.lat, lon: ll.lon, grid_convergence_deg: ll.convergence, timezone: 'Pacific/Auckland' } }, name);
  }
  async function importFlood(files) {
    await busy('Reading flood model rasters…');
    const ascF = files.filter(f => /\.asc$/i.test(f.name)), tifs = files.filter(f => /\.tiff?$/i.test(f.name)); let asc = null;
    for (const f of ascF) { const c = classifyName(f.name); if (!asc && (c.kind === 'terrain' || !tifs.length || ascF.length === 1)) asc = parseAsc(await f.text()); }
    if (!tifs.length && asc && !S.meta) { ensureContext(asc, ascF[0].name.replace(/\.asc$/i, '')); return toast('Loaded the terrain grid as the ground. Add depth rasters (GeoTIFF) to show flooding.', 7000); }
    const items = []; for (const f of tifs) { try { const r = await readTiff(await f.arrayBuffer()); items.push({ ...classifyName(f.name), r, name: f.name }); } catch (e) { toast(`${f.name}: ${e.message}`, 8000); } }
    const dep = items.filter(i => i.kind === 'depth'), vel = items.filter(i => i.kind === 'velocity'); if (!dep.length) return toast('No depth rasters found. Name them with "Depth" (and "Velocity") so they can be told apart.', 8000);
    const g0 = dep[0].r; if (g0.e0 < 1e6 || g0.n0 < 4e6) toast('These rasters do not look like NZTM2000 coordinates; they may sit in the wrong place.', 9000);
    if (!S.meta && !asc) return toast('Load LiDAR for the area first, or include the model terrain grid (.asc), so the depths have ground to sit on.', 9000);
    ensureContext(asc, 'Flood model area');
    const same = (a) => a.W === g0.W && a.H === g0.H && Math.abs(a.e0 - g0.e0) < 0.01 && Math.abs(a.n0 - g0.n0) < 0.01, bad = dep.filter(d => !same(d.r)).length + vel.filter(d => !same(d.r)).length;
    if (bad) toast(`${bad} raster(s) are on a different grid from the first and were skipped.`, 8000);
    const clean = (a) => { const o = new Float32Array(a.length); for (let k = 0; k < a.length; k++) o[k] = a[k] === a[k] && a[k] > 0 ? a[k] : 0; return o; };
    const steps = dep.filter(d => same(d.r) && !d.max && d.t != null).sort((a, b) => a.t - b.t), frames = steps.map(d => { const v = vel.find(x => same(x.r) && !x.max && x.t === d.t); return { t: d.t, label: d.clock, depth: clean(d.r.data), vel: v ? clean(v.r.data) : null }; });
    const mxF = dep.find(d => same(d.r) && d.max) || (!steps.length ? dep.find(d => same(d.r)) : null), mvF = vel.find(d => same(d.r) && d.max), N = g0.W * g0.H, mx = mxF ? clean(mxF.r.data) : new Float32Array(N); let mv = mvF ? clean(mvF.r.data) : null;
    if (!mxF) for (const f of frames) for (let k = 0; k < N; k++) if (f.depth[k] > mx[k]) mx[k] = f.depth[k];
    if (!mv && frames.some(f => f.vel)) { mv = new Float32Array(N); for (const f of frames) if (f.vel) for (let k = 0; k < N; k++) if (f.vel[k] > mv[k]) mv[k] = f.vel[k]; }
    let top = 0; for (const v of mx) if (v > top) top = v;
    const name = ($('flName').value.trim() || `Flood model ${S.flood.sets.filter(s => s.kind === 'model').length + 1}`);
    addSet({ name, kind: 'model', indicative: false, e0: g0.e0, n0: g0.n0, W: g0.W, H: g0.H, dx: g0.dx, frames, dScale: 1, max: { depth: mx, vel: mv }, zsrc: asc, maxFromSteps: !mxF });
    $('flName').value = ''; tab('water');
    toast(`${name}: ${frames.length} time step(s)${frames.length ? ' from ' + frameLabel(cur(), 0) + ' to ' + frameLabel(cur(), frames.length - 1) : ''}, deepest ${top.toFixed(2)} m${vel.length ? ', with velocity' : ', no velocity rasters'}${mxF ? '' : '. Maximum is taken from the time steps, so it can sit under the true peak'}.`, 10000);
  }
  $('flImport').onclick = () => $('flFile').click();
  $('flFile').onchange = async e => { const f = [...e.target.files]; e.target.value = ''; await C.handleFiles(f); };

  // ---------------------------------------------------------------- flood: indicative tools
  const needTerrain = () => { if (S.terrain) return true; toast('These tools need a LiDAR tile loaded in this session (the saved demo model has no terrain grid).', 8000); return false; };
  const setFromGrid = (g, extra) => ({ e0: S.origin[0] + g.x0, n0: S.origin[1] + g.y0, W: g.W, H: g.H, dx: g.dx, zs: g.zg, indicative: true, ...extra });
  $('flPaths').onclick = async () => {
    if (!needTerrain()) return;
    try { await busy('Tracing flow paths and ponding…'); const g = prepGrid(S.terrain, 1.2e6), r = fillAndFlow(g), thr = +$('flThr').value;
      addSet(setFromGrid(g, { name: 'Flow paths and ponding', kind: 'paths', frames: [], dScale: 1, max: { depth: r.depth, vel: null }, acc: r.acc, thr }));
      toast(`Ponding in low points: ${r.pond_m2.toLocaleString('en-NZ')} m² holding ${r.pond_m3.toLocaleString('en-NZ')} m³ if filled to the brim. Indicative only: no pipes, culverts or soakage.`, 10000);
    } catch (e) { toast('Flow paths failed: ' + e.message, 8000); } finally { await busy(''); }
  };
  // Fill to a level ("bathtub"): depth = level - ground wherever ground is below the level; optionally only where that
  // ground joins the model edge through other ground below the level.
  $('flFill').onclick = async () => {
    if (!needTerrain()) return; const rl = parseFloat($('flRL').value);
    if (!Number.isFinite(rl)) { let lo = Infinity, hi = -Infinity; const d = S.terrain.dem; for (let i = 0; i < d.length; i += 3) { const v = d[i]; if (v === v) { if (v < lo) lo = v; if (v > hi) hi = v; } } return toast(`Enter the water level in metres RL. Ground in this model runs from about ${lo.toFixed(1)} to ${hi.toFixed(1)} m.`, 8000); }
    try { await busy('Filling to the level…'); const g = prepGrid(S.terrain, 1.2e6), { W, H, zg } = g, N = W * H, depth = new Float32Array(N), conn = $('flConn').checked, wet = new Uint8Array(N);
      if (conn) { const st = new Int32Array(N); let n = 0; const push = (k) => { if (!wet[k] && zg[k] < rl) { wet[k] = 1; st[n++] = k; } };
        for (let j = 0; j < W; j++) { push(j); push((H - 1) * W + j); } for (let i = 0; i < H; i++) { push(i * W); push(i * W + W - 1); }
        while (n) { const k = st[--n], i = (k / W) | 0, j = k - i * W; if (j > 0) push(k - 1); if (j < W - 1) push(k + 1); if (i > 0) push(k - W); if (i < H - 1) push(k + W); } }
      let a = 0, cut = 0, vol = 0, dmax = 0; const cell = g.dx * g.dx;
      for (let k = 0; k < N; k++) { const d = rl - zg[k]; if (!(d > 0)) continue; if (conn && !wet[k]) { cut += cell; continue; } depth[k] = d; a += cell; vol += d * cell; if (d > dmax) dmax = d; }
      if (!a) return toast(conn && cut ? `No ground at the model edge is below RL ${rl.toFixed(2)} m, so nothing is connected. ${Math.round(cut).toLocaleString('en-NZ')} m² of lower ground sits inside the model: untick "Only where connected" to see it.` : `No ground in the model is below RL ${rl.toFixed(2)} m.`, 10000);
      addSet(setFromGrid(g, { name: `Water at RL ${rl.toFixed(2)} m${conn ? '' : ' (all low ground)'}`, kind: 'sim', frames: [], dScale: 1, max: { depth, vel: null } }));
      toast(`Water at RL ${rl.toFixed(2)} m: ${Math.round(a).toLocaleString('en-NZ')} m² wet, up to ${dmax.toFixed(1)} m deep${conn && cut ? `. A further ${Math.round(cut).toLocaleString('en-NZ')} m² is below the level but cut off from the edge by higher ground` : ''}. Indicative: check the height datum; not for rainfall flooding.`, 12000);
    } catch (e) { toast('Fill failed: ' + e.message, 8000); } finally { await busy(''); }
  };
  $('flThr').onchange = e => { const s = S.flood.sets.find(x => x.kind === 'paths'); if (s) { s.thr = +e.target.value; if (cur() === s) applyFlood(); } };
  $('flRun').onclick = async () => {
    if (!needTerrain()) return;
    const rainMm = +$('flRain').value, durMin = +$('flDur').value, watch = +$('flWatch').value, runoff = Math.max(0, Math.min(100, +$('flRunoff').value)) / 100;
    if (!(rainMm > 0) || !(durMin > 0)) return toast('Enter the rainfall depth (mm) and how long it falls for (minutes).', 6000);
    try { await busy('Running the indicative rain simulation…'); const g = prepGrid(S.terrain, +$('flQual').value), total = durMin + Math.max(0, watch), every = total <= 90 ? 5 : total <= 240 ? 10 : 20;
      const r = await rainOnGrid(g, { rainMm, durMin, totalMin: total, everyMin: every, runoff }, busy);
      for (const f of r.frames) f.label = null;
      addSet(setFromGrid(g, { name: `Rain ${rainMm} mm in ${durMin} min${runoff < 1 ? ', ' + Math.round(runoff * 100) + '% runoff' : ''}`, kind: 'sim', frames: r.frames, dScale: 0.001, max: { depth: r.maxDepth, vel: r.maxVel } }));
      const b = r.balance; toast(`Simulated ${total} min on ${g.dx} m cells. Of ${b.rained_m3.toLocaleString('en-NZ')} m³ of runoff, ${b.left_edges_m3.toLocaleString('en-NZ')} m³ left through the edges. Indicative only.`, 10000);
    } catch (e) { toast('Simulation failed: ' + e.message, 8000); } finally { await busy(''); }
  };

  // ================================================================ pipe networks
  const isLineGeom = (t) => /LineString|Point/i.test(t || '');
  function isLineJson(j) { if (Array.isArray(j.features) && j.features.length) { const f = j.features.find(x => x.geometry); if (!f) return false; return f.geometry.paths != null || f.geometry.x != null || isLineGeom(f.geometry.type); } return false; }
  function toNZTM(x, y) {                                    // accepts NZTM, lon/lat or web mercator
    if (Math.abs(x) <= 180 && Math.abs(y) <= 90) return C.latLonToNztm(y, x);
    if (Math.abs(x) > 1.2e7) { const lon = x / 6378137 * 180 / Math.PI, lat = (2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2) * 180 / Math.PI; return C.latLonToNztm(lat, lon); }
    return [x, y];
  }
  function parseLineJson(j) {
    const lines = [], points = [], polys = []; let attrs = null;
    const PG = (rings, f) => { const r = rings.filter(c => c.length > 2).map(c => c.map(p => toNZTM(p[0], p[1]))); if (r.length) polys.push({ rings: r, props: f.properties || f.attributes || {} }); };
    const L = (c) => { if (c.length > 1) lines.push(c.map(p => toNZTM(p[0], p[1]))); };
    for (const f of j.features || []) { const g = f.geometry; if (!g) continue; attrs = attrs || f.properties || f.attributes;
      if (g.paths) g.paths.forEach(L); else if (g.rings) PG(g.rings, f); else if (g.type === 'Polygon') PG(g.coordinates, f); else if (g.type === 'MultiPolygon') PG(g.coordinates.flat(), f); else if (g.x != null) points.push(toNZTM(g.x, g.y));
      else if (g.type === 'LineString') L(g.coordinates); else if (g.type === 'MultiLineString') g.coordinates.forEach(L); else if (g.type === 'Point') points.push(toNZTM(g.coordinates[0], g.coordinates[1])); else if (g.type === 'MultiPoint') g.coordinates.forEach(p => points.push(toNZTM(p[0], p[1]))); }
    return { lines, points, polys, fields: attrs ? Object.keys(attrs) : [] };
  }
  function parseShpLines(buf) {
    const dv = new DataView(buf), lines = [], points = []; let p = 100;
    while (p + 8 <= buf.byteLength) { const len = dv.getInt32(p + 4, false) * 2, o = p + 8, t = dv.getInt32(o, true);
      if (t === 1 || t === 11 || t === 21) points.push(toNZTM(dv.getFloat64(o + 4, true), dv.getFloat64(o + 12, true)));
      else if (t === 3 || t === 13 || t === 23) { const np = dv.getInt32(o + 36, true), nt = dv.getInt32(o + 40, true), parts = []; for (let k = 0; k < np; k++) parts.push(dv.getInt32(o + 44 + k * 4, true)); parts.push(nt); const po = o + 44 + np * 4;
        for (let k = 0; k < np; k++) { const c = []; for (let q = parts[k]; q < parts[k + 1]; q++) c.push(toNZTM(dv.getFloat64(po + q * 16, true), dv.getFloat64(po + q * 16 + 8, true))); if (c.length > 1) lines.push(c); } }
      p = o + len; }
    return { lines, points, fields: [] };
  }
  const netColour = (name) => /storm|\bsw\b|drain/i.test(name) ? '#2a9d55' : /waste|sewer|\bww\b|foul/i.test(name) ? '#c0392b' : /water|supply|potable/i.test(name) ? '#2f6fd0' : '#555a63';
  function drapeNet(N) {
    if (N.obj) { N.obj.removeFromParent(); N.obj.traverse(o => { o.geometry?.dispose?.(); o.material?.dispose?.(); }); }
    const grp = new THREE.Group(), off = +$('nwOff').value || 0, gz = (e, n) => { const z = S.terrain ? terrainAt(S.terrain, e - S.origin[0], n - S.origin[1]) : C.groundAt(e - S.origin[0], -(n - S.origin[1])); return (z ?? 0) + off; }, seg = [];
    const P = (e, n) => [e - S.origin[0], gz(e, n), -(n - S.origin[1])];
    for (const ln of N.data.lines) for (let k = 0; k + 1 < ln.length; k++) { const [a, b] = [ln[k], ln[k + 1]], d = Math.hypot(b[0] - a[0], b[1] - a[1]), m = Math.max(1, Math.ceil(d / 4)); for (let q = 0; q < m; q++) { const t0 = q / m, t1 = (q + 1) / m; seg.push(...P(a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0), ...P(a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1)); } }
    if (seg.length) { const g = new LineSegmentsGeometry(); g.setPositions(seg); const m = new LineMaterial({ color: N.color, linewidth: +$('nwW').value || 0.8, worldUnits: true }); const l = new LineSegments2(g, m); l.raycast = () => {}; l.frustumCulled = false; grp.add(l); }
    if (N.data.points.length) { const pp = new Float32Array(N.data.points.length * 3); N.data.points.forEach((p, i) => pp.set(P(p[0], p[1]).map((v, a) => a === 1 ? v + 0.15 : v), i * 3)); const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pp, 3)); const pts = new THREE.Points(g, new THREE.PointsMaterial({ color: N.color, size: Math.max(1.2, (+$('nwW').value || 0.8) * 2.2), sizeAttenuation: true })); pts.raycast = () => {}; grp.add(pts); }
    grp.visible = N.visible; N.obj = grp; world.add(grp);
  }
  function addNetwork(name, data, quiet) {
    if (!S.meta) return toast('Load a context first, then add the network.', 6000);
    if (!data.lines.length && !data.points.length) return toast(name + ' has no lines or points.', 6000);
    const clean = name.replace(/\.(geojson|json|shp)$/i, '').replace(/[_-]+/g, ' '), N = { name: clean, color: netColour(name), visible: true, data };
    S.nets.push(N); drapeNet(N); renderNets(); C.renderKey(); dirty(); if (quiet) return; tab('model');
    const len = data.lines.reduce((a, l) => a + l.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - l[i][0], p[1] - l[i][1]), 0), 0);
    toast(`${clean}: ${data.lines.length.toLocaleString('en-NZ')} lines (${Math.round(len).toLocaleString('en-NZ')} m) and ${data.points.length.toLocaleString('en-NZ')} points, drawn on the ground surface. Positions are indicative.`, 9000);
  }
  function renderNets() {
    const box = $('nwList'); box.replaceChildren();
    for (const N of S.nets) { const v = el('input', { type: 'checkbox', checked: N.visible }); v.onchange = () => { N.visible = v.checked; N.obj.visible = v.checked; C.renderKey(); dirty(); };
      const c = el('input', { type: 'color', value: N.color }); c.oninput = () => { N.color = c.value; N.obj.traverse(o => o.material?.color?.set(c.value)); C.renderKey(); dirty(); };
      const nm = el('input', { type: 'text', value: N.name, style: 'flex:1;border:none;background:none;padding:0' }); nm.onchange = () => { N.name = nm.value; C.renderKey(); };
      const x = el('button', { className: 'x', textContent: '×' }); x.onclick = () => { N.obj.removeFromParent(); S.nets.splice(S.nets.indexOf(N), 1); renderNets(); C.renderKey(); dirty(); };
      box.append(el('div', { className: 'layer' }, v, c, nm, x)); }
    renderAvail();
  }
  $('nwAdd').onclick = () => $('nwFile').click();
  $('nwFile').onchange = async e => { const f = [...e.target.files]; e.target.value = ''; await C.handleFiles(f); };
  $('nwOff').onchange = $('nwW').onchange = () => { S.nets.forEach(drapeNet); dirty(); };
  function sceneBoxNZTM() { if (S.terrain) { const t = S.terrain; return [S.origin[0] + t.x0, S.origin[1] + t.y0, S.origin[0] + t.x0 + t.W * t.cell, S.origin[1] + t.y0 + t.H * t.cell]; } const e = S.meta?.extent_m || [500, 500]; return [S.origin[0], S.origin[1], S.origin[0] + e[0], S.origin[1] + e[1]]; }
  // ================================================================ area layers: flood hazard areas, land use capability, soils, any polygon layer
  // Painted onto a picture laid over the ground. Each layer is one colour, or coloured by class (LUC 1 to 8, or the values of one field).
  const LUC_COL = ['#1a7837', '#5aae61', '#a6dba0', '#e6f0a3', '#fee08b', '#fdae61', '#d6604d', '#8073ac'], CAT_COL = ['#4e79a7', '#f28e2b', '#59a14f', '#b07aa1', '#edc948', '#76b7b2', '#e15759', '#9c755f', '#ff9da7', '#86bc86'];
  const ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8 };
  const lucClass = (v) => { const t = String(v ?? '').trim(), m = t.match(/^[1-8]/) || null; if (m) return +m[0]; const r = t.toLowerCase().match(/^(viii|vii|vi|iv|v|iii|ii|i)(?![a-z]{3})/); return r ? ROMAN[r[1]] : 0; };
  const areaColour = (n) => /high.risk/i.test(n) ? '#b2182b' : /pond/i.test(n) ? '#2166ac' : /defend/i.test(n) ? '#8c6bb1' : /climate/i.test(n) ? '#f4a259' : /flood|inundat|stormwater model/i.test(n) ? '#3f8fd2' : '#c28a2c';
  function classify(A, sc) {                                  // sets A.classes [{ label, color }] and pg.c (class index, -1 = not shown) on every polygon
    const fields = A.data.fields, pick = (re) => fields.find(f => re.test(f)); let f, scheme = sc?.scheme;
    if (scheme !== 'one' && (f = (sc?.by && pick(new RegExp(sc.by, 'i'))) || (scheme === 'luc' || !scheme ? ['nzcu', 'lcorrclass', 'luc1c', 'lucclass', 'luc_class', 'lcorr', 'luc'].map(n => fields.find(x => x.toLowerCase() === n)).find(Boolean) : null)) && (scheme === 'luc' || !sc?.scheme)) {
      const present = new Set(); for (const pg of A.data.polys) { pg.c = lucClass(pg.props[f]) - 1; if (pg.c >= 0) present.add(pg.c); }
      if (present.size) { A.field = f; A.classes = LUC_COL.map((c, i) => present.has(i) ? { label: `LUC class ${i + 1}`, color: c, i } : null).filter(Boolean); for (const pg of A.data.polys) pg.col = pg.c >= 0 ? LUC_COL[pg.c] : null; return; } }
    if (scheme === 'cat' && (f = pick(new RegExp(sc.by || '.', 'i')))) { const count = new Map(); for (const pg of A.data.polys) { const v = String(pg.props[f] ?? '').trim() || 'Not stated'; pg.v = v; count.set(v, (count.get(v) || 0) + 1); }
      const top = [...count].sort((a, b) => b[1] - a[1]).slice(0, CAT_COL.length - 1).map(x => x[0]); A.field = f; A.classes = top.map((v, i) => ({ label: v, color: CAT_COL[i] })); if (count.size > top.length) A.classes.push({ label: 'Other', color: '#9a9a9a' });
      for (const pg of A.data.polys) { const i = top.indexOf(pg.v); pg.col = A.classes[i < 0 ? A.classes.length - 1 : i].color; } return; }
    A.classes = null; for (const pg of A.data.polys) pg.col = null;
  }
  function drapeArea(A) {
    if (A.obj) { A.obj.removeFromParent(); A.obj.geometry.dispose(); A.obj.material.map.dispose(); A.obj.material.dispose(); }
    const b = sceneBoxNZTM(), bw = b[2] - b[0], bh = b[3] - b[1], px = Math.min(4, Math.max(0.5, Math.max(bw, bh) / 2048)), cw = Math.max(2, Math.round(bw / px)), ch = Math.max(2, Math.round(bh / px));
    const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch; const g = cv.getContext('2d'); g.lineJoin = 'round';
    for (const pg of A.data.polys) { const col = pg.col || (A.classes ? null : A.color); if (!col) continue; g.beginPath();
      for (const r of pg.rings) { r.forEach((q, i) => { const x = (q[0] - b[0]) / px, y = ch - (q[1] - b[1]) / px; if (i) g.lineTo(x, y); else g.moveTo(x, y); }); g.closePath(); }
      g.globalAlpha = 0.55; g.fillStyle = col; g.fill('evenodd'); g.globalAlpha = 0.95; g.strokeStyle = col; g.lineWidth = Math.max(1.5, 1.2 / px); g.stroke(); }
    const n = Math.min(220, Math.max(2, Math.round(Math.max(bw, bh) / 4))), w2 = Math.max(2, Math.round(n * bw / Math.max(bw, bh))) + 1, h2 = Math.max(2, Math.round(n * bh / Math.max(bw, bh))) + 1, pos = new Float32Array(w2 * h2 * 3), uv = new Float32Array(w2 * h2 * 2); let zl = 0;
    for (let i = 0; i < h2; i++) for (let j = 0; j < w2; j++) { const k = i * w2 + j, u = j / (w2 - 1), v = i / (h2 - 1), e = b[0] + u * bw, nn = b[1] + v * bh; let z = S.terrain ? terrainAt(S.terrain, e - S.origin[0], nn - S.origin[1]) : C.groundAt(e - S.origin[0], -(nn - S.origin[1])); if (z == null || z !== z) z = zl; zl = z;
      pos[k * 3] = e - S.origin[0]; pos[k * 3 + 1] = z + 0.12; pos[k * 3 + 2] = -(nn - S.origin[1]); uv[k * 2] = u; uv[k * 2 + 1] = v; }
    const idx = new Uint32Array((w2 - 1) * (h2 - 1) * 6); let q = 0; for (let i = 0; i < h2 - 1; i++) for (let j = 0; j < w2 - 1; j++) { const a = i * w2 + j; idx[q++] = a; idx[q++] = a + 1; idx[q++] = a + w2 + 1; idx[q++] = a; idx[q++] = a + w2 + 1; idx[q++] = a + w2; }
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2)); geo.setIndex(new THREE.BufferAttribute(idx, 1));
    const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: A.opacity, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 }));
    mesh.raycast = () => {}; mesh.renderOrder = 4; mesh.frustumCulled = false; mesh.visible = A.visible; A.obj = mesh; world.add(mesh);
  }
  function addArea(name, data, sc, quiet) {
    if (!S.meta) return toast('Load a context first, then add the layer.', 6000);
    const id = sc ? srcId(sc) : null, old = id && S.areas.find(a => a.src === id); if (old) { old.obj?.removeFromParent(); S.areas.splice(S.areas.indexOf(old), 1); }
    const clean = name.replace(/\.(geojson|json|shp)$/i, '').replace(/[_]+/g, ' '), A = { name: clean, src: id, color: areaColour(clean), opacity: 1, visible: !(sc && sc.off && quiet), data, credit: sc?.credit || '' };
    classify(A, sc); S.areas.push(A); drapeArea(A); renderAreas(); C.renderKey(); dirty(); if (quiet) return;
    tab('model'); toast(`${clean}: ${data.polys.length.toLocaleString('en-NZ')} area${data.polys.length === 1 ? '' : 's'} inside the model${A.classes ? ', coloured by ' + A.field : ''}. Check the source for the current version before relying on it.`, 9000);
  }
  function renderAreas() {
    const box = $('arList'); box.replaceChildren(); renderAvail();
    for (const A of S.areas) { const v = el('input', { type: 'checkbox', checked: A.visible }); v.onchange = () => { A.visible = v.checked; A.obj.visible = v.checked; C.renderKey(); dirty(); };
      const c = el('input', { type: 'color', value: A.color, title: A.classes ? 'Coloured by class' : 'Colour' }); c.disabled = !!A.classes; c.oninput = () => { A.color = c.value; drapeArea(A); C.renderKey(); dirty(); };
      const nm = el('input', { type: 'text', value: A.name, style: 'flex:1;border:none;background:none;padding:0' }); nm.onchange = () => { A.name = nm.value; C.renderKey(); };
      const o = el('input', { type: 'range', min: 0.2, max: 1, step: 0.1, value: A.opacity, title: 'Strength', style: 'width:54px;flex:none' }); o.oninput = () => { A.opacity = +o.value; A.obj.material.opacity = A.opacity; dirty(); };
      const x = el('button', { className: 'x', textContent: '×' }); x.onclick = () => { A.obj.removeFromParent(); S.areas.splice(S.areas.indexOf(A), 1); renderAreas(); C.renderKey(); dirty(); };
      box.append(el('div', { className: 'layer' }, v, c, nm, o, x)); }
  }
  // One ArcGIS layer, cut to the model's area. quiet: say nothing when the layer is empty here or cannot be reached.
  const KKEY = 'lazviewer.apiKeys', loadKeys = () => { try { return JSON.parse(localStorage.getItem(KKEY) || '{}'); } catch { return {}; } };
  const srcId = (sc) => sc.kx ? `kx:${sc.kx[0]}/${sc.kx[1]}` : sc.url;
  // One layer, cut to the model's area. sc: { name, url } (ArcGIS) or { name, kx: [host, layer id] } (Koordinates, needs a key).
  async function fetchLayer(sc, quiet) {
    const b = sceneBoxNZTM(), d = await C.desktopApi(), get = async (u, tag) => { if (d) { const tmp = (await d.os.tmpdir()).replace(/\\/g, '/') + `/lazviewer_net_${tag}.json`; await C.curlTo(d, u, tmp); return JSON.parse(await d.fs.readFile(tmp, 'utf8')); } return (await fetch(u)).json(); };
    let data, title = sc.name;
    if (sc.kx) {
      const key = loadKeys()[sc.kx[0]]; if (!key) { const e = new Error(`needs an API key for ${sc.kx[0]}`); e.needKey = sc.kx[0]; throw e; }
      const sw = C.nztmToLatLon(b[0], b[1]), ne = C.nztmToLatLon(b[2], b[3]);
      const j = await get(`https://${sc.kx[0]}/services;key=${encodeURIComponent(key)}/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=layer-${sc.kx[1]}&outputFormat=json&srsName=EPSG:2193&bbox=${sw.lat.toFixed(6)},${sw.lon.toFixed(6)},${ne.lat.toFixed(6)},${ne.lon.toFixed(6)},urn:ogc:def:crs:EPSG::4326`, 'kx');
      if (!Array.isArray(j.features)) throw new Error('the data service did not return features (check the API key)');
      data = parseLineJson(j); const m = 150, inb = (p) => p[0] > b[0] - m && p[0] < b[2] + m && p[1] > b[1] - m && p[1] < b[3] + m;      // keep to the area even if the service ignored the box
      data.lines = data.lines.filter(l => l.some(inb)); data.points = data.points.filter(inb); data.polys = data.polys.filter(pg => { let x0 = 1e12, y0 = 1e12, x1 = -1e12, y1 = -1e12; for (const r of pg.rings) for (const q of r) { if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0]; if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1]; } return x1 > b[0] && x0 < b[2] && y1 > b[1] && y0 < b[3]; });
    } else {
      let url = sc.url.trim().replace(/\?.*$/, '').replace(/\/+$/, ''); if (!/\/\d+$/.test(url)) url += '/0'; title = title || (url.split('/').slice(-3, -2)[0] || 'Network').replace(/_/g, ' ');
      const q = (off) => `${url}/query?where=1%3D1&geometry=${b.map(v => v.toFixed(0)).join('%2C')}&geometryType=esriGeometryEnvelope&inSR=2193&spatialRel=esriSpatialRelIntersects&outFields=*&outSR=2193&f=json&resultOffset=${off}&resultRecordCount=2000`, feats = [];
      for (let off = 0; off < 40000; off += 2000) { const j = await get(q(off), off); if (j.error) throw new Error(j.error.message || 'the service returned an error'); feats.push(...(j.features || [])); if (!j.exceededTransferLimit || !(j.features || []).length) break; }
      data = parseLineJson({ features: feats });
    }
    if (data.polys.length && !data.lines.length) { addArea(title, data, sc, quiet); return data.polys.length; }
    const n = data.lines.length + data.points.length; if (!n) { if (!quiet) toast('That layer has nothing inside this area.', 7000); return 0; }
    const id = srcId(sc), old = S.nets.find(x => x.src === id); if (old) { old.obj.removeFromParent(); S.nets.splice(S.nets.indexOf(old), 1); }
    addNetwork(title, data, quiet); const N = S.nets[S.nets.length - 1]; if (N) N.src = id; return n;
  }
  // Saved layers: the built-in list plus the ones this user has added. All are tried each time data is fetched for an area.
  const SKEY = 'lazviewer.networkSources', loadMine = () => { try { return JSON.parse(localStorage.getItem(SKEY) || '[]'); } catch { return []; } }, saveMine = (a) => { try { localStorage.setItem(SKEY, JSON.stringify(a)); } catch { /* storage unavailable */ } };
  const allSources = () => { const mine = loadMine(); return [...mine.map(m => ({ ...m, mine: true })), ...NETWORK_SOURCES.filter(n => !mine.some(m => srcId(m) === srcId(n)))]; };
  const covers = (sc) => { if (!sc.ll) return true; const b = sceneBoxNZTM(), a = C.nztmToLatLon(b[0], b[1]), c = C.nztmToLatLon(b[2], b[3]); return c.lon > sc.ll[0] && a.lon < sc.ll[2] && c.lat > sc.ll[1] && a.lat < sc.ll[3]; };
  // Map layers list: what is loaded (with its controls), then every saved layer that covers the model and is not loaded yet.
  const srcState = new Map(), STATE = { none: 'nothing here', key: 'needs API key', failed: 'not reachable' };
  function filterLayers() { const q = $('mlSearch').value.trim().toLowerCase().split(/\s+/).filter(Boolean); for (const r of $('mlBox').querySelectorAll('.layer')) { const t0 = (r.dataset.q || r.querySelector('input[type=text]')?.value || r.textContent).toLowerCase(), t = t0 + (/land use capab/.test(t0) ? ' luc soil hpl' : '') + (/storm/.test(t0) ? ' sw pipes three waters' : '') + (/waste/.test(t0) ? ' ww sewer pipes three waters' : '') + (/water (supply|main|line|point|hydrant|valve)/.test(t0) ? ' pipes three waters' : '') + (/flood|pond|defended/.test(t0) ? ' hazard flood' : ''); r.style.display = q.every(w => t.includes(w)) ? '' : 'none'; } }
  function renderAvail() {
    const box = $('mlAvail'); if (!box) return; box.replaceChildren(); $('arNone').hidden = !!S.meta; if (!S.meta) return;
    const loaded = new Set([...S.nets, ...S.areas].map(x => x.src).filter(Boolean)), rank = { undefined: 0, key: 1, failed: 2, none: 3 };
    const rows = allSources().filter(covers).filter(sc => !loaded.has(srcId(sc))).sort((a, b) => rank[srcState.get(srcId(a))] - rank[srcState.get(srcId(b))]);
    for (const sc of rows) { const id = srcId(sc), st = srcState.get(id), v = el('input', { type: 'checkbox' }), nm = el('span', { textContent: sc.name, style: 'flex:1' + (st === 'none' ? ';color:var(--mute)' : '') }), note = el('span', { className: 'note', textContent: st ? STATE[st] : '', style: 'flex:none' });
      v.onchange = async () => { if (!v.checked) return; try { await busy(`Fetching ${sc.name}…`); const n = await fetchLayer(sc, true); if (n) { const L = [...S.nets, ...S.areas].find(x => x.src === id); if (L && !L.visible) { L.visible = true; L.obj.visible = true; } srcState.delete(id); renderNets(); renderAreas(); C.renderKey(); dirty(); } else { srcState.set(id, 'none'); renderAvail(); } }
        catch (e) { srcState.set(id, e.needKey ? 'key' : 'failed'); renderAvail(); toast(e.needKey ? `${sc.name} needs your API key for ${e.needKey}. Add it under "Add a layer, API keys and settings" below the list.` : `Could not fetch ${sc.name}${e.message ? ': ' + e.message : ''}.`, 9000); } finally { await busy(''); } };
      const row = el('div', { className: 'layer' }, v, nm, note); row.dataset.q = sc.name + ' ' + (sc.council || ''); box.append(row); }
    filterLayers();
  }
  $('mlSearch').oninput = filterLayers;
  function renderSources() {
    const box = $('nwSaved'); box.replaceChildren(); const src = allSources(); $('nwSavedN').textContent = `${src.length} saved`;
    for (const sc of src) { const x = el('button', { className: 'x', textContent: '×', title: sc.mine ? 'Forget this layer' : 'Built in' }); x.disabled = !sc.mine; x.style.visibility = sc.mine ? '' : 'hidden'; x.onclick = () => { saveMine(loadMine().filter(m => srcId(m) !== srcId(sc))); renderSources(); };
      box.append(el('div', { className: 'rrow' }, el('span', { textContent: sc.name + (sc.kx ? ' (key)' : ''), title: srcId(sc) }), x)); }
    renderAvail();
    const keys = loadKeys(), hosts = [...new Set(allSources().filter(x => x.kx).map(x => x.kx[0]))], kb = $('nwKeys'); kb.replaceChildren();
    for (const h of hosts) {                                   // one key box per data service: type or paste, shown as text while editing
      const inp = el('input', { type: 'password', value: keys[h] || '', placeholder: 'API key', style: 'flex:1;min-width:0', autocomplete: 'off', spellcheck: false }), st = el('span', { className: 'note', style: 'flex:none' });
      const save = () => { const k = loadKeys(), v = inp.value.replace(/\s+/g, ''); inp.value = v; if (v) k[h] = v; else delete k[h]; try { localStorage.setItem(KKEY, JSON.stringify(k)); } catch { /* storage unavailable */ } st.textContent = v ? `saved · ${v.length} characters` : 'no key'; for (const [k2, v2] of srcState) if (v2 === 'key') srcState.delete(k2); renderAvail(); };
      inp.oninput = save; inp.onfocus = () => { inp.type = 'text'; }; inp.onblur = () => { inp.type = 'password'; };
      const pb = el('button', { textContent: 'Paste', style: 'flex:none' }); pb.onclick = async () => { try { const t = window.lazDesktop?.clipboardText ? await window.lazDesktop.clipboardText() : await navigator.clipboard.readText(); if (t && t.trim()) { inp.value = t.trim(); save(); } else toast('The clipboard is empty. Copy the key on the data service site first.', 6000); } catch { toast('Could not read the clipboard. Click in the box and use Edit > Paste.', 7000); } };
      st.textContent = keys[h] ? `saved · ${keys[h].length} characters` : 'no key';
      kb.append(el('div', { className: 'note', textContent: h, style: 'margin-top:6px;white-space:normal' }), el('div', { className: 'row' }, inp, pb), el('div', { className: 'row' }, st)); }
  }
  async function fetchSavedNetworks(report = true) {
    if (!$('nwAuto').checked || !S.meta) return; const got = [], failed = [], keys = new Set(), todo = allSources().filter(covers);
    for (const sc of todo) { await busy(`Checking saved council and land layers… ${sc.name}`); try { const n = await fetchLayer(sc, true); if (n) got.push(sc.name); else srcState.set(srcId(sc), 'none'); } catch (e) { if (e.needKey) { keys.add(e.needKey); srcState.set(srcId(sc), 'key'); } else { failed.push(sc.name); srcState.set(srcId(sc), 'failed'); } } }
    renderAvail();
    await busy(''); const res = { got, failed, needKey: [...keys] }; { const hid = S.areas.filter(a => !a.visible && a.src).map(a => a.name); if (report && hid.length) setTimeout(() => toast(`Also fetched but switched off: ${hid.join(', ')}. Turn them on in the Map layers tool.`, 9000), 13500); }
    if (report && (got.length || failed.length || keys.size)) toast(`${got.length ? 'Network layers added: ' + got.join(', ') + '. Positions are indicative.' : 'No saved network layers have anything in this area.'}${failed.length ? ' Could not reach: ' + failed.join(', ') + '.' : ''}${keys.size ? ' Add your API key for ' + [...keys].join(', ') + ' (Map layers tool, Add a layer) to get its layers.' : ''}`, 13000);
    return res;
  }
  $('nwGet').onclick = async () => {
    if (!S.meta) return toast('Load a context first.', 5000);
    const raw = $('nwUrl').value.trim(), kx = raw.match(/^https:\/\/([^/]+)\/layer\/(\d+)/i), url = raw.replace(/\?.*$/, '').replace(/\/+$/, '');
    if (!kx && !/^https:\/\/.+\/(FeatureServer|MapServer)(\/\d+)?$/i.test(url)) return toast('Paste the address of an ArcGIS layer (ending in /FeatureServer/0 or another layer number), or of a layer page on a council data service (…/layer/12345-name/).', 9000);
    const nm = $('nwName').value.trim(), sc = kx ? { name: nm || `Layer ${kx[2]}`, kx: [kx[1], +kx[2]] } : { name: nm || null, url: /\/\d+$/.test(url) ? url : url + '/0' };
    try { await busy('Downloading the network layer…'); const n = await fetchLayer(sc, false);
      if ($('nwKeep').checked && (n || kx)) { const mine = loadMine().filter(m => srcId(m) !== srcId(sc)); mine.push({ ...sc, name: sc.name || S.nets[S.nets.length - 1].name }); saveMine(mine); renderSources(); }
      if (n) { $('nwUrl').value = ''; $('nwName').value = ''; }
    } catch (e) { if (e.needKey) { if ($('nwKeep').checked) { const mine = loadMine().filter(m => srcId(m) !== srcId(sc)); mine.push(sc); saveMine(mine); renderSources(); } document.querySelector('#nwSaved').closest('details').open = true; toast(`That data service needs your API key. Enter it under Saved layers for ${e.needKey}, then use "Check saved layers".`, 11000); }
      else toast('Could not download that layer' + (e.message ? ': ' + e.message : '') + '. In the browser version, download the layer as GeoJSON and drop the file in instead.', 11000); } finally { await busy(''); }
  };
  $('nwNow').onclick = () => fetchSavedNetworks(true).then(r => { if (r && !r.got.length && !r.failed.length && !r.needKey.length) toast('No saved network layers have anything in this area.', 6000); });
  renderSources(); renderAreas();

  // ================================================================ update check (desktop app only)
  // Asks GitHub for the newest published release and compares it with this copy. Says nothing if it cannot tell.
  (async () => { try { const d = window.lazDesktop; if (!d || !d.version) return; const mine = await d.version(), r = await fetch('https://api.github.com/repos/ce-squared/SW_DataTranslator/releases/latest', { headers: { Accept: 'application/vnd.github+json' } }); if (!r.ok) return;
    const j = await r.json(), tag = String(j.tag_name || '').replace(/^v/i, ''), num = (v) => v.split(/[.-]/).slice(0, 3).map(x => parseInt(x, 10) || 0), a = num(tag), b = num(mine); if (!tag) return;
    const newer = a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2]; if (!newer) return;
    const bar = $('upd'); $('updText').textContent = `SW Data Translator ${tag} is available (you have ${mine}).`; $('updGet').href = /^https:\/\/github\.com\//.test(j.html_url || '') ? j.html_url : 'https://github.com/ce-squared/SW_DataTranslator/releases/latest'; $('updX').onclick = () => { bar.hidden = true; }; bar.hidden = false; } catch { /* offline, private repo or no release yet */ } })();

  // ================================================================ key, time stamp, day bar, watermark
  S.extraKey = () => {
    const out = [], set = cur();
    { const seen = new Set(), kind = (n) => /storm|drain/i.test(n) ? 'Stormwater network' : /waste|sewer/i.test(n) ? 'Wastewater network' : /water/i.test(n) ? 'Water supply network' : n;      // fetched council layers share one key line per network
      for (const N of S.nets) if (N.visible) { const label = `${N.src ? kind(N.name) : N.name} (council data, indicative position)`, k = label + N.color; if (!seen.has(k)) { seen.add(k); out.push({ label, color: N.color, line: true }); } } }
    for (const A of S.areas) if (A.visible) { if (A.classes) A.classes.forEach(c => out.push({ label: `${c.label} (${A.name})`, color: c.color })); else out.push({ label: A.name, color: A.color }); }
    if (set && set.visible !== false) { const tag = set.indicative ? ' (indicative)' : '';
      if (S.flood.mode === 'vel') VEL.forEach(c => out.push({ label: `Velocity ${c[2]}${tag}`, color: c[1] }));
      else { DEPTH.forEach((c, i) => { if (set.kind === 'paths' && i === 0) return; out.push({ label: `${set.kind === 'paths' ? 'Ponding' : 'Depth'} ${c[2]}${tag}`, color: c[1] }); });
        if (S.flood.mode === 'paths') PATH.forEach(c => out.push({ label: `${c[2]} (indicative)`, color: c[1] })); } }
    return out;
  };
  const floodClock = () => { const set = cur(); return set && set.visible !== false && set.frames.length > 1 ? set : null; };
  function stampInfo() {
    const set = floodClock();
    if (set) { const F = S.flood, n = set.frames.length, i = Math.min(F.frame, n - 1); return { text: `${set.name} · ${F.max ? 'maximum' : frameLabel(set, i)}`, frac: F.max ? null : i / (n - 1), l0: frameLabel(set, 0), l1: frameLabel(set, n - 1) }; }
    if (!S.meta || !S.sun.on) return null;
    const [y, m, d] = S.sun.date.split('-').map(Number), { rise, set: sset } = C.sunTimes(S.sun.date), tz = (S.sun.label || '').split(' ').pop();
    return { text: `${d} ${MONTHS[m - 1]} ${y} · ${C.fmtTime(S.sun.minutes)} ${tz}`, frac: rise != null && sset > rise ? Math.max(0, Math.min(1, (S.sun.minutes - rise) / (sset - rise))) : null, l0: rise != null ? `Sunrise ${C.fmtTime(rise)}` : '', l1: sset != null ? `Sunset ${C.fmtTime(sset)}` : '' };
  }
  function drawStamp(g, x, y, fs, info) {                     // box with the date/time text and the day (or event) bar
    const bar = S.barOn && info.frac != null, pad = fs * 0.7; g.font = `600 ${fs}px system-ui, sans-serif`; const tw = g.measureText(info.text).width, bw = Math.max(tw, bar ? fs * 15 : 0) + pad * 2, bh = fs + pad * 2 + (bar ? fs * 2.3 : 0);
    g.fillStyle = 'rgba(255,255,255,0.93)'; g.fillRect(x, y, bw, bh); g.strokeStyle = '#c9c7c0'; g.lineWidth = Math.max(1, fs / 16); g.strokeRect(x + .5, y + .5, bw, bh);
    g.fillStyle = '#26282b'; g.textBaseline = 'middle'; g.textAlign = 'left'; g.fillText(info.text, x + pad, y + pad + fs * 0.5);
    if (bar) { const x0 = x + pad, x1 = x + bw - pad, by = y + pad + fs * 1.75, t = Math.max(2, fs * 0.22); g.fillStyle = '#dcdad3'; g.fillRect(x0, by - t / 2, x1 - x0, t); g.fillStyle = '#c8431f'; g.fillRect(x0, by - t / 2, (x1 - x0) * info.frac, t);
      g.beginPath(); g.arc(x0 + (x1 - x0) * info.frac, by, fs * 0.36, 0, 6.2832); g.fill(); g.strokeStyle = '#fff'; g.lineWidth = Math.max(1.5, fs / 9); g.stroke();
      g.font = `400 ${fs * 0.68}px system-ui, sans-serif`; g.fillStyle = '#5b5f66'; g.fillText(info.l0, x0, by + fs * 0.95); g.textAlign = 'right'; g.fillText(info.l1, x1, by + fs * 0.95); g.textAlign = 'left'; }
    return bh;
  }
  const indicativeOn = () => { const s = cur(); return s && s.visible !== false && s.indicative; };
  S.overlay = (g, w, h) => {                                  // burned into every exported image and video frame
    const fs = Math.round(h * 0.02), info = S.stampOn ? stampInfo() : null; if (info) drawStamp(g, Math.round(h * 0.022), Math.round(h * 0.022), fs, info);
    if (indicativeOn()) { const t = 'INDICATIVE ONLY · not a hydraulic model · no pipes, culverts or soakage'; g.font = `700 ${Math.round(h * 0.019)}px system-ui, sans-serif`; const tw = g.measureText(t).width, bx = (w - tw) / 2 - fs, by = h - Math.round(h * 0.06); g.fillStyle = 'rgba(159,22,41,0.92)'; g.fillRect(bx, by, tw + fs * 2, fs * 1.9); g.fillStyle = '#fff'; g.textBaseline = 'middle'; g.textAlign = 'left'; g.fillText(t, bx + fs, by + fs * 0.98); }
    { const av = S.areas.filter(a => a.visible); if (av.length) { const cr = [...new Set(av.map(a => a.credit).filter(Boolean))].join('; '); g.font = `400 ${Math.round(h * 0.012)}px system-ui, sans-serif`; g.fillStyle = '#41454b'; g.textBaseline = 'bottom'; g.textAlign = 'left'; g.fillText(`Mapped areas are copies of published layers${cr ? ' (' + cr + ')' : ''}; confirm the current version at the source.`, Math.round(h * 0.022), h - Math.round(h * (S.nets.some(n => n.visible) ? 0.03 : 0.012))); } }
    if (S.nets.some(n => n.visible)) { g.font = `400 ${Math.round(h * 0.012)}px system-ui, sans-serif`; g.fillStyle = '#41454b'; g.textBaseline = 'bottom'; g.textAlign = 'left'; g.fillText('Pipe networks derived from council asset data; not the authoritative source. Positions indicative, shown at the ground surface.', Math.round(h * 0.022), h - Math.round(h * 0.012)); }
  };
  let sig = '';
  (function tick() { requestAnimationFrame(tick);
    const info = S.stampOn ? stampInfo() : null, s2 = JSON.stringify([info, S.barOn, indicativeOn()]); if (s2 === sig) return; sig = s2;
    const box = $('stamp'), cv = $('stampCv'); box.hidden = !info; $('wmark').hidden = !indicativeOn(); if (!info) return;
    const g = cv.getContext('2d'); g.clearRect(0, 0, cv.width, cv.height); g.save(); g.scale(2, 2); const bh = drawStamp(g, 0, 0, 14, info); g.restore(); cv.style.height = Math.ceil(bh + 2) + 'px'; })();
  $('stampOn').onchange = e => { S.stampOn = e.target.checked; }; $('barOn').onchange = e => { S.barOn = e.target.checked; };
  $('shadeTreeOn').onchange = e => { S.shade.treeSplit = e.target.checked; C.renderKey(); dirty(); };
  $('shadeTree').oninput = e => { S.shade.tree = e.target.value; C.renderKey(); dirty(); };

  // ================================================================ frames and video
  function composeFrame(w, h) {                               // the current view with key, time stamp, north arrow and notes
    const { canvas: c, north } = C.renderFrame(w, h), g = c.getContext('2d'); S.overlay(g, w, h);
    if (S.shade.key) { const items = C.keyItems(), fs = Math.round(h * 0.016), pad = fs; g.font = `400 ${fs}px system-ui, sans-serif`;
      if (items.length) { const bw = Math.max(...items.map(i => g.measureText(i.label).width)) + fs * 1.5 + pad * 2.6, bh = items.length * fs * 1.8 + pad * 1.2, bx = w - bw - pad * 1.5, by = h - bh - pad * 1.5; g.fillStyle = 'rgba(255,255,255,0.93)'; g.fillRect(bx, by, bw, bh); g.strokeStyle = '#c9c7c0'; g.lineWidth = 1; g.strokeRect(bx + .5, by + .5, bw, bh); C.drawKey(g, bx + pad, by + pad * 0.6, fs, items, bw); } }
    C.drawNorth(g, w - Math.round(h * 0.06), Math.round(h * 0.08), Math.round(h * 0.055), north); return c;
  }
  const pngBytes = async (c) => new Uint8Array(await (await new Promise(r => c.toBlob(r, 'image/png'))).arrayBuffer());
  // steps: [{ label, file, apply() }]. out: 'video' | 'frames'. One file per group (date or event).
  async function exportSequence(groups, out, w, h, perSec, baseName) {
    const files = [];
    for (const grp of groups) {
      let vid = null; if (out === 'video') vid = await makeVideo(w, h, 30);
      for (let i = 0; i < grp.steps.length; i++) { const st = grp.steps[i]; await busy(`${grp.name}: ${st.label} (${i + 1} of ${grp.steps.length})…`); st.apply(); const c = composeFrame(w, h);
        if (vid) await vid.add(c, Math.max(1, Math.round(30 / perSec)) * (i === grp.steps.length - 1 ? 3 : 1)); else files.push({ name: `${grp.file}_${st.file}.png`, data: await pngBytes(c) }); }
      if (vid) { const blob = await vid.finish(); files.push({ name: `${grp.file}.${vid.ext}`, data: new Uint8Array(await blob.arrayBuffer()), type: blob.type }); }
    }
    if (files.length === 1) await C.saveFile(`${baseName}_${files[0].name}`, new Blob([files[0].data], { type: files[0].type || 'image/png' }), 'Saved.');
    else if (files.length) await C.saveFile(`${baseName}_${out === 'video' ? 'videos' : 'frames'}.zip`, C.zipStore(files), 'Saved.');
  }
  const safe = (t) => String(t).replace(/[^\w]+/g, '_').replace(/^_|_$/g, '');
  async function exportFlood(out) {
    const set = cur(); if (!set || set.frames.length < 2) return; const F = S.flood, keep = { frame: F.frame, max: F.max }, [w, h] = $('flSize').value.split('x').map(Number);
    if (F.playing) $('flPlay').click();
    try { F.max = false; await exportSequence([{ name: set.name, file: safe(set.name), steps: set.frames.map((f, i) => ({ label: frameLabel(set, i), file: String(i + 1).padStart(3, '0'), apply: () => { F.frame = i; applyFlood(); } })) }], out, w, h, +$('flSpeed').value, safe(S.meta?.name || 'site')); }
    catch (e) { toast('Export failed: ' + e.message, 9000); } finally { F.frame = keep.frame; F.max = keep.max; applyFlood(); await busy(''); }
  }
  $('flVideo').onclick = () => exportFlood('video'); $('flFrames').onclick = () => exportFlood('frames');

  // ================================================================ shadow study setup
  const parseT = (t) => { const m = String(t).trim().match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/i); if (!m) return null; let hh = +m[1]; const mi = +(m[2] || 0); if (m[3] && /pm/i.test(m[3]) && hh < 12) hh += 12; if (m[3] && /am/i.test(m[3]) && hh === 12) hh = 0; return hh * 60 + mi; };
  function studyCfg() {
    const year = +$('sdYear').value || +S.sun.date.slice(0, 4), dates = PN.filter(([md]) => $('sd' + md.replace('-', '')).checked).map(([md, label]) => ({ md, label, date: `${year}-${md}` }));
    const cd = $('sdCustom').value; if (cd) dates.push({ md: cd.slice(5), label: 'Selected date', date: cd });
    const mode = $('sdMode').value, step = +$('sdInt').value, s0 = parseT($('sdStart').value), s1 = parseT($('sdEnd').value);
    const times = (dateStr) => { if (mode === 'summary') return [570, 750, 930]; const { rise, set } = C.sunTimes(dateStr); let a = s0 ?? Math.ceil((rise + 60) / step) * step, b = s1 ?? Math.floor((set - 60) / step) * step; const o = []; for (let t = a; t <= b + 1e-6; t += step) o.push(t); return o; };
    const label = mode === 'summary' ? '9:30am, 12:30pm, 3:30pm' : `every ${step} min, ${s0 != null ? C.fmtTime(s0) : '1 h after sunrise'} to ${s1 != null ? C.fmtTime(s1) : '1 h before sunset'}`;
    return { dates, times, label, out: $('sdOut').value, size: $('sdSize').value.split('x').map(Number), perSec: +$('sdSpeed').value, year };
  }
  function studyInfo() {
    const c = studyCfg(), n = c.dates.map(d => c.times(d.date).length), tot = n.reduce((a, b) => a + b, 0); $('sdRange').hidden = $('sdMode').value !== 'range'; $('sdVidRow').hidden = c.out === 'sheets';
    const ex = c.dates[0] ? c.times(c.dates[0].date) : []; let t = c.dates.length ? `${tot} frame${tot === 1 ? '' : 's'} over ${c.dates.length} date${c.dates.length === 1 ? '' : 's'}` : 'Tick at least one date.';
    if (ex.length) t += ` (${c.dates[0].label}: ${C.fmtTime(ex[0])} to ${C.fmtTime(ex[ex.length - 1])})`;
    if (c.out === 'video' && tot) t += `. About ${Math.round(tot / c.perSec / Math.max(1, c.dates.length))} s of video per date.`;
    if (c.out === 'sheets' && Math.max(0, ...n) > 15) t += '. More than 15 frames on a date are split across several sheets.';
    if ($('sdMode').value === 'range' && +$('sdInt').value < 15) t += ' 5-minute steps are for animation; the practice note works in 15, 30 or 60 minutes.';
    $('sdInfo').textContent = t;
  }
  function openStudy() {
    if (!S.meta) return toast('Load a context first.');
    $('sdYear').value = S.sun.date.slice(0, 4); $('sdColour').checked = S.shade.on; $('sdExist').value = S.shade.exist; $('sdTree').value = S.shade.tree; $('sdTreeOn').checked = S.shade.treeSplit; $('sdAdd').value = S.shade.add; $('sdBeyond').value = S.shade.beyond; $('sdKey').checked = S.shade.key; $('sdStamp').checked = S.stampOn; $('sdBar').checked = S.barOn;
    $('study').hidden = false; studyInfo();
  }
  const sync = (id, v) => { const e = $(id); if (!e) return; if (e.type === 'checkbox') e.checked = v; else e.value = v; };
  function applyStudyLook() {
    S.shade.on = $('sdColour').checked; S.shade.exist = $('sdExist').value; S.shade.tree = $('sdTree').value; S.shade.treeSplit = $('sdTreeOn').checked; S.shade.add = $('sdAdd').value; S.shade.beyond = $('sdBeyond').value; S.shade.key = $('sdKey').checked; S.stampOn = $('sdStamp').checked; S.barOn = $('sdBar').checked;
    sync('shadeOn', S.shade.on); sync('shadeExist', S.shade.exist); sync('shadeTree', S.shade.tree); sync('shadeTreeOn', S.shade.treeSplit); sync('shadeAdd', S.shade.add); sync('shadeBeyond', S.shade.beyond); sync('keyOn', S.shade.key); sync('stampOn', S.stampOn); sync('barOn', S.barOn); C.renderKey(); dirty();
  }
  document.querySelectorAll('#study input, #study select').forEach(e => e.addEventListener('input', () => { studyInfo(); applyStudyLook(); }));
  $('studyBtn').onclick = openStudy; $('sdCancel').onclick = () => { $('study').hidden = true; };
  $('sdGo').onclick = async () => {
    const c = studyCfg(); if (!c.dates.length) return toast('Tick at least one date.'); applyStudyLook(); $('study').hidden = true;
    const keep = { date: S.sun.date, minutes: S.sun.minutes, fv: cur()?.visible };
    try {
      if (c.out === 'sheets') { S.study = { dates: c.dates.map(d => [d.md, d.label, MONTHS[+d.md.slice(0, 2) - 1], d.date]), times: c.times, timesLabel: c.label }; await window.__app.exportDiagramSet(); return; }
      const groups = c.dates.map(d => ({ name: `${d.label} ${+d.date.slice(8)} ${MONTHS[+d.date.slice(5, 7) - 1]}`, file: `${safe(d.label)}_${d.date}`, steps: c.times(d.date).map(t => ({ label: C.fmtTime(t), file: `${String(Math.floor(t / 60)).padStart(2, '0')}${String(t % 60).padStart(2, '0')}`, apply: () => { S.sun.date = d.date; S.sun.minutes = t; C.updateSun(); } })) }));
      if (cur()) { cur().visible = false; applyFlood(); }      // the time stamp follows the sun during a shadow study
      await exportSequence(groups, c.out, c.size[0], c.size[1], c.perSec, `${safe(S.meta.name || 'site')}_shading`);
    } catch (e) { toast('Export failed: ' + e.message, 9000); }
    finally { S.study = null; S.sun.date = keep.date; S.sun.minutes = keep.minutes; $('sunDate').value = keep.date; $('sunMin').value = keep.minutes; C.updateSun(); if (cur() && keep.fv !== undefined) { cur().visible = keep.fv; applyFlood(); } await busy(''); }
  };

  // ================================================================ context changes, tabs, desktop menu
  S.onContext = () => { for (const s of S.flood.sets) buildMesh(s); applyFlood(); S.nets.forEach(drapeNet); renderNets(); S.areas.forEach(drapeArea); srcState.clear(); renderAreas(); };
  function tab(name) { const b = document.querySelector(`[data-tabbtn="${{ model: 'maps', water: 'flood', props: 'lots', shade: 'sun' }[name] || name}"]`); if (b && !b.classList.contains('on')) b.click(); }
  if (window.lazDesktop) {
    document.body.classList.add('desktop');
    window.lazDesktop.onMenu?.(async (cmd, payload) => {
      if (cmd === 'open-files') await C.handleFiles((payload || []).map(f => fileOf(f.name, f.data)));
      else if (cmd === 'fetch') C.openFetch(); else if (cmd === 'export-png') C.exportPNG(); else if (cmd === 'study') openStudy(); else if (cmd === 'toggle-side') C.toggleSide(); else if (cmd === 'plan') $('viewPlan').click();
      else if (cmd === 'flood-import') $('flFile').click(); else if (cmd === 'network-add') $('nwFile').click();
    });
  }
  renderFloodUI();
  // ---- project files: what this module owns, as plain data, and putting it back
  function snapshot() { const F = S.flood; return { flood: { sets: F.sets, active: F.sets.indexOf(F.active), frame: F.frame, mode: F.mode, max: F.max }, nets: S.nets, areas: S.areas, stampOn: S.stampOn, barOn: S.barOn }; }
  function clearAll() { const F = S.flood; if (F.playing) { clearInterval(F.playing); F.playing = null; } F.sets.slice().forEach(removeSet); S.nets.forEach(n => n.obj?.removeFromParent()); S.nets.length = 0; S.areas.forEach(a => a.obj?.removeFromParent()); S.areas.length = 0; srcState.clear(); renderNets(); renderAreas(); }
  async function restore(P) {
    const F = S.flood; for (const set of P.flood?.sets || []) { F.sets.push(set); buildMesh(set); }
    if (P.flood) { F.active = F.sets[P.flood.active] || F.sets[F.sets.length - 1] || null; F.frame = P.flood.frame || 0; F.mode = P.flood.mode || 'depth'; F.max = !!P.flood.max; }
    for (const N of P.nets || []) { S.nets.push(N); drapeNet(N); } for (const A of P.areas || []) { S.areas.push(A); drapeArea(A); }
    renderNets(); renderAreas(); applyFlood(); C.renderKey(); dirty();
  }
  return { snapshot, clearAll, restore, fetchLayer, fetchSavedNetworks, takeFiles, afterFiles, importFlood, addNetwork, addArea, applyFlood, exportSequence, composeFrame, openStudy, studyCfg, parseLineJson, stampInfo, tab };
}
