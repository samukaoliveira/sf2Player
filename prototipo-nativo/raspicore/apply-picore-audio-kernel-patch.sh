#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KERNEL_SOURCE=${1:-}
PATCH_FILE="$SCRIPT_DIR/kernel-patches/0001-bcm2835-audio-5ms-period.patch"
DRIVER_FILE=drivers/staging/vc04_services/bcm2835-audio/bcm2835-pcm.c

if [ -z "$KERNEL_SOURCE" ] || [ ! -d "$KERNEL_SOURCE" ]; then
	echo "Uso: sh $0 /caminho/para/linux-piCore-6.1.68" >&2
	exit 2
fi
if [ ! -f "$KERNEL_SOURCE/$DRIVER_FILE" ]; then
	echo "Fonte do driver BCM2835 não encontrada em $KERNEL_SOURCE/$DRIVER_FILE" >&2
	exit 1
fi

if patch --fuzz=0 --dry-run --reverse -p1 -d "$KERNEL_SOURCE" <"$PATCH_FILE" >/dev/null 2>&1; then
	echo 'Patch de áudio de 5 ms já aplicado.'
	exit 0
fi
if ! patch --fuzz=0 --dry-run --forward -p1 -d "$KERNEL_SOURCE" <"$PATCH_FILE"; then
	echo 'A fonte do kernel não corresponde ao patch; nenhuma alteração foi aplicada.' >&2
	exit 1
fi
patch --fuzz=0 --forward -p1 -d "$KERNEL_SOURCE" <"$PATCH_FILE"
echo 'Patch aplicado. Recompile o módulo bcm2835-audio para o kernel piCore exato.'
