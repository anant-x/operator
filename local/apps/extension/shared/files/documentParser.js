// @ts-check

const CODE_EXTENSIONS = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'java', 'c', 'cpp', 'cc', 'h', 'hpp',
  'cs', 'go', 'rs', 'rb', 'php', 'swift', 'kt', 'sql', 'sh', 'html', 'css', 'json', 'yaml', 'yml', 'xml', 'md',
]);

function decodeXmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function inflateRawBytes(compressedBytes) {
  if (typeof DecompressionStream !== 'undefined') {
    try {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(compressedBytes);
      writer.close();
      const out = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(out);
    } catch {
      // Fall through to Node.js zlib in Node 18
    }
  }
  const { inflateRawSync } = await import('node:zlib');
  return new Uint8Array(inflateRawSync(compressedBytes));
}

export async function extractZipTextEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const entries = new Map();

  let offset = 0;
  while (offset + 30 <= bytes.length) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const method = view.getUint16(offset + 8, true);
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    if (dataStart + compSize > bytes.length) break;

    const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    const rawData = bytes.subarray(dataStart, dataStart + compSize);

    if (name.endsWith('.xml') || name.endsWith('.rels')) {
      try {
        const plain = method === 0 ? rawData : method === 8 ? await inflateRawBytes(rawData) : null;
        if (plain) entries.set(name, decoder.decode(plain));
      } catch {
        // Skip unreadable entry
      }
    }
    offset = dataStart + compSize;
  }
  return entries;
}

/**
 * RFC-4180 compliant CSV parser handling quoted fields, escaped quotes (""),
 * embedded commas, and multi-line cells.
 * @param {string} text
 */
export function parseCsvRfc4180(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = String(text || '');

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field.trim());
    if (row.some((c) => c !== '')) rows.push(row);
  }

  return {
    rowCount: rows.length,
    headers: rows[0] || [],
    rows,
    previewRows: rows.slice(1, 25),
    text: rows.slice(0, 200).map((r) => r.join(' | ')).join('\n'),
  };
}

function extractPdfTextFallback(bytes) {
  const raw = new TextDecoder('latin1').decode(bytes);
  const chunks = [];
  const litRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|'|")/g;
  let m;
  while ((m = litRe.exec(raw)) !== null) {
    const cleaned = m[1]
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, ' ')
      .replace(/\\t/g, ' ')
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\');
    if (cleaned.trim()) chunks.push(cleaned);
    if (chunks.length > 8000) break;
  }
  const text = chunks.join(' ').replace(/\s+/g, ' ').trim();
  if (!text) {
    return 'PDF parsed, but no uncompressed text streams were found (may be Flate-compressed or scanned requiring OCR).';
  }
  return text;
}

export async function parseDocument(filename, inputBytes) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  const ext = String(filename || '').split('.').pop()?.toLowerCase() || 'txt';

  if (ext === 'docx') {
    const entries = await extractZipTextEntries(bytes);
    const docXml = entries.get('word/document.xml') || '';
    const text = decodeXmlEntities(docXml.replace(/<\/w:p>/g, '\n'));
    return {
      filename,
      kind: 'docx',
      text: text.slice(0, 100000),
      summary: `DOCX document (${text.length} chars)`,
      metadata: { entries: entries.size },
    };
  }

  if (ext === 'pptx') {
    const entries = await extractZipTextEntries(bytes);
    const slides = Array.from(entries.entries())
      .filter(([k]) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
    const slideTexts = slides.map(([, xml], i) => `Slide ${i + 1}: ${decodeXmlEntities(xml)}`);
    const text = slideTexts.join('\n\n');
    return {
      filename,
      kind: 'pptx',
      text: text.slice(0, 100000),
      summary: `PPTX presentation (${slides.length} slides)`,
      metadata: { slideCount: slides.length },
    };
  }

  if (ext === 'xlsx') {
    const entries = await extractZipTextEntries(bytes);
    const sharedXml = entries.get('xl/sharedStrings.xml') || '';
    const sharedStrings = Array.from(sharedXml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)).map((m) => decodeXmlEntities(m[1]));
    const sheets = Array.from(entries.entries()).filter(([k]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k));
    const lines = [];
    for (const [name, xml] of sheets) {
      const cells = Array.from(xml.matchAll(/<c([^>]*)>[\s\S]*?<v>([\s\S]*?)<\/v>[\s\S]*?<\/c>/g)).map((m) => {
        const isShared = /t="s"/.test(m[1]);
        return isShared ? sharedStrings[Number(m[2])] ?? m[2] : m[2];
      });
      lines.push(`[${name}] ${cells.slice(0, 500).join(' | ')}`);
    }
    const text = lines.join('\n');
    return {
      filename,
      kind: 'xlsx',
      text: text.slice(0, 100000),
      summary: `XLSX workbook (${sheets.length} sheet(s), ${sharedStrings.length} shared strings)`,
      metadata: { sheetCount: sheets.length },
    };
  }

  if (ext === 'pdf') {
    const text = extractPdfTextFallback(bytes);
    return {
      filename,
      kind: 'pdf',
      text: text.slice(0, 100000),
      summary: `PDF document (${text.length} extracted chars)`,
      metadata: { byteLength: bytes.length },
    };
  }

  const plainText = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (ext === 'csv') {
    const csv = parseCsvRfc4180(plainText);
    return {
      filename,
      kind: 'csv',
      text: csv.text.slice(0, 100000),
      summary: `CSV (${csv.rowCount} rows, ${csv.headers.length} columns)`,
      metadata: { headers: csv.headers, rowCount: csv.rowCount, rows: csv.rows.slice(0, 100) },
    };
  }

  if (CODE_EXTENSIONS.has(ext)) {
    const lineCount = plainText.split(/\r?\n/).length;
    return {
      filename,
      kind: 'code',
      text: plainText.slice(0, 100000),
      summary: `Source code (.${ext}, ${lineCount} lines)`,
      metadata: { language: ext, lineCount },
    };
  }

  return {
    filename,
    kind: 'text',
    text: plainText.slice(0, 100000),
    summary: `Text file (${plainText.length} chars)`,
    metadata: { byteLength: bytes.length },
  };
}

/**
 * Splits a parsed document into overlapping chunks with provenance metadata.
 */
export function chunkDocument(doc, chunkSize = 800, overlap = 120) {
  const text = String(doc?.text || '');
  if (!text) return [];
  const chunks = [];
  let start = 0;
  let idx = 0;
  while (start < text.length) {
    const end = Math.min(text.length, start + chunkSize);
    chunks.push({
      chunkIndex: idx++,
      filename: doc.filename,
      kind: doc.kind,
      courseId: doc.courseId || null,
      officialCourseMaterial: Boolean(doc.officialCourseMaterial),
      url: doc.url || '',
      text: text.slice(start, end),
    });
    if (end >= text.length) break;
    start = Math.max(0, end - overlap);
  }
  return chunks;
}

/**
 * Searchable in-memory document & course knowledge base index.
 */
export class DocumentIndex {
  constructor() {
    this.chunks = [];
  }

  addDocument(doc) {
    const newChunks = chunkDocument(doc);
    this.chunks.push(...newChunks);
    return newChunks.length;
  }

  search(query, options = {}) {
    const terms = String(query || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 1);
    if (!terms.length) return [];

    const limit = options.limit || 8;
    const scored = [];
    for (const c of this.chunks) {
      if (options.courseId && c.courseId !== String(options.courseId)) continue;
      const hay = `${c.filename} ${c.text}`.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (hay.includes(t)) score += 1;
      }
      if (score > 0) {
        scored.push({ ...c, score: score / terms.length });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }
}
