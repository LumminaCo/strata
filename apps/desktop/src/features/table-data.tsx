import { useEffect, useRef, useState } from "react";

import { ResultGrid, loadResultGrid } from "@/components/load-result-grid";
import {
  readAggregateFunction,
  saveAggregateFunction,
  type AggregateFunction,
  type NumericAggregateSummary,
} from "@/components/numeric-aggregate";
import { NumericAggregateBar } from "@/components/numeric-aggregate-bar";
import type { ResultSet } from "@/components/result-grid";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import type { CatalogScope, Cell, ColumnMeta, ForeignKeyRef, Page } from "@/ipc/bindings/protocol";
import { dispatch, errorMessage, runQuery } from "@/ipc/client";

import type { CatalogEntry } from "./catalog-explorer";
import { needsFullCellRead } from "./foreign-key-query";
import { QueryCacheBadge } from "./query-cache-badge";
import { ResultFilterInput } from "./result-filter-input";
import { compileSqlWhereExpression } from "./result-query";

export function quoteName(name: string, kind: CatalogEntry["connection"]["kind"]) {
  return kind === "sqlserver"
    ? `[${name.replaceAll("]", "]]")}]`
    : `"${name.replaceAll('"', '""')}"`;
}

export function buildTableDataQuery(options: {
  table: string;
  kind: CatalogEntry["connection"]["kind"];
  columns: readonly ColumnMeta[];
  filter?: string;
  order?: string;
  countOnly?: boolean;
}): string {
  const compiledFilter = options.filter
    ? compileSqlWhereExpression(options.filter, options.columns, options.kind)
    : "";
  const predicate = compiledFilter ? ` WHERE (${compiledFilter})` : "";
  if (options.countOnly) {
    return `SELECT COUNT(*) FROM ${options.table}${predicate}`;
  }
  const ordering = options.order ? ` ORDER BY ${quoteName(options.order, options.kind)}` : "";
  return `SELECT * FROM ${options.table}${predicate}${ordering}`;
}

function withPage(result: ResultSet, page: Page): ResultSet {
  return {
    ...result,
    rows: [...result.rows, ...page.rows],
    more: !page.exhausted,
    capped: page.capped,
  };
}

function tableName(entry: CatalogEntry) {
  return [entry.object.schema, entry.object.name]
    .map((name) => quoteName(name, entry.connection.kind))
    .join(".");
}

interface Props {
  entry: CatalogEntry;
  theme: string;
  credentials: () => Promise<CatalogScope>;
  onValue: (name: string, value: Cell, kind?: string) => void;
  initialFilter?: string;
  onFollowForeignKey?: (options: {
    entry: CatalogEntry;
    target: ForeignKeyRef;
    value: Cell;
    columnKind?: string;
  }) => void;
}

export function TableData({
  entry,
  theme,
  credentials,
  onValue,
  initialFilter = "",
  onFollowForeignKey,
}: Props) {
  const [filter, setFilter] = useState(initialFilter);
  const [order, setOrder] = useState("");
  const [applied, setApplied] = useState({
    filter: initialFilter,
    order: "",
    version: 0,
    bypassCache: false,
    /** Continue past cached rows, which have no cursor to fetch from. */
    resume: false,
  });
  const [result, setResult] = useState<ResultSet>();
  const [knownColumns, setKnownColumns] = useState<ColumnMeta[]>([]);
  const [busy, setBusy] = useState(true);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState("");
  const [count, setCount] = useState<Cell>();
  const [gridAggregate, setGridAggregate] = useState<NumericAggregateSummary | null>(null);
  const [aggregateFn, setAggregateFn] = useState<AggregateFunction>(readAggregateFunction);
  const session = useRef<string | undefined>(undefined);
  const sessionScopeKey = useRef<string | undefined>(undefined);
  const openingSession = useRef<Promise<string> | undefined>(undefined);
  const activeRun = useRef<Promise<void>>(Promise.resolve());
  const loadedText = useRef("");
  const running = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const columnsRef = useRef<ColumnMeta[]>([]);
  const latest = useRef(credentials);
  latest.current = credentials;
  const name = tableName(entry);
  const kind = entry.connection.kind;
  const scopeKey = `${entry.connection.id ?? ""}:${entry.database}`;

  useEffect(() => {
    columnsRef.current = [];
    setKnownColumns([]);
  }, [name, entry.database, entry.connection.id]);

  useEffect(() => {
    const handle = new AbortController();
    lifetime.current = handle;
    return () => {
      handle.abort();
      const id = session.current;
      session.current = undefined;
      sessionScopeKey.current = undefined;
      openingSession.current = undefined;
      if (id) {
        void dispatch("close_session", { sessionId: id }).catch(() => {});
      }
    };
  }, [scopeKey]);

  async function ensureSession(signal: AbortSignal): Promise<string | undefined> {
    const sessionLifetime = lifetime.current;
    if (session.current && sessionScopeKey.current === scopeKey) {
      return session.current;
    }
    if (openingSession.current) {
      const opened = await openingSession.current;
      if (signal.aborted || sessionLifetime?.signal.aborted || lifetime.current !== sessionLifetime)
        return undefined;
      return opened;
    }
    const scope = await latest.current();
    if (signal.aborted || sessionLifetime?.signal.aborted || lifetime.current !== sessionLifetime)
      return undefined;
    const opening = dispatch("open_inspection_session", { scope }).then(
      (connected) => connected.id,
    );
    openingSession.current = opening;
    try {
      const id = await opening;
      if (openingSession.current === opening) openingSession.current = undefined;
      if (sessionLifetime?.signal.aborted || lifetime.current !== sessionLifetime) {
        await dispatch("close_session", { sessionId: id }).catch(() => {});
        return undefined;
      }
      session.current = id;
      sessionScopeKey.current = scopeKey;
      return id;
    } catch (error) {
      if (openingSession.current === opening) openingSession.current = undefined;
      throw error;
    }
  }

  useEffect(() => {
    const queryLifetime = new AbortController();
    const { resume, bypassCache } = applied;
    running.current = true;
    setBusy(true);
    setFetching(resume);
    setError("");
    if (!resume) setResult(undefined);
    let runId: string | undefined;
    let activeSessionId: string | undefined;

    const runPromise = (async () => {
      try {
        await activeRun.current.catch(() => {});
        if (queryLifetime.signal.aborted) return;
        const text = buildTableDataQuery({
          table: name,
          kind,
          columns: columnsRef.current,
          filter: applied.filter,
          order: applied.order,
        });
        loadedText.current = text;
        if (!bypassCache) {
          const scope = await latest.current();
          if (queryLifetime.signal.aborted) return;
          const cached = await dispatch("cached_table_data", { scope, text });
          if (cached) await loadResultGrid();
          if (queryLifetime.signal.aborted) return;
          if (cached) {
            const { columns, rows, more, capped, ...cache } = cached;
            columnsRef.current = columns;
            setKnownColumns(columns);
            setResult({ id: crypto.randomUUID(), index: 0, columns, rows, more, capped, cache });
            return;
          }
        }
        const id = await ensureSession(queryLifetime.signal);
        if (!id || queryLifetime.signal.aborted) return;
        activeSessionId = id;
        let live: ResultSet | undefined;
        let failed = false;
        const show = (next: ResultSet) => {
          live = next;
          // The cached rows stay on screen until the live ones reach past them.
          if (!resume) setResult(next);
        };
        await loadResultGrid();
        if (queryLifetime.signal.aborted) return;
        const executeOn = async (sessionId: string) => {
          runId = crypto.randomUUID();
          await runQuery(
            {
              runId,
              sessionId,
              text,
              target: { selection: [0, text.length] },
              mode: "statement",
              confirmed: false,
              // The cache was already read above, without a session.
              bypassCache: true,
            },
            (event) => {
              if (queryLifetime.signal.aborted) return;
              switch (event.type) {
                case "resultStart":
                  columnsRef.current = event.columns;
                  setKnownColumns(event.columns);
                  show({
                    id: event.cursorId,
                    columns: event.columns,
                    index: 0,
                    rows: event.rows,
                    more: false,
                    capped: false,
                  });
                  break;
                case "rows":
                  if (live && event.cursorId === live.id)
                    show({ ...live, rows: [...live.rows, ...event.rows] });
                  break;
                case "resultPaused":
                case "resultEnd":
                  if (live && event.cursorId === live.id)
                    show({
                      ...live,
                      more: event.type === "resultPaused",
                      capped: event.type === "resultEnd" && event.capped,
                    });
                  break;
                case "error":
                  failed = true;
                  setError(event.error.message);
              }
            },
          );
        };
        try {
          await executeOn(id);
        } catch (error) {
          const message = errorMessage(error);
          if (
            !queryLifetime.signal.aborted &&
            (message.includes("Session does not exist") ||
              message.includes("disconnected") ||
              message.includes("Oracle bridge") ||
              message.includes("connection closed"))
          ) {
            if (session.current === id) {
              session.current = undefined;
              sessionScopeKey.current = undefined;
            }
            void dispatch("close_session", { sessionId: id }).catch(() => {});
            const reopened = await ensureSession(queryLifetime.signal);
            if (!reopened || queryLifetime.signal.aborted) return;
            activeSessionId = reopened;
            await executeOn(reopened);
          } else {
            throw error;
          }
        }
        if (!resume || failed || !live || queryLifetime.signal.aborted) return;
        if (live.more) {
          const page = await dispatch("fetch_more", {
            sessionId: activeSessionId,
            cursorId: live.id,
            count: 500,
          });
          if (queryLifetime.signal.aborted) return;
          live = withPage(live, page);
        }
        setResult(live);
      } catch (error) {
        if (!queryLifetime.signal.aborted) setError(errorMessage(error));
      } finally {
        if (!queryLifetime.signal.aborted) {
          running.current = false;
          setBusy(false);
          setFetching(false);
        }
      }
    })();
    activeRun.current = runPromise;

    return () => {
      queryLifetime.abort();
      if (activeSessionId && runId) {
        void dispatch("stop", { sessionId: activeSessionId, runId }).catch(() => {});
      }
    };
  }, [name, kind, applied, scopeKey]);

  async function fetchRows() {
    if (running.current || !result?.more) return;
    if (result.cache) {
      setApplied((state) => ({
        ...state,
        version: state.version + 1,
        bypassCache: true,
        resume: true,
      }));
      return;
    }
    const sessionId = session.current;
    if (!sessionId) return;
    // The session outlives a result, so a late page or error may belong to the one before.
    const run = activeRun.current;
    const stale = () => activeRun.current !== run || lifetime.current?.signal.aborted;
    running.current = true;
    setBusy(true);
    setFetching(true);
    try {
      const page = await dispatch("fetch_more", { sessionId, cursorId: result.id, count: 500 });
      if (!stale()) setResult((state) => state && withPage(state, page));
    } catch (error) {
      if (!stale()) setError(errorMessage(error));
    } finally {
      if (!stale()) {
        running.current = false;
        setBusy(false);
        setFetching(false);
      }
    }
  }

  async function countRows() {
    const text = buildTableDataQuery({
      table: name,
      kind,
      columns: columnsRef.current,
      filter: applied.filter,
      countOnly: true,
    });
    const cached = !!result?.cache;
    const reusableSessionId =
      !running.current && (cached || !result?.more) && sessionScopeKey.current === scopeKey
        ? session.current
        : undefined;
    if (reusableSessionId) {
      running.current = true;
      try {
        await runQuery(
          {
            runId: crypto.randomUUID(),
            sessionId: reusableSessionId,
            text,
            target: { selection: [0, text.length] },
            mode: "statement",
            confirmed: false,
            // Cached rows do not live in the session, so there is nothing to keep.
            keepResults: !cached,
          },
          (event) => {
            if (lifetime.current?.signal.aborted) return;
            if (event.type === "resultStart") setCount(event.rows[0]?.[0]);
            if (event.type === "error") setError(event.error.message);
          },
        );
      } catch (error) {
        setError(errorMessage(error));
      } finally {
        running.current = false;
      }
      return;
    }
    let id: string | undefined;
    try {
      const scope = await latest.current();
      id = (await dispatch("open_inspection_session", { scope })).id;
      await runQuery(
        {
          runId: crypto.randomUUID(),
          sessionId: id,
          text,
          target: { selection: [0, text.length] },
          mode: "statement",
          confirmed: false,
        },
        (event) => {
          if (lifetime.current?.signal.aborted) return;
          if (event.type === "resultStart") setCount(event.rows[0]?.[0]);
          if (event.type === "error") setError(event.error.message);
        },
      );
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      if (id) await dispatch("close_session", { sessionId: id }).catch(() => {});
    }
  }

  /** The whole value of a cell. The grid only holds the start of long and binary ones. */
  async function fullCell(result: ResultSet, row: number, column: number): Promise<Cell> {
    const cell = result.rows[row]?.[column] ?? null;
    if (!needsFullCellRead(cell, result.columns[column]?.kind)) return cell;
    if (result.cache) {
      return dispatch("cached_table_cell", {
        scope: await latest.current(),
        text: loadedText.current,
        cachedAt: result.cache.cachedAt,
        row,
        column,
      });
    }
    const sessionId = session.current;
    if (!sessionId) return cell;
    return dispatch("get_cell", { sessionId, cursorId: result.id, row, column });
  }

  async function value(row: number, column: number) {
    const sessionId = session.current;
    const meta: ColumnMeta | undefined = result?.columns[column];
    if (!result || !meta) return;
    try {
      const cell = await fullCell(result, row, column);
      if (session.current === sessionId && !lifetime.current?.signal.aborted)
        onValue(meta.name, cell, meta.kind);
    } catch (error) {
      setError(errorMessage(error));
    }
  }

  async function followForeignKey(row: number, column: number) {
    if (!onFollowForeignKey || !result) return;
    const meta: ColumnMeta | undefined = result.columns[column];
    const target = meta?.foreign_key;
    if (!meta || !target) return;
    let cell: Cell;
    try {
      cell = await fullCell(result, row, column);
    } catch (error) {
      setError(errorMessage(error));
      return;
    }
    if (cell === null) return;
    onFollowForeignKey({ entry, target, value: cell, columnKind: meta.kind });
  }

  const availableColumns = result?.columns ?? knownColumns;

  return (
    <div className="table-data">
      <form
        className="table-filters"
        onSubmit={(event) => {
          event.preventDefault();
          setApplied((state) => ({
            filter: filter.trim(),
            order,
            version: state.version + 1,
            bypassCache: false,
            resume: false,
          }));
          setCount(undefined);
        }}
      >
        <ResultFilterInput
          ariaLabel="WHERE expression"
          placeholder="WHERE expression"
          value={filter}
          columns={availableColumns}
          rows={result?.rows ?? []}
          dialect={kind}
          onChange={setFilter}
          onSubmit={() => {
            setApplied((state) => ({
              filter: filter.trim(),
              order,
              version: state.version + 1,
              bypassCache: false,
              resume: false,
            }));
            setCount(undefined);
          }}
        />
        <Select
          aria-label="Order by column"
          value={order}
          onValueChange={setOrder}
          items={[
            { value: "", label: "Order by" },
            ...availableColumns.map((column) => ({ value: column.name, label: column.name })),
          ]}
        />
        <Button type="submit" variant="outline">
          Apply
        </Button>
        <Button type="button" variant="ghost" onClick={() => void countRows()}>
          Count rows
        </Button>
      </form>
      {error && (
        <p className="table-error" role="alert">
          {error}
        </p>
      )}
      {result ? (
        <ResultGrid
          result={result}
          canFetch={result.more && !busy && !error}
          fetching={fetching}
          filter=""
          themeVersion={theme}
          onMore={() => void fetchRows()}
          onCell={(row, column) => void value(row, column)}
          onFollowForeignKey={
            onFollowForeignKey ? (row, column) => void followForeignKey(row, column) : undefined
          }
          onAggregateChange={setGridAggregate}
        />
      ) : (
        <div className="results-empty">{busy ? "Loading table data…" : "No data to display."}</div>
      )}
      <div className="table-data-status" role="status">
        <span>
          {(result?.rows.length ?? 0).toLocaleString("en-US")} rows loaded
          {count !== undefined
            ? ` of ${Number(count).toLocaleString("en-US")}`
            : entry.object.rows !== null
              ? ` of about ${entry.object.rows.toLocaleString("en-US")}`
              : ""}
          {fetching ? ". Fetching rows…" : ""}
        </span>
        {result?.cache && (
          <QueryCacheBadge
            cachedAt={result.cache.cachedAt}
            expiresAt={result.cache.expiresAt}
            originalElapsedMs={result.cache.originalElapsedMs}
            disabled={busy}
            onRefresh={() => {
              setApplied((state) => ({
                ...state,
                version: state.version + 1,
                bypassCache: true,
                resume: false,
              }));
              setCount(undefined);
            }}
          />
        )}
        {result?.more && (
          <Button variant="link" size="xs" disabled={busy} onClick={() => void fetchRows()}>
            Fetch more
          </Button>
        )}
        {result && gridAggregate && (
          <NumericAggregateBar
            summary={gridAggregate}
            fn={aggregateFn}
            onChangeFn={(next) => {
              saveAggregateFunction(next);
              setAggregateFn(next);
            }}
          />
        )}
      </div>
    </div>
  );
}
