import { X509Certificate } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { expectDefined } from "@openclaw/normalization-core";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import * as lifecycleRuntime from "../cli/gateway-cli/lifecycle.runtime.js";
import { prepareGatewayRestartIteration } from "../cli/gateway-cli/run-loop-startup.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { captureSessionParticipationSource } from "../config/sessions/session-participation-source.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createAccountCronScheduledToolPolicy } from "../cron/scheduled-tool-policy.js";
import { loadCronStore, saveCronStore } from "../cron/store.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { GATEWAY_SHUTDOWN_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { markGatewayRestartDraining } from "../process/gateway-work-admission.js";
import { runWithProcessCleanupBudget } from "../process/supervisor/cleanup-budget.js";
import { setDisplayName, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  closeProvider,
  listenProvider,
  writeToolCall,
} from "./gateway-provider-fixture.test-support.js";
import type { OperatorScope } from "./operator-scopes.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

type GatewayEvent = { event?: string; payload?: unknown };

type GuestGatewayOptions = {
  origin?: string;
  others?: "none" | "view" | "invited";
  approvalOwnership?: boolean;
  invitedScopes?: OperatorScope[];
  maxInvitedAccess?: "read" | "suggest" | "send";
  carolRole?: "invited" | "creator" | "administrator";
  fallbackModelId?: string;
  imageInput?: true;
  invitedTools?: string[];
  cronEnabled?: boolean;
  withoutRoles?: boolean;
  invitedAlsoAllow?: string[];
  invitedProjects?: "*" | string[];
  setupPlugins?: (
    state: Awaited<ReturnType<typeof createOpenClawTestState>>,
  ) => Promise<OpenClawConfig["plugins"]>;
  tools?: OpenClawConfig["tools"];
  mediaModels?: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["mediaModels"];
  session?: OpenClawConfig["session"];
  messages?: OpenClawConfig["messages"];
  worktreeMaxCount?: OpenClawConfig["worktreeMaxCount"];
  onInvitedEvent?: (event: GatewayEvent) => void;
  onSenderEvent?: (event: GatewayEvent) => void;
};

async function startInvitedGuestGateway(
  signal: AbortSignal,
  cleanup: AsyncDisposableStack,
  options: GuestGatewayOptions,
) {
  const state = await createOpenClawTestState({
    label: "committed-mention",
    env: {
      ...KERNEL_TEST_ENV,
      VITEST: process.env.VITEST,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_SKIP_CRON: options.cronEnabled ? undefined : "1",
    },
    prepareProfileCatalog: true,
  });
  cleanup.defer(() => state.cleanup());
  const alice = ensureProfileForEmail("alice@committed-mention.example.test");
  const bob = ensureProfileForEmail("bob@committed-mention.example.test");
  const carol = ensureProfileForEmail("carol@committed-mention.example.test");
  const dave = ensureProfileForEmail("dave@committed-mention.example.test");
  setDisplayName(alice.id, "Alice");
  setUserProfileRole(alice.id, options.approvalOwnership ? "guest" : "administrator");
  setDisplayName(bob.id, "Bob");
  setUserProfileRole(bob.id, "guest");
  setDisplayName(carol.id, "Carol");
  setUserProfileRole(carol.id, options.carolRole ?? "invited");
  setDisplayName(dave.id, "Dave");
  setUserProfileRole(dave.id, options.carolRole ?? "invited");
  const senderEmail = options.approvalOwnership
    ? "admin@committed-mention.example.test"
    : "alice@committed-mention.example.test";
  if (options.approvalOwnership) {
    setUserProfileRole(ensureProfileForEmail(senderEmail).id, "administrator");
  }
  const events: Record<"guest" | "invited" | "sender", GatewayEvent[]> = {
    guest: [],
    invited: [],
    sender: [],
  };
  const providerRequests: string[] = [];
  const providerReplies: {
    beforeReply?: () => Promise<void>;
    reply?: (body: string, response: ServerResponse) => void;
  } = {};
  const provider = createServer((request, response) => {
    void readRequestText(request)
      .then(async (body) => {
        providerRequests.push(body);
        await providerReplies.beforeReply?.();
        if (providerReplies.reply) {
          providerReplies.reply(body, response);
          return;
        }
        const input = (JSON.parse(body) as { input?: Array<{ type?: string }> }).input ?? [];
        const lastOutput = input.findLastIndex((item) => item.type === "function_call_output");
        if (
          options.approvalOwnership &&
          !body.includes("Generate a concise session title") &&
          JSON.stringify(input.slice(lastOutput + 1)).includes("RUN_EXEC")
        ) {
          writeToolCall(response, "exec", { command: "printf approval-proof" });
          return;
        }
        writeOpenAiResponsesText(response, {
          text: "Acknowledged.",
          messageId: "mention-reply",
          responseId: "mention-response",
        });
      })
      .catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
  });
  cleanup.defer(() => closeProvider(provider));
  const model = buildMockOpenAiResponsesProvider(
    await listenProvider(provider),
    "committed-mention",
  );
  if (options.imageInput) {
    for (const entry of model.config.models) {
      entry.input = ["text", "image"];
    }
  }
  const fallback = options.fallbackModelId
    ? buildMockOpenAiResponsesProvider(model.config.baseUrl, options.fallbackModelId)
    : undefined;
  const modelParams = {
    agentRuntime: { id: "openclaw" },
    params: { transport: "sse", openaiWsWarmup: false },
  } as const;
  const scopes: OperatorScope[] = ["operator.admin"];
  const guestScopes: OperatorScope[] = options.approvalOwnership
    ? ["operator.read", "operator.write", "operator.approvals"]
    : ["operator.sessions.read", "operator.sessions.write"];
  const invitedScopes: OperatorScope[] = options.invitedScopes ?? [
    "operator.read",
    "operator.write",
    "operator.questions",
    "operator.approvals",
  ];
  const auth = {
    mode: "trusted-proxy" as const,
    trustedProxy: {
      userHeader: "x-forwarded-user",
      requiredHeaders: ["x-forwarded-proto"],
      allowUsers: [
        "alice@committed-mention.example.test",
        "bob@committed-mention.example.test",
        "carol@committed-mention.example.test",
        "dave@committed-mention.example.test",
        ...(options.approvalOwnership ? [senderEmail] : []),
      ],
      allowLoopback: true,
      deviceAutoApprove: { enabled: true, scopes: [...scopes, ...guestScopes, ...invitedScopes] },
    },
    identityScopes: {
      "bob@committed-mention.example.test": guestScopes,
      "carol@committed-mention.example.test": invitedScopes,
      "dave@committed-mention.example.test": invitedScopes,
      "alice@committed-mention.example.test": options.approvalOwnership ? guestScopes : scopes,
      ...(options.approvalOwnership ? { [senderEmail]: scopes } : {}),
    },
  };
  const certPath = await state.writeText("tls/cert.pem", TEST_TLS_CERT_PEM);
  const keyPath = await state.writeText("tls/key.pem", TEST_TLS_KEY_PEM);
  const tlsFingerprint = new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256;
  const headers = (email: string) => ({
    "x-forwarded-user": email,
    "x-forwarded-for": "203.0.113.50",
    "x-forwarded-proto": "https",
  });
  const origin = options.origin ?? "https://control.example.test";
  const plugins = await options.setupPlugins?.(state);
  const startup = {
    configPath: state.configPath,
    auth,
    secure: true,
    tlsFingerprint,
    origin,
    edgeAuthHeaders: headers("bob@committed-mention.example.test"),
    clientName: "openclaw-control-ui",
    mode: "webchat",
    scopes: guestScopes,
    onEvent: (event) => events.guest.push(event),
    cfg: {
      worktreeMaxCount: options.worktreeMaxCount,
      agents: {
        defaults: {
          workspace: state.workspaceDir,
          skipBootstrap: true,
          mediaModels: options.mediaModels,
          model: {
            primary: model.modelRef,
            ...(fallback ? { fallbacks: [fallback.modelRef] } : {}),
          },
          models: {
            [model.modelRef]: modelParams,
            ...(fallback ? { [fallback.modelRef]: modelParams } : {}),
          },
        },
      },
      models: {
        mode: "replace",
        providers: {
          [model.providerId]: {
            ...model.config,
            ...(fallback ? { models: [...model.config.models, ...fallback.config.models] } : {}),
            request: { allowPrivateNetwork: true },
          },
        },
      },
      plugins: plugins ?? { slots: { memory: "none" } },
      session: options.approvalOwnership ? { dmScope: "main" as const } : options.session,
      messages: options.messages,
      tools: options.tools ?? {
        profile: "minimal",
        alsoAllow: [
          "read",
          "sessions_history",
          "sessions_search",
          ...(options.approvalOwnership ? ["exec"] : []),
        ],
        ...(options.approvalOwnership ? { exec: { host: "gateway" as const } } : {}),
      },
      gateway: {
        auth,
        tls: { enabled: true, autoGenerate: false, certPath, keyPath },
        trustedProxies: ["127.0.0.1", "::1"],
        controlUi: { allowedOrigins: [origin] },
        roles: options.withoutRoles
          ? undefined
          : {
              default: "administrator",
              definitions: {
                administrator: {
                  agents: "*",
                  scopes: ["operator.admin"],
                  sessions: { others: "write" },
                },
                creator: {
                  agents: ["main"],
                  scopes: ["operator.read", "operator.write"],
                  sessions: { others: "write" },
                },
                invited: {
                  agents: ["main"],
                  scopes: invitedScopes,
                  ...(options.invitedProjects ? { projects: options.invitedProjects } : {}),
                  sessions: {
                    others: options.others ?? "invited",
                    maxInvitedAccess: options.maxInvitedAccess,
                    invitedTools: options.invitedTools,
                    invitedAlsoAllow: options.invitedAlsoAllow,
                  },
                },
                guest: {
                  agents: ["main"],
                  scopes: guestScopes,
                  sessions: {
                    others: options.approvalOwnership ? "write" : (options.others ?? "invited"),
                  },
                },
              },
            },
      },
    },
  } satisfies Parameters<typeof startGatewayWithClient>[0];
  let gateway = await startGatewayWithClient(startup);
  let stopped = false;
  cleanup.defer(async () => {
    if (!stopped) {
      await gateway.server.close({ reason: "committed mention cleanup" });
    }
  });
  cleanup.defer(() => disconnectGatewayClient(gateway.client));
  const connectSender = () =>
    connectGatewayClient({
      signal,
      url: `wss://127.0.0.1:${gateway.port}`,
      tlsFingerprint,
      origin,
      edgeAuthHeaders: headers(senderEmail),
      clientName: "openclaw-control-ui",
      mode: "webchat",
      scopes: ["operator.admin"],
      caps: [GATEWAY_CLIENT_CAPS.APPROVALS],
      onEvent: (event) => {
        events.sender.push(event);
        options.onSenderEvent?.(event);
      },
      deviceIdentity: loadOrCreateDeviceIdentity({
        path: state.path("sender-device", "client", "credentials.sqlite"),
      }),
    });
  let sender = await connectSender();
  cleanup.defer(() => disconnectGatewayClient(sender));
  const connectMember = (
    email: string,
    device: string,
    onEvent?: (event: GatewayEvent) => void,
    caps: string[] = [GATEWAY_CLIENT_CAPS.APPROVALS],
  ) =>
    connectGatewayClient({
      signal,
      url: `wss://127.0.0.1:${gateway.port}`,
      tlsFingerprint,
      origin,
      edgeAuthHeaders: headers(email),
      clientName: "openclaw-control-ui",
      mode: "webchat",
      scopes: invitedScopes,
      caps,
      onEvent,
      deviceIdentity: loadOrCreateDeviceIdentity({
        path: state.path(device, "client", "credentials.sqlite"),
      }),
    });
  const connectInvited = () =>
    connectMember("carol@committed-mention.example.test", "invited-device", (event) => {
      events.invited.push(event);
      options.onInvitedEvent?.(event);
    });
  let invited = await connectInvited();
  cleanup.defer(() => disconnectGatewayClient(invited));
  return {
    state,
    get gateway() {
      return gateway;
    },
    get sender() {
      return sender;
    },
    get invited() {
      return invited;
    },
    async restart(whileStopped?: () => Promise<void>) {
      await disconnectGatewayClient(invited);
      await disconnectGatewayClient(sender);
      await disconnectGatewayClient(gateway.client);
      markGatewayRestartDraining();
      await runWithProcessCleanupBudget(
        { deadline: performance.now() + GATEWAY_SHUTDOWN_TIMEOUT_MS, warn: console.warn },
        () =>
          gateway.server.close({
            reason: "participation restart proof",
            restartExpectedMs: 1_500,
          }),
      );
      stopped = true;
      await whileStopped?.();
      await prepareGatewayRestartIteration(lifecycleRuntime, { warn: console.warn }, () => true);
      gateway = await startGatewayWithClient(startup);
      stopped = false;
      sender = await connectSender();
      invited = await connectInvited();
      await gateway.server.startupSettled;
    },
    async saveGuestAutomation(sessionKey: string, definition: object = {}) {
      const added = await sender.request<{ id: string; job?: { id: string } }>(
        "cron.add",
        {
          name: "Garden",
          agentId: "main",
          enabled: true,
          schedule: { kind: "every", everyMs: 3_600_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "WATER_THE_GARDEN_RUN" },
          delivery: { mode: "none" },
          ...definition,
        },
        { signal },
      );
      const id = added.job?.id ?? added.id;
      const entry = expectDefined(
        await readSessionEntryReadOnlyInWorker({ agentId: "main", sessionKey }),
        "invited session",
      );
      await this.restart(async () => {
        const storePath = state.statePath("cron", "jobs.json");
        const store = await loadCronStore(storePath);
        const job = expectDefined(
          store.jobs.find((saved) => saved.id === id),
          "saved automation",
        );
        job.ownerProfileId = carol.id;
        job.sourceConversation = {
          sessionKey,
          sessionId: entry.sessionId,
          lifecycleRevision: entry.lifecycleRevision,
        };
        job.createdActor = {
          type: "human",
          source: "profile",
          id: alice.id,
          delegatedBy: { type: "human", source: "profile", id: carol.id },
        };
        job.owner = { agentId: "main", sessionKey, accountId: "default" };
        job.scheduledToolPolicy = createAccountCronScheduledToolPolicy({
          ownerSessionKey: sessionKey,
          ownerAccountId: "default",
        });
        job.toolsAllowProvenance = {
          version: 1,
          source: "final-executable-surface",
          callerOrigin: { kind: "external", channel: "webchat" },
        };
        job.scopeLimit = invitedScopes;
        job.accessSource = { kind: "gateway" };
        job.guestLimit = {
          kind: "send",
          profileId: carol.id,
          sessionKey,
          tools: options.invitedTools ?? [],
          permission: "workspace",
          source: captureSessionParticipationSource(
            sessionKey,
            { agentId: "main", canonicalKey: sessionKey, entry },
            state.workspaceDir,
          ),
        };
        await saveCronStore(storePath, store);
      });
      return id;
    },
    async connectCreator(device: string, caps: string[], onEvent: (event: GatewayEvent) => void) {
      const client = await connectGatewayClient({
        signal,
        url: `wss://127.0.0.1:${gateway.port}`,
        tlsFingerprint,
        origin,
        edgeAuthHeaders: headers(senderEmail),
        clientName: "openclaw-control-ui",
        mode: "webchat",
        scopes: ["operator.admin"],
        caps,
        onEvent,
        deviceIdentity: loadOrCreateDeviceIdentity({
          path: state.path(device, "client", "credentials.sqlite"),
        }),
      });
      cleanup.defer(() => disconnectGatewayClient(client));
      return client;
    },
    async connectMember(
      who: "carol" | "dave",
      device: string,
      member: { caps?: string[]; onEvent?: (event: GatewayEvent) => void } = {},
    ) {
      const client = await connectMember(
        `${who}@committed-mention.example.test`,
        device,
        member.onEvent,
        member.caps,
      );
      cleanup.defer(() => disconnectGatewayClient(client));
      return client;
    },
    alice,
    bob,
    carol,
    dave,
    model,
    events,
    providerRequests,
    providerReplies,
    headers,
    tlsFingerprint,
    origin,
  };
}

export async function withInvitedGuestGateway(
  signal: AbortSignal,
  run: (fixture: Awaited<ReturnType<typeof startInvitedGuestGateway>>) => Promise<void>,
  options: GuestGatewayOptions = {},
) {
  await using cleanup = new AsyncDisposableStack();
  await run(await startInvitedGuestGateway(signal, cleanup, options));
}
