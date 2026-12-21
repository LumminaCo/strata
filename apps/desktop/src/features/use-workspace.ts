import { useCallback, useEffect, useRef, useState } from "react";

import { loadResultGrid } from "@/components/load-result-grid";
import type { ResultSet, ResultSourceQuery } from "@/components/result-grid";
import type { EditorDiagnostic } from "@/components/sql-editor";
import type { QueryCompletion } from "@/features/query-notifications";
import {
  moveItemByOffset,
  normalizeTabTitle,
  reorderById,
  reorderByOrder,
  scriptTabLabel,
  type DropPlacement,
} from "@/features/tab-order";
import type {
  CatalogScope,
  Cell,
  Connection,
  DriverOptions,
  ErrorDto,
  RunEvent,
  RunMode,
  SavedTab,
  SessionInfo,
  Settings,
  TransactionState,
  Target,
  Workspace,
} from "@/ipc/bindings/protocol";
import { dispatch, errorMessage, runQuery } from "@/ipc/client";

export interface QueryMessage {
  level: string;
  text: string;
  /** Epoch milliseconds, shown beside the message. */
  at: number;
  error?: ErrorDto;
}

export interface Activity {
  session?: SessionInfo;
  busy?: "Connecting" | "Running" | "Stopping" | "Fetching rows";
  fetching?: string;
  results: ResultSet[];
  selected: string | null;
  messages: QueryMessage[];
  elapsed?: number;
  queryStartedAt?: number;
  diagnostic?: EditorDiagnostic;
  dbmsOutput?: boolean;
  transaction?: TransactionState;
}

interface Job {
  stopped: boolean;
  sessionId?: string;
  runId?: string;
}

interface Query {
  text: string;
  target: Target;
  mode: RunMode;
  keepResults?: boolean;
  bypassCache?: boolean;
  resultTitle?: string;
}

// The core gives an unresponsive database three seconds before it drops the connection.
const SESSION_CLOSE_TIMEOUT_MS = 4_000;
const FRAME_MS = 16;

type ActivityChange = (value: Activity) => Activity;

type Modal =
  | {
      kind: "password";
      name: string;
      submit: (password: string, saveToKeychain: boolean) => void;
      cancel?: () => void;
    }
  | {
      kind: "query";
      connection: Connection;
      reason: string;
      sql: string;
      manual: boolean;
      submit: () => void;
    };

export function queryMessage(level: string, text: string, error?: ErrorDto): QueryMessage {
  return { level, text, at: Date.now(), ...(error ? { error } : {}) };
}

export const idle: Activity = { results: [], selected: null, messages: [] };

/** Agent permissions do not affect open sessions, so changing them alone keeps every tab connected. */
export function changesOnlyAgentAccess(previous: Connection | undefined, next: Connection) {
  const sessionFields = (value: Connection) =>
    JSON.stringify({ ...value, agentAccess: null, allowAgentDdl: null }, Object.keys(next).sort());
  return (
    !!previous &&
    JSON.stringify(previous.options) === JSON.stringify(next.options) &&
    sessionFields(previous) === sessionFields(next)
  );
}

// Only session scheduling may change while reusing a prompted credential.
export function canReuseSessionPassword(previous: Connection | undefined, next: Connection) {
  if (
    !previous?.id ||
    previous.id !== next.id ||
    previous.secret !== "prompt" ||
    next.secret !== "prompt" ||
    previous.options?.auth === "windows"
  )
    return false;

  const fields = Object.keys(previous) as (keyof Connection)[];
  if (fields.some((key) => key !== "options" && previous[key] !== next[key])) return false;

  const keys = Object.keys({ ...previous.options, ...next.options }) as (keyof DriverOptions)[];
  return keys.every(
    (key) =>
      key === "session_mode" ||
      key === "pool_size" ||
      (previous.options?.[key] ?? null) === (next.options?.[key] ?? null),
  );
}

export function beginQueryActivity(
  current: Activity,
  session: SessionInfo,
  keepResults = false,
): Activity {
  if (keepResults) {
    return {
      ...current,
      session,
      busy: "Running",
      diagnostic: undefined,
      elapsed: undefined,
      results: current.results.map((result) => ({ ...result, more: false })),
    };
  }
  return {
    ...idle,
    session,
    busy: "Running",
    dbmsOutput: current.dbmsOutput,
    transaction: current.transaction,
  };
}

export function applyResultStart(
  current: Activity,
  event: Extract<RunEvent, { type: "resultStart" }>,
  resultTitle?: string,
  sourceQuery?: ResultSourceQuery,
): Activity {
  const nextIndex = current.results.reduce((max, item) => Math.max(max, item.index), -1) + 1;
  const normalizedTitle = resultTitle ? normalizeTabTitle(resultTitle) : undefined;
  const title = normalizedTitle
    ? event.resultIndex === 0
      ? normalizedTitle
      : normalizeTabTitle(`${normalizedTitle} (${event.resultIndex + 1})`)
    : undefined;
  const cache =
    event.cachedAt !== undefined && event.cacheExpiresAt !== undefined
      ? {
          cachedAt: event.cachedAt,
          expiresAt: event.cacheExpiresAt,
          ...(event.originalElapsedMs !== undefined
            ? { originalElapsedMs: event.originalElapsedMs }
            : {}),
        }
      : undefined;
  return {
    ...current,
    selected: event.resultIndex === 0 ? event.cursorId : (current.selected ?? event.cursorId),
    results: [
      ...current.results,
      {
        id: event.cursorId,
        columns: event.columns,
        index: nextIndex,
        ...(title !== undefined ? { title } : {}),
        ...(cache !== undefined ? { cache } : {}),
        ...(sourceQuery !== undefined ? { sourceQuery } : {}),
        rows: event.rows,
        more: false,
        capped: false,
      },
    ],
  };
}

export function finishQueryActivity(
  current: Activity,
  event: Extract<RunEvent, { type: "done" }>,
  options: { keepResults?: boolean; resultSets: number; cancelled: boolean },
): Activity {
  const cacheNote = event.fromCache
    ? event.originalElapsedMs !== undefined
      ? ` (cached, originally ${event.originalElapsedMs} ms)`
      : " (cached)"
    : "";
  return {
    ...current,
    selected:
      options.keepResults && options.resultSets === 0 && !options.cancelled
        ? "messages"
        : current.selected,
    elapsed: event.elapsedMs,
    messages: [
      ...current.messages,
      queryMessage(
        "info",
        `${event.statements} ${event.statements === 1 ? "statement" : "statements"} completed in ${event.elapsedMs} ms${cacheNote}`,
      ),
    ],
  };
}

export function addMessage(level: string, text: string, show = false): ActivityChange {
  // Created here so the time is the event's, not that of the frame that renders it.
  const message = queryMessage(level, text);
  return (current) => ({
    ...current,
    selected: show ? "messages" : current.selected,
    messages: [...current.messages, message],
  });
}

export function applyActivityChanges(
  activities: Record<string, Activity>,
  changes: readonly { id: string; change: ActivityChange }[],
): Record<string, Activity> {
  const next = { ...activities };
  for (const { id, change } of changes) next[id] = change(next[id] ?? idle);
  return next;
}

/** Resolves when every task settles, or after the timeout if some never do. */
export async function settleWithin(tasks: readonly Promise<unknown>[], timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  await Promise.race([Promise.allSettled(tasks), timeout]);
  clearTimeout(timer);
}

export function removeResultTabs(current: Activity, resultIds: string[]): Activity {
  const targets = new Set(resultIds);
  if (current.fetching) targets.delete(current.fetching);
  if (targets.size === 0) return current;
  const remaining = current.results.filter((item) => !targets.has(item.id));
  if (remaining.length === current.results.length) return current;
  let selected = current.selected;
  if (selected && targets.has(selected)) {
    const removedIndex = current.results.findIndex((item) => item.id === selected);
    const fallbackIndex =
      removedIndex >= 0
        ? current.results.slice(0, removedIndex).filter((item) => !targets.has(item.id)).length
        : 0;
    selected =
      (remaining[fallbackIndex] ?? remaining[fallbackIndex - 1] ?? remaining[0])?.id ??
      (current.messages.length ? "messages" : null);
  }
  return { ...current, results: remaining, selected };
}

export function updateTabFilePath(
  tabs: readonly SavedTab[],
  id: string,
  filePath: string | undefined,
): SavedTab[] {
  const normalized = filePath?.trim() || undefined;
  let changed = false;
  const next = tabs.map((item) => {
    if (item.id !== id) return item;
    if (item.filePath === normalized) return item;
    changed = true;
    if (normalized === undefined) {
      const { filePath: _removed, ...rest } = item;
      return rest;
    }
    return { ...item, filePath: normalized };
  });
  return changed ? next : (tabs as SavedTab[]);
}

export interface UseWorkspaceOptions {
  onQueryComplete?: (completion: QueryCompletion) => void;
  onWorkspaceLoad?: (workspace: Workspace) => void;
}

export function useWorkspace(options?: UseWorkspaceOptions) {
  const [profiles, setProfiles] = useState<Connection[]>([]);
  const [workspace, setWorkspace] = useState<Workspace>();
  const [activities, setActivities] = useState<Record<string, Activity>>({});
  const [modal, setModal] = useState<Modal>();
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [settings, setSettings] = useState<Settings>();
  const [noticeState, setNoticeState] = useState({ id: 0, text: "" });
  const notice = noticeState.text;
  const setNotice = useCallback((text: string) => {
    setNoticeState((current) => ({ id: text ? current.id + 1 : current.id, text }));
  }, []);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const jobs = useRef(new Map<string, Job>());
  const stopping = useRef(new Set<string>());
  const sessions = useRef(new Map<string, SessionInfo>());
  const passwords = useRef(new Map<string, string>());
  const saved = useRef<Workspace | undefined>(undefined);
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const tabsRef = useRef<SavedTab[]>([]);
  const queuedChanges = useRef<{ id: string; change: ActivityChange }[]>([]);
  const queueTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onQueryCompleteRef = useRef(options?.onQueryComplete);
  onQueryCompleteRef.current = options?.onQueryComplete;
  const onWorkspaceLoadRef = useRef(options?.onWorkspaceLoad);
  onWorkspaceLoadRef.current = options?.onWorkspaceLoad;

  const queueSave = useCallback((snapshot: Workspace) => {
    const save = saves.current
      .catch(() => {})
      .then(async () => {
        if (snapshot === saved.current) return;
        await dispatch("workspace_save", { workspace: snapshot });
        saved.current = snapshot;
      });
    saves.current = save;
    return save;
  }, []);

  useEffect(() => {
    let current = true;
    void dispatch("workspace_bootstrap").then(
      ({ connections, workspace: restored, settings }) => {
        if (!current) return;
        const activeTab = restored.tabs.some((tab) => tab.id === restored.activeTab)
          ? restored.activeTab
          : (restored.tabs[0]?.id ?? null);
        const loaded = { ...restored, activeTab };
        saved.current = loaded;
        setProfiles(connections);
        setSettings(settings);
        setWorkspace(loaded);
        onWorkspaceLoadRef.current?.(loaded);
        setNotice("");
      },
      (error: unknown) => {
        if (current) setNotice(errorMessage(error));
      },
    );
    return () => {
      current = false;
    };
  }, [loadAttempt]);

  useEffect(() => {
    if (!workspace || workspace === saved.current) return;
    const timer = setTimeout(() => {
      void queueSave(workspace).catch((error: unknown) => setNotice(errorMessage(error)));
    }, 2_000);
    saveTimer.current = timer;
    return () => clearTimeout(timer);
  }, [queueSave, workspace]);

  const tabs = workspace?.tabs ?? [];
  tabsRef.current = tabs;
  const tab = tabs.find((value) => value.id === workspace?.activeTab);
  const profile = profiles.find((value) => value.id === tab?.connectionId);
  const active = tab ? (activities[tab.id] ?? idle) : idle;

  function selectTab(id: string) {
    setWorkspace((current) => current && { ...current, activeTab: id });
  }

  function addTab(
    connectionId: string,
    database?: string,
    text = "",
    schema?: string,
    filePath?: string,
  ): string | null {
    if (!workspace || workspace.tabs.length >= 100) {
      setNotice("Close a tab before opening another.");
      return null;
    }
    const normalizedPath = filePath?.trim() || undefined;
    const newTab: SavedTab = {
      id: crypto.randomUUID(),
      connectionId,
      ...(database !== undefined ? { database } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...(normalizedPath !== undefined ? { filePath: normalizedPath } : {}),
      text,
    };
    setWorkspace((current) => current && { tabs: [...current.tabs, newTab], activeTab: newTab.id });
    return newTab.id;
  }

  function openAndRunTab(options: {
    connectionId: string;
    database?: string;
    schema?: string;
    text: string;
    title?: string;
    mode?: RunMode;
  }): string | null {
    if (!workspace || workspace.tabs.length >= 100) {
      setNotice("Close a tab before opening another.");
      return null;
    }
    const connection = profiles.find((entry) => entry.id === options.connectionId);
    if (!connection) return null;
    const normalizedTitle =
      options.title === undefined ? undefined : normalizeTabTitle(options.title);
    const mode = options.mode ?? "statement";
    const newTab: SavedTab = {
      id: crypto.randomUUID(),
      connectionId: options.connectionId,
      ...(normalizedTitle !== undefined ? { title: normalizedTitle } : {}),
      database: options.database,
      schema: options.schema,
      text: options.text,
    };
    setWorkspace((current) => current && { tabs: [...current.tabs, newTab], activeTab: newTab.id });
    void execute(newTab, connection, {
      text: options.text,
      target: mode === "script" ? { cursor: 0 } : { selection: [0, options.text.length] },
      mode,
      resultTitle: normalizedTitle,
    });
    return newTab.id;
  }

  function moveTab(direction: number) {
    if (!tab || tabs.length < 2) return;
    const index = tabs.indexOf(tab);
    const next = tabs[(index + direction + tabs.length) % tabs.length];
    if (next) selectTab(next.id);
  }

  function closeSession(id: string) {
    const job = jobs.current.get(id);
    if (job) job.stopped = true;
    const session = sessions.current.get(id);
    sessions.current.delete(id);
    if (session) void dispatch("close_session", { sessionId: session.id }).catch(() => {});
  }

  function closeTab(id: string) {
    closeTabs([id]);
  }

  function closeTabs(ids: string[]) {
    const targets = new Set(ids);
    if (targets.size === 0) return;
    for (const id of targets) {
      closeSession(id);
      jobs.current.delete(id);
    }
    flushQueuedChanges();
    setActivities((current) => {
      let changed = false;
      const next = { ...current };
      for (const id of targets) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : current;
    });
    setWorkspace((current) => {
      if (!current) return current;
      const remaining = current.tabs.filter((item) => !targets.has(item.id));
      if (remaining.length === current.tabs.length) return current;
      let activeTab = current.activeTab;
      if (!activeTab || targets.has(activeTab)) {
        const activeIndex = current.tabs.findIndex((item) => item.id === current.activeTab);
        const fallbackIndex =
          activeIndex >= 0
            ? current.tabs.slice(0, activeIndex).filter((item) => !targets.has(item.id)).length
            : 0;
        activeTab =
          (remaining[fallbackIndex] ?? remaining[fallbackIndex - 1] ?? remaining[0])?.id ?? null;
      }
      return { tabs: remaining, activeTab };
    });
  }

  function renameTab(id: string, title: string | undefined) {
    const normalized = title === undefined ? undefined : normalizeTabTitle(title);
    setWorkspace(
      (current) =>
        current && {
          ...current,
          tabs: current.tabs.map((item) => {
            if (item.id !== id) return item;
            if (normalized === undefined) {
              const { title: _removed, ...rest } = item;
              return rest;
            }
            return { ...item, title: normalized };
          }),
        },
    );
  }

  function setTabFilePath(id: string, filePath: string | undefined) {
    setWorkspace((current) => {
      if (!current) return current;
      const nextTabs = updateTabFilePath(current.tabs, id, filePath);
      return nextTabs === current.tabs ? current : { ...current, tabs: nextTabs };
    });
  }

  function reorderTabs(activeId: string, targetId: string, placement: DropPlacement) {
    setWorkspace((current) => {
      if (!current) return current;
      const nextTabs = reorderById(current.tabs, activeId, targetId, placement, (item) => item.id);
      return nextTabs === current.tabs ? current : { ...current, tabs: nextTabs };
    });
  }

  function shiftTab(id: string, delta: -1 | 1) {
    setWorkspace((current) => {
      if (!current) return current;
      const nextTabs = moveItemByOffset(current.tabs, id, delta, (item) => item.id);
      return nextTabs === current.tabs ? current : { ...current, tabs: nextTabs };
    });
  }

  function duplicateTab(id: string) {
    if (!workspace || workspace.tabs.length >= 100) {
      setNotice("Close a tab before opening another.");
      return;
    }
    const source = workspace.tabs.find((item) => item.id === id);
    if (!source) return;
    const copyTitle = source.title ? normalizeTabTitle(`${source.title} copy`) : undefined;
    const duplicated: SavedTab = {
      id: crypto.randomUUID(),
      connectionId: source.connectionId,
      ...(copyTitle !== undefined ? { title: copyTitle } : {}),
      ...(source.database !== undefined ? { database: source.database } : {}),
      ...(source.schema !== undefined ? { schema: source.schema } : {}),
      text: source.text,
    };
    setWorkspace((current) => {
      if (!current || current.tabs.length >= 100) return current;
      const insertAt = current.tabs.findIndex((item) => item.id === id);
      const nextTabs = [...current.tabs];
      nextTabs.splice(insertAt >= 0 ? insertAt + 1 : nextTabs.length, 0, duplicated);
      return { tabs: nextTabs, activeTab: duplicated.id };
    });
  }

  function renameResult(tabId: string, resultId: string, title: string | undefined) {
    const normalized = title === undefined ? undefined : normalizeTabTitle(title);
    update(tabId, (current) =>
      withResult(current, resultId, (result) => {
        if (normalized === undefined) {
          const { title: _removed, ...rest } = result;
          return rest;
        }
        return { ...result, title: normalized };
      }),
    );
  }

  function reorderResults(
    tabId: string,
    activeId: string,
    targetId: string,
    placement: DropPlacement,
  ) {
    update(tabId, (current) => {
      const nextResults = reorderById(
        current.results,
        activeId,
        targetId,
        placement,
        (item) => item.id,
      );
      return nextResults === current.results ? current : { ...current, results: nextResults };
    });
  }

  function shiftResult(tabId: string, resultId: string, delta: -1 | 1) {
    update(tabId, (current) => {
      const nextResults = moveItemByOffset(current.results, resultId, delta, (item) => item.id);
      return nextResults === current.results ? current : { ...current, results: nextResults };
    });
  }

  function syncResultOrder(tabId: string, orderedIds: readonly string[]) {
    update(tabId, (current) => {
      const nextResults = reorderByOrder(current.results, orderedIds, (item) => item.id);
      return nextResults === current.results ? current : { ...current, results: nextResults };
    });
  }

  function closeResults(tabId: string, resultIds: string[]) {
    if (resultIds.length === 0) return;
    const fetching = activities[tabId]?.fetching;
    const droppable = resultIds.filter((cursorId) => cursorId !== fetching);
    update(tabId, (current) => removeResultTabs(current, resultIds));
    const session = sessions.current.get(tabId);
    if (session) {
      for (const cursorId of droppable) {
        void dispatch("drop_result", { sessionId: session.id, cursorId }).catch(() => {});
      }
    }
  }

  function editText(id: string, text: string) {
    setWorkspace(
      (current) =>
        current && {
          ...current,
          tabs: current.tabs.map((item) => (item.id === id ? { ...item, text } : item)),
        },
    );
  }

  function update(id: string, change: ActivityChange) {
    flushQueuedChanges();
    setActivities((current) => applyActivityChanges(current, [{ id, change }]));
  }

  // A script can emit thousands of events per second. Render them once per frame.
  function queueUpdate(id: string, change: ActivityChange) {
    queuedChanges.current.push({ id, change });
    queueTimer.current ??= setTimeout(flushQueuedChanges, FRAME_MS);
  }

  function flushQueuedChanges() {
    clearTimeout(queueTimer.current);
    queueTimer.current = undefined;
    const changes = queuedChanges.current;
    if (changes.length === 0) return;
    queuedChanges.current = [];
    setActivities((current) => applyActivityChanges(current, changes));
  }

  function setPanel(id: string, selected: string | null) {
    update(id, (current) => ({ ...current, selected }));
  }

  function getEditSession(value: Connection) {
    if (!value.id) return;
    const previous = profiles.find((existing) => existing.id === value.id);
    return {
      password: canReuseSessionPassword(previous, value)
        ? passwords.current.get(value.id)
        : undefined,
      transactionAtRisk: tabs.some(
        (item) => item.connectionId === value.id && transactionAtRisk(item.id),
      ),
    };
  }

  function saveProfile(value: Connection, password?: string) {
    if (!value.id) return;
    const id = value.id;
    const previous = profiles.find((existing) => existing.id === id);
    const alreadyExists = !!previous;
    if (password === undefined && changesOnlyAgentAccess(previous, value)) {
      setProfiles((current) => current.map((existing) => (existing.id === id ? value : existing)));
      return;
    }
    if (password !== undefined) passwords.current.set(id, password);
    else if (!canReuseSessionPassword(previous, value)) passwords.current.delete(id);
    setCatalogRevision((value) => value + 1);
    setProfiles((current) =>
      alreadyExists
        ? current.map((existing) => (existing.id === id ? value : existing))
        : [...current, value],
    );
    if (alreadyExists) {
      if (previous.kind !== value.kind || previous.database !== value.database) {
        setWorkspace(
          (current) =>
            current && {
              ...current,
              tabs: current.tabs.map((item) =>
                item.connectionId === id ? { ...item, schema: undefined } : item,
              ),
            },
        );
      }
      for (const item of tabs.filter((item) => item.connectionId === id)) {
        closeSession(item.id);
        jobs.current.delete(item.id);
        update(item.id, () => idle);
      }
    } else {
      addTab(id);
    }
  }

  async function deleteProfile(id: string) {
    try {
      await dispatch("delete_connection", { id });
      passwords.current.delete(id);
      setCatalogRevision((value) => value + 1);
      setProfiles((current) => current.filter((value) => value.id !== id));
      for (const item of tabs.filter((item) => item.connectionId === id)) {
        closeSession(item.id);
        jobs.current.delete(item.id);
        update(item.id, () => idle);
      }
    } catch (error) {
      setNotice(errorMessage(error));
    }
  }

  function receive(
    id: string,
    kind: Connection["kind"],
    query: Query,
    event: RunEvent,
    spans: Map<number, [number, number]>,
    outcome: { resultSets: number; cancelled: boolean },
  ) {
    switch (event.type) {
      case "statementStart":
        spans.set(event.index, event.span);
        break;
      case "resultStart":
        queueUpdate(id, (current) =>
          applyResultStart(current, event, query.resultTitle, {
            text: query.text,
            target: query.target,
            mode: query.mode,
          }),
        );
        break;
      case "rows":
        queueUpdate(id, (current) =>
          withResult(current, event.cursorId, (result) => ({
            ...result,
            rows: [...result.rows, ...event.rows],
          })),
        );
        break;
      case "resultPaused":
      case "resultEnd":
        queueUpdate(id, (current) =>
          withResult(current, event.cursorId, (result) => ({
            ...result,
            more: event.type === "resultPaused",
            capped: event.type === "resultEnd" && event.capped,
          })),
        );
        break;
      case "affected":
        queueUpdate(
          id,
          addMessage(
            "info",
            `Statement ${event.statementIndex + 1}: ${event.rows.toLocaleString()} ${event.rows === 1 ? "row" : "rows"} affected`,
          ),
        );
        break;
      case "message":
        queueUpdate(id, addMessage(event.level, event.text));
        break;
      case "error": {
        const span = spans.get(event.statementIndex);
        const error = event.error;
        const message = queryMessage(
          error.kind === "cancelled" ? "info" : "error",
          error.message,
          error,
        );
        if (error.kind === "bridge") closeSession(id);
        queueUpdate(id, (current) => ({
          ...current,
          selected: error.kind === "cancelled" ? current.selected : "messages",
          messages: [...current.messages, message],
          session: error.kind === "bridge" ? undefined : current.session,
          diagnostic: span && error.kind === "db" ? { text: query.text, span, error } : undefined,
        }));
        break;
      }
      case "transactionState":
        queueUpdate(id, (current) => ({
          ...current,
          transaction: { manual: event.manual, open: event.open },
        }));
        break;
      case "sessionContext": {
        const context = { database: event.database, schema: event.schema };
        const session = sessions.current.get(id);
        if (session) sessions.current.set(id, { ...session, ...context });
        queueUpdate(id, (current) =>
          current.session ? { ...current, session: { ...current.session, ...context } } : current,
        );
        if (kind !== "sqlserver") {
          setWorkspace(
            (current) =>
              current && {
                ...current,
                tabs: current.tabs.map((item) =>
                  item.id === id ? { ...item, schema: event.schema ?? undefined } : item,
                ),
              },
          );
        }
        break;
      }
      case "catalogChanged":
        setCatalogRevision((value) => value + 1);
        break;
      case "done":
        if (!event.fromCache) setHistoryRevision((value) => value + 1);
        queueUpdate(id, (current) =>
          finishQueryActivity(current, event, {
            keepResults: query.keepResults,
            resultSets: outcome.resultSets,
            cancelled: outcome.cancelled,
          }),
        );
    }
  }

  function appendMessage(id: string, level: string, text: string, show = false) {
    update(id, addMessage(level, text, show));
  }

  async function persistPromptPassword(connection: Connection, password: string) {
    if (!connection.id || !password) return false;
    try {
      const saved = await dispatch("save_connection", {
        profile: { ...connection, secret: "keychain" },
        password,
      });
      if (!saved.id) return false;
      passwords.current.delete(saved.id);
      setProfiles((current) =>
        current.map((existing) => (existing.id === saved.id ? saved : existing)),
      );
      return true;
    } catch (error) {
      setNotice(errorMessage(error));
      return false;
    }
  }

  async function execute(
    item: SavedTab,
    connection: Connection,
    query?: Query,
    confirmed = false,
    password?: string,
    savePassword = false,
  ) {
    if (!connection.id || jobs.current.has(item.id) || stopping.current.has(item.id)) return;
    const existing = sessions.current.get(item.id);
    const credential = password ?? passwords.current.get(connection.id);
    if (
      !existing &&
      connection.secret === "prompt" &&
      connection.options?.auth !== "windows" &&
      credential === undefined
    ) {
      setModal({
        kind: "password",
        name: connection.name,
        submit: (value, saveToKeychain) => {
          setModal(undefined);
          void execute(item, connection, query, confirmed, value, saveToKeychain);
        },
      });
      return;
    }
    const job: Job = {
      stopped: false,
      sessionId: existing?.id,
      runId: query ? crypto.randomUUID() : undefined,
    };
    const startedAt = performance.now();
    const resolveTabLabel = () => {
      const currentTab = tabsRef.current.find((value) => value.id === item.id) ?? item;
      return scriptTabLabel(tabsRef.current, currentTab, connection.name);
    };
    jobs.current.set(item.id, job);
    update(item.id, (current) => ({ ...current, busy: existing ? "Running" : "Connecting" }));
    try {
      const session =
        existing ??
        (await dispatch("open_session", {
          connectionId: connection.id,
          database: item.database,
          schema: connection.kind === "sqlserver" ? undefined : item.schema,
          password: credential,
        }));
      if (job.stopped) {
        if (!existing) await dispatch("close_session", { sessionId: session.id });
        return;
      }
      job.sessionId = session.id;
      sessions.current.set(item.id, session);
      if (connection.secret === "prompt" && credential !== undefined) {
        passwords.current.set(connection.id, credential);
        if (savePassword) void persistPromptPassword(connection, credential);
      }
      if (query) {
        const queryStartedAt = performance.now();
        update(item.id, (current) => ({
          ...beginQueryActivity(current, session, query.keepResults),
          queryStartedAt,
        }));
      } else {
        update(item.id, (current) => ({ ...current, session }));
      }
      if (query && job.runId) {
        await loadResultGrid();
        if (job.stopped || jobs.current.get(item.id) !== job) return;
        const spans = new Map<number, [number, number]>();
        const summary = {
          rows: 0,
          affectedRows: 0,
          resultSets: 0,
          statements: 0,
          elapsedMs: 0,
          fromCache: false,
          errorMessage: undefined as string | undefined,
          cancelled: false,
          completed: false,
        };
        await runQuery(
          {
            text: query.text,
            target: query.target,
            mode: query.mode,
            keepResults: !!query.keepResults,
            bypassCache: !!query.bypassCache,
            runId: job.runId,
            sessionId: session.id,
            confirmed,
          },
          (event) => {
            if (jobs.current.get(item.id) !== job) return;
            switch (event.type) {
              case "resultStart":
                summary.resultSets += 1;
                summary.rows += event.rows.length;
                break;
              case "rows":
                summary.rows += event.rows.length;
                break;
              case "affected":
                summary.affectedRows += event.rows;
                break;
              case "error":
                if (event.error.kind === "cancelled") summary.cancelled = true;
                else summary.errorMessage = event.error.message;
                break;
              case "done":
                summary.statements = event.statements;
                summary.elapsedMs = event.elapsedMs;
                summary.fromCache = !!event.fromCache;
                summary.completed = true;
                break;
            }
            receive(item.id, connection.kind, query, event, spans, summary);
          },
        );
        if (
          !job.stopped &&
          jobs.current.get(item.id) === job &&
          summary.completed &&
          !summary.cancelled &&
          !summary.fromCache
        ) {
          onQueryCompleteRef.current?.({
            id: job.runId,
            tabId: item.id,
            tabLabel: resolveTabLabel(),
            connectionName: connection.name,
            connectionKind: connection.kind,
            connectionEnv: connection.env,
            database:
              sessions.current.get(item.id)?.database ?? item.database ?? connection.database,
            mode: query.mode,
            status: summary.errorMessage ? "error" : "success",
            statements: summary.statements,
            rows: summary.rows,
            affectedRows: summary.affectedRows,
            resultSets: summary.resultSets,
            elapsedMs: summary.elapsedMs,
            errorMessage: summary.errorMessage,
          });
        }
      }
    } catch (error) {
      if (jobs.current.get(item.id) !== job || job.stopped) return;
      const message = errorMessage(error);
      if (!job.sessionId && connection.secret === "prompt") passwords.current.delete(connection.id);
      if (
        message.includes("Session does not exist") ||
        message.includes("disconnected") ||
        message.includes("Oracle bridge") ||
        message.includes("connection closed")
      ) {
        closeSession(item.id);
        update(item.id, (current) => ({ ...current, session: undefined }));
      }
      appendMessage(item.id, "error", message, true);
      if (query && job.runId) {
        onQueryCompleteRef.current?.({
          id: job.runId,
          tabId: item.id,
          tabLabel: resolveTabLabel(),
          connectionName: connection.name,
          connectionKind: connection.kind,
          connectionEnv: connection.env,
          database: sessions.current.get(item.id)?.database ?? item.database ?? connection.database,
          mode: query.mode,
          status: "error",
          statements: 0,
          rows: 0,
          affectedRows: 0,
          resultSets: 0,
          elapsedMs: Math.round(performance.now() - startedAt),
          errorMessage: message,
        });
      }
    } finally {
      if (jobs.current.get(item.id) === job) {
        jobs.current.delete(item.id);
        update(item.id, (current) => ({
          ...current,
          busy: stopping.current.has(item.id) ? "Stopping" : undefined,
          queryStartedAt: undefined,
        }));
      }
    }
  }

  async function run(query: Query) {
    if (!tab || !profile || jobs.current.has(tab.id) || stopping.current.has(tab.id)) return;
    const job = { stopped: false };
    jobs.current.set(tab.id, job);
    try {
      const plan = await dispatch("plan_query", {
        kind: profile.kind,
        text: query.text,
        target: query.target,
        mode: query.mode,
        production: profile.env === "prod",
      });
      if (job.stopped) return;
      if (plan.statements.length === 0) {
        appendMessage(tab.id, "info", "No SQL statement selected.", true);
      } else if (plan.confirmation) {
        const sql = plan.statements
          .map(([start, end]) => query.text.slice(start, end))
          .join("\n\n");
        setModal({
          kind: "query",
          connection: profile,
          reason: plan.confirmation,
          sql,
          manual: !!active.transaction?.manual,
          submit: () => {
            setModal(undefined);
            void execute(tab, profile, query, true);
          },
        });
      } else {
        jobs.current.delete(tab.id);
        void execute(tab, profile, query);
      }
    } catch (error) {
      if (!job.stopped) appendMessage(tab.id, "error", errorMessage(error), true);
    } finally {
      if (jobs.current.get(tab.id) === job) jobs.current.delete(tab.id);
    }
  }

  async function stop() {
    if (!tab || stopping.current.has(tab.id)) return;
    const job = jobs.current.get(tab.id);
    if (job) job.stopped = true;
    const sessionId = job?.sessionId ?? sessions.current.get(tab.id)?.id;
    if (!sessionId) return;
    stopping.current.add(tab.id);
    update(tab.id, (current) => ({ ...current, busy: "Stopping" }));
    try {
      await dispatch("stop", { sessionId, runId: job?.runId });
    } catch (error) {
      appendMessage(tab.id, "error", errorMessage(error), true);
    } finally {
      stopping.current.delete(tab.id);
      update(tab.id, (current) => ({
        ...current,
        busy: jobs.current.has(tab.id) ? "Stopping" : undefined,
        fetching: jobs.current.has(tab.id) ? current.fetching : undefined,
        results: current.results.map((result) => ({ ...result, more: false })),
      }));
    }
  }

  async function fetchRows(result: ResultSet, all = false) {
    if (
      !tab ||
      !active.session ||
      !result.more ||
      jobs.current.has(tab.id) ||
      stopping.current.has(tab.id)
    )
      return;
    const tabId = tab.id;
    const sessionId = active.session.id;
    const job: Job = { sessionId, stopped: false };
    jobs.current.set(tabId, job);
    update(tabId, (current) => ({ ...current, busy: "Fetching rows", fetching: result.id }));
    try {
      do {
        const page = await dispatch("fetch_more", { sessionId, cursorId: result.id, count: 500 });
        if (job.stopped) break;
        update(tabId, (current) => {
          const next = withResult(current, result.id, (prior) => ({
            ...prior,
            rows: [...prior.rows, ...page.rows],
            more: !page.exhausted,
            capped: page.capped,
          }));
          return {
            ...next,
            messages: [
              ...next.messages,
              ...page.messages.map(([level, text]) => queryMessage(level, text)),
            ],
          };
        });
        let nextCursor = page.nextResult ? result.id : undefined;
        while (nextCursor && !job.stopped) {
          const next = await dispatch("next_result", {
            sessionId,
            cursorId: nextCursor,
            count: 500,
          });
          if (job.stopped) break;
          update(tabId, (current) => ({
            ...current,
            results: [
              ...current.results,
              {
                id: next.cursorId,
                index: (current.results.at(-1)?.index ?? -1) + 1,
                columns: next.columns,
                rows: next.page.rows,
                more: !next.page.exhausted,
                capped: next.page.capped,
              },
            ],
            messages: [
              ...current.messages,
              ...next.page.messages.map(([level, text]) => queryMessage(level, text)),
            ],
          }));
          nextCursor = next.page.nextResult ? next.cursorId : undefined;
        }
        if (page.exhausted) break;
      } while (all && !job.stopped);
    } catch (error) {
      if (!job.stopped) {
        update(tabId, (current) =>
          withResult(current, result.id, (prior) => ({ ...prior, more: false })),
        );
        appendMessage(tabId, "error", errorMessage(error), true);
      }
    } finally {
      if (jobs.current.get(tabId) === job) {
        jobs.current.delete(tabId);
        update(tabId, (current) => ({
          ...current,
          busy: stopping.current.has(tabId) ? "Stopping" : undefined,
          fetching: undefined,
        }));
      }
    }
  }

  function getCell(result: ResultSet, row: number, column: number): Promise<Cell> {
    if (!active.session) return Promise.reject(new Error("This result's session has closed."));
    return dispatch("get_cell", { sessionId: active.session.id, cursorId: result.id, row, column });
  }

  function transactionAtRisk(id: string) {
    const value = activities[id];
    return !!value?.transaction?.open || (!!value?.transaction?.manual && !!value.busy);
  }

  async function transactionMode(manual: boolean) {
    if (!tab || !active.session || active.busy) return;
    try {
      const transaction = await dispatch("set_transaction_mode", {
        sessionId: active.session.id,
        manual,
      });
      update(tab.id, (current) => ({ ...current, transaction }));
    } catch (error) {
      setNotice(errorMessage(error));
    }
  }

  async function finishTransaction(commit: boolean) {
    if (!tab || !active.session || active.busy) return;
    try {
      const transaction = await dispatch("finish_transaction", {
        sessionId: active.session.id,
        commit,
      });
      update(tab.id, (current) => ({
        ...current,
        transaction,
        results: current.results.map((result) => ({ ...result, more: false })),
      }));
    } catch (error) {
      setNotice(errorMessage(error));
    }
  }

  async function saveWorkspace() {
    clearTimeout(saveTimer.current);
    if (workspace) await queueSave(workspace);
  }

  async function closeWorkspace() {
    await saveWorkspace();
    // A lost connection cannot confirm that it closed. Exiting drops it anyway.
    await settleWithin(
      Array.from(sessions.current.values(), ({ id }) =>
        dispatch("close_session", { sessionId: id }),
      ),
      SESSION_CLOSE_TIMEOUT_MS,
    );
  }

  async function toggleDbmsOutput() {
    if (!tab || !active.session || active.busy) return;
    const enabled = !active.dbmsOutput;
    try {
      await dispatch("set_dbms_output", { sessionId: active.session.id, enabled });
      update(tab.id, (current) => ({ ...current, dbmsOutput: enabled }));
    } catch (error) {
      setNotice(errorMessage(error));
    }
  }

  function scope(connection: Connection, database?: string, prompt = false): Promise<CatalogScope> {
    const connectionId = connection.id;
    if (!connectionId) return Promise.reject(new Error("Save the connection first."));
    const credentials = passwords.current.get(connectionId);
    if (
      connection.secret !== "prompt" ||
      connection.options?.auth === "windows" ||
      credentials !== undefined ||
      !prompt
    ) {
      return Promise.resolve({
        connectionId,
        database: database ?? null,
        password: credentials ?? null,
      });
    }
    return new Promise((resolve, reject) => {
      setModal({
        kind: "password",
        name: connection.name,
        cancel: () => reject(new Error("Enter a password to browse this connection.")),
        submit(value, saveToKeychain) {
          setModal(undefined);
          if (!saveToKeychain || !value) {
            passwords.current.set(connectionId, value);
            resolve({ connectionId, database: database ?? null, password: value });
            return;
          }
          void (async () => {
            try {
              await dispatch("test_connection", {
                profile: { ...connection, database: database ?? connection.database },
                password: value,
              });
            } catch (error) {
              reject(error);
              return;
            }
            passwords.current.set(connectionId, value);
            const saved = await persistPromptPassword(connection, value);
            resolve({
              connectionId,
              database: database ?? null,
              password: saved ? null : value,
            });
          })();
        },
      });
    });
  }

  function dismissModal() {
    if (modal?.kind === "password") modal.cancel?.();
    setModal(undefined);
  }

  function setDatabase(id: string, database: string) {
    closeSession(id);
    jobs.current.delete(id);
    update(id, () => idle);
    setWorkspace(
      (current) =>
        current && {
          ...current,
          tabs: current.tabs.map((item) =>
            item.id === id ? { ...item, database, schema: undefined } : item,
          ),
        },
    );
    setCatalogRevision((value) => value + 1);
  }

  async function setSchema(id: string, schema: string) {
    if (jobs.current.has(id) || stopping.current.has(id)) return;
    const currentTab = tabs.find((item) => item.id === id);
    const currentProfile = profiles.find((item) => item.id === currentTab?.connectionId);
    if (!currentTab || !currentProfile || currentProfile.kind === "sqlserver") return;
    const existing = sessions.current.get(id);
    if (!existing) {
      setWorkspace(
        (current) =>
          current && {
            ...current,
            tabs: current.tabs.map((item) => (item.id === id ? { ...item, schema } : item)),
          },
      );
      return;
    }
    const job: Job = { stopped: false, sessionId: existing.id };
    jobs.current.set(id, job);
    try {
      const applied = await dispatch("set_schema", { sessionId: existing.id, schema });
      if (job.stopped || jobs.current.get(id) !== job) return;
      const nextSchema = applied ?? schema;
      const nextSession = { ...existing, schema: nextSchema };
      sessions.current.set(id, nextSession);
      update(id, (current) => ({
        ...current,
        session: current.session?.id === existing.id ? nextSession : current.session,
        results: current.results.map((result) => ({ ...result, more: false })),
      }));
      setWorkspace(
        (current) =>
          current && {
            ...current,
            tabs: current.tabs.map((item) =>
              item.id === id ? { ...item, schema: nextSchema } : item,
            ),
          },
      );
    } catch (error) {
      if (job.stopped || jobs.current.get(id) !== job) return;
      const message = errorMessage(error);
      if (
        message.includes("Session does not exist") ||
        message.includes("disconnected") ||
        message.includes("Oracle bridge") ||
        message.includes("connection closed")
      ) {
        closeSession(id);
        update(id, (current) => ({ ...current, session: undefined }));
      }
      setNotice(message);
    } finally {
      if (jobs.current.get(id) === job) jobs.current.delete(id);
    }
  }

  return {
    profiles,
    toggleDbmsOutput,
    transactionAtRisk,
    transactionMode,
    finishTransaction,
    closeWorkspace,
    saveWorkspace,
    hasRunningJobs: () => jobs.current.size > 0 || stopping.current.size > 0,
    settings,
    applySettings: (settings: Settings) => {
      setSettings(settings);
      setCatalogRevision((value) => value + 1);
    },
    hasOpenTransactions: tabs.some((tab) => transactionAtRisk(tab.id)),
    catalogRevision,
    historyRevision,
    scope,
    dismissModal,
    setDatabase,
    setSchema,
    invalidateCatalog: () => setCatalogRevision((value) => value + 1),
    workspace,
    tabs,
    tab,
    profile,
    active,
    notice,
    noticeKey: noticeState.id,
    modal,
    setModal,
    setNotice,
    retry: () => setLoadAttempt((value) => value + 1),
    selectTab,
    addTab,
    openAndRunTab,
    moveTab,
    closeTab,
    closeTabs,
    renameTab,
    setTabFilePath,
    reorderTabs,
    shiftTab,
    duplicateTab,
    renameResult,
    reorderResults,
    shiftResult,
    syncResultOrder,
    closeResults,
    editText,
    setPanel,
    getEditSession,
    saveProfile,
    deleteProfile,
    connect: () => {
      if (tab && profile) void execute(tab, profile);
    },
    disconnect: () => {
      if (tab) {
        closeSession(tab.id);
        jobs.current.delete(tab.id);
        update(tab.id, () => idle);
      }
    },
    run,
    refreshResult: (result: ResultSet) => {
      if (!result.sourceQuery) return;
      void run({
        ...result.sourceQuery,
        bypassCache: true,
        resultTitle: result.title,
      });
    },
    stop,
    fetchRows,
    getCell,
  };
}

function withResult(current: Activity, id: string, change: (result: ResultSet) => ResultSet) {
  return {
    ...current,
    results: current.results.map((result) => (result.id === id ? change(result) : result)),
  };
}
