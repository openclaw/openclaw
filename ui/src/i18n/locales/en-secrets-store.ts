import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSecretsStore = {
  secretsStore: {
    credential: {
      choose: "Choose a saved secret",
      saved: "Saved secrets",
      search: "Find a saved secret by name",
      noMatch: "No matching saved secrets. Enter a new token instead.",
      exactMatch: "Exact match",
      manual: "Enter a new token",
      namesOnly: "Only names are shown. Save or connect to use your selection.",
      save: "Save to shared Secrets and use its reference",
      name: "Secret name",
      destination:
        "Saved as a protected entry in this Gateway’s shared Secrets. Other authorized accounts can reuse it.",
      exists:
        "This name already exists. Use that entry or choose a different name; it will not be replaced.",
      useExisting: "Use existing entry",
      reference: "Uses the saved reference, not a copy of the token.",
      unavailable: "Saved secrets unavailable.",
      targetChanged:
        "The setup target changed. Review the saved entry on the original Gateway before retrying.",
      reconnectToSave: "Reconnect before saving configuration.",
      storedValue: "Stored secret (unchanged)",
      created:
        "Saved {name} in this Gateway’s shared Secrets. It remains available even if connection setup does not complete.",
      savedBeforeFailure:
        "Saved {name} in this Gateway’s shared Secrets. The connection is not complete; retry with this reference or choose another secret.",
    },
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
    savedMany:
      "Entries saved: {count} ({protected} protected, {readable} agent-readable). Protected secrets need a SecretRef or enabled destination-bound Gateway egress; agent-readable environment values reach Gateway-hosted agent commands from the next reply.",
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
