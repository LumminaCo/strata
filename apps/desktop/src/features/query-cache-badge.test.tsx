import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  QueryCacheBadge,
  formatCacheRemaining,
  formatOriginalElapsed,
  resolveCacheVisualState,
} from "@/features/query-cache-badge";

afterEach(() => vi.restoreAllMocks());

describe("query cache badge helpers", () => {
  it.each([
    [0, "Expired"],
    [-500, "Expired"],
    [400, "1s"],
    [15_000, "15s"],
    [59_001, "1m 00s"],
    [95_000, "1m 35s"],
    [120_000, "2m 00s"],
  ])("formats %i ms remaining as %s", (remainingMs, expected) => {
    expect(formatCacheRemaining(remainingMs)).toBe(expected);
  });

  it("formats original runtime cleanly", () => {
    expect(formatOriginalElapsed(42)).toBe("42 ms");
    expect(formatOriginalElapsed(1420)).toBe("1.4s");
  });

  it("classifies visual states across active, expiring, and expired", () => {
    expect(resolveCacheVisualState(45_000)).toBe("active");
    expect(resolveCacheVisualState(15_000)).toBe("expiring");
    expect(resolveCacheVisualState(1_000)).toBe("expiring");
    expect(resolveCacheVisualState(0)).toBe("expired");
  });

  it("renders active countdown, expiring warning, and expired states with refresh button", () => {
    const base = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(base);

    const activeMarkup = renderToStaticMarkup(
      <QueryCacheBadge
        cachedAt={base - 18_000}
        expiresAt={base + 102_000}
        originalElapsedMs={1420}
        onRefresh={() => {}}
      />,
    );
    expect(activeMarkup).toContain('data-state="active"');
    expect(activeMarkup).toContain("Cached");
    expect(activeMarkup).toContain("expires in 1m 42s");
    expect(activeMarkup).toContain("Originally ran in 1.4s");
    expect(activeMarkup).toContain("Refresh");

    const expiringMarkup = renderToStaticMarkup(
      <QueryCacheBadge cachedAt={base - 110_000} expiresAt={base + 10_000} />,
    );
    expect(expiringMarkup).toContain('data-state="expiring"');
    expect(expiringMarkup).toContain("expires in 10s");

    const expiredMarkup = renderToStaticMarkup(
      <QueryCacheBadge cachedAt={base - 125_000} expiresAt={base - 5_000} onRefresh={() => {}} />,
    );
    expect(expiredMarkup).toContain('data-state="expired"');
    expect(expiredMarkup).toContain("Cache expired");
    expect(expiredMarkup).not.toContain("expires in");
  });
});
