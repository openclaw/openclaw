import type {
  AnyAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/core";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { startWebLoginWithQr, waitForWebLogin } from "../login-qr-api.js";
import { registerWhatsAppLoginTool } from "./agent-tools-login.js";

vi.mock("../login-qr-api.js", () => ({
  startWebLoginWithQr: vi.fn(),
  waitForWebLogin: vi.fn(),
}));

const startWebLoginWithQrMock = vi.mocked(startWebLoginWithQr);
const waitForWebLoginMock = vi.mocked(waitForWebLogin);
const cyclicAction: Record<string, unknown> = {};
cyclicAction.self = cyclicAction;

function resolveRegisteredLoginTool(context: OpenClawPluginToolContext): AnyAgentTool | null {
  const registerTool = vi.fn<OpenClawPluginApi["registerTool"]>();
  const api = createTestPluginApi({ registerTool });
  registerWhatsAppLoginTool(api);
  const factory = registerTool.mock.calls[0]?.[0];
  if (!factory || typeof factory === "function" || !("contextVersion" in factory)) {
    throw new Error("WhatsApp login tool factory was not registered");
  }
  expect(registerTool.mock.calls[0]?.[1]).toEqual({ name: "whatsapp_login" });
  expect(factory.contextVersion).toBe(2);
  const tool = factory.create({
    ...context,
    assertInvocationCurrent: context.assertInvocationCurrent ?? (() => {}),
  });
  if (Array.isArray(tool)) {
    throw new Error("expected one WhatsApp login tool");
  }
  return tool ?? null;
}

function createOwnerLoginTool(context: OpenClawPluginToolContext = { senderIsOwner: true }) {
  const tool = resolveRegisteredLoginTool(context);
  if (!tool) {
    throw new Error("expected WhatsApp login tool for owner sender");
  }
  return tool;
}

describe("createWhatsAppLoginTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([false, undefined])(
    "lists the same login tool when owner status is %s but refuses every action",
    async (senderIsOwner) => {
      const owner = createOwnerLoginTool();
      const tool = resolveRegisteredLoginTool({ senderIsOwner });
      if (!tool) {
        throw new Error("expected WhatsApp login tool for non-owner sender");
      }
      expect(tool.name).toBe(owner.name);
      expect(tool.description).toBe(owner.description);
      expect(tool.parameters).toBe(owner.parameters);

      for (const action of ["start", "wait"]) {
        await expect(
          tool.execute(`tool-call-${action}`, { action }, new AbortController().signal),
        ).rejects.toMatchObject({
          name: "ToolAuthorizationError",
          status: 403,
          message:
            "OpenClaw didn’t run WhatsApp login. This turn doesn’t have Gateway owner authority. Ask the Gateway owner to run it. Do not retry whatsapp_login.",
        });
      }
      expect(startWebLoginWithQrMock).not.toHaveBeenCalled();
      expect(waitForWebLoginMock).not.toHaveBeenCalled();
    },
  );

  it("rejects credential persistence after the owning tool execution closes", async () => {
    const tool = createOwnerLoginTool();
    const next = createOwnerLoginTool();
    expect(next.parameters).toBe(tool.parameters);
    expect(next.execute).not.toBe(tool.execute);
    const controller = new AbortController();
    let beforeCredentialPersistence: (() => Promise<void>) | undefined;
    startWebLoginWithQrMock.mockImplementationOnce(async (options) => {
      beforeCredentialPersistence = options?.beforeCredentialPersistence;
      return { message: "login started" };
    });

    await tool.execute("tool-call-active", { action: "start" }, controller.signal);
    await expect(beforeCredentialPersistence?.()).resolves.toBeUndefined();
    controller.abort();

    await expect(
      tool.execute("tool-call-retained", { action: "start" }, controller.signal),
    ).rejects.toThrow("WhatsApp login was stopped. Start a new login to retry.");
    await expect(beforeCredentialPersistence?.()).rejects.toThrow(
      "WhatsApp login was stopped. Start a new login to retry.",
    );
    expect(startWebLoginWithQrMock).toHaveBeenCalledOnce();
  });

  it("rechecks continuation ownership at credential persistence without waiting for abort", async () => {
    let current = true;
    const tool = createOwnerLoginTool({
      senderIsOwner: true,
      assertInvocationCurrent: () => {
        if (!current) {
          throw new Error("owner revoked");
        }
      },
    });
    let persist: (() => Promise<void>) | undefined;
    startWebLoginWithQrMock.mockImplementationOnce(async (options) => {
      persist = options?.beforeCredentialPersistence;
      return { message: "login started" };
    });
    const controller = new AbortController();
    await tool.execute("owner-login", { action: "start" }, controller.signal);
    await expect(persist?.()).resolves.toBeUndefined();
    current = false;
    expect(controller.signal.aborted).toBe(false);
    await expect(persist?.()).rejects.toThrow("owner revoked");
  });

  it("fully anchors the QR data URL pattern for grammar-constrained models", () => {
    const tool = createOwnerLoginTool();
    const pattern = (tool.parameters as { properties: { currentQrDataUrl?: { pattern?: string } } })
      .properties.currentQrDataUrl?.pattern;

    expect(pattern).toBe("^data:image/png;base64,.+$");
    expect(pattern?.startsWith("^")).toBe(true);
    expect(pattern?.endsWith("$")).toBe(true);

    const expression = new RegExp(pattern ?? "");
    expect(expression.test("data:image/png;base64,YQ==")).toBe(true);
    expect(expression.test("data:image/png;base64,")).toBe(false);
    expect(expression.test("data:image/jpeg;base64,YQ==")).toBe(false);
  });

  it("passes the caller's current QR back into wait actions", async () => {
    const accountId = "account-1";
    waitForWebLoginMock.mockResolvedValueOnce({
      connected: false,
      message: "QR refreshed. Scan the latest code in WhatsApp → Linked Devices.",
      qrDataUrl: "data:image/png;base64,next-qr",
    });

    const tool = createOwnerLoginTool();
    const result = await tool.execute("tool-call-1", {
      action: "wait",
      timeoutMs: "5000",
      accountId,
      currentQrDataUrl: "data:image/png;base64,current-qr",
    });

    expect(waitForWebLoginMock).toHaveBeenCalledWith({
      accountId,
      timeoutMs: 5000,
      currentQrDataUrl: "data:image/png;base64,current-qr",
    });
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: [
            "QR refreshed. Scan the latest code in WhatsApp → Linked Devices.",
            "",
            "Open WhatsApp → Linked Devices and scan:",
            "",
            "![whatsapp-qr](data:image/png;base64,next-qr)",
          ].join("\n"),
        },
      ],
      details: {
        connected: false,
        qr: true,
      },
    });
  });

  it.each([
    { label: "explicit start", args: { action: "start" } },
    { label: "omitted action", args: {} },
    { label: "string force flag", args: { action: "start", force: "true" } },
  ])("passes string timeoutMs through to $label", async ({ args }) => {
    startWebLoginWithQrMock.mockResolvedValueOnce({
      connected: false,
      message: "Scan this QR in WhatsApp → Linked Devices.",
      qrDataUrl: "data:image/png;base64,current-qr",
    });

    const tool = createOwnerLoginTool();
    await tool.execute(
      "tool-call-start",
      {
        ...args,
        timeoutMs: "6000",
        accountId: "account-3",
      },
      new AbortController().signal,
    );

    expect(startWebLoginWithQrMock).toHaveBeenCalledWith({
      accountId: "account-3",
      timeoutMs: 6000,
      force: false,
      beforeCredentialPersistence: expect.any(Function),
    });
  });

  it.each([
    { action: "bogus", label: "unknown string" },
    { action: null, label: "null" },
    { action: 42, label: "number" },
    { action: 1n, label: "bigint" },
    { action: cyclicAction, label: "cyclic object" },
  ])("rejects malformed action $label before login", async ({ action }) => {
    const tool = createOwnerLoginTool();
    const signal = new AbortController().signal;

    await expect(tool.execute("tool-call-unknown", { action }, signal)).rejects.toMatchObject({
      name: "ToolInputError",
      status: 400,
      message: 'Unknown WhatsApp login action. Expected "start" or "wait".',
    });
    expect(startWebLoginWithQrMock).not.toHaveBeenCalled();
    expect(waitForWebLoginMock).not.toHaveBeenCalled();
  });

  it("rejects fractional timeoutMs before login actions", async () => {
    const tool = createOwnerLoginTool();

    await expect(
      tool.execute("tool-call-start", {
        action: "start",
        timeoutMs: "6000.5",
      }),
    ).rejects.toThrow("timeoutMs must be a positive integer");
    expect(startWebLoginWithQrMock).not.toHaveBeenCalled();
  });

  it("does not retain QR state across tool actions", async () => {
    const accountId = "account-2";
    startWebLoginWithQrMock.mockResolvedValueOnce({
      connected: false,
      message: "Scan this QR in WhatsApp → Linked Devices.",
      qrDataUrl: "data:image/png;base64,current-qr",
    });
    waitForWebLoginMock.mockResolvedValueOnce({
      connected: true,
      message: "✅ Linked! WhatsApp is ready.",
    });

    const tool = createOwnerLoginTool();
    await tool.execute(
      "tool-call-start",
      { action: "start", accountId },
      new AbortController().signal,
    );
    await tool.execute("tool-call-wait", { action: "wait", timeoutMs: 5000, accountId });

    expect(waitForWebLoginMock).toHaveBeenCalledWith({
      accountId,
      timeoutMs: 5000,
      currentQrDataUrl: undefined,
    });
  });
});
