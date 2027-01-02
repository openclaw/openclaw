import assert from "node:assert/strict";
import { test } from "node:test";
import { stagingComparison } from "../../scripts/ci-merge-queue-staging.mjs";

const base = "a".repeat(40);
const head = "b".repeat(40);
const prHead = "c".repeat(40);
const queueRef = `refs/heads/gh-readonly-queue/merge-queue-staging/pr-1-${base}`;
const mergeGroupEvent = {
  action: "checks_requested",
  merge_group: {
    base_ref: "refs/heads/merge-queue-staging",
    base_sha: base,
    head_ref: queueRef,
    head_sha: head,
  },
};

test("selects the event candidate and base without substituting the PR head", () => {
  assert.deepEqual(stagingComparison(mergeGroupEvent, "merge_group", head, queueRef, head), {
    base,
    head,
  });
  assert.throws(
    () => stagingComparison(mergeGroupEvent, "merge_group", head, queueRef, prHead),
    /checked-out event SHAs/,
  );
});

test("refuses the production branch, a different queue ref, and a mismatched SHA", () => {
  const otherBase = {
    ...mergeGroupEvent,
    merge_group: { ...mergeGroupEvent.merge_group, base_ref: "refs/heads/main" },
  };
  for (const args of [
    [otherBase, head, queueRef],
    [mergeGroupEvent, head, `${queueRef}-moved`],
    [mergeGroupEvent, prHead, queueRef],
  ]) {
    const [event, eventSha, eventRef] = args;
    assert.throws(
      () => stagingComparison(event, "merge_group", eventSha, eventRef, eventSha),
      /does not match the staging branch/,
    );
  }
});

test("accepts the staging PR merge ref for queue-off and queue admission checks", () => {
  const event = {
    number: 1,
    pull_request: { base: { ref: "merge-queue-staging", sha: base }, head: { sha: prHead } },
  };
  assert.deepEqual(stagingComparison(event, "pull_request", head, "refs/pull/1/merge", head), {
    base,
    head,
  });
  assert.throws(
    () => stagingComparison(event, "pull_request", head, "refs/pull/2/merge", head),
    /does not match the staging branch/,
  );
});
