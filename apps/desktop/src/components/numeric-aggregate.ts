import type { GridSelection, Rectangle } from "@glideapps/glide-data-grid";

import type { Cell, ColumnMeta } from "@/ipc/bindings/protocol";

export type AggregateFunction = "sum" | "avg" | "min" | "max";

export interface AggregateValue {
  /** Human-readable formatted value (e.g. "1,234.56"). */
  display: string;
  /** Unformatted numeric string suitable for copying (e.g. "1234.56"). */
  raw: string;
}

export interface NumericAggregateSummary {
  count: number;
  sum: AggregateValue;
  avg: AggregateValue;
  min: AggregateValue;
  max: AggregateValue;
}

export const aggregateFunctions: ReadonlyArray<{
  id: AggregateFunction;
  label: string;
  name: string;
}> = [
  { id: "sum", label: "SUM", name: "Sum" },
  { id: "avg", label: "AVG", name: "Average" },
  { id: "min", label: "MIN", name: "Minimum" },
  { id: "max", label: "MAX", name: "Maximum" },
];

const aggregateStorageKey = "strata.gridAggregate";
const numericStringPattern = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
const nonNumericColumnKinds = new Set([
  "bool",
  "date",
  "time",
  "timestamp",
  "timestamptz",
  "interval",
  "uuid",
  "xml",
  "binary",
  "array",
]);
const maxExactScale = 30;
const minAvgPrecision = 6;
const extraAvgPrecision = 4;

interface ExactDecimal {
  mantissa: bigint;
  scale: number;
}

interface ParsedNumeric {
  exact: ExactDecimal | null;
  float: number;
}

const numberFormat = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 6,
});

export function readAggregateFunction(): AggregateFunction {
  if (typeof localStorage === "undefined") return "sum";
  const saved = localStorage.getItem(aggregateStorageKey);
  return aggregateFunctions.some((item) => item.id === saved)
    ? (saved as AggregateFunction)
    : "sum";
}

export function saveAggregateFunction(fn: AggregateFunction) {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(aggregateStorageKey, fn);
}

function pow10(exponent: number): bigint {
  return 10n ** BigInt(exponent);
}

function parseExactDecimal(text: string): ExactDecimal | null {
  const match = numericStringPattern.exec(text);
  if (!match) return null;
  const sign = match[1] === "-" ? -1n : 1n;
  const intDigits = match[2] ?? "";
  const fracDigits = match[3] ?? match[4] ?? "";
  const exponent = match[5] ? Number.parseInt(match[5], 10) : 0;
  if (!Number.isSafeInteger(exponent)) return null;

  const digits = (intDigits + fracDigits).replace(/^0+(?=\d)/, "");
  if (digits === "0" || digits === "") {
    return { mantissa: 0n, scale: 0 };
  }

  let scale = fracDigits.length - exponent;
  if (Math.abs(scale) > maxExactScale) return null;

  let mantissa = BigInt(digits) * sign;
  if (scale < 0) {
    mantissa *= pow10(-scale);
    scale = 0;
  }

  return normalizeExact(mantissa, scale);
}

function normalizeExact(mantissa: bigint, scale: number): ExactDecimal {
  if (mantissa === 0n) return { mantissa: 0n, scale: 0 };
  let value = mantissa;
  let nextScale = scale;
  while (nextScale > 0 && value % 10n === 0n) {
    value /= 10n;
    nextScale--;
  }
  return { mantissa: value, scale: nextScale };
}

function addGroupingCommas(digits: string): string {
  if (digits.length <= 3) return digits;
  let result = "";
  const firstGroup = digits.length % 3 || 3;
  result = digits.slice(0, firstGroup);
  for (let index = firstGroup; index < digits.length; index += 3) {
    result += `,${digits.slice(index, index + 3)}`;
  }
  return result;
}

function formatExactDecimal(value: ExactDecimal): AggregateValue {
  const normalized = normalizeExact(value.mantissa, value.scale);
  if (normalized.mantissa === 0n) {
    return { display: "0", raw: "0" };
  }
  const negative = normalized.mantissa < 0n;
  const absDigits = (negative ? -normalized.mantissa : normalized.mantissa).toString();
  const sign = negative ? "-" : "";

  if (normalized.scale === 0) {
    return {
      display: `${sign}${addGroupingCommas(absDigits)}`,
      raw: `${sign}${absDigits}`,
    };
  }

  const padded = absDigits.padStart(normalized.scale + 1, "0");
  const splitIndex = padded.length - normalized.scale;
  const intPart = padded.slice(0, splitIndex);
  const fracPart = padded.slice(splitIndex);

  return {
    display: `${sign}${addGroupingCommas(intPart)}.${fracPart}`,
    raw: `${sign}${intPart}.${fracPart}`,
  };
}

function divideExactDecimal(
  numerator: bigint,
  scale: number,
  divisor: number,
  targetScale: number,
): ExactDecimal {
  const extraScale = Math.max(0, targetScale - scale);
  const scaled = numerator * pow10(extraScale);
  const negative = scaled < 0n;
  const absScaled = negative ? -scaled : scaled;
  const bigDivisor = BigInt(divisor);
  let quotient = absScaled / bigDivisor;
  const remainder = absScaled % bigDivisor;
  if (remainder * 2n >= bigDivisor) {
    quotient += 1n;
  }
  return normalizeExact(negative ? -quotient : quotient, scale + extraScale);
}

function compareExact(left: ExactDecimal, right: ExactDecimal): number {
  const scale = Math.max(left.scale, right.scale);
  const a = left.mantissa * pow10(scale - left.scale);
  const b = right.mantissa * pow10(scale - right.scale);
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function formatFloat(value: number): AggregateValue {
  if (!Number.isFinite(value)) {
    const text = String(value);
    return { display: text, raw: text };
  }
  const normalized = Object.is(value, -0) ? 0 : value;
  const abs = Math.abs(normalized);
  if (abs !== 0 && (abs >= 1e15 || abs < 1e-6)) {
    const raw = normalized.toString();
    return { display: normalized.toExponential(6).replace(/\.?0+e/, "e"), raw };
  }
  return {
    display: numberFormat.format(normalized),
    raw: normalized.toString(),
  };
}

export function parseNumericCell(cell: Cell, columnKind?: string): ParsedNumeric | null {
  if (cell === null || typeof cell === "boolean") return null;
  if (columnKind && nonNumericColumnKinds.has(columnKind)) return null;

  if (typeof cell === "number") {
    if (!Number.isFinite(cell)) return null;
    const normalized = Object.is(cell, -0) ? 0 : cell;
    return {
      exact: parseExactDecimal(normalized.toString()),
      float: normalized,
    };
  }

  const trimmed = cell.trim();
  if (!trimmed || !numericStringPattern.test(trimmed)) return null;
  const exact = parseExactDecimal(trimmed);
  const float = Number(trimmed);
  if (!exact && !Number.isFinite(float)) return null;

  return {
    exact,
    float: Object.is(float, -0) ? 0 : float,
  };
}

function visitSelectedCells(
  selection: GridSelection | undefined,
  rows: Cell[][],
  columns: ColumnMeta[],
  rowIndices: number[] | undefined,
  add: (cell: Cell, columnKind?: string) => void,
) {
  if (!selection) return;
  const visibleRows = rowIndices?.length ?? rows.length;
  const columnCount = columns.length;
  if (visibleRows === 0 || columnCount === 0) return;

  const ranges: Readonly<Rectangle>[] = [];
  if (selection.current) {
    ranges.push(...selection.current.rangeStack, selection.current.range);
  }
  const selectedRows = selection.rows.length > 0 ? selection.rows.toArray() : [];
  const selectedCols = selection.columns.length > 0 ? selection.columns.toArray() : [];
  const visitCell = (visibleRow: number, column: number) => {
    add(rows[rowIndices?.[visibleRow] ?? visibleRow]?.[column] ?? null, columns[column]?.kind);
  };

  // Only overlapping kinds of selection can reach the same cell twice.
  const sources =
    ranges.length + (selectedRows.length > 0 ? 1 : 0) + (selectedCols.length > 0 ? 1 : 0);
  const seen = sources > 1 ? new Set<number>() : undefined;
  const visitRect = (x: number, y: number, width: number, height: number) => {
    const endRow = Math.min(visibleRows, y + height);
    const endCol = Math.min(columnCount, x + width);
    for (let row = Math.max(0, y); row < endRow; row++) {
      for (let col = Math.max(0, x); col < endCol; col++) {
        if (seen) {
          const key = row * columnCount + col;
          if (seen.has(key)) continue;
          seen.add(key);
        }
        visitCell(row, col);
      }
    }
  };

  for (const rect of ranges) visitRect(rect.x, rect.y, rect.width, rect.height);
  for (const row of selectedRows) visitRect(0, row, columnCount, 1);
  for (const col of selectedCols) visitRect(col, 0, 1, visibleRows);
}

/** Aggregates without keeping a value per cell, because a selection can span millions of them. */
class NumericAccumulator {
  count = 0;
  private floatSum = 0;
  private floatMin = Infinity;
  private floatMax = -Infinity;
  // Exact totals. Safe integers are summed as numbers, which is much cheaper than BigInt.
  private exact = true;
  private integerSum = 0;
  private integerMin = Infinity;
  private integerMax = -Infinity;
  private mantissa = 0n;
  private scale = 0;
  private exactMin: ExactDecimal | undefined;
  private exactMax: ExactDecimal | undefined;

  add(cell: Cell, columnKind?: string) {
    if (typeof cell === "number" && Number.isSafeInteger(cell)) {
      if (columnKind && nonNumericColumnKinds.has(columnKind)) return;
      this.addFloat(cell);
      const sum = this.integerSum + cell;
      if (Number.isSafeInteger(sum)) {
        this.integerSum = sum;
      } else {
        this.addExact({ mantissa: BigInt(this.integerSum), scale: 0 });
        this.integerSum = cell;
      }
      if (cell < this.integerMin) this.integerMin = cell;
      if (cell > this.integerMax) this.integerMax = cell;
      return;
    }
    const parsed = parseNumericCell(cell, columnKind);
    if (!parsed) return;
    this.addFloat(parsed.float);
    if (!parsed.exact) this.exact = false;
    if (!parsed.exact || !this.exact) return;
    this.addExact(parsed.exact);
    this.addExactBounds(parsed.exact);
  }

  summary(): NumericAggregateSummary | null {
    if (this.count === 0) return null;
    if (!this.exact) {
      return {
        count: this.count,
        sum: formatFloat(this.floatSum),
        avg: formatFloat(this.floatSum / this.count),
        min: formatFloat(this.floatMin),
        max: formatFloat(this.floatMax),
      };
    }
    if (this.integerMin <= this.integerMax) {
      this.addExact({ mantissa: BigInt(this.integerSum), scale: 0 });
      this.integerSum = 0;
      this.addExactBounds({ mantissa: BigInt(this.integerMin), scale: 0 });
      this.addExactBounds({ mantissa: BigInt(this.integerMax), scale: 0 });
    }
    const avgScale = Math.min(
      maxExactScale,
      Math.max(minAvgPrecision, this.scale + extraAvgPrecision),
    );
    return {
      count: this.count,
      sum: formatExactDecimal({ mantissa: this.mantissa, scale: this.scale }),
      avg: formatExactDecimal(divideExactDecimal(this.mantissa, this.scale, this.count, avgScale)),
      min: formatExactDecimal(this.exactMin!),
      max: formatExactDecimal(this.exactMax!),
    };
  }

  private addFloat(value: number) {
    this.count++;
    this.floatSum += value;
    if (value < this.floatMin) this.floatMin = value;
    if (value > this.floatMax) this.floatMax = value;
  }

  private addExact(value: ExactDecimal) {
    if (value.scale > this.scale) {
      this.mantissa *= pow10(value.scale - this.scale);
      this.scale = value.scale;
    }
    this.mantissa += value.mantissa * pow10(this.scale - value.scale);
  }

  private addExactBounds(value: ExactDecimal) {
    if (!this.exactMin || compareExact(value, this.exactMin) < 0) this.exactMin = value;
    if (!this.exactMax || compareExact(value, this.exactMax) > 0) this.exactMax = value;
  }
}

export function summarizeSelection({
  selection,
  rows,
  columns,
  rowIndices,
}: {
  selection: GridSelection | undefined;
  rows: Cell[][];
  columns: ColumnMeta[];
  rowIndices?: number[];
}): NumericAggregateSummary | null {
  const total = new NumericAccumulator();
  visitSelectedCells(selection, rows, columns, rowIndices, (cell, columnKind) =>
    total.add(cell, columnKind),
  );
  return total.summary();
}
