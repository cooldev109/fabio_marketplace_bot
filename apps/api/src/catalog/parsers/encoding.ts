import iconv from 'iconv-lite';

/**
 * Decode raw feed bytes to a string.
 *
 * This exists because Brazilian catalogs will have accents and something upstream will
 * be Latin-1 — an ERP exporting from Windows, a spreadsheet saved with default settings,
 * a decades-old system nobody wants to touch. Decoding Latin-1 bytes as UTF-8 does not
 * throw; it silently produces "Refrigera��o", which then gets indexed, embedded, and
 * served to customers. Garbage that ingests quietly is worse than a loud failure.
 *
 * Detection order — declared beats guessed:
 *   1. BOM
 *   2. HTTP Content-Type charset
 *   3. XML declaration / HTML meta charset
 *   4. Strict UTF-8 validation, falling back to Latin-1
 */
export function decodeFeed(buffer: Buffer, contentType?: string): { text: string; encoding: string } {
  const bom = detectBom(buffer);
  if (bom) {
    return { text: iconv.decode(buffer.subarray(bom.length), bom.encoding), encoding: bom.encoding };
  }

  const declared = charsetFromContentType(contentType) ?? charsetFromDeclaration(buffer);
  if (declared && iconv.encodingExists(declared)) {
    return { text: iconv.decode(buffer, declared), encoding: declared };
  }

  // Nothing declared. Try UTF-8 strictly: if the bytes are not valid UTF-8, they are
  // almost certainly Latin-1 (the realistic alternative in this market).
  if (isValidUtf8(buffer)) {
    return { text: buffer.toString('utf8'), encoding: 'utf-8' };
  }

  return { text: iconv.decode(buffer, 'latin1'), encoding: 'latin1' };
}

function detectBom(buf: Buffer): { encoding: string; length: number } | null {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { encoding: 'utf-8', length: 3 };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { encoding: 'utf-16le', length: 2 };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { encoding: 'utf-16be', length: 2 };
  return null;
}

function charsetFromContentType(contentType?: string): string | null {
  const match = contentType?.match(/charset=["']?([\w-]+)/i);
  return match?.[1]?.toLowerCase() ?? null;
}

/** Reads `<?xml ... encoding="iso-8859-1"?>` or an HTML meta charset from the first bytes. */
function charsetFromDeclaration(buf: Buffer): string | null {
  const head = buf.subarray(0, 1024).toString('latin1');
  const xml = head.match(/<\?xml[^>]*encoding=["']([\w-]+)["']/i);
  if (xml?.[1]) return xml[1].toLowerCase();
  const meta = head.match(/<meta[^>]*charset=["']?([\w-]+)/i);
  return meta?.[1]?.toLowerCase() ?? null;
}

/**
 * Node's TextDecoder with fatal:true is the only reliable strict UTF-8 check —
 * buffer.toString('utf8') replaces invalid sequences instead of reporting them, which is
 * precisely the silent corruption this module exists to prevent.
 */
function isValidUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}
