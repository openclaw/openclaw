/* @vitest-environment jsdom */

import { beforeEach, describe, expect, it } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { createUpdateRunFixture } from "../../test-helpers/update-run.ts";
import {
  createUpdatesViewDom,
  createUpdatesViewProps as createProps,
} from "./updates.test-support.ts";

let mountUpdates: ReturnType<typeof createUpdatesViewDom>["mountUpdates"];
let now: ReturnType<typeof createUpdatesViewDom>["now"];

beforeEach(async () => {
  await i18n.setLocale("en");
  ({ now, mountUpdates } = createUpdatesViewDom());
});

describe("running update status", () => {
  it.each(["read error", "separate campaign", "same campaign"] as const)(
    "keeps executing run status distinct from %s",
    (scenario) => {
      const update: NonNullable<Parameters<typeof createProps>[0]>["update"] = {
        updateRun: createUpdateRunFixture(),
      };
      if (scenario === "read error") {
        update.updateStatusBanner = {
          source: "read",
          tone: "danger",
          text: "update.runs.get timed out",
        };
      } else {
        const separate = scenario === "separate campaign";
        update.updateSchedule = {
          channel: separate ? "dev" : "stable",
          autoEnabled: true,
          campaign: {
            id: scenario,
            state: separate ? "waiting-for-idle" : "applying",
            announcedAtMs: 1_000,
            forceAtMs: 762_000,
            updatedAtMs: 1_000,
          },
        };
        if (separate) {
          update.updateRun = createUpdateRunFixture({
            target: { kind: "git", sha: "b".repeat(40) },
            steps: [{ step: "build", status: "in_progress" }],
            updatedAtMs: 900,
          });
          update.updateStatusRefreshing = true;
          update.updateStatusCheckBanner = {
            mode: "manual",
            tone: "warn",
            text: "Could not fetch upstream",
          };
          update.updateSchedule.install = { kind: "git" };
          update.updateSchedule.target = {
            kind: "git",
            upstreamRef: "origin/main",
            upstreamSha: "a".repeat(40),
            commitsBehind: 3,
          };
        } else {
          update.updateRun = createUpdateRunFixture({ origin: { campaignId: scenario } });
        }
      }
      mountUpdates(
        createProps({ updateBusy: true, update, statusRead: new Promise<boolean>(() => {}) }),
      );
      const current = now();
      expect(current.dataset.tone).toBe("accent");
      expect(current.querySelector('[data-step="prepare"]')?.getAttribute("aria-current")).toBe(
        "step",
      );
      if (scenario === "read error") {
        expect(current.textContent).toContain("update.runs.get timed out");
      } else if (scenario === "separate campaign") {
        expect(current.querySelector(".updates-event__title")?.textContent).toBe(
          "Updating to bbbbbbb",
        );
        expect(current.textContent).not.toContain("aaaaaaaa");
        const queued = current.querySelector("[role='timer']");
        expect(queued?.textContent).toBe("Next: Waiting for active work · forced update in 12:41");
        expect(queued?.getAttribute("aria-live")).toBe("off");
      } else {
        expect(current.querySelector(".updates-event__title")?.textContent).toBe(
          "Updating to 2026.9.2",
        );
        expect(current.querySelector("[role='timer']")).toBeNull();
      }
    },
  );
});
