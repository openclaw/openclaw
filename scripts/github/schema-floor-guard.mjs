import { appendFile } from "node:fs/promises";
import { posix } from "node:path";
import { SCHEMA_READER_FLOOR_WATCHED_GLOBS } from "../lib/schema-reader-floor-files.mjs";
import {
  assertGuardUnchanged,
  finishGuard,
  openGuard,
  securityReviewContracts,
  withApprovalRequest,
} from "./guard-review.mjs";
import {
  GitHubCiEvidenceError,
  createIssueMutationHelpers,
  publishGuardStatus,
  sanitizeGuardDisplayValue,
} from "./guard-shared.mjs";

const contract = securityReviewContracts.schemaFloor;
const checkStep = "Check reader floors";

function code(value) {
  return `\`${sanitizeGuardDisplayValue(value).replaceAll("`", "\\`")}\``;
}

function floorResult(job, runConclusion) {
  const check = job?.steps?.find((step) => step.name === checkStep)?.conclusion;
  if (["success", "failure"].includes(job?.conclusion) && check === "failure") {
    return "failure";
  }
  if (job?.conclusion === "success" && check === "success") {
    return "success";
  }
  return (!job || job.conclusion === "skipped") && ["success", "failure"].includes(runConclusion)
    ? "missing"
    : "unfinished";
}

async function evaluateFloor(guard) {
  const watched = guard.files
    .flatMap((file) => [file.filename, file.previous_filename])
    .some(
      (name) =>
        name && SCHEMA_READER_FLOOR_WATCHED_GLOBS.some((glob) => posix.matchesGlob(name, glob)),
    );
  if (!watched) {
    return { result: "clear" };
  }
  const ci = await guard.readCi(true);
  if (ci.state === "pending") {
    return { result: "waiting" };
  }
  if (!ci.floorJobs) {
    throw new GitHubCiEvidenceError("The schema-reader-floor job could not be read.");
  }
  const job = ci.floorJobs.length === 1 ? ci.floorJobs[0] : undefined;
  const result = floorResult(job, ci.conclusion);
  return { result: result === "success" ? "clear" : result, url: job?.html_url ?? ci.url };
}

function renderNotice(guard, { result, url }) {
  const sha = `Current SHA: ${code(guard.pullRequest.head.sha)}`;
  if (result === "clear") {
    return `${guard.commentMarker}\n\n### Schema floor review cleared\n\nThis PR no longer needs a schema floor approval.\n\n${sha}`;
  }
  const { approval, approvalBlocker } = guard;
  const link = (label) => (url ? `[${label}](${url})` : label);
  const paragraphs = [
    `${guard.commentMarker}\n\n### ${approval ? "✅ Schema floor review approved" : "⚠️ Another maintainer must review this database change"}`,
    sha,
  ];
  if (result === "failure") {
    paragraphs.push(
      `The ${link("schema-reader-floor check")} failed. Its messages name the change that raises a database reader floor or that older releases cannot read.`,
    );
  } else {
    paragraphs.push(
      `This PR changes files that decide database reader floors, but the ${link("CI run")} did not run the schema-reader-floor check.`,
    );
  }
  if (approval) {
    paragraphs.push(
      `Approved by @${sanitizeGuardDisplayValue(approval.login)} (${code(approval.role)}): ${approval.url}`,
    );
  } else {
    paragraphs.push(
      "If a reader floor rises, people who take this change can no longer go back to an older release: that release refuses to open their database.",
      "**The normal answer is to make the change additive.** Add a table or a nullable column, keep writing what older releases read, and leave unused tables, columns, and indexes in place.",
      "**Who can approve:** a user with the `maintain` or `admin` role who did not work on this PR. The PR author and every author, co-author, or committer of its commits cannot approve it, admins included. Bots cannot approve.",
      ...(approvalBlocker ? [`**Nobody can approve yet:** ${approvalBlocker}`] : []),
      `After reviewing the change, post a new PR comment containing only this command:\n\n\`\`\`text\n${guard.approvalCommand}\n\`\`\``,
    );
  }
  return [...paragraphs, "A later push requires a fresh approval comment."].join("\n\n");
}

export async function reviewSchemaFloorChanges(prepared) {
  const guard = await openGuard(contract, prepared);
  const evaluation = await evaluateFloor(guard);
  const { result } = evaluation;
  if (result === "waiting" || result === "unfinished") {
    await assertGuardUnchanged(guard);
    await publishGuardStatus(
      guard,
      result === "waiting" ? "pending" : "failure",
      result === "waiting"
        ? "Waiting for the schema-reader-floor check in CI"
        : "The schema-reader-floor check did not finish; re-run CI",
    );
    return null;
  }
  const { comments, labelNames } = await guard.readIssueNotices();
  const existing = comments.find(
    (comment) =>
      comment.user?.login === "github-actions[bot]" &&
      comment.body?.startsWith(guard.commentMarker),
  );
  const allowed = await finishGuard(
    guard,
    contract.success[result === "clear" ? "clear" : "approved"],
  );
  if (result !== "clear" || existing) {
    const body = withApprovalRequest(guard, renderNotice(guard, evaluation));
    const { api, owner, repo, issuePath } = guard;
    await createIssueMutationHelpers({
      api,
      owner,
      repo,
      issuePath,
      labelNames,
      recoverCommentWrites: true,
    }).upsertComment(existing, body);
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `${body}\n`);
    } else {
      console.log(body);
    }
  }
  return allowed;
}
