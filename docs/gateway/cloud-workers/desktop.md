---
summary: "Watch or control a desktop-capable cloud worker from the Control UI"
title: "Cloud device desktop"
read_when: "You want to observe or drive a cloud worker's desktop, or you are enabling the desktop lab."
---

View or control a cloud worker's desktop in the Control UI, or ask the agent to open an app there and show you.

## Desktop (interactive)

An admin can watch or control the desktop. To turn it on:

1. Enable the **Cloud device desktop** lab. It applies without a restart.
2. Set `settings.desktop: true` on a Crabbox profile.
3. Start a new session on that profile. An existing machine does not gain a desktop; stop it and create a new one.
4. Open **Desktop** from the session.

| Operating system | Requirements                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------ |
| Linux            | None. This is the only system that supports warm images.                                         |
| Native Windows   | Use `windows/normal` and a [prepared image](#native-windows-prerequisites). WSL2 has no desktop. |
| macOS            | A [prepared image](#macos-image-prerequisites).                                                  |

Direct AWS and Azure profiles work. AWS, Azure, and Hetzner also work through a coordinator that supports the desktop. Direct Hetzner does not.

The desktop is never exposed to the internet. It has a browser and a terminal. You do not enter the worker's password.

- If the screen does not appear within 30 seconds, choose **Reconnect**.
- When someone else takes control, your viewer becomes view-only and shows their name.
- Turning off the lab closes viewers. Workers and their apps keep running.

To let the agent control the desktop, see [Desktop and computer control](/gateway/cloud-sessions#desktop-and-computer-control).

## Ask the agent to open an app

With a Crabbox profile configured, ask **"Open this in Crabbox and show me."** The agent attaches a temporary machine to the conversation, runs the app there, and opens it in the side panel. Your session's own workspace does not move.

- **Native app:** needs a profile with `settings.desktop: true` for that operating system, and the desktop lab. The Desktop panel opens.
- **Web app:** the agent starts a server and opens a [portal](/gateway/portals). The worker's own browser has separate cookies from your portal view.

What to expect:

- The machine starts without your files. The agent copies what it needs.
- Later requests in the conversation reuse the same machine. Closing the panel leaves apps running.
- Ask the agent to stop one app or the whole machine when you finish.
- The machine is disposable. Save outputs before you stop it or before its [lease ends](/gateway/cloud-workers#lease-lifetime).
- This is not available in sandboxed sessions.
- Remote commands follow the conversation's `exec` and `process` policy. An executable allowlist with approval disabled blocks them.

If stopping a machine fails, OpenClaw retries for up to an hour, then shows an error with the lease ID. Check it with `crabbox inspect --id <lease> --json`, run `crabbox stop <lease>` if needed, then choose Stop again. A 404 from Crabbox does not prove that the machine is gone.

## Desktop size

You can also open a worker's desktop from **Systems** in the sidebar.

| Desktop size      | Effect                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------- |
| **Fit** (default) | Scales the picture to your viewer.                                                                       |
| **Actual**        | Shows the picture at full size.                                                                          |
| **Match**         | Changes the worker's resolution to match your viewer. Needs control and a Linux desktop that can resize. |

If an older Linux worker does not offer **Match**, update Crabbox and create a new worker.

<a id="native-desktops" />

## macOS image prerequisites

Prepare an image with macOS 15 or later:

1. Build the worker app from a source checkout on macOS:

   ```bash
   OPENCLAW_MAC_CLOUD_WORKER_HOST=1 scripts/package-mac-app.sh
   ```

2. Install `dist/OpenClawCloudWorker.app` as `/Applications/OpenClawCloudWorker.app`. It must be signed with a Developer ID Application identity. The ordinary OpenClaw app does not work here.
3. Grant **OpenClaw Cloud Worker** Accessibility and Screen Recording access for the worker account.
4. Install Google Chrome, and sign in to an unlocked desktop.
5. Keep passwordless `sudo` enabled for the worker account.

If the desktop locks or becomes unavailable, fix the image and create a new worker.

<Warning>
Any process running as the worker account can use its desktop. Desktop and tool settings do not sandbox shell code. Use a separate account or image if you need isolation. See the [trust model](/nodes/computer-use#trust-model).
</Warning>

AWS macOS needs an available EC2 Mac Dedicated Host and On-Demand allocation. Configure the image and host in Crabbox on the Gateway host. See [Crabbox provider support](/gateway/cloud-workers#crabbox-provider-support).

## Native Windows prerequisites

- Use a managed Windows desktop image with Crabbox's **CrabboxDesktopLauncher** service and an active desktop for the worker account.
- Permit TightVNC application mode.
- For workspaces with symbolic links, turn on Windows Developer Mode or grant the **Create symbolic links** privilege.
- See also [Windows runtime prerequisites](/gateway/cloud-workers/setup-and-bundle-installation#native-windows-prerequisites).

You cannot sign in, send Ctrl+Alt+Delete, or control secure desktop prompts. If the Windows session ends, create a new worker.

## Before you downgrade OpenClaw

Stop every desktop worker and attached machine first, and wait until the release is confirmed. Closing the viewer is not enough. Older versions may not read the desktop records, and do not clean up attached machines. If you already downgraded, return to the newer version to stop them. See [conversation environment storage](/reference/database-schemas/layout#conversation-environments).

## Related

- [Cloud workers](/gateway/cloud-workers)
- [Computer use](/nodes/computer-use)
- [Portals](/gateway/portals)
