import { lazy } from "solid-js";

export const SessionRouteChoices = lazy(() => import("./session-route-choices.tsx"), {
  export: "SessionRouteChoices",
});
