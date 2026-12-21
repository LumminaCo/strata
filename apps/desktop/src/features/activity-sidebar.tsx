import {
  ArrowUpRight,
  Bot,
  Check,
  Copy,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Search,
  Terminal,
  User,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { SqlText } from "@/components/sql-text";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import type { AuditEntry, Connection, HistoryItem, SavedQueryItem } from "@/ipc/bindings/protocol";
import { dispatch, errorMessage } from "@/ipc/client";

export const HISTORY_PAGE_SIZE = 100;
export const AUDIT_LIST_LIMIT = 200;
const AUDIT_POLL_MS = 2000;
const CREDENTIAL_OMITTED_MARKER = "-- Credential statement omitted";
const MAX_SUGGESTED_TITLE_LENGTH = 60;

export type ActivitySidebarTab = "activity" | "pinned";
export type ActivityActorFilter = "all" | "user" | "agent";
export type ActivityActor = "user" | "cli" | "agent";

export type ActivityFeedEntry =
  | {
      kind: "query";
      key: string;
      timestamp: number;
      actor: ActivityActor;
      item: HistoryItem;
    }
  | {
      kind: "agent";
      key: string;
      timestamp: number;
      actor: "agent";
      item: AuditEntry;
    };

export interface ActivitySidebarProps {
  open: boolean;
  profiles: Connection[];
  activeConnection?: Connection;
  canRun: boolean;
  busy: boolean;
  revision: number;
  focusToken?: number;
  currentEditorSql?: () => string;
  onRun: (sql: string, options?: { title?: string; connectionId?: string | null }) => void;
  onOpenSql: (connectionId: string, database: string, sql: string) => void;
  onCopy: (sql: string, label: string) => Promise<void> | void;
  onNotify: (message: string) => void;
  onCollapse: () => void;
}

interface PinTarget {
  key: string;
  sql: string;
  connectionId: string | null;
}

export function isCredentialOmittedSql(sql: string): boolean {
  return sql.trim() === CREDENTIAL_OMITTED_MARKER;
}

export function suggestQueryTitle(sql: string): string {
  const lines = sql
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("--"));
  const candidate = (lines[0] ?? sql.trim()).replace(/\s+/g, " ").trim();
  if (!candidate) return "";
  if (candidate.length <= MAX_SUGGESTED_TITLE_LENGTH) return candidate;
  return `${candidate.slice(0, MAX_SUGGESTED_TITLE_LENGTH - 1).trimEnd()}…`;
}

export function formatHistoryTime(timestampMs: number, nowMs = Date.now()): string {
  const deltaSeconds = Math.floor((nowMs - timestampMs) / 1000);
  if (deltaSeconds < 45) return "Just now";
  const deltaMinutes = Math.floor(deltaSeconds / 60);
  if (deltaMinutes < 60) return `${deltaMinutes}m ago`;
  const deltaHours = Math.floor(deltaMinutes / 60);
  if (deltaHours < 24) return `${deltaHours}h ago`;
  const deltaDays = Math.floor(deltaHours / 24);
  if (deltaDays < 7) return `${deltaDays}d ago`;
  const date = new Date(timestampMs);
  const now = new Date(nowMs);
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** Heading of the group an entry falls in. */
export function formatDay(timestampMs: number, nowMs = Date.now()): string {
  const day = new Date(timestampMs);
  const today = new Date(nowMs);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (day.toDateString() === today.toDateString()) return "Today";
  if (day.toDateString() === yesterday.toDateString()) return "Yesterday";
  return day.toLocaleDateString(undefined, {
    month: "long",
    day: "numeric",
    ...(day.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }),
  });
}

function formatClock(timestampMs: number): string {
  return new Date(timestampMs).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  return `${seconds.toFixed(seconds >= 10 ? 1 : 2)} s`;
}

export function resolveHistoryActor(source: string): ActivityActor {
  if (source === "mcp") return "agent";
  if (source === "cli") return "cli";
  return "user";
}

export function auditStatusTone(decision: string): "ok" | "error" | "cancelled" | "pending" {
  if (decision === "allowed") return "ok";
  if (decision === "denied" || decision === "error") return "error";
  if (decision === "pending") return "pending";
  return "cancelled";
}

export function matchesAuditFilter(
  entry: AuditEntry,
  options: { connectionName?: string | null; search?: string },
): boolean {
  if (options.connectionName && entry.connectionName !== options.connectionName) {
    return false;
  }
  const needle = options.search?.trim().toLowerCase();
  if (!needle) return true;
  return [
    entry.sql ?? "",
    entry.tool,
    entry.clientName ?? "",
    entry.connectionName,
    entry.decision,
    entry.reason ?? "",
  ].some((field) => field.toLowerCase().includes(needle));
}

export function buildActivityFeed(
  historyItems: HistoryItem[],
  auditEntries: AuditEntry[],
  options: {
    actorFilter: ActivityActorFilter;
    connectionName?: string | null;
    search?: string;
  },
): ActivityFeedEntry[] {
  const entries: ActivityFeedEntry[] = [];

  for (const item of historyItems) {
    const actor = resolveHistoryActor(item.source);
    if (options.actorFilter === "user" && actor === "agent") continue;
    if (options.actorFilter === "agent" && actor !== "agent") continue;
    entries.push({
      kind: "query",
      key: `history-${item.id}`,
      timestamp: item.startedAt,
      actor,
      item,
    });
  }

  if (options.actorFilter !== "user") {
    for (const item of auditEntries) {
      if (
        !matchesAuditFilter(item, {
          connectionName: options.connectionName,
          search: options.search,
        })
      ) {
        continue;
      }
      entries.push({
        kind: "agent",
        key: `audit-${item.id}`,
        timestamp: item.ts,
        actor: "agent",
        item,
      });
    }
  }

  entries.sort((left, right) => {
    if (right.timestamp !== left.timestamp) return right.timestamp - left.timestamp;
    if (left.kind !== right.kind) return left.kind === "agent" ? -1 : 1;
    return right.item.id - left.item.id;
  });

  return entries;
}

const actorIcons = { user: User, cli: Terminal, agent: Bot };

interface ActivityEntryView {
  who: string;
  tool?: string;
  sql: string | null;
  connection?: Connection;
  /** Why the statement did not go through. */
  problem?: string;
  /** Where it ran, how much it returned and how long it took. */
  summary: string;
}

/** What one feed entry says, whether it comes from the history or from the agent audit. */
export function describeActivity(
  entry: ActivityFeedEntry,
  connection: Connection | undefined,
): ActivityEntryView {
  const parts: string[] = [];
  if (entry.kind === "query") {
    const { item } = entry;
    const took = formatDuration(item.durationMs);
    if (connection) parts.push(connection.name);
    if (item.status === "ok")
      parts.push(`${item.rows.toLocaleString()} ${item.rows === 1 ? "row" : "rows"}`, took);
    else if (item.status === "error") parts.push(`failed in ${took}`);
    else parts.push(`${item.status} after ${took}`);
    return {
      who: { user: "You", cli: "Strata CLI", agent: "Agent" }[entry.actor],
      sql: item.sql,
      connection,
      problem: item.error ?? undefined,
      summary: parts.join(", "),
    };
  }
  const { item } = entry;
  if (item.connectionName && item.connectionName !== "—") parts.push(item.connectionName);
  if (item.decision === "pending" || item.decision === "cancelled") parts.push(item.decision);
  if (item.rows !== null)
    parts.push(`${item.rows.toLocaleString()} ${item.rows === 1 ? "row" : "rows"}`);
  if (item.durationMs !== null) parts.push(formatDuration(item.durationMs));
  const reason = item.reason ?? undefined;
  return {
    who: item.clientName || "MCP client",
    tool: item.tool,
    sql: item.sql,
    connection,
    problem:
      item.decision === "denied"
        ? `Denied. ${reason ?? ""}`.trim()
        : item.decision === "error"
          ? (reason ?? "Failed")
          : undefined,
    summary: parts.join(", "),
  };
}

function SqlPreview({
  sql,
  kind,
  expanded,
  onToggle,
}: {
  sql: string;
  kind?: Connection["kind"];
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="activity-sql"
      data-expanded={expanded}
      title={expanded ? "Show less" : "Show the full SQL"}
      onClick={onToggle}
    >
      <SqlText sql={sql} kind={kind} />
    </button>
  );
}

/** Title and, when the SQL can change too, the statement of a pinned query. */
function PinForm({
  label,
  title,
  sql,
  error,
  saving,
  submitLabel = "Save pin",
  onTitle,
  onSql,
  onSubmit,
  onCancel,
}: {
  label: string;
  title: string;
  sql?: string;
  error: string;
  saving: boolean;
  submitLabel?: string;
  onTitle: (value: string) => void;
  onSql?: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  return (
    <form
      className="activity-pin-form"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <Input
        autoFocus
        aria-label={`${label} title`}
        placeholder="Query title"
        maxLength={120}
        value={title}
        onChange={(event) => onTitle(event.target.value)}
      />
      {onSql && (
        <textarea
          aria-label={`${label} SQL`}
          placeholder="SELECT * FROM …"
          rows={4}
          value={sql}
          onChange={(event) => onSql(event.target.value)}
        />
      )}
      {error && (
        <p className="activity-problem" role="alert">
          {error}
        </p>
      )}
      <div className="activity-pin-form-actions">
        <Button type="submit" disabled={saving}>
          {submitLabel}
        </Button>
        <Button type="button" variant="ghost" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function ActionButton({
  label,
  title,
  disabled,
  pressed,
  onClick,
  children,
}: {
  label: string;
  title: string;
  disabled?: boolean;
  pressed?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      aria-label={label}
      aria-pressed={pressed}
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

export function ActivitySidebar({
  open,
  profiles,
  activeConnection,
  canRun,
  busy,
  revision,
  focusToken = 0,
  currentEditorSql,
  onRun,
  onOpenSql,
  onCopy,
  onNotify,
  onCollapse,
}: ActivitySidebarProps) {
  const [activeTab, setActiveTab] = useState<ActivitySidebarTab>("activity");
  const [actorFilter, setActorFilter] = useState<ActivityActorFilter>("all");
  const [connectionFilter, setConnectionFilter] = useState("");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");

  const [historyItems, setHistoryItems] = useState<HistoryItem[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [historyError, setHistoryError] = useState("");

  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState("");

  const [savedItems, setSavedItems] = useState<SavedQueryItem[]>([]);
  const [savedLoading, setSavedLoading] = useState(false);
  const [savedError, setSavedError] = useState("");
  const [savedRevision, setSavedRevision] = useState(0);

  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [pinningTarget, setPinningTarget] = useState<PinTarget | null>(null);
  const [pinTitle, setPinTitle] = useState("");
  const [pinSaving, setPinSaving] = useState(false);
  const [pinError, setPinError] = useState("");

  const [creatingSaved, setCreatingSaved] = useState(false);
  const [newSavedTitle, setNewSavedTitle] = useState("");
  const [newSavedSql, setNewSavedSql] = useState("");
  const [newSavedSaving, setNewSavedSaving] = useState(false);
  const [newSavedError, setNewSavedError] = useState("");

  const [editingSavedId, setEditingSavedId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editSql, setEditSql] = useState("");
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState("");

  const searchInputRef = useRef<HTMLInputElement>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const historyRequestId = useRef(0);
  const savedRequestId = useRef(0);

  const activeConnectionId = activeConnection?.id ?? null;
  const profileById = useMemo(() => {
    const map = new Map<string, Connection>();
    for (const profile of profiles) {
      if (profile.id) map.set(profile.id, profile);
    }
    return map;
  }, [profiles]);

  // A deleted connection stops filtering instead of leaving an empty list behind.
  const filterConnection = profileById.get(connectionFilter);
  const filterConnectionId = filterConnection?.id ?? null;
  const filterConnectionName = filterConnection?.name ?? null;

  const profileByName = useMemo(() => {
    const map = new Map<string, Connection>();
    for (const profile of profiles) {
      map.set(profile.name, profile);
    }
    return map;
  }, [profiles]);

  const pinnedSqlSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of savedItems) {
      set.add(item.sql.trim());
    }
    return set;
  }, [savedItems]);

  const feed = useMemo(
    () =>
      buildActivityFeed(historyItems, auditEntries, {
        actorFilter,
        connectionName: filterConnectionName,
        search: debouncedSearch,
      }),
    [actorFilter, auditEntries, debouncedSearch, filterConnectionName, historyItems],
  );

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 150);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    return () => clearTimeout(copiedTimerRef.current);
  }, []);

  useEffect(() => {
    if (open && focusToken > 0) {
      searchInputRef.current?.focus();
    }
  }, [focusToken, open]);

  useEffect(() => {
    if (!open) return;
    const request = ++historyRequestId.current;
    setHistoryLoading(true);
    setHistoryError("");
    void dispatch("history_list", {
      connectionId: filterConnectionId,
      search: debouncedSearch || undefined,
      offset: 0,
      limit: HISTORY_PAGE_SIZE,
    }).then(
      (page) => {
        if (historyRequestId.current !== request) return;
        setHistoryItems(page.items);
        setHistoryTotal(page.total);
        setHistoryHasMore(page.hasMore);
        setHistoryLoading(false);
      },
      (error: unknown) => {
        if (historyRequestId.current !== request) return;
        setHistoryError(errorMessage(error));
        setHistoryLoading(false);
      },
    );
  }, [open, filterConnectionId, debouncedSearch, revision]);

  useEffect(() => {
    if (!open || activeTab !== "activity") return;
    let current = true;
    let inFlight = false;
    let firstLoad = true;

    async function loadAudit() {
      if (inFlight) return;
      inFlight = true;
      if (firstLoad) setAuditLoading(true);
      try {
        const audit = await dispatch("audit_list", { limit: AUDIT_LIST_LIMIT });
        if (current) {
          setAuditEntries(audit);
          setAuditError("");
        }
      } catch (error) {
        if (current) setAuditError(errorMessage(error));
      } finally {
        if (current && firstLoad) setAuditLoading(false);
        firstLoad = false;
        inFlight = false;
      }
    }

    void loadAudit();
    const timer = setInterval(() => void loadAudit(), AUDIT_POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [open, activeTab]);

  useEffect(() => {
    if (!open) return;
    const request = ++savedRequestId.current;
    setSavedLoading(true);
    setSavedError("");
    void dispatch("saved_query_list", {
      connectionId: filterConnectionId,
      search: debouncedSearch || undefined,
    }).then(
      (items) => {
        if (savedRequestId.current !== request) return;
        setSavedItems(items);
        setSavedLoading(false);
      },
      (error: unknown) => {
        if (savedRequestId.current !== request) return;
        setSavedError(errorMessage(error));
        setSavedLoading(false);
      },
    );
  }, [open, filterConnectionId, debouncedSearch, savedRevision]);

  const loadMoreHistory = useCallback(() => {
    if (historyLoadingMore || !historyHasMore) return;
    const request = historyRequestId.current;
    const offset = historyItems.length;
    setHistoryLoadingMore(true);
    void dispatch("history_list", {
      connectionId: filterConnectionId,
      search: debouncedSearch || undefined,
      offset,
      limit: HISTORY_PAGE_SIZE,
    }).then(
      (page) => {
        if (historyRequestId.current !== request) return;
        setHistoryItems((current) => [...current, ...page.items]);
        setHistoryTotal(page.total);
        setHistoryHasMore(page.hasMore);
        setHistoryLoadingMore(false);
      },
      (error: unknown) => {
        if (historyRequestId.current !== request) return;
        setHistoryError(errorMessage(error));
        setHistoryLoadingMore(false);
      },
    );
  }, [
    debouncedSearch,
    filterConnectionId,
    historyHasMore,
    historyItems.length,
    historyLoadingMore,
  ]);

  function toggleExpanded(key: string) {
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function handleCopy(key: string, sql: string, label: string) {
    await onCopy(sql, label);
    setCopiedKey(key);
    clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => setCopiedKey(null), 1500);
  }

  function startPin(target: PinTarget) {
    setPinningTarget(target);
    setPinTitle(suggestQueryTitle(target.sql));
    setPinError("");
  }

  function cancelPin() {
    setPinningTarget(null);
    setPinTitle("");
    setPinError("");
  }

  async function submitPin(target: PinTarget) {
    if (pinSaving) return;
    const trimmed = pinTitle.trim();
    if (!trimmed) {
      setPinError("Enter a title for this query.");
      return;
    }
    setPinSaving(true);
    setPinError("");
    try {
      await dispatch("saved_query_save", {
        connectionId: target.connectionId || activeConnectionId,
        title: trimmed,
        sql: target.sql,
      });
      setSavedRevision((value) => value + 1);
      setPinningTarget(null);
      setPinTitle("");
      onNotify(`Pinned "${trimmed}".`);
    } catch (error) {
      setPinError(errorMessage(error));
    } finally {
      setPinSaving(false);
    }
  }

  function startCreateSaved() {
    const editorText = currentEditorSql?.().trim() ?? "";
    setCreatingSaved(true);
    setNewSavedSql(editorText);
    setNewSavedTitle(editorText ? suggestQueryTitle(editorText) : "");
    setNewSavedError("");
  }

  function cancelCreateSaved() {
    setCreatingSaved(false);
    setNewSavedTitle("");
    setNewSavedSql("");
    setNewSavedError("");
  }

  async function submitCreateSaved() {
    if (newSavedSaving) return;
    const title = newSavedTitle.trim();
    const sql = newSavedSql;
    if (!title) {
      setNewSavedError("Enter a title for this query.");
      return;
    }
    if (!sql.trim()) {
      setNewSavedError("Enter SQL to save.");
      return;
    }
    setNewSavedSaving(true);
    setNewSavedError("");
    try {
      await dispatch("saved_query_save", {
        connectionId: activeConnectionId,
        title,
        sql,
      });
      setSavedRevision((value) => value + 1);
      cancelCreateSaved();
      onNotify(`Pinned "${title}".`);
    } catch (error) {
      setNewSavedError(errorMessage(error));
    } finally {
      setNewSavedSaving(false);
    }
  }

  function startEditSaved(item: SavedQueryItem) {
    setEditingSavedId(item.id);
    setEditTitle(item.title);
    setEditSql(item.sql);
    setEditError("");
  }

  function cancelEditSaved() {
    setEditingSavedId(null);
    setEditTitle("");
    setEditSql("");
    setEditError("");
  }

  async function submitEditSaved(item: SavedQueryItem) {
    if (editSaving) return;
    const title = editTitle.trim();
    if (!title) {
      setEditError("Enter a title for this query.");
      return;
    }
    if (!editSql.trim()) {
      setEditError("SQL cannot be empty.");
      return;
    }
    setEditSaving(true);
    setEditError("");
    try {
      await dispatch("saved_query_save", {
        id: item.id,
        connectionId: item.connectionId,
        title,
        sql: editSql,
      });
      setSavedRevision((value) => value + 1);
      cancelEditSaved();
      onNotify(`Updated "${title}".`);
    } catch (error) {
      setEditError(errorMessage(error));
    } finally {
      setEditSaving(false);
    }
  }

  async function deleteSaved(item: SavedQueryItem) {
    try {
      await dispatch("saved_query_delete", { id: item.id });
      if (editingSavedId === item.id) cancelEditSaved();
      setSavedRevision((value) => value + 1);
      onNotify(`Unpinned "${item.title}".`);
    } catch (error) {
      setSavedError(errorMessage(error));
    }
  }

  const activityLoading =
    (actorFilter !== "agent" && historyLoading) || (actorFilter !== "user" && auditLoading);
  const activityError =
    actorFilter === "agent"
      ? auditError || historyError
      : actorFilter === "user"
        ? historyError
        : historyError || auditError;

  let lastDay = "";

  return (
    <aside className="activity-sidebar" aria-label="Activity">
      <header className="activity-heading">
        <h2>Activity</h2>
        <Button
          size="icon-sm"
          variant="ghost"
          title="Close activity"
          aria-label="Close activity"
          onClick={onCollapse}
        >
          <X />
        </Button>
      </header>
      <div className="underline-tabs" role="tablist" aria-label="Activity views">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "activity"}
          onClick={() => setActiveTab("activity")}
        >
          History
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "pinned"}
          onClick={() => setActiveTab("pinned")}
        >
          Pinned queries
        </button>
      </div>

      <div className="activity-filters">
        <div className="activity-search">
          <Search aria-hidden="true" />
          <Input
            ref={searchInputRef}
            aria-label={activeTab === "activity" ? "Search activity" : "Search pinned queries"}
            placeholder={
              activeTab === "activity" ? "Filter SQL or agent calls" : "Filter pinned queries"
            }
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && search) {
                event.stopPropagation();
                setSearch("");
              }
            }}
          />
          {search && (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Clear filter"
              onClick={() => setSearch("")}
            >
              <X />
            </Button>
          )}
        </div>
        <div className="activity-filter-row">
          {activeTab === "activity" ? (
            <div className="activity-actors" role="group" aria-label="Activity source filter">
              {(
                [
                  ["all", "All"],
                  ["user", "You"],
                  ["agent", "Agents"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={actorFilter === value}
                  onClick={() => setActorFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : (
            <Button variant="link" size="text" disabled={creatingSaved} onClick={startCreateSaved}>
              <Plus /> Pin a query
            </Button>
          )}
          {profiles.length > 1 && (
            <Select
              className="bar-select"
              aria-label="Connection filter"
              size="sm"
              value={filterConnectionId ?? ""}
              onValueChange={setConnectionFilter}
              items={[
                { value: "", label: "All connections" },
                ...profiles.flatMap((profile) =>
                  profile.id ? [{ value: profile.id, label: profile.name }] : [],
                ),
              ]}
            />
          )}
        </div>
      </div>

      <div
        className="activity-list"
        role="tabpanel"
        aria-label={activeTab === "activity" ? "History" : "Pinned queries"}
      >
        {activeTab === "activity" ? (
          <>
            {activityError && (
              <p className="activity-empty" role="alert">
                {activityError}
              </p>
            )}
            {!activityError && !activityLoading && feed.length === 0 && (
              <p className="activity-empty">
                {debouncedSearch
                  ? "Nothing matches this filter."
                  : actorFilter === "agent"
                    ? "No agent has used Strata yet. Settings, Agent & MCP has the configuration to connect one."
                    : actorFilter === "user"
                      ? "Statements you run appear here."
                      : "Statements you run and agent calls appear here."}
              </p>
            )}
            {feed.map((entry) => {
              const { key, actor, timestamp } = entry;
              const connection =
                entry.kind === "query"
                  ? profileById.get(entry.item.connectionId)
                  : profileByName.get(entry.item.connectionName);
              const { who, tool, sql, problem, summary } = describeActivity(entry, connection);
              const ActorIcon = actorIcons[actor];
              const omitted = !!sql && isCredentialOmittedSql(sql);
              const isPinning = pinningTarget?.key === key;
              const day = formatDay(timestamp);
              const newDay = day !== lastDay;
              lastDay = day;
              return (
                <div key={key}>
                  {newDay && <h3 className="activity-day">{day}</h3>}
                  <article className="activity-entry" data-problem={problem ? "true" : undefined}>
                    <time
                      dateTime={new Date(timestamp).toISOString()}
                      title={new Date(timestamp).toLocaleString()}
                    >
                      {formatClock(timestamp)}
                    </time>
                    <div>
                      <div className="activity-who">
                        <ActorIcon aria-hidden="true" />
                        <strong title={who}>{who}</strong>
                        {tool && <span>{tool}</span>}
                        {sql && !omitted && (
                          <div className="activity-actions">
                            <ActionButton
                              label="Run in new result tab"
                              title={
                                busy
                                  ? "Wait for the running query to finish"
                                  : "Run in new result tab"
                              }
                              disabled={busy || (!canRun && !connection)}
                              onClick={() => onRun(sql, { connectionId: connection?.id ?? null })}
                            >
                              <Play />
                            </ActionButton>
                            {connection?.id && (
                              <ActionButton
                                label="Open in editor"
                                title="Open in editor"
                                onClick={() => onOpenSql(connection.id!, connection.database, sql)}
                              >
                                <ArrowUpRight />
                              </ActionButton>
                            )}
                            <ActionButton
                              label="Copy SQL"
                              title={copiedKey === key ? "Copied" : "Copy SQL"}
                              onClick={() => void handleCopy(key, sql, "query SQL")}
                            >
                              {copiedKey === key ? <Check /> : <Copy />}
                            </ActionButton>
                            <ActionButton
                              label="Pin query"
                              title={pinnedSqlSet.has(sql.trim()) ? "Pinned" : "Pin query"}
                              pressed={isPinning || pinnedSqlSet.has(sql.trim())}
                              onClick={() =>
                                isPinning
                                  ? cancelPin()
                                  : startPin({ key, sql, connectionId: connection?.id ?? null })
                              }
                            >
                              <Pin />
                            </ActionButton>
                          </div>
                        )}
                      </div>
                      {sql && (
                        <SqlPreview
                          sql={sql}
                          kind={connection?.kind}
                          expanded={expandedKeys.has(key)}
                          onToggle={() => toggleExpanded(key)}
                        />
                      )}
                      {problem && <p className="activity-problem">{problem}</p>}
                      {summary && <p className="activity-summary">{summary}</p>}
                      {isPinning && pinningTarget && (
                        <PinForm
                          label="Pinned query"
                          title={pinTitle}
                          error={pinError}
                          saving={pinSaving}
                          onTitle={(value) => {
                            setPinTitle(value);
                            setPinError("");
                          }}
                          onSubmit={() => void submitPin(pinningTarget)}
                          onCancel={cancelPin}
                        />
                      )}
                    </div>
                  </article>
                </div>
              );
            })}
            {historyHasMore && actorFilter !== "agent" && (
              <Button
                type="button"
                variant="link"
                size="text"
                className="activity-more"
                disabled={historyLoadingMore}
                onClick={loadMoreHistory}
              >
                {historyLoadingMore
                  ? "Loading"
                  : `Load more (${historyItems.length.toLocaleString()} of ${historyTotal.toLocaleString()})`}
              </Button>
            )}
          </>
        ) : (
          <>
            {creatingSaved && (
              <PinForm
                label="New pinned query"
                title={newSavedTitle}
                sql={newSavedSql}
                error={newSavedError}
                saving={newSavedSaving}
                onTitle={(value) => {
                  setNewSavedTitle(value);
                  setNewSavedError("");
                }}
                onSql={(value) => {
                  setNewSavedSql(value);
                  setNewSavedError("");
                }}
                onSubmit={() => void submitCreateSaved()}
                onCancel={cancelCreateSaved}
              />
            )}
            {savedError && (
              <p className="activity-empty" role="alert">
                {savedError}
              </p>
            )}
            {!savedError && !savedLoading && savedItems.length === 0 && !creatingSaved && (
              <p className="activity-empty">
                {debouncedSearch
                  ? "No pinned query matches this filter."
                  : "Pin a query from the history, or write one here, to keep it at hand."}
              </p>
            )}
            {savedItems.map((item) => {
              const key = `saved-${item.id}`;
              const connection = item.connectionId ? profileById.get(item.connectionId) : undefined;
              if (editingSavedId === item.id)
                return (
                  <PinForm
                    key={key}
                    label="Edit pinned query"
                    title={editTitle}
                    sql={editSql}
                    error={editError}
                    saving={editSaving}
                    submitLabel="Save"
                    onTitle={(value) => {
                      setEditTitle(value);
                      setEditError("");
                    }}
                    onSql={(value) => {
                      setEditSql(value);
                      setEditError("");
                    }}
                    onSubmit={() => void submitEditSaved(item)}
                    onCancel={cancelEditSaved}
                  />
                );
              return (
                <article key={key} className="activity-pinned">
                  <div className="activity-who">
                    <strong title={item.title}>{item.title}</strong>
                    <div className="activity-actions">
                      <ActionButton
                        label={`Run ${item.title} in new result tab`}
                        title={
                          busy ? "Wait for the running query to finish" : "Run in new result tab"
                        }
                        disabled={busy || (!canRun && !connection)}
                        onClick={() =>
                          onRun(item.sql, { title: item.title, connectionId: item.connectionId })
                        }
                      >
                        <Play />
                      </ActionButton>
                      <ActionButton
                        label={`Copy ${item.title}`}
                        title={copiedKey === key ? "Copied" : "Copy SQL"}
                        onClick={() => void handleCopy(key, item.sql, `"${item.title}"`)}
                      >
                        {copiedKey === key ? <Check /> : <Copy />}
                      </ActionButton>
                      <ActionButton
                        label={`Edit ${item.title}`}
                        title="Edit"
                        onClick={() => startEditSaved(item)}
                      >
                        <Pencil />
                      </ActionButton>
                      <ActionButton
                        label={`Unpin ${item.title}`}
                        title="Unpin"
                        onClick={() => void deleteSaved(item)}
                      >
                        <PinOff />
                      </ActionButton>
                    </div>
                  </div>
                  <SqlPreview
                    sql={item.sql}
                    kind={connection?.kind}
                    expanded={expandedKeys.has(key)}
                    onToggle={() => toggleExpanded(key)}
                  />
                  <p className="activity-summary" title={new Date(item.updatedAt).toLocaleString()}>
                    {[
                      connection?.name,
                      `updated ${formatHistoryTime(item.updatedAt).toLowerCase()}`,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </p>
                </article>
              );
            })}
          </>
        )}
      </div>
    </aside>
  );
}
