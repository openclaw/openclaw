import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  residentPackageManifestBytes,
  resolveWorkerCellExport,
} from "../../scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temp = useAutoCleanupTempDirTracker(afterEach);

describe("worker cell owner exports", () => {
  it("resolves named or minified owner exports without substituting another symbol", () => {
    expect(resolveWorkerCellExport("export { loadSnapshot, other as a };", "loadSnapshot")).toBe(
      "loadSnapshot",
    );
    expect(
      resolveWorkerCellExport("export { loadSnapshot as c, close as r };", "loadSnapshot"),
    ).toBe("c");
    expect(
      resolveWorkerCellExport("export { other as loadSnapshot };", "loadSnapshot"),
    ).toBeUndefined();
    expect(
      resolveWorkerCellExport("export { loadSnapshot } from './different.mjs';", "loadSnapshot"),
    ).toBeUndefined();
    expect(() =>
      resolveWorkerCellExport("export { loadSnapshot as a, loadSnapshot as b };", "loadSnapshot"),
    ).toThrow("Ambiguous");
  });
});

it("derives resident manifest bytes by removing only development dependencies and prepare", () => {
  const packed = {
    name: "openclaw",
    version: "2026.12.2-first-hop.0",
    devDependencies: { typescript: "7.1.0" },
    scripts: { prepare: "development hook", preprepare: "retain", postinstall: "runtime hook" },
    publishConfig: { access: "public" },
    workspaces: ["retain"],
  };
  const expected = {
    name: packed.name,
    version: packed.version,
    scripts: { preprepare: "retain", postinstall: "runtime hook" },
    publishConfig: packed.publishConfig,
    workspaces: packed.workspaces,
  };
  expect(residentPackageManifestBytes(Buffer.from(JSON.stringify(packed))).toString()).toBe(
    `${JSON.stringify(expected, null, 2)}\n`,
  );
  expect(packed.devDependencies).toEqual({ typescript: "7.1.0" });
  expect(packed.scripts.prepare).toBe("development hook");
});

it.skipIf(process.platform === "win32")(
  "verifies frozen and legacy resident manifests without ignoring payload changes",
  () => {
    const root = temp.make("upgrade-survivor-identity-");
    const pkg = path.join(root, "package");
    const tarball = path.join(root, "candidate.tgz");
    const manifestPath = path.join(pkg, "package.json");
    const commit = "a".repeat(40);
    const version = "2026.12.5";
    const manifest = Buffer.from(
      JSON.stringify({ name: "openclaw", version, devDependencies: { typescript: "7.1.0" } }),
    );
    mkdirSync(path.join(pkg, "dist"), { recursive: true });
    writeFileSync(manifestPath, manifest);
    writeFileSync(path.join(pkg, "dist/build-info.json"), JSON.stringify({ version, commit }));
    writeFileSync(path.join(pkg, "openclaw.mjs"), "export {};");
    execFileSync("tar", ["-czf", tarball, "-C", root, "package"]);
    const script = fileURLToPath(
      new URL("../../scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs", import.meta.url),
    );
    const run = (mode: string) =>
      spawnSync("node", [script, mode, pkg, tarball], {
        encoding: "utf8",
        env: {
          ...process.env,
          OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT: root,
          OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT: root,
          OPENCLAW_DOCKER_E2E_SELECTED_SHA: commit,
        },
      });
    const expectVerified = (mode: string) => {
      const result = run(mode);
      expect(result.status, result.stderr).toBe(0);
    };
    expectVerified("candidate");
    expectVerified("installed-resident");
    writeFileSync(manifestPath, residentPackageManifestBytes(manifest));
    expectVerified("installed-resident");
    expect(run("installed").status).toBe(1);
    writeFileSync(manifestPath, JSON.stringify({ name: "openclaw", version, license: "MIT" }));
    expect(run("installed-resident").stderr).toContain(
      "Installed application payload differs from the frozen tarball",
    );
    writeFileSync(manifestPath, manifest);
    writeFileSync(path.join(pkg, "openclaw.mjs"), "export const modified = true;");
    expect(run("installed-resident").stderr).toContain(
      "Installed application payload differs from the frozen tarball",
    );
  },
);
