import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { expect, it, vi } from "vitest";
import { runWithAgentToolExecutionContext } from "../../../packages/agent-core/src/tool-execution-context.js";
import { finalizeAgentToolAvailability } from "../agent-tool-availability.js";
import { applyGatewayToolPolicy } from "../gateway-tool-policy.js";
import { createSandboxTestContext } from "../sandbox/test-fixtures.js";
import type { SandboxContext } from "../sandbox/types.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { jsonResult } from "./common.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./gateway-caller-context.js";
import { githubPublishToolDefinition } from "./github-publish-parameters.js";
import { createGitHubPublishTool } from "./github-publish-tool.js";
import { callInProcessGatewayTool } from "./in-process-gateway.js";
import * as gateway from "./in-process-gateway.js";
import * as handoff from "./session-tool-handoff.js";

vi.mock("./in-process-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./in-process-gateway.js")>()),
  callInProcessGatewayTool: vi.fn(),
}));

const caller = { agentId: "main", sessionKey: "agent:main:host-owned" };

it("does not prescribe switching to a bound session", () => {
  expect(createGitHubPublishTool().description).not.toMatch(
    /Select an existing bound session|separately authorize supported binding\/adoption/,
  );
});
const publication = {
  requestId: "publication-1",
  status: "requested" as const,
  message: "Publication was accepted.",
};
function setup() {
  const callGateway = vi
    .mocked(callInProcessGatewayTool)
    .mockReset()
    .mockResolvedValue(publication);
  const tool = createGitHubPublishTool();
  const execute = (args: unknown, id = "choice") =>
    withGatewayToolCallerIdentity(caller, () => tool.execute(id, args));
  return { callGateway, tool, execute };
}

it("offers issue creation without workspace publication, but not in observation-only mode", async () => {
  const input = { action: "create_issue", title: "Report", body: "Details" };
  const tool = createGitHubPublishTool({ publicationAvailable: false });
  expect(Value.Check(tool.parameters, input)).toBe(true);
  expect(tool.description).toMatch(/create_issue: .*optional body.*registered project/);
  expect(Value.Check(createGitHubPublishTool({ observationOnly: true }).parameters, input)).toBe(
    false,
  );
  const { callGateway } = setup();
  await withGatewayToolCallerIdentity(caller, () => tool.execute("issue", input));
  expect(callGateway).toHaveBeenCalledWith("sessions.github.action", {
    sessionKey: caller.sessionKey,
    agentId: caller.agentId,
    ...input,
  });
  await expect(
    withGatewayToolCallerIdentity(caller, () =>
      tool.execute("issue", { ...input, publishingSessionKey: "other" }),
    ),
  ).rejects.toThrow(/only/);
  expect(callGateway).toHaveBeenCalledTimes(1);
});

it("rejects issue numbers before assigning a pull request, even with a valid PR target", async () => {
  const { callGateway, execute, tool } = setup();
  const assignment = { action: "add_assignee", assignee: "octocat" };
  const pr = {
    ...assignment,
    pullRequestUrl: "https://github.com/example/repository/pull/42",
    expectedHeadCommit: "a".repeat(40),
  };
  for (const target of [assignment, pr]) {
    const input = { ...target, issueNumber: 7 };
    expect(Value.Check(tool.parameters, input)).toBe(true);
    await expect(execute(input)).rejects.toThrow(/pull requests only.*issueNumber/);
  }
  expect(callGateway).not.toHaveBeenCalled();

  await execute(pr);
  expect(callGateway).toHaveBeenCalledExactlyOnceWith("sessions.github.action", {
    sessionKey: caller.sessionKey,
    ...pr,
  });
});

it("does not execute inventory previews even with a current Gateway caller", async () => {
  const { callGateway } = setup();
  const tool = createGitHubPublishTool({ preview: true });
  await expect(
    withGatewayToolCallerIdentity(caller, () => tool.execute("preview", { action: "readiness" })),
  ).rejects.toThrow("GitHub tool previews cannot execute actions");
  expect(callGateway).not.toHaveBeenCalled();
});

it("applies deployment action limits when publication and operator actions are available", () => {
  const [tool] = applyGatewayToolPolicy([createGitHubPublishTool()], {
    tools: {
      gatewayPolicy: {
        allow: ["github_publish"],
        actions: { github_publish: ["publish", "inspect"] },
      },
    },
  });
  expect(tool?.parameters).toMatchObject({
    properties: { action: { enum: ["publish", "inspect"] } },
  });
  const inspection = {
    action: "inspect_pr",
    pullRequestUrl: "https://github.com/example/repository/pull/1",
  };
  expect(Value.Check(expectDefined(tool, "restricted tool").parameters, inspection)).toBe(false);
  for (const definition of [
    githubPublishToolDefinition,
    createGitHubPublishTool(),
    createGitHubPublishTool({ publicationAvailable: false }),
  ]) {
    const [allowed] = applyGatewayToolPolicy([definition], {
      tools: {
        gatewayPolicy: {
          allow: ["github_publish"],
          actions: { github_publish: ["inspect_pr"] },
        },
      },
    });
    expect(Value.Check(expectDefined(allowed, "inspection tool").parameters, inspection)).toBe(
      true,
    );
  }
  const preparation = { ...inspection, action: "prepare_pr" };
  expect(Value.Check(expectDefined(tool, "restricted tool").parameters, preparation)).toBe(false);
  for (const definition of [
    githubPublishToolDefinition,
    createGitHubPublishTool({ sandbox: publicationSandbox() }),
  ]) {
    const [allowed] = applyGatewayToolPolicy([definition], {
      tools: {
        gatewayPolicy: {
          allow: ["github_publish"],
          actions: { github_publish: ["prepare_pr"] },
        },
      },
    });
    const parameters = expectDefined(allowed, "preparation tool").parameters;
    expect(Value.Check(parameters, preparation)).toBe(true);
    expect(Value.Check(parameters, inspection)).toBe(false);
    expect(Value.Check(parameters, { pullRequestUrl: preparation.pullRequestUrl })).toBe(false);
  }
});

function publicationSandbox(overrides: Partial<SandboxContext> = {}) {
  return createSandboxTestContext({
    overrides: {
      workspaceSource: "managed-worktree",
      fsBridge: {
        ...createHostSandboxFsBridge("/tmp/github-publish"),
        readFileWithSource: async () => {
          throw new Error("Schema fixture does not read files");
        },
      },
      backend: {
        id: "docker",
        runtimeId: "fixture",
        runtimeLabel: "fixture",
        workdir: "/workspace",
        buildExecSpec: async () => {
          throw new Error("Schema fixture does not execute commands");
        },
        runShellCommand: async () => {
          throw new Error("Schema fixture does not execute commands");
        },
      },
      ...overrides,
    },
  });
}

it.each<{
  name: string;
  sandbox: Partial<SandboxContext> | null;
  prepare: boolean;
  refresh: boolean;
  evidence: boolean;
}>([
  { name: "direct session", sandbox: null, prepare: false, refresh: false, evidence: false },
  { name: "writable managed sandbox", sandbox: {}, prepare: true, refresh: true, evidence: true },
  {
    name: "read-only managed sandbox",
    sandbox: { workspaceAccess: "ro" },
    prepare: false,
    refresh: false,
    evidence: true,
  },
  {
    name: "unmanaged local sandbox",
    sandbox: { workspaceSource: undefined },
    prepare: true,
    refresh: false,
    evidence: true,
  },
  {
    name: "unmanaged remote sandbox",
    sandbox: { workspaceSource: undefined, backendId: "ssh" },
    prepare: false,
    refresh: false,
    evidence: true,
  },
  {
    name: "missing backend",
    sandbox: { backend: undefined },
    prepare: false,
    refresh: false,
    evidence: true,
  },
  {
    name: "missing file bridge",
    sandbox: { fsBridge: undefined },
    prepare: true,
    refresh: true,
    evidence: false,
  },
  {
    name: "missing source-aware read",
    sandbox: { fsBridge: createHostSandboxFsBridge("/tmp/github-publish") },
    prepare: true,
    refresh: true,
    evidence: false,
  },
  {
    name: "disabled sandbox",
    sandbox: { enabled: false },
    prepare: false,
    refresh: false,
    evidence: false,
  },
])("offers only supported sandbox actions for $name", ({ sandbox, prepare, refresh, evidence }) => {
  const tool = createGitHubPublishTool({
    sandbox: sandbox === null ? null : publicationSandbox(sandbox),
  });
  for (const [action, offered, properties] of [
    ["prepare_pr", prepare, []],
    ["refresh_base", refresh, ["conflictsResolved", "baseCommit"]],
    ["upload_evidence", evidence, ["evidence"]],
  ] as const) {
    expect(Value.Check(tool.parameters, { action }), action).toBe(offered);
    for (const property of properties) {
      if (offered) {
        expect(tool.parameters).toHaveProperty(`properties.${property}`);
      } else {
        expect(tool.parameters).not.toHaveProperty(`properties.${property}`);
      }
      expect(tool.description.includes(property), property).toBe(offered);
    }
    expect(tool.description.includes(action), action).toBe(offered);
  }
  expect(Value.Check(tool.parameters, {})).toBe(true);
  expect(
    Value.Check(tool.parameters, {
      action: "inspect_pr",
      pullRequestUrl: "https://github.com/example/repository/pull/1",
    }),
  ).toBe(true);
  for (const action of ["readiness", "publish", "edit", "ready", "request_review"]) {
    expect(Value.Check(tool.parameters, { action }), action).toBe(true);
  }
  for (const action of ["inspect", "merge", "close"]) {
    expect(Value.Check(tool.parameters, { action }), action).toBe(true);
  }
  expect(
    Value.Check(tool.parameters, { action: "ready", publishingSessionKey: "agent:main:child" }),
  ).toBe(true);
  const description = tool.description;
  finalizeAgentToolAvailability([tool]);
  expect(tool.description).toBe(description);
});

it.each([
  "inspect_pr",
  "prepare_pr",
  "edit",
  "refresh_base",
  "ready",
  "request_review",
  "upload_evidence",
])("rejects draft on %s without changing PR state", async (action) => {
  const { callGateway, execute } = setup();
  await expect(execute({ action, draft: false })).rejects.toThrow(
    "draft only selects the state when publishing a new PR",
  );
  expect(callGateway).not.toHaveBeenCalled();
});

it.each([
  {},
  { conflictsResolved: false },
  { conflictsResolved: true, expectedHeadCommit: "a".repeat(40) },
])(
  "dispatches preparation with its current sandbox and acknowledgement %j before owner qualification",
  async (acknowledgement) => {
    const workspaceSource = "managed-worktree";
    const sandbox = publicationSandbox({ workspaceSource });
    const callGateway = vi
      .mocked(callInProcessGatewayTool)
      .mockReset()
      .mockImplementation(async () => {
        expect(getGatewayToolCallerIdentity()?.workspaceBaseRefreshSandbox).toBe(sandbox);
        return publication;
      });
    const tool = createGitHubPublishTool({ sandbox });
    const input = {
      action: "prepare_pr",
      pullRequestUrl: "https://github.com/example/repository/pull/1",
      ...acknowledgement,
    };
    expect(Value.Check(tool.parameters, input)).toBe(workspaceSource === "managed-worktree");
    await withGatewayToolCallerIdentity(caller, () => tool.execute("prepare", input));
    expect(callGateway).toHaveBeenCalledExactlyOnceWith(
      "sessions.github.action",
      { sessionKey: caller.sessionKey, ...input },
      { timeoutMs: 600_000 },
    );
  },
);

it("reports Gateway response deadlines to dynamic tool callers", () => {
  const tool = createGitHubPublishTool({ sandbox: publicationSandbox() });
  expect(tool.getExecutionTimeoutMs?.({})).toBe(600_000);
  expect(tool.getExecutionTimeoutMs?.({ action: "prepare_pr" })).toBe(600_000);
  expect(tool.getExecutionTimeoutMs?.({ action: "upload_evidence" })).toBe(180_000);
});

it("offers current-PR preparation and lists actions gated by the Gateway", () => {
  const tool = createGitHubPublishTool({ sandbox: publicationSandbox() });
  const check = (args: unknown, valid = true) =>
    expect(Value.Check(tool.parameters, args)).toBe(valid);
  check({
    action: "inspect_pr",
    pullRequestUrl: "https://github.com/example/repository/pull/1",
  });
  const prepare = {
    action: "prepare_pr",
    pullRequestUrl: "https://github.com/example/repository/pull/1",
  };
  check(prepare);
  const request = {
    requestId: "a1111111-1111-4111-8111-111111111111",
    expectedHeadCommit: "a".repeat(40),
  };
  for (const action of ["edit", "ready"]) {
    check({ action });
  }
  check({ action: "request_review", ...request });
  check({ action: "request_review", focus: "extra instructions" }, false);
  check({
    action: "upload_evidence",
    ...request,
    evidence: { path: "proof.png", sha256: "b".repeat(64), sizeBytes: 68 },
  });
  check({ action: "edit", title: "New title", expectedTitle: "Old title" });
  for (const action of ["inspect", "merge", "close"]) {
    check({ action });
  }
  check({ action: "ready", publishingSessionKey: "another" });
  check({ action: "edit", publishingSessionKey: "another" });
  expect(tool.description).toContain("- prepare_pr: continue an existing PR by pullRequestUrl.");
  expect(tool.description).not.toContain("Imported source publication is not available");
  const actionOnly = createGitHubPublishTool({
    publicationAvailable: false,
  });
  expect(Value.Check(actionOnly.parameters, { action: "edit" })).toBe(false);
  expect(Value.Check(actionOnly.parameters, prepare)).toBe(false);
});

it("keeps the definition short and delivers each procedure in the result that needs it", async () => {
  for (const [options, max] of [
    [{}, 800],
    [{ publicationAvailable: false }, 600],
    [{ observationOnly: true }, 300],
  ] as const) {
    expect(createGitHubPublishTool(options).description.length).toBeLessThanOrEqual(max);
  }
  const { callGateway, execute } = setup();
  const next = async (args: unknown) => {
    const [block] = (await execute(args)).content;
    return block?.type === "text" ? String(JSON.parse(block.text).next ?? "") : "";
  };
  const published = await execute({ title: "Change" });
  expect(published.details).toEqual(publication);
  expect(await next({ title: "Change" })).toContain(
    "retain requestId, finish the turn and await its result here; do not submit another publication",
  );
  callGateway.mockResolvedValue({ status: "failed", requestId: "r", error: "no" });
  expect(await next({ title: "Change" })).toBe("");
  callGateway.mockResolvedValue({
    headCommit: "a".repeat(40),
    custody: { kind: "bound_workspace" },
  });
  for (const [args, guidance] of [
    [{ action: "edit" }, "send this headCommit as expectedHeadCommit"],
    [{ action: "edit", title: "New", expectedTitle: "T" }, "read again with edit"],
    [{ action: "request_review" }, 'Only "@clawsweeper re-review" was posted'],
    [{ action: "inspect" }, "full operator write access, after review and required checks pass"],
    [{ action: "readiness" }, "never resubmit it"],
  ] as const) {
    expect(await next(args), args.action).toContain(guidance);
  }

  const pullRequest = {
    url: "https://github.com/example/repository/pull/1",
    repository: "example/repository",
    branch: "feature",
  };
  const state = {
    publishingSessionKey: caller.sessionKey,
    state: "open",
    headCommit: "a".repeat(40),
    mergeCommit: null,
    mergeable: true,
    mergeState: "clean",
  };
  const publishedReceipt = {
    ...pullRequest,
    status: "published",
    requestId: publication.requestId,
    headCommit: state.headCommit,
  };
  for (const [selector, target, expected] of [
    [{ pullRequestUrl: pullRequest.url }, { pullRequest }, "same pullRequestUrl without requestId"],
    [{}, { pullRequest }, "workspace PR without requestId"],
    [{}, { publication: publishedReceipt }, "publication.requestId as requestId"],
  ] as const) {
    callGateway.mockResolvedValue({ ...state, ...target });
    for (const action of ["inspect", "edit"]) {
      expect(await next({ action, ...selector })).toContain(expected);
    }
    if (!("pullRequestUrl" in selector)) {
      const child = await next({
        action: "inspect",
        publishingSessionKey: "agent:main:subagent:child",
      });
      expect(child).toContain(expected);
      expect(child).toContain("same publishingSessionKey");
    }
  }
});

it.each(["responseId", "turnId"] as const)(
  "scopes reused call IDs by %s and keeps replays stable across runs",
  async (identityField) => {
    const { callGateway, tool } = setup();
    const calls = ["First publication", "Second publication"].map((title, index) => {
      const toolCall = {
        type: "toolCall" as const,
        id: "github_publish_0",
        name: tool.name,
        arguments: { title },
      };
      return {
        toolCall,
        assistantMessage: makeAssistantMessageFixture({
          [identityField]: `turn-${index + 1}`,
          stopReason: "toolUse",
          content: [toolCall],
        }),
      };
    });
    const first = expectDefined(calls[0], "first assistant turn");
    for (const [index, context] of [...calls, first, first].entries()) {
      await withGatewayToolCallerIdentity(
        {
          ...caller,
          operationalRunInstance: {
            instanceId: "instance-1",
            runId: index === 3 ? "run-2" : "run-1",
          },
        },
        () =>
          runWithAgentToolExecutionContext(context, () =>
            tool.execute(context.toolCall.id, context.toolCall.arguments),
          ),
      );
    }

    const firstRequest = {
      sessionKey: caller.sessionKey,
      idempotencyKey: "turn-1:github_publish_0",
      title: "First publication",
    };
    expect(callGateway.mock.calls.map(([, params]) => params)).toEqual([
      firstRequest,
      { ...firstRequest, idempotencyKey: "turn-2:github_publish_0", title: "Second publication" },
      firstRequest,
      firstRequest,
    ]);
  },
);

it("bounds long provider request keys without losing replay identity", async () => {
  const { callGateway, tool } = setup();
  const personalRequest = vi
    .spyOn(gateway, "callAgentToolGatewayRequest")
    .mockResolvedValue(publication);
  const personalHandoff = vi
    .spyOn(handoff, "handoffSessionTool")
    .mockImplementation(async (input) => {
      await expectDefined(
        input.run,
        "personal handoff work",
      )({
        assertCurrent() {},
        signal: new AbortController().signal,
      });
      return jsonResult({ status: "started", async: true, message: "fixture handoff started" });
    });
  const responseId = `resp_${"a".repeat(50)}`;
  const id = `call_${"b".repeat(32)}|fc_${"c".repeat(50)}`;
  expect(`${responseId}:${id}`).toHaveLength(147);
  for (const [callId, publisher] of [
    [id, "personal"],
    [id, "personal"],
    [`${id.slice(0, -1)}0`, "personal"],
    [id, "shared"],
  ] as const) {
    const args = { publisher };
    const toolCall = { type: "toolCall" as const, id: callId, name: tool.name, arguments: args };
    await withGatewayToolCallerIdentity(caller, () =>
      runWithAgentToolExecutionContext(
        {
          toolCall,
          assistantMessage: makeAssistantMessageFixture({ responseId, content: [toolCall] }),
        },
        () => tool.execute(callId, args),
      ),
    );
  }
  const keys = personalRequest.mock.calls.map(([{ params }]) =>
    isRecord(params) ? params.idempotencyKey : undefined,
  );
  expect(personalHandoff.mock.calls.map(([input]) => input.toolCallId)).toEqual([
    id,
    id,
    `${id.slice(0, -1)}0`,
  ]);
  personalRequest.mockRestore();
  personalHandoff.mockRestore();
  expect(callGateway).toHaveBeenCalledWith("sessions.github.publish", {
    sessionKey: caller.sessionKey,
    selection: { source: "shared" },
    idempotencyKey: `${responseId}:${id}`,
  });
  for (const key of keys) {
    expect(String(key).length).toBeLessThanOrEqual(128);
  }
  expect(keys[0]).toBe(keys[1]);
  expect(keys[2]).not.toBe(keys[0]);
});

it.each([undefined, false, true])(
  "preserves the draft choice %s in bounded model intent",
  async (draft) => {
    const { callGateway, execute, tool } = setup();
    const args = { title: "Publish the fix", ...(draft !== undefined ? { draft } : {}) };
    const request = { action: "publish", ...args };
    expect(Value.Check(tool.parameters, request)).toBe(true);
    await execute(request, "tool-call-1");
    expect(callGateway).toHaveBeenCalledWith("sessions.github.publish", {
      sessionKey: caller.sessionKey,
      idempotencyKey: "tool-call-1",
      ...args,
    });
  },
);

it("explicitly selects shared publication without changing the default", async () => {
  const { callGateway, execute, tool } = setup();
  expect(Value.Check(tool.parameters, { publisher: "shared" })).toBe(true);
  expect(Value.Check(tool.parameters, { publisher: "personal" })).toBe(true);
  await execute({ publisher: "shared", title: "Publish the fix", body: "What changed" });
  expect(callGateway).toHaveBeenCalledWith("sessions.github.publish", {
    sessionKey: caller.sessionKey,
    idempotencyKey: "choice",
    selection: { source: "shared" },
    title: "Publish the fix",
    body: "What changed",
  });
});

it.each(["readiness", "edit", "create_issue"])(
  "rejects publisher on %s rather than ignoring the requested identity",
  async (action) => {
    const { callGateway, execute } = setup();
    await expect(execute({ action, publisher: "personal" })).rejects.toThrow(
      "publisher is accepted only with action publish",
    );
    expect(callGateway).not.toHaveBeenCalled();
  },
);

it("retains original receipt observation without offering or invoking authenticated actions", async () => {
  const { callGateway } = setup();
  const requestId = "a1111111-1111-4111-8111-111111111111";
  const receipt = {
    policy: { read: "admitted", write: "unknown" },
    custody: { kind: "qualified", source: "worktree" },
    target: { kind: "unknown", reason: "not-qualified" },
    request: { kind: "observed", selection: "exact", receipt: { status: "requested", requestId } },
    remedies: [{ kind: "observe_request", requestId }],
  };
  callGateway.mockResolvedValue(receipt);
  const tool = createGitHubPublishTool({ observationOnly: true });
  const execute = (args: unknown) =>
    withGatewayToolCallerIdentity(caller, () => tool.execute("observe", args));
  const observation = { action: "readiness", requestId };
  expect(Value.Check(tool.parameters, observation)).toBe(true);
  expect(Value.Check(tool.parameters, { action: "publish" })).toBe(false);
  expect(Value.Check(tool.parameters, {})).toBe(false);
  expect((await execute(observation)).details).toEqual(receipt);
  expect(callGateway).toHaveBeenCalledExactlyOnceWith("sessions.github.readiness", {
    ...caller,
    requestId,
  });
  await expect(execute({ action: "publish" })).rejects.toThrow("Only publication readiness");
  expect(callGateway).toHaveBeenCalledTimes(1);
});

it("names placeholder fields instead of blaming the host", async () => {
  const { callGateway, execute, tool } = setup();
  const readiness = tool.description.split("\n").find((line) => line.startsWith("- readiness:"));
  expect(readiness).toMatch(/only.*publishingSessionKey.*requestId/);
  const placeholders = { title: "x", body: "", workspacePath: "/tmp" };
  await expect(execute({ action: "readiness", ...placeholders })).rejects.toThrow(
    "workspacePath is accepted only with action publish. Send only the fields readiness needs",
  );
  await expect(execute({ action: "readiness", title: "x", body: "" })).rejects.toThrow(
    "remove title, body",
  );
  await expect(
    execute({ action: "inspect_pr", pullRequestUrl: "https://github.com/o/r/pull/1", body: "" }),
  ).rejects.toThrow("remove body");
  expect(callGateway).not.toHaveBeenCalled();
});

it("tells an unbound conversation how to publish, but not when reading a child", async () => {
  const { callGateway, execute } = setup();
  const unbound = {
    policy: { read: "admitted", write: "unknown" },
    custody: { kind: "unbound_workspace" },
    target: { kind: "unknown", reason: "not-qualified" },
    request: { kind: "none", selection: "current" },
    remedies: [],
  };
  callGateway.mockResolvedValue(unbound);
  const own = (await execute({ action: "readiness" })).details as { next?: string };
  expect(own.next).toContain("publish with workspacePath");
  const child = (await execute({ action: "readiness", publishingSessionKey: "agent:main:child" }))
    .details;
  expect(child).toEqual(unbound);
});
