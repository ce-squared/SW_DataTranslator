// Minimal .shp polygon reader (types 5, 15, 25). Returns [{rings: [Float64Array [x, y, ...]]}] in the file's coordinates.
export function readShp(buf, dbfRows) {
  const dv = new DataView(buf); if (dv.getInt32(0, false) !== 9994) throw new Error('Not a shapefile (.shp)');
  const type = dv.getInt32(32, true); if (![5, 15, 25].includes(type)) throw new Error('Only polygon shapefiles are supported');
  const polys = []; let o = 100, sx = 0, sy = 0, np = 0, rec = -1;
  while (o + 8 <= buf.byteLength) {
    const len = dv.getInt32(o + 4, false) * 2; o += 8; rec++; const t = dv.getInt32(o, true);
    if (t === 5 || t === 15 || t === 25) {
      const nPart = dv.getInt32(o + 36, true), nPt = dv.getInt32(o + 40, true), ps = o + 44, pt = ps + 4 * nPart, rings = [];
      for (let k = 0; k < nPart; k++) { const a = dv.getInt32(ps + 4 * k, true), b = k + 1 < nPart ? dv.getInt32(ps + 4 * k + 4, true) : nPt, r = new Float64Array((b - a) * 2); for (let i = a; i < b; i++) { r[(i - a) * 2] = dv.getFloat64(pt + 16 * i, true); r[(i - a) * 2 + 1] = dv.getFloat64(pt + 16 * i + 8, true); sx += r[(i - a) * 2]; sy += r[(i - a) * 2 + 1]; np++; } rings.push(r); }
      polys.push({ rings, attrs: dbfRows ? dbfRows[rec] || {} : {} });
    }
    o += len;
  }
  return { polys, isLatLon: np > 0 && Math.abs(sx / np) <= 180 && Math.abs(sy / np) <= 90 };
}
