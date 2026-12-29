import "../test-utils/prepare-compiled-subprocesses.js";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import * as sessionEventHandoff from "../auto-reply/reply/session-event-handoff.js";
import { openEventToolHost } from "../auto-reply/reply/session-event.test-support.js";
import { getRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readVisibleSessionTranscriptMessageEntries } from "../plugin-sdk/session-transcript-runtime.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { projectChatDisplayMessages } from "./chat-display-projection.core.js";
import { createGatewayCronFailureRepair } from "./server-cron-notifications.js";
import { createGatewayCronTargetResolver } from "./server-cron-targets.js";
import {
  createCronFixture,
  installRequesterCronAuthorityTestHooks,
  SESSION,
  SESSION_ID,
} from "./server-methods/requester-cron-authority.test-support.js";

// mock-isolation: Synthetic model only; dispatch, admission, tool gates and cron handlers are real.
vi.mock("../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../auto-reply/dispatch.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);
installRequesterCronAuthorityTestHooks();

const outcomes = {
  owner: { update: "ok", description: "fixed by repair" },
  "non-owner": { update: "gated", description: "original" },
  "revoked-before-start": { update: "gated", description: "original" },
  "revoked-after-admission": { update: "ok", description: "fixed by repair" },
} as const;

it.for(
  (["failure-repair", "auto-disabled"] as const).flatMap((source) =>
    (Object.keys(outcomes) as Array<keyof typeof outcomes>).map((requester) => ({
      source,
      requester,
    })),
  ),
)(
  "persists the $source job update only for a current owner requester: $requester",
  async ({ source, requester }) => {
    const config = {
      agents: { entries: { main: { model: "openai/gpt-4.1" } } },
      plugins: { enabled: false },
      channels: { telegram: {} },
      commands: { ownerAllowFrom: ["456"] },
    } as OpenClawConfig;
    const revoke = () =>
      setRuntimeConfigSnapshot({ ...config, commands: { ownerAllowFrom: ["789"] } });
    setRuntimeConfigSnapshot(config);
    const { context, read } = createCronFixture(undefined, config);
    context.getRuntimeConfig = () => getRuntimeConfigSnapshot()!;
    const job = await context.cron.add(
      {
        name: "Health check",
        description: "original",
        enabled: true,
        schedule: { kind: "every", everyMs: 3_600_000 },
        sessionTarget: "isolated",
        wakeMode: "next-heartbeat",
        payload: { kind: "agentTurn", message: "Check the dashboard.", toolsAllow: ["read"] },
        delivery: { mode: "none" },
        owner: { agentId: "main", sessionKey: SESSION, accountId: "default" },
      },
      {
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: SESSION,
          ownerAccountId: "default",
        },
        toolsAllowProvenance: {
          version: 1,
          source: "final-executable-surface",
          callerOrigin: { kind: "unknown" },
          channelRequester: {
            version: 1,
            channel: "telegram",
            accountId: "default",
            senderId: requester === "non-owner" ? "789" : "456",
          },
        },
      },
    );

    expect(context.cron.getJob(job.id)?.toolsAllowProvenance?.channelRequester).toBeDefined();
    let update = "not run";
    runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
      const admission = params.preparedRunAdmission!;
      const admit = admission.admit.bind(admission);
      const admitted = Object.assign(Object.create(Object.getPrototypeOf(admission)), admission, {
        admit: async (...args: Parameters<typeof admit>) => {
          const run = await admit(...args);
          bindGatewayContextResolver(run, () => context);
          return run;
        },
      });
      const { tools, close } = await openEventToolHost(
        { ...params, preparedRunAdmission: admitted },
        "repair admission",
        { includeOpenClawTools: true },
      );
      if (requester === "revoked-after-admission") {
        revoke();
      }
      update = await tools
        .find((tool) => tool.name === "automations")!
        .execute("repair-update", {
          action: "update",
          jobId: job.id,
          job: { description: "fixed by repair" },
        })
        .then(
          (result) => ((result.details as { gated?: boolean } | undefined)?.gated ? "gated" : "ok"),
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        )
        .finally(close);
      return { payloads: [{ text: "Repaired." }], meta: { durationMs: 1 } };
    });

    if (requester === "revoked-before-start") {
      revoke();
    }
    const message = "Automation request from the scheduler, not a user message.";
    if (source === "auto-disabled") {
      const handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
      try {
        await createGatewayCronTargetResolver(
          process.env,
          { warn: vi.fn() },
          () => context,
        ).enqueueSessionEvent(message, { agentId: "main", sessionKey: SESSION, jobId: job.id });
        const receipt = expectDefined(handoff.mock.results[0]?.value, "auto-disable receipt");
        expect(await receipt.settled).toMatchObject({ executionStarted: true });
        const shown = projectChatDisplayMessages(
          (
            await readVisibleSessionTranscriptMessageEntries({
              agentId: "main",
              sessionKey: SESSION,
              sessionId: SESSION_ID,
            })
          ).map((entry) => entry.message),
        ).filter((entry) => JSON.stringify(entry).includes(message));
        expect(shown.map((entry) => entry.role)).toEqual(["assistant"]);
      } finally {
        handoff.mockRestore();
      }
    } else {
      const repaired = createGatewayCronFailureRepair(config, () => context).runCronFailureRepair({
        jobId: job.id,
        repairId: `repair-${requester}`,
        timeoutMs: 60_000,
        agentId: "main",
        sessionKey: SESSION,
        message,
      });
      await repaired;
    }

    const stored = (await read()).find((candidate) => candidate.id === job.id);
    expect({ update, description: stored?.description }).toEqual(outcomes[requester]);
  },
);

const ownedScopes = { "full rights": undefined, "limited rights": ["operator.write"] } as const;

it.for([
  ["full rights", "admin"],
  ["full rights", "member"],
  ["limited rights", "admin"],
  ["limited rights", undefined],
  ["full rights", undefined],
  ["limited rights", "reader"],
] as const)(
  "repairs a person's job with its owner's %s and role %s",
  async ([scenario, role]) => {
    const email = "repair-operator@example.test";
    const definition = (scopes: string[]) => ({ agents: "*", scopes, sessions: { others: "none" } });
    const config = {
      agents: { entries: { main: { model: "openai/gpt-4.1" } } },
      plugins: { enabled: false },
      ...(role
        ? {
            gateway: {
              auth: {
                mode: "trusted-proxy",
                trustedProxy: { userHeader: "x-forwarded-user", allowUsers: [email] },
              },
              roles: {
                default: role,
                definitions: {
                  admin: definition(["operator.admin"]),
                  member: definition(["operator.write"]),
                  reader: definition(["operator.read"]),
                },
              },
            },
          }
        : {}),
    } as OpenClawConfig;
    setRuntimeConfigSnapshot(config);
    const { context, read } = createCronFixture(undefined, config);
    const profileId = ensureProfileForEmail(email).id;
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    context.getRuntimeConfig = () => getRuntimeConfigSnapshot()!;
    const job = await context.cron.add(
      {
        name: "Health check",
        description: "original",
        enabled: true,
        schedule: { kind: "every", everyMs: 3_600_000 },
        sessionTarget: "isolated",
        wakeMode: "next-heartbeat",
        payload: { kind: "agentTurn", message: "Check the dashboard.", toolsAllow: ["read"] },
        delivery: { mode: "none" },
        owner: { agentId: "main", sessionKey: SESSION, accountId: "default" },
      },
      {
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: SESSION,
          ownerAccountId: "default",
        },
        sourceConversation: { sessionKey: SESSION, sessionId: SESSION_ID },
        saver: {
          profileId,
          ...(ownedScopes[scenario] ? { scopeLimit: [...ownedScopes[scenario]] } : {}),
        },
      },
    );

    let update = "not run";
    runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
      const admission = params.preparedRunAdmission!;
      const admit = admission.admit.bind(admission);
      const admitted = Object.assign(Object.create(Object.getPrototypeOf(admission)), admission, {
        admit: async (...args: Parameters<typeof admit>) => {
          const run = await admit(...args);
          bindGatewayContextResolver(run, () => context);
          return run;
        },
      });
      const { tools, close } = await openEventToolHost(
        { ...params, preparedRunAdmission: admitted },
        "operator repair admission",
        { includeOpenClawTools: true },
      );
      update = await tools
        .find((tool) => tool.name === "automations")!
        .execute("operator-repair-update", {
          action: "update",
          jobId: job.id,
          job: {
            description: "fixed by repair",
            payload: { kind: "agentTurn", message: "Check the new dashboard." },
          },
        })
        .then(
          (result) => ((result.details as { gated?: boolean } | undefined)?.gated ? "gated" : "ok"),
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        )
        .finally(close);
      return { payloads: [{ text: "Repaired." }], meta: { durationMs: 1 } };
    });

    const repaired = createGatewayCronFailureRepair(config, () => context).runCronFailureRepair({
      jobId: job.id,
      repairId: `operator-repair-${scenario}`,
      timeoutMs: 60_000,
      agentId: "main",
      sessionKey: SESSION,
      message: "Automation repair request from the scheduler, not a user message.",
    });
    const before = await read();
    if (role === "reader") {
      await expect(repaired).rejects.toThrow("Your role on this Gateway does not allow it");
      expect({ update, jobs: await read() }).toEqual({ update: "not run", jobs: before });
      return;
    }
    await repaired;

    const stored = (await read()).find((candidate) => candidate.id === job.id);
    expect({ update, stored }).toMatchObject({
      update: "ok",
      stored: {
        description: "fixed by repair",
        ownerProfileId: profileId,
        payload: { message: "Check the new dashboard." },
      },
    });
    expect(stored?.scopeLimit).toEqual(
      ownedScopes[scenario] ?? (role === "member" ? ["operator.write"] : undefined),
    );
  },
);
