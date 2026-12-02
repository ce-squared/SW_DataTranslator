// LAS / LAZ reader. Returns local-metre coordinates (x east, y north from a floored NZTM origin), z, class, plus header facts.
// createLaz: async () => laz-perf module (injected so node tests and the browser bundle can supply their own).

import { accAdd } from './terrain.js';

export function parseHeader(buf) {
  const dv = new DataView(buf);
  const sig = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (sig !== 'LASF') throw new Error('Not a LAS/LAZ file');
  const minor = dv.getUint8(25), headerSize = dv.getUint16(94, true);
  const h = {
    version: `1.${minor}`, globalEncoding: dv.getUint16(6, true), headerSize,
    offsetToPoints: dv.getUint32(96, true), nVLR: dv.getUint32(100, true),
    rawFormat: dv.getUint8(104), recLen: dv.getUint16(105, true), count: dv.getUint32(107, true),
    scale: [dv.getFloat64(131, true), dv.getFloat64(139, true), dv.getFloat64(147, true)],
    offset: [dv.getFloat64(155, true), dv.getFloat64(163, true), dv.getFloat64(171, true)],
    max: [dv.getFloat64(179, true), dv.getFloat64(195, true), dv.getFloat64(211, true)],
    min: [dv.getFloat64(187, true), dv.getFloat64(203, true), dv.getFloat64(219, true)],
  };
  if (minor >= 4 && headerSize >= 375) { const c = Number(dv.getBigUint64(247, true)); if (c > 0) h.count = c; }
  h.format = h.rawFormat & 0x3f; h.compressed = (h.rawFormat & 0xc0) !== 0;
  h.wkt = '';
  let p = headerSize;
  for (let i = 0; i < h.nVLR && p + 54 <= buf.byteLength; i++) {
    const recId = dv.getUint16(p + 18, true), len = dv.getUint16(p + 20, true);
    if (recId === 2112) h.wkt = new TextDecoder().decode(new Uint8Array(buf, p + 54, len)).replace(/\0+$/, '');
    if (recId === 22204) h.compressed = true;                 // laszip VLR
    p += 54 + len;
  }
  return h;
}

// opts.origin: use this local origin (to merge several tiles); opts.bbox: [minE, minN, maxE, maxN] keep only points inside;
// opts.acc: terrain accumulator fed with every point in bbox; opts.detail: [minE, minN, maxE, maxN] only these points are stored
export async function readPoints(buf, createLaz, progress = () => {}, opts = {}) {
  const h = parseHeader(buf), n = h.count, f = h.format;
  if (f > 10) throw new Error('Unsupported LAS point format ' + f);
  const ox = opts.origin ? opts.origin[0] : Math.floor(h.min[0]), oy = opts.origin ? opts.origin[1] : Math.floor(h.min[1]);
  const acc = opts.acc || null, dt = opts.detail ? [opts.detail[0] - ox, opts.detail[1] - oy, opts.detail[2] - ox, opts.detail[3] - oy] : null;
  const bb = opts.bbox ? [opts.bbox[0] - ox, opts.bbox[1] - oy, opts.bbox[2] - ox, opts.bbox[3] - oy] : null; let w = 0;
  const x = new Float32Array(n), y = new Float32Array(n), z = new Float32Array(n), cls = new Uint8Array(n), nret = new Uint8Array(n);
  const clsOff = f >= 6 ? 16 : 15, clsMask = f >= 6 ? 0xff : 0x1f;
  const gpsOff = f >= 6 ? 22 : ([1, 3, 4, 5].includes(f) ? 20 : -1);
  let gmin = Infinity, gmax = -Infinity;
  const sx = h.scale[0], sy = h.scale[1], sz = h.scale[2], fx = h.offset[0] - ox, fy = h.offset[1] - oy, fz = h.offset[2];
  const take = (dv, o) => {
    const xx = dv.getInt32(o, true) * sx + fx, yy = dv.getInt32(o + 4, true) * sy + fy;
    if (bb && (xx < bb[0] || yy < bb[1] || xx > bb[2] || yy > bb[3])) return;
    const zz = dv.getInt32(o + 8, true) * sz + fz, cc = dv.getUint8(o + clsOff) & clsMask;
    if (acc) accAdd(acc, xx, yy, zz, cc);                     // every point feeds the terrain grid
    if (dt && (xx < dt[0] || yy < dt[1] || xx > dt[2] || yy > dt[3])) return;   // only the detail zone keeps its points
    const i = w++; x[i] = xx; y[i] = yy; z[i] = zz;
    cls[i] = cc; { const b = dv.getUint8(o + 14); nret[i] = f >= 6 ? b >> 4 : (b >> 3) & 7; }
    if (gpsOff > 0) { const g = dv.getFloat64(o + gpsOff, true); if (g !== 0) { if (g < gmin) gmin = g; if (g > gmax) gmax = g; } }
  };
  if (!h.compressed) {
    const dv = new DataView(buf);
    for (let i = 0, o = h.offsetToPoints; i < n; i++, o += h.recLen) take(dv, o);
  } else {
    const lp = await createLaz();
    const fp = lp._malloc(buf.byteLength); lp.HEAPU8.set(new Uint8Array(buf), fp);
    const lz = new lp.LASZip(); lz.open(fp, buf.byteLength);
    const len = lz.getPointLength(), dp = lp._malloc(len);
    for (let i = 0; i < n; i++) {
      lz.getPoint(dp);
      take(new DataView(lp.HEAPU8.buffer, dp, len), 0);     // re-wrap: heap may grow
      if ((i & 0x3ffff) === 0) await progress(`Decompressing points… ${Math.round(100 * i / n)}%`);
    }
    lp._free(dp); lp._free(fp); lz.delete();
  }
  // capture dates from GPS time (adjusted standard GPS time when global-encoding bit 0 is set)
  let captured = null;
  if (gmin < Infinity && (h.globalEncoding & 1)) {
    const ep = Date.UTC(1980, 0, 6), fmt = (s) => new Date(ep + (s + 1e9) * 1000).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Pacific/Auckland' });
    const a = fmt(gmin), b = fmt(gmax); captured = a === b ? a : `${a} – ${b}`;
  }
  const m = w;
  return { x: x.subarray(0, m), y: y.subarray(0, m), z: z.subarray(0, m), cls: cls.subarray(0, m), nret: nret.subarray(0, m), n: m, gmin, gmax, origin: [ox, oy, 0], header: h, captured, isNZTM: /New Zealand Transverse Mercator|NZTM|2193/i.test(h.wkt) };
}

// NZTM2000 -> lat/lon (GRS80, Krüger series). Also returns grid convergence in degrees.
export function nztmToLatLon(E, N) {
  const a = 6378137, f = 1 / 298.257222101, k0 = 0.9996, lon0 = 173 * Math.PI / 180, FE = 1600000, FN = 10000000;
  const n = f / (2 - f), A = a / (1 + n) * (1 + n * n / 4 + n ** 4 / 64);
  const xi = (N - FN) / (k0 * A), eta = (E - FE) / (k0 * A);
  const b = [n / 2 - 2 * n * n / 3 + 37 * n ** 3 / 96, n * n / 48 + n ** 3 / 15, 17 * n ** 3 / 480];
  let xp = xi, ep = eta;
  b.forEach((bj, j) => { const k = 2 * (j + 1); xp -= bj * Math.sin(k * xi) * Math.cosh(k * eta); ep -= bj * Math.cos(k * xi) * Math.sinh(k * eta); });
  const chi = Math.asin(Math.sin(xp) / Math.cosh(ep));
  const d = [2 * n - 2 * n * n / 3 - 2 * n ** 3, 7 * n * n / 3 - 8 * n ** 3 / 5, 56 * n ** 3 / 15];
  let phi = chi; d.forEach((dj, j) => { phi += dj * Math.sin(2 * (j + 1) * chi); });
  const lam = lon0 + Math.atan(Math.sinh(ep) / Math.cos(xp));
  const conv = Math.atan(Math.tan(lam - lon0) * Math.sin(phi));
  return { lat: phi * 180 / Math.PI, lon: lam * 180 / Math.PI, convergence: conv * 180 / Math.PI };
}

// lat/lon (NZGD2000 or WGS84) -> NZTM2000
export function latLonToNztm(lat, lon) {
  const a = 6378137, f = 1 / 298.257222101, k0 = 0.9996, lon0 = 173 * Math.PI / 180, FE = 1600000, FN = 10000000;
  const n = f / (2 - f), A = a / (1 + n) * (1 + n * n / 4 + n ** 4 / 64), e = Math.sqrt(f * (2 - f)), phi = lat * Math.PI / 180, lam = lon * Math.PI / 180 - lon0;
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - e * Math.atanh(e * Math.sin(phi))), xi = Math.atan2(t, Math.cos(lam)), eta = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t));
  const al = [n / 2 - 2 * n * n / 3 + 5 * n ** 3 / 16, 13 * n * n / 48 - 3 * n ** 3 / 5, 61 * n ** 3 / 240]; let x = eta, y = xi;
  al.forEach((aj, j) => { const k = 2 * (j + 1); y += aj * Math.sin(k * xi) * Math.cosh(k * eta); x += aj * Math.cos(k * xi) * Math.sinh(k * eta); });
  return [FE + k0 * A * x, FN + k0 * A * y];
}

// Join several tiles read with the same origin into one point set.
export function mergePoints(parts) {
  const n = parts.reduce((a, p) => a + p.n, 0), out = { x: new Float32Array(n), y: new Float32Array(n), z: new Float32Array(n), cls: new Uint8Array(n), nret: new Uint8Array(n), n };
  let o = 0; for (const p of parts) { out.x.set(p.x, o); out.y.set(p.y, o); out.z.set(p.z, o); out.cls.set(p.cls, o); out.nret.set(p.nret, o); o += p.n; }
  const f = parts[0]; let gmin = Math.min(...parts.map(p => p.gmin)), gmax = Math.max(...parts.map(p => p.gmax)), captured = f.captured;
  if (gmin < Infinity && (f.header.globalEncoding & 1)) { const ep = Date.UTC(1980, 0, 6), fmt = (s) => new Date(ep + (s + 1e9) * 1000).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Pacific/Auckland' }); const a = fmt(gmin), b = fmt(gmax); captured = a === b ? a : `${a} – ${b}`; }
  return { ...out, origin: f.origin, header: f.header, captured, isNZTM: parts.every(p => p.isNZTM) };
}
