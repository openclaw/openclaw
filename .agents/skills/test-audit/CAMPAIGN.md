# Test-pruning campaign

Prune one subsystem per PR. Apply the [audit workflow](references/audit.md) to each lane. Finish each step before starting the next.

## 1. Baseline

Pin `main`. Record test and support line counts and a result for every in-scope test file. List baseline failures separately as possible product bugs.

## 2. Lanes and inventory

Assign every test file and QA scenario to exactly one production owner lane, not a filename prefix. Include shared core boundaries and QA/live harnesses.

## 3. Read-only ledger per lane

Give each lane to its own read-only agent. The agent reads every assigned test
in full, including parameter tables. It also reads the production owners and
their entry points, callers, history, and CI routing. Each test declaration
goes into a written **ledger** with one mark. An `it.each` is one declaration
unless its rows need different marks; then mark each row.

- `R`: retain, naming the contract and the bug it catches; a retained test that
  only moves to a better-named file stays `R` with the move noted;
- `F`: retain the contract but repair the assertion, such as a vacuous negative
  that passes when only one of several items is missing;
- `C`: consolidate, naming the owner that absorbs the assertion first: a sibling
  table case, a stronger boundary suite, or the shared owner in another package;
- `D`: delete, naming the proof that remains, or why no contract exists.

Check assertions, not titles. Finish only when every declaration has a mark and evidence.

## 4. Layer plan per lane

In a second read-only pass, correct the ledger and find redundant layers. Prefer real transport with fake networking over mocked collaborators. For each lane list retired files, keeper per contract, assertions to transfer and removable production seams.

## 5. Cutover

Edit lane by lane. Serialize changes to shared harnesses and support files
through one owner. With each lane, remove the test-only production seams it
unlocks: injection parameters, getters, reset exports, and indirection layers.
Register moved suites in CI routing and test inventories. Put durable
test-ownership rules in the subsystem's
`AGENTS.md`, drawn from mistakes this campaign actually found.

Done when every lane plan is applied and each lane's keepers pass.

## 6. Preservation review

Assign one independent reviewer per boundary group. Compare deletions with keepers for lost contracts, unreachable paths and assertions that cannot fail.

For each restored contract, make one deliberate **mutation** of the production
owner and confirm the keeper goes red. Then restore the source byte for byte.

Done when every reported gap is restored or rejected with source evidence, and
every restored contract has a caught mutation.

## 7. Product defects

A baseline failure that survives into a keeper is a bug report. Fix it at its
owner as a separate commit, and prove it through the real user flow, with a
**control** run that reverts the fix and shows the old behavior. Record
unrelated product discrepancies you find as follow-ups instead of fixing them
in the campaign.

Done when each repaired defect has a failing control and a passing candidate
on the same harness.

## 8. Reconcile and hand off

Campaigns outlive many `main` commits. Merge `main` rather than rebasing a
long, many-commit campaign. When `main` modified a file the campaign
deleted, keep the deletion. Port the new contract into the keeper instead, and
confirm every new regression `main` added still has a home. PR CI reruns broad
subsystem suite on merged head. Locally rerun only tests touched by merge or
failed in CI; repeat live proof when merged inputs affect live contract.

Expect review tooling to see a truncated file list on a diff this large.
Record maintainer decisions for generic compatibility flags in the PR evidence
rather than editing gates.

Include these results in the [audit handoff](references/audit.md#validation-and-handoff):

- baseline and final test/support line counts, with production counted separately;
- lanes, retired layers, and keepers;
- preservation gaps found and their mutations;
- product defects with control and candidate proof.
