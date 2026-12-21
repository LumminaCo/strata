import type { GridSelection } from "@glideapps/glide-data-grid";

import type { Cell } from "@/ipc/bindings/protocol";

/**
 * The grid library also puts an HTML table on the clipboard. WebKit spends about 5 KB of memory
 * per cell on it, so copying a large result can freeze the app and kill the web process.
 * Selections above this size are copied as plain TSV instead.
 */
export const MAX_RICH_COPY_CELLS = 10_000;

export interface SelectedCells {
  rows: number[];
  columns: number[];
}

function indices(start: number, length: number, limit: number): number[] {
  const from = Math.max(0, start);
  const count = Math.max(0, Math.min(limit, start + length) - from);
  return Array.from({ length: count }, (_, index) => from + index);
}

export function selectedCells(
  selection: GridSelection | undefined,
  rowCount: number,
  columnCount: number,
): SelectedCells | null {
  const range = selection?.current?.range;
  if (range) {
    return {
      rows: indices(range.y, range.height, rowCount),
      columns: indices(range.x, range.width, columnCount),
    };
  }
  if (selection?.rows.length) {
    return {
      rows: selection.rows.toArray().filter((row) => row < rowCount),
      columns: indices(0, columnCount, columnCount),
    };
  }
  if (selection?.columns.length) {
    return {
      rows: indices(0, rowCount, rowCount),
      columns: selection.columns.toArray().filter((column) => column < columnCount),
    };
  }
  return null;
}

// Matches the text the grid library writes for smaller selections.
function tsvField(cell: Cell): string {
  const text = cell === null ? "NULL" : String(cell);
  return /[\t\n"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toTsv(
  { rows, columns }: SelectedCells,
  read: (row: number, column: number) => Cell,
): string {
  return rows
    .map((row) => columns.map((column) => tsvField(read(row, column))).join("\t"))
    .join("\n");
}
