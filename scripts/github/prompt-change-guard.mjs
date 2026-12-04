#!/usr/bin/env node

import { appendFile } from "node:fs/promises";
import {
  ObsoleteReviewError,
  failGuard,
  finishGuard,
  openGuard,
  securityReviewContracts,
  withApprovalRequest,
} from "./guard-review.mjs";
import { createIssueMutationHelpers, sanitizeGuardDisplayValue } from "./guard-shared.mjs";
import { loadSecurityReviewPolicy } from "./security-review-policy.mjs";

const contract = securityReviewContracts.prompt;
const marker = contract.commentMarker;
const changedLabel = "prompt-changed";
const reviewLabel = "prompt-review-required";

function code(value) {
  return `\`${sanitizeGuardDisplayValue(value).replaceAll("`", "\\`")}\``;
}

function renderComment({ changes, pullRequest, approval }) {
  if (changes.length > 0 && approval?.kind === "comment") {
    return [
      marker,
      "",
      "### ✅ Maintainer accepted prompt changes",
      "",
      "A maintainer accepted the model-facing prompt changes in this revision.",
      "",
      `- Current SHA: ${code(approval.sha)}`,
      `- Maintainer: @${sanitizeGuardDisplayValue(approval.login)}`,
      `- Repository role: ${code(approval.role)}`,
      `- Acceptance comment: ${approval.url}`,
      "",
      "A later push requires a fresh acceptance comment.",
    ].join("\n");
  }
  if (changes.length === 0) {
    return [
      marker,
      "",
      "### Prompt change guard cleared",
      "",
      `Current revision: ${code(pullRequest.head.sha)}`,
      "",
      "This PR no longer changes model-facing prompt files.",
    ].join("\n");
  }
  const lines = [
    marker,
    "",
    "### ⚠️ Maintainer prompt acceptance required",
    "",
    "This PR changes model-facing prompt text. Prompt text changes agent behavior for every user, so a maintainer must explicitly accept this revision, including on maintainer-authored PRs.",
    "",
    `Current SHA: ${code(pullRequest.head.sha)}`,
    "",
    "These prompt files changed:",
    "",
  ];
  for (const change of changes.slice(0, 25)) {
    lines.push(`- ${code(change.path)}: ${change.reason}`);
  }
  if (changes.length > 25) {
    lines.push(`- ${changes.length - 25} additional prompt files; see the workflow summary.`);
  }
  lines.push(
    "",
    "After reviewing the prompt changes, a user with `maintain` or `admin` access posts a new PR comment containing only approval commands, each on its own line:",
    "",
    "```text",
    contract.approvalCommand,
    "```",
    "",
    "A maintainer may accept their own PR. A later push requires a fresh acceptance comment.",
  );
  return lines.join("\n");
}

let currentGuard;

export async function reviewPromptChanges(prepared) {
  const guard = await openGuard(contract, prepared);
  currentGuard = guard;
  if (!guard) {
    return true;
  }
  const { api, owner, repo, issuePath, files, pullRequest } = guard;
  const { collectPromptChanges } = loadSecurityReviewPolicy();
  const changes = collectPromptChanges(files);
  const { comments, labelNames } = await guard.readIssueNotices();
  const existing = comments.find(
    (comment) => comment.user?.login === "github-actions[bot]" && comment.body?.startsWith(marker),
  );
  const { addLabelIfMissing, removeLabelIfPresent, upsertComment } = createIssueMutationHelpers({
    api,
    owner,
    repo,
    issuePath,
    labelNames,
    recoverCommentWrites: true,
  });
  const allowed = await finishGuard(
    guard,
    contract.success[changes.length > 0 ? "approved" : "clear"],
  );
  if (changes.length > 0) {
    await addLabelIfMissing(changedLabel);
  } else {
    await removeLabelIfPresent(changedLabel);
  }
  if (allowed) {
    await removeLabelIfPresent(reviewLabel);
  } else {
    await addLabelIfMissing(reviewLabel);
  }
  const body = withApprovalRequest(
    guard,
    renderComment({ changes, pullRequest, approval: guard.approval }),
  );
  if (changes.length > 0 || existing) {
    await upsertComment(existing, body);
  }
  const summary = [
    body,
    "",
    ...changes.slice(25).map((change) => `- ${code(change.path)}: ${change.reason}`),
  ].join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  } else {
    console.log(summary);
  }
  return allowed;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  reviewPromptChanges().catch(
    /** @param {unknown} error */ async (error) => {
      if (currentGuard) {
        await failGuard(currentGuard, error, { terminal: true });
      }
      if (error instanceof ObsoleteReviewError) {
        console.log(error.message);
        return;
      }
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
