import type http from "node:http";
import path from "node:path";
import { CryptoEvent } from "matrix-js-sdk/lib/crypto-api/index.js";
import { Method } from "matrix-js-sdk/lib/matrix.js";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { useAutoCleanupTempDirTracker, withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { installMatrixTestRuntime, resetMatrixTestStores } from "../../test-runtime.js";
import { MatrixClient } from "../sdk.js";
import { sendMessageMatrix } from "../send.js";
import { captureMatrixSendContext } from "./send-currentness.js";

const ROOM_ID = "!room:example.org";
const USER_ID = "@bot:example.org";
const DEVICE_ID = "BOT";
const ENCRYPTION = { algorithm: "m.megolm.v1.aes-sha2", rotation_period_msgs: 1 };
const RETIRED = "cron delivery owner retired";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));
afterEach(() => {
  vi.restoreAllMocks();
});

class BackupMatrixClient extends MatrixClient {
  backupRanInsideSend?: boolean;

  async enableNewKeyBackup(): Promise<void> {
    const crypto = this.client.getCrypto();
    if (!crypto) {
      throw new Error("Matrix fixture has no crypto backend");
    }
    const firstPassDone = new Promise<void>((resolve) => {
      this.client.once(CryptoEvent.KeyBackupSessionsRemaining, () => resolve());
    });
    this.client.once(CryptoEvent.KeyBackupFailed, () => {
      this.backupRanInsideSend = captureMatrixSendContext(this) !== undefined;
    });
    await crypto.resetKeyBackup();
    await firstPassDone;
  }

  async uploadRoomKeys(): Promise<void> {
    await this.client.http.authedRequest(Method.Put, "/room_keys/keys", { version: "1" }, {});
  }
}

type BackupUpload = { version: string | null; sessions: number };

function createHomeserver() {
  const uploads: BackupUpload[] = [];
  const events: string[] = [];
  const droppedRequests: string[] = [];
  const firstUpload = createDeferred<void>();
  const releaseFirstUpload = createDeferred<void>();
  let backup: { version: string; [key: string]: unknown } | undefined;
  let deviceKeys: unknown;
  let syncs = 0;

  const readJson = async (request: http.IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(chunk as Buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  };
  const stateEvent = (type: string, content: object, stateKey = "") => ({
    type,
    content,
    state_key: stateKey,
    sender: USER_ID,
    event_id: `$${type}`,
    origin_server_ts: 1,
  });
  const membership = stateEvent("m.room.member", { membership: "join" }, USER_ID);

  const respond = async (
    request: http.IncomingMessage,
    url: URL,
  ): Promise<{ status?: number; body: unknown } | undefined> => {
    const route = `${request.method} ${decodeURIComponent(url.pathname).replace("/_matrix/client/", "")}`;
    if (route === "GET v3/sync") {
      if (syncs++ > 0) {
        return undefined;
      }
      return {
        body: {
          next_batch: "s1",
          rooms: {
            join: {
              [ROOM_ID]: {
                state: {
                  events: [
                    stateEvent("m.room.create", { creator: USER_ID, room_version: "10" }),
                    membership,
                    stateEvent("m.room.encryption", ENCRYPTION),
                  ],
                },
                timeline: { events: [], limited: false },
              },
            },
          },
        },
      };
    }
    if (route.startsWith(`PUT v3/rooms/${ROOM_ID}/send/m.room.encrypted/`)) {
      await firstUpload.promise;
      events.push(route);
      return { body: { event_id: `$event-${events.length}` } };
    }
    if (route === "PUT v3/room_keys/keys") {
      const { rooms } = await readJson(request);
      const version = url.searchParams.get("version");
      uploads.push({ version, sessions: Object.keys(rooms?.[ROOM_ID]?.sessions ?? {}).length });
      if (uploads.length === 1) {
        firstUpload.resolve();
        await releaseFirstUpload.promise;
      }
      if (uploads.length === 2 && backup) {
        backup.version = "2";
      }
      if (version !== backup?.version) {
        return {
          status: 403,
          body: {
            errcode: "M_WRONG_ROOM_KEYS_VERSION",
            error: "backup was replaced",
            current_version: backup?.version,
          },
        };
      }
      return { body: { etag: String(uploads.length), count: uploads.length } };
    }
    if (route === "POST v3/room_keys/version") {
      backup = { ...(await readJson(request)), version: "1", etag: "0", count: 0 };
      return { body: { version: "1" } };
    }
    if (route === "GET v3/room_keys/version" && backup) {
      return { body: backup };
    }
    if (route === "POST v3/keys/upload") {
      deviceKeys = (await readJson(request)).device_keys ?? deviceKeys;
      return { body: { one_time_key_counts: { signed_curve25519: 50 } } };
    }
    if (route === "POST v3/keys/query") {
      return { body: { device_keys: { [USER_ID]: { [DEVICE_ID]: deviceKeys } }, failures: {} } };
    }
    if (route === `GET v3/rooms/${ROOM_ID}/members`) {
      return { body: { chunk: [{ ...membership, room_id: ROOM_ID }] } };
    }
    if (route.endsWith("/state/m.room.encryption/")) {
      return { body: ENCRYPTION };
    }
    if (route === "GET v3/joined_rooms") {
      return { body: { joined_rooms: [ROOM_ID] } };
    }
    if (route.endsWith("/filter")) {
      return { body: { filter_id: "fixture" } };
    }
    if (route === "GET versions") {
      return { body: { versions: ["v1.11"] } };
    }
    if (route === "GET v3/pushrules/") {
      return { body: { global: {} } };
    }
    return { status: 404, body: { errcode: "M_NOT_FOUND", error: "not in fixture" } };
  };
  return {
    uploads,
    events,
    droppedRequests,
    releaseFirstUpload: releaseFirstUpload.resolve,
    handler: ((request, response) => {
      response.once("close", () => {
        if (!response.writableEnded) {
          droppedRequests.push(`${request.method} ${request.url}`);
        }
      });
      void respond(request, new URL(request.url ?? "/", "http://localhost")).then((result) => {
        if (result) {
          response
            .writeHead(result.status ?? 200, { "content-type": "application/json" })
            .end(JSON.stringify(result.body));
        }
      });
    }) satisfies http.RequestListener,
  };
}

async function withBackupClient(
  run: (
    client: BackupMatrixClient,
    homeserver: ReturnType<typeof createHomeserver>,
  ) => Promise<void>,
) {
  vi.spyOn(Math, "random").mockReturnValue(0);
  installMatrixTestRuntime({ channel: createPluginRuntimeMock().channel });
  const homeserver = createHomeserver();
  await withServer(homeserver.handler, async (url) => {
    const client = new BackupMatrixClient(url, "fixture-token", {
      userId: USER_ID,
      deviceId: DEVICE_ID,
      encryption: true,
      autoBootstrapCrypto: false,
      idbSnapshotPath: path.join(tempDirs.make("matrix-key-backup-"), "snapshot.json"),
      cryptoDatabasePrefix: "openclaw-matrix-key-backup-test",
      ssrfPolicy: { allowPrivateNetwork: true },
    });
    try {
      await run(client, homeserver);
    } finally {
      homeserver.releaseFirstUpload();
      await client.stopWithoutPersist();
      await resetMatrixTestStores();
    }
  });
}

it("keeps backing up room keys after the send that started the backup retires", async () => {
  // The SDK can start the backup loop outside the send that made the key, where the bug can't show.
  const ranInsideSend: Array<boolean | undefined> = [];
  while (!ranInsideSend.includes(true) && ranInsideSend.length < 10) {
    await withBackupClient(async (client, homeserver) => {
      await client.start();
      await client.enableNewKeyBackup();
      let current = true;
      const job = {
        client,
        cfg: {},
        assertDirectAdapterHandoff: () => {
          if (!current) {
            throw new Error(RETIRED);
          }
        },
      };
      await sendMessageMatrix(ROOM_ID, "scheduled report", job);
      await expect(
        sendMessageMatrix(ROOM_ID, "late report", {
          ...job,
          onPlatformSendDispatch: async () => {
            current = false;
          },
        }),
      ).rejects.toThrow(RETIRED);
      await sendMessageMatrix(ROOM_ID, "later reply", { client, cfg: {} });
      expect(homeserver.events).toHaveLength(2);
      expect(homeserver.uploads).toEqual([{ version: "1", sessions: 1 }]);

      homeserver.releaseFirstUpload();

      await vi.waitFor(
        () =>
          expect(homeserver.uploads).toEqual([
            { version: "1", sessions: 1 },
            { version: "1", sessions: 2 },
            { version: "2", sessions: 3 },
          ]),
        { timeout: 10_000 },
      );
      ranInsideSend.push(client.backupRanInsideSend);
    });
  }
  expect(ranInsideSend).toContain(true);
});

it("stops a running room key backup when the client generation retires", async () => {
  await withBackupClient(async (client, homeserver) => {
    await client.start();
    await client.enableNewKeyBackup();
    await sendMessageMatrix(ROOM_ID, "last report", { client, cfg: {} });
    expect(homeserver.uploads).toHaveLength(1);

    client.abortPendingRequests();

    await vi.waitFor(() =>
      expect(homeserver.droppedRequests).toContainEqual(
        expect.stringMatching(/^PUT .*\/room_keys\/keys/u),
      ),
    );
    await expect(client.uploadRoomKeys()).rejects.toThrow(
      "Matrix client generation is no longer active.",
    );
    expect(homeserver.uploads).toHaveLength(1);
  });
});
