// Discord plugin module implements send harness behavior.
import type { MockFn } from "openclaw/plugin-sdk/plugin-test-runtime";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { vi } from "vitest";

export { createDiscordLoopbackRest } from "./send.loopback.test-support.js";

type DiscordWebMediaMockFactoryResult = {
  loadWebMedia: MockFn;
  loadWebMediaRaw: MockFn;
};

type DiscordRestFactoryResult = {
  rest: import("./internal/rest.js").RequestClient;
  postMock: MockFn;
  putMock: MockFn;
  getMock: MockFn;
  patchMock: MockFn;
  deleteMock: MockFn;
};

export type MockCallSource = Pick<MockFn, "mock">;

const requireRecord = createRequireRecord("object", "expected-label");

function mockArg(source: MockCallSource, callIndex: number, argIndex: number, label: string) {
  const call = source.mock.calls[callIndex];
  if (!call) {
    throw new Error(`expected mock call: ${label}`);
  }
  return call[argIndex];
}

function requestOptions(source: MockCallSource, callIndex = 0) {
  return requireRecord(
    mockArg(source, callIndex, 1, `request options ${callIndex}`),
    "request options",
  );
}

export function requestPath(source: MockCallSource, callIndex = 0) {
  return mockArg(source, callIndex, 0, `request path ${callIndex}`);
}

export function requestBody(source: MockCallSource, callIndex = 0) {
  return requireRecord(requestOptions(source, callIndex).body, `request body ${callIndex}`);
}

export function timerDelayAt(source: MockCallSource, callIndex = 0) {
  return mockArg(source, callIndex, 1, `timer delay ${callIndex}`);
}

export function discordWebMediaMockFactory(): DiscordWebMediaMockFactoryResult {
  return {
    loadWebMedia: vi.fn().mockResolvedValue({
      buffer: Buffer.from("img"),
      fileName: "photo.jpg",
      contentType: "image/jpeg",
      kind: "image",
    }),
    loadWebMediaRaw: vi.fn().mockResolvedValue({
      buffer: Buffer.from("img"),
      fileName: "asset.png",
      contentType: "image/png",
      kind: "image",
    }),
  };
}

export function makeDiscordRest(): DiscordRestFactoryResult {
  const postMock = vi.fn() as unknown as MockFn;
  const putMock = vi.fn() as unknown as MockFn;
  const getMock = vi.fn() as unknown as MockFn;
  const patchMock = vi.fn() as unknown as MockFn;
  const deleteMock = vi.fn() as unknown as MockFn;

  return {
    rest: {
      post: postMock,
      put: putMock,
      get: getMock,
      patch: patchMock,
      delete: deleteMock,
    } as unknown as import("./internal/rest.js").RequestClient,
    postMock,
    putMock,
    getMock,
    patchMock,
    deleteMock,
  };
}
