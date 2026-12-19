import { EventEmitter } from "node:events";
import { DisconnectReason } from "baileys";
import { beforeEach, vi } from "vitest";
import { createAcceptedWhatsAppSendResult } from "./inbound/send-result.test-helper.js";

const runtimeContextMocks = vi.hoisted(() => ({
  channelRuntime: { runtimeContexts: {} },
  register: vi.fn(),
}));

const connectionOwnerMocks = vi.hoisted(() => ({
  acquire: vi.fn(),
  release: vi.fn(),
}));

export { connectionOwnerMocks, runtimeContextMocks };

vi.mock("./session.js", async () => {
  const actual = await vi.importActual<typeof import("./session.js")>("./session.js");
  return {
    ...actual,
    createWaSocket: vi.fn(),
    waitForWaConnection: vi.fn(),
    readWebAuthExistsForDecision: vi.fn(async () => ({
      outcome: "stable" as const,
      exists: true,
    })),
    waitForCredsSaveQueueWithTimeout: vi.fn(async () => "drained" as const),
  };
});

vi.mock("./auth-store.js", async () => {
  const actual = await vi.importActual<typeof import("./auth-store.js")>("./auth-store.js");
  return {
    ...actual,
    prepareWebAuthForLogin: vi.fn(async () => "cleared" as const),
  };
});

vi.mock("openclaw/plugin-sdk/channel-runtime-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-runtime-context")>()),
  getChannelRuntimeContext: vi.fn(),
  registerChannelRuntimeContext: runtimeContextMocks.register,
}));

vi.mock("./runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime.js")>()),
  getWhatsAppChannelRuntime: () => runtimeContextMocks.channelRuntime,
}));

vi.mock("./connection-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./connection-owner.js")>()),
  acquireWhatsAppGatewayConnectionOwner: connectionOwnerMocks.acquire,
}));

const { prepareWebAuthForLogin } = await import("./auth-store.js");
const { WhatsAppConnectionController, closeWaSocket } = await import("./connection-controller.js");
const { waitForWhatsAppLoginResult, createLoginPersistence } = await import("./login-result.js");
const {
  createWaSocket,
  waitForWaConnection,
  readWebAuthExistsForDecision,
  waitForCredsSaveQueueWithTimeout,
  writeCredsJsonAtomically,
} = await import("./session.js");
export { closeWaSocket, createLoginPersistence, writeCredsJsonAtomically };

export const mocks = {
  createWaSocket: vi.mocked(createWaSocket),
  waitForWaConnection: vi.mocked(waitForWaConnection),
  prepareWebAuthForLogin: vi.mocked(prepareWebAuthForLogin),
  readWebAuthExistsForDecision: vi.mocked(readWebAuthExistsForDecision),
  waitForCredsSaveQueueWithTimeout: vi.mocked(waitForCredsSaveQueueWithTimeout),
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createWaSocket.mockReset();
  mocks.waitForWaConnection.mockReset().mockResolvedValue(undefined);
  runtimeContextMocks.register.mockReturnValue({ dispose: vi.fn() });
  connectionOwnerMocks.acquire.mockResolvedValue({ release: connectionOwnerMocks.release });
  connectionOwnerMocks.release.mockResolvedValue(undefined);
  mocks.prepareWebAuthForLogin.mockReset().mockResolvedValue("cleared");
  mocks.readWebAuthExistsForDecision
    .mockReset()
    .mockResolvedValue({ outcome: "stable", exists: true });
  mocks.waitForCredsSaveQueueWithTimeout.mockReset().mockResolvedValue("drained");
});

export function createListenerStub(messageId = "ok") {
  return {
    sendMessage: vi.fn(async () => createAcceptedWhatsAppSendResult("text", messageId)),
    sendPoll: vi.fn(async () => createAcceptedWhatsAppSendResult("poll", messageId)),
    sendReaction: vi.fn(async () => createAcceptedWhatsAppSendResult("reaction", messageId)),
    sendComposingTo: vi.fn(async () => {}),
  };
}

export function createSocketWithTransportEmitter() {
  let closed = false;
  const ws = new EventEmitter() as EventEmitter & {
    close: ReturnType<typeof vi.fn>;
    readonly isClosed: boolean;
  };
  Object.defineProperty(ws, "isClosed", { get: () => closed });
  ws.close = vi.fn(async () => {
    closed = true;
  });
  return {
    end: vi.fn(async (_error?: Error) => {
      closed = true;
    }),
    ws,
  };
}

export const loginAuthDir = "/tmp/wa-auth";

export function loggedOutError() {
  return { output: { statusCode: DisconnectReason.loggedOut } };
}

export function createLoginResultHarness() {
  type LoginOptions = Parameters<typeof waitForWhatsAppLoginResult>[0];
  const initialSock = createSocketWithTransportEmitter();
  const replacementSock = createSocketWithTransportEmitter();
  const runtime = { log: vi.fn() } as never;

  return {
    initialSock,
    replacementSock,
    runtime,
    run(opts: Partial<Omit<LoginOptions, "sock" | "runtime">> = {}) {
      return waitForWhatsAppLoginResult({
        sock: initialSock as never,
        socketOptions: { authDir: loginAuthDir },
        isLegacyAuthDir: false,
        verbose: false,
        runtime,
        waitForConnection: async () => {},
        ...opts,
      });
    },
  };
}

type ControllerOptions = ConstructorParameters<typeof WhatsAppConnectionController>[0];

export function createTestController(overrides: Partial<ControllerOptions> = {}) {
  const reconnectPolicy = {
    initialMs: 250,
    maxMs: 1_000,
    factor: 2,
    jitter: 0,
    maxAttempts: 5,
  };
  return new WhatsAppConnectionController({
    accountId: "work",
    authDir: "/tmp/wa-auth",
    verbose: false,
    keepAlive: false,
    heartbeatSeconds: 30,
    transportTimeoutMs: 60_000,
    messageTimeoutMs: 60_000,
    watchdogCheckMs: 5_000,
    ...overrides,
    reconnectPolicy: {
      ...reconnectPolicy,
      ...overrides.reconnectPolicy,
    },
  });
}
