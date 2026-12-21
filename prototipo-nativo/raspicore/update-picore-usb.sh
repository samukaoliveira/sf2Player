#!/usr/bin/env bash
# Ubuntu: update the existing fast installer, preserving its boot partition and data.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
release=$here/release-picore/fast
mapfile -t drives < <(lsblk -nrpo NAME,LABEL,FSTYPE,TYPE,PKNAME |
    awk '$2 == "piCore64_TCE" && $3 == "ext4" && $4 == "part" { print $1, $5 }')
if (( ${#drives[@]} != 1 )); then
    echo 'Conecte um único pendrive instalador do SamNat (piCore64_TCE).' >&2
    exit 1
fi
read -r device parent <<< "${drives[0]}"
if [[ $(lsblk -ndro TRAN "$parent") != usb || "$device" != "${parent}2" ]]; then
    echo 'A partição de dados detectada não é a segunda partição de um pendrive USB.' >&2
    exit 1
fi
mount=$(findmnt -n -o TARGET --source "$device" --types ext4 || true)
if [[ -z "$mount" || "$mount" == *$'\n'* ]]; then
    echo 'Abra a partição piCore64_TCE do pendrive no gerenciador de arquivos e tente novamente.' >&2
    exit 1
fi
cd "$mount"
if [[ $(findmnt -n -o SOURCE --target .) != "$device" || ! -s tce/samnat-synth-data/sd-boot.fat ]]; then
    echo 'Não encontrei o instalador do SamNat no pendrive.' >&2
    exit 1
fi
if [[ ! -w tce/optional ]]; then
    echo 'Sem permissão para atualizar o pendrive. Execute o script com sudo.' >&2
    exit 1
fi
echo "Atualizando o SamNat em $device ($mount)"
/bin/sh "$here/samnat-update-app" "$release" "$mount"
cmp "$release/SamNatSynth.tcz" tce/optional/SamNatSynth.tcz
echo 'Aplicativo verificado no pendrive. Ejete o pendrive antes de removê-lo.'
