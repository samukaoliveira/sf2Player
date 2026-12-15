#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KERNEL_SOURCE=${1:-}
DRIVER_FILE=drivers/staging/vc04_services/bcm2835-audio/bcm2835-pcm.c

if [ -z "$KERNEL_SOURCE" ] || [ ! -d "$KERNEL_SOURCE" ]; then
	echo "Uso: sh $0 /caminho/para/linux-piCore-6.1.68" >&2
	exit 2
fi
if [ ! -f "$KERNEL_SOURCE/$DRIVER_FILE" ] && [ -f "$KERNEL_SOURCE/src/$DRIVER_FILE" ]; then
	KERNEL_SOURCE="$KERNEL_SOURCE/src"
fi
if [ ! -f "$KERNEL_SOURCE/$DRIVER_FILE" ]; then
	echo "Fonte do driver BCM2835 não encontrada em $KERNEL_SOURCE/$DRIVER_FILE" >&2
	exit 1
fi

apply_patch_file() {
	patch_file=$1
	patch_name=$(basename "$patch_file")

	if patch --fuzz=0 --dry-run --reverse -p1 -d "$KERNEL_SOURCE" <"$patch_file" >/dev/null 2>&1; then
		echo "$patch_name já aplicado."
		return
	fi
	if ! patch --fuzz=0 --dry-run --forward -p1 -d "$KERNEL_SOURCE" <"$patch_file"; then
		echo "A fonte não corresponde a $patch_name; parei sem aplicar esse patch." >&2
		return 1
	fi
	patch --fuzz=0 --forward -p1 -d "$KERNEL_SOURCE" <"$patch_file"
	echo "$patch_name aplicado."
}

for PATCH_FILE in "$SCRIPT_DIR"/kernel-patches/*.patch; do
	[ -f "$PATCH_FILE" ] || continue
	apply_patch_file "$PATCH_FILE"
done

echo 'Recompile o módulo bcm2835-audio para o kernel piCore exato.'
