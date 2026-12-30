import { afterEach, expect, it, vi } from "vitest";
import { sessionPlacementRecoveryExactStorageKey } from "../../lib/sessions/session-placement-recovery-storage-key.ts";
import { restoreDraftOwner } from "./draft-navigation-handoff.ts";

const gatewayUrl = "ws://gateway.example";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([
  { account: "account-a", restores: 2 },
  { account: "account-b", restores: 1 },
])("restores a late claim only for the account in use: $account", async ({ account, restores }) => {
  let grant = () => {};
  vi.stubGlobal("navigator", {
    locks: {
      request: async (
        _name: string,
        _options: LockOptions,
        callback: (lock: object) => unknown,
      ) => {
        await new Promise<void>((resolve) => {
          grant = resolve;
        });
        void callback({});
      },
    },
  });
  localStorage.setItem(
    sessionPlacementRecoveryExactStorageKey(gatewayUrl, "account-a", `agent:main:late-${account}`),
    JSON.stringify({ phase: "creating" }),
  );
  const gateway = { gatewayUrl, recoveryScope: "account-a" };
  const restorePendingPlacementRecovery = vi.fn();
  const submission = {
    gateway,
    message: "",
    attachmentDraft: { attachments: [] },
    pendingPlacement: { sessionKey: null },
    draftPersistence: { setOwner: vi.fn() },
    restorePendingPlacementRecovery,
  };
  restoreDraftOwner(
    submission as unknown as Parameters<typeof restoreDraftOwner>[0],
    gatewayUrl,
    "account-a",
  );
  gateway.recoveryScope = account;
  grant();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  expect(restorePendingPlacementRecovery).toHaveBeenCalledTimes(restores);
});
