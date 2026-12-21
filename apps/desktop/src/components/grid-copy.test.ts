import { CompactSelection, type GridSelection } from "@glideapps/glide-data-grid";
import { expect, test } from "vite-plus/test";

import type { Cell } from "@/ipc/bindings/protocol";

import { selectedCells, toTsv } from "./grid-copy";

const empty = { rows: CompactSelection.empty(), columns: CompactSelection.empty() };

function range(x: number, y: number, width: number, height: number): GridSelection {
  return { ...empty, current: { cell: [x, y], range: { x, y, width, height }, rangeStack: [] } };
}

test("resolves ranges, whole rows, and whole columns within the visible result", () => {
  expect(selectedCells(range(1, 1, 2, 2), 10, 5)).toEqual({ rows: [1, 2], columns: [1, 2] });
  expect(
    selectedCells({ ...empty, rows: CompactSelection.fromSingleSelection([1, 3]) }, 10, 2),
  ).toEqual({ rows: [1, 2], columns: [0, 1] });
  expect(
    selectedCells({ ...empty, columns: CompactSelection.fromSingleSelection(1) }, 3, 2),
  ).toEqual({ rows: [0, 1, 2], columns: [1] });
  expect(selectedCells(empty, 10, 5)).toBeNull();
  expect(selectedCells(undefined, 10, 5)).toBeNull();
});

test("ignores cells that a filter removed after they were selected", () => {
  expect(selectedCells(range(0, 0, 2, 100), 2, 2)).toEqual({ rows: [0, 1], columns: [0, 1] });
  expect(selectedCells(range(0, 50, 2, 10), 2, 2)).toEqual({ rows: [], columns: [0, 1] });
});

test("writes the same TSV as the grid library", () => {
  const rows: Cell[][] = [
    [1, null, true],
    ["a\tb", 'say "hi"', "line\nbreak"],
  ];
  expect(toTsv({ rows: [0, 1], columns: [0, 1, 2] }, (row, column) => rows[row]![column]!)).toBe(
    '1\tNULL\ttrue\n"a\tb"\t"say ""hi"""\t"line\nbreak"',
  );
});
