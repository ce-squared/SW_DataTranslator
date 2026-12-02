// Flood tools. Pure functions (run in the browser and in node).
//  - readTiff / parseAsc: model result rasters (HEC-RAS, TUFLOW exports) and terrain grids
//  - fillAndFlow: indicative ponding and overland flow paths from the terrain alone
//  - rainOnGrid: indicative rain-on-grid simulation (local inertial shallow-water scheme). NOT a hydraulic model:
//    no pipes, culverts, soakage or kerbs, and LiDAR terrain reads bridges and culverts as dams.
// Grids here are row 0 = south, local metres from the scene origin: { W, H, dx, x0, y0 }.

// ------------------------------------------------------------------ rasters
async function inflate(u8) {
  const ds = new DecompressionStream('deflate'), w = ds.writable.getWriter(); w.write(u8); w.close();
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
}
function lzw(u8) {
  const out = []; let bits = 9, pos = 0, prev = null; let dict = [];
  const reset = () => { dict = []; for (let i = 0; i < 256; i++) dict.push([i]); dict.push(null, null); bits = 9; };
  const read = () => { let v = 0; for (let i = 0; i < bits; i++) { const b = pos >> 3; if (b >= u8.length) return 257; v = (v << 1) | ((u8[b] >> (7 - (pos & 7))) & 1); pos++; } return v; };
  reset();
  for (;;) {
    const c = read(); if (c === 257) break;
    if (c === 256) { reset(); prev = null; continue; }
    let e; if (c < dict.length && dict[c]) e = dict[c]; else if (prev) e = prev.concat(prev[0]); else break;
    for (const b of e) out.push(b);
    if (prev) { dict.push(prev.concat(e[0])); if (dict.length === 511) bits = 10; else if (dict.length === 1023) bits = 11; else if (dict.length === 2047) bits = 12; }
    prev = e;
  }
  return Uint8Array.from(out);
}
// Single-band GeoTIFF or BigTIFF (float32/float64/int16/uint16/uint8; tiles or strips; none, LZW or deflate).
export async function readTiff(buf) {
  const dv = new DataView(buf), le = dv.getUint16(0) === 0x4949, magic = dv.getUint16(2, le), big = magic === 43; if (magic !== 42 && !big) throw new Error('Not a TIFF file.');
  const sizes = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8, 17: 8, 18: 8 }, T = {}, u64 = (o) => Number(dv.getBigUint64(o, le));
  const p = big ? u64(8) : dv.getUint32(4, le), n = big ? u64(p) : dv.getUint16(p, le), esz = big ? 20 : 12, inl = big ? 8 : 4;       // BigTIFF (HEC-RAS exports) and classic TIFF
  for (let i = 0; i < n; i++) {
    const o = p + (big ? 8 : 2) + i * esz, tag = dv.getUint16(o, le), type = dv.getUint16(o + 2, le), cnt = big ? u64(o + 4) : dv.getUint32(o + 4, le), sz = (sizes[type] || 1) * cnt, vo = o + (big ? 12 : 8), at = sz <= inl ? vo : (big ? u64(vo) : dv.getUint32(vo, le)), v = [];
    for (let k = 0; k < cnt; k++) { const q = at + k * (sizes[type] || 1); v.push(type === 3 ? dv.getUint16(q, le) : type === 4 ? dv.getUint32(q, le) : type === 16 ? u64(q) : type === 12 ? dv.getFloat64(q, le) : type === 11 ? dv.getFloat32(q, le) : type === 5 ? dv.getUint32(q, le) / dv.getUint32(q + 4, le) : dv.getUint8(q)); }
    T[tag] = type === 2 ? String.fromCharCode(...v).replace(/\0+$/, '') : v;
  }
  const W = T[256][0], H = T[257][0], bps = (T[258] || [1])[0], comp = (T[259] || [1])[0], fmt = (T[339] || [1])[0], pred = (T[317] || [1])[0], spp = (T[277] || [1])[0];
  if (spp !== 1) throw new Error('Only single-band rasters are read (this one has ' + spp + ' bands).');
  const tiled = !!T[322], tw = tiled ? T[322][0] : W, th = tiled ? T[323][0] : (T[278] || [H])[0], offs = T[tiled ? 324 : 273], lens = T[tiled ? 325 : 279], bpp = bps / 8;
  const out = new Float32Array(W * H), across = Math.ceil(W / tw);
  for (let t = 0; t < offs.length; t++) {
    let raw = new Uint8Array(buf, offs[t], lens[t]);
    if (comp === 5) raw = lzw(raw); else if (comp === 8 || comp === 32946) raw = await inflate(raw); else if (comp !== 1) throw new Error('TIFF compression ' + comp + ' is not supported; export as LZW, deflate or uncompressed.');
    const rows = Math.min(th, tiled ? th : H - t * th), need = tw * rows * bpp; if (raw.length < need) { const r2 = new Uint8Array(need); r2.set(raw); raw = r2; } else raw = raw.slice(0, need);
    if (pred === 2) { for (let r = 0; r < rows; r++) for (let c = bpp; c < tw * bpp; c++) raw[r * tw * bpp + c] += raw[r * tw * bpp + c - bpp]; }
    if (pred === 3) { const row = new Uint8Array(tw * bpp); for (let r = 0; r < rows; r++) { const o = r * tw * bpp; for (let c = 1; c < tw * bpp; c++) raw[o + c] += raw[o + c - 1]; for (let c = 0; c < tw; c++) for (let b = 0; b < bpp; b++) row[c * bpp + (le ? bpp - 1 - b : b)] = raw[o + b * tw + c]; raw.set(row, o); } }
    const td = new DataView(raw.buffer, raw.byteOffset, raw.byteLength), tx = tiled ? (t % across) * tw : 0, ty = tiled ? Math.floor(t / across) * th : t * th;
    for (let r = 0; r < rows && ty + r < H; r++) for (let c = 0; c < tw && tx + c < W; c++) { const q = (r * tw + c) * bpp;
      out[(ty + r) * W + tx + c] = fmt === 3 ? (bps === 64 ? td.getFloat64(q, le) : td.getFloat32(q, le)) : bps === 16 ? (fmt === 2 ? td.getInt16(q, le) : td.getUint16(q, le)) : bps === 32 ? (fmt === 2 ? td.getInt32(q, le) : td.getUint32(q, le)) : td.getUint8(q); }
  }
  const sc = T[33550], tp = T[33922]; if (!sc || !tp) throw new Error('This TIFF has no georeferencing (pixel scale and tiepoint), so it cannot be placed.');
  const nd = T[42113] != null ? parseFloat(T[42113]) : -9999;
  return northUp(out, W, H, sc[0], tp[3] - tp[0] * sc[0], tp[4] + tp[1] * sc[1], nd);
}
export function parseAsc(text) {
  const hd = {}; let pos = 0;
  for (let i = 0; i < 6; i++) { const e = text.indexOf('\n', pos), m = text.slice(pos, e).trim().split(/\s+/); if (!/^[a-z_]+$/i.test(m[0])) break; hd[m[0].toLowerCase()] = parseFloat(m[1]); pos = e + 1; }
  const W = hd.ncols, H = hd.nrows, dx = hd.cellsize, nd = hd.nodata_value ?? -9999; if (!W || !H || !dx) throw new Error('Not an ESRI ASCII grid.');
  const out = new Float32Array(W * H); let k = 0, num = '';
  for (let i = pos; i <= text.length && k < W * H; i++) { const ch = i < text.length ? text.charCodeAt(i) : 32; if (ch <= 32) { if (num) { out[k++] = +num; num = ''; } } else num += text[i]; }
  const west = hd.xllcorner ?? (hd.xllcenter - dx / 2), south = hd.yllcorner ?? (hd.yllcenter - dx / 2);
  return northUp(out, W, H, dx, west, south + H * dx, nd);
}
// north-up rows -> row 0 = south, NaN for no-data. e0/n0 are the NZTM coordinates of the SW corner.
function northUp(a, W, H, dx, west, north, nd) {
  const d = new Float32Array(W * H);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) { const v = a[r * W + c]; d[(H - 1 - r) * W + c] = (v === nd || v < -1e30 || v !== v) ? NaN : v; }
  return { W, H, dx, e0: west, n0: north - H * dx, data: d };
}
const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
// What a result file is, from its name: variable, time (minutes), and whether it is a maximum.
export function classifyName(name) {
  const n = name.replace(/\.[a-z0-9]+$/i, ''), o = { kind: /vel|speed/i.test(n) ? 'velocity' : /wse|water.?surf|level/i.test(n) ? 'wse' : /depth|^d[_ ]|[_ ]d[_ ]/i.test(n) ? 'depth' : /terrain|dem|lidar|elev/i.test(n) ? 'terrain' : 'depth', max: /max/i.test(n), t: null, clock: null };
  let m = n.match(/(\d{2})([A-Z]{3})(\d{4})\s+(\d{2})\s*[: ]?\s*(\d{2})\s*[: ]?\s*(\d{2})/i);
  if (m && MON[m[2].toUpperCase()] != null) { o.t = Date.UTC(+m[3], MON[m[2].toUpperCase()], +m[1], +m[4], +m[5], +m[6]) / 60000; o.clock = `${m[4]}:${m[5]}`; return o; }
  m = n.match(/(\d+(?:\.\d+)?)\s*(min|mins|m|hr|hrs|h)\b/i); if (m) { o.t = +m[1] * (/^h/i.test(m[2]) ? 60 : 1); return o; }
  m = n.match(/[_ -](\d{3,5})$/); if (m) o.t = +m[1];
  return o;
}

// ------------------------------------------------------------------ grid from the terrain
// Aggregates the terrain grid so it has at most maxCells cells. Buildings stand 4 m proud so water goes round them.
export function prepGrid(tg, maxCells = 160000) {
  const f = Math.max(1, Math.ceil(Math.sqrt(tg.W * tg.H / maxCells))), W = Math.floor(tg.W / f), H = Math.floor(tg.H / f), N = W * H, zg = new Float32Array(N), z = new Float32Array(N), bld = new Uint8Array(N);
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { let s = 0, b = 0; for (let a = 0; a < f; a++) for (let c = 0; c < f; c++) { const k = (i * f + a) * tg.W + j * f + c; s += tg.dem[k]; b += tg.bld[k]; } const k2 = i * W + j; zg[k2] = s / (f * f); bld[k2] = b * 2 >= f * f ? 1 : 0; z[k2] = zg[k2] + (bld[k2] ? 4 : 0); }
  return { W, H, dx: tg.cell * f, x0: tg.x0, y0: tg.y0, z, zg, bld };
}

// ------------------------------------------------------------------ ponding and flow paths (priority flood)
export function fillAndFlow(g) {
  const { W, H, z, dx } = g, N = W * H, filled = new Float64Array(N), done = new Uint8Array(N), order = new Int32Array(N); let no = 0;
  const heap = new Int32Array(N + 1); let hn = 0;
  const push = (c) => { let i = ++hn; heap[i] = c; while (i > 1 && filled[heap[i >> 1]] > filled[heap[i]]) { const t = heap[i]; heap[i] = heap[i >> 1]; heap[i >> 1] = t; i >>= 1; } };
  const pop = () => { const top = heap[1]; heap[1] = heap[hn--]; let i = 1; for (;;) { let m = i; const l = i * 2, r = l + 1; if (l <= hn && filled[heap[l]] < filled[heap[m]]) m = l; if (r <= hn && filled[heap[r]] < filled[heap[m]]) m = r; if (m === i) break; const t = heap[i]; heap[i] = heap[m]; heap[m] = t; i = m; } return top; };
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) if (i === 0 || j === 0 || i === H - 1 || j === W - 1) { const c = i * W + j; filled[c] = z[c]; done[c] = 1; push(c); }
  const eps = 1e-5 * dx;
  while (hn) { const c = pop(); order[no++] = c; const i = (c / W) | 0, j = c - i * W;
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= H || jj >= W) continue; const q = ii * W + jj; if (done[q]) continue; done[q] = 1; filled[q] = Math.max(z[q], filled[c] + eps); push(q); } }
  // steepest descent on the filled surface, then accumulate from the top down
  const recv = new Int32Array(N).fill(-1), acc = new Float32Array(N).fill(dx * dx);
  for (let i = 1; i < H - 1; i++) for (let j = 1; j < W - 1; j++) { const c = i * W + j; let best = 0, bq = -1; for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) { if (!di && !dj) continue; const q = c + di * W + dj, s = (filled[c] - filled[q]) / (di && dj ? 1.4142 : 1); if (s > best) { best = s; bq = q; } } recv[c] = bq; }
  for (let k = N - 1; k >= 0; k--) { const c = order[k], r = recv[c]; if (r >= 0) acc[r] += acc[c]; }
  const depth = new Float32Array(N); let pondCells = 0, pondVol = 0;
  for (let c = 0; c < N; c++) { const d = filled[c] - z[c]; if (d > 0.05 && !g.bld[c]) { depth[c] = d; pondCells++; pondVol += d * dx * dx; } }
  return { depth, acc, pond_m2: Math.round(pondCells * dx * dx), pond_m3: Math.round(pondVol) };
}

// ------------------------------------------------------------------ rain on grid (local inertial; Bates et al. 2010 form)
// opts: rainMm, durMin (rain falls at a steady rate over this time), totalMin, everyMin (output step), n (Manning), runoff (0-1)
export async function rainOnGrid(g, opts, progress = async () => {}) {
  const { W, H, dx, z } = g, N = W * H, G = 9.81, n2 = (opts.n ?? 0.05) ** 2;
  const h = new Float32Array(N), qx = new Float32Array(N), qy = new Float32Array(N);         // qx[c]: face between c and c+1; qy[c]: between c and c+W
  const rate = (opts.rainMm / 1000) * (opts.runoff ?? 1) / (opts.durMin * 60), tEnd = opts.totalMin * 60, every = (opts.everyMin || 5) * 60;
  const frames = [], maxD = new Float32Array(N), maxV = new Float32Array(N); let t = 0, next = 0, steps = 0, rained = 0, lost = 0, hmax = 0.01, last = Date.now();
  const snap = () => { const d = new Uint16Array(N), v = new Uint16Array(N);
    for (let i = 1; i < H - 1; i++) for (let j = 1; j < W - 1; j++) { const c = i * W + j, hh = h[c]; if (hh < 0.02 || g.bld[c]) continue; d[c] = Math.min(65535, Math.round(hh * 1000));
      const ux = 0.5 * (qx[c] + qx[c - 1]) / hh, uy = 0.5 * (qy[c] + qy[c - W]) / hh, sp = Math.min(8, Math.hypot(ux, uy)); v[c] = Math.round(sp * 1000); if (hh > maxD[c]) maxD[c] = hh; if (hh > 0.03 && sp > maxV[c]) maxV[c] = sp; }
    frames.push({ t: t / 60, depth: d, vel: v }); };
  while (t < tEnd + 1e-6) {
    if (t >= next - 1e-6) { snap(); next += every; }
    const dt = Math.min(0.7 * dx / Math.sqrt(G * hmax), 10, Math.max(0.01, next - t));
    for (let i = 0; i < H; i++) for (let j = 0; j < W - 1; j++) { const c = i * W + j, e = c + 1, wl = z[c] + h[c], wr = z[e] + h[e], hf = Math.max(wl, wr) - Math.max(z[c], z[e]);
      if (hf > 0.001) { const q = qx[c]; qx[c] = (q - G * hf * dt * (wr - wl) / dx) / (1 + G * dt * n2 * Math.abs(q) / (hf * hf * Math.cbrt(hf))); } else qx[c] = 0; }
    for (let i = 0; i < H - 1; i++) for (let j = 0; j < W; j++) { const c = i * W + j, e = c + W, wl = z[c] + h[c], wr = z[e] + h[e], hf = Math.max(wl, wr) - Math.max(z[c], z[e]);
      if (hf > 0.001) { const q = qy[c]; qy[c] = (q - G * hf * dt * (wr - wl) / dx) / (1 + G * dt * n2 * Math.abs(q) / (hf * hf * Math.cbrt(hf))); } else qy[c] = 0; }
    // a cell cannot give away more water than it holds
    for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const c = i * W + j; let out = 0; if (qx[c] > 0) out += qx[c]; if (j > 0 && qx[c - 1] < 0) out -= qx[c - 1]; if (qy[c] > 0) out += qy[c]; if (i > 0 && qy[c - W] < 0) out -= qy[c - W];
      const have = h[c] * dx / dt; if (out > have && out > 0) { const k = have / out; if (qx[c] > 0) qx[c] *= k; if (j > 0 && qx[c - 1] < 0) qx[c - 1] *= k; if (qy[c] > 0) qy[c] *= k; if (i > 0 && qy[c - W] < 0) qy[c - W] *= k; } }
    const r = t < opts.durMin * 60 ? rate * dt : 0; hmax = 0.01;
    for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const c = i * W + j; let hh = h[c] + r + dt / dx * ((j > 0 ? qx[c - 1] : 0) - qx[c] + (i > 0 ? qy[c - W] : 0) - qy[c]); if (hh < 0) hh = 0;
      if (i === 0 || j === 0 || i === H - 1 || j === W - 1) { lost += hh * dx * dx; hh = 0; } h[c] = hh; if (hh > hmax) hmax = hh; }
    rained += r * dx * dx * N; t += dt; steps++;
    if ((steps & 63) === 0 && Date.now() - last > 250) { last = Date.now(); await progress(`Running the indicative rain simulation… ${Math.round(100 * t / tEnd)}%`); }
  }
  let held = 0; for (let c = 0; c < N; c++) held += h[c] * dx * dx;
  return { frames, maxDepth: maxD, maxVel: maxV, steps, balance: { rained_m3: Math.round(rained), left_edges_m3: Math.round(lost), held_m3: Math.round(held) } };
}
