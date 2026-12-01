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
    replaceValue: "Replace value",
    editAllowedHosts: "Edit allowed hosts",
    editAllowedHostsOnly: "Edit allowed hosts without replacing value",
    addDialogTitle: "Add secret",
    editDialogTitle: "Edit secret",
    replaceDialogTitle: "Replace secret value",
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
    bulkPreviewTitle: "Preview before saving",
    bulkPreviewAgentReadable: "Agent-readable ({count})",
    bulkPreviewAgentReadableWarning:
      "Agent-readable entries are visible to admins and plaintext to Gateway-hosted agent commands.",
    bulkPreviewProtected: "Protected secrets ({count})",
    bulkPreviewKeptProtected: "Kept protected",
    bulkPreviewKeptReadable: "Kept agent-readable",
    bulkPreviewEmptyValue: "Empty",
    bulkSaveMixed: "Save {protected} protected and {readable} agent-readable entries",
    bulkSaveProtectedOne: "Save {count} protected secret",
    bulkSaveProtected: "Save {count} protected secrets",
    bulkSaveReadableOne: "Save {count} agent-readable entry",
    bulkSaveReadable: "Save {count} agent-readable entries",
    unavailableOffline: "Reconnect to manage secrets.",
    unavailableAdmin: "Only admins can manage secrets. Ask an admin for access.",
    unavailableGateway: "Update the Gateway to manage secrets here.",
    badName: "Use 1–128 characters: start with A–Z, then use A–Z, 0–9, or underscores.",
    tooLarge: "Max 64 KiB.",
    savedProtected:
      "Saved {name} as Protected secret. Add a SecretRef or enable destination-bound Gateway egress to use it.",
    savedReadable:
      "Saved {name} as Agent-readable environment. It is available to Gateway-hosted agent commands from the next reply.",
    savedHosts: "Updated allowed hosts for {name}.",
    savedMany:
      "Entries saved: {count} ({protected} protected, {readable} agent-readable). Protected secrets need a SecretRef or enabled destination-bound Gateway egress; agent-readable environment values reach Gateway-hosted agent commands from the next reply.",
    warnings: "Runtime warnings: {count}.",
    partial: "Confirmed saves before the error: {saved} of {total}.",
    partialFailure: "Couldn’t finish the import. Reload the list to check what was saved.\n{error}",
    confirmDelete: "Delete {name}?",
    confirmDeleteMessage: "The stored value can’t be recovered.",
    deleted: "Deleted {name}.",
    deleteFailed: "Couldn’t delete the secret. Reload the list and try again.",
  },
} satisfies TranslationMap;

export const registerSecretsStoreEnglish = Object.assign(
  () => {
    Object.assign(en.secretsStore, enSecretsStore.secretsStore);
  },
  { catalog: enSecretsStore },
);
