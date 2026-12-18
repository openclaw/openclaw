import type { FeatureOutput } from "openclaw/plugin-sdk/feature-contract";
import type { FullOutputContract } from "./contract.js";
import { t } from "./i18n/index.js";
import type { StoreEntry } from "./stores-contract.js";
import type { IconName } from "./ui-icons.js";

export type Snapshot = FeatureOutput<FullOutputContract, "stores_snapshot">;
export type Names = (agentId: string) => string;

export const andList = (xs: string[]) =>
  xs.length <= 1
    ? xs.join("")
    : t("knowledge.common.andList", { items: xs.slice(0, -1).join(", "), last: xs.at(-1)! });

export const storeLabel = (entry: StoreEntry, names: (agentId: string) => string | undefined) =>
  entry.kind === "named"
    ? entry.label
    : t("knowledge.stores.ownStore", {
        agent: names(entry.owner!) ?? t("knowledge.stores.agent"),
      });
export const storeOf = (snapshot: Snapshot, agentId: string) => {
  const binding = snapshot.agents.find((a) => a.id === agentId)?.binding;
  return binding ? snapshot.stores.find((s) => s.binding === binding) : undefined;
};
export function accessText(entry: StoreEntry, agentId: string, names: Names) {
  if (entry.kind === "isolated") {
    return t("knowledge.stores.notShared");
  }
  const others = entry.members.filter((a) => a !== agentId);
  return others.length
    ? t("knowledge.stores.sharedWith", { agents: andList(others.map(names)) })
    : t("knowledge.stores.noOtherAgents");
}
export function recordsText(entry: StoreEntry) {
  switch (entry.state) {
    case "unprovisioned":
      return t("knowledge.stores.states.unprovisioned");
    case "initializing":
      return t("knowledge.stores.states.initializing");
    case "unavailable":
      return t("knowledge.stores.states.unavailable");
    case "recovery-required":
      return t("knowledge.stores.states.recovery");
    default:
      return entry.records === null
        ? ""
        : entry.records === 0
          ? t("knowledge.stores.states.empty")
          : t(entry.records === 1 ? "knowledge.stores.recordOne" : "knowledge.stores.records", {
              count: entry.records.toLocaleString(),
            });
  }
}
export const storeIcon = (entry: StoreEntry | undefined): IconName =>
  entry?.kind === "named" ? "users" : "circleUser";
