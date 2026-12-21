import { describe, expect, it } from "vite-plus/test";

import {
  addMessage,
  applyActivityChanges,
  applyResultStart,
  canReuseSessionPassword,
  changesOnlyAgentAccess,
  beginQueryActivity,
  finishQueryActivity,
  idle,
  removeResultTabs,
  settleWithin,
  updateTabFilePath,
  type Activity,
} from "@/features/use-workspace";
import { emptyConnection } from "@/features/connections";
import type { Connection, DriverOptions, SavedTab, SessionInfo } from "@/ipc/bindings/protocol";

const session: SessionInfo = {
  id: "session-1",
  version: "PostgreSQL 17.0",
  database: "pagila",
  schema: "public",
  elapsedMs: 12,
};

const column = {
  name: "id",
  db_type: "int4",
  kind: "int",
  nullable: false,
  table_oid: null,
  column_id: null,
};

function activityWithOneResult(): Activity {
  const started = beginQueryActivity(idle, session, false);
  const withResult = applyResultStart(started, {
    type: "resultStart",
    cursorId: "cursor-1",
    resultIndex: 0,
    columns: [column],
    rows: [[1]],
  });
  return {
    ...withResult,
    results: withResult.results.map((item) => ({ ...item, more: true })),
    messages: [{ level: "info", text: "1 statement completed in 5 ms", at: 0 }],
    elapsed: 5,
  };
}

describe("result tab activity transitions", () => {
  it("opens results in a new numbered tab and selects it when keepResults is enabled", () => {
    const initial = activityWithOneResult();
    const running = beginQueryActivity(initial, session, true);
    expect(running.results).toHaveLength(1);
    expect(running.results[0]?.more).toBe(false);
    expect(running.selected).toBe("cursor-1");

    const next = applyResultStart(running, {
      type: "resultStart",
      cursorId: "cursor-2",
      resultIndex: 0,
      columns: [column],
      rows: [[2]],
    });
    expect(next.results.map((item) => [item.id, item.index])).toEqual([
      ["cursor-1", 0],
      ["cursor-2", 1],
    ]);
    expect(next.selected).toBe("cursor-2");

    // A second result set from the same run appends without overriding selection.
    const multi = applyResultStart(next, {
      type: "resultStart",
      cursorId: "cursor-3",
      resultIndex: 1,
      columns: [column],
      rows: [[3]],
    });
    expect(multi.results.map((item) => [item.id, item.index])).toEqual([
      ["cursor-1", 0],
      ["cursor-2", 1],
      ["cursor-3", 2],
    ]);
    expect(multi.selected).toBe("cursor-2");
  });

  it("replaces previous results on a normal run", () => {
    const initial = activityWithOneResult();
    const running = beginQueryActivity(initial, session, false);
    expect(running.results).toEqual([]);
    expect(running.selected).toBeNull();

    const next = applyResultStart(running, {
      type: "resultStart",
      cursorId: "cursor-2",
      resultIndex: 0,
      columns: [column],
      rows: [[2]],
    });
    expect(next.results.map((item) => [item.id, item.index])).toEqual([["cursor-2", 0]]);
    expect(next.selected).toBe("cursor-2");
  });

  it("shows messages when a keepResults run finishes without result sets, unless cancelled", () => {
    const initial = activityWithOneResult();
    const running = beginQueryActivity(initial, session, true);

    const finished = finishQueryActivity(
      running,
      { type: "done", statements: 1, elapsedMs: 14 },
      { keepResults: true, resultSets: 0, cancelled: false },
    );
    expect(finished.results).toHaveLength(1);
    expect(finished.selected).toBe("messages");

    const cancelled = finishQueryActivity(
      running,
      { type: "done", statements: 0, elapsedMs: 14 },
      { keepResults: true, resultSets: 0, cancelled: true },
    );
    expect(cancelled.selected).toBe("cursor-1");
  });

  it("closes individual result tabs, adjusts selection, and avoids reusing active numbers", () => {
    const first = activityWithOneResult();
    const second = applyResultStart(beginQueryActivity(first, session, true), {
      type: "resultStart",
      cursorId: "cursor-2",
      resultIndex: 0,
      columns: [column],
      rows: [[2]],
    });

    // Closing an unselected tab keeps the current selection.
    const afterClosingFirst = removeResultTabs(second, ["cursor-1"]);
    expect(afterClosingFirst.results.map((item) => item.id)).toEqual(["cursor-2"]);
    expect(afterClosingFirst.selected).toBe("cursor-2");

    // Reordering results still assigns a unique next index past the highest active index.
    const reordered: Activity = {
      ...second,
      results: [...second.results].reverse(),
    };
    const afterReorder = applyResultStart(beginQueryActivity(reordered, session, true), {
      type: "resultStart",
      cursorId: "cursor-3",
      resultIndex: 0,
      columns: [column],
      rows: [[3]],
    });
    expect(afterReorder.results.map((item) => [item.id, item.index])).toEqual([
      ["cursor-2", 1],
      ["cursor-1", 0],
      ["cursor-3", 2],
    ]);

    // Closing the selected last tab falls back to the previous result, then Messages.
    const afterClosingThird = removeResultTabs(afterReorder, ["cursor-3"]);
    expect(afterClosingThird.selected).toBe("cursor-1");

    const afterClosingAll = removeResultTabs(afterClosingThird, ["cursor-1", "cursor-2"]);
    expect(afterClosingAll.results).toEqual([]);
    expect(afterClosingAll.selected).toBe("messages");
  });

  it("applies custom result titles when running named queries in a new result tab", () => {
    const initial = activityWithOneResult();
    const running = beginQueryActivity(initial, session, true);

    const first = applyResultStart(
      running,
      {
        type: "resultStart",
        cursorId: "cursor-2",
        resultIndex: 0,
        columns: [column],
        rows: [[2]],
      },
      "  Active users  ",
    );
    expect(first.results[1]?.title).toBe("Active users");
    expect(first.selected).toBe("cursor-2");

    const second = applyResultStart(
      first,
      {
        type: "resultStart",
        cursorId: "cursor-3",
        resultIndex: 1,
        columns: [column],
        rows: [[3]],
      },
      "Active users",
    );
    expect(second.results[2]?.title).toBe("Active users (2)");
    expect(second.selected).toBe("cursor-2");
  });

  it("attaches cache metadata and formats cached completion messages", () => {
    const running = beginQueryActivity(idle, session, false);
    const sourceQuery = {
      text: "SELECT id FROM users",
      target: { cursor: 0 } as const,
      mode: "statement" as const,
    };
    const withCached = applyResultStart(
      running,
      {
        type: "resultStart",
        cursorId: "cursor-cached",
        resultIndex: 0,
        columns: [column],
        rows: [[1]],
        cachedAt: 1_700_000_000_000,
        cacheExpiresAt: 1_700_000_120_000,
        originalElapsedMs: 840,
      },
      undefined,
      sourceQuery,
    );
    expect(withCached.results[0]?.cache).toEqual({
      cachedAt: 1_700_000_000_000,
      expiresAt: 1_700_000_120_000,
      originalElapsedMs: 840,
    });
    expect(withCached.results[0]?.sourceQuery).toEqual(sourceQuery);

    const done = finishQueryActivity(
      withCached,
      {
        type: "done",
        statements: 1,
        elapsedMs: 2,
        fromCache: true,
        originalElapsedMs: 840,
      },
      { keepResults: false, resultSets: 1, cancelled: false },
    );
    expect(done.messages.at(-1)?.text).toBe(
      "1 statement completed in 2 ms (cached, originally 840 ms)",
    );
  });
});

describe("tab file path persistence helper", () => {
  it("stores, updates, and clears a tab file path without mutating unrelated tabs", () => {
    const tabs: SavedTab[] = [
      { id: "t1", connectionId: "c1", text: "SELECT 1;" },
      { id: "t2", connectionId: "c1", text: "SELECT 2;" },
    ];

    const linked = updateTabFilePath(tabs, "t1", "/home/ada/Documents/Strata/report.sql");
    expect(linked[0]?.filePath).toBe("/home/ada/Documents/Strata/report.sql");
    expect(linked[1]).toBe(tabs[1]);

    // Re-saving to the same path is a no-op and preserves reference equality.
    expect(updateTabFilePath(linked, "t1", " /home/ada/Documents/Strata/report.sql ")).toBe(linked);

    // Save As updates only the targeted tab to the new file path.
    const moved = updateTabFilePath(linked, "t1", "/home/ada/Documents/Strata/report_v2.sql");
    expect(moved[0]?.filePath).toBe("/home/ada/Documents/Strata/report_v2.sql");

    // Clearing removes the optional field cleanly.
    const cleared = updateTabFilePath(moved, "t1", "   ");
    expect("filePath" in (cleared[0] ?? {})).toBe(false);
  });
});

describe("temporary credentials after a profile edit", () => {
  const options: DriverOptions = {
    session_mode: "independent",
    pool_size: null,
    instance: null,
    auth: null,
    encrypt: null,
    encryption: null,
    trust_server_cert: null,
    service_name: null,
    sid: null,
    descriptor: null,
    role: null,
    wallet: null,
  };
  const profile: Connection = {
    ...emptyConnection,
    id: "pagila",
    name: "Pagila",
    host: "127.0.0.1",
    port: 16432,
    user: "postgres",
    database: "pagila",
    secret: "prompt",
    options,
  };

  it("keeps a prompted credential across all mode changes and pool resizing", () => {
    const profiles: Connection[] = [
      profile,
      { ...profile, options: { ...options, session_mode: "shared" } },
      { ...profile, options: { ...options, session_mode: "pool", pool_size: 4 } },
      { ...profile, options: { ...options, session_mode: "pool", pool_size: 2 } },
    ];
    for (const before of profiles) {
      for (const after of profiles) expect(canReuseSessionPassword(before, after)).toBe(true);
    }
  });

  it("never transfers credentials between profiles or authentication targets", () => {
    expect(canReuseSessionPassword(undefined, profile)).toBe(false);
    const edits: Partial<Connection>[] = [
      { id: null },
      { id: "copy" },
      { kind: "oracle" },
      { host: "other" },
      { port: 5432 },
      { user: "reader" },
      { database: "other" },
      { secret: "env:DB_PASSWORD" },
      { secret: "keychain" },
      { tls: "disable" },
      { options: { ...options, auth: "windows" } },
      { options: { ...options, descriptor: "other" } },
      { options: { ...options, instance: "new" } },
      { options: { ...options, role: "SYSDBA" } },
      { options: { ...options, service_name: "FREEPDB1" } },
    ];
    for (const edit of edits) {
      expect(canReuseSessionPassword(profile, { ...profile, ...edit })).toBe(false);
    }
  });
});

describe("batched query events", () => {
  it("applies queued changes in order without touching other tabs", () => {
    const other = activityWithOneResult();
    const next = applyActivityChanges({ other }, [
      { id: "tab", change: addMessage("info", "first") },
      { id: "tab", change: addMessage("error", "second", true) },
    ]);
    expect(next.other).toBe(other);
    expect(next.tab?.messages.map((message) => message.text)).toEqual(["first", "second"]);
    expect(next.tab?.selected).toBe("messages");
  });
});

describe("closing database sessions", () => {
  it("does not let a failed or unresponsive session block the window from closing", async () => {
    const lost = Promise.reject(new Error("Timed out"));
    await expect(settleWithin([lost, Promise.resolve()], 60_000)).resolves.toBeUndefined();
    await expect(settleWithin([new Promise(() => {})], 5)).resolves.toBeUndefined();
  });
});

describe("changesOnlyAgentAccess", () => {
  const saved: Connection = { ...emptyConnection, id: "pagila", name: "Pagila", host: "db" };

  it("keeps sessions open when only agent permissions change", () => {
    expect(
      changesOnlyAgentAccess(saved, { ...saved, agentAccess: "write", allowAgentDdl: true }),
    ).toBe(true);
  });

  it("closes them for anything a session depends on", () => {
    expect(changesOnlyAgentAccess(undefined, saved)).toBe(false);
    expect(changesOnlyAgentAccess(saved, { ...saved, host: "other" })).toBe(false);
    expect(changesOnlyAgentAccess(saved, { ...saved, readOnly: true })).toBe(false);
    expect(changesOnlyAgentAccess(saved, { ...saved, agentAccess: "read", env: "prod" })).toBe(
      false,
    );
  });
});
