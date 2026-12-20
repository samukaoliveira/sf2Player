#!/usr/bin/env bash
# Corrige a linha de initramfs do Pi 3 no pendrive e no instalador do microSD.
set -euo pipefail

boot=${1:?Uso: $0 /montagem/boot /montagem/tce}
tce=${2:?Uso: $0 /montagem/boot /montagem/tce}
data=$tce/tce/samnat-synth-data
fat=$data/sd-boot.fat
old='initramfs rootfs-piCore64-14.1.gz,modules-6.1.68-piCore-v8.gz,samnat-early.gz followkernel'
new='initramfs r.gz,m.gz,e.gz followkernel'

[[ -f "$boot/config.txt" && -f "$boot/rootfs-piCore64-14.1.gz" &&
   -f "$boot/modules-6.1.68-piCore-v8.gz" && -f "$boot/samnat-early.gz" &&
   -f "$fat" && -f "$data/sd-boot.fat.md5.txt" ]] || {
    echo 'Pendrive piCore esperado não encontrado.' >&2; exit 1; }
[[ $(lsblk -n -o LABEL "$(findmnt -n -o SOURCE --mountpoint "$boot")") == piCore64_14 &&
   $(lsblk -n -o LABEL "$(findmnt -n -o SOURCE --mountpoint "$tce")") == piCore64_TCE ]] || {
    echo 'Rótulos das partições não conferem.' >&2; exit 1; }
grep -Fxq "$old" "$boot/config.txt" || {
    echo 'config.txt não contém a linha esperada; nenhuma alteração feita.' >&2; exit 1; }
mtype -i "$fat" ::config.txt | tr -d '\r' | grep -Fxq "$old" || {
    echo 'Pacote do microSD não contém a linha esperada; nenhuma alteração feita.' >&2; exit 1; }

temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
cp "$boot/config.txt" "$temp/config.txt"
python3 - "$temp/config.txt" "$old" "$new" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1])
text = p.read_text()
assert text.count(sys.argv[2]) == 1
assert len(sys.argv[3]) < 80
p.write_text(text.replace(sys.argv[2], sys.argv[3]))
PY

cp -n "$boot/config.txt" "$boot/config.txt.before-short-initramfs"
cp -n "$fat" "$data/sd-boot.fat.before-short-initramfs"
cp "$boot/rootfs-piCore64-14.1.gz" "$boot/r.gz"
cp "$boot/modules-6.1.68-piCore-v8.gz" "$boot/m.gz"
cp "$boot/samnat-early.gz" "$boot/e.gz"
cmp "$boot/rootfs-piCore64-14.1.gz" "$boot/r.gz"
cmp "$boot/modules-6.1.68-piCore-v8.gz" "$boot/m.gz"
cmp "$boot/samnat-early.gz" "$boot/e.gz"

for alias in r.gz m.gz e.gz; do
    mcopy -o -i "$fat" "$boot/$alias" "::$alias"
done
mcopy -o -i "$fat" "$temp/config.txt" ::config.txt
mtype -i "$fat" ::config.txt | tr -d '\r' | grep -Fxq "$new"
(cd "$data" && md5sum sd-boot.fat > sd-boot.fat.md5.txt && md5sum -c sd-boot.fat.md5.txt)

cp "$temp/config.txt" "$boot/config.txt"
grep -Fxq "$new" "$boot/config.txt"
sync
echo 'Boot USB e pacote do instalador microSD corrigidos e verificados.'
