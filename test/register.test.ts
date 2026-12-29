import assert from "node:assert/strict";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import { test } from "vitest";
import type { ClaudeCodeTokenRenewalResult } from "../src/claude-code-token-renewal.ts";
import {
  type AcquiredClaudeSubscriptionUsage,
  ClaudeAuthenticationUnavailable,
  claudeCredentialFingerprint,
  PermanentClaudeSubscriptionUsageFailure,
} from "../src/claude-subscription-usage-acquisition.ts";
import type {
  AcquiredWeeklyQuotaUsage,
  CodexCredential,
  DedicatedWeeklyQuotaAcquisitionError,
} from "../src/dedicated-weekly-quota-acquisition.ts";
import { registerWeeklySubscriptionUsage } from "../src/register.ts";

function accessTokenFor(accountId: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    }),
  ).toString("base64url");
  return `header.${payload}.signature`;
}

function anthropicCredentialFingerprint(accountId = "account-1"): string {
  const fingerprint = claudeCredentialFingerprint({
    source: "OAuth",
    auth: { apiKey: accessTokenFor(accountId) },
  });
  assert.ok(fingerprint);
  return fingerprint;
}

type ExtensionHandler = (
  event: { readonly headers?: Readonly<Record<string, unknown>> },
  ctx: ExtensionContext,
) => void | Promise<void>;

function registerFixture(options: { readonly tokenRenewal?: boolean } = {}) {
  const handlers = new Map<string, ExtensionHandler[]>();
  const pi = {
    on(event: string, handler: ExtensionHandler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
  } as unknown as ExtensionAPI;
  const observedCredentials: CodexCredential[] = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  let mode: ExtensionContext["mode"] = "tui";
  let provider = "openai-codex";
  let authEnabled = true;
  let accountId = "account-1";
  let authWait: Promise<void> | undefined;
  let showThemeColors = false;
  let now: Effect.Effect<number> = Effect.succeed(1_000_000);
  let acquisition: Effect.Effect<
    AcquiredWeeklyQuotaUsage,
    DedicatedWeeklyQuotaAcquisitionError
  > = Effect.succeed({
    usedPercent: 63.4,
    resetsAtMs: 2_000_000,
    windowPosition: "secondary",
    availableLimitResetCredits: 2,
  });
  let claudeReads = 0;
  let renewalChecks = 0;
  let renewalResult: ClaudeCodeTokenRenewalResult = "not-due";
  let claudeAcquisition: Effect.Effect<
    AcquiredClaudeSubscriptionUsage,
    PermanentClaudeSubscriptionUsageFailure | ClaudeAuthenticationUnavailable
  > = Effect.succeed({
    usedPercent: 80,
    resetsAtMs: 2_000_000,
    sessionUsedPercent: 42,
    sessionResetsAtMs: 1_500_000,
    credentialFingerprint: anthropicCredentialFingerprint(),
  });

  registerWeeklySubscriptionUsage(pi, {
    now: Effect.suspend(() => now),
    random: Effect.succeed(0.5),
    acquireDedicatedWeeklyQuotaUsage: (credential) => {
      observedCredentials.push(credential);
      return acquisition;
    },
    acquireClaudeSubscriptionUsage: () => () => {
      claudeReads += 1;
      return claudeAcquisition;
    },
    ...(options.tokenRenewal === true
      ? {
          renewClaudeCodeToken: () =>
            Effect.sync(() => {
              renewalChecks += 1;
              return renewalResult;
            }),
          tokenRenewalCheckIntervalMs: 10,
        }
      : {}),
  });

  const ctx = {
    get mode() {
      return mode;
    },
    get model() {
      return { provider };
    },
    modelRegistry: {
      getProviderAuth: async (providerName: string) => {
        await authWait;
        return providerName !== "openai-codex" || authEnabled
          ? {
              auth: { apiKey: accessTokenFor(accountId) },
              source: "OAuth" as const,
            }
          : undefined;
      },
    },
    ui: {
      theme: {
        fg: (color: string, text: string) =>
          showThemeColors ? `[${color}:${text}]` : text,
      },
      setStatus: (key: string, text: string | undefined) =>
        statuses.push({ key, text }),
    },
  } as unknown as ExtensionContext;
  const emit = async (event: string, payload: unknown = {}) => {
    for (const handler of handlers.get(event) ?? [])
      await handler(
        payload as { readonly headers?: Readonly<Record<string, unknown>> },
        ctx,
      );
  };
  return {
    emit,
    observedCredentials,
    claudeReads: () => claudeReads,
    renewalChecks: () => renewalChecks,
    setRenewalResult: (value: ClaudeCodeTokenRenewalResult) => {
      renewalResult = value;
    },
    statuses,
    setMode: (value: ExtensionContext["mode"]) => {
      mode = value;
    },
    setProvider: (value: string) => {
      provider = value;
    },
    setAuthEnabled: (value: boolean) => {
      authEnabled = value;
    },
    setAccountId: (value: string) => {
      accountId = value;
    },
    setAuthWait: (value: Promise<void> | undefined) => {
      authWait = value;
    },
    setShowThemeColors: (value: boolean) => {
      showThemeColors = value;
    },
    setNow: (value: Effect.Effect<number>) => {
      now = value;
    },
    setAcquisition: (value: typeof acquisition) => {
      acquisition = value;
    },
    setClaudeAcquisition: (value: typeof claudeAcquisition) => {
      claudeAcquisition = value;
    },
  };
}

test("session start adapts Pi authentication and quota presentation", async () => {
  const f = registerFixture();
  await f.emit("session_start");
  assert.deepEqual(f.observedCredentials, [
    { accessToken: accessTokenFor("account-1"), accountId: "account-1" },
  ]);
  assert.deepEqual(f.statuses.at(-1), {
    key: "pi-subscription-usage",
    text: "Claude  week 80% · resets 16m       session 42% · resets 8m\nCodex   week 63% · resets 16m       limit resets available: 2",
  });
  await f.emit("session_shutdown");
});

test("missing Codex authentication remains unavailable without delaying Claude", async () => {
  const f = registerFixture();
  f.setAuthEnabled(false);
  await f.emit("session_start");
  assert.deepEqual(f.statuses.at(-1), {
    key: "pi-subscription-usage",
    text: "Claude  week 80% · resets 16m       session 42% · resets 8m\nCodex   unavailable",
  });
  assert.equal(f.observedCredentials.length, 0);
  await f.emit("session_shutdown");
});

test("direct Codex activity refreshes Codex without refreshing Claude", async () => {
  const f = registerFixture();
  f.setAuthEnabled(false);
  await f.emit("session_start");
  assert.deepEqual([f.observedCredentials.length, f.claudeReads()], [0, 1]);
  f.setAuthEnabled(true);
  await f.emit("agent_settled");
  assert.deepEqual([f.observedCredentials.length, f.claudeReads()], [1, 1]);
  await f.emit("session_shutdown");
});

test("provider names and independently colored details compose without a separator", async () => {
  const f = registerFixture();
  f.setShowThemeColors(true);
  await f.emit("session_start");
  assert.equal(
    f.statuses.at(-1)?.text,
    "[dim:Claude  ][dim:week ][success:80% · resets 16m][dim:       ][dim:session ][success:42% · resets 8m]\n[dim:Codex   ][dim:week ][success:63% · resets 16m][dim:       ][dim:limit resets available: ][accent:2]",
  );
  await f.emit("session_shutdown");
});

test("a failed provider remains independently presentable", async () => {
  const f = registerFixture();
  f.setClaudeAcquisition(
    Effect.fail(new PermanentClaudeSubscriptionUsageFailure()),
  );
  await f.emit("session_start");
  assert.equal(
    f.statuses.at(-1)?.text,
    "Claude  unavailable\nCodex   week 63% · resets 16m       limit resets available: 2",
  );
  await f.emit("session_shutdown");
});

test("a provider defect does not reorder or recolor the other provider", async () => {
  const f = registerFixture();
  f.setShowThemeColors(true);
  f.setClaudeAcquisition(Effect.die("Claude acquisition defect"));
  await f.emit("session_start");
  assert.equal(
    f.statuses.at(-1)?.text,
    "[dim:Claude  ][dim:unavailable]\n[dim:Codex   ][dim:week ][success:63% · resets 16m][dim:       ][dim:limit resets available: ][accent:2]",
  );
  await f.emit("session_shutdown");
});

test("non-TUI sessions remain inactive for every Pi lifecycle event", async () => {
  const f = registerFixture();
  f.setMode("rpc");
  await f.emit("session_start");
  await f.emit("model_select");
  await f.emit("agent_settled");
  await f.emit("after_provider_response", {
    headers: {
      "x-codex-primary-used-percent": "20",
      "x-codex-primary-window-minutes": "10080",
      "x-codex-primary-reset-at": "2000",
    },
  });
  await f.emit("session_shutdown");
  assert.equal(f.observedCredentials.length, 0);
  assert.equal(f.claudeReads(), 0);
  assert.equal(f.statuses.length, 0);
});

test("a non-TUI session start closes the previous TUI session", async () => {
  const f = registerFixture();
  await f.emit("session_start");
  assert.deepEqual([f.observedCredentials.length, f.claudeReads()], [1, 1]);

  f.setMode("rpc");
  await f.emit("session_start");
  f.setMode("tui");
  await f.emit("model_select");

  assert.deepEqual([f.observedCredentials.length, f.claudeReads()], [1, 1]);
  await f.emit("session_shutdown");
});

test("model selection refreshes both monitored providers", async () => {
  const f = registerFixture();
  await f.emit("session_start");
  assert.deepEqual([f.observedCredentials.length, f.claudeReads()], [1, 1]);

  await f.emit("model_select");

  assert.deepEqual([f.observedCredentials.length, f.claudeReads()], [2, 2]);
  await f.emit("session_shutdown");
});

test("activity refreshes only the direct provider that handled it", async () => {
  const f = registerFixture();
  f.setClaudeAcquisition(Effect.fail(new ClaudeAuthenticationUnavailable()));
  await f.emit("session_start");
  assert.equal(f.observedCredentials.length, 1);
  assert.equal(f.claudeReads(), 1);

  f.setClaudeAcquisition(
    Effect.succeed({
      usedPercent: 20,
      resetsAtMs: 2_000_000,
      credentialFingerprint: anthropicCredentialFingerprint(),
    }),
  );
  f.setProvider("anthropic");
  await f.emit("agent_settled");
  assert.equal(f.observedCredentials.length, 1);
  assert.equal(f.claudeReads(), 2);

  f.setProvider("openrouter");
  await f.emit("agent_settled");
  assert.equal(f.observedCredentials.length, 1);
  assert.equal(f.claudeReads(), 2);
  await f.emit("session_shutdown");
});

test("Claude Code provider activity refreshes Claude usage", async () => {
  const f = registerFixture();
  f.setClaudeAcquisition(Effect.fail(new ClaudeAuthenticationUnavailable()));
  await f.emit("session_start");
  assert.deepEqual([f.observedCredentials.length, f.claudeReads()], [1, 1]);

  f.setClaudeAcquisition(
    Effect.succeed({
      usedPercent: 20,
      resetsAtMs: 2_000_000,
      credentialFingerprint: anthropicCredentialFingerprint(),
    }),
  );
  f.setProvider("pi-claude-code-provider");
  await f.emit("agent_settled");

  assert.deepEqual([f.observedCredentials.length, f.claudeReads()], [1, 2]);
  await f.emit("session_shutdown");
});

const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

test("a renewed Claude Code token refreshes Claude usage", async () => {
  const f = registerFixture({ tokenRenewal: true });
  f.setClaudeAcquisition(Effect.fail(new ClaudeAuthenticationUnavailable()));
  await f.emit("session_start");
  await settle(0);
  assert.equal(f.renewalChecks(), 1);
  assert.equal(f.claudeReads(), 1);

  await settle(35);
  assert.ok(f.renewalChecks() > 1);
  assert.equal(f.claudeReads(), 1, "an unrenewed check does not refetch");

  f.setClaudeAcquisition(
    Effect.succeed({
      usedPercent: 20,
      resetsAtMs: 2_000_000,
      credentialFingerprint: anthropicCredentialFingerprint(),
    }),
  );
  f.setRenewalResult("renewed");
  await settle(35);
  assert.equal(f.claudeReads(), 2);

  await f.emit("session_shutdown");
  const checks = f.renewalChecks();
  await settle(35);
  assert.equal(f.renewalChecks(), checks, "shutdown stops renewal checks");
});

test("responses from another provider are ignored", async () => {
  const f = registerFixture();
  await f.emit("session_start");
  f.setProvider("anthropic");
  await f.emit("after_provider_response", {
    headers: { "x-codex-secondary-used-percent": "99" },
  });
  assert.equal(
    f.statuses.at(-1)?.text,
    "Claude  week 80% · resets 16m       session 42% · resets 8m\nCodex   week 63% · resets 16m       limit resets available: 2",
  );
  await f.emit("session_shutdown");
});
