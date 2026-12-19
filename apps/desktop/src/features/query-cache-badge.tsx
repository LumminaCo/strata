import { Clock, RefreshCw, Zap } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";

export const CACHE_EXPIRING_THRESHOLD_MS = 15_000;

export type CacheVisualState = "active" | "expiring" | "expired";

export function formatCacheRemaining(remainingMs: number): string {
  if (remainingMs <= 0) return "Expired";
  const totalSeconds = Math.ceil(remainingMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

export function formatOriginalElapsed(elapsedMs: number): string {
  if (elapsedMs < 1000) return `${elapsedMs} ms`;
  return `${(elapsedMs / 1000).toFixed(1)}s`;
}

export function resolveCacheVisualState(remainingMs: number): CacheVisualState {
  if (remainingMs <= 0) return "expired";
  if (remainingMs <= CACHE_EXPIRING_THRESHOLD_MS) return "expiring";
  return "active";
}

export interface QueryCacheBadgeProps {
  cachedAt: number;
  expiresAt: number;
  originalElapsedMs?: number;
  disabled?: boolean;
  onRefresh?: () => void;
}

export function QueryCacheBadge({
  cachedAt,
  expiresAt,
  originalElapsedMs,
  disabled = false,
  onRefresh,
}: QueryCacheBadgeProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    if (Date.now() >= expiresAt) return;
    const interval = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= expiresAt) clearInterval(interval);
    }, 1000);
    return () => clearInterval(interval);
  }, [cachedAt, expiresAt]);

  const remainingMs = Math.max(0, expiresAt - now);
  const state = resolveCacheVisualState(remainingMs);
  const remainingLabel = formatCacheRemaining(remainingMs);
  const originalDetail =
    originalElapsedMs !== undefined
      ? ` Originally ran in ${formatOriginalElapsed(originalElapsedMs)}.`
      : "";
  const tooltip =
    state === "expired"
      ? `Cached result expired.${originalDetail} Click Refresh or re-run to query the database.`
      : `Served from query cache (expires in ${remainingLabel}).${originalDetail} Click Refresh to query the database.`;

  return (
    <div className="query-cache-status" data-state={state}>
      <span
        className="query-cache-pill"
        data-state={state}
        data-testid="query-cache-badge"
        role="status"
        title={tooltip}
      >
        {state === "expired" ? <Clock aria-hidden="true" /> : <Zap aria-hidden="true" />}
        <span className="query-cache-label">
          {state === "expired" ? "Cache expired" : "Cached"}
        </span>
        {state !== "expired" && (
          <span className="query-cache-countdown" data-testid="query-cache-countdown">
            · expires in {remainingLabel}
          </span>
        )}
      </span>
      {onRefresh && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={disabled}
          title="Re-run query against the database (bypass cache)"
          onClick={onRefresh}
        >
          <RefreshCw /> Refresh
        </Button>
      )}
    </div>
  );
}
