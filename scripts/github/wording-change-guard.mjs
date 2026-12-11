import { readBase64FileAtRef, readDependencyMergeBase } from "./dependency-manifests.mjs";
import {
  finishGuard,
  openGuard,
  securityReviewContracts,
  withApprovalRequest,
} from "./guard-review.mjs";
import { createIssueMutationHelpers, sanitizeGuardDisplayValue } from "./guard-shared.mjs";

const contract = securityReviewContracts.wording;
const snapshots = "test/fixtures/agents/prompt-snapshots/";

// Only committed shared output and directly shipped instructions, never the code that builds them.
function wordingReader(path) {
  if (
    /^(?:skills\/[^/]+\/SKILL|docs\/reference\/templates\/(?:roles\/[^/]+\/workspace\/AGENTS|(?:AGENTS|BOOT|BOOTSTRAP|HEARTBEAT|IDENTITY|SOUL|TOOLS|USER)(?:\.dev)?))\.md$/u.test(
      path,
    )
  ) {
    return (text) => text.replace(/^---\r?\n[\s\S]*?\n---(?:\r?\n|$)/u, "").trim();
  }
  if (!path.startsWith(snapshots)) {
    return null;
  }
  const file = path.slice(snapshots.length);
  if (/^system-prompt\/[^/]+\.txt$/u.test(file)) {
    return (text) => text;
  }
  if (/^[^/]+\/(?:codex-dynamic-tools\.[^/]+|default-tool-surface)\.json$/u.test(file)) {
    return (text) => {
      const catalog = JSON.parse(text);
      const tools = catalog.tools ?? catalog.replace ?? catalog;
      const descriptions = [];
      function collect(value, key) {
        if (!value || typeof value !== "object") {
          return;
        }
        if (typeof value.description === "string") {
          descriptions.push(JSON.stringify([key, value.description]));
        }
        for (const [name, child] of Object.entries(value)) {
          collect(child, key + "/" + name);
        }
      }
      for (const [name, tool] of Object.entries(tools)) {
        collect(tool, tool.name ?? name);
      }
      return descriptions.toSorted((a, b) => a.localeCompare(b)).join("\n");
    };
  }
  if (file.endsWith("-message-tool.md")) {
    // Only rendered instruction blocks, not scenario metadata, estimates or sample user input.
    return (text) =>
      Array.from(
        text.split("### User: Turn Input Text")[0].matchAll(/^(`{3,})text\n([\s\S]*?)^\1$/gmu),
        (match) => match[2],
      ).join("\n");
  }
  return null;
}

async function changedWording({ api, owner, repo, pullRequest, files }) {
  const changes = [];
  let base;
  async function read(path, ref, project) {
    const bytes = await readBase64FileAtRef(api, { owner, repo, path, ref });
    if (bytes === null) {
      throw new Error("Missing wording snapshot for this revision");
    }
    return project(Buffer.from(bytes, "base64").toString("utf8"));
  }
  for (const { filename, previous_filename, status } of files) {
    const oldPath = previous_filename ?? filename;
    const before = status !== "added" && status !== "copied" && wordingReader(oldPath);
    const after = status !== "removed" && wordingReader(filename);
    if (!before && !after) {
      continue;
    }
    if (before) {
      base ??= await readDependencyMergeBase(api, { owner, repo, pullRequest });
    }
    const previous = before ? await read(oldPath, base, before) : "";
    const current = after ? await read(filename, pullRequest.head.sha, after) : "";
    if (previous !== current) {
      changes.push(after ? filename : oldPath);
    }
  }
  return changes;
}

export async function reviewWordingChanges(prepared) {
  const guard = await openGuard(contract, prepared);
  if (!guard) {
    return true;
  }
  const changes = await changedWording(guard);
  const { comments, labelNames } = await guard.readIssueNotices();
  const existing = comments.find(
    (comment) =>
      comment.user?.login === "github-actions[bot]" &&
      comment.body?.startsWith(contract.commentMarker),
  );
  const { addLabelIfMissing, removeLabelIfPresent, upsertComment } = createIssueMutationHelpers({
    api: guard.api,
    owner: guard.owner,
    repo: guard.repo,
    issuePath: guard.issuePath,
    labelNames,
    recoverCommentWrites: true,
  });
  const allowed = await finishGuard(
    guard,
    changes.length ? contract.success.approved : contract.success.clear,
  );
  await (changes.length ? addLabelIfMissing : removeLabelIfPresent)("wording-changed");
  await (allowed ? removeLabelIfPresent : addLabelIfMissing)("wording-review-required");
  if (changes.length || existing) {
    const message = !changes.length
      ? "No shared wording changes require approval."
      : allowed
        ? "A maintainer approved the wording changes for this revision."
        : "A maintainer or admin (including the author) must post `/approve-wording-change` on its own line in a new comment. A later push needs fresh approval.";
    const body = [
      contract.commentMarker,
      "",
      "### Wording review",
      "",
      message,
      "",
      "Revision: " + guard.pullRequest.head.sha,
      ...changes
        .slice(0, 25)
        .map((path) => "- `" + sanitizeGuardDisplayValue(path).replaceAll("`", "'") + "`"),
    ].join("\n");
    await upsertComment(existing, withApprovalRequest(guard, body));
  }
  return allowed;
}
