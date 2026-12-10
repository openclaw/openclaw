import { ACCESS_MODE_ALL, ACCESS_MODE_SELECTED, parsePairingString } from "./relay-core.js";
import { isTabSelected } from "./relay-tab-groups.js";
import { isValidTabId } from "./tab-eligibility.js";

/** Own manual/native pairing transactions and compact popup/options messages. */
export function createPopupMessageHandler({
  pairingConfigStore,
  policy,
  accessReady,
  getConfig,
  getRelayState,
  getRelayStatusHint,
  getNativeBootstrapStatus,
  enableNativeBootstrap,
  onManualPairing,
  onUnpairStart,
  isRetiredCopilotCustodyBlocked,
  requireAutomationAllowed,
  discardRetiredCopilotCustody,
  resetRelayState,
  suspendRelayConnections,
  resumeRelayConnections,
  reconcilePairingInvalidation,
  reconcileAccessMode,
  runAccessMutation,
  detachAllDebuggerSessions,
  syncTabsToRelay,
  closeRelaySocket,
  connectRelay,
  setBadge,
  detachDebugger,
  removeTabFromOpenClawGroup,
  addTabToOpenClawGroup,
  scheduleTabsSync,
  pauseTab,
}) {
  const chrome = globalThis.chrome;
  let pairingGeneration = 0;
  let pairingRevocation = 0;

  const assertPairingCurrent = (generation) => {
    if (generation !== pairingRevocation) {
      throw new Error("Pairing was canceled by disconnection.");
    }
  };

  async function applyPairing({
    pairing,
    pairingString,
    accessMode,
    source = "manual",
    expectedPairing,
    isCurrent = () => true,
  }) {
    const generation = pairingRevocation;
    let connectionGeneration;
    const requestIsCurrent = () => generation === pairingRevocation && isCurrent();
    const pairingIsCurrent = () => connectionGeneration === pairingGeneration;
    const assertCurrent = () => {
      assertPairingCurrent(generation);
      if (!isCurrent()) {
        throw new Error("Automatic pairing was canceled.");
      }
    };
    await requireAutomationAllowed();
    if (!requestIsCurrent()) {
      return { ok: false };
    }
    const parsed = pairing ?? parsePairingString(pairingString);
    if (!parsed) {
      return { ok: false, error: "Invalid pairing string." };
    }
    const canMigrate = (current) =>
      source === "native-migration" &&
      current.authVersion === 2 &&
      current.relayUrl === expectedPairing?.relayUrl &&
      current.token === expectedPairing?.token &&
      parsed.authVersion === 3 &&
      parsed.pairingSchemaVersion === 1 &&
      parsed.token === current.token;
    const initialPairing = await getConfig();
    if (!requestIsCurrent()) {
      return { ok: false };
    }
    if (
      (source === "native" && initialPairing.relayUrl) ||
      (source === "native-migration" && !canMigrate(initialPairing))
    ) {
      return { ok: false, existing: true };
    }
    if (!requestIsCurrent()) {
      return { ok: false };
    }
    await accessReady;
    assertCurrent();
    return await runAccessMutation(async () => {
      assertCurrent();
      const currentPairing = await getConfig();
      if (
        (source === "native" && currentPairing.relayUrl) ||
        (source === "native-migration" && !canMigrate(currentPairing))
      ) {
        return { ok: false, existing: true };
      }
      const pairingAccessMode =
        source === "native-migration" ? currentPairing.accessMode : accessMode;
      const normalizedMode =
        pairingAccessMode === ACCESS_MODE_SELECTED ? ACCESS_MODE_SELECTED : ACCESS_MODE_ALL;
      await pairingConfigStore.save(
        parsed,
        source === "native-migration" ? currentPairing.groupColor : "orange",
        normalizedMode,
        source === "native-migration" ? currentPairing : undefined,
      );
      if (!requestIsCurrent()) {
        if (source === "native" && !isCurrent()) {
          await pairingConfigStore.clear();
          return { ok: false };
        }
        assertCurrent();
      }
      if (source === "manual") {
        await onManualPairing();
        assertCurrent();
      }
      connectionGeneration = ++pairingGeneration;
      suspendRelayConnections();
      closeRelaySocket();
      const downgrading =
        policy.mode === ACCESS_MODE_ALL && normalizedMode === ACCESS_MODE_SELECTED;
      if (downgrading) {
        policy.beginTransition();
      }
      try {
        await reconcileAccessMode(normalizedMode, { transitioning: downgrading });
        assertCurrent();
        policy.setEnabled(true);
      } finally {
        if (downgrading) {
          policy.endTransition();
        }
        if (pairingIsCurrent()) {
          resetRelayState();
          resumeRelayConnections();
          await connectRelay(pairingIsCurrent);
        }
      }
      return { ok: true };
    });
  }

  async function updatePairing(update) {
    await requireAutomationAllowed();
    const generation = pairingRevocation;
    await runAccessMutation(async () => {
      assertPairingCurrent(generation);
      await update();
      assertPairingCurrent(generation);
      const connectionGeneration = ++pairingGeneration;
      suspendRelayConnections();
      closeRelaySocket();
      resetRelayState();
      resumeRelayConnections();
      await connectRelay(() => connectionGeneration === pairingGeneration);
    });
    return { ok: true };
  }

  async function unpair() {
    pairingRevocation += 1;
    pairingGeneration += 1;
    const disabledPersisted = onUnpairStart();
    policy.setEnabled(false);
    policy.invalidateAll();
    suspendRelayConnections();
    resetRelayState();
    closeRelaySocket();
    setBadge("off");
    await accessReady;
    policy.setEnabled(false);
    policy.invalidateAll();
    closeRelaySocket();
    setBadge("off");
    await runAccessMutation(async () => {
      policy.setEnabled(false);
      const detaching = detachAllDebuggerSessions();
      await syncTabsToRelay();
      await disabledPersisted;
      await pairingConfigStore.clear();
      await policy.clearDenied();
      await detaching;
      await discardRetiredCopilotCustody();
      resetRelayState();
      closeRelaySocket();
      setBadge("off");
    });
    return { ok: true };
  }

  const handler = (msg, reply) => {
    let settled = false;
    const sendResponse = (response) => {
      if (!settled) {
        settled = true;
        reply(response);
      }
    };
    void (async () => {
      try {
        switch (msg?.type) {
          case "getStatus": {
            await accessReady;
            const retiredCopilotCustodyBlocked = isRetiredCopilotCustodyBlocked();
            const nativeBootstrap = await getNativeBootstrapStatus();
            const {
              relayUrl,
              accessMode,
              authVersion,
              rollbackAllowed,
              rollbackTarget,
              rollbackExpiresAt,
            } = await getConfig();
            await reconcilePairingInvalidation();
            await policy.listAccessibleTabs();
            const hint = getRelayStatusHint();
            return sendResponse({
              paired: Boolean(relayUrl),
              state: getRelayState(),
              accessMode,
              authVersion,
              rollbackAllowed,
              rollbackTarget,
              rollbackExpiresAt,
              relayUrl: relayUrl ?? "",
              nativeBootstrap,
              retiredCopilotCustodyBlocked,
              ...(hint ? { hint } : {}),
            });
          }
          case "pair":
            return sendResponse(
              await applyPairing({
                pairingString: msg.pairingString,
                accessMode: msg.accessMode,
                source: "manual",
              }),
            );
          case "refreshPairing":
            return sendResponse(
              await updatePairing(() => pairingConfigStore.refresh(msg.pairingString)),
            );
          case "allowRelayRollback":
            if (msg.confirmed !== true) {
              return sendResponse({ ok: false, error: "Confirm the temporary rollback first." });
            }
            return sendResponse(
              await updatePairing(() => pairingConfigStore.allowRollback(msg.expectedSnapshot)),
            );
          case "revokeRelayRollback":
            return sendResponse(
              await updatePairing(() => pairingConfigStore.revokeRollback(msg.expectedSnapshot)),
            );
          case "unpair":
            return sendResponse(await unpair());
          case "setNativeBootstrapEnabled":
            if (typeof msg.enabled !== "boolean") {
              return sendResponse({ ok: false, error: "Invalid automatic setup setting." });
            }
            return sendResponse({ ok: true, result: await enableNativeBootstrap(msg.enabled) });
          case "setAccessMode": {
            if (msg.accessMode !== ACCESS_MODE_ALL && msg.accessMode !== ACCESS_MODE_SELECTED) {
              return sendResponse({ ok: false, error: "Invalid access mode." });
            }
            await requireAutomationAllowed();
            const restricting = msg.accessMode === ACCESS_MODE_SELECTED;
            if (restricting) {
              policy.beginTransition();
            }
            let storedMode;
            try {
              await accessReady;
              storedMode = await runAccessMutation(async () => {
                const mode = await pairingConfigStore.setAccessMode(msg.accessMode);
                await reconcileAccessMode(mode, { transitioning: restricting });
                return mode;
              });
            } catch (error) {
              if (restricting) {
                policy.endTransition();
              }
              throw error;
            }
            return sendResponse({ ok: true, accessMode: storedMode });
          }
          case "toggleTabAccess": {
            const tabId = msg.tabId;
            if (
              !isValidTabId(tabId) ||
              (msg.accessMode !== ACCESS_MODE_ALL && msg.accessMode !== ACCESS_MODE_SELECTED) ||
              typeof msg.grant !== "boolean"
            ) {
              return sendResponse({ ok: false, error: "Invalid tab access action." });
            }
            await accessReady;
            await requireAutomationAllowed();
            if (policy.mode !== msg.accessMode) {
              return sendResponse({
                ok: false,
                error: "Browser access mode changed. Refresh and retry.",
              });
            }
            const revocation = policy.beginRevocation(tabId);
            try {
              await runAccessMutation(async () => {
                if (policy.mode !== msg.accessMode) {
                  throw new Error("Browser access mode changed. Refresh and retry.");
                }
                if (policy.mode === ACCESS_MODE_ALL) {
                  if (msg.grant && policy.isDenied(tabId)) {
                    await policy.allow(tabId);
                  } else if (!msg.grant && !policy.isDenied(tabId)) {
                    await pauseTab(tabId);
                  }
                } else {
                  const selected = await isTabSelected(await chrome.tabs.get(tabId));
                  if (msg.grant !== selected) {
                    policy.invalidateTab(tabId);
                    if (!msg.grant) {
                      await detachDebugger(tabId);
                    }
                    await (msg.grant ? addTabToOpenClawGroup : removeTabFromOpenClawGroup)(tabId);
                  }
                }
                scheduleTabsSync();
                await syncTabsToRelay();
              });
            } finally {
              policy.endRevocation(revocation);
            }
            const state = await policy.inspectTab(tabId);
            return sendResponse({ ok: true, accessible: state.accessible, denied: state.denied });
          }
          case "getTabAccess": {
            await accessReady;
            const state = await policy.inspectTab(msg.tabId);
            return sendResponse({
              accessMode: policy.mode,
              accessible: state.accessible,
              eligible: state.eligible,
              denied: state.denied,
            });
          }
          default:
            sendResponse({ ok: false, error: "unknown message" });
        }
      } catch (error) {
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    })();
    return true;
  };

  handler.applyPairing = applyPairing;
  return handler;
}
