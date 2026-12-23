import { beforeEach, expect, it, vi } from "vitest";
import type { PluginsSkillsReadResult } from "../../packages/gateway-protocol/src/schema/plugin-skills.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import {
  describePluginSkillDependencies,
  installPluginSkillDependency,
} from "./dependency-skills.js";

const io = vi.hoisted(() => ({
  read: vi.fn(),
  install: vi.fn(),
  cleanup: vi.fn(),
  materialize: vi.fn(),
  readiness: vi.fn(),
  remoteRead: vi.fn(),
  trust: vi.fn(),
}));
// mock-isolation: Only native I/O and execution are replaced; requirement parsing and installer selection stay real.
vi.mock("./management-skill-read.js", () => ({ readManagedPluginSkill: io.read }));
// mock-isolation: Registry reads and trust responses are boundaries; no downloads or installers run.
vi.mock("../infra/clawhub-plugin-skills.js", () => ({ fetchClawHubPluginSkill: io.remoteRead }));
// mock-isolation: Trust is refused explicitly to prove effects cannot get ahead of review.
vi.mock("../infra/clawhub-install-trust.js", () => ({ checkClawHubPackageTrust: io.trust }));
// mock-isolation: No installer or executable may run while exercising dependency planning.
vi.mock("../skills/lifecycle/install.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../skills/lifecycle/install.js")>()),
  resolveInstallerKindReadiness: io.readiness,
  installSkillEntry: io.install,
}));
// mock-isolation: Resource materialization is the filesystem boundary, not the planner under test.
vi.mock("../skills/runtime/resources.js", () => ({ materializeSkillResources: io.materialize }));

const content =
  '---\nname: mail\ndescription: Mail commands\nmetadata: {"openclaw":{"requires":{"bins":["openclaw-test-missing-cli"]},"install":[{"id":"node","kind":"node","package":"example-cli","bins":["openclaw-test-missing-cli"]}]}}\n---\nUse the mail CLI.\n';
const source = {
  source: "installed",
  pluginId: "fixture",
  skillName: "mail",
  version: "1.0.0",
} as const;
function bundle(text = content): PluginsSkillsReadResult {
  return {
    name: "mail",
    rootPath: "skills/mail",
    entryPath: "SKILL.md",
    version: "1.0.0",
    inventoryComplete: true,
    directories: [],
    files: [
      { path: "SKILL.md", sizeBytes: Buffer.byteLength(text), status: "ready", content: text },
    ],
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  io.read.mockResolvedValue(bundle());
  io.remoteRead.mockResolvedValue(bundle());
  io.trust.mockResolvedValue({ ok: true, trustInstallRecordFields: {} });
  io.readiness.mockResolvedValue({ ready: true });
  io.install.mockResolvedValue({ ok: true, message: "Installed", stdout: "", stderr: "", code: 0 });
  io.materialize.mockResolvedValue({
    snapshot: { resolvedSkills: [{ baseDir: "/fixture/skill" }] },
    cleanup: io.cleanup,
  });
});

it("previews declared CLI requirements without materializing or installing anything", async () => {
  const result = await describePluginSkillDependencies(bundle(), {});
  expect(result).toEqual({
    digest: sha256Hex(content),
    binaries: [{ name: "openclaw-test-missing-cli", installed: false }],
    installers: [
      {
        id: "node",
        kind: "node",
        label: "Install example-cli (npm)",
        specifier: "example-cli",
        recipeDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
        bins: ["openclaw-test-missing-cli"],
        ready: true,
      },
    ],
  });
  expect(io.install).not.toHaveBeenCalled();
  expect(io.materialize).not.toHaveBeenCalled();
});

it("refuses a changed recipe before source materialization or execution", async () => {
  await expect(
    installPluginSkillDependency({
      source,
      digest: "0".repeat(64),
      installId: "node",
      config: {},
      beforePersistentApply: vi.fn(),
    }),
  ).rejects.toThrow("requirements changed");
  expect(io.materialize).not.toHaveBeenCalled();
  expect(io.install).not.toHaveBeenCalled();
});

it("delegates the complete reviewed source to the native installer and preserves its write guard", async () => {
  const beforePersistentApply = vi.fn();
  const result = await installPluginSkillDependency({
    source,
    digest: sha256Hex(content),
    installId: "node",
    config: {},
    beforePersistentApply,
  });
  expect(result.ok).toBe(true);
  expect(io.install).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      installId: "node",
      skillName: "mail",
      gatewayHost: true,
      beforePersistentApply,
      entry: expect.objectContaining({
        skill: expect.objectContaining({ baseDir: "/fixture/skill", source: "openclaw-resources" }),
      }),
    }),
  );
  expect(io.cleanup).toHaveBeenCalledExactlyOnceWith();
  io.install.mockRejectedValueOnce(new Error("Installer failed"));
  await expect(
    installPluginSkillDependency({
      source,
      digest: sha256Hex(content),
      installId: "node",
      config: {},
      beforePersistentApply,
    }),
  ).rejects.toThrow("Installer failed");
  expect(io.cleanup).toHaveBeenCalledTimes(2);
});

it.each([
  {
    ok: false,
    error: "ClawHub blocked this release; install was not started.",
    code: "clawhub_download_blocked",
  },
  { ok: false, error: "Install cancelled.", warning: "Security review required" },
])(
  "does not fetch or execute a catalog plugin’s CLI recipe before its trust review: %j",
  async (trust) => {
    io.trust.mockResolvedValueOnce(trust);
    await expect(
      installPluginSkillDependency({
        source: {
          source: "catalog",
          catalogId: "ch_" + Buffer.from("@example/fixture").toString("base64url"),
          version: "1.0.0",
          skillName: "mail",
        },
        digest: sha256Hex(content),
        installId: "node",
        config: {},
        beforePersistentApply: vi.fn(),
      }),
    ).rejects.toThrow(trust.code ? "ClawHub blocked" : "security warning");
    expect(io.remoteRead).not.toHaveBeenCalled();
    expect(io.materialize).not.toHaveBeenCalled();
    expect(io.install).not.toHaveBeenCalled();
    const request = io.trust.mock.calls[0]![0];
    expect(request.confirmInstall("Review needed")).toBe(false);
    expect(request.confirmInstall()).toBe(true);
  },
);

it("refuses an unavailable installer and unreadable source without executing", async () => {
  io.readiness.mockResolvedValue({ ready: false, reason: "brew" });
  await expect(
    installPluginSkillDependency({
      source,
      digest: sha256Hex(content),
      installId: "node",
      config: {},
      beforePersistentApply: vi.fn(),
    }),
  ).rejects.toThrow("installer is unavailable");
  io.readiness.mockResolvedValue({ ready: true });
  io.read.mockResolvedValue({
    ...bundle(),
    files: [...bundle().files, { path: "helper.sh", sizeBytes: 10, status: "unavailable" }],
  });
  await expect(
    installPluginSkillDependency({
      source,
      digest: sha256Hex(content),
      installId: "node",
      config: {},
      beforePersistentApply: vi.fn(),
    }),
  ).rejects.toThrow("complete skill source");
  expect(io.install).not.toHaveBeenCalled();
});
