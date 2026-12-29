import { readFileSync } from "node:fs";
import { isDirectRunUrl } from "./lib/direct-run.mjs";

const oid = /^(?!0{40}$)[a-f0-9]{40}$/;

export function stagingComparison(event, eventName, eventSha, eventRef, checkedOutSha) {
  const stagingRef = "refs/heads/merge-queue-staging";
  let base;
  if (eventName === "merge_group" && event?.action === "checks_requested") {
    const group = event.merge_group;
    if (
      group?.base_ref !== stagingRef ||
      group.head_sha !== eventSha ||
      group.head_ref !== eventRef ||
      typeof eventRef !== "string" ||
      !eventRef.startsWith("refs/heads/gh-readonly-queue/merge-queue-staging/")
    ) {
      throw new Error(
        "Merge group does not match the staging branch, candidate SHA, and queue ref.",
      );
    }
    base = group.base_sha;
  } else if (eventName === "pull_request") {
    if (
      event?.pull_request?.base?.ref !== "merge-queue-staging" ||
      !Number.isSafeInteger(event.number) ||
      event.number < 1 ||
      eventRef !== `refs/pull/${event.number}/merge`
    ) {
      throw new Error("Pull request does not match the staging branch and PR merge ref.");
    }
    base = event.pull_request.base.sha;
  } else {
    throw new Error("Staging comparison requires pull_request or merge_group.checks_requested.");
  }

  if (
    typeof base !== "string" ||
    !oid.test(base) ||
    typeof eventSha !== "string" ||
    !oid.test(eventSha) ||
    checkedOutSha !== eventSha ||
    base === eventSha
  ) {
    throw new Error("Staging comparison requires distinct exact base and checked-out event SHAs.");
  }
  return { base, head: eventSha };
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const { GITHUB_EVENT_PATH, GITHUB_EVENT_NAME, GITHUB_SHA, GITHUB_REF } = process.env;
  const event = JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8"));
  const { base, head } = stagingComparison(
    event,
    GITHUB_EVENT_NAME,
    GITHUB_SHA,
    GITHUB_REF,
    process.argv[2],
  );
  process.stdout.write(`base_sha=${base}\nhead_sha=${head}\n`);
}
