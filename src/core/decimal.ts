import { AppError } from "./errors.ts";

export const MAX_MONEY = 9_999_999_999.99;

interface DecimalParts {
  coefficient: bigint;
  scale: number;
}

/** 按十进制精确语义相加。 */
export function decimalAdd(left: number, right: number): number {
  const [a, b] = align(decimalParts(left), decimalParts(right));
  return decimalNumber({ coefficient: a.coefficient + b.coefficient, scale: a.scale });
}

/** 按十进制精确语义相减。 */
export function decimalSubtract(left: number, right: number): number {
  return decimalAdd(left, -right);
}

/** 按十进制精确语义相乘。 */
export function decimalMultiply(left: number, right: number): number {
  const a = decimalParts(left);
  const b = decimalParts(right);
  return decimalNumber({ coefficient: a.coefficient * b.coefficient, scale: a.scale + b.scale });
}

/** 按指定小数位和 HALF_UP 舍入执行十进制除法。 */
export function decimalDivide(left: number, right: number, scale: number): number {
  if (!Number.isInteger(scale) || scale < 0) throw new RangeError("小数位必须为非负整数");
  const a = decimalParts(left);
  const b = decimalParts(right);
  if (b.coefficient === 0n) throw new RangeError("除数不能为零");
  const negative = (a.coefficient < 0n) !== (b.coefficient < 0n);
  let numerator = abs(a.coefficient);
  let denominator = abs(b.coefficient);
  const shift = scale + b.scale - a.scale;
  if (shift >= 0) numerator *= power10(shift);
  else denominator *= power10(-shift);
  let quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder * 2n - denominator >= 0n) quotient++;
  return decimalNumber({ coefficient: negative ? -quotient : quotient, scale });
}

/** 按指定小数位四舍五入。 */
export function decimalRound(value: number, scale: number): number {
  return decimalDivide(value, 1, scale);
}

/** 校验业务金额（有限数值、最多两位小数、不超过钱迹上限）。 */
export function requireMoney(value: number, label: string, allowZero = false): number {
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
    throw new AppError("INVALID_MONEY", `${label}${allowZero ? "不能为负数" : "必须大于 0"}`);
  }
  if (value > MAX_MONEY) throw new AppError("INVALID_MONEY", `${label}不能超过 ${MAX_MONEY}`);
  if (decimalRound(value, 2) !== value) {
    throw new AppError("INVALID_MONEY", `${label}最多保留两位小数`);
  }
  return value;
}

/** 将主货币元转换为整数分。 */
export function toMinorUnits(value: number): number {
  return Math.round(decimalMultiply(value, 100));
}

function decimalParts(value: number): DecimalParts {
  if (!Number.isFinite(value)) throw new RangeError("十进制运算只接受有限数字");
  const text = value.toString().toLowerCase();
  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;
  const [mantissa, exponentText] = unsigned.split("e");
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const [integer, fraction = ""] = mantissa!.split(".");
  let coefficient = BigInt(`${integer}${fraction}`);
  let scale = fraction.length - exponent;
  if (scale < 0) {
    coefficient *= power10(-scale);
    scale = 0;
  }
  if (negative) coefficient = -coefficient;
  while (scale > 0 && coefficient % 10n === 0n) {
    coefficient /= 10n;
    scale--;
  }
  return { coefficient, scale };
}

function align(left: DecimalParts, right: DecimalParts): [DecimalParts, DecimalParts] {
  const scale = Math.max(left.scale, right.scale);
  return [
    { coefficient: left.coefficient * power10(scale - left.scale), scale },
    { coefficient: right.coefficient * power10(scale - right.scale), scale },
  ];
}

function decimalNumber(value: DecimalParts): number {
  const negative = value.coefficient < 0n;
  const digits = abs(value.coefficient).toString().padStart(value.scale + 1, "0");
  const unsigned = value.scale === 0
    ? digits
    : `${digits.slice(0, -value.scale)}.${digits.slice(-value.scale)}`;
  const result = Number(`${negative ? "-" : ""}${unsigned}`);
  if (!Number.isFinite(result)) throw new RangeError("十进制结果超出有限数字范围");
  return result;
}

function power10(exponent: number): bigint {
  return 10n ** BigInt(exponent);
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}
