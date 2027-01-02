import { compareValidSemver } from "../infra/semver.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginManifestNotices } from "../plugins/manifest-notices.js";
import type { PluginNotificationInput } from "../plugins/runtime/notification.types.js";
import { PLUGIN_SETUP_NOTICE_KEY, type PluginNotifications } from "./plugin-notifications.js";

const PLUGIN_UPDATE_NOTICE_KEY = "whats-new";
const log = createSubsystemLogger("gateway/plugin-notices");

export type PluginNoticeSource = {
  id: string;
  version: string;
  bundled: boolean;
  active: boolean;
  notices?: PluginManifestNotices;
};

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

export type GatewayPluginNotifications = PluginNotifications & {
  announceNotices: () => Promise<void>;
};

export function createPluginNotices(options: {
  readSources: () =>
    | { plugins: readonly PluginNoticeSource[]; installedIds: readonly string[] }
    | undefined;
  notifications: Pick<PluginNotifications, "announce" | "readAnnounced" | "recordInstalled">;
}) {
  const { notifications } = options;
  let closed = false;
  let tail: Promise<void> = Promise.resolve();

  async function announce(): Promise<void> {
    const sources = options.readSources();
    if (closed || !sources) {
      return;
    }
    const announced = await notifications.readAnnounced();
    if (!announced) {
      if (announced === null) {
        log.warn("the record of announced plugin versions is unreadable; starting a new one");
      }
      await notifications.recordInstalled(
        Object.fromEntries([
          ...sources.installedIds.map((id) => [id, ""]),
          ...sources.plugins
            .filter(({ active, bundled }) => active || !bundled)
            .map(({ id, version }) => [id, version]),
        ]),
      );
      return;
    }
    for (const source of sources.plugins) {
      const previous = Object.hasOwn(announced, source.id) ? announced[source.id] : undefined;
      if (closed || !source.active || previous === source.version) {
        continue;
      }
      try {
        await notifications.announce(
          { pluginId: source.id, version: source.version, previous },
          dueNotice(source, previous),
        );
      } catch (error) {
        log.warn(`could not add the ${source.id} notice: ${String(error)}`);
      }
    }
  }

  return {
    announce(): Promise<void> {
      tail = tail.then(announce).catch((error: unknown) => {
        log.warn(`plugin notices failed: ${String(error)}`);
      });
      return tail;
    },
    async dispose(): Promise<void> {
      closed = true;
      await tail;
    },
  };
}
