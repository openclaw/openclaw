#!/usr/bin/env bash
set -euo pipefail

node_version="24.22.1"
pnpm_spec="pnpm@12.15.0+sha512.b3951d6d6ff4a9f13dc7cf56cd28d2b8eb37dbcc9c68e52e1e1191873ea9f82a017287ab50baadc5ccc494f036c67c0e47eb13608c2fa36f47711b61ea128e61"
# Keep exact formerly trusted pins so older contributor heads remain verifiable.
historical_pnpm_specs=(
  "pnpm@12.12.1+sha512.b7f98934c0b1f29a65f5da52f2d7f994e7faad573ffdddea1497fb4dcb5aec051590ee7c7d95a38172b4bfae103a5b83edf2ee866e11731c2cafa96063610ac5"
  "pnpm@12.11.1+sha512.5b0e3288239a7ea4155d2094f547066e122a1376b3cd785a680c9112e116913e64aaaecf20dd83cc34030fa67013f5c5511f9cf430dd8384188b4c60b8a2ad1e"
  "pnpm@12.10.1+sha512.ba40a37eb1a370d60fea8c4cf1d364c13bcccef518e98ad2bcee954f539d38da37458e58261a3fa55e06523450ea0ffff9f497b135be41f2c15c1642bacace6c"
  "pnpm@12.9.0+sha512.8f64efa0b792986ca98ae568791bcd7722807e274c4f0c1d9853c62116495c584119db98762a2a5343b1684d361b9ae26fdd16d551666d7635346d3fae830ddd"
  "pnpm@12.7.0+sha512.9c56477e360068d6e9dca6a92efb4e46b3dc5a52fcebf3d84d78b9736c0ded589a561621a52f68219a7a39facc63cdc079c3226ef9c9d5f02b79f74e69a807b6"
  "pnpm@12.5.1+sha512.e3f305bc784a2bc89f5ad3b6138889470fae8d2af5f36b61216ec91c2c3d64089775f9de38aac331044ea40f245cb0d5666392dfdf65824e1907ef6a2c62de5f"
  "pnpm@12.5.0+sha512.9cdbaa34ffacae1768635ac0d23e94db6201c7d59bf3da236b23d67c8f6b794d1dab323bcd5bcc51b55c8cafbf6f19a24e4aa61d6ab7772aa3b5cc85e325dc4d"
  "pnpm@12.4.2+sha512.08adc6613180275c7c9edada39dcf08c9c61ad4e7eaf330a4f3461f102b0f907423454d117f98e72d47fef0616070644d7bffc973a6a57f5090a6d7c368b07c9"
  "pnpm@12.4.0+sha512.37536c26ed40ab4134b6511e09f6b27f3ebb45687468f2406ca3805279a4e5ca158c1931350ad9774d6ab2108d71b3dbaeb39943159294375e4d053e8e05685c"
  "pnpm@12.3.4+sha512.961aa41fb077da3a04a441d9f8e15ebc0c96da8ef710b2eb67bf9ee7cb0610eabd48f1fd85f51cffe73846785fa0f87c56a3a872a1d893f8446741b5cce45457"
  "pnpm@12.1.0+sha512.d9b8276d97f6ec86e49815877f91ee9f63cee61f2063b304e43b6dab8fa07ce8a9afd46d2facd39f921e6a9d06b3c75a81349c7b888c2d22886bae0229901037"
)

if [[ $# -lt 2 ]]; then
  echo "usage: $0 <expected-head-sha> <command> [args...]" >&2
  exit 2
fi
expected_head_sha="$1"
shift
unset NODE_OPTIONS NODE_PATH COREPACK_NPM_REGISTRY COREPACK_INTEGRITY_KEYS COREPACK_ENV_FILE
export COREPACK_ENV_FILE=0

imds_token="$(
  /usr/bin/curl -fsS --connect-timeout 2 --max-time 5 -X PUT \
    -H "X-aws-ec2-metadata-token-ttl-seconds: 60" \
    http://169.254.169.254/latest/api/token
)"
iam_status="$(
  /usr/bin/curl -sS --connect-timeout 2 --max-time 5 -o /dev/null -w "%{http_code}" \
    -H "X-aws-ec2-metadata-token: ${imds_token}" \
    http://169.254.169.254/latest/meta-data/iam/security-credentials/
)"
if [[ "$iam_status" != "404" ]]; then
  echo "refusing untrusted bootstrap: IAM credentials endpoint returned ${iam_status}" >&2
  exit 1
fi

actual_head_sha="$(/usr/bin/git rev-parse HEAD)"
if [[ "$actual_head_sha" != "$expected_head_sha" ]]; then
  echo "refusing untrusted run: expected HEAD ${expected_head_sha}, got ${actual_head_sha}" >&2
  exit 1
fi

case "$(/usr/bin/uname -m)" in
  x86_64)
    node_arch="x64"
    node_sha256="6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6"
    ;;
  aarch64 | arm64)
    node_arch="arm64"
    node_sha256="dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e"
    ;;
  *)
    echo "unsupported architecture: $(/usr/bin/uname -m)" >&2
    exit 2
    ;;
esac

archive="node-v${node_version}-linux-${node_arch}.tar.xz"
base_url="https://nodejs.org/dist/v${node_version}"
install_root="/opt/openclaw-untrusted-node-v${node_version}-${node_arch}"
corepack_home="/opt/openclaw-untrusted-corepack"
archive_root="/opt/crabbox/toolchain-archives"
tmp_dir="$(/usr/bin/mktemp -d)"
run_home=""
# Invoked by the EXIT trap.
# shellcheck disable=SC2329
cleanup() {
  /bin/rm -rf -- "$tmp_dir"
  if [[ -n "$run_home" ]]; then
    /bin/rm -rf -- "$run_home"
  fi
}
trap cleanup EXIT

verify_archive() {
  local name="$1" checksum="$2" algorithm="$3"
  printf '%s  %s\n' "$checksum" "$tmp_dir/$name" | "/usr/bin/sha${algorithm}sum" --check --status
}

copy_verified_archive() {
  local name="$1" checksum="$2" algorithm="$3"
  # Never verify a shared path and then extract it: authenticate the private copy.
  [[ -f "$archive_root/$name" ]] &&
    /bin/cp -- "$archive_root/$name" "$tmp_dir/$name" &&
    verify_archive "$name" "$checksum" "$algorithm"
}

if ! copy_verified_archive "$archive" "$node_sha256" 256; then
  /usr/bin/curl -fsSL --connect-timeout 10 --max-time 300 --retry 2 \
    -o "$tmp_dir/$archive" "$base_url/$archive"
  if ! verify_archive "$archive" "$node_sha256" 256; then
    echo "refusing untrusted bootstrap: downloaded $archive differs from the trusted digest" >&2
    exit 1
  fi
fi

sudo /usr/bin/env -i PATH=/usr/bin:/bin /bin/bash -s -- \
  "$install_root" "$tmp_dir/$archive" <<'INSTALL_NODE'
set -euo pipefail
umask 022
install_root="$1"
archive_path="$2"
/bin/rm -rf -- "$install_root"
/usr/bin/mkdir -p "$install_root"
/usr/bin/tar --no-same-owner -xJf "$archive_path" -C "$install_root" --strip-components=1
INSTALL_NODE

candidate_package_json="$PWD/package.json"
pnpm_spec="$(
  cd "$install_root"
  "$install_root/bin/node" - "$candidate_package_json" "$pnpm_spec" "${historical_pnpm_specs[@]}" <<'PACKAGE_MANAGER'
const fs = require("node:fs");
const [file, ...approvedPins] = process.argv.slice(2);
let pkg;
try {
  pkg = JSON.parse(fs.readFileSync(file, "utf8"));
} catch {
  console.error("refusing untrusted run: invalid package.json");
  process.exit(1);
}
if (!approvedPins.includes(pkg?.packageManager)) {
  console.error("refusing untrusted run: packageManager pin differs from trusted main or approved history");
  process.exit(1);
}
process.stdout.write(pkg.packageManager);
PACKAGE_MANAGER
)"

pnpm_version="${pnpm_spec#pnpm@}"
pnpm_version="${pnpm_version%%+*}"
pnpm_native_sha512=""
case "$pnpm_version:$node_arch" in
  12.15.0:x64)
    pnpm_native_sha512="c9cf9095947ef7e9ebdbd2787d1ce13286a98314c10e776affea5eca8ab55d4b9f9d01677db5d4305b9d0c82b31e2e78e658a71aa98e9977e7d0da2e7cd81c3a"
    ;;
  12.15.0:arm64)
    pnpm_native_sha512="a8c2fff1a097b2587cb5dff0e14f8724da94719dbe9ba11f4db592708cd9466c8fb1114dfb10782cfd54fe1ca6c5cd6248988ab46e7a1c9c767ef504ad61481b"
    ;;
  12.12.1:x64)
    pnpm_native_sha512="ddb27792f3227fb7257f178fa01678d051af539e0684bc10f9e6f18f11ae2981f0ac3c9231fca0815191d20618729aeae883c6cba0ab4cf8aa80fe533932c2e7"
    ;;
  12.12.1:arm64)
    pnpm_native_sha512="46c1ac0fb585d7141b4d4d4b5bfe4f2d189531d32440262b3a34db1dd69361e6de95160f823465c46f2ed2856d5530fad9e3cd0a3c10a7e0d213cabc13e77250"
    ;;
  12.11.1:x64)
    pnpm_native_sha512="73b921d30b63834e629f6c249a7e9faecfed722b9a1b0f1735952e82047cf26bd4be627cd63b023f532933ce704c5129b5d781e0e9e5446d0449465bbb8f6af1"
    ;;
  12.11.1:arm64)
    pnpm_native_sha512="36845f449e9a1e9a61d9a60d7697b51accd34cda5f762aaab9a513cce341736bf8332cd67d0dd9b24106adfe09f322a793f32beb509a346fdac0ca60e05c160b"
    ;;
  12.10.1:x64)
    pnpm_native_sha512="641c95d034605b319a0d28d3e5d75104049dc33fabfea3cc621ee8e911a63d08ed4463456d297de316360dc00cf26a82399254503b405d0fb0a415dc7692a592"
    ;;
  12.10.1:arm64)
    pnpm_native_sha512="a0174ca7af52702f549e7886e2a640415af67c10d25e39b8ca4ffbdaf904572ae5c12db7c8cc5c45097b41da37b205cf032818e935a73d12a6e2b5f38e8c96ef"
    ;;
  12.9.0:x64)
    pnpm_native_sha512="12500d614c10b8c7d6a8c251e26e4be61f732a3bc629c03c862da9bade09d43331dac99568d1a41a7c6481e21880c8e617b505c6564370be2322d912720b16e0"
    ;;
  12.9.0:arm64)
    pnpm_native_sha512="535981a06dbbf89fc7b9662d559390aef6e22a74e50ec0d5cf2ae8290a87b096931d35e2d07e58f9f5351a353231c346e6bfc45ed6e1a7d880c10b7ae2e5d3c5"
    ;;
  12.7.0:x64)
    pnpm_native_sha512="8065bb349166af7dc827a299bbed70f74281b45c4c55fffe0141bc68a269cb8bfa7519d4779bfce0f707d9e8d4bb1a7f7e6df3334218ea1f4bc1c60fbbd77176"
    ;;
  12.7.0:arm64)
    pnpm_native_sha512="bf03d053e06ddea5cc8738dc98c6b6e56df23fc3b217dc85c47a288ebd744099bd951526cff4b0b4cda81db1ca64a93289dfe7826300457b02845cae4508a0e7"
    ;;
  12.5.1:x64)
    pnpm_native_sha512="dcf914058a39cf8760b659d3348163ed01a9703500baa5f3f561958a03c309e71c127846891916980e75d364e66091edc093f72df984f9917d3c6796867f29f5"
    ;;
  12.5.1:arm64)
    pnpm_native_sha512="ea16cc596dbf790a356f9c2f40f7bf9dd2c75531fcf116afe8df9f7c3e3f87a22e14c8d60a06ac15862c16fd06aefa6a444031dd2c26652be58bed0d157a9bc4"
    ;;
  12.5.0:x64)
    pnpm_native_sha512="f27d1f5ed98258cab9e7c003d59796f5d2261bc4f0418eb0b3a8ec61ca1157edae04170b10727995f797bc18fdf749e87f04bb5d98a1a990efcb52c192729605"
    ;;
  12.5.0:arm64)
    pnpm_native_sha512="9f3b25522cbb2c01647b79e22ca752687714745788852288d35d35bb740a5aee90e13ffbe605304d4c5c30f573dacbd452672d5c0740bfa727a64c9fbcad92ae"
    ;;
  12.4.2:x64)
    pnpm_native_sha512="fe96edd145536bc34c0e1cce58b4117d9e86f5138a5e524f66dc7ce3906ac967dcee10ab5978532c177bd323b6cbcf84f8858dde81ccd6cfc9b0840d1a4d72be"
    ;;
  12.4.2:arm64)
    pnpm_native_sha512="d9d4a20d7ca1c7e4531ec7b0c5ec7c7ff8d58ea417589da8a30e240951c459d64a781a60331bd9e9f1e44c050125782a85b2880c7bee3656413fb8097d458be4"
    ;;
esac
pnpm_archive="pnpm-${pnpm_version}.tgz"
pnpm_native_archive="exe.linux-${node_arch}-${pnpm_version}.tgz"
pnpm_seed=""
if [[ -n "$pnpm_native_sha512" ]] &&
  copy_verified_archive "$pnpm_archive" "${pnpm_spec##*+sha512.}" 512 &&
  copy_verified_archive "$pnpm_native_archive" "$pnpm_native_sha512" 512; then
  pnpm_seed="$tmp_dir"
fi

# Only public toolchain artifacts need shared access; keep caller state private.
sudo /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin /bin/bash -s -- \
  "$install_root" "$corepack_home" "$pnpm_spec" "$pnpm_seed" "$node_arch" <<'INSTALL'
set -euo pipefail
umask 022
install_root="$1"
corepack_home="$2"
pnpm_spec="$3"
pnpm_seed="$4"
node_arch="$5"
/bin/rm -rf -- "$corepack_home"
/usr/bin/mkdir -p "$corepack_home"
if [[ -n "$pnpm_seed" ]]; then
  pnpm_version="${pnpm_spec#pnpm@}"
  pnpm_version="${pnpm_version%%+*}"
  pnpm_root="$corepack_home/v1/pnpm/$pnpm_version"
  /usr/bin/mkdir -p "$pnpm_root"
  /usr/bin/tar -xzf "$pnpm_seed/pnpm-${pnpm_version}.tgz" -C "$pnpm_root" --strip-components=1
  native_root="$pnpm_root/node_modules/@pnpm/exe.linux-${node_arch}"
  /usr/bin/mkdir -p "$native_root"
  /usr/bin/tar -xzf "$pnpm_seed/exe.linux-${node_arch}-${pnpm_version}.tgz" \
    -C "$native_root" --strip-components=1
  # Corepack 0.35's v1 cache format, generated only from authenticated archives.
  "$install_root/bin/node" - "$pnpm_root/.corepack" "$pnpm_spec" <<'METADATA'
const fs = require("node:fs");
const [file, spec] = process.argv.slice(2);
fs.writeFileSync(file, JSON.stringify({
  locator: { name: "pnpm", reference: spec.slice("pnpm@".length) },
  bin: { pnpm: "./bin/pnpm.mjs", pnpx: "./bin/pnpx.mjs" },
  hash: spec.slice(spec.indexOf("+") + 1),
}));
METADATA
  export COREPACK_ENABLE_NETWORK=0
fi
# Keep system package setup and Corepack outside the untrusted checkout.
cd "$install_root"
if [[ ! -x /usr/bin/unzip ]]; then
  /usr/bin/apt-get update --allow-releaseinfo-change-label
  /usr/bin/apt-get install -y --no-install-recommends unzip
fi
/usr/bin/env \
  COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  COREPACK_HOME="$corepack_home" \
  PATH="$install_root/bin:/usr/bin:/bin" \
  "$install_root/bin/corepack" enable --install-directory "$install_root/bin"
/usr/bin/env \
  COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  COREPACK_HOME="$corepack_home" \
  PATH="$install_root/bin:/usr/bin:/bin" \
  "$install_root/bin/corepack" prepare "$pnpm_spec" --activate
/usr/bin/env \
  COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  COREPACK_HOME="$corepack_home" \
  PATH="$install_root/bin:/usr/bin:/bin" \
  "$install_root/bin/corepack" "$pnpm_spec" --version
INSTALL

for tool in node npm npx corepack pnpm pnpx; do
  if [[ -e "$install_root/bin/$tool" ]]; then
    sudo /usr/bin/ln -sfn "$install_root/bin/$tool" "/usr/local/bin/$tool"
  fi
done

/usr/local/bin/node --version

actual_package_manager="$(
  /usr/local/bin/node -e \
    'const fs = require("node:fs"); const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")); process.stdout.write(pkg.packageManager || "")'
)"
if [[ "$actual_package_manager" != "$pnpm_spec" ]]; then
  echo "refusing untrusted run: packageManager pin changed during bootstrap" >&2
  exit 1
fi

run_home="$(/usr/bin/mktemp -d)"
export HOME="$run_home"
export COREPACK_HOME="$corepack_home"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
/usr/local/bin/pnpm --version
/usr/local/bin/pnpm install --frozen-lockfile
command_status=0
"$@" || command_status=$?
exit "$command_status"
