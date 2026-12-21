#!/usr/bin/env bash
# Reuse the ARM64 runtime, never rebuild Qode or modify the reference TCZ.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
project=$(dirname "$here")
base=${SAMNAT_PICORE_EXTENSION:-$here/release-picore/SamNatSynth.tcz}
out=$here/release-picore/fast
mkdir -p "$out"
work=$(mktemp -d "$out/.package.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
(cd "$(dirname "$base")" && md5sum -c "$(basename "$base").md5.txt")
unsquashfs -no-progress -d "$work/root" "$base" >/dev/null
app=$work/root/opt/samnat-synth
dist=$app/dist
modules=$work/node_modules
mv "$dist/node_modules" "$modules"
gui=@nodegui/nodegui
target=$dist/node_modules
# The worker and its command adapter must be updated together. Use the
# ARM64 library from the TCZ and only the public headers from the host.
headers=${SAMNAT_FLUIDSYNTH_INCLUDE:-$project/.cache/picore-headers/usr/include}
if [[ ! -f "$headers/fluidsynth.h" ]]; then headers=/usr/include; fi
if [[ ! -f "$headers/fluidsynth.h" ]]; then
    echo 'Instale libfluidsynth-dev ou indique os cabeçalhos com SAMNAT_FLUIDSYNTH_INCLUDE.' >&2
    exit 1
fi
mkdir "$work/include"
ln -s "$(realpath "$headers")"/{fluidsynth.h,fluidsynth} "$work/include/"
# Transitive libraries use piCore's newer glibc. Resolve the adapter's
# symbols here and leave the shared libraries' own imports to piCore.
aarch64-linux-gnu-gcc -std=c11 -O3 -mcpu=cortex-a53 -Wall -Wextra -pthread -s \
    -I"$work/include" "$here/samnat-fluidsynth.c" -o "$app/bin/samnat-fluidsynth" \
    -Wl,--allow-shlib-undefined "$app/lib/audio/libfluidsynth.so.3"
for file in "$app/qode" "$app/bin/samnat-fluidsynth" "$app/lib/audio/libasound.so.2" \
    "$modules/$gui/build/Release/nodegui_core.node" "$modules/midi/build/Release/midi.node"; do
    LC_ALL=C readelf -h "$file" | grep -q 'Machine:.*AArch64' || { echo "ARM64 ausente: $file" >&2; exit 1; }
done

# Keep the relative require in NodeGui's addon.js valid, even in the bundle.
# esbuild resolves the dependencies relative to the original node_modules.
mkdir -p "$target/$gui/dist/lib/utils" "$target/$gui/build/Release"
esbuild "$modules/$gui/dist/index.js" --platform=node --target=node18 --bundle \
    --format=cjs '--external:*.node' --metafile="$work/graph.json" \
    --outfile="$target/$gui/dist/lib/utils/runtime.js"
grep -Fq '../../../build/Release/nodegui_core.node' "$target/$gui/dist/lib/utils/runtime.js"
printf "module.exports = require('./lib/utils/runtime.js');\n" > "$target/$gui/dist/index.js"
cp -a "$modules/$gui/"{miniqt,package.json,LICENSE} "$target/$gui/"
cp -a "$modules/$gui/build/Release/nodegui_core.node" "$target/$gui/build/Release/"
mkdir -p "$target/midi/build/Release"
cp -a "$modules/midi/"{midi.js,package.json,LICENSE} "$target/midi/"
cp -a "$modules/midi/build/Release/midi.node" "$target/midi/build/Release/"
cp -a "$modules/bindings" "$modules/file-uri-to-path" "$target/"
python3 - "$work/graph.json" "$modules" "$app/share" <<'PY'
import json, pathlib, shutil, sys
graph, modules, share = map(pathlib.Path, sys.argv[1:])
inputs = json.loads(graph.read_text())["inputs"]
print(f"NodeGui: {len(inputs)} arquivos no bundle")
for name in inputs:
    dep = pathlib.Path(name).resolve().relative_to(modules.resolve()).parts[0]
    if dep.startswith("@"):
        continue  # NodeGui retains its own LICENSE.
    for license in (modules / dep).glob("LICENSE*"):
        dest = share / "licenses" / dep
        dest.mkdir(parents=True, exist_ok=True)
        shutil.copy(license, dest)
PY
install -m 0644 "$project/src/"{index.js,audio-worker.cjs,touch-calibration.cjs,standard-midi-file.cjs} "$dist/"
cp -a "$project/src/icons/." "$dist/icons/"
install -m 0755 "$here/samnat-picore-launch" "$work/root/usr/local/bin/"
install -m 0755 "$here/samnat-picore-volume" "$work/root/usr/local/bin/samnat-volume"
aarch64-linux-gnu-gcc -static -Os -Wall -Wextra -s "$here/samnat-touch-mouse.c" \
    -o "$work/root/usr/local/bin/samnat-touch-mouse"
aarch64-linux-gnu-gcc -static -Os -Wall -Wextra -s "$here/samnat-install-sd.c" \
    -o "$work/root/usr/local/bin/samnat-install-sd"
install -m 0755 "$here/samnat-sd-files" "$here/samnat-update-app" "$work/root/usr/local/bin/"
test -x "$work/root/usr/local/tce.installed/SamNatSynth"
# piCore 6.1.68 provides zlib but no SquashFS LZ4/Zstd decompressor.
mksquashfs "$work/root" "$work/SamNatSynth.tcz" -noappend -all-root -no-xattrs \
    -b 65536 -comp gzip -no-progress >/dev/null
(cd "$work" && md5sum SamNatSynth.tcz > SamNatSynth.tcz.md5.txt)
printf '%s\n' alsa-modules-KERNEL.tcz > "$work/SamNatSynth.tcz.dep"
mv "$work"/SamNatSynth.tcz{,.md5.txt,.dep} "$out/"
unsquashfs -s "$out/SamNatSynth.tcz" | grep -E 'Filesystem size|Number of inodes|Block size'
echo "$out/SamNatSynth.tcz"
