import "./session-entry-patch-delivery.test-support.js";
import { expect, it, vi } from "vitest";
import { renderAssistantRequestFailureCopy } from "../../agents/failover/assistant-request-failure-copy.js";
import { formatErrorMessageWithCode } from "../../infra/errors.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { patchSessionEntryCore as patchInternalSessionEntry } from "./session-accessor.sqlite-entry.js";
import { createSessionCompoundWorkerFixture as fixture } from "./session-compound-worker.test-support.js";

const { getSessionEntryPatchDelivery, observeCommitAdmission } =
  await import("./session-entry-patch-delivery.test-support.js");
const delivery = getSessionEntryPatchDelivery();

it.each(["cancelled", "retired", "unknown"] as const)(
  "keeps one prepared dispatch across a busy BEGIN (%s)",
  async (outcome) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const f = fixture();
      const getAdmission = observeCommitAdmission();
      const update = vi.fn(() => ({ label: "prepared once" }));
      const onCommitted = vi.fn();
      const retired = new Error("patch source retired");
      const blocker = new (requireNodeSqlite().DatabaseSync)(f.database.path);
      let grants = 0;
      const controller = new AbortController();
      delivery.afterCommit = () => {
        const admission = getAdmission();
        if (!admission || outcome !== "unknown") {
          throw new Error("Unexpected patch commit");
        }
        vi.spyOn(admission, "settlement", "get").mockReturnValue({ kind: "unknown" });
        throw new Error("lost settlement");
      };
      try {
        expect(blocker.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
        const result = patchInternalSessionEntry(f.scope, update, {
          skipMaintenance: true,
          signal: controller.signal,
          workerGuard: {
            assertCurrent() {
              if (grants === 2 && outcome === "retired") {
                throw retired;
              }
            },
          },
          shouldCommit() {
            if (++grants === 1) {
              blocker.exec("BEGIN IMMEDIATE");
              if (outcome === "unknown") {
                controller.abort();
              }
              return true;
            }
            blocker.exec("ROLLBACK");
            return outcome !== "cancelled";
          },
          onCommitted,
        });
        if (outcome === "cancelled") {
          await expect(result).resolves.toBeNull();
        } else if (outcome === "retired") {
          await expect(result).rejects.toThrow(retired);
        } else {
          await expect(result).rejects.toSatisfy(hasSqliteWorkerOutcomeUnknown);
        }
        expect(grants).toBe(2);
        expect(update).toHaveBeenCalledOnce();
        expect(
          delivery.commands.filter((type) => type === "session.entry.patch.commit"),
        ).toHaveLength(1);
        expect(onCommitted).toHaveBeenCalledTimes(outcome === "unknown" ? 1 : 0);
        expect(f.read()?.label).toBe(outcome === "unknown" ? "prepared once" : "initial");
      } finally {
        blocker.close();
      }
    });
  },
);

it("retains the storage failure when unknown patch publication also fails", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = fixture();
    const storageFailure = Object.assign(new Error("database or disk is full"), {
      code: "SQLITE_FULL",
    });
    const publicationFailure = new Error("Session fact installation failed");
    const getAdmission = observeCommitAdmission();
    delivery.afterCommit = () => {
      const nativeAdmission = getAdmission();
      expect(nativeAdmission).toBeDefined();
      if (!nativeAdmission) {
        throw new Error("Patch did not reach native commit admission");
      }
      vi.spyOn(nativeAdmission, "settlement", "get").mockReturnValue({ kind: "unknown" });
      throw storageFailure;
    };
    const update = vi.fn(() => ({ label: "committed once" }));
    await expect(
      patchInternalSessionEntry(f.scope, update, {
        workerGuard: {},
        onCommitted() {
          throw publicationFailure;
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(hasSqliteWorkerOutcomeUnknown(error)).toBe(true);
      expect(formatErrorMessageWithCode(error)).toContain(publicationFailure.message);
      const storageOutcome = classifyGatewayStorageFailure(error);
      expect(storageOutcome).toBe("session_actor_reconciliation");
      expect(
        renderAssistantRequestFailureCopy({
          storageFailure: storageOutcome,
        }),
      ).toMatch(/check.*history.*before trying again/i);
      return true;
    });
    expect(update).toHaveBeenCalledOnce();
    expect(f.read()?.label).toBe("committed once");
  });
});
