// opentype.js reads a font's character map in formats 0, 4, 12 and 14 only,
// and refuses the whole font otherwise.  Silom and Noteworthy, which come with
// macOS, have theirs in format 6: a plain run of characters.

// The font with any format 6 character map rewritten as format 12, which holds
// the same; the font itself when it has none.
export function withReadableCmap(buffer) {
  const v = new DataView(buffer);
  const tables = v.getUint16(4);
  let cmap = null;
  for (let i = 0; i < tables; i++)
    // "cmap"
    if (v.getUint32(12 + 16 * i) === 0x636d6170)
      cmap = v.getUint32(12 + 16 * i + 8);
  if (cmap == null) return buffer;
  const added = [];
  let end = Math.ceil(buffer.byteLength / 4) * 4;
  for (let i = 0; i < v.getUint16(cmap + 2); i++) {
    const record = cmap + 4 + 8 * i;
    const map = cmap + v.getUint32(record + 4);
    if (v.getUint16(map) !== 6) continue;
    const [language, first, count] = [4, 6, 8].map((o) => v.getUint16(map + o));
    // A group a character: glyph numbers needn't follow on from each other.
    const table = new DataView(new ArrayBuffer(16 + 12 * count));
    table.setUint16(0, 12);
    table.setUint32(4, table.byteLength);
    table.setUint32(8, language);
    table.setUint32(12, count);
    for (let k = 0; k < count; k++) {
      table.setUint32(16 + 12 * k, first + k);
      table.setUint32(20 + 12 * k, first + k);
      table.setUint32(24 + 12 * k, v.getUint16(map + 10 + 2 * k));
    }
    added.push({ record, at: end, table });
    end += table.byteLength;
  }
  if (!added.length) return buffer;
  const out = new Uint8Array(end);
  out.set(new Uint8Array(buffer));
  const w = new DataView(out.buffer);
  for (const { record, at, table } of added) {
    out.set(new Uint8Array(table.buffer), at);
    w.setUint32(record + 4, at - cmap);
  }
  return out.buffer;
}
