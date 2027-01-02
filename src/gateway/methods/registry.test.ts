import { describe, expect, it } from "vitest";
import { isPostgresWriterOperation } from "../../infra/database-engine/writer-operation.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../operator-scopes.js";
import type { GatewayRequestHandler } from "../server-methods/types.js";
import { isSessionProfileDependentMethod } from "../session-method-policy.js";
import { listCoreGatewayMethodNames } from "./core-method-policy.js";
import {
  createPluginGatewayMethodDescriptor,
  type GatewayMethodDescriptorInput,
} from "./descriptor.js";
import { runGatewayMethodOperation } from "./operation.js";
import { createCoreGatewayMethodDescriptors, createGatewayMethodRegistry } from "./registry.js";

const handler: GatewayRequestHandler = ({ respond }) => respond(true, { ok: true });
const core = (
  name: string,
  overrides: Partial<GatewayMethodDescriptorInput> = {},
): GatewayMethodDescriptorInput => ({
  name,
  handler,
  scope: READ_SCOPE,
  owner: { kind: "core", area: "test" },
  ...overrides,
});

it("classifies every core method by operation, independently of permission and lifetime", () => {
  const handlers = Object.fromEntries(listCoreGatewayMethodNames().map((name) => [name, () => {}]));
  const methods = createCoreGatewayMethodDescriptors(handlers);
  const missing = methods.filter((method) => !method.operation).map((method) => method.name);
  expect(missing).toEqual([]);
  const operation = (name: string) => methods.find((method) => method.name === name)?.operation;
  for (const name of [
    "chat.send",
    "sessions.create",
    "sessions.patch",
    "sessions.delete",
    "cron.acknowledgeFailure",
    "board.event",
    "device.token.revoke",
    "users.prefs.set",
    "agents.delete",
    "exec.approvals.set",
  ]) {
    expect(operation(name), name).toBe("write");
  }
  for (const name of [
    "status",
    "cron.list",
    "sessions.list",
    "exec.approvals.get",
    "agents.files.get",
    "projects.moveSessionOptions",
    "worktrees.list",
  ]) {
    expect(operation(name), name).toBe("read");
  }
});

it("restores writer ownership after an independent nested Gateway read", async () => {
  await runGatewayMethodOperation("write", {}, async () => {
    expect(isPostgresWriterOperation()).toBe(true);
    await runGatewayMethodOperation("read", {}, async () => {
      await Promise.resolve();
      expect(isPostgresWriterOperation()).toBe(false);
    });
    expect(isPostgresWriterOperation()).toBe(true);
  });
  expect(isPostgresWriterOperation()).toBe(false);
});

describe("gateway method registry", () => {
  it("requires a profile for session-scoped plugin and core methods", () => {
    const sessionAccess = { mode: "write" as const, allowOwnSessionScope: true, requiredTool: "x" };
    const plugin = createPluginGatewayMethodDescriptor({
      pluginId: "example",
      name: "example.session",
      handler,
      scope: WRITE_SCOPE,
      sessionAccess,
    });
    const registry = createGatewayMethodRegistry([
      plugin,
      core("core.session", { scope: WRITE_SCOPE, sessionAccess }),
    ]);
    expect(registry.requiresAuthenticatedProfile("example.session")).toBe(true);
    expect(registry.requiresAuthenticatedProfile("core.session")).toBe(true);
    expect(registry.getSessionAccess?.("example.session")).toEqual(sessionAccess);
    for (const invalid of [
      { profileAccess: "independent" },
      { scope: READ_SCOPE },
      { scope: "operator.sessions.write" },
    ] satisfies Partial<GatewayMethodDescriptorInput>[]) {
      expect(() => createGatewayMethodRegistry([{ ...plugin, ...invalid }])).toThrow(
        "session-scoped gateway methods require operator.write and an authenticated profile",
      );
    }
  });
  it.each(["enumerable", "non-enumerable", "inherited"])("indexes %s metadata", (properties) => {
    const writeDescriptor = core("example.write", { scope: WRITE_SCOPE });
    const policy = {
      startup: "unavailable-until-sidecars",
      lifetime: "observation",
      controlPlaneWrite: true,
      advertise: false,
    } satisfies Partial<GatewayMethodDescriptorInput>;
    if (properties === "inherited") {
      Object.setPrototypeOf(writeDescriptor, policy);
    } else {
      for (const [key, value] of Object.entries(policy)) {
        Object.defineProperty(writeDescriptor, key, {
          value,
          enumerable: properties === "enumerable",
        });
      }
    }
    const registry = createGatewayMethodRegistry([core("example.read"), writeDescriptor]);
    expect(registry.listMethods()).toEqual(["example.read", "example.write"]);
    expect(registry.listAdvertisedMethods()).toEqual(["example.read"]);
    expect(registry.getHandler("example.read")).toBe(handler);
    expect(registry.getScope("example.write")).toBe(WRITE_SCOPE);
    expect(registry.isStartupUnavailable("example.write")).toBe(true);
    expect(registry.isObservation("example.write")).toBe(true);
    expect(registry.isObservation("example.read")).toBe(false);
    expect(registry.isControlPlaneWrite("example.write")).toBe(true);
  });

  it("selects worker methods without changing their authorization or other methods", () => {
    const inputs = createCoreGatewayMethodDescriptors(
      Object.fromEntries(listCoreGatewayMethodNames().map((name) => [name, handler])),
    );
    const stock = createGatewayMethodRegistry(inputs);
    const environments = [
      "environments.create",
      "environments.destroy",
      "environments.prepare",
      "environments.session.create",
      "environments.session.destroy",
      "environments.session.exec",
      "worker.desktop.observe",
      "worker.desktop.launch",
      "desktop.launch",
    ];
    const placement = ["sessions.dispatch", "sessions.reclaim", "sessions.move"];
    for (const workerEnvironmentService of [false, true]) {
      for (const workerPlacementDispatchService of [false, true]) {
        const registry = createGatewayMethodRegistry(inputs, undefined, {
          workerEnvironmentService,
          workerPlacementDispatchService,
        });
        const excluded = new Set([
          ...(workerEnvironmentService ? [] : environments),
          ...(workerPlacementDispatchService ? [] : placement),
        ]);
        const included = (name: string) => !excluded.has(name);
        expect(registry.listMethods()).toEqual(stock.listMethods().filter(included));
        expect(registry.listAdvertisedMethods()).toEqual(
          stock.listAdvertisedMethods().filter(included),
        );
        for (const name of [...environments, ...placement]) {
          expect(registry.getHandler(name)).toBe(included(name) ? handler : undefined);
          expect(registry.getScope(name)).toBe(stock.getScope(name));
          expect(registry.requiresAuthenticatedProfile(name)).toBe(
            stock.requiresAuthenticatedProfile(name),
          );
        }
      }
    }
  });

  it("rejects conflicting registrations even for an unavailable method", () => {
    const name = "environments.create";
    const plugin = createPluginGatewayMethodDescriptor({ pluginId: "demo", name, handler });
    expect(() =>
      createGatewayMethodRegistry([core(name, { scope: ADMIN_SCOPE }), plugin], undefined, {
        workerEnvironmentService: false,
        workerPlacementDispatchService: true,
      }),
    ).toThrow(`gateway method already registered: ${name}`);
  });

  it("rejects duplicate method names", () => {
    expect(() =>
      createGatewayMethodRegistry([core("same"), core("same", { scope: WRITE_SCOPE })]),
    ).toThrow("gateway method already registered: same");
  });

  it("rejects unknown core handlers", () => {
    for (const method of "templates.status templates.update.apply templates.remove.apply".split(
      " ",
    )) {
      expect(() => createCoreGatewayMethodDescriptors({ [method]: handler })).toThrow(
        `gateway method handler is missing a descriptor: ${method}`,
      );
    }
  });

  it.each([
    { name: "config.demo", scope: READ_SCOPE },
    { name: "demo.ping", scope: undefined },
  ])("enforces admin scope for plugin $name", ({ name, scope }) => {
    const registry = createGatewayMethodRegistry([
      createPluginGatewayMethodDescriptor({ pluginId: "demo", name, handler, scope }),
    ]);
    expect(registry.getScope(name)).toBe(ADMIN_SCOPE);
    expect(registry.requiresAuthenticatedProfile(name)).toBe(true);
    expect(registry.descriptors()[0]?.owner).toEqual({ kind: "plugin", pluginId: "demo" });
  });

  it("classifies every core method and defaults non-core owners fail-closed", () => {
    const coreDescriptors = createCoreGatewayMethodDescriptors(
      Object.fromEntries(listCoreGatewayMethodNames().map((name) => [name, handler])),
    );
    const registry = createGatewayMethodRegistry([
      ...coreDescriptors,
      core("aux.approvals", { scope: "operator.approvals", owner: { kind: "aux", area: "test" } }),
    ]);
    expect(registry.getScope("config.get")).toBe(READ_SCOPE);
    expect(registry.getScope("aux.approvals")).toBe("operator.approvals");
    expect(registry.isControlPlaneWrite("templates.add.apply")).toBe(true);
    expect(registry.getScope("templates.add.status")).toBe(ADMIN_SCOPE);
    expect(registry.isControlPlaneWrite("templates.add.status")).toBe(false);
    expect(registry.listMethods()).toContain("config.openFile");
    expect(registry.listAdvertisedMethods()).not.toContain("config.openFile");
    for (const descriptor of coreDescriptors) {
      expect(["independent", "required"], descriptor.name).toContain(descriptor.profileAccess);
      expect(registry.requiresAuthenticatedProfile(descriptor.name), descriptor.name).toBe(
        descriptor.profileAccess === "required",
      );
    }
    const expectProfile = (methods: string[], required: boolean) => {
      for (const method of methods) {
        expect(registry.requiresAuthenticatedProfile(method), method).toBe(required);
      }
    };
    expectProfile(
      "users.self talk.config talk.voice.get talk.voice.set agent chat.history sessions.list openclaw.chat projects.list aux.approvals".split(
        " ",
      ),
      true,
    );
    expectProfile(
      "status approval.get approval.history board.data.read board.prompt.authorize talk.client.create talk.session.steer wake".split(
        " ",
      ),
      false,
    );
    expectProfile(listCoreGatewayMethodNames().filter(isSessionProfileDependentMethod), true);
  });
});
