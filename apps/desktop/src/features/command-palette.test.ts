import { describe, expect, it } from "vite-plus/test";

import type { CatalogEntry } from "@/features/catalog-explorer";
import { fuzzyScore, matchEntries } from "@/features/command-palette";
import { emptyConnection } from "@/features/connections";

function entry(name: string, connection = "Pagila", schema = "public"): CatalogEntry {
  return {
    connection: { ...emptyConnection, id: connection, name: connection },
    database: "pagila",
    object: { oid: 1, schema, name, kind: "table", rows: null, comment: null },
  } as CatalogEntry;
}

const names = (entries: CatalogEntry[]) => entries.map(({ object }) => object.name);

describe("command palette matching", () => {
  it("scores substrings ahead of scattered letters", () => {
    expect(fuzzyScore("film_actor", "actor")).toBe(5);
    expect(fuzzyScore("film_actor", "fact")).toBeGreaterThan("film_actor".length);
    expect(fuzzyScore("film", "actor")).toBe(-1);
  });

  it("puts objects whose own name matches first, shortest first", () => {
    const entries = [entry("film_actor"), entry("orders", "Pagila", "film"), entry("film")];
    expect(names(matchEntries(entries, "film"))).toEqual(["film", "film_actor", "orders"]);
  });

  it("narrows by connection only with whole words", () => {
    const entries = [entry("staff"), entry("film"), entry("film", "Ventas")];
    // The letters of "fil" are spread over "staff" and "Pagila".
    expect(names(matchEntries(entries, "fil"))).toEqual(["film", "film"]);
    expect(matchEntries(entries, "ventas film").map((item) => item.connection.name)).toEqual([
      "Ventas",
    ]);
  });
});
