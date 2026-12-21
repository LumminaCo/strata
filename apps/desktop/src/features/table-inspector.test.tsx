import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  ObjectDdlView,
  formatBytes,
  shouldDeferObjectDetails,
  type Inspection,
} from "@/features/table-inspector";

const sampleDdl = `CREATE TABLE "strata_demo"."people" (
  "id" integer NOT NULL,
  "full_name" text NOT NULL,
  "email" text,
  PRIMARY KEY ("id")
);`;

describe("ObjectDdlView", () => {
  it("renders a floating top-right Copy DDL button with the copy icon alongside the DDL text", () => {
    const html = renderToStaticMarkup(<ObjectDdlView ddl={sampleDdl} onError={() => {}} />);

    expect(html).toContain('class="object-details object-ddl"');
    expect(html).toContain('class="object-ddl-actions"');
    expect(html).toContain("object-ddl-copy");
    expect(html).toContain("lucide-copy");
    expect(html).toContain("Copy DDL");
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('<span class="tok-keyword">CREATE</span>');
    expect(html.indexOf("object-ddl-actions")).toBeLessThan(html.indexOf("<pre"));
  });
});

it("formats table sizes", () => {
  expect(formatBytes(512)).toBe("512 bytes");
  expect(formatBytes(958_464)).toBe("936 kB");
  expect(formatBytes(1_610_612_736)).toBe("1.5 GB");
});

it("defers object details only while viewing the Data tab of an Oracle relation", () => {
  const base: Inspection = {
    connection: {
      id: "conn-1",
      name: "Oracle Prod",
      kind: "oracle",
      env: "prod",
      host: "db.internal",
      port: 1521,
      database: "ORCL",
      user: "hr",
      secret: "keychain",
      readOnly: true,
      agentAccess: "read",
      allowAgentDdl: false,
      tls: "prefer",
      color: null,
      options: null,
      folder: null,
    },
    database: "ORCL",
    object: { oid: 1, schema: "HR", name: "PEOPLE", kind: "table", rows: null, comment: null },
  };

  expect(shouldDeferObjectDetails(base, "Data")).toBe(true);
  expect(shouldDeferObjectDetails(base, "Structure")).toBe(false);
  expect(shouldDeferObjectDetails(base, "DDL")).toBe(false);
  expect(
    shouldDeferObjectDetails({ ...base, object: { ...base.object, kind: "procedure" } }, "Data"),
  ).toBe(false);
  expect(
    shouldDeferObjectDetails(
      { ...base, connection: { ...base.connection, kind: "postgres" } },
      "Data",
    ),
  ).toBe(false);
});
