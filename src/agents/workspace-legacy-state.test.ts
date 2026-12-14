import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { captureCleanupPath } from "../commands/cleanup-path-dependencies.js";
import {
  assertNoUnmigratedWorkspaceState,
  assertWorkspaceStateMigrationReady,
  isLegacyWorkspaceAttestationDirectory,
  LEGACY_WORKSPACE_ATTESTATION_HEADER,
  LEGACY_WORKSPACE_ATTESTATION_MAX_BYTES,
  prepareLegacyWorkspaceStateReset,
  removeLegacyWorkspaceStateForReset,
  resolveLegacyWorkspaceSourcePaths,
} from "./workspace-legacy-state.js";
import { resetLegacyWorkspaceStateCheckForTest } from "./workspace-legacy-state.test-support.js";
import { resolveWorkspaceStateIdentity } from "./workspace-state-identity.js";

const marker = `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n2026-07-15T11:00:00.000Z\n`;

async function writeCandidates(candidates: string[], content?: string) {
  for (const candidate of candidates) {
    await fs.mkdir(path.dirname(candidate), { recursive: true });
    const data = content ?? (candidate.includes("workspace-state") ? '{"version":1}\n' : marker);
    await fs.writeFile(candidate, data, "utf8");
  }
}

async function expectMissing(candidates: string[]) {
  for (const candidate of candidates) {
    await expect(fs.lstat(candidate)).rejects.toHaveProperty("code", "ENOENT");
  }
}

describe("legacy workspace reset cleanup", () => {
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));
  afterEach(() => resetLegacyWorkspaceStateCheckForTest());
  afterEach(() => vi.unstubAllEnvs());

  let homeDir: string;
  let workspaceDir: string;
  let stateDir: string;
  let options: { env: NodeJS.ProcessEnv; homedir: () => string };
  let paths: ReturnType<typeof resolveLegacyWorkspaceSourcePaths>;
  beforeEach(() => {
    homeDir = tempDirs.make("openclaw-workspace-legacy-cleanup-");
    stateDir = path.join(homeDir, "state");
    workspaceDir = path.join(homeDir, "workspace");
    vi.stubEnv("OPENCLAW_HOME", homeDir);
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    options = {
      env: { ...process.env, HOME: homeDir, OPENCLAW_STATE_DIR: stateDir },
      homedir: () => homeDir,
    };
    paths = resolveLegacyWorkspaceSourcePaths(workspaceDir, options);
  });
  const prepare = () => prepareLegacyWorkspaceStateReset(workspaceDir);

  it.each([false, true])(
    "uses the captured home and state for claims (stateDirOnly=%s)",
    async (stateDirOnly) => {
      const selectedHome = path.join(homeDir, "selected-home");
      const selectedState = path.join(selectedHome, "selected-state");
      const env = {
        ...process.env,
        OPENCLAW_HOME: selectedHome,
        OPENCLAW_STATE_DIR: selectedState,
      };
      const selectedWorkspace = path.join(selectedHome, "workspace");
      await fs.mkdir(selectedWorkspace, { recursive: true });
      const selected = resolveLegacyWorkspaceSourcePaths("~/workspace", { env });
      const decoy = resolveLegacyWorkspaceSourcePaths(selectedWorkspace, options);
      const all = [...selected.stateDirAttestationPaths, ...decoy.stateDirAttestationPaths];
      await writeCandidates(all, "truncated owned claim\n");
      const expected = stateDirOnly
        ? selected.stateDirAttestationPaths.filter((file) =>
            file.startsWith(`${selectedState}${path.sep}`),
          )
        : selected.stateDirAttestationPaths;

      const result = await removeLegacyWorkspaceStateForReset(
        await prepareLegacyWorkspaceStateReset("~/workspace", {
          stateDir: selectedState,
          stateDirOnly,
          env,
        }),
        { dryRun: true },
      );

      expect(new Set(result.removedPaths)).toEqual(new Set(expected));
      expect(result.warnings).toEqual([]);
      for (const file of all) {
        expect(await fs.readFile(file, "utf8")).toBe("truncated owned claim\n");
      }
      expect(process.env.OPENCLAW_HOME).toBe(homeDir);
      expect(process.env.OPENCLAW_STATE_DIR).toBe(stateDir);
    },
  );

  it.each(["EACCES", "EPERM", "EIO"])(
    "classifies an unavailable marker inventory with %s without granting deletion",
    async (code) => {
      const error = Object.assign(new Error("Marker inventory unavailable"), { code });
      const readdir = vi.spyOn(fs, "readdir").mockRejectedValue(error);
      try {
        const classification = isLegacyWorkspaceAttestationDirectory(stateDir);
        if (code === "EIO") {
          await expect(classification).rejects.toBe(error);
        } else {
          await expect(classification).resolves.toBe(false);
        }
      } finally {
        readdir.mockRestore();
      }
    },
  );

  it.each(["hardlink", "oversized"] as const)(
    "does not classify a %s marker as permission to remove a workspace",
    async (kind) => {
      const directory = path.join(stateDir, "workspace-attestations");
      const candidate = path.join(directory, `${"a".repeat(64)}.attested`);
      await fs.mkdir(directory, { recursive: true });
      if (kind === "hardlink") {
        const source = path.join(homeDir, "retained-marker");
        await fs.writeFile(source, marker);
        await fs.link(source, candidate);
      } else {
        await fs.writeFile(candidate, marker + "x".repeat(LEGACY_WORKSPACE_ATTESTATION_MAX_BYTES));
      }

      await expect(isLegacyWorkspaceAttestationDirectory(stateDir)).resolves.toBe(false);
      await expect(fs.readFile(candidate, "utf8")).resolves.toContain(marker);
    },
  );

  async function createAlias() {
    const targetDir = path.join(homeDir, "workspace-target");
    await fs.mkdir(targetDir, { recursive: true });
    await fs.symlink(targetDir, workspaceDir, process.platform === "win32" ? "junction" : "dir");
    return targetDir;
  }

  it("limits state-dir legacy reset to the explicitly selected state root", async () => {
    await fs.mkdir(workspaceDir, { recursive: true });
    const selected = paths.stateDirAttestationPaths.find((candidate) =>
      candidate.startsWith(`${stateDir}${path.sep}`),
    )!;
    const other = paths.stateDirAttestationPaths.find(
      (candidate) => !candidate.startsWith(`${stateDir}${path.sep}`),
    )!;
    await writeCandidates([selected, other], "truncated marker\n");

    const result = await removeLegacyWorkspaceStateForReset(
      await prepareLegacyWorkspaceStateReset(workspaceDir, { stateDir, stateDirOnly: true }),
    );

    expect(result.warnings).toEqual([]);
    await expectMissing([selected]);
    await expect(fs.readFile(other, "utf8")).resolves.toBe("truncated marker\n");
  });

  it("keeps workspace-local and sibling metadata when only state-dir claims are selected", async () => {
    await fs.mkdir(workspaceDir, { recursive: true });
    const local = paths.setupStatePaths[0]!;
    const sibling = paths.siblingAttestationPaths[0]!;
    const selected = paths.stateDirAttestationPaths[0]!;
    await writeCandidates([local, sibling, selected]);

    const result = await removeLegacyWorkspaceStateForReset(
      await prepareLegacyWorkspaceStateReset(workspaceDir, { stateDir, stateDirOnly: true }),
    );

    expect(result.warnings).toEqual([]);
    await expectMissing([selected]);
    await expect(fs.readFile(local, "utf8")).resolves.toBe('{"version":1}\n');
    await expect(fs.readFile(sibling, "utf8")).resolves.toBe(marker);
  });

  it("retains retired state when ownership expires during asynchronous validation", async () => {
    await fs.mkdir(workspaceDir, { recursive: true });
    const shortMarker = `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n`;
    const siblingPath = `${workspaceDir}.attested`;
    await writeCandidates([siblingPath], shortMarker);
    let owned = true;
    const cleanup = removeLegacyWorkspaceStateForReset(await prepare(), {
      assertCurrent: () => {
        if (!owned) {
          throw new Error("cleanup ownership expired");
        }
      },
    });
    owned = false;

    const result = await cleanup;
    expect(result).toMatchObject({
      removedPaths: [],
      warnings: [expect.stringContaining("cleanup ownership expired")],
    });
    expect(await fs.readFile(siblingPath, "utf8")).toBe(shortMarker);
  });

  it("cleans owned legacy candidates, including malformed reserved state", async () => {
    await fs.mkdir(workspaceDir, { recursive: true });
    const setup = paths.setupStatePaths[0]!;
    const sibling = paths.siblingAttestationPaths[0]!;
    const reserved = [
      paths.stateDirAttestationPaths[0]!,
      paths.stateDirAttestationPaths.at(-1)! + ".doctor-importing",
    ];
    const candidates = [
      setup,
      setup + ".doctor-importing",
      sibling,
      sibling + ".doctor-importing",
      ...reserved,
    ];
    await writeCandidates(candidates);
    await writeCandidates(reserved, "truncated marker\n");
    const preview = await removeLegacyWorkspaceStateForReset(await prepare(), { dryRun: true });
    expect(preview.warnings).toEqual([]);
    expect(new Set(preview.removedPaths)).toEqual(new Set(candidates));
    for (const candidate of candidates) {
      await expect(fs.lstat(candidate)).resolves.toBeDefined();
    }
    // Preview warms the real owner; preparation and removal must keep filesystem work there.
    const calls = {
      lstat: vi.spyOn(fsSync, "lstatSync"),
      stat: vi.spyOn(fsSync, "statSync"),
      realpath: vi.spyOn(fsSync.realpathSync, "native"),
    };
    try {
      const result = await removeLegacyWorkspaceStateForReset(await prepare());
      expect(result.warnings).toEqual([]);
      expect(new Set(result.removedPaths)).toEqual(new Set(candidates));
      expect({
        lstat: calls.lstat.mock.calls.length,
        stat: calls.stat.mock.calls.length,
        realpath: calls.realpath.mock.calls.length,
      }).toEqual({ lstat: 0, stat: 0, realpath: 0 });
    } finally {
      for (const spy of Object.values(calls)) {
        spy.mockRestore();
      }
    }
    await expectMissing(candidates);
  });

  it("preserves a malformed sibling claim and foreign marker", async () => {
    const siblingPath = paths.siblingAttestationPaths[0]!;
    const claimPath = `${siblingPath}.doctor-importing`;
    await fs.mkdir(workspaceDir, { recursive: true });
    await writeCandidates([siblingPath], "foreign marker\n");
    await writeCandidates([claimPath], "truncated claim\n");

    const result = await removeLegacyWorkspaceStateForReset(await prepare());
    expect(result).toMatchObject({ warnings: [], removedPaths: [] });
    await expect(fs.readFile(siblingPath, "utf8")).resolves.toBe("foreign marker\n");
    await expect(fs.readFile(claimPath, "utf8")).resolves.toBe("truncated claim\n");
    await expect(assertNoUnmigratedWorkspaceState({ workspaceDir })).resolves.toBeUndefined();
  });

  it("checks lexical legacy markers separately for aliases of one workspace", async () => {
    const targetDir = await createAlias();
    await assertNoUnmigratedWorkspaceState({ workspaceDir: targetDir });
    await fs.writeFile(`${workspaceDir}.attested`, marker, "utf8");

    await expect(assertNoUnmigratedWorkspaceState({ workspaceDir })).rejects.toThrow(
      /Run openclaw doctor --fix/u,
    );
  });

  it("retires only lexical alias markers before reusing an unlinked alias", async () => {
    const targetDir = await createAlias();
    const aliasPlan = await prepareLegacyWorkspaceStateReset(workspaceDir, { scope: "alias" });
    const aliasMarkers = aliasPlan.candidates.map(({ sourcePath }) => sourcePath);
    const targetPaths = resolveLegacyWorkspaceSourcePaths(targetDir, options);
    const targetMarkers = [
      targetPaths.setupStatePaths[0]!,
      targetPaths.stateDirAttestationPaths[0]!,
      targetPaths.siblingAttestationPaths[0]!,
    ];
    await writeCandidates(aliasMarkers);
    await writeCandidates(targetMarkers);
    await expect(assertNoUnmigratedWorkspaceState({ workspaceDir })).rejects.toThrow();
    await fs.unlink(workspaceDir);

    const result = await removeLegacyWorkspaceStateForReset(aliasPlan);

    expect(result.warnings).toEqual([]);
    await expectMissing(aliasMarkers);
    for (const candidate of targetMarkers) {
      await expect(fs.readFile(candidate, "utf8")).resolves.toBe(
        candidate.includes("workspace-state") ? '{"version":1}\n' : marker,
      );
    }
    await fs.mkdir(workspaceDir);
    await expect(assertNoUnmigratedWorkspaceState({ workspaceDir })).resolves.toBeUndefined();
  });

  it.each([false, true])(
    "preserves a surviving child's sibling claims (terminal link: %s)",
    async (terminalLink) => {
      const targetParent = await createAlias();
      const target = path.join(targetParent, "child");
      workspaceDir = path.join(workspaceDir, "child");
      const finalTarget = path.join(homeDir, "final-workspace");
      if (terminalLink) {
        await fs.mkdir(finalTarget);
        await fs.symlink(finalTarget, target, process.platform === "win32" ? "junction" : "dir");
      } else {
        await fs.mkdir(target);
      }
      const retained = [`${target}.attested`, `${target}.attested.doctor-importing`];
      await writeCandidates(retained);
      const plan = await prepareLegacyWorkspaceStateReset(workspaceDir, {
        scope: "alias",
        retainedEntry: { workspaceEntry: target, capture: captureCleanupPath },
      });
      const lexical = plan.candidates.map(({ sourcePath }) => sourcePath);
      expect(lexical.length).toBeGreaterThan(0);
      expect(lexical.some((candidate) => retained.includes(candidate))).toBe(false);
      await writeCandidates(lexical);
      await fs.unlink(path.dirname(workspaceDir));

      const result = await removeLegacyWorkspaceStateForReset(plan);

      expect(result.warnings).toEqual([]);
      await expectMissing(lexical);
      for (const candidate of retained) {
        expect(await fs.readFile(candidate, "utf8")).toBe(marker);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "retires verified lexical claims without following a looping retained sibling",
    async () => {
      const targetParent = await createAlias();
      const target = path.join(targetParent, "child");
      await fs.mkdir(target);
      workspaceDir = path.join(workspaceDir, "child");
      const loop = `${target}.attested`;
      await fs.symlink(path.basename(loop), loop);
      const claim = `${loop}.doctor-importing`;
      await writeCandidates([claim]);
      const plan = await prepareLegacyWorkspaceStateReset(workspaceDir, {
        scope: "alias",
        retainedEntry: { workspaceEntry: target, capture: captureCleanupPath },
      });
      const lexical = plan.candidates.map(({ sourcePath }) => sourcePath);
      await writeCandidates(lexical);
      await fs.unlink(path.dirname(workspaceDir));

      const result = await removeLegacyWorkspaceStateForReset(plan);

      expect(result.warnings).toEqual([]);
      await expectMissing(lexical);
      expect((await fs.lstat(loop)).isSymbolicLink()).toBe(true);
      expect(await fs.readFile(claim, "utf8")).toBe(marker);
      await fs.mkdir(workspaceDir, { recursive: true });
      await expect(assertNoUnmigratedWorkspaceState({ workspaceDir })).resolves.toBeUndefined();
    },
  );

  it("rechecks every workspace at lifecycle boundaries after runtime cached absence", async () => {
    const workspaceDirs = [workspaceDir, path.join(homeDir, "secondary")];
    const checkReady = () => assertWorkspaceStateMigrationReady({ workspaceDirs, ...options });
    for (const dir of workspaceDirs) {
      await fs.mkdir(dir, { recursive: true });
      await assertNoUnmigratedWorkspaceState({ workspaceDir: dir });
      await fs.writeFile(path.join(dir, "openclaw-workspace-state.json"), '{"version":1}');
    }
    expect(checkReady).toThrow(
      `Run openclaw doctor --fix. Legacy workspace setup state requires migration for ${workspaceDirs.join(", ")}.`,
    );
    expect(() =>
      assertWorkspaceStateMigrationReady({ workspaceDirs, ...options, operation: "doctor" }),
    ).toThrow("restore the retained setup file or claim from a verified backup");
    for (const dir of workspaceDirs) {
      await fs.unlink(path.join(dir, "openclaw-workspace-state.json"));
    }
    expect(checkReady).not.toThrow();
  });

  it.each(["removed", "retargeted"] as const)(
    "removes captured canonical legacy paths after the configured symlink is %s",
    async (change) => {
      const targetDir = await createAlias();
      const identity = resolveWorkspaceStateIdentity(targetDir);
      const setupPath = path.join(targetDir, "openclaw-workspace-state.json");
      const stateAttestationPath = path.join(
        stateDir,
        "workspace-attestations",
        `${identity.workspaceKey}.attested`,
      );
      const siblingPath = `${targetDir}.attested`;
      const candidates = [setupPath, stateAttestationPath, siblingPath];
      await writeCandidates(candidates);
      const replacement = path.join(homeDir, "replacement-workspace");
      const replacementCandidates = [
        path.join(replacement, "openclaw-workspace-state.json"),
        `${replacement}.attested`,
      ];
      if (change === "retargeted") {
        await writeCandidates(replacementCandidates);
      }

      const plan = await prepare();
      await fs.unlink(workspaceDir);
      if (change === "retargeted") {
        await fs.symlink(
          replacement,
          workspaceDir,
          process.platform === "win32" ? "junction" : "dir",
        );
      }
      const result = await removeLegacyWorkspaceStateForReset(plan);

      expect(result.warnings).toEqual([]);
      await expectMissing(candidates);
      if (change === "retargeted") {
        await expect(fs.readFile(replacementCandidates[0]!, "utf8")).resolves.toBe(
          '{"version":1}\n',
        );
        await expect(fs.readFile(replacementCandidates[1]!, "utf8")).resolves.toBe(marker);
      } else {
        await expectMissing([workspaceDir]);
      }
    },
  );

  it.each(["removed", "retargeted"] as const)(
    "cleans captured sibling markers after a parent alias is %s",
    async (change) => {
      const parent = path.join(homeDir, "real-parent");
      const alias = path.join(homeDir, "parent-alias");
      workspaceDir = path.join(alias, "child");
      await fs.mkdir(path.join(parent, "child"), { recursive: true });
      await fs.symlink(parent, alias, process.platform === "win32" ? "junction" : "dir");
      const sibling = path.join(parent, "child.attested");
      const claim = `${sibling}.doctor-importing`;
      await writeCandidates([sibling, claim]);
      const plan = await prepare();
      await fs.unlink(alias);
      const replacement = path.join(homeDir, "replacement-parent");
      const replacementMarker = path.join(replacement, "child.attested");
      if (change === "retargeted") {
        await fs.mkdir(path.join(replacement, "child"), { recursive: true });
        await writeCandidates([replacementMarker]);
        await fs.symlink(replacement, alias, process.platform === "win32" ? "junction" : "dir");
      }
      const result = await removeLegacyWorkspaceStateForReset(plan);
      expect(result.warnings).toEqual([]);
      await expectMissing([sibling, claim]);
      if (change === "retargeted") {
        expect(await fs.readFile(replacementMarker, "utf8")).toBe(marker);
      }
    },
  );

  it("retains replacement root contents with a cleanup warning", async () => {
    const setupPath = path.join(workspaceDir, "openclaw-workspace-state.json");
    await writeCandidates([setupPath]);
    const plan = await prepare();
    const retiredRoot = path.join(homeDir, "retired-workspace");
    await fs.rename(workspaceDir, retiredRoot);
    await writeCandidates([setupPath], "replacement workspace state\n");

    const result = await removeLegacyWorkspaceStateForReset(plan);

    expect(result.removedPaths).not.toContain(setupPath);
    expect(result.warnings).toContainEqual(expect.stringContaining(setupPath));
    await expect(fs.readFile(setupPath, "utf8")).resolves.toBe("replacement workspace state\n");
    await expect(
      fs.readFile(path.join(retiredRoot, path.basename(setupPath)), "utf8"),
    ).resolves.toBe('{"version":1}\n');
  });

  it("does not follow a symlinked attestation directory during reset", async () => {
    const markerPath = paths.stateDirAttestationPaths[0]!;
    const externalDir = path.join(homeDir, "external-attestations");
    const externalMarker = path.join(externalDir, path.basename(markerPath));
    await fs.mkdir(path.dirname(path.dirname(markerPath)), { recursive: true });
    await writeCandidates([externalMarker]);
    await fs.symlink(externalDir, path.dirname(markerPath));

    const result = await removeLegacyWorkspaceStateForReset(await prepare());

    expect(result.warnings.length).toBeGreaterThan(0);
    await expect(fs.readFile(externalMarker, "utf8")).resolves.toContain(
      LEGACY_WORKSPACE_ATTESTATION_HEADER,
    );
  });
});
