import { expect, it } from "vitest";
import { useLazyEnglishTest } from "./lazy-english.test-support.ts";

const loadI18n = useLazyEnglishTest();

it.each([
  {
    action: "switching gateways",
    load: () => import("../components/solid/gateway-url-confirmation.tsx"),
    key: "connection.switchGateway.title",
    fallback: "Switch to a different Gateway?",
  },
  {
    action: "finishing an operation after reconnect",
    load: () => import("../lib/sessions/session-mutation-operations.runtime.ts"),
    key: "connection.sessionOperationCompletedPreviousConnection",
    fallback:
      "The session operation completed on the previous connection. Check the current session list before continuing.",
  },
])(
  "registers recovery copy for $action without replacing sign-in help",
  async ({ load, key, fallback }) => {
    const { en, manager } = await loadI18n();
    const { browserSignIn, switchGateway } = en.connection;
    await manager.setLocale("de");
    await import("../app/browser-http.ts");
    expect(manager.t("connection.browserSignIn.checkAgain")).toBe("Check again");
    expect(switchGateway.title).toBeUndefined();
    expect(en.connection.sessionOperationCompletedPreviousConnection).toEqual({});
    await load();
    expect(en.connection.switchGateway).toBe(switchGateway);
    expect(en.connection.browserSignIn).toBe(browserSignIn);
    expect(manager.t(key)).toBe(fallback);
  },
);
