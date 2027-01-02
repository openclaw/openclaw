import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";

type TelegramUserCredential = {
  testerUserId: string;
  tdlibArchiveBase64: string;
  tdlibArchiveSha256: string;
  tdlibVersion: string;
};

export type TelegramTestCredential = TelegramUserCredential & {
  environment: "test";
  groupId: string;
  schemaVersion: 1;
  sutBotId: string;
  sutToken: string;
  sutUsername: string;
  forumGroupId?: string;
  forumTopicId?: number;
  participants?: Array<TelegramUserCredential & { alias: string }>;
};

type RestoredTelegramTestCredential = TelegramTestCredential & {
  driverEnv: Record<string, string>;
  stateRoot: string;
};

const pollKeys = [
  "empty",
  "nonempty",
  "updates",
  "http409",
  "rateLimited",
  "other4xx",
  "http5xx",
  "invalid",
  "fetchFailed",
] as const;

type TelegramTestApiProxy = {
  pollingCounts(): Record<string, number> | undefined;
  apiRoot: string;
  close(): Promise<void>;
  drainUpdates(token: string): Promise<void>;
  messageWriteStatuses(): string[];
};

type TelegramUserbotSkillRuntime = {
  createStateRoot(): string;
  prepareRuntime(): Promise<void>;
  parseCredential(value: unknown): TelegramTestCredential;
  restoreCredential(value: unknown, stateRoot: string): RestoredTelegramTestCredential;
  startApiProxy(leaseHealth: {
    assertHealthy(): void;
    whenUnhealthy: Promise<Error>;
  }): Promise<TelegramTestApiProxy>;
  userDriverPath: string;
};

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || !value) {
    throw new Error(`Telegram userbot runtime returned invalid ${key}.`);
  }
  return value;
}

function parseCredentialResult(value: unknown): TelegramTestCredential {
  if (!isRecord(value)) {
    throw new Error("Telegram userbot credential parser returned an invalid value.");
  }
  if (value.schemaVersion !== 1 || value.environment !== "test") {
    throw new Error("Telegram userbot credential parser returned an unsupported credential.");
  }
  return {
    schemaVersion: 1,
    environment: "test",
    groupId: requireString(value, "groupId"),
    sutToken: requireString(value, "sutToken"),
    sutUsername: requireString(value, "sutUsername"),
    sutBotId: requireString(value, "sutBotId"),
    testerUserId: requireString(value, "testerUserId"),
    tdlibArchiveBase64: requireString(value, "tdlibArchiveBase64"),
    tdlibArchiveSha256: requireString(value, "tdlibArchiveSha256"),
    tdlibVersion: requireString(value, "tdlibVersion"),
  };
}

function parseRestoredCredential(value: unknown): RestoredTelegramTestCredential {
  const credential = parseCredentialResult(value);
  if (!isRecord(value) || !isRecord(value.driverEnv)) {
    throw new Error("Telegram userbot credential restore returned invalid driverEnv.");
  }
  const driverEnv = Object.fromEntries(
    Object.entries(value.driverEnv).map(([key, entry]) => {
      if (typeof entry !== "string") {
        throw new Error(`Telegram userbot credential restore returned invalid ${key}.`);
      }
      return [key, entry];
    }),
  );
  const stateRoot = requireString(value, "stateRoot");
  requireString(value, "userDriverDir");
  return { ...credential, driverEnv, stateRoot };
}

export async function loadTelegramUserbotSkillRuntime(params?: {
  repoRoot?: string;
}): Promise<TelegramUserbotSkillRuntime> {
  const repoRoot = params?.repoRoot ?? process.cwd();
  const skillDir = path.resolve(
    process.env.TELEGRAM_E2E_SKILL_DIR?.trim() ||
      path.join(repoRoot, ".agents", "skills", "telegram-e2e-userbot"),
  );
  const credentialPath = path.join(skillDir, "scripts", "telegram-test-credential.mjs");
  const proxyPath = path.join(skillDir, "scripts", "telegram-test-api-proxy.mjs");
  const runtimePath = path.join(skillDir, "scripts", "telegram-runtime.mjs");
  const userDriverPath = path.join(skillDir, "scripts", "user-driver.mjs");
  for (const requiredPath of [credentialPath, proxyPath, runtimePath, userDriverPath]) {
    if (!fs.statSync(requiredPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(
        `Telegram userbot skill is missing ${path.relative(skillDir, requiredPath)}.`,
      );
    }
  }
  const [credentialModuleValue, proxyModuleValue, runtimeModuleValue]: unknown[] =
    await Promise.all([
      import(pathToFileURL(credentialPath).href),
      import(pathToFileURL(proxyPath).href),
      import(pathToFileURL(runtimePath).href),
    ]);
  if (
    !isRecord(credentialModuleValue) ||
    !isRecord(proxyModuleValue) ||
    !isRecord(runtimeModuleValue)
  ) {
    throw new Error("Telegram userbot skill modules did not load.");
  }
  const prepareRuntime = runtimeModuleValue.prepareTelegramRuntime;
  const parseCredential = credentialModuleValue.parseTelegramTestCredential;
  const restoreCredential = credentialModuleValue.restoreTelegramTestCredential;
  const startApiProxy = proxyModuleValue.startTelegramTestApiProxy;
  if (
    typeof prepareRuntime !== "function" ||
    typeof parseCredential !== "function" ||
    typeof restoreCredential !== "function" ||
    typeof startApiProxy !== "function"
  ) {
    throw new Error("Telegram userbot skill does not expose its runtime helpers.");
  }
  let prepared: Record<string, unknown> | undefined;
  return {
    userDriverPath,
    async prepareRuntime() {
      const selected: unknown = await Reflect.apply(prepareRuntime, undefined, []);
      if (
        !isRecord(selected) ||
        typeof selected.TELEGRAM_USER_DRIVER_TDLIB_PATH !== "string" ||
        !path.isAbsolute(selected.TELEGRAM_USER_DRIVER_TDLIB_PATH)
      ) {
        throw new Error("Telegram userbot probe did not select a TDLib build.");
      }
      prepared = selected;
    },
    createStateRoot: () =>
      fs.mkdtempSync(path.join(resolvePreferredOpenClawTmpDir(), "openclaw-qa-telegram-")),
    parseCredential(value) {
      const normalized: unknown = Reflect.apply(parseCredential, undefined, [value]);
      const credential = parseCredentialResult(normalized);
      if (isRecord(normalized)) {
        if (typeof normalized.forumGroupId === "string") {
          credential.forumGroupId = normalized.forumGroupId;
        }
        if (typeof normalized.forumTopicId === "number") {
          credential.forumTopicId = normalized.forumTopicId;
        }
        if (Array.isArray(normalized.participants)) {
          credential.participants = normalized.participants.map((participant: unknown) => {
            if (!isRecord(participant)) {
              throw new Error("Telegram userbot parser returned an invalid participant.");
            }
            return {
              alias: requireString(participant, "alias"),
              testerUserId: requireString(participant, "testerUserId"),
              tdlibArchiveBase64: requireString(participant, "tdlibArchiveBase64"),
              tdlibArchiveSha256: requireString(participant, "tdlibArchiveSha256"),
              tdlibVersion: requireString(participant, "tdlibVersion"),
            };
          });
        }
      }
      return credential;
    },
    restoreCredential(value, stateRoot) {
      return parseRestoredCredential(
        Reflect.apply(restoreCredential, undefined, [value, stateRoot, undefined, prepared]),
      );
    },
    async startApiProxy(leaseHealth) {
      const value: unknown = await Reflect.apply(startApiProxy, undefined, [{ leaseHealth }]);
      if (
        !isRecord(value) ||
        typeof value.apiRoot !== "string" ||
        typeof value.close !== "function" ||
        typeof value.drainUpdates !== "function" ||
        typeof value.getRequestLog !== "function"
      ) {
        throw new Error("Telegram userbot Test Bot API proxy returned an invalid runtime.");
      }
      const close = value.close;
      const drainUpdates = value.drainUpdates;
      const getRequestLog = value.getRequestLog;
      const getPollingCounts = value.getPollingCounts;
      return {
        apiRoot: value.apiRoot,
        async close() {
          await Reflect.apply(close, value, []);
        },
        async drainUpdates(token) {
          await Reflect.apply(drainUpdates, value, [token]);
        },
        pollingCounts() {
          if (typeof getPollingCounts !== "function") {
            return undefined;
          }
          const raw: unknown = Reflect.apply(getPollingCounts, value, []);
          if (!isRecord(raw)) {
            return undefined;
          }
          const counts: Record<string, number> = {};
          for (const key of pollKeys) {
            const count = raw[key];
            if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
              return undefined;
            }
            counts[key] = count;
          }
          return counts;
        },
        messageWriteStatuses() {
          const rows: unknown = Reflect.apply(getRequestLog, value, []);
          return Array.isArray(rows)
            ? rows.flatMap((row: unknown) => {
                if (!isRecord(row)) {
                  return [];
                }
                const { method, status } = row;
                switch (method) {
                  case "sendMessage":
                  case "sendRichMessage":
                  case "editMessageText":
                  case "editMessageRichMessage":
                    return [
                      `${method}:${typeof status === "number" && Number.isInteger(status) ? status : "unrecorded"}`,
                    ];
                  default:
                    return [];
                }
              })
            : [];
        },
      };
    },
  };
}
