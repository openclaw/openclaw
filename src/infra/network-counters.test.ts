import { expect, it } from "vitest";
import { parseNetstatInterfaces, parseProcNetDev } from "./network-counters.js";

it("sums physical Linux interfaces from /proc/net/dev", () => {
  const text = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 649603633903 382519796    0    0    0     0          0         0 649603633903 382519796    0    0    0     0       0          0
enp6s0: 1589042434761 1388241333    0    0    0     0          0         0 1066558770054 1204627090    0    0    0     0       0          0
docker0: 5 1 0 0 0 0 0 0 7 1 0 0 0 0 0 0
tailscale0: 9 1 0 0 0 0 0 0 9 1 0 0 0 0 0 0
  wlan0: 100 1 0 0 0 0 0 0 200 1 0 0 0 0 0 0`;
  expect(parseProcNetDev(text)).toEqual({ rxBytes: 1589042434861, txBytes: 1066558770254 });
});

it("reads macOS link rows from the right so empty addresses do not shift columns", () => {
  const text = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                      578549807     0 1119437878108 578549807     0 1119437878108     0
lo0        16384 127           127.0.0.1       578549807     - 1119437878108 578549807     - 1119437878108     -
en0        1500  <Link#11>   aa:bb:cc:dd:ee:ff 1000     0 4000    2000     0 5000     0
en0        1500  192.168.1     192.168.1.2     1000     - 4000    2000     - 5000     -
en1*       1500  <Link#12>   aa:bb:cc:dd:ee:00 0     0 0    0     0 0     0
utun3      1380  <Link#20>                      10     0 70    10     0 90     0
en5        1500  <Link#13>                      1     0 30    1     0 40     0`;
  expect(parseNetstatInterfaces(text)).toEqual({ rxBytes: 4030, txBytes: 5040 });
});

it("reports nothing when no interfaces are listed", () => {
  expect(parseProcNetDev("header\nheader\n")).toBeUndefined();
  expect(parseNetstatInterfaces("Name Mtu\n")).toBeUndefined();
});
