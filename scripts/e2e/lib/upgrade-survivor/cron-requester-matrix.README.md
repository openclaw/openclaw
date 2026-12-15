# Cron requester-admission matrix (12.11 → head): status

Parked 2026-12-15. It is no longer the landing gate for the requester-source fix; PR CI's
upgrade-survivor lane covers that. Nothing here has produced a trusted
`ran-on-12.11 & refused-after-upgrade = N` yet.

## What it does

`cron-requester-admission.mjs` `matrix-*` modes, driven by `run.sh` when
`OPENCLAW_UPGRADE_SURVIVOR_SCENARIO=cron-requester-admission` and the baseline is
`openclaw@2026.12.11` (pinned commit `15f856ab…`, sha256 `36573062…`). It covers roles
off/on × requester × target (isolated, main, current, session) × payload (agentTurn,
systemEvent, script, trigger): 160 cells. Each cell is created on the published 12.11 install,
fired once on 12.11, upgraded, fired once on the head, then classified as
admitted/capped/refused with the cause parsed from `src/gateway/operator-refusal.ts`.

| Requester      | 12.11 creation surface                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------ |
| owner-profile  | Control UI RPC (isolated/main) / Control UI chat tool (current/session), trusted-proxy profile                           |
| member-profile | Control UI chat tool for every target (12.11 RPC `cron.add` requires `operator.admin`)                                   |
| channel        | Telegram DM through a fake Bot API; the sender is listed in `commands.ownerAllowFrom`                                    |
| none           | An installed local plugin (`openclaw plugins install <dir> --force --accept-capabilities`) calling `ctx.getCron().add()` |
| gateway-owner  | CLI with the gateway password (isolated/main) / chat tool (current/session)                                              |

After 12.11 creates each job, the harness records the job's stored requester kind. A `none` cell
that is not stored as `unknown` counts as a harness miss.

Ways to create a `none` job that don't work on 12.11: `/hooks/agent` (automations restricted
to the current automation), a main-session chat (stores the gateway-owner profile), and a
spawned subagent (`automations` is not offered).

## Verified

- Native Boat runs of the published 12.11 install, isolated state, both role lanes: every
  requester creates its cells on 12.11 and they run on 12.11. Each cell gets its recorded
  requester kind, and the off lane has no inconclusive cells. Product-invalid combinations
  are reported as `not created` with 12.11's own error. These include systemEvent outside
  main, script on current/session, and member scripts carrying `gateway`.
- 12.11 behavior worth knowing: in roles-on, Telegram main/session runs fail on 12.11 itself
  with `UserProfileNotFoundError: user profile not found: 4242`. These cells don't count as
  ran-on-12.11.
- Docker gate, roles-on lane against main `4832a75d`: all phases passed (seed, update,
  fire, rotate, invalid-source). The combined report then failed because the fixture was
  `0600`. That is fixed in the head, but the fix was never re-run.
- Unit tests (`test/scripts/upgrade-survivor-cron-requester.test.ts`) pass on Boat.

## Not verified / open

- No per-lane or combined N. The gate re-run against main was stopped before it finished,
  and the requester-source fix head was never run.
- Roles-off docker lane: the one attempt failed in the candidate package build (tsdown,
  about 1 minute in). A standalone `pnpm run build` at the same SHA passed, so the cause is
  unknown.
- S1 (member converts own job, stays capped), S2 (member cannot edit owner's job), S3 (invalid
  recorded source does not fall back): code exists. Their after-upgrade results haven't been
  read yet.
