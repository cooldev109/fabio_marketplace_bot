import { describe, expect, it } from 'vitest';
import { detectDelimiter } from '../../src/catalog/parsers/delimiter.js';
import { decodeFeed } from '../../src/catalog/parsers/encoding.js';
import { parseFeed } from '../../src/catalog/parsers/index.js';
import { parsePrice, parseVolatile } from '../../src/catalog/parsers/volatile.js';

describe('price parsing', () => {
  /**
   * This suite exists because of a real bug, caught by the contract test: a
   * R$ 1.299,90 sofa was parsed as R$ 1.30.
   *
   * The cause was not this function — it was passing a LIST of delimiters to csv-parse,
   * which treats every entry as a delimiter simultaneously and split the price at its
   * decimal comma. The failure was silent: the file parsed, every row was present, and
   * the agent would have quoted a thirteen-hundred-real sofa at one real thirty.
   */
  it.each([
    ['R$ 1.299,90', 1299.9], // Brazilian: dot thousands, comma decimal
    ['1.299,90', 1299.9],
    ['1299,90', 1299.9],
    ['R$ 89,90', 89.9],
    ['1299.90 BRL', 1299.9], // Google Shopping
    ['1,299.90', 1299.9], // US
    ['1299.90', 1299.9],
    ['R$ 12.345.678,90', 12345678.9],
    ['99', 99],
    ['0,00', 0],
  ])('parses %s as %s', (input, expected) => {
    expect(parsePrice(input)).toBeCloseTo(expected);
  });

  it.each([[''], [undefined], ['   '], ['-'], ['grátis'], ['sob consulta']])(
    'returns null for %s rather than guessing',
    (input) => {
      expect(parsePrice(input as string | undefined)).toBeNull();
    },
  );

  it('never returns a negative price', () => {
    expect(parsePrice('-50,00')).toBeNull();
  });
});

describe('delimiter detection', () => {
  it('detects semicolon when values contain decimal commas', () => {
    // The exact shape that caused the bug.
    const csv = 'sku;nome;preco\nABC-1;Sofá Bege;R$ 1.299,90';
    expect(detectDelimiter(csv)).toBe(';');
  });

  it('detects comma for a plain comma-delimited file', () => {
    expect(detectDelimiter('sku,name,price\nABC-1,Sofa,1299.90')).toBe(',');
  });

  it('detects tab', () => {
    expect(detectDelimiter('sku\tname\tprice')).toBe('\t');
  });

  it('ignores delimiters inside quoted header values', () => {
    expect(detectDelimiter('"nome, completo";preco;sku')).toBe(';');
  });

  it('falls back to comma for a single-column file', () => {
    expect(detectDelimiter('sku')).toBe(',');
  });
});

describe('the delimiter bug, pinned', () => {
  it('reads a semicolon feed with Brazilian prices without shredding them', () => {
    const csv = [
      'sku;nome;preco;estoque',
      'SOFA-1;Sofá 2 Lugares;R$ 1.299,90;5',
      'MESA-1;Mesa de Jantar;R$ 899,00;2',
    ].join('\n');

    const volatile = parseVolatile(Buffer.from(csv, 'utf8'), 'csv');

    expect(volatile.get('SOFA-1')!.price).toBeCloseTo(1299.9);
    expect(volatile.get('MESA-1')!.price).toBeCloseTo(899);
  });

  it('keeps commas inside product names intact', () => {
    const csv = 'sku;nome;preco\nABC-1;"Sofá 3 lugares, retrátil e reclinável";R$ 2.499,00';
    const products = parseFeed(Buffer.from(csv, 'utf8'), 'csv');

    expect(products[0]!.name).toBe('Sofá 3 lugares, retrátil e reclinável');
  });
});

describe('encoding detection', () => {
  it('decodes Latin-1 without mangling accents', () => {
    const latin1 = Buffer.from('Refrigeração e Açaí', 'latin1');
    const { text, encoding } = decodeFeed(latin1);

    expect(text).toBe('Refrigeração e Açaí');
    expect(text).not.toContain('�');
    expect(encoding).toBe('latin1');
  });

  it('decodes UTF-8', () => {
    const { text, encoding } = decodeFeed(Buffer.from('Refrigeração', 'utf8'));
    expect(text).toBe('Refrigeração');
    expect(encoding).toBe('utf-8');
  });

  it('strips a UTF-8 BOM', () => {
    const { text } = decodeFeed(Buffer.from('﻿sku;nome', 'utf8'));
    expect(text).toBe('sku;nome');
    expect(text.charCodeAt(0)).not.toBe(0xfeff);
  });

  it('honours a declared charset over guessing', () => {
    const latin1 = Buffer.from('Açaí', 'latin1');
    const { encoding } = decodeFeed(latin1, 'text/csv; charset=iso-8859-1');
    expect(encoding).toBe('iso-8859-1');
  });

  it('reads the encoding from an XML declaration', () => {
    const xml = Buffer.from('<?xml version="1.0" encoding="iso-8859-1"?><rss><item><nome>Açaí</nome></item></rss>', 'latin1');
    const { text } = decodeFeed(xml);
    expect(text).toContain('Açaí');
  });
});

describe('volatile field extraction', () => {
  it('prefers the sale price over the list price', () => {
    const csv = 'sku;nome;preco;preco_promocional\nABC-1;Sofá;R$ 1.000,00;R$ 799,90';
    const volatile = parseVolatile(Buffer.from(csv, 'utf8'), 'csv');
    // Quoting the list price during a promotion is a complaint waiting to happen.
    expect(volatile.get('ABC-1')!.price).toBeCloseTo(799.9);
  });

  it('distinguishes zero stock from unknown stock', () => {
    const csv = 'sku;nome;estoque\nZERO-1;Esgotado;0\nUNKNOWN-1;Sem informação;';
    const volatile = parseVolatile(Buffer.from(csv, 'utf8'), 'csv');

    expect(volatile.get('ZERO-1')!.stock).toBe(0);
    expect(volatile.get('ZERO-1')!.available).toBe(false);

    // Unknown must never be inferred as available. The agent has to say it cannot check.
    expect(volatile.get('UNKNOWN-1')!.stock).toBeNull();
    expect(volatile.get('UNKNOWN-1')!.available).toBeNull();
  });

  it.each([
    ['in stock', true],
    ['disponivel', true],
    ['em estoque', true],
    ['sim', true],
    ['out of stock', false],
    ['esgotado', false],
    ['indisponível', false],
    ['não', false],
  ])('reads availability %s as %s', (value, expected) => {
    const csv = `sku;nome;disponibilidade\nABC-1;Produto;${value}`;
    const volatile = parseVolatile(Buffer.from(csv, 'utf8'), 'csv');
    expect(volatile.get('ABC-1')!.available).toBe(expected);
  });

  it('clamps oversold negative stock to zero', () => {
    const csv = 'sku;nome;estoque\nABC-1;Vendido demais;-3';
    const volatile = parseVolatile(Buffer.from(csv, 'utf8'), 'csv');
    expect(volatile.get('ABC-1')!.stock).toBe(0);
  });
});

describe('stable parsing drops volatile fields at the boundary', () => {
  it('never carries price or stock out of the parser', () => {
    const csv = 'sku;nome;preco;preco_promocional;estoque;disponibilidade;cor\nABC-1;Sofá;R$ 1.299,90;R$ 999,00;5;in stock;Bege';
    const [product] = parseFeed(Buffer.from(csv, 'utf8'), 'csv');

    // Unrecognised columns become searchable facets — but the volatile ones are dropped
    // here, at the boundary, so they never exist downstream to be persisted by accident.
    expect(product!.attributes).toEqual({ cor: 'Bege' });
    expect(JSON.stringify(product)).not.toContain('1.299');
    expect(JSON.stringify(product)).not.toContain('999');
  });
});
