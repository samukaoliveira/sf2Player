#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
project=$(cd -- "$here/.." && pwd)
cache=${SAMNAT_BUILD_CACHE:-$project/.cache/buildroot-pi3bplus}
source_dir=${BUILDROOT_SOURCE:-$cache/source}
output=${BUILDROOT_OUTPUT:-$cache/output}
export BR2_DL_DIR=${BR2_DL_DIR:-$cache/downloads}
export SAMNAT_RPI_APPDIR=${SAMNAT_RPI_APPDIR:-$project/raspberry/build/SamNatSynthARM64.AppDir}
export SAMNAT_SOUNDFONTS_DIR=${SAMNAT_SOUNDFONTS_DIR:-$project/soundfonts}
release=${SAMNAT_RELEASE_DIR:-$project/raspberry/release-raspberry}
jobs=${JOBS:-1}
version=2026.08
checksum=87aaca4164ea9d5c8085854953018263f7963f07c22e73a2a2185cc98c581c34

case "$jobs" in ''|*[!0-9]*|0) echo 'JOBS deve ser um inteiro positivo.' >&2; exit 2 ;; esac
if [[ ! -d "$SAMNAT_SOUNDFONTS_DIR" ]] || [[ -z $(find "$SAMNAT_SOUNDFONTS_DIR" -type f -iname '*.sf2' -print -quit) ]]; then
  echo 'Informe SAMNAT_SOUNDFONTS_DIR com os SF2 da instalação.' >&2
  exit 1
fi
if [[ ! -x "$SAMNAT_RPI_APPDIR/AppRun" || ! -x "$SAMNAT_RPI_APPDIR/qode" ]]; then
  echo 'Gerando o runtime ARM64 com o construtor existente.'
  SAMNAT_APPDIR="$SAMNAT_RPI_APPDIR" "$project/raspberry/build-appdir-rpi3.sh"
fi
mkdir -p "$cache" "$BR2_DL_DIR" "$output" "$release"
if [[ ! -f "$source_dir/Makefile" ]]; then
  archive="$cache/buildroot-$version.tar.xz"
  if [[ ! -f "$archive" ]]; then
    curl -fL --retry 3 "https://buildroot.org/downloads/buildroot-$version.tar.xz" -o "$archive.part"
    mv "$archive.part" "$archive"
  fi
  printf '%s  %s\n' "$checksum" "$archive" | sha256sum -c -
  if [[ -e "$source_dir" ]]; then
    echo "Diretório de fontes já existe sem Makefile: $source_dir" >&2
    exit 1
  fi
  extract=$(mktemp -d "$cache/extract.XXXXXX")
  trap 'rm -rf "$extract"' EXIT
  tar -xJf "$archive" -C "$extract"
  mkdir -p "$(dirname "$source_dir")"
  mv "$extract/buildroot-$version" "$source_dir"
  rm -rf "$extract"
  trap - EXIT
fi
if ! grep -Eq "^export BR2_VERSION := $version$" "$source_dir/Makefile"; then
  echo "A árvore Buildroot precisa ser da versão $version." >&2
  exit 1
fi

# The writable root contains the app, the SF2 library and user data.
app_mib=$(du -sm --apparent-size "$SAMNAT_RPI_APPDIR" | awk '{print $1}')
fonts_mib=$(du -sm --apparent-size "$SAMNAT_SOUNDFONTS_DIR" | awk '{print $1}')
root_mib=$((app_mib + fonts_mib + 1024))
(( root_mib >= 1536 )) || root_mib=1536
if [[ -n ${SAMNAT_ROOTFS_MIB:-} ]]; then
  case "$SAMNAT_ROOTFS_MIB" in *[!0-9]*|0) echo 'SAMNAT_ROOTFS_MIB inválido.' >&2; exit 2 ;; esac
  (( SAMNAT_ROOTFS_MIB >= root_mib )) || { echo "Use ao menos $root_mib MiB para a raiz." >&2; exit 2; }
  root_mib=$SAMNAT_ROOTFS_MIB
fi
build=(make -C "$source_dir" "O=$output" "BR2_EXTERNAL=$here" "BR2_DL_DIR=$BR2_DL_DIR")
"${build[@]}" samnat_rpi3bplus_defconfig
sed -i -e "s/^BR2_JLEVEL=.*/BR2_JLEVEL=$jobs/" \
  -e "s/^BR2_TARGET_ROOTFS_EXT2_SIZE=.*/BR2_TARGET_ROOTFS_EXT2_SIZE=\"${root_mib}M\"/" "$output/.config"
"${build[@]}" olddefconfig

# Local packages are resynchronized when their source changes.
for pkg in samnat-rpi-runtime samnat-rpi-pwm; do
  if compgen -G "$output/build/$pkg-*/.stamp_rsynced" >/dev/null; then
    "${build[@]}" "$pkg-dirclean"
  fi
done
"${build[@]}" -j1
image="$output/images/sdcard.img"
[[ -f "$image" ]] || { echo 'Imagem sdcard.img ausente.' >&2; exit 1; }
name=SamNatSynthPi3BPlus-Buildroot-arm64.img.gz
gzip -1 -c "$image" > "$release/$name.part"
mv "$release/$name.part" "$release/$name"
(cd "$release" && sha256sum "$name" > "$name.sha256")
printf 'Imagem pronta em %s\n' "$release/$name"
