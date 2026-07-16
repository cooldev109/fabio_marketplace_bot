/**
 * Generates a realistic 10k-SKU catalog.
 *
 * "Realistic" here means BAD, on purpose. Clean synthetic data would sail through W2 and
 * then lie to W3 about retrieval quality — the number that decides whether this product
 * works. A real Brazilian catalog looks like this:
 *
 *   - 30% of products have no description at all
 *   - some descriptions are just the name shouted back
 *   - categories are inconsistent: "Sofá", "sofas", "SOFA 2 LUGARES", "Móveis > Sala"
 *   - brand missing on roughly a third
 *   - attribute keys drift: "cor", "Cor", "COR", "coloracao"
 *   - names carry internal codes and abbreviations nobody outside the shop understands
 *   - prices in R$ 1.299,90 format, sometimes with a promo column
 *
 * This is the merchant catalog the enrichment work in W6 exists to fix, and the reason
 * "catálogo rico não é pré-requisito, é consequência do uso" is in the spec.
 *
 * Deterministic: a seeded PRNG, so a failing test fails the same way twice.
 */

class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    // xorshift32 — small, fast, good enough for fixtures, and stable across Node versions.
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state / 0x100000000;
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)]!;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  int(min: number, max: number): number {
    return Math.floor(this.next() * (max - min + 1)) + min;
  }
}

const TYPES = [
  { base: 'Sofá', cats: ['Sofá', 'sofas', 'SOFÁ', 'Móveis > Sala > Sofá', 'Estofados'], attrs: ['lugares', 'tecido'] },
  { base: 'Poltrona', cats: ['Poltrona', 'poltronas', 'Móveis > Sala', 'Estofados'], attrs: ['tecido', 'material'] },
  { base: 'Mesa de Jantar', cats: ['Mesa', 'mesas', 'Móveis > Sala de Jantar', 'MESAS'], attrs: ['lugares', 'material'] },
  { base: 'Cadeira', cats: ['Cadeira', 'cadeiras', 'Móveis > Sala de Jantar'], attrs: ['material', 'cor'] },
  { base: 'Estante', cats: ['Estante', 'estantes', 'Móveis > Sala', 'ESTANTE / LIVREIRO'], attrs: ['material', 'nichos'] },
  { base: 'Luminária', cats: ['Iluminação', 'luminarias', 'Iluminação > Luminárias', 'ILUMINACAO'], attrs: ['voltagem', 'cor'] },
  { base: 'Tapete', cats: ['Tapete', 'tapetes', 'Decoração > Tapetes'], attrs: ['material', 'tamanho'] },
  { base: 'Cortina', cats: ['Cortina', 'cortinas', 'Decoração'], attrs: ['tecido', 'cor'] },
  { base: 'Rack', cats: ['Rack', 'racks', 'Móveis > Sala > Rack'], attrs: ['material', 'cor'] },
  { base: 'Cama Box', cats: ['Cama', 'camas', 'Móveis > Quarto', 'CAMA BOX'], attrs: ['tamanho', 'material'] },
] as const;

const BRANDS = ['Mobly', 'Tok&Stok', 'Casa Bella', 'Móveis Silva', 'Artefama', 'Rivatti', 'Bertolini', 'Madesa'];
const COLOURS = ['Branco', 'Preto', 'Cinza', 'Bege', 'Azul Marinho', 'Marrom', 'Off White', 'Cru', 'Verde Musgo'];
const FABRICS = ['Linho', 'Veludo', 'Suede', 'Chenille', 'Sarja', 'Couro Sintético'];
const MATERIALS = ['MDF', 'Madeira Maciça', 'Aço', 'Vidro Temperado', 'MDP'];
const SIZES = ['Solteiro', 'Casal', 'Queen', 'King', '1,40m', '2,00m', '2,50m'];

// Attribute key drift — the same concept spelled four ways, exactly as merchants do it.
const COLOUR_KEYS = ['cor', 'Cor', 'COR', 'coloracao'];
const MATERIAL_KEYS = ['material', 'Material', 'MATERIAL'];

export interface GeneratedProduct {
  sku: string;
  name: string;
  description: string;
  brand: string;
  category: string;
  cor: string;
  material: string;
  price: string;
  salePrice: string;
  stock: string;
  availability: string;
  image: string;
  link: string;
  attrKeyColour: string;
  attrKeyMaterial: string;
  extraAttrKey: string;
  extraAttrValue: string;
}

export function generateCatalog(count: number, seed = 42): GeneratedProduct[] {
  const rng = new Rng(seed);
  const out: GeneratedProduct[] = [];

  for (let i = 0; i < count; i++) {
    const type = rng.pick(TYPES);
    const colour = rng.pick(COLOURS);
    const material = rng.pick(MATERIALS);
    const fabric = rng.pick(FABRICS);
    const brand = rng.chance(0.66) ? rng.pick(BRANDS) : '';
    const sku = `${type.base.slice(0, 3).toUpperCase().replace(/[^A-Z]/g, '')}-${String(i).padStart(5, '0')}`;

    // Names as merchants write them: internal codes, shouting, abbreviations.
    const nameStyle = rng.int(0, 3);
    const name =
      nameStyle === 0
        ? `${type.base} ${colour} ${rng.int(1, 4)} Lugares`
        : nameStyle === 1
          ? `${type.base.toUpperCase()} ${colour.toUpperCase()} REF ${rng.int(1000, 9999)}`
          : nameStyle === 2
            ? `${type.base} ${brand || 'S/M'} ${material} ${colour}`
            : `${type.base} ${rng.int(100, 999)}cm ${colour} - Cód. ${sku}`;

    // 30% no description; 15% description is just the name again; the rest vary in effort.
    const descStyle = rng.next();
    const description =
      descStyle < 0.3
        ? ''
        : descStyle < 0.45
          ? name
          : descStyle < 0.7
            ? `${type.base} em ${material.toLowerCase()}, acabamento ${colour.toLowerCase()}.`
            : `${type.base} confeccionado em ${fabric.toLowerCase()} de alta qualidade, cor ${colour.toLowerCase()}. ` +
              `Ideal para ambientes ${rng.pick(['pequenos', 'amplos', 'modernos', 'clássicos'])}. ` +
              `Estrutura em ${material.toLowerCase()}. Medidas aproximadas: ${rng.int(60, 240)}x${rng.int(40, 100)}x${rng.int(40, 120)}cm. ` +
              `Produto ${rng.pick(['nacional', 'importado'])}.`;

    const priceValue = rng.int(89, 8999) + rng.pick([0, 0.9, 0.99, 0.5]);
    const onSale = rng.chance(0.2);
    const stock = rng.chance(0.12) ? 0 : rng.int(1, 40);

    out.push({
      sku,
      name,
      description,
      brand,
      category: rng.pick(type.cats),
      cor: colour,
      material: rng.chance(0.8) ? material : '',
      // Brazilian formatting: dot thousands, comma decimal. Reading this as a US number
      // turns R$1.299,90 into R$1.30.
      price: `R$ ${priceValue.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`,
      salePrice: onSale ? `R$ ${(priceValue * 0.8).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}` : '',
      stock: String(stock),
      availability: stock > 0 ? 'in stock' : 'out of stock',
      image: `https://cdn.example.com/img/${sku}.jpg`,
      link: `https://loja.example.com/produtos/${sku.toLowerCase()}`,
      attrKeyColour: rng.pick(COLOUR_KEYS),
      attrKeyMaterial: rng.pick(MATERIAL_KEYS),
      extraAttrKey: rng.pick(['garantia', 'origem', 'peso', 'montagem', '']),
      extraAttrValue: rng.pick(['12 meses', 'Nacional', `${rng.int(2, 80)}kg`, 'Sim', 'Não']),
    });
  }

  return out;
}

/** Google-Shopping-shaped CSV, semicolon-delimited as Brazilian exports usually are. */
export function toCsv(products: GeneratedProduct[]): string {
  const header = ['sku', 'nome', 'descricao', 'marca', 'categoria', 'cor', 'material', 'preco', 'preco_promocional', 'estoque', 'disponibilidade', 'imagem', 'link', 'garantia'];
  const escape = (v: string) => (v.includes(';') || v.includes('"') || v.includes('\n') ? `"${v.replace(/"/g, '""')}"` : v);

  const lines = [header.join(';')];
  for (const p of products) {
    lines.push(
      [p.sku, p.name, p.description, p.brand, p.category, p.cor, p.material, p.price, p.salePrice, p.stock, p.availability, p.image, p.link, p.extraAttrValue]
        .map(escape)
        .join(';'),
    );
  }
  return lines.join('\n');
}

/** RSS 2.0 with the g: namespace — what most platforms emit for Google Shopping. */
export function toXml(products: GeneratedProduct[]): string {
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const items = products
    .map(
      (p) => `    <item>
      <g:id>${esc(p.sku)}</g:id>
      <g:title>${esc(p.name)}</g:title>
      <g:description>${esc(p.description)}</g:description>
      <g:brand>${esc(p.brand)}</g:brand>
      <g:product_type>${esc(p.category)}</g:product_type>
      <g:price>${esc(p.price.replace('R$ ', ''))} BRL</g:price>
      ${p.salePrice ? `<g:sale_price>${esc(p.salePrice.replace('R$ ', ''))} BRL</g:sale_price>` : ''}
      <g:availability>${esc(p.availability)}</g:availability>
      <g:quantity>${p.stock}</g:quantity>
      <g:image_link>${esc(p.image)}</g:image_link>
      <g:link>${esc(p.link)}</g:link>
      <cor>${esc(p.cor)}</cor>
    </item>`,
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>Loja Exemplo</title>
${items}
  </channel>
</rss>`;
}

export function toJson(products: GeneratedProduct[]): string {
  return JSON.stringify({
    products: products.map((p) => ({
      sku: p.sku,
      nome: p.name,
      descricao: p.description,
      marca: p.brand,
      categoria: p.category,
      preco: p.price,
      estoque: Number(p.stock),
      disponibilidade: p.availability,
      imagem: p.image,
      link: p.link,
      [p.attrKeyColour]: p.cor,
      ...(p.material ? { [p.attrKeyMaterial]: p.material } : {}),
    })),
  });
}
