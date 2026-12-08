/* @vitest-environment jsdom */

import { expect, it, onTestFinished } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import {
  createGatewayBrowserClientFixture,
  createSessionContext,
} from "./chat-application-context.test-support.ts";
import { SessionRouteChoices } from "./session-route-choices.tsx";
import type { SessionRouteCandidate } from "./session-route-data.ts";

it("names each same-title catalog link with its visible thread ID", () => {
  const ids = ["0123456789ab00000000000000000000", "0123456789abffffffffffffffffffff"];
  const candidates: SessionRouteCandidate[] = ids.map((idPrefix) => ({
    catalogLabel: "Observatory",
    displayName: "Evening handoff",
    href: "/beam/evening-handoff-" + idPrefix,
    idPrefix,
  }));
  const context = createSessionContext(createGatewayBrowserClientFixture());
  const { wrapper } = createSolidApplicationContextProvider(context);
  const view = mountSolid(() => <SessionRouteChoices candidates={candidates} />, { wrapper });
  onTestFinished(view.unmount);

  for (const candidate of candidates) {
    const link = view.getByRole("link", { name: new RegExp(candidate.idPrefix + "$") });
    expect(link.getAttribute("href")).toBe(candidate.href);
  }
});
