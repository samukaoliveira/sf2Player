#!/bin/bash
set -euo pipefail

images=${1:?Diretório de imagens ausente}
: "${HOST_DIR:?HOST_DIR ausente}"
board=$(cd -- "$(dirname -- "$0")" && pwd)
stage=$(mktemp -d "${BUILD_DIR:?}/samnat-boot.XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/input/overlays" "$stage/tmp" "$stage/root"
firmware="$images/rpi-firmware"
for file in bootcode.bin start.elf fixup.dat config.txt cmdline.txt; do
  cp "$firmware/$file" "$stage/input/$file"
done
cp "$images/Image" "$stage/input/Image"
cp "$images/bcm2710-rpi-3-b-plus.dtb" "$stage/input/"
cp "$firmware/overlays/piscreen.dtbo" "$stage/input/overlays/"
cp "$firmware/overlays/hifiberry-dac.dtbo" "$stage/input/overlays/"
cp "$firmware/overlays/samnat-pwm-audio.dtbo" "$stage/input/overlays/"
ln -s "$images/rootfs.ext4" "$stage/input/rootfs.ext4"
cat > "$stage/files" <<'FILES'
      "bootcode.bin",
      "start.elf",
      "fixup.dat",
      "config.txt",
      "cmdline.txt",
      "Image",
      "bcm2710-rpi-3-b-plus.dtb",
      "overlays",
FILES
awk -v files="$stage/files" '/#BOOT_FILES#/ { while ((getline line < files) > 0) print line; close(files); next } { print }' \
  "$board/genimage.cfg.in" > "$stage/genimage.cfg"
"$HOST_DIR/bin/genimage" --rootpath "$stage/root" --tmppath "$stage/tmp" \
  --inputpath "$stage/input" --outputpath "$images" --config "$stage/genimage.cfg"
