#!/usr/bin/env bash
# Aplica rotação 270° no USB e no boot FAT que o instalador grava no microSD.
set -euo pipefail
if [[ $# != 2 ]]; then
    echo "Uso: $0 /montagem/boot /montagem/tce" >&2
    exit 2
fi
boot=$1
tce=$2
data=$tce/tce/samnat-synth-data
fat=$data/sd-boot.fat

mountpoint -q "$boot" && mountpoint -q "$tce" || {
    echo 'Monte as partições boot e TCE antes de executar.' >&2; exit 1; }
boot_device=$(findmnt -n -o SOURCE --target "$boot")
tce_device=$(findmnt -n -o SOURCE --target "$tce")
[[ $(lsblk -dnro LABEL "$boot_device") == piCore64_14 &&
   $(lsblk -dnro LABEL "$tce_device") == piCore64_TCE ]] || {
    echo 'Os rótulos das partições não correspondem ao pendrive piCore esperado.' >&2; exit 1; }
[[ -f "$boot/config.txt" && -f "$fat" && -f "$data/sd-boot.fat.md5.txt" ]] || {
    echo 'Arquivos de boot do instalador microSD ausentes.' >&2; exit 1; }

temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
python3 - "$boot/config.txt" "$temp/usb-config.txt" <<'PY'
from pathlib import Path
import re, sys
source, destination = map(Path, sys.argv[1:])
lines = source.read_text().splitlines(keepends=True)
updated = 0
pattern = re.compile(r'^([ \t]*dtoverlay=tft35a)([:,]?)(.*?)([ \t]*(?:#.*)?)(\r?\n)?$', re.I)
out = []
for line in lines:
    match = pattern.match(line)
    if not match:
        out.append(line)
        continue
    prefix, separator, params, trailing, newline = match.groups()
    rotation = re.compile(r'(^|[:,])rotate=\d+(?=$|[:,\s#])', re.I)
    if rotation.search(params):
        params = rotation.sub(lambda m: m.group(1) + 'rotate=270', params, count=1)
    else:
        params = (params + ',rotate=270') if params else 'rotate=270'
        separator = separator or ','
    out.append(f'{prefix}{separator}{params}{trailing}{newline or ""}')
    updated += 1
if not updated:
    raise SystemExit('Não encontrei overlay tft35a ativo no config.txt.')
destination.write_text(''.join(out))
PY

mtype -i "$fat" ::config.txt > "$temp/sd-config.txt"
python3 - "$temp/sd-config.txt" "$temp/sd-config-270.txt" <<'PY'
from pathlib import Path
import re, sys
source, destination = map(Path, sys.argv[1:])
text = source.read_text()
pattern = re.compile(r'^([ \t]*dtoverlay=tft35a)([:,]?)(.*?)([ \t]*(?:#.*)?)$', re.I | re.M)
rotation = re.compile(r'(^|[:,])rotate=\d+(?=$|[:,\s#])', re.I)
def update(match):
    prefix, separator, params, trailing = match.groups()
    if rotation.search(params):
        params = rotation.sub(lambda m: m.group(1) + 'rotate=270', params, count=1)
    else:
        params = (params + ',rotate=270') if params else 'rotate=270'
        separator = separator or ','
    return prefix + separator + params + trailing
updated, count = pattern.subn(update, text)
if count == 0:
    raise SystemExit('Não encontrei overlay tft35a no boot do instalador microSD.')
destination.write_text(updated)
PY

cp -n "$boot/config.txt" "$boot/config.txt.before-270"
cp -n "$fat" "$data/sd-boot.fat.before-270"
cp "$temp/usb-config.txt" "$boot/config.txt"
mcopy -o -i "$fat" "$temp/sd-config-270.txt" ::config.txt
(cd "$data" && md5sum sd-boot.fat > sd-boot.fat.md5.txt && md5sum -c sd-boot.fat.md5.txt)
grep -Eq '^[[:space:]]*dtoverlay=tft35a[:,].*rotate=270' "$boot/config.txt"
mtype -i "$fat" ::config.txt | tr -d '\r' | grep -Eq '^[[:space:]]*dtoverlay=tft35a[:,].*rotate=270'
sync
echo 'LCD configurado em 270° no USB e no instalador microSD.'
echo 'A ponte touch reconhece a diferença de 180° e inverte X e Y em relação à calibração antiga.'
