# Libcrux ML-DSA-87

`ml-dsa-87.wasm` is libcrux-ml-dsa 0.0.13 (Apache-2.0) behind the small bridge in `bridge.rs`.
Browsers without native ML-DSA-87 use it. This package owns the source, the module and its
SHA-256 pin in `src/v2/libcrux-pin.ts`; consumers use these files instead of keeping their own.

`loadLibcruxMlDsa87(bytes)` checks a private copy of the module against the pin before
compiling it. Pass the result to `softwareRecoveryMlDsa87` or `softwareMlDsa87`. A wrong hash
stops the operation. Never fall back to another signature.

Each call uses a fresh instance and clears its linear memory. Signing uses WebCrypto randomness
and an empty context. This doesn't guarantee that the browser erases every copy, and it isn't
a side-channel guarantee. No independent review of this WebAssembly build is recorded.

## Rebuild

You need rustup and Node 26. In this directory:

```sh
cargo fetch --locked
node build.mjs
git diff --exit-code ml-dsa-87.wasm
```

`rust-toolchain.toml` selects Rust 1.99.1. Unset `RUSTUP_TOOLCHAIN` if it selects another version.
The build replaces the module only when the result matches the pin. To change the pin, compare
independent builds from two checkouts with different Cargo homes, check the
[advisories](https://rustsec.org/packages/libcrux-ml-dsa.html) and run
`src/v2/libcrux-ml-dsa.test.ts`. Never take a new pin from a downloaded module.
