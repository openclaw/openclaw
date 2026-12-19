import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type * as IrohNative from "../../../../crates/openclaw-iroh-node/index.js";

export type IrohRecvStream = {
  read(max: number): Promise<Buffer | null>;
  stop(code: number): Promise<void>;
};

export type IrohSendStream = {
  write(data: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  reset(code: number): Promise<void>;
};

export type IrohConnection = {
  remoteId(): string;
  acceptBi(): Promise<{ send: IrohSendStream; recv: IrohRecvStream }>;
  setMaxConcurrentBiStreams(n: number): void;
  close(code: number, reason: string): void;
  closed(): Promise<{ code?: number; reason: string; kind: string }>;
  pathKind(): string;
  rttMs(): number | null;
};

export type IrohHomeRelayStatus = {
  url: string;
  connected: boolean;
  lastError?: string | null;
  protocolIncompatible?: boolean;
  authDeniedReason?: string | null;
};

type IrohHomeRelayWatcher = { next(): Promise<IrohHomeRelayStatus[] | null> };

export type IrohEndpoint = {
  id(): string;
  boundSockets(): string[];
  watchHomeRelay(): Promise<IrohHomeRelayWatcher>;
  accept(): Promise<IrohConnection | null>;
  close(): Promise<void>;
};

export type IrohBinding = {
  bind(opts: {
    secretKey: Uint8Array;
    relayUrl?: string;
    relayUrls?: string[];
    alpns?: Uint8Array[];
    bindAddr?: string;
    maxConcurrentBiStreams?: number;
  }): Promise<IrohEndpoint>;
  Endpoint: { prototype: Partial<Pick<IrohEndpoint, "watchHomeRelay">> };
};

const PACKAGE_NAME = "@openclaw/iroh-node";
const SOURCE_CHECKOUT_PATH = path.join("crates", "openclaw-iroh-node", "index.js");

function findSourceCheckoutBinding(): string | undefined {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(dir, SOURCE_CHECKOUT_PATH);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

export function loadIrohBinding(): typeof IrohNative {
  const require = createRequire(import.meta.url);
  const errors: string[] = [];
  const sourceBinding = findSourceCheckoutBinding();
  for (const specifier of [PACKAGE_NAME, sourceBinding]) {
    if (!specifier) {
      continue;
    }
    try {
      // SAFETY: both entry points export the generated native binding interface.
      const loaded = require(specifier) as typeof IrohNative;
      if (typeof loaded.Endpoint.prototype.watchHomeRelay !== "function") {
        throw new Error("built without the home relay watcher");
      }
      return loaded;
    } catch (error) {
      errors.push(
        `${specifier}: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`,
      );
    }
  }
  const message = sourceBinding
    ? "OpenClaw ID is enabled, but the iroh binding is not built or could not be loaded. Run `pnpm build:iroh` from the Git worktree serving the Gateway (the active release's openclaw directory after an update), then restart the Gateway."
    : "The OpenClaw ID transport is not available in this build.";
  throw new Error(message, {
    cause: new Error(`iroh binding unavailable (${errors.join("; ") || "not installed"})`),
  });
}
