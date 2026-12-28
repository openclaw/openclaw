/* @vitest-environment jsdom */

import { beforeEach, expect, it } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createUpdateRunFixture } from "../../test-helpers/update-run.ts";
import {
  createUpdatesViewDom,
  createUpdatesViewProps as createProps,
} from "./updates.test-support.ts";

let container: ReturnType<typeof createUpdatesViewDom>["container"];
let mountUpdates: ReturnType<typeof createUpdatesViewDom>["mountUpdates"];
let now: ReturnType<typeof createUpdatesViewDom>["now"];

beforeEach(async () => {
  await i18n.setLocale("en");
  ({ container, now, mountUpdates } = createUpdatesViewDom());
});

it("renders bounded dev commit details only when supplied", () => {
  const props = createProps({
    update: {
      updateSchedule: {
        channel: "dev",
        autoEnabled: false,
        install: {
          kind: "git",
          git: {
            status: "behind",
            currentSha: "a".repeat(40),
            upstreamSha: "b".repeat(40),
            repositoryUrl: "https://github.com/openclaw/openclaw",
            commitsBehind: 2,
          },
        },
        target: {
          kind: "git",
          upstreamRef: "origin/main",
          upstreamSha: "b".repeat(40),
          commitsBehind: 2,
        },
      },
      updateAvailable: {
        currentVersion: "2026.8.1",
        latestVersion: "2026.8.1",
        channel: "dev",
        currentSha: "a".repeat(40),
        upstreamRef: "origin/main",
        upstreamSha: "b".repeat(40),
        commitsBehind: 2,
        commits: [
          { sha: "b123456", subject: "Add held update campaigns" },
          { sha: "a987654", subject: "Show dev commit details" },
        ],
      },
    },
  });
  mountUpdates(props);

  const commits = () => container.querySelector(".updates-commits");
  expect(commits()?.querySelectorAll("li")).toHaveLength(2);
  expect(commits()?.textContent).toContain("b123456");
  expect(commits()?.textContent).toContain("Show dev commit details");
  expect(now().querySelector(".updates-event__title")?.textContent).toBe("2 new commits on main");
  const compare = () => now().querySelector<HTMLAnchorElement>("a[target='_blank']")?.href;
  expect(compare()).toBe(
    `https://github.com/openclaw/openclaw/compare/${"a".repeat(40)}...${"b".repeat(40)}`,
  );

  const refreshedGit = {
    status: "behind" as const,
    currentSha: "a".repeat(40),
    upstreamSha: "c".repeat(40),
    repositoryUrl: "https://github.com/openclaw/openclaw",
    commitsBehind: 2,
  };
  mountUpdates(
    createProps({
      update: {
        ...props.update,
        updateSchedule: {
          channel: "dev",
          autoEnabled: false,
          install: { kind: "git", git: refreshedGit },
        },
      },
    }),
  );
  expect(commits()).toBeNull();
  expect(compare()).toBe(
    `https://github.com/openclaw/openclaw/compare/${"a".repeat(40)}...${"c".repeat(40)}`,
  );

  mountUpdates(createProps());
  expect(commits()).toBeNull();
});

it.each([false, true])(
  "lists a same-version Git update and folds only unchanged runs (full: %s)",
  async (full) => {
    const [oldSha, newSha] = ["a".repeat(40), "b".repeat(40)];
    const run = (
      runId: string,
      createdAtMs: number,
      patch: Parameters<typeof createUpdateRunFixture>[0],
    ) =>
      createUpdateRunFixture({
        runId,
        createdAtMs,
        phase: "finished",
        status: "succeeded",
        ...patch,
      });
    const gitRun = (runId: string, createdAtMs: number, sha: string, buildId: string) =>
      run(runId, createdAtMs, {
        target: { kind: "git", sha },
        before: { version: "2026.8.1", sha: oldSha, buildId: "build-old" },
        after: { version: "2026.8.1", buildId },
      });
    const failed = { status: "failed", reason: "build-failed" } as const;
    const runs = [
      gitRun("git-change", 50, newSha, "build-new"),
      run("failed-1", 40, failed),
      run("failed-2", 30, failed),
      gitRun("no-op", 20, oldSha, "build-rebuilt"),
      run("already-current", 10, { status: "skipped", reason: "already-current" }),
    ];
    mountUpdates({
      ...createProps({ historyClient: { request: async () => ({ runs }) } as never }),
      full,
    });

    const entry = await waitForSolid(() => {
      const found = container.querySelector<HTMLElement>('[data-run-id="git-change"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(entry.querySelector(".updates-event__title")?.textContent).toBe(
      "Updated to 2026.8.1 (bbbbbbb)",
    );
    expect(entry.querySelector(".updates-event__meta")?.textContent).toContain("from aaaaaaa");
    expect(container.querySelector('[data-run-id="no-op"]')).toBeNull();
    expect(container.textContent).toContain("2 checks with no new version");
  },
);
