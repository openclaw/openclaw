---
summary: "CLI reference for `openclaw id` (OpenClaw ID remote access status, moving a claw to new keys, unlinking, publishing)"
read_when:
  - OpenClaw ID remote access is off because a key file is missing or replaced
  - You want to move a claw to new connection keys with its recovery kit
  - You want to take a claw off OpenClaw ID for good
title: "OpenClaw ID"
---

# `openclaw id`

OpenClaw ID remote access of the Gateway on this machine (an experimental Lab, see
[Remote access with OpenClaw ID](/concepts/experimental-features#make-a-claw-reachable)).
Run these commands on the computer that runs the claw: the Gateway accepts `rebind`, `reset` and
`unlink` only from a direct-loopback client, never over the tunnel or another network.

## Common options

- `--url <url>`: Gateway WebSocket URL. It must be this machine's Gateway.
- `--token <token>`: Gateway token, if required.
- `--timeout <ms>`: RPC timeout in milliseconds; defaults to `60000`.
- `--json`: Print the result as JSON.

## Status

```bash
openclaw id status
```

Shows whether remote access is on, the claw's hostname, its binding number with the one
Discovery has, the connection keys (endpoint key and Gateway key) as short fingerprints,
and the last publication.

If another copy of this claw is serving remote access, stop the Gateway on the old
computer. This copy takes over automatically. If the old Gateway stopped without
releasing its registration, the wait can be up to 5 minutes.

When a key file is missing or holds a different key, status says so:

- `keys_missing`: "Remote access is off: this claw's connection keys are missing from this
  computer, so your devices can't reach it."
- `key_mismatch`: "Remote access is off: the connection key on this computer isn't the one
  your devices trust."

The Gateway keeps running for everything on this computer. Only remote access is off, and
no new key is created on its own: restore the original files under
`<state dir>/openclaw-id/`, or move the claw to new keys.

## Upgrade remote access

`openclaw id status` shows the active protocol, the protocol the Gateway offers and
any upgrade in progress. On the Gateway computer, open the Control UI in Chrome 160
or later and allow the sign-in popup. When v2 is available, choose **Upgrade remote
access** in the sidebar or account menu. **Do not unlink**: unlinking a v1 claw
retires its name permanently.

For a new claw, choose **Set up remote access** and check the address you want.
If setup stops after you confirm, reopen the local Control UI and sign in again
when prompted. Keep the kit you already saved.

Choose which members to invite back with the roles shown. All eligible members are
selected by default. For unassigned members, choose a role in **Reconnect people**
after the switch. If a selected role changes, review the list again before proceeding.
Sign in with the owner account and save the new recovery kit. Then compare
the address and kit ID with the downloaded file name. If either differs, cancel.
The confirmation is valid for two minutes after you save the kit. If it expires,
choose **Sign in again** with the same account and confirm again. Keep the kit you
saved; nothing changes until you confirm.
Until you switch, v1 keeps working. If you reopen an interrupted upgrade and see
**Sign in to cancel**, sign in with the owner account to discard the attempt.
If another tab is still running setup, cancel there first. Canceling or restarting
the Gateway before the switch discards the attempt and the new kit never becomes active.

Local access still works during the switch. If the local Control UI reports
unconfirmed background work, the switch hasn't started. Reconnect the listed
workers and stop running processes, or move or retire the affected placements.
Then start the upgrade again. If the Gateway loses contact with Discovery during
the switch, remote access pauses until it can verify the outcome. Check
`openclaw id status` again. If the upgrade is available again, start over in the
local Control UI. Once v2 is active, you cannot switch back to v1.

The address stays the same, but old sessions and approvals do not carry over.
Selected members get fresh access grants with their former roles. Open the address
on each remote device and sign in. Compare the codes before approving each browser,
including those of returning members. Pair nodes again and review paused automations
before restoring them. Choose **Finish later** to keep the list. Reopen it from
the account menu under **Reconnect people**.

## Reset all remote access

On a v2 claw, use **Reset remote access** in the local Control UI account menu or run:

```bash
openclaw id reset
openclaw id reset --status
openclaw id reset --cancel
```

Review the impact and type the hostname. `--yes` skips typing the hostname, not owner
approval. On another device, open the displayed URL, sign in with the owner's OpenClaw ID,
enter the code and compare the counts with the local preview before you save the new
recovery kit and approve the reset. The approval page estimates how many active jobs
will pause or continue. **Unknown** means the Gateway couldn't count them. The reset
signature doesn't cover these estimates.

All OpenClaw ID devices lose access, including yours. Memberships, old kits, invites,
pending approvals, nodes and ID sessions become invalid. Scheduled work that relies on
those permissions stops. The address, data and local access stay in place.

`--status` checks once. Running `reset` again follows an active request. You can cancel
only before the Gateway starts applying the reset. While publication is pending, remote
access stays closed. After publication, set up a device again with the new kit.

In the local Control UI or on your new device, open **Automations** and review the list
of automations the reset paused. Choose **Turn all back on** and confirm. Automations
that were off stay off. The result lists any automations OpenClaw skipped, including
ones that changed while you reviewed them. Each member must rejoin and review their own
automations.

The command exits with `0` on completion, `1` on failure or `2` on expiration or
cancellation. With `--json`, starting requires `--yes` and each update is one JSON line.

## Move to new keys

```bash
openclaw id rebind
openclaw id rebind --code <link-code> --kit-stdin --yes < kit.txt
openclaw id rebind --cancel
```

Moves this claw to a new endpoint key and Gateway key with its recovery kit (`OCK1-…`).
Use it when a key file was lost or may have leaked, after a move to a new computer without
the key files, or to rotate keys. In the Control UI on this computer the same action is
**Move to new keys** in the account menu, once you're signed in with OpenClaw ID: it takes the
link code from your account, you type the recovery code in the browser, which signs the binding
and checks Discovery's in place of the CLI, and you confirm the same fingerprints. The account
menu also warns when a key file is missing or doesn't match, when Discovery lists newer keys
(`binding_superseded`), and when new keys still need publishing (`needs_link_code`, with
**Publish new keys**).

1. You give a link code from your OpenClaw ID account (the **Add a claw** page at
   `https://claws.<loaderDomain>/link`), at the prompt or with `--code`. Discovery moves a claw
   to new keys only with a code from the owner's account.
2. The Gateway prepares two new keys next to the current ones and reads the claw's published
   binding from Discovery with the code.
3. You type the recovery kit at a hidden prompt (or pipe it with `--kit-stdin`). The kit is
   never accepted as an argument. The CLI derives the owner root key from it, checks that the
   kit belongs to this claw, verifies Discovery's binding with it, shows the old and new key
   fingerprints and asks you to confirm.
4. The owner root key signs a new server binding for the new keys, numbered above both this
   computer's binding and Discovery's (so a computer restored from an older backup moves
   ahead too). The Gateway stores it,
   restarts remote access on the new keys and publishes them to Discovery.

Your owner devices, people, nodes, invites and device sign-ins all stay. Connected devices
disconnect for a moment and reconnect by themselves. Owners get a notice that the claw moved
to new keys.

A kit for another claw is refused: "This recovery kit is for another claw (`XXXXX-XXXXX-…`).
Use the kit made for `<hostname>`." Without the kit, the claw cannot be moved.

If Discovery can't be read, or what it publishes does not verify under your kit, nothing is
signed. You can then pass `--binding-seq <n>` with a number above every binding you know of;
a number at or below a verified binding is refused.

If the Gateway restarts before Discovery confirmed the new keys, or the code expires (codes
last ten minutes), `openclaw id status` says the new keys wait for a link code; run
`openclaw id publish --code <link-code>`.

`--yes` skips the confirmation and needs `--kit-stdin` and `--code`.

If the Gateway stored the new binding but restarting remote access fails, the command
reports `moved: true`, `published: null`, `followUpError`, and `nextStep: "openclaw id status"`,
with warning exit code **2**. Check status and follow its recovery advice; do not repeat
`rebind`, because the keys have already moved.

If the Gateway accepted the move but the CLI cannot read publication status, the command
prints that the move **committed** and exits normally with warning code **2**, rather than
throwing an error. With `--json`, it reports `moved: true`, the committed `bindingSeq`,
`published: null` (unknown), `publicationError`, and `nextStep: "openclaw id status"`.
Run `openclaw id status` to check the result; do not automatically repeat `rebind`.
Repeating the whole command after a committed move prepares another rotation, not a replay
of the previous commit. A refused commit still reports an error, not `moved: true`.

If `openclaw id status` says Discovery lists newer keys for this claw that this computer
doesn't have, either this computer was restored from an older backup, or someone with your
recovery kit moved the claw. Either way, run `openclaw id rebind`: it signs above the binding
Discovery publishes. If you didn't restore a backup, do it now. If that fails because your
account is also compromised, relink this claw as a new claw from this computer. `--cancel` deletes the keys staged
by a move you did not finish; running `rebind` again reuses them. If the Gateway stops after
the move was stored but before it switched keys, it finishes the switch at its next start.

A move does not review who has access. If you think a key leaked, also check **Your
devices** and **People**.

## Unlink

On v2, choose **Unlink** in your OpenClaw ID account. Sign in again and confirm the
claw's address. This works even if the computer is offline or you lost both the computer
and kit. The local **Unlink from OpenClaw ID** menu item opens the same account page.
`openclaw id unlink` prints the link. `--yes` cannot bypass account confirmation.

The old claw ID is retired. When the Gateway next checks its registration, it stops the
tunnel and forgets remote access. Local data, settings and automations stay on the
computer. Work that needed remote access loses that access. The same account can use
normal setup to reuse the address with a new claw ID. Old devices and invitations no
longer work. Invite people and pair nodes again.

### Unlink a v1 claw

```bash
openclaw id unlink
openclaw id unlink --yes
```

Ends this claw's link to OpenClaw ID for good. Before anything changes, the command shows
what you lose and asks you to confirm (`--yes` skips the question):

- how many people and devices lose access now (owner devices, member devices and nodes).
  Every member is removed; linking again later starts with no one;
- that the claw's address stops working at once;
- that the claw's name can never be used again, by any account, including yours;
- that conversations and everything else on this computer stay.

The Gateway signs the unlink with this computer's Gateway key, removes every owner device,
member, member device, node and invite, closes every remote session, revokes the device
tokens issued over the tunnel, stops the tunnel and clears the link. Local access keeps
working. Then it sends the unlink to Discovery, which retires the address and the name,
drops the claw from everyone's claw list and stops relaying to it. A browser that opens the
claw's address afterwards shows "This claw was unlinked by its owner."

If Discovery can't be reached, the claw is still unlinked on this computer. The Gateway keeps
the signed unlink and sends it as soon as Discovery answers, also after a restart;
`openclaw id status` shows `Unlink pending` until then, also after you link this computer
again. Until Discovery has it, the address may still be listed, but this computer no longer
accepts anyone through it. If Discovery refuses the unlink for good, status shows
`Unlink refused` with Discovery's reason and the Gateway does not send it again.

A claw that never sent its registration to Discovery (for example because Discovery couldn't be
reached when it was linked) has no address to retire. Its unlink is complete on this computer:
nothing stays pending, the command exits 0 and reports `discovery: "local_only"`. Once a
registration has been sent, Discovery may hold the claw even if this computer never got its
answer, so the unlink is sent and waits for Discovery as above.

In the Control UI on this computer the same action is **Unlink from OpenClaw ID** in the
account menu, with the same warning. It needs no OpenClaw ID sign-in, so it stays available
when the account session has expired. Neither is offered over the tunnel, and the Gateway
refuses an unlink that arrives over it (`not_local_operator`). An unlink is refused with
`binding_unpublished` while a move to new keys is not yet published: publish it first
(`openclaw id publish --code <link-code>`). With `--json` the command needs `--yes`, and
reports `discovery: "confirmed"`, `"local_only"`, `"pending"`, `"refused"` or `"unconfigured"` with the counts it
removed. If another unlink or link changes the claw while the warning is open, the unlink is
refused with `claw_changed`; run it again to see the new warning.

To link this computer again, use **Turn on remote access** with a new name: it becomes a new
claw.

## Publish

```bash
openclaw id publish
openclaw id publish --code <link-code>
```

Publishes the claw's descriptor and membership to Discovery now. The Gateway also retries on
its own. A link code from `https://claws.<loaderDomain>/link` is needed when the claw is not
registered at Discovery yet, or its replacement binding has not been published. If a restart
loses the held code or the code expires, use a fresh code from the same owner account.
