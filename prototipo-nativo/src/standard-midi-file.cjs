'use strict';

class Cursor {
  constructor(buffer, start = 0, end = buffer.length) { this.buffer = buffer; this.position = start; this.end = end; }
  require(length) { if (this.position + length > this.end) throw new Error('Arquivo MIDI truncado.'); }
  u8() { this.require(1); return this.buffer[this.position++]; }
  u16() { this.require(2); const value = this.buffer.readUInt16BE(this.position); this.position += 2; return value; }
  u32() { this.require(4); const value = this.buffer.readUInt32BE(this.position); this.position += 4; return value; }
  text(length) { this.require(length); const value = this.buffer.toString('ascii', this.position, this.position + length); this.position += length; return value; }
  vlq() {
    let value = 0;
    for (let count = 0; count < 4; count++) {
      const byte = this.u8();
      value = (value << 7) | (byte & 0x7f);
      if (!(byte & 0x80)) return value;
    }
    throw new Error('Valor variável MIDI inválido.');
  }
}

function readStandardMidiFile(input) {
  const buffer = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  const cursor = new Cursor(buffer);
  if (cursor.text(4) !== 'MThd') throw new Error('O arquivo não contém um cabeçalho MIDI válido.');
  const headerLength = cursor.u32();
  if (headerLength < 6) throw new Error('Cabeçalho MIDI inválido.');
  const format = cursor.u16();
  const trackCount = cursor.u16();
  const division = cursor.u16();
  cursor.position += headerLength - 6;
  if (format > 1 || trackCount < 1) throw new Error('Compatível com arquivos MIDI Standard formato 0 ou 1.');
  if (division & 0x8000 || division === 0) throw new Error('Divisão de tempo SMPTE não é compatível.');

  const events = [];
  const tempos = [{ tick: 0, micros: 500000, order: -1 }];
  const signatures = [{ tick: 0, numerator: 4, denominator: 4, order: -1 }];
  let order = 0;
  let maxTick = 0;
  for (let track = 0; track < trackCount; track++) {
    if (cursor.text(4) !== 'MTrk') throw new Error('Faixa MIDI inválida.');
    const length = cursor.u32();
    cursor.require(length);
    const end = cursor.position + length;
    let tick = 0;
    let runningStatus = 0;
    while (cursor.position < end) {
      tick += cursor.vlq();
      const first = cursor.u8();
      const status = first & 0x80 ? first : runningStatus;
      if (!status) throw new Error('Status MIDI ausente.');
      if (status === 0xff) {
        const metaType = cursor.u8();
        const size = cursor.vlq();
        const metaStart = cursor.position;
        cursor.require(size);
        if (metaType === 0x51 && size === 3) {
          tempos.push({ tick, micros: (buffer[metaStart] << 16) | (buffer[metaStart + 1] << 8) | buffer[metaStart + 2], order: order++ });
        } else if (metaType === 0x58 && size >= 2) {
          signatures.push({ tick, numerator: buffer[metaStart], denominator: 2 ** buffer[metaStart + 1], order: order++ });
        }
        cursor.position += size;
        runningStatus = 0;
        continue;
      }
      if (status === 0xf0 || status === 0xf7) {
        const size = cursor.vlq(); cursor.position += size; runningStatus = 0; continue;
      }
      const command = status & 0xf0;
      const channel = status & 0x0f;
      runningStatus = status;
      const data1 = first & 0x80 ? cursor.u8() : first;
      const data2 = command === 0xc0 || command === 0xd0 ? 0 : cursor.u8();
      if ([0x80, 0x90, 0xa0, 0xb0, 0xc0, 0xd0, 0xe0].includes(command)) {
        events.push({ tick, order: order++, command, channel, data1, data2 });
      }
    }
    cursor.position = end;
    maxTick = Math.max(maxTick, tick);
  }

  const timeline = [...events, ...tempos.map(item => ({ ...item, kind: 'tempo' }))]
    .sort((a, b) => a.tick - b.tick || a.order - b.order);
  let currentTick = 0;
  let elapsedMicros = 0;
  let microsPerQuarter = 500000;
  for (const item of timeline) {
    elapsedMicros += (item.tick - currentTick) * microsPerQuarter / division;
    currentTick = item.tick;
    item.timeMillis = elapsedMicros / 1000;
    if (item.kind === 'tempo') microsPerQuarter = item.micros;
  }
  const durationMillis = (elapsedMicros + (maxTick - currentTick) * microsPerQuarter / division) / 1000;
  const tempoMap = tempos.sort((a, b) => a.tick - b.tick || a.order - b.order);
  function tickToMillis(targetTick) {
    let tickStart = 0;
    let micros = 500000;
    let totalMicros = 0;
    for (const tempo of tempoMap) {
      if (tempo.tick > targetTick) break;
      totalMicros += (tempo.tick - tickStart) * micros / division;
      tickStart = tempo.tick;
      micros = tempo.micros;
    }
    totalMicros += (targetTick - tickStart) * micros / division;
    return totalMicros / 1000;
  }
  function millisToTick(targetMillis) {
    const targetMicros = Math.max(0, targetMillis) * 1000;
    let tickStart = 0;
    let micros = 500000;
    let elapsed = 0;
    for (const tempo of tempoMap) {
      const segment = (tempo.tick - tickStart) * micros / division;
      if (elapsed + segment >= targetMicros) return tickStart + Math.floor((targetMicros - elapsed) * division / micros);
      elapsed += segment;
      tickStart = tempo.tick;
      micros = tempo.micros;
    }
    return tickStart + Math.floor((targetMicros - elapsed) * division / micros);
  }
  return {
    events: timeline.filter(item => !item.kind).map(({ tick, timeMillis, command, channel, data1, data2 }) => ({
      tick, timeMillis, command, channel, data1, data2
    })),
    durationMillis,
    division,
    signatures: signatures.sort((a, b) => a.tick - b.tick || a.order - b.order),
    tickToMillis,
    millisToTick
  };
}

const fs = require('fs');
module.exports = { readStandardMidiFile };
