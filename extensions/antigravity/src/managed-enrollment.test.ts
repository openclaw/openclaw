import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OwnedStdioCleanupError } from "openclaw/plugin-sdk/process-runtime";
import { expect, it, onTestFinished, vi } from "vitest";
import { createAgyEnrollmentOwner, type AgyEnrollment } from "./managed-enrollment.js";
import { AgyEnrollmentBusyError, managedAgyProfile } from "./native-process.js";
import { checkAgySetup, loadAgyCatalog, loginAgyProfile } from "./native-setup.js";

vi.mock("./native-setup.js", async (original) => ({
  ...(await original<typeof import("./native-setup.js")>()),
  checkAgySetup: vi.fn(),
  loadAgyCatalog: vi.fn(),
  loginAgyProfile: vi.fn(),
}));

it("publishes only the verified generation and preserves credential storage through rollback", async () => {
  const state = await mkdtemp(join(tmpdir(), "openclaw-agy-enrollment-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(state, { recursive: true, force: true });
  });
  const agent = { agentId: "main", agentDir: "/state/agents/main/agent" };
  const separateAgent = { ...agent, agentId: "other" };
  const previous = {
    generation: "628fee7d-36d5-47d8-bf29-88440827f644",
    agentDir: agent.agentDir,
    models: [{ id: "old", label: "Old" }],
  };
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
  const fileTokenStorage = process.platform === "darwin" ? true : undefined;
  vi.mocked(loginAgyProfile).mockResolvedValue(undefined);
  vi.mocked(loadAgyCatalog).mockResolvedValueOnce(models);
  const promptCode = async () => "fixture";
  const { generation: proposed } = await owner.begin({
    ...admission,
    promptCode,
    stage: (_generation, release) => onTestFinished(() => release("discard")),
  });
  const profile = managedAgyProfile(agent.agentId, proposed);
  expect(loginAgyProfile).toHaveBeenLastCalledWith(
    profile,
    admission.signal,
    admission.assertCurrent,
    promptCode,
    fileTokenStorage,
  );
  expect(loadAgyCatalog).toHaveBeenLastCalledWith(
    profile,
    admission.signal,
    admission.assertCurrent,
    fileTokenStorage,
  );
  vi.mocked(loadAgyCatalog).mockImplementation(async (catalogProfile) =>
    catalogProfile.endsWith(proposed) ? models : previous.models,
  );
  vi.mocked(checkAgySetup).mockResolvedValue({ ready: true });
  await expect(
    owner.verify({ ...admission, generation: proposed, modelId: "new" }),
  ).rejects.toThrow("did not complete a setup test");
  for (const error of [
    Object.assign(new Error("The launch directory is still locked"), { code: "EBUSY" }),
    new OwnedStdioCleanupError("Process extinction could not be confirmed"),
  ]) {
    vi.mocked(checkAgySetup).mockRejectedValueOnce(error);
    await expect(
      owner.checkSetup({ ...admission, generation: proposed, model: "new" }, "inference"),
    ).rejects.toBe(error);
    await expect(
      owner.verify({ ...admission, generation: proposed, modelId: "new" }),
    ).rejects.toThrow("did not complete a setup test");
    await expect(owner.lookup(agent)).resolves.toEqual(previous);
  }
  await owner.checkSetup({ ...admission, generation: proposed, model: "new" }, "inference");
  expect(checkAgySetup).toHaveBeenLastCalledWith(
    expect.objectContaining({ generation: proposed, fileTokenStorage }),
    "inference",
  );
  await expect(owner.lookup(separateAgent)).resolves.toBeUndefined();
  await expect(owner.lookup({ ...agent, agentDir: "/changed" })).resolves.toBeUndefined();
  await expect(owner.lookup(agent)).resolves.toEqual(previous);
  await expect(
    owner.verify({ ...admission, generation: proposed, modelId: "old" }),
  ).rejects.toThrow("did not complete a setup test");
  vi.mocked(loadAgyCatalog).mockResolvedValueOnce(previous.models);
  await expect(
    owner.verify({ ...admission, generation: proposed, modelId: "new" }),
  ).rejects.toThrow(/selected model/);
  const verified = await owner.verify({ ...admission, generation: proposed, modelId: "new" });
  await expect(owner.lookup(agent)).resolves.toEqual(previous);
  const receipt = await owner.promote({ ...admission, generation: proposed, ...verified });
  await expect(owner.refresh(agent, admission.signal)).resolves.toEqual(models);
  expect(loadAgyCatalog).toHaveBeenLastCalledWith(
    profile,
    admission.signal,
    expect.any(Function),
    fileTokenStorage,
  );
  vi.mocked(loadAgyCatalog).mockRejectedValueOnce(new AgyEnrollmentBusyError());
  await expect(owner.refresh(agent, admission.signal)).resolves.toEqual(models);
  vi.mocked(loadAgyCatalog).mockRejectedValueOnce(new Error("Antigravity CLI unavailable"));
  await expect(owner.refresh(agent, admission.signal)).rejects.toThrow(
    "Antigravity CLI unavailable",
  );
  await expect(owner.lookup(agent)).resolves.toEqual({
    agentDir: agent.agentDir,
    generation: proposed,
    models,
    ...(fileTokenStorage && { fileTokenStorage }),
  });
  synthetic.abort();
  await receipt.rollback();
  await expect(owner.lookup(agent)).resolves.toEqual(previous);

  const next = await owner.promote({
    ...admission,
    signal: new AbortController().signal,
    assertCurrent: () => {},
    generation: proposed,
    ...verified,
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
