# Driver PWM com DMA próprio (experimental)

Este protótipo adiciona uma placa ALSA `SamNat PWM` no piCore64 para o
Raspberry Pi 3B+. O módulo usa o DMAengine BCM2835 com DREQ 5 para alimentar o
FIFO estéreo do PWM diretamente, sem encaminhar os buffers PCM pelo serviço de
áudio VCHIQ do VideoCore. O motor FluidSynth e a interface do Synth continuam
iguais.

No Raspberry Pi 3B+ com piCore 14.1 e kernel 6.1.68, o usuário relatou que a
variante **MASH de 8 bits com interpolação 8×** ficou perfeita em sua escuta.
Ela é a configuração recomendada para reproduzir esse resultado. A variante
de 7 bits/16× também teve baixa latência e pouco chiado, mas apresentou um
barulho contínuo que acompanhava um ritmo de atividade. A versão de 9 bits/4×
está disponível para comparação; ainda não há resultado de escuta registrado.
Essas observações não substituem medições nem estabelecem a causa do barulho.

## Gerar para o kernel do piCore

É necessário ter a árvore configurada do kernel piCore 6.1.68, os cabeçalhos e
`Module.symvers` correspondentes, além de `aarch64-linux-gnu-gcc` e `dtc` no
Ubuntu. Na pasta `prototipo-nativo`, gere a versão de 8 bits assim:

```sh
SAMNAT_PWM_AUDIO_BITS=8 \
SAMNAT_PWM_AUDIO_OUTPUT="$PWD/raspicore/pwm-dma/build-mash8bit" \
./raspicore/build-samnat-pwm-audio.sh /home/samuka/picore-kernel-6.1.68/src
```

Troque o último caminho se a árvore do kernel estiver em outro local. O script
grava `snd-samnat-pwm-audio.ko` e `samnat-pwm-audio.dtbo` em
`raspicore/pwm-dma/build-mash8bit/`. O módulo deve corresponder exatamente à
versão, configuração e símbolos do kernel inicializado no Pi. O script ainda
usa **7 bits por padrão** se `SAMNAT_PWM_AUDIO_BITS` não for definido; informe
`8` explicitamente para gerar a versão aprovada na escuta.

O TPDF fica desligado por padrão; `SAMNAT_PWM_AUDIO_DITHER=1` gera uma
variante de comparação. Use `SAMNAT_PWM_AUDIO_OUTPUT` para separar os arquivos.
Atualize também o overlay: ele configura prioridades do DMA para este modo.

## Instalar no pendrive

Desligue o Raspberry e conecte o pendrive ao Ubuntu. Confira os pontos de
montagem, que podem mudar a cada conexão:

```sh
findmnt | grep piCore
```

Nos comandos a seguir, o exemplo usa `/media/samuka/piCore64_TCE2` para a
partição de dados e `/media/samuka/piCore64_14` para a partição de boot. Ajuste
os dois caminhos conforme a saída do `findmnt`. Na pasta `prototipo-nativo`,
preserve o módulo anterior e instale a versão de 8 bits:

```sh
sudo cp -n \
  /media/samuka/piCore64_TCE2/tce/samnat-synth-data/kernel/snd-samnat-pwm-audio.ko \
  /media/samuka/piCore64_TCE2/tce/samnat-synth-data/kernel/snd-samnat-pwm-audio.ko.antes-dos-testes

sudo install -D -m 0644 \
  raspicore/pwm-dma/build-mash8bit/snd-samnat-pwm-audio.ko \
  /media/samuka/piCore64_TCE2/tce/samnat-synth-data/kernel/snd-samnat-pwm-audio.ko

sudo install -D -m 0644 \
  raspicore/pwm-dma/build-mash8bit/samnat-pwm-audio.dtbo \
  /media/samuka/piCore64_14/overlays/samnat-pwm-audio.dtbo
```

O primeiro comando presume que já exista um módulo instalado; em uma instalação
nova, não há módulo anterior a preservar. O `cp -n` mantém o primeiro backup
existente, sem substituí-lo. Em `/media/samuka/piCore64_14/config.txt`, confira
se o áudio do firmware está desligado e se o overlay SamNat está habilitado:

```ini
dtparam=audio=off
dtoverlay=samnat-pwm-audio
```

As opções `audio_pwm_mode` e `disable_audio_dither` são do áudio do firmware e
não configuram o modulador ou o dither deste driver.

Se o marcador de início automático foi renomeado para `autostart.disabled`
durante um teste, restaure-o antes de desmontar:

```sh
sudo mv /media/samuka/piCore64_TCE2/tce/samnat-synth-data/autostart.disabled \
  /media/samuka/piCore64_TCE2/tce/samnat-synth-data/autostart
```

Finalize a gravação e desmonte as duas partições:

```sh
sudo sync
sudo umount /media/samuka/piCore64_TCE2
sudo umount /media/samuka/piCore64_14
```

Inicie o Pi com o pendrive. O launcher tenta carregar o módulo persistente antes de iniciar
o app. Em **Configurações → Audio Buffer**, selecione `ALSA · SamNat PWM`; a
abertura usa `hw:` em 44,1 kHz, estéreo, S16_LE. Use o mesmo perfil de buffer
ao comparar versões.

Para restaurar o módulo salvo antes dos testes, desligue o Pi, monte a partição
de dados no Ubuntu e execute:

```sh
sudo cp \
  /media/samuka/piCore64_TCE2/tce/samnat-synth-data/kernel/snd-samnat-pwm-audio.ko.antes-dos-testes \
  /media/samuka/piCore64_TCE2/tce/samnat-synth-data/kernel/snd-samnat-pwm-audio.ko
sudo sync
sudo umount /media/samuka/piCore64_TCE2
```

Esse backup depende de o comando `cp -n` ter sido executado antes de instalar
a nova versão. Para voltar ao driver do firmware, restaure também as linhas de
áudio anteriores no `config.txt` e desabilite o overlay SamNat.

## Diagnóstico detalhado

O launcher grava em `tce/samnat-synth-data/logs/startup.log` o kernel em uso,
as linhas de áudio do `config.txt`, a presença do overlay, o resultado de cada
`modprobe`/`insmod`, os dispositivos ALSA, os nós `/dev/snd` e as mensagens do
kernel após o probe. O app registra em
`tce/samnat-synth-data/home/.samnat-synth/audio-worker.log` a saída de
`aplay -l`, a seleção de PCM, os argumentos e mensagens de inicialização do
FluidSynth e um snapshot do ALSA/kernel quando a saída abre ou falha. O driver
emite eventos de probe, alocação de buffer, preparação DMA, início/parada PWM e
primeiro período DMA no log do kernel. Na preparação, registra clock PWM real,
RANGE, relação clock/RANGE, taxa PCM e modo mark-space. No primeiro bloco PCM
não silencioso, registra os picos L/R; durante os callbacks DMA, monitora flags
de underrun, overrun e erro do FIFO PWM. Ao liberar o PCM, registra o total de
períodos DMA que observaram flags de erro.

Os limites DREQ e PANIC são registrados no log. Antes de habilitar as saídas,
o driver espera brevemente uma indicação de FIFO não vazio; não espera a flag
de FIFO cheio. O FIFO compartilhado intercala os dois canais.

Após desligar o Pi e montar a partição de dados no Ubuntu, procure o modulador,
o clock e erros PWM nos registros persistentes:

```sh
grep -a -nE 'PCM modulator|PWM timing|PWM FIFO/status|DMA first period' \
  /media/samuka/piCore64_TCE2/tce/samnat-synth-data/logs/startup.log \
  /media/samuka/piCore64_TCE2/tce/samnat-synth-data/home/.samnat-synth/audio-worker.log
```

Ajuste o ponto de montagem se necessário. A linha `PCM modulator` indica a
resolução, a interpolação e o estado do dither do módulo carregado. As
mensagens registradas dependem de quando os snapshots de diagnóstico ocorrem;
a ausência de uma linha não comprova que uma configuração foi carregada.

## Modulação e dither

O PCM estéreo de 44,1 kHz usa interpolação linear e um modulador sigma-delta
MASH 1-1 de segunda ordem para PWM mark-space. A versão padrão usa 7 bits e
interpolação de 16×. É possível compilar variantes de 8 bits/8× ou 9 bits/4×
com `SAMNAT_PWM_AUDIO_BITS=8` ou `9`. As três solicitam o mesmo clock de
90.316.800 Hz; as frequências PWM são, respectivamente, 705.600, 352.800 e
176.400 Hz. A interpolação causal acrescenta até um
quadro PCM de atraso e não substitui um filtro de interpolação de alta ordem.
Essa é uma implementação independente inspirada na descrição pública do modo
2 do firmware, não uma cópia de seus coeficientes ou filtro.

Na versão de 7 bits o DMA transfere 32 palavras por quadro PCM (128 bytes);
nas versões de 8 e 9 bits transfere 16 e 8 palavras, respectivamente. Um
buffer de 64x3 quadros usa 24.576, 12.288 ou 6.144 bytes DMA. O limite do
buffer PCM é 16 KiB para limitar a alocação DMA coerente. A taxa de
transferências requer verificação de
GAPO/WERR e estabilidade no Pi, especialmente com carga de CPU e USB.

O TPDF opcional adiciona até 31 unidades PCM antes da modulação; uma etapa
PWM equivale a 512, 256 ou 128 unidades PCM, conforme a resolução. O parâmetro
vale para os próximos blocos convertidos e o padrão do script é desligado.

Para gerar as versões de comparação em pastas separadas, execute em
`prototipo-nativo/`:

```sh
SAMNAT_PWM_AUDIO_BITS=8 SAMNAT_PWM_AUDIO_OUTPUT="$PWD/raspicore/pwm-dma/build-mash8bit" \
  ./raspicore/build-samnat-pwm-audio.sh /caminho/para/linux-piCore-6.1.68
SAMNAT_PWM_AUDIO_BITS=9 SAMNAT_PWM_AUDIO_OUTPUT="$PWD/raspicore/pwm-dma/build-mash9bit" \
  ./raspicore/build-samnat-pwm-audio.sh /caminho/para/linux-piCore-6.1.68
```

A escuta de 8 bits foi aprovada pelo usuário; não há resultado registrado da
versão de 9 bits. A menor taxa de DMA e a maior resolução, por si só, não
comprovam a causa de um ruído nem garantem a mesma qualidade sonora. Para
instalar 9 bits, use o procedimento da seção anterior e substitua
`build-mash8bit` por `build-mash9bit` no caminho dos arquivos.

Para compilar explicitamente com TPDF ligado em uma pasta separada, execute em
`prototipo-nativo/`:

```sh
SAMNAT_PWM_AUDIO_BITS=8 SAMNAT_PWM_AUDIO_DITHER=1 \
SAMNAT_PWM_AUDIO_OUTPUT="$PWD/raspicore/pwm-dma/build-tpdf" \
./raspicore/build-samnat-pwm-audio.sh /caminho/para/linux-piCore-6.1.68
```

Para compilar a variante sem TPDF para diagnóstico, execute em
`prototipo-nativo/`:

```sh
SAMNAT_PWM_AUDIO_BITS=8 SAMNAT_PWM_AUDIO_DITHER=0 \
SAMNAT_PWM_AUDIO_OUTPUT="$PWD/raspicore/pwm-dma/build-no-dither" \
./raspicore/build-samnat-pwm-audio.sh /caminho/para/linux-piCore-6.1.68
```

No terminal do PiCore, confira e alterne o parâmetro:

```sh
cat /sys/module/snd_samnat_pwm_audio/parameters/dither
# Pare e inicie a reprodução; para comparar sem dither:
sudo sh -c 'echo 0 > /sys/module/snd_samnat_pwm_audio/parameters/dither'
# Para reativar:
sudo sh -c 'echo 1 > /sys/module/snd_samnat_pwm_audio/parameters/dither'
```

O `disable_audio_dither=1` do `config.txt` controla o dither do áudio analógico
gerado pelo firmware da Raspberry Pi. Ele não altera este driver ALSA próprio;
com o overlay SamNat ativo, a conversão PWM é feita pelo código deste módulo.

## Estado e limitações

Este módulo é opt-in e não é incluído no pacote padrão. A escuta da versão
8 bits/8× teve resultado positivo no equipamento do usuário; ainda não há
medições instrumentais de latência, frequência, underruns ou ruído. O TPDF é
uma opção de comparação: pode reduzir tons de quantização e também elevar o
ruído. A configuração de clock depende do clock PWM exposto pelo device tree do
kernel de destino; confira o valor efetivo nos logs.

Durante a investigação da versão de 7 bits, o barulho permaneceu após apagar o
LED de atividade, copiar extensões para RAM, remover o pendrive depois do boot
e remover o display. Esses testes não identificaram a causa. Para outros
testes, desligue o Pi antes de remover o pendrive; `copy2fs.flg` copia extensões
para RAM, mas os dados persistentes e SoundFonts continuam no armazenamento.

O driver depende do controlador DMA BCM2835 (`CONFIG_DMA_BCM2835`), do PWM e do
sequenciador ALSA já presentes na imagem piCore. O overlay toma a propriedade
do nó PWM; não habilite simultaneamente outro driver para esse nó nem use o
PWM para uma segunda função.
