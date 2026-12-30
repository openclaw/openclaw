import { appendFile } from "node:fs/promises";
import { posix } from "node:path";
import {
  SCHEMA_READER_FLOOR_CI_GLOBS,
  SCHEMA_READER_FLOOR_GUARD_FILES,
  SCHEMA_READER_FLOOR_WATCHED_GLOBS,
} from "../lib/schema-reader-floor-files.mjs";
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
const checkDefinitionFiles = new Set([".github/workflows/ci.yml", "package.json"]);
const checkStep = "Check reader floors against the base";
const checkName = /schema-reader-floor|schema_reader_floor|schemaReaderFloor/u;

function code(value) {
  return `\`${sanitizeGuardDisplayValue(value).replaceAll("`", "\\`")}\``;
}

function floorResult(job, runConclusion) {
  const failed = job?.steps?.filter((step) => step.conclusion === "failure") ?? [];
  if (
    ["success", "failure"].includes(job?.conclusion) &&
    failed.some((step) => step.name === checkStep)
  ) {
    return "failure";
  }
  if (job?.conclusion === "success" && failed.length === 0) {
    return "success";
  }
  return (!job || job.conclusion === "skipped") && ["success", "failure"].includes(runConclusion)
    ? "missing"
    : "unfinished";
}

async function evaluateFloor(guard) {
  const paths = (file) => [file.filename, file.previous_filename].filter(Boolean);
  const names = [...new Set(guard.files.flatMap(paths))];
  const matching = (globs) =>
    names.filter((name) => globs.some((glob) => posix.matchesGlob(name, glob)));
  const watched = matching(SCHEMA_READER_FLOOR_WATCHED_GLOBS);
  const edits = [
    ...new Set([
      ...matching(SCHEMA_READER_FLOOR_GUARD_FILES),
      ...(watched.length > 0 ? matching(SCHEMA_READER_FLOOR_CI_GLOBS) : []),
      ...guard.files
        .filter(({ patch }) => typeof patch !== "string" || checkName.test(patch))
        .flatMap(paths)
        .filter((path) => checkDefinitionFiles.has(path)),
    ]),
  ];
  if (watched.length === 0 && edits.length === 0) {
    return { result: "clear", edits };
  }
  const ci = await guard.readCi();
  if (ci.state === "pending") {
    return { result: "waiting", edits };
  }
  if (!ci.floorJobs) {
    throw new GitHubCiEvidenceError("The schema-reader-floor job could not be read.");
  }
  const job = ci.floorJobs.length === 1 ? ci.floorJobs[0] : undefined;
  const result = floorResult(job, ci.conclusion);
  return {
    result: result === "success" && edits.length === 0 ? "clear" : result,
    edits,
    url: job?.html_url ?? ci.url,
  };
}

function renderNotice(guard, { result, edits, url }) {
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
      `The ${link("schema-reader-floor check")} failed. Its messages say whether this PR raises a database reader floor or only edits a file that the check guards.`,
    );
  } else if (result === "missing" && edits.length === 0) {
    paragraphs.push(
      `This PR changes files that decide database reader floors, but the ${link("CI run")} did not run the schema-reader-floor check.`,
    );
  }
  if (edits.length > 0) {
    const more = edits.length > 25 ? `\n- ${edits.length - 25} more files` : "";
    paragraphs.push(
      "This PR edits the check, a file that the check guards, or how CI runs it. A green check is not enough for these edits:",
      `${edits
        .slice(0, 25)
        .map((path) => `- ${code(path)}`)
        .join("\n")}${more}`,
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
