import type { Locator, Page } from "playwright";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e-contract.ts";

/** Wait for an exact label, retaining Playwright's visibility and strictness checks. */
export const waitForSessionText = (scope: Page | Locator, text: string) =>
  scope.getByText(text, { exact: true }).waitFor();

/**
 * Literal transcript searches only. Session search also sends a separate scoped
 * `mode: "semantic"` request for related sessions; checks of the literal request
 * count and parameters must not depend on it.
 */
export async function literalSessionSearches(gateway: Pick<MockGatewayControls, "getRequests">) {
  return (await gateway.getRequests("sessions.search")).filter(
    (request) =>
      typeof request.params !== "object" ||
      request.params === null ||
      (request.params as { mode?: unknown }).mode !== "semantic",
  );
}
