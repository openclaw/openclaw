import { expect, it, vi } from "vitest";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";
import {
  createCoreGatewayMethodDescriptors,
  STARTUP_UNAVAILABLE_GATEWAY_METHODS,
} from "./methods/core-method-policy.js";
import { listGatewayMethods } from "./server-methods-list.js";
import { LEGACY_ADVERTISED_GATEWAY_METHODS } from "./server-methods-list.test-fixtures.js";
import { sendAuthorizationRequest } from "./server-methods.authorization.test-support.js";
import { coreGatewayHandlers } from "./server-methods.js";

const descriptors = createCoreGatewayMethodDescriptors(coreGatewayHandlers);
const descriptor = (name: string) => descriptors.find((entry) => entry.name === name);

it.each([
  [
    "chat.toolTitles",
    "operator.write",
    {
      since: "<=2026.7",
      description: expect.stringContaining("empty titles map with disabled=true"),
    },
  ],
  ["health.ping", "operator.read", { since: "2026.12" }],
  ["usage.account", "operator.admin", { since: "2026.12", lifetime: "observation" }],
  ["models.probeBatch", "operator.admin", { since: "2026.12" }],
  ["skills.categories mcp.authStatus", "operator.read", { since: "2026.11" }],
  ["projects.rename", "operator.admin", { since: "2026.11" }],
  ["session.members.setAccess", "operator.write", { since: "2026.11" }],
  ["toolUsage.status", "operator.admin", { since: "2026.11" }],
  ["openclaw.setup.options", "operator.admin", { since: "2026.11" }],
  ["models.authProfileRename", "operator.admin", { since: "2026.11", controlPlaneWrite: true }],
  [
    "toolUsage.import toolUsage.reset",
    "operator.admin",
    { since: "2026.11", controlPlaneWrite: true },
  ],
  ["agents.avatar.generate", "operator.admin", { since: "2026.10", controlPlaneWrite: true }],
  [
    "models.authSetApiKey plugins.reload plugins.refresh cron.add cron.update cron.remove cron.run",
    "operator.admin",
    { controlPlaneWrite: true },
  ],
  ["sessions.title.prepare projects.add", "operator.write", { controlPlaneWrite: true }],
  ["projects.searchRemote", "operator.write", {}],
  ["node.runnerInventory.update", "node", { advertise: false }],
  ["mcp.events.list", "operator.read", { since: "2026.10" }],
  ["sessions.groups.create", "operator.write", { since: "2026.10" }],
  [
    "gateway.restart.preflight",
    "operator.read",
    {
      since: "<=2026.7",
      description: expect.stringMatching(/read-only preview.*gateway\.restart\.request/),
    },
  ],
  ["gateway.restart.request", "operator.admin", { since: "<=2026.7", controlPlaneWrite: true }],
  [
    "environments.create environments.destroy environments.prepare",
    "operator.admin",
    { startup: "unavailable-until-sidecars", controlPlaneWrite: true },
  ],
  ["environments.session.status", "operator.read", { since: "2026.9" }],
  [
    "environments.session.create environments.session.destroy",
    "operator.admin",
    { since: "2026.9", controlPlaneWrite: true },
  ],
  ["environments.session.exec", "operator.admin", { since: "2026.9" }],
] as const)("applies discovery and authority policy to %s", (names, scope, policy) => {
  const methods = listGatewayMethods();
  for (const name of names.split(" ")) {
    expect(coreGatewayHandlers[name]).toBeTypeOf("function");
    expect(descriptor(name)).toMatchObject({ scope, ...policy });
    if ("startup" in policy) {
      expect(STARTUP_UNAVAILABLE_GATEWAY_METHODS).toContain(name);
    }
    if (name !== "node.runnerInventory.update") {
      expect(methods).toContain(name);
    }
  }
});

it("acknowledges session-only pings without reading health or opening other reads", async () => {
  const context = { getHealthCache: vi.fn(), refreshHealthSnapshot: vi.fn() };
  const send = (method: string, scopes: string[]) =>
    sendAuthorizationRequest(method, {}, { scopes, context });
  for (const scopes of [["operator.read"], ["operator.sessions.read"], []]) {
    expect(await send("health.ping", scopes)).toHaveBeenCalledExactlyOnceWith(true);
  }
  expect(await send("status", ["operator.sessions.read"])).toHaveBeenCalledExactlyOnceWith(
    false,
    undefined,
    expect.objectContaining({ code: "FORBIDDEN", message: "missing scope: operator.read" }),
  );
  expect(context.getHealthCache).not.toHaveBeenCalled();
  expect(context.refreshHealthSnapshot).not.toHaveBeenCalled();
});

it("keeps read-only methods outside the control-plane write budget", () => {
  for (const name of [
    "gateway.restart.preflight",
    "cron.get",
    "cron.list",
    "cron.status",
    "cron.runs",
    "cron.history",
    "environments.session.status",
    "environments.session.exec",
  ]) {
    expect(descriptor(name)?.controlPlaneWrite).toBeUndefined();
  }
});

it("preserves the legacy advertised prefix and appends new methods", () => {
  const methods = listGatewayMethods();
  expect(methods.slice(0, LEGACY_ADVERTISED_GATEWAY_METHODS.length)).toEqual(
    LEGACY_ADVERTISED_GATEWAY_METHODS,
  );
  for (const method of ["mcp.events.list", "session.members.setAccess"]) {
    expect(methods.indexOf(method)).toBeGreaterThanOrEqual(
      LEGACY_ADVERTISED_GATEWAY_METHODS.length,
    );
  }
});

it.each([
  "users.background.get",
  "users.background.upload",
  "users.background.remove",
  "controlUi.sessionPullRequests.checks",
  "update.runs.get",
  "update.runs.list",
  "talk.voice.get",
  "talk.voice.set",
  "talk.voice.complete",
  "sessions.setInvolvement",
])("advertises and wires %s", (name) => {
  expect(listGatewayMethods()).toContain(name);
  expect(coreGatewayHandlers[name]).toBeTypeOf("function");
});

it.each(["toolUsage.status", "toolUsage.import", "toolUsage.reset", "usage.account"])(
  "requires admin authority for %s, including inspection",
  (method) => {
    expect(authorizeOperatorScopesForMethod(method, ["operator.admin"]).allowed).toBe(true);
    expect(
      authorizeOperatorScopesForMethod(method, ["operator.read", "operator.write"]).allowed,
    ).toBe(false);
    expect(
      authorizeOperatorScopesForMethod(method, [
        "operator.sessions.read",
        "operator.sessions.write",
      ]).allowed,
    ).toBe(false);
  },
);
