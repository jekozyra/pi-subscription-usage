import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { afterEach, describe, test } from "vitest";

import {
  createAcquireGeminiSubscriptionUsage,
  decodeGeminiUsage,
  makeGeminiProviderMonitor,
  TemporaryGeminiSubscriptionUsageFailure,
} from "../src/gemini-subscription-usage.ts";
import {
  presentSubscriptionUsageLines,
  type WeeklySubscriptionUsageStatus,
} from "../src/presentation.ts";
import { createFileProviderAcquisitionCoordinator } from "../src/provider-acquisition-coordinator.ts";

const NOW = Date.UTC(2026, 11, 29, 18);
const RESET = "2027-01-01T08:00:00Z";
const roots: string[] = [];

async function runtimeDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "pi-usage-gemini-"));
  await chmod(path, 0o700);
  roots.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function acquireWith(
  respond: () => Response | Promise<Response>,
  directory?: string,
) {
  const root = directory ?? (await runtimeDirectory());
  const requests: Array<{ url: string; authorization: string | null }> = [];
  const acquire = createAcquireGeminiSubscriptionUsage({
    fetch: async (url, init) => {
      requests.push({
        url: String(url),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return respond();
    },
    acquisitionCoordinator: createFileProviderAcquisitionCoordinator({
      runtimeDirectory: root,
      now: () => NOW,
    }),
    now: () => NOW,
  });
  const result = await Effect.runPromise(
    Effect.either(acquire("Bearer google-token")),
  );
  return { result, requests, root };
}

async function storedDiagnostic(root: string): Promise<string | undefined> {
  const entries = join(
    root,
    "pi-subscription-usage",
    "acquisition-v1",
    "entries",
  );
  const [entry] = await readdir(entries);
  if (entry === undefined) return undefined;
  const [file] = (await readdir(join(entries, entry))).filter((name) =>
    name.endsWith(".json"),
  );
  if (file === undefined) return undefined;
  const raw = await readFile(join(entries, entry, file), "utf8");
  assert.equal(raw.includes("google-token"), false);
  return JSON.parse(raw).outcome.diagnostic;
}

describe("Gemini allowance decoding", () => {
  test("turns remaining percentage into used percentage", () => {
    assert.deepEqual(
      decodeGeminiUsage(
        {
          remainingPercentage: 72.5,
          resetTime: RESET,
          modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }],
        },
        NOW,
      ),
      { usedPercent: 27.5, resetsAtMs: Date.parse(RESET) },
    );
  });

  test("treats an omitted percentage as an exhausted allowance", () => {
    assert.deepEqual(decodeGeminiUsage({ resetTime: RESET }, NOW), {
      usedPercent: 100,
      resetsAtMs: Date.parse(RESET),
    });
  });

  test("rejects invalid, past, or missing values", () => {
    for (const body of [
      null,
      [],
      { remainingPercentage: 50 },
      { remainingPercentage: 101, resetTime: RESET },
      { remainingPercentage: "50", resetTime: RESET },
      { remainingPercentage: 50, resetTime: "2026-01-01T00:00:00Z" },
      { remainingPercentage: 50, resetTime: "soon" },
    ]) {
      assert.equal(
        decodeGeminiUsage(body, NOW),
        undefined,
        JSON.stringify(body),
      );
    }
  });
});

describe("Gemini allowance acquisition", () => {
  test("reads the allowance with pi's authorization header", async () => {
    const { result, requests } = await acquireWith(
      () =>
        new Response(
          JSON.stringify({ remainingPercentage: 90, resetTime: RESET }),
        ),
    );
    assert.equal(result._tag, "Right");
    assert.deepEqual(result._tag === "Right" && result.right, {
      usedPercent: 10,
      resetsAtMs: Date.parse(RESET),
      observedAtMs: NOW,
    });
    assert.deepEqual(requests, [
      {
        url: "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota",
        authorization: "Bearer google-token",
      },
    ]);
  });

  test("sessions sharing the runtime directory make one request", async () => {
    const directory = await runtimeDirectory();
    const respond = () =>
      new Response(
        JSON.stringify({ remainingPercentage: 90, resetTime: RESET }),
      );
    const first = await acquireWith(respond, directory);
    const second = await acquireWith(respond, directory);
    assert.equal(first.requests.length + second.requests.length, 1);
    assert.equal(second.result._tag, "Right");
  });

  test("classifies failures and records why", async () => {
    const cases: Array<[() => Response, string, string]> = [
      [
        () => new Response("", { status: 401 }),
        "GeminiAuthenticationRejected",
        "HTTP 401",
      ],
      [
        () =>
          new Response("", { status: 429, headers: { "retry-after": "30" } }),
        "TemporaryGeminiSubscriptionUsageFailure",
        "HTTP 429",
      ],
      [
        () => new Response("", { status: 404 }),
        "PermanentGeminiSubscriptionUsageFailure",
        "HTTP 404",
      ],
      [
        () => new Response("{"),
        "TemporaryGeminiSubscriptionUsageFailure",
        "response body is not JSON",
      ],
      [
        () => new Response(JSON.stringify({ remainingPercentage: 50 })),
        "TemporaryGeminiSubscriptionUsageFailure",
        "expected remainingPercentage and a future resetTime",
      ],
    ];
    for (const [respond, tag, diagnostic] of cases) {
      const { result, root } = await acquireWith(respond);
      assert.equal(result._tag === "Left" && result.left._tag, tag, diagnostic);
      assert.equal(await storedDiagnostic(root), diagnostic);
    }
  });

  test("a rate limit holds off for fifteen minutes", async () => {
    const { result } = await acquireWith(
      () => new Response("", { status: 429, headers: { "retry-after": "30" } }),
    );
    assert.equal(
      result._tag === "Left" &&
        result.left instanceof TemporaryGeminiSubscriptionUsageFailure &&
        result.left.retryAtMs,
      NOW + 15 * 60_000,
    );
  });
});

function monitorFixture() {
  return Effect.gen(function* () {
    let authorization: string | undefined = "Bearer google-token";
    let reads = 0;
    const statuses: WeeklySubscriptionUsageStatus[] = [];
    const monitor = yield* makeGeminiProviderMonitor({
      resolveAuthorization: Effect.sync(() => authorization),
      acquireGeminiSubscriptionUsage: () => {
        reads += 1;
        return Effect.succeed({
          usedPercent: 12,
          resetsAtMs: 2_000_000_000_000,
        });
      },
      publish: (status) =>
        Effect.sync(() => {
          statuses.push(status);
        }),
      random: Effect.succeed(0.5),
    });
    return {
      monitor,
      statuses,
      reads: () => reads,
      setAuthorization: (value: string | undefined) => {
        authorization = value;
      },
    };
  });
}

it.scoped("publishes Gemini usage and hides it when signed out", () =>
  Effect.gen(function* () {
    const f = yield* monitorFixture();
    yield* f.monitor.start;
    assert.deepEqual(f.statuses.at(-1), {
      kind: "available",
      usedPercent: 12,
      stale: false,
      weeklyWindowResetsAtMs: 2_000_000_000_000,
    });

    f.setAuthorization(undefined);
    yield* f.monitor.refreshForAccountChange;
    assert.deepEqual(f.statuses.at(-1), {
      kind: "unavailable",
      reason: "signed-out",
    });
    assert.equal(f.reads(), 1);
  }),
);

it.scoped("a refreshed token keeps the same Gemini identity", () =>
  Effect.gen(function* () {
    const f = yield* monitorFixture();
    yield* f.monitor.start;
    const published = f.statuses.length;
    f.setAuthorization("Bearer refreshed-token");
    yield* f.monitor.refreshForAccountChange;
    assert.equal(
      f.statuses.slice(published).some((status) => status.kind !== "available"),
      false,
    );
  }),
);

describe("Gemini footer line", () => {
  const base = {
    Claude: { kind: "loading" },
    Codex: { kind: "loading" },
  } as const;
  const plain = (segments: readonly { text: string }[]) =>
    segments.map(({ text }) => text).join("");

  test("shows monthly usage aligned with the other providers", () => {
    const nowMs = Date.UTC(2026, 11, 29, 18);
    const lines = presentSubscriptionUsageLines(
      {
        Claude: {
          kind: "available",
          usedPercent: 30,
          stale: false,
          weeklyWindowResetsAtMs: nowMs + 3 * 24 * 60 * 60_000,
        },
        Codex: base.Codex,
        Gemini: {
          kind: "available",
          usedPercent: 12,
          stale: false,
          weeklyWindowResetsAtMs: nowMs + (2 * 24 + 14) * 60 * 60_000,
        },
      },
      nowMs,
    );
    assert.equal(plain(lines.gemini), "Gemini  month 12% · resets 2d14h");
    assert.equal(
      plain(lines.gemini).indexOf("month"),
      plain(lines.claude).indexOf("week"),
    );
  });

  test("is hidden while loading, signed out, or not monitored", () => {
    for (const Gemini of [
      undefined,
      { kind: "loading" } as const,
      { kind: "unavailable", reason: "signed-out" } as const,
    ]) {
      const statuses = Gemini === undefined ? base : { ...base, Gemini };
      assert.deepEqual(presentSubscriptionUsageLines(statuses).gemini, []);
    }
  });

  test("says unavailable when signed in but unreadable", () => {
    assert.equal(
      plain(
        presentSubscriptionUsageLines({
          ...base,
          Gemini: { kind: "unavailable" },
        }).gemini,
      ),
      "Gemini  unavailable",
    );
  });
});
