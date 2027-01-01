---
summary: "Add your devices, invite people, approve requests, and remove access on the Remote access page"
read_when:
  - You want to add a phone or computer to your claw
  - You want to invite someone or approve their request
  - You lost a device, or someone else has your recovery kit
title: "Remote access page"
---

The **Remote access** page shows who and what can reach your claw through [OpenClaw ID](/concepts/experimental-features#openclaw-id-remote-access). Open it from the sidebar's Users section, or at `/access`.

This page describes v2 claws. A v1 claw keeps its older page until you [upgrade it](/cli/id#upgrade-remote-access). There, owners manage people on one long page, and members see only their role.

![Remote access on a computer, with the list on the left and one device's details on the right](/images/remote-access-desktop.png)

On a computer, details open beside the list. On a phone, they open as their own screen, and **Back** returns to the list.

Owners see everything here. Members see their own devices and recovery kit.

## Approve a request

**Waiting for you** appears only when someone or something is waiting.

1. Choose **Review**.
2. Compare the code with the one on the other screen. For a person you invited, ask them to read it out.
3. Approve only if the codes match. If they don't, choose **Deny**.

If this page isn't showing a new join request, such as when you have someone's details open on a phone, a window tells you about it.

## Add a device

1. Next to **Your devices**, choose **Add**.
2. On the new device, open the address shown, or scan the QR code.
3. Choose **Approve with a code instead** and sign in with the same OpenClaw ID. If it asks who should approve, choose **Use another of my devices**.
4. Approve it here.

Owners can also add a computer that runs tools for the claw. You aren't signed in on that computer. See [Nodes](/nodes).

## Invite someone

![Inviting someone on a phone: their email, then what they can do](/images/remote-access-invite.png)

1. Next to **People**, choose **Invite**.
2. Enter the email of their OpenClaw ID and choose what they can do. The role with the least access that can still see conversations is already selected.
3. If they already use this claw another way, choose them under **Do they already use this claw?**
4. Choose **Create invite link** and send them the link. Copy it right away. You can't get it back after you choose **Done**, invite someone else, leave the page or lose the connection. It works for 7 days.
5. When they open it, [approve their request](#approve-a-request).

To cancel an invite nobody has used, choose it under **People**. For what each role allows, see [Member roles](/concepts/experimental-features#member-roles).

## Change or remove someone's access

Choose the person under **People** to change their role, see their devices, turn off their recovery kit, or remove them.

Removing someone signs out their devices right away and stops what they're running. Some background commands may take longer or keep running. See [how to find and stop them](/gateway/background-process#durable-processes). Finished work and conversations stay. They need an invite to come back.

## Remove a device

Choose the device, then **Remove this device**. It's signed out right away and can't start, stop or approve anything. What it already started isn't stopped and runs under that person's account: [check it and stop what you don't trust](/cli/id#after-you-remove-a-device). If your claw ran tools on that computer, work that's using it may fail. Conversations stay. Devices it approved are removed too, and the page names them first.

You can't remove:

- the device you're using. Open this page on another one.
- a device that approved the one you're using.
- your last device. Add another one first.

## If something is wrong

Choose **Something wrong?** for the steps in the right order when you:

- lost a device
- think someone has your recovery kit
- see a device you don't recognize

Removing a device doesn't stop a recovery kit that was on it. Members can get a new kit or turn theirs off. Owners need to [reset remote access](/cli/id#reset-all-remote-access), which signs everyone out.

## Related

- [Remote access with OpenClaw ID](/concepts/experimental-features#openclaw-id-remote-access)
- [OpenClaw ID commands](/cli/id)
- [Notifications](/web/notifications)
