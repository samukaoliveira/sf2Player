# Driver PWM com DMA próprio (experimental)

Este protótipo adiciona uma placa ALSA `SamNat PWM` no piCore64 para o
Raspberry Pi 3B+. O módulo usa o DMAengine BCM2835 com DREQ 5 para alimentar o
FIFO estéreo do PWM diretamente, sem encaminhar os buffers PCM pelo serviço de
áudio VCHIQ do VideoCore. O motor FluidSynth e a interface do Synth continuam
iguais.

## Gerar para o kernel do piCore

É necessário ter a árvore configurada do kernel piCore 6.1.68, os cabeçalhos e
`Module.symvers` correspondentes, além de `aarch64-linux-gnu-gcc` e `dtc` no
Ubuntu. Gere o módulo e o overlay assim:

```sh
./raspicore/build-samnat-pwm-audio.sh /caminho/para/linux-piCore-6.1.68
```

O script grava `snd-samnat-pwm-audio.ko` e `samnat-pwm-audio.dtbo` em
`raspicore/pwm-dma/build/`. O módulo deve corresponder exatamente à versão,
configuração e símbolos do kernel inicializado no Pi.

O TPDF fica desligado por padrão; `SAMNAT_PWM_AUDIO_DITHER=1` gera uma
variante de comparação. Use `SAMNAT_PWM_AUDIO_OUTPUT` para separar os arquivos.
Atualize também o overlay: ele configura prioridades do DMA para este modo.

## Habilitar manualmente no piCore

Copie os dois arquivos gerados para a partição de boot e para a área persistente
do SamNat:

```sh
sudo install -m 0644 raspicore/pwm-dma/build/samnat-pwm-audio.dtbo \
  /ponto/de/montagem/boot/overlays/samnat-pwm-audio.dtbo
sudo install -D -m 0644 raspicore/pwm-dma/build/snd-samnat-pwm-audio.ko \
  /ponto/de/montagem/tce/samnat-synth-data/kernel/snd-samnat-pwm-audio.ko
```

Em `config.txt`, desligue a saída analógica do driver de firmware e habilite o
overlay:

```ini
dtparam=audio=off
dtoverlay=samnat-pwm-audio
```

Reinicie o Pi. O launcher tenta carregar o módulo persistente antes de iniciar
o app. Em **Configurações → Audio Buffer**, selecione `ALSA · SamNat PWM`; a
abertura usa `hw:` em 44,1 kHz, estéreo, S16_LE. Para voltar ao caminho atual,
remova `dtoverlay=samnat-pwm-audio`, restaure a configuração de áudio anterior
e reinicie.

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

No piCore, reúna esses dados com:

```sh
sudo /usr/local/bin/samnat-picore-check
```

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
buffer de 64x3 quadros usa 24.576, 12.288 ou 6.144 bytes DMA. O limite do buffer PCM é 16 KiB para limitar a
alocação DMA coerente. A maior taxa de transferências requer verificação de
GAPO/WERR e estabilidade no Pi, especialmente com carga de CPU e USB.

O TPDF opcional adiciona até 31 unidades PCM antes da modulação; uma etapa
PWM equivale a 512, 256 ou 128 unidades PCM, conforme a resolução. O parâmetro vale para os próximos
blocos convertidos e o padrão do script é desligado.

Para gerar as versões de comparação em pastas separadas, execute em
`prototipo-nativo/`:

```sh
SAMNAT_PWM_AUDIO_BITS=8 SAMNAT_PWM_AUDIO_OUTPUT="$PWD/raspicore/pwm-dma/build-mash8bit" \
  ./raspicore/build-samnat-pwm-audio.sh /caminho/para/linux-piCore-6.1.68
SAMNAT_PWM_AUDIO_BITS=9 SAMNAT_PWM_AUDIO_OUTPUT="$PWD/raspicore/pwm-dma/build-mash9bit" \
  ./raspicore/build-samnat-pwm-audio.sh /caminho/para/linux-piCore-6.1.68
```

As variantes ainda precisam ser comparadas no Raspberry: a menor taxa de DMA e
a maior resolução, por si só, não comprovam redução de ruído nem garantem a
mesma qualidade sonora. Use o mesmo perfil de buffer ALSA na comparação.

Para compilar explicitamente com TPDF ligado em uma pasta separada, execute em
`prototipo-nativo/`:

```sh
SAMNAT_PWM_AUDIO_DITHER=1 \
SAMNAT_PWM_AUDIO_OUTPUT="$PWD/raspicore/pwm-dma/build-tpdf" \
./raspicore/build-samnat-pwm-audio.sh /caminho/para/linux-piCore-6.1.68
```

Para compilar a variante sem TPDF para diagnóstico, execute em
`prototipo-nativo/`:

```sh
SAMNAT_PWM_AUDIO_DITHER=0 \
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

Este módulo é opt-in e não é incluído no pacote padrão. A versão com MASH 16x
precisa ser ouvida e medida no Pi. O TPDF é uma opção de comparação: pode
reduzir tons de quantização e também elevar o ruído. A compilação não substitui
a medição da qualidade,
da frequência de amostragem efetiva, dos underruns, da latência e do ruído na
saída analógica. A configuração de clock depende do clock PWM exposto pelo
device tree do kernel de destino.

O driver depende do controlador DMA BCM2835 (`CONFIG_DMA_BCM2835`), do PWM e do
sequenciador ALSA já presentes na imagem piCore. O overlay toma a propriedade
do nó PWM; não habilite simultaneamente outro driver para esse nó nem use o
PWM para uma segunda função.
