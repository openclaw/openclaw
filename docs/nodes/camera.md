---
summary: "Camera capture and macOS physical PTZ control on paired nodes"
read_when:
  - Adding or modifying camera capture on node platforms
  - Controlling a USB camera's physical pan, tilt, or zoom on macOS
  - Extending agent-accessible MEDIA temp-file workflows
title: "Camera capture"
---

Agents can take a photo (`jpg`) or a short video clip (`mp4`, with optional audio) on paired **iOS**, **Android**, **macOS**, and **Linux** nodes. On macOS, they can also pan, tilt, and zoom supported USB cameras. Each platform has its own setting that allows camera use.

Photos and clips also need `camera.snap` and `camera.clip` in `gateway.nodes.commands.allow`. See [Command policy](/nodes/command-policy#command-policy).

A request with an unknown `deviceId` fails instead of using another camera. IDs change when cameras reconnect; run `camera.list` to refresh them.

## iOS node

### iOS user setting

- iOS Settings tab → **Camera** → **Allow Camera** (`camera.enabled`).
  - Default: **on**.
  - When off: `camera.*` commands return `CAMERA_DISABLED`.

### iOS commands (via Gateway `node.invoke`)

- `camera.list`
  - Response payload: `devices` — array of `{ id, name, position, deviceType }`.

- `camera.snap`
  - Params:
    - `facing`: `front|back` (default: `front`)
    - `maxWidth`: number (optional; default `1600`)
    - `quality`: `0..1` (optional; default `0.9`, clamped to `[0.05, 1.0]`)
    - `format`: `jpg` (the only supported value)
    - `delayMs`: number (optional; default `0`, maximum `10000`)
    - `deviceId`: string (optional; from `camera.list`)
  - Response payload: `format: "jpg"`, `base64`, `width`, `height`.
  - Photos are recompressed to keep the base64-encoded payload under 5MB.

- `camera.clip`
  - Params:
    - `facing`: `front|back` (default: `front`)
    - `durationMs`: number (default `3000`, clamped to `[250, 60000]`)
    - `includeAudio`: boolean (default `true`)
    - `format`: `mp4` (the only supported value)
    - `deviceId`: string (optional; from `camera.list`)
  - Response payload: `format: "mp4"`, `base64`, `durationMs`, `hasAudio`.

### iOS foreground requirement

The iOS node only allows `camera.*` commands in the **foreground**. Background invocations return `NODE_BACKGROUND_UNAVAILABLE`.

### CLI helper

The CLI helper writes decoded media to a temp file and prints the saved path.

```bash
openclaw nodes camera snap --node <id>                 # default: one node-selected photo
openclaw nodes camera snap --node <id> --facing front
openclaw nodes camera snap --node <id> --facing both   # front then back (2 saved paths)
openclaw nodes camera clip --node <id> --duration 10s
openclaw nodes camera clip --node <id> --no-audio
```

`--duration` accepts a bare number of milliseconds (`3000`) or a unit suffix
(`10s`, `1m`, `1h30m`). It defaults to `3000` (3 seconds).

Without `--facing`, the node picks one camera. `--facing both` cannot be combined with `--device-id`. Linux ignores `--facing`. Files go to the OS temp directory.

## Android node

### Android user setting

- Android Settings sheet → **Camera** → **Allow Camera** (`camera.enabled`).
  - Default: **off**.
  - When off: `camera.*` commands return `CAMERA_DISABLED: enable Camera in Settings`.

### Permissions

- `CAMERA` is required for both `camera.snap` and `camera.clip`; missing/denied permission returns `CAMERA_PERMISSION_REQUIRED`.
- `RECORD_AUDIO` is required for `camera.clip` when `includeAudio` is `true`; missing/denied permission returns `MIC_PERMISSION_REQUIRED`.

The app prompts for runtime permissions when possible.

### Android foreground requirement

The Android node only allows `camera.*` commands in the **foreground**. Background invocations return `NODE_BACKGROUND_UNAVAILABLE: command requires foreground`.

### Android commands (via Gateway `node.invoke`)

- `camera.list`
  - Response payload: `devices` — array of `{ id, name, position, deviceType }`.

- `camera.snap`
  - Params: `facing` (`front|back`, default `front`), `quality` (default `0.95`, clamped to `[0.1, 1.0]`), `maxWidth` (default `1600`), `deviceId` (optional; unknown id fails with `INVALID_REQUEST`).
  - Response payload: `format: "jpg"`, `base64`, `width`, `height`.
  - Photos are recompressed to keep base64 under 5MB.

- `camera.clip`
  - Params: `facing` (default `front`), `durationMs` (default `3000`, clamped to `[200, 60000]`), `includeAudio` (default `true`), `deviceId` (optional).
  - Response payload: `format: "mp4"`, `base64`, `durationMs`, `hasAudio`.
  - Clips are limited to 18MB of MP4. Larger clips fail with `PAYLOAD_TOO_LARGE`; reduce `durationMs` and retry.

## macOS app

### macOS user setting

- **Settings → General → Allow Camera** (`openclaw.cameraEnabled`).
  - Default: **off**.
  - When off: camera requests return `CAMERA_DISABLED: enable Camera in Settings`.

### CLI helper (node invoke)

```bash
openclaw nodes camera list --node <id>                     # list camera ids
openclaw nodes camera snap --node <id>                     # prints saved path
openclaw nodes camera snap --node <id> --max-width 1280
openclaw nodes camera snap --node <id> --delay-ms 2000
openclaw nodes camera snap --node <id> --device-id <id>
openclaw nodes camera clip --node <id> --duration 10s       # prints saved path
openclaw nodes camera clip --node <id> --device-id <id>
openclaw nodes camera clip --node <id> --no-audio
```

- Photos default to `maxWidth=1600` and are recompressed to keep base64 under 5MB.
- `camera.snap` waits `delayMs` (default `2000`, maximum `10000`) before capturing.
- Clips above about 18.75 MiB of MP4 fail with `UNAVAILABLE: camera.clip payload too large; reduce durationMs`.

### macOS physical PTZ

PTZ physically moves USB cameras that have standard UVC absolute pan/tilt or zoom controls. It uses the same **Allow Camera** setting and works only on macOS. Always pass a `deviceId` from `camera.list`.

- `camera.ptz.status` reads the current position without moving the camera. Request: `{ "deviceId": "<camera-id>" }`.
  - The response lists the `pan`, `tilt`, and `zoom` axes that the camera supports. Pan and tilt are in degrees; zoom is a percentage.
  - Each axis reports `current`, `min`, `max`, `step`, `unit`, `canSet`, and `canMove`, plus `default` when the camera has one.
  - `canHome` is true only when every axis has a default.
- `camera.ptz.control` moves the camera. Its operations are:
  - `{ "deviceId": "<camera-id>", "operation": "set", "target": { "panDegrees": 10, "tiltDegrees": -5, "zoomPercent": 40 } }`
  - `{ "deviceId": "<camera-id>", "operation": "move", "delta": { "panDegrees": 2, "zoomPercent": -5 } }`
  - `{ "deviceId": "<camera-id>", "operation": "home" }`

`set` and `move` need at least one axis; other axes stay as they are. Values are adjusted to the camera's range. The response returns the new `state` and lists adjusted fields in `adjusted`.

| Error                         | Meaning                                                                                                     |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `CAMERA_PTZ_UNSUPPORTED`      | `home` is not available because `canHome` is false. The camera did not move.                                |
| `CAMERA_PTZ_AXIS_UNSUPPORTED` | The camera does not have that axis.                                                                         |
| `CAMERA_PTZ_PARTIAL`          | Only part of the move worked. The error reports what changed. Run `camera.ptz.status` before you try again. |

Both commands turn on the camera privacy light briefly, even `camera.ptz.status`. No frames are kept. If positions drift, turn off AI framing or tracking on the camera.

`camera.ptz.control` is a dangerous command. Allow it first:

```json5
{
  gateway: {
    nodes: {
      commands: { allow: ["camera.ptz.control"] },
    },
  },
}
```

When the Mac reconnects, run `openclaw nodes pending`, then `openclaw nodes approve <requestId>`.

In the agent `nodes` tool, use `action: "camera_ptz"`, the selected Mac node, `deviceId`, and `ptzOperation: "status" | "set" | "move" | "home"`. Axis inputs are `panDegrees`, `tiltDegrees`, and `zoomPercent`.

## Linux node host

The bundled Linux Node plugin adds camera capture to `openclaw node`, including on headless hosts. It is off by default. Turn it on, then restart the node service:

```json5
{
  plugins: {
    entries: {
      "linux-node": {
        config: {
          camera: { enabled: true },
        },
      },
    },
  },
}
```

Requirements:

- FFmpeg with V4L2 input, `libx264`, and AAC support
- a `/dev/video*` device readable by the node-service user; on common distributions, add that user to the `video` group
- for clips with the default `includeAudio: true`, a working PulseAudio server or PipeWire PulseAudio compatibility layer with a default source

Device `position` is always `unknown`, so use `deviceId` when a host has several cameras. `camera.clip` records microphone audio; there is no separate microphone command.

`CAMERA_UNAVAILABLE` means FFmpeg lacks the required input or encoders. `PAYLOAD_TOO_LARGE` means the capture is above 25MB of base64.

<a id="safety-+-practical-limits" />

## macOS screen video (OS-level)

To record the _screen_ instead of a camera:

```bash
openclaw nodes screen record --node <id> --duration 10s --fps 15   # prints saved path
```

Requires macOS **Screen Recording** permission (TCC).

## Related

- [Image and media support](/nodes/images)
- [Media understanding](/nodes/media-understanding)
- [Location command](/nodes/location-command)
- [Computer use](/nodes/computer-use)
- [Node troubleshooting](/nodes/troubleshooting)
- [Nodes overview](/nodes)
