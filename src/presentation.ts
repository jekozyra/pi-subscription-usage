export type WeeklySubscriptionUsageStatus =
  | { readonly kind: "loading" }
  | {
      readonly kind: "unavailable";
      readonly reason?: "login-expired" | "signed-out";
    }
  | {
      readonly kind: "available";
      readonly usedPercent: number;
      readonly stale: boolean;
      readonly weeklyWindowResetsAtMs?: number;
      readonly sessionUsedPercent?: number;
      readonly sessionWindowResetsAtMs?: number;
      readonly availableLimitResetCredits?: number;
      /** Weekly limits that apply to one model, such as Fable. */
      readonly modelLimits?: readonly ModelUsageLimit[];
      /** Which limit the provider says currently binds. */
      readonly weeklyActive?: boolean;
      readonly sessionActive?: boolean;
    };

export interface ModelUsageLimit {
  readonly name: string;
  readonly usedPercent: number;
  readonly resetsAtMs: number;
  readonly active: boolean;
}

export type MonitoredProviderName = "Codex" | "Claude" | "Gemini";

/** Gemini is present only when its monitor runs. */
export type ProviderUsageStatuses = Record<
  "Claude" | "Codex",
  WeeklySubscriptionUsageStatus
> &
  Partial<Record<"Gemini", WeeklySubscriptionUsageStatus>>;

export interface ProviderSubscriptionUsagePresentation {
  readonly providerName: MonitoredProviderName;
  readonly detail: string;
  readonly color: "dim" | "warning" | "error";
}

export interface SubscriptionUsagePresentation {
  readonly text: string;
  readonly color: "dim" | "warning" | "error";
}

export type FooterUsageColor =
  | "dim"
  | "success"
  | "warning"
  | "error"
  | "accent";

export interface FooterUsageSegment {
  readonly text: string;
  readonly color: FooterUsageColor;
}

export interface SubscriptionUsageLines {
  readonly claude: readonly FooterUsageSegment[];
  readonly codex: readonly FooterUsageSegment[];
  /** Empty unless signed in to the Google AI Ultra plan. */
  readonly gemini: readonly FooterUsageSegment[];
}

export function formatResetCountdown(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return "now";

  const totalMinutes = Math.max(1, Math.floor(remainingMs / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) return `${days}d${hours > 0 ? `${hours}h` : ""}`;
  if (hours > 0) return `${hours}h${minutes > 0 ? `${minutes}m` : ""}`;
  return `${minutes}m`;
}

export function presentProviderSubscriptionUsage(
  providerName: MonitoredProviderName,
  status: WeeklySubscriptionUsageStatus,
  nowMs = Date.now(),
): ProviderSubscriptionUsagePresentation {
  if (status.kind !== "available") {
    return {
      providerName,
      detail: status.kind === "loading" ? "wk loading…" : "wk unavailable",
      color: "dim",
    };
  }

  const usedPercent = Math.min(
    100,
    Math.max(0, Math.round(status.usedPercent)),
  );
  const filledCells = Math.round(usedPercent / 10);
  const bar = "━".repeat(filledCells) + "─".repeat(10 - filledCells);

  const resetCountdownSuffix =
    status.weeklyWindowResetsAtMs === undefined
      ? ""
      : ` ${formatResetCountdown(status.weeklyWindowResetsAtMs - nowMs)}`;
  const limitResetCreditsSuffix =
    status.availableLimitResetCredits === undefined
      ? ""
      : ` ↻${status.availableLimitResetCredits}`;

  return {
    providerName,
    detail: `wk ${bar} ${usedPercent}%${resetCountdownSuffix}${limitResetCreditsSuffix}${status.stale ? " ~" : ""}`,
    color: usedPercent >= 90 ? "error" : usedPercent >= 75 ? "warning" : "dim",
  };
}

const CLAUDE_SESSION_WINDOW_MS = 5 * 60 * 60_000;
const WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60_000;
const MONTHLY_WINDOW_MS = 30 * 24 * 60 * 60_000;

export function usagePaceColor(
  usedPercent: number,
  resetsAtMs: number | undefined,
  windowDurationMs: number,
  nowMs: number,
): FooterUsageColor {
  if (usedPercent >= 90) return "error";
  if (resetsAtMs === undefined) return "dim";
  const elapsedPercent =
    Math.min(
      1,
      Math.max(0, (nowMs - (resetsAtMs - windowDurationMs)) / windowDurationMs),
    ) * 100;
  const aheadBy = usedPercent - elapsedPercent;
  return aheadBy > 25 ? "error" : aheadBy > 10 ? "warning" : "success";
}

function usageSegment(
  usedPercent: number,
  resetsAtMs: number | undefined,
  durationMs: number,
  nowMs: number,
): FooterUsageSegment {
  const reset =
    resetsAtMs === undefined
      ? "reset unavailable"
      : `resets ${formatResetCountdown(resetsAtMs - nowMs)}`;
  return {
    text: `${Math.round(usedPercent)}% · ${reset}`,
    color: usagePaceColor(usedPercent, resetsAtMs, durationMs, nowMs),
  };
}

/** Each usage column is padded to this width so both providers line up. */
const COLUMN_WIDTH = 28;

interface UsageColumn {
  readonly label: string;
  readonly value: FooterUsageSegment;
  readonly active?: boolean;
}

function renderColumns(
  heading: string,
  columns: readonly UsageColumn[],
  trailing: readonly FooterUsageSegment[] = [],
): FooterUsageSegment[] {
  const segments: FooterUsageSegment[] = [{ text: heading, color: "dim" }];
  columns.forEach((column, index) => {
    segments.push(
      {
        text: `${column.label} `,
        color: column.active === true ? "accent" : "dim",
      },
      column.value,
    );
    if (index === columns.length - 1) return;
    const width = column.label.length + 1 + column.value.text.length;
    segments.push({
      text: " ".repeat(Math.max(2, COLUMN_WIDTH - width)),
      color: "dim",
    });
  });
  return [...segments, ...trailing];
}

export function presentSubscriptionUsageLines(
  statuses: Readonly<ProviderUsageStatuses>,
  nowMs = Date.now(),
): SubscriptionUsageLines {
  const claude = statuses.Claude;
  const codex = statuses.Codex;
  const gemini = statuses.Gemini;

  let claudeLine: FooterUsageSegment[];
  if (claude.kind !== "available") {
    claudeLine = [
      { text: "Claude  ", color: "dim" },
      claude.kind === "loading"
        ? { text: "loading…", color: "dim" }
        : claude.reason === "login-expired"
          ? { text: "login expired · run claude /login", color: "warning" }
          : { text: "unavailable", color: "dim" },
    ];
  } else {
    const columns: UsageColumn[] = [
      {
        label: "week",
        value: usageSegment(
          claude.usedPercent,
          claude.weeklyWindowResetsAtMs,
          WEEKLY_WINDOW_MS,
          nowMs,
        ),
        ...(claude.weeklyActive === undefined
          ? {}
          : { active: claude.weeklyActive }),
      },
      ...(claude.modelLimits ?? []).map((limit) => ({
        label: limit.name,
        value: usageSegment(
          limit.usedPercent,
          limit.resetsAtMs,
          WEEKLY_WINDOW_MS,
          nowMs,
        ),
        active: limit.active,
      })),
    ];
    if (claude.sessionUsedPercent !== undefined) {
      columns.push({
        label: "session",
        value: usageSegment(
          claude.sessionUsedPercent,
          claude.sessionWindowResetsAtMs,
          CLAUDE_SESSION_WINDOW_MS,
          nowMs,
        ),
        ...(claude.sessionActive === undefined
          ? {}
          : { active: claude.sessionActive }),
      });
    }
    claudeLine = renderColumns(
      "Claude  ",
      columns,
      claude.stale ? [{ text: " ~", color: "dim" }] : [],
    );
  }

  let codexLine: FooterUsageSegment[];
  if (codex.kind !== "available") {
    codexLine = [
      { text: "Codex   ", color: "dim" },
      {
        text: codex.kind === "loading" ? "loading…" : "unavailable",
        color: "dim",
      },
    ];
  } else {
    const columns: UsageColumn[] = [
      {
        label: "week",
        value: usageSegment(
          codex.usedPercent,
          codex.weeklyWindowResetsAtMs,
          WEEKLY_WINDOW_MS,
          nowMs,
        ),
      },
    ];
    // Zero credits is the normal state; only an available reset is news.
    if ((codex.availableLimitResetCredits ?? 0) > 0) {
      columns.push({
        label: "limit resets available:",
        value: {
          text: String(codex.availableLimitResetCredits),
          color: "accent",
        },
      });
    }
    codexLine = renderColumns(
      "Codex   ",
      columns,
      codex.stale ? [{ text: " ~", color: "dim" }] : [],
    );
  }
  // Gemini shows once signed in and checked, so it never flashes for others.
  let geminiLine: FooterUsageSegment[] = [];
  if (gemini?.kind === "available") {
    geminiLine = renderColumns(
      "Gemini  ",
      [
        {
          label: "month",
          value: usageSegment(
            gemini.usedPercent,
            gemini.weeklyWindowResetsAtMs,
            MONTHLY_WINDOW_MS,
            nowMs,
          ),
        },
      ],
      gemini.stale ? [{ text: " ~", color: "dim" }] : [],
    );
  } else if (gemini?.kind === "unavailable" && gemini.reason !== "signed-out") {
    geminiLine = [
      { text: "Gemini  ", color: "dim" },
      { text: "unavailable", color: "dim" },
    ];
  }
  return { claude: claudeLine, codex: codexLine, gemini: geminiLine };
}

/** Backwards-compatible single-provider presentation for the Codex seam. */
export function presentCodexQuotaStatus(
  status: WeeklySubscriptionUsageStatus,
  nowMs = Date.now(),
): SubscriptionUsagePresentation {
  const presentation = presentProviderSubscriptionUsage("Codex", status, nowMs);
  return {
    text: `${presentation.providerName} ${presentation.detail}`,
    color: presentation.color,
  };
}
