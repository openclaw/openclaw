export type Provider = "openai" | "anthropic" | "minimax";
export type Mode = "fresh" | "upgrade" | "both";
export type Platform = "macos" | "windows" | "linux";

export interface CommandResult {
  stdout: string;
  stderr: string;
  status: number;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  // Optional same-host POSIX cap, paired with timeoutMs, including supervisor startup.
  monotonicDeadlineNs?: bigint;
  check?: boolean;
}

export interface ProviderAuth {
  authChoice: string;
  authKeyFlag: string;
  apiKeyEnv: string;
  apiKeyValue: string;
  modelId: string;
  tokenProvider?: Provider;
}

export interface SnapshotInfo {
  id: string;
  state: string;
  name: string;
}

export interface PackageArtifact {
  path: string;
  version?: string;
  buildCommit?: string;
  buildCommitShort?: string;
  registryPackages?: NpmRegistryPackage[];
}

export interface HostServer {
  hostIp: string;
  port: number;
  registry?: Pick<NpmRegistryServer, "url" | "hostUrl">;
  urlFor(filePath: string): string;
  stop(): Promise<void>;
}

export interface NpmRegistryPackage {
  name: string;
  version: string;
  tarballPath: string;
}

export interface NpmRegistryServer {
  hostUrl: string;
  url: string;
  stop(): Promise<void>;
}
