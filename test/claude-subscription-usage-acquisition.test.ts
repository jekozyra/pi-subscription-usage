import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import { Effect, Exit, Fiber, TestClock } from "effect";

import {
  claudeCredentialFingerprint,
  createAcquireClaudeSubscriptionUsage,
  type ResolveClaudeAuthentication,
} from "../src/claude-subscription-usage-acquisition.ts";
import { immediateAcquisitionCoordinator } from "./fixtures/immediate-acquisition-coordinator.ts";

const goodBody = {
  five_hour: null,
  seven_day: {
    utilization: 63.4,
    resets_at: "2026-09-18T12:34:56.789Z",
    future_field: true,
  },
  seven_day_oauth_apps: null,
  extra_usage: { enabled: false },
};

function oauth(key = "secret"): ResolveClaudeAuthentication {
  return Effect.succeed({ source: "OAuth", auth: { apiKey: key } });
}

function acquire(
  fetch: typeof globalThis.fetch,
  resolveAuthentication: ResolveClaudeAuthentication = oauth(),
) {
  return createAcquireClaudeSubscriptionUsage({
    fetch,
    resolveAuthentication,
    acquisitionCoordinator: immediateAcquisitionCoordinator,
  })();
}

function failureTag(exit: Exit.Exit<unknown, unknown>) {
  if (!Exit.isFailure(exit) || exit.cause._tag !== "Fail") return undefined;
  const error = exit.cause.error;
  return typeof error === "object" && error !== null
    ? Reflect.get(error, "_tag")
    : undefined;
}

it.effect(
  "uses a coordinated successful observation without another request",
  () =>
    Effect.gen(function* () {
      let requests = 0;
      const usage = yield* createAcquireClaudeSubscriptionUsage({
        fetch: async () => {
          requests += 1;
          return new Response(JSON.stringify(goodBody));
        },
        resolveAuthentication: oauth(),
        acquisitionCoordinator: {
          coordinate: (request) => {
            const value = request.decode({
              usedPercent: 27,
              resetsAtMs: Date.parse("2026-09-18T12:34:56.789Z"),
            });
            return value === undefined
              ? Effect.die("test fixture failed to decode")
              : Effect.succeed({
                  kind: "success" as const,
                  value,
                  observedAtMs: 1_000,
                });
          },
        },
      })();

      assert.equal(requests, 0);
      assert.deepEqual(usage, {
        usedPercent: 27,
        resetsAtMs: Date.parse("2026-09-18T12:34:56.789Z"),
        observedAtMs: 1_000,
        credentialFingerprint: claudeCredentialFingerprint({
          source: "OAuth",
          auth: { apiKey: "secret" },
        }),
      });
    }),
);

it.effect("shares an idle session window without a reset instant", () =>
  Effect.gen(function* () {
    const resetsAtMs = Date.parse("2026-09-18T12:34:56.789Z");
    const usage = yield* createAcquireClaudeSubscriptionUsage({
      fetch: async () => new Response(JSON.stringify(goodBody)),
      resolveAuthentication: oauth(),
      acquisitionCoordinator: {
        coordinate: (request) => {
          const value = request.decode({
            usedPercent: 27,
            resetsAtMs,
            sessionUsedPercent: 0,
          });
          return value === undefined
            ? Effect.die("test fixture failed to decode")
            : Effect.succeed({
                kind: "success" as const,
                value,
                observedAtMs: 1_000,
              });
        },
      },
    })();

    assert.equal(usage.sessionUsedPercent, 0);
    assert.equal(usage.sessionResetsAtMs, undefined);
  }),
);

it.effect(
  "carries a coordinated preceding observation through shared backoff",
  () =>
    Effect.gen(function* () {
      const resetsAtMs = Date.parse("2026-09-18T12:34:56.789Z");
      const exit = yield* Effect.exit(
        createAcquireClaudeSubscriptionUsage({
          fetch: async () => new Response(JSON.stringify(goodBody)),
          resolveAuthentication: oauth(),
          acquisitionCoordinator: {
            coordinate: (request) => {
              const value = request.decode({ usedPercent: 27, resetsAtMs });
              return value === undefined
                ? Effect.die("test fixture failed to decode")
                : Effect.succeed({
                    kind: "deferred" as const,
                    reason: "temporary" as const,
                    retryAtMs: 900_000,
                    stale: { value, observedAtMs: 1_000 },
                  });
            },
          },
        })(),
      );

      assert.equal(Exit.isFailure(exit), true);
      assert.deepEqual(
        Exit.isFailure(exit) && exit.cause._tag === "Fail"
          ? Reflect.get(exit.cause.error, "staleUsage")
          : undefined,
        {
          usedPercent: 27,
          resetsAtMs,
          observedAtMs: 1_000,
          credentialFingerprint: claudeCredentialFingerprint({
            source: "OAuth",
            auth: { apiKey: "secret" },
          }),
        },
      );
    }),
);

it.effect("decodes the allowlisted seven-day subscription window", () =>
  Effect.gen(function* () {
    const usage = yield* acquire(
      async () => new Response(JSON.stringify(goodBody)),
    );
    assert.deepEqual(usage, {
      usedPercent: 63.4,
      resetsAtMs: Date.parse("2026-09-18T12:34:56.789Z"),
      observedAtMs: 0,
      credentialFingerprint: claudeCredentialFingerprint({
        source: "OAuth",
        auth: { apiKey: "secret" },
      }),
    });
  }),
);

it.effect("decodes the five-hour session window", () =>
  Effect.gen(function* () {
    const usage = yield* acquire(
      async () =>
        new Response(
          JSON.stringify({
            ...goodBody,
            five_hour: {
              utilization: 42.4,
              resets_at: "2026-09-13T19:30:00Z",
            },
          }),
        ),
    );
    assert.equal(usage.sessionUsedPercent, 42.4);
    assert.equal(usage.sessionResetsAtMs, Date.parse("2026-09-13T19:30:00Z"));
  }),
);

it.effect("omits an expired optional session window", () =>
  Effect.gen(function* () {
    const usage = yield* acquire(
      async () =>
        new Response(
          JSON.stringify({
            ...goodBody,
            five_hour: {
              utilization: 42.4,
              resets_at: "1969-12-31T23:59:59Z",
            },
          }),
        ),
    );

    assert.equal(usage.usedPercent, 63.4);
    assert.equal(usage.sessionUsedPercent, undefined);
    assert.equal(usage.sessionResetsAtMs, undefined);
  }),
);

it.effect("keeps an idle session window with no reset instant", () =>
  Effect.gen(function* () {
    for (const [five_hour, sessionUsedPercent] of [
      [{ utilization: 0, resets_at: null }, 0],
      [{ utilization: 12.5, resets_at: null }, 12.5],
      [{ utilization: null, resets_at: null }, undefined],
      [{ utilization: null, resets_at: "2026-09-13T19:30:00Z" }, undefined],
    ] as const) {
      const usage = yield* acquire(
        async () => new Response(JSON.stringify({ ...goodBody, five_hour })),
      );
      assert.equal(usage.usedPercent, 63.4, JSON.stringify(five_hour));
      assert.equal(
        usage.sessionUsedPercent,
        sessionUsedPercent,
        JSON.stringify(five_hour),
      );
      assert.equal(usage.sessionResetsAtMs, undefined);
    }
  }),
);

it.effect("rejects malformed required weekly data without clamping", () =>
  Effect.gen(function* () {
    for (const seven_day of [
      undefined,
      null,
      { utilization: 50, resets_at: null },
      { utilization: null, resets_at: "2026-09-18T12:34:56Z" },
      { utilization: -1, resets_at: "2026-09-18T12:34:56Z" },
      { utilization: 101, resets_at: "2026-09-18T12:34:56Z" },
      { utilization: 50, resets_at: "not-an-instant" },
      { utilization: 50, resets_at: "2026-02-30T00:00:00Z" },
      { utilization: 50, resets_at: "2026-09-18" },
      { utilization: 50, resets_at: "1969-01-01T00:00:00Z" },
      { utilization: 50, resets_at: "+275760-09-13T00:00:00.001Z" },
    ]) {
      const exit = yield* Effect.exit(
        acquire(
          async () => new Response(JSON.stringify({ ...goodBody, seven_day })),
        ),
      );
      assert.equal(
        failureTag(exit),
        "MalformedClaudeSubscriptionUsage",
        JSON.stringify(seven_day),
      );
    }
  }),
);

it.effect("rejects non-finite utilization without publication", () =>
  Effect.gen(function* () {
    for (const utilization of ["NaN", "1e400", "-1e400"]) {
      const exit = yield* Effect.exit(
        acquire(
          async () =>
            new Response(
              `{"seven_day":{"utilization":${utilization},"resets_at":"2026-09-18T12:34:56Z"}}`,
            ),
        ),
      );
      assert.equal(
        failureTag(exit),
        "MalformedClaudeSubscriptionUsage",
        utilization,
      );
    }
  }),
);

it.effect("applies the additive and optional-window response contract", () =>
  Effect.gen(function* () {
    const acceptedBodies = [
      {
        seven_day: goodBody.seven_day,
      },
      {
        five_hour: null,
        seven_day: goodBody.seven_day,
        seven_day_opus: null,
        unknown_top_level: { raw: true },
      },
      {
        seven_day: {
          utilization: 63.4,
          resets_at: "2026-09-18T12:34Z",
        },
      },
    ];
    for (const body of acceptedBodies) {
      const usage = yield* acquire(
        async () => new Response(JSON.stringify(body)),
      );
      assert.equal(usage.usedPercent, 63.4);
    }

    for (const body of ["", "{", "{}", '{"seven_day":null}']) {
      const exit = yield* Effect.exit(acquire(async () => new Response(body)));
      assert.equal(failureTag(exit), "MalformedClaudeSubscriptionUsage", body);
    }
  }),
);

it.effect("accepts utilization boundaries without sibling windows", () =>
  Effect.gen(function* () {
    for (const utilization of [0, 100]) {
      const usage = yield* acquire(
        async () =>
          new Response(
            JSON.stringify({
              seven_day: {
                utilization,
                resets_at: "2026-09-18T12:34:56.789Z",
              },
            }),
          ),
      );
      assert.equal(usage.usedPercent, utilization);
    }
  }),
);

it.effect(
  "does not request for missing, API-key, or invalid authentication",
  () =>
    Effect.gen(function* () {
      const resolutions: ResolveClaudeAuthentication[] = [
        Effect.succeed(undefined),
        Effect.succeed({
          source: "ANTHROPIC_API_KEY",
          auth: { apiKey: "key" },
        }),
        Effect.succeed({ source: "OAuth", auth: { apiKey: "   " } }),
        Effect.succeed({ source: "OAuth", auth: {} }),
      ];
      for (const resolveAuthentication of resolutions) {
        let requested = false;
        const exit = yield* Effect.exit(
          acquire(async () => {
            requested = true;
            return new Response(JSON.stringify(goodBody));
          }, resolveAuthentication),
        );
        assert.equal(failureTag(exit), "ClaudeAuthenticationUnavailable");
        assert.equal(requested, false);
      }
    }),
);

it.effect(
  "contains resolver defects without requesting or surfacing secrets",
  () =>
    Effect.gen(function* () {
      let requested = false;
      const exit = yield* Effect.exit(
        acquire(
          async () => {
            requested = true;
            return new Response(JSON.stringify(goodBody));
          },
          Effect.die(new Error("secret-resolver-detail")),
        ),
      );
      assert.equal(failureTag(exit), "ClaudeAuthenticationUnavailable");
      assert.equal(requested, false);
      assert.equal(
        JSON.stringify(exit).includes("secret-resolver-detail"),
        false,
      );
    }),
);

it.effect("uses the fixed Claude Code OAuth request contract", () =>
  Effect.gen(function* () {
    let request: [RequestInfo | URL, RequestInit | undefined] | undefined;
    yield* acquire(async (input, init) => {
      request = [input, init];
      return new Response(JSON.stringify(goodBody));
    }, oauth("  secret  "));
    assert.equal(request?.[0], "https://api.anthropic.com/api/oauth/usage");
    assert.equal(request?.[1]?.method, "GET");
    assert.equal(request?.[1]?.redirect, "manual");
    assert.deepEqual(request?.[1]?.headers, {
      Accept: "application/json",
      Authorization: "Bearer secret",
      "User-Agent": "claude-cli/2.1.251",
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-dangerous-direct-browser-access": "true",
      "x-app": "cli",
    });
    assert.ok(request?.[1]?.signal instanceof AbortSignal);
  }),
);

it.effect("re-resolves OAuth and retries authentication rejection once", () =>
  Effect.gen(function* () {
    let resolutions = 0;
    let requests = 0;
    const resolveAuthentication = Effect.sync(() => ({
      source: "OAuth",
      auth: { apiKey: `secret-${++resolutions}` },
    }));
    const usage = yield* acquire(async (_input, init) => {
      requests += 1;
      assert.equal(
        (init?.headers as Record<string, string> | undefined)?.Authorization,
        `Bearer secret-${requests}`,
      );
      return requests === 1
        ? new Response(null, { status: 401 })
        : new Response(JSON.stringify(goodBody));
    }, resolveAuthentication);
    assert.equal(usage.usedPercent, 63.4);
    assert.equal(
      usage.credentialFingerprint,
      claudeCredentialFingerprint({
        source: "OAuth",
        auth: { apiKey: "secret-2" },
      }),
    );
    assert.equal(resolutions, 2);
    assert.equal(requests, 2);
  }),
);

it.effect(
  "retries a repeated 403 exactly once without surfacing response data",
  () =>
    Effect.gen(function* () {
      let requests = 0;
      const exit = yield* Effect.exit(
        acquire(async () => {
          requests += 1;
          return new Response("raw-secret-body", { status: 403 });
        }),
      );
      assert.equal(requests, 2);
      assert.equal(failureTag(exit), "ClaudeAuthenticationRejected");
      assert.equal(JSON.stringify(exit).includes("raw-secret-body"), false);
      assert.equal(JSON.stringify(exit).includes("secret"), false);
    }),
);

it.effect(
  "finalizes bodies for terminal, retryable, redirect, and repeated auth outcomes",
  () =>
    Effect.gen(function* () {
      const cases = [
        [400, "PermanentClaudeSubscriptionUsageFailure", 1],
        [302, "PermanentClaudeSubscriptionUsageFailure", 1],
        [408, "TemporaryClaudeSubscriptionUsageFailure", 1],
        [425, "TemporaryClaudeSubscriptionUsageFailure", 1],
        [429, "TemporaryClaudeSubscriptionUsageFailure", 1],
        [500, "TemporaryClaudeSubscriptionUsageFailure", 1],
        [403, "ClaudeAuthenticationRejected", 2],
      ] as const;
      for (const [status, tag, expectedRequests] of cases) {
        let cancelled = 0;
        const bodies: ReadableStream<Uint8Array>[] = [];
        const exit = yield* Effect.exit(
          acquire(async () => {
            const body = new ReadableStream<Uint8Array>({
              cancel() {
                cancelled += 1;
              },
            });
            bodies.push(body);
            return new Response(body, { status });
          }),
        );
        assert.equal(failureTag(exit), tag);
        assert.equal(cancelled, expectedRequests);
        assert.equal(bodies.length, expectedRequests);
        assert.equal(
          bodies.every((body) => !body.locked),
          true,
        );
      }
    }),
);

it.effect(
  "keeps an OAuth-authenticated 429 separate from authentication metadata",
  () =>
    Effect.gen(function* () {
      let resolutions = 0;
      let requests = 0;
      const exit = yield* Effect.exit(
        acquire(
          async (_input, init) => {
            requests += 1;
            assert.equal(
              (init?.headers as Record<string, string> | undefined)
                ?.Authorization,
              "Bearer oauth-secret",
            );
            return new Response("rate-limit-raw-secret", { status: 429 });
          },
          Effect.sync(() => {
            resolutions += 1;
            return {
              source: "OAuth",
              auth: { apiKey: "oauth-secret" },
            };
          }),
        ),
      );
      assert.equal(failureTag(exit), "TemporaryClaudeSubscriptionUsageFailure");
      assert.equal(resolutions, 1);
      assert.equal(requests, 1);
      assert.equal(JSON.stringify(exit).includes("oauth-secret"), false);
      assert.equal(
        JSON.stringify(exit).includes("rate-limit-raw-secret"),
        false,
      );
    }),
);

it.effect("keeps every unsuccessful exchange outcome secret-safe", () =>
  Effect.gen(function* () {
    const cases = [
      [400, "PermanentClaudeSubscriptionUsageFailure", 1],
      [404, "PermanentClaudeSubscriptionUsageFailure", 1],
      [302, "PermanentClaudeSubscriptionUsageFailure", 1],
      [408, "TemporaryClaudeSubscriptionUsageFailure", 1],
      [425, "TemporaryClaudeSubscriptionUsageFailure", 1],
      [429, "TemporaryClaudeSubscriptionUsageFailure", 1],
      [503, "TemporaryClaudeSubscriptionUsageFailure", 1],
      [401, "ClaudeAuthenticationRejected", 2],
      [403, "ClaudeAuthenticationRejected", 2],
      [200, "MalformedClaudeSubscriptionUsage", 1],
    ] as const;
    for (const [status, expectedTag, expectedRequests] of cases) {
      let requests = 0;
      const exit = yield* Effect.exit(
        acquire(async () => {
          requests += 1;
          return new Response("raw-response-secret", {
            status,
            headers: { "x-authenticated-secret": "header-secret" },
          });
        }, oauth("credential-secret")),
      );
      const serialized = JSON.stringify(exit);
      assert.equal(failureTag(exit), expectedTag);
      assert.equal(requests, expectedRequests);
      for (const secret of [
        "credential-secret",
        "raw-response-secret",
        "header-secret",
        "x-authenticated-secret",
      ]) {
        assert.equal(
          serialized.includes(secret),
          false,
          `${status}: ${secret}`,
        );
      }
    }

    const networkExit = yield* Effect.exit(
      acquire(async () => {
        throw new Error("transport-secret");
      }, oauth("credential-secret")),
    );
    assert.equal(
      failureTag(networkExit),
      "TemporaryClaudeSubscriptionUsageFailure",
    );
    assert.equal(JSON.stringify(networkExit).includes("secret"), false);
  }),
);

it.effect("applies a fifteen-minute floor to 429 retry instructions", () =>
  Effect.gen(function* () {
    for (const [retryAfter, expectedRetryAtMs] of [
      ["0", 900_000],
      ["7", 900_000],
      ["300", 900_000],
      ["1200", 1_200_000],
    ] as const) {
      const exit = yield* Effect.exit(
        acquire(
          async () =>
            new Response(null, {
              status: 429,
              headers: { "retry-after": retryAfter },
            }),
        ),
      );
      assert.equal(
        Exit.isFailure(exit) && exit.cause._tag === "Fail"
          ? Reflect.get(exit.cause.error, "retryAtMs")
          : undefined,
        expectedRetryAtMs,
      );
    }
  }),
);

it("creates a normalized non-reversible credential identity", () => {
  const fingerprint = claudeCredentialFingerprint({
    source: "OAuth",
    auth: { apiKey: "  secret  " },
  });
  assert.equal(fingerprint?.length, 64);
  assert.equal(fingerprint?.includes("secret"), false);
  assert.equal(
    fingerprint,
    claudeCredentialFingerprint({
      source: "OAuth",
      auth: { apiKey: "secret" },
    }),
  );
});

it.effect("enforces the five-second timeout", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.fork(
      Effect.exit(
        acquire(
          (_input, init) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => reject(init.signal?.reason),
                { once: true },
              );
            }),
        ),
      ),
    );
    yield* TestClock.adjust("5 seconds");
    assert.equal(
      failureTag(yield* Fiber.join(fiber)),
      "TemporaryClaudeSubscriptionUsageFailure",
    );
  }),
);

it.effect("times out and cancels a stalled response body", () =>
  Effect.gen(function* () {
    let cancelled = false;
    const fiber = yield* Effect.fork(
      Effect.exit(
        acquire(
          async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull() {},
                cancel() {
                  cancelled = true;
                },
              }),
            ),
        ),
      ),
    );
    yield* Effect.yieldNow();
    yield* TestClock.adjust("5 seconds");
    assert.equal(
      failureTag(yield* Fiber.join(fiber)),
      "TemporaryClaudeSubscriptionUsageFailure",
    );
    assert.equal(cancelled, true);
  }),
);

it.effect("awaits streamed response cancellation before completing", () =>
  Effect.gen(function* () {
    let cancelStarted = false;
    let finishCancellation: (() => void) | undefined;
    const fiber = yield* Effect.fork(
      Effect.exit(
        acquire(
          async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new Uint8Array(64 * 1024 + 1));
                },
                cancel() {
                  cancelStarted = true;
                  return new Promise<void>((resolve) => {
                    finishCancellation = resolve;
                  });
                },
              }),
            ),
        ),
      ),
    );
    while (!cancelStarted) yield* Effect.yieldNow();
    yield* Effect.promise<void>(
      () => new Promise((resolve) => setImmediate(resolve)),
    );
    assert.equal((yield* Fiber.poll(fiber))._tag, "None");
    assert.ok(finishCancellation);
    finishCancellation();
    assert.equal(
      failureTag(yield* Fiber.join(fiber)),
      "MalformedClaudeSubscriptionUsage",
    );
  }),
);

it.effect(
  "awaits cancellation and releases the lock for an oversized declared body",
  () =>
    Effect.gen(function* () {
      let cancelStarted = false;
      let finishCancellation: (() => void) | undefined;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelStarted = true;
          return new Promise<void>((resolve) => {
            finishCancellation = resolve;
          });
        },
      });
      const fiber = yield* Effect.fork(
        Effect.exit(
          acquire(
            async () =>
              new Response(body, {
                headers: { "content-length": String(64 * 1024 + 1) },
              }),
          ),
        ),
      );
      while (!cancelStarted) yield* Effect.yieldNow();
      assert.equal((yield* Fiber.poll(fiber))._tag, "None");
      assert.equal(body.locked, true);
      assert.ok(finishCancellation);
      finishCancellation();
      assert.equal(
        failureTag(yield* Fiber.join(fiber)),
        "MalformedClaudeSubscriptionUsage",
      );
      assert.equal(body.locked, false);
    }),
);

it.effect("bounds declared and streamed response bodies at 64 KiB", () =>
  Effect.gen(function* () {
    const declared = yield* Effect.exit(
      acquire(
        async () =>
          new Response("{}", {
            headers: { "content-length": String(64 * 1024 + 1) },
          }),
      ),
    );
    assert.equal(failureTag(declared), "MalformedClaudeSubscriptionUsage");

    let cancelled = false;
    const streamed = yield* Effect.exit(
      acquire(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(64 * 1024 + 1));
              },
              cancel() {
                cancelled = true;
              },
            }),
          ),
      ),
    );
    assert.equal(failureTag(streamed), "MalformedClaudeSubscriptionUsage");
    assert.equal(cancelled, true);
  }),
);

function recordedDiagnostic(fetch: typeof globalThis.fetch) {
  return Effect.gen(function* () {
    let diagnostic: string | undefined;
    yield* Effect.exit(
      createAcquireClaudeSubscriptionUsage({
        fetch,
        resolveAuthentication: oauth(),
        acquisitionCoordinator: {
          coordinate: (request) =>
            request.acquire.pipe(
              Effect.map((attempt) => {
                if (attempt.kind !== "success") diagnostic = attempt.diagnostic;
                return {
                  kind: "deferred" as const,
                  reason: "terminal" as const,
                  retryAtMs: 0,
                };
              }),
            ),
        },
      })(),
    );
    return diagnostic;
  });
}

it.effect("records why an acquisition failed without the credential", () =>
  Effect.gen(function* () {
    const cases: Array<[typeof globalThis.fetch, string]> = [
      [
        async () =>
          new Response("{}", {
            status: 429,
            headers: { "retry-after": "0" },
          }),
        "HTTP 429 retry-after 0",
      ],
      [async () => new Response("", { status: 401 }), "HTTP 401"],
      [
        async () => new Response("{", { status: 200 }),
        "response body is not JSON",
      ],
      [
        async () =>
          new Response(
            JSON.stringify({ ...goodBody, five_hour: { resets_at: null } }),
          ),
        "five_hour.utilization: is missing",
      ],
      [
        async () =>
          new Response(
            JSON.stringify({
              seven_day: { ...goodBody.seven_day, utilization: 101 },
            }),
          ),
        "seven_day.utilization: Expected a number between 0 and 100, actual 101",
      ],
      [
        async () =>
          new Response(
            JSON.stringify({
              seven_day: { ...goodBody.seven_day, utilization: "private" },
            }),
          ),
        "seven_day.utilization: Expected number, actual string",
      ],
      [
        async () => new Response(JSON.stringify({ seven_day: { secret: 1 } })),
        "seven_day.utilization: is missing",
      ],
      [
        async () => new Response(JSON.stringify({ seven_day: ["private"] })),
        "seven_day: Expected { readonly utilization: between(0, 100); readonly resets_at: ({ string | filter } <-> Date) }, actual array",
      ],
      [
        async () => {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
          });
        },
        "request failed: ECONNRESET",
      ],
    ];
    for (const [fetch, expected] of cases) {
      assert.equal(yield* recordedDiagnostic(fetch), expected);
    }
  }),
);

it.effect("identifies usage by account so token refresh keeps it", () =>
  Effect.gen(function* () {
    const usageFor = (apiKey: string, accountId?: string) =>
      createAcquireClaudeSubscriptionUsage({
        fetch: async () => new Response(JSON.stringify(goodBody)),
        resolveAuthentication: Effect.succeed({
          source: "OAuth",
          auth: { apiKey },
          ...(accountId === undefined ? {} : { accountId }),
        }),
        acquisitionCoordinator: immediateAcquisitionCoordinator,
      })();

    const first = yield* usageFor("token-1", "account-a");
    const refreshed = yield* usageFor("token-2", "account-a");
    const otherAccount = yield* usageFor("token-2", "account-b");

    assert.equal(first.credentialFingerprint, refreshed.credentialFingerprint);
    assert.notEqual(
      refreshed.credentialFingerprint,
      otherAccount.credentialFingerprint,
    );
    assert.equal(
      first.credentialFingerprint,
      claudeCredentialFingerprint({
        source: "OAuth",
        auth: { apiKey: "token-3" },
        accountId: "account-a",
      }),
    );
    assert.equal(
      (yield* usageFor("token-1")).credentialFingerprint,
      claudeCredentialFingerprint({
        source: "OAuth",
        auth: { apiKey: "token-1" },
      }),
    );
  }),
);

it.effect("reads model-scoped weekly limits and which limit binds", () =>
  Effect.gen(function* () {
    const usage = yield* acquire(
      async () =>
        new Response(
          JSON.stringify({
            five_hour: null,
            seven_day: goodBody.seven_day,
            limits: [
              {
                kind: "weekly_all",
                percent: 30,
                resets_at: "2026-09-18T12:34:56Z",
                is_active: false,
              },
              {
                kind: "weekly_scoped",
                percent: 58,
                resets_at: "2026-09-18T12:34:56Z",
                is_active: true,
                scope: { model: { id: null, display_name: "Fable\n" } },
              },
              { kind: "weekly_scoped", percent: 500, is_active: false },
              { kind: "future_kind", is_active: true },
              "unexpected",
            ],
          }),
        ),
    );

    assert.equal(usage.sessionUsedPercent, undefined);
    assert.equal(usage.weeklyActive, false);
    assert.deepEqual(usage.modelLimits, [
      {
        name: "Fable",
        usedPercent: 58,
        resetsAtMs: Date.parse("2026-09-18T12:34:56Z"),
        active: true,
      },
    ]);
  }),
);

it.effect("keeps weekly usage when the limits list is not an array", () =>
  Effect.gen(function* () {
    const usage = yield* acquire(
      async () =>
        new Response(JSON.stringify({ ...goodBody, limits: { bad: true } })),
    );
    assert.equal(usage.usedPercent, 63.4);
    assert.equal(usage.modelLimits, undefined);
  }),
);

it.effect("shares model limits through the coordinated cache", () =>
  Effect.gen(function* () {
    const resetsAtMs = Date.parse("2026-09-18T12:34:56.789Z");
    const decoded: unknown[] = [];
    yield* createAcquireClaudeSubscriptionUsage({
      fetch: async () => new Response(JSON.stringify(goodBody)),
      resolveAuthentication: oauth(),
      acquisitionCoordinator: {
        coordinate: (request) => {
          const limit = {
            name: "Fable",
            usedPercent: 58,
            resetsAtMs,
            active: true,
          };
          decoded.push(
            request.decode({
              usedPercent: 27,
              resetsAtMs,
              weeklyActive: false,
              modelLimits: [limit],
            }),
            request.decode({
              usedPercent: 27,
              resetsAtMs,
              modelLimits: [{ ...limit, name: "bad\u0007" }],
            }),
          );
          return Effect.die("stop");
        },
      },
    })().pipe(Effect.exit);

    assert.deepEqual(decoded, [
      {
        usedPercent: 27,
        resetsAtMs,
        weeklyActive: false,
        modelLimits: [
          { name: "Fable", usedPercent: 58, resetsAtMs, active: true },
        ],
      },
      undefined,
    ]);
  }),
);
