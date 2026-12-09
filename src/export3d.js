// 3D model export for CAD and SketchUp: COLLADA (.dae), binary STL, OBJ.
// One object per layer, local metres, Z up, X east, Y north (NZTM origin given in the README).
// Uses the model as it stands: deleted buildings are gone from the index, hidden layers are skipped.
import * as THREE from 'three';

// layers: [{ name, color, objects: [Object3D] }]  ->  [{ name, color, pos: Float32Array (Z up), idx: Uint32Array }]
export function collect(layers, world) {
  world.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(world.matrixWorld).invert(), M = new THREE.Matrix4(), v = new THREE.Vector3(), out = [];
  for (const L of layers) {
    const pos = [], idx = [];
    for (const obj of L.objects) obj.traverse(o => {
      if (!o.isMesh || !o.visible) return; let p = o.parent; while (p && p !== world) { if (!p.visible) return; p = p.parent; }
      const g = o.geometry, P = g.attributes.position; if (!P) return; M.multiplyMatrices(inv, o.matrixWorld);
      const base = pos.length / 3; for (let i = 0; i < P.count; i++) { v.fromBufferAttribute(P, i).applyMatrix4(M); pos.push(v.x, -v.z, v.y); }
      const flip = M.determinant() < 0; // a mirrored transform turns faces inside out
      if (g.index) { const I = g.index.array, n = g.index.count; for (let t = 0; t < n; t += 3) flip ? idx.push(base + I[t], base + I[t + 2], base + I[t + 1]) : idx.push(base + I[t], base + I[t + 1], base + I[t + 2]); }
      else for (let t = 0; t + 2 < P.count; t += 3) flip ? idx.push(base + t, base + t + 2, base + t + 1) : idx.push(base + t, base + t + 1, base + t + 2);
    });
    if (idx.length) out.push({ name: L.name, color: L.color || '#dddddd', pos: Float32Array.from(pos), idx: Uint32Array.from(idx) });
  }
  return out;
}

const safe = (s) => String(s).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'layer';
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const rgb = (hex) => { const c = new THREE.Color(hex); return `${c.r.toFixed(4)} ${c.g.toFixed(4)} ${c.b.toFixed(4)} 1`; };
const f3 = (a) => { const s = new Array(a.length); for (let i = 0; i < a.length; i++) s[i] = (Math.round(a[i] * 1000) / 1000).toString(); return s.join(' '); };

// COLLADA 1.4.1, metres, Z up: SketchUp imports each layer as its own group with its own material
export function toDAE(meshes, title) {
  const ids = new Map(); const id = (n) => { let b = safe(n), k = b, i = 2; while ([...ids.values()].includes(k)) k = b + '_' + i++; ids.set(n, k); return k; };
  const items = meshes.map(m => ({ ...m, id: id(m.name) })), now = new Date().toISOString();
  const effects = items.map(m => `<effect id="${m.id}-fx"><profile_COMMON><technique sid="common"><lambert><diffuse><color>${rgb(m.color)}</color></diffuse></lambert></technique><extra><technique profile="GOOGLEEARTH"><double_sided>1</double_sided></technique></extra></profile_COMMON></effect>`).join('\n');
  const mats = items.map(m => `<material id="${m.id}-mat" name="${xml(m.name)}"><instance_effect url="#${m.id}-fx"/></material>`).join('\n');
  const geoms = items.map(m => `<geometry id="${m.id}-geo" name="${xml(m.name)}"><mesh>
<source id="${m.id}-pos"><float_array id="${m.id}-pos-arr" count="${m.pos.length}">${f3(m.pos)}</float_array><technique_common><accessor source="#${m.id}-pos-arr" count="${m.pos.length / 3}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
<vertices id="${m.id}-vtx"><input semantic="POSITION" source="#${m.id}-pos"/></vertices>
<triangles material="${m.id}-sym" count="${m.idx.length / 3}"><input semantic="VERTEX" source="#${m.id}-vtx" offset="0"/><p>${m.idx.join(' ')}</p></triangles>
</mesh></geometry>`).join('\n');
  const nodes = items.map(m => `<node id="${m.id}" name="${xml(m.name)}"><instance_geometry url="#${m.id}-geo"><bind_material><technique_common><instance_material symbol="${m.id}-sym" target="#${m.id}-mat"/></technique_common></bind_material></instance_geometry></node>`).join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
<asset><contributor><authoring_tool>SW Data Translator</authoring_tool><comments>${xml(title)}</comments></contributor><created>${now}</created><modified>${now}</modified><unit name="meter" meter="1"/><up_axis>Z_UP</up_axis></asset>
<library_effects>
${effects}
</library_effects>
<library_materials>
${mats}
</library_materials>
<library_geometries>
${geoms}
</library_geometries>
<library_visual_scenes><visual_scene id="scene" name="${xml(title)}">
${nodes}
</visual_scene></library_visual_scenes>
<scene><instance_visual_scene url="#scene"/></scene>
</COLLADA>
`;
}

// binary STL, one per layer (STL has no units or groups: these are metres)
export function toSTL(m) {
  const n = m.idx.length / 3, buf = new ArrayBuffer(84 + n * 50), d = new DataView(buf), P = m.pos, I = m.idx;
  const head = new TextEncoder().encode(`${m.name}, metres, Z up`.slice(0, 79)); new Uint8Array(buf, 0, 80).set(head); d.setUint32(80, n, true);
  for (let t = 0; t < n; t++) { const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3, o = 84 + t * 50;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    d.setFloat32(o, nx, true); d.setFloat32(o + 4, ny, true); d.setFloat32(o + 8, nz, true);
    for (let k = 0; k < 3; k++) { const q = [a, b, c][k]; d.setFloat32(o + 12 + k * 12, P[q], true); d.setFloat32(o + 16 + k * 12, P[q + 1], true); d.setFloat32(o + 20 + k * 12, P[q + 2], true); } }
  return new Uint8Array(buf);
}

export function toOBJ(meshes, title) {
  const out = [`# ${title}`, '# local metres, Z up, X east, Y north']; let base = 1;
  for (const m of meshes) { const P = m.pos, I = m.idx; out.push(`o ${safe(m.name)}`, `g ${safe(m.name)}`);
    for (let k = 0; k < P.length; k += 3) out.push(`v ${P[k].toFixed(3)} ${P[k + 1].toFixed(3)} ${P[k + 2].toFixed(3)}`);
    for (let t = 0; t < I.length; t += 3) out.push(`f ${I[t] + base} ${I[t + 1] + base} ${I[t + 2] + base}`); base += P.length / 3; }
  return out.join('\n') + '\n';
}
