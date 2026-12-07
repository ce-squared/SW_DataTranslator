// Proposed lots: boundaries from a DXF file, each with a permitted envelope (height limit, recession planes, setbacks) and a
// complying mass (the envelope further limited by site coverage, floor area ratio and storeys). Rules are typed in by the
// user from the plan; nothing here knows any district plan.
import * as THREE from 'three';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';

// ---------------------------------------------------------------- coordinates
// Transverse Mercator (GRS80, Krüger series) grid -> latitude/longitude, for a projection with any origin latitude.
// Mount Eden 2000 (EPSG:2105): origin 36°52'47" S, 174°45'51" E, scale 0.9999, false origin 400 000 mE 800 000 mN.
export const MOUNT_EDEN = { lat0: -(36 + 52 / 60 + 47 / 3600), lon0: 174 + 45 / 60 + 51 / 3600, k0: 0.9999, FE: 400000, FN: 800000 };
export function tmToLatLon(E, N, P) {
  const a = 6378137, f = 1 / 298.257222101, n = f / (2 - f), A = a / (1 + n) * (1 + n * n / 4 + n ** 4 / 64), e = Math.sqrt(f * (2 - f)), p0 = P.lat0 * Math.PI / 180;
  const al = [n / 2 - 2 * n * n / 3 + 5 * n ** 3 / 16, 13 * n * n / 48 - 3 * n ** 3 / 5, 61 * n ** 3 / 240];
  const x0 = Math.atan(Math.sinh(Math.atanh(Math.sin(p0)) - e * Math.atanh(e * Math.sin(p0)))); let xi0 = x0; al.forEach((aj, j) => { xi0 += aj * Math.sin(2 * (j + 1) * x0); });
  const xi = (N - P.FN) / (P.k0 * A) + xi0, eta = (E - P.FE) / (P.k0 * A), b = [n / 2 - 2 * n * n / 3 + 37 * n ** 3 / 96, n * n / 48 + n ** 3 / 15, 17 * n ** 3 / 480];
  let xp = xi, ep = eta; b.forEach((bj, j) => { const k = 2 * (j + 1); xp -= bj * Math.sin(k * xi) * Math.cosh(k * eta); ep -= bj * Math.cos(k * xi) * Math.sinh(k * eta); });
  const chi = Math.asin(Math.sin(xp) / Math.cosh(ep)), d = [2 * n - 2 * n * n / 3 - 2 * n ** 3, 7 * n * n / 3 - 8 * n ** 3 / 5, 56 * n ** 3 / 15];
  let phi = chi; d.forEach((dj, j) => { phi += dj * Math.sin(2 * (j + 1) * chi); });
  return { lat: phi * 180 / Math.PI, lon: P.lon0 + Math.atan(Math.sinh(ep) / Math.cos(xp)) * 180 / Math.PI };
}

// ---------------------------------------------------------------- DXF
// Reads closed outlines from the ENTITIES section of a text DXF: closed polylines (with arcs), and lines / open polylines
// that join end to end into a loop. Also text labels, used to name the lot they sit in.
export function parseDxf(text) {
  if (/^AutoCAD Binary DXF/.test(text.slice(0, 24))) throw new Error('this is a binary DXF; save it as a text (ASCII) DXF');
  const L = text.split(/\r\n|\r|\n/), pairs = []; for (let i = 0; i + 1 < L.length; i += 2) { const c = parseInt(L[i], 10); if (!Number.isNaN(c)) pairs.push([c, L[i + 1].trim()]); }
  let units = 0; for (let i = 0; i < pairs.length - 1; i++) { if (pairs[i][0] === 9 && pairs[i][1] === '$INSUNITS') { units = parseInt(pairs[i + 1][1], 10) || 0; break; } if (pairs[i][0] === 2 && pairs[i][1] === 'ENTITIES') break; }
  let s = pairs.findIndex((p, i) => p[0] === 2 && p[1] === 'ENTITIES' && i > 0 && pairs[i - 1][0] === 0 && pairs[i - 1][1] === 'SECTION'); if (s < 0) throw new Error('no ENTITIES section found; is this a DXF file?');
  const ents = []; let cur = null; for (let i = s + 1; i < pairs.length; i++) { const [c, v] = pairs[i]; if (c === 0) { if (v === 'ENDSEC') break; cur = { type: v, codes: [] }; ents.push(cur); } else if (cur) cur.codes.push([c, v]); }
  const arc = (p1, p2, bulge, out) => { const dx = p2[0] - p1[0], dy = p2[1] - p1[1], c = Math.hypot(dx, dy); if (!(Math.abs(bulge) > 1e-9) || c < 1e-9) return; const th = 4 * Math.atan(bulge), h = c * (1 - bulge * bulge) / (4 * bulge), cx = (p1[0] + p2[0]) / 2 - dy / c * h, cy = (p1[1] + p2[1]) / 2 + dx / c * h, r = Math.hypot(p1[0] - cx, p1[1] - cy), a1 = Math.atan2(p1[1] - cy, p1[0] - cx), n = Math.max(2, Math.ceil(Math.abs(th) / (Math.PI / 36))); for (let k = 1; k < n; k++) out.push([cx + r * Math.cos(a1 + th * k / n), cy + r * Math.sin(a1 + th * k / n)]); };
  const expand = (vs, closed) => { const out = []; for (let i = 0; i < vs.length; i++) { out.push([vs[i][0], vs[i][1]]); const nx = i + 1 < vs.length ? vs[i + 1] : closed ? vs[0] : null; if (nx && vs[i][2]) arc(vs[i], nx, vs[i][2], out); } return out; };
  const closed = [], open = [], labels = []; let poly = null;
  for (const e of ents) {
    const get = (c) => { const p = e.codes.find(q => q[0] === c); return p ? p[1] : null; }, layer = get(8) || '0';
    if (e.type === 'LWPOLYLINE') { const vs = []; let v = null; for (const [c, val] of e.codes) { if (c === 10) { v = [parseFloat(val), 0, 0]; vs.push(v); } else if (c === 20 && v) v[1] = parseFloat(val); else if (c === 42 && v) v[2] = parseFloat(val); } const cl = (parseInt(get(70) || '0', 10) & 1) === 1; (cl ? closed : open).push({ layer, pts: expand(vs, cl) }); }
    else if (e.type === 'POLYLINE') { poly = { layer, closed: (parseInt(get(70) || '0', 10) & 1) === 1, vs: [] }; }
    else if (e.type === 'VERTEX' && poly) { poly.vs.push([parseFloat(get(10)), parseFloat(get(20)), parseFloat(get(42) || '0')]); }
    else if (e.type === 'SEQEND' && poly) { (poly.closed ? closed : open).push({ layer: poly.layer, pts: expand(poly.vs, poly.closed) }); poly = null; }
    else if (e.type === 'LINE') open.push({ layer, pts: [[parseFloat(get(10)), parseFloat(get(20))], [parseFloat(get(11)), parseFloat(get(21))]] });
    else if (e.type === 'ARC') { const cx = parseFloat(get(10)), cy = parseFloat(get(20)), r = parseFloat(get(40)), a0 = parseFloat(get(50)) * Math.PI / 180; let a1 = parseFloat(get(51)) * Math.PI / 180; if (a1 < a0) a1 += 2 * Math.PI; const n = Math.max(2, Math.ceil((a1 - a0) / (Math.PI / 36))), pts = []; for (let k = 0; k <= n; k++) pts.push([cx + r * Math.cos(a0 + (a1 - a0) * k / n), cy + r * Math.sin(a0 + (a1 - a0) * k / n)]); open.push({ layer, pts }); }
    else if (e.type === 'TEXT' || e.type === 'MTEXT') { const t = (get(1) || '').replace(/\\P/g, ' ').replace(/\\[A-Za-z][^;]*;|[{}]/g, '').trim(); if (t) labels.push({ x: parseFloat(get(10)), y: parseFloat(get(20)), text: t }); }
  }
  // join open pieces end to end into loops (per layer), where every end meets exactly one other end
  const rings = closed.filter(c => c.pts.length >= 3).map(c => ({ layer: c.layer, pts: c.pts }));
  const byLayer = new Map(); for (const o of open) { if (o.pts.length < 2 || o.pts.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) continue; if (!byLayer.has(o.layer)) byLayer.set(o.layer, []); byLayer.get(o.layer).push(o); }
  for (const [layer, segs] of byLayer) {
    const first = segs[0].pts[0]; let ext = 0; for (const sg of segs) for (const p of sg.pts) ext = Math.max(ext, Math.abs(p[0] - first[0]), Math.abs(p[1] - first[1])); const tol = Math.max(1e-6, ext * 2e-6), key = (p) => Math.round(p[0] / tol / 4) + ',' + Math.round(p[1] / tol / 4);
    const ends = new Map(); segs.forEach((sg, i) => { for (const p of [sg.pts[0], sg.pts[sg.pts.length - 1]]) { const k = key(p); if (!ends.has(k)) ends.set(k, []); ends.get(k).push(i); } });
    const used = new Uint8Array(segs.length);
    for (let i = 0; i < segs.length; i++) { if (used[i]) continue; const loop = segs[i].pts.slice(); used[i] = 1; const startK = key(loop[0]); let guard = 0, ok = false;
      while (guard++ < segs.length + 2) { const k = key(loop[loop.length - 1]); if (k === startK && loop.length > 2) { ok = true; break; } const cand = (ends.get(k) || []).filter(j => !used[j]); if (cand.length !== 1) break; const sg = segs[cand[0]]; used[cand[0]] = 1; const fwd = key(sg.pts[0]) === k; const add = fwd ? sg.pts.slice(1) : sg.pts.slice(0, -1).reverse(); loop.push(...add); }
      if (ok) { loop.pop(); if (loop.length >= 3) rings.push({ layer, pts: loop }); } }
  }
  return { rings, labels, units, openCount: open.length };
}

// ---------------------------------------------------------------- geometry helpers (plan coordinates, metres)
const ringArea = (r) => { let a = 0; for (let i = 0, n = r.length; i < n; i++) { const p = r[i], q = r[(i + 1) % n]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };
const pip = (r, x, y) => { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const a = r[i], b = r[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
const centroid = (r) => { let x = 0, y = 0, a = 0; for (let i = 0, n = r.length; i < n; i++) { const p = r[i], q = r[(i + 1) % n], f = p[0] * q[1] - q[0] * p[1]; x += (p[0] + q[0]) * f; y += (p[1] + q[1]) * f; a += f; } return a ? [x / (3 * a), y / (3 * a)] : r[0]; };
const CLS = ['front', 'side', 'rear'], CLS_COL = { front: '#c0392b', side: '#4d6f93', rear: '#3f8f5a' };
export const RULE_DEFAULTS = { typology: 'house', depthMin: '', depthMax: '', widthMax: '', unitW: '', maxH: '', rpH: '', rpA: '', rpFront: false, rpSide: true, rpRear: true, sbFront: '', sbSide: '', sbRear: '', coverage: '', far: '', storeys: 2, floorH: 3, split: false, splitStep: 1.5 };
const num = (v) => { const t = String(v ?? '').trim(); if (t === '') return null; const n = Number(t); return Number.isFinite(n) ? n : null; };

export function installLots(C) {
  const { S, $, el, toast, busy, world, dirty, groundAt, clay, removeLayer, renderLayers, renderKey } = C;
  S.lots = []; S.lotStyle = {}; const G = { env: null, masses: null };
  const STYLE0 = { lotbnd: { color: '#20242a', visible: true, opacity: 1 }, lotsb: { color: '#c0392b', visible: true, opacity: 1 }, lotenv: { color: '#6d8fb3', visible: true, opacity: 0.15 }, lotmass: { color: '#d98a2b', visible: true, opacity: 1 } };
  const st = (id) => ({ ...STYLE0[id], ...(S.lotStyle[id] || {}) }); let dlgLot = null, dlgEdges = null;
  const KEY = 'lazviewer.lotRulePresets', presets = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } };
  const local = (lot) => lot.ring.map(p => [p[0] - S.origin[0], p[1] - S.origin[1]]);
  const gAt = (x, y) => groundAt(x, -y) ?? 0;

  // Which boundaries face a road. An edge is "front" when the land just outside it is untitled (road reserve), a road parcel,
  // or a lot marked as road / access. Among the rest, edges facing away from the front are "rear"; the others are "side".
  function autoEdges(lot) {
    const r = lot.ring, n = r.length, sign = ringArea(r) > 0 ? 1 : -1, titles = S.shp.titles, out = new Array(n).fill('side'), nrm = [];
    const inPoly = (p, x, y) => p.rings.some(g => { let c = false; for (let i = 0, j = g.length / 2 - 1; i < g.length / 2; j = i++) { const ax = g[2 * i], ay = g[2 * i + 1], bx = g[2 * j], by = g[2 * j + 1]; if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) c = !c; } return c; });
    let fx = 0, fy = 0, any = false;
    for (let i = 0; i < n; i++) { const a = r[i], b = r[(i + 1) % n], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = sign * (b[1] - a[1]) / L, ny = -sign * (b[0] - a[0]) / L, ox = (a[0] + b[0]) / 2 + nx * 1.5, oy = (a[1] + b[1]) / 2 + ny * 1.5; nrm.push([nx, ny, L]);
      const road = S.lots.find(q => q !== lot && q.type === 'road' && !q.hidden && pip(q.ring, ox, oy)); let front = false;
      if (road) front = true; else if (titles && titles.length) { const t = titles.find(p => inPoly(p, ox, oy)); front = !t || /road|street|railway/i.test(t.attrs?.parcel_intent || ''); }
      if (front) { out[i] = 'front'; fx += nx * L; fy += ny * L; any = true; } }
    if (any) { const fl = Math.hypot(fx, fy) || 1; for (let i = 0; i < n; i++) if (out[i] !== 'front' && (nrm[i][0] * fx + nrm[i][1] * fy) / fl < -0.7) out[i] = 'rear'; }
    return out;
  }
  const edgesOf = (lot) => { if (!lot.edges || lot.edges.length !== lot.ring.length) lot.edges = autoEdges(lot); return lot.edges; };

  // ------------------------------------------------------------ one lot: frame, envelope grid
  // Everything is worked in a frame lined up with the lot's frontage: u along the front boundary, v into the lot. A grid in
  // that frame keeps the envelope's edges straight on rectangular lots, and the building's blocks square to the street.
  function frameOf(ring, cls) {
    let best = -1, bl = 0; const n = ring.length;
    for (let pass = 0; pass < 2 && best < 0; pass++) for (let i = 0; i < n; i++) { if (pass === 0 && cls[i] !== 'front') continue; const a = ring[i], b = ring[(i + 1) % n], L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (L > bl) { bl = L; best = i; } }
    const a = ring[best], b = ring[(best + 1) % n], U = [(b[0] - a[0]) / bl, (b[1] - a[1]) / bl]; let V = [-U[1], U[0]];
    if (!pip(ring, (a[0] + b[0]) / 2 + V[0] * 0.5, (a[1] + b[1]) / 2 + V[1] * 0.5)) V = [-V[0], -V[1]];
    return { o: a, U, V };
  }
  function buildLot(lot) {
    const R = lot.rules, maxH = num(R.maxH), rpH = num(R.rpH), rpA = num(R.rpA), sb = { front: num(R.sbFront) || 0, side: num(R.sbSide) || 0, rear: num(R.sbRear) || 0 }, rpOn = { front: !!R.rpFront, side: !!R.rpSide, rear: !!R.rpRear };
    const ring = local(lot), n = ring.length, cls = edgesOf(lot), lotArea = Math.abs(ringArea(ring)), res = { lotArea, ok: false };
    if (lot.type === 'road') return { ...res, road: true };
    if (lot.type === 'parent') return { ...res, parent: true };
    if (!(maxH > 0)) return { ...res, why: 'no height limit entered' };
    const tanA = rpH != null && rpA != null ? Math.tan(rpA * Math.PI / 180) : null, F = frameOf(ring, cls), P = (u, v) => [F.o[0] + u * F.U[0] + v * F.V[0], F.o[1] + u * F.U[1] + v * F.V[1]], Q = (x, y) => [(x - F.o[0]) * F.U[0] + (y - F.o[1]) * F.U[1], (x - F.o[0]) * F.V[0] + (y - F.o[1]) * F.V[1]];
    const edges = []; for (let i = 0; i < n; i++) { const a = ring[i], b = ring[(i + 1) % n], L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (L < 0.02) continue; const m = Math.max(1, Math.ceil(L)), gs = []; for (let t = 0; t <= m; t++) gs.push(gAt(a[0] + (b[0] - a[0]) * t / m, a[1] + (b[1] - a[1]) * t / m)); edges.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1], L, cls: cls[i], gs }); }
    const near = (x, y, e) => { const dx = e.x1 - e.x0, dy = e.y1 - e.y0, t = Math.max(0, Math.min(1, ((x - e.x0) * dx + (y - e.y0) * dy) / (e.L * e.L))); return [Math.hypot(x - (e.x0 + t * dx), y - (e.y0 + t * dy)), t]; };
    let u0 = 1e12, v0 = 1e12, u1 = -1e12, v1 = -1e12; for (const p of ring) { const [u, v] = Q(p[0], p[1]); u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
    const c = Math.min(0.5, Math.max(0.25, Math.sqrt((u1 - u0) * (v1 - v0) / 40000))), GW = Math.ceil((u1 - u0) / c) + 1, GH = Math.ceil((v1 - v0) / c) + 1, VW = GW + 1, cell = c * c;
    const B = new Uint8Array(GW * GH); let nB = 0;
    for (let i = 0; i < GH; i++) for (let j = 0; j < GW; j++) { const [x, y] = P(u0 + (j + 0.5) * c, v0 + (i + 0.5) * c); if (!pip(ring, x, y)) continue; let ok = true; for (const e of edges) if (near(x, y, e)[0] < sb[e.cls] - 1e-6) { ok = false; break; } if (ok) { B[i * GW + j] = 1; nB++; } }
    if (!nB) return { ...res, why: 'the setbacks leave no buildable area' };
    const hAt = (x, y) => { const g = gAt(x, y); let h = g + maxH; if (tanA != null) for (const e of edges) { if (!rpOn[e.cls]) continue; const [d, t] = near(x, y, e), gi = t * (e.gs.length - 1), g0 = e.gs[Math.floor(gi)], g1 = e.gs[Math.min(e.gs.length - 1, Math.floor(gi) + 1)]; h = Math.min(h, g0 + (g1 - g0) * (gi - Math.floor(gi)) + rpH + tanA * d); } return [Math.max(h, g), g]; };
    const H = new Float32Array(VW * (GH + 1)).fill(NaN), Gd = new Float32Array(VW * (GH + 1)).fill(NaN);
    for (let i = 0; i <= GH; i++) for (let j = 0; j <= GW; j++) { if (!((i < GH && j < GW && B[i * GW + j]) || (i > 0 && j < GW && B[(i - 1) * GW + j]) || (i < GH && j > 0 && B[i * GW + j - 1]) || (i > 0 && j > 0 && B[(i - 1) * GW + j - 1]))) continue;
      const k = i * VW + j, [x, y] = P(u0 + j * c, v0 + i * c), g = gAt(x, y); let h = g + maxH;
      if (tanA != null) for (const e of edges) { if (!rpOn[e.cls]) continue; const [d, t] = near(x, y, e), gi = t * (e.gs.length - 1), g0 = e.gs[Math.floor(gi)], g1 = e.gs[Math.min(e.gs.length - 1, Math.floor(gi) + 1)]; h = Math.min(h, g0 + (g1 - g0) * (gi - Math.floor(gi)) + rpH + tanA * d); }
      H[k] = Math.max(h, g); Gd[k] = g; }
    const ep = [], ei = [], Vt = new Int32Array(VW * (GH + 1)).fill(-1), Vg = new Int32Array(VW * (GH + 1)).fill(-1);
    const vt = (k) => { if (Vt[k] < 0) { const i = (k / VW) | 0, j = k - i * VW, [x, y] = P(u0 + j * c, v0 + i * c); Vt[k] = ep.length / 3; ep.push(x, H[k], -y); } return Vt[k]; }, vg = (k) => { if (Vg[k] < 0) { const i = (k / VW) | 0, j = k - i * VW, [x, y] = P(u0 + j * c, v0 + i * c); Vg[k] = ep.length / 3; ep.push(x, Gd[k] - 0.2, -y); } return Vg[k]; };
    for (let i = 0; i < GH; i++) for (let j = 0; j < GW; j++) { if (!B[i * GW + j]) continue; const a = i * VW + j, b = a + 1, d = a + VW, e2 = d + 1; ei.push(vt(a), vt(b), vt(e2), vt(a), vt(e2), vt(d)); const wall = (p, q) => ei.push(vt(p), vg(p), vg(q), vt(p), vg(q), vt(q));
      }
    // walls and outline follow the setback line itself (straight), not the grid
    const offs = cls.map(cn => sb[cn]), ins = offs.some(o => o > 0) ? insetRing(ring, offs) : ring, wp = [], wi = [], ol = [];
    for (let k = 0; k < ins.length; k++) { const a = ins[k], b = ins[(k + 1) % ins.length], L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (L < 0.05) continue; const m = Math.max(1, Math.ceil(L / 0.5)); let prev = null;
      for (let t = 0; t <= m; t++) { const x = a[0] + (b[0] - a[0]) * t / m, y = a[1] + (b[1] - a[1]) * t / m, [h, g] = hAt(x, y), cur = [x, y, h, g]; if (prev) { const q = wp.length / 3; wp.push(prev[0], prev[2], -prev[1], prev[0], prev[3] - 0.2, -prev[1], x, g - 0.2, -y, x, h, -y); wi.push(q, q + 1, q + 2, q, q + 2, q + 3); ol.push(prev[0], prev[2], -prev[1], x, h, -y); } prev = cur; }
      const [h0, g0] = hAt(a[0], a[1]); ol.push(a[0], g0, -a[1], a[0], h0, -a[1]); }
    // recession planes start at the site boundary: line at the start height along each boundary they apply to, and the slope across the yard
    if (tanA != null) for (const e of edges) { if (!rpOn[e.cls]) continue; const ux = (e.x1 - e.x0) / e.L, uy = (e.y1 - e.y0) / e.L; let nx = -uy, ny = ux; if (!pip(ring, (e.x0 + e.x1) / 2 + nx * 0.3, (e.y0 + e.y1) / 2 + ny * 0.3)) { nx = -nx; ny = -ny; }
      const m = e.gs.length - 1, at = (t) => [e.x0 + (e.x1 - e.x0) * t / m, e.y0 + (e.y1 - e.y0) * t / m, e.gs[t] + rpH];
      for (let t = 0; t < m; t++) { const a = at(t), b = at(t + 1); ol.push(a[0], a[2], -a[1], b[0], b[2], -b[1]); }
      const d = sb[e.cls]; if (d > 0.3) for (let s = Math.min(1, e.L / 2); s < e.L - 0.3; s += 3) { const x = e.x0 + ux * s, y = e.y0 + uy * s, g0 = gAt(x, y), qx = x + nx * d, qy = y + ny * d; if (!pip(ring, qx, qy)) continue; const [h] = hAt(qx, qy); ol.push(x, g0 + rpH, -y, qx, h, -qy); } }
    // envelope height at any plan point inside the buildable area (lowest of the cell's corners: conservative); -Infinity outside it
    const envAt = (x, y) => { const [u, v] = Q(x, y), j = Math.floor((u - u0) / c), i = Math.floor((v - v0) / c); if (i < 0 || j < 0 || i >= GH || j >= GW || !B[i * GW + j]) return -Infinity; const a = i * VW + j; return Math.min(H[a], H[a + 1], H[a + VW], H[a + VW + 1]); };
    return { ...res, ok: true, env: { pos: ep, idx: ei, wpos: wp, widx: wi, outline: ol }, F, P, Q, envAt, buildable: nB * cell, grid: { u0, v0, c, GW, GH, B } };
  }

  // ------------------------------------------------------------ the building: rectangular blocks
  // Typologies set the footprint's proportions: depth range, widest frontage, and party walls for attached units.
  const TYPES = { house: { name: 'Detached house', dmin: 8, dmax: 14, wmax: 20, unit: 0 }, duplex: { name: 'Duplex', dmin: 9, dmax: 14, wmax: 24, unit: -2 }, terrace: { name: 'Terraced houses', dmin: 9, dmax: 14, wmax: 60, unit: 6 }, apartment: { name: 'Apartment block', dmin: 12, dmax: 18, wmax: 50, unit: 0 } };
  const typeOf = (R) => { const t = TYPES[R.typology] || TYPES.house; return { ...t, dmin: num(R.depthMin) ?? t.dmin, dmax: num(R.depthMax) ?? t.dmax, wmax: num(R.widthMax) ?? t.wmax, unit: R.typology === 'terrace' ? (num(R.unitW) ?? t.unit) : t.unit }; };
  // Largest footprint of the typology's depth that fits the buildable area, nearest the front, no larger than the coverage allows.
  function autoRect(lot, r) {
    const R = lot.rules, T = typeOf(R), cov = num(R.coverage), fh = Math.max(2.2, num(R.floorH) || 3), { u0, v0, c, GW, GH, B } = r.grid, mc = Math.max(c, 0.5), s = Math.round(mc / c);
    const W = Math.floor(GW / s), Hh = Math.floor(GH / s), ok = new Uint8Array(W * Hh);
    for (let i = 0; i < Hh; i++) for (let j = 0; j < W; j++) { let all = true; for (let a = 0; a < s && all; a++) for (let b = 0; b < s && all; b++) if (!B[(i * s + a) * GW + j * s + b]) all = false; if (!all) continue; const [x, y] = r.P(u0 + (j + 0.5) * mc, v0 + (i + 0.5) * mc); if (r.envAt(x, y) - gAt(x, y) >= fh) ok[i * W + j] = 1; }
    const up = new Int32Array(W * Hh); for (let i = Hh - 1; i >= 0; i--) for (let j = 0; j < W; j++) up[i * W + j] = ok[i * W + j] ? 1 + (i + 1 < Hh ? up[(i + 1) * W + j] : 0) : 0;
    const Af = cov != null && cov > 0 ? cov / 100 * r.lotArea : Infinity; let best = null;
    for (let d = T.dmax; d >= T.dmin - 1e-6; d -= 0.5) { const h = Math.round(d / mc); if (h < 1) continue;
      for (let i = 0; i + h <= Hh; i++) { let run = 0; for (let j = 0; j <= W; j++) { if (j < W && up[i * W + j] >= h) { run++; continue; } if (run) { const w = Math.min(run * mc, T.wmax, Af / (h * mc)), area = w * h * mc; if (w >= 4 && (!best || area > best.area + 0.5 || (Math.abs(area - best.area) <= 0.5 && i < best.i))) best = { area, i, j0: j - run, run, w, d: h * mc }; } run = 0; } } }
    if (!best) { // nothing of the typology's depth fits: the deepest shallower block that does (no shallower than 5 m)
      for (let d = T.dmin - 0.5; d >= 5 - 1e-6 && !best; d -= 0.5) { const h = Math.round(d / mc); if (h < 1) continue;
        for (let i = 0; i + h <= Hh; i++) { let run = 0; for (let j = 0; j <= W; j++) { if (j < W && up[i * W + j] >= h) { run++; continue; } if (run) { const w = Math.min(run * mc, T.wmax, Af / (h * mc)), area = w * h * mc; if (w >= 4 && (!best || area > best.area + 0.5 || (Math.abs(area - best.area) <= 0.5 && i < best.i))) best = { area, i, j0: j - run, run, w, d: h * mc }; } run = 0; } } }
      if (!best) return null; }
    const uc = u0 + (best.j0 + best.run / 2) * mc, vc = v0 + best.i * mc + best.d / 2, [cx, cy] = r.P(uc, vc);
    return { cx, cy, ang: Math.atan2(r.F.U[1], r.F.U[0]), w: best.w, d: best.d, auto: true };
  }
  // Storeys: each one is the largest rectangle, inside the one below, that stays under the envelope. Split level: front and
  // rear halves each find their own floor level.
  function massOf(lot, r) {
    const R = lot.rules, T = typeOf(R), storeys = Math.max(1, Math.round(num(R.storeys) || 1)), fh = Math.max(2.2, num(R.floorH) || 3), far = num(R.far), cov = num(R.coverage);
    const rect = lot.rect && !lot.rect.auto ? lot.rect : (lot.rect = autoRect(lot, r)); if (!rect) return { why: 'no rectangle of the typology fits the buildable area' };
    const A = [Math.cos(rect.ang), Math.sin(rect.ang)], Bv = [-A[1], A[0]], mc = 0.5, na = Math.max(1, Math.round(rect.w / mc)), nb = Math.max(1, Math.round(rect.d / mc)), ca = rect.w / na, cb = rect.d / nb;
    const at = (ia, ib) => [rect.cx + (-rect.w / 2 + (ia + 0.5) * ca) * A[0] + (-rect.d / 2 + (ib + 0.5) * cb) * Bv[0], rect.cy + (-rect.w / 2 + (ia + 0.5) * ca) * A[1] + (-rect.d / 2 + (ib + 0.5) * cb) * Bv[1]];
    const env = new Float32Array(na * nb), gr = new Float32Array(na * nb); for (let ib = 0; ib < nb; ib++) for (let ia = 0; ia < na; ia++) { const [x, y] = at(ia, ib); env[ib * na + ia] = r.envAt(x, y); gr[ib * na + ia] = gAt(x, y); }
    // which way is the front: the end of the rectangle nearer the lot's front edge
    const [, vC] = r.Q(rect.cx, rect.cy), [, vF] = r.Q(rect.cx + Bv[0], rect.cy + Bv[1]), frontAtLowB = vF > vC;
    const parts = R.split ? [[0, Math.floor(nb / 2)], [Math.floor(nb / 2), nb]] : [[0, nb]], step = Math.max(0.3, num(R.splitStep) || 1.5), boxes = []; let trimmed = false;
    const largest = (mask, ia0, ia1, ib0, ib1) => { const w = ia1 - ia0, hgt = new Int32Array(w); let best = null; for (let ib = ib0; ib < ib1; ib++) { for (let k = 0; k < w; k++) hgt[k] = mask[ib * na + ia0 + k] ? hgt[k] + 1 : 0; const st = []; for (let k = 0; k <= w; k++) { const hk = k < w ? hgt[k] : 0; let start = k; while (st.length && st[st.length - 1][1] >= hk) { const [s0, h0] = st.pop(), area = h0 * (k - s0); if (!best || area > best.area) best = { area, a0: ia0 + s0, a1: ia0 + k, b0: ib - h0 + 1, b1: ib + 1 }; start = s0; } st.push([start, hk]); } } return best; };
    let gmin = Infinity; for (const g of gr) gmin = Math.min(gmin, g);
    for (const [pb0, pb1] of parts) {
      let gs = 0, nn = 0; for (let ib = pb0; ib < pb1; ib++) for (let ia = 0; ia < na; ia++) { gs += gr[ib * na + ia]; nn++; } let z0 = gs / Math.max(1, nn);
      if (R.split) z0 = gmin + Math.round((z0 - gmin) / step) * step;
      let prev = { a0: 0, a1: na, b0: pb0, b1: pb1 }, bottom = gmin - 0.3;
      for (let s = 1; s <= storeys; s++) { const top = z0 + s * fh, mask = new Uint8Array(na * nb); for (let ib = prev.b0; ib < prev.b1; ib++) for (let ia = prev.a0; ia < prev.a1; ia++) if (env[ib * na + ia] >= top - 1e-3) mask[ib * na + ia] = 1;
        const b = largest(mask, prev.a0, prev.a1, prev.b0, prev.b1); if (!b || b.area * ca * cb < Math.max(15, 0.2 * na * (pb1 - pb0) * ca * cb)) break;
        if (s === 1 && b.area < na * (pb1 - pb0)) trimmed = true; boxes.push({ a0: b.a0, a1: b.a1, b0: b.b0, b1: b.b1, z0: bottom, z1: top, s, z0f: z0 }); prev = b; bottom = top; } }
    if (!boxes.length) return { why: 'not even one storey fits under the envelope at this position' };
    const area = (x) => (x.a1 - x.a0) * ca * (x.b1 - x.b0) * cb;
    let gfa = boxes.reduce((t, x) => t + area(x), 0);
    if (far != null && far > 0 && gfa > far * r.lotArea + 0.5) { const cap = far * r.lotArea; boxes.sort((p, q) => q.s - p.s);
      for (const x of boxes) { if (gfa <= cap) break; const over = gfa - cap, ar = area(x); if (ar - over >= Math.max(15, 3 * (x.b1 - x.b0) * cb)) { const keep = Math.max(1, Math.round((ar - over) / ((x.b1 - x.b0) * cb * ca))), cut = (x.a1 - x.a0) - keep; x.a0 += Math.floor(cut / 2); x.a1 = x.a0 + keep; gfa -= ar - area(x); } else { gfa -= ar; x.gone = true; } }
      for (let k = boxes.length - 1; k >= 0; k--) if (boxes[k].gone) boxes.splice(k, 1);
      // nothing may float over a removed storey
      boxes.sort((p, q) => p.s - q.s); }
    const fp = boxes.filter(x => x.s === 1).reduce((t, x) => t + area(x), 0), kmax = Math.max(...boxes.map(x => x.s));
    // geometry: one box per storey, walls and roof (no floors), party-wall lines for attached units
    const pos = [], idx = [], lines = [], corner = (ia, ib) => [rect.cx + (-rect.w / 2 + ia * ca) * A[0] + (-rect.d / 2 + ib * cb) * Bv[0], rect.cy + (-rect.w / 2 + ia * ca) * A[1] + (-rect.d / 2 + ib * cb) * Bv[1]];
    const quad = (p, q, r2, s2) => { const b = pos.length / 3; pos.push(...p, ...q, ...r2, ...s2); idx.push(b, b + 1, b + 2, b, b + 2, b + 3); };
    const units = T.unit > 0 ? Math.max(1, Math.round(rect.w / T.unit)) : T.unit < 0 ? -T.unit : 1; let hmax = 0;
    for (const x of boxes) { const c00 = corner(x.a0, x.b0), c10 = corner(x.a1, x.b0), c11 = corner(x.a1, x.b1), c01 = corner(x.a0, x.b1), lo = x.z0, hi = x.z1, P3 = (p, z) => [p[0], z, -p[1]];
      quad(P3(c00, hi), P3(c01, hi), P3(c11, hi), P3(c10, hi)); quad(P3(c00, lo), P3(c00, hi), P3(c10, hi), P3(c10, lo)); quad(P3(c10, lo), P3(c10, hi), P3(c11, hi), P3(c11, lo)); quad(P3(c11, lo), P3(c11, hi), P3(c01, hi), P3(c01, lo)); quad(P3(c01, lo), P3(c01, hi), P3(c00, hi), P3(c00, lo));
      hmax = Math.max(hmax, hi - gAt(...corner((x.a0 + x.a1) / 2, (x.b0 + x.b1) / 2)));
      for (let k = 1; k < units; k++) { const ia = na * k / units; if (ia <= x.a0 + 0.01 || ia >= x.a1 - 0.01) continue; const f = corner(ia, x.b0), bk = corner(ia, x.b1); lines.push(...P3(f, lo + 0.3), ...P3(f, hi + 0.02), ...P3(f, hi + 0.02), ...P3(bk, hi + 0.02), ...P3(bk, hi + 0.02), ...P3(bk, lo + 0.3)); } }
    const outline = [corner(0, 0), corner(na, 0), corner(na, nb), corner(0, nb)];
    return { ok: true, pos, idx, lines, outline, footprint: fp, coverage: 100 * fp / r.lotArea, gfa, far: gfa / r.lotArea, storeys: kmax, height: hmax, trimmed, overCov: cov != null && cov > 0 && fp > cov / 100 * r.lotArea + 0.5, units, typology: T.name, frontAtLowB };
  }

  // ------------------------------------------------------------ drawing
  const fat = (seg, color, width) => { const g = new LineSegmentsGeometry(); g.setPositions(seg); const l = new LineSegments2(g, new LineMaterial({ color, linewidth: width, worldUnits: true })); l.raycast = () => {}; l.frustumCulled = false; return l; };
  const drapeSeg = (a, b, out, lift) => { const d = Math.hypot(b[0] - a[0], b[1] - a[1]), m = Math.max(1, Math.ceil(d / 2)); for (let q = 0; q < m; q++) { const p = [a[0] + (b[0] - a[0]) * q / m, a[1] + (b[1] - a[1]) * q / m], r = [a[0] + (b[0] - a[0]) * (q + 1) / m, a[1] + (b[1] - a[1]) * (q + 1) / m]; out.push(p[0], gAt(p[0], p[1]) + lift, -p[1], r[0], gAt(r[0], r[1]) + lift, -r[1]); } };
  function insetRing(ring, offs) {                                // each edge moved inwards by its own setback; corners where neighbours meet
    const n = ring.length, sign = ringArea(ring) > 0 ? 1 : -1, ln = []; for (let i = 0; i < n; i++) { const a = ring[i], b = ring[(i + 1) % n], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -sign * (b[1] - a[1]) / L, ny = sign * (b[0] - a[0]) / L; ln.push({ px: a[0] + nx * offs[i], py: a[1] + ny * offs[i], dx: (b[0] - a[0]) / L, dy: (b[1] - a[1]) / L }); }
    const out = []; for (let i = 0; i < n; i++) { const p = ln[(i + n - 1) % n], q = ln[i], den = p.dx * q.dy - p.dy * q.dx; if (Math.abs(den) < 1e-6) out.push([q.px, q.py]); else { const t = ((q.px - p.px) * q.dy - (q.py - p.py) * q.dx) / den; out.push([p.px + p.dx * t, p.py + p.dy * t]); } } return out;
  }
  const massMesh = (lot, m, col) => {
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(m.pos, 3)); g.setIndex(m.idx); g.computeVertexNormals();
    const mesh = new THREE.Mesh(g, clay(S.massSel === lot ? '#e0663a' : col)); mesh.castShadow = true; mesh.receiveShadow = true; mesh.userData.lot = lot; const grp = new THREE.Group(); grp.add(mesh); grp.userData.lot = lot;
    if (m.lines.length) { const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.Float32BufferAttribute(m.lines, 3)); const l = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: '#5b4a3a' })); l.raycast = () => {}; grp.add(l); }
    if (lot.rect && !lot.rect.auto) { const seg = []; for (let i = 0; i < 4; i++) drapeSeg(m.outline[i], m.outline[(i + 1) % 4], seg, 0.25); const l = fat(seg, m.trimmed ? '#c0392b' : '#d98a2b', 0.12); grp.add(l); }
    return grp; };
  function redraw() {
    for (const L of S.layers.filter(l => l.lot)) S.lotStyle[L.id] = { color: L.color, visible: L.visible, opacity: L.opacity };
    S.layers.filter(l => l.lot).forEach(removeLayer);
    if (!S.lots.length || !S.meta) { deselectMass(); renderList(); renderKey(); dirty(); return; }
    const env = new THREE.Group(), bSeg = [], sSeg = [], col = st('lotmass').color, masses = new THREE.Group(); masses.name = 'Complying mass';
    for (const lot of S.lots) { if (lot.hidden) { lot.result = null; continue; }
      const ring = local(lot), n = ring.length; for (let i = 0; i < n; i++) drapeSeg(ring[i], ring[(i + 1) % n], bSeg, 0.2);
      const r = lot._r = buildLot(lot); lot.result = r; if (!r.ok) continue;
      const cls = edgesOf(lot), R = lot.rules, offs = cls.map(cn => num(R[{ front: 'sbFront', side: 'sbSide', rear: 'sbRear' }[cn]]) || 0);
      if (offs.some(o => o > 0)) { const ins = insetRing(ring, offs); for (let i = 0; i < ins.length; i++) { const a = ins[i], b = ins[(i + 1) % ins.length], L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (L < 0.05) continue; for (let t = 0; t < L; t += 1.7) { const t1 = Math.min(L, t + 1.0); drapeSeg([a[0] + (b[0] - a[0]) * t / L, a[1] + (b[1] - a[1]) * t / L], [a[0] + (b[0] - a[0]) * t1 / L, a[1] + (b[1] - a[1]) * t1 / L], sSeg, 0.22); } } }
      const eg = new THREE.BufferGeometry(); eg.setAttribute('position', new THREE.Float32BufferAttribute(r.env.pos, 3)); eg.setIndex(r.env.idx); eg.computeVertexNormals();
      const shell = new THREE.Mesh(eg, new THREE.MeshBasicMaterial({ color: st('lotenv').color, transparent: true, opacity: 0.12, depthWrite: false, side: THREE.DoubleSide })); shell.raycast = () => {}; shell.userData.envShell = true;
      const wg = new THREE.BufferGeometry(); wg.setAttribute('position', new THREE.Float32BufferAttribute(r.env.wpos, 3)); wg.setIndex(r.env.widx); const walls = new THREE.Mesh(wg, shell.material); walls.raycast = () => {}; walls.userData.envShell = true;
      const og = new THREE.BufferGeometry(); og.setAttribute('position', new THREE.Float32BufferAttribute(r.env.outline, 3)); const ed = new THREE.LineSegments(og, new THREE.LineBasicMaterial({ color: st('lotenv').color, transparent: true, opacity: 0.75 })); ed.raycast = () => {}; env.add(shell, walls, ed);
      if (lot.noMass) { lot.result = { ...r, ok: false, off: true, why: 'building removed (restore it in the Select tool)' }; continue; }
      const m = massOf(lot, r); lot.result = { ...r, ...m, ok: !!m.ok, why: m.why }; if (m.ok) masses.add(massMesh(lot, m, col));
    }
    // each overlay is a layer of its own: show or hide, colour and opacity in the Layers list, kept between rebuilds
    const add = (id, name, obj, keyLabel, keyLine) => { if (!obj) return; const y = st(id); obj.visible = y.visible; world.add(obj); const L = { id, name, kind: 'lotov', lot: true, object: obj, color: y.color, visible: y.visible, opacity: y.opacity, keyLabel, keyLine, note: 'as entered' }; if (id === 'lotmass') { L.kind = 'proposal'; L.inner = obj; L.raw = obj; L.up = 'y'; L.unit = 1; L.note = 'rules as entered'; } S.layers.push(L); C.applyStyle?.(L); return L; };
    if (bSeg.length) add('lotbnd', 'Proposed lot boundaries', fat(bSeg, st('lotbnd').color, 0.22), 'Proposed lot boundary', true);
    if (sSeg.length) add('lotsb', 'Setback lines', fat(sSeg, st('lotsb').color, 0.16), 'Setback line (as entered)', true);
    if (env.children.length) add('lotenv', 'Permitted envelopes', env, 'Permitted envelope: height, recession planes, setbacks (as entered)');
    G.env = env; G.masses = masses.children.length ? masses : null;
    if (G.masses) add('lotmass', 'Complying mass (lots)', masses);
    if (S.massSel && !S.lots.includes(S.massSel)) deselectMass(); else if (S.massSel) { placeProxy(S.massSel); syncMassUI(); recolour(); }
    renderLayers(); renderList(); renderKey(); dirty();
  }
  // Rebuild one lot's building only (while dragging): the envelope is kept from the last full rebuild.
  function updateMass(lot) {
    const r = lot._r; if (!r || !r.ok || !G.masses) return; const old = G.masses.children.find(g => g.userData.lot === lot); if (old) { old.removeFromParent(); old.traverse(o => { o.geometry?.dispose?.(); o.material?.dispose?.(); }); }
    const m = massOf(lot, r); lot.result = { ...r, ...m, ok: !!m.ok, why: m.why }; if (m.ok) G.masses.add(massMesh(lot, m, S.layers.find(l => l.id === 'lotmass')?.color || st('lotmass').color));
    renderList(); syncMassUI(); dirty();
  }

  // ------------------------------------------------------------ select, move, rotate and resize a lot's building
  const proxy = new THREE.Object3D(); world.add(proxy); let massMode = 'translate';
  function placeProxy(lot) { const R = lot.rect; if (!R) return; proxy.position.set(R.cx, gAt(R.cx, R.cy), -R.cy); proxy.rotation.set(0, R.ang, 0); proxy.scale.set(R.w, 1, R.d); proxy.updateMatrixWorld(); }
  function setMassMode(m) { massMode = m; C.gizmo.setMode(m); C.gizmo.setSpace(m === 'translate' ? 'world' : 'local'); C.gizmo.showY = m === 'rotate'; C.gizmo.showX = m !== 'rotate'; C.gizmo.showZ = m !== 'rotate'; document.querySelectorAll('[data-mmode]').forEach(b => b.classList.toggle('on', b.dataset.mmode === m)); dirty(); }
  function selectMass(lot) {
    if (!lot || !lot.rect) return; C.select(null); S.massSel = lot; if (lot.rect.auto) lot.rect = { ...lot.rect }; placeProxy(lot); C.gizmo.attach(proxy); setMassMode(massMode);
    $('massEdit').hidden = false; $('massName').textContent = lot.name; syncMassUI(); recolour(); }
  function deselectMass() { if (!S.massSel) return; S.massSel = null; C.gizmo.detach(); $('massEdit').hidden = true; C.gizmo.setSpace('world'); recolour(); dirty(); }
  const recolour = () => { if (!G.masses) return; const col = S.layers.find(l => l.id === 'lotmass')?.color || st('lotmass').color; G.masses.children.forEach(g => g.children[0]?.material?.color?.set(g.userData.lot === S.massSel ? '#e0663a' : col)); dirty(); };
  function syncMassUI() { const lot = S.massSel; if (!lot || !lot.rect) return; const R = lot.rect, r = lot.result || {};
    $('mW').value = R.w.toFixed(1); $('mD').value = R.d.toFixed(1); $('mRot').value = ((((90 - R.ang * 180 / Math.PI) % 360) + 360) % 360).toFixed(1);
    $('massInfo').textContent = !r.ok ? (r.why || 'Not built.') : `${r.typology}: ${fmt(r.footprint)} m² footprint, ${r.storeys} storey${r.storeys === 1 ? '' : 's'}, ${fmt(r.gfa)} m² GFA${r.units > 1 ? `, ${r.units} units` : ''}.${r.trimmed ? ' Trimmed where it crosses a setback or the envelope (red outline).' : ''}${r.overCov ? ' Over the coverage entered.' : ''}${R.auto ? ' Placed automatically.' : ' Placed by hand.'}`; }
  let pend = 0;
  C.gizmo.addEventListener('objectChange', () => { const lot = S.massSel; if (!lot) return;
    proxy.rotation.x = 0; proxy.rotation.z = 0; proxy.scale.y = 1; proxy.scale.x = Math.max(3, proxy.scale.x); proxy.scale.z = Math.max(3, proxy.scale.z); proxy.position.y = gAt(proxy.position.x, -proxy.position.z);
    lot.rect = { cx: proxy.position.x, cy: -proxy.position.z, ang: proxy.rotation.y, w: proxy.scale.x, d: proxy.scale.z, auto: false };
    if (!pend) pend = requestAnimationFrame(() => { pend = 0; updateMass(lot); }); });
  C.gizmo.addEventListener('dragging-changed', e => { if (!e.value && S.massSel) { placeProxy(S.massSel); redraw(); } });
  document.querySelectorAll('[data-mmode]').forEach(b => b.onclick = () => setMassMode(b.dataset.mmode));
  const fromUI = () => { const lot = S.massSel; if (!lot) return; const R = lot.rect; lot.rect = { ...R, w: Math.max(3, +$('mW').value || R.w), d: Math.max(3, +$('mD').value || R.d), ang: (90 - (+$('mRot').value || 0)) * Math.PI / 180, auto: false }; placeProxy(lot); redraw(); };
  ['mW', 'mD', 'mRot'].forEach(id => $(id).onchange = fromUI);
  $('mAuto').onclick = () => { const lot = S.massSel; if (!lot) return; lot.rect = null; redraw(); if (lot.rect) { placeProxy(lot); syncMassUI(); } };
  $('mDone').onclick = () => deselectMass();
  function removeMass(lot) { if (!lot) return; if (S.massSel === lot) deselectMass(); lot.noMass = true; redraw(); listSel(); toast(`Building on ${lot.name} removed. Restore it from the Select tool.`, 5000); }
  function restoreMass(lot) { lot.noMass = false; redraw(); listSel(); }
  $('mDel').onclick = () => removeMass(S.massSel);
  S.onSelectProposal = () => deselectMass();
  window.addEventListener('keydown', e => { if (!S.massSel || /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return; const k = e.key.toLowerCase(); if (k === 'delete' || k === 'backspace') { e.preventDefault(); removeMass(S.massSel); } else if (k === 'escape') deselectMass(); else if (k === 'g') setMassMode('translate'); else if (k === 'r') setMassMode('rotate'); else if (k === 's') setMassMode('scale'); });

  // ------------------------------------------------------------ line the lots up with LINZ: two clicks, a lot corner then the matching title corner
  let align = null, undo = null;
  const nearestVertex = (pts, x, y, tol) => { let best = null, bd = tol; for (const p of pts) { const d = Math.hypot(p[0] - x, p[1] - y); if (d < bd) { bd = d; best = p; } } return best; };
  $('lotAlign').onclick = () => { if (!S.lots.length) return; align = { stage: 1 }; deselectMass(); toast('Click a corner of your lot boundary (it snaps to the nearest corner within 5 m). Esc to cancel.', 12000); };
  $('lotAlignUndo').onclick = () => { if (!undo) return; for (const l of S.lots) l.ring = l.ring.map(p => [p[0] - undo[0], p[1] - undo[1]]); for (const l of S.lots) if (l.rect) { l.rect.cx -= undo[0]; l.rect.cy -= undo[1]; } undo = null; $('lotAlignUndo').hidden = true; S.lots.forEach(q => { if (!q.edgesManual) q.edges = null; }); redraw(); toast('Lots moved back.', 4000); };
  window.addEventListener('keydown', e => { if (align && e.key === 'Escape') { align = null; toast('Alignment cancelled.', 3000); } });
  S.pickHook = (ev) => {
    if (align) { const gl = S.layers.find(l => l.id === 'ground'), h = gl && C.pick(ev, [gl.object]); if (!h) return true; const x = h.point.x, y = -h.point.z;
      if (align.stage === 1) { const pts = S.lots.flatMap(l => local(l)), v = nearestVertex(pts, x, y, 5) || [x, y]; align = { stage: 2, from: v }; toast('Now click the matching LINZ title corner (snaps within 5 m).', 12000); return true; }
      const tv = []; for (const t of S.shp.titles || []) for (const r of t.rings) for (let k = 0; k < r.length; k += 2) { const tx = r[k] - S.origin[0], ty = r[k + 1] - S.origin[1]; if (Math.abs(tx - x) < 6 && Math.abs(ty - y) < 6) tv.push([tx, ty]); }
      const to = nearestVertex(tv, x, y, 5) || [x, y], dx = to[0] - align.from[0], dy = to[1] - align.from[1]; align = null;
      for (const l of S.lots) l.ring = l.ring.map(p => [p[0] + dx, p[1] + dy]); for (const l of S.lots) if (l.rect) { l.rect.cx += dx; l.rect.cy += dy; } undo = [dx, dy]; $('lotAlignUndo').hidden = false;
      S.lots.forEach(q => { if (!q.edgesManual) q.edges = null; }); redraw(); toast(`Lots moved ${Math.hypot(dx, dy).toFixed(2)} m (${dx >= 0 ? 'east' : 'west'} ${Math.abs(dx).toFixed(2)} m, ${dy >= 0 ? 'north' : 'south'} ${Math.abs(dy).toFixed(2)} m)${tv.length ? '' : '. No title corner was within 5 m, so it went to the point you clicked'}.`, 10000); return true; }
    if (G.masses && G.masses.visible) { const h = C.pick(ev, [G.masses]); if (h) { let o = h.object; while (o && !o.userData.lot) o = o.parent; if (o) { selectMass(o.userData.lot); return true; } } }
    return false; };

  // ------------------------------------------------------------ list and figures
  const fmt = (v, d = 0) => v == null ? '–' : v.toLocaleString('en-NZ', { maximumFractionDigits: d, minimumFractionDigits: d });
  function renderList() {
    const box = $('lotList'); box.replaceChildren(); $('lotNone').hidden = !!S.lots.length; $('lotTools').hidden = !S.lots.length; S.lotShut = S.lotShut || {};
    const sets = [...new Set(S.lots.map(l => l.set || 'Imported lots'))];
    for (const name of sets) { const mine = S.lots.filter(l => (l.set || 'Imported lots') === name), shown = mine.some(l => !l.hidden);
      const v = el('input', { type: 'checkbox', checked: shown, title: 'Show or hide this set' }); v.onchange = () => { mine.forEach(l => { l.hidden = !v.checked; }); if (S.massSel && S.massSel.hidden) deselectMass(); S.lots.forEach(q => { if (!q.edgesManual) q.edges = null; }); redraw(); };
      const nm = el('span', { className: 'lname', textContent: name, style: 'font-weight:600;cursor:pointer', title: 'Fold or unfold' }); nm.onclick = () => { S.lotShut[name] = !S.lotShut[name]; renderList(); };
      const ru = el('button', { textContent: 'Rules', title: 'Rules and massing for every lot in this set', style: 'flex:none' }); ru.onclick = () => openDlg(null, name);
      const x = el('button', { className: 'x', textContent: '×', title: 'Remove this set' }); x.onclick = () => { for (const l of mine) S.lots.splice(S.lots.indexOf(l), 1); if (S.massSel && !S.lots.includes(S.massSel)) deselectMass(); S.lots.forEach(q => { if (!q.edgesManual) q.edges = null; }); redraw(); };
      box.append(el('div', { className: 'layer' }, v, nm, el('span', { className: 'note', textContent: `${mine.filter(l => l.type === 'lot').length} lots` }), ru, x));
      if (S.lotShut[name]) continue;
      for (const lot of mine) { const n2 = el('input', { type: 'text', value: lot.name, style: 'flex:1;min-width:0;border:none;background:none;padding:0 0 0 18px' }); n2.onchange = () => { lot.name = n2.value; renderList(); };
        const ty = el('select', { style: 'flex:none;width:96px', title: 'Building: gets an envelope and a building. Road or access: lots beside it treat that boundary as their front. Parent site: the whole site around the lots, not built on.' }, el('option', { value: 'lot', textContent: 'Building' }), el('option', { value: 'road', textContent: 'Road / access' }), el('option', { value: 'parent', textContent: 'Parent site' })); ty.value = lot.type; ty.onchange = () => { lot.type = ty.value; S.lots.forEach(q => { if (!q.edgesManual) q.edges = null; }); redraw(); };
        const ed = el('button', { textContent: 'Rules', style: 'flex:none' }); ed.onclick = () => openDlg(lot); ed.disabled = lot.type !== 'lot';
        const x2 = el('button', { className: 'x', textContent: '×' }); x2.onclick = () => { S.lots.splice(S.lots.indexOf(lot), 1); if (S.massSel === lot) deselectMass(); S.lots.forEach(q => { if (!q.edgesManual) q.edges = null; }); redraw(); };
        box.append(el('div', { className: 'layer' }, n2, ty, ed, x2)); } }
    const t = $('lotStats'); t.replaceChildren(); const rows = S.lots.filter(l => l.result);
    if (rows.length) { const th = el('tr', {}, ...['Lot', 'Area', 'Footprint', 'Cover', 'GFA', 'FAR', 'Floors', 'Height'].map(h => el('th', { textContent: h }))); t.append(th);
      for (const l of rows) { const r = l.result; t.append(el('tr', {}, ...(r.road || r.parent ? [l.name, fmt(r.lotArea), r.road ? 'road / access' : 'parent site', '', '', '', '', ''] : !r.ok ? [l.name, fmt(r.lotArea), r.why || 'not built', '', '', '', '', ''] : [l.name, fmt(r.lotArea), fmt(r.footprint), fmt(r.coverage, 1) + '%' + (r.overCov ? ' !' : ''), fmt(r.gfa), fmt(r.far, 2), String(r.storeys), fmt(r.height, 1) + ' m']).map((v, i) => el('td', { textContent: v, style: i ? 'text-align:right' : '' })))); }
      const ok = rows.filter(l => l.result.ok); if (ok.length > 1) t.append(el('tr', {}, ...['Total', fmt(ok.reduce((a, l) => a + l.result.lotArea, 0)), fmt(ok.reduce((a, l) => a + l.result.footprint, 0)), '', fmt(ok.reduce((a, l) => a + l.result.gfa, 0)), '', '', ''].map((v, i) => el('td', { textContent: v, style: 'font-weight:600' + (i ? ';text-align:right' : '') })))); }
  }

  // ------------------------------------------------------------ import
  async function importDxf(file) {
    if (!S.meta) return toast('Load a context first, then import the boundaries.', 6000);
    try {
      await busy('Reading the DXF…'); const d = parseDxf(await file.text()); if (!d.rings.length) throw new Error(d.openCount ? 'no closed outlines found. Lots must be closed polylines, or lines that join end to end on one layer' : 'no polylines or lines found in the drawing');
      const uSel = $('lotUnit').value, big = d.rings.some(r => r.pts.some(p => Math.abs(p[0]) > 2.5e7 || Math.abs(p[1]) > 2.5e7)), sc = uSel === 'mm' || (uSel === 'auto' && (d.units === 4 || big)) ? 0.001 : 1;
      let cx = 0, cy = 0, m = 0; for (const r of d.rings) for (const p of r.pts) { cx += p[0] * sc; cy += p[1] * sc; m++; } cx /= m; cy /= m;
      const cSel = $('lotCrs').value, isN = cx > 1.0e6 && cx < 2.2e6 && cy > 4.6e6 && cy < 6.3e6, isM = cx > 2.5e5 && cx < 5.5e5 && cy > 5.5e5 && cy < 1.1e6, crs = cSel !== 'auto' ? cSel : isN ? 'nztm' : isM ? 'eden' : null;
      if (!crs) throw new Error(`the drawing is centred on ${Math.round(cx).toLocaleString('en-NZ')} E, ${Math.round(cy).toLocaleString('en-NZ')} N, which is neither NZTM2000 nor Mount Eden 2000. It may be on a drawing origin: export it in survey coordinates`);
      const conv = (p) => { const E = p[0] * sc, N = p[1] * sc; if (crs === 'nztm') return [E, N]; const g = tmToLatLon(E, N, MOUNT_EDEN); return C.latLonToNztm(g.lat, g.lon); };
      const ext = S.meta.extent_m, inScene = (p) => p[0] > S.origin[0] - 50 && p[1] > S.origin[1] - 50 && p[0] < S.origin[0] + ext[0] + 50 && p[1] < S.origin[1] + ext[1] + 50;
      const layers = [...new Set(d.rings.map(r => r.layer))], base = file.name.replace(/\.dxf$/i, ''), setOf = (lay) => layers.length > 1 ? `${base} · ${lay}` : base, fresh = []; let added = 0, outside = 0, tiny = 0; const labels = d.labels.map(l => ({ p: conv([l.x, l.y]), text: l.text })), rules = S.lots[0] ? { ...S.lots[0].rules } : { ...RULE_DEFAULTS, ...(S.lotRules || {}) };
      for (const r of d.rings) { const ring = r.pts.map(conv).filter((p, i, a) => i === 0 || Math.hypot(p[0] - a[i - 1][0], p[1] - a[i - 1][1]) > 0.005); if (ring.length > 3 && Math.hypot(ring[0][0] - ring[ring.length - 1][0], ring[0][1] - ring[ring.length - 1][1]) < 0.005) ring.pop();
        const A = Math.abs(ringArea(ring)); if (ring.length < 3 || A < 20) { tiny++; continue; } if (!ring.every(inScene)) { outside++; continue; }
        if (S.lots.some(q => q.set === setOf(r.layer) && Math.abs(Math.abs(ringArea(q.ring)) - A) < 0.05 && Math.hypot(centroid(q.ring)[0] - centroid(ring)[0], centroid(q.ring)[1] - centroid(ring)[1]) < 0.05)) continue;      // same outline already in this set
        const lab = labels.filter(l => pip(ring, l.p[0], l.p[1])).sort((a, b) => a.text.length - b.text.length)[0];
        const L = { name: lab ? lab.text.slice(0, 40) : `Lot ${S.lots.length + 1}`, layer: r.layer, set: setOf(r.layer), ring, type: 'lot', edges: null, edgesManual: false, rules: { ...rules } }; S.lots.push(L); fresh.push(L); added++; }
      // an outline that contains other lots of the same set is the parent site: kept, but not built on (change its type to build on it)
      const parents = fresh.filter(a => fresh.some(b => b !== a && b.set === a.set && pip(a.ring, ...centroid(b.ring)) && Math.abs(ringArea(a.ring)) > Math.abs(ringArea(b.ring)) * 1.5)); for (const p of parents) p.type = 'parent';
      S.lots.forEach(q => { if (!q.edgesManual) q.edges = null; });
      if (added <= 0) throw new Error(outside ? `${outside} outline(s) read as ${crs === 'eden' ? 'Mount Eden 2000' : 'NZTM2000'}, but none fall inside this model. Check the coordinate system and that the model covers the site` : 'no usable lot outlines found');
      redraw(); C.tab('props');
      toast(`${added - parents.length} lot${added - parents.length === 1 ? '' : 's'} imported from ${file.name}, read as ${crs === 'eden' ? 'Mount Eden 2000' : 'NZTM2000'}${sc !== 1 ? ' in millimetres' : ''}.${layers.length > 1 ? ` Grouped by DXF layer into ${layers.length} sets.` : ''}${parents.length ? ` ${parents.length} outline(s) around other lots set as parent site (not built on).` : ''}${outside ? ` ${outside} outline(s) outside the model skipped.` : ''}${tiny ? ` ${tiny} under 20 m² skipped.` : ''} ${num(S.lots[0].rules.maxH) ? '' : 'Open Rules to enter the height limit and other standards from the plan.'}`, 12000);
      if (!num(S.lots[0].rules.maxH)) openDlg(null);
    } catch (e) { toast('Could not import the boundaries: ' + (e.message || e), 11000); } finally { await busy(''); }
  }
  $('lotImport').onclick = () => $('lotFile').click(); $('lotFile').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (f) await importDxf(f); };
  $('lotRulesAll').onclick = () => openDlg(null); $('lotClear').onclick = () => { S.lots.length = 0; redraw(); };

  // ------------------------------------------------------------ rules dialog
  const FIELDS = ['typology', 'depthMin', 'depthMax', 'widthMax', 'unitW', 'maxH', 'rpH', 'rpA', 'sbFront', 'sbSide', 'sbRear', 'coverage', 'far', 'storeys', 'floorH', 'splitStep'], CHECKS = ['rpFront', 'rpSide', 'rpRear', 'split'];
  const setForm = (R) => { for (const f of FIELDS) $('lr_' + f).value = R[f] ?? (f === 'typology' ? 'house' : ''); typeHints(); for (const f of CHECKS) $('lr_' + f).checked = !!R[f]; };
  const getForm = () => { const R = {}; for (const f of FIELDS) R[f] = $('lr_' + f).value.trim(); for (const f of CHECKS) R[f] = $('lr_' + f).checked; return R; };
  function typeHints() { const t = TYPES[$('lr_typology').value] || TYPES.house; $('lr_depthMin').placeholder = t.dmin; $('lr_depthMax').placeholder = t.dmax; $('lr_widthMax').placeholder = t.wmax; $('lr_unitW').placeholder = t.unit > 0 ? t.unit : '–'; $('lr_unitRow').hidden = $('lr_typology').value !== 'terrace'; }
  $('lr_typology').onchange = typeHints;
  function drawPlan() {
    const svg = $('lotPlan'); svg.replaceChildren(); $('lotPlanNote').textContent = dlgLot ? 'Click a boundary to change it: front (red), side (blue), rear (green). North is up.' : 'Rules apply to every lot. To set which boundaries are front, side and rear, open Rules on a single lot.'; svg.style.display = dlgLot ? '' : 'none'; if (!dlgLot) return;
    const r = dlgLot.ring; let x0 = 1e12, y0 = 1e12, x1 = -1e12, y1 = -1e12; for (const p of r) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
    const W = 280, Hh = 200, s = Math.min((W - 30) / Math.max(1, x1 - x0), (Hh - 30) / Math.max(1, y1 - y0)), X = (p) => 15 + (p[0] - x0) * s + ((W - 30) - (x1 - x0) * s) / 2, Y = (p) => Hh - 15 - (p[1] - y0) * s - ((Hh - 30) - (y1 - y0) * s) / 2, NS = 'http://www.w3.org/2000/svg';
    const pg = document.createElementNS(NS, 'polygon'); pg.setAttribute('points', r.map(p => X(p) + ',' + Y(p)).join(' ')); pg.setAttribute('fill', '#eeece6'); svg.append(pg);
    r.forEach((p, i) => { const q = r[(i + 1) % r.length], ln = document.createElementNS(NS, 'line'); ln.setAttribute('x1', X(p)); ln.setAttribute('y1', Y(p)); ln.setAttribute('x2', X(q)); ln.setAttribute('y2', Y(q)); ln.setAttribute('stroke', CLS_COL[dlgEdges[i]]); ln.setAttribute('stroke-width', 5); ln.setAttribute('stroke-linecap', 'round'); ln.style.cursor = 'pointer';
      const tt = document.createElementNS(NS, 'title'); tt.textContent = `${dlgEdges[i]}, ${Math.hypot(q[0] - p[0], q[1] - p[1]).toFixed(1)} m`; ln.append(tt); ln.onclick = () => { dlgEdges[i] = CLS[(CLS.indexOf(dlgEdges[i]) + 1) % 3]; drawPlan(); }; svg.append(ln); });
  }
  function fillPresets() { const s = $('lotPreset'); s.replaceChildren(el('option', { value: '', textContent: 'Saved rule sets…' })); for (const k of Object.keys(presets()).sort()) s.append(el('option', { value: k, textContent: k })); }
  let dlgSet = null;
  function openDlg(lot, set = null) { if (!S.lots.length) return; dlgLot = lot; dlgSet = lot ? null : set; dlgEdges = lot ? edgesOf(lot).slice() : null; $('lotDlgTitle').textContent = lot ? `Rules and massing: ${lot.name}` : set ? `Rules and massing: ${set}` : 'Rules and massing: all lots'; setForm((lot || S.lots.find(l => !set || l.set === set) || S.lots[0]).rules); $('lr_all').checked = !lot; $('lr_allRow').hidden = !lot; fillPresets(); drawPlan(); $('lotDlg').hidden = false; }
  $('lotPreset').onchange = e => { const p = presets()[e.target.value]; if (p) { setForm({ ...RULE_DEFAULTS, ...p }); $('lotPresetName').value = e.target.value; } };
  $('lotPresetSave').onclick = () => { const n = $('lotPresetName').value.trim(); if (!n) return toast('Name the rule set first, e.g. the plan and zone.', 5000); const all = presets(); all[n] = getForm(); try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* storage unavailable */ } fillPresets(); $('lotPreset').value = n; toast(`Rule set "${n}" saved on this computer.`, 4000); };
  $('lotPresetDel').onclick = () => { const n = $('lotPreset').value; if (!n) return; const all = presets(); delete all[n]; try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* storage unavailable */ } fillPresets(); };
  $('lotDlgCancel').onclick = () => { $('lotDlg').hidden = true; };
  $('lotDlgOk').onclick = async () => { const R = getForm(); if (!(num(R.maxH) > 0)) return toast('Enter the maximum height from the plan.', 5000); if ((num(R.rpH) == null) !== (num(R.rpA) == null)) return toast('Enter both the recession plane height and angle, or neither.', 6000);
    const targets = dlgLot && !$('lr_all').checked ? [dlgLot] : dlgSet ? S.lots.filter(l => l.set === dlgSet) : S.lots; for (const l of targets) { l.rules = { ...R }; if (!l.rect || l.rect.auto) l.rect = null; } S.lotRules = { ...R }; if (dlgLot) { dlgLot.edges = dlgEdges.slice(); dlgLot.edgesManual = true; }
    $('lotDlg').hidden = true; await busy('Building the envelopes and complying mass…'); try { redraw(); } finally { await busy(''); }
    const bad = S.lots.filter(l => l.result && !l.result.ok && !l.result.road); if (bad.length) toast(`${bad.length} lot(s) could not be built: ${bad[0].name}: ${bad[0].result.why}.`, 8000); };

  // ------------------------------------------------------------ hooks: key, context rebuild, project files
  const prevCtx = S.onContext; S.onContext = () => { prevCtx?.(); if (S.lots.length) { S.lots.forEach(q => { if (!q.edgesManual) q.edges = null; }); redraw(); } };
  const snapshot = () => ({ lots: S.lots.map(l => ({ name: l.name, layer: l.layer, ring: l.ring, type: l.type, edges: l.edges, edgesManual: l.edgesManual, rules: l.rules, rect: l.rect && !l.rect.auto ? l.rect : null, set: l.set, hidden: !!l.hidden, noMass: !!l.noMass })), style: Object.fromEntries(S.layers.filter(l => l.lot).map(L => [L.id, { color: L.color, visible: L.visible, opacity: L.opacity }])) });
  const clear = () => { deselectMass(); S.lots.length = 0; redraw(); };
  const restore = (P) => { S.lots.length = 0; S.lotStyle = { ...(P && P.style || {}) }; if (P && P.massColor) S.lotStyle.lotmass = { ...(S.lotStyle.lotmass || {}), color: P.massColor, visible: P.massVisible !== false }; if (!P || !P.lots) { redraw(); return; } for (const l of P.lots) S.lots.push({ set: 'Imported lots', ...l, rules: { ...RULE_DEFAULTS, ...l.rules } }); redraw(); };
  renderList();
  function listSel() { const box = $('selList'); if (!box) return; box.replaceChildren();
    for (const l of S.lots.filter(q => q.result?.ok)) { const b = el('button', { textContent: `Building on ${l.name}` }); b.onclick = () => selectMass(l); box.append(b); }
    for (const L of S.layers.filter(q => q.kind === 'proposal' && !q.lot)) { const b = el('button', { textContent: L.name + (L.visible ? '' : ' (hidden)'), title: L.visible ? 'Select' : 'Show and select' }); b.onclick = () => { if (!L.visible) C.showLayer(L); C.select(L); }; box.append(b); }
    if (!box.children.length) box.append(el('p', { className: 'hint', textContent: 'Nothing to select yet: import lots or add a building model.' }));
    const off = S.lots.filter(q => q.noMass && !q.hidden && q.type !== 'road' && q.type !== 'parent'); $('lotOffBox').hidden = !off.length; const ob = $('lotOff'); ob.replaceChildren();
    for (const l of off) { const b = el('button', { textContent: 'Restore', style: 'flex:none' }); b.onclick = () => restoreMass(l); ob.append(el('div', { className: 'layer' }, el('span', { className: 'lname', textContent: `Building on ${l.name}` }), b)); } }
  S.onTool = (n) => { if (n === 'select') listSel(); };
  return { importDxf, redraw, snapshot, clear, restore, buildLot, openDlg, selectMass, deselectMass, listSel };
}
