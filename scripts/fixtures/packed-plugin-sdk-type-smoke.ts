import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";
import {
  startWebSocketKeepalive,
  type WebSocketKeepaliveSocket,
} from "openclaw/plugin-sdk/websocket-runtime";
import "./packed-plugin-sdk-setup-consumer.js";

// A legacy adapter cannot handle payload pings or additional event kinds.
// Check the inputs directly: method bivariance can hide widened parameters.
declare const legacySocket: {
  readyState: number;
  bufferedAmount: number;
  ping(data?: undefined, mask?: undefined, callback?: (error?: Error) => void): void;
  on(event: "pong", listener: () => void): void;
  off(event: "pong" | "close", listener: () => void): void;
  once(event: "close", listener: () => void): void;
  terminate(): void;
};
startWebSocketKeepalive(legacySocket);
declare const inputs: { [K in "ping" | "on" | "off"]: Parameters<WebSocketKeepaliveSocket[K]> };
legacySocket.ping(...inputs.ping);
legacySocket.on(...inputs.on);
legacySocket.off(...inputs.off);

type PublicPluginSdkModules = [
  typeof import("openclaw/plugin-sdk/core"),
  typeof import("openclaw/plugin-sdk/channel-entry-contract"),
  typeof import("openclaw/plugin-sdk/config-contracts"),
  typeof import("openclaw/plugin-sdk/plugin-entry"),
  typeof import("openclaw/plugin-sdk/runtime-env"),
  typeof import("openclaw/plugin-sdk/tool-plugin"),
];

const resolvedModules = null as unknown as PublicPluginSdkModules;
void resolvedModules;
void defineToolPlugin;
