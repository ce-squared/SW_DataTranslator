// Polygons from GeoJSON or Esri JSON (the format ArcGIS feature services return). -> {polys:[{rings, attrs}], isLatLon}
export function readPolyJson(text) {
  const j = typeof text === 'string' ? JSON.parse(text) : text, polys = []; let sx = 0, sy = 0, np = 0;
  const ring = (coords) => { const r = new Float64Array(coords.length * 2); coords.forEach((c, i) => { r[i * 2] = c[0]; r[i * 2 + 1] = c[1]; sx += c[0]; sy += c[1]; np++; }); return r; };
  if (Array.isArray(j.elements)) {                              // OpenStreetMap / Overpass JSON with "out geom"
    const ringLL = (g) => ring(g.map(p => [p.lon, p.lat]));
    for (const e of j.elements) {
      if (e.type === 'way' && e.geometry && e.geometry.length >= 4) polys.push({ rings: [ringLL(e.geometry)], attrs: { ...(e.tags || {}), osm_id: 'w' + e.id } });
      else if (e.type === 'relation' && e.members) { const outer = e.members.filter(m => m.role === 'outer' && m.geometry && m.geometry.length >= 4), inner = e.members.filter(m => m.role === 'inner' && m.geometry && m.geometry.length >= 4); for (const o of outer) polys.push({ rings: [ringLL(o.geometry), ...inner.map(m => ringLL(m.geometry))], attrs: { ...(e.tags || {}), osm_id: 'r' + e.id } }); }
    }
    return { polys, isLatLon: true, osm: true };
  }
  if (j.type === 'FeatureCollection' || j.type === 'Feature') {
    for (const f of (j.features || [j])) { const g = f.geometry; if (!g) continue;
      const parts = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
      for (const p of parts) polys.push({ rings: p.map(ring), attrs: f.properties || {} }); }
  } else if (Array.isArray(j.features)) {                       // Esri JSON
    for (const f of j.features) { const g = f.geometry; if (!g || !g.rings) continue; polys.push({ rings: g.rings.map(ring), attrs: f.attributes || {} }); }
  } else throw new Error('No polygons found in this JSON file');
  return { polys, isLatLon: np > 0 && Math.abs(sx / np) <= 180 && Math.abs(sy / np) <= 90 };
}
