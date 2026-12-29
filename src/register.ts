import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Clock, Effect } from "effect";
import {
  isClaudeCodeLoginExpired,
  resolveClaudeSubscriptionAuthentication,
  usesClaudeCodeCredentials,
} from "./claude-code-auth.ts";
import type { ClaudeCodeTokenRenewalResult } from "./claude-code-token-renewal.ts";
import type { ClaudeCredentialIdentityResolution } from "./claude-provider-monitor.ts";
import {
  type AcquireClaudeSubscriptionUsage,
  claudeCredentialFingerprint,
} from "./claude-subscription-usage-acquisition.ts";
import type { CodexCredentialResolution } from "./codex-provider-monitor.ts";
import type {
  AcquireDedicatedWeeklyQuotaUsage,
  CodexCredential,
} from "./dedicated-weekly-quota-acquisition.ts";
import type { AcquireGeminiSubscriptionUsage } from "./gemini-subscription-usage.ts";
import { presentSubscriptionUsageLines } from "./presentation.ts";
import { makeWeeklySubscriptionUsageSession } from "./weekly-subscription-usage-session.ts";

const STATUS_KEY = "pi-subscription-usage";
const TOKEN_RENEWAL_CHECK_INTERVAL_MS = 5 * 60_000;

export interface WeeklySubscriptionUsageDependencies {
  readonly acquireDedicatedWeeklyQuotaUsage: AcquireDedicatedWeeklyQuotaUsage;
  readonly acquireClaudeSubscriptionUsage: (
    ctx: ExtensionContext,
  ) => AcquireClaudeSubscriptionUsage;
  readonly acquireGeminiSubscriptionUsage?: AcquireGeminiSubscriptionUsage;
  readonly now?: Effect.Effect<number>;
  readonly random?: Effect.Effect<number>;
  /** Checked at session start and every five minutes while it runs. */
  readonly renewClaudeCodeToken?: (
    ctx: ExtensionContext,
  ) => Effect.Effect<ClaudeCodeTokenRenewalResult>;
  readonly tokenRenewalCheckIntervalMs?: number;
}

function accountIdFromAccessToken(accessToken: string): string | undefined {
  const payload = accessToken.split(".")[1];
  if (payload === undefined) return undefined;
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    );
    const openAiAuth =
      typeof claims === "object" && claims !== null
        ? Reflect.get(claims, "https://api.openai.com/auth")
        : undefined;
    const accountId =
      typeof openAiAuth === "object" && openAiAuth !== null
        ? Reflect.get(openAiAuth, "chatgpt_account_id")
        : undefined;
    return typeof accountId === "string" && accountId.trim() !== ""
      ? accountId
      : undefined;
  } catch {
    return undefined;
  }
}

function credentialFromContext(
  auth: Awaited<
    ReturnType<ExtensionContext["modelRegistry"]["getProviderAuth"]>
  >,
): CodexCredential | undefined {
  const accessToken = auth?.auth.apiKey;
  const headers = auth?.auth.headers;
  const accountIdEntry = headers
    ? Object.entries(headers).find(
        ([name]) => name.toLowerCase() === "chatgpt-account-id",
      )
    : undefined;
  if (typeof accessToken !== "string" || accessToken.trim() === "")
    return undefined;
  const headerAccountId = accountIdEntry?.[1];
  const accountId =
    typeof headerAccountId === "string" && headerAccountId.trim() !== ""
      ? headerAccountId
      : accountIdFromAccessToken(accessToken);
  return accountId === undefined ? undefined : { accessToken, accountId };
}

function claudeCredentialIdentityResolution(
  ctx: ExtensionContext,
): Effect.Effect<ClaudeCredentialIdentityResolution> {
  return Effect.tryPromise(
    async (): Promise<ClaudeCredentialIdentityResolution> => {
      const fingerprint = claudeCredentialFingerprint(
        await resolveClaudeSubscriptionAuthentication(ctx),
      );
      if (fingerprint !== undefined) return { kind: "available", fingerprint };
      return (await usesClaudeCodeCredentials(ctx)) &&
        (await isClaudeCodeLoginExpired())
        ? { kind: "missing", loginExpired: true }
        : { kind: "missing" };
    },
  ).pipe(Effect.catchAll(() => Effect.succeed({ kind: "missing" as const })));
}

/** pi's current Google AI Ultra `Authorization` header, refreshed by pi. */
function geminiAuthorization(ctx: ExtensionContext) {
  return Effect.tryPromise(() =>
    ctx.modelRegistry.getProviderAuth("google-ai-ultra"),
  ).pipe(
    Effect.map((auth) => {
      const headers = auth?.auth.headers;
      const entry = headers
        ? Object.entries(headers).find(
            ([name]) => name.toLowerCase() === "authorization",
          )
        : undefined;
      return typeof entry?.[1] === "string" && entry[1].trim() !== ""
        ? entry[1]
        : undefined;
    }),
    Effect.catchAll(() => Effect.succeed(undefined)),
  );
}

function credentialResolution(ctx: ExtensionContext) {
  return Effect.tryPromise(() =>
    ctx.modelRegistry.getProviderAuth("openai-codex"),
  ).pipe(
    Effect.map((auth): CodexCredentialResolution => {
      if (auth === undefined) return { kind: "missing" };
      const credential = credentialFromContext(auth);
      return credential === undefined
        ? { kind: "invalid" }
        : { kind: "available", credential };
    }),
    Effect.catchAll(() => Effect.succeed({ kind: "invalid" } as const)),
  );
}

export function registerWeeklySubscriptionUsage(
  pi: ExtensionAPI,
  dependencies: WeeklySubscriptionUsageDependencies,
): void {
  const session = Effect.runSync(makeWeeklySubscriptionUsageSession());
  const now = dependencies.now ?? Clock.currentTimeMillis;
  const run = (effect: Effect.Effect<void>) => Effect.runPromise(effect);
  let stopTokenRenewal: (() => void) | undefined;

  const startTokenRenewal = (ctx: ExtensionContext) => {
    stopTokenRenewal?.();
    const renew = dependencies.renewClaudeCodeToken?.(ctx);
    if (renew === undefined) return;
    let checking = false;
    const check = () => {
      if (checking) return;
      checking = true;
      void run(
        renew.pipe(
          Effect.flatMap((result) =>
            result === "renewed"
              ? session.refreshAfterActivity("Claude")
              : Effect.void,
          ),
          Effect.catchAllCause(() => Effect.void),
          Effect.ensuring(Effect.sync(() => (checking = false))),
        ),
      );
    };
    const timer = setInterval(
      check,
      dependencies.tokenRenewalCheckIntervalMs ??
        TOKEN_RENEWAL_CHECK_INTERVAL_MS,
    );
    timer.unref?.();
    stopTokenRenewal = () => {
      clearInterval(timer);
      stopTokenRenewal = undefined;
    };
    check();
  };

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") {
      stopTokenRenewal?.();
      await run(session.shutdown);
      return;
    }
    let lastRendered: string | undefined;
    const acquireGemini = dependencies.acquireGeminiSubscriptionUsage;
    await run(
      session.start({
        now,
        present: (statuses, currentTime) =>
          Effect.sync(() => {
            const lines = presentSubscriptionUsageLines(statuses, currentTime);
            const rendered = [lines.claude, lines.codex, lines.gemini]
              .filter((segments) => segments.length > 0)
              .map((segments) =>
                segments
                  .map(({ text, color }) => ctx.ui.theme.fg(color, text))
                  .join(""),
              )
              .join("\n");
            if (rendered === lastRendered) return;
            lastRendered = rendered;
            ctx.ui.setStatus(STATUS_KEY, rendered);
          }),
        codex: {
          resolveCredential: credentialResolution(ctx),
          acquireDedicatedWeeklyQuotaUsage:
            dependencies.acquireDedicatedWeeklyQuotaUsage,
          ...(dependencies.random === undefined
            ? {}
            : { random: dependencies.random }),
        },
        makeClaudeDependencies: () => ({
          resolveCredentialIdentity: claudeCredentialIdentityResolution(ctx),
          acquireClaudeSubscriptionUsage:
            dependencies.acquireClaudeSubscriptionUsage(ctx),
          ...(dependencies.random === undefined
            ? {}
            : { random: dependencies.random }),
        }),
        ...(acquireGemini === undefined
          ? {}
          : {
              makeGeminiDependencies: () => ({
                resolveAuthorization: geminiAuthorization(ctx),
                acquireGeminiSubscriptionUsage: acquireGemini,
                ...(dependencies.random === undefined
                  ? {}
                  : { random: dependencies.random }),
              }),
            }),
      }),
    );
    startTokenRenewal(ctx);
  });

  pi.on("after_provider_response", async (event, ctx) => {
    if (ctx.mode !== "tui" || ctx.model?.provider !== "openai-codex") return;
    await run(session.observeCodexResponse(event.headers));
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (ctx.model?.provider === "openai-codex") {
      await run(session.refreshAfterActivity("Codex"));
    } else if (
      ctx.model?.provider === "anthropic" ||
      ctx.model?.provider === "pi-claude-code-provider"
    ) {
      await run(session.refreshAfterActivity("Claude"));
    } else if (ctx.model?.provider === "google-ai-ultra") {
      await run(session.refreshAfterActivity("Gemini"));
    }
  });

  pi.on("model_select", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    await run(session.refreshForAccountChange);
  });

  pi.on("session_shutdown", async () => {
    stopTokenRenewal?.();
    await run(session.shutdown);
  });
}
