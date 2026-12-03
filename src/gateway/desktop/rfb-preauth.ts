import { createCipheriv, createHash, randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";

export const RFB_VERSION_BYTES = 12;
export const RFB_37_MINOR = 7;
const RFB_33_VERSION = Buffer.from("RFB 003.003\n", "ascii");
const RFB_37_VERSION = Buffer.from("RFB 003.007\n", "ascii");
const RFB_3_8_VERSION = Buffer.from("RFB 003.008\n", "ascii");
const RFB_SECURITY_NONE = 1;
const RFB_SECURITY_VNC = 2;
const RFB_SECURITY_ARD = 30;
const MAX_ARD_KEY_BYTES = 1024;
const MAX_REASON_BYTES = 64 * 1024;
const DEFAULT_PREAUTH_TIMEOUT_MS = 10_000;

export type RfbPreauthDescriptor =
  | { auth: "paired-native" }
  | {
      auth: "ard-account";
      credentials: { username: string; password: string };
    }
  | {
      auth: "vnc-password";
      credentials: { password: string };
    };

export type RfbPreauthPeer = {
  readExactly(length: number, signal: AbortSignal): Promise<Buffer>;
  write(buffer: Buffer, signal: AbortSignal): Promise<void>;
};

export class RfbPreauthTimeoutError extends Error {
  constructor() {
    super("RFB authentication negotiation timed out");
    this.name = "RfbPreauthTimeoutError";
  }
}

export class RfbAuthenticationRejectedError extends Error {
  readonly status: number;
  readonly reason: string;

  constructor(status: number, reason: string) {
    super(
      reason
        ? `RFB authentication failed: ${reason}`
        : `RFB authentication failed with status ${status}`,
    );
    this.name = "RfbAuthenticationRejectedError";
    this.status = status;
    this.reason = reason;
  }
}

/** Parses the fixed-width RFB ProtocolVersion banner without socket state. */
export function parseRfbVersionBanner(buffer: Buffer):
  | {
      kind: "rfb";
      minor: number;
      reply: Buffer;
    }
  | { kind: "not-rfb"; banner: string } {
  const banner = buffer.subarray(0, RFB_VERSION_BYTES).toString("ascii");
  if (buffer.length < RFB_VERSION_BYTES) {
    return { kind: "not-rfb", banner };
  }
  const match = /^RFB 003\.(\d{3})\n$/u.exec(banner);
  if (!match) {
    return { kind: "not-rfb", banner };
  }
  const minor = Number.parseInt(match[1] ?? "", 10);
  return {
    kind: "rfb",
    minor,
    reply:
      minor > RFB_37_MINOR
        ? RFB_3_8_VERSION
        : minor === RFB_37_MINOR
          ? RFB_37_VERSION
          : RFB_33_VERSION,
  };
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("RFB authentication negotiation aborted");
}

export function writeRfbPreauthFrame(
  signal: AbortSignal,
  send: (done: (error?: Error | null) => void) => void,
): Promise<void> {
  return racePromiseWithAbortSignal(
    () =>
      new Promise<void>((resolve, reject) => {
        send((error) => (error ? reject(error) : resolve()));
      }),
    signal,
    abortReason,
  );
}

/** Exact-byte queue for each sequential stream or WebSocket handshake. */
export class RfbPreauthBuffer {
  private buffered = Buffer.alloc(0);
  private failure: Error | undefined;
  private wake?: () => void;

  push(chunk: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    this.wake?.();
  }

  fail(error: Error): void {
    this.failure = error;
    this.wake?.();
  }

  private async waitForData(signal: AbortSignal): Promise<void> {
    try {
      await racePromiseWithAbortSignal(
        () =>
          new Promise<void>((resolve) => {
            this.wake = resolve;
          }),
        signal,
        abortReason,
      );
    } finally {
      this.wake = undefined;
    }
  }

  async readExactly(length: number, signal: AbortSignal): Promise<Buffer> {
    while (this.buffered.length < length) {
      if (this.failure) {
        throw this.failure;
      }
      await this.waitForData(signal);
    }
    const value = this.buffered.subarray(0, length);
    this.buffered = this.buffered.subarray(length);
    return value;
  }

  takeBuffered(): Buffer {
    const value = this.buffered;
    this.buffered = Buffer.alloc(0);
    return value;
  }
}

class StreamRfbPreauthPeer extends RfbPreauthBuffer implements RfbPreauthPeer {
  private readonly onData = (chunk: Buffer) => this.push(chunk);
  private readonly onEnd = () => {
    this.fail(new Error("RFB peer closed during authentication negotiation"));
  };
  private readonly onError = (error: Error) => {
    this.fail(error);
  };

  constructor(private readonly stream: Duplex) {
    super();
    stream.on("data", this.onData);
    stream.once("end", this.onEnd);
    stream.once("close", this.onEnd);
    stream.once("error", this.onError);
  }

  async write(buffer: Buffer, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw abortReason(signal);
    }
    await writeRfbPreauthFrame(signal, (done) => this.stream.write(buffer, done));
  }

  dispose(): void {
    this.stream.off("data", this.onData);
    this.stream.off("end", this.onEnd);
    this.stream.off("close", this.onEnd);
    this.stream.off("error", this.onError);
  }
}

/** Exact-byte peer for one Duplex. Caller disposes before any other reader. */
export function attachRfbPreauthStream(stream: Duplex): {
  peer: RfbPreauthPeer;
  dispose(): void;
} {
  const peer = new StreamRfbPreauthPeer(stream);
  return {
    peer,
    dispose: () => peer.dispose(),
  };
}

async function readReason(peer: RfbPreauthPeer, signal: AbortSignal): Promise<string> {
  const length = (await peer.readExactly(4, signal)).readUInt32BE(0);
  if (length === 0) {
    return "";
  }
  if (length > MAX_REASON_BYTES) {
    throw new Error("RFB failure reason is too large");
  }
  return (await peer.readExactly(length, signal)).toString("utf8");
}

async function selectSecurityType(params: {
  peer: RfbPreauthPeer;
  protocolMinor: number;
  requiredType: number;
  signal: AbortSignal;
}): Promise<void> {
  const legacy = params.protocolMinor < 7;
  const header = await params.peer.readExactly(legacy ? 4 : 1, params.signal);
  const countOrType = legacy ? header.readUInt32BE(0) : (header[0] ?? 0);
  if (countOrType === 0) {
    const reason = await readReason(params.peer, params.signal);
    throw new Error(`RFB server rejected security negotiation${reason ? `: ${reason}` : ""}`);
  }
  if (legacy) {
    if (countOrType !== params.requiredType) {
      throw new Error(
        `RFB server selected security type ${countOrType}, want ${params.requiredType}`,
      );
    }
    return;
  }
  const offered = await params.peer.readExactly(countOrType, params.signal);
  if (!offered.includes(params.requiredType)) {
    throw new Error(
      `RFB server did not offer required security type ${params.requiredType} (offered ${[
        ...offered,
      ].join(", ")})`,
    );
  }
  await params.peer.write(Buffer.from([params.requiredType]), params.signal);
}

function bufferToBigInt(value: Buffer): bigint {
  return value.length === 0 ? 0n : BigInt(`0x${value.toString("hex")}`);
}

function leftPadBigInt(value: bigint, length: number): Buffer {
  const hex = value.toString(16).padStart(2, "0");
  let bytes = Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, "hex");
  if (bytes.length > length) {
    bytes = bytes.subarray(bytes.length - length);
  }
  const output = Buffer.alloc(length);
  bytes.copy(output, length - bytes.length);
  return output;
}

function modularExponentiation(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let factor = base % modulus;
  let power = exponent;
  while (power > 0n) {
    if ((power & 1n) === 1n) {
      result = (result * factor) % modulus;
    }
    factor = (factor * factor) % modulus;
    power >>= 1n;
  }
  return result;
}

function buildArdCredentialsBlock(username: string, password: string): Buffer {
  const block = randomBytes(128);
  const usernameBytes = Buffer.from(username, "utf8").subarray(0, 63);
  const passwordBytes = Buffer.from(password, "utf8").subarray(0, 63);
  usernameBytes.copy(block, 0);
  block[usernameBytes.length] = 0;
  passwordBytes.copy(block, 64);
  block[64 + passwordBytes.length] = 0;
  return block;
}

function encryptAesEcb(key: Buffer, plaintext: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

async function negotiateArdAuth(params: {
  peer: RfbPreauthPeer;
  credentials: { username: string; password: string };
  signal: AbortSignal;
}): Promise<void> {
  const header = await params.peer.readExactly(4, params.signal);
  const keyLength = header.readUInt16BE(2);
  if (keyLength < 1 || keyLength > MAX_ARD_KEY_BYTES) {
    throw new Error(`invalid ARD key length ${keyLength}`);
  }
  const dhParameters = await params.peer.readExactly(keyLength * 2, params.signal);
  const generator = bufferToBigInt(header.subarray(0, 2));
  const modulus = bufferToBigInt(dhParameters.subarray(0, keyLength));
  const serverPublic = bufferToBigInt(dhParameters.subarray(keyLength));
  if (generator === 0n || modulus === 0n || serverPublic === 0n) {
    throw new Error("invalid ARD Diffie-Hellman parameters");
  }

  const privateKey = bufferToBigInt(randomBytes(keyLength));
  const clientPublic = modularExponentiation(generator, privateKey, modulus);
  const shared = modularExponentiation(serverPublic, privateKey, modulus);
  // MD5 and AES-ECB are mandated by ARD/RFB wire compatibility; they do not protect stored data.
  const key = createHash("md5").update(leftPadBigInt(shared, keyLength)).digest();
  const encryptedCredentials = encryptAesEcb(
    key,
    buildArdCredentialsBlock(params.credentials.username, params.credentials.password),
  );
  await params.peer.write(
    Buffer.concat([encryptedCredentials, leftPadBigInt(clientPublic, keyLength)]),
    params.signal,
  );
}

function reverseByteBits(value: number): number {
  let input = value;
  let output = 0;
  for (let index = 0; index < 8; index += 1) {
    output = (output << 1) | (input & 1);
    input >>= 1;
  }
  return output;
}

function buildVncAuthResponse(password: string, challenge: Buffer): Buffer {
  const key = Buffer.alloc(8);
  Buffer.from(password, "utf8").copy(key, 0, 0, 8);
  for (let index = 0; index < key.length; index += 1) {
    key[index] = reverseByteBits(key[index] ?? 0);
  }
  // EDE with K1=K2 matches DES-ECB on OpenSSL builds that omit des-ecb.
  const cipher = createCipheriv("des-ede", Buffer.concat([key, key]), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

async function negotiateVncAuth(params: {
  peer: RfbPreauthPeer;
  password: string;
  signal: AbortSignal;
}): Promise<void> {
  if (!params.password) {
    throw new Error("VNC password is required");
  }
  const challenge = await params.peer.readExactly(16, params.signal);
  await params.peer.write(buildVncAuthResponse(params.password, challenge), params.signal);
}

async function readSecurityResult(peer: RfbPreauthPeer, signal: AbortSignal): Promise<void> {
  const status = (await peer.readExactly(4, signal)).readUInt32BE(0);
  if (status === 0) {
    return;
  }
  let reason = "";
  try {
    reason = await readReason(peer, signal);
  } catch {
    // Older servers may close immediately after the status word.
  }
  throw new RfbAuthenticationRejectedError(status, reason);
}

export async function negotiateServer(params: {
  peer: RfbPreauthPeer;
  preauth: RfbPreauthDescriptor;
  signal: AbortSignal;
}): Promise<void> {
  if (
    params.preauth.auth === "ard-account" &&
    (!params.preauth.credentials.username || !params.preauth.credentials.password)
  ) {
    throw new Error("ARD account username and password are required");
  }
  const banner = await params.peer.readExactly(RFB_VERSION_BYTES, params.signal);
  const version = parseRfbVersionBanner(banner);
  if (version.kind !== "rfb") {
    throw new Error(`unsupported RFB protocol version ${JSON.stringify(version.banner)}`);
  }
  if (params.preauth.auth === "paired-native" && !banner.equals(RFB_3_8_VERSION)) {
    throw new Error("paired native desktop must use RFB protocol version 3.8");
  }
  await params.peer.write(version.reply, params.signal);
  const requiredType =
    params.preauth.auth === "paired-native"
      ? RFB_SECURITY_NONE
      : params.preauth.auth === "ard-account"
        ? RFB_SECURITY_ARD
        : RFB_SECURITY_VNC;
  await selectSecurityType({
    peer: params.peer,
    protocolMinor: version.minor,
    requiredType,
    signal: params.signal,
  });
  if (params.preauth.auth === "ard-account") {
    await negotiateArdAuth({
      peer: params.peer,
      credentials: params.preauth.credentials,
      signal: params.signal,
    });
  } else if (params.preauth.auth === "vnc-password") {
    await negotiateVncAuth({
      peer: params.peer,
      password: params.preauth.credentials.password,
      signal: params.signal,
    });
  }
  await readSecurityResult(params.peer, params.signal);
}

async function negotiateBrowser(browser: RfbPreauthPeer, signal: AbortSignal): Promise<void> {
  await browser.write(RFB_3_8_VERSION, signal);
  const version = await browser.readExactly(RFB_VERSION_BYTES, signal);
  if (!version.equals(RFB_3_8_VERSION)) {
    throw new Error("RFB browser did not accept protocol version 3.8");
  }
  await browser.write(Buffer.from([1, RFB_SECURITY_NONE]), signal);
  const selected = await browser.readExactly(1, signal);
  if (selected[0] !== RFB_SECURITY_NONE) {
    throw new Error("RFB browser did not select no authentication");
  }
}

/** Overlaps browser negotiation with upstream authentication, withholding browser success. */
export async function preauthenticateRfb(params: {
  server: Duplex;
  browser: RfbPreauthPeer;
  preauth: RfbPreauthDescriptor;
  signal?: AbortSignal;
  assertCurrent?: () => void;
}): Promise<void> {
  const server = new StreamRfbPreauthPeer(params.server);
  const controller = new AbortController();
  const signal = params.signal
    ? AbortSignal.any([params.signal, controller.signal])
    : controller.signal;
  const currentPeer = (peer: RfbPreauthPeer): RfbPreauthPeer => ({
    async readExactly(length, requestSignal) {
      params.assertCurrent?.();
      const bytes = await peer.readExactly(length, requestSignal);
      params.assertCurrent?.();
      return bytes;
    },
    async write(bytes, requestSignal) {
      params.assertCurrent?.();
      await peer.write(bytes, requestSignal);
      params.assertCurrent?.();
    },
  });
  const browser = currentPeer(params.browser);
  const timeout = setTimeout(
    () => controller.abort(new RfbPreauthTimeoutError()),
    DEFAULT_PREAUTH_TIMEOUT_MS,
  ).unref();
  try {
    await Promise.all([
      negotiateServer({ peer: currentPeer(server), preauth: params.preauth, signal }),
      negotiateBrowser(browser, signal),
    ]);
    await browser.write(Buffer.alloc(4), signal);
  } finally {
    controller.abort();
    clearTimeout(timeout);
    server.dispose();
  }
}
