#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
board=$(cd -- "$here/../board/samnat/rpi3-fast" && pwd)
project=$(cd -- "$here/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

for script in "$board/post-build.sh" "$board/post-image.sh" "$here/../build-image-rpi3bplus.sh"; do
  bash -n "$script"
done
sh -n "$board/samnat-session"
sh -n "$board/rootfs/usr/local/sbin/samnat-init"
sh -n "$board/rootfs/usr/local/bin/samnat-volume"
node --check "$project/src/index.js"
node --check "$project/src/audio-worker.cjs"

# A minimal ELF header exercises architecture validation without a cross compiler.
python3 - "$tmp/arm64.elf" <<'PY'
import struct, sys
header = bytearray(64)
header[:7] = b'\x7fELF\x02\x01\x01'
struct.pack_into('<HHI', header, 16, 2, 183, 1)
open(sys.argv[1], 'wb').write(header)
PY
app="$tmp/app"
mkdir -p "$app/dist/node_modules/@nodegui/nodegui/build/Release" \
  "$app/dist/node_modules/midi/build/Release" \
  "$app/dist/node_modules/@nodegui/nodegui/miniqt/6.4.1/gcc_arm64/plugins/platforms" \
  "$app/lib/audio" "$tmp/fonts/Pianos" "$tmp/target"
cp "$tmp/arm64.elf" "$app/qode"
cp "$tmp/arm64.elf" "$app/dist/node_modules/@nodegui/nodegui/build/Release/nodegui_core.node"
cp "$tmp/arm64.elf" "$app/dist/node_modules/midi/build/Release/midi.node"
cp "$tmp/arm64.elf" "$app/dist/node_modules/@nodegui/nodegui/miniqt/6.4.1/gcc_arm64/plugins/platforms/libqlinuxfb.so"
touch "$app/lib/audio/libc.so.6"
printf 'fixture SF2\n' > "$tmp/fonts/Pianos/k-pc88.sf2"
SAMNAT_RPI_APPDIR="$app" SAMNAT_SOUNDFONTS_DIR="$tmp/fonts" "$board/post-build.sh" "$tmp/target"
cmp "$project/src/index.js" "$tmp/target/opt/samnat-synth/dist/index.js"
cmp "$tmp/fonts/Pianos/k-pc88.sf2" "$tmp/target/data/home/.samnat-synth/soundfonts/Pianos/k-pc88.sf2"
test -L "$tmp/target/usr/share/soundfonts/default.sf2"
test ! -e "$tmp/target/opt/samnat-synth/lib/audio/libc.so.6"
test -x "$tmp/target/usr/local/bin/samnat-session"
test -x "$tmp/target/usr/local/bin/samnat-brightness"
if SAMNAT_RPI_APPDIR="$tmp/missing" SAMNAT_SOUNDFONTS_DIR="$tmp/fonts" \
  "$board/post-build.sh" "$tmp/target" 2>/dev/null; then
  echo 'A validação aceitou um AppDir ausente.' >&2
  exit 1
fi
echo 'Verificações do alvo Pi 3B+ concluídas.'
