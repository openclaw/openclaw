import path from "node:path";
import { sha256File } from "@openclaw/fs-safe/durability";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { root as fsRoot } from "../infra/fs-safe.js";
import { buildInboundMediaUriFromPath } from "./inbound-media-path.js";
import { parseInboundMediaUri } from "./inbound-media-uri.js";
import { createStagedInputPathMatcher, STAGED_INPUT_MAX_BYTES } from "./staged-inputs.js";
import { getMediaDir } from "./store-path.js";

async function identifyInboundFile(
  location: string,
  url: unknown,
  workspaceDir: unknown,
  cwd?: string,
) {
  const direct = buildInboundMediaUriFromPath(location);
  const uri = direct ?? (typeof url === "string" ? url : undefined);
  if (!uri || (direct && url !== undefined && url !== location && url !== direct)) {
    return undefined;
  }
  const reference = parseInboundMediaUri(uri);
  if (!reference || uri !== `media://inbound/${reference.id}`) {
    return undefined;
  }
  const mediaDir = getMediaDir();
  if (direct && location !== path.join(mediaDir, "inbound", reference.id)) {
    return undefined;
  }
  const store = await fsRoot(mediaDir);
  await using saved = await store.open(`inbound/${reference.id}`, { symlinks: "reject" });
  const { digest, bytes } = await sha256File(saved.handle, { maxBytes: STAGED_INPUT_MAX_BYTES });
  if (!direct) {
    if (
      !cwd ||
      !path.isAbsolute(cwd) ||
      typeof workspaceDir !== "string" ||
      !path.isAbsolute(workspaceDir)
    ) {
      return undefined;
    }
    const relative = path.relative(workspaceDir, location).split(path.sep).join("/");
    if (path.join(workspaceDir, relative) !== location) {
      return undefined;
    }
    // allocateHostInputRoot stages each delivery in a fresh child of the media store.
    const hostRootName = workspaceDir === cwd ? undefined : path.basename(workspaceDir);
    if (
      hostRootName !== undefined &&
      (path.dirname(workspaceDir) !== mediaDir ||
        !/^turn-input-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(
          hostRootName,
        ))
    ) {
      return undefined;
    }
    const root = await fsRoot(workspaceDir);
    if (hostRootName !== undefined && root.rootReal !== path.join(store.rootReal, hostRootName)) {
      return undefined;
    }
    if (!(await createStagedInputPathMatcher(root)(relative))) {
      return undefined;
    }
    await using staged = await root.open(relative, { symlinks: "reject" });
    if (
      staged.stat.size !== bytes ||
      (await sha256File(staged.handle, { maxBytes: bytes })).digest !== digest
    ) {
      return undefined;
    }
  }
  return { digest, hostInputRoot: !direct && workspaceDir !== cwd };
}

export async function identifyInboundMedia(media: readonly unknown[], cwd?: string) {
  const identities: unknown[] = [];
  const legacyIdentities: unknown[] = [];
  let hasHostIdentity = false;
  let hasExistingIdentity = false;
  const locations: (
    | { path: string; url?: string; workspaceDir?: string; source?: "quote" }
    | undefined
  )[] = [];
  for (const entry of media) {
    const fact = asOptionalRecord(entry);
    if (
      fact &&
      typeof fact.path === "string" &&
      (fact.url === undefined || typeof fact.url === "string") &&
      (fact.workspaceDir === undefined || typeof fact.workspaceDir === "string")
    ) {
      const { path: location, url, ...metadata } = fact;
      const workspaceDir = fact.workspaceDir;
      const identity = await identifyInboundFile(location, url, workspaceDir, cwd).catch(
        () => undefined,
      );
      if (identity) {
        // Keep the identity of existing workspace receipts; only host roots vary per delivery.
        if (identity.hostInputRoot) {
          delete metadata.workspaceDir;
        }
        const verified = { metadata, sha256: identity.digest };
        identities.push(verified);
        legacyIdentities.push(identity.hostInputRoot ? { exact: entry } : verified);
        hasHostIdentity ||= identity.hostInputRoot;
        hasExistingIdentity ||= !identity.hostInputRoot;
        locations.push({
          path: location,
          ...(fact.source === "quote" ? { source: "quote" as const } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(workspaceDir !== undefined ? { workspaceDir } : {}),
        });
        continue;
      }
    }
    const exact = { exact: entry };
    identities.push(exact);
    legacyIdentities.push(exact);
    locations.push(undefined);
  }
  return locations.some(Boolean)
    ? {
        identities,
        locations,
        ...(hasHostIdentity && hasExistingIdentity ? { legacyIdentities } : {}),
      }
    : undefined;
}
