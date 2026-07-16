import { parse as parseCsvSync } from 'csv-parse/sync';
import { XMLParser } from 'fast-xml-parser';
import { FeedError, type PriceAndStock } from '../types.js';
import { detectDelimiter } from './delimiter.js';
import { decodeFeed } from './encoding.js';
import type { FeedFormat } from './index.js';

/**
 * The volatile half of a feed: price, stock, availability.
 *
 * Deliberately a separate module from the stable parser. Both read the same file, and it
 * would be less code to parse once and return both halves — but then a single object
 * would hold `name` next to `price`, and every caller downstream would be one careless
 * spread away from persisting a price into the index.
 *
 * Two parsers, two types, no shared object. The duplication is the point: it makes the
 * wrong thing hard rather than merely forbidden (CLAUDE.md invariant 2).
 *
 * Nothing here is ever written to the products table. Callers read this at response
 * time and throw it away.
 */

const SKU_KEYS = ['sku', 'id', 'codigo', 'código', 'cod', 'ref', 'referencia', 'referência', 'g:id', 'item_id'];
const PRICE_KEYS = ['price', 'preco', 'preço', 'valor', 'g:price', 'preco_de', 'preco_venda'];
const SALE_PRICE_KEYS = ['sale_price', 'preco_promocional', 'preco_por', 'g:sale_price', 'promo'];
const STOCK_KEYS = ['stock', 'estoque', 'quantity', 'quantidade', 'qty', 'saldo', 'g:quantity', 'inventory'];
const AVAILABILITY_KEYS = ['availability', 'disponibilidade', 'disponivel', 'disponível', 'g:availability', 'status'];

export function parseVolatile(
  buffer: Buffer,
  format: FeedFormat,
  contentType?: string,
): Map<string, Omit<PriceAndStock, 'fetchedAt' | 'stale'>> {
  const { text } = decodeFeed(buffer, contentType);
  const rows = toRows(text, format);
  const out = new Map<string, Omit<PriceAndStock, 'fetchedAt' | 'stale'>>();

  for (const row of rows) {
    const sku = pick(row, SKU_KEYS)?.trim();
    if (!sku) continue;

    // The sale price is what the customer actually pays. Quoting the list price when a
    // promotion is running is a complaint waiting to happen.
    const price = parsePrice(pick(row, SALE_PRICE_KEYS)) ?? parsePrice(pick(row, PRICE_KEYS));
    const stock = parseStock(pick(row, STOCK_KEYS));
    const available = parseAvailability(pick(row, AVAILABILITY_KEYS), stock);

    out.set(sku, {
      sku,
      price,
      currency: parseCurrency(pick(row, PRICE_KEYS) ?? pick(row, SALE_PRICE_KEYS)) ?? 'BRL',
      stock,
      available,
    });
  }

  return out;
}

/**
 * Brazilian number formatting is the trap here.
 *
 *   "R$ 1.299,90"  -> 1299.90   (dot thousands, comma decimal)
 *   "1299.90 BRL"  -> 1299.90   (Google Shopping style)
 *   "1,299.90"     -> 1299.90   (US style)
 *   "1299,90"      -> 1299.90
 *
 * Reading "1.299,90" as 1.299 would quote a R$1,299.90 sofa at one real twenty-nine.
 * The disambiguation rule: whichever separator appears LAST is the decimal one.
 */
export function parsePrice(raw: string | undefined): number | null {
  if (!raw) return null;

  const cleaned = raw.replace(/[^\d.,-]/g, '').trim();
  if (!cleaned || cleaned === '-') return null;

  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');

  let normalised: string;
  if (lastComma > lastDot) {
    // Comma is the decimal separator: strip dots (thousands), swap comma for dot.
    normalised = cleaned.replace(/\./g, '').replace(',', '.');
  } else if (lastDot > lastComma) {
    // Dot is the decimal separator: strip commas (thousands).
    normalised = cleaned.replace(/,/g, '');
  } else {
    normalised = cleaned;
  }

  const value = Number(normalised);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 100) / 100;
}

function parseCurrency(raw: string | undefined): string | null {
  if (!raw) return null;
  const match = raw.match(/\b(BRL|USD|EUR|GBP)\b/i);
  if (match) return match[1]!.toUpperCase();
  if (raw.includes('R$')) return 'BRL';
  if (raw.includes('US$') || raw.includes('$')) return 'USD';
  if (raw.includes('€')) return 'EUR';
  return null;
}

function parseStock(raw: string | undefined): number | null {
  if (raw === undefined || raw === null || raw.trim() === '') return null;
  const value = Number(raw.replace(/[^\d-]/g, ''));
  if (!Number.isFinite(value)) return null;
  // Negative stock exists in real ERPs (oversold). It is not purchasable; clamp to 0
  // rather than propagating a nonsense quantity.
  return Math.max(0, Math.trunc(value));
}

const IN_STOCK = ['in stock', 'in_stock', 'instock', 'disponivel', 'disponível', 'em estoque', 'sim', 'yes', 'true', '1', 'ativo', 'available'];
const OUT_OF_STOCK = ['out of stock', 'out_of_stock', 'outofstock', 'indisponivel', 'indisponível', 'esgotado', 'sem estoque', 'nao', 'não', 'no', 'false', '0', 'inativo'];

function parseAvailability(raw: string | undefined, stock: number | null): boolean | null {
  if (raw) {
    const v = raw.trim().toLowerCase();
    if (IN_STOCK.includes(v)) return true;
    if (OUT_OF_STOCK.includes(v)) return false;
  }
  // No availability field: a known quantity implies the answer. An unknown quantity does
  // NOT imply "available" — it implies we do not know, and the agent must say so.
  if (stock !== null) return stock > 0;
  return null;
}

function pick(row: Record<string, string>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = row[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') return String(value);
  }
  return undefined;
}

function toRows(text: string, format: FeedFormat): Record<string, string>[] {
  switch (format) {
    case 'csv': {
      try {
        return parseCsvSync(text, {
          columns: (header: string[]) => header.map((h) => h.trim().toLowerCase()),
          skip_empty_lines: true,
          relax_column_count: true,
          trim: true,
          bom: true,
          // Single detected delimiter — see parsers/delimiter.ts. This module is the one
          // that reads prices, so getting this wrong here is the expensive version.
          delimiter: detectDelimiter(text),
        });
      } catch (err) {
        throw new FeedError(`CSV could not be parsed: ${(err as Error).message}`, { cause: err });
      }
    }
    case 'json': {
      const doc = JSON.parse(text) as unknown;
      const items = Array.isArray(doc)
        ? doc
        : ((doc as Record<string, unknown>)?.products ??
           (doc as Record<string, unknown>)?.items ??
           (doc as Record<string, unknown>)?.data);
      if (!Array.isArray(items)) return [];
      return items.map((item) => lowerKeys(item as Record<string, unknown>));
    }
    case 'xml': {
      const parser = new XMLParser({
        ignoreAttributes: false,
        trimValues: true,
        parseTagValue: false,
        isArray: (name) => ['item', 'product', 'entry', 'produto'].includes(name.toLowerCase()),
      });
      const doc = parser.parse(text);
      const items = findItems(doc);
      return (items ?? []).map((item) => lowerKeys(item));
    }
  }
}

function lowerKeys(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'object') {
      const leaf = (v as Record<string, unknown>)['#text'];
      if (leaf !== undefined) out[k.toLowerCase()] = String(leaf);
      continue;
    }
    out[k.toLowerCase()] = String(v);
  }
  return out;
}

function findItems(doc: unknown, depth = 0): Record<string, unknown>[] | null {
  if (depth > 6 || doc === null || typeof doc !== 'object') return null;
  const obj = doc as Record<string, unknown>;
  for (const key of ['item', 'product', 'entry', 'produto']) {
    if (Array.isArray(obj[key])) return obj[key] as Record<string, unknown>[];
  }
  for (const value of Object.values(obj)) {
    const found = findItems(value, depth + 1);
    if (found) return found;
  }
  return null;
}
