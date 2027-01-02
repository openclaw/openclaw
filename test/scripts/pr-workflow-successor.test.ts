import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture } from "./pr-workflow-successor-selection.test-support.js";
import {
  advanceSuccessorMain,
  bindingRef,
  describePosix,
  expectExit,
} from "./pr-workflow-successor.test-support.js";

describePosix("workflow successor selection handoff", () => {
  it.each(["initial", "tracking", "handoff", "qualification"] as const)(
    "retains the selected workflow when unrelated main advances during %s",
    (phase) => {
      const f = fixture();
      const changed = phase === "initial" || phase === "qualification";
      const selectedTree = f.git(f.repo, "rev-parse", `${f.current}^{tree}`);
      let tree = selectedTree;
      if (changed) {
        const path = "unrelated-change.md";
        const inventory = f.git(
          f.repo,
          "show",
          `${f.current}:scripts/pr-lib/wrapper-components.txt`,
        );
        expect(inventory.split("\n")).not.toContain(path);
        writeFileSync(join(f.repo, path), "Unrelated documentation\n");
        f.git(f.repo, "add", "--", path);
        tree = f.git(f.repo, "write-tree");
        expect(tree).not.toBe(selectedTree);
      }
      const advanced = f.git(
        f.repo,
        "commit-tree",
        "-S",
        tree,
        "-p",
        f.current,
        "-m",
        "Unrelated main advance",
      );
      if (changed) {
        f.git(f.repo, "reset", "--hard", f.current);
      }
      const { fetched, handoff, extra } = advanceSuccessorMain(f, advanced, phase);
      const initial = phase === "initial" ? advanced : f.current;
      expect(
        f.git(f.repo, "rev-parse", "refs/heads/main", "refs/remotes/origin/main").split("\n"),
      ).toEqual([initial, initial]);
      const previousArchives = new Set(readdirSync(join(f.worktree, ".local")));
      expectExit(f.transition(extra), 0);
      if (phase === "tracking" || phase === "handoff") {
        expect(readFileSync(handoff, "utf8").trim().split("\n")).toEqual([
          phase === "tracking" ? f.current : advanced,
          advanced,
        ]);
      }
      expect(readFileSync(fetched, "utf8").trim()).toBe(
        phase === "tracking" ? f.current : advanced,
      );
      expect(JSON.parse(f.git(f.repo, "show", `${bindingRef}:binding.json`))).toMatchObject({
        predecessor: f.binding,
        source: f.current,
        continuation: { head: f.head, tree: f.tree, hostedHead: f.hosted, review: f.review },
      });
      f.expectAbsent("gates.env");
      const archives = readdirSync(join(f.worktree, ".local")).filter(
        (name) => name.startsWith("prep-evidence.") && !previousArchives.has(name),
      );
      expect(archives).toHaveLength(1);
      expect(readFileSync(f.local(`${archives[0]}/gates.env`))).toEqual(f.originalGate);
      expect(f.prepGit("branch", "--show-current")).toBe("pr-42-prep");
      expect(f.git(f.repo, "rev-parse", "topic")).toBe(f.hosted);
      f.unchanged();
    },
  );

  it.each(
    (["initial", "qualification"] as const).flatMap((phase) =>
      [
        "content",
        "mode",
        "inventory addition",
        "inventory removal",
        "missing inventory",
        "nonancestor",
      ].map((fault) => ({ phase, fault })),
    ),
  )("refuses $fault during $phase without retiring qualification", ({ phase, fault }) => {
    const f = fixture();
    const component = "scripts/lib/record-shared.mjs";
    const inventory = "scripts/pr-lib/wrapper-components.txt";
    if (fault === "content") {
      writeFileSync(join(f.repo, component), readFileSync(join(f.repo, component), "utf8") + "\n");
    } else if (fault === "inventory addition") {
      writeFileSync(join(f.repo, "docs/new-component.md"), "new wrapper input\n");
      writeFileSync(
        join(f.repo, inventory),
        readFileSync(join(f.repo, inventory), "utf8") + "docs/new-component.md\n",
      );
    } else if (fault === "inventory removal") {
      const before = readFileSync(join(f.repo, inventory), "utf8");
      expect(before.split("\n")).toContain(component);
      writeFileSync(
        join(f.repo, inventory),
        before
          .split("\n")
          .filter((path) => path !== component)
          .join("\n"),
      );
    } else if (fault === "missing inventory") {
      f.git(f.repo, "rm", inventory);
    }
    f.git(f.repo, "add", "--all");
    if (fault === "mode") {
      f.git(f.repo, "update-index", "--chmod=+x", component);
    }
    const advanced = f.git(
      f.repo,
      "commit-tree",
      "-S",
      f.git(f.repo, "write-tree"),
      "-p",
      fault === "nonancestor" ? f.source : f.current,
      "-m",
      "Changed qualification source",
    );
    f.git(f.repo, "reset", "--hard", f.current);
    const previousArchives = readdirSync(join(f.worktree, ".local")).filter((name) =>
      name.startsWith("prep-evidence."),
    );
    const { fetched, extra } = advanceSuccessorMain(f, advanced, phase);
    const result = f.transition(extra);
    if (phase === "qualification") {
      expect(readFileSync(fetched, "utf8").trim()).toBe(advanced);
    } else {
      expect(existsSync(fetched)).toBe(false);
    }
    expectExit(result, 1);
    expect(result.stdout + result.stderr).toContain(
      fault === "nonancestor" || (phase === "initial" && fault === "missing inventory")
        ? "Git read failed"
        : phase === "initial" || fault === "mode"
          ? "Workflow successor differs from authenticated current main"
          : "Current main workflow changed",
    );
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    expect(f.readLocal("gates.env")).toEqual(f.originalGate);
    expect(
      readdirSync(join(f.worktree, ".local")).filter((name) => name.startsWith("prep-evidence.")),
    ).toEqual(previousArchives);
    f.unchanged();
  });

  it("refuses a selected workflow that does not descend from the bound source", () => {
    const f = fixture();
    const tree = f.git(f.repo, "rev-parse", `${f.current}^{tree}`);
    const selected = f.git(f.repo, "commit-tree", "-S", tree, "-m", "Unrelated workflow root");
    const advanced = f.git(
      f.repo,
      "commit-tree",
      "-S",
      tree,
      "-p",
      f.current,
      "-p",
      selected,
      "-m",
      "Main includes both workflow histories",
    );
    f.git(f.repo, "merge-base", "--is-ancestor", f.source, advanced);
    f.git(f.repo, "merge-base", "--is-ancestor", selected, advanced);
    const previousArchives = readdirSync(join(f.worktree, ".local")).filter((name) =>
      name.startsWith("prep-evidence."),
    );
    const { fetched, extra } = advanceSuccessorMain(f, advanced, "initial");
    const result = f.run(
      "prepare-workflow-successor",
      f.args({ "--to-workflow": selected }),
      extra,
    );
    expectExit(result, 1);
    expect(result.stdout + result.stderr).toContain("Git read failed");
    expect(existsSync(fetched)).toBe(false);
    expect(f.git(f.repo, "rev-parse", bindingRef)).toBe(f.binding);
    expect(f.readLocal("gates.env")).toEqual(f.originalGate);
    expect(
      readdirSync(join(f.worktree, ".local")).filter((name) => name.startsWith("prep-evidence.")),
    ).toEqual(previousArchives);
    f.unchanged();
  });
});
