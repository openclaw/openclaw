import { agentTabIconShape } from "../../../packages/gateway-protocol/src/schema/tab-icon.ts";
import { resolveAgentAvatarUrl } from "../lib/avatar.ts";
import { registerAvatarGatewayReset } from "../lib/identity-avatar-context.ts";
import { resolveAvatarImageUrl, retainAvatarImageUrl } from "../lib/identity-avatar-loader.ts";
import { pendingReconnectReply } from "./connection-bootstrap.ts";
import type { ApplicationContext } from "./context.ts";
import { applyControlUiFaviconImage } from "./control-ui-environment-presentation.runtime.ts";
import { gatewayPresentationScope } from "./gateway-presentation-scope.ts";

type ChangeSource = { subscribe: (listener: () => void) => () => void };

async function decodeFaviconImage(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = url;
  await image.decode();
  if (!image.naturalWidth || !image.naturalHeight) {
    throw new Error("Favicon artwork has no dimensions");
  }
  return image;
}

export function connectControlUiFaviconArtwork(context: {
  gateway: ApplicationContext["gateway"];
  theme: ChangeSource & {
    settings: Pick<ApplicationContext["theme"]["settings"], "tabIcon">;
    branding: Pick<ApplicationContext["theme"]["branding"], "lobsterdex" | "brandIcon" | "artwork">;
  };
  agents: ChangeSource & {
    state: Pick<ApplicationContext["agents"]["state"], "agentsList">;
  };
  agentIdentity: Pick<ApplicationContext["agentIdentity"], "get" | "ensure" | "subscribe">;
  agentSelection: ChangeSource & Pick<ApplicationContext["agentSelection"], "state">;
}): () => void {
  let disposed = false;
  let waitingForReply: Promise<boolean> | undefined;
  let request = 0;
  let sourceKey = "";
  let avatarShape: ReturnType<typeof agentTabIconShape> = null;
  let avatarArtwork: HTMLImageElement | null = null;
  let avatarRevision = 0;
  let lobsterRevision = 0;
  let stopLobsterdex: (() => void) | undefined;
  let releaseImage = () => {};

  function retireImage() {
    request += 1;
    avatarArtwork = null;
    releaseImage();
    releaseImage = () => {};
  }

  function synchronize() {
    if (disposed) {
      return;
    }
    const scope = gatewayPresentationScope(context.gateway);
    const branding = context.theme.branding;
    const themeSource = branding.artwork?.icons?.[branding.brandIcon]?.url;
    const preference = context.theme.settings.tabIcon ?? "default";
    const mode = !branding.lobsterdex && preference.startsWith("lobster:") ? "default" : preference;
    const shape = agentTabIconShape(mode);
    const lobsterId = mode.startsWith("lobster:") ? mode.slice("lobster:".length) : null;
    if (!lobsterId) {
      stopLobsterdex?.();
      stopLobsterdex = undefined;
    }
    const agentId = context.agentSelection.state.selectedId;
    const agent = context.agents.state.agentsList?.agents.find((entry) => entry.id === agentId);
    if (shape !== null && agentId && context.gateway.snapshot.phase === "connected") {
      const client = context.gateway.snapshot.client;
      const reply = client && pendingReconnectReply(client);
      if (!reply) {
        void context.agentIdentity.ensure([agentId]);
      } else if (reply !== waitingForReply) {
        waitingForReply = reply;
        void reply.then((resume) => {
          if (
            resume &&
            client === context.gateway.snapshot.client &&
            scope === gatewayPresentationScope(context.gateway)
          ) {
            synchronize();
          }
        });
      }
    }
    const source =
      shape !== null && agent
        ? resolveAgentAvatarUrl(agent, context.agentIdentity.get(agentId))
        : null;
    const nextKey = JSON.stringify([
      scope.key,
      shape !== null ? "agent" : mode,
      shape !== null ? agentId : null,
      source,
      themeSource,
      shape !== null ? avatarRevision : lobsterId ? lobsterRevision : null,
    ]);
    if (sourceKey === nextKey) {
      if (shape !== avatarShape) {
        avatarShape = shape;
        if (avatarArtwork && shape) {
          applyControlUiFaviconImage(avatarArtwork, shape);
        }
      }
      return;
    }
    avatarShape = shape;
    sourceKey = nextKey;
    retireImage();
    applyControlUiFaviconImage(null);
    const generation = request;
    const current = () =>
      !disposed && generation === request && scope === gatewayPresentationScope(context.gateway);
    const applyThemeArtwork = async () => {
      if (!themeSource || !current()) {
        return;
      }
      try {
        const { fetchPluginThemeArtworkBlobUrl } = await import("../pages/plugins/icon-loader.ts");
        if (!current()) {
          return;
        }
        const url = await fetchPluginThemeArtworkBlobUrl({ url: themeSource });
        if (!current()) {
          return;
        }
        if (!url) {
          sourceKey = "";
          return;
        }
        const image = await decodeFaviconImage(url);
        if (current()) {
          applyControlUiFaviconImage(image);
        }
      } catch {
        if (current()) {
          sourceKey = "";
          applyControlUiFaviconImage(null);
        }
      }
    };
    if (lobsterId) {
      void Promise.all([
        import("../components/lobster-favicon.ts"),
        import("../components/lobster-dex.ts"),
      ])
        .then(([{ loadUnlockedLobsterFavicon }, { subscribeLobsterdex }]) => {
          if (!current()) {
            return null;
          }
          stopLobsterdex ??= subscribeLobsterdex(() => {
            lobsterRevision += 1;
            synchronize();
          });
          return loadUnlockedLobsterFavicon(lobsterId);
        })
        .then((image) => {
          if (current()) {
            if (image) {
              applyControlUiFaviconImage(image);
            } else {
              void applyThemeArtwork();
            }
          }
        })
        .catch(() => {
          if (current()) {
            sourceKey = "";
            void applyThemeArtwork();
          }
        });
      return;
    }
    if (!source || shape === null) {
      void applyThemeArtwork();
      return;
    }
    const resolved = source.startsWith("/") ? resolveAvatarImageUrl(source) : source;
    releaseImage = retainAvatarImageUrl(resolved);
    void Promise.resolve(resolved)
      .then(async (url) => {
        if (!current()) {
          return;
        }
        if (!url) {
          throw new Error("Agent avatar unavailable");
        }
        const image = await decodeFaviconImage(url);
        if (current() && avatarShape) {
          avatarArtwork = image;
          applyControlUiFaviconImage(image, avatarShape);
        }
      })
      .catch(() => {
        if (current()) {
          sourceKey = "";
          releaseImage();
          releaseImage = () => {};
          void applyThemeArtwork();
        }
      });
  }

  const stops = [
    context.gateway.subscribe(synchronize),
    context.theme.subscribe(() => {
      lobsterRevision += 1;
      synchronize();
    }),
    context.agents.subscribe(synchronize),
    context.agentIdentity.subscribe(synchronize),
    context.agentSelection.subscribe(synchronize),
    registerAvatarGatewayReset(() => {
      avatarRevision += 1;
      sourceKey = "";
      retireImage();
      applyControlUiFaviconImage(null);
      queueMicrotask(synchronize);
    }),
  ];
  synchronize();
  return () => {
    disposed = true;
    stopLobsterdex?.();
    stops.forEach((stop) => stop());
    retireImage();
    applyControlUiFaviconImage(null);
  };
}
