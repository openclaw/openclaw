# Auto QA evidence ledger

Maintain one Markdown ledger in the user-requested report. Resume its existing numbering; never replace, reset, or inflate a running campaign.

Use the [campaign header, lane and soak records](campaign-evidence.md). Also record:

- Refresh time, native-operation pauses, Gateway ports, isolated state, health, CPU/memory/load and remote leases.
- Actual live provider, configured `agents.list`, selected agent and model without credentials; distinguish delivered final from persisted session.
- Both current author-limit workflows, complete author count, and any proven author, role, bot/app, branch-prefix or override exemption.

For each candidate use one explicit state:

- **Hypothesis:** worker reported a potential issue; no independent reproduction.
- **Reproduced:** failing current-main user path or focused regression established.
- **Fix validated:** the canonical-owner root-cause refactor passes relevant user-path, sibling regressions, independent review, and required exact-head checks.
- **Review required:** work awaiting a specific owner decision, required review, or proof. Record the outstanding gate and link the PR without counting it.
- **Merged:** exact hosted checks passed, native maintainer landing succeeded, and canonical main contains the merge SHA.
- **Rejected or duplicate:** record the actual reason and canonical root cause; do not increment progress.

For every accepted merge include:

```text
<number>/<target>: <distinct user-visible bug>
subsystem: <canonical owner and affected user surface>
main baseline: <full SHA>
root cause: <repo-root source paths and current behavior>
canonical refactor: <owner, shared invariant, affected callers and siblings>
before: <actual failing user repro or regression; observed vs expected; independent verification>
after: <exact passing product path and focused regression>
live proof: <model, nonzero scenario/test counts, or exact packaging proof>
review: <fresh independent review on final head>
CI: <exact reviewed head and successful required hosted check/run IDs>
PR: <canonical GitHub pull request URL>
merged main SHA: <verified canonical full SHA>
risk: low; autonomous landing explicitly authorized
status: merged
```

Do not accept a symptom-only guard, one-sided workaround, compatibility shim, duplicate count, mere workflow dispatch, queued CI, old-head success, a green summary with zero executed scenarios, mocked model responses, screenshots containing `GatewayRequestError` or `UNKNOWN_AGENT`, a test skipped for missing credentials, or a GitHub merge request without verified canonical main state. Stop the count at the actual number of verified root-cause merges; never round up toward the user-requested target.
