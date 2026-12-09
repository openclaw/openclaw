import fs from "node:fs";
import * as net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { withEnv } from "../../test-utils/env.js";
import { observeMainThreadFs } from "../../test-utils/main-thread-fs-spies.test-support.js";
import { createSpawnBrokerHost } from "./host.js";
import * as resourceAuthority from "./resource-authority.js";
import { attachBrokerNativeResource } from "./resource-client.js";
import * as resourceProtocol from "./resource-protocol.js";
import type { BrokerResourceResponse } from "./resource-protocol.js";

vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:net")>();
  return { ...actual, connect: vi.fn(actual.connect) };
});

const temp = useAutoCleanupTempDirTracker(afterEach);

function resourceFixture() {
  const host = createSpawnBrokerHost({ nativeResources: true });
  const { port1, port2 } = new MessageChannel();
  const failure = createDeferred<Error>();
  const ownerFailures: Error[] = [];
  const clientFailures: Error[] = [];
  const responses: BrokerResourceResponse[] = [];
  let client: ReturnType<typeof attachBrokerNativeResource> | undefined;
  let lease: ReturnType<typeof host.captureNativeResource> | undefined;
  return {
    host,
    send: (value: unknown) => port2.postMessage(value),
    failure: failure.promise,
    ownerFailures,
    clientFailures,
    responses,
    async attach(
      source: string | URL,
      ownerPort = false,
      observe: (response: BrokerResourceResponse) => void = () => {},
    ) {
      await host.ready();
      lease = host.captureNativeResource(
        {
          moduleUrl:
            source instanceof URL
              ? source.href
              : `data:text/javascript,${encodeURIComponent(source)}`,
          ownerPort,
        },
        { message() {}, failed: (error) => ownerFailures.push(error) },
      );
      client = attachBrokerNativeResource(
        lease.attachment,
        port1,
        (response) => {
          responses.push(response);
          observe(response);
        },
        (error) => {
          clientFailures.push(error);
          failure.resolve(error);
        },
      );
      return { client, lease };
    },
    async [Symbol.asyncDispose]() {
      if (lease?.attachment.ownerPort) {
        try {
          lease.ownerMessage("permit-close");
        } catch {
          /* Already released. */
        }
      }
      client?.dispose();
      port1.close();
      port2.close();
      await lease?.close();
      lease?.release();
      await host.close();
    },
  };
}

it.skipIf(process.platform === "win32")(
  "replaces an expired unsent socket without creating the broker resource twice",
  async () => {
    await using fixture = resourceFixture();
    await fixture.host.ready();
    const marker = path.join(temp.make("broker-unsent-"), "factories");
    const created = createDeferred();
    const opened = resourceProtocol.spawnBrokerStartupNowMs();
    using clock = vi.spyOn(resourceProtocol, "spawnBrokerStartupNowMs");
    clock
      .mockReturnValue(opened + resourceProtocol.SPAWN_BROKER_STARTUP_TIMEOUT_MS)
      .mockReturnValueOnce(opened);
    using connections = vi.spyOn(net, "connect");
    const { client, lease } = await fixture.attach(
      `
      import { appendFileSync } from "node:fs";
      export function createNativeWorkerResource() {
        appendFileSync(${JSON.stringify(marker)}, "created\\n");
        return { close() {} };
      }
      `,
      false,
      (response) => {
        if (response.type === "resource-created") {
          created.resolve();
        }
      },
    );
    await Promise.race([
      created.promise,
      fixture.failure.then((error) => {
        throw error;
      }),
    ]);
    await client.close();
    await lease.close();
    lease.release();
    expect(connections).toHaveBeenCalledTimes(2);
    const [expired, replacement] = connections.mock.results.map((result) => result.value);
    expect(expired.closed).toBe(true);
    expect(expired.bytesWritten).toBe(0);
    expect(replacement.bytesWritten).toBeGreaterThan(0);
    expect(await fs.promises.readFile(marker, "utf8")).toBe("created\n");
    expect([fixture.ownerFailures, fixture.clientFailures]).toEqual([[], []]);
  },
);

const untouched = { entries: ["existing-owner"], existingOwner: "synthetic existing owner" };

/** A pre-existing owner at a path the real authority sized for a socket on this host. */
async function existingOwnerDirectory() {
  const authority = resourceAuthority.createNativeResourceAuthority();
  const directory = path.dirname(authority.endpoint);
  let selection: { mockRestore(): void } | undefined;
  const owned = {
    authority,
    directory,
    /** The host under test receives this decision; the broker child stays real. */
    selectAuthority(selected: resourceAuthority.NativeResourceAuthority) {
      selection = vi
        .spyOn(resourceAuthority, "createNativeResourceAuthority")
        .mockReturnValue(selected);
    },
    /** Sorted names plus the pre-existing owner's content, which the broker must never touch. */
    async contents() {
      return {
        entries: (await fs.promises.readdir(directory)).toSorted(),
        existingOwner: await fs.promises.readFile(path.join(directory, "existing-owner"), "utf8"),
      };
    },
    async [Symbol.asyncDispose]() {
      selection?.mockRestore();
      await fs.promises.rm(directory, { recursive: true, force: true });
    },
  };
  try {
    await fs.promises.mkdir(directory);
    await fs.promises.chmod(directory, 0o755);
    await fs.promises.writeFile(path.join(directory, "existing-owner"), "synthetic existing owner");
  } catch (error) {
    await owned[Symbol.asyncDispose]();
    throw error;
  }
  return owned;
}

it.skipIf(process.platform === "win32")(
  "loads a source SQLite resource in the compiled broker and joins its cleanup",
  async () => {
    await using fixture = resourceFixture();
    const created = createDeferred();
    const { client, lease } = await fixture.attach(
      new URL("../../infra/sqlite-readonly-native-resource.ts", import.meta.url),
      true,
      (response) => {
        if (response.type === "resource-created") {
          created.resolve();
        }
      },
    );
    expect(fixture.host.entryPath).not.toMatch(/\.[cm]?ts$/u);
    await Promise.race([
      created.promise,
      fixture.failure.then((error) => {
        throw error;
      }),
    ]);
    await client.close();
    await lease.close();
    lease.release();
    expect([fixture.ownerFailures, fixture.clientFailures]).toEqual([[], []]);
    expect(fixture.responses).toContainEqual({
      type: "resource-closed",
      id: lease.attachment.id,
      requestId: 1,
    });
  },
  20_000,
);

it.skipIf(process.platform === "win32").each([
  ["import", 'throw new Error("synthetic resource import failure");'],
  [
    "factory",
    'export function createNativeWorkerResource() { throw new Error("synthetic resource factory failure"); }',
  ],
])(
  "closes failed resource %s initialization without losing its original error",
  async (stage, source) => {
    await using fixture = resourceFixture();
    const { client, lease } = await fixture.attach(source);
    const message = `synthetic resource ${stage} failure`;
    expect((await fixture.failure).message).toContain(message);
    await client.close();
    await lease.close();
    lease.release();
    expect(fixture.ownerFailures.some((error) => error.message.includes(message))).toBe(true);
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "delivers owner snapshots in order across single and multiple IPC frames",
  async () => {
    await using fixture = resourceFixture();
    const created = createDeferred();
    const delivered = createDeferred();
    const received: unknown[] = [];
    const { lease } = await fixture.attach(
      `
      export function createNativeWorkerResource(_target, _input, owner) {
        owner.on("message", value => {
          if (typeof value === "object") owner.postMessage(value);
        });
        return { close() {} };
      }
      `,
      true,
      (response) => {
        if (response.type === "resource-created") {
          created.resolve();
        } else if (response.type === "resource-owner") {
          received.push(response.value);
          if (received.length === 3) {
            delivered.resolve();
          }
        }
      },
    );
    await created.promise;
    const first = { index: 1, detail: new Map([[1n, undefined]]) };
    const second = { index: 2, bytes: new Uint8Array(1024 * 1024 + 1).fill(42) };
    const third = { index: 3 };
    lease.ownerMessage(first);
    lease.ownerMessage(second);
    lease.ownerMessage(third);
    first.detail.clear();
    second.bytes[0] = 0;
    await delivered.promise;
    expect(received).toEqual([
      { index: 1, detail: new Map([[1n, undefined]]) },
      { index: 2, bytes: new Uint8Array(1024 * 1024 + 1).fill(42) },
      { index: 3 },
    ]);
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "keeps owner cleanup replies usable after an admitted resource operation fails",
  async () => {
    await using fixture = resourceFixture();
    const created = createDeferred();
    const ownerRequests: unknown[] = [];
    const { client, lease } = await fixture.attach(
      `
      export function createNativeWorkerResource(target, _input, owner) {
        let permit;
        const permitted = new Promise(resolve => { permit = resolve; });
        owner.on("message", () => permit());
        target.on("message", () => { throw new Error("synthetic resource operation failure"); });
        return { async close() { owner.postMessage("close-requested"); await permitted; } };
      }
    `,
      true,
      (response) => {
        if (response.type === "resource-created") {
          created.resolve();
        } else if (response.type === "resource-owner") {
          ownerRequests.push(response.value);
          client.ownerMessage("permit-close", 1);
        }
      },
    );
    await created.promise;
    fixture.send("fail-operation");
    expect((await fixture.failure).message).toContain("synthetic resource operation failure");
    await client.close();
    await lease.close();
    lease.release();
    // Asserted here so a wrong request fails the test instead of stalling the socket callback.
    expect(ownerRequests).toEqual(["close-requested"]);
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "retains both disposal failures through the running native resource server and client",
  async () => {
    await using fixture = resourceFixture();
    const { client, lease } = await fixture.attach(`
      export function createNativeWorkerResource() {
        let attempts = 0;
        return { async close() {
          if (++attempts > 1) return;
          await using resource = {
            async [Symbol.asyncDispose]() { throw new Error("resource cleanup failed"); }
          };
          throw new Error("resource operation failed");
        }};
      }
    `);
    const failure: unknown = await client.close().catch((error: unknown) => error);
    const diagnostic = formatErrorMessage(failure, { redact: (text) => text });
    await client.close();
    await lease.close();
    lease.release();
    expect([fixture.ownerFailures, fixture.clientFailures]).toEqual([[], []]);
    expect(fixture.responses).toMatchObject([
      { type: "resource-ready", pid: fixture.host.pid },
      { type: "resource-created" },
      { type: "resource-close-error", requestId: 1 },
      { type: "resource-closed", requestId: 2 },
    ]);
    expect(fixture.host.pid).not.toBe(process.pid);
    expect(diagnostic).toContain("resource cleanup failed | resource operation failed");
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "creates and retires a cold native resource without main-thread synchronous metadata",
  async () => {
    const preload = path.join(temp.make("broker-private-mode-"), "umask.mjs");
    fs.writeFileSync(preload, "process.umask(0o400);");
    using observed = observeMainThreadFs();
    {
      await using fixture = withEnv(
        {
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`,
        },
        resourceFixture,
      );
      const { client, lease } = await fixture.attach(`
        export function createNativeWorkerResource() { return { close() {} }; }
      `);
      const directory = path.dirname(lease.attachment.endpoint);
      expect((await fs.promises.stat(directory)).mode & 0o777).toBe(0o700);
      await client.close();
      await lease.close();
      lease.release();
      await fixture.host.close();
      await expect(fs.promises.stat(directory)).rejects.toHaveProperty("code", "ENOENT");
    }
    expect(
      observed
        .stacks()
        .filter(
          ({ api, opensForWrite }) =>
            opensForWrite ||
            /^(?:mkdtemp|mkdir|rmdir|rm|rename|unlink|symlink|link|writeFile|appendFile|copyFile|cp|chmod|fchmod|lchmod|chown|fchown|lchown|truncate|ftruncate|utimes|futimes|lutimes)Sync$/u.test(
              api,
            ),
        ),
    ).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "refuses an existing resource directory without removing its contents",
  async () => {
    await using owned = await existingOwnerDirectory();
    owned.selectAuthority(owned.authority);
    const host = createSpawnBrokerHost({ nativeResources: true });
    try {
      await expect(host.ready()).rejects.toThrow(/EEXIST/u);
      await host.close();
      expect(await owned.contents()).toEqual(untouched);
    } finally {
      await host.close();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "serves an endpoint the authority gave no directory without creating or removing one",
  async () => {
    await using owned = await existingOwnerDirectory();
    owned.selectAuthority({ ...owned.authority, directory: undefined });
    {
      await using fixture = resourceFixture();
      const { client, lease } = await fixture.attach(`
        export function createNativeWorkerResource() { return { close() {} }; }
      `);
      expect((await owned.contents()).entries).toEqual(["existing-owner", "resource.sock"]);
      await client.close();
      await lease.close();
      lease.release();
    }
    expect(await owned.contents()).toEqual(untouched);
    expect((await fs.promises.stat(owned.directory)).mode & 0o777).toBe(0o755);
  },
  20_000,
);

it.skipIf(process.platform === "win32")(
  "removes only the authority's directory when its endpoint cannot listen",
  async () => {
    await using owned = await existingOwnerDirectory();
    // Only the broker's own creation can occupy this path and make listening on it fail.
    const endpoint = path.join(owned.directory, "private");
    owned.selectAuthority({ ...owned.authority, directory: endpoint, endpoint });
    const host = createSpawnBrokerHost({ nativeResources: true });
    try {
      await expect(host.ready()).rejects.toThrow(endpoint);
      await host.close();
      expect(await owned.contents()).toEqual(untouched);
    } finally {
      await host.close();
    }
  },
);
