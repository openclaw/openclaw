import { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { createAgyEnrollmentOwner, type AgyEnrollment } from "./managed-enrollment.js";
import { openAgyService } from "./service-client.js";

vi.mock("./service-client.js", async (original) => ({
  ...(await original<typeof import("./service-client.js")>()),
  openAgyService: vi.fn(),
}));

it("publishes only the verified generation and does not retire the previous one on rollback", async () => {
  const agent = { agentId: "main", agentDir: "/state/agents/main/agent" };
  const separateAgent = { ...agent, agentId: "other" };
  const previous = {
    generation: "628fee7d-36d5-47d8-bf29-88440827f644",
    agentDir: agent.agentDir,
    models: [{ id: "old", label: "Old" }],
  };
  const proposed = "11cc92e6-5ca8-44d5-a711-9d5bc0c1b35a";
  const models = [{ id: "new", label: "New" }];
  const rows = new Map<string, AgyEnrollment>([[agent.agentId, previous]]);
  let revision = 0;
  const owner = createAgyEnrollmentOwner((assertCurrent = () => {}) => ({
    async lookup(key) {
      assertCurrent();
      return rows.get(key);
    },
    async observe(key) {
      assertCurrent();
      return { comparison: String(revision), value: rows.get(key) };
    },
    async compareAndApply(key, comparison, intent) {
      assertCurrent();
      if (comparison !== String(revision)) {
        return {
          status: "conflict",
          current: { comparison: String(revision), value: rows.get(key) },
        };
      }
      if (intent.action === "keep") {
        return { status: "unchanged" };
      }
      if (intent.action === "set") {
        rows.set(key, intent.value);
      } else {
        rows.delete(key);
      }
      revision++;
      return { status: "applied" };
    },
  }));
  const synthetic = new AbortController();
  const admission = {
    ...agent,
    signal: synthetic.signal,
    assertCurrent: () => synthetic.signal.throwIfAborted(),
  };
  vi.mocked(openAgyService).mockImplementation(async (op) => ({
    first: {
      ok: true,
      models: op.generation === proposed ? models : previous.models,
      ...(op.generation === proposed ? { verifiedModel: "new" } : {}),
    },
    read: async () => ({ ok: true }),
    close: vi.fn(),
    socket: new Socket(),
  }));
  await expect(owner.lookup(separateAgent)).resolves.toBeUndefined();
  await expect(owner.lookup({ ...agent, agentDir: "/changed" })).resolves.toBeUndefined();
  await expect(owner.lookup(agent)).resolves.toEqual(previous);
  await expect(
    owner.verify({ ...admission, generation: proposed, modelId: "old" }),
  ).rejects.toThrow(/selected model/);
  const verified = await owner.verify({ ...admission, generation: proposed, modelId: "new" });
  await expect(owner.lookup(agent)).resolves.toEqual(previous);
  const receipt = await owner.promote({ ...admission, generation: proposed, models: verified });
  await expect(owner.refresh(agent, admission.signal)).resolves.toEqual(models);
  await expect(owner.lookup(agent)).resolves.toEqual({
    agentDir: agent.agentDir,
    generation: proposed,
    models,
  });
  synthetic.abort();
  await receipt.rollback();
  await expect(owner.lookup(agent)).resolves.toEqual(previous);

  const next = await owner.promote({
    ...admission,
    signal: new AbortController().signal,
    assertCurrent: () => {},
    generation: proposed,
    models: verified,
  });
  const refreshed = {
    agentDir: agent.agentDir,
    generation: proposed,
    models: [{ id: "later", label: "Refreshed" }],
  };
  rows.set(agent.agentId, refreshed);
  await expect(next.rollback()).rejects.toThrow(/was not changed/);
  await expect(owner.lookup(agent)).resolves.toEqual(refreshed);
});

it("keeps the enrollment pending when the native verification display expires", async () => {
  const owner = createAgyEnrollmentOwner(() => {
    throw new Error("does not touch the enrollment store");
  });
  const generation = "11cc92e6-5ca8-44d5-a711-9d5bc0c1b35a";
  const socket = new Socket();
  const close = vi.fn();
  const closeViewer = vi.fn();
  vi.mocked(openAgyService).mockResolvedValueOnce({
    socket,
    first: { ok: true, opened: true },
    close,
    read: async () => {
      throw new Error("native display expired");
    },
  });
  const signal = new AbortController().signal;
  const result = owner.verifyInViewer({
    agentId: "main",
    agentDir: "/state/agents/main/agent",
    generation,
    model: "synthetic",
    signal,
    assertCurrent: () => signal.throwIfAborted(),
    present: () => ({
      signal,
      close: closeViewer,
      confirmed: Promise.resolve().then(() => {
        socket.destroy();
        return true;
      }),
    }),
  });
  await expect(result).resolves.toBe(false);
  expect(closeViewer).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});
