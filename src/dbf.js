// Minimal .dbf reader: returns one plain object per record (strings trimmed, numbers parsed).
export function readDbf(buf) {
  const dv = new DataView(buf), n = dv.getUint32(4, true), hlen = dv.getUint16(8, true), rlen = dv.getUint16(10, true), fields = [];
  for (let o = 32; o < hlen - 1 && dv.getUint8(o) !== 0x0d; o += 32) {
    let name = ''; for (let k = 0; k < 11; k++) { const c = dv.getUint8(o + k); if (!c) break; name += String.fromCharCode(c); }
    fields.push({ name, type: String.fromCharCode(dv.getUint8(o + 11)), len: dv.getUint8(o + 16) });
  }
  const dec = new TextDecoder('utf-8'), u8 = new Uint8Array(buf), rows = [];
  for (let r = 0; r < n; r++) {
    let o = hlen + r * rlen + 1; const row = {};
    for (const f of fields) { const s = dec.decode(u8.subarray(o, o + f.len)).trim(); row[f.name] = (f.type === 'N' || f.type === 'F') && s !== '' ? Number(s) : s; o += f.len; }
    rows.push(row);
  }
  return rows;
}
