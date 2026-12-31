// A small PDF writer for one A4 document: Helvetica text, lines and JPEG images. Latin letters only.

// Glyph widths of the standard fonts for characters 32 to 126, per 1000 units.
const REGULAR = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975,
  722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333,
  556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
// Punctuation that phones like to type, mapped to plain forms.
const PLAIN: Record<string, string> = { '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"', '\u2013': '-', '\u2014': '-', '\u2026': '...', '\u00a0': ' ', '\u20b9': 'Rs.' };
const plain = (s: string) => s.replace(/[\u2018\u2019\u201c\u201d\u2013\u2014\u2026\u00a0\u20b9]/g, (c) => PLAIN[c]!);

/** Whether this text would print as written. */
export const printable = (s: string) => /^[\x20-\x7e\u00a1-\u00ff\s]*$/.test(plain(s));
export const widthOf = (s: string, size: number, bold = false) =>
  [...plain(s)].reduce((n, c) => n + ((bold ? BOLD : REGULAR)[c.charCodeAt(0) - 32] ?? 556), 0) * size / 1000;

export function wrap(s: string, width: number, size: number, bold = false): string[] {
  const out: string[] = [];
  for (const paragraph of plain(s).split(/\r?\n/)) {
    let line = '';
    for (let word of paragraph.split(/\s+/).filter(Boolean)) {
      while (widthOf(word, size, bold) > width && word.length > 1) { // a word longer than the column is cut
        let n = word.length - 1;
        while (n > 1 && widthOf(word.slice(0, n), size, bold) > width) n--;
        if (line) { out.push(line); line = ''; }
        out.push(word.slice(0, n));
        word = word.slice(n);
      }
      const next = line ? `${line} ${word}` : word;
      if (widthOf(next, size, bold) > width && line) { out.push(line); line = word; } else line = next;
    }
    out.push(line);
  }
  return out;
}

/** Size of a JPEG, or null if it is not one this writer can place. */
export function jpegSize(b: Buffer): { width: number; height: number; channels: number } | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1]!;
    if (marker >= 0xc0 && marker <= 0xc2) {
      const channels = b[i + 9]!;
      return channels === 1 || channels === 3 ? { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7), channels } : null;
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

export class Pdf {
  static WIDTH = 595;
  static HEIGHT = 842;
  private pages: string[][] = [[]];
  private images: { data: Buffer; width: number; height: number; channels: number }[] = [];
  private get page() { return this.pages.at(-1)!; }
  addPage() { this.pages.push([]); }

  /** y is measured from the top of the page. */
  text(x: number, y: number, s: string, { size = 9, bold = false, right = false, grey = 0 } = {}) {
    const clean = plain(s).replace(/[^\x20-\x7e\u00a1-\u00ff]/g, '?');
    const at = right ? x - widthOf(clean, size, bold) : x;
    this.page.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${grey} g ${at.toFixed(2)} ${(Pdf.HEIGHT - y).toFixed(2)} Td (${clean.replace(/[\\()]/g, '\\$&')}) Tj ET`);
  }
  line(x1: number, y1: number, x2: number, y2: number, width = 0.5) {
    this.page.push(`${width} w 0.6 G ${x1} ${Pdf.HEIGHT - y1} m ${x2} ${Pdf.HEIGHT - y2} l S`);
  }
  /** Fits the picture inside the box, keeping its shape. */
  image(data: Buffer, x: number, y: number, maxWidth: number, maxHeight: number) {
    const size = jpegSize(data);
    if (!size) return;
    const scale = Math.min(maxWidth / size.width, maxHeight / size.height);
    this.images.push({ data, ...size });
    this.page.push(`q ${(size.width * scale).toFixed(2)} 0 0 ${(size.height * scale).toFixed(2)} ${x} ${(Pdf.HEIGHT - y - size.height * scale).toFixed(2)} cm /I${this.images.length} Do Q`);
  }
  watermark(s: string) {
    for (const page of this.pages) page.unshift(`BT /F2 110 Tf 0.88 g 0.707 0.707 -0.707 0.707 150 220 Tm (${s}) Tj ET`);
  }

  build(): Buffer {
    const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
    const offsets: number[] = [];
    let length = chunks[0]!.length;
    const push = (b: Buffer) => { chunks.push(b); length += b.length; };
    const object = (n: number, body: string, stream?: Buffer) => {
      offsets[n] = length;
      push(Buffer.from(`${n} 0 obj\n${body}\n`, 'latin1'));
      if (stream) { push(Buffer.from('stream\n')); push(stream); push(Buffer.from('\nendstream\n')); }
      push(Buffer.from('endobj\n'));
    };
    // 1 catalogue, 2 page tree, 3 and 4 fonts, then images, then a page and its contents each.
    const firstImage = 5;
    const firstPage = firstImage + this.images.length;
    const xobjects = this.images.map((_, i) => `/I${i + 1} ${firstImage + i} 0 R`).join(' ');
    object(1, '<< /Type /Catalog /Pages 2 0 R >>');
    object(2, `<< /Type /Pages /Count ${this.pages.length} /Kids [${this.pages.map((_, i) => `${firstPage + i * 2} 0 R`).join(' ')}] >>`);
    object(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    object(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    this.images.forEach((img, i) => object(firstImage + i, `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /${img.channels === 1 ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.data.length} >>`, img.data));
    this.pages.forEach((ops, i) => {
      const content = Buffer.from(ops.join('\n'), 'latin1');
      object(firstPage + i * 2, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${Pdf.WIDTH} ${Pdf.HEIGHT}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << ${xobjects} >> >> /Contents ${firstPage + i * 2 + 1} 0 R >>`);
      object(firstPage + i * 2 + 1, `<< /Length ${content.length} >>`, content);
    });
    const start = length;
    const count = offsets.length;
    push(Buffer.from(`xref\n0 ${count}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`));
    return Buffer.concat(chunks);
  }
}
