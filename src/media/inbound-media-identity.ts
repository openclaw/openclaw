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
    if (!cwd || cwd !== workspaceDir || !path.isAbsolute(cwd)) {
      return undefined;
    }
    const relative = path.relative(cwd, location).split(path.sep).join("/");
    if (path.join(cwd, relative) !== location) {
      return undefined;
    }
    const root = await fsRoot(cwd);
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
  return digest;
}

export async function identifyInboundMedia(media: readonly unknown[], cwd?: string) {
  const identities: unknown[] = [];
  const locations: ({ path: string; url?: string } | undefined)[] = [];
  for (const entry of media) {
    const fact = asOptionalRecord(entry);
    if (
      fact &&
      typeof fact.path === "string" &&
      (fact.url === undefined || typeof fact.url === "string")
    ) {
      const { path: location, url, ...metadata } = fact;
      const digest = await identifyInboundFile(location, url, fact.workspaceDir, cwd).catch(
        () => undefined,
      );
      if (digest) {
        identities.push({ metadata, sha256: digest });
        locations.push({ path: location, ...(url !== undefined ? { url } : {}) });
        continue;
      }
    }
    identities.push({ exact: entry });
    locations.push(undefined);
  }
  return locations.some(Boolean) ? { identities, locations } : undefined;
}
