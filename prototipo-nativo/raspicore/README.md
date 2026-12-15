# SamNat Synth no piCore64 — Raspberry Pi 3B+

Esta adaptação usa o AppDir ARM64 do projeto e empacota o app como uma extensão
`.tcz` do piCore. O roteiro atual mira a imagem local
`piCore64-14.1.0.img`, que suporta Raspberry Pi 3 e vem com kernel 6.1.68. Não
grava nem recompila a imagem original.

O piCore executa extensões a partir de `tce/optional` e mantém a pasta TCE como
área persistente. A extensão inclui Qode, NodeGui/Qt LinuxFB, MIDI nativo,
FluidSynth, ALSA userspace, ferramentas de teste e fontes tipográficas. Os SF2
ficam fora da extensão, em `tce/samnat-synth-data/soundfonts`, para persistirem
sem fazer parte do sistema em RAM.

## 1. Gerar o pacote piCore

No Ubuntu, na pasta `prototipo-nativo`, rode o comando único:

```sh
./raspicore/build-picore-app.sh
```

Se ainda não existir um AppDir, o script compila o app ARM64 com Docker/QEMU;
essa etapa pode demorar porque compila o Qode. Depois, ele monta a extensão
piCore. As fontes e caches permanecem em `.cache/picore-arm64-work`, dentro de
`prototipo-nativo`, e ficam ignorados pelo Git.

O build piCore usa um container, cache e AppDir exclusivos: o container
`samnat-picore-arm64-builder`, o cache `.cache/picore-arm64-work` e o AppDir
`raspicore/build/SamNatSynthARM64.AppDir`. Isso permite executá-lo em paralelo
com o build Buildroot para Raspberry sem compartilhar o estado do APT ou os
arquivos de saída. A extensão final fica em
`raspicore/release-picore/SamNatSynth.tcz`.
Os arquivos `.deb` completos já baixados pelo outro build são copiados para o
cache isolado do piCore para evitar novo download; a instalação no container
piCore ocorre uma vez, pois cada container mantém seu próprio estado do dpkg.

O staging de cada execução fica em `.cache/picore-arm64-work/app-root/`, sem
apagar compilações anteriores. O empacotamento reutiliza o mesmo container
persistente do build ARM64; não reinstala dependências APT a cada execução. O
empacotador não inclui SoundFonts na extensão; ela declara a extensão oficial
`alsa.tcz` como dependência para disponibilizar os módulos de áudio do kernel.
O instalador copia os 130 SoundFonts que acompanham a versão Android e os
cinco timbres necessários à cena inicial da versão nativa,
preservando as categorias em `Banco de Pianos`, `Banco de EP's`, `Banco de
Pads` e demais pastas. Os 130 bancos Android ocupam aproximadamente 1,3 GB; o
instalador calcula o espaço necessário e não sobrescreve arquivos que já existam.

## 2. Preparar a imagem que já foi baixada

Grave a imagem piCore em um pendrive e expanda a partição ext4 `p2` para caber a
extensão, os 130 SF2 Android, os cinco timbres iniciais e ao menos 512 MB livres. A imagem baixada tem uma
`p2` de 16 MB, insuficiente para o app e os SoundFonts. Depois de montar as
duas partições no Ubuntu, execute:

```sh
sudo ./raspicore/install-picore-usb.sh /ponto/de/montagem/da-p2 /ponto/de/montagem/da-p1
```

O primeiro argumento é a partição ext4 que contém `tce/`; o segundo é a
partição FAT de boot com `config.txt`. O instalador verifica espaço, copia a
extensão, os 130 SF2 Android e os cinco timbres iniciais sem sobrescrever arquivos
existentes, adiciona a extensão a `onboot.lst` (incluindo a dependência ALSA),
ativa o início automático e configura o overlay MPI3501/XPT2046. O primeiro
boot precisa de rede cabeada para baixar `alsa.tcz` e os módulos de kernel
ALSA, caso eles ainda não estejam em `tce/optional`. Para deixar o Pi sem
dependência de rede, ainda no Ubuntu e com as duas partições montadas, rode:

```sh
./raspicore/install-picore-alsa-usb.sh
```

O script usa por padrão `/media/$USER/piCore64_TCE` e
`/media/$USER/piCore64_14`; também aceita esses dois pontos de montagem como
argumentos. Ele identifica a versão do kernel pelo `config.txt`, baixa as
extensões ALSA correspondentes, confere os checksums antes e depois da cópia e
grava o log em `/tmp/samnat-picore-alsa-AAAAmmdd-HHMMSS.log`. Se ocorrer um
erro, mostra o comando e a linha que falharam, preserva o log e aguarda Enter
quando executado em um terminal interativo. Ele não grava a imagem nem altera
partições.

## 3. Diagnóstico no piCore

Após o primeiro boot, o app abre automaticamente no framebuffer. Os registros
persistem em `tce/samnat-synth-data/logs/startup.log` e os dados do app ficam
em `tce/samnat-synth-data/home/.samnat-synth`. Para inspecionar hardware no
console:

```sh
sudo /usr/local/bin/samnat-picore-check
```

Para desativar a inicialização automática, remova o marcador
`tce/samnat-synth-data/autostart`. O app pode então ser iniciado manualmente
com `sudo /usr/local/bin/samnat-picore-launch`.

O uso do painel depende do overlay `piscreen.dtbo` presente na imagem. O áudio
depende dos módulos ALSA do kernel piCore e de o sequenciador ALSA estar
disponível em `/dev/snd/seq`; o diagnóstico confirma esses dispositivos antes
de investigar MIDI ou FluidSynth.

O áudio do app usa `samnat-fluidsynth`, um adaptador nativo ligado diretamente
à `libfluidsynth`; ele abre a saída ALSA e encaminha MIDI pela API C. O
FluidSynth usa três núcleos de síntese (0–2). A thread ALSA de renderização
recebe afinidade ao núcleo 3 e prioridade de tempo real. Essa afinidade reserva
o núcleo para a thread de áudio do app; o kernel e outros processos ainda podem
ser escalonados nele. Slots com volume zero são excluídos do roteamento de novas
notas MIDI e do teclado virtual; as notas já iniciadas ainda recebem seus
eventos de encerramento.

### Perfil agressivo de latência PWM

No PCM onboard BCM2835, o app usa `hw:` direto para evitar a camada de conversão
`plughw`; se a abertura direta falhar, tenta `plughw` automaticamente. Outros
dispositivos, como DACs USB, continuam usando `plughw`. O app solicita prioridade
de áudio 85 e muda o governador de CPU para `performance`.
Em uma instalação sem perfil salvo, o perfil compacto inicial passa a ser
`320x3`; uma configuração já salva pelo usuário continua prevalecendo. Essas
mudanças reduzem trabalho e variação de frequência na CPU.

Em **Configurações → Audio Buffer**, o seletor **CPU** permite comparar três
afinidades: 2 núcleos para síntese e a thread de áudio autorizada a rodar nas
CPUs 2–3 (padrão), 3 núcleos para síntese e CPU 3 para áudio, ou 4 núcleos de
síntese com áudio compartilhado entre os quatro. A thread de áudio é única; no
perfil 2+2, o Linux escolhe entre as duas CPUs permitidas. Aplicar um perfil
reinicia o FluidSynth e recarrega os timbres. O monitor mostra a carga total de
cada CPU e identifica a distribuição selecionada.

O instalador também remove o antigo bloco SamNat que limitava o `arm_freq` a
1300 MHz. Sem uma frequência manual, o Pi 3B+ volta ao máximo padrão de
1400 MHz; o firmware ainda pode reduzir o clock por temperatura ou alimentação.
O script `set-picore-clock-usb.sh` mantém esse comportamento e preserva uma
cópia anterior do `config.txt`.

Para permitir períodos reais abaixo de 444 frames, o kernel precisa do patch
`kernel-patches/0001-bcm2835-audio-5ms-period.patch`. Ele reduz a restrição do
driver BCM2835 de 10 ms para 5 ms e reduz a restrição mínima do período de 1 KiB
para 896 bytes. A 44,1 kHz, estéreo S16_LE e alinhamento de 16 bytes, o período
mínimo negociável passa a 224 frames (5,08 ms); com o padrão `320x3`, o buffer
esperado é 960 frames (21,77 ms). Esses tempos descrevem o tamanho configurado
do buffer, não o valor instantâneo de `delay`.

O firmware continua atualizando a posição aproximadamente a cada 10 ms. O
driver já preserva o offset entre períodos e notifica o ALSA uma vez por
atualização; o núcleo PCM consulta a posição atual mesmo se mais de um período
passou. Assim, reduzir o período configurado não aumenta artificialmente a
frequência de notificações VCHIQ.

O patch `0002-bcm2835-audio-limit-vchiq-queue.patch` limita também a fila
pendente no serviço de áudio do VideoCore a dois períodos, sem reduzir o buffer
visível de três períodos do ALSA. No perfil `320x3`, isso limita a fila remota
a 640 frames (cerca de 14,5 ms a 44,1 kHz), em vez de permitir que ela alcance
os 960 frames do buffer ALSA. O ponteiro continua avançando somente nas
confirmações reais do VCHIQ. Esse limite é conservador para cobrir a atualização
de posição próxima de 10 ms; a redução observada de atraso depende de quanto da
latência atual está nessa fila do VideoCore.

Esses patches continuam usando o caminho VCHIQ/VideoCore do `snd-bcm2835`;
eles não transferem o áudio por DMA controlado pelo Linux. O próximo estágio
para DMA próprio é um driver ALSA experimental que reserve o PWM onboard, use
o DREQ 5 do PWM e publique uma PCM estéreo independente. Esse driver precisa
ser compilado contra o kernel exato do piCore e testado com a saída analógica
antes de substituir o módulo atual. Até lá, os patches acima são a rota de
fallback e podem ser removidos sem alterar o motor FluidSynth.

O protótipo de ALSA com acesso direto ao PWM e ao DMA está em
[`pwm-dma/README.md`](pwm-dma/README.md). Ele fica desativado por padrão e exige
compilação para o kernel piCore exato e medição física antes do uso contínuo.

O build padrão de `SamNatSynth.tcz` não recompila o kernel. Aplique o patch à
árvore exata do kernel piCore 6.1.68 e recompile `bcm2835-audio` usando a
configuração e os símbolos (`Module.symvers`) desse kernel:

```sh
sh ./raspicore/apply-picore-audio-kernel-patch.sh /caminho/para/linux-piCore-6.1.68
```

O módulo customizado precisa substituir o `snd-bcm2835.ko` do pacote
`alsa-modules-6.1.68-piCore-v8.tcz` e ser carregado antes de iniciar o app. Sem
esse módulo, a negociação continuará em 444 frames por período. O kernel
piCore compatível, sua configuração e `Module.symvers` não estão incluídos
neste repositório, então o patch está preparado, mas o módulo não é compilado
nem instalado automaticamente pelo build da extensão.

### LCD MPI3501 e XPT2046 no piCore 14.1

Para a imagem com kernel `6.1.68-piCore-v8`, o script
`install-picore-lcd-usb.sh` instala o overlay `tft35a` do LCD-show e as
extensões gráficas e de toque específicas desse kernel. Elas devem estar no
cache `.cache/picore-lcd`, incluindo seus metadados e checksums. Com as duas
partições montadas no Ubuntu:

```sh
sudo ./raspicore/install-picore-lcd-usb.sh /media/$USER/piCore64_TCE /media/$USER/piCore64_14
```

O overlay SPI pode criar um framebuffer mesmo quando a tela está desconectada;
nesse caso o app pode escolher essa saída em vez do HDMI. Os arquivos
`config.before-samnat-lcd.txt` e `onboot.before-samnat-lcd.lst` preservam a
configuração anterior. O funcionamento e a calibração do toque precisam ser
verificados com a tela conectada e alimentação adequada.

No dispositivo, abra **Configurações > Tela · 270°** para testar a orientação
invertida. O Pi reinicia e mostra um botão de confirmação por 60 segundos. Se
270° não for confirmado, a configuração original é restaurada e o Pi reinicia.
Um watchdog também restaura a configuração anterior caso o app não consiga iniciar.

### Calibração do touch por pontos

Na interface compacta, abra Configurações e selecione
**Calibração da tela touch**. Com teclado conectado, F8 também inicia o teste depois que
o aplicativo estiver aberto. Uma tela cobre a interface e mostra 13 pontos:
toque no centro de cada alvo piscante e solte. O próximo aparece dois segundos
depois; o alvo permanece até receber um toque válido. Esc cancela; sem toque,
o teste termina após dois minutos. Os toques durante o teste não acionam os
controles do aplicativo.

O log JSONL fica em `tce/samnat-synth-data/logs/touch-calibration-*.jsonl` e
registra o tamanho da tela, limites do dispositivo, posição de cada alvo em
 pixels, mediana de cada toque no dispositivo, coordenadas normalizadas,
quantidade de amostras, matriz e erros em pixels. O relógio do piCore pode
estar incorreto; use o nome e a ordem dos arquivos para distinguir as sessões.
Cada matriz fica vinculada à rotação em que foi calibrada. Ao trocar entre
90° e 270°, a ponte inverte os dois eixos da calibração antiga; uma calibração
feita na orientação atual passa a ser usada sem inversão adicional. Matrizes
antigas sem rotação são consideradas calibradas em 90°.

Nove pontos ajustam o mapeamento e quatro pontos diferentes conferem o
resultado. Para telas com resposta curva, o ajuste usa um modelo quadrático;
quando os dados forem quase lineares, mantém o modelo afim. Só aplica se o
maior erro dos pontos de ajuste não exceder 45 pixels e o maior erro de teste
não exceder 30 pixels. A matriz anterior é copiada ao lado do log antes da
troca atômica. Cancelamento, dados insuficientes e erro excessivo preservam a
calibração anterior. Matrizes antigas de seis coeficientes continuam aceitas.
O novo valor é carregado pela ponte sem reiniciar. Depois confira também os
cantos e a resposta durante o uso.

Para criar a extensão usando o AppDir ARM64 já existente:

```sh
cd /home/samuka/workspace/sf2Player/prototipo-nativo
./raspicore/build-picore-app.sh
```

Com o pendrive montado no Ubuntu, atualize apenas a extensão do SamNat:

```sh
sudo ./raspicore/install-touch-calibration-usb.sh /media/$USER/piCore64_TCE
```

Se o toque estiver desalinhado demais para abrir o botão, acrescente
`--calibrate-on-boot` ao comando. A tela de calibração será aberta uma vez
após o aplicativo iniciar e o marcador será removido quando o teste começar.
O instalador preserva uma cópia da extensão anterior; não altera SoundFonts,
overlay ou matriz de calibração. Ele exige uma instalação SamNat já existente.
