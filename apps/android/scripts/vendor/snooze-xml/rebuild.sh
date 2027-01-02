#!/usr/bin/env bash
set -euo pipefail

# Inputs are extracted, integrity-checked npm packages. Saxes omits its LICENSE
# from the npm archive, so use the license from its tagged upstream commit.
saxes="${1:?expected the extracted saxes package directory}"
xmlchars="${2:?expected the extracted xmlchars package directory}"
target="$(cd "$(dirname "$0")" && pwd)"
sed -e 's|"xmlchars/xml/1.0/ed5"|"./xml10.cjs"|' \
    -e 's|"xmlchars/xml/1.1/ed2"|"./xml11.cjs"|' \
    -e 's|"xmlchars/xmlns/1.0/ed3"|"./xmlns10.cjs"|' \
    -e 's/[[:blank:]]*$//' \
    -e '/^\/\/# sourceMappingURL=/d' "$saxes/saxes.js" > "$target/saxes.cjs"
for pair in 'xml/1.0/ed5 xml10' 'xml/1.1/ed2 xml11' 'xmlns/1.0/ed3 xmlns10'; do
  sed '/^\/\/# sourceMappingURL=/d' "$xmlchars/${pair% *}.js" > "$target/${pair#* }.cjs"
done
cp "$saxes/LICENSE" "$target/saxes-LICENSE.txt"
cp "$xmlchars/LICENSE" "$target/xmlchars-LICENSE.txt"
