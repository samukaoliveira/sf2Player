package com.samnat.synth;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/** Small Standard MIDI File reader for the event types used by FluidSynth. */
final class StandardMidiFile {
    static final class Event {
        final long tick;
        final long timeMillis;
        final int status;
        final int data1;
        final int data2;
        Event(long tick, long timeMillis, int status, int data1, int data2) {
            this.tick = tick;
            this.timeMillis = timeMillis;
            this.status = status;
            this.data1 = data1;
            this.data2 = data2;
        }
    }

    private static final class RawEvent {
        final long tick;
        final int order;
        final int status;
        final int data1;
        final int data2;
        RawEvent(long tick, int order, int status, int data1, int data2) {
            this.tick = tick;
            this.order = order;
            this.status = status;
            this.data1 = data1;
            this.data2 = data2;
        }
    }

    private static final class Tempo {
        final long tick;
        final int order;
        final int microsPerQuarter;
        Tempo(long tick, int order, int microsPerQuarter) {
            this.tick = tick;
            this.order = order;
            this.microsPerQuarter = microsPerQuarter;
        }
    }

    private final List<Event> events;
    private final long measureTicks;
    private StandardMidiFile(List<Event> events, long measureTicks) { this.events = events; this.measureTicks = measureTicks; }
    List<Event> events() { return events; }
    long measureTicks() { return measureTicks; }

    static StandardMidiFile read(InputStream input) throws IOException {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[64 * 1024];
        int count;
        while ((count = input.read(buffer)) != -1) {
            if (output.size() + count > 128 * 1024 * 1024) throw new IOException("O arquivo MIDI excede 128 MB.");
            output.write(buffer, 0, count);
        }
        return parse(output.toByteArray());
    }

    private static StandardMidiFile parse(byte[] bytes) throws IOException {
        Cursor cursor = new Cursor(bytes, 0, bytes.length);
        if (!cursor.fourCc().equals("MThd")) throw new IOException("Cabeçalho MIDI inválido.");
        long headerLength = cursor.u32();
        if (headerLength < 6 || headerLength > cursor.remaining()) throw new IOException("Cabeçalho MIDI truncado.");
        int format = cursor.u16();
        int trackCount = cursor.u16();
        int division = cursor.u16();
        if (format > 1 || trackCount < 1) throw new IOException("Use um arquivo MIDI formato 0 ou 1.");
        if ((division & 0x8000) != 0 || division == 0) throw new IOException("O arquivo precisa usar pulsos por semínima (PPQ).");
        cursor.skip((int) headerLength - 6);

        List<RawEvent> rawEvents = new ArrayList<>();
        List<Tempo> tempos = new ArrayList<>();
        int[] timeSignature = {4, 4};
        int order = 0;
        for (int track = 0; track < trackCount; track++) {
            if (cursor.remaining() < 8) throw new IOException("Faixa MIDI truncada.");
            String chunk = cursor.fourCc();
            long length = cursor.u32();
            if (length > Integer.MAX_VALUE || length > cursor.remaining()) throw new IOException("Tamanho de faixa MIDI inválido.");
            int end = cursor.position + (int) length;
            if ("MTrk".equals(chunk)) order = parseTrack(cursor, end, rawEvents, tempos, timeSignature, order);
            cursor.position = end;
        }
        if (rawEvents.isEmpty()) throw new IOException("O arquivo não contém eventos MIDI de canal.");

        List<Object> timeline = new ArrayList<>(rawEvents.size() + tempos.size());
        timeline.addAll(rawEvents);
        timeline.addAll(tempos);
        Collections.sort(timeline, (left, right) -> {
            long leftTick = left instanceof RawEvent ? ((RawEvent) left).tick : ((Tempo) left).tick;
            long rightTick = right instanceof RawEvent ? ((RawEvent) right).tick : ((Tempo) right).tick;
            int tickOrder = Long.compare(leftTick, rightTick);
            if (tickOrder != 0) return tickOrder;
            int leftOrder = left instanceof RawEvent ? ((RawEvent) left).order : ((Tempo) left).order;
            int rightOrder = right instanceof RawEvent ? ((RawEvent) right).order : ((Tempo) right).order;
            return Integer.compare(leftOrder, rightOrder);
        });

        List<Event> result = new ArrayList<>(rawEvents.size());
        long currentTick = 0;
        long elapsedMicros = 0;
        int tempoMicros = 500000;
        for (Object item : timeline) {
            long tick = item instanceof RawEvent ? ((RawEvent) item).tick : ((Tempo) item).tick;
            elapsedMicros += (tick - currentTick) * tempoMicros / division;
            currentTick = tick;
            if (item instanceof Tempo) {
                tempoMicros = ((Tempo) item).microsPerQuarter;
            } else {
                RawEvent event = (RawEvent) item;
                result.add(new Event(event.tick, elapsedMicros / 1000, event.status, event.data1, event.data2));
            }
        }
        long measureTicks = Math.max(1, (long) division * 4 * timeSignature[0] / (1L << Math.min(7, timeSignature[1])));
        return new StandardMidiFile(result, measureTicks);
    }

    private static int parseTrack(Cursor cursor, int end, List<RawEvent> events,
                                  List<Tempo> tempos, int[] timeSignature, int order) throws IOException {
        long tick = 0;
        int runningStatus = 0;
        while (cursor.position < end) {
            tick += cursor.variableLength(end);
            int first = cursor.u8(end);
            int status;
            int firstData = -1;
            if (first < 0x80) {
                if (runningStatus == 0) throw new IOException("Running status sem status anterior.");
                status = runningStatus;
                firstData = first;
            } else {
                status = first;
                if (status < 0xf0) runningStatus = status;
            }

            if (status == 0xff) {
                int type = cursor.u8(end);
                int length = cursor.variableLength(end);
                if (length > end - cursor.position) throw new IOException("Evento meta MIDI truncado.");
                int consumed = 0;
                if (type == 0x51 && length == 3) {
                    int micros = (cursor.u8(end) << 16) | (cursor.u8(end) << 8) | cursor.u8(end);
                    if (micros > 0) tempos.add(new Tempo(tick, order++, micros));
                    consumed = 3;
                } else if (type == 0x58 && length >= 2) {
                    timeSignature[0] = cursor.u8(end);
                    timeSignature[1] = cursor.u8(end);
                    consumed = 2;
                } else if (type == 0x2f) {
                    cursor.skip(length);
                    break;
                }
                // Tempo/time-signature payload bytes were already read above.
                // Skipping the full length here advanced into the next event and
                // caused a false "running status" error on otherwise valid files.
                cursor.skip(length - consumed);
                continue;
            }
            if (status == 0xf0 || status == 0xf7) {
                int length = cursor.variableLength(end);
                cursor.skipChecked(length, end);
                runningStatus = 0;
                continue;
            }
            if (status >= 0xf0) {
                runningStatus = 0;
                if (status == 0xf1 || status == 0xf3) cursor.skipChecked(1, end);
                else if (status == 0xf2) cursor.skipChecked(2, end);
                else if (status != 0xf6 && (status < 0xf8 || status > 0xfe)) {
                    throw new IOException("Mensagem de sistema MIDI inválida.");
                }
                continue;
            }
            if (status < 0x80) throw new IOException("Mensagem MIDI inválida na faixa.");
            int command = status & 0xf0;
            int data1 = firstData >= 0 ? firstData : cursor.u8(end);
            int data2 = (command == 0xc0 || command == 0xd0) ? 0 : cursor.u8(end);
            events.add(new RawEvent(tick, order++, status, data1, data2));
        }
        return order;
    }

    private static final class Cursor {
        final byte[] bytes;
        int position;
        final int limit;
        Cursor(byte[] bytes, int position, int limit) { this.bytes = bytes; this.position = position; this.limit = limit; }
        int remaining() { return limit - position; }
        int u8() throws IOException { return u8(limit); }
        int u8(int end) throws IOException {
            if (position >= end || position >= limit) throw new IOException("Arquivo MIDI truncado.");
            return bytes[position++] & 0xff;
        }
        int u16() throws IOException { return (u8() << 8) | u8(); }
        long u32() throws IOException { return ((long) u8() << 24) | ((long) u8() << 16) | ((long) u8() << 8) | u8(); }
        String fourCc() throws IOException { return new String(new char[]{(char) u8(), (char) u8(), (char) u8(), (char) u8()}); }
        int variableLength(int end) throws IOException {
            int value = 0;
            for (int i = 0; i < 4; i++) {
                int part = u8(end);
                value = (value << 7) | (part & 0x7f);
                if ((part & 0x80) == 0) return value;
            }
            throw new IOException("Valor MIDI variável inválido.");
        }
        void skip(int count) throws IOException {
            if (count < 0 || count > remaining()) throw new IOException("Arquivo MIDI truncado.");
            position += count;
        }
        void skipChecked(int count, int end) throws IOException {
            if (count < 0 || count > end - position) throw new IOException("Evento SysEx MIDI truncado.");
            skip(count);
        }
    }
}
