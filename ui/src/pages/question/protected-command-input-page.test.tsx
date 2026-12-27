/* @vitest-environment jsdom */

import { render } from "@solidjs/web";
import { afterEach, expect, it, vi } from "vitest";
import { PROTECTED_COMMAND_SUBMIT_METHOD } from "../../../../packages/gateway-protocol/src/protected-command-input.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { ProtectedCommandInputPage } from "./protected-command-input-page.tsx";

afterEach(() => vi.unstubAllGlobals());

it.for([true, false])(
  "only submits a masked value to the same-origin Gateway (%s)",
  async (local) => {
    vi.stubGlobal("isSecureContext", true);
    const request = vi.fn(async () => ({ status: "written" }));
    const client = createTestGatewayClient(request);
    Object.defineProperty(client, "gatewayUrl", {
      value: `wss://${local ? window.location.host : "other.example"}/`,
    });
    const { gateway, publish } = createApplicationGateway();
    publish({
      ...gateway.snapshot,
      phase: "connected",
      client,
      hello: gatewayHelloForMethods([PROTECTED_COMMAND_SUBMIT_METHOD], ["operator.questions"]),
    });
    const container = document.createElement("div");
    document.body.append(container);
    const id = `stdin_${"a".repeat(32)}`;
    const dispose = render(
      () => (
        <ApplicationProvider value={{ gateway } as ApplicationContext}>
          <ProtectedCommandInputPage promptId={id} />
        </ApplicationProvider>
      ),
      container,
    );
    try {
      const input = container.querySelector("input")!;
      const form = container.querySelector("form")!;
      expect(input.type).toBe("password");
      await waitForSolid(() => expect(input.disabled).toBe(!local));
      input.value = "synthetic-code";
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      if (local) {
        expect(input.value).toBe("");
        expect(request).toHaveBeenCalledExactlyOnceWith(PROTECTED_COMMAND_SUBMIT_METHOD, {
          id,
          value: "synthetic-code",
        });
        await waitForSolid(() => expect(container.textContent).toContain("Input delivered."));
        expect(container.textContent).not.toContain("synthetic-code");
      } else {
        expect(request).not.toHaveBeenCalled();
      }
    } finally {
      dispose();
      container.remove();
    }
  },
);
