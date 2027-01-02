const initial = new Uint32Array(624);
initial[0] = 19650218;
const mix = (x: number, factor: number) => Math.imul(x ^ (x >>> 30), factor);
for (let i = 1; i < initial.length; i++) {
  initial[i] = mix(initial[i - 1]!, 1812433253) + i;
}

export function createFixtureRandomBytes(seed: number) {
  if (seed >>> 0 !== seed) {
    throw new RangeError("Expected an unsigned 32-bit fixture seed");
  }
  const state = initial.slice();
  let index = 1;
  for (let step = 0; step < 2 * state.length - 1; step++) {
    const seeding = step < state.length;
    state[index] =
      (state[index]! ^ mix(state[index - 1]!, seeding ? 1664525 : 1566083941)) +
      (seeding ? seed : -index);
    if (++index === state.length) {
      state[0] = state.at(-1)!;
      index = 1;
    }
  }
  state[0] = 0x80000000;
  index = 0;
  return (size: number) => {
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size; offset += 4) {
      const next = index + 1 === state.length ? 0 : index + 1;
      const tap = index + 397;
      const bits = (state[index]! & 0x80000000) | (state[next]! & 0x7fffffff);
      let word =
        state[tap < state.length ? tap : tap - state.length]! ^
        (bits >>> 1) ^
        (bits & 1 ? 0x9908b0df : 0);
      state[index] = word;
      index = next;
      word ^= word >>> 11;
      word ^= (word << 7) & 0x9d2c5680;
      word ^= (word << 15) & 0xefc60000;
      const value = (word ^ (word >>> 18)) >>> 0;
      const remaining = size - offset;
      if (remaining >= 4) {
        bytes.writeUInt32LE(value, offset);
      } else {
        bytes.writeUIntLE(value >>> (8 * (4 - remaining)), offset, remaining);
      }
    }
    return bytes;
  };
}
