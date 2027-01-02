import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import {
  type ChannelSetupWizardAdapter,
  formatDocsLink,
  hasConfiguredSecretInput,
  mergeAllowFromEntries,
  normalizeAccountId,
  promptAccountId,
  promptChannelAccessConfig,
  setSetupChannelEnabled,
  splitSetupEntries,
  type WizardPrompter,
} from "openclaw/plugin-sdk/setup";
import { isPrivateOrLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
  normalizeStringifiedOptionalString,
  normalizeUniqueStringEntries,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { requiresExplicitMatrixDefaultAccount } from "./account-selection.js";
import { findMatrixAccountConfig } from "./matrix/account-config.js";
import {
  listMatrixAccountIds,
  resolveDefaultMatrixAccountId,
  resolveMatrixAccountAsync,
  resolveMatrixAccountConfig,
} from "./matrix/accounts.js";
import { resolveMatrixEnvAuthReadiness } from "./matrix/client/env-auth.js";
import {
  resolveValidatedMatrixHomeserverUrl,
  validateMatrixHomeserverUrl,
} from "./matrix/client/url-validation.js";
import { updateMatrixAccountConfig } from "./matrix/config-update.js";
import { ensureMatrixSdkInstalled, isMatrixSdkAvailable } from "./matrix/deps.js";
import { normalizeMatrixAllowList } from "./matrix/monitor/allowlist.js";
import {
  isMatrixInviteAutoJoinTarget,
  isMatrixRoomId,
  normalizeMatrixRoomLookupEntry,
} from "./matrix/target-ids.js";
import { moveSingleMatrixAccountConfigToNamedAccount } from "./setup-config.js";
import { finishMatrixSetupAfterConfigWrite } from "./setup-core.js";
import { createMatrixSetupDmPolicy } from "./setup-dm-policy.js";
import type { CoreConfig, MatrixConfig } from "./types.js";

const channel = "matrix" as const;

function findRoomIdKey(rooms: MatrixConfig["groups"], key: string): string | undefined {
  const id = normalizeMatrixRoomLookupEntry(key.trim());
  return isMatrixRoomId(id)
    ? Object.keys(rooms ?? {}).find(
        (savedKey) => normalizeMatrixRoomLookupEntry(savedKey.trim()) === id,
      )
    : undefined;
}

type MatrixInviteAutoJoinPolicy = NonNullable<MatrixConfig["autoJoin"]>;

const matrixInviteAutoJoinOptions: Array<{
  value: MatrixInviteAutoJoinPolicy;
  label: string;
}> = [
  { value: "allowlist", label: "Allowlist (recommended)" },
  { value: "always", label: "Always (join every invite)" },
  { value: "off", label: "Off (do not auto-join invites)" },
];

function isMatrixInviteAutoJoinPolicy(value: string): value is MatrixInviteAutoJoinPolicy {
  return value === "allowlist" || value === "always" || value === "off";
}

function resolveMatrixOnboardingAccountId(cfg: CoreConfig, accountId?: string): string {
  return normalizeAccountId(
    normalizeOptionalString(accountId) || resolveDefaultMatrixAccountId(cfg) || DEFAULT_ACCOUNT_ID,
  );
}

async function noteMatrixAuthHelp(prompter: WizardPrompter): Promise<void> {
  await prompter.note(
    [
      "Matrix requires a homeserver URL.",
      "Use an access token (recommended) or password login to an existing account.",
      "With access token: user ID is fetched automatically.",
      "Env vars supported: MATRIX_HOMESERVER, MATRIX_USER_ID, MATRIX_ACCESS_TOKEN, MATRIX_PASSWORD, MATRIX_DEVICE_ID, MATRIX_DEVICE_NAME.",
      "Per-account env vars: MATRIX_<ACCOUNT_ID>_HOMESERVER, MATRIX_<ACCOUNT_ID>_USER_ID, MATRIX_<ACCOUNT_ID>_ACCESS_TOKEN, MATRIX_<ACCOUNT_ID>_PASSWORD, MATRIX_<ACCOUNT_ID>_DEVICE_ID, MATRIX_<ACCOUNT_ID>_DEVICE_NAME.",
      `Docs: ${formatDocsLink("/channels/matrix", "channels/matrix")}`,
    ].join("\n"),
    "Matrix setup",
  );
}

function requiresMatrixPrivateNetworkOptIn(homeserver: string): boolean {
  try {
    const parsed = new URL(homeserver);
    return parsed.protocol === "http:" && !isPrivateOrLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

async function promptMatrixAllowFrom(params: {
  cfg: CoreConfig;
  prompter: WizardPrompter;
  accountId?: string;
  rooms?: { names: string; save: (users: string[]) => CoreConfig };
}): Promise<CoreConfig> {
  const { cfg, prompter, rooms } = params;
  const accountId = resolveMatrixOnboardingAccountId(cfg, params.accountId);
  const existingConfig = resolveMatrixAccountConfig({ cfg, accountId });
  const existingAllowFrom = (rooms ? undefined : existingConfig.dm?.allowFrom) ?? [];
  const account = await resolveMatrixAccountAsync({ cfg, accountId });
  const canResolve = account.configured;

  const isFullUserId = (value: string) => value.startsWith("@") && value.includes(":");

  while (true) {
    const entry = await prompter.text({
      message: rooms
        ? `Matrix users the bot answers in ${rooms.names} (full @user:server, comma-separated; blank for no one)`
        : "Matrix allowFrom (full @user:server; display name only if unique)",
      placeholder: "@user:server",
      initialValue: existingAllowFrom[0] ? String(existingAllowFrom[0]) : undefined,
      validate: (value) => (rooms || normalizeOptionalString(value) ? undefined : "Required"),
    });
    const parts = splitSetupEntries(entry);
    const resolvedIds: string[] = [];
    const pending: string[] = [];
    const unresolved: string[] = [];
    const unresolvedNotes: string[] = [];

    for (const part of parts) {
      if (isFullUserId(part)) {
        resolvedIds.push(part);
        continue;
      }
      if (!canResolve) {
        unresolved.push(part);
        continue;
      }
      pending.push(part);
    }

    if (pending.length > 0) {
      const { resolveMatrixTargets } = await import("./resolve-targets.js");
      const results = await resolveMatrixTargets({
        cfg,
        accountId,
        inputs: pending,
        kind: "user",
      });
      for (const result of results) {
        if (result?.resolved && result.id) {
          resolvedIds.push(result.id);
          continue;
        }
        if (result?.input) {
          unresolved.push(result.input);
          if (result.note) {
            unresolvedNotes.push(`${result.input}: ${result.note}`);
          }
        }
      }
    }

    if (unresolved.length > 0) {
      const details = unresolvedNotes.length > 0 ? unresolvedNotes : unresolved;
      await prompter.note(
        `Could not resolve:\n${details.join("\n")}\nUse full @user:server IDs.`,
        "Matrix allowlist",
      );
      continue;
    }

    const unique = mergeAllowFromEntries(existingAllowFrom, resolvedIds);
    if (rooms) {
      return unique.length > 0 ? rooms.save(unique) : cfg;
    }
    return updateMatrixAccountConfig(cfg, accountId, {
      dm: {
        ...existingConfig.dm,
        policy: "allowlist",
        allowFrom: unique,
      },
    });
  }
}

function setMatrixAutoJoin(
  cfg: CoreConfig,
  autoJoin: MatrixInviteAutoJoinPolicy,
  autoJoinAllowlist: string[],
  accountId?: string,
) {
  return updateMatrixAccountConfig(cfg, resolveMatrixOnboardingAccountId(cfg, accountId), {
    autoJoin,
    autoJoinAllowlist: autoJoin === "allowlist" ? autoJoinAllowlist : null,
  });
}

const dmPolicy = createMatrixSetupDmPolicy(promptMatrixAllowFrom);

type MatrixConfigureIntent = "update" | "add-account";

async function runMatrixConfigure(params: {
  cfg: CoreConfig;
  runtime: RuntimeEnv;
  prompter: WizardPrompter;
  forceAllowFrom: boolean;
  accountOverrides?: Partial<Record<string, string>>;
  shouldPromptAccountIds?: boolean;
  intent: MatrixConfigureIntent;
}): Promise<{ cfg: CoreConfig; accountId: string }> {
  let next = params.cfg;
  const promptText = async (options: Parameters<WizardPrompter["text"]>[0]) =>
    normalizeStringifiedOptionalString(await params.prompter.text(options)) ?? "";
  await ensureMatrixSdkInstalled();
  const defaultAccountId = resolveDefaultMatrixAccountId(next);
  let accountId = defaultAccountId || DEFAULT_ACCOUNT_ID;
  if (params.intent === "add-account") {
    const enteredName = await promptText({
      message: "Matrix account name",
      validate: (value) => (normalizeOptionalString(value) ? undefined : "Required"),
    });
    accountId = normalizeAccountId(enteredName);
    if (enteredName !== accountId) {
      await params.prompter.note(`Account id will be "${accountId}".`, "Matrix account");
    }
    if (accountId !== DEFAULT_ACCOUNT_ID) {
      next = moveSingleMatrixAccountConfigToNamedAccount(next);
    }
    next = updateMatrixAccountConfig(next, accountId, { name: enteredName, enabled: true });
  } else {
    const override = normalizeOptionalString(params.accountOverrides?.[channel]);
    if (override) {
      accountId = normalizeAccountId(override);
    } else if (params.shouldPromptAccountIds) {
      accountId = await promptAccountId({
        cfg: next,
        prompter: params.prompter,
        label: "Matrix",
        currentId: accountId,
        listAccountIds: (inputCfg) => listMatrixAccountIds(inputCfg as CoreConfig),
        defaultAccountId,
      });
    }
  }

  const selectedAccountId = accountId;
  async function configureMatrixAccessPrompts(cfg: CoreConfig): Promise<CoreConfig> {
    const { prompter, forceAllowFrom } = params;
    let accessCfg = cfg;

    if (forceAllowFrom) {
      accessCfg = await promptMatrixAllowFrom({
        cfg: accessCfg,
        prompter,
        accountId: selectedAccountId,
      });
    }

    const existingAccountConfig = resolveMatrixAccountConfig({
      cfg: accessCfg,
      accountId: selectedAccountId,
    });
    const existingGroups = existingAccountConfig.groups ?? existingAccountConfig.rooms;
    const accessConfig = await promptChannelAccessConfig({
      prompter,
      label: "Matrix rooms",
      currentPolicy: existingAccountConfig.groupPolicy ?? "allowlist",
      currentEntries: Object.keys(existingGroups ?? {}),
      placeholder: "!roomId:server, !roomId, #alias:server, Project Room",
      updatePrompt: Boolean(existingGroups),
    });
    const readOwnConfig = () =>
      findMatrixAccountConfig(accessCfg, selectedAccountId) ?? accessCfg.channels?.matrix;
    const roomNames = new Map<string, string>();
    let listedKeys = Object.keys(existingGroups ?? {});
    if (accessConfig) {
      if (accessConfig.policy !== "allowlist") {
        accessCfg = updateMatrixAccountConfig(accessCfg, selectedAccountId, {
          groupPolicy: accessConfig.policy,
        });
      } else {
        let roomKeys = accessConfig.entries;
        if (accessConfig.entries.length > 0) {
          try {
            const resolvedIds: string[] = [];
            const unresolved: string[] = [];
            for (const entry of accessConfig.entries) {
              const trimmed = normalizeOptionalString(entry) ?? "";
              if (!trimmed) {
                continue;
              }
              const cleaned = trimmed.replace(/^(room|channel):/i, "").trim();
              if (isMatrixRoomId(cleaned)) {
                resolvedIds.push(cleaned);
                continue;
              }
              const { listMatrixDirectoryGroupsLive } = await import("./directory-live.js");
              const matches = await listMatrixDirectoryGroupsLive({
                cfg: accessCfg,
                accountId: selectedAccountId,
                query: trimmed,
                limit: 10,
              });
              const exact = matches.find(
                (match) =>
                  normalizeLowercaseStringOrEmpty(match.name) ===
                  normalizeLowercaseStringOrEmpty(trimmed),
              );
              const best = exact ?? matches[0];
              if (best?.id) {
                resolvedIds.push(best.id);
                roomNames.set(best.id, `${trimmed} (${best.id})`);
              } else {
                unresolved.push(entry);
              }
            }
            roomKeys = [
              ...resolvedIds,
              ...unresolved
                .map((entry) => normalizeOptionalString(entry))
                .filter((entry): entry is string => Boolean(entry)),
            ];
            if (resolvedIds.length > 0 || unresolved.length > 0) {
              await prompter.note(
                [
                  resolvedIds.length > 0 ? `Resolved: ${resolvedIds.join(", ")}` : undefined,
                  unresolved.length > 0
                    ? `Unresolved (kept as typed): ${unresolved.join(", ")}`
                    : undefined,
                ]
                  .filter(Boolean)
                  .join("\n"),
                "Matrix rooms",
              );
            }
          } catch (err) {
            await prompter.note(
              `Room lookup failed; keeping entries as typed. ${String(err)}`,
              "Matrix rooms",
            );
          }
        }
        const ownGroups = existingAccountConfig.groups ? readOwnConfig()?.groups : existingGroups;
        const keepRoom = (key: string) => {
          const savedKey = findRoomIdKey(existingGroups, key);
          const own = savedKey ? ownGroups?.[savedKey] : undefined;
          return own ?? (savedKey === key ? {} : { enabled: true });
        };
        listedKeys = [...new Set(roomKeys)];
        accessCfg = updateMatrixAccountConfig(accessCfg, selectedAccountId, {
          groupPolicy: "allowlist",
          groups: Object.fromEntries(listedKeys.map((key) => [key, keepRoom(key)])),
          rooms: null,
        });
      }
    }

    const saved = resolveMatrixAccountConfig({ cfg: accessCfg, accountId: selectedAccountId });
    const groupPolicy =
      saved.groupPolicy ?? accessCfg.channels?.defaults?.groupPolicy ?? "allowlist";
    const usesAllowlist =
      groupPolicy === "allowlist" || (groupPolicy === "open" && saved.allowlistOnly);
    const isEmpty = (users?: Array<string | number>) => !normalizeMatrixAllowList(users).length;
    if (usesAllowlist && isEmpty(saved.groupAllowFrom)) {
      const field = saved.groups ? "groups" : "rooms";
      const rooms = saved[field] ?? {};
      const silentKeys = listedKeys.filter(
        (key) => rooms[key] && rooms[key].enabled !== false && isEmpty(rooms[key].users),
      );
      const unconfirmed = silentKeys.filter((key) => !findRoomIdKey(rooms, key)).join(", ");
      if (unconfirmed) {
        await prompter.note(
          `Setup could not confirm these rooms: ${unconfirmed}. The bot may ignore everyone there. To choose who it answers, run this setup again and update the rooms list, or enter the room ID (!room:server).`,
          "Matrix rooms",
        );
      }
      const askKeys = silentKeys.filter((key) => findRoomIdKey(rooms, key) === key);
      const names = askKeys.map((key) => roomNames.get(key) ?? key).join(", ");
      if (names) {
        const before = accessCfg;
        const message = `The bot answers no one in ${names} yet. Add people it answers there?`;
        if (await prompter.confirm({ message, initialValue: true })) {
          const own = readOwnConfig()?.[field];
          const save = (users: string[]) => {
            const asked = askKeys.map((key) => [key, { ...own?.[key], users }]);
            const patch = { [field]: { ...own, ...Object.fromEntries(asked) } };
            return updateMatrixAccountConfig(accessCfg, selectedAccountId, patch);
          };
          const account = { cfg: accessCfg, accountId: selectedAccountId };
          accessCfg = await promptMatrixAllowFrom({ ...account, prompter, rooms: { names, save } });
        }
        if (accessCfg === before) {
          const note = `The bot ignores everyone in ${names}. To add people, run this setup again.`;
          await prompter.note(note, "Matrix rooms");
        }
      }
    }

    async function configureMatrixInviteAutoJoin(inviteCfg: CoreConfig): Promise<CoreConfig> {
      const inviteAccountId = resolveMatrixOnboardingAccountId(inviteCfg, selectedAccountId);
      const existingConfig = resolveMatrixAccountConfig({
        cfg: inviteCfg,
        accountId: inviteAccountId,
      });
      const currentPolicy = existingConfig.autoJoin ?? "off";
      const currentAllowlist = (existingConfig.autoJoinAllowlist ?? []).map((entry) =>
        String(entry),
      );
      const hasExistingConfig =
        existingConfig.autoJoin !== undefined || currentAllowlist.length > 0;

      await prompter.note(
        [
          "WARNING: Matrix invite auto-join defaults to off.",
          "OpenClaw agents will not join invited rooms or fresh DM-style invites unless you set autoJoin.",
          'Choose "allowlist" to restrict joins or "always" to join every invite.',
        ].join("\n"),
        "Matrix invite auto-join",
      );

      const wants = await prompter.confirm({
        message: hasExistingConfig
          ? "Update Matrix invite auto-join?"
          : "Configure Matrix invite auto-join?",
        initialValue: hasExistingConfig ? currentPolicy !== "off" : true,
      });
      if (!wants) {
        return inviteCfg;
      }

      const selectedPolicy = await prompter.select({
        message: "Matrix invite auto-join",
        options: matrixInviteAutoJoinOptions,
        initialValue: currentPolicy,
      });
      if (!isMatrixInviteAutoJoinPolicy(selectedPolicy)) {
        throw new Error(`Unsupported Matrix invite auto-join policy: ${String(selectedPolicy)}`);
      }
      const policy = selectedPolicy;

      if (policy === "off") {
        await prompter.note(
          [
            "Matrix invite auto-join remains off.",
            "Agents will not join invited rooms or fresh DM-style invites until you change autoJoin.",
          ].join("\n"),
          "Matrix invite auto-join",
        );
      }

      if (policy !== "allowlist") {
        return setMatrixAutoJoin(inviteCfg, policy, [], inviteAccountId);
      }

      while (true) {
        const rawAllowlist = await prompter.text({
          message: "Matrix invite auto-join allowlist (comma-separated)",
          placeholder: "!roomId:server, !roomId, #alias:server, *",
          initialValue: currentAllowlist[0] ? currentAllowlist.join(", ") : undefined,
          validate: (value) => {
            const entries = splitSetupEntries(value);
            return entries.length > 0 ? undefined : "Required";
          },
        });
        const allowlist = normalizeUniqueStringEntries(splitSetupEntries(rawAllowlist));
        const invalidEntries = allowlist.filter((entry) => !isMatrixInviteAutoJoinTarget(entry));
        if (allowlist.length === 0 || invalidEntries.length > 0) {
          await prompter.note(
            [
              "Use only stable Matrix invite targets for auto-join: !roomId:server (or the suffixless !roomId form on room version 12+), #alias:server, or *.",
              invalidEntries.length > 0 ? `Invalid: ${invalidEntries.join(", ")}` : undefined,
            ]
              .filter(Boolean)
              .join("\n"),
            "Matrix invite auto-join",
          );
          continue;
        }
        return setMatrixAutoJoin(inviteCfg, "allowlist", allowlist, inviteAccountId);
      }
    }
    return await configureMatrixInviteAutoJoin(accessCfg);
  }

  const existing = resolveMatrixAccountConfig({ cfg: next, accountId });
  const account = await resolveMatrixAccountAsync({ cfg: next, accountId });
  if (!account.configured) {
    await noteMatrixAuthHelp(params.prompter);
  }

  const envReadiness = resolveMatrixEnvAuthReadiness(accountId, process.env);
  const envReady = envReadiness.ready;
  const envHomeserver = envReadiness.homeserver;
  const envUserId = envReadiness.userId;

  if (
    envReady &&
    !existing.homeserver &&
    !existing.userId &&
    !existing.accessToken &&
    !existing.password
  ) {
    const useEnv = await params.prompter.confirm({
      message: `Matrix env vars detected (${envReadiness.sourceHint}). Use env values?`,
      initialValue: true,
    });
    if (useEnv) {
      next = updateMatrixAccountConfig(next, accountId, { enabled: true });
      next = await configureMatrixAccessPrompts(next);
      return { cfg: next, accountId };
    }
  }

  const homeserver = await promptText({
    message: "Matrix homeserver URL",
    initialValue: existing.homeserver ?? envHomeserver,
    validate: (value) => {
      try {
        validateMatrixHomeserverUrl(value, {
          allowPrivateNetwork: true,
        });
        return undefined;
      } catch (error) {
        return error instanceof Error ? error.message : "Invalid Matrix homeserver URL";
      }
    },
  });
  const requiresAllowPrivateNetwork = requiresMatrixPrivateNetworkOptIn(homeserver);
  const shouldPromptAllowPrivateNetwork =
    requiresAllowPrivateNetwork || existing.network?.dangerouslyAllowPrivateNetwork === true;
  const allowPrivateNetwork = shouldPromptAllowPrivateNetwork
    ? await params.prompter.confirm({
        message: "Allow private/internal Matrix homeserver traffic for this account?",
        initialValue:
          existing.network?.dangerouslyAllowPrivateNetwork === true || requiresAllowPrivateNetwork,
      })
    : false;
  if (requiresAllowPrivateNetwork && !allowPrivateNetwork) {
    throw new Error("Matrix homeserver requires explicit private-network opt-in");
  }
  await resolveValidatedMatrixHomeserverUrl(homeserver, {
    dangerouslyAllowPrivateNetwork: allowPrivateNetwork,
  });

  let accessToken = existing.accessToken;
  let password = existing.password;
  let userId = existing.userId ?? "";

  if (hasConfiguredSecretInput(accessToken) || hasConfiguredSecretInput(password)) {
    const keep = await params.prompter.confirm({
      message: "Matrix credentials already configured. Keep them?",
      initialValue: true,
    });
    if (!keep) {
      accessToken = undefined;
      password = undefined;
      userId = "";
    }
  }

  if (!hasConfiguredSecretInput(accessToken) && !hasConfiguredSecretInput(password)) {
    const authMode = await params.prompter.select({
      message: "Matrix auth method",
      options: [
        { value: "token", label: "Access token (user ID fetched automatically)" },
        { value: "password", label: "Password (requires user ID)" },
      ],
    });

    if (authMode === "token") {
      accessToken = await promptText({
        message: "Matrix access token",
        sensitive: true,
        validate: (value) => (normalizeOptionalString(value) ? undefined : "Required"),
      });
      password = undefined;
      userId = "";
    } else {
      userId = await promptText({
        message: "Matrix user ID",
        initialValue: existing.userId ?? envUserId,
        validate: (value) => {
          const raw = normalizeOptionalString(value) ?? "";
          if (!raw) {
            return "Required";
          }
          if (!raw.startsWith("@")) {
            return "Matrix user IDs should start with @";
          }
          if (!raw.includes(":")) {
            return "Matrix user IDs should include a server (:server)";
          }
          return undefined;
        },
      });
      password = await promptText({
        message: "Matrix password",
        sensitive: true,
        validate: (value) => (normalizeOptionalString(value) ? undefined : "Required"),
      });
      accessToken = undefined;
    }
  }

  const deviceName = await promptText({
    message: "Matrix device name (optional)",
    initialValue: existing.deviceName ?? "OpenClaw Gateway",
  });

  const enableEncryption = await params.prompter.confirm({
    message: "Enable end-to-end encryption (E2EE)?",
    initialValue: existing.encryption ?? false,
  });

  next = updateMatrixAccountConfig(next, accountId, {
    enabled: true,
    homeserver,
    ...(shouldPromptAllowPrivateNetwork
      ? { allowPrivateNetwork: allowPrivateNetwork ? true : null }
      : {}),
    userId: userId || null,
    accessToken: accessToken ?? null,
    password: password ?? null,
    deviceName: deviceName || null,
    encryption: enableEncryption,
  });

  next = await configureMatrixAccessPrompts(next);

  return { cfg: next, accountId };
}

export const matrixOnboardingAdapter: ChannelSetupWizardAdapter = {
  channel,
  getStatus: async ({ cfg, accountOverrides }) => {
    const resolvedCfg = cfg as CoreConfig;
    const sdkReady = isMatrixSdkAvailable();
    if (!accountOverrides[channel] && requiresExplicitMatrixDefaultAccount(resolvedCfg)) {
      return {
        channel,
        configured: false,
        statusLines: ['Matrix: set "channels.matrix.defaultAccount" to select a named account'],
        selectionHint: !sdkReady ? "install Matrix deps" : "set defaultAccount",
      };
    }
    const account = await resolveMatrixAccountAsync({
      cfg: resolvedCfg,
      accountId: resolveMatrixOnboardingAccountId(resolvedCfg, accountOverrides[channel]),
    });
    const configured = account.configured;
    return {
      channel,
      configured,
      statusLines: [
        `Matrix: ${configured ? "configured" : "needs homeserver + access token or password"}`,
      ],
      selectionHint: !sdkReady ? "install Matrix deps" : configured ? "configured" : "needs auth",
    };
  },
  configure: async (params) =>
    await runMatrixConfigure({
      ...params,
      cfg: params.cfg as CoreConfig,
      intent: "update",
    }),
  configureInteractive: async (params) => {
    let intent: MatrixConfigureIntent = "update";
    if (params.configured) {
      const action = await params.prompter.select({
        message: "Matrix already configured. What do you want to do?",
        options: [
          { value: "update", label: "Modify settings" },
          { value: "add-account", label: "Add account" },
          { value: "skip", label: "Skip (leave as-is)" },
        ],
        initialValue: "update",
      });
      if (action === "skip") {
        return "skip";
      }
      intent = action === "add-account" ? "add-account" : "update";
    }
    return await runMatrixConfigure({
      ...params,
      cfg: params.cfg as CoreConfig,
      intent,
    });
  },
  afterConfigWritten: finishMatrixSetupAfterConfigWrite,
  dmPolicy,
  disable: (cfg) => setSetupChannelEnabled(cfg, channel, false),
};
