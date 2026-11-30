import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { PassThrough } from "node:stream";
import type {
  installLaunchAgent as installLaunchAgentImpl,
  stopLaunchAgent,
  uninstallLaunchAgent,
} from "./launchd.js";

export const defaultProgramArguments = ["node", "-e", "process.exit(0)"];

export async function captureTestLaunchAgentDefinition(
  plist: string,
  environment?: string,
  wrapper?: string,
) {
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const fileDigest = async (file: string) =>
    digest(
      Buffer.concat([Buffer.from(`${await fs.realpath(file)}\0`, "utf8"), await fs.readFile(file)]),
    );
  const plistDigest = await fileDigest(plist);
  const components = [
    plistDigest,
    environment === undefined ? "-" : await fileDigest(environment),
    wrapper === undefined ? "-" : await fileDigest(wrapper),
  ];
  return { plistDigest, replacementDigest: digest(Buffer.from(components.join(":"), "utf8")) };
}

export function createDefaultLaunchdEnv(): Record<string, string | undefined> {
  return {
    HOME: "/Users/test",
    OPENCLAW_PROFILE: "default",
  };
}

export function createLaunchdEnvWithGatewayPort(port: string): Record<string, string | undefined> {
  return { ...createDefaultLaunchdEnv(), OPENCLAW_GATEWAY_PORT: port };
}

export function createTestLaunchAgentPlist(params: {
  label: string;
  programArguments: string[];
  environment?: Record<string, string>;
}): string {
  const argsXml = params.programArguments.map((arg) => `      <string>${arg}</string>`).join("\n");
  const envXml = params.environment
    ? [
        "    <key>EnvironmentVariables</key>",
        "    <dict>",
        ...Object.entries(params.environment).flatMap(([key, value]) => [
          `      <key>${key}</key>`,
          `      <string>${value}</string>`,
        ]),
        "    </dict>",
      ].join("\n")
    : "";
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    "  <dict>",
    "    <key>Label</key>",
    `    <string>${params.label}</string>`,
    "    <key>ProgramArguments</key>",
    "    <array>",
    argsXml,
    "    </array>",
    envXml,
    "  </dict>",
    "</plist>",
    "",
  ].join("\n");
}

type LaunchAgentInstallFixture = Parameters<typeof installLaunchAgentImpl>[0];
type LaunchAgentInstallOverrides = Omit<
  LaunchAgentInstallFixture,
  "env" | "stdout" | "programArguments"
>;

function launchAgentFixture(
  env: LaunchAgentInstallFixture["env"],
  programArguments: string[],
  overrides: LaunchAgentInstallOverrides = {},
): LaunchAgentInstallFixture {
  return { env, stdout: new PassThrough(), programArguments, ...overrides };
}

export function defaultLaunchAgentFixture(
  env: LaunchAgentInstallFixture["env"],
  overrides: LaunchAgentInstallOverrides = {},
): LaunchAgentInstallFixture {
  return launchAgentFixture(env, defaultProgramArguments, overrides);
}

type LaunchAgentControlFixture = Parameters<typeof stopLaunchAgent>[0] &
  Parameters<typeof uninstallLaunchAgent>[0];

export function launchAgentControlFixture(
  env: LaunchAgentControlFixture["env"],
  overrides: Omit<LaunchAgentControlFixture, "env" | "stdout"> = {},
): LaunchAgentControlFixture {
  return { env, stdout: new PassThrough(), ...overrides };
}

export function capturePassThroughOutput(
  append: (text: string) => void,
  encoding?: BufferEncoding,
): PassThrough {
  const stdout = new PassThrough();
  stdout.on("data", (chunk: Buffer) => append(chunk.toString(encoding)));
  return stdout;
}
