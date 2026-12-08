# Checklist de paridade: Android recente → RasPiCore

Comparação entre `android-3.0` (`8d5efc4`, 8 dez. 2026) e `RasPiCore` (`raspCore-2.3.0`, `2bbcdd7`). O Android tem funcionalidades de plataforma próprias; abaixo estão as diferenças de produto que podem ser levadas ao app nativo usado no piCore.

## Implementar no app compartilhado

- [ ] **Player de arquivo MIDI Standard**
  - [ ] Abrir `.mid`/`.midi` pelo seletor de arquivos e validar formatos 0 e 1.
  - [ ] Reproduzir, pausar, retomar e parar; mostrar arquivo/estado no transporte.
  - [ ] Avançar e voltar um compasso e ajustar velocidade de 0,5× a 2×.
  - [ ] Interpretar andamento, assinatura de compasso, mudanças de programa/banco e eventos de nota; liberar notas ao pausar, buscar, terminar ou trocar de arquivo.
  - [ ] Isolar os canais/notas do player das entradas MIDI físicas e do teclado virtual; evitar note-off indevido quando fontes diferentes tocam a mesma nota.
  - [ ] Preparar e carregar os presets necessários para a reprodução, com estado de carregamento e erros compreensíveis.
- [ ] **Controles de timbre por parte**
  - [ ] Adicionar Attack, Decay, Sustain e Release e persistir/restaurar esses valores em cenas.
  - [ ] Adicionar Cutoff e Resonance e persistir/restaurar esses valores em cenas.
  - [ ] Aplicar os parâmetros no preset carregado e reaplicá-los ao trocar SoundFont, banco/programa ou cena.
  - [ ] Confirmar limites, escala/curva dos controles e resposta audível no FluidSynth Linux usado pelo piCore.
- [ ] **Troca de cena enquanto há notas sustentadas**
  - [ ] Ao trocar cena, encaminhar novas notas para canais da cena ativa sem cortar as notas que ainda soam na cena anterior.
  - [ ] Reter o roteamento da nota original para enviar o note-off ao canal correto, inclusive quando há múltiplos controladores e notas sobrepostas.
  - [ ] Reaproveitar canais/bancos de cena somente depois de liberar notas e controles sustentados, sem deixar notas presas.
- [ ] **Troca de timbre sem corte ou nota presa**
  - [ ] Definir e implementar a política de note-off/cauda ao trocar preset ou SoundFont em uma parte ativa.
  - [ ] Conferir também remoção de parte, carregamento de cena e parada do player MIDI.

## Já existe no RasPiCore; validar após as mudanças

- [x] Polifonia configurada em 160 vozes e monitor de vozes no app compartilhado; o commit `2bbcdd7` já trata a polifonia no RasPiCore. Não é uma pendência de portabilidade do Android.
- [x] O app nativo já tem até oito partes, teclado virtual, cenas, MIDI Learn, roteamento MIDI, presets por banco/programa e ajustes de reverb/chorus/volume.
- [ ] Regressão: testar o player novo junto com MIDI USB, cenas, sustain/pitch bend, teclado virtual, seleção de preset, medidor de polifonia e áudio ALSA no hardware piCore.

## Distribuição e validação no piCore

- [ ] Atualizar a extensão `.tcz` gerada a partir do app compartilhado e confirmar que não depende de APIs Android/JNI/AAudio.
- [ ] Decidir se a instalação deve continuar com os cinco SF2 de teste ou incluir/baixar mais itens do catálogo; o pacote piCore atual instala apenas cinco bancos.
- [ ] Testar consumo de CPU/RAM e latência com reprodução MIDI e partes simultâneas no Raspberry Pi 3B+; ajustar a carga de presets e a polifonia se necessário.
- [ ] Atualizar a documentação de uso e diagnóstico do piCore com os controles do player e do timbre.

## Referências examinadas

- Android: `prototipo-nativo/android/PORTING.md`, `README.md`, `MainActivity.java`, `StandardMidiFile.java`, `SceneStore.java`, `SlotState.java` e `samnat_audio.cpp` no tag `android-3.0`.
- RasPiCore/app nativo: `prototipo-nativo/src/index.js`, `src/audio-worker.cjs`, `raspicore/README.md` e commit `2bbcdd7`.
