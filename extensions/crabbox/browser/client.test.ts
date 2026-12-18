import { describe, expect, it, vi } from "vitest";
import { loadMachines, submitSession, invoke, parseVector } from "./client.js";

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
  it("displays only the caller's visible Crabbox workers and eligible profiles", async () => {
    const request = vi
      .fn()
      .mockResolvedValue({ profiles, environments, dispatchableProfileIds: ["cli"] });
    const view = await loadMachines(request);
    expect(view.machines.map((item) => item.id)).toEqual(["worker-3"]);
    expect(view.profiles.map((item) => item.id)).toEqual(["cli"]);
    expect(request).toHaveBeenCalledWith("environments.list", {});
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
