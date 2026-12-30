import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSecretsStore = {
  secretsStore: {
    name: "Name",
    accessMode: "Access mode",
    value: "Value",
    allowedHosts: en.secretsStore.allowedHosts,
    allowedHostsPlaceholder: en.secretsStore.allowedHostsPlaceholder,
    allowedHostsHint:
      "Exact hostnames only, one per line or comma-separated. No wildcards or ports.",
    empty: "No secrets yet.",
    by: "{time} by {name}",
    actions: "Actions",
    add: "Add",
    edit: "Edit",
    editAllowedHosts: "Edit allowed hosts",
    injectAlways: "Every command",
    injectOnRequest: "On request",
    makeAlways: "Give to every command",
    makeOnRequest: "Give only when named",
    everyCommand: "Give to every command",
    everyCommandHint:
      "Off: a command gets this entry only when it names it, which keeps it out of unrelated commands.",
    savedAlways:
      "Every command now gets {name}. A reply that has already run a command keeps the old setting.",
    savedOnRequest:
      "Commands now get {name} only when they name it. A reply that has already run a command keeps the old setting.",
    allowedHostsEditHint:
      "Change which hosts can receive this credential. Leave the list empty to allow no hosts. The stored value won’t change.",
    allowedHostsNeedsInventory: "Reload the secrets list to verify the current allowlist.",
    allowedHostsStale: "Close this editor and reopen it to review the latest hosts before saving.",
    allowedHostsUnchanged:
      "The latest list still shows the original hosts. Check your draft before choosing Save again.",
    allowedHostsGone:
      "This entry is no longer protected or has been removed. Close this editor and review the current secrets list.",
    retryInventory: "Reload secrets list",
    savedAllowedHosts: "Saved allowed hosts for {name}.",
    addDialogTitle: "Add secret",
    editDialogTitle: "Edit secret",
    bulk: "Bulk add",
    protectedSecret: en.secretsStore.protectedSecret,
    protectedSecretHint:
      "Hidden after save and inert unless referenced by a SecretRef or used through enabled destination-bound Gateway egress. It is never directly readable.",
    agentReadable: en.secretsStore.agentReadable,
    agentReadableHint:
      "High risk: visible to admins and plaintext to Gateway-hosted agent commands. The agent can print, transmit, or persist it. Applies from the next reply.",
    hint: en.secretsStore.hint,
    required: "Enter a value.",
    detect: "Protect entries with sensitive names",
    detected: "{count} protected secrets detected",
    detectedOne: "{count} protected secret detected",
    unavailableOffline: "Connect to the Gateway to manage secrets.",
    unavailableAdmin: "Only admins can manage secrets. Ask an admin for access.",
    unavailableGateway: "Update the Gateway to manage secrets here.",
    badName: "Use 1–128 characters: start with A–Z, then use A–Z, 0–9, or underscores.",
    tooLarge: "Enter a value of 64 KiB or less.",
    savedProtected:
      "Saved {name} as Protected secret. Add a SecretRef or enable destination-bound Gateway egress to use it.",
    savedReadable:
      "Saved {name} as Agent-readable environment. It is available to Gateway-hosted agent commands from the next reply.",
    savedProtectedOnRequest:
      "Saved {name} as Protected secret. Add a SecretRef, or enable destination-bound Gateway egress and let a command name it.",
    savedReadableOnRequest:
      "Saved {name} as Agent-readable environment. A Gateway-hosted agent command gets it when it names it.",
    savedMany:
      "Entries saved: {count} ({protected} protected, {readable} agent-readable). Protected secrets need a SecretRef or enabled destination-bound Gateway egress; agent-readable environment values reach Gateway-hosted agent commands from the next reply.",
    savedManyOnRequest:
      "Entries saved: {count} ({protected} protected, {readable} agent-readable). A Gateway-hosted agent command gets a new entry only when it names it. Protected secrets also need a SecretRef or enabled destination-bound Gateway egress.",
    warnings: "Runtime warnings: {count}.",
    partial: "OpenClaw confirmed {saved} of {total} saves.",
    partialFailure: "Couldn’t finish the import. Reload the list to check what was saved.\n{error}",
    confirmDelete: "Delete {name}?",
    confirmDeleteMessage: "The stored value can’t be recovered.",
    deleted: "Deleted {name}.",
    deleteFailed:
      "OpenClaw didn’t send the delete request. If you see Retry, select it to reload the list and check whether Delete is still available.",
  },
} satisfies TranslationMap;

export const registerSecretsStoreEnglish = Object.assign(
  () => {
    Object.assign(en.secretsStore, enSecretsStore.secretsStore);
  },
  { catalog: enSecretsStore },
);
