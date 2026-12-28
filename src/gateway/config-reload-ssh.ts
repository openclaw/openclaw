import { isDeepStrictEqual } from "node:util";
import { coerceConfig } from "../config/io.read-helpers.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { getVerifiedSshWrite, rememberVerifiedSshWrite } from "../secrets/runtime-state.js";
import { candidateApplications } from "./config-reload-candidates.js";
import type {
  GatewayConfigReloadCandidate,
  VerifiedSshDestinations,
} from "./config-reload.types.js";

type SshMachines = NonNullable<NonNullable<OpenClawConfig["gateway"]>["nodes"]>["ssh"];
type VerifiedSshWrite = {
  revision: number;
  write: VerifiedSshDestinations;
  source: OpenClawConfig;
  snapshot: ConfigFileSnapshot;
};

function withSshMachines(config: OpenClawConfig, ssh: SshMachines): OpenClawConfig {
  return {
    ...config,
    gateway: { ...config.gateway, nodes: { ...config.gateway?.nodes, ssh } },
  };
}

export function withAuthoredSshMachines(
  config: OpenClawConfig,
  authored: SshMachines,
): OpenClawConfig {
  const machines = config.gateway?.nodes?.ssh;
  if (!machines || !authored) {
    return config;
  }
  return withSshMachines(
    config,
    Object.fromEntries(
      Object.entries(machines).map(([name, settings]) => [
        name,
        {
          ...settings,
          ...authored[name],
          host: settings.host,
          port: settings.port,
          user: settings.user,
        },
      ]),
    ),
  );
}

function retainVerifiedMachines(
  { write, source }: VerifiedSshWrite,
  next: SshMachines,
): VerifiedSshDestinations | undefined {
  const machines = source.gateway?.nodes?.ssh;
  const retained = new Map(
    [...write].filter(([name]) => next?.[name] && isDeepStrictEqual(machines?.[name], next[name])),
  );
  if (retained.size === write.size) {
    return write;
  }
  if (!retained.size) {
    return undefined;
  }
  const verified = getVerifiedSshWrite(write);
  if (verified) {
    rememberVerifiedSshWrite(retained, verified.snapshot, verified.expectedRevision);
  }
  return retained;
}

export function createVerifiedSshLedger() {
  let unaccepted: VerifiedSshWrite[] = [];
  return {
    record(entry: VerifiedSshWrite) {
      unaccepted = [entry, ...unaccepted];
    },
    projectOnto(accepted: OpenClawConfig): OpenClawConfig {
      return unaccepted.reduceRight((config, { write, source, snapshot }) => {
        const authored = snapshot.authoredConfig ?? coerceConfig(snapshot.parsed);
        const machines = withAuthoredSshMachines(source, authored.gateway?.nodes?.ssh).gateway
          ?.nodes?.ssh;
        const verified = Object.entries(machines ?? {}).filter(([name]) => write.has(name));
        return withSshMachines(config, {
          ...config.gateway?.nodes?.ssh,
          ...Object.fromEntries(verified),
        });
      }, accepted);
    },
    open(source: OpenClawConfig, candidate: GatewayConfigReloadCandidate | null, revision: number) {
      const known = unaccepted.filter((entry) => entry.revision <= revision);
      const direct =
        candidate?.origin === "write"
          ? candidate.runtimeRefresh?.verifiedSshDestinations
          : undefined;
      const claims = new Set(
        candidateApplications(candidate).map((claim) => claim.verifiedSshDestinations),
      );
      const carried = known.flatMap((entry) => {
        if (entry.write === direct) {
          return [];
        }
        const retained = claims.has(entry.write)
          ? entry.write
          : retainVerifiedMachines(entry, source.gateway?.nodes?.ssh);
        return retained ? [retained] : [];
      });
      return {
        carried,
        verified: new Map(
          [...(direct ? [direct] : []), ...carried]
            .toReversed()
            .flatMap((write) => Array.from(write)),
        ),
        accept() {
          unaccepted = unaccepted.filter((entry) => !known.includes(entry));
        },
      };
    },
  };
}
