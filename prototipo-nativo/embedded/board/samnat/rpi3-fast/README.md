# SamNat Synth no Raspberry Pi 3B+

Alvo Buildroot ARM64 para o Pi 3B+ com display MPI3501 e XPT2046. O aplicativo
continua sendo o Qode/NodeGui do projeto, com o motor nativo FluidSynth do
piCore. A configuração x86 e o alvo Raspberry anterior permanecem disponíveis.

## Gerar a imagem

No Linux, instale as dependências de host do Buildroot e do construtor ARM64
existente. Para gerar o AppDir pela primeira vez, esse construtor usa Docker
com execução ARM64 via binfmt/QEMU, conforme `raspberry/README.md`.

Na pasta `prototipo-nativo`, informe a biblioteca SF2 usada na instalação.

```sh
SAMNAT_SOUNDFONTS_DIR=/caminho/para/soundfonts \
  JOBS=2 ./embedded/build-image-rpi3bplus.sh
```

O repositório não contém os arquivos SF2. O diretório informado é copiado
recursivamente, preservando as categorias. O app usa
`Pianos/k-pc88.sf2` como padrão quando disponível. Os demais nomes usados na
cena inicial seguem as definições existentes em `src/index.js`.

O script reutiliza `raspberry/build/SamNatSynthARM64.AppDir` quando disponível.
Para usar outro runtime, defina `SAMNAT_RPI_APPDIR` com o caminho absoluto.
Após alterar dependências npm ou o runtime nativo, regenere o AppDir com
`raspberry/build-appdir-rpi3.sh` antes de gerar a imagem. As fontes JS atuais
são sempre copiadas para a imagem.

Buildroot 2026.08 e o commit do kernel são fixados na configuração. A árvore,
os downloads e a saída ficam em `.cache/buildroot-pi3bplus`. É possível usar
`BUILDROOT_SOURCE`, `BUILDROOT_OUTPUT`, `BR2_DL_DIR` e
`SAMNAT_RELEASE_DIR` para outros caminhos absolutos. `JOBS` vale 1 por
padrão. A raiz ext4 é dimensionada pelo app e pelos SF2, com 1 GiB de
reserva. `SAMNAT_ROOTFS_MIB` permite aumentar esse tamanho.

A saída é `raspberry/release-raspberry/SamNatSynthPi3BPlus-Buildroot-arm64.img.gz`
e o respectivo `.sha256`. Confira o dispositivo inteiro com `lsblk` antes de
gravá-lo. O comando abaixo apaga o conteúdo do dispositivo escolhido.

```sh
gzip -dc raspberry/release-raspberry/SamNatSynthPi3BPlus-Buildroot-arm64.img.gz \
  | sudo dd of=/dev/sdX bs=4M conv=fsync status=progress
```

## Inicialização

- O firmware carrega o kernel e o overlay do painel. O kernel monta a raiz
  ext4 diretamente, sem initramfs.
- Os drivers essenciais de armazenamento, SPI, painel, toque, ALSA, USB e
  Ethernet ficam no kernel. A ponte de toque é iniciada assim que o dispositivo
  aparece.
- O init inicia o udev e o DHCP em segundo plano. A sessão abre o LinuxFB
  assim que o framebuffer está disponível. A espera tem limite para permitir
  a saída de vídeo alternativa quando o painel não está conectado.
- O app usa o motor C do projeto, medição de pico/latência, MIDI, cenas,
  configurações de buffer e CPU, calibração e rotação de tela. Os dados ficam
  em `/data/home/.samnat-synth` na raiz gravável. `/boot/config.txt` fica
  montado para a rotação com confirmação e restauração.
- O driver PWM/DMA experimental de 8 bits e seu overlay são incluídos para
  uso opcional. A configuração padrão utiliza o áudio onboard do firmware.
  Para testar o driver próprio, em `/boot/config.txt` substitua
  `dtparam=audio=on` por `dtoverlay=samnat-pwm-audio` e reinicie. O módulo
  corresponde ao kernel da imagem. O driver experimental assume o PWM,
  portanto não habilite os dois caminhos simultaneamente.
- Para uma DAC I2S PCM5102 compatível com o overlay HiFiBerry DAC, use
  `dtoverlay=hifiberry-dac` no lugar de `dtparam=audio=on` e reinicie.

O app usa Ethernet via DHCP para acesso à rede. Uma sessão de manutenção
está disponível em `Ctrl+Alt+F2`. Para voltar ao app, use `Ctrl+Alt+F1`.

## Medir no Pi

```sh
cat /run/samnat-session.log
cat /run/samnat-udev.log
cat /proc/asound/cards
```

O log da sessão inclui marcos de uptime, incluindo a janela e a carga dos
timbres. Para medir o boot completo, cronometre desde a alimentação até o app
estar tocável. Compare com o mesmo cartão, display, saída de áudio e SF2.
O uptime do Linux não inclui o tempo anterior ao kernel. O ganho real depende
do cartão, firmware e volume dos timbres e precisa ser medido no hardware.
