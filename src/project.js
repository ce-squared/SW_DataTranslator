// Project files (.lazproj): one file holding the built model and everything added to it, so a project opens the same on
// any computer and in any later version without downloading or reprocessing. It is a zip archive: project.json describes
// the project, and the large number arrays sit beside it as raw binary files. API keys are never written to it.
import { unzip } from './unzip.js';
export const PROJECT_FORMAT = 1;
const TYPES = { Float32Array, Float64Array, Uint8Array, Uint16Array, Uint32Array, Int32Array, Int16Array, Int8Array };
const SKIP = new Set(['obj', 'mesh', 'base', 'object', 'inner', 'raw', 'caster', 'playing']);   // live scene objects; rebuilt on opening

// Turn a state object into JSON-safe data, moving large number arrays out to binary files.
function packer() {
  const files = [];
  const pack = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : { __num: String(v) };
    if (v == null || typeof v !== 'object') return typeof v === 'function' ? undefined : v;
    if (ArrayBuffer.isView(v)) { const t = v.constructor.name; if (!TYPES[t]) return undefined;
      if (v.length < 2048) return { __arr: t, v: Array.from(v, x => Number.isFinite(x) ? x : String(x)) };
      const name = `bin/${files.length}.${t.replace('Array', '').toLowerCase()}`; files.push({ name, data: new Uint8Array(v.buffer, v.byteOffset, v.byteLength) }); return { __bin: name, t, n: v.length }; }
    if (Array.isArray(v)) return v.map(x => { const p = pack(x); return p === undefined ? null : p; });
    const proto = Object.getPrototypeOf(v); if (proto !== Object.prototype && proto !== null) return undefined;      // scene objects and the like
    const o = {}; for (const k of Object.keys(v)) { if (SKIP.has(k)) continue; const p = pack(v[k]); if (p !== undefined) o[k] = p; } return o;
  };
  return { pack, files };
}
function unpacker(files) {
  const unpack = (v) => {
    if (v == null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(unpack);
    if (v.__num) return Number(v.__num);
    if (v.__arr) { if (!TYPES[v.__arr]) throw new Error('unknown array type'); return TYPES[v.__arr].from(v.v, Number); }
    if (v.__bin) { const T = TYPES[v.t], d = files[v.__bin]; if (!T || !d) throw new Error('the project file is missing ' + v.__bin); return new T(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength), 0, v.n); }
    const o = {}; for (const k of Object.keys(v)) o[k] = unpack(v[k]); return o;
  };
  return unpack;
}
// Zip with deflate (CompressionStream is built into Chromium). [{ name, data: Uint8Array }] -> Blob
async function zipDeflate(files, progress) {
  const T = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (u) => { let c = ~0; for (let i = 0; i < u.length; i++) c = T[(c ^ u[i]) & 255] ^ (c >>> 8); return ~c >>> 0; };
  const parts = [], cd = [], enc = new TextEncoder(), can = typeof CompressionStream !== 'undefined'; let off = 0, k = 0;
  for (const f of files) {
    if (progress) await progress(++k, files.length);
    const nm = enc.encode(f.name), c = crc(f.data); let body = f.data, method = 0;
    if (can && f.data.length > 64) { const z = new Uint8Array(await new Response(new Blob([f.data]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer()); if (z.length < f.data.length) { body = z; method = 8; } }
    const h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(8, method, true); h.setUint32(14, c, true); h.setUint32(18, body.length, true); h.setUint32(22, f.data.length, true); h.setUint16(26, nm.length, true);
    parts.push(new Uint8Array(h.buffer), nm, body);
    const d = new DataView(new ArrayBuffer(46)); d.setUint32(0, 0x02014b50, true); d.setUint16(4, 20, true); d.setUint16(6, 20, true); d.setUint16(10, method, true); d.setUint32(16, c, true); d.setUint32(20, body.length, true); d.setUint32(24, f.data.length, true); d.setUint16(28, nm.length, true); d.setUint32(42, off, true);
    cd.push(new Uint8Array(d.buffer), nm); off += 30 + nm.length + body.length;
    if (off > 0xfff00000) throw new Error('the project is too large for one file (over 4 GB)');
  }
  const cdSize = cd.reduce((a, u) => a + u.length, 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, cdSize, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...cd, new Uint8Array(e.buffer)], { type: 'application/octet-stream' });
}

// Form controls whose saved value is put back. LIVE ones also fire their handlers so the view follows; the rest are values only
// (roof and vegetation rules would otherwise trigger a rebuild and replace the saved model).
const NO_SAVE = /^(file|fLoc|fName|flName|flFile|flShow|flFrame|flMax|nwFile|nwUrl|nwName|mlSearch|p[A-Z].*|sd.*)$/;
const LIVE = ['sunOn', 'treeShade', 'sunDate', 'sunMin', 'crisp', 'shadeOn', 'shadeExist', 'shadeTree', 'shadeTreeOn', 'shadeAdd', 'shadeBeyond', 'keyOn', 'stampOn', 'barOn', 'lens', 'treeSize', 'treeOp', 'treeMode'];

export function installProject(C) {
  const { S, THREE, $, toast, busy, camera, controls, dirty } = C;
  const geoms = (obj) => { const out = []; obj.updateMatrixWorld(true); const inv = new THREE.Matrix4().copy(obj.matrixWorld).invert();
    obj.traverse(o => { const g = o.geometry; if (!g || !g.attributes.position) return; const src = g.userData.src, rel = new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld), ident = rel.equals(new THREE.Matrix4());
      let pos = src ? src.pos : g.attributes.position.array; if (!ident) { pos = new Float32Array(pos); const v = new THREE.Vector3(); for (let i = 0; i < pos.length; i += 3) { v.set(pos[i], pos[i + 1], pos[i + 2]).applyMatrix4(rel); pos[i] = v.x; pos[i + 1] = v.y; pos[i + 2] = v.z; } }
      out.push({ type: o.isPoints ? 'points' : o.isLine ? 'lines' : 'mesh', pos, idx: g.userData.fullIdx || (g.index ? g.index.array : null), shade: src ? src.shade : (g.attributes.shade ? g.attributes.shade.array : null), bid: g.userData.triB || null }); });
    return out; };
  const build = (id, gs) => { const mk = (q) => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(q.pos, 3)); if (q.idx) g.setIndex(new THREE.BufferAttribute(q.idx, 1)); if (q.shade) g.setAttribute('shade', new THREE.BufferAttribute(q.shade, 1)); if (q.bid && q.idx) { g.userData.triB = q.bid; g.userData.fullIdx = q.idx.slice(); } return q.type === 'points' ? new THREE.Points(g) : q.type === 'lines' ? new THREE.LineSegments(g) : new THREE.Mesh(g); };
    if (gs.length === 1) { const o = mk(gs[0]); o.name = id; return o; } const grp = new THREE.Group(); grp.name = id; gs.forEach(q => grp.add(mk(q))); return grp; };

  async function saveProject() {
    if (!S.meta) return toast('Nothing to save yet. Load or fetch a context first.', 5000);
    const withSrc = $('prjSrc').checked && !!S.pts;
    try {
      await busy('Collecting the project…'); const { pack, files } = packer(), ui = {};
      document.querySelectorAll('aside input[id], aside select[id]').forEach(e => { if (NO_SAVE.test(e.id) || /file|password|search/.test(e.type)) return; ui[e.id] = e.type === 'checkbox' || e.type === 'radio' ? e.checked : e.value; });
      const ctx = S.layers.filter(l => l.kind === 'context').map(L => ({ id: L.id, name: L.name, color: L.color, visible: L.visible, note: L.note, geo: geoms(L.object) }));
      const pl = S.layers.find(l => l.kind === 'points'), pts = pl ? { visible: pl.visible, pos: pl.object.geometry.attributes.position.array, cls: pl.object.userData.cls || null } : null;
      const props = S.layers.filter(l => l.kind === 'proposal' && !l.lot).map(L => ({ name: L.name, color: L.color, visible: L.visible, up: L.up, unit: L.unit, p: L.object.position.toArray(), q: L.object.quaternion.toArray(), s: L.object.scale.toArray(), geo: geoms(L.raw).filter(g => g.type === 'mesh') }));
      const env = S.layers.find(l => l.kind === 'envelope'), titles = S.shp.titles || [];
      const state = { format: PROJECT_FORMAT, app: 'SW Data Translator', version: window.lazDesktop?.version ? await window.lazDesktop.version() : 'browser', saved: new Date().toISOString(), hasSource: withSrc,
        meta: S.meta, lidarRef: S.lidarRef || null, ptsName: S.ptsName || null, roof: S.roof, veg: S.veg, roofMethod: S.roofMethod || null, detail: S.detail, hole: S.hole, terrain: S.terrain, shp: S.shp,
        sun: S.sun, shade: S.shade, tree: S.tree, treeShade: S.treeShade, site: S.site.map(p => titles.indexOf(p)).filter(i => i >= 0), envelope: env ? { visible: env.visible } : null,
        context: ctx, points: pts && pts.cls ? pts : null, proposals: props, views: S.views.map(v => ({ name: v.name, pos: v.pos.toArray(), tgt: v.tgt.toArray(), fov: v.fov, eye: !!v.eye })),
        camera: { pos: camera.position.toArray(), tgt: controls.target.toArray(), fov: camera.fov }, ui, extras: C.X.snapshot(), lots: C.LOTS.snapshot(), removedB: S.removedB || [], source: withSrc ? S.pts : null };
      const json = pack(state); files.unshift({ name: 'project.json', data: new TextEncoder().encode(JSON.stringify(json)) });
      const blob = await zipDeflate(files, (k, n) => (k % 8 === 1 ? busy(`Compressing the project… ${Math.round(100 * k / n)}%`) : null));
      const name = ($('expTitle').value.trim() || S.meta.name || 'project').replace(/[^\w\- ]+/g, '_').trim() + '.lazproj';
      await busy(''); await C.saveFile(name, blob, 'Project saved.');
      toast(`Project saved: ${name}, ${(blob.size / 1048576).toFixed(1)} MB${withSrc ? ', with the source LiDAR points' : S.lidarRef ? '. LiDAR points not stored: the file records where they came from, so they can be fetched again' : S.pts ? '. Source LiDAR not included: the model is fixed as built' : ''}.`, 9000);
    } catch (e) { console.error(e); toast('Could not save the project: ' + (e.message || e), 9000); } finally { await busy(''); }
  }

  async function openProject(file) {
    try {
      await busy('Opening the project…'); const files = await unzip(await file.arrayBuffer()); if (!files['project.json']) throw new Error('this is not a project file file');
      const raw = JSON.parse(new TextDecoder().decode(files['project.json'])); if (!(raw.format >= 1)) throw new Error('unrecognised project file');
      if (raw.format > PROJECT_FORMAT) throw new Error(`it was saved by a newer version of SW Data Translator (${raw.version}). Update the app to open it`);
      const P = unpacker(files)(raw);
      // clear what is open
      C.X.clearAll(); C.LOTS.clear(); C.selectBuilding(null); S.removedB = []; C.clearTrash?.(); S.layers.slice().forEach(C.removeLayer); S.site = []; S.views = [];
      // state the model is built on
      Object.assign(S.sun, P.sun || {}); Object.assign(S.shade, P.shade || {}); Object.assign(S.tree, P.tree || {}); S.treeShade = P.treeShade !== false;
      S.roof = P.roof || S.roof; S.veg = P.veg || S.veg; S.roofMethod = P.roofMethod || undefined; S.detail = P.detail || S.detail; S.hole = P.hole || null; S.terrain = P.terrain || null; S.acc = null;
      S.shp = { outlines: null, titles: null, osm: null, ...(P.shp || {}) }; S.pts = P.source || null; S.lidarRef = P.lidarRef || null; S.ptsName = P.ptsName || (P.meta.name + '.laz');
      await busy('Rebuilding the scene…');
      C.installContext(P.context.map(c => build(c.id, c.geo)), P.meta, P.meta.name); $('roofBox').hidden = !S.pts; C.showRelink();
      if (P.points) { C.installPoints(P.points.pos, P.points.cls); }
      for (const pr of P.proposals || []) { if (!pr.geo.length) continue; const grp = new THREE.Group(); pr.geo.forEach(q => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(q.pos, 3)); if (q.idx) g.setIndex(new THREE.BufferAttribute(q.idx, 1)); grp.add(new THREE.Mesh(g)); });
        C.addProposal(grp, pr.name, pr.up, pr.unit); const L = S.layers[S.layers.length - 1]; L.object.position.fromArray(pr.p); L.object.quaternion.fromArray(pr.q); L.object.scale.fromArray(pr.s); L.color = pr.color; L.visible = pr.visible; L.object.traverse(o => { if (o.isMesh) o.material.color.set(pr.color); }); }
      C.select(null);
      // form values, then site and envelope (the envelope is rebuilt from the saved inputs)
      for (const [id, v] of Object.entries(P.ui || {})) { const e = $(id); if (!e || /file|password/.test(e.type)) continue; if (e.type === 'checkbox' || e.type === 'radio') e.checked = !!v; else e.value = v; }
      S.site = (P.site || []).map(i => (S.shp.titles || [])[i]).filter(Boolean); C.drawSite(); C.renderInputs();
      if (P.envelope && S.site.length) { await C.buildEnvelope(); const L = S.layers.find(l => l.kind === 'envelope'); if (L) L.visible = P.envelope.visible; }
      for (const [id, v] of Object.entries(P.ui || {})) { const e = $(id); if (e && (e.type === 'checkbox' || e.type === 'radio')) e.checked = !!v; }      // the envelope build may have ticked boxes
      for (const id of LIVE) { const e = $(id); if (!e || !(id in (P.ui || {}))) continue; e.dispatchEvent(new Event('input')); e.dispatchEvent(new Event('change')); }
      // layer colours and visibility as saved
      for (const c of P.context) { const L = S.layers.find(l => l.kind === 'context' && l.id === c.id); if (!L) continue; L.visible = c.visible; if (c.color && L.color) { L.color = c.color; L.object.traverse(o => { if (o.isMesh || o.isPoints || o.isLine) o.material.color.set(c.color); }); } }
      { const pl = S.layers.find(l => l.kind === 'points'); if (pl && P.points) pl.visible = !!P.points.visible; }
      S.layers.forEach(C.applyVis);
      await C.X.restore(P.extras || {}); C.LOTS.restore(P.lots); S.blab = null; S.removedB = P.removedB || []; C.applyRemoved();
      S.views = (P.views || []).map(v => ({ name: v.name, pos: new THREE.Vector3().fromArray(v.pos), tgt: new THREE.Vector3().fromArray(v.tgt), fov: v.fov, eye: v.eye })); C.renderViews();
      if (P.camera) { camera.position.fromArray(P.camera.pos); controls.target.fromArray(P.camera.tgt); camera.fov = P.camera.fov; camera.updateProjectionMatrix(); controls.update(); }
      C.renderLayers(); C.updateSun(); dirty();
      const when = new Date(P.saved); toast(`Opened ${file.name}: saved ${when.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' })} with version ${P.version}. ${S.pts ? 'Source LiDAR included, so model rules can be changed.' : S.lidarRef ? 'The model is as built when saved. To change model rules, use "Fetch the LiDAR again" in the Model tool.' : 'The model is as built when saved; model rules cannot be changed in this project.'}`, 10000);
    } catch (e) { console.error(e); toast('Could not open the project: ' + (e.message || e), 10000); } finally { await busy(''); }
  }
  $('prjSave').onclick = saveProject; $('prjOpen').onclick = () => $('prjFile').click();
  $('prjFile').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (f) await openProject(f); };
  window.lazDesktop?.onMenu?.((cmd) => { if (cmd === 'save-project') saveProject(); });
  return { saveProject, openProject };
}
