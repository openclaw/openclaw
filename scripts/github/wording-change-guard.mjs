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
import {
  createIssueMutationHelpers,
  findClawSweeperWordingHold,
  sanitizeGuardDisplayValue,
} from "./guard-shared.mjs";
import { loadSecurityReviewPolicy } from "./security-review-policy.mjs";

const contract = securityReviewContracts.wording;
const marker = contract.commentMarker;
const changedLabel = "wording-changed";
const reviewLabel = "wording-review-required";

function code(value) {
  const text = sanitizeGuardDisplayValue(value);
  let longestRun = 0;
  for (const match of text.matchAll(/`+/gu)) {
    if (match[0].length > longestRun) {
      longestRun = match[0].length;
    }
  }
  const fence = "`".repeat(longestRun + 1);
  const padded = text.startsWith("`") || text.endsWith("`") ? ` ${text} ` : text;
  return `${fence}${padded}${fence}`;
}

function renderComment({ changes, clawsweeperHold, pullRequest, approval }) {
  const needsApproval = changes.length > 0 || clawsweeperHold !== null;
  if (needsApproval && approval?.kind === "comment") {
    return [
      marker,
      "",
      "### ✅ Maintainer approved wording changes",
      "",
      "A maintainer approved the model-facing wording changes in this revision.",
      "",
      `- Current SHA: ${code(approval.sha)}`,
      `- Maintainer: @${sanitizeGuardDisplayValue(approval.login)}`,
      `- Repository role: ${code(approval.role)}`,
      `- Approval comment: ${approval.url}`,
      "",
      "A later push requires a fresh approval comment.",
    ].join("\n");
  }
  if (!needsApproval) {
    return [
      marker,
      "",
      "### Wording change guard cleared",
      "",
      `Current revision: ${code(pullRequest.head.sha)}`,
      "",
      "This PR has no model-facing wording paths or active ClawSweeper wording hold requiring approval.",
    ].join("\n");
  }
  const lines = [
    marker,
    "",
    "### ⚠️ Maintainer wording approval required",
    "",
    "This PR changes model-facing wording or carries an active ClawSweeper wording hold. Prefer deterministic code over prose and avoid harsh, scary, or unnecessary wording. A maintainer must explicitly approve this revision, including on maintainer-authored PRs.",
    "",
    `Current SHA: ${code(pullRequest.head.sha)}`,
  ];
  if (changes.length > 0) {
    lines.push("", "Matched model-facing wording files:", "");
    for (const change of changes.slice(0, 25)) {
      lines.push(`- ${code(change.path)}: ${change.reason}`);
    }
    if (changes.length > 25) {
      lines.push(`- ${changes.length - 25} additional wording files; see the workflow summary.`);
    }
  }
  if (clawsweeperHold) {
    lines.push(
      "",
      clawsweeperHold.url
        ? `ClawSweeper flagged model-facing wording concerns on this revision: ${clawsweeperHold.url}`
        : "ClawSweeper flagged model-facing wording concerns on this revision.",
    );
  }
  lines.push(
    "",
    "After confirming deterministic code cannot own the change and that the wording is calm and necessary, a user with `maintain` or `admin` access posts a new PR comment containing only approval commands, each on its own line:",
    "",
    "```text",
    contract.approvalCommand,
    "```",
    "",
    "A maintainer may approve their own PR. A later push requires a fresh approval comment.",
  );
  return lines.join("\n");
}

let currentGuard;

export async function reviewWordingChanges(prepared) {
  const guard = await openGuard(contract, prepared);
  currentGuard = guard;
  if (!guard) {
    return true;
  }
  const { api, owner, repo, issuePath, files, pullRequest } = guard;
  const { collectWordingChanges } = loadSecurityReviewPolicy();
  const changes = collectWordingChanges(files);
  const { comments, labelNames } = await guard.readIssueNotices();
  const clawsweeperHold = findClawSweeperWordingHold(comments, pullRequest);
  const needsApproval = changes.length > 0 || clawsweeperHold !== null;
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
  const allowed = await finishGuard(guard, contract.success[needsApproval ? "approved" : "clear"]);
  if (needsApproval) {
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
    renderComment({ changes, clawsweeperHold, pullRequest, approval: guard.approval }),
  );
  if (needsApproval || existing) {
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
  reviewWordingChanges().catch(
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
