// Elevation grid export: rasterises the model's meshes (as they stand: deleted buildings stay deleted,
// hidden proposals are left out) onto a regular NZTM grid, then writes GeoTIFF, ESRI ASCII grid or XYZ.
// Heights are the highest surface in each cell, sampled at the cell centre.
import * as THREE from 'three';

export const NODATA = -9999;
// ESRI WKT for NZGD2000 / New Zealand Transverse Mercator 2000 (EPSG:2193)
export const NZTM_PRJ = 'PROJCS["NZGD_2000_New_Zealand_Transverse_Mercator",GEOGCS["GCS_NZGD_2000",DATUM["D_NZGD_2000",SPHEROID["GRS_1980",6378137.0,298.257222101]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",1600000.0],PARAMETER["False_Northing",10000000.0],PARAMETER["Central_Meridian",173.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]';

// meshes: [{ object (THREE.Object3D) }], world: the model group, origin: NZTM [E, N] of local 0,0
// bounds: local plan box {x0, x1, y0, y1} (y = north) or null to use the meshes' extent
export function rasterise({ objects, world, origin, cell, bounds }) {
  world.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(world.matrixWorld).invert(), M = new THREE.Matrix4(), v = new THREE.Vector3();
  const tris = []; // per mesh: Float64Array of plan x, plan y (north), height per vertex, plus index
  let bx0 = 1e18, bx1 = -1e18, by0 = 1e18, by1 = -1e18;
  for (const obj of objects) obj.traverse(o => {
    if (!o.isMesh || !o.visible) return; let p = o.parent; while (p && p !== world) { if (!p.visible) return; p = p.parent; }
    const g = o.geometry, P = g.attributes.position; if (!P) return; M.multiplyMatrices(inv, o.matrixWorld);
    const V = new Float64Array(P.count * 3);
    for (let i = 0; i < P.count; i++) { v.fromBufferAttribute(P, i).applyMatrix4(M); V[i * 3] = v.x; V[i * 3 + 1] = -v.z; V[i * 3 + 2] = v.y;
      if (v.x < bx0) bx0 = v.x; if (v.x > bx1) bx1 = v.x; if (-v.z < by0) by0 = -v.z; if (-v.z > by1) by1 = -v.z; }
    tris.push({ V, I: g.index ? g.index.array : null, n: g.index ? g.index.count : P.count });
  });
  if (!tris.length) throw new Error('nothing to export for that surface');
  const b = bounds || { x0: bx0, x1: bx1, y0: by0, y1: by1 };
  // snap the grid to whole cells in NZTM so exports at the same cell size line up with each other
  const E0 = Math.floor((origin[0] + b.x0) / cell) * cell, E1 = Math.ceil((origin[0] + b.x1) / cell) * cell;
  const N0 = Math.floor((origin[1] + b.y0) / cell) * cell, N1 = Math.ceil((origin[1] + b.y1) / cell) * cell;
  const W = Math.round((E1 - E0) / cell), H = Math.round((N1 - N0) / cell);
  if (W * H > 40e6) throw new Error(`that grid would be ${W} × ${H} cells; use a larger cell size`);
  const Z = new Float32Array(W * H).fill(NODATA);
  const lx0 = E0 - origin[0], ly1 = N1 - origin[1]; // local x of the west edge, local y of the north edge
  for (const { V, I, n } of tris) for (let t = 0; t < n; t += 3) {
    const a = I ? I[t] : t, bb = I ? I[t + 1] : t + 1, c = I ? I[t + 2] : t + 2;
    const ax = V[a * 3], ay = V[a * 3 + 1], az = V[a * 3 + 2], bx = V[bb * 3], by = V[bb * 3 + 1], bz = V[bb * 3 + 2], cx = V[c * 3], cy = V[c * 3 + 1], cz = V[c * 3 + 2];
    const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy); if (Math.abs(den) < 1e-9) continue; // vertical (walls) or degenerate
    const j0 = Math.max(0, Math.floor((Math.min(ax, bx, cx) - lx0) / cell - 0.5)), j1 = Math.min(W - 1, Math.ceil((Math.max(ax, bx, cx) - lx0) / cell - 0.5));
    const i0 = Math.max(0, Math.floor((ly1 - Math.max(ay, by, cy)) / cell - 0.5)), i1 = Math.min(H - 1, Math.ceil((ly1 - Math.min(ay, by, cy)) / cell - 0.5));
    for (let i = i0; i <= i1; i++) { const y = ly1 - (i + 0.5) * cell;
      for (let j = j0; j <= j1; j++) { const x = lx0 + (j + 0.5) * cell;
        const w1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / den, w2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / den, w3 = 1 - w1 - w2;
        if (w1 < -1e-6 || w2 < -1e-6 || w3 < -1e-6) continue;
        const z = w1 * az + w2 * bz + w3 * cz, k = i * W + j; if (z > Z[k]) Z[k] = z; } }
  }
  let filled = 0; for (let k = 0; k < Z.length; k++) if (Z[k] !== NODATA) filled++;
  return { Z, W, H, cell, E0, N1, filled };
}

// GeoTIFF: one band, float32, uncompressed, NZTM2000 (EPSG:2193) with NZVD2016 heights (EPSG:7839), GDAL nodata tag
export function toGeoTIFF({ Z, W, H, cell, E0, N1 }) {
  const geoKeys = [1, 1, 0, 4, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 2193, 4096, 0, 1, 7839];
  const nod = new TextEncoder().encode(String(NODATA) + '\0');
  // tag, type (3 SHORT, 4 LONG, 12 DOUBLE, 2 ASCII), values
  const tags = [[256, 4, [W]], [257, 4, [H]], [258, 3, [32]], [259, 3, [1]], [262, 3, [1]], [273, 4, [0]], [277, 3, [1]], [278, 4, [H]], [279, 4, [W * H * 4]], [284, 3, [1]], [339, 3, [3]],
    [33550, 12, [cell, cell, 0]], [33922, 12, [0, 0, 0, E0, N1, 0]], [34735, 3, geoKeys], [42113, 2, nod]];
  const size = { 2: 1, 3: 2, 4: 4, 12: 8 };
  const ifdOff = 8, ifdLen = 2 + tags.length * 12 + 4; let extra = ifdOff + ifdLen; const extraAt = [];
  for (const [, ty, vals] of tags) { const len = vals.length * size[ty]; if (len > 4) { extraAt.push(extra); extra += len + (len & 1); } else extraAt.push(-1); }
  const dataOff = extra + ((8 - (extra % 8)) % 8); tags[5][2] = [dataOff];
  const buf = new ArrayBuffer(dataOff + W * H * 4), d = new DataView(buf);
  d.setUint16(0, 0x4949); d.setUint16(2, 42, true); d.setUint32(4, ifdOff, true); d.setUint16(ifdOff, tags.length, true);
  tags.forEach(([tag, ty, vals], n) => { const p = ifdOff + 2 + n * 12; d.setUint16(p, tag, true); d.setUint16(p + 2, ty, true); d.setUint32(p + 4, vals.length, true);
    const put = (o, val) => { if (ty === 3) d.setUint16(o, val, true); else if (ty === 4) d.setUint32(o, val, true); else if (ty === 12) d.setFloat64(o, val, true); else d.setUint8(o, val); };
    const at = extraAt[n] >= 0 ? extraAt[n] : p + 8; if (extraAt[n] >= 0) d.setUint32(p + 8, at, true); vals.forEach((val, k) => put(at + k * size[ty], val)); });
  new Float32Array(buf, dataOff, W * H).set(Z);
  return new Uint8Array(buf);
}

export function toASC({ Z, W, H, cell, E0, N1 }) {
  const rows = [`ncols ${W}`, `nrows ${H}`, `xllcorner ${E0}`, `yllcorner ${N1 - H * cell}`, `cellsize ${cell}`, `NODATA_value ${NODATA}`];
  for (let i = 0; i < H; i++) { const r = new Array(W); for (let j = 0; j < W; j++) { const z = Z[i * W + j]; r[j] = z === NODATA ? NODATA : z.toFixed(3); } rows.push(r.join(' ')); }
  return rows.join('\n') + '\n';
}

export function toXYZ({ Z, W, H, cell, E0, N1 }) {
  const out = []; for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const z = Z[i * W + j]; if (z === NODATA) continue; out.push(`${(E0 + (j + 0.5) * cell).toFixed(3)} ${(N1 - (i + 0.5) * cell).toFixed(3)} ${z.toFixed(3)}`); }
  return out.join('\n') + '\n';
}
