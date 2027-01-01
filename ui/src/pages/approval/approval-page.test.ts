/* @vitest-environment jsdom */

import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ApprovalGetResult,
  ApprovalResolveResult,
  PendingApprovalSnapshot,
  ExecApprovalPresentation,
} from "../../../../packages/gateway-protocol/src/index.js";
import { LOGIN_APPROVAL_WARNING } from "../../../../src/infra/exec-approvals-core.ts";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import { i18n } from "../../i18n/index.ts";
import type { SolidBridgeElement } from "../../lib/solid-bridge.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import "./approval-page.tsx";

type TestApprovalPage = SolidBridgeElement<{ approvalId: string }>;

const execPresentation: ExecApprovalPresentation = {
  kind: "exec",
  commandText: "printf safe",
  allowedDecisions: ["allow-once", "deny"],
};

function pendingApproval(
  overrides: Partial<PendingApprovalSnapshot> = {},
): PendingApprovalSnapshot {
  return {
    id: "exec:approval-1",
    urlPath: "/approve/exec%3Aapproval-1",
    status: "pending",
    createdAtMs: 1_000,
    expiresAtMs: Date.now() + 60_000,
    presentation: { ...execPresentation },
    ...overrides,
  };
}

function terminal(status: "allowed" | "expired" = "allowed"): ApprovalResolveResult["approval"] {
  const base = { ...pendingApproval(), resolvedAtMs: 2_000 };
  return status === "allowed"
    ? { ...base, status, decision: "allow-once", reason: "user" }
    : { ...base, status, reason: "timeout" };
}

function watcherApproval(operation: "add" | "update"): PendingApprovalSnapshot {
  return pendingApproval({
    presentation: {
      ...execPresentation,
      streamProposal: { jobId: "watcher/alpha", name: "Build monitor", operation },
    },
  });
}

const get = (approval: ApprovalGetResult["approval"] = pendingApproval()): ApprovalGetResult => ({
  approval,
});
const allowed = (): ApprovalResolveResult => ({ applied: true, approval: terminal() });
const lookupRequest = (approval: ApprovalGetResult["approval"] = pendingApproval()) =>
  vi.fn(async () => get(approval));
const missingApprovalsScope = () =>
  new GatewayRequestError({ code: "FORBIDDEN", message: "missing scope: operator.approvals" });
function decisionRequest(
  result: ApprovalResolveResult | Promise<ApprovalResolveResult>,
  pending = pendingApproval(),
) {
  return vi.fn<GatewayRequestHandler>((method) =>
    Promise.resolve(method === "approval.get" ? get(pending) : result),
  );
}

async function queuedPage(
  fallback: GatewayRequestHandler = async () => get(),
  resolution?: ApprovalResolveResult,
) {
  const lookup = Promise.withResolvers<ApprovalGetResult>();
  const request = vi.fn(fallback).mockResolvedValueOnce(get()).mockReturnValueOnce(lookup.promise);
  if (resolution) {
    request.mockResolvedValueOnce(resolution);
  }
  const page = await createPage(request, operator());
  refresh();
  refresh();
  return { ...page, request, lookup };
}

async function createPage(
  request: GatewayRequestHandler,
  hello?: ApplicationGatewaySnapshot["hello"],
  approvalId = "exec:approval-1",
) {
  const { gateway, publish } = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client: { request } as GatewayBrowserClient,
      phase: "connected",
      hello:
        hello === undefined
          ? ({ auth: { role: "operator" } } as ApplicationGatewaySnapshot["hello"])
          : hello,
      assistantAgentId: "main",
      sessionKey: "main",
    }),
  );
  const source = {
    update(patch: Partial<ApplicationGatewaySnapshot>) {
      publish({ ...gateway.snapshot, ...patch });
    },
  };

  const page = document.createElement("openclaw-approval-page") as TestApprovalPage;
  const provider = createApplicationContextProvider({
    basePath: "",
    gateway,
  } as unknown as ApplicationContext);
  page.approvalId = approvalId;
  provider.append(page);
  document.body.append(provider);
  await settle(page);
  return { page, source };
}

function operator(scopes = ["operator.approvals"]): ApplicationGatewaySnapshot["hello"] {
  return { auth: { role: "operator", scopes } } as ApplicationGatewaySnapshot["hello"];
}

function decision(page: TestApprovalPage, value = "allow-once") {
  return page.querySelector<HTMLButtonElement>(`[data-decision="${value}"]`)!;
}

function text(page: TestApprovalPage, selector: string) {
  return page.querySelector(selector)?.textContent;
}

function busy(page: TestApprovalPage) {
  return page.querySelector(".approval-page__card")?.getAttribute("aria-busy");
}

it("shows only the matching private login directory and keeps denial and retry available", async () => {
  const presentation = {
    ...execPresentation,
    host: "node",
    nodeId: "node-east",
    agentId: "reports",
    warningText: LOGIN_APPROVAL_WARNING,
  };
  const pending = pendingApproval({ presentation });
  let evidence: string | undefined = "/work/report  dev ";
  const request = vi.fn<GatewayRequestHandler>(async (method) => {
    if (method === "approval.resolve") {
      return allowed();
    }
    if (method === "approval.get") {
      return evidence === undefined ? get(pending) : { ...get(pending), reviewEvidence: evidence };
    }
    throw new Error(method);
  });
  const { page } = await createPage(request, operator());
  await waitForSolid(() => expect(page.textContent).toContain("/work/report  dev "));
  expect(decision(page).disabled).toBe(false);
  expect(request.mock.calls.map(([method]) => method)).toEqual(["approval.get"]);
  for (evidence of [undefined, "", "  ", "/work/…[truncated]"]) {
    refresh();
    await settle(page, 4);
    expect(page.textContent).not.toContain("/work/");
    expect(decision(page)).toBeNull();
    expect(decision(page, "deny").disabled).toBe(false);
  }
  expect(request.mock.calls.every(([method]) => method === "approval.get")).toBe(true);
  evidence = "/work/prod";
  page.querySelector<HTMLButtonElement>(".approval-page__callout button")!.click();
  await waitForSolid(() => expect(page.textContent).toContain("/work/prod"));
  decision(page).click();
  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith("approval.resolve", {
      kind: "exec",
      id: pending.id,
      decision: "allow-once",
      reviewedOperation: "dynamic-login",
    }),
  );
  await waitForSolid(() => expect(page.textContent).not.toContain("/work/prod"));
});

const systemId = "system-agent:complete";
const systemHash = "b".repeat(64);
const systemPending = (proposalHash = systemHash) =>
  pendingApproval({
    id: systemId,
    urlPath: `/approve/${encodeURIComponent(systemId)}`,
    presentation: {
      kind: "system-agent",
      title: "Change",
      description: "Bounded summary",
      proposalHash,
      allowedDecisions: ["allow-once", "deny"],
    },
  });
function fullSystemRecord(description: string, overrides: Record<string, unknown> = {}) {
  return {
    id: systemId,
    approvalKind: "system-agent",
    createdAtMs: 1_000,
    expiresAtMs: Date.now() + 60_000,
    request: {
      title: "Change",
      description,
      command: "config set messages.responsePrefix value",
      proposalHash: systemHash,
    },
    ...overrides,
  };
}

it.each([
  ["an authorization refusal", missingApprovalsScope, "missing-scope", "Approval access required"],
  [
    "a timeout",
    () => new Error("gateway request timeout for approval.get"),
    "connection-error",
    null,
  ],
  [
    "a missing record",
    () =>
      new GatewayRequestError({
        code: "APPROVAL_NOT_FOUND",
        message: "approval not found",
        details: { reason: "APPROVAL_NOT_FOUND" },
      }),
    "unavailable",
    null,
  ],
] as const)(
  "shows a session-scoped viewer the outcome of %s",
  async (_label, failure, state, heading) => {
    const request = vi.fn<GatewayRequestHandler>(async () => {
      throw failure();
    });
    const { page } = await createPage(request, operator(["operator.write"]));
    await waitForSolid(() =>
      expect(page.querySelector(".approval-page")?.getAttribute("data-state")).toBe(state),
    );
    const retry = [...page.querySelectorAll("button")].find(
      (button) => button.textContent === i18n.t("approvalPage.retry"),
    );
    if (state === "connection-error") {
      expect(document.title).toContain(i18n.t("approvalPage.connectionErrorTitle"));
      expect(retry?.disabled).toBe(false);
      request.mockResolvedValueOnce(get());
      retry!.click();
      await waitForSolid(() =>
        expect(page.querySelector(".approval-page")?.getAttribute("data-state")).toBe("pending"),
      );
    } else if (state === "unavailable") {
      expect(document.title).toContain(i18n.t("approvalPage.unavailableTitle"));
    } else {
      expect(document.title).toContain(heading);
    }
    expect(page.textContent).not.toContain(
      state === "missing-scope" ? "printf" : "operator.approvals",
    );
  },
);

it("shows a session-scoped creator that a settled request is gone, not an access problem", async () => {
  vi.useFakeTimers();
  const request = vi.fn<GatewayRequestHandler>(async () => get());
  const { page } = await createPage(request, operator(["operator.write"]));
  expect(page.querySelector(".approval-page")?.getAttribute("data-state")).toBe("pending");
  request.mockRejectedValue(missingApprovalsScope());
  await vi.advanceTimersByTimeAsync(2_000);
  await settle(page);
  expect(page.querySelector(".approval-page")?.getAttribute("data-state")).toBe("unavailable");
  expect(document.title).toContain(i18n.t("approvalPage.unavailableTitle"));
});

it("lets a session-scoped creator read the full arguments of their participant's request", async () => {
  const id = "plugin:participant-write";
  const full = JSON.stringify({ path: "notes.txt", content: `BEGIN${"x".repeat(20_000)}END` });
  const pending = pendingApproval({
    id,
    presentation: {
      kind: "plugin",
      title: "Allow Carol to use write?",
      description: "Carol is a participant in this session.",
      detail: `${full.slice(0, 64)}…[truncated]`,
      severity: "warning",
      allowedDecisions: ["allow-once", "deny"],
    },
  });
  const request = vi.fn<GatewayRequestHandler>(async () => ({
    ...get(pending),
    reviewEvidence: full,
  }));
  const { page } = await createPage(request, operator(["operator.write"]), id);
  await waitForSolid(() => expect(text(page, "[data-plugin-review-evidence]")).toBe(full));
  expect(page.querySelector(".approval-page")?.getAttribute("data-state")).toBe("pending");
  expect(request.mock.calls[0]).toEqual([
    "approval.get",
    { id, includeParticipation: true, includeReviewEvidence: true },
  ]);
});

it.each(["pending", "failed"] as const)(
  "drops a creator-only preview and canDecide when the Gateway client is replaced and its lookup is %s",
  async (outcome) => {
    const id = "plugin:participant-write";
    const pending = pendingApproval({
      id,
      presentation: {
        kind: "plugin",
        title: "Allow Carol to use write?",
        description: "Carol is a participant in this session.",
        detail: '{"path":"creator-only.txt"}',
        severity: "warning",
        allowedDecisions: ["allow-once", "deny"],
      },
    });
    const first = vi.fn<GatewayRequestHandler>(async () => ({ ...get(pending), canDecide: true }));
    const { page, source } = await createPage(first, operator(["operator.read"]), id);
    await waitForSolid(() => expect(decision(page).disabled).toBe(false));
    expect(page.textContent).toContain("creator-only.txt");
    const lookup = Promise.withResolvers<ApprovalGetResult>();
    source.update({ client: createTestGatewayClient(() => lookup.promise) });
    if (outcome === "failed") {
      lookup.reject(new Error("temporary Gateway failure"));
    }
    await settle(page, 3);
    expect(page.textContent).not.toContain("creator-only.txt");
    expect(
      page.querySelector<HTMLButtonElement>('[data-decision="allow-once"]')?.disabled ?? true,
    ).toBe(true);
  },
);

it("renders complete plugin evidence from the same canonical request and retains ordinary actions", async () => {
  const id = "plugin:complete";
  const full = "  " + "x".repeat(20_000) + "\\u{202E}\u202E\r\nEND  ";
  const pending = pendingApproval({
    id,
    presentation: {
      kind: "plugin",
      title: "MCP approval",
      description: "Bounded summary",
      detail: "Legacy detail",
      severity: "warning",
      allowedDecisions: ["allow-once", "deny"],
    },
  });
  const request = vi.fn<GatewayRequestHandler>(async (method, params) => {
    if (method === "approval.get") {
      return {
        ...get(pending),
        ...(isRecord(params) && params.includeReviewEvidence ? { reviewEvidence: full } : {}),
      };
    }
    return {
      applied: true,
      approval: {
        ...pending,
        status: "allowed",
        resolvedAtMs: 2_000,
        decision: "allow-once",
        reason: "user",
      },
    };
  });
  const { page } = await createPage(request, operator(), id);
  await waitForSolid(() =>
    expect(text(page, "[data-plugin-review-evidence]")).toBe(
      "  " + "x".repeat(20_000) + "\\\\u{202E}\\u{202E}\\u{D}\nEND  ",
    ),
  );
  expect(decision(page).disabled).toBe(false);
  refresh();
  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith("approval.get", {
      id,
      includeParticipation: true,
      includeReviewEvidence: false,
    }),
  );
  expect(text(page, "[data-plugin-review-evidence]")).toContain("END  ");
  decision(page).click();
  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith("approval.resolve", {
      id,
      kind: "plugin",
      decision: "allow-once",
    }),
  );
  await waitForSolid(() => expect(page.querySelector("[data-plugin-review-evidence]")).toBeNull());
});

it("renders the exact complete pending system-agent evidence before canonical approval", async () => {
  const full = "  " + "x".repeat(700) + "\\u{202E}\u202E\r\nEND  ";
  const request = vi.fn<GatewayRequestHandler>(async (method) => {
    if (method === "approval.get") {
      return get(systemPending());
    }
    if (method === "openclaw.approval.list") {
      return [fullSystemRecord(full)];
    }
    return {
      applied: true,
      approval: {
        ...systemPending(),
        status: "allowed",
        resolvedAtMs: 2_000,
        decision: "allow-once",
        reason: "user",
      },
    };
  });
  const { page } = await createPage(request, operator(), systemId);
  await waitForSolid(() =>
    expect(text(page, "[data-system-agent-evidence]")).toBe(
      "  " + "x".repeat(700) + "\\u{202E}\\u202e\\u000d\nEND  ",
    ),
  );
  expect(decision(page).disabled).toBe(false);
  decision(page).click();
  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith("approval.resolve", {
      id: systemId,
      kind: "system-agent",
      decision: "allow-once",
    }),
  );
  await waitForSolid(() => expect(page.querySelector("[data-system-agent-evidence]")).toBeNull());
});

it("renders configuration JSON without adding backslash escapes", async () => {
  const value = { command: "C:\\tools\\runner.exe", args: ["--token", "<redacted>"] };
  const full = `set config mcp.servers.docs to ${JSON.stringify(value)}`;
  const request = vi.fn<GatewayRequestHandler>(async (method) =>
    method === "openclaw.approval.list" ? [fullSystemRecord(full)] : get(systemPending()),
  );
  const { page } = await createPage(request, operator(), systemId);
  await waitForSolid(() => expect(text(page, "[data-system-agent-evidence]")).toBe(full));
  const rendered = text(page, "[data-system-agent-evidence]") ?? "";
  expect(JSON.parse(rendered.slice("set config mcp.servers.docs to ".length))).toEqual(value);
  expect(decision(page).disabled).toBe(false);
});

it.each(["missing", "id", "kind", "hash", "denied"] as const)(
  "keeps denial available when complete evidence is %s",
  async (problem) => {
    const request = vi.fn<GatewayRequestHandler>(async (method) => {
      if (method === "approval.get") {
        return get(systemPending());
      }
      if (method === "openclaw.approval.list") {
        if (problem === "denied") {
          throw new Error("not authorized");
        }
        if (problem === "missing") {
          return [];
        }
        const record = fullSystemRecord("MUST NOT RENDER");
        if (problem === "id") {
          record.id = "system-agent:other";
        }
        if (problem === "kind") {
          record.approvalKind = "plugin";
        }
        if (problem === "hash") {
          record.request.proposalHash = "c".repeat(64);
        }
        return [record];
      }
      return {
        applied: true,
        approval: {
          ...systemPending(),
          status: "denied",
          resolvedAtMs: 2_000,
          decision: "deny",
          reason: "user",
        },
      };
    });
    const { page } = await createPage(request, operator(), systemId);
    await waitForSolid(() => expect(page.textContent).toContain("Complete request unavailable"));
    expect(page.textContent).not.toContain("MUST NOT RENDER");
    expect(decision(page).disabled).toBe(true);
    expect(decision(page, "deny").disabled).toBe(false);
    decision(page, "deny").click();
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("approval.resolve", {
        id: systemId,
        kind: "system-agent",
        decision: "deny",
      }),
    );
  },
);

it("ignores complete evidence from an obsolete approval lookup", async () => {
  const held = Promise.withResolvers<unknown>();
  const request = vi.fn<GatewayRequestHandler>(async (method, params) => {
    if (method === "openclaw.approval.list") {
      return held.promise;
    }
    return get((params as { id: string }).id === systemId ? systemPending() : pendingApproval());
  });
  const { page } = await createPage(request, operator(), systemId);
  await waitForSolid(() => expect(request).toHaveBeenCalledWith("openclaw.approval.list", {}));
  page.approvalId = "exec:approval-1";
  await waitForSolid(() => expect(text(page, ".approval-page__preview")).toBe("printf safe"));
  held.resolve([fullSystemRecord("OBSOLETE EVIDENCE")]);
  await settle(page, 3);
  expect(page.textContent).not.toContain("OBSOLETE EVIDENCE");
  expect(page.querySelector("[data-system-agent-evidence]")).toBeNull();
});

it("retains complete evidence and Allow during a delayed same-proposal poll", async () => {
  vi.useFakeTimers();
  const held = Promise.withResolvers<unknown>();
  let listCalls = 0;
  const request = vi.fn<GatewayRequestHandler>(async (method) => {
    if (method === "approval.get") {
      return get(systemPending());
    }
    if (method === "openclaw.approval.list") {
      listCalls += 1;
      return listCalls === 2 ? held.promise : [fullSystemRecord("COMPLETE EVIDENCE")];
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const { page } = await createPage(request, operator(), systemId);
  await waitForSolid(() =>
    expect(text(page, "[data-system-agent-evidence]")).toBe("COMPLETE EVIDENCE"),
  );
  const evidence = page.querySelector("[data-system-agent-evidence]");
  const allow = decision(page);
  await vi.advanceTimersByTimeAsync(2_000);
  await settle(page, 3);
  expect(listCalls).toBe(2);
  expect(page.querySelector("[data-system-agent-evidence]")).toBe(evidence);
  expect(evidence?.textContent).toBe("COMPLETE EVIDENCE");
  expect(decision(page)).toBe(allow);
  expect(allow.disabled).toBe(false);
  held.resolve([fullSystemRecord("COMPLETE EVIDENCE")]);
  await settle(page, 3);
  expect(page.querySelector("[data-system-agent-evidence]")).toBe(evidence);
  expect(allow.disabled).toBe(false);
});

it.each(["missing", "denied"] as const)(
  "retires retained evidence when the refreshed complete request is %s",
  async (outcome) => {
    const held = Promise.withResolvers<unknown>();
    let listCalls = 0;
    const request = vi.fn<GatewayRequestHandler>(async (method) => {
      if (method === "approval.get") {
        return get(systemPending());
      }
      if (method === "openclaw.approval.list") {
        return ++listCalls === 1 ? [fullSystemRecord("OLD EVIDENCE")] : held.promise;
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    const { page } = await createPage(request, operator(), systemId);
    await waitForSolid(() =>
      expect(text(page, "[data-system-agent-evidence]")).toBe("OLD EVIDENCE"),
    );
    refresh();
    await settle(page, 3);
    expect(decision(page).disabled).toBe(false);
    if (outcome === "denied") {
      held.reject(new Error("not authorized"));
    } else {
      held.resolve([]);
    }
    await waitForSolid(() => expect(page.textContent).toContain("Complete request unavailable"));
    expect(page.querySelector("[data-system-agent-evidence]")).toBeNull();
    expect(decision(page).disabled).toBe(true);
    expect(decision(page, "deny").disabled).toBe(false);
  },
);

it.each(["hash", "kind", "terminal"] as const)(
  "invalidates complete evidence when the canonical proposal %s changes",
  async (change) => {
    const held = Promise.withResolvers<unknown>();
    let current: ApprovalGetResult["approval"] = systemPending();
    let listCalls = 0;
    const request = vi.fn<GatewayRequestHandler>(async (method) => {
      if (method === "approval.get") {
        return get(current);
      }
      if (method === "openclaw.approval.list") {
        return ++listCalls === 1 ? [fullSystemRecord("OLD EVIDENCE")] : held.promise;
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    const { page } = await createPage(request, operator(), systemId);
    await waitForSolid(() =>
      expect(text(page, "[data-system-agent-evidence]")).toBe("OLD EVIDENCE"),
    );
    const nextHash = "c".repeat(64);
    if (change === "hash") {
      current = systemPending(nextHash);
    } else if (change === "kind") {
      current = pendingApproval({ id: systemId });
    } else {
      current = { ...systemPending(), status: "expired", resolvedAtMs: 2_000, reason: "timeout" };
    }
    refresh();
    await waitForSolid(() => expect(page.querySelector("[data-system-agent-evidence]")).toBeNull());
    expect(page.textContent).not.toContain("OLD EVIDENCE");
    if (change === "hash") {
      expect(decision(page).disabled).toBe(true);
      held.resolve([
        fullSystemRecord("NEW EVIDENCE", {
          request: { ...fullSystemRecord("NEW EVIDENCE").request, proposalHash: nextHash },
        }),
      ]);
      await waitForSolid(() =>
        expect(text(page, "[data-system-agent-evidence]")).toBe("NEW EVIDENCE"),
      );
      expect(decision(page).disabled).toBe(false);
    } else {
      expect(listCalls).toBe(1);
      if (change === "terminal") {
        expect(page.querySelectorAll("[data-decision]")).toHaveLength(0);
      }
    }
  },
);

it.each(["id", "client", "access", "grant", "disconnect", "decision"] as const)(
  "does not publish a retained evidence refresh after %s retirement",
  async (change) => {
    const held = Promise.withResolvers<unknown>();
    let listCalls = 0;
    let scoped = true;
    const request = vi.fn<GatewayRequestHandler>(async (method, params) => {
      if (!scoped && method !== "approval.resolve") {
        throw missingApprovalsScope();
      }
      if (method === "approval.get") {
        return get(
          isRecord(params) && params.id === systemId ? systemPending() : pendingApproval(),
        );
      }
      if (method === "openclaw.approval.list") {
        return ++listCalls === 1 ? [fullSystemRecord("OLD EVIDENCE")] : held.promise;
      }
      return {
        applied: true,
        approval: {
          ...systemPending(),
          status: "denied",
          resolvedAtMs: 2_000,
          decision: "deny",
          reason: "user",
        },
      };
    });
    const { page, source } = await createPage(request, operator(), systemId);
    await waitForSolid(() =>
      expect(text(page, "[data-system-agent-evidence]")).toBe("OLD EVIDENCE"),
    );
    refresh();
    await settle(page, 3);
    expect(listCalls).toBe(2);
    if (change === "id") {
      page.approvalId = "exec:approval-1";
    } else if (change === "client") {
      source.update({
        client: createTestGatewayClient(async () => get(pendingApproval({ id: systemId }))),
      });
    } else if (change === "access") {
      scoped = false;
      source.update({ hello: operator([]) });
    } else if (change === "grant") {
      source.update({ hello: null });
    } else if (change === "disconnect") {
      source.update({ phase: "reconnecting" });
    } else {
      decision(page, "deny").click();
    }
    await waitForSolid(() => expect(page.querySelector("[data-system-agent-evidence]")).toBeNull());
    held.resolve([fullSystemRecord("STALE EVIDENCE")]);
    await settle(page, 3);
    expect(page.textContent).not.toContain("OLD EVIDENCE");
    expect(page.textContent).not.toContain("STALE EVIDENCE");
  },
);

function refresh(visibility = visibilityState) {
  visibilityState = visibility;
  document.dispatchEvent(new Event("visibilitychange"));
}

function expectRedacted(page: TestApprovalPage, state: string) {
  expect(page.querySelector(".approval-page")?.getAttribute("data-state")).toBe(state);
  expect(page.querySelector(".approval-page__preview")).toBeNull();
  expect(page.querySelectorAll("[data-decision]")).toHaveLength(0);
}

function expectReviewOnly(page: TestApprovalPage) {
  expect(text(page, ".approval-page__preview")).toBe("printf safe");
  expect(decision(page).disabled).toBe(true);
}

async function settle(page: TestApprovalPage, rounds = 1) {
  for (let round = 0; round < rounds; round++) {
    await Promise.resolve();
    await Promise.resolve();
    await page.updateComplete;
  }
}

let visibilityState: DocumentVisibilityState;

beforeEach(async () => {
  await i18n.setLocale("en");
  visibilityState = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibilityState);
});

afterEach(async () => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await i18n.setLocale("en");
});

it("offers the Control UI beneath an unavailable approval with the shared status identity", async () => {
  const { page } = await createPage(async () => ({ approval: { id: "exec:approval-1" } }));
  await waitForSolid(() => expect(text(page, "h1")).toBe("Couldn’t load approval"));
  expectRedacted(page, "unavailable");
  expect(text(page, ".gateway-connection-view__description")).toBe(
    "Check the approval link and your access. Choose Open OpenClaw to go to chat.",
  );
  const status = page.querySelector('[role="alert"]')!;
  const link = status.querySelector<HTMLAnchorElement>("a.btn.primary")!;
  expect(link?.textContent).toBe("Open OpenClaw");
  expect(link.getAttribute("href")).toBe("/chat");
  expect(status.querySelector("p")!.compareDocumentPosition(link)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  expect(page.querySelector('svg[role="img"]')?.getAttribute("aria-label")).toBe("OpenClaw");
  expect(status.querySelector('[data-pose="error"]')?.getAttribute("aria-hidden")).toBe("true");
});

it.each([
  ["denied", new Error("request timed out"), null],
  ["pending", new Error("request timed out"), "Your decision wasn’t saved. Choose again."],
  [
    "pending",
    new GatewayRequestError({ code: "INVALID_REQUEST", message: "Update this app to decide." }),
    "Update this app to decide.",
  ],
] as const)(
  "reads the record back at once when a decision fails: %s, %s",
  async (status, failure, reason) => {
    const recorded: ApprovalGetResult["approval"] =
      status === "pending"
        ? pendingApproval()
        : {
            ...pendingApproval(),
            status,
            decision: "deny",
            reason: "user",
            resolvedAtMs: 2_000,
          };
    let sent = false;
    const request = vi.fn<GatewayRequestHandler>(async (method) => {
      if (method === "approval.resolve") {
        sent = true;
        throw failure;
      }
      return get(sent ? recorded : pendingApproval());
    });
    const { page } = await createPage(request);
    decision(page).click();
    await waitForSolid(() => {
      expect(request.mock.calls.filter(([method]) => method === "approval.get")).toHaveLength(2);
      expect(busy(page)).toBe("false");
    });
    expect(page.querySelector('[role="alert"]')?.textContent?.trim() ?? null).toBe(reason);
    if (status === "pending") {
      expect(decision(page).disabled).toBe(false);
    } else {
      expect(text(page, "h1")).toBe("Denied");
    }
    expect(request.mock.calls.filter(([method]) => method === "approval.resolve")).toHaveLength(1);
  },
);

it.each([
  ["lost answer", "allowed", new Error("request timed out"), null],
  [
    "lost answer",
    "pending",
    new Error("request timed out"),
    "Your decision wasn’t saved. Choose again.",
  ],
  [
    "refusal",
    "pending",
    new GatewayRequestError({ code: "INVALID_REQUEST", message: "Update this app to decide." }),
    "Update this app to decide.",
  ],
] as const)(
  "calls a %s unknown until trying again finds the approval %s",
  async (_name, status, failure, reason) => {
    let readable = true;
    let decided = false;
    const request = vi.fn<GatewayRequestHandler>(async (method) => {
      if (method === "approval.resolve") {
        readable = false;
        decided = true;
        throw failure;
      }
      if (!readable) {
        throw new Error("Gateway failure");
      }
      return get(decided && status === "allowed" ? terminal() : pendingApproval());
    });
    const { page } = await createPage(request);
    decision(page).click();
    await waitForSolid(() => expect(busy(page)).toBe("false"));
    const alerts = () =>
      [...page.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent?.trim());
    expect(alerts()).toEqual([
      expect.stringContaining("Disconnected"),
      "Couldn’t check whether your decision was saved.",
    ]);
    expect(decision(page).disabled).toBe(true);
    readable = true;
    [...page.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === "Try again")!
      .click();
    await waitForSolid(() => expect(alerts()).toEqual(reason ? [reason] : []));
    if (status === "allowed") {
      expect(text(page, "h1")).toBe("Approved");
    }
    expect(request.mock.calls.filter(([method]) => method === "approval.resolve")).toHaveLength(1);
  },
);

it("lets people try again within thirty seconds when the record never arrives", async () => {
  vi.useFakeTimers();
  let decided = false;
  const request = vi.fn(
    (method: string, _params?: unknown, options?: { timeoutMs?: number | null }) => {
      if (method === "approval.resolve") {
        decided = true;
        return Promise.reject(new Error("request timed out"));
      }
      return decided
        ? new Promise((_resolve, reject) => {
            if (options?.timeoutMs) {
              setTimeout(() => reject(new Error("request timed out")), options.timeoutMs);
            }
          })
        : Promise.resolve(get());
    },
  );
  const { page } = await createPage(request as unknown as GatewayRequestHandler);
  decision(page).click();
  await vi.advanceTimersByTimeAsync(30_000);
  await settle(page, 3);
  const retry = [...page.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Try again",
  );
  expect(retry?.disabled).toBe(false);
  expect(decision(page).disabled).toBe(true);
  expect(page.textContent).toContain("Couldn’t check whether your decision was saved.");
  expect(request.mock.calls.filter(([method]) => method === "approval.resolve")).toHaveLength(1);
});

it("calls a decision unknown while the connection is lost", async () => {
  const held = Promise.withResolvers<ApprovalResolveResult>();
  const { page, source } = await createPage(decisionRequest(held.promise));
  decision(page).click();
  await waitForSolid(() => expect(busy(page)).toBe("true"));
  source.update({ phase: "reconnecting" });
  held.reject(new Error("gateway closed (1006)"));
  await settle(page, 3);
  expect(page.textContent).not.toContain("wasn’t saved");
  expect(page.textContent).toContain("Couldn’t check whether your decision was saved.");
  source.update({ phase: "connected" });
  await waitForSolid(() =>
    expect(text(page, '[role="alert"]')).toBe("Your decision wasn’t saved. Choose again."),
  );
});

it.each(["success", "failure"] as const)(
  "shows a held decision once and settles its %s feedback",
  async (outcome) => {
    const held = Promise.withResolvers<ApprovalResolveResult>();
    const request = decisionRequest(held.promise);
    const { page } = await createPage(request);
    decision(page).click();
    decision(page, "deny").click();
    expect(request.mock.calls.filter(([method]) => method === "approval.resolve")).toHaveLength(1);
    expect(request).toHaveBeenCalledWith("approval.resolve", {
      id: "exec:approval-1",
      kind: "exec",
      decision: "allow-once",
    });
    await waitForSolid(() => {
      expect(decision(page).disabled).toBe(true);
      expect(decision(page).textContent).toContain("Recording");
      expect(busy(page)).toBe("true");
    });
    if (outcome === "success") {
      held.resolve(allowed());
      await waitForSolid(() => expect(text(page, "h1")).toBe("Approved here"));
    } else {
      held.reject(new Error("Synthetic resolution failure"));
      await waitForSolid(() => {
        expect(text(page, '[role="alert"]')).toBe("Your decision wasn’t saved. Choose again.");
        expect(decision(page).disabled).toBe(false);
        expect(decision(page).textContent).not.toContain("Recording");
      });
    }
    expect(busy(page)).toBe("false");
  },
);

it.each([
  [false, ["operator.approvals"]],
  [true, ["operator.read", "operator.write"]],
] as const)(
  "honors canDecide %s from the Gateway for a creator-only request (scopes %j)",
  async (canDecide, scopes) => {
    const request = vi.fn<GatewayRequestHandler>((method) =>
      Promise.resolve(method === "approval.get" ? { ...get(), canDecide } : allowed()),
    );
    const { page } = await createPage(request, operator([...scopes]));
    await waitForSolid(() => expect(decision(page).disabled).toBe(!canDecide));
    expect(decision(page, "deny").disabled).toBe(!canDecide);
    const creatorOnly = i18n.t("approvalPage.creatorOnlyDecision");
    expect(page.textContent?.includes(creatorOnly)).toBe(!canDecide);
    decision(page).disabled = false;
    decision(page).click();
    await settle(page);
    expect(request.mock.calls.filter(([method]) => method === "approval.resolve")).toHaveLength(
      canDecide ? 1 : 0,
    );
  },
);

it.each(["id", "connection", "grant"] as const)(
  "retires a held decision when its %s changes",
  async (change) => {
    const held = Promise.withResolvers<ApprovalResolveResult>();
    let current = pendingApproval();
    const request = vi.fn((method: string): Promise<unknown> =>
      method === "approval.get" ? Promise.resolve(get(current)) : held.promise,
    );
    const { page, source } = await createPage(request);
    decision(page).click();
    await waitForSolid(() => expect(decision(page).textContent).toContain("Recording"));
    if (change === "grant") {
      source.update({ hello: null });
    } else {
      current = pendingApproval({
        id: change === "id" ? "exec:approval-2" : current.id,
        presentation: { ...execPresentation, commandText: "printf replacement" },
      });
    }
    if (change === "id") {
      page.approvalId = current.id;
    } else if (change === "connection") {
      source.update({ phase: "stopped" });
      source.update({ phase: "connected" });
    }
    const preview = change === "grant" ? "printf safe" : "printf replacement";
    await waitForSolid(() => {
      expect(text(page, ".approval-page__preview")).toBe(preview);
      expect(decision(page).disabled).toBe(change === "grant");
      expect(decision(page).textContent).not.toContain("Recording");
    });
    if (change === "grant") {
      expectReviewOnly(page);
    }
    held.resolve(allowed());
    await settle(page);
    expect(text(page, ".approval-page__preview")).toBe(preview);
    expect(decision(page).disabled).toBe(change === "grant");
    expect(text(page, "h1")).not.toBe("Approved here");
    expect(request.mock.calls.filter(([method]) => method === "approval.resolve")).toHaveLength(1);
  },
);

it.each(["exec", "plugin"] as const)(
  "shows the %s approval scope before a decision",
  async (kind) => {
    const presentation: PendingApprovalSnapshot["presentation"] =
      kind === "exec"
        ? {
            ...execPresentation,
            scope: {
              kind: "standing-grant",
              automation: "Nightly workspace check",
              command: "printf safe",
              expiresInDays: 14,
            },
          }
        : {
            kind,
            title: "Plugin command",
            description: "Run a command",
            severity: "warning",
            allowedDecisions: ["allow-once", "deny"],
            scope: {
              kind: "payment",
              amount: "12.34",
              currency: "USD",
              target: "Synthetic vendor",
            },
          };
    const { page } = await createPage(lookupRequest(pendingApproval({ presentation })));
    expect(page.textContent).toContain(
      kind === "exec"
        ? 'Always allow runs this exact command for "Nightly workspace check" without asking, for 14 days (revocable)'
        : "Pays 12.34 USD to Synthetic vendor",
    );
  },
);

it.each([
  ["add", "allow", "Start watching"],
  ["update", "allow", "Save watcher change"],
  ["update", "deny", "It did not stop or change the existing watcher"],
  [null, "deny", "This request is closed. It didn’t approve the action."],
  ["add", "timeout", "This proposal did not create a watcher"],
  [null, "timeout", "This approval request expired without a recorded decision."],
] as const)(
  "presents %s / %s without overstating execution",
  async (operation, outcome, expected) => {
    const pending = operation ? watcherApproval(operation) : pendingApproval();
    const resolved: ApprovalGetResult["approval"] =
      outcome === "deny"
        ? { ...pending, status: "denied", decision: "deny", reason: "user", resolvedAtMs: 2_000 }
        : {
            ...terminal(outcome === "allow" ? "allowed" : "expired"),
            presentation: pending.presentation,
          };
    const request =
      outcome === "deny"
        ? lookupRequest(resolved)
        : decisionRequest({ applied: outcome === "allow", approval: resolved }, pending);
    const { page } = await createPage(request);
    await settle(page);
    if (outcome === "allow") {
      expect(text(page, "h1")).toContain("Build monitor");
      expect(page.textContent).toContain("after you leave this session, until stopped");
      expect(page.textContent).toContain("restart automatically");
      expect(decision(page, "deny").textContent?.trim()).toBe("Cancel");
      expect(decision(page).textContent?.trim()).toBe(expected);
    }
    if (outcome !== "deny") {
      decision(page).click();
      await waitForSolid(() =>
        expect(text(page, "h1")).toBe(outcome === "allow" ? "Approved here" : "Expired"),
      );
    }
    if (outcome === "allow") {
      expect(text(page, ".approval-page__heading p")).toContain(
        "Approval alone does not confirm that the change was saved or the watcher started",
      );
    } else {
      expect(page.textContent).toContain(expected);
      expect(page.querySelectorAll("[data-decision]")).toHaveLength(0);
      if (outcome === "timeout") {
        expect(page.textContent).not.toContain("A decision was already recorded");
      }
    }
  },
);

it.each(["expired", "cancelled"] as const)(
  "does not claim a recorded decision for %s requests",
  async (status) => {
    const base = { ...pendingApproval(), expiresAtMs: 2_000, resolvedAtMs: 2_000 };
    const approval: ApprovalGetResult["approval"] =
      status === "expired"
        ? { ...base, status, reason: "timeout" }
        : { ...base, status, reason: "run-aborted" };
    const request = lookupRequest(approval);
    const { page } = await createPage(request);
    expect(text(page, ".approval-page__terminal")).toBe("You can close this page.");
    expect(page.querySelectorAll("[data-decision]")).toHaveLength(0);
    expect(request.mock.calls).toEqual([
      [
        "approval.get",
        { id: approval.id, includeParticipation: true, includeReviewEvidence: true },
      ],
    ]);
  },
);

it.each(["anonymous", "ungranted", "revoked", "disconnected"])(
  "enforces approval visibility and decision authority for %s",
  async (access) => {
    let scoped = access !== "ungranted";
    const request = vi.fn(async () => {
      if (!scoped) {
        throw missingApprovalsScope();
      }
      return get();
    });
    const { page, source } = await createPage(
      request,
      access === "anonymous" ? null : operator(access === "ungranted" ? [] : undefined),
    );
    if (access !== "ungranted") {
      const action = decision(page);
      expect(text(page, ".approval-page__preview")).toBe("printf safe");
      if (access !== "anonymous") {
        scoped = access === "disconnected";
        source.update(
          access === "disconnected"
            ? { phase: "stopped", client: null, hello: operator(["operator.read"]) }
            : { hello: operator(["operator.read"]) },
        );
      }
      action.click();
      await settle(page);
    }
    if (access === "anonymous") {
      expectReviewOnly(page);
    } else {
      expectRedacted(page, access === "disconnected" ? "connection-error" : "missing-scope");
      expect(page.textContent).not.toContain("printf safe");
      if (access === "ungranted") {
        expect(text(page, '[role="alert"]')).toContain("operator.approvals");
      }
    }
    const lookup = [
      "approval.get",
      { id: "exec:approval-1", includeParticipation: true, includeReviewEvidence: true },
    ];
    expect(request.mock.calls).toEqual(access === "revoked" ? [lookup, lookup] : [lookup]);
  },
);

it.each(["access", "connection"])("rejects stale lookups after %s is restored", async (change) => {
  const stale = Promise.withResolvers<ApprovalGetResult>();
  const request = vi.fn().mockReturnValueOnce(stale.promise);
  if (change === "access") {
    request.mockRejectedValueOnce(missingApprovalsScope());
  }
  request.mockResolvedValueOnce(get(terminal()));
  const { page, source } = await createPage(request, operator());
  if (change === "access") {
    source.update({ hello: operator(["operator.read"]) });
    source.update({ hello: operator() });
  } else {
    source.update({ phase: "reconnecting" });
    source.update({ phase: "connected" });
  }
  await waitForSolid(() => expect(text(page, "h1")).toBe("Approved"));
  stale.resolve(get());
  await settle(page);
  expect(request).toHaveBeenCalledTimes(change === "access" ? 3 : 2);
  expect(text(page, "h1")).toBe("Approved");
  expect(page.querySelectorAll("[data-decision]")).toHaveLength(0);
});

it.each([false, true])("polls only while visible (failed=%s)", async (failed) => {
  vi.useFakeTimers();
  const request = lookupRequest();
  if (failed) {
    request.mockResolvedValueOnce(get()).mockRejectedValue(new Error("Gateway failure"));
  }
  const { page } = await createPage(request);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2_000);
  await settle(page);
  expect(request).toHaveBeenCalledTimes(2);
  const alert = page.querySelector(".approval-page__callout");
  if (failed) {
    expect(alert).not.toBeNull();
    expect(decision(page).disabled).toBe(true);
  }
  await vi.advanceTimersByTimeAsync(2_000);
  await settle(page);
  expect(request).toHaveBeenCalledTimes(3);
  expect(page.querySelector(".approval-page__callout")).toBe(alert);
  refresh("hidden");
  await vi.advanceTimersByTimeAsync(4_000);
  expect(request).toHaveBeenCalledTimes(3);
  refresh("visible");
  await settle(page);
  expect(request).toHaveBeenCalledTimes(4);
});

it.each(["id", "client"])(
  "retires old actions and queued lookups when the %s changes",
  async (change) => {
    const { page, source, request, lookup } = await queuedPage(async (method, params) => {
      if (method !== "approval.get" || !isRecord(params) || typeof params.id !== "string") {
        throw new Error("Expected an approval ID");
      }
      return get(pendingApproval({ id: params.id }));
    });
    const oldDecision = decision(page);
    if (change === "id") {
      page.approvalId = "exec:approval-2";
      page.approvalId = "exec:approval-3";
      oldDecision.click();
    } else {
      source.update({ client: createTestGatewayClient(request) });
    }
    await settle(page);
    expect(request.mock.calls).toEqual([
      [
        "approval.get",
        { id: "exec:approval-1", includeParticipation: true, includeReviewEvidence: true },
      ],
      [
        "approval.get",
        { id: "exec:approval-1", includeParticipation: true, includeReviewEvidence: true },
      ],
      [
        "approval.get",
        {
          id: change === "id" ? "exec:approval-3" : "exec:approval-1",
          includeParticipation: true,
          includeReviewEvidence: true,
        },
      ],
    ]);
    lookup.resolve(get());
    await settle(page, 2);
    expect(request).toHaveBeenCalledTimes(3);
    expect(text(page, ".approval-page__preview")).toBe("printf safe");
    expect(decision(page).disabled).toBe(false);
  },
);

it.each(["hidden", "expired", "failed"])(
  "runs the queued follow-up only when a poll would run after %s",
  async (outcome) => {
    const { page, request, lookup } = await queuedPage();
    for (let cycle = 0; cycle < 5; cycle += 1) {
      refresh("hidden");
      refresh("visible");
    }
    expect(request).toHaveBeenCalledTimes(2);
    if (outcome === "failed") {
      lookup.reject(new Error("temporary Gateway failure"));
    } else {
      if (outcome === "hidden") {
        refresh("hidden");
      }
      lookup.resolve(get(outcome === "expired" ? terminal("expired") : pendingApproval()));
    }
    await settle(page, 2);
    expect(request).toHaveBeenCalledTimes(outcome === "failed" ? 3 : 2);
  },
);

it("formats approval times in the selected locale", async () => {
  await i18n.setLocale("de");
  const approval = pendingApproval();
  const { page } = await createPage(lookupRequest(approval));
  expect(text(page, "time")?.trim()).toBe(
    new Date(approval.expiresAtMs).toLocaleString("de", {
      dateStyle: "medium",
      timeStyle: "short",
    }),
  );
});

it.each(["applied", "reconciled"] as const)(
  "retires a queued lookup when a decision is %s",
  async (outcome) => {
    const { page, request, lookup } = await queuedPage(
      async () => get(terminal("expired")),
      allowed(),
    );
    decision(page, outcome === "applied" ? "allow-once" : "deny").click();
    const title = outcome === "applied" ? "Approved here" : "Expired";
    await waitForSolid(() => expect(text(page, "h1")).toBe(title));
    const calls = outcome === "applied" ? 3 : 4;
    lookup.resolve(get());
    await settle(page, 2);
    expect(request).toHaveBeenCalledTimes(calls);
    expect(text(page, "h1")).toBe(title);
    expect(page.querySelectorAll("[data-decision]")).toHaveLength(0);
  },
);

it.each([false, true])(
  "shows Retry progress and preserves context (join background=%s)",
  async (join) => {
    const lookup = Promise.withResolvers<ApprovalGetResult>();
    const followUp = Promise.withResolvers<ApprovalGetResult>();
    const request = vi
      .fn()
      .mockResolvedValueOnce(get())
      .mockRejectedValueOnce(new Error("temporary Gateway failure"))
      .mockReturnValueOnce(lookup.promise)
      .mockReturnValueOnce(followUp.promise);
    const { page } = await createPage(request);
    refresh();
    await waitForSolid(() => expect(page.querySelector(".approval-page__callout")).not.toBeNull());
    if (join) {
      refresh();
      await settle(page);
    }
    const retry = page.querySelector<HTMLButtonElement>(".approval-page__callout button")!;
    expect(retry.disabled).toBe(false);
    expect(busy(page)).toBe("false");
    retry.click();
    await waitForSolid(() => {
      expect(retry.disabled).toBe(true);
      expect(busy(page)).toBe("true");
      expect(text(page, ".approval-page__preview")).toBe("printf safe");
      expect(decision(page).disabled).toBe(true);
    });
    expect(request).toHaveBeenCalledTimes(3);
    lookup.resolve(get());
    await waitForSolid(() => {
      expect(request).toHaveBeenCalledTimes(join ? 4 : 3);
      expect(busy(page)).toBe("false");
      expect(page.querySelector(".approval-page__callout")).toBeNull();
    });
    followUp.resolve(get());
    await settle(page);
    expect(request).toHaveBeenCalledTimes(join ? 4 : 3);
    expect(decision(page).disabled).toBe(false);
  },
);
