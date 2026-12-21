import { describe, expect, it } from "vitest";

import { emptyConnection } from "@/features/connections";
import {
  defaultSettings,
  describeCliStatus,
  describeUpdateStatus,
  formatEndpoint,
  groupConnections,
  isDefaultSettings,
  matchesQuery,
  matchesUpdateQuery,
  parseSettingNumber,
} from "@/features/settings";

describe("settings helpers", () => {
  it("recognizes default settings and detects changes", () => {
    expect(defaultSettings.notify_toast_duration_s).toBe(3);
    expect(isDefaultSettings({ ...defaultSettings })).toBe(true);
    expect(isDefaultSettings({ ...defaultSettings, theme: "dark" })).toBe(false);
    expect(isDefaultSettings({ ...defaultSettings, editor_font_size: 16 })).toBe(false);
    expect(isDefaultSettings({ ...defaultSettings, notify_toast_duration_s: 5 })).toBe(false);
  });

  it("validates integer ranges for numeric settings", () => {
    expect(parseSettingNumber("500", 1, 200_000)).toEqual({ value: 500 });
    expect(parseSettingNumber("0", 0, 4_294_967_295)).toEqual({ value: 0 });
    expect(parseSettingNumber("3", 1, 60)).toEqual({ value: 3 });
    expect("error" in parseSettingNumber("0", 1, 60)).toBe(true);
    expect("error" in parseSettingNumber("61", 1, 60)).toBe(true);
    expect("error" in parseSettingNumber("", 10, 32)).toBe(true);
    expect("error" in parseSettingNumber("9", 10, 32)).toBe(true);
    expect("error" in parseSettingNumber("33", 10, 32)).toBe(true);
    expect("error" in parseSettingNumber("12.5", 10, 32)).toBe(true);
  });

  it("matches multi-word search queries across fields", () => {
    expect(matchesQuery("", "Theme")).toBe(true);
    expect(matchesQuery("agent rows", "Agent default rows", "MCP query limit")).toBe(true);
    expect(matchesQuery("prod confirm", "Confirm production writes")).toBe(true);
    expect(matchesQuery("oracle", "Local PostgreSQL", "postgres")).toBe(false);
  });

  it("groups connections by folder while keeping ungrouped connections first", () => {
    const groups = groupConnections([
      { ...emptyConnection, id: "1", name: "Analytics", folder: "Reporting" },
      { ...emptyConnection, id: "2", name: "Primary", folder: null },
      { ...emptyConnection, id: "3", name: "Warehouse", folder: "Reporting" },
      { ...emptyConnection, id: "4", name: "Staging", folder: "  " },
    ]);

    expect(groups.map((group) => [group.folder, group.items.map((item) => item.name)])).toEqual([
      [null, ["Primary", "Staging"]],
      ["Reporting", ["Analytics", "Warehouse"]],
    ]);
  });

  it("formats connection endpoints with and without user", () => {
    expect(
      formatEndpoint({
        ...emptyConnection,
        user: "postgres",
        host: "db.internal",
        port: 5432,
        database: "pagila",
      }),
    ).toBe("postgres@db.internal:5432/pagila");

    expect(
      formatEndpoint({
        ...emptyConnection,
        user: "",
        host: "mssql",
        port: 1433,
        database: "master",
      }),
    ).toBe("mssql:1433/master");
  });

  it("describes application update states for the General settings card", () => {
    expect(
      describeUpdateStatus({
        version: null,
        checking: false,
        checkState: "idle",
        status: "",
      }),
    ).toBe("Check for newer signed releases of Strata.");

    expect(
      describeUpdateStatus({
        version: null,
        checking: true,
        checkState: "idle",
        status: "",
      }),
    ).toBe("Checking for a newer version of Strata…");

    expect(
      describeUpdateStatus({
        version: null,
        checking: false,
        checkState: "up-to-date",
        status: "",
      }),
    ).toBe("Strata is up to date.");

    expect(
      describeUpdateStatus({
        version: "0.3.0",
        checking: false,
        checkState: "idle",
        status: "",
      }),
    ).toBe("Strata 0.3.0 is ready to install.");

    expect(
      describeUpdateStatus({
        version: "0.3.0",
        checking: false,
        checkState: "idle",
        status: "Downloading Strata 0.3.0…",
      }),
    ).toBe("Downloading Strata 0.3.0…");
  });

  it("matches update search terms", () => {
    expect(matchesUpdateQuery("update")).toBe(true);
    expect(matchesUpdateQuery("check updates")).toBe(true);
    expect(matchesUpdateQuery("release version")).toBe(true);
    expect(matchesUpdateQuery("oracle")).toBe(false);
  });

  it("describes Strata CLI installation states", () => {
    expect(describeCliStatus(null, true)).toBe("Checking Strata CLI installation…");
    expect(
      describeCliStatus(
        {
          installed: true,
          onPath: true,
          needsUpdate: false,
          bundledAvailable: true,
          ephemeral: false,
          path: "/usr/bin/strata",
          installDir: "/usr/bin",
        },
        false,
      ),
    ).toBe("Installed on PATH at /usr/bin/strata.");
    expect(
      describeCliStatus(
        {
          installed: true,
          onPath: false,
          needsUpdate: false,
          bundledAvailable: true,
          ephemeral: false,
          path: "/home/ada/.local/bin/strata",
          installDir: "/home/ada/.local/bin",
        },
        false,
      ),
    ).toBe(
      "Installed at /home/ada/.local/bin/strata. Add /home/ada/.local/bin to PATH to run strata from any shell.",
    );
    expect(
      describeCliStatus(
        {
          installed: false,
          onPath: false,
          needsUpdate: false,
          bundledAvailable: true,
          ephemeral: true,
          path: null,
          installDir: "/home/ada/.local/bin",
        },
        false,
      ),
    ).toBe(
      "Install the strata CLI into /home/ada/.local/bin so MCP configs stay valid after closing the AppImage.",
    );
  });
});
