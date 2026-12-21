const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { parentPort } = require('worker_threads');

function bootMark(stage) {
  if (process.env.SAMNAT_FAST_BOOT !== '1') return;
  // Console messages through parentPort are timestamped too late when Qt is busy.
  try {
    const uptime = fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0];
    fs.writeSync(1, `[boot +${uptime}s] áudio: ${stage}\n`);
  } catch (_) { /* Optional boot trace. */ }
}
bootMark('worker executando');

const CHANNELS = 8;
const FILE_MIDI_CHANNEL_BASE = CHANNELS;
const FILE_MIDI_CHANNELS = 16;
const SAMPLE_RATE = 44100;
const SF2_TOTAL_RAM_BUDGET_MB = Math.max(64,
  Number.parseInt(process.env.SAMNAT_SF2_RAM_BUDGET_MB, 10) || 800);
const RETIRED_SF2_GRACE_MS = 5000;
let audioBufferSettings = {
  periodSize: Number.parseInt(process.env.SAMNAT_AUDIO_PERIOD_SIZE, 10) || 256,
  periods: Number.parseInt(process.env.SAMNAT_AUDIO_PERIODS, 10) || 4
};
const AUDIO_CPU_LAYOUTS = {
  'synth3-audio1': { synthCores: 3, synthMask: '0x7', audioMask: '0x8' },
  'synth4-shared': { synthCores: 4, synthMask: '0xf', audioMask: '0xf' },
  'synth2-audio2': { synthCores: 2, synthMask: '0x3', audioMask: '0xc' }
};
let audioCpuLayoutId = AUDIO_CPU_LAYOUTS[process.env.SAMNAT_CPU_LAYOUT]
  ? process.env.SAMNAT_CPU_LAYOUT
  : 'synth3-audio1';
// FluidSynth shares this voice pool across all loaded MIDI parts. Keep the
// ceiling at the measured real-time limit so FluidSynth steals lower-priority
// voices before rendering load starts delaying incoming notes.
const SYNTH_POLYPHONY = 160;
const configuredMasterGainDb = Number.parseFloat(process.env.SAMNAT_MASTER_GAIN_DB);
const initialMasterGainDb = Number.isFinite(configuredMasterGainDb)
  ? Math.max(-45, Math.min(5, configuredMasterGainDb)) : -14;
let synthMasterGain = Math.pow(10, initialMasterGainDb / 20);
const soundFonts = new Map();
const channelPresets = new Map();
const channelVolumes = new Map(Array.from({ length: CHANNELS }, (_, channel) => [channel, 85]));
const channelModulationEnabled = new Map(Array.from({ length: CHANNELS }, (_, channel) => [channel, false]));
const channelModulationValues = new Map(Array.from({ length: CHANNELS }, (_, channel) => [channel, 0]));
const activeKeyboardNotes = new Map();
const activeMidiNotes = new Map();
const activeExternalNotes = new Map();
const retiredSoundFonts = new Map();
let fileMidiSoundFontId = null;
const fileMidiBanks = Array.from({ length: FILE_MIDI_CHANNELS }, () => ({ msb: 0, lsb: 0 }));
let audioDevice = null;
let fluidsynth = null;
let fluidsynthStderr = '';
let audioDriverError = '';
let lastAudioError = '';
let startupPrompt = '';
let pendingCommand = null;
let shellReadyResolve;
let shellReadyReject;
let shellReady = Promise.resolve();
let shellIsReady = false;
let messageQueue = Promise.resolve();
const pendingVolumeUpdates = new Map();
let volumeFlushTimer = null;
let audioBufferSwitchPending = false;
let audioCpuLayoutSwitchPending = false;
let audioCpuLayoutSwitchPendingCount = 0;
let latestAudioBufferProfile = null;
let audioBufferDrainQueued = false;
let closing = false;
let audioTestAssignments = null;
let audioTestTarget = null;
let soundFontCleanupTimer = null;
let latestMasterGainRequest = null;
let masterGainDrainQueued = false;
let latencyWaiters = new Map();
let latencyResultBuffer = '';

function reportAudioDiagnostic(details) {
  parentPort.postMessage({ type: 'audio-diagnostic', message: String(details) });
}

function handleLatencyResultLine(line) {
  const accepted = line.match(/^A (\d+)$/);
  const busy = line.match(/^B (\d+)$/);
  const measured = line.match(/^L (\d+) (\d+)$/);
  if (accepted || busy) {
    const id = (accepted || busy)[1];
    const waiter = latencyWaiters.get(id);
    if (waiter) {
      latencyWaiters.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve(Boolean(accepted));
    }
  } else if (measured) {
    parentPort.postMessage({ type: 'note-latency', id: measured[1], latencyNs: measured[2] });
  }
}

function armLatencyProbe(probe, child) {
  if (!probe || !child?.stdio?.[4]?.writable) return Promise.resolve(false);
  return new Promise(resolve => {
    const id = String(probe.id);
    const timer = setTimeout(() => { latencyWaiters.delete(id); resolve(false); }, 500);
    latencyWaiters.set(id, { resolve, timer });
    child.stdio[4].write(`${id} ${probe.startedAtNs}\n`, error => {
      if (error && latencyWaiters.has(id)) {
        const waiter = latencyWaiters.get(id);
        latencyWaiters.delete(id);
        clearTimeout(waiter.timer);
        waiter.resolve(false);
      }
    });
  });
}

reportAudioDiagnostic(`AUDIO WORKER BOOT: pid=${process.pid} kernel=${(() => {
  try { return fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8').trim(); }
  catch (error) { return `unavailable (${error.message})`; }
})()} period=${audioBufferSettings.periodSize}x${audioBufferSettings.periods} cpu-layout=${audioCpuLayoutId} sf2-budget=${SF2_TOTAL_RAM_BUDGET_MB}MB alsa-config=${process.env.ALSA_CONFIG_PATH || '(default)'}`);
parentPort.postMessage({ type: 'audio-stage', stage: 'Preparando FluidSynth nativo...' });

function sameOutput(a, b) {
  return !!a && !!b && a.device === b.device && a.sink === b.sink && JSON.stringify(a.env || {}) === JSON.stringify(b.env || {});
}

function isPrompt(text) {
  return /(?:^|\r?\n)> $/.test(text);
}

function withoutPrompt(text) {
  return text.replace(/(?:^|\r?\n)> $/, '').trim();
}

function resolveInitialShell() {
  if (!shellReadyResolve) return;
  const resolve = shellReadyResolve;
  shellReadyResolve = null;
  shellReadyReject = null;
  shellIsReady = true;
  resolve();
}

function rejectInitialShell(error) {
  if (!shellReadyReject) return;
  const reject = shellReadyReject;
  shellReadyResolve = null;
  shellReadyReject = null;
  reject(error);
}

function onFluidStdout(child, chunk) {
  const text = chunk.toString();
  if (pendingCommand && pendingCommand.child === child) {
    pendingCommand.output += text;
    const prompts = (pendingCommand.output.match(/(?:^|\r?\n)> /g) || []).length;
    if (isPrompt(pendingCommand.output) && prompts >= pendingCommand.expectedPrompts) {
      const command = pendingCommand;
      pendingCommand = null;
      clearTimeout(command.timer);
      command.resolve(withoutPrompt(command.output));
    }
    return;
  }

  startupPrompt = (startupPrompt + text).slice(-12000);
  if (!shellIsReady) {
    reportAudioDiagnostic(`FLUIDSYNTH STARTUP STDOUT: ${text.trim().slice(0, 2000) || '(empty chunk)'}`);
  }
  if (isPrompt(startupPrompt)) {
    reportAudioDiagnostic('FLUIDSYNTH STARTUP PROMPT RECEIVED');
    startupPrompt = '';
    resolveInitialShell();
  }
}

function command(text, timeoutMs = 10000, expectedPrompts = 1) {
  const child = fluidsynth;
  if (!child || !child.stdin || child.stdin.destroyed || child.exitCode !== null) {
    return Promise.reject(new Error('FluidSynth nativo não está em execução.'));
  }
  return shellReady.then(() => new Promise((resolve, reject) => {
    if (pendingCommand) {
      reject(new Error('A interface de comandos FluidSynth já está ocupada.'));
      return;
    }
    const pending = {
      child,
      output: '',
      expectedPrompts,
      resolve,
      reject,
      timer: setTimeout(() => {
        if (pendingCommand === pending) pendingCommand = null;
        const response = pending.output.trim().slice(-1200);
        const stderr = fluidsynthStderr.trim().slice(-800);
        reject(new Error([
          `FluidSynth não respondeu ao comando “${text.split(/\s+/, 1)[0]}” dentro de ${Math.round(timeoutMs / 1000)} s.`,
          response && `Saída do FluidSynth: ${response}`,
          stderr && `Diagnóstico do FluidSynth: ${stderr}`
        ].filter(Boolean).join('\n')));
      }, timeoutMs)
    };
    pendingCommand = pending;
    child.stdin.write(`${text}\n`, error => {
      if (error && pendingCommand === pending) {
        pendingCommand = null;
        clearTimeout(pending.timer);
        reject(error);
      }
    });
  }));
}

function fluidQuote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function fluidSynthResidentBytes(pid) {
  if (!pid) return null;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const residentKb = Number(status.match(/^VmRSS:\s+(\d+)\s+kB$/m)?.[1]);
    return Number.isFinite(residentKb) ? residentKb * 1024 : null;
  } catch (_) {
    return null;
  }
}

async function loadSoundFontCommand(channel, filename) {
  const child = fluidsynth;
  let expectedBytes = 0;
  try { expectedBytes = fs.statSync(filename).size; } catch (_) {}
  const initialResidentBytes = fluidSynthResidentBytes(child?.pid);
  const startedAt = Date.now();
  let lastProgress = -1;
  let lastReportAt = 0;
  const reportProgress = () => {
    const residentBytes = fluidSynthResidentBytes(child?.pid);
    if (initialResidentBytes === null || residentBytes === null || expectedBytes <= 0) return;
    const addedBytes = Math.max(0, residentBytes - initialResidentBytes);
    const progress = Math.max(lastProgress, Math.min(99, Math.floor(addedBytes * 100 / expectedBytes)));
    const elapsedMs = Date.now() - startedAt;
    if (progress === lastProgress && elapsedMs - lastReportAt < 1000) return;
    lastProgress = progress;
    lastReportAt = elapsedMs;
    parentPort.postMessage({
      type: 'soundfont-progress', channel, progress,
      residentBytes: addedBytes, expectedBytes, elapsedMs
    });
  };
  const timer = setInterval(reportProgress, 150);
  try {
    // SF2 parsing can take several minutes on the Pi 3, especially for large
    // compressed banks on a microSD card. A fixed 60 s timeout leaves the
    // worker believing a valid load failed while FluidSynth is still busy.
    const sizeMiB = expectedBytes > 0 ? expectedBytes / (1024 * 1024) : 0;
    const timeoutMs = Math.min(15 * 60 * 1000, Math.max(60 * 1000, 120 * 1000 + sizeMiB * 1000));
    return await command(`load ${fluidQuote(filename)} 0`, timeoutMs);
  } finally {
    clearInterval(timer);
  }
}

function soundFontPresetTimeout(filename) {
  let sizeMiB = 0;
  try { sizeMiB = fs.statSync(filename).size / (1024 * 1024); } catch (_) {}
  return Math.min(120000, Math.max(15000, 15000 + sizeMiB * 100));
}

function parsePresets(output) {
  const presets = [];
  for (const line of output.split(/\r?\n/)) {
    // FluidSynth 2.2 prints `000-000 Name`; Zynthian/other releases may print
    // `000 000: Name`. Accept both spellings from `inst <sfont-id>`.
    const match = line.match(/^\s*(\d{1,5})\s*[-\s]\s*(\d{1,3})\s*:?\s+(.+?)\s*$/);
    if (!match) continue;
    const bank = Number.parseInt(match[1], 10);
    const program = Number.parseInt(match[2], 10);
    const name = match[3].trim();
    if (Number.isInteger(bank) && Number.isInteger(program) && name) presets.push({ bank, program, name });
  }
  return presets.sort((a, b) => a.bank - b.bank || a.program - b.program);
}

function audioDriverArgs(target) {
  if (typeof target.sink === 'string' && target.sink) {
    return {
      driver: 'pulseaudio',
      device: target.sink,
      env: { ...(target.env || {}), PULSE_SINK: target.sink },
      args: ['-a', 'pulseaudio', '-o', `audio.pulseaudio.device=${target.sink}`]
    };
  }
  return {
    driver: 'alsa',
    device: target.device,
    env: target.env || {},
    args: ['-a', 'alsa', '-o', `audio.alsa.device=${target.device}`]
  };
}

async function startEngineAttempt(target, bufferSettings, reportOutputErrors) {
  const audio = audioDriverArgs(target);
  const cpuLayout = AUDIO_CPU_LAYOUTS[audioCpuLayoutId] || AUDIO_CPU_LAYOUTS['synth3-audio1'];
  reportAudioDiagnostic(`ENGINE ATTEMPT BEGIN: backend=${audio.driver} device=${audio.device || '(default)'} label=${target.label} period=${bufferSettings.periodSize}x${bufferSettings.periods} sample-rate=${SAMPLE_RATE} cpu-layout=${audioCpuLayoutId}`);
  parentPort.postMessage({ type: 'midi-output-disabled' });
  lastAudioError = '';
  parentPort.postMessage({ type: 'audio-stage', stage: `Abrindo FluidSynth nativo em ${target.label}...` });
  shellReady = new Promise((resolve, reject) => {
    shellReadyResolve = resolve;
    shellReadyReject = reject;
  });
  shellIsReady = false;
  startupPrompt = '';
  fluidsynthStderr = '';
  audioDriverError = '';
  const args = [
    ...audio.args,
    '-m', 'alsa_seq', '-K', '24', '-r', String(SAMPLE_RATE), '-g', String(synthMasterGain), '-C', '0', '-R', '0',
    '-z', String(bufferSettings.periodSize), '-c', String(bufferSettings.periods),
    '-o', `synth.polyphony=${SYNTH_POLYPHONY}`,
    '-o', `synth.cpu-cores=${process.env.SAMNAT_PICORE === '1'
      ? cpuLayout.synthCores
      : Number.parseInt(process.env.SAMNAT_FLUIDSYNTH_CPU_CORES, 10) || 4}`,
    '-o', 'midi.autoconnect=0',
    '-o', 'midi.alsa_seq.id=SamNatSynth',
    '-o', 'synth.reverb.active=0',
    '-o', 'synth.chorus.active=0'
  ];
  const realtimePriority = Number.parseInt(process.env.SAMNAT_AUDIO_REALTIME_PRIORITY, 10);
  if (Number.isInteger(realtimePriority) && realtimePriority >= 1 && realtimePriority <= 95) {
    args.push('-o', `audio.realtime-prio=${realtimePriority}`);
  }
  const childEnv = { ...process.env, ...audio.env };
  childEnv.SAMNAT_CPU_LAYOUT = audioCpuLayoutId;
  childEnv.SAMNAT_FLUIDSYNTH_CPU_MASK = cpuLayout.synthMask;
  childEnv.SAMNAT_AUDIO_CPU_MASK = cpuLayout.audioMask;
  const meterLibrary = childEnv.SAMNAT_AUDIO_LIB_DIR && path.join(childEnv.SAMNAT_AUDIO_LIB_DIR, 'libsamnat-peak-meter.so');
  const meterEnabled = audio.driver === 'alsa' && meterLibrary && fs.existsSync(meterLibrary);
  if (meterEnabled) {
    args.push('-o', 'audio.sample-format=16bits');
    childEnv.LD_PRELOAD = [meterLibrary, childEnv.LD_PRELOAD].filter(Boolean).join(':');
    childEnv.SAMNAT_METER_FD = '3';
    childEnv.SAMNAT_PEAK_REPORT = '0';
    childEnv.SAMNAT_LATENCY_CONTROL_FD = '4';
    childEnv.SAMNAT_LATENCY_RESULT_FD = '5';
  }
  parentPort.postMessage({ type: 'latency-meter-available', available: Boolean(meterEnabled) });
  parentPort.postMessage({ type: 'audio-peak', available: false });
  if (childEnv.SAMNAT_AUDIO_LIB_DIR) {
    childEnv.LD_LIBRARY_PATH = [childEnv.SAMNAT_AUDIO_LIB_DIR, childEnv.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter);
  }
  reportAudioDiagnostic(`FLUIDSYNTH SPAWN: executable=${process.env.SAMNAT_FLUIDSYNTH_ENGINE || 'fluidsynth'} args=${JSON.stringify(args)} ALSA_CONFIG_PATH=${childEnv.ALSA_CONFIG_PATH || '(default)'} LD_LIBRARY_PATH=${childEnv.LD_LIBRARY_PATH || '(default)'}`);
  const child = spawn(process.env.SAMNAT_FLUIDSYNTH_ENGINE || 'fluidsynth', args, {
    stdio: meterEnabled ? ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    env: childEnv
  });
  fluidsynth = child;
  if (meterEnabled) {
    child.stdio[5].on('data', chunk => {
      latencyResultBuffer = (latencyResultBuffer + chunk.toString()).slice(-4096);
      let newline;
      while ((newline = latencyResultBuffer.indexOf('\n')) !== -1) {
        handleLatencyResultLine(latencyResultBuffer.slice(0, newline));
        latencyResultBuffer = latencyResultBuffer.slice(newline + 1);
      }
    });
    child.stdio[5].on('error', () => {});
  }
  parentPort.postMessage({
    type: 'audio-stage',
    stage: `FluidSynth iniciado (PID ${child.pid || 'pendente'}); esperando abrir ${audio.driver} em ${target.label}...`
  });

  const startupTimeout = setTimeout(() => {
    reportAudioDiagnostic(`FLUIDSYNTH STARTUP TIMEOUT: backend=${audio.driver} device=${audio.device || '(default)'} elapsed=15000ms stderr=${fluidsynthStderr.trim() || '(empty)'}`);
    rejectInitialShell(new Error(`FluidSynth não abriu a saída em ${target.label} dentro de 15 segundos. ${fluidsynthStderr.trim()}`));
  }, 15000);
  child.stdout.on('data', chunk => onFluidStdout(child, chunk));
  child.stderr.on('data', chunk => {
    const text = chunk.toString();
    fluidsynthStderr = (fluidsynthStderr + text).slice(-4000);
    const isAudioFailure = /(?:error|failed|unable|cannot|could not).{0,120}(?:audio|pulseaudio|alsa|jack|sdl)|(?:audio|pulseaudio|alsa|jack|sdl).{0,120}(?:error|failed|unable|cannot|could not)|no such device/i.test(text);
    if (!shellIsReady || isAudioFailure) {
      reportAudioDiagnostic(`FLUIDSYNTH STDERR${isAudioFailure ? ' AUDIO ERROR' : ' STARTUP'}: ${text.trim().slice(-3000) || '(empty chunk)'}`);
    }
    if (isAudioFailure) {
      audioDriverError = fluidsynthStderr.trim();
      lastAudioError = audioDriverError;
      if (reportOutputErrors) parentPort.postMessage({ type: 'audio-output-error', message: audioDriverError });
    }
  });
  child.once('spawn', () => reportAudioDiagnostic(`FLUIDSYNTH PROCESS SPAWNED: pid=${child.pid || '(unknown)'}`));
  child.once('error', error => {
    reportAudioDiagnostic(`FLUIDSYNTH PROCESS ERROR: ${error.message}`);
    const detail = new Error(`Não foi possível iniciar o FluidSynth nativo: ${error.message}`);
    rejectInitialShell(detail);
    if (fluidsynth === child) fluidsynth = null;
  });
  child.on('exit', (code, signal) => {
    const detail = fluidsynthStderr.trim();
    reportAudioDiagnostic(`FLUIDSYNTH PROCESS EXIT: code=${code} signal=${signal || 'none'} stderr=${detail || '(empty)'}`);
    const error = new Error(`FluidSynth encerrou (código ${code}, ${signal || 'sem sinal'}). ${detail}`);
    lastAudioError = error.message;
    if (!shellIsReady) rejectInitialShell(error);
    if (pendingCommand && pendingCommand.child === child) {
      clearTimeout(pendingCommand.timer);
      pendingCommand.reject(error);
      pendingCommand = null;
    }
    if (fluidsynth === child) {
      fluidsynth = null;
      parentPort.postMessage({ type: 'audio-peak', available: false });
      if (!closing && reportOutputErrors) parentPort.postMessage({ type: 'audio-output-error', message: error.message });
    }
  });
  try {
    await shellReady;
    // The shell prompt can arrive just before FluidSynth reports that the
    // selected backend failed to open its audio device.
    // Our C adapter emits the prompt only after new_fluid_audio_driver succeeds.
    if (process.env.SAMNAT_FAST_BOOT !== '1' || !process.env.SAMNAT_FLUIDSYNTH_ENGINE) {
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    if (audioDriverError) {
      reportAudioDiagnostic(`ENGINE ATTEMPT FAILED AFTER PROMPT: output=${target.label}; ALSA/driver stderr=${audioDriverError}`);
      throw new Error(`FluidSynth iniciou, mas não abriu a saída ${target.label}: ${audioDriverError}`);
    }
  } finally {
    clearTimeout(startupTimeout);
  }

  reportAudioDiagnostic(`ENGINE ATTEMPT READY: backend=${audio.driver} output=${target.label} period=${bufferSettings.periodSize}x${bufferSettings.periods}`);
  reportOutputErrors = true;
  bootMark(`PCM aberta em ${audio.device || target.label}`);
  parentPort.postMessage({ type: 'ready', backend: audio.driver, label: target.label,
    periodSize: bufferSettings.periodSize, periods: bufferSettings.periods });
}

async function startEngine(target, bufferSettings = audioBufferSettings) {
  try {
    await startEngineAttempt(target, bufferSettings, false);
    return target;
  } catch (directError) {
    const isPiCoreOnboardPcm = process.env.SAMNAT_PICORE === '1'
      && typeof target?.device === 'string'
      && /^hw:/.test(target.device)
      && /alsa|pcm|saída/i.test(directError.message);
    if (!isPiCoreOnboardPcm) throw directError;

    reportAudioDiagnostic(`ALSA DIRECT OPEN FAILED: device=${target.device}; error=${directError.message}; trying plughw fallback`);
    const directDevice = target.device;
    const fallbackTarget = {
      ...target,
      device: directDevice.replace(/^hw:/, 'plughw:'),
      label: `${target.label} · ALSA compatível`
    };
    await stopEngine();
    parentPort.postMessage({
      type: 'audio-stage',
      stage: `Abertura direta de ${directDevice} falhou; tentando ${fallbackTarget.device}...`
    });
    try {
      await startEngineAttempt(fallbackTarget, bufferSettings, false);
      target.device = fallbackTarget.device;
      target.label = fallbackTarget.label;
      return target;
    } catch (fallbackError) {
      await stopEngine();
      throw new Error(`Falha em ${directDevice}: ${directError.message}. Também falhou o fallback ${fallbackTarget.device}: ${fallbackError.message}`);
    }
  }
}

async function stopEngine() {
  const child = fluidsynth;
  fluidsynth = null;
  if (!child) return;
  rejectInitialShell(new Error('FluidSynth foi encerrado.'));
  if (pendingCommand && pendingCommand.child === child) {
    clearTimeout(pendingCommand.timer);
    pendingCommand.reject(new Error('FluidSynth foi reiniciado.'));
    pendingCommand = null;
  }
  if (child.exitCode !== null) return;
  await new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(forceTimer);
      resolve();
    };
    child.once('exit', finish);
    const forceTimer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => { child.kill('SIGKILL'); finish(); }, 1000);
    }, 1500);
    if (child.stdin && !child.stdin.destroyed) child.stdin.end('quit\n');
    else child.kill('SIGTERM');
  });
}

async function getSoundFont(channel, file) {
  if (!Number.isInteger(channel) || channel < 0 || channel >= CHANNELS) throw new Error('Canal inválido.');
  const filename = path.resolve(file);
  const key = filename.toLowerCase();
  let entry = soundFonts.get(key);
  parentPort.postMessage({
    type: 'audio-stage',
    stage: `Parte ${channel + 1}: ${entry ? 'selecionando preset de' : 'carregando'} ${path.basename(filename)}...`
  });
  if (!entry) {
    await ensureSoundFontMemoryBudget(filename, key);
    // Avoid FluidSynth's default preset refresh across every MIDI channel.
    // Loading a second SF2 with refresh enabled can replace the first channel's
    // selected preset when both fonts contain the same bank/program.
    bootMark(`início SF2 ${channel + 1} ${path.basename(filename)}`);
    const output = await loadSoundFontCommand(channel, filename);
    const idMatch = output.match(/loaded SoundFont has ID\s+(\d+)/i);
    if (!idMatch) throw new Error(`FluidSynth não confirmou a carga do SF2 “${path.basename(filename)}”. ${output.slice(-1000)}`);
    const id = Number(idMatch[1]);
    parentPort.postMessage({ type: 'audio-stage', stage: `Parte ${channel + 1}: lendo presets de ${path.basename(filename)}...` });
    try {
      const instruments = await command(`inst ${id}`, soundFontPresetTimeout(filename));
      const presets = parsePresets(instruments);
      if (!presets.length) throw new Error(`FluidSynth carregou “${path.basename(filename)}”, mas não encontrou presets.`);
      entry = { id, presets, estimatedBytes: soundFontFileBytes(filename), lastUsedAt: Date.now() };
      soundFonts.set(key, entry);
    } catch (error) {
      if (!/não respondeu ao comando/.test(error.message)) {
        try { await command(`unload ${id}`, 30000); }
        catch (cleanupError) { reportAudioDiagnostic(`SF2 PARTIAL LOAD CLEANUP FAILED: id=${id}; ${cleanupError.message}`); }
      }
      throw error;
    }
    bootMark(`SF2 residente ${channel + 1} ${path.basename(filename)}`);
  } else {
    entry.lastUsedAt = Date.now();
    parentPort.postMessage({ type: 'soundfont-progress', channel, progress: 100, cached: true });
  }

  return { entry, filename };
}

async function loadSoundFont(channel, file, requestedBank = 0, requestedProgram = 0) {
  const previous = channelPresets.get(channel) ? { ...channelPresets.get(channel) } : null;
  const previousAssignments = [...channelPresets.entries()].map(([partChannel, part]) => [partChannel, { ...part }]);
  const filename = path.resolve(file);
  const key = soundFontKey(filename);
  let selectionChanged = false;
  try {
    // Keep the currently selected bank resident during the replacement load.
    // The budget manager may evict only unassigned banks, preserving notes on
    // the previous SF2 until the new one has loaded and been selected.
    const { entry } = await getSoundFont(channel, filename);
    const bank = Number.isInteger(Number(requestedBank)) ? Number(requestedBank) : 0;
    const program = Number.isInteger(Number(requestedProgram)) ? Number(requestedProgram) : 0;
    const requested = entry.presets.find(preset => preset.bank === bank && preset.program === program);
    const preset = requested || entry.presets[0];
    parentPort.postMessage({ type: 'audio-stage', stage: `Parte ${channel + 1}: selecionando ${preset.name} (${preset.bank}/${preset.program})...` });
    await command(`select ${channel} ${entry.id} ${preset.bank} ${preset.program}`);
    selectionChanged = true;
    channelPresets.set(channel, { file: filename, bank: preset.bank, program: preset.program, presetName: preset.name });
    await sendMidi('cc', channel, 7, Math.round((channelVolumes.get(channel) ?? 85) * 127 / 100));
    await sendMidi('cc', channel, 1, channelModulationEnabled.get(channel) ? channelModulationValues.get(channel) ?? 0 : 0);
    retiredSoundFonts.delete(key);
    if (previous && soundFontKey(previous.file) !== key && soundFonts.has(soundFontKey(previous.file))) {
      const previousKey = soundFontKey(previous.file);
      const retired = retiredSoundFonts.get(previousKey) || { channels: new Set(), retiredAt: Date.now() };
      retired.channels.add(channel);
      retired.retiredAt = Date.now();
      retiredSoundFonts.set(previousKey, retired);
      if (soundFontTotalEstimatedBytes() > SF2_TOTAL_RAM_BUDGET_MB * 1024 * 1024) scheduleSoundFontCleanup();
    }
    parentPort.postMessage({
      type: 'loaded', channel, file: filename, name: path.basename(filename), id: entry.id,
      bank: preset.bank, program: preset.program, presetName: preset.name,
      presets: entry.presets,
      requestedBank: bank, requestedProgram: program,
      usedFallback: !requested
    });
  } catch (error) {
    // A timeout leaves the FluidSynth command interpreter in an unknown state.
    // Stop that process before replaying the last known assignments.
    if (/não respondeu ao comando/.test(error.message) && fluidsynth) {
      reportAudioDiagnostic(`SF2 SWITCH TIMEOUT: restarting FluidSynth after command timeout on channel=${channel}`);
      await stopEngine();
    }
    const recovered = await recoverEngineAfterSoundFontFailure(previousAssignments, channel, error);
    if (!recovered && fluidsynth && previous && selectionChanged) {
      try {
        await restorePreviousChannelPreset(channel, previous);
        await unloadUnusedSoundFonts();
      } catch (restoreError) {
        reportAudioDiagnostic(`SF2 SWITCH ROLLBACK FAILED: channel=${channel}; original=${error.message}; restore=${restoreError.message}`);
      }
    } else if (!recovered && fluidsynth) {
      try { await unloadUnusedSoundFonts(); }
      catch (cleanupError) { reportAudioDiagnostic(`SF2 FAILURE CLEANUP WARNING: ${cleanupError.message}`); }
    }
    throw error;
  }
}

async function prepareFileMidi(file) {
  const filename = path.resolve(file);
  const key = filename.toLowerCase();
  let entry = soundFonts.get(key);
  if (!entry) {
    await ensureSoundFontMemoryBudget(filename, key);
    const output = await loadSoundFontCommand(FILE_MIDI_CHANNEL_BASE, filename);
    const idMatch = output.match(/loaded SoundFont has ID\s+(\d+)/i);
    if (!idMatch) throw new Error(`FluidSynth não confirmou a carga do SF2 “${path.basename(filename)}”.`);
    const id = Number(idMatch[1]);
    try {
      const presets = parsePresets(await command(`inst ${id}`, soundFontPresetTimeout(filename)));
      if (!presets.length) throw new Error(`O SoundFont “${path.basename(filename)}” não tem presets legíveis.`);
      entry = { id, presets, estimatedBytes: soundFontFileBytes(filename), lastUsedAt: Date.now() };
      soundFonts.set(key, entry);
    } catch (error) {
      if (!/não respondeu ao comando/.test(error.message)) {
        try { await command(`unload ${id}`, 30000); }
        catch (cleanupError) { reportAudioDiagnostic(`MIDI SF2 PARTIAL LOAD CLEANUP FAILED: id=${id}; ${cleanupError.message}`); }
      }
      throw error;
    }
  }
  entry.lastUsedAt = Date.now();
  fileMidiSoundFontId = entry.id;
  if (soundFontTotalEstimatedBytes() > SF2_TOTAL_RAM_BUDGET_MB * 1024 * 1024) scheduleSoundFontCleanup();
  const commands = [];
  for (let channel = 0; channel < FILE_MIDI_CHANNELS; channel++) {
    fileMidiBanks[channel] = { msb: 0, lsb: 0 };
    const preset = entry.presets.find(item => item.bank === 0 && item.program === 0) || entry.presets[0];
    commands.push(`select ${FILE_MIDI_CHANNEL_BASE + channel} ${entry.id} ${preset.bank} ${preset.program}`);
    commands.push(`cc ${FILE_MIDI_CHANNEL_BASE + channel} 64 0`);
    commands.push(`cc ${FILE_MIDI_CHANNEL_BASE + channel} 123 0`);
  }
  await sendMidiBatch(commands);
  parentPort.postMessage({ type: 'midi-file-ready', file: filename, presetCount: entry.presets.length });
}

function fileMidiChannel(channel) {
  return FILE_MIDI_CHANNEL_BASE + (Number(channel) & 0x0f);
}

async function sendFileMidiEvents(events) {
  if (!fileMidiSoundFontId) throw new Error('Selecione um arquivo MIDI antes de enviar eventos.');
  const commands = [];
  for (const event of events || []) {
    const channel = fileMidiChannel(event.channel);
    const index = channel - FILE_MIDI_CHANNEL_BASE;
    switch (event.command) {
      case 0x80:
        commands.push(`noteoff ${channel} ${event.data1}`);
        break;
      case 0x90:
        commands.push(event.data2 > 0
          ? `noteon ${channel} ${event.data1} ${event.data2}`
          : `noteoff ${channel} ${event.data1}`);
        break;
      case 0xb0:
        commands.push(`cc ${channel} ${event.data1} ${event.data2}`);
        if (event.data1 === 0) fileMidiBanks[index].msb = event.data2;
        if (event.data1 === 32) fileMidiBanks[index].lsb = event.data2;
        break;
      case 0xc0: {
        const bank = fileMidiBanks[index].msb * 128 + fileMidiBanks[index].lsb;
        commands.push(`select ${channel} ${fileMidiSoundFontId} ${bank} ${event.data1}`);
        break;
      }
      case 0xe0:
        commands.push(`pitch_bend ${channel} ${event.data1 | (event.data2 << 7)}`);
        break;
      default:
        break;
    }
  }
  await sendMidiBatch(commands);
}

async function stopFileMidi() {
  const commands = [];
  for (let channel = FILE_MIDI_CHANNEL_BASE; channel < FILE_MIDI_CHANNEL_BASE + FILE_MIDI_CHANNELS; channel++) {
    commands.push(`cc ${channel} 64 0`, `cc ${channel} 123 0`, `cc ${channel} 120 0`, `pitch_bend ${channel} 8192`);
  }
  await sendMidiBatch(commands);
}

function channelsFor(channel) {
  return Number.isInteger(channel) && channel >= 0 && channel < CHANNELS ? [channel] : [...channelPresets.keys()];
}

function soundFontKey(file) {
  return path.resolve(file).toLowerCase();
}

function soundFontFileBytes(file) {
  try { return fs.statSync(file).size; } catch (_) { return 0; }
}

function soundFontTotalEstimatedBytes() {
  return [...soundFonts.values()].reduce((sum, entry) => sum + (entry.estimatedBytes || 0), 0);
}

function channelHasHeldNotes(channel) {
  const activeRoutes = [activeKeyboardNotes, activeMidiNotes, activeExternalNotes];
  return activeRoutes.some(routes => [...routes.values()].some(channels => channels.includes(channel)));
}

async function unloadSoundFont(key, entry) {
  if (!fluidsynth || fluidsynth.exitCode !== null) throw new Error('FluidSynth foi encerrado antes de liberar um SoundFont.');
  await command(`unload ${entry.id}`, 60000);
  if (soundFonts.get(key)?.id === entry.id) soundFonts.delete(key);
  retiredSoundFonts.delete(key);
  reportAudioDiagnostic(`SF2 UNLOADED: id=${entry.id} file=${key}`);
}

async function unloadUnusedSoundFonts(protectedKey = '', requiredBytes = 0) {
  const budgetBytes = SF2_TOTAL_RAM_BUDGET_MB * 1024 * 1024;
  let totalBytes = soundFontTotalEstimatedBytes();
  if (totalBytes + requiredBytes <= budgetBytes) return 0;
  const retainedIds = new Set();
  if (fileMidiSoundFontId) retainedIds.add(fileMidiSoundFontId);
  for (const [channel, part] of channelPresets) {
    const entry = soundFonts.get(soundFontKey(part.file));
    if (entry) retainedIds.add(entry.id);
  }
  let unloaded = 0;
  const candidates = [...soundFonts.entries()]
    .filter(([key, entry]) => key !== protectedKey && !retainedIds.has(entry.id))
    .sort((a, b) => (a[1].lastUsedAt || 0) - (b[1].lastUsedAt || 0));
  for (const [key, entry] of candidates) {
    if (totalBytes + requiredBytes <= budgetBytes) break;
    const retired = retiredSoundFonts.get(key);
    if (retired && (Date.now() - retired.retiredAt < RETIRED_SF2_GRACE_MS || [...retired.channels].some(channelHasHeldNotes))) continue;
    try {
      await unloadSoundFont(key, entry);
      totalBytes -= entry.estimatedBytes || 0;
      unloaded++;
    } catch (error) {
      reportAudioDiagnostic(`SF2 EVICTION FAILED: id=${entry.id} file=${key}; ${error.message}`);
    }
  }
  if (unloaded) reportAudioDiagnostic(`SF2 MEMORY CLEANUP: budget=${SF2_TOTAL_RAM_BUDGET_MB}MB estimated=${Math.ceil(totalBytes / 1048576)}MB unloaded=${unloaded}`);
  if (totalBytes + requiredBytes > budgetBytes) {
    reportAudioDiagnostic(`SF2 MEMORY BUDGET EXCEEDED: active-or-recent=${Math.ceil(totalBytes / 1048576)}MB next=${Math.ceil(requiredBytes / 1048576)}MB limit=${SF2_TOTAL_RAM_BUDGET_MB}MB; keeping the sound active and allowing the requested load`);
  }
  return unloaded;
}

async function ensureSoundFontMemoryBudget(filename, key) {
  const requiredBytes = soundFontFileBytes(filename);
  if (!requiredBytes) throw new Error(`Não foi possível medir o tamanho do SF2 “${path.basename(filename)}”.`);
  await unloadUnusedSoundFonts(key, requiredBytes);
}

function scheduleSoundFontCleanup() {
  if (soundFontCleanupTimer) clearTimeout(soundFontCleanupTimer);
  soundFontCleanupTimer = setTimeout(() => {
    soundFontCleanupTimer = null;
    if (!closing) enqueueMessage({ type: 'cleanup-unused-soundfonts' });
  }, RETIRED_SF2_GRACE_MS);
}

async function restorePreviousChannelPreset(channel, part) {
  const { entry } = await getSoundFont(channel, part.file);
  const preset = entry.presets.find(item => item.bank === part.bank && item.program === part.program) || entry.presets[0];
  await command(`select ${channel} ${entry.id} ${preset.bank} ${preset.program}`);
  channelPresets.set(channel, {
    file: path.resolve(part.file), bank: preset.bank, program: preset.program, presetName: preset.name
  });
  retiredSoundFonts.delete(soundFontKey(part.file));
  await sendMidi('cc', channel, 7, Math.round((channelVolumes.get(channel) ?? 85) * 127 / 100));
  await sendMidi('cc', channel, 1, channelModulationEnabled.get(channel) ? channelModulationValues.get(channel) ?? 0 : 0);
  reportAudioDiagnostic(`SF2 SWITCH ROLLBACK: channel=${channel} file=${part.file}`);
}

async function recoverEngineAfterSoundFontFailure(assignments, failedChannel, error) {
  if (fluidsynth || !audioDevice) return false;
  try {
    reportAudioDiagnostic(`SF2 SWITCH RECOVERY: FluidSynth exited while loading channel=${failedChannel}; reopening output and restoring ${assignments.length} previous part(s)`);
    soundFonts.clear();
    channelPresets.clear();
    await startEngine(audioDevice);
    await restoreChannelAssignments(assignments);
    parentPort.postMessage({ type: 'midi-output-ready' });
    return true;
  } catch (recoveryError) {
    lastAudioError = recoveryError.message;
    parentPort.postMessage({ type: 'audio-output-error', message: `A carga do timbre falhou (${error.message}) e a recuperação do FluidSynth também falhou: ${recoveryError.message}` });
    return false;
  }
}

async function sendMidi(commandName, channel, ...args) {
  return command(`${commandName} ${channel} ${args.join(' ')}`);
}

async function sendMidiBatch(commands) {
  if (!commands.length) return;
  return command(commands.join('\n'), 10000, commands.length);
}

async function restoreChannelAssignments(assignments) {
  const failures = [];
  for (const [channel, part] of assignments) {
    try {
      await loadSoundFont(channel, part.file, part.bank, part.program);
    } catch (error) {
      const failure = { channel, message: error.message };
      failures.push(failure);
      parentPort.postMessage({ type: 'error', operation: 'load-soundfont', channel, message: error.message });
    }
  }
  return failures;
}

async function selectAudioDevice(target) {
  if (!target || typeof target.device !== 'string' || !target.device.trim() || target.device.includes('\0')) {
    reportAudioDiagnostic(`AUDIO DEVICE REQUEST REJECTED: invalid target=${JSON.stringify(target)}`);
    return;
  }
  if (sameOutput(target, audioDevice)) {
    reportAudioDiagnostic(`AUDIO DEVICE REQUEST: already open; output=${target.label} device=${target.sink || target.device}`);
    parentPort.postMessage({ type: 'ready', backend: target.sink ? 'pulseaudio' : 'alsa', label: target.label,
      periodSize: audioBufferSettings.periodSize, periods: audioBufferSettings.periods });
    parentPort.postMessage({ type: 'midi-output-ready' });
    return;
  }
  const assignments = [...channelPresets.entries()].map(([channel, part]) => [channel, { ...part }]);
  reportAudioDiagnostic(`AUDIO DEVICE SWITCH BEGIN: target=${target.label} device=${target.sink || target.device} retained-soundfonts=${assignments.length}`);
  parentPort.postMessage({ type: 'midi-output-disabled' });
  await stopEngine();
  reportAudioDiagnostic('AUDIO DEVICE SWITCH: previous FluidSynth process stopped');
  audioDevice = null;
  soundFonts.clear();
  channelPresets.clear();
  try {
    await startEngine(target);
    audioDevice = target;
    reportAudioDiagnostic(`AUDIO DEVICE SWITCH READY: ${target.label} device=${target.sink || target.device}`);
  } catch (error) {
    lastAudioError = error.message;
    audioDevice = null;
    reportAudioDiagnostic(`AUDIO DEVICE SWITCH FAILED: ${target.label}; ${error.stack || error.message}`);
    for (const [channel, part] of assignments) channelPresets.set(channel, part);
    parentPort.postMessage({ type: 'audio-output-error', message: error.message });
    await stopEngine();
    return;
  }
  await restoreChannelAssignments(assignments);
  parentPort.postMessage({ type: 'midi-output-ready' });
}

async function selectAudioBufferProfile(profile) {
  const periodSize = Number(profile?.periodSize);
  const periods = Number(profile?.periods);
  const allowedSizes = [64, 96, 128, 160, 192, 224, 256, 320, 384, 448, 512, 640, 768, 896, 1024];
  if (!allowedSizes.includes(periodSize) || ![1, 2, 3, 4, 6, 16].includes(periods)) {
    throw new Error('Configuração de buffer de áudio inválida.');
  }
  if (periodSize === audioBufferSettings.periodSize && periods === audioBufferSettings.periods) {
    parentPort.postMessage({ type: 'audio-buffer-applied', periodSize, periods, unchanged: true });
    return;
  }

  const previousSettings = audioBufferSettings;
  const target = audioDevice;
  const assignments = [...channelPresets.entries()].map(([channel, part]) => [channel, { ...part }]);
  audioBufferSettings = { periodSize, periods };
  if (!target || !fluidsynth || fluidsynth.exitCode !== null) {
    parentPort.postMessage({ type: 'audio-buffer-applied', periodSize, periods, deferred: true });
    return;
  }

  parentPort.postMessage({ type: 'midi-output-disabled' });
  await stopEngine();
  audioDevice = null;
  soundFonts.clear();
  channelPresets.clear();
  try {
    await startEngine(target, audioBufferSettings);
    audioDevice = target;
    const restoreFailures = await restoreChannelAssignments(assignments);
    parentPort.postMessage({ type: 'midi-output-ready' });
    parentPort.postMessage({ type: 'audio-buffer-applied', periodSize, periods, restoreFailures });
  } catch (error) {
    const failedMessage = error.message;
    audioBufferSettings = previousSettings;
    audioDevice = null;
    await stopEngine();
    soundFonts.clear();
    channelPresets.clear();
    try {
      await startEngine(target, previousSettings);
      audioDevice = target;
      const restoreFailures = await restoreChannelAssignments(assignments);
      parentPort.postMessage({ type: 'midi-output-ready' });
      parentPort.postMessage({ type: 'audio-buffer-reverted', ...previousSettings,
        restoreFailures,
        message: `Buffer ${periodSize} × ${periods} recusado: ${failedMessage}. Configuração anterior restaurada.` });
    } catch (restoreError) {
      lastAudioError = restoreError.message;
      await stopEngine();
      parentPort.postMessage({ type: 'audio-output-error', message: `Falha ao aplicar o buffer ${periodSize} × ${periods}: ${failedMessage}. Falha ao restaurar: ${restoreError.message}` });
    }
  }
}

async function selectAudioCpuLayout(layoutId) {
  const nextLayout = AUDIO_CPU_LAYOUTS[layoutId];
  try {
    if (!nextLayout) throw new Error('Perfil de afinidade de CPU inválido.');
    if (layoutId === audioCpuLayoutId) {
      parentPort.postMessage({ type: 'audio-cpu-layout-applied', layoutId, unchanged: true });
      return;
    }

    const previousLayoutId = audioCpuLayoutId;
    const target = audioDevice;
    const assignments = [...channelPresets.entries()].map(([channel, part]) => [channel, { ...part }]);
    audioCpuLayoutId = layoutId;
    if (!target || !fluidsynth || fluidsynth.exitCode !== null) {
      parentPort.postMessage({ type: 'audio-cpu-layout-applied', layoutId, deferred: true });
      return;
    }

    parentPort.postMessage({ type: 'midi-output-disabled' });
    await stopEngine();
    audioDevice = null;
    soundFonts.clear();
    channelPresets.clear();
    try {
      await startEngine(target, audioBufferSettings);
      audioDevice = target;
      const restoreFailures = await restoreChannelAssignments(assignments);
      parentPort.postMessage({ type: 'midi-output-ready' });
      parentPort.postMessage({ type: 'audio-cpu-layout-applied', layoutId, restoreFailures });
    } catch (error) {
      const failedMessage = error.message;
      audioCpuLayoutId = previousLayoutId;
      audioDevice = null;
      await stopEngine();
      soundFonts.clear();
      channelPresets.clear();
      try {
        await startEngine(target, audioBufferSettings);
        audioDevice = target;
        const restoreFailures = await restoreChannelAssignments(assignments);
        parentPort.postMessage({ type: 'midi-output-ready' });
        parentPort.postMessage({ type: 'audio-cpu-layout-reverted', layoutId: previousLayoutId,
          restoreFailures,
          failedLayoutId: layoutId, message: `Falha ao aplicar o perfil de CPU: ${failedMessage}. Perfil anterior restaurado.` });
      } catch (restoreError) {
        lastAudioError = restoreError.message;
        await stopEngine();
        parentPort.postMessage({ type: 'audio-cpu-layout-reverted', layoutId: previousLayoutId,
          failedLayoutId: layoutId, message: `Falha ao aplicar o perfil de CPU: ${failedMessage}. Falha ao restaurar: ${restoreError.message}` });
        parentPort.postMessage({ type: 'audio-output-error', message: restoreError.message });
      }
    }
  } finally {
    audioCpuLayoutSwitchPendingCount = Math.max(0, audioCpuLayoutSwitchPendingCount - 1);
    audioCpuLayoutSwitchPending = audioCpuLayoutSwitchPendingCount > 0;
  }
}

async function handleMessage(message) {
  if (message.type === 'midi-notes-batch' && (audioBufferSwitchPending || audioCpuLayoutSwitchPending)) return;
  try {
    if (message.type === 'latency-monitor') {
      const control = fluidsynth?.stdio?.[4];
      if (control?.writable) control.write(`${message.enabled ? 'ON' : 'OFF'}\n`);
      return;
    }
    if (message.type === 'monitor-voice-count') {
      if (!fluidsynth || !shellIsReady) {
        parentPort.postMessage({ type: 'monitor-voice-count', count: null, limit: SYNTH_POLYPHONY });
        return;
      }
      try {
        const output = await command('voice_count', 3000);
        const match = output.match(/voice_count:\s*(\d+)/i);
        parentPort.postMessage({ type: 'monitor-voice-count', count: match ? Number(match[1]) : null, limit: SYNTH_POLYPHONY });
      } catch (_) {
        parentPort.postMessage({ type: 'monitor-voice-count', count: null, limit: SYNTH_POLYPHONY });
      }
      return;
    }
    if (message.type === 'latency-probe' && fluidsynth) {
      const accepted = await armLatencyProbe(message.probe, fluidsynth);
      if (!accepted) parentPort.postMessage({ type: 'note-latency-skipped', id: String(message.probe?.id) });
      return;
    }
    if (message.type === 'pause-audio-for-test') {
      const wasRunning = Boolean(fluidsynth && fluidsynth.exitCode === null);
      const requestedAssignments = Array.isArray(message.assignments)
        ? message.assignments
          .filter(part => Number.isInteger(part?.channel) && part.channel >= 0 && part.channel < CHANNELS && typeof part.file === 'string' && part.file)
          .map(part => [part.channel, { file: path.resolve(part.file), bank: Number(part.bank) || 0, program: Number(part.program) || 0 }])
        : [];
      const runningAssignments = [...channelPresets.entries()].map(([channel, part]) => [channel, { ...part }]);
      audioTestAssignments = runningAssignments.length ? runningAssignments : requestedAssignments;
      audioTestTarget = audioDevice || message.output || null;
      if (wasRunning) {
        parentPort.postMessage({ type: 'midi-output-disabled' });
        await stopEngine();
        soundFonts.clear();
        channelPresets.clear();
      }
      parentPort.postMessage({
        type: 'audio-test-paused', requestId: message.requestId, wasRunning,
        shouldResume: Boolean(audioTestTarget), assignmentCount: audioTestAssignments.length
      });
      return;
    }
    if (message.type === 'resume-audio-after-test') {
      try {
        const target = message.output || audioTestTarget || audioDevice;
        if (message.shouldResume) {
          if (!target) throw new Error('A saída ALSA/PulseAudio anterior não está mais selecionada.');
          const assignments = audioTestAssignments || [];
          soundFonts.clear();
          channelPresets.clear();
          await startEngine(target);
          audioDevice = target;
          const restoreFailures = await restoreChannelAssignments(assignments);
          parentPort.postMessage({ type: 'midi-output-ready' });
          audioTestAssignments = null;
          audioTestTarget = null;
          parentPort.postMessage({ type: 'audio-test-resumed', requestId: message.requestId, restoreFailures });
          return;
        }
        audioTestAssignments = null;
        audioTestTarget = null;
        parentPort.postMessage({ type: 'audio-test-resumed', requestId: message.requestId });
      } catch (error) {
        audioTestAssignments = null;
        audioTestTarget = null;
        lastAudioError = error.message;
        await stopEngine();
        parentPort.postMessage({ type: 'audio-test-resume-error', requestId: message.requestId, message: error.message });
      }
      return;
    }
    if (message.type === 'audio-device') {
      reportAudioDiagnostic(`AUDIO DEVICE REQUEST: ${message.output?.label || '(no label)'} device=${message.output?.sink || message.output?.device || '(none)'}`);
      await selectAudioDevice(message.output);
      if (audioDevice && Array.isArray(message.preload)) {
        for (const { channel, file } of message.preload) {
          try { await getSoundFont(channel, file); }
          catch (error) {
            // A normal load will retry and offer the existing manual fallback.
            reportAudioDiagnostic(`SF2 preload: ${error.message}`);
          }
        }
      }
      return;
    }
    if (message.type === 'audio-buffer-profile-drain') {
      while (latestAudioBufferProfile) {
        const profile = latestAudioBufferProfile;
        latestAudioBufferProfile = null;
        try {
          await selectAudioBufferProfile(profile);
        } catch (error) {
          parentPort.postMessage({ type: 'error', operation: 'audio-buffer-profile', message: error.message });
        }
      }
      audioBufferSwitchPending = false;
      audioBufferDrainQueued = false;
      parentPort.postMessage({ type: 'audio-buffer-switch-finished' });
      return;
    }
    if (message.type === 'audio-cpu-layout') {
      await selectAudioCpuLayout(message.layoutId);
      return;
    }
    if (message.type === 'master-gain') {
      try {
        while (latestMasterGainRequest !== null) {
          const gainDb = latestMasterGainRequest;
          latestMasterGainRequest = null;
          if (!Number.isFinite(gainDb) || gainDb < -45 || gainDb > 5) throw new Error('Ganho mestre deve ficar entre -45 dB e +5 dB.');
          const linearGain = Math.pow(10, gainDb / 20);
          if (!fluidsynth || fluidsynth.exitCode !== null) {
            synthMasterGain = linearGain;
            parentPort.postMessage({ type: 'master-gain-pending', gainDb });
            continue;
          }
          const response = await command(`gain ${linearGain}`);
          // The stock CLI may be silent. Our piCore adapter must return the
          // value read back from the live synth, even for sustained notes.
          const readback = Number(response.match(/^gain:\s*(\S+)$/m)?.[1]);
          const confirmed = Number.isFinite(readback) && Math.abs(readback - linearGain) <= linearGain * 1e-6;
          if ((process.env.SAMNAT_PICORE === '1' && !confirmed) || /error:|unknown command/i.test(response)) {
            reportAudioDiagnostic(`MASTER GAIN FAILED: db=${gainDb} response=${response.slice(-300) || '(empty)'}`);
            throw new Error('Motor não confirmou o ganho.');
          }
          synthMasterGain = linearGain;
          parentPort.postMessage({ type: 'master-gain-applied', gainDb, confirmed });
        }
      } finally {
        masterGainDrainQueued = false;
        if (latestMasterGainRequest !== null) requestMasterGain(latestMasterGainRequest);
      }
      return;
    }
    if (message.type === 'cleanup-unused-soundfonts') {
      await unloadUnusedSoundFonts();
      return;
    }
    if (message.type === 'active-note-route') {
      const key = String(message.key || '');
      if (message.active && key) {
        const channels = Array.isArray(message.channels)
          ? [...new Set(message.channels.filter(channel => Number.isInteger(channel) && channel >= 0 && channel < CHANNELS))]
          : [];
        if (channels.length) activeExternalNotes.set(key, channels);
      } else if (key) {
        activeExternalNotes.delete(key);
        await unloadUnusedSoundFonts();
      }
      return;
    }
    if (message.type === 'load-soundfont') {
      if (!fluidsynth) throw new Error(lastAudioError || 'FluidSynth ainda não abriu uma saída de áudio.');
      await loadSoundFont(message.channel, message.file, message.bank, message.program);
      return;
    }
    if (message.type === 'midi-file-prepare') {
      if (!fluidsynth) throw new Error(lastAudioError || 'FluidSynth ainda não abriu uma saída de áudio.');
      await prepareFileMidi(message.file);
      return;
    }
    if (message.type === 'midi-file-events') {
      await sendFileMidiEvents(message.events);
      return;
    }
    if (message.type === 'midi-file-stop') {
      if (fluidsynth) await stopFileMidi();
      return;
    }
    if (message.type === 'midi-notes-batch' && fluidsynth) {
      const commands = [];
      const dispatched = [];
      for (const noteMessage of message.events) {
        const midiKey = `${noteMessage.inputId || 'default'}:${noteMessage.channel}:${noteMessage.note}`;
        if (noteMessage.type === 'note-on') {
          const isLayered = noteMessage.source === 'keyboard' || (noteMessage.source === 'midi' && noteMessage.route === 'all');
          const selected = Array.isArray(noteMessage.channels)
            ? [...new Set(noteMessage.channels.filter(channel => Number.isInteger(channel) && channel >= 0 && channel < CHANNELS))] : null;
          const routedChannels = selected || (isLayered ? channelsFor() : channelsFor(noteMessage.channel));
          // A slot at zero volume is dormant: don't start voices for incoming
          // notes. File-MIDI channels live above the slot range and are not
          // governed by the live slot volume controls.
          const channels = routedChannels.filter(channel =>
            channel >= CHANNELS || (channelVolumes.get(channel) ?? 85) > 0);
          if (!selected && !isLayered && Number.isInteger(noteMessage.channel) && noteMessage.channel >= 0 && noteMessage.channel < CHANNELS && !channelPresets.has(noteMessage.channel) && (channelVolumes.get(noteMessage.channel) ?? 85) > 0) channels.push(noteMessage.channel);
          channels.forEach(channel => commands.push(`noteon ${channel} ${noteMessage.note} ${noteMessage.velocity || 100}`));
          if (noteMessage.source === 'keyboard') activeKeyboardNotes.set(noteMessage.note, channels);
          if (noteMessage.source === 'midi') activeMidiNotes.set(midiKey, channels);
          dispatched.push({ type: 'note-dispatched', action: 'on', note: noteMessage.note, channels, hasSoundFont: channels.some(channel => channelPresets.has(channel)) });
        } else {
          const channels = noteMessage.source === 'keyboard' && activeKeyboardNotes.has(noteMessage.note)
            ? activeKeyboardNotes.get(noteMessage.note)
            : noteMessage.source === 'midi' && activeMidiNotes.has(midiKey) ? activeMidiNotes.get(midiKey) : channelsFor(noteMessage.channel);
          channels.forEach(channel => commands.push(`noteoff ${channel} ${noteMessage.note}`));
          if (noteMessage.source === 'keyboard') activeKeyboardNotes.delete(noteMessage.note);
          if (noteMessage.source === 'midi') activeMidiNotes.delete(midiKey);
          dispatched.push({ type: 'note-dispatched', action: 'off', note: noteMessage.note, channels });
        }
      }
      const probeEvent = message.events.find(event => event.type === 'note-on' && event.latencyProbe);
      const dispatchedProbe = probeEvent && dispatched.find(event => event.action === 'on' && event.note === probeEvent.note);
      if (probeEvent && dispatchedProbe?.hasSoundFont) {
        const accepted = await armLatencyProbe(probeEvent.latencyProbe, fluidsynth);
        if (!accepted) parentPort.postMessage({ type: 'note-latency-skipped', id: String(probeEvent.latencyProbe.id) });
      } else if (probeEvent) {
        parentPort.postMessage({ type: 'note-latency-skipped', id: String(probeEvent.latencyProbe.id) });
      }
      await sendMidiBatch(commands);
      dispatched.forEach(event => parentPort.postMessage(event));
      if (message.events.some(event => event.type === 'note-off')) await unloadUnusedSoundFonts();
      return;
    }
    if (message.type === 'all-notes-off' && fluidsynth) {
      await sendMidiBatch(channelsFor(message.channel).map(channel => `cc ${channel} 123 0`));
      return;
    }
    if (message.type === 'control' && fluidsynth) {
      const channels = Array.isArray(message.channels) ? message.channels : [message.channel];
      const routed = channels.filter(channel => Number.isInteger(channel) && channel >= 0 && channel < CHANNELS &&
        (message.controller !== 1 || channelModulationEnabled.get(channel)));
      if (message.controller === 1) routed.forEach(channel => channelModulationValues.set(channel, message.value));
      await sendMidiBatch(routed.map(channel => `cc ${channel} ${message.controller} ${message.value}`));
      return;
    }
    if (message.type === 'modulation-enabled') {
      if (!Number.isInteger(message.channel) || message.channel < 0 || message.channel >= CHANNELS) {
        throw new Error('Canal de modulação inválido.');
      }
      const enabled = Boolean(message.enabled);
      channelModulationEnabled.set(message.channel, enabled);
      if (!enabled) channelModulationValues.set(message.channel, 0);
      if (fluidsynth) {
        const value = enabled ? channelModulationValues.get(message.channel) ?? 0 : 0;
        await sendMidi('cc', message.channel, 1, value);
      }
      return;
    }
    if (message.type === 'pitch-bend' && fluidsynth) {
      const value = Math.max(0, Math.min(16383, Math.round(Number(message.value))));
      const channels = Array.isArray(message.channels) ? message.channels : [message.channel];
      await sendMidiBatch(channels.filter(channel => Number.isInteger(channel) && channel >= 0 && channel < CHANNELS)
        .map(channel => `pitch_bend ${channel} ${value}`));
      return;
    }
    if (message.type === 'volume') {
      const value = Math.max(0, Math.min(100, Number(message.value)));
      if (!Number.isInteger(message.channel) || message.channel < 0 || message.channel >= CHANNELS || !Number.isFinite(value)) {
        throw new Error('Valor ou canal de volume inválido.');
      }
      channelVolumes.set(message.channel, value);
      if (fluidsynth) await sendMidi('cc', message.channel, 7, Math.round(value * 127 / 100));
      return;
    }
    if (message.type === 'volume-state') {
      const value = Math.max(0, Math.min(100, Number(message.value)));
      if (!Number.isInteger(message.channel) || message.channel < 0 || message.channel >= CHANNELS || !Number.isFinite(value)) {
        throw new Error('Valor ou canal de volume inválido.');
      }
      channelVolumes.set(message.channel, value);
      return;
    }
    if (message.type === 'volume-batch') {
      const commands = [];
      for (const update of message.updates) {
        const value = Math.max(0, Math.min(100, Number(update.value)));
        if (!Number.isInteger(update.channel) || update.channel < 0 || update.channel >= CHANNELS || !Number.isFinite(value)) {
          throw new Error('Valor ou canal de volume inválido.');
        }
        channelVolumes.set(update.channel, value);
        commands.push(`cc ${update.channel} 7 ${Math.round(value * 127 / 100)}`);
      }
      if (fluidsynth) await sendMidiBatch(commands);
      return;
    }
    if (message.type === 'effects' && fluidsynth) {
      await sendMidi('cc', message.channel, 91, Math.round(message.reverb * 127 / 100));
      await sendMidi('cc', message.channel, 93, Math.round(message.chorus * 127 / 100));
      await command(`set synth.reverb.active ${message.reverb > 0 ? 1 : 0}`);
      await command(`set synth.chorus.active ${message.chorus > 0 ? 1 : 0}`);
      return;
    }
    if (message.type === 'program' && fluidsynth) {
      const part = channelPresets.get(message.channel);
      if (!part) throw new Error('Carregue primeiro um SoundFont neste canal.');
      await loadSoundFont(message.channel, part.file, message.bank, message.program);
      return;
    }
    if (message.type === 'clear-all') {
      const failures = [];
      const loadedFonts = [...soundFonts.values()];
      if (fluidsynth) {
        for (let channel = 0; channel < CHANNELS; channel++) {
          for (const controller of [64, 91, 93, 120, 121, 123]) {
            try { await sendMidi('cc', channel, controller, 0); }
            catch (error) { failures.push(error.message); }
          }
          try { await command(`pitch_bend ${channel} 8192`); }
          catch (error) { failures.push(error.message); }
        }
        for (const effect of ['reverb', 'chorus']) {
          try { await command(`set synth.${effect}.active 0`); }
          catch (error) { failures.push(error.message); }
        }
        const fontIds = new Set(loadedFonts.map(font => font.id));
        try {
          const fonts = await command('fonts');
          for (const line of fonts.split(/\r?\n/)) {
            const match = line.match(/^\s*(\d+)\s+\S/);
            if (match) fontIds.add(Number(match[1]));
          }
        } catch (error) {
          failures.push(`Não foi possível listar os SoundFonts do FluidSynth: ${error.message}`);
        }
        for (const id of fontIds) {
          try { await command(`unload ${id}`, 30000); }
          catch (error) { failures.push(`SF2 ID ${id}: ${error.message}`); }
        }
      }
      soundFonts.clear();
      channelPresets.clear();
      activeKeyboardNotes.clear();
      activeMidiNotes.clear();
      activeExternalNotes.clear();
      retiredSoundFonts.clear();
      if (soundFontCleanupTimer) clearTimeout(soundFontCleanupTimer);
      soundFontCleanupTimer = null;
      fileMidiSoundFontId = null;
      if (fluidsynth) await stopFileMidi();
      for (let channel = 0; channel < CHANNELS; channel++) {
        channelVolumes.set(channel, 85);
        channelModulationEnabled.set(channel, false);
        channelModulationValues.set(channel, 0);
      }
      parentPort.postMessage(failures.length
        ? { type: 'clear-error', message: failures.join('\n') }
        : { type: 'cleared', unloaded: loadedFonts.length });
      return;
    }
    if (message.type === 'global-effects' && fluidsynth) {
      await command(`set synth.reverb.active ${message.reverb > 0 ? 1 : 0}`);
      await command(`set synth.chorus.active ${message.chorus > 0 ? 1 : 0}`);
      return;
    }
    if (message.type === 'close') {
      closing = true;
      await stopEngine();
      parentPort.postMessage({ type: 'closed' });
    }
  } catch (error) {
    parentPort.postMessage({ type: 'error', operation: message.type, channel: message.channel, requestId: message.requestId, message: error.message });
  }
}

let pendingNotes = [];
let noteFlushScheduled = false;
function requestAudioBufferProfile(profile) {
  latestAudioBufferProfile = profile;
  audioBufferSwitchPending = true;
  pendingNotes = [];
  noteFlushScheduled = false;
  activeKeyboardNotes.clear();
  activeMidiNotes.clear();
  if (audioBufferDrainQueued) return;
  audioBufferDrainQueued = true;
  enqueueMessage({ type: 'audio-buffer-profile-drain' });
}
function requestAudioCpuLayout(layoutId) {
  if (!AUDIO_CPU_LAYOUTS[layoutId]) {
    parentPort.postMessage({ type: 'error', operation: 'audio-cpu-layout', message: 'Perfil de afinidade de CPU inválido.' });
    return;
  }
  audioCpuLayoutSwitchPendingCount++;
  audioCpuLayoutSwitchPending = true;
  pendingNotes = [];
  noteFlushScheduled = false;
  activeKeyboardNotes.clear();
  activeMidiNotes.clear();
  enqueueMessage({ type: 'audio-cpu-layout', layoutId });
}
function enqueueMessage(message) {
  messageQueue = messageQueue.then(() => handleMessage(message)).catch(error => {
    reportAudioDiagnostic(`WORKER OPERATION FAILED: type=${message.type} operation=${message.operation || 'none'} channel=${message.channel ?? 'none'} error=${error.stack || error.message}`);
    parentPort.postMessage({ type: 'error', operation: message.type, channel: message.channel, requestId: message.requestId, message: error.message });
  });
}
function requestMasterGain(value) {
  latestMasterGainRequest = Number(value);
  if (masterGainDrainQueued) return;
  masterGainDrainQueued = true;
  enqueueMessage({ type: 'master-gain' });
}
function flushPendingNotes() {
  noteFlushScheduled = false;
  if (!pendingNotes.length) return;
  const events = pendingNotes;
  pendingNotes = [];
  enqueueMessage({ type: 'midi-notes-batch', events });
}
function queueVolumeUpdate(message) {
  pendingVolumeUpdates.set(message.channel, message.value);
  if (volumeFlushTimer) return;
  // Slider movement can generate many values in a short time. Keep only the
  // latest value for each part and send a bounded batch to FluidSynth.
  volumeFlushTimer = setTimeout(() => {
    volumeFlushTimer = null;
    const updates = [...pendingVolumeUpdates].map(([channel, value]) => ({ channel, value }));
    pendingVolumeUpdates.clear();
    if (updates.length) enqueueMessage({ type: 'volume-batch', updates });
  }, 16);
}
parentPort.on('message', message => {
  if (message.type === 'master-gain') {
    requestMasterGain(message.gainDb);
    return;
  }
  if (message.type === 'audio-buffer-profile') {
    requestAudioBufferProfile(message.profile);
    return;
  }
  if (message.type === 'audio-cpu-layout') {
    requestAudioCpuLayout(message.layoutId);
    return;
  }
  if (message.type === 'note-on' || message.type === 'note-off') {
    if (audioBufferSwitchPending || audioCpuLayoutSwitchPending) return;
    pendingNotes.push(message);
    if (!noteFlushScheduled) {
      noteFlushScheduled = true;
      setImmediate(flushPendingNotes);
    }
    return;
  }
  if (message.type === 'volume') {
    queueVolumeUpdate(message);
    return;
  }
  flushPendingNotes();
  enqueueMessage(message);
});
