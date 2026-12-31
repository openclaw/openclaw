import { bytesToHex, type Bytes } from "../bytes.js";
import { libcruxSha256 } from "./libcrux-pin.js";
import type { softwareMlDsa87 } from "./software-ml-dsa.js";

type DeviceAlgorithm = Parameters<typeof softwareMlDsa87>[0];
export type LibcruxMlDsa87 = DeviceAlgorithm & {
  keygen(seed: Bytes): ReturnType<DeviceAlgorithm["keygen"]>;
};

export async function loadLibcruxMlDsa87(wasm: Bytes): Promise<LibcruxMlDsa87> {
  const bytes = Uint8Array.from(wasm);
  if (bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))) !== libcruxSha256) {
    throw new Error("Unexpected ML-DSA-87 module");
  }
  const module = await WebAssembly.compile(bytes);
  const random = Symbol("random");
  function run(
    operation: "keygen" | "sign" | "verify",
    inputs: (Bytes | typeof random)[],
    outputs: Bytes[],
    length = 0,
  ) {
    if (length > 0x7fffffff) {
      throw new RangeError("Message exceeds wasm32 allocation range");
    }
    const instance = new WebAssembly.Instance(module, {
      io: {
        read(slot: number, pointer: number, size: number) {
          const input = inputs[slot];
          const target = new Uint8Array(memory.buffer, pointer >>> 0, size);
          if (input === random && size === 32) {
            crypto.getRandomValues(target);
          } else if (input && input !== random && input.length === size) {
            target.set(input);
          } else {
            throw new Error("Invalid ML-DSA-87 input");
          }
        },
        write(slot: number, pointer: number, size: number) {
          const output = outputs[slot];
          if (!output || output.length !== size) {
            throw new Error("Invalid ML-DSA-87 output");
          }
          output.set(new Uint8Array(memory.buffer, pointer >>> 0, size));
        },
      },
    });
    const exportedMemory = instance.exports.memory;
    const execute = instance.exports[operation];
    if (!(exportedMemory instanceof WebAssembly.Memory) || typeof execute !== "function") {
      throw new Error("Invalid ML-DSA-87 module");
    }
    const memory = exportedMemory;
    try {
      return execute(length) === 1;
    } finally {
      new Uint8Array(memory.buffer).fill(0);
    }
  }
  return {
    keygen(...args: [] | [Bytes]) {
      const seed = args.length === 0 ? random : args[0];
      if (seed !== random && (!(seed instanceof Uint8Array) || seed.length !== 32)) {
        throw new Error("Expected 32-byte ML-DSA-87 seed");
      }
      const publicKey = new Uint8Array(2592);
      const secretKey = new Uint8Array(4896);
      try {
        run("keygen", [seed], [publicKey, secretKey]);
        return { publicKey, secretKey };
      } catch (error) {
        secretKey.fill(0);
        throw error;
      }
    },
    sign(message: Bytes, secretKey: Bytes) {
      const signature = new Uint8Array(4627);
      run("sign", [message, secretKey, random], [signature], message.length);
      return signature;
    },
    verify(signature: Bytes, message: Bytes, publicKey: Bytes) {
      return (
        signature.length === 4627 &&
        publicKey.length === 2592 &&
        run("verify", [message, publicKey, signature], [], message.length)
      );
    },
  };
}
