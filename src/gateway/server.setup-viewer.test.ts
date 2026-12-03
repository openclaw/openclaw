import { randomUUID } from "node:crypto";
import { Duplex, PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import type { WizardNextResult } from "../../packages/gateway-protocol/src/schema/wizard.js";
import type { NativeSetupViewerOpener } from "../plugins/provider-authentication.types.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import {
  connectWebchatClient,
  installGatewayTestHooks,
  rpcReq,
  startServer,
} from "./test-helpers.js";

const { activate } = vi.hoisted(() => ({ activate: vi.fn() }));
vi.mock(import("../system-agent/setup-inference.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  activateSetupInference: activate,
}));

installGatewayTestHooks({ scope: "suite" });

const CONTROL_UI = {
  id: GATEWAY_CLIENT_NAMES.CONTROL_UI,
  version: "1.0.0",
  platform: "test",
  mode: GATEWAY_CLIENT_MODES.WEBCHAT,
};
const RFB_BANNER = Buffer.from("RFB 003.008\n");
const CONTINUATION_FRAME = Buffer.from("synthetic verification screen");
const AUTH_FIXTURE = "synthetic-auth-sentinel-must-not-cross-wire";

test("native enrollment exposes the browser code step only to its issuing admin connection", async () => {
  const gateway = await startServer("synthetic-browser-code");
  const connect = () =>
    connectWebchatClient({ port: gateway.port, client: CONTROL_UI, scopes: ["operator.admin"] });
  const admin = await connect();
  const otherTab = await connect();
  const code = vi.fn();
  const url = "https://accounts.google.com/o/oauth2/auth?state=synthetic";
  activate.mockImplementation(
    async ({
      onNativeEnrollmentStaged,
      prompter,
    }: {
      onNativeEnrollmentStaged: () => void;
      prompter: WizardPrompter;
    }) => {
      onNativeEnrollmentStaged();
      await prompter.openUrl?.(url);
      code(await prompter.text({ message: "Enter the one-time code", sensitive: true }));
      return { ok: false, status: "unavailable", error: "Synthetic end of setup." };
    },
  );
  const sessionId = randomUUID();
  try {
    expect(
      await rpcReq(admin, "openclaw.setup.auth.start", {
        sessionId,
        authChoice: "synthetic-provider",
      }),
    ).toMatchObject({ ok: true });
    const { payload } = await rpcReq<WizardNextResult>(admin, "wizard.next", { sessionId });
    expect(payload?.step).toMatchObject({ type: "text", sensitive: true, externalUrl: url });
    expect(payload?.step).not.toHaveProperty("privateSetupViewer");
    const answer = { sessionId, answer: { stepId: payload?.step?.id, value: "synthetic-code" } };
    expect(await rpcReq(otherTab, "wizard.next", { sessionId })).toMatchObject({
      ok: false,
      error: { message: "wizard not found" },
    });
    expect(await rpcReq(otherTab, "wizard.next", answer)).toMatchObject({
      ok: false,
      error: { message: "wizard not found" },
    });
    expect(code).not.toHaveBeenCalled();
    await rpcReq(admin, "wizard.next", answer);
    expect(code).toHaveBeenCalledExactlyOnceWith("synthetic-code");
  } finally {
    admin.terminate();
    otherTab.terminate();
    await gateway.server.close();
    gateway.envSnapshot.restore();
  }
});

test("private setup binds a real RFB stream and wizard to its issuing admin socket", async () => {
  const gateway = await startServer("synthetic-setup-viewer");
  const admin = await connectWebchatClient({
    port: gateway.port,
    client: CONTROL_UI,
    scopes: ["operator.admin"],
  });
  // Same browser-device identity, token, operator scope and origin; a second
  // connection still cannot spend the issuing connection's setup identity.
  const otherTab = await connectWebchatClient({
    port: gateway.port,
    client: CONTROL_UI,
    scopes: ["operator.admin"],
  });
  const reader = await connectWebchatClient({
    port: gateway.port,
    client: { ...CONTROL_UI, platform: "other-device" },
    scopes: ["operator.read"],
  });
  const rfbWrite = vi.fn();
  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      rfbWrite(chunk);
      done();
    },
  });
  stream.push(RFB_BANNER);
  const openStream = vi.fn(async () => stream);
  const advance = Promise.withResolvers<void>();
  const continuation = new PassThrough();
  continuation.write(RFB_BANNER);
  const openContinuation = vi.fn(async () => continuation);
  const confirmed = vi.fn();
  activate.mockImplementation(
    async ({ openNativeSetupViewer }: { openNativeSetupViewer: NativeSetupViewerOpener }) => {
      const first = openNativeSetupViewer({ openStream });
      await advance.promise;
      if (!first.signal.aborted) {
        first.close();
        const second = openNativeSetupViewer({
          openStream: openContinuation,
          confirm: { message: "Verification required", label: "Check again" },
        });
        try {
          confirmed(await second.confirmed);
        } finally {
          second.close();
        }
      }
      return { ok: false, status: "unavailable", error: "Synthetic setup canceled." };
    },
  );
  const sessionId = randomUUID();
  try {
    expect(
      await rpcReq(admin, "openclaw.setup.auth.start", {
        sessionId,
        authChoice: "synthetic-provider",
      }),
    ).toMatchObject({ ok: true, payload: { sessionId, done: false } });
    const first = await rpcReq<WizardNextResult>(admin, "wizard.next", { sessionId });
    expect(first.payload?.step).toMatchObject({
      type: "progress",
      privateSetupViewer: expect.any(String),
    });
    const viewerId = first.payload?.step?.privateSetupViewer;
    expect(viewerId).toBeDefined();
    expect(viewerId).not.toBe(sessionId);
    const view = { sessionId: viewerId, operation: "open" };
    expect(first.payload?.step).not.toHaveProperty("externalUrl");
    expect(first.payload?.step).not.toHaveProperty("deviceCode");
    expect(await rpcReq(reader, "openclaw.setup.viewer", view)).toMatchObject({
      ok: false,
      error: { message: "missing scope: operator.admin" },
    });
    expect(await rpcReq(otherTab, "openclaw.setup.viewer", view)).toMatchObject({
      ok: false,
      error: { message: "Private setup viewer not found." },
    });
    expect(await rpcReq(otherTab, "wizard.cancel", { sessionId })).toMatchObject({
      ok: false,
      error: { message: "wizard not found" },
    });
    expect(openStream).not.toHaveBeenCalled();
    expect(
      await rpcReq(admin, "openclaw.setup.viewer", { ...view, target: AUTH_FIXTURE }),
    ).toMatchObject({ ok: false });
    expect(await rpcReq(admin, "openclaw.setup.viewer", view)).toMatchObject({ ok: true });
    expect(
      await rpcReq(admin, "openclaw.setup.viewer", { sessionId: viewerId, operation: "read" }),
    ).toMatchObject({
      ok: true,
      payload: { data: RFB_BANNER.toString("base64") },
    });
    expect(
      await rpcReq(admin, "openclaw.setup.viewer", {
        sessionId: viewerId,
        operation: "write",
        data: RFB_BANNER.toString("base64"),
      }),
    ).toMatchObject({ ok: true });
    expect(rfbWrite).toHaveBeenCalledExactlyOnceWith(RFB_BANNER);
    // The vendor moves to its continuation without replacing the private stream.
    stream.push(CONTINUATION_FRAME);
    expect(
      await rpcReq(otherTab, "openclaw.setup.viewer", { sessionId: viewerId, operation: "read" }),
    ).toMatchObject({
      ok: false,
      error: { message: "Private setup viewer not found." },
    });
    const continuationInput = {
      sessionId: viewerId,
      operation: "write",
      data: Buffer.from("continue fixture").toString("base64"),
    };
    expect(await rpcReq(otherTab, "openclaw.setup.viewer", continuationInput)).toMatchObject({
      ok: false,
    });
    expect(rfbWrite).toHaveBeenCalledTimes(1);
    expect(
      await rpcReq(admin, "openclaw.setup.viewer", { sessionId: viewerId, operation: "read" }),
    ).toMatchObject({
      ok: true,
      payload: { data: CONTINUATION_FRAME.toString("base64") },
    });
    expect(await rpcReq(admin, "openclaw.setup.viewer", continuationInput)).toMatchObject({
      ok: true,
    });
    expect(rfbWrite).toHaveBeenLastCalledWith(Buffer.from("continue fixture"));
    const runningRead = rpcReq(admin, "openclaw.setup.viewer", {
      sessionId: viewerId,
      operation: "read",
    });
    advance.resolve();
    expect(await runningRead).toMatchObject({ ok: false });
    const next = await rpcReq<WizardNextResult>(admin, "wizard.next", { sessionId });
    const step = next.payload?.step;
    expect(step).toMatchObject({ type: "select", message: "Verification required" });
    expect(step?.privateSetupViewer).toBeDefined();
    expect(step?.privateSetupViewer).not.toBe(viewerId);
    const secondView = { sessionId: step?.privateSetupViewer, operation: "open" };
    expect(
      await rpcReq(admin, "openclaw.setup.viewer", { ...view, operation: "close" }),
    ).toMatchObject({ ok: false });
    expect(await rpcReq(otherTab, "openclaw.setup.viewer", secondView)).toMatchObject({
      ok: false,
    });
    expect(await rpcReq(admin, "openclaw.setup.viewer", secondView)).toMatchObject({ ok: true });
    expect(
      await rpcReq(admin, "openclaw.setup.viewer", { ...secondView, operation: "read" }),
    ).toMatchObject({
      ok: true,
      payload: { data: RFB_BANNER.toString("base64") },
    });
    const recheck = { sessionId, answer: { stepId: step?.id, value: true } };
    expect(await rpcReq(otherTab, "wizard.next", recheck)).toMatchObject({ ok: false });
    expect(confirmed).not.toHaveBeenCalled();
    await rpcReq(admin, "wizard.next", recheck);
    expect(confirmed).toHaveBeenCalledExactlyOnceWith(true);
    expect(await rpcReq(admin, "openclaw.setup.viewer", secondView)).toMatchObject({ ok: false });
    expect(stream.destroyed).toBe(true);
    expect(continuation.destroyed).toBe(true);
    expect(openStream).toHaveBeenCalledTimes(1);
    expect(openContinuation).toHaveBeenCalledTimes(1);
  } finally {
    advance.resolve();
    admin.terminate();
    otherTab.terminate();
    reader.terminate();
    await gateway.server.close();
    gateway.envSnapshot.restore();
  }
});
