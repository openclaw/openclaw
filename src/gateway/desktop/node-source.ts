import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { NODE_DESKTOP_STREAM_COMMAND } from "../../shared/node-desktop-stream.js";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "../node-command-policy.js";
import type { NodeRegistry, NodeSession } from "../node-registry.js";
import { DesktopCredentialsRequiredError } from "./host-source-errors.js";
import type { NodeDesktopStreamBroker } from "./node-stream-broker.js";
import { mintDesktopObserverToken } from "./observe-bridge.js";
import type { DesktopObserveRequester } from "./observe-requester.js";
import type { RfbPreauthDescriptor } from "./rfb-preauth.js";
import type { DesktopSessionRegistry } from "./session-registry.js";

type ActiveNodeDesktopStream = ReturnType<DesktopSessionRegistry["createStream"]>;

type NodeDesktopSession = {
  connId: string;
  pairingGeneration: string;
  ownerEpoch: number;
  active: Set<ActiveNodeDesktopStream>;
  takeovers: Set<string>;
};

export function createNodeDesktopService(params: {
  getConfig: () => OpenClawConfig;
  nodeRegistry: NodeRegistry;
  desktopRegistry: DesktopSessionRegistry;
  streamBroker: NodeDesktopStreamBroker;
}) {
  const ownerEpochs = new Map<string, number>();
  const sessions = new Map<string, NodeDesktopSession>();

  const commandAllowed = (node: NodeSession) =>
    isNodeCommandAllowed({
      command: NODE_DESKTOP_STREAM_COMMAND,
      declaredCommands: node.commands,
      allowlist: resolveNodeCommandAllowlist(params.getConfig(), node),
    }).ok;

  const stopNode = (nodeId: string): Promise<void> => params.desktopRegistry.stop(`node:${nodeId}`);

  const ensureSession = async (request: {
    nodeId: string;
    connId: string;
    pairingGeneration: string;
  }): Promise<NodeDesktopSession> => {
    const sourceKey = `node:${request.nodeId}`;
    const current = sessions.get(request.nodeId);
    if (
      current?.connId === request.connId &&
      current.pairingGeneration === request.pairingGeneration
    ) {
      await params.desktopRegistry.activate({
        sourceKey,
        ownerEpoch: current.ownerEpoch,
      });
      return current;
    }

    const ownerEpoch = (ownerEpochs.get(request.nodeId) ?? 0) + 1;
    ownerEpochs.set(request.nodeId, ownerEpoch);
    const session: NodeDesktopSession = {
      connId: request.connId,
      pairingGeneration: request.pairingGeneration,
      ownerEpoch,
      active: new Set(),
      takeovers: new Set(),
    };
    sessions.set(request.nodeId, session);
    try {
      await params.desktopRegistry.activate({
        sourceKey,
        ownerEpoch,
        teardown: async () => {
          if (sessions.get(request.nodeId) === session) {
            sessions.delete(request.nodeId);
          }
          await Promise.all([...session.active].map((active) => active.stop()));
          session.active.clear();
        },
      });
      return session;
    } catch (error) {
      if (sessions.get(request.nodeId) === session) {
        sessions.delete(request.nodeId);
      }
      throw error;
    }
  };

  const assertAvailable = (nodeId: string) => {
    const node = params.nodeRegistry.get(nodeId);
    if (!node?.pairingGeneration || !commandAllowed(node)) {
      throw new Error(
        "Node desktop is unavailable; reconnect, enable Desktop Sharing, and approve its capability request",
      );
    }
    return node;
  };
  const currentSession = (nodeId: string) => {
    const node = params.nodeRegistry.get(nodeId);
    const session = sessions.get(nodeId);
    return node &&
      session?.connId === node.connId &&
      session.pairingGeneration === node.pairingGeneration
      ? session
      : undefined;
  };
  const assertComputerInputAllowed = (nodeId: string) => {
    const session = currentSession(nodeId);
    if (session && params.desktopRegistry.hasController(`node:${nodeId}`, session.ownerEpoch)) {
      throw new Error(
        "Computer input paused while the operator has control; use take_control to resume",
      );
    }
  };
  return {
    assertAvailable,
    assertComputerInputAllowed,
    takeControl(this: void, nodeId: string, idempotencyKey: string) {
      assertAvailable(nodeId);
      const session = currentSession(nodeId);
      if (!session) {
        return;
      }
      if (!session.takeovers.has(idempotencyKey)) {
        params.desktopRegistry.takeControl(`node:${nodeId}`, session.ownerEpoch);
        session.takeovers.add(idempotencyKey);
      }
      assertComputerInputAllowed(nodeId);
    },
    stopNode,
    async reconcileRuntimePolicy(): Promise<void> {
      await Promise.all(
        [...sessions].map(async ([nodeId, session]) => {
          const node = params.nodeRegistry.get(nodeId);
          if (
            !node ||
            node.connId !== session.connId ||
            node.pairingGeneration !== session.pairingGeneration ||
            !commandAllowed(node)
          ) {
            await stopNode(nodeId);
          }
        }),
      );
    },
    async observe(request: {
      nodeId: string;
      control: boolean;
      requester?: DesktopObserveRequester;
      credentials?: { username?: string; password?: string };
    }) {
      const node = params.nodeRegistry.get(request.nodeId);
      if (!node?.pairingGeneration) {
        throw new Error("node desktop is unavailable; reconnect and approve the node capability");
      }
      const pairingGeneration = node.pairingGeneration;
      const isRequesterCurrent = () =>
        !request.requester?.signal?.aborted && request.requester?.isCurrent() !== false;
      const isAuthorized = () =>
        params.nodeRegistry.get(request.nodeId) === node &&
        node.pairingGeneration === pairingGeneration &&
        commandAllowed(node);
      const assertAuthorized = () => {
        if (!isRequesterCurrent()) {
          throw new Error("Desktop observer connection is no longer current");
        }
        if (!isAuthorized()) {
          throw new Error(
            "node desktop is unavailable; enable Desktop Sharing on the node, approve its capability request, and check gateway.nodes.commands.deny",
          );
        }
      };
      assertAuthorized();

      const sourceKey = `node:${request.nodeId}`;
      const session = await ensureSession({
        nodeId: request.nodeId,
        connId: node.connId,
        pairingGeneration,
      });
      assertAuthorized();
      let releaseRevocation: (() => void) | undefined;
      const active: ActiveNodeDesktopStream = params.desktopRegistry.createStream({
        sourceKey,
        ownerEpoch: session.ownerEpoch,
        onStopped: () => {
          releaseRevocation?.();
          session.active.delete(active);
        },
      });
      if (!active.reserve()) {
        throw new Error("node desktop observer limit reached");
      }
      session.active.add(active);
      try {
        releaseRevocation = request.requester?.retainRevocation?.();
        const requesterSignal = AbortSignal.any([
          ...(request.requester?.signal ? [request.requester.signal] : []),
          ...(request.requester?.revocationSignal ? [request.requester.revocationSignal] : []),
        ]);
        const signal = AbortSignal.any([active.signal, requesterSignal]);
        signal.throwIfAborted();
        const ticket = params.streamBroker.mint({
          nodeId: request.nodeId,
          connId: node.connId,
          pairingGeneration,
        });
        const attached = await active.connect(ticket, () =>
          params.nodeRegistry.invoke({
            nodeId: request.nodeId,
            expectedConnId: node.connId,
            expectedPairingGeneration: pairingGeneration,
            command: NODE_DESKTOP_STREAM_COMMAND,
            params: { ticket: ticket.ticket, attachPath: ticket.attachPath },
            timeoutMs: 0,
            onProgress: () => {},
            signal,
            isDispatchAuthorized: () =>
              !active.stopped &&
              sessions.get(request.nodeId) === session &&
              isRequesterCurrent() &&
              isAuthorized(),
          }),
        );
        if (active.stopped || sessions.get(request.nodeId) !== session) {
          attached.stream.destroy();
          throw new Error("node desktop session was superseded before attachment");
        }
        assertAuthorized();

        let preauth: RfbPreauthDescriptor;
        if (attached.auth === "paired-native") {
          preauth = { auth: "paired-native" };
        } else if (attached.auth === "vnc-password") {
          const password = attached.vncPassword ?? request.credentials?.password;
          if (!password) {
            throw new DesktopCredentialsRequiredError(
              "vnc-password",
              "VNC password is required to observe this node",
            );
          }
          preauth = { auth: attached.auth, credentials: { password } };
        } else {
          const username = request.credentials?.username?.trim() ?? "";
          const password = request.credentials?.password ?? "";
          if (!username || !password) {
            throw new DesktopCredentialsRequiredError(
              "ard-account",
              "macOS account credentials are required to observe this node",
            );
          }
          preauth = { auth: attached.auth, credentials: { username, password } };
        }

        if (preauth.auth !== "paired-native") {
          registerSecretValueForRedaction(preauth.credentials.password);
        }
        const attachment = active.publish();
        if (!attachment) {
          throw new Error("node desktop session was superseded before publication");
        }
        const minted = mintDesktopObserverToken({
          sourceKey,
          ownerEpoch: session.ownerEpoch,
          control: request.control,
          requester:
            preauth.auth === "paired-native"
              ? { ...request.requester, signal: requesterSignal, isCurrent: () => !signal.aborted }
              : request.requester,
          attachment,
          preauth,
          onAbandon: active.stop,
        });
        active.expireAt(minted.expiresAtMs);
        return {
          transport: "rfb" as const,
          wsPath: `/desktop/observe?token=${minted.token}`,
          expiresAtMs: minted.expiresAtMs,
          control: request.control,
          auth: attached.auth === "paired-native" ? ("none" as const) : attached.auth,
          preauthenticated: true as const,
        };
      } catch (error) {
        await active.stop();
        throw error;
      }
    },
  };
}

export type NodeDesktopService = ReturnType<typeof createNodeDesktopService>;
