#!/usr/bin/env bash

set -euo pipefail

source_root="${1:?trusted ClawHub CLI source root is required}"
destination="${2:?ClawHub CLI destination is required}"
github_output="${3:-}"
cli_label=ClawHub
cli_package=clawhub
expected_version=0.27.0
expected_lock_sha256="4bcad8ef78fd84a364e1bea5cce0d87a10652ecb04a33885d278e5aa75d81039"
expected_integrity="sha512-C8iIFtKZ2s2b8lS8LL70aDkYAzZ0Q1W4P816shyFz80gm4FJe2J3Df+Y7NqooryR7N6nuL5V7uPf+3QXorKsbQ=="
additional_bin=""
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/materialize-pinned-cli.sh"
