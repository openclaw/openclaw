import type { NavigationRouteId } from "../app-navigation.ts";

type CustodianAlertAction = { kind: "update" } | { kind: "navigate"; routeId: NavigationRouteId };

export type CustodianTurnAdmission = {
  isCurrent: () => boolean;
  admit: () => boolean;
};

export type CustodianAlert = {
  id: string;
  title: string;
  facts: readonly string[];
  question: string;
  action?: { label: string; target: CustodianAlertAction };
};
