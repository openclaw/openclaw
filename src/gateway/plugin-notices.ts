import { compareValidSemver } from "../infra/semver.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginManifestNotices } from "../plugins/manifest-notices.js";
import type { PluginNotificationInput } from "../plugins/runtime/notification.types.js";
import {
  readConfigMachineStateAsync,
  writeConfigMachineStateAsync,
} from "../state/config-machine-state-async.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db-contract.js";

export const PLUGIN_SETUP_NOTICE_KEY = "setup";
const PLUGIN_UPDATE_NOTICE_KEY = "whats-new";
const STATE_KEY = "plugins.announcedVersions";
const log = createSubsystemLogger("gateway/plugin-notices");

type AnnouncedVersions = Record<string, string>;

export type PluginNoticeSource = {
  id: string;
  version: string;
  bundled: boolean;
  active: boolean;
  notices?: PluginManifestNotices;
};

const readAnnounced = (options?: OpenClawStateDatabaseOptions) =>
  readConfigMachineStateAsync<AnnouncedVersions>(STATE_KEY, options);

export async function forgetPluginNotices(
  pluginIds: readonly string[],
  options: OpenClawStateDatabaseOptions,
): Promise<void> {
  const announced = await readAnnounced(options);
  if (!announced || !pluginIds.some((id) => Object.hasOwn(announced, id))) {
    return;
  }
  const removed = new Set(pluginIds);
  await writeConfigMachineStateAsync(
    STATE_KEY,
    Object.fromEntries(Object.entries(announced).filter(([id]) => !removed.has(id))),
    options,
  );
}

function newestNote(source: PluginNoticeSource, previous: string) {
  return (source.notices?.whatsNew ?? [])
    .filter(
      ({ version }) =>
        (compareValidSemver(version, previous) ?? 0) > 0 &&
        (compareValidSemver(version, source.version) ?? 1) <= 0,
    )
    .toSorted((left, right) => compareValidSemver(right.version, left.version) ?? 0)[0];
}

function dueNotice(
  source: PluginNoticeSource,
  previous: string | undefined,
): PluginNotificationInput | undefined {
  if (previous === undefined) {
    return (
      source.notices?.setup && {
        ...source.notices.setup,
        key: PLUGIN_SETUP_NOTICE_KEY,
        kind: "action",
        audience: { admins: true },
      }
    );
  }
  const update = source.bundled ? undefined : newestNote(source, previous);
  return (
    update && {
      key: PLUGIN_UPDATE_NOTICE_KEY,
      kind: "info",
      audience: { admins: true },
      title: update.title,
      body: update.body,
      page: update.page,
      alert: true,
    }
  );
}

export function createPluginNotices(options: {
  readSources: () => readonly PluginNoticeSource[] | undefined;
  publish: (pluginId: string, notice: PluginNotificationInput) => Promise<unknown>;
}) {
  const clearedSetup = new Set<string>();
  let closed = false;
  let tail: Promise<void> = Promise.resolve();

  async function announce(): Promise<void> {
    const sources = options.readSources();
    if (closed || !sources) {
      return;
    }
    const stored = await readAnnounced();
    const announced: AnnouncedVersions = { ...stored };
    for (const source of sources) {
      if (!stored) {
        if (source.active || !source.bundled) {
          announced[source.id] = source.version;
        }
        continue;
      }
      const previous = Object.hasOwn(stored, source.id) ? stored[source.id] : undefined;
      if (closed || !source.active || previous === source.version) {
        continue;
      }
      const notice = dueNotice(source, previous);
      try {
        if (notice && !(previous === undefined && clearedSetup.has(source.id))) {
          await options.publish(source.id, notice);
        }
        announced[source.id] = source.version;
      } catch (error) {
        log.warn(`could not add the ${source.id} notice: ${String(error)}`);
      }
    }
    clearedSetup.clear();
    if (!closed && JSON.stringify(announced) !== JSON.stringify(stored)) {
      await writeConfigMachineStateAsync(STATE_KEY, announced);
    }
  }

  return {
    announce(): Promise<void> {
      tail = tail.then(announce).catch((error: unknown) => {
        log.warn(`plugin notices failed: ${String(error)}`);
      });
      return tail;
    },
    setupCleared(pluginId: string): void {
      clearedSetup.add(pluginId);
    },
    async dispose(): Promise<void> {
      closed = true;
      await tail;
    },
  };
}
