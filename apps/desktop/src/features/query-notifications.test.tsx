import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_TOAST_DURATION_S,
  MAX_TOAST_DURATION_S,
  MIN_TOAST_DURATION_S,
  NOTICE_TOAST_DURATION_MS,
  QueryNotificationStack,
  TOAST_DURATION_MS,
  appendQueryToast,
  createToastDismissTimer,
  formatElapsed,
  formatQueryToastDetail,
  formatQueryToastTitle,
  resolveToastDurationMs,
  toastDurationMs,
  type QueryCompletion,
} from "@/features/query-notifications";
import {
  playQuerySound,
  primeQuerySound,
  resetQuerySoundForTest,
  type QueryAudioContext,
} from "@/features/query-sound";

function sampleCompletion(overrides: Partial<QueryCompletion> = {}): QueryCompletion {
  return {
    id: "run-1",
    tabId: "tab-1",
    tabLabel: "Analytics",
    connectionName: "Analytics",
    connectionKind: "postgres",
    connectionEnv: "dev",
    database: "pagila",
    mode: "statement",
    status: "success",
    statements: 1,
    rows: 1_250,
    affectedRows: 0,
    resultSets: 1,
    elapsedMs: 1_420,
    ...overrides,
  };
}

function createFakeAudioContext(state: AudioContextState = "running") {
  const oscillators: Array<{
    type: OscillatorType;
    frequencies: Array<{ value: number; time: number }>;
    startedAt: number | undefined;
    stoppedAt: number | undefined;
    disconnected: boolean;
    onended: (() => void) | null;
  }> = [];
  const gains: Array<{
    events: Array<{ kind: string; value: number; time: number }>;
    disconnected: boolean;
  }> = [];
  let currentState = state;
  const resume = vi.fn(async () => {
    currentState = "running";
  });

  const ctx = {
    get currentTime() {
      return 10;
    },
    get state() {
      return currentState;
    },
    destination: {
      connect: vi.fn(),
      disconnect: vi.fn(),
    },
    resume,
    createOscillator() {
      const record = {
        type: "sine" as OscillatorType,
        frequencies: [] as Array<{ value: number; time: number }>,
        startedAt: undefined as number | undefined,
        stoppedAt: undefined as number | undefined,
        disconnected: false,
        onended: null as (() => void) | null,
      };
      oscillators.push(record);
      return {
        get type() {
          return record.type;
        },
        set type(next: OscillatorType) {
          record.type = next;
        },
        frequency: {
          setValueAtTime(value: number, startTime: number) {
            record.frequencies.push({ value, time: startTime });
          },
        },
        get onended() {
          return record.onended;
        },
        set onended(fn: (() => void) | null) {
          record.onended = fn;
        },
        connect: vi.fn(),
        disconnect() {
          record.disconnected = true;
        },
        start(when?: number) {
          record.startedAt = when;
        },
        stop(when?: number) {
          record.stoppedAt = when;
        },
      };
    },
    createGain() {
      const record = {
        events: [] as Array<{ kind: string; value: number; time: number }>,
        disconnected: false,
      };
      gains.push(record);
      return {
        gain: {
          setValueAtTime(value: number, startTime: number) {
            record.events.push({ kind: "set", value, time: startTime });
          },
          linearRampToValueAtTime(value: number, endTime: number) {
            record.events.push({ kind: "linear", value, time: endTime });
          },
          exponentialRampToValueAtTime(value: number, endTime: number) {
            record.events.push({ kind: "exp", value, time: endTime });
          },
        },
        connect: vi.fn(),
        disconnect() {
          record.disconnected = true;
        },
      };
    },
  } as unknown as QueryAudioContext;

  return { ctx, oscillators, gains, resume };
}

afterEach(() => {
  vi.useRealTimers();
  resetQuerySoundForTest();
});

describe("query notification helpers", () => {
  it("formats elapsed durations cleanly across ms, seconds, and minutes", () => {
    expect(formatElapsed(0)).toBe("0 ms");
    expect(formatElapsed(428)).toBe("428 ms");
    expect(formatElapsed(1_420)).toBe("1.42 s");
    expect(formatElapsed(14_830)).toBe("14.8 s");
    expect(formatElapsed(60_000)).toBe("1m");
    expect(formatElapsed(135_000)).toBe("2m 15s");
  });

  it("formats titles and details for statement, script, explain, and error completions", () => {
    expect(formatQueryToastTitle({ mode: "statement", status: "success" })).toBe("Query finished");
    expect(formatQueryToastTitle({ mode: "script", status: "success" })).toBe("Script finished");
    expect(formatQueryToastTitle({ mode: "explain", status: "error" })).toBe("Explain failed");

    expect(formatQueryToastDetail(sampleCompletion())).toBe("1,250 rows returned");
    expect(formatQueryToastDetail(sampleCompletion({ rows: 1, resultSets: 1 }))).toBe(
      "1 row returned",
    );
    expect(
      formatQueryToastDetail(sampleCompletion({ rows: 40, resultSets: 2, statements: 2 })),
    ).toBe("40 rows returned, 2 result sets, 2 statements");
    expect(
      formatQueryToastDetail(
        sampleCompletion({ rows: 0, resultSets: 0, affectedRows: 12, statements: 1 }),
      ),
    ).toBe("12 rows affected");
    expect(
      formatQueryToastDetail(
        sampleCompletion({ rows: 0, resultSets: 0, affectedRows: 0, statements: 3 }),
      ),
    ).toBe("3 statements");
    expect(
      formatQueryToastDetail(
        sampleCompletion({ status: "error", errorMessage: 'relation "missing" does not exist' }),
      ),
    ).toBe('relation "missing" does not exist');
  });

  it("caps stacked toasts to the configured limit while deduplicating ids", () => {
    let list: QueryCompletion[] = [];
    list = appendQueryToast(list, sampleCompletion({ id: "1" }), 3);
    list = appendQueryToast(list, sampleCompletion({ id: "2" }), 3);
    list = appendQueryToast(list, sampleCompletion({ id: "3" }), 3);
    list = appendQueryToast(list, sampleCompletion({ id: "4" }), 3);
    expect(list.map((item) => item.id)).toEqual(["2", "3", "4"]);

    list = appendQueryToast(list, sampleCompletion({ id: "3", elapsedMs: 999 }), 3);
    expect(list.map((item) => item.id)).toEqual(["2", "4", "3"]);
    expect(list[2]?.elapsedMs).toBe(999);
  });
});

describe("QueryNotificationStack rendering", () => {
  it("renders success and error toasts with View tab only for background tabs", () => {
    const markup = renderToStaticMarkup(
      <QueryNotificationStack
        activeTabId="tab-1"
        notice="MCP configuration copied."
        onDismissNotice={() => {}}
        onDismissNotification={() => {}}
        onViewTab={() => {}}
        notifications={[
          sampleCompletion({ id: "a", tabId: "tab-1", tabLabel: "Primary" }),
          sampleCompletion({
            id: "b",
            tabId: "tab-2",
            tabLabel: "Reporting 2",
            connectionKind: "sqlserver",
            connectionEnv: "prod",
            status: "error",
            mode: "script",
            elapsedMs: 5_210,
            errorMessage: "Statement timeout exceeded",
          }),
        ]}
      />,
    );

    expect(markup).toContain('class="notification-stack"');
    expect(markup).toContain("MCP configuration copied.");
    expect(markup).toContain("Query finished");
    expect(markup).toContain("1.42 s");
    expect(markup).toContain("1,250 rows returned");
    expect(markup).toContain("Script failed");
    expect(markup).toContain("5.21 s");
    expect(markup).toContain("Statement timeout exceeded");
    expect(markup).toContain('data-status="success"');
    expect(markup).toContain('data-status="error"');
    // Only the background tab ("tab-2") gets the "View tab" button.
    expect(markup.match(/View tab/g)?.length).toBe(1);
    // Notice and query toasts all render the bottom countdown bar track, progress fill, and pause attribute.
    expect(markup.match(/class="query-toast-timer"/g)?.length).toBe(3);
    expect(markup.match(/class="query-toast-progress"/g)?.length).toBe(3);
    expect(markup.match(/--toast-duration:3000ms/g)?.length).toBe(3);
    expect(markup.match(/data-paused="false"/g)?.length).toBe(3);
  });

  it("applies custom durationMs from settings to both notices and query toasts", () => {
    const markup = renderToStaticMarkup(
      <QueryNotificationStack
        activeTabId="tab-1"
        notice="Saved SQL."
        durationMs={resolveToastDurationMs(5)}
        onDismissNotice={() => {}}
        onDismissNotification={() => {}}
        onViewTab={() => {}}
        notifications={[sampleCompletion({ id: "a", tabId: "tab-1" })]}
      />,
    );

    expect(markup.match(/class="query-toast-timer"/g)?.length).toBe(2);
    expect(markup.match(/--toast-duration:5000ms/g)?.length).toBe(2);
  });

  it("renders nothing when there are no notifications or notices", () => {
    const markup = renderToStaticMarkup(
      <QueryNotificationStack
        activeTabId="tab-1"
        notice=""
        onDismissNotice={() => {}}
        onDismissNotification={() => {}}
        onViewTab={() => {}}
        notifications={[]}
      />,
    );
    expect(markup).toBe("");
  });
});

describe("toast auto-dismiss timer", () => {
  it("uses 3 seconds by default and clamps configured durations to 1..60 seconds", () => {
    expect(DEFAULT_TOAST_DURATION_S).toBe(3);
    expect(MIN_TOAST_DURATION_S).toBe(1);
    expect(MAX_TOAST_DURATION_S).toBe(60);
    expect(TOAST_DURATION_MS).toBe(3_000);
    expect(NOTICE_TOAST_DURATION_MS).toBe(3_000);
    expect(toastDurationMs("success")).toBe(3_000);
    expect(toastDurationMs("error")).toBe(3_000);
    expect(toastDurationMs("success", 5_000)).toBe(5_000);
    expect(resolveToastDurationMs(undefined)).toBe(3_000);
    expect(resolveToastDurationMs(Number.NaN)).toBe(3_000);
    expect(resolveToastDurationMs(0)).toBe(1_000);
    expect(resolveToastDurationMs(7)).toBe(7_000);
    expect(resolveToastDurationMs(120)).toBe(60_000);
  });

  it("dismisses automatically after 3 seconds when not hovered", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const timer = createToastDismissTimer(TOAST_DURATION_MS, onDismiss);

    timer.start();
    vi.advanceTimersByTime(2_999);
    expect(onDismiss).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(timer.remainingMs()).toBe(0);
  });

  it("stops the countdown while paused on hover and resumes with the remaining time", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const timer = createToastDismissTimer(TOAST_DURATION_MS, onDismiss);

    timer.start();
    vi.advanceTimersByTime(1_200);
    timer.pause();
    expect(timer.isPaused()).toBe(true);
    expect(timer.remainingMs()).toBe(1_800);

    // Staying hovered well past 3s keeps the toast open.
    vi.advanceTimersByTime(15_000);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(timer.remainingMs()).toBe(1_800);

    // Leaving hover resumes only the remaining 1.8s.
    timer.resume();
    expect(timer.isPaused()).toBe(false);
    vi.advanceTimersByTime(1_799);
    expect(onDismiss).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("preserves exact remaining time across multiple hover cycles", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const timer = createToastDismissTimer(TOAST_DURATION_MS, onDismiss);

    timer.start();
    vi.advanceTimersByTime(1_000);
    timer.pause();
    vi.advanceTimersByTime(5_000);
    timer.resume();
    vi.advanceTimersByTime(1_000);
    timer.pause();
    expect(timer.remainingMs()).toBe(1_000);

    vi.advanceTimersByTime(4_000);
    expect(onDismiss).not.toHaveBeenCalled();

    timer.resume();
    vi.advanceTimersByTime(999);
    expect(onDismiss).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("cancels pending dismissal when disposed", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const timer = createToastDismissTimer(TOAST_DURATION_MS, onDismiss);

    timer.start();
    vi.advanceTimersByTime(1_000);
    timer.dispose();
    vi.advanceTimersByTime(10_000);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("stays paused if hovered before starting and counts full 3s after resume", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const timer = createToastDismissTimer(TOAST_DURATION_MS, onDismiss);

    timer.pause();
    timer.start();
    vi.advanceTimersByTime(10_000);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(timer.remainingMs()).toBe(3_000);

    timer.resume();
    vi.advanceTimersByTime(2_999);
    expect(onDismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe("query completion audio", () => {
  it("synthesizes a two-note chime with overtones for success and disconnects nodes on end", () => {
    const fake = createFakeAudioContext("running");
    expect(playQuerySound("success", () => fake.ctx)).toBe(true);

    // Two primary notes + two octave shimmer overtones = 4 oscillators.
    expect(fake.oscillators).toHaveLength(4);
    expect(fake.oscillators[0]?.frequencies[0]?.value).toBeCloseTo(659.25, 2);
    expect(fake.oscillators[2]?.frequencies[0]?.value).toBeCloseTo(987.77, 2);
    expect(fake.oscillators[0]?.startedAt).toBeLessThan(fake.oscillators[2]!.startedAt!);

    fake.oscillators[0]?.onended?.();
    expect(fake.oscillators[0]?.disconnected).toBe(true);
    expect(fake.gains[0]?.disconnected).toBe(true);
  });

  it("synthesizes a distinct descending tone for query errors", () => {
    const fake = createFakeAudioContext("running");
    expect(playQuerySound("error", () => fake.ctx)).toBe(true);

    expect(fake.oscillators).toHaveLength(2);
    expect(fake.oscillators[0]?.type).toBe("triangle");
    expect(fake.oscillators[0]?.frequencies[0]?.value).toBeGreaterThan(
      fake.oscillators[1]!.frequencies[0]!.value,
    );
  });

  it("resumes a suspended AudioContext when primed or played", async () => {
    const fake = createFakeAudioContext("suspended");
    expect(primeQuerySound(() => fake.ctx)).toBe(true);
    expect(fake.resume).toHaveBeenCalledTimes(1);

    resetQuerySoundForTest();
    const suspended = createFakeAudioContext("suspended");
    expect(playQuerySound("success", () => suspended.ctx)).toBe(true);
    expect(suspended.resume).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(suspended.oscillators).toHaveLength(4);
  });

  it("returns false cleanly when Web Audio is unavailable", () => {
    expect(primeQuerySound(() => null)).toBe(false);
    expect(playQuerySound("success", () => null)).toBe(false);
  });
});
