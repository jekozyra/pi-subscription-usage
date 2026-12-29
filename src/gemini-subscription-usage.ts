import { Context, Data, Effect, Layer, type Scope } from "effect";

import {
  readBoundedResponseBody,
  withFinalizedResponseBody,
} from "./bounded-response-body.ts";
import type { WeeklySubscriptionUsageStatus } from "./presentation.ts";
import type { ProviderAcquisitionCoordinator } from "./provider-acquisition-coordinator.ts";
import {
  makeProviderMonitor,
  type ProviderAcquisitionHealth,
  type ProviderMonitor,
  type ProviderMonitorAdapter,
  type ProviderWeeklySubscriptionUsageFacts,
  providerCredentialIdentity,
} from "./provider-monitor.ts";
import { createWeeklySubscriptionUsageLifecycle } from "./weekly-subscription-usage-lifecycle.ts";

// The usage readout Google's eligible-app guide describes; OpenClaw reads it too.
const GEMINI_USAGE_URL =
  "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";
const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
const RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
const ACTIVITY_REFRESH_INTERVAL_MS = 3 * 60_000;
const POLL_INTERVAL_MS = 15 * 60_000;
// shortcut: pi exposes no Google account id, so one signed-in Google AI Ultra
// login per machine is assumed; key by account if pi starts exposing one.
const GEMINI_IDENTITY = "google-ai-ultra";

export interface AcquiredGeminiSubscriptionUsage {
  readonly usedPercent: number;
  readonly resetsAtMs: number;
  readonly observedAtMs?: number;
}

export class GeminiAuthenticationRejected extends Data.TaggedError(
  "GeminiAuthenticationRejected",
) {}
export class TemporaryGeminiSubscriptionUsageFailure extends Data.TaggedError(
  "TemporaryGeminiSubscriptionUsageFailure",
)<{
  readonly retryAtMs: number | undefined;
  readonly staleUsage?: AcquiredGeminiSubscriptionUsage & {
    readonly observedAtMs: number;
  };
}> {}
export class PermanentGeminiSubscriptionUsageFailure extends Data.TaggedError(
  "PermanentGeminiSubscriptionUsageFailure",
) {}

export type GeminiSubscriptionUsageAcquisitionError =
  | GeminiAuthenticationRejected
  | TemporaryGeminiSubscriptionUsageFailure
  | PermanentGeminiSubscriptionUsageFailure;

/** Takes pi's current `Authorization` header value for Google AI Ultra. */
export type AcquireGeminiSubscriptionUsage = (
  authorization: string,
) => Effect.Effect<
  AcquiredGeminiSubscriptionUsage,
  GeminiSubscriptionUsageAcquisitionError
>;

interface SharedGeminiUsage {
  readonly usedPercent: number;
  readonly resetsAtMs: number;
}

function isPercent(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
  );
}

/** Reads `{ remainingPercentage, resetTime }`; anything else is malformed. */
export function decodeGeminiUsage(
  body: unknown,
  nowMs: number,
): SharedGeminiUsage | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  // Google omits zero-valued fields, so a missing percentage means none left.
  const remaining = Reflect.get(body, "remainingPercentage") ?? 0;
  const resetTime = Reflect.get(body, "resetTime");
  const resetsAtMs =
    typeof resetTime === "string" ? Date.parse(resetTime) : Number.NaN;
  return isPercent(remaining) &&
    Number.isSafeInteger(resetsAtMs) &&
    resetsAtMs > nowMs
    ? { usedPercent: 100 - remaining, resetsAtMs }
    : undefined;
}

function decodeShared(value: unknown): SharedGeminiUsage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const usedPercent = Reflect.get(value, "usedPercent");
  const resetsAtMs = Reflect.get(value, "resetsAtMs");
  return isPercent(usedPercent) &&
    Number.isSafeInteger(resetsAtMs) &&
    resetsAtMs > 0
    ? { usedPercent, resetsAtMs }
    : undefined;
}

function retryAfterMs(response: Response, nowMs: number): number | undefined {
  const value = response.headers.get("retry-after");
  return value !== null && /^\d+$/.test(value)
    ? nowMs + Number(value) * 1_000
    : undefined;
}

export function createAcquireGeminiSubscriptionUsage(dependencies: {
  readonly fetch: typeof fetch;
  readonly acquisitionCoordinator: ProviderAcquisitionCoordinator;
  readonly now?: () => number;
}): AcquireGeminiSubscriptionUsage {
  const now = dependencies.now ?? Date.now;

  const exchange = (authorization: string) =>
    Effect.tryPromise({
      try: (signal) =>
        dependencies.fetch(GEMINI_USAGE_URL, {
          method: "GET",
          headers: { Accept: "application/json", Authorization: authorization },
          redirect: "manual",
          signal,
        }),
      catch: () => ({
        kind: "temporary" as const,
        diagnostic: "request failed",
      }),
    }).pipe(
      Effect.flatMap((response) =>
        withFinalizedResponseBody(response, (response) =>
          Effect.gen(function* () {
            const status = `HTTP ${response.status}`;
            if (response.status === 401 || response.status === 403) {
              return {
                kind: "credential-rejected" as const,
                diagnostic: status,
              };
            }
            if (response.status === 429 || response.status >= 500) {
              const retryAtMs =
                response.status === 429
                  ? Math.max(
                      now() + RATE_LIMIT_COOLDOWN_MS,
                      retryAfterMs(response, now()) ?? 0,
                    )
                  : retryAfterMs(response, now());
              return {
                kind: "temporary" as const,
                ...(retryAtMs === undefined ? {} : { retryAtMs }),
                diagnostic: status,
              };
            }
            if (!response.ok) {
              return { kind: "terminal" as const, diagnostic: status };
            }
            const text = yield* readBoundedResponseBody(
              response,
              MAX_RESPONSE_BYTES,
              () => "too large" as const,
              () => "read failed" as const,
            ).pipe(Effect.either);
            if (text._tag === "Left") {
              return text.left === "read failed"
                ? {
                    kind: "temporary" as const,
                    diagnostic: "response body read failed",
                  }
                : {
                    kind: "malformed" as const,
                    diagnostic: "response body too large",
                  };
            }
            let body: unknown;
            try {
              body = JSON.parse(text.right);
            } catch {
              return {
                kind: "malformed" as const,
                diagnostic: "response body is not JSON",
              };
            }
            const usage = decodeGeminiUsage(body, now());
            return usage === undefined
              ? {
                  kind: "malformed" as const,
                  diagnostic:
                    "expected remainingPercentage and a future resetTime",
                }
              : { kind: "success" as const, value: usage };
          }),
        ),
      ),
      Effect.catchAll((failure) => Effect.succeed(failure)),
      Effect.timeoutTo({
        duration: REQUEST_TIMEOUT_MS,
        onSuccess: (attempt) => attempt,
        onTimeout: () => ({
          kind: "temporary" as const,
          diagnostic: "request timed out",
        }),
      }),
    );

  return (authorization) =>
    dependencies.acquisitionCoordinator
      .coordinate<SharedGeminiUsage>({
        provider: "gemini-subscription-usage",
        credential: authorization,
        account: GEMINI_IDENTITY,
        decode: decodeShared,
        reusableUntilMs: (usage, observedAtMs) =>
          Math.min(observedAtMs + 3 * 60_000, usage.resetsAtMs),
        acquire: exchange(authorization),
      })
      .pipe(
        Effect.mapError(
          () =>
            new TemporaryGeminiSubscriptionUsageFailure({
              retryAtMs: undefined,
            }),
        ),
        Effect.flatMap(
          (
            outcome,
          ): Effect.Effect<
            AcquiredGeminiSubscriptionUsage,
            GeminiSubscriptionUsageAcquisitionError
          > => {
            if (outcome.kind === "success") {
              return Effect.succeed({
                ...outcome.value,
                observedAtMs: outcome.observedAtMs,
              });
            }
            switch (outcome.reason) {
              case "credential-rejected":
                return Effect.fail(new GeminiAuthenticationRejected());
              case "terminal":
                return Effect.fail(
                  new PermanentGeminiSubscriptionUsageFailure(),
                );
              default:
                return Effect.fail(
                  new TemporaryGeminiSubscriptionUsageFailure({
                    retryAtMs: outcome.retryAtMs,
                    ...(outcome.stale === undefined
                      ? {}
                      : {
                          staleUsage: {
                            ...outcome.stale.value,
                            observedAtMs: outcome.stale.observedAtMs,
                          },
                        }),
                  }),
                );
            }
          },
        ),
      );
}

export class GeminiProviderMonitorService extends Context.Tag(
  "GeminiProviderMonitor",
)<GeminiProviderMonitorService, ProviderMonitor>() {}

export interface GeminiProviderMonitorDependencies {
  /** pi's current `Authorization` header, or undefined when signed out. */
  readonly resolveAuthorization: Effect.Effect<string | undefined>;
  readonly acquireGeminiSubscriptionUsage: AcquireGeminiSubscriptionUsage;
  readonly publish: (
    status: WeeklySubscriptionUsageStatus,
  ) => Effect.Effect<void>;
  readonly random?: Effect.Effect<number>;
}

function makeGeminiProviderMonitorAdapter(
  dependencies: GeminiProviderMonitorDependencies,
): ProviderMonitorAdapter<
  string,
  AcquiredGeminiSubscriptionUsage,
  GeminiSubscriptionUsageAcquisitionError
> {
  let lastObservedAtMs: number | undefined;
  let signedIn = false;
  const usageLifecycle =
    createWeeklySubscriptionUsageLifecycle<AcquiredGeminiSubscriptionUsage>({});

  const usageStatus = (): WeeklySubscriptionUsageStatus => {
    const observation = usageLifecycle.current().observation;
    if (observation.kind === "none") {
      return signedIn
        ? { kind: "unavailable" }
        : { kind: "unavailable", reason: "signed-out" };
    }
    return {
      kind: "available",
      usedPercent: observation.usage.usedPercent,
      stale: observation.freshness === "stale",
      weeklyWindowResetsAtMs: observation.usage.resetsAtMs,
    };
  };

  const facts = (
    publish: boolean,
    observationEvidence?: ProviderWeeklySubscriptionUsageFacts["observationEvidence"],
    acquisitionHealth?: ProviderAcquisitionHealth,
  ): ProviderWeeklySubscriptionUsageFacts => ({
    presentation: publish
      ? { kind: "replace", status: usageStatus() }
      : { kind: "preserve" },
    staleUsageExpiresAtMs: usageLifecycle.current().staleExpirationAtMs,
    ...(observationEvidence === undefined ? {} : { observationEvidence }),
    ...(acquisitionHealth === undefined ? {} : { acquisitionHealth }),
  });

  const clearUsage = (publish: boolean) => {
    lastObservedAtMs = undefined;
    usageLifecycle.advance({ kind: "invalidated" });
    return facts(publish);
  };

  return {
    credentialVerification: "before",
    resolveCredential: dependencies.resolveAuthorization.pipe(
      Effect.map((authorization) => {
        signedIn = authorization !== undefined;
        return authorization === undefined
          ? { kind: "unavailable" as const, acceptPassiveObservation: false }
          : {
              kind: "available" as const,
              identity: providerCredentialIdentity(GEMINI_IDENTITY),
              credential: authorization,
              acceptPassiveObservation: false,
            };
      }),
    ),
    acquire: (authorization) =>
      dependencies.acquireGeminiSubscriptionUsage(authorization),
    advance: (event) =>
      Effect.sync(() => {
        switch (event.kind) {
          case "credential-observed":
            if (event.continuity === "unchanged") return facts(false);
            return clearUsage(true);
          case "acquisition-completed": {
            if (event.exit.kind === "acquired") {
              const observedAtMs = event.exit.value.observedAtMs ?? event.nowMs;
              lastObservedAtMs = observedAtMs;
              usageLifecycle.advance({
                kind: "observed",
                usage: event.exit.value,
                observedAtMs,
              });
              return facts(true, "adequate", { kind: "healthy" });
            }
            const error = event.exit.error;
            switch (error._tag) {
              case "TemporaryGeminiSubscriptionUsageFailure": {
                if (
                  error.staleUsage !== undefined &&
                  error.staleUsage.resetsAtMs > event.nowMs
                ) {
                  lastObservedAtMs = error.staleUsage.observedAtMs;
                  usageLifecycle.advance({
                    kind: "observed",
                    usage: error.staleUsage,
                    observedAtMs: error.staleUsage.observedAtMs,
                  });
                }
                const reaction = usageLifecycle.advance({
                  kind: "temporarily-unavailable",
                  nowMs: event.nowMs,
                });
                if (reaction.observation.kind === "none")
                  lastObservedAtMs = undefined;
                return facts(true, undefined, {
                  kind: "temporarily-unavailable",
                  providerNotBeforeMs: error.retryAtMs,
                });
              }
              case "GeminiAuthenticationRejected":
                return {
                  ...clearUsage(true),
                  acquisitionHealth: { kind: "healthy" },
                };
              case "PermanentGeminiSubscriptionUsageFailure":
                return {
                  ...clearUsage(true),
                  acquisitionHealth: { kind: "terminal" },
                };
            }
            throw new TypeError("unknown Gemini acquisition failure");
          }
          case "activity-observed":
            return facts(
              false,
              lastObservedAtMs === undefined ||
                event.nowMs - lastObservedAtMs >= ACTIVITY_REFRESH_INTERVAL_MS
                ? "inadequate"
                : "adequate",
            );
          case "passive-observation":
          case "acquisition-deferred":
            return facts(false);
          case "stale-expiration-reached": {
            const reaction = usageLifecycle.advance({
              kind: "stale-expiration-reached",
              deadlineMs: event.deadlineMs,
              nowMs: event.nowMs,
            });
            if (reaction.publication === "preserve") return facts(false);
            lastObservedAtMs = undefined;
            return facts(true);
          }
          case "session-ended":
            lastObservedAtMs = undefined;
            usageLifecycle.advance({ kind: "session-ended" });
            return facts(false);
        }
      }),
    finalize: Effect.void,
  };
}

/** Builds one session-scoped monitor for the Google AI Ultra plan allowance. */
export function makeGeminiProviderMonitor(
  dependencies: GeminiProviderMonitorDependencies,
): Effect.Effect<ProviderMonitor, never, Scope.Scope> {
  return makeProviderMonitor(makeGeminiProviderMonitorAdapter(dependencies), {
    ...dependencies,
    pollIntervalMs: POLL_INTERVAL_MS,
  });
}

export const geminiProviderMonitorLayer = (
  dependencies: GeminiProviderMonitorDependencies,
) =>
  Layer.scoped(
    GeminiProviderMonitorService,
    makeGeminiProviderMonitor(dependencies),
  );
