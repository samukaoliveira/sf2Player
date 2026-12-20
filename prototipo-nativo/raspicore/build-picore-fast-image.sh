#!/usr/bin/env bash
# Build entirely in regular files. No loop devices, sudo or writes to removable media.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
project=$(dirname "$here")
out=$here/release-picore/fast
base=${PICORE_IMAGE:-$HOME/Downloads/piCore64-14.1.0.img}
kernel=${PICORE_KERNEL:-$HOME/picore-kernel-6.1.68}
lcd=${PICORE_LCD:-$project/.cache/picore-lcd}
version=6.1.68-piCore-v8
name=SamNatSynth-Pi3BPlus-piCore-fast.img.gz
SOUNDFONTS_DIR=${SAMNAT_SOUNDFONTS_DIR:-$project/soundfonts}
[[ -d "$SOUNDFONTS_DIR" && -f "$base" && -f "$lcd/tft35a.dtbo" ]] || {
    echo 'Faltam a imagem piCore64 14.1, o overlay tft35a ou a biblioteca de SF2.' >&2; exit 1; }
source "$here/picore-soundfonts.sh"
(( ${#SF2_FILES[@]} > 5 )) || { echo 'Biblioteca Banco de ... ausente.' >&2; exit 1; }
printf '7afa18de33d73684823292cb5560b2c7  %s\n' "$base" | md5sum -c -
(cd "$kernel" && md5sum -c "alsa-modules-$version.tcz.md5.txt")
(cd "$lcd" && md5sum -c "graphics-$version.tcz.md5.txt" "touchscreen-$version.tcz.md5.txt")
bash "$here/package-picore-fast.sh"
SAMNAT_PWM_AUDIO_BITS=8 SAMNAT_PWM_AUDIO_DITHER=0 SAMNAT_PWM_AUDIO_OUTPUT="$out/pwm" \
    bash "$here/build-samnat-pwm-audio.sh" "$kernel/src"
[[ $(modinfo -F vermagic "$out/pwm/snd-samnat-pwm-audio.ko") == "$version "* ]]
work=$(mktemp -d "$out/.image.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
boot=$work/boot.img
fat=$boot@@4194304
tce=$work/data/tce
opt=$tce/optional
data=$tce/samnat-synth-data
init=$work/init
mkdir -p "$init/usr/local/bin" "$init/opt/samnat-lcd-early" "$opt" "$tce/ondemand" \
    "$data/logs" "$data/kernel" "$data/soundfonts" "$data/home/.samnat-synth"
# Keep the firmware, kernel, DTBs, FAT partition, disk ID and boot partition start.
# The original image has 68 MiB before partition 2. Make room for 6400 MiB of ext4.
python3 - "$base" "$boot" <<'PY'
import struct, sys
with open(sys.argv[1], 'rb') as src, open(sys.argv[2], 'wb') as dst:
    mbr = bytearray(src.read(512))
    if mbr[510:] != b'\x55\xaa' or struct.unpack_from('<II', mbr, 454) != (8192,131072) or struct.unpack_from('<I', mbr, 470)[0] != 139264:
        sys.exit("Partições inesperadas no piCore de origem")
    mbr[467:470] = b'\xfe\xff\xff'
    struct.pack_into('<I', mbr, 474, 6400*2048)
    dst.write(mbr)
    dst.write(src.read(139264*512 - 512))
PY
mcopy -i "$fat" ::config.txt "$work/config.txt"
mcopy -i "$fat" ::cmdline.txt "$work/cmdline.txt"
mcopy -i "$fat" ::rootfs-piCore64-14.1.gz "$work/root.gz"
mcopy -i "$fat" ::modules-6.1.68-piCore-v8.gz "$work/mod.gz"
(cd "$init" && gzip -dc "$work/root.gz" | cpio -id --quiet etc/init.d/rcS etc/init.d/tc-config)

# Overlay the original init scripts, preserving piCore's hotplug, mount, and TCE logic.
# Only trace milestones on the critical path. No network or remote access is needed.
python3 - "$work" <<'PY'
from pathlib import Path
import sys
work = Path(sys.argv[1])
def replace(file, old, new):
    p = work/file
    text = p.read_text()
    if text.count(old) != 1:
        sys.exit(f"Formato inesperado em {file}: {old}")
    p.write_text(text.replace(old, new))
def mark(text):
    return 'read -r samnat_time _ </proc/uptime; echo "[boot +${samnat_time}s] ' + text + '" >>/tmp/samnat-boot.log'
rc = 'init/etc/init.d/rcS'
replace(rc, '/bin/mount -a\n', '/bin/mount -a\n' + mark('rcS com /proc e /sys') +
        '\n/etc/init.d/samnat-lcd-early\n' + mark('LCD antecipado concluído') + '\n')
replace(rc, '/etc/init.d/tc-config\n', '/etc/init.d/tc-config\n/etc/init.d/samnat-lcd-save-log\n')
tc = 'init/etc/init.d/tc-config'
for line, label in [('/sbin/udevadm settle\n','udev inicial concluído'),
                    ('modprobe loop 2>/dev/null\n','busca da partição TCE concluída'),
                    ('wait $fstab_pid\nMSSG=', 'início das extensões')]:
    anchor = line.split('\n')[0]
    replace(tc, line, line.replace(anchor, anchor + '\n' + mark(label)))
replace('config.txt', '[PI3]\ninitramfs rootfs-piCore64-14.1.gz,modules-6.1.68-piCore-v8.gz followkernel',
        '[PI3]\ninitramfs r.gz,m.gz,e.gz followkernel')
replace('config.txt', 'dtparam=audio=on', 'dtparam=audio=off')
with (work/'config.txt').open('a') as f:
    f.write('\n[pi3]\ndtparam=spi=on\ndtoverlay=tft35a,rotate=270\ndtoverlay=samnat-pwm-audio\n')
cmd = work/'cmdline.txt'
common = cmd.read_text().strip() + ' nodhcp noswap norestore'
cmd.write_text(common + ' samnat_install=usb waitusb=10:LABEL=piCore64_TCE tce=LABEL=piCore64_TCE\n')
(work/'sd-cmdline.txt').write_text(common + ' tce=mmcblk0p2\n')
assert len('initramfs r.gz,m.gz,e.gz followkernel') < 80
PY
install -m 0755 "$here/samnat-lcd-early" "$here/samnat-lcd-save-log" "$init/etc/init.d/"
aarch64-linux-gnu-gcc -static -Os -s "$here/samnat-lcd-console.c" -o "$init/usr/local/bin/samnat-lcd-console"
for pkg in graphics touchscreen; do
    unsquashfs -no-progress -d "$work/$pkg" "$lcd/$pkg-$version.tcz" >/dev/null
    cp "$lcd/$pkg-$version.tcz"{,.dep,.md5.txt} "$opt/"
done
for module in backlight fb_sys_fops sysimgblt sysfillrect syscopyarea fbtft fb_ili9486 ads7846; do
    mapfile -t paths < <(find "$work/graphics" "$work/touchscreen" -name "$module.ko")
    [[ ${#paths[@]} == 1 ]] || { echo "Módulo ausente ou duplicado: $module" >&2; exit 1; }
    install -m 0644 "${paths[0]}" "$init/opt/samnat-lcd-early/"
done
(cd "$init" && find . -print0 | LC_ALL=C sort -z | cpio --null -o --format=newc --owner=0:0 --quiet | gzip -n > "$work/samnat-early.gz")
mcopy -o -i "$fat" "$work/"{config.txt,cmdline.txt} ::/
mcopy -o -i "$fat" "$work/root.gz" ::/r.gz
mcopy -o -i "$fat" "$work/mod.gz" ::/m.gz
mcopy -o -i "$fat" "$work/samnat-early.gz" ::/e.gz
mcopy -o -i "$fat" "$lcd/tft35a.dtbo" "$out/pwm/samnat-pwm-audio.dtbo" ::/overlays/
# Store only the SD boot partition. Application files and banks are copied from USB.
dd if="$boot" of="$data/sd-boot.fat" bs=1M skip=4 count=64 status=none
mcopy -o -i "$data/sd-boot.fat" "$work/sd-cmdline.txt" ::cmdline.txt
(cd "$data" && md5sum sd-boot.fat > sd-boot.fat.md5.txt)
cp "$kernel/alsa-modules-$version.tcz"{,.md5.txt} "$opt/"
cp "$out"/SamNatSynth.tcz{,.md5.txt,.dep} "$opt/"
cp "$out/pwm/snd-samnat-pwm-audio.ko" "$data/kernel/"
cp "$here/touch-calibration-robust-20261129.txt" "$data/touch-calibration"
touch "$data/autostart"
printf '%s\n' "alsa-modules-$version.tcz" "graphics-$version.tcz" "touchscreen-$version.tcz" SamNatSynth.tcz > "$tce/onboot.lst"
for file in "${SF2_FILES[@]}"; do
    mkdir -p "$data/soundfonts/$(dirname "$file")"
    # The temporary tree is read only by mke2fs. Avoid another 2.5 GiB copy.
    ln "$SOUNDFONTS_DIR/$file" "$data/soundfonts/$file" || cp "$SOUNDFONTS_DIR/$file" "$data/soundfonts/$file"
done
bytes=$(du -sb "$work/data" | cut -f1)
free=$(df -PB1 "$work" | awk 'NR == 2 {print $4}')
(( free > bytes + 805306368 )) || { echo 'Espaço insuficiente para preparar a imagem.' >&2; exit 1; }
echo "Montando ext4 com ${#SF2_FILES[@]} SoundFonts..."
mke2fs -q -F -t ext4 -m 0 -b 4096 -L piCore64_TCE \
    -d "$work/data" "$work/tce.ext4" 6400M
e2fsck -fn "$work/tce.ext4"
# Release consumed regions of the disposable ext4 file as pigz reads them.
# A rebuild can then coexist with the previous verified image on a small SSD.
python3 - "$boot" "$work/tce.ext4" <<'PY' | pigz -1 -p 3 > "$work/$name"
import shutil, subprocess, sys
with open(sys.argv[1], 'rb') as boot:
    shutil.copyfileobj(boot, sys.stdout.buffer)
with open(sys.argv[2], 'rb') as fs:
    while chunk := fs.read(32 * 1024 * 1024):
        sys.stdout.buffer.write(chunk)
        subprocess.run(['fallocate', '--punch-hole', '--keep-size', '--offset',
                        str(fs.tell() - len(chunk)), '--length', str(len(chunk)), fs.name], check=True)
PY
pigz -t "$work/$name"
(cd "$work" && sha256sum "$name" > "$name.sha256")
mv "$work/$name" "$work/$name.sha256" "$out/"
echo "Imagem pronta em $out/$name"
