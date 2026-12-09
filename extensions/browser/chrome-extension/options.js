const connectionStatus = document.getElementById("connectionStatus");
const connectionHint = document.getElementById("connectionHint");
const bootstrapStatus = document.getElementById("bootstrapStatus");
const automaticSetup = document.getElementById("automaticSetup");
const accessMode = document.getElementById("accessMode");
const pairingString = document.getElementById("pairingString");
const pair = document.getElementById("pair");
const refreshPairing = document.getElementById("refreshPairing");
const allowRollback = document.getElementById("allowRollback");
const useLocal = document.getElementById("useLocal");
const disconnect = document.getElementById("disconnect");
const message = document.getElementById("message");
const retiredCustody = document.getElementById("retiredCustody");

async function refresh() {
  const status = await chrome.runtime.sendMessage({ type: "getStatus" });
  const custodyBlocked = status.retiredCopilotCustodyBlocked === true;
  retiredCustody.classList.toggle("hidden", !custodyBlocked);
  connectionStatus.textContent = status.paired
    ? custodyBlocked
      ? "Paired; automation paused"
      : status.state === "on"
        ? "Connected"
        : "Paired; relay unavailable"
    : "Not paired";
  connectionHint.textContent = !custodyBlocked ? (status.hint ?? "") : "";
  connectionHint.classList.toggle("hidden", !connectionHint.textContent);
  automaticSetup.checked = !status.nativeBootstrap?.disabled && !custodyBlocked;
  bootstrapStatus.textContent = custodyBlocked
    ? "Retired recovery state requires confirmation"
    : status.nativeBootstrap?.disabled
      ? "Automatic setup disabled"
      : status.nativeBootstrap?.state === "manual_required"
        ? `Manual setup required (${status.nativeBootstrap.failureCode ?? "unsupported topology"})`
        : status.nativeBootstrap?.state === "retrying"
          ? "Waiting for the local native host"
          : "Automatic bootstrap ready";
  accessMode.value = status.accessMode === "selected" ? "selected" : "all";
  automaticSetup.disabled = custodyBlocked;
  useLocal.disabled = custodyBlocked;
  accessMode.disabled = !status.paired || custodyBlocked;
  pairingString.disabled = custodyBlocked;
  pair.disabled = custodyBlocked;
  refreshPairing.disabled = !status.paired || custodyBlocked;
  allowRollback.classList.toggle(
    "hidden",
    !status.paired || status.authVersion !== 3 || custodyBlocked,
  );
  disconnect.disabled = !status.paired && !custodyBlocked;
}

async function showResult(task, success) {
  try {
    const result = await task();
    if (result?.ok === false) {
      throw new Error(result.error ?? "Operation failed.");
    }
    message.textContent = success;
  } catch (error) {
    message.textContent = error instanceof Error ? error.message : String(error);
  }
  await refresh();
}

for (const [element, event, request, success] of [
  [
    automaticSetup,
    "change",
    () => ({ type: "setNativeBootstrapEnabled", enabled: automaticSetup.checked }),
    () => (automaticSetup.checked ? "Automatic setup enabled." : "Automatic setup disabled."),
  ],
  [
    useLocal,
    "click",
    () => ({ type: "setNativeBootstrapEnabled", enabled: true }),
    () => "Looking for local OpenClaw…",
  ],
  [
    accessMode,
    "change",
    () => ({ type: "setAccessMode", accessMode: accessMode.value }),
    () => "Access mode updated.",
  ],
  [
    pair,
    "click",
    () => ({ type: "pair", pairingString: pairingString.value, accessMode: accessMode.value }),
    () => "Manual pairing saved.",
  ],
  [
    refreshPairing,
    "click",
    () => ({ type: "refreshPairing", pairingString: pairingString.value }),
    () => "Connection refreshed. Browser access is unchanged.",
  ],
  [
    disconnect,
    "click",
    () => ({ type: "unpair" }),
    () => "Disconnected. Automatic setup is disabled.",
  ],
]) {
  element.addEventListener(event, () => {
    void showResult(() => chrome.runtime.sendMessage(request()), success());
  });
}

allowRollback.addEventListener("click", () => {
  if (
    confirm(
      "Use older protection only for this saved connection? This is intended for an explicit host rollback. Updating or refreshing the connection restores newer protection.",
    )
  ) {
    void showResult(
      () => chrome.runtime.sendMessage({ type: "allowRelayRollback", confirmed: true }),
      "Temporary rollback allowed for this connection.",
    );
  }
});

void refresh();
