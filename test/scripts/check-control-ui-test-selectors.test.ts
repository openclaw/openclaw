import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProductionIndex,
  findDeadAbsenceSelectors,
} from "../../scripts/check-control-ui-test-selectors.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function repo(files: Record<string, string>) {
  const root = tempDirs.make("openclaw-test-selectors-");
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
  const env = createNestedGitEnv();
  execFileSync("git", ["init", "-q"], { cwd: root, env });
  execFileSync("git", ["add", "."], { cwd: root, env });
  return root;
}

describe("check-control-ui-test-selectors", () => {
  it("reports absence assertions on selectors production never renders", () => {
    const sources = new Map([
      [
        "ui/src/view.test.ts",
        [
          'expect(host.querySelector(".panel__retired")).toBeNull();',
          'expect(await page.locator("[data-old-flag]").count()).toBe(0);',
          'expect(host.querySelector(".panel__missing")).not.toBeNull();',
          'expect(host.querySelector(".panel__live")).toBeNull();',
        ].join("\n"),
      ],
    ]);
    const dead = findDeadAbsenceSelectors(sources, (selector) => selector === "panel__live");
    expect(dead).toEqual([
      { file: "ui/src/view.test.ts", line: 1, selector: "panel__retired" },
      { file: "ui/src/view.test.ts", line: 2, selector: "data-old-flag" },
    ]);
  });

  it("accepts selectors the test renders itself", () => {
    const sources = new Map([
      [
        "ui/src/slot.test.tsx",
        [
          'const editor = <div data-memory-editor class="slot__fixture" />;',
          'expect(host.querySelector("[data-memory-editor]")).toBeNull();',
          'expect(host.querySelector(".slot__fixture")).toBeNull();',
        ].join("\n"),
      ],
    ]);
    expect(findDeadAbsenceSelectors(sources, () => false)).toEqual([]);
  });

  it("matches exact classes, dataset writes and template-built classes", () => {
    const root = repo({
      "ui/src/view.tsx": [
        '<div class="panel__status-announcement" />;',
        "el.dataset.pluginSlot = id;",
        "<div class={`picker__${props.kind}-popover`} />;",
      ].join("\n"),
      "ui/src/view.test.ts": '"panel__status";',
    });
    const rendered = createProductionIndex(root, [
      "panel__status",
      "panel__status-announcement",
      "data-plugin-slot",
      "picker__where-popover",
      "picker__where-panel",
    ]);
    expect(rendered("panel__status")).toBe(false);
    expect(rendered("panel__status-announcement")).toBe(true);
    expect(rendered("data-plugin-slot")).toBe(true);
    expect(rendered("picker__where-popover")).toBe(true);
    expect(rendered("picker__where-panel")).toBe(false);
  });
});
