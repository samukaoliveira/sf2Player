#!/usr/bin/env bash
set -euo pipefail

RASPICORE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DRIVER_DIR="$RASPICORE_DIR/pwm-dma"
KERNEL_BUILD=${1:-}
OUTPUT_DIR=${SAMNAT_PWM_AUDIO_OUTPUT:-$DRIVER_DIR/build}
CROSS_COMPILE=${CROSS_COMPILE:-aarch64-linux-gnu-}
PWM_DITHER=${SAMNAT_PWM_AUDIO_DITHER:-0}
PWM_BITS=${SAMNAT_PWM_AUDIO_BITS:-7}

if [[ "$PWM_DITHER" != 0 && "$PWM_DITHER" != 1 ]]; then
	echo "SAMNAT_PWM_AUDIO_DITHER deve ser 0 ou 1." >&2
	exit 2
fi
if [[ "$PWM_BITS" != 7 && "$PWM_BITS" != 8 && "$PWM_BITS" != 9 ]]; then
	echo "SAMNAT_PWM_AUDIO_BITS deve ser 7, 8 ou 9." >&2
	exit 2
fi

if [[ -z "$KERNEL_BUILD" || ! -f "$KERNEL_BUILD/Makefile" ]]; then
	echo "Uso: $0 /caminho/para/linux-piCore-6.1.68-configurado" >&2
	echo "O diretório precisa conter a configuração ARM64 e Module.symvers do kernel de destino." >&2
	exit 2
fi
if [[ ! -f "$KERNEL_BUILD/Module.symvers" ]]; then
	echo "Module.symvers ausente em '$KERNEL_BUILD'; configure e compile o kernel piCore antes." >&2
	exit 1
fi
if ! command -v dtc >/dev/null 2>&1; then
	echo "dtc não encontrado; instale device-tree-compiler para gerar o overlay." >&2
	exit 1
fi

make -C "$KERNEL_BUILD" M="$DRIVER_DIR" ARCH=arm64 \
	CROSS_COMPILE="$CROSS_COMPILE" \
	KCFLAGS="${KCFLAGS:+$KCFLAGS }-DSAMNAT_PWM_DEFAULT_DITHER=$PWM_DITHER -DSAMNAT_PWM_BITS=$PWM_BITS" \
	modules
mkdir -p "$OUTPUT_DIR"
install -m 0644 "$DRIVER_DIR/snd-samnat-pwm-audio.ko" \
	"$OUTPUT_DIR/snd-samnat-pwm-audio.ko"
dtc -@ -I dts -O dtb \
	-o "$OUTPUT_DIR/samnat-pwm-audio.dtbo" \
	"$DRIVER_DIR/samnat-pwm-audio-overlay.dts"

echo "Módulo PWM de $PWM_BITS bits e overlay gerados em '$OUTPUT_DIR'."
echo "Compile contra o kernel exato do PiCore; não carregue em outra versão de kernel."
