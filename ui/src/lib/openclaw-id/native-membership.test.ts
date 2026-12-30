/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { canonicalize } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { peopleError } from "../../pages/access/people-error.ts";
import { signedMembership } from "./signed-membership.ts";

const membership = "openclawId.membership";
const enrollment = "openclawId.enrollment.approve";
const device = { ed25519: "ed-proof", mlDsa87: "ml-proof" };
const predecessor = { revision: 3, digest: "digest" };

function bridge() {
  const postMessage = vi.fn().mockResolvedValue(device);
  vi.stubGlobal("webkit", { messageHandlers: { openclawIdSignMembership: { postMessage } } });
  return postMessage;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("prepares and commits owner and member changes through the native dashboard without a worker", async () => {
  const postMessage = bridge();
  for (const [method, params, target] of [
    [membership, { action: "inviteNode", label: "Mac", expiresAtMs: 1234, ...predecessor }, null],
    [membership, { action: "setRecoveryKey", recoveryKey: null, ...predecessor }, null],
    [enrollment, { operationId: "pending", code: "ABCD" }, { code: "ABCD", request: {} }],
  ] as const) {
    const statement = {
      method,
      params,
      operationId: "op",
      expiresAtMs: Date.now() + 60000,
      target,
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ statement })
      .mockResolvedValueOnce({ ok: true });
    await expect(signedMembership(request, method, params)).resolves.toEqual({ ok: true });
    expect(postMessage).toHaveBeenLastCalledWith(canonicalize(statement));
    expect(request.mock.calls).toEqual([
      [membership, { action: "prepare", method, params }],
      [method, { ...params, authorization: { operationId: "op", device } }],
    ]);
  }
});

it("never signs a substituted join, null preparation or changed mutation", async () => {
  const postMessage = bridge();
  const params = { action: "approve", inviteId: "invite", code: "ABCD", ...predecessor };
  const review = { request: { peerKey: "displayed" }, role: "viewer" };
  const target = { ...review, code: params.code };
  const valid = {
    method: membership,
    params,
    target,
    operationId: "op",
    expiresAtMs: Date.now() + 60000,
  };
  for (const statement of [
    null,
    { ...valid, target: { ...target, request: { peerKey: "other" } } },
    { ...valid, target: { ...target, role: "admin" } },
    { ...valid, params: { ...params, inviteId: "other" } },
    { ...valid, expiresAtMs: 1 },
  ]) {
    const request = vi.fn().mockResolvedValue({ statement });
    await expect(signedMembership(request, membership, params, review)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  }
  expect(postMessage).not.toHaveBeenCalled();
});

it("does not retry unsigned after native rejection or a partial proof", async () => {
  const params = { action: "removeDevice", peerKey: "device", ...predecessor };
  const statement = {
    method: membership,
    params,
    operationId: "op",
    expiresAtMs: Date.now() + 60000,
  };
  bridge().mockRejectedValueOnce(new Error("retired")).mockResolvedValueOnce({ ed25519: "ed" });
  for (const attempt of [1, 2]) {
    const request = vi.fn().mockResolvedValue({ statement });
    await expect(
      signedMembership(request, membership, params),
      `attempt ${attempt}`,
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  }
});

it("keeps direct local dashboard writes unsigned without a signer", async () => {
  const params = { action: "removeDevice", peerKey: "device", ...predecessor };
  const request = vi.fn().mockResolvedValue({ ok: true });
  await signedMembership(request, membership, params);
  expect(request.mock.calls).toEqual([[membership, params]]);
});

it("says when this browser cannot use its own keys, and commits nothing", async () => {
  const params = { action: "removeDevice", peerKey: "device", ...predecessor };
  const statement = {
    method: membership,
    params,
    operationId: "op",
    expiresAtMs: Date.now() + 60000,
  };
  const answers = [{ ok: false, reason: "keys_missing" }, { ok: false }];
  const controller = {
    scriptURL: "https://claw.example.test/_loader/sw.js",
    postMessage: (_message: unknown, [port]: MessagePort[]) => port?.postMessage(answers.shift()),
  };
  vi.stubGlobal("navigator", { serviceWorker: { controller } });
  const request = vi.fn().mockResolvedValue({ statement });
  const failure = await signedMembership(request, membership, params).catch(
    (error: unknown) => error,
  );
  expect(failure).toMatchObject({ code: "device_keys_unusable" });
  expect(peopleError(failure, "update", (text) => text).message).toBe(
    "This browser cannot approve access changes, so nothing was changed. Use another browser that is already set up for your account, such as one on a computer.",
  );
  await expect(signedMembership(request, membership, params)).rejects.toThrow("expired");
  expect(request).toHaveBeenCalledTimes(2);
});
