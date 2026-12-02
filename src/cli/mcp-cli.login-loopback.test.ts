import { createServer } from "node:net";
import type { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withTempHome } from "../config/home-env.test-harness.js";
import * as loopback from "../infra/oauth-loopback-callback.js";
import { redactSensitiveText } from "../logging/redact.js";
import { getFreePort } from "../test-utils/ports.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import {
  cleanupMcpCliTestState,
  createMcpProgram,
  createWorkspace,
  mcpCliMocks as mocks,
  resetMcpCliTestState,
} from "./mcp-cli.test-harness.js";

const stdinTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const pasteText = vi.hoisted(() => vi.fn<WizardPrompter["text"]>());
vi.mock("../wizard/clack-prompter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../wizard/clack-prompter.js")>()),
  createClackPrompter: () => ({ text: pasteText }),
}));

let program: Command;

function waitForLog(text: string): Promise<void> {
  return new Promise((resolve) => {
    mocks.runtime.log.mockImplementation((line) => {
      if (String(line).includes(text)) {
        resolve();
      }
    });
  });
}

async function withServer(run: () => Promise<void>) {
  await withTempHome("openclaw-cli-mcp-loopback-home-", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(await createWorkspace("openclaw-cli-mcp-loopback-"));
    await program.parseAsync(
      [
        "mcp",
        "set",
        "docs",
        '{"url":"https://mcp.example.com","transport":"streamable-http","auth":"oauth"}',
      ],
      { from: "user" },
    );
    mocks.runtime.log.mockClear();
    await run();
  });
}

const login = () => program.parseAsync(["mcp", "login", "docs"], { from: "user" });
const expectLogged = (text: string) =>
  expect(mocks.runtime.log).toHaveBeenCalledWith(expect.stringContaining(text));

function mockRedirectFlow(redirectUrl: string): string {
  const authorizationUrl = new URL("https://auth.example.com/authorize");
  authorizationUrl.searchParams.set("client_id", "eyJhbGciOiJIUzI1.eyJ0eXAiOiJj.c2lnbmF0dXJl");
  authorizationUrl.searchParams.set("redirect_uri", redirectUrl);
  authorizationUrl.searchParams.set("state", "state-1234567890");
  mocks.startMcpOAuthAuthorization.mockResolvedValue({
    status: "redirect",
    authorizationUrl: authorizationUrl.toString(),
    redirectUrl,
    state: "state-1234567890",
  });
  mocks.completeMcpOAuthAuthorization.mockResolvedValue("authorized");
  return authorizationUrl.toString();
}

describe("mcp login loopback callback", () => {
  beforeEach(() => {
    resetMcpCliTestState();
    vi.spyOn(mocks.runtime, "log").mockReset();
    vi.spyOn(mocks.runtime, "writeJson").mockImplementation(() => {});
    program = createMcpProgram();
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    pasteText.mockReset();
  });

  afterEach(async () => {
    if (stdinTtyDescriptor) {
      Object.defineProperty(process.stdin, "isTTY", stdinTtyDescriptor);
    } else {
      Reflect.deleteProperty(process.stdin, "isTTY");
    }
    await cleanupMcpCliTestState();
  });

  it("binds the final redirect before printing it and exchanges the captured code", async () => {
    await withServer(async () => {
      const port = await getFreePort();
      const redirectUrl = `http://127.0.0.1:${port}/oauth/callback`;
      mockRedirectFlow(redirectUrl);

      const waitingForBrowser = waitForLog("Waiting for the browser");
      const loggingIn = login();
      await waitingForBrowser;
      expect(mocks.runtime.writeStdout).toHaveBeenCalledWith(
        expect.stringMatching(/^https:\/\/auth\.example\.com\/authorize/),
      );

      const wrong = await fetch(`${redirectUrl}?code=wrong&state=wrong`);
      expect(wrong.status).toBe(400);
      expect(mocks.completeMcpOAuthAuthorization).not.toHaveBeenCalled();

      const response = await fetch(
        `${redirectUrl}?code=right&state=state-1234567890&iss=https%3A%2F%2Fauth.example.com%2Ftenant%2F`,
      );
      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toContain("Authorization received");
      await loggingIn;

      expect(mocks.completeMcpOAuthAuthorization).toHaveBeenCalledOnce();
      expect(mocks.completeMcpOAuthAuthorization.mock.calls[0]?.[2]).toEqual({
        code: "right",
        iss: "https://auth.example.com/tenant/",
      });
      expect(mocks.runtime.log).toHaveBeenCalledWith('MCP OAuth credentials saved for "docs".');
    });
  });

  it("reports an existing session without starting the loopback", async () => {
    await withServer(async () => {
      mocks.startMcpOAuthAuthorization.mockResolvedValue({ status: "authorized" });
      await login();
      expect(mocks.runtime.log).toHaveBeenCalledWith('MCP OAuth credentials saved for "docs".');
      expect(mocks.completeMcpOAuthAuthorization).not.toHaveBeenCalled();
      expect(mocks.runtime.log).not.toHaveBeenCalledWith(expect.stringContaining("Open this URL"));
    });
  });

  it("completes a local TTY login from paste without a loopback request", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    const redirectUrl = "http://127.0.0.1:34567/oauth/callback";
    const close = vi.fn(async () => undefined);
    vi.spyOn(loopback, "startOAuthLoopbackCallbackServer").mockResolvedValue({
      redirectUrl,
      waitForCallback: () => Promise.withResolvers<never>().promise,
      complete: vi.fn(),
      close,
    });
    pasteText.mockImplementation(async ({ validate }) => {
      const input = `${redirectUrl}?code=pasted&state=state-1234567890&iss=https%3A%2F%2Fauth.example.com`;
      expect(validate?.(input)).toBeUndefined();
      expect(validate?.(`${redirectUrl}?code=wrong&state=wrong`)).toEqual(expect.any(String));
      return input;
    });
    await withServer(async () => {
      mockRedirectFlow(redirectUrl);
      await login();
      expect(pasteText).toHaveBeenCalledOnce();
      expect(mocks.completeMcpOAuthAuthorization.mock.calls[0]?.[2]).toEqual({
        code: "pasted",
        iss: "https://auth.example.com",
      });
      expect(close).toHaveBeenCalledOnce();
    });
  });

  it("aborts the open TTY paste prompt when the listener completes", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    const redirectUrl = "http://127.0.0.1:34567/oauth/callback";
    const callback = Promise.withResolvers<loopback.OAuthLoopbackCallbackResult>();
    vi.spyOn(loopback, "startOAuthLoopbackCallbackServer").mockResolvedValue({
      redirectUrl,
      waitForCallback: () => callback.promise,
      complete: vi.fn(),
      close: vi.fn(async () => undefined),
    });
    pasteText.mockImplementation(async () => {
      callback.resolve({
        type: "authorization_code",
        code: "browser",
        state: "state-1234567890",
        parameters: new URLSearchParams(),
      });
      return await Promise.withResolvers<string>().promise;
    });
    await withServer(async () => {
      mockRedirectFlow(redirectUrl);
      await login();
      expect(pasteText.mock.calls[0]?.[0].signal?.aborted).toBe(true);
      expect(mocks.completeMcpOAuthAuthorization.mock.calls[0]?.[2]).toEqual({ code: "browser" });
    });
  });

  it("falls back immediately to the printed manual command when binding fails", async () => {
    await withServer(async () => {
      const blocker = createServer();
      await new Promise<void>((resolve) => {
        blocker.listen(0, "127.0.0.1", resolve);
      });
      const address = blocker.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const url = mockRedirectFlow(`http://127.0.0.1:${port}/oauth/callback`);

      await login();
      // Console redaction masks a JWT client id, so the URL must bypass it to stay usable.
      expect(redactSensitiveText(url)).not.toBe(url);
      expect(mocks.runtime.writeStdout).toHaveBeenCalledWith(url);
      expectLogged("Could not start");
      expectLogged("--code");
      expect(mocks.completeMcpOAuthAuthorization).not.toHaveBeenCalled();
      await new Promise<void>((resolve) => {
        blocker.close(() => resolve());
      });
    });
  });
});
