---
summary: "Manage OpenClaw ID remote access: check status, upgrade, reset, move to new keys, or unlink"
read_when:
  - OpenClaw ID remote access is off because a key file is missing or replaced
  - You want to move a claw to new connection keys with its recovery kit
  - You want to take a claw off OpenClaw ID for good
title: "OpenClaw ID"
---

# `openclaw id`

Manage OpenClaw ID remote access to the Gateway on this computer. This is an
experimental Lab; see
[Remote access with OpenClaw ID](/concepts/experimental-features#make-a-claw-reachable).

Run these commands on the computer that runs the claw. `rebind`, `reset`, and
`unlink` are refused over remote access or another network.

## Common options

| Option            | Default | Description                                                |
| ----------------- | ------- | ---------------------------------------------------------- |
| `--url <url>`     | config  | Gateway WebSocket URL. It must be this computer's Gateway. |
| `--token <token>` | config  | Gateway token, if required.                                |
| `--timeout <ms>`  | `60000` | Request timeout in milliseconds.                           |
| `--json`          | off     | Print JSON.                                                |

## Status

```bash
openclaw id status
```

Shows whether remote access is on, the claw's address, its protocol version, and its
key fingerprints.

| Status               | What to do                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keys_missing`       | The key files are gone. Restore them under `<state dir>/openclaw-id/`, or [move to new keys](#move-to-new-keys).                                              |
| `key_mismatch`       | The key files are not the ones your devices trust. Do the same.                                                                                               |
| `binding_superseded` | Discovery, the OpenClaw ID directory, lists newer keys. You restored an old backup, or someone used your recovery kit. [Move to new keys](#move-to-new-keys). |
| `needs_link_code`    | New keys wait to be published. Run `openclaw id publish --code <link-code>`.                                                                                  |

Local access keeps working in all these cases.

If another copy of this claw is serving remote access, stop the Gateway on the old
computer. This copy takes over within 5 minutes.

## Upgrade remote access

Upgrade a v1 claw to v2 in the Control UI. **Do not unlink a v1 claw**: that retires
its name permanently. You cannot go back to v1 after the switch.

What changes:

- The address and local access stay.
- Every remote device must sign in and be approved again, and nodes must be paired
  again.
- The members you select keep their roles.
- You get a new recovery kit.

To upgrade:

1. Open the Control UI in a [supported browser](/web/control-ui#browser-requirements), on
   the Gateway computer or as an admin through a
   [personal sign-in](/concepts/experimental-features#turn-on-remote-access) such as
   Tailscale. An older browser may finish the upgrade but then can't connect to the claw's
   address. On another device, including a phone, the page must use HTTPS.
2. Choose **Upgrade remote access** in the sidebar or account menu. On a phone, open the
   sidebar first.
3. Choose the members to invite back, and check their roles.
4. Sign in with the OpenClaw ID that owns the claw, and save the new recovery kit.
5. Compare the address and kit ID with the downloaded file name. If either differs,
   cancel.
6. Confirm within two minutes. If the time runs out, choose **Sign in again** and
   keep the kit you saved.
7. If you upgraded through a personal sign-in, choose **Open your address** and connect
   that browser with the new kit. Approve and invite people there, in **Access**. If that
   browser can't connect, open the address in a supported browser, sign in, and choose
   **Use your recovery kit**.
8. Open the address on each device and sign in. Compare the codes before you approve
   each browser.
9. Review paused automations before you turn them back on, from the Gateway computer or an
   approved device. On the Gateway computer, assign roles to the remaining members in
   **Reconnect people**, which stays in the account menu.

You can cancel until the switch. If you see **Sign in to cancel**, sign in with the
owner account to discard the old attempt.

If the Control UI reports unconfirmed background work, reconnect the listed workers
and stop running processes, then start again. If remote access pauses during the
switch, check `openclaw id status`. If the upgrade is offered again, start over.

For a new claw, choose **Set up remote access** instead. If setup stops after you
confirm, reopen the Control UI and sign in again. Keep the kit you saved.

## Use a recovery kit

On a v2 claw, a recovery kit sets up a browser without waiting for approval.

If a browser loses its saved keys, open the claw's address in it, choose
**Use your recovery kit**, and sign in:

- The browser keeps its name and its place under **Your devices**.
- Its old keys stop working. Work it started continues, including replies in progress.
- If you cleared its website data, it's added as a new device instead. Remove the old one.
  At your device limit, remove it first.

If someone else used your kit, removing the device isn't enough, because the kit still
works. Open **Remote access → Something wrong?** for the steps, or:

- **Members:** get a new kit or turn yours off, then remove the device, or ask the owner to do
  both.
- **Owners:** [reset all remote access](#reset-all-remote-access).

## After you remove a device

On a v2 claw, a removed device can no longer connect, send, approve or stop anything. Work it
already started continues under the person's account until it ends, someone stops it, or that
person is removed. The same applies when a device expires or a kit replaces its keys. If the claw
ran tools on the removed computer, work that's using it may fail.

If you don't trust what the device started, check these from another device:

1. **Replies:** in **Sessions**, a spinning ring marks a chat that's working. Open each one and
   press the red stop button.
2. **Schedules:** open **Automations**, open each one you don't recognize, and switch **Active** off.
   This also stops its current run, but not background commands the run started. On a phone, open
   the menu to see the list.
3. **Commands:** above the session list, open **Filter & sort** and turn on **Show automation
   sessions**, so that you also see the chats of schedules. In each recent chat, open the **Panels**
   icon at the top right, then [**Processes**](/gateway/background-process#control-ui), and choose
   **Stop** next to anything that's running. If another tab opens instead, press **+** next to it
   and choose **Processes**. On a computer, **Stop** appears when you point at the command.

Work isn't labelled with the device that started it, so check all recent work.

## Reset all remote access

On a v2 claw, use **Reset remote access** in the Control UI account menu, or run:

```bash
openclaw id reset
openclaw id reset --status
openclaw id reset --cancel
```

<Warning>
A reset removes access for every OpenClaw ID device, including yours. All members, recovery kits, invites, approvals, and nodes become invalid. Automations that depend on them stop. The address, your data, and local access stay.
</Warning>

1. Review the impact and type the claw's address. `--yes` skips only the typing.
2. On another device, open the URL shown and sign in with the owner's OpenClaw ID.
3. Enter the code and compare the counts with those on this computer.
4. Save the new recovery kit and approve the reset.
5. Set up a device again with the new kit.
6. Open **Automations**, review the paused ones, and choose **Turn all back on**.
   Other members must rejoin and review their own.
7. After a theft, also [check commands that are still running](#check-commands-that-are-still-running).

`--status` checks once. Running `reset` again follows the current request.
`--cancel` works only before the reset starts to apply.

The exit code is `0` when complete, `1` on failure, and `2` when expired or
cancelled. `--json` requires `--yes` and prints one JSON line for each update.

## Move to new keys

Use this when a key file is lost or may have leaked, or after a move to a new
computer without the key files. You need the claw's recovery kit (`OCK1-…`). Without
it, the claw cannot be moved.

```bash
openclaw id rebind
openclaw id rebind --code <link-code> --kit-stdin --yes < kit.txt
openclaw id rebind --cancel
```

In the Control UI, the same action is **Move to new keys** in the account menu.

1. Get a link code from **Add a claw** at `https://claws.<loaderDomain>/link`,
   signed in with the owner's account. Codes last ten minutes.
2. Run the command and enter the code.
3. Enter the recovery kit at the hidden prompt.
4. Compare the old and new fingerprints and confirm.

Your devices, members, nodes, and invites stay. Connected devices reconnect by
themselves.

| Option              | Description                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------- |
| `--code <code>`     | Link code from your account.                                                                                    |
| `--kit-stdin`       | Read the recovery kit from standard input. It is never accepted as an argument.                                 |
| `--yes`             | Skip the confirmation. Requires `--kit-stdin` and `--code`.                                                     |
| `--binding-seq <n>` | Use only when the published keys cannot be read or verified. Give a number above every binding number you know. |
| `--cancel`          | Delete the keys prepared by a move you did not finish.                                                          |

Exit code `2` means that the keys **have moved**, but remote access could not restart
or the result could not be confirmed. JSON then has `moved: true`,
`published: null`, and `followUpError` or `publicationError`. Run
`openclaw id status` and follow its advice. Do not run `rebind` again: that would
move to new keys once more.

If status says that the new keys wait for a link code, run
`openclaw id publish --code <link-code>`.

If you did not restore a backup but status lists newer keys, someone may have your
recovery kit. Run `openclaw id rebind` now. If that fails because your account is
also compromised, link this computer again as a new claw. After any leak, also check
**Your devices** and **People**.

## Check commands that are still running

When you reset or unlink a v2 claw, OpenClaw stops the background commands that remote access
started. It can't always tell who started a command, for example when an automation started it
and the Gateway has restarted since. It leaves those running, because they could be yours, and the
Control UI shows how many there are. If it says that OpenClaw couldn't check, restart the Gateway
first.

Commands on paired computers and cloud workers aren't stopped selectively or counted. If you used
any, check their chats too.

To check them, open the Control UI on the computer that runs the claw:

1. Above the session list, open **Filter & sort** and turn on **Show automation sessions**.
2. In each recent chat, open the **Panels** icon at the top right, then
   [**Processes**](/gateway/background-process#control-ui). If another tab opens instead, press
   **+** next to it and choose **Processes**.
3. Choose **Stop** next to anything you don't trust. On a computer, **Stop** appears when you point
   at the command.

The Gateway log also lists the counted commands, with the terminal command that stops each.

## Unlink

On a v2 claw, choose **Unlink** in your OpenClaw ID account, sign in again, and
confirm the address. This works even if you lost the computer or the kit.
`openclaw id unlink` prints the link.

All members, devices, and nodes lose access. Local data, settings, and automations
stay, but automations that need remote access stop. You can set up remote access
again with the same address; then invite people and pair nodes again.
After a theft, also [check commands that are still running](#check-commands-that-are-still-running).

### Unlink a v1 claw

```bash
openclaw id unlink
openclaw id unlink --yes
```

<Warning>
Unlinking a v1 claw retires its name for good. No account can use it again, including yours. To keep the name, upgrade to v2 instead.
</Warning>

The command shows how many people and devices lose access and asks you to confirm.
`--yes` skips the question. Local access and data stay. In the Control UI, use
**Unlink from OpenClaw ID** in the account menu.

If Discovery cannot be reached, the claw is unlinked on this computer at once and the
rest is sent later. Status shows `Unlink pending` until then, or `Unlink refused`
with a reason.

With `--json`, `--yes` is required. `discovery` in the result is `"confirmed"`,
`"local_only"` (never registered, so nothing to retire), `"pending"`, `"refused"`,
or `"unconfigured"`.

| Error                 | Fix                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------- |
| `not_local_operator`  | Run the command on the claw's own computer.                                                 |
| `binding_unpublished` | A move to new keys is unfinished. Run `openclaw id publish --code <link-code>` first.       |
| `claw_changed`        | The claw changed while you were confirming. Run the command again and read the new warning. |

To use OpenClaw ID on this computer again, [set up remote access](/concepts/experimental-features#turn-on-remote-access)
and pick a new name.

## Publish

```bash
openclaw id publish
openclaw id publish --code <link-code>
```

Sends the claw's current details and members to Discovery now. The Gateway also does
this by itself. A link code from `https://claws.<loaderDomain>/link` is needed only
when the claw is not registered yet or its new keys are not published.

## Related

- [Remote access with OpenClaw ID](/concepts/experimental-features#make-a-claw-reachable)
- [CLI reference](/cli)
