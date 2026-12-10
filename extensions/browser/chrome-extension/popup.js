const statusLine = document.getElementById("status");
const relayHint = document.getElementById("relayHint");
const pairedDetails = document.getElementById("pairedDetails");
const accessMode = document.getElementById("accessMode");
const tabAction = document.getElementById("tabAction");
const settings = document.getElementById("settings");
const errorLine = document.getElementById("error");

function unpairedLabel(nativeBootstrap) {
  if (nativeBootstrap?.disabled) {
    return "Automatic setup disabled";
  }
  if (nativeBootstrap?.state === "manual_required") {
    return "Manual setup required";
  }
  return "Waiting for local OpenClaw";
}

async function refresh() {
  const status = await chrome.runtime.sendMessage({ type: "getStatus" });
  if (status?.ok === false) {
    statusLine.textContent = status.error ?? "Could not read browser status.";
    return;
  }
  pairedDetails.classList.toggle("hidden", !status.paired);
  const custodyBlocked = status.retiredCopilotCustodyBlocked === true;
  relayHint.textContent = !custodyBlocked
    ? status.rollbackAllowed
      ? `Temporary older-host protection until ${new Date(status.rollbackExpiresAt).toLocaleString()}. Manage in Settings.`
      : (status.hint ?? "")
    : "";
  relayHint.classList.toggle("hidden", !relayHint.textContent);
  if (custodyBlocked || !status.paired) {
    statusLine.textContent = custodyBlocked
      ? "Automation paused; open Settings"
      : unpairedLabel(status.nativeBootstrap);
    tabAction.classList.add("hidden");
    return;
  }
  statusLine.textContent =
    status.state === "on"
      ? "Connected"
      : status.state === "connecting"
        ? "Connecting…"
        : "OpenClaw relay unavailable";
  accessMode.textContent = status.accessMode === "selected" ? "Selected tabs" : "All tabs";
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id === undefined) {
    tabAction.classList.add("hidden");
    return;
  }
  const access = await chrome.runtime.sendMessage({ type: "getTabAccess", tabId: tab.id });
  tabAction.classList.toggle("hidden", !access.eligible);
  tabAction.textContent = access.accessible ? "Pause on this tab" : "Allow on this tab";
  tabAction.dataset.tabId = String(tab.id);
  tabAction.dataset.mode = status.accessMode;
  tabAction.dataset.grant = String(!access.accessible);
}

async function toggleActiveTabAccess() {
  errorLine.classList.add("hidden");
  const result = await chrome.runtime.sendMessage({
    type: "toggleTabAccess",
    tabId: Number(tabAction.dataset.tabId),
    accessMode: tabAction.dataset.mode,
    grant: tabAction.dataset.grant === "true",
  });
  if (!result?.ok) {
    errorLine.textContent = result?.error ?? "Could not update tab access.";
    errorLine.classList.remove("hidden");
  }
  await refresh();
}

tabAction.addEventListener("click", () => {
  void toggleActiveTabAccess();
});

settings.addEventListener("click", () => chrome.runtime.openOptionsPage());
void refresh();
