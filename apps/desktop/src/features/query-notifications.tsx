import { X } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type FocusEvent } from "react";

import { EnvironmentTag } from "@/components/brand";
import { DatabaseIcon } from "@/components/database-icon";
import { Button } from "@/components/ui/button";
import type { Connection, RunMode } from "@/ipc/bindings/protocol";

export interface QueryCompletion {
  id: string;
  tabId: string;
  tabLabel: string;
  connectionName: string;
  connectionKind: Connection["kind"];
  connectionEnv: Connection["env"];
  database?: string;
  mode: RunMode;
  status: "success" | "error";
  statements: number;
  rows: number;
  affectedRows: number;
  resultSets: number;
  elapsedMs: number;
  errorMessage?: string;
}

export const MAX_QUERY_TOASTS = 3;
export const DEFAULT_TOAST_DURATION_S = 3;
export const MIN_TOAST_DURATION_S = 1;
export const MAX_TOAST_DURATION_S = 60;
export const TOAST_DURATION_MS = DEFAULT_TOAST_DURATION_S * 1_000;
export const SUCCESS_TOAST_DURATION_MS = TOAST_DURATION_MS;
export const ERROR_TOAST_DURATION_MS = TOAST_DURATION_MS;
export const NOTICE_TOAST_DURATION_MS = TOAST_DURATION_MS;

export function resolveToastDurationMs(seconds?: number): number {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) {
    return TOAST_DURATION_MS;
  }
  const clamped = Math.min(
    MAX_TOAST_DURATION_S,
    Math.max(MIN_TOAST_DURATION_S, Math.round(seconds)),
  );
  return clamped * 1_000;
}

export function toastDurationMs(
  status: QueryCompletion["status"],
  overrideDurationMs?: number,
): number {
  if (typeof overrideDurationMs === "number" && Number.isFinite(overrideDurationMs)) {
    return Math.max(0, overrideDurationMs);
  }
  return status === "error" ? ERROR_TOAST_DURATION_MS : SUCCESS_TOAST_DURATION_MS;
}

export interface ToastDismissClock {
  now: () => number;
  setTimeout: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface ToastDismissTimer {
  start(): void;
  pause(): void;
  resume(): void;
  dispose(): void;
  remainingMs(): number;
  isPaused(): boolean;
}

const defaultClock: ToastDismissClock = {
  now: () => Date.now(),
  setTimeout: (fn, delayMs) => globalThis.setTimeout(fn, delayMs),
  clearTimeout: (timer) => globalThis.clearTimeout(timer),
};

export function createToastDismissTimer(
  durationMs: number,
  onDismiss: () => void,
  clock: ToastDismissClock = defaultClock,
): ToastDismissTimer {
  let remaining = Math.max(0, durationMs);
  let startedAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let paused = false;
  let dismissed = false;
  let disposed = false;

  function clearScheduled() {
    if (timer !== null) {
      clock.clearTimeout(timer);
      timer = null;
    }
  }

  function schedule() {
    if (disposed || dismissed || paused || timer !== null) return;
    startedAt = clock.now();
    timer = clock.setTimeout(() => {
      timer = null;
      startedAt = null;
      remaining = 0;
      dismissed = true;
      onDismiss();
    }, remaining);
  }

  return {
    start() {
      schedule();
    },
    pause() {
      if (disposed || dismissed || paused) return;
      paused = true;
      clearScheduled();
      if (startedAt !== null) {
        remaining = Math.max(0, remaining - (clock.now() - startedAt));
        startedAt = null;
      }
    },
    resume() {
      if (disposed || dismissed || !paused) return;
      paused = false;
      schedule();
    },
    dispose() {
      disposed = true;
      clearScheduled();
      startedAt = null;
    },
    remainingMs() {
      if (startedAt !== null) {
        return Math.max(0, remaining - (clock.now() - startedAt));
      }
      return remaining;
    },
    isPaused() {
      return paused;
    },
  };
}

function useToastAutoDismiss(durationMs: number, onDismiss: () => void) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const timerRef = useRef<ToastDismissTimer | null>(null);

  useEffect(() => {
    const controller = createToastDismissTimer(durationMs, () => onDismissRef.current());
    timerRef.current = controller;
    if (pausedRef.current) {
      controller.pause();
    } else {
      controller.start();
    }
    return () => {
      controller.dispose();
      if (timerRef.current === controller) {
        timerRef.current = null;
      }
    };
  }, [durationMs]);

  useEffect(() => {
    const controller = timerRef.current;
    if (!controller) return;
    if (paused) {
      controller.pause();
    } else {
      controller.resume();
      controller.start();
    }
  }, [paused]);

  const pauseProps = {
    onMouseEnter: () => setHovered(true),
    onMouseLeave: () => setHovered(false),
    onFocusCapture: () => setFocused(true),
    onBlurCapture: (event: FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        setFocused(false);
      }
    },
  };

  return { paused, pauseProps };
}

export function formatElapsed(elapsedMs: number): string {
  const safe = Math.max(0, Math.round(elapsedMs));
  if (safe < 1_000) return `${safe} ms`;
  if (safe < 60_000) {
    const seconds = safe / 1_000;
    return `${seconds.toFixed(safe < 10_000 ? 2 : 1)} s`;
  }
  const totalSeconds = Math.floor(safe / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function formatQueryToastTitle(
  completion: Pick<QueryCompletion, "mode" | "status">,
): string {
  const subject =
    completion.mode === "explain" ? "Explain" : completion.mode === "script" ? "Script" : "Query";
  return completion.status === "error" ? `${subject} failed` : `${subject} finished`;
}

export function formatQueryToastDetail(
  completion: Pick<
    QueryCompletion,
    "status" | "resultSets" | "rows" | "affectedRows" | "statements" | "errorMessage"
  >,
): string {
  if (completion.status === "error") {
    return completion.errorMessage?.trim() || "The query ended with an error.";
  }
  const parts: string[] = [];
  if (completion.resultSets > 0) {
    parts.push(
      `${completion.rows.toLocaleString()} ${completion.rows === 1 ? "row" : "rows"} returned`,
    );
    if (completion.resultSets > 1) {
      parts.push(`${completion.resultSets.toLocaleString()} result sets`);
    }
  } else if (completion.affectedRows > 0) {
    parts.push(
      `${completion.affectedRows.toLocaleString()} ${completion.affectedRows === 1 ? "row" : "rows"} affected`,
    );
  }
  if (parts.length === 0 || completion.statements > 1) {
    const count = Math.max(1, completion.statements);
    parts.push(`${count.toLocaleString()} ${count === 1 ? "statement" : "statements"}`);
  }
  return parts.join(", ");
}

export function appendQueryToast(
  current: QueryCompletion[],
  next: QueryCompletion,
  limit = MAX_QUERY_TOASTS,
): QueryCompletion[] {
  return [...current.filter((item) => item.id !== next.id), next].slice(-limit);
}

interface QueryToastItemProps {
  notification: QueryCompletion;
  durationMs?: number;
  isCurrentTab: boolean;
  onDismiss: (id: string) => void;
  onViewTab: (tabId: string) => void;
}

function QueryToastItem({
  notification,
  durationMs,
  isCurrentTab,
  onDismiss,
  onViewTab,
}: QueryToastItemProps) {
  const duration = toastDurationMs(notification.status, durationMs);
  const { paused, pauseProps } = useToastAutoDismiss(duration, () => onDismiss(notification.id));

  const title = formatQueryToastTitle(notification);
  const detail = formatQueryToastDetail(notification);
  const elapsed = formatElapsed(notification.elapsedMs);
  const isError = notification.status === "error";

  return (
    <div
      className="query-toast"
      data-status={notification.status}
      data-paused={paused}
      style={{ "--toast-duration": `${duration}ms` } as CSSProperties}
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
      {...pauseProps}
    >
      <div className="query-toast-body">
        <div className="query-toast-header">
          <span className="query-toast-title">{title}</span>
          <span className="query-toast-elapsed">{elapsed}</span>
        </div>
        <div className="query-toast-context">
          <DatabaseIcon kind={notification.connectionKind} />
          <span className="query-toast-connection">{notification.tabLabel}</span>
          {notification.database && (
            <>
              <span className="query-toast-sep" aria-hidden="true">
                /
              </span>
              <span className="query-toast-database">{notification.database}</span>
            </>
          )}
          {notification.connectionEnv !== "dev" && (
            <EnvironmentTag env={notification.connectionEnv} />
          )}
        </div>
        <p className="query-toast-detail" title={detail}>
          {detail}
        </p>
        {!isCurrentTab && (
          <div className="query-toast-actions">
            <Button
              type="button"
              variant="link"
              size="text"
              onClick={() => {
                onViewTab(notification.tabId);
                onDismiss(notification.id);
              }}
            >
              View tab
            </Button>
          </div>
        )}
      </div>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        className="query-toast-close"
        aria-label={`Dismiss ${title.toLowerCase()} notification`}
        onClick={() => onDismiss(notification.id)}
      >
        <X />
      </Button>
      <span className="query-toast-timer" aria-hidden="true">
        <span key={duration} className="query-toast-progress" />
      </span>
    </div>
  );
}

interface NoticeToastItemProps {
  notice: string;
  durationMs?: number;
  onDismiss: () => void;
}

function NoticeToastItem({ notice, durationMs, onDismiss }: NoticeToastItemProps) {
  const duration =
    typeof durationMs === "number" && Number.isFinite(durationMs)
      ? Math.max(0, durationMs)
      : NOTICE_TOAST_DURATION_MS;
  const { paused, pauseProps } = useToastAutoDismiss(duration, onDismiss);

  return (
    <div
      className="workspace-notice"
      data-paused={paused}
      style={{ "--toast-duration": `${duration}ms` } as CSSProperties}
      role="alert"
      {...pauseProps}
    >
      <span>{notice}</span>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label="Dismiss notification"
        onClick={onDismiss}
      >
        <X />
      </Button>
      <span className="query-toast-timer" aria-hidden="true">
        <span key={duration} className="query-toast-progress" />
      </span>
    </div>
  );
}

export interface QueryNotificationStackProps {
  notifications: QueryCompletion[];
  activeTabId?: string | null;
  notice?: string;
  noticeKey?: string | number;
  durationMs?: number;
  onDismissNotice: () => void;
  onDismissNotification: (id: string) => void;
  onViewTab: (tabId: string) => void;
}

export function QueryNotificationStack({
  notifications,
  activeTabId,
  notice,
  noticeKey,
  durationMs,
  onDismissNotice,
  onDismissNotification,
  onViewTab,
}: QueryNotificationStackProps) {
  if (!notice && notifications.length === 0) return null;

  return (
    <div className="notification-stack" aria-label="Notifications">
      {notice && (
        <NoticeToastItem
          key={noticeKey ?? notice}
          notice={notice}
          durationMs={durationMs}
          onDismiss={onDismissNotice}
        />
      )}
      {notifications.map((notification) => (
        <QueryToastItem
          key={notification.id}
          notification={notification}
          durationMs={durationMs}
          isCurrentTab={activeTabId === notification.tabId}
          onDismiss={onDismissNotification}
          onViewTab={onViewTab}
        />
      ))}
    </div>
  );
}
