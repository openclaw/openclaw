import { createMemo, createSignal, lazyModule, onCleanup } from "solid-js";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { canPresentGatewayMethod } from "../../lib/gateway-methods.ts";

const loadToolArtwork = lazyModule(() => import("./chat-tool-icon-artwork.ts"));

type PluginToolIcon = { url: string; branding?: boolean; onError: () => void };
export type PluginToolIcons = Pick<ReadonlyMap<string, PluginToolIcon>, "get">;

type ToolIconSource = {
  context: Pick<ApplicationContext, "resourceBasePath"> & {
    gateway: Pick<ApplicationContext["gateway"], "snapshot" | "connection" | "connectionRevision">;
  };
  session: { sessionKey: string; agentId?: string } | undefined;
};

export function createChatToolIcons(
  readSource: () => ToolIconSource,
  isPresented: () => boolean = () => true,
): PluginToolIcons {
  const readBinding = ({ context, session }: ToolIconSource) => {
    const { snapshot } = context.gateway;
    return snapshot.client &&
      session &&
      !snapshot.accessLost &&
      !snapshot.client.offlineRecoveryRetired &&
      (snapshot.phase === "connected" || snapshot.phase === "reconnecting") &&
      canPresentGatewayMethod(snapshot, "plugins.list", "operator.read") &&
      canPresentGatewayMethod(snapshot, "tools.effective", "operator.read")
      ? {
          client: snapshot.client,
          session,
          scope: gatewayPresentationScope(context.gateway),
          bootId: snapshot.hello?.server?.bootId,
          generation: snapshot.pluginCapabilities?.generation,
        }
      : null;
  };
  type Binding = ReturnType<typeof readBinding>;
  const sameBinding = (a: Binding, b: Binding) =>
    a?.client === b?.client &&
    a?.scope === b?.scope &&
    a?.bootId === b?.bootId &&
    (b?.generation === undefined || a?.generation === b.generation) &&
    a?.session.sessionKey === b?.session.sessionKey &&
    a?.session.agentId === b?.session.agentId;
  const binding = createMemo(() => readBinding(readSource()), { equals: sameBinding });
  const icons = createMemo(() => {
    const owner = binding();
    if (!owner) {
      return undefined;
    }
    let retired = false;
    const [revision, notify] = createSignal(0);
    let artwork:
      | ReturnType<typeof import("./chat-tool-icon-artwork.ts").createToolArtwork>
      | undefined;
    const socket = () => {
      const source = readSource();
      const { snapshot } = source.context.gateway;
      return !retired && snapshot.phase === "connected" && sameBinding(owner, readBinding(source))
        ? snapshot.hello
        : null;
    };
    onCleanup(() => {
      retired = true;
      artwork?.dispose();
    });
    const start = (module: Awaited<ReturnType<typeof loadToolArtwork>>) =>
      (artwork ??= module.createToolArtwork(
        owner,
        () => readSource().context,
        socket,
        isPresented,
        () => notify((n) => n + 1),
      ));
    return (name: string) => {
      revision();
      const hello = isPresented() && socket();
      if (!hello) {
        return undefined;
      }
      if (artwork) {
        return artwork.get(name, hello);
      }
      void loadToolArtwork()
        .then((loaded) => {
          if (isPresented() && socket() === hello) {
            start(loaded).get(name, hello);
          }
        })
        .catch(() => {});
      return undefined;
    };
  });
  return { get: (name) => icons()?.(name) };
}
