import { expect, test } from "vite-plus/test";

import { shortVersion } from "./server-version";

test("keeps the product and version of each engine's banner", () => {
  expect(shortVersion("PostgreSQL 18.1 (Debian 18.1-1.pgdg13+2) on x86_64-pc-linux-gnu")).toBe(
    "PostgreSQL 18.1",
  );
  expect(shortVersion("SQL Server 16.0.4215.2")).toBe("SQL Server 2022");
  expect(shortVersion("SQL Server 99.0.1.0")).toBe("SQL Server 99");
  expect(shortVersion("Oracle AI Database 26ai Free Release 23.26.0.0.0 - Develop, Learn")).toBe(
    "Oracle 26ai",
  );
  expect(shortVersion("Something else 1")).toBe("Something else 1");
});
