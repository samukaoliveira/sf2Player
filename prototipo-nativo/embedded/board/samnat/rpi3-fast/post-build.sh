#!/bin/bash
set -euo pipefail

target=${1:?Diretório target ausente}
board=$(cd -- "$(dirname -- "$0")" && pwd)
project=$(cd -- "$board/../../../.." && pwd)
appdir=${SAMNAT_RPI_APPDIR:-$project/raspberry/build/SamNatSynthARM64.AppDir}
fonts=${SAMNAT_SOUNDFONTS_DIR:-$project/soundfonts}

for binary in "$appdir/qode" \
  "$appdir/dist/node_modules/@nodegui/nodegui/build/Release/nodegui_core.node" \
  "$appdir/dist/node_modules/midi/build/Release/midi.node" \
  "$appdir/dist/node_modules/@nodegui/nodegui/miniqt/6.4.1/gcc_arm64/plugins/platforms/libqlinuxfb.so"; do
  if [[ ! -f "$binary" ]] || ! LC_ALL=C readelf -h "$binary" 2>/dev/null | grep -q 'Machine:.*AArch64'; then
    echo "Componente ARM64 ausente ou inválido: $binary" >&2
    exit 1
  fi
done
if [[ ! -d "$fonts" ]] || [[ -z $(find "$fonts" -type f -iname '*.sf2' -print -quit) ]]; then
  echo "Informe SAMNAT_SOUNDFONTS_DIR com a biblioteca SF2 existente." >&2
  exit 1
fi

app="$target/opt/samnat-synth"
# This directory belongs to the generated Buildroot target.
mkdir -p "$app" "$target/data/home/.samnat-synth/soundfonts"
cp -a "$appdir/." "$app/"
for file in index.js audio-worker.cjs touch-calibration.cjs standard-midi-file.cjs soundfont-catalog.json; do
  install -m 0644 "$project/src/$file" "$app/dist/$file"
done
mkdir -p "$app/dist/icons"
cp -a "$project/src/icons/." "$app/dist/icons/"
install -m 0644 "$project/deploy/linux/SamnatSynthNative/default.png" "$app/dist/samnat-logo.png"

# System libraries must come from the Buildroot toolchain.
for dir in "$app/lib/audio" "$app/lib"; do
  [[ -d "$dir" ]] || continue
  find "$dir" -maxdepth 1 \( -name 'libc.so*' -o -name 'libm.so*' -o \
    -name 'libpthread.so*' -o -name 'libdl.so*' -o -name 'librt.so*' -o \
    -name 'libresolv.so*' -o -name 'libstdc++.so*' -o -name 'libgcc_s.so*' -o \
    -name 'libasound.so*' -o -name 'libfluidsynth.so*' -o -name 'ld-linux*' \) -delete
done
cat > "$app/AppRun" <<'APPRUN'
#!/bin/sh
set -eu
HERE=/opt/samnat-synth
QT_HOME="$HERE/dist/node_modules/@nodegui/nodegui/miniqt/6.4.1/gcc_arm64"
export LD_LIBRARY_PATH="$QT_HOME/lib:$HERE/lib/audio:$HERE/lib"
export QT_PLUGIN_PATH="$QT_HOME/plugins"
export QT_QPA_PLATFORM_PLUGIN_PATH="$QT_HOME/plugins/platforms"
cd "$HERE"
exec "$HERE/qode" "$HERE/dist/index.js" "$@"
APPRUN
chmod 0755 "$app/AppRun" "$app/qode"

while IFS= read -r -d '' source; do
  relative=${source#"$fonts"/}
  destination="$target/data/home/.samnat-synth/soundfonts/$relative"
  mkdir -p "$(dirname "$destination")"
  cp -p "$source" "$destination"
done < <(find "$fonts" -type f -iname '*.sf2' -print0)

default="$target/data/home/.samnat-synth/soundfonts/Pianos/k-pc88.sf2"
if [[ -f "$default" ]]; then
  mkdir -p "$target/usr/share/soundfonts"
  ln -sfn /data/home/.samnat-synth/soundfonts/Pianos/k-pc88.sf2 "$target/usr/share/soundfonts/default.sf2"
fi
install -D -m 0755 "$board/samnat-session" "$target/usr/local/bin/samnat-session"
install -D -m 0755 "$board/../rootfs-overlay/usr/local/bin/samnat-brightness" \
  "$target/usr/local/bin/samnat-brightness"
rm -f "$target/etc/init.d/S10udevd" "$target/etc/init.d/S40network"
