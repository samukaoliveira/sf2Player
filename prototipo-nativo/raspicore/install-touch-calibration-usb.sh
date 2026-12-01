#!/usr/bin/env bash
set -euo pipefail

RASPICORE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
MOUNT=${1:-}
MODE=${2:-}
EXTENSION=${SAMNAT_PICORE_EXTENSION:-$RASPICORE_DIR/release-picore/SamNatSynth.tcz}
if [[ -z "$MOUNT" || ! -d "$MOUNT/tce/optional" || ( -n "$MODE" && "$MODE" != '--calibrate-on-boot' ) ]]; then
	echo "Uso: $0 /ponto/de/montagem/da-particao-TCE [--calibrate-on-boot]" >&2
	exit 2
fi
[[ -f "$EXTENSION" && -f "$EXTENSION.md5.txt" && -f "$EXTENSION.dep" ]] || {
	echo 'Gere primeiro a extensão piCore e seus metadados.' >&2; exit 1;
}
(cd "$(dirname "$EXTENSION")" && md5sum -c "$(basename "$EXTENSION").md5.txt")
TCE="$MOUNT/tce"
TARGET="$TCE/optional/SamNatSynth.tcz"
DATA="$TCE/samnat-synth-data"
[[ -f "$TARGET" && -f "$TCE/onboot.lst" ]] && grep -Fxq SamNatSynth.tcz "$TCE/onboot.lst" || {
	echo 'Não encontrei uma instalação existente do SamNat Synth neste TCE.' >&2; exit 1;
}
backup="$TCE/optional/SamNatSynth.antes-calibracao-$(date +%Y%m%d-%H%M%S)-$$.backup"
cp -p "$TARGET" "$backup"
temporary="$TARGET.tmp-$$"
trap 'rm -f "$temporary"' EXIT
install -m 0644 "$EXTENSION" "$temporary"
mv -f "$temporary" "$TARGET"
install -m 0644 "$EXTENSION.md5.txt" "$TARGET.md5.txt"
install -m 0644 "$EXTENSION.dep" "$TARGET.dep"
mkdir -p "$DATA/logs"
if [[ "$MODE" == '--calibrate-on-boot' ]]; then touch "$DATA/calibrate-touch-on-boot"; fi
sync
echo "Extensão instalada. Cópia anterior: $backup"
echo "Logs de calibração: $DATA/logs"
if [[ "$MODE" == '--calibrate-on-boot' ]]; then echo 'A calibração abrirá uma vez após o próximo boot.'; fi
