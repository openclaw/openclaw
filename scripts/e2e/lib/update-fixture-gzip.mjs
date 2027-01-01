import { pipeline } from "node:stream/promises";
import { createGzip, createGunzip } from "node:zlib";

const chunkSize = 256 * 1024;
const filter =
  process.argv[2] === "-d"
    ? createGunzip({ chunkSize })
    : createGzip({ level: 1, memLevel: 9, chunkSize });
await pipeline(process.stdin, filter, process.stdout);
