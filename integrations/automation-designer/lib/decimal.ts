// Exact decimal comparison. A JavaScript number holds about 16 digits, so 9007199254740993
// becomes …992 and a long numeric loses its tail. Text is compared here without that rounding,
// and `exactNumbers` parses JSON keeping such a number as its text.

interface Decimal {
  digits: bigint;
  /** Digits after the decimal point. */
  scale: number;
}

/** A JSON number: text like `007` or `+5` is not one (a code, not a quantity). */
const DECIMAL_RE = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
/** Larger exponents are left to Number (Infinity / 0), not expanded into digits. */
const MAX_EXPONENT = 1000;

function parseDecimal(text: string): Decimal | null {
  const m = DECIMAL_RE.exec(text.trim());
  if (!m) return null;
  const exponent = Number(m[4] ?? 0);
  if (Math.abs(exponent) > MAX_EXPONENT) return null;
  const fraction = m[3] ?? "";
  let digits = BigInt(`${m[2]}${fraction}`);
  let scale = fraction.length - exponent;
  if (scale < 0) {
    digits *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { digits: m[1] === "-" ? -digits : digits, scale };
}

/** -1, 0 or 1 comparing two numbers written as text; null when either is not a JSON number. */
export function compareDecimals(a: string, b: string): number | null {
  const x = parseDecimal(a);
  const y = parseDecimal(b);
  if (!x || !y) return null;
  const scale = Math.max(x.scale, y.scale);
  const l = x.digits * 10n ** BigInt(scale - x.scale);
  const r = y.digits * 10n ** BigInt(scale - y.scale);
  return l < r ? -1 : l > r ? 1 : 0;
}

/** JSON.parse reviver: a number that a JavaScript number cannot hold exactly stays its text. */
export function exactNumbers(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== "number" || !context?.source) return value;
  return compareDecimals(context.source, String(value)) === 0 ? value : context.source;
}
