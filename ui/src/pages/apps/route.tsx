import { defineSolidPage } from "../../app-route-types.tsx";

export const page = defineSolidPage("apps", () =>
  import("./apps-page.tsx").then((module) => module.AppsRoute),
);
