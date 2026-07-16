import { parse as parseCsvSync } from 'csv-parse/sync';
import { XMLParser } from 'fast-xml-parser';
import { FeedError, type StableProduct } from '../types.js';
import { detectDelimiter } from './delimiter.js';
import { decodeFeed } from './encoding.js';

export type FeedFormat = 'csv' | 'xml' | 'json';

/**
 * Field aliases. A merchant's feed will not use our column names, and asking them to
 * rename columns before onboarding is exactly the friction that makes self-service fail
 * (job-description.md §1). Portuguese first — that is the market.
 */
const ALIASES: Record<keyof StableProduct | 'ignore', string[]> = {
  sku: ['sku', 'id', 'codigo', 'código', 'cod', 'ref', 'referencia', 'referência', 'g:id', 'item_id'],
  name: ['name', 'nome', 'title', 'titulo', 'título', 'produto', 'g:title', 'descricao_curta'],
  description: ['description', 'descricao', 'descrição', 'desc', 'detalhes', 'g:description'],
  brand: ['brand', 'marca', 'fabricante', 'g:brand'],
  category: ['category', 'categoria', 'tipo', 'departamento', 'g:product_type', 'g:google_product_category'],
  images: ['image', 'imagem', 'image_link', 'imagens', 'foto', 'g:image_link', 'picture'],
  url: ['url', 'link', 'permalink', 'g:link'],
  attributes: [],
  ignore: [],
};

/**
 * Columns we deliberately drop.
 *
 * A feed carries price and stock — that is what feeds are for. We read the stable half
 * and throw the volatile half away, because it is resolved live at response time
 * (CLAUDE.md invariant 2). Dropping them HERE, at the parse boundary, means they never
 * exist in memory long enough for someone downstream to be tempted.
 */
const VOLATILE_FIELDS = new Set([
  'price', 'preco', 'preço', 'sale_price', 'preco_promocional', 'valor', 'g:price', 'g:sale_price',
  'stock', 'estoque', 'quantity', 'quantidade', 'availability', 'disponibilidade', 'inventory',
  'g:availability', 'g:quantity', 'saldo',
]);

export function parseFeed(buffer: Buffer, format: FeedFormat, contentType?: string): StableProduct[] {
  const { text } = decodeFeed(buffer, contentType);
  if (text.trim().length === 0) {
    throw new FeedError('Feed is empty');
  }

  switch (format) {
    case 'csv':
      return parseCsv(text);
    case 'xml':
      return parseXml(text);
    case 'json':
      return parseJson(text);
  }
}

/** Sniffs the format so a merchant does not have to know what their own file is. */
export function detectFormat(buffer: Buffer, contentType?: string, url?: string): FeedFormat {
  const head = buffer.subarray(0, 512).toString('latin1').trim();
  if (head.startsWith('<?xml') || head.startsWith('<rss') || head.startsWith('<')) return 'xml';
  if (head.startsWith('{') || head.startsWith('[')) return 'json';

  if (contentType?.includes('xml')) return 'xml';
  if (contentType?.includes('json')) return 'json';
  if (contentType?.includes('csv')) return 'csv';

  const path = url?.split('?')[0]?.toLowerCase() ?? '';
  if (path.endsWith('.xml')) return 'xml';
  if (path.endsWith('.json')) return 'json';

  return 'csv';
}

function parseCsv(text: string): StableProduct[] {
  let rows: Record<string, string>[];
  try {
    rows = parseCsvSync(text, {
      columns: (header: string[]) => header.map((h) => h.trim().toLowerCase()),
      skip_empty_lines: true,
      relax_column_count: true,
      trim: true,
      bom: true,
      // ONE delimiter, detected from the header — not a list. Passing a list makes
      // csv-parse treat every entry as a delimiter at once, which splits `R$ 1.299,90`
      // at the comma and silently turns the price into 1.299. See parsers/delimiter.ts.
      delimiter: detectDelimiter(text),
    });
  } catch (err) {
    throw new FeedError(`CSV could not be parsed: ${(err as Error).message}`, { cause: err });
  }

  if (rows.length === 0) throw new FeedError('CSV contains no data rows');

  const columns = Object.keys(rows[0]!);
  const skuCol = findColumn(columns, ALIASES.sku);
  const nameCol = findColumn(columns, ALIASES.name);

  // Fail loudly and specifically: name the columns we found, so the merchant can see
  // what we saw rather than guessing.
  if (!skuCol) {
    throw new FeedError(
      `CSV has no SKU column. Looked for: ${ALIASES.sku.join(', ')}. Found: ${columns.join(', ')}`,
    );
  }
  if (!nameCol) {
    throw new FeedError(
      `CSV has no product name column. Looked for: ${ALIASES.name.join(', ')}. Found: ${columns.join(', ')}`,
    );
  }

  return rows.map((row, i) => rowToProduct(row, columns, skuCol, nameCol, i + 2));
}

function parseXml(text: string): StableProduct[] {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    trimValues: true,
    parseTagValue: false,
    isArray: (name) => ['item', 'product', 'entry', 'produto'].includes(name.toLowerCase()),
  });

  let doc: unknown;
  try {
    doc = parser.parse(text);
  } catch (err) {
    throw new FeedError(`XML could not be parsed: ${(err as Error).message}`, { cause: err });
  }

  const items = findXmlItems(doc);
  if (!items || items.length === 0) {
    throw new FeedError('XML contains no <item>, <product> or <entry> elements');
  }

  return items.map((raw, i) => {
    const row = flattenXmlItem(raw);
    const columns = Object.keys(row);
    const skuCol = findColumn(columns, ALIASES.sku);
    const nameCol = findColumn(columns, ALIASES.name);
    if (!skuCol) throw new FeedError(`XML item ${i + 1} has no SKU field. Found: ${columns.join(', ')}`, { row: i + 1 });
    if (!nameCol) throw new FeedError(`XML item ${i + 1} has no name field. Found: ${columns.join(', ')}`, { row: i + 1 });
    return rowToProduct(row, columns, skuCol, nameCol, i + 1);
  });
}

function parseJson(text: string): StableProduct[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new FeedError(`JSON could not be parsed: ${(err as Error).message}`, { cause: err });
  }

  const items = Array.isArray(doc)
    ? doc
    : (doc as Record<string, unknown>)?.products ??
      (doc as Record<string, unknown>)?.items ??
      (doc as Record<string, unknown>)?.data;

  if (!Array.isArray(items) || items.length === 0) {
    throw new FeedError('JSON contains no product array (looked at the root, .products, .items, .data)');
  }

  return items.map((raw, i) => {
    const row = flattenJsonItem(raw as Record<string, unknown>);
    const columns = Object.keys(row);
    const skuCol = findColumn(columns, ALIASES.sku);
    const nameCol = findColumn(columns, ALIASES.name);
    if (!skuCol) throw new FeedError(`JSON item ${i + 1} has no SKU field. Found: ${columns.join(', ')}`, { row: i + 1 });
    if (!nameCol) throw new FeedError(`JSON item ${i + 1} has no name field. Found: ${columns.join(', ')}`, { row: i + 1 });
    return rowToProduct(row, columns, skuCol, nameCol, i + 1);
  });
}

function rowToProduct(
  row: Record<string, string>,
  columns: string[],
  skuCol: string,
  nameCol: string,
  lineNumber: number,
): StableProduct {
  const sku = (row[skuCol] ?? '').trim();
  const name = (row[nameCol] ?? '').trim();

  if (!sku) throw new FeedError(`Row ${lineNumber}: SKU is empty`, { row: lineNumber });
  if (!name) throw new FeedError(`Row ${lineNumber}: product name is empty`, { row: lineNumber, sku });

  const descCol = findColumn(columns, ALIASES.description);
  const brandCol = findColumn(columns, ALIASES.brand);
  const categoryCol = findColumn(columns, ALIASES.category);
  const urlCol = findColumn(columns, ALIASES.url);

  const known = new Set([skuCol, nameCol, descCol, brandCol, categoryCol, urlCol].filter(Boolean) as string[]);
  const imageCols = columns.filter((c) => ALIASES.images.includes(c));
  imageCols.forEach((c) => known.add(c));

  // Everything unrecognised becomes a searchable facet — EXCEPT the volatile fields,
  // which are dropped here and never travel further.
  const attributes: Record<string, string> = {};
  for (const col of columns) {
    if (known.has(col) || VOLATILE_FIELDS.has(col)) continue;
    const value = (row[col] ?? '').trim();
    if (value) attributes[normaliseKey(col)] = value;
  }

  const images = imageCols
    .flatMap((c) => (row[c] ?? '').split(/[,|]/))
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    sku,
    name,
    description: descCol ? row[descCol]?.trim() || null : null,
    brand: brandCol ? row[brandCol]?.trim() || null : null,
    category: categoryCol ? row[categoryCol]?.trim() || null : null,
    attributes,
    images,
    url: urlCol ? row[urlCol]?.trim() || null : null,
  };
}

function findColumn(columns: string[], aliases: string[]): string | undefined {
  return columns.find((c) => aliases.includes(c.toLowerCase()));
}

/** `g:product_type` -> `product_type`; strips the Google Shopping namespace noise. */
function normaliseKey(key: string): string {
  return key.replace(/^g:/, '').toLowerCase();
}

function findXmlItems(doc: unknown): Record<string, unknown>[] | null {
  const visit = (node: unknown, depth: number): Record<string, unknown>[] | null => {
    if (depth > 6 || node === null || typeof node !== 'object') return null;
    const obj = node as Record<string, unknown>;
    for (const key of ['item', 'product', 'entry', 'produto']) {
      const found = obj[key];
      if (Array.isArray(found)) return found as Record<string, unknown>[];
    }
    for (const value of Object.values(obj)) {
      const found = visit(value, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return visit(doc, 0);
}

function flattenXmlItem(item: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(item)) {
    if (value === null || value === undefined) continue;
    const k = key.toLowerCase();
    if (typeof value === 'object') {
      // <g:image_link>a</g:image_link><g:image_link>b</g:image_link> and text nodes
      // carrying attributes both land here.
      if (Array.isArray(value)) {
        out[k] = value.map((v) => stringifyLeaf(v)).filter(Boolean).join(',');
      } else {
        const leaf = stringifyLeaf(value);
        if (leaf) out[k] = leaf;
      }
    } else {
      out[k] = String(value);
    }
  }
  return out;
}

function stringifyLeaf(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  const obj = value as Record<string, unknown>;
  return String(obj['#text'] ?? obj['@_href'] ?? '');
}

function flattenJsonItem(item: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(item)) {
    if (value === null || value === undefined) continue;
    const k = key.toLowerCase();
    if (Array.isArray(value)) {
      out[k] = value.map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v))).join(',');
    } else if (typeof value === 'object') {
      // Nested objects flatten one level: { dimensions: { altura: '20cm' } } -> dimensions_altura
      for (const [nk, nv] of Object.entries(value as Record<string, unknown>)) {
        if (nv !== null && nv !== undefined && typeof nv !== 'object') {
          out[`${k}_${nk.toLowerCase()}`] = String(nv);
        }
      }
    } else {
      out[k] = String(value);
    }
  }
  return out;
}
