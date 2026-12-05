import { describe, expect, it } from "vitest";
import {
  residentPackageManifestBytes,
  resolveWorkerCellExport,
} from "../../scripts/e2e/lib/upgrade-survivor/worker-cell-package.mjs";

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
