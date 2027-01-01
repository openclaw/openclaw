import assert from "node:assert/strict";
import { ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
  readAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import { coerceToFailoverError, FailoverError } from "../agents/failover-error.js";
import { agentCommandFromGatewayIngress } from "../commands/agent.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { SessionWorkStartChangedError } from "../config/sessions/work-start-error.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createAbortError } from "../infra/abort-signal.js";
import {
  AgentDatabaseAdmissionError,
  createAgentDatabaseInspectionRefusal,
} from "../state/agent-database-admission.js";
import * as profileReader from "../state/user-profile-list.js";
import { ensureCanonicalUserProfileForOpenClawIdIdentity } from "../state/user-profile-openclaw-id.js";
import { ensureCanonicalGatewayOwnerProfile } from "../state/user-profile-writes.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createGatewayRequest } from "./hooks-test-helpers.js";
import { authorizeScopedGatewayHttpRequestOrReply } from "./http-auth-utils.js";
import { authorizeOpenAiCompatibleHttpSession } from "./http-utils.js";
import { markGatewayIngressTransport } from "./ingress-attribution.js";
import {
  readOpenAiHttpRunTerminal,
  resolveOpenAiCompatibleAgentError,
  runOpenAiCompatibleAgentCommand,
} from "./openai-compatible-agent-run.js";
import { MEMBER_ROLE_PRESETS } from "./openclaw-id/member-role-presets.test-support.js";
import {
  setOpenClawIdTunnelPrincipalLookup,
  setOpenClawIdTunnelPrincipalResolver,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import { invalidateOperatorRolePolicy } from "./operator-role-policy.js";
import { gatewayWithRole } from "./operator-role.test-support.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams } from "./server-request-context.test-support.js";
import { gatewayProfile } from "./server/client-fixtures.test-support.js";
import * as sessionSharing from "./session-sharing-read.js";

vi.mock("../commands/agent.js", () => ({ agentCommandFromGatewayIngress: vi.fn() }));

const completedResult = { payloads: [], meta: { durationMs: 0 } };
type CommandOptions = Parameters<typeof agentCommandFromGatewayIngress>[0];

function createOperatorRunFixture() {
  const cfg: OpenClawConfig = {
    gateway: {
      roles: {
        default: "visitor",
        definitions: {
          visitor: {
            sessions: { others: "view" },
            agents: ["main"],
            scopes: ["operator.sessions.read", "operator.sessions.write"],
            sandbox: "required",
          },
          blocked: { sessions: { others: "none" }, agents: [], scopes: [] },
        },
      },
    },
  };
  setRuntimeConfigSnapshot(cfg);
  const person = ensureProfileForEmail("visitor@example.test");
  const source = new AbortController();
  const request = new AbortController();
  const host: { current?: GatewayRequestContext } = {
    current: createGatewayRequestContext(makeContextParams()),
  };
  const params: Parameters<typeof runOpenAiCompatibleAgentCommand>[0] = {
    message: "Continue my work",
    agentId: "main",
    sessionKey: "agent:main:visitor-work",
    runId: "compat-request",
    messageChannel: "webchat",
    operatorScopes: ["operator.sessions.write"],
    requestAuth: {
      authMethod: "trusted-proxy",
      trustDeclaredOperatorScopes: true,
      authenticatedUserProfile: gatewayProfile(person.id, person.displayName, person.updatedAt),
      operatorAccessAuthority: {
        signal: source.signal,
        assertCurrent: () => source.signal.throwIfAborted(),
      },
    },
    abortSignal: request.signal,
    resolveGatewayContext: () => host.current,
  };
  return { cfg, params, person, source, request, host };
}

function startPendingCommand(params: Parameters<typeof runOpenAiCompatibleAgentCommand>[0]) {
  const entered = createDeferred<CommandOptions>();
  const settlement = createDeferred<typeof completedResult>();
  vi.mocked(agentCommandFromGatewayIngress).mockImplementation(async (options) => {
    entered.resolve(options);
    return await settlement.promise;
  });
  const running = runOpenAiCompatibleAgentCommand(params);
  return {
    settlement,
    running,
    entered: Promise.race([
      entered.promise,
      running.then(() => {
        throw new Error("Command finished without receiving operator authority");
      }),
    ]),
    close: async () => {
      settlement.resolve(completedResult);
      await running.catch(() => {});
    },
  };
}

describe("OpenAI-compatible operator run authority", () => {
  beforeEach(() => {
    vi.mocked(agentCommandFromGatewayIngress).mockReset();
  });

  it.each(["member", "owner"] as const)(
    "retains the authenticated HTTP %s profile grant instead of the named-reader default",
    async (kind) => {
      await withOpenClawTestState({ label: "compat-http-membership" }, async () => {
        const fixture = createOperatorRunFixture();
        fixture.cfg.gateway!.roles = {
          default: "reader",
          definitions: {
            reader: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
            operator: structuredClone(MEMBER_ROLE_PRESETS.operator),
          },
        };
        setRuntimeConfigSnapshot(fixture.cfg);
        const principal: OpenClawIdTunnelPrincipal = {
          ...(kind === "member"
            ? { kind, accountId: "acct_compat_operator", role: "operator" as const }
            : { kind }),
          peerKey: `iroh:${"21".repeat(32)}`,
          authority: {
            clawId: "http-claw",
            rootPub: "http-root",
            listedSeq: 1,
            ...(kind === "owner" ? { ownerDevice: "http-owner" } : {}),
          },
        };
        const membership = new Map([[principal.peerKey, principal]]);
        setOpenClawIdTunnelPrincipalResolver(async (key) => membership.get(key));
        setOpenClawIdTunnelPrincipalLookup((key) => membership.get(key));
        const req = createGatewayRequest({ path: "/v1/chat/completions", method: "POST" });
        markGatewayIngressTransport(req, {
          kind: "openclaw-id-tunnel",
          peerKey: principal.peerKey,
          clientIp: "fd69:726f:6800::1",
        });
        const res = new ServerResponse(req);
        let admission: ReturnType<typeof prepareAgentRunAdmission> | undefined;
        let childContext: AdmittedRunContext | undefined;
        try {
          const person =
            principal.kind === "owner"
              ? await ensureCanonicalGatewayOwnerProfile("Synthetic owner")
              : await ensureCanonicalUserProfileForOpenClawIdIdentity({
                  accountId: principal.accountId,
                });
          if (principal.kind === "member") {
            setUserProfileRole(person.id, "operator");
          }
          const authenticated = await authorizeScopedGatewayHttpRequestOrReply({
            req,
            res,
            auth: { mode: "token", token: "test-token", allowTailscale: false },
            cfg: fixture.cfg,
            getRuntimeConfig: () => fixture.cfg,
            operatorMethod: "agent",
          });
          assert(authenticated, "Expected membership to admit the HTTP operator request");
          expect(authenticated.requestAuth.openclawIdPrincipal).toBe(principal);
          expect(authenticated.operatorScopes).toContain("operator.write");
          using sharingProfiles = vi.spyOn(sessionSharing, "prepareSessionSharingProfiles");
          await expect(
            authorizeOpenAiCompatibleHttpSession({
              agentId: "main",
              sessionKey: fixture.params.sessionKey,
              requestAuth: authenticated.requestAuth,
              senderIsOwner: false,
            }),
          ).resolves.toEqual({ allowed: true, sessionKey: fixture.params.sessionKey });
          expect(sharingProfiles.mock.calls[0]?.[0]?.internal?.openclawIdPrincipal).toBe(principal);
          fixture.params.requestAuth = authenticated.requestAuth;
          fixture.params.operatorScopes = authenticated.operatorScopes;
          fixture.params.hasCurrentClientAuthority =
            authenticated.requestAuth.hasCurrentClientAuthority;
          vi.mocked(agentCommandFromGatewayIngress).mockImplementationOnce(async (options) => {
            const authority = options.operatorAuthority;
            assert(authority, "HTTP member did not retain its operator source");
            expect(authority.profileId).toBe(person.id);
            if (kind === "member") {
              expect(authority.readCurrentRoleFacts?.().policy).toMatchObject({
                sessions: { others: "write" },
                scopes: expect.arrayContaining(["operator.write"]),
              });
            }
            expect(authority.recoverySnapshot?.openclawIdPrincipal).toEqual(principal);
            admission = prepareAgentRunAdmission({
              cfg: fixture.cfg,
              facts: {
                runId: "compat-http-child",
                agentId: "main",
                ingress: { kind: "system", boundary: "compat-http-test", state: "present" },
              },
              operationalRunInstance: createOperationalRunInstanceRef("compat-http-child"),
              operatorAuthority: authority,
            });
            childContext = await admission.admit("embedded");
            await options.onAdmittedRunContext?.(childContext);
            return completedResult;
          });
          await expect(runOpenAiCompatibleAgentCommand(fixture.params)).resolves.toBe(
            completedResult,
          );
          assert(childContext, "Expected a retained child admission");
          const authority = readAdmittedRunOperatorAuthority(childContext);
          assert(authority, "Expected retained membership authority");
          res.destroy();
          req.destroy();
          membership.clear();
          const replacement = { ...principal, peerKey: `iroh:${"22".repeat(32)}` };
          membership.set(replacement.peerKey, replacement);
        } finally {
          admission?.close();
          res.destroy();
          req.destroy();
          setOpenClawIdTunnelPrincipalResolver(undefined);
          setOpenClawIdTunnelPrincipalLookup(undefined);
        }
      });
    },
  );

  it("carries the authenticated profile into requester-scoped MCP runs", async () => {
    await withOpenClawTestState({ label: "compat-requester-profile" }, async () => {
      const fixture = createOperatorRunFixture();
      fixture.params.requestAuth.user = "visitor@example.test";
      fixture.params.message = "Use the account of someone-else@example.test";
      vi.mocked(agentCommandFromGatewayIngress).mockResolvedValue(completedResult);

      await runOpenAiCompatibleAgentCommand(fixture.params);

      const options = vi.mocked(agentCommandFromGatewayIngress).mock.calls[0]?.[0];
      expect(options?.runContext?.mcpRequesterProfileId).toBe(fixture.person.id);
      expect(options?.messageChannel).toBe("webchat");
      expect(options?.runContext?.accountId).toBeUndefined();
      expect(options?.requesterOrigin).toMatchObject({
        operatorProfileId: fixture.person.id,
        senderId: fixture.person.id,
        messageProvider: "webchat",
      });
    });
  });

  it.each(["missing user", "missing profile", "token", "password"] as const)(
    "does not invent a personal requester for %s authentication",
    async (kind) => {
      await withOpenClawTestState({ label: "compat-requester-missing" }, async () => {
        const fixture = createOperatorRunFixture();
        fixture.params.requestAuth.user = "visitor@example.test";
        if (kind === "missing user") {
          fixture.params.requestAuth.user = undefined;
        } else if (kind === "missing profile") {
          fixture.params.requestAuth.authenticatedUserProfile = undefined;
        } else {
          fixture.params.requestAuth.authMethod = kind;
          fixture.params.requestAuth.operatorRoleActor = { kind: "system" };
        }
        vi.mocked(agentCommandFromGatewayIngress).mockResolvedValue(completedResult);

        await runOpenAiCompatibleAgentCommand(fixture.params);

        const options = vi.mocked(agentCommandFromGatewayIngress).mock.calls[0]?.[0];
        expect(options?.runContext?.mcpRequesterProfileId).toBeUndefined();
        if (kind === "missing profile") {
          expect(options?.requesterOrigin).toBeUndefined();
        }
      });
    },
  );

  it.each([false, true])(
    "retains the original source through command settlement and detached work (reject=%s)",
    async (reject) => {
      await withOpenClawTestState({ label: "compat-run-retention" }, async () => {
        const fixture = createOperatorRunFixture();
        const { entered, settlement, running, close } = startPendingCommand(fixture.params);
        const failure = new Error("command failed");
        let child: ReturnType<typeof prepareAgentRunAdmission> | undefined;
        try {
          const options = await entered;
          const authority = options.operatorAuthority;
          assert(authority, "Expected the original operator authority");
          expect(authority.profileId).toBe(fixture.person.id);
          expect(authority.scopes).toEqual(["operator.sessions.write"]);
          child = prepareAgentRunAdmission({
            cfg: fixture.cfg,
            facts: {
              runId: "compat-child",
              agentId: "main",
              ingress: { kind: "system", boundary: "compat-child-test", state: "present" },
            },
            operationalRunInstance: createOperationalRunInstanceRef("compat-child"),
            operatorAuthority: authority,
          });
          const childContext = await child.admit("embedded");
          if (reject) {
            settlement.reject(failure);
            await expect(running).rejects.toBe(failure);
          } else {
            settlement.resolve(completedResult);
            await expect(running).resolves.toBe(completedResult);
          }
          fixture.request.abort();
          expect(options.abortSignal?.aborted).toBe(true);
          expect(authority.signal?.aborted).not.toBe(true);
          const childAuthority = readAdmittedRunOperatorAuthority(childContext);
          assert(childAuthority, "Detached work lost its original operator authority");
          child.close();
          expect(() => authority.retain?.()).toThrow(/Operator execution ended/);
        } finally {
          await close();
          child?.close();
        }
      });
    },
  );

  it.each(["grant", "role", "host", "committed config"] as const)(
    "settles against captured admission after the original %s changes",
    async (changed) => {
      await withOpenClawTestState({ label: "compat-run-currentness" }, async () => {
        const fixture = createOperatorRunFixture();
        const context = fixture.host.current;
        assert(context, "Expected the current Gateway context");
        let committed = fixture.cfg;
        if (changed === "committed config") {
          context.getRuntimeConfig = () => fixture.cfg;
          context.getCommittedRuntimeConfig = () => committed;
        }
        const { entered, settlement, running, close } = startPendingCommand(fixture.params);
        try {
          const options = await entered;
          const authority = options.operatorAuthority;
          assert(authority, "Expected the original operator authority");
          if (changed === "grant") {
            fixture.source.abort(new Error("Visitor access ended"));
            expect(options.abortSignal?.aborted).toBe(false);
          } else if (changed === "role") {
            setUserProfileRole(fixture.person.id, "blocked");
            invalidateOperatorRolePolicy(fixture.person.id);
          } else if (changed === "host") {
            fixture.host.current = createGatewayRequestContext(makeContextParams());
          } else {
            const restricted: OpenClawConfig = {
              gateway: gatewayWithRole("blocked", {
                sessions: { others: "none" },
                agents: [],
                scopes: [],
              }),
            };
            committed = restricted;
          }
          settlement.resolve(completedResult);
          await expect(running).resolves.toBe(completedResult);
        } finally {
          await close();
        }
      });
    },
  );

  it.each([
    { change: "missing host", message: /current Gateway context/ },
    { change: "missing tunnel owner host", message: /current Gateway context/ },
    { change: "closed host", message: /current Gateway context/ },
    { change: "ended grant", message: /Visitor access ended/ },
    { change: "uploads disabled", message: /uploads are disabled/ },
    { change: "request ended", message: /Request ended during preparation/ },
  ])("refuses command admission after $change", async ({ change, message }) => {
    await withOpenClawTestState({ label: "compat-run-admission" }, async () => {
      const fixture = createOperatorRunFixture();
      const preparing = change === "uploads disabled" || change === "request ended";
      fixture.params.hasClientUploads = change === "uploads disabled";
      const entered = createDeferred();
      const resume = createDeferred();
      const prepare = profileReader.prepareUserProfileIdentity;
      const held = preparing
        ? vi
            .spyOn(profileReader, "prepareUserProfileIdentity")
            .mockImplementationOnce(async (...args) => {
              const identity = await prepare(...args);
              entered.resolve();
              await resume.promise;
              return identity;
            })
        : undefined;
      if (change === "missing host" || change === "missing tunnel owner host") {
        fixture.params.resolveGatewayContext = undefined;
        if (change === "missing tunnel owner host") {
          fixture.params.requestAuth.authenticatedUserProfile!.profileId = "gateway-owner";
          fixture.params.requestAuth.openclawIdPrincipal = {
            kind: "owner",
            peerKey: `iroh:${"23".repeat(32)}`,
          };
        }
      } else if (change === "closed host") {
        fixture.host.current = undefined;
      } else if (change === "ended grant") {
        fixture.source.abort(new Error("Visitor access ended"));
      }
      const running = runOpenAiCompatibleAgentCommand(fixture.params);
      const rejected = expect(running).rejects.toThrow(message);
      try {
        if (preparing) {
          await entered.promise;
          if (change === "uploads disabled") {
            setRuntimeConfigSnapshot({
              ...fixture.cfg,
              gateway: { ...fixture.cfg.gateway, uploads: { enabled: false } },
            });
          } else {
            fixture.request.abort(new Error("Request ended during preparation"));
          }
          resume.resolve();
        }
        await rejected;
        expect(agentCommandFromGatewayIngress).not.toHaveBeenCalled();
      } finally {
        resume.resolve();
        await running.catch(() => {});
        held?.mockRestore();
      }
    });
  });

  it("does not revoke already admitted input or its output when uploads are disabled", async () => {
    await withOpenClawTestState({ label: "compat-upload-accepted" }, async () => {
      const fixture = createOperatorRunFixture();
      fixture.params.hasClientUploads = true;
      let admission: ReturnType<typeof prepareAgentRunAdmission> | undefined;
      vi.mocked(agentCommandFromGatewayIngress).mockImplementation(async (options) => {
        admission = prepareAgentRunAdmission({
          cfg: fixture.cfg,
          facts: {
            runId: "compat-upload-accepted",
            agentId: "main",
            ingress: { kind: "system", boundary: "compat-upload-test", state: "present" },
          },
          operationalRunInstance: createOperationalRunInstanceRef("compat-upload-accepted"),
          operatorAuthority: options.operatorAuthority,
        });
        await options.onAdmittedRunContext?.(await admission.admit("embedded"));
        setRuntimeConfigSnapshot({
          ...fixture.cfg,
          gateway: { ...fixture.cfg.gateway, uploads: { enabled: false } },
        });
        options.assertSourceCurrent?.();
        return completedResult;
      });
      try {
        await expect(runOpenAiCompatibleAgentCommand(fixture.params)).resolves.toBe(
          completedResult,
        );
      } finally {
        admission?.close();
      }
    });
  });

  it.each([
    { authMethod: "token", scopes: ["operator.admin", "operator.write"], owner: true },
    { authMethod: "none", scopes: ["operator.write"], owner: false },
  ] as const)(
    "admits the $authMethod owner credential as the owner principal with its own scopes",
    async ({ authMethod, scopes, owner }) => {
      await withOpenClawTestState({ label: "compat-run-owner" }, async () => {
        const fixture = createOperatorRunFixture();
        const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
        fixture.params.operatorScopes = scopes;
        fixture.params.requestAuth = {
          authMethod,
          trustDeclaredOperatorScopes: authMethod === "none",
          ...(authMethod === "token" ? { operatorRoleActor: { kind: "system" as const } } : {}),
          authenticatedUserProfile: gatewayProfile(
            profile.id,
            "Synthetic owner",
            profile.updatedAt,
          ),
        };
        vi.mocked(agentCommandFromGatewayIngress).mockImplementation(async (options) => {
          expect(options.operatorAuthority).toMatchObject({
            profileId: "gateway-owner",
            scopes,
            grant: { owner, skillAuthoring: true, questionReplace: true },
          });
          expect(options.senderIsOwner).toBe(owner);
          return completedResult;
        });
        await expect(runOpenAiCompatibleAgentCommand(fixture.params)).resolves.toBe(
          completedResult,
        );
      });
    },
  );
});

describe("OpenAI-compatible command admission", () => {
  it.each([false, true])(
    "keeps authority until custody transfers (already admitted=%s)",
    async (alreadyAdmitted) => {
      const prepared = createDeferred();
      const proceed = createDeferred();
      const executed = vi.fn();
      let current = true;
      vi.mocked(agentCommandFromGatewayIngress).mockImplementationOnce(async (opts) => {
        const context = {
          operationalRunInstance: { runId: "http-run", instanceId: "http-instance" },
        };
        if (alreadyAdmitted) {
          await opts.onAdmittedRunContext?.(context);
        }
        prepared.resolve();
        await proceed.promise;
        opts.assertSourceCurrent?.();
        if (!alreadyAdmitted) {
          await opts.onAdmittedRunContext?.(context);
        }
        executed();
        return {
          payloads: [{ text: "settled", mediaUrl: null }],
          meta: { durationMs: 0, terminalReply: { disposition: "visible", text: "settled" } },
        };
      });
      const pending = runOpenAiCompatibleAgentCommand({
        message: "probe",
        agentId: "main",
        sessionKey: "agent:main:main",
        runId: "http-run",
        messageChannel: "webchat",
        requestAuth: {
          authMethod: "token",
          trustDeclaredOperatorScopes: false,
          operatorRoleActor: { kind: "system" },
        },
        operatorScopes: ["operator.admin"],
        hasCurrentClientAuthority: () => current,
      });
      await prepared.promise;
      current = false;
      proceed.resolve();
      if (alreadyAdmitted) {
        await expect(pending).resolves.toMatchObject({ payloads: [{ text: "settled" }] });
        expect(executed).toHaveBeenCalledOnce();
      } else {
        await expect(pending).rejects.toThrow("Gateway requester changed during admission");
        expect(executed).not.toHaveBeenCalled();
      }
    },
  );
});

describe("OpenAI-compatible agent run terminal metadata", () => {
  it.each([
    { meta: undefined, stopReason: undefined, calls: undefined },
    { meta: { pendingToolCalls: "invalid" }, stopReason: undefined, calls: undefined },
    {
      meta: {
        stopReason: "tool_calls",
        pendingToolCalls: [
          null,
          { id: 7, name: "ignored", arguments: "{}" },
          { id: " call_1 ", name: " get_weather ", arguments: { city: "Taipei" } },
        ],
      },
      stopReason: "tool_calls",
      calls: [{ id: "call_1", name: "get_weather", arguments: '{"city":"Taipei"}' }],
    },
    {
      meta: {
        stopReason: 42,
        pendingToolCalls: [{ id: "call_1", name: "get_weather", arguments: "{}" }],
      },
      stopReason: undefined,
      calls: [{ id: "call_1", name: "get_weather", arguments: "{}" }],
    },
  ])(
    "normalizes terminal metadata without accepting malformed calls: $meta",
    ({ meta, stopReason, calls }) => {
      expect(readOpenAiHttpRunTerminal({ meta })).toEqual({
        runFailed: false,
        stopReason,
        pendingToolCalls: calls,
      });
    },
  );
});

describe("OpenAI-compatible agent error envelopes", () => {
  const changed = new SessionWorkStartChangedError("changed");
  const serializedChanged = { code: changed.code, message: "changed" };
  it.each([
    [
      new FailoverError("Connection error.", { reason: "tls_certificate", code: "CERT_REVOKED" }),
      502,
      "Couldn't connect securely to the AI service. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
      "CERT_REVOKED",
    ],
    [
      new FailoverError("The svc server stopped during startup (exit code 1).", {
        reason: "route_unavailable",
        code: "local_service_failed",
      }),
      503,
      "The svc server stopped during startup (exit code 1).",
      "local_service_failed",
    ],
    [AbortSignal.abort().reason, 500, "agent run was cancelled", undefined],
    [
      coerceToFailoverError(AbortSignal.abort().reason),
      502,
      "upstream request interrupted",
      undefined,
    ],
    [
      new FailoverError("This operation was aborted", { reason: "timeout" }),
      504,
      "upstream provider timeout",
      undefined,
    ],
    [
      createAbortError("This operation was aborted", {
        cause: new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      }),
      504,
      "upstream provider timeout",
      undefined,
    ],
    [changed, 409, "changed", "SESSION_WORK_START_CHANGED"],
    [
      new Error("preparation failed", { cause: changed }),
      409,
      "changed",
      "SESSION_WORK_START_CHANGED",
    ],
    [serializedChanged, 409, "changed", "SESSION_WORK_START_CHANGED"],
    [{ code: changed.code }, 500, "internal error", undefined],
  ] as const)("maps %s to HTTP %i", (error, status, message, code) => {
    expect(resolveOpenAiCompatibleAgentError(error)).toEqual({
      status,
      error: { message, type: status === 409 ? "invalid_request_error" : "api_error", code },
    });
  });

  const databaseRefusal = (pending: boolean) =>
    new AgentDatabaseAdmissionError(
      createAgentDatabaseInspectionRefusal({
        agentId: "main",
        paths: ["/synthetic/db"],
        reason: "inspection",
        pending,
      }),
    );

  it("maps an agent database that is still starting to a retryable 503", () => {
    const expected = {
      status: 503,
      error: {
        message: "Agent database is starting. Please retry.",
        type: "service_unavailable",
        code: "agent_database_starting",
      },
    };
    expect(resolveOpenAiCompatibleAgentError(databaseRefusal(true))).toEqual(expected);
    expect(
      resolveOpenAiCompatibleAgentError(new Error("run failed", { cause: databaseRefusal(true) })),
    ).toEqual(expected);
  });

  it("keeps a permanent agent database refusal an internal error", () => {
    expect(resolveOpenAiCompatibleAgentError(databaseRefusal(false)).status).toBe(500);
  });
});
