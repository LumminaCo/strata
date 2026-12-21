import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import type { Object as CatalogObject, TableDetail } from "@/ipc/bindings/protocol";

import { TableStructure, describeIndex, keyColumns, primaryKeyColumns } from "./table-structure";

const film: CatalogObject = {
  oid: 1,
  schema: "public",
  name: "film",
  kind: "table",
  rows: 1000,
  comment: null,
};

function column(name: string, nullable = false) {
  return {
    name,
    db_type: "int4",
    nullable,
    default: null,
    identity: "",
    generated: "",
    comment: null,
  };
}

const detail: TableDetail = {
  columns: [column("film_id"), column("language_id"), column("original_language_id", true)],
  constraints: [
    { name: "film_pkey", sql: "PRIMARY KEY (film_id)", related: null },
    {
      name: "film_language_id_fkey",
      sql: "FOREIGN KEY (language_id) REFERENCES language(language_id)",
      related: { schema: "public", name: "language" },
    },
    { name: "film_year_check", sql: "CHECK (release_year > 1900)", related: null },
  ],
  indexes: [
    {
      name: "film_pkey",
      sql: "CREATE UNIQUE INDEX film_pkey ON public.film USING btree (film_id)",
      related: null,
    },
  ],
  referenced_by: [
    {
      name: "archive.film_copy.copy_fkey",
      sql: "FOREIGN KEY (film_id) REFERENCES film(film_id)",
      related: { schema: "archive", name: "film_copy" },
    },
  ],
  size_bytes: 8192,
};

describe("table structure", () => {
  it("reads key columns from every engine's constraint text", () => {
    expect(keyColumns("PRIMARY KEY (a, b)", "PRIMARY KEY")).toEqual(["a", "b"]);
    expect(keyColumns('FOREIGN KEY ("Order ID") REFERENCES t(id)', "FOREIGN KEY")).toEqual([
      "Order ID",
    ]);
    expect(keyColumns("FOREIGN KEY ([A]]b]) REFERENCES [s].[t] ([id])", "FOREIGN KEY")).toEqual([
      "A]b",
    ]);
    expect(keyColumns("CHECK (a > 1)", "PRIMARY KEY")).toEqual([]);
  });

  it("finds a primary key that SQL Server lists as an index", () => {
    const index = { name: "PK_Product", sql: "PRIMARY KEY ([ProductID])", related: null };
    expect(primaryKeyColumns({ ...detail, constraints: [], indexes: [index] })).toEqual(
      new Set(["ProductID"]),
    );
  });

  it("describes indexes without repeating their names", () => {
    expect(describeIndex(detail.indexes[0]!.sql)).toBe("unique, film_id");
    expect(describeIndex("CREATE INDEX f ON public.film USING gist (fulltext)")).toBe(
      "gist, fulltext",
    );
    expect(describeIndex("CREATE INDEX i ON t USING btree (lower(name), id)")).toBe(
      "lower(name), id",
    );
    expect(describeIndex("CREATE INDEX [IX] ON [dbo].[T] ([A] DESC, [B])")).toBe("A DESC, B");
    expect(describeIndex("PRIMARY KEY ([ProductID])")).toBe("primary key, ProductID");
  });

  it("puts relations, keys and rules on one page", () => {
    const markup = renderToStaticMarkup(
      <TableStructure object={film} detail={detail} onFollow={() => {}} />,
    );
    expect(markup).toContain('aria-label="Relations"');
    // Tables of the same schema go by name, others keep theirs.
    expect(markup).toContain("<strong>language</strong><small>language_id</small>");
    expect(markup).toContain("<strong>archive.film_copy</strong><small>film_id</small>");
    expect(markup).toContain("Primary");
    expect(markup).toContain("CHECK (release_year &gt; 1900)");
  });
});
