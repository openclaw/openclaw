import { resolveGitHubHost } from "../agents/github-host-runtime.js";
import { parseProjectGitUrl } from "./project-git-url.js";

export function parseConfiguredProjectGitUrl(raw: string) {
  return parseProjectGitUrl(raw, resolveGitHubHost());
}
