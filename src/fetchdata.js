// Data sources for a site, all public and keyless:
//  - OpenTopography catalog API: which LiDAR point-cloud datasets cover a box (WGS84)
//  - OpenTopography bulk store: each dataset's tile index (zipped shapefile with a URL per LAZ tile)
//  - LINZ ArcGIS feature services: NZ Building Outlines and NZ Property Titles, queried by NZTM envelope
import { nztmToLatLon } from './las.js';
import { readShp } from './shp.js';
import { readDbf } from './dbf.js';
import { unzip } from './unzip.js';

export const LINZ = {
  outlines: 'https://services.arcgis.com/xdsHIIxuCWByZiCB/ArcGIS/rest/services/LINZ_NZ_Building_Outlines/FeatureServer/0/query',
  // NZ Property Titles (LDS layer 50804): titled land only, so the road reserve is the gap between titles
  parcels: 'https://services.arcgis.com/xdsHIIxuCWByZiCB/ArcGIS/rest/services/LINZ_NZ_Property_Titles/FeatureServer/0/query',
};
export function bboxWgs(b) {                                   // NZTM box -> lon/lat box
  const c = [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]].map(([e, n]) => nztmToLatLon(e, n));
  return [Math.min(...c.map(p => p.lon)), Math.min(...c.map(p => p.lat)), Math.max(...c.map(p => p.lon)), Math.max(...c.map(p => p.lat))];
}
export function catalogUrl(b) {
  const w = bboxWgs(b);
  return `https://portal.opentopography.org/API/otCatalog?productFormat=PointCloud&minx=${w[0].toFixed(6)}&miny=${w[1].toFixed(6)}&maxx=${w[2].toFixed(6)}&maxy=${w[3].toFixed(6)}&detail=true&outputFormat=json&include_federated=false`;
}
export function parseCatalog(j) {
  return (j.Datasets || []).map(d => d.Dataset || d).map(d => ({ name: d.name, short: d.alternateName, url: d.url, period: d.temporalCoverage || '', end: (d.temporalCoverage || '').split('/').pop().trim() }))
    .filter(d => d.short).sort((a, b) => (b.end || '').localeCompare(a.end || ''));
}
export const tileIndexUrl = (short) => `https://opentopography.s3.sdsc.edu/pc-bulk/${short}/${short}_TileIndex.zip`;
export async function tilesFromIndex(zipBuf, b, latLonToNztm) {
  const files = await unzip(zipBuf), shpName = Object.keys(files).find(k => /\.shp$/i.test(k)); if (!shpName) throw new Error('No shapefile in the tile index');
  const dbfName = Object.keys(files).find(k => k.toLowerCase() === shpName.toLowerCase().replace(/\.shp$/, '.dbf'));
  const ab = (u) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
  const { polys, isLatLon } = readShp(ab(files[shpName]), dbfName ? readDbf(ab(files[dbfName])) : null), out = [];
  for (const p of polys) {
    let x0 = 1e12, y0 = 1e12, x1 = -1e12, y1 = -1e12;
    for (const r of p.rings) for (let k = 0; k < r.length; k += 2) { let e = r[k], n = r[k + 1]; if (isLatLon) [e, n] = latLonToNztm(n, e); x0 = Math.min(x0, e); x1 = Math.max(x1, e); y0 = Math.min(y0, n); y1 = Math.max(y1, n); }
    if (x1 < b[0] || x0 > b[2] || y1 < b[1] || y0 > b[3]) continue;
    const url = Object.values(p.attrs || {}).find(v => typeof v === 'string' && /^https?:\/\/.*\.la[sz]$/i.test(v.trim())); if (url) out.push(url.trim());
  }
  return [...new Set(out)];
}
export const linzQuery = (base, b, offset) => `${base}?where=1%3D1&geometry=${b.map(v => v.toFixed(1)).join('%2C')}&geometryType=esriGeometryEnvelope&inSR=2193&spatialRel=esriSpatialRelIntersects&outFields=*&outSR=2193&f=json&resultOffset=${offset}&resultRecordCount=2000`;
// For people without the desktop app: links that download in a browser (GeoJSON in lon/lat, which the viewer converts)
export const linzGeojsonLink = (base, b) => `${base}?where=1%3D1&geometry=${b.map(v => v.toFixed(1)).join('%2C')}&geometryType=esriGeometryEnvelope&inSR=2193&spatialRel=esriSpatialRelIntersects&outFields=*&f=geojson`;

// OpenStreetMap buildings for the box, via the public Overpass API (lat/lon; the viewer converts to NZTM)
// Public Overpass servers, tried in order. They refuse requests without an identifying User-Agent (the desktop app sends one).
export const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
export function overpassUrl(b, base = OVERPASS[0]) {
  const w = bboxWgs(b), q = `[out:json][timeout:60];(way["building"](${w[1].toFixed(6)},${w[0].toFixed(6)},${w[3].toFixed(6)},${w[2].toFixed(6)});relation["building"](${w[1].toFixed(6)},${w[0].toFixed(6)},${w[3].toFixed(6)},${w[2].toFixed(6)}););out geom;`;
  return base + '?data=' + encodeURIComponent(q);
}
