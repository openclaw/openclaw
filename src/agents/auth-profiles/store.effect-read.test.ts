import { afterEach, expect, it, vi } from "vitest";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import * as credentialAuthority from "../../state/user-model-account-authority.js";
import { observeMainThreadFs } from "../../test-utils/main-thread-fs-spies.test-support.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as persistedReceipts from "./persisted-rows-receipt.js";
import { setRuntimeAuthProfileStoreSnapshot } from "./runtime-snapshots.js";
import { createAuthProfileStoreRuntime } from "./store.js";
import type { AuthProfileStore } from "./types.js";

const {
  saveAuthProfileStore: save,
  withAuthProfileStoreAtEffect: atEffect,
  updateAuthProfileStoreWithLock: update,
} = createAuthProfileStoreRuntime({
  listRuntimeExternalAuthProfiles: () => [],
  overlayExternalAuthProfiles: (store) => store,
  withPreparedExternalAuthProfiles: async (_params, run) => run(),
});
const profileId = "fixture:selected";
const store: AuthProfileStore = {
  version: 1,
  profiles: {
    [profileId]: { type: "token", provider: "fixture", token: "synthetic-credential" },
  },
};
const saveOptions = { filterExternalAuthProfiles: false, syncExternalCli: false };
afterEach(() => vi.restoreAllMocks());
const withState = (run: Parameters<typeof withOpenClawTestState>[1]) =>
  withOpenClawTestState({ scenario: "minimal" }, run);
const options = (inheritedAuthDir?: string) => ({
  profileId,
  inheritedAuthDir,
  externalCli: { mode: "none" as const },
});
function seed(agentDir?: string, inherited: AuthProfileStore["profiles"] = {}) {
  save({ version: 1, profiles: inherited }, undefined, saveOptions);
  save(store, agentDir, saveOptions);
}

function revokeCredential(agentDir?: string) {
  return update({
    agentDir,
    saveOptions,
    updater(current) {
      delete current.profiles[profileId];
      return true;
    },
  });
}

it.each(["unchanged", "revoked", "unknown"] as const)(
  "waits for credential publication before reading an account (%s)",
  async (outcome) => {
    await withState(async (state) => {
      const agentDir = state.agentDir("effect");
      seed(agentDir);
      const publication = credentialAuthority.beginAuthProfileCredentialBatch(
        captureOpenClawStateWorkerContext(),
      );
      const attempted = Promise.withResolvers<void>();
      const capture = credentialAuthority.captureAuthProfileCredentialAuthority;
      vi.spyOn(credentialAuthority, "captureAuthProfileCredentialAuthority").mockImplementation(
        (...args) => {
          const authority = capture(...args);
          return {
            ...authority,
            assertCurrent() {
              try {
                authority.assertCurrent();
              } finally {
                attempted.resolve();
              }
            },
          };
        },
      );
      let settled = false;
      let consumerCalls = 0;
      let disclosed = false;
      const reading = atEffect(agentDir, options(agentDir), async (reader) => {
        consumerCalls++;
        const value = await reader.read();
        reader.assertCurrent();
        disclosed = true;
        return value;
      }).then(
        (value) => {
          settled = true;
          return { value };
        },
        (error: unknown) => {
          settled = true;
          return { error };
        },
      );
      try {
        await attempted.promise;
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect(settled).toBe(false);
        if (outcome === "revoked") {
          await revokeCredential(agentDir);
        }
        publication.finish(outcome !== "unknown");
        const result = await reading;
        expect(consumerCalls).toBe(1);
        expect(disclosed).toBe(outcome === "unchanged");
        if (outcome === "unchanged") {
          expect("value" in result && result.value.profiles).toEqual(store.profiles);
        } else {
          expect("error" in result && result.error).toMatchObject({
            message:
              outcome === "revoked"
                ? "Auth profile store changed before the effect"
                : "Auth profile credential authority is unavailable; retry after owner recovery",
          });
        }
      } finally {
        publication.finish(true);
        await reading;
      }
    });
  },
);

it.each(["agent", "shared", "agent+shared"] as const)(
  "reads the admitted %s auth owner at an effect without main-thread SQL",
  async (kind) => {
    await withState(async (state) => {
      const agentDir = kind === "shared" ? undefined : state.agentDir("effect");
      const inherited: AuthProfileStore["profiles"] =
        kind === "agent+shared" ? { "fixture:shared": store.profiles[profileId]! } : {};
      seed(agentDir, inherited);
      const expected = { ...inherited, ...store.profiles };
      setRuntimeAuthProfileStoreSnapshot({ version: 1, profiles: {} }, agentDir);
      const sql = observeMainThreadSql();
      sql.calibrate();
      let retained: (() => void) | undefined;
      try {
        await atEffect(
          agentDir,
          options(kind === "agent" ? agentDir : undefined),
          async (reader) => {
            retained = reader.assertCurrent;
            expect((await reader.read()).profiles).toEqual(expected);
            reader.assertCurrent();
            sql.expectIdle();
          },
        );
        expect(retained).toThrow("no longer active");
        sql.expectIdle();
      } finally {
        sql.restore();
      }
    });
  },
);

it.each(["agent", "shared"] as const)(
  "refuses disclosure without rereading after the %s owner revokes a prepared credential",
  async (kind) => {
    await withState(async (state) => {
      const agentDir = kind === "agent" ? state.agentDir("effect") : undefined;
      seed(agentDir);
      let disclosed = false;
      const sql = observeMainThreadSql();
      sql.calibrate();
      try {
        await expect(
          atEffect(agentDir, options(agentDir), async (reader) => {
            await reader.read();
            await revokeCredential(agentDir);
            reader.assertCurrent();
            disclosed = true;
          }),
        ).rejects.toThrow("Auth profile store changed");
        expect(disclosed).toBe(false);
        sql.expectIdle();
      } finally {
        sql.restore();
      }
    });
  },
);

it("settles an accepted disclosure when credentials change afterward", async () => {
  await withState(async (state) => {
    const agentDir = state.agentDir("effect");
    seed(agentDir);
    let disclosures = 0;
    await atEffect(agentDir, options(agentDir), async (reader) => {
      await reader.read();
      reader.assertCurrent();
      disclosures++;
      await revokeCredential(agentDir);
    });
    expect(disclosures).toBe(1);
  });
});

it("refuses disclosure without a live shared-state owner", async () => {
  await withState(async (state) => {
    const agentDir = state.agentDir("effect");
    await expect(
      atEffect(agentDir, { inheritedAuthDir: agentDir, externalCli: { mode: "none" } }, (reader) =>
        reader.read(),
      ),
    ).rejects.toThrow("requires a live shared-state owner");
  });
});

it("invalidates the first cold effect read after a committed worker write without receipt filesystem discovery", async () => {
  await withState(async (state) => {
    save({ version: 1, profiles: {} }, undefined, saveOptions);
    const agentDir = state.agentDir("cold-effect");
    using filesystem = observeMainThreadFs();
    const receipt = persistedReceipts.readAuthProfileRowsReceipt;
    let receiptLookups = 0;
    using observation = vi
      .spyOn(persistedReceipts, "readAuthProfileRowsReceipt")
      .mockImplementation((...args) => {
        const before = filesystem.count();
        try {
          return receipt(...args);
        } finally {
          receiptLookups += filesystem.count() - before;
        }
      });
    const sql = observeMainThreadSql();
    sql.calibrate();
    let disclosed = false;
    try {
      await expect(
        atEffect(agentDir, options(agentDir), async (reader) => {
          expect((await reader.read()).profiles).toEqual({});
          await update({
            agentDir,
            saveOptions,
            updater(current) {
              current.profiles[profileId] = store.profiles[profileId]!;
              return true;
            },
          });
          reader.assertCurrent();
          disclosed = true;
        }),
      ).rejects.toThrow("Auth profile store changed");
      expect(disclosed).toBe(false);
      await atEffect(agentDir, options(agentDir), async (reader) => {
        expect((await reader.read()).profiles).toEqual(store.profiles);
        reader.assertCurrent();
      });
      sql.expectIdle();
      expect(observation).toHaveBeenCalled();
      expect(receiptLookups).toBe(0);
    } finally {
      sql.restore();
    }
  });
});
