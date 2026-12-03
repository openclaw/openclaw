// Control-plane audit identity: a loopback client has no address to name, so a
// local CLI reports its own process and the audit line must carry it verbatim.
import { describe, expect, test } from "vitest";
import { formatControlPlaneActor, resolveControlPlaneActor } from "./control-plane-audit.js";

describe("control-plane-audit", () => {
  const cliProcess = { pid: 4321, uid: 1000, tty: "/dev/pts/3" };

  test("a local CLI connect names the writing process", () => {
    const client = {
      connId: "conn-1",
      clientIp: undefined,
      internal: { isLocalClient: true },
      connect: {
        client: {
          id: "cli",
          instanceId: "4f0c2a9e-3d1b-4c7e-9a55-2b8f6d0c1e77",
          process: cliProcess,
        },
      },
    } as never;

    expect(resolveControlPlaneActor(client)).toEqual({
      actor: "cli",
      deviceId: "unknown-device",
      clientIp: "unknown-ip",
      connId: "conn-1",
      process: cliProcess,
      instanceId: "4f0c2a9e-3d1b-4c7e-9a55-2b8f6d0c1e77",
    });
    expect(formatControlPlaneActor(resolveControlPlaneActor(client))).toBe(
      "actor=cli device=unknown-device ip=unknown-ip conn=conn-1 pid=4321 uid=1000 tty=/dev/pts/3 instance=4f0c2a9e-3d1b-4c7e-9a55-2b8f6d0c1e77",
    );
  });

  test("a client without process facts keeps the shorter line", () => {
    const client = {
      connId: "conn-2",
      clientIp: "203.0.113.5",
      internal: { isLocalClient: true },
      connect: { client: { id: "control-ui" }, device: { id: "dev-9" } },
    } as never;

    expect(formatControlPlaneActor(resolveControlPlaneActor(client))).toBe(
      "actor=control-ui device=dev-9 ip=203.0.113.5 conn=conn-2",
    );
  });

  test("a remote client's claimed process facts are not printed", () => {
    const client = {
      connId: "conn-3",
      clientIp: "203.0.113.5",
      connect: { client: { id: "cli", instanceId: "remote-instance", process: cliProcess } },
    } as never;

    expect(formatControlPlaneActor(resolveControlPlaneActor(client))).toBe(
      "actor=cli device=unknown-device ip=203.0.113.5 conn=conn-3",
    );
  });

  test("platforms without uid or tty still report the pid", () => {
    const client = {
      connId: "conn-4",
      internal: { isLocalClient: true },
      connect: { client: { id: "cli", process: { pid: 77 } } },
    } as never;

    expect(formatControlPlaneActor(resolveControlPlaneActor(client))).toBe(
      "actor=cli device=unknown-device ip=unknown-ip conn=conn-4 pid=77",
    );
  });

  test("a reported tty cannot inject extra log fields", () => {
    const client = {
      connId: "conn-5",
      internal: { isLocalClient: true },
      connect: { client: { id: "cli", process: { pid: 8, tty: "/dev/pts/3 extra=1" } } },
    } as never;

    expect(formatControlPlaneActor(resolveControlPlaneActor(client))).toBe(
      "actor=cli device=unknown-device ip=unknown-ip conn=conn-5 pid=8 tty=/dev/pts/3_extra=1",
    );
  });
});
