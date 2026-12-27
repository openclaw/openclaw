import { loadBundledPluginPublicArtifactModuleFromCandidatesSync } from "../../plugins/public-surface-loader.js";

export function loadOptionalBundledChannelPublicArtifact(params: {
  channelId: string;
  artifactBasename: string;
}): object | undefined {
  return (
    loadBundledPluginPublicArtifactModuleFromCandidatesSync({
      dirName: params.channelId.trim(),
      artifactCandidates: [params.artifactBasename],
    }) ?? undefined
  );
}
