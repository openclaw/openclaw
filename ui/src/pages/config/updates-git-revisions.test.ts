/* @vitest-environment jsdom */

import { beforeEach, expect, it } from "vitest";
import { i18n } from "../../i18n/index.ts";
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
  // The commit subjects describe the old upstream; the comparison follows the new one.
  expect(commits()).toBeNull();
  expect(compare()).toBe(
    `https://github.com/openclaw/openclaw/compare/${"a".repeat(40)}...${"c".repeat(40)}`,
  );

  mountUpdates(createProps());
  expect(commits()).toBeNull();
});
