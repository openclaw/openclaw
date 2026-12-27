---
summary: "Location command for nodes, platform permission modes, and Linux GeoClue setup"
read_when:
  - Adding location node support or permissions UI
  - Designing Android location permissions or foreground behavior
title: "Location command"
---

<a id="tldr" />

Agents can read a node's location with `location.get`. It is off by default. Turn it on in the app's settings.

## Settings model

| Setting                   | Values                        |
| ------------------------- | ----------------------------- |
| `location.enabledMode`    | `off`, `whileUsing`, `always` |
| `location.preciseEnabled` | `true`, `false`               |

The operating system makes the final decision. If it grants less than you asked for, the app shows the level you actually have.

On Android:

- **Always** exists only in the third-party build, not in the Play build. It also needs the **Allow all the time** permission in the Android app settings.
- With Precise Location off, shared positions are blurred to a 2 km grid, without altitude, speed, or direction. Locations that were already shared are not changed.

On macOS, turning Precise Location off rounds shared positions to a fixed grid of about 2 km, without altitude, speed, or direction, whatever accuracy the request asks for.

## Permissions mapping (node.permissions)

The macOS node reports `location` in the `permissions` map of `node.list` and `node.describe`. iOS and Android may omit it.

## Command: `location.get`

Use `node.invoke`, or the CLI:

```bash
openclaw nodes location get --node <idOrNameOrIp>
openclaw nodes location get --node <idOrNameOrIp> --accuracy precise --max-age 15000 --location-timeout 10000
```

Params:

```json
{
  "timeoutMs": 10000,
  "maxAgeMs": 15000,
  "desiredAccuracy": "coarse|balanced|precise"
}
```

The matching CLI flags are `--location-timeout`, `--max-age`, and `--accuracy`.

Response payload:

```json
{
  "lat": 48.20849,
  "lon": 16.37208,
  "accuracyMeters": 12.5,
  "altitudeMeters": 182.0,
  "speedMps": 0.0,
  "headingDeg": 270.0,
  "timestamp": "2026-01-03T12:34:56.000Z",
  "isPrecise": true,
  "source": "gps|wifi|cell|unknown"
}
```

Errors (stable codes):

- `LOCATION_DISABLED`: selector is off.
- `LOCATION_PERMISSION_REQUIRED`: permission missing for requested mode.
- `LOCATION_BACKGROUND_UNAVAILABLE`: app is backgrounded but only While Using is granted.
- `LOCATION_TIMEOUT`: no fix in time.
- `LOCATION_UNAVAILABLE`: system failure or no providers.

## Background behavior

On Android, `location.get` works in the background only with **Always**. The node's notification then shows `Location: Always`. Other platforms may differ.

## Linux node host

The bundled Linux Node plugin adds `location.get` to `openclaw node`, including on headless hosts. It is off by default. Turn it on, then restart the node service:

```json5
{
  plugins: {
    entries: {
      "linux-node": {
        config: {
          location: { enabled: true },
        },
      },
    },
  },
}
```

Install GeoClue2 and its `where-am-i` demo (`geoclue-2-demo` on Debian and Ubuntu). The host's GeoClue policy must allow the node's service user.

On Linux, `source` is always `unknown`, and `isPrecise` is true only when the accuracy is 100 meters or better.

## Model/tooling integration

Agents use the `location_get` action of the `nodes` tool and must name a node. `locationTimeoutMs` sets how long to wait for a location.

## Related

- [Nodes overview](/nodes)
- [Channel location parsing](/channels/location)
- [Camera capture](/nodes/camera)
- [Talk mode](/nodes/talk)
- [Node troubleshooting](/nodes/troubleshooting)
