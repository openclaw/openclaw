import { describe, expect, it, vi } from "vitest";
import { leaseView } from "../console-shared.js";
import {
  leaseActions,
  mergeMachines,
  activeWorker,
  collection,
  loadMachines,
  submitSession,
  invoke,
  parseVector,
} from "./client.js";

const target = { sessionKey: "agent:helper:exact", agentId: "helper" };
const profiles = [
  { id: "cli", providerId: "crabbox" },
  { id: "else", providerId: "other" },
];
const environments = [
  { id: "not-crab", worker: { providerId: "else" } },
  {
    id: "worker-3",
    worker: { profileId: "cli", providerId: "crabbox", state: "ready", leaseId: "cbx_3" },
  },
];
describe("Crabbox Control UI", () => {
  it("does not offer a fresh-only launcher as a command on an existing lease", () => {
    for (const state of ["running", "paused"]) {
      expect(leaseActions("guarded", state)).toEqual(["inspect", "status"]);
      expect(leaseActions("review", state)).toContain("run");
      expect(leaseActions("review", state)).toContain(state === "paused" ? "resume" : "pause");
    }
  });
  it("retains the managed identity and attachment while merging only matching lifetime details", async () => {
    const row = {
      id: "third",
      label: "Work",
      worker: { profileId: "cli", providerId: "crabbox", state: "attached", leaseId: "cbx_3" },
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ environments: [row] })
      .mockResolvedValueOnce({
        closed: false,
        attachment: { sessionId: "current", environmentId: row.id },
        environment: row,
      });
    const { machines } = await loadMachines(request, target, "current");
    const createdAt = "2026-01-02T11:00:00.000Z",
      expiresAt = "2026-01-02T12:00:00.000Z";
    const cli = leaseView({
      id: "cbx_3",
      createdAt,
      lifetimePolicy: { effectiveStopAt: expiresAt },
      state: "running",
      slug: "different",
    });
    const direct = leaseView({ id: "cbx_4", expiresAt });
    const merged = mergeMachines(machines, [cli, direct]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual({ ...machines[0], createdAt, expiresAt });
    expect(merged[0]).toMatchObject({
      id: "third",
      slug: "Work",
      state: "attached",
      environmentId: "third",
      attached: true,
    });
    expect(merged[1]).toEqual(direct);
    expect(mergeMachines(machines, [])).toEqual(machines);
    expect(machines[0]?.expiresAt).toBe("");
  });
  it("counts attached workers as active without counting paused, failed or destroyed boxes", () => {
    expect(["active", "ready", "running", "online", "attached"].every(activeWorker)).toBe(true);
    expect(["failed", "paused", "destroyed", "provisioning", ""].some(activeWorker)).toBe(false);
  });
  it("displays only the caller's visible Crabbox workers and eligible profiles", async () => {
    const request = vi
      .fn()
      .mockResolvedValue({ profiles, environments, dispatchableProfileIds: ["cli"] });
    const view = await loadMachines(request);
    expect(view.machines.map((item) => item.id)).toEqual(["worker-3"]);
    expect(view.profiles.map((item) => item.id)).toEqual(["cli"]);
    expect(request).toHaveBeenCalledWith("environments.list", {});
  });
  it("enables attachment controls only on the current session's open Crabbox", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        environments: [
          ...environments,
          { id: "dispatched", worker: { providerId: "crabbox", state: "ready" } },
        ],
      })
      .mockResolvedValueOnce({
        attachment: { environmentId: "worker-3", sessionId: "current" },
        closed: false,
        environment: environments[1],
      });
    const view = await loadMachines(request, target, "current");
    expect(request).toHaveBeenCalledWith("environments.session.status", target);
    expect(view.machines.map((row) => [row.environmentId, row.attached])).toEqual([
      ["worker-3", true],
      ["dispatched", false],
    ]);
  });
  it.each([
    { sessionId: "current", attached: true },
    { sessionId: undefined, attached: false },
    { sessionId: "", attached: false },
    { sessionId: 12, attached: false },
  ])(
    "requires a valid session ID on the attachment while the session roster is pending: %o",
    async ({ sessionId, attached }) => {
      const request = vi
        .fn()
        .mockResolvedValueOnce({ environments })
        .mockResolvedValueOnce({
          attachment: { environmentId: "worker-3", sessionId },
          closed: false,
          environment: environments[1],
        });
      const { machines } = await loadMachines(request, target);
      expect(machines).toMatchObject([{ environmentId: "worker-3", attached }]);
    },
  );
  it.each([
    { attachment: null },
    {
      attachment: { environmentId: "worker-3", sessionId: "current" },
      closed: false,
      environment: { id: "worker-3", worker: { providerId: "other" } },
    },
    {
      attachment: { environmentId: "worker-3", sessionId: "other" },
      closed: false,
      environment: environments[1],
    },
    {
      attachment: { environmentId: "worker-3", sessionId: "current" },
      closed: true,
      environment: environments[1],
    },
    {
      attachment: { environmentId: "worker-3", sessionId: "current" },
      closed: false,
      environment: { ...environments[1], id: "worker-4" },
    },
    new Error("Not available"),
  ])("keeps unattached workers visible without offering attachment actions: %o", async (status) => {
    const request = vi.fn().mockResolvedValueOnce({ environments });
    if (status instanceof Error) {
      request.mockRejectedValueOnce(status);
    } else {
      request.mockResolvedValueOnce(status);
    }
    const { machines } = await loadMachines(request, target, "current");
    expect(machines).toMatchObject([{ environmentId: "worker-3", attached: false }]);
  });
  it("keeps a failed process's output, status and activity handle but rejects tool refusals", async () => {
    const details = {
      operationId: "op",
      ok: false,
      state: "failed",
      code: 1,
      stdout: "test details",
      stderr: "one failure",
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, output: { details } })
      .mockResolvedValueOnce({
        ok: true,
        output: { details: { ok: false, error: "Not allowed" }, isError: true },
      });
    await expect(
      invoke(request, target, "crabbox_activity", { action: "get", operationId: "op" }),
    ).resolves.toEqual(details);
    await expect(invoke(request, target, "crabbox_run", { action: "run" })).rejects.toThrow(
      "Not allowed",
    );
  });
  it("parses stdout across page boundaries without mixing CLI warnings into JSON", async () => {
    const row = { id: "lease", name: "z".repeat(25000) };
    const json = JSON.stringify({ leases: [row] });
    const call = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        operationId: "op",
        stdout: json.slice(0, 24000),
        stderr: "",
        nextOffset: 24000,
      })
      .mockResolvedValueOnce({
        ok: true,
        operationId: "op",
        stdout: json.slice(24000),
        stderr: "warning",
      });
    const ui = { call, current: () => true };
    await expect(collection(ui, { action: "list" }, "leases")).resolves.toEqual([row]);
    expect(call).toHaveBeenLastCalledWith({ action: "get", operationId: "op", offset: 24000 });
  });
  it.each([
    { ok: false, stderr: "not available", data: { leases: [] } },
    { ok: true, droppedBytes: 10, stdout: "[]" },
    { operationId: "op", nextOffset: 0, stdout: "[]" },
  ])("does not show failed or partial inventories as empty fleets: %o", async (part) => {
    const ui = { call: vi.fn().mockResolvedValue(part), current: () => true };
    await expect(collection(ui, { action: "list" }, "leases")).rejects.toThrow();
    expect(ui.call).toHaveBeenCalledTimes(1);
  });
  it("passes write actions through the existing tool with its exact session and environment", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      output: { content: [{ type: "text", text: "Done" }], details: { code: 0 } },
    });
    const params = { action: "exec", environmentId: "worker-3", argv: ["echo", "two words"] };
    await submitSession(request, target, params);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("tools.invoke", {
      ...target,
      name: "crabbox",
      args: params,
      confirm: true,
    });
  });
  it("never retries policy refusals on another privileged path", async () => {
    const request = vi.fn().mockResolvedValue({ ok: false, error: { message: "Not allowed" } });
    await expect(
      submitSession(request, target, { action: "stop", environmentId: "worker-3" }),
    ).rejects.toThrow("Not allowed");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("does not route to a default chat without a concrete session target", async () => {
    const request = vi.fn();
    await expect(
      invoke(request, { sessionKey: "" }, "crabbox", { action: "create" }),
    ).rejects.toThrow(/session/i);
    expect(request).not.toHaveBeenCalled();
  });
  it("preserves literal command tokens, rejects unfinished quotes and invalid vectors", () => {
    expect(parseVector('echo "two words" $NAME ;')).toEqual(["echo", "two words", "$NAME", ";"]);
    expect(parseVector('["sh","-c","echo $1"]')).toEqual(["sh", "-c", "echo $1"]);
    expect(() => parseVector("echo 'oops")).toThrow();
    expect(() => parseVector("[1]")).toThrow();
  });
});
