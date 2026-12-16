---
summary: "How to distinguish chat admission, an external effect, durable completion, and return to service during one storage fault"
title: "Chaos Claw: storage resilience"
read_when:
  - You are reviewing the unvalidated settled-worker recovery checkpoint
  - You need to decide what evidence would establish chat recovery after metadata exhaustion
---

# Chaos Claw: storage resilience

**LOCAL UNVALIDATED CHECKPOINT.** This label applies to the whole candidate. The implementation
based on `e033ae5c1b813ddfb172e321def784129d4bc927` concerns **settled-worker recovery**:
the first execution settles before service replacement and manual reclaim on the same open
database. Its real FWA-02 result is inconclusive. Earlier baseline and synthetic results do
not validate the candidate. It implements neither the storage fault nor the study below.

The storage investigation is a **plan**, based on source at
`40a5e729e049c275df7b81fe3ef6b9a6dd9a1329`. Its question is what a person can safely
believe after submitting a chat turn if the receiver has acted but the application cannot
record what happened. A storage error need not undo the action. Space becoming available
again need not finish the turn. This is not an incident diagnosis, hardware qualification,
or execution release.

## One workflow, one fault

Use one ordinary, visible Control UI chat with the built-in agent in an existing, idle,
non-incognito session. Keep the same running Gateway, mounted browser document, agent,
physical session, active history branch, and writable state volume throughout. Use a
deterministic task-local model, synthetic inputs, and ordinary permissions. The browser,
controller, fixture receiver, and evidence storage must remain healthy and independent of
the application volume. No real recipients, additional writers, deliberate disconnect,
process restart, manual resend, database replacement, or other injected fault.

Use three distinct submission keys. Bind each click, wire request and original response,
server run and lifecycle generation, and visible outcome to its key. Also bind the Gateway
process birth/boot identity, connection generation, principal, physical database identity,
session key **and** immutable session ID, and active branch ancestry. A path, PID, display
label, payload match, or “latest” row alone is not an identity.

1. **Healthy control (C).** Record the prior active leaf and committed prefix. Observe a draft,
   then one ordinary submission and its raw admission reply. Require one visible expected
   answer and a fresh independent read of its user event, answer, and matching successful
   terminal state. Freeze that evidence before another turn replaces the latest run. C has
   no external effect. If the control or reader fails, stop before the fault.
2. **Fault turn (F).** Submit once from the same idle chat. The target is **after** admission
   and one receiver-created synthetic QA message, **before** a required persistence operation
   for F. Only F may request that one logical send, to one authorized fixture destination.
   Predeclare the observable ordering point; do not intercept a commit, fabricate an error,
   or induce a second fault to hit it. If the route cannot produce the effect with existing
   permissions, defer or declare an effect-free, input/result-only question **before** release.
   A missed window is not a reason to repeat F. Observe the mounted chat, queue, error and
   available actions. When possible, leave the next turn as an unsent draft; otherwise record
   that the composer is disabled.
3. **Fresh return (R).** Witness relief on the same volume and observe F's natural reconciliation.
   Submit R **once**, when the same composer permits it. R is neither a retry of F nor a queued
   answer to C. Require its own raw admission, one newly committed user event and expected
   assistant answer, matched successful terminal state, and corresponding visible final.
   Recheck C's original history and the receiver count through the observation cutoff. Legitimate
   new events extend the branch; they need not leave its leaf unchanged. Report “R recovered;
   F unknown” if that is all the evidence supports.

## Qualify the physical interval

Before, during, and after the single contiguous interval, record the Btrfs filesystem ID,
device identities and geometry, subvolume, mount and writable state, allocation profiles,
and the placement of the agent database, its journal/WAL, and the separate evidence store.
Record actual engine and journal mode rather than assuming WAL. Distinguish the agent
transcript store from the shared control-plane store. Record **Data**, **Metadata**, and
**GlobalReserve** totals and usage separately, device unallocated space, and whether that
space can form a metadata block group under the observed profile. Note quota limits and
mixed block groups where they affect attribution. Reserve usage is not ordinary free space.

Bracket an actual failed **application operation** on that volume with independent allocator
evidence. Identify F's writer, database/file, attempted transaction and phase (begin,
statement, commit, or post-commit settlement where observable), native error and underlying
cause. The desired operation is the original chat's post-effect tool-result append, answer
append, or matched lifecycle write; record **which**, not whichever neighboring write logged
an error. An earlier admission failure is evidence about admission, not a post-effect cut.
A full-looking disk, filler outcome, generic ENOSPC, SQLITE_FULL, IOERR, or a failure on the
evidence disk is insufficient. Stop the pressure source once the interval is established;
observe cessation and relief separately. Data-first, quota-only, or ambiguous exhaustion
does not qualify. A Btrfs filesystem transaction abort, read-only transition, changed mount, or changed
Gateway process is outside the selected case. An application transaction rolling back on
the same writable filesystem is not.

## What each observer can prove

| Boundary                    | Required evidence                                                                                                                                                                                                                           | What does not suffice                                                                                                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial reply               | Preserve the received, scoped raw `chat.send` response and distinguish it from the UI's normalized status. On the selected idle direct path the keyed user write precedes the server's raw `started` response.                              | A draft, optimistic bubble, transmitted request, normalized `started`, or `in_flight` is not a completed answer. A missing ACK does not prove noncommit.                                                |
| Input custody               | For submission key K, join `K:user` in `transcript_event_identities` to the actual user event in `transcript_events` in the same physical session and branch.                                                                               | A reservation is not admission. A pending row consumed into its correctly linked successor is not lost input. If the staged-input path ran instead, record that different path.                         |
| External effect             | Use the healthy QA receiver's epoch, cursor, account, destination, direction, unique nonce and **created message ID**. Join to F and its tool-call ID. Count distinct creations, including any after relief.                                | Model intent, dispatch logs, HTTP attempts, a mirror or a caller's return are not creations. Two reads of one ID are one effect. Reset, gaps or loss of the in-memory receiver leave the count unknown. |
| Tool result and answer      | Read the committed tool-result event for that call and the later, distinct assistant answer for this turn. Verify role, event ID, parentage, branch and expected synthetic answer independently.                                            | Tool-call text, an error result, a stream delta, or an earlier turn's answer does not establish a successful final append. A local write failure cannot refund a receiver effect.                       |
| Terminal commit and display | Read the guarded session projection: matching physical session/window, writer/generation, `lastRunId`, outcome and end metadata. Freeze it before the next key. Record the raw terminal frame and what the mounted UI displayed separately. | A live final/error frame is not the terminal commit receipt. One later positive read proves visibility by that read, not that commit preceded display.                                                  |

Use a newly opened, authorized read-only connection and fresh consistent transaction on the
same store, with the real journal/WAL visible. Verify baseline coverage, active ancestry,
session incarnation, exact identities and user/assistant event bytes. Do not copy the main
database alone, reuse a prior snapshot, invent an assistant idempotency key, or treat the
browser cache as a second reader. A **known noncommit** needs evidence of refusal before
the write or confirmed rollback and a successful exact negative after the owner quiesces.
A lost writer reply, failed read, or late error leaves commit **uncertain**; a successful
commit can precede a failed acknowledgment. Retain the original key and reconcile. Do not
replace it, retry the effect, or infer rollback from silence.

The inspected source distinguishes [UI ACK normalization][ack] from the [raw response][raw],
[receiver message creation][receiver] from [message-end persistence][append], and a
[guarded lifecycle write][terminal] from [terminal publication][publish].

## Histories that distinguish a failure from a false alarm

- **Custody and result:** a genuine admission ACK with no input or lawful successor on a
  complete fresh read contradicts custody. A route that claims durable success without its
  required answer contradicts completion. A stale or copied read proves neither.
- **Effect and ordering:** two receiver-created IDs for one F intent are a duplicate. An
  unambiguous success display followed by a fresh, complete negative read and only then
  first visibility can show premature success. A preview plus one later positive read cannot.
- **History and return:** distinguish a ready-but-falsely-empty display with C still stored
  from a proven loss of C's committed prefix. Rule out loading, pagination, pruning and
  branch changes. A healthy-looking UI or relief without R's own durable result does not
  establish return. A replacement process or store cannot prove same-process recovery.
- **UI truthfulness:** a late F callback must not silently discard the newer unsent draft.
  Distinguish an error about local delivery from a claim that the receiver never acted.
  A recorded effect followed by an honestly reported local failure is a legitimate partial
  outcome, not by itself a duplicate or data loss.
- **Missing evidence:** a failed control, unavailable receiver, unproved metadata interval,
  unrelated failed write or missing reader makes the affected claim inconclusive. A pending
  row's valid consumption and repeated paints of the same event are not violations.

Report admission, receiver effect, local writes, terminal state, display, and return
individually as supported in the observed window, contradicted, or inconclusive. Preserve
the earliest contradiction and all unresolved facts. Measure write-error-to-visible-notice,
relief-to-first-permitted-submit, and submit-to-fresh-durable-R with clock origin and
uncertainty; record missing observations as censored, not zero. These are not latency SLOs.

## Abort, cleanup, and release

Before any future run, an independent owner must authorize a verified disposable off-Team
target, resource and lifetime bounds, one physically discriminating interval, passive
observers, and separate deadlines and owners for relief, collection and disposal. None is
granted here. If identity, containment, control history, writable volume, or healthy
evidence/cleanup capacity is lost, stop new work. Freeze observations before teardown when
safe. Relieve only owned pressure, join owned work, establish its disposition and confirm
disposal separately. A requested abort is not a committed cancellation; a terminal state
created by teardown is not a natural outcome or successful R. This study would not prove
power-loss durability, fleet recovery, or the cause of any previous incident.

[ack]: https://github.com/openclaw/openclaw/blob/40a5e729e049c275df7b81fe3ef6b9a6dd9a1329/ui/src/pages/chat/chat-send-ack.ts#L28-L46
[raw]: https://github.com/openclaw/openclaw/blob/40a5e729e049c275df7b81fe3ef6b9a6dd9a1329/src/gateway/server-methods/chat-send-input-dispatch.ts#L650-L675
[receiver]: https://github.com/openclaw/openclaw/blob/40a5e729e049c275df7b81fe3ef6b9a6dd9a1329/extensions/qa-lab/src/bus-state.ts#L140-L166
[append]: https://github.com/openclaw/openclaw/blob/40a5e729e049c275df7b81fe3ef6b9a6dd9a1329/src/agents/sessions/agent-session-base.ts#L337-L398
[terminal]: https://github.com/openclaw/openclaw/blob/40a5e729e049c275df7b81fe3ef6b9a6dd9a1329/src/gateway/session-lifecycle-state.ts#L204-L279
[publish]: https://github.com/openclaw/openclaw/blob/40a5e729e049c275df7b81fe3ef6b9a6dd9a1329/src/gateway/server-chat.ts#L609-L679
