package com.samnat.synth;

final class NativeAudioEngine {
    static { System.loadLibrary("samnat_audio"); }

    boolean start() { return nativeStart(); }
    void close() { nativeClose(); }
    String loadSoundFont(String path, int channel) { return nativeLoadSoundFont(path, channel); }
    boolean loadMidiSoundFont(String path, int firstChannel, int channelCount) { return nativeLoadMidiSoundFont(path, firstChannel, channelCount); }
    void setProgram(int channel, int bank, int program) { nativeSetProgram(channel, bank, program); }
    void setVolume(int channel, int value) { nativeControlChange(channel, 7, percentToMidi(value)); }
    void setReverb(int channel, int value) { nativeControlChange(channel, 91, percentToMidi(value)); }
    void setChorus(int channel, int value) { nativeControlChange(channel, 93, percentToMidi(value)); }
    void setGeneratorOffset(int channel, int generator, int hundredths) { nativeSetGeneratorOffset(channel, generator, hundredths); }
    void setModulation(int channel, int value) { nativeControlChange(channel, 1, value); }
    void noteOn(int channel, int note, int velocity) { nativeNoteOn(channel, note, velocity); }
    void noteOff(int channel, int note) { nativeNoteOff(channel, note); }
    void allNotesOff(int channel) { nativeAllNotesOff(channel); }
    void clearChannel(int channel) { nativeClearChannel(channel); }
    void controlChange(int channel, int controller, int value) { nativeControlChange(channel, controller, value); }
    void pitchBend(int channel, int value) { nativePitchBend(channel, value); }
    void keyPressure(int channel, int note, int value) { nativeKeyPressure(channel, note, value); }
    void channelPressure(int channel, int value) { nativeChannelPressure(channel, value); }
    void testTone(boolean enabled) { nativeTestTone(enabled); }
    boolean selectOutput(int deviceId) { return nativeSelectOutput(deviceId); }
    int setBufferFrames(int frames) { return nativeSetBufferFrames(frames); }
    int framesPerBurst() { return nativeGetFramesPerBurst(); }
    int bufferSizeInFrames() { return nativeGetBufferSizeInFrames(); }
    int voiceCount() { return nativeGetVoiceCount(); }

    private static int percentToMidi(int percent) { return Math.max(0, Math.min(127, Math.round(percent * 127f / 100f))); }
    private native boolean nativeStart();
    private native boolean nativeSelectOutput(int deviceId);
    private native int nativeSetBufferFrames(int frames);
    private native int nativeGetFramesPerBurst();
    private native int nativeGetBufferSizeInFrames();
    private native int nativeGetVoiceCount();
    private native void nativeClose();
    private native String nativeLoadSoundFont(String path, int channel);
    private native boolean nativeLoadMidiSoundFont(String path, int firstChannel, int channelCount);
    private native void nativeSetProgram(int channel, int bank, int program);
    private native void nativeSetGeneratorOffset(int channel, int generator, int hundredths);
    private native void nativeControlChange(int channel, int controller, int value);
    private native void nativeNoteOn(int channel, int note, int velocity);
    private native void nativeNoteOff(int channel, int note);
    private native void nativeAllNotesOff(int channel);
    private native void nativeClearChannel(int channel);
    private native void nativePitchBend(int channel, int value);
    private native void nativeKeyPressure(int channel, int note, int value);
    private native void nativeChannelPressure(int channel, int value);
    private native void nativeTestTone(boolean enabled);
}
