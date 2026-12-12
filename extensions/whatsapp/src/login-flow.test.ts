import {
  createNonExitingRuntimeEnv,
  createQueuedWizardPrompter,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { WizardPrompter } from "openclaw/plugin-sdk/setup-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { whatsappPlugin } from "./channel.js";

const hoisted = vi.hoisted(() => ({
  createClackPrompter: vi.fn<() => WizardPrompter>(),
  loginWeb: vi.fn(async () => {}),
  loginWebWithPhoneCode: vi.fn(async () => {}),
}));

vi.mock("openclaw/plugin-sdk/setup-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/setup-runtime")>()),
  createClackPrompter: hoisted.createClackPrompter,
}));

vi.mock("./login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./login.js")>()),
  loginWeb: hoisted.loginWeb,
  loginWebWithPhoneCode: hoisted.loginWebWithPhoneCode,
}));

const runtime = createNonExitingRuntimeEnv();

async function runLogin() {
  const login = whatsappPlugin.auth?.login;
  if (!login) {
    throw new Error("WhatsApp auth.login unavailable");
  }
  await login({ cfg: {}, accountId: " work ", runtime, verbose: true });
}

describe("WhatsApp public login flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    return () => {
      if (original) {
        Object.defineProperty(process.stdin, "isTTY", original);
      } else {
        Reflect.deleteProperty(process.stdin, "isTTY");
      }
    };
  });

  it("starts QR linking without prompting when stdin is not a terminal", async () => {
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false });
    await runLogin();
    expect(hoisted.createClackPrompter).not.toHaveBeenCalled();
    expect(hoisted.loginWeb).toHaveBeenCalledWith(true, undefined, runtime, "work");
  });

  it("offers both methods with QR selected by default", async () => {
    const harness = createQueuedWizardPrompter({ selectValues: ["qr"] });
    hoisted.createClackPrompter.mockReturnValue(harness.prompter);
    await runLogin();
    expect(harness.select).toHaveBeenCalledWith(
      expect.objectContaining({
        initialValue: "qr",
        options: [
          { value: "qr", label: "Scan QR code" },
          { value: "phone-number", label: "Link with phone number" },
        ],
      }),
    );
    expect(harness.text).not.toHaveBeenCalled();
    expect(hoisted.loginWeb).toHaveBeenCalledWith(true, undefined, runtime, "work");
    expect(hoisted.loginWebWithPhoneCode).not.toHaveBeenCalled();
  });

  it("prompts for a number only for phone linking", async () => {
    const harness = createQueuedWizardPrompter({
      selectValues: ["phone-number"],
      textValues: ["+1 555 123 4567"],
    });
    hoisted.createClackPrompter.mockReturnValue(harness.prompter);
    await runLogin();
    expect(harness.text).toHaveBeenCalledWith(
      expect.objectContaining({ validate: expect.any(Function) }),
    );
    expect(hoisted.loginWebWithPhoneCode).toHaveBeenCalledWith(
      true,
      "+1 555 123 4567",
      undefined,
      runtime,
      "work",
    );
    expect(hoisted.loginWeb).not.toHaveBeenCalled();
  });
});
