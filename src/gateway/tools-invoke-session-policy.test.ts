import { it } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { expectRpcSuccess } from "./rpc-frame.test-support.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
} from "./server/ws-connection/authenticated-request-dispatch.test-support.js";
import { withToolsInvokeTestState } from "./tools-invoke-http.test-support.js";

it.each([
  { allow: [], code: "not_found", message: "Tool not available: sessions_create" },
  { allow: ["sessions_create"], code: "internal_error", message: "message must not be blank" },
])(
  "returns $code for a blank independent session brief over tools.invoke",
  async ({ allow, code, message }) => {
    await withToolsInvokeTestState({ label: "direct-session-policy" }, async () => {
      const cfg = { plugins: { enabled: false }, gateway: { tools: { allow } } };
      setRuntimeConfigSnapshot(cfg);
      const { dispatcher, awaitResponseFrame } = createDispatchTestHarness({
        buildRequestContext: () => ({ getRuntimeConfig: () => cfg }),
      });
      const id = "session-policy";
      await dispatcher.dispatch(
        {
          type: "req",
          id,
          method: "tools.invoke",
          params: { name: "sessions_create", args: { message: " " } },
        },
        createOperatorWsClient({ scopes: ["operator.admin"] }),
      );
      expectRpcSuccess(await awaitResponseFrame(id), {
        ok: false,
        toolName: "sessions_create",
        error: { code, message },
      });
    });
  },
);
