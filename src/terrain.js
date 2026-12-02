// Terrain grid for the whole loaded area, and the simplified "wider area" model.
// Every LiDAR point (inside or outside the full-detail zone) is binned into a coarse grid as it is read, so a 2 km area
// never has to hold all of its points in memory. The grid feeds: (1) the wider-area ground and building blocks,
// (2) the flood tools. Coordinates are local metres (x east, y north) from the scene origin; meshes are emitted Y-up (x, z, -y).

export function newAcc(x0, y0, x1, y1, cell) {
  const W = Math.max(2, Math.ceil((x1 - x0) / cell)), H = Math.max(2, Math.ceil((y1 - y0) / cell)), N = W * H;
  return { x0, y0, cell, W, H, gs: new Float32Array(N), gc: new Uint16Array(N), bs: new Float32Array(N), bc: new Uint16Array(N), n: 0 };
}
export function accAdd(a, x, y, z, c) {
  const j = Math.floor((x - a.x0) / a.cell), i = Math.floor((y - a.y0) / a.cell); if (j < 0 || i < 0 || j >= a.W || i >= a.H) return;
  const k = i * a.W + j; a.n++;
  if (c === 2) { if (a.gc[k] < 65535) { a.gs[k] += z; a.gc[k]++; } } else if (c === 6) { if (a.bc[k] < 65535) { a.bs[k] += z; a.bc[k]++; } }
}
export function accFromPoints(pts, cell, shift = [0, 0]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; const { x, y, z, cls, n } = pts;
  for (let k = 0; k < n; k++) { if (cls[k] === 7 || cls[k] === 18) continue; if (x[k] < x0) x0 = x[k]; if (x[k] > x1) x1 = x[k]; if (y[k] < y0) y0 = y[k]; if (y[k] > y1) y1 = y[k]; }
  const a = newAcc(Math.floor(x0) - shift[0], Math.floor(y0) - shift[1], Math.ceil(x1) - shift[0], Math.ceil(y1) - shift[1], cell);
  for (let k = 0; k < n; k++) accAdd(a, x[k] - shift[0], y[k] - shift[1], z[k], cls[k]);
  return a;
}

// Fill unknown cells from known ones: average down a pyramid, then pull values back up.
export function fillGrid(val, known, W, H) {
  const levels = [{ v: Float32Array.from(val), k: Uint8Array.from(known), W, H }];
  while (levels[levels.length - 1].W > 1 || levels[levels.length - 1].H > 1) {
    const p = levels[levels.length - 1], w = Math.ceil(p.W / 2), h = Math.ceil(p.H / 2), v = new Float32Array(w * h), k = new Uint8Array(w * h);
    for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) { let s = 0, m = 0; for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) { const ii = 2 * i + a, jj = 2 * j + b; if (ii < p.H && jj < p.W && p.k[ii * p.W + jj]) { s += p.v[ii * p.W + jj]; m++; } } if (m) { v[i * w + j] = s / m; k[i * w + j] = 1; } }
    levels.push({ v, k, W: w, H: h });
  }
  for (let l = levels.length - 2; l >= 0; l--) { const p = levels[l], q = levels[l + 1]; for (let i = 0; i < p.H; i++) for (let j = 0; j < p.W; j++) { const c = i * p.W + j; if (!p.k[c]) { p.v[c] = q.v[(i >> 1) * q.W + (j >> 1)]; p.k[c] = q.k[(i >> 1) * q.W + (j >> 1)]; } } }
  return levels[0].v;
}

// -> { x0, y0, cell, W, H, dem (ground level, gaps filled), bld (1 = building), top (building top level, NaN elsewhere) }
export function terrainGrid(a) {
  const { W, H } = a, N = W * H, v = new Float32Array(N), k = new Uint8Array(N); let any = 0;
  for (let c = 0; c < N; c++) if (a.gc[c]) { v[c] = a.gs[c] / a.gc[c]; k[c] = 1; any++; }
  if (!any) throw new Error('No ground-classified points (class 2) found, so there is no terrain to build.');
  const dem = fillGrid(v, k, W, H), bld = new Uint8Array(N), top = new Float32Array(N).fill(NaN);
  const need = a.cell >= 1.5 ? 2 : 1;
  for (let c = 0; c < N; c++) if (a.bc[c] >= need) { const t = a.bs[c] / a.bc[c]; if (t - dem[c] > 2.2 && t - dem[c] < 150) { bld[c] = 1; top[c] = t; } }
  // drop specks (fewer than 3 touching cells)
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const c = i * W + j; if (!bld[c]) continue; let m = 0; for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) { const ii = i + di, jj = j + dj; if ((di || dj) && ii >= 0 && jj >= 0 && ii < H && jj < W && bld[ii * W + jj]) m++; } if (m < 2) { bld[c] = 2; } }
  for (let c = 0; c < N; c++) if (bld[c] === 2) { bld[c] = 0; top[c] = NaN; }
  return { x0: a.x0, y0: a.y0, cell: a.cell, W, H, dem, bld, top };
}
export function terrainAt(tg, x, y) {                       // bilinear ground level at local x, y
  const fx = Math.max(0, Math.min(tg.W - 1.001, (x - tg.x0) / tg.cell - 0.5)), fy = Math.max(0, Math.min(tg.H - 1.001, (y - tg.y0) / tg.cell - 0.5));
  const j = Math.floor(fx), i = Math.floor(fy), u = fx - j, v = fy - i, d = tg.dem, W = tg.W;
  return (d[i * W + j] * (1 - u) + d[i * W + j + 1] * u) * (1 - v) + (d[(i + 1) * W + j] * (1 - u) + d[(i + 1) * W + j + 1] * u) * v;
}

class Buf { constructor() { this.p = []; this.i = []; } v(x, y, z) { this.p.push(x, z, -y); return this.p.length / 3 - 1; } out() { return { pos: Float32Array.from(this.p), idx: Uint32Array.from(this.i) }; } }

// Wider-area model outside `hole` [x0, y0, x1, y1] (the full-detail zone): ground as a grid, buildings as a roof surface
// that follows the LiDAR (one level per cell corner) with vertical walls at the footprint edge. No roof planes, parapets,
// verandahs or trees out here.
export function buildCoarse(tg, hole) {
  const { W, H, cell, x0, y0, dem, bld, top } = tg, G = new Buf(), B = new Buf();
  const inHole = (x, y, m) => hole && x > hole[0] + m && x < hole[2] - m && y > hole[1] + m && y < hole[3] - m;
  const s = W * H > 1.4e6 ? 2 : 1, w2 = Math.floor((W - 1) / s) + 1, h2 = Math.floor((H - 1) / s) + 1, gi = new Int32Array(w2 * h2).fill(-1);
  const gx = (j) => x0 + (j * s + 0.5) * cell, gy = (i) => y0 + (i * s + 0.5) * cell;
  const gv = (i, j) => { const k = i * w2 + j; if (gi[k] < 0) { const x = gx(j), y = gy(i); gi[k] = G.v(x, y, dem[(i * s) * W + j * s] - (inHole(x, y, 0) ? 0.6 : 0)); } return gi[k]; };
  for (let i = 0; i < h2 - 1; i++) for (let j = 0; j < w2 - 1; j++) {
    if (inHole(gx(j), gy(i), cell * s) && inHole(gx(j + 1), gy(i + 1), cell * s)) continue;      // wholly inside the detail zone
    const a = gv(i, j), b = gv(i, j + 1), c = gv(i + 1, j + 1), d = gv(i + 1, j); G.i.push(a, b, c, a, c, d);
  }
  // buildings: smooth each cell's level a little (median of itself and its building neighbours), then corner levels
  const lvl = new Float32Array(W * H);
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const c = i * W + j; if (!bld[c]) continue; const v = []; for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) { const ii = i + di, jj = j + dj; if (ii >= 0 && jj >= 0 && ii < H && jj < W && bld[ii * W + jj]) v.push(top[ii * W + jj]); } v.sort((p, q) => p - q); lvl[c] = v[v.length >> 1]; }
  const use = (i, j) => i >= 0 && j >= 0 && i < H && j < W && bld[i * W + j] && !inHole(x0 + (j + 0.5) * cell, y0 + (i + 0.5) * cell, -cell);
  const ci = new Map(), corner = (i, j) => {                // corner (i, j) is shared by cells (i-1..i, j-1..j)
    const key = i * (W + 1) + j; let id = ci.get(key); if (id != null) return id;
    let sum = 0, m = 0; for (let a = -1; a <= 0; a++) for (let b = -1; b <= 0; b++) if (use(i + a, j + b)) { sum += lvl[(i + a) * W + j + b]; m++; }
    id = B.v(x0 + j * cell, y0 + i * cell, sum / m); ci.set(key, id); return id; };
  const zc = (id) => B.p[id * 3 + 1], gz = (i, j) => dem[Math.min(H - 1, Math.max(0, i)) * W + Math.min(W - 1, Math.max(0, j))] - 0.3;
  let cells = 0;
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) {
    if (!use(i, j)) continue; cells++;
    const a = corner(i, j), b = corner(i, j + 1), c = corner(i + 1, j + 1), d = corner(i + 1, j); B.i.push(a, b, c, a, c, d);
    const wall = (p, q, pi, pj, qi, qj) => { const p2 = B.v(x0 + pj * cell, y0 + pi * cell, gz(pi, pj)), q2 = B.v(x0 + qj * cell, y0 + qi * cell, gz(qi, qj)), p1 = B.v(x0 + pj * cell, y0 + pi * cell, zc(p)), q1 = B.v(x0 + qj * cell, y0 + qi * cell, zc(q)); B.i.push(p1, p2, q2, p1, q2, q1); };
    if (!use(i - 1, j)) wall(a, b, i, j, i, j + 1);
    if (!use(i, j + 1)) wall(b, c, i, j + 1, i + 1, j + 1);
    if (!use(i + 1, j)) wall(c, d, i + 1, j + 1, i + 1, j);
    if (!use(i, j - 1)) wall(d, a, i + 1, j, i, j);
  }
  return { ground: G.out(), buildings: B.out(), building_m2: Math.round(cells * cell * cell) };
}

// A big point set is split: points inside the detail square (centred, `size` m) are kept and re-based to its SW corner;
// everything is binned into the terrain grid first. Returns the detail point set, the grid and the hole rectangle.
export function splitDetail(pts, size, cell) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; const { x, y, z, cls, nret, n } = pts;
  for (let k = 0; k < n; k++) { if (cls[k] === 7 || cls[k] === 18) continue; if (x[k] < x0) x0 = x[k]; if (x[k] > x1) x1 = x[k]; if (y[k] < y0) y0 = y[k]; if (y[k] > y1) y1 = y[k]; }
  const big = Math.max(x1 - x0, y1 - y0) > size * 1.25;
  if (!big) return { pts, acc: accFromPoints(pts, cell), hole: null };
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, dx0 = Math.floor(Math.max(x0, cx - size / 2)), dy0 = Math.floor(Math.max(y0, cy - size / 2)), dx1 = Math.min(x1, dx0 + size), dy1 = Math.min(y1, dy0 + size);
  const acc = accFromPoints(pts, cell, [dx0, dy0]); let m = 0;
  for (let k = 0; k < n; k++) if (x[k] >= dx0 && x[k] <= dx1 && y[k] >= dy0 && y[k] <= dy1) m++;
  const o = { x: new Float32Array(m), y: new Float32Array(m), z: new Float32Array(m), cls: new Uint8Array(m), nret: new Uint8Array(m), n: m }; let w = 0;
  for (let k = 0; k < n; k++) if (x[k] >= dx0 && x[k] <= dx1 && y[k] >= dy0 && y[k] <= dy1) { o.x[w] = x[k] - dx0; o.y[w] = y[k] - dy0; o.z[w] = z[k]; o.cls[w] = cls[k]; o.nret[w] = nret[k]; w++; }
  return { pts: { ...pts, ...o, origin: [pts.origin[0] + dx0, pts.origin[1] + dy0, 0] }, acc, hole: [0, 0, dx1 - dx0, dy1 - dy0] };
}
