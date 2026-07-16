/**
 * Detect a CSV's delimiter from its header line.
 *
 * This exists because passing `delimiter: [',', ';', '\t']` to csv-parse does NOT mean
 * "figure out which one it is" — it means "treat ALL of these as delimiters". On a
 * Brazilian semicolon-delimited feed, that splits `R$ 1.299,90` at the comma into two
 * columns, and the price silently becomes 1.299 -> R$1.30.
 *
 * The bug is quiet: the file parses, every row is present, and the agent confidently
 * quotes a R$1.299,90 sofa at one real thirty. Detecting once, from the header, and then
 * parsing with a single delimiter is what makes the comma safe inside values.
 */
const CANDIDATES = [';', ',', '\t', '|'] as const;

export function detectDelimiter(text: string): string {
  const header = firstLine(text);
  if (!header) return ',';

  let best = ',';
  let bestCount = 0;

  for (const candidate of CANDIDATES) {
    const count = countOutsideQuotes(header, candidate);
    // Strict >: ties keep the earlier candidate, and CANDIDATES is ordered so that ';'
    // wins over ',' — the safer default for this market, where a semicolon file with
    // decimal commas is common and a comma file with stray semicolons is not.
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }

  return bestCount === 0 ? ',' : best;
}

function firstLine(text: string): string {
  const end = text.indexOf('\n');
  const line = end === -1 ? text : text.slice(0, end);
  return line.replace(/\r$/, '');
}

/** A delimiter inside "quoted, text" is data, not structure. */
function countOutsideQuotes(line: string, delimiter: string): number {
  let count = 0;
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        i++;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && char === delimiter) count++;
  }

  return count;
}
