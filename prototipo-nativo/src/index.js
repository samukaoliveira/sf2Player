const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFile } = require('child_process');
const { Worker } = require('worker_threads');
const fastBoot = process.env.SAMNAT_PICORE === '1' && process.env.SAMNAT_FAST_BOOT === '1';
picoreStartupLog('entrada no JavaScript');
const touchCalibration = require('./touch-calibration.cjs');
const { readStandardMidiFile } = require('./standard-midi-file.cjs');
const {
  QApplication, QMainWindow, QWidget, QBoxLayout, Direction, QLabel,
  QPushButton, QSlider, QCheckBox, QFileDialog, FileMode, Orientation, QComboBox,
  QScrollArea, QScrollBar, QSizePolicyPolicy, QLineEdit, QShortcut, QKeySequence, QProgressBar, ShortcutContext,
  QDialog, QIcon, QSize, DialogCode, WidgetEventTypes, AlignmentFlag,
  DialogLabel, Option,
  QGraphicsDropShadowEffect, QColor, QFontMetrics, TextElideMode
} = require('@nodegui/nodegui');
picoreStartupLog('NodeGui carregado');

const CHANNELS = 8;
const DATA_DIR = path.join(os.homedir(), '.samnat-synth');
const SF_DIR = path.join(DATA_DIR, 'soundfonts');
const SCENE_FILE = path.join(DATA_DIR, 'scenes.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const DISPLAY_ROTATION_PENDING_FILE = process.env.SAMNAT_DISPLAY_ROTATION_PENDING_FILE || path.join(DATA_DIR, 'display-rotation-pending');
const DISPLAY_ROTATION_BACKUP_FILE = process.env.SAMNAT_DISPLAY_ROTATION_BACKUP_FILE || path.join(DATA_DIR, 'display-config-before-270.txt');
let displayRotationConfirmationTimer = null;
let displayRotationConfirmButton = null;
const ICON_DIR = path.join(__dirname, 'icons');
const APP_LOGO_FILE = [
  path.join(__dirname, 'samnat-logo.png'),
  path.join(__dirname, '../deploy/linux/SamnatSynthNative/default.png')
].find(file => fs.existsSync(file));
const DEFAULT_SCENE_NAME = 'Cena inicial';
const MIDI_SELECT_NAV_CC = 10;
const MIDI_SELECT_NAV_ENABLED = process.env.SAMNAT_MIDI_SELECT_NAV === '1';
const AUDIO_BUFFER_PROFILES = [
    { id: 'native', label: 'Padrão FluidSynth · 64x16', periodSize: 64, periods: 16 },
    { id: 'low', label: 'Baixa latência · 128x3', periodSize: 128, periods: 3 },
    { id: 'balanced', label: 'Equilibrado · 256x4', periodSize: 256, periods: 4 },
    { id: 'stable', label: 'Estável · 512x4', periodSize: 512, periods: 4 },
    { id: 'safe', label: 'Muito estável · 1024x4', periodSize: 1024, periods: 4 },
  ...[64, 96, 128, 160, 192, 224, 256, 320, 384, 448, 512, 640, 768, 896, 1024]
    .flatMap(periodSize => [1, 2, 3, 4, 6].map(periods => ({
      id: `${periodSize}x${periods}`, label: `${periodSize}x${periods}`,
      periodSize, periods
    })))
];
const AUDIO_CPU_LAYOUTS = [
  { id: 'synth3-audio1', label: '3 Synth + áudio CPU 3', synthCores: 3, synthMask: '0x7', audioMask: '0x8' },
  { id: 'synth4-shared', label: '4 Synth · áudio compartilhado', synthCores: 4, synthMask: '0xf', audioMask: '0xf' },
  { id: 'synth2-audio2', label: '2 Synth + áudio CPUs 2–3', synthCores: 2, synthMask: '0x3', audioMask: '0xc' }
];
fs.mkdirSync(SF_DIR, { recursive: true });

const app = new QApplication();
picoreStartupLog('QApplication criada');
const primaryScreen = QApplication.primaryScreen();
const screenSize = primaryScreen?.size();
const compactScreenDetected = screenSize && screenSize.width() <= 600 && screenSize.height() <= 600;
const COMPACT_UI = process.env.SAMNAT_DISPLAY_PROFILE === 'mpi3501' || process.env.SAMNAT_COMPACT_UI === '1' || compactScreenDetected;
const SLOT_LIMIT = COMPACT_UI ? 4 : CHANNELS;
const DEFAULT_SLOT_COUNT = COMPACT_UI ? 3 : SLOT_LIMIT;
if (COMPACT_UI) {
  // Measure Qt's unstyled scrollbar before applying the touch size to all
  // scroll areas, including the popups created internally by QComboBox.
  const bar = new QScrollBar();
  bar.setOrientation(Orientation.Vertical);
  const thickness = Math.round(bar.sizeHint().width() * 2.5);
  bar.deleteLater();
  app.setStyleSheet(`
    QScrollBar:vertical { width: ${thickness}px; }
    QScrollBar:horizontal { height: ${thickness}px; }
  `, false);
}
let audioBufferProfileId = process.env.SAMNAT_PICORE === '1' && COMPACT_UI
  ? '320x3'
  : COMPACT_UI ? 'stable' : 'native';
let savedSettings = {};
try {
  savedSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  if (AUDIO_BUFFER_PROFILES.some(profile => profile.id === savedSettings.audioBufferProfileId)) {
    audioBufferProfileId = savedSettings.audioBufferProfileId;
  }
} catch (_) { /* First launch uses a screen-appropriate default. */ }
let audioCpuLayoutId = process.env.SAMNAT_PICORE === '1' ? 'synth2-audio2' : 'synth4-shared';
if (AUDIO_CPU_LAYOUTS.some(layout => layout.id === savedSettings.audioCpuLayoutId)) {
  audioCpuLayoutId = savedSettings.audioCpuLayoutId;
}
const MASTER_GAIN_RANGE_VERSION = 3;
// The ratio of the two dB spans gives both log segments the same slope at 50%.
const gainCurveShape = 38 / 12 - 1;
function gainDbForPercent(percent) {
  const lower = percent <= 50;
  const position = (lower ? percent : percent - 50) / 50;
  const fraction = Math.log1p(gainCurveShape * position) / Math.log1p(gainCurveShape);
  return lower ? -45 + 38 * fraction : -7 + 12 * fraction;
}
function percentForGainDb(db) {
  const bounded = Math.max(-45, Math.min(5, db));
  const lower = bounded <= -7;
  const fraction = lower ? (bounded + 45) / 38 : (bounded + 7) / 12;
  const position = Math.expm1(fraction * Math.log1p(gainCurveShape)) / gainCurveShape;
  return (lower ? 0 : 50) + Math.round(position * 50);
}
const savedMasterGainIsValid = Number.isInteger(savedSettings.masterGainPercent) &&
  savedSettings.masterGainPercent >= 0 && savedSettings.masterGainPercent <= 100;
const migrateLegacyMasterGain = savedMasterGainIsValid &&
  Number(savedSettings.masterGainRangeVersion) !== MASTER_GAIN_RANGE_VERSION;
const previousDbPerPercent = Number(savedSettings.masterGainRangeVersion) === 2 ? 0.75 : 0.65;
let masterGainPercent = savedMasterGainIsValid
  ? (migrateLegacyMasterGain ? percentForGainDb(-65 + savedSettings.masterGainPercent * previousDbPerPercent)
    : savedSettings.masterGainPercent)
  : percentForGainDb(-13.25);
let masterGainBinding = typeof savedSettings.masterGainBinding?.port === 'string' &&
  Number.isInteger(savedSettings.masterGainBinding.cc) && savedSettings.masterGainBinding.cc >= 0 &&
  savedSettings.masterGainBinding.cc < 120 ? savedSettings.masterGainBinding : null;
let masterGainSaveTimer = null;
function masterGainDb() { return gainDbForPercent(masterGainPercent); }
function selectedAudioBufferProfile() {
  return AUDIO_BUFFER_PROFILES.find(profile => profile.id === audioBufferProfileId) || AUDIO_BUFFER_PROFILES[COMPACT_UI ? 3 : 0];
}
function selectedAudioCpuLayout() {
  return AUDIO_CPU_LAYOUTS.find(layout => layout.id === audioCpuLayoutId) || AUDIO_CPU_LAYOUTS[0];
}

// A worker can receive commands before its 'online' event reaches Qt's main
// thread. Open the selected PCM and read the audible banks while building the UI.
function createAudioWorker() {
  const env = { ...process.env };
  delete env.NODE_OPTIONS; // Qode's AppImage preload calls chdir, forbidden in workers.
  env.SAMNAT_AUDIO_PERIOD_SIZE = String(selectedAudioBufferProfile().periodSize);
  env.SAMNAT_AUDIO_PERIODS = String(selectedAudioBufferProfile().periods);
  env.SAMNAT_CPU_LAYOUT = audioCpuLayoutId;
  env.SAMNAT_MASTER_GAIN_DB = String(masterGainDb());
  return new Worker(path.join(__dirname, 'audio-worker.cjs'), { execArgv: [], env });
}
function startupChannels(scene) {
  const slots = Array.isArray(scene?.slots) ? scene.slots : [];
  const count = Number.isInteger(scene?.slotCount) ? Math.max(1, scene.slotCount) : slots.length;
  const valid = slots.slice(0, Math.min(count, SLOT_LIMIT)).flatMap((slot, channel) =>
    slot?.file && fs.existsSync(slot.file) ? [channel] : []);
  const audible = valid.filter(channel => !Number.isFinite(slots[channel].volume) || slots[channel].volume > 0);
  return fastBoot && audible.length ? audible : valid;
}
function startPiCoreAudio() {
  const worker = createAudioWorker();
  picoreStartupLog('enumerando ALSA antes da interface');
  const devices = detectAudioDevices();
  const scene = sceneForPlayback(DEFAULT_SCENE_NAME) || makeDefaultScene();
  if (devices.length) {
    const preload = startupChannels(scene).map(channel => ({ channel, file: scene.slots[channel].file }));
    worker.postMessage({ type: 'audio-device', output: devices[0], preload });
    picoreStartupLog(`abertura solicitada em ${devices[0].device}; preparando interface`);
  }
  return { worker, devices, scene };
}
const earlyAudio = fastBoot ? startPiCoreAudio() : null;
function saveSettings() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({
      audioBufferProfileId, audioCpuLayoutId, masterGainPercent, masterGainBinding,
      masterGainRangeVersion: MASTER_GAIN_RANGE_VERSION
    }, null, 2));
  } catch (_) { /* Settings persistence must not interrupt playing audio. */ }
}
if (migrateLegacyMasterGain) saveSettings();
function getDisplayBootConfig() {
  const candidates = [process.env.SAMNAT_DISPLAY_BOOT_CONFIG,
    '/mnt/mmcblk0p1/config.txt', '/mnt/sda1/config.txt', '/mnt/sdb1/config.txt'].filter(Boolean);
  return candidates.find(file => fs.existsSync(file)) || '';
}
function writeDisplayBootConfig(file, contents) {
  const mountPoint = path.dirname(file);
  const remount = spawnSync('mount', ['-o', 'remount,rw', mountPoint], { stdio: 'ignore' });
  if (remount.error || remount.status !== 0) {
    throw new Error(`Não foi possível habilitar escrita na partição de boot (${mountPoint}).`);
  }
  fs.writeFileSync(file, contents);
  spawnSync('sync', [], { stdio: 'ignore' });
}
function clearDisplayRotationPending() {
  clearInterval(displayRotationConfirmationTimer);
  displayRotationConfirmationTimer = null;
  for (const file of [DISPLAY_ROTATION_PENDING_FILE, DISPLAY_ROTATION_BACKUP_FILE]) {
    try { fs.unlinkSync(file); } catch (_) { /* Nothing to clear. */ }
  }
}
function revertDisplayRotationAndReboot() {
  try {
    if (!fs.existsSync(DISPLAY_ROTATION_BACKUP_FILE)) throw new Error('Backup da configuração original ausente.');
    const configFile = getDisplayBootConfig();
    if (!configFile) throw new Error('Não encontrei o config.txt da partição de boot.');
    writeDisplayBootConfig(configFile, fs.readFileSync(DISPLAY_ROTATION_BACKUP_FILE, 'utf8'));
    clearDisplayRotationPending();
    powerAction('reboot');
  } catch (error) {
    if (displayRotationConfirmButton) displayRotationConfirmButton.setText(`Falha ao restaurar configuração anterior: ${error.message}`);
    picoreStartupLog(`falha ao restaurar configuração anterior do display: ${error.message}`);
  }
}
function requestDisplayRotation270() {
  if (fs.existsSync(DISPLAY_ROTATION_PENDING_FILE)) {
    status.setText('Já existe um teste de rotação pendente. Reinicie o Pi para concluir.');
    return;
  }
  const configFile = getDisplayBootConfig();
  if (!configFile) {
    status.setText('Não encontrei config.txt na partição de boot.');
    return;
  }
  try {
    const original = fs.readFileSync(configFile, 'utf8');
    // Raspberry Pi overlays usually use commas; some tft35a images use a
    // colon after the overlay name. Keep either form, comments, and spacing.
    const overlayLine = /^[ \t]*dtoverlay=(?:piscreen|tft35a)(?=$|[:,])[^\r\n]*$/gim;
    const activeOverlays = original.match(overlayLine) || [];
    if (!activeOverlays.length) throw new Error('Overlay piscreen ou tft35a não encontrado no config.txt.');
    const has270Rotation = line => /(?:^|[:,])rotate=270(?=$|[:,\s#])/i.test(line);
    if (activeOverlays.every(has270Rotation)) {
      status.setText('O display já está configurado para 270°.');
      return;
    }
    fs.mkdirSync(path.dirname(DISPLAY_ROTATION_PENDING_FILE), { recursive: true });
    fs.writeFileSync(DISPLAY_ROTATION_BACKUP_FILE, original);
    fs.writeFileSync(DISPLAY_ROTATION_PENDING_FILE, '270\n');
    const updated = original.replace(overlayLine, line => {
      const parsed = line.match(/^([ \t]*dtoverlay=(?:piscreen|tft35a))([,:]?)(.*?)([ \t]*(?:#.*)?)$/i);
      if (!parsed) return line;
      const [, prefix, delimiter, parameters, trailing] = parsed;
      const rotationParameter = /(^|[:,])rotate=\d+(?=$|[:,\s#])/i;
      if (rotationParameter.test(parameters)) {
        return `${prefix}${delimiter}${parameters.replace(rotationParameter, '$1rotate=270')}${trailing}`;
      }
      const separator = delimiter || ',';
      const nextParameters = parameters
        ? `${parameters},rotate=270`
        : 'rotate=270';
      return `${prefix}${separator}${nextParameters}${trailing}`;
    });
    const updatedOverlays = updated.match(overlayLine) || [];
    if (!updatedOverlays.length || !updatedOverlays.every(has270Rotation)) {
      throw new Error('Não consegui aplicar rotate=270 ao overlay do display.');
    }
    writeDisplayBootConfig(configFile, updated);
    if (fs.readFileSync(configFile, 'utf8') !== updated) {
      throw new Error('A configuração gravada não corresponde à rotação 270°.');
    }
    status.setText('Reiniciando para testar a rotação 270°; confirme na tela em até 60 segundos…');
    powerAction('reboot');
  } catch (error) {
    clearDisplayRotationPending();
    status.setText(`Não foi possível configurar 270°: ${error.message}`);
  }
}
const window = new QMainWindow();
window.setWindowTitle('SamNat Synth — Nativo');
window.resize(COMPACT_UI ? 480 : 1050, COMPACT_UI ? 320 : 850);
window.setMinimumSize(COMPACT_UI ? 440 : 760, COMPACT_UI ? 280 : 700);
const central = new QWidget();
const layout = new QBoxLayout(Direction.TopToBottom);
central.setLayout(layout);
layout.setContentsMargins(COMPACT_UI ? 3 : 18, COMPACT_UI ? 3 : 14, COMPACT_UI ? 3 : 18, COMPACT_UI ? 3 : 14);
layout.setSpacing(COMPACT_UI ? 3 : 12);
central.setInlineStyle(`background-color: ${COMPACT_UI ? '#aeb9c8' : '#f7f8fa'}; color: #1c1e21;`);
window.setCentralWidget(central);

function label(text, style) {
  const widget = new QLabel();
  widget.setText(text);
  if (style) widget.setInlineStyle(style);
  return widget;
}
const openDialogs = new Set();
const compactPanels = [];
function showCompactPanel(panel) {
  const existing = compactPanels.indexOf(panel);
  if (existing !== -1) compactPanels.splice(existing, 1);
  const previous = compactPanels[compactPanels.length - 1];
  if (previous) previous.hide();
  compactPanels.push(panel);
  const width = Math.min(480, Math.max(1, central.width()));
  const height = Math.min(310, Math.max(1, central.height()));
  panel.setGeometry(Math.max(0, Math.floor((central.width() - width) / 2)),
    Math.max(0, Math.floor((central.height() - height) / 2)), width, height);
  panel.show();
  panel.raise();
  panel.update();
}
function closeCompactPanel(panel) {
  panel.hide();
  const index = compactPanels.indexOf(panel);
  if (index !== -1) compactPanels.splice(index, 1);
  const previous = compactPanels[compactPanels.length - 1];
  if (previous) { previous.show(); previous.raise(); previous.update(); }
  else window.update();
  if (panel.samnatDisposable) panel.deleteLater();
}
function showDialog(dialog) {
  openDialogs.add(dialog);
  dialog.open();
  dialog.raise();
  dialog.update();
  dialog.repaint();
}
function keepDialogUntilFinished(dialog) {
  dialog.addEventListener('finished', () => {
    dialog.hide();
    openDialogs.delete(dialog);
    window.update();
    const panel = compactPanels[compactPanels.length - 1];
    if (panel) { panel.raise(); panel.update(); }
  });
}
function button(text, handler) {
  const widget = new QPushButton();
  widget.setText(text);
  widget.setMinimumHeight(COMPACT_UI ? 44 : 38);
  widget.setInlineStyle(`padding: ${COMPACT_UI ? '10px 14px' : '8px 12px'}; border: 1px solid #d8dee8; border-radius: 8px; background: #ffffff; color: #1c1e21; font-size: ${COMPACT_UI ? 14 : 13}px; font-weight: 600;`);
  if (!fastBoot) {
    const shadow = new QGraphicsDropShadowEffect(widget);
    shadow.setBlurRadius(5);
    shadow.setColor(new QColor(0, 0, 0, 38));
    shadow.setXOffset(0);
    shadow.setYOffset(2);
    widget.setGraphicsEffect(shadow);
  }
  if (handler) widget.addEventListener('clicked', handler);
  return widget;
}
function setButtonIcon(widget, name, size = 18) {
  const file = path.join(ICON_DIR, `${name}.svg`);
  if (!fs.existsSync(file)) return;
  widget.setIcon(new QIcon(file));
  const iconSize = Math.round(size * (COMPACT_UI ? 1.5 : 1));
  widget.setIconSize(new QSize(iconSize, iconSize));
  if (COMPACT_UI) widget.setMinimumSize(Math.max(widget.minimumWidth(), iconSize * 2), Math.max(widget.minimumHeight(), iconSize * 2));
}
let monitorCpuLabel;
const monitorCoreLabels = [];
let monitorRamLabel;
let monitorVoicesLabel;
let monitorLatencyLabel;
let monitorVoltageLabel;
let monitorVoltageQueryPending = false;
let monitorCpuLayoutLabel;
const monitorWindow = COMPACT_UI ? new QWidget(central) : new QDialog(window);
monitorWindow.setWindowTitle('Monitores');
monitorWindow.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8;');
if (COMPACT_UI) {
  monitorWindow.hide();
  monitorWindow.setMaximumSize(480, 310);
}
const monitorLayout = new QBoxLayout(Direction.TopToBottom);
monitorLayout.setContentsMargins(COMPACT_UI ? 8 : 18, COMPACT_UI ? 7 : 18, COMPACT_UI ? 8 : 18, COMPACT_UI ? 7 : 18);
monitorLayout.setSpacing(COMPACT_UI ? 5 : 10);
monitorWindow.setLayout(monitorLayout);
const monitorTitleLine = new QWidget();
const monitorTitleLayout = new QBoxLayout(Direction.LeftToRight);
monitorTitleLine.setLayout(monitorTitleLayout);
monitorTitleLayout.setContentsMargins(0, 0, 0, 0);
monitorTitleLayout.addWidget(label('Monitores', 'font-size: 16px; font-weight: 700; color: #344054;'), 1);
const monitorCloseButton = button('Fechar', () => closeMonitorWindow());
monitorCloseButton.setFixedSize(COMPACT_UI ? 84 : 100, COMPACT_UI ? 44 : 38);
monitorTitleLayout.addWidget(monitorCloseButton);
monitorLayout.addWidget(monitorTitleLine);
function monitorValueRow(title, iconName) {
  const row = new QWidget();
  const rowLayout = new QBoxLayout(Direction.LeftToRight);
  row.setLayout(rowLayout);
  rowLayout.setContentsMargins(0, 0, 0, 0);
  const icon = new QLabel();
  icon.setFixedSize(24, 24);
  icon.setScaledContents(true);
  const iconFile = path.join(ICON_DIR, `${iconName}.svg`);
  if (fs.existsSync(iconFile)) icon.setPixmap(new QIcon(iconFile).pixmap(24, 24));
  rowLayout.addWidget(icon);
  rowLayout.addWidget(label(title, 'font-size: 13px; font-weight: 600; color: #475467;'), 1);
  const value = label('Desativado', 'font-size: 14px; font-weight: 700; color: #101828;');
  rowLayout.addWidget(value);
  monitorLayout.addWidget(row);
  return value;
}
monitorCpuLabel = monitorValueRow('CPU', 'cpu');
monitorCpuLayoutLabel = label('', 'font-size: 11px; font-weight: 600; color: #667085;');
monitorLayout.addWidget(monitorCpuLayoutLabel);
function monitorCoreRow(cores) {
  const row = new QWidget();
  const rowLayout = new QBoxLayout(Direction.LeftToRight);
  row.setLayout(rowLayout);
  rowLayout.setContentsMargins(0, 0, 0, 0);
  rowLayout.setSpacing(6);
  for (const core of cores) {
    const value = label(`${core.name}: --%`, 'font-size: 12px; font-weight: 700; color: #101828; padding: 4px 6px; background: #f2f4f7; border: 1px solid #e1e5eb; border-radius: 6px;');
    value.setAlignment(AlignmentFlag.AlignCenter);
    rowLayout.addWidget(value, 1);
    monitorCoreLabels.push({ key: `cpu${core.cpu}`, name: core.name, widget: value });
  }
  monitorLayout.addWidget(row);
}
monitorCoreRow([{ cpu: 0, name: 'CPU 0' }, { cpu: 1, name: 'CPU 1' }]);
monitorCoreRow([{ cpu: 2, name: 'CPU 2' }, { cpu: 3, name: 'CPU 3' }]);
function refreshMonitorCpuLayout() {
  const layout = selectedAudioCpuLayout();
  const descriptions = {
    'synth3-audio1': 'Synth CPUs 0–2 · Áudio CPU 3',
    'synth4-shared': 'Synth CPUs 0–3 · Áudio compartilhado',
    'synth2-audio2': 'Synth CPUs 0–1 · Áudio CPUs 2–3'
  };
  monitorCpuLayoutLabel.setText(`Carga total por núcleo · ${descriptions[layout.id] || descriptions['synth3-audio1']}`);
  const synthMask = Number.parseInt(layout.synthMask, 16);
  const audioMask = Number.parseInt(layout.audioMask, 16);
  for (const core of monitorCoreLabels) {
    const bit = 1 << Number(core.key.slice(3));
    const synth = (synthMask & bit) !== 0;
    const audio = (audioMask & bit) !== 0;
    core.name = synth && audio ? `CPU ${core.key.slice(3)} · Synth/áudio`
      : synth ? `Synth CPU ${core.key.slice(3)}`
        : audio ? `Áudio CPU ${core.key.slice(3)}`
          : `CPU ${core.key.slice(3)}`;
    core.widget.setText(`${core.name}: --%`);
  }
}
refreshMonitorCpuLayout();
monitorRamLabel = monitorValueRow('RAM', 'ram');
monitorVoicesLabel = monitorValueRow('Polifonia', 'polyphony');
monitorLatencyLabel = monitorValueRow('Latência MIDI', 'latency');
monitorVoltageLabel = monitorValueRow('Tensão da alimentação', 'voltage');
function readCoreVoltage() {
  if (monitorVoltageQueryPending) return;
  monitorVoltageQueryPending = true;
  execFile('vcgencmd', ['measure_volts', 'core'], { encoding: 'utf8', timeout: 700 }, (error, stdout) => {
    monitorVoltageQueryPending = false;
    if (!monitoringActive) return;
    const voltage = Number(String(stdout || '').match(/volt=([0-9.]+)V/i)?.[1]);
    monitorVoltageLabel.setText(!error && Number.isFinite(voltage) ? `${voltage.toFixed(2)} V` : 'indisponível');
  });
}
function updateMonitorCpuRam() {
  try {
    const cpuCounters = new Map();
    const stat = fs.readFileSync('/proc/stat', 'utf8');
    for (const line of stat.split(/\r?\n/)) {
      const match = line.match(/^(cpu\d*)\s+(.+)$/);
      if (!match) continue;
      const values = match[2].trim().split(/\s+/).slice(0, 8).map(Number);
      if (values.length < 5 || values.some(value => !Number.isFinite(value))) continue;
      cpuCounters.set(match[1], {
        total: values.reduce((sum, value) => sum + value, 0),
        idle: values[3] + values[4]
      });
    }
    const getUsage = key => {
      const current = cpuCounters.get(key);
      const previous = previousMonitorCpu?.get(key);
      if (!current || !previous) return null;
      const totalDelta = current.total - previous.total;
      const idleDelta = current.idle - previous.idle;
      if (totalDelta <= 0) return null;
      return Math.round(Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100)));
    };
    const totalUsage = getUsage('cpu');
    monitorCpuLabel.setText(totalUsage === null ? 'amostrando…' : `${totalUsage}%`);
    for (const core of monitorCoreLabels) {
      const usage = getUsage(core.key);
      core.widget.setText(`${core.name}: ${usage === null ? '…' : `${usage}%`}`);
    }
    previousMonitorCpu = cpuCounters;
    const memory = fs.readFileSync('/proc/meminfo', 'utf8');
    const totalKb = Number(memory.match(/^MemTotal:\s+(\d+)/m)?.[1] || 0);
    const availableKb = Number(memory.match(/^MemAvailable:\s+(\d+)/m)?.[1] || 0);
    const usedMb = Math.max(0, Math.round((totalKb - availableKb) / 1024));
    const totalMb = Math.round(totalKb / 1024);
    const percent = totalKb ? Math.round((totalKb - availableKb) * 100 / totalKb) : 0;
    monitorRamLabel.setText(`${usedMb}/${totalMb} MiB · ${percent}%`);
    readCoreVoltage();
  } catch (_) {
    monitorCpuLabel.setText('indisponível');
    for (const core of monitorCoreLabels) core.widget.setText(`${core.name}: indisponível`);
    monitorRamLabel.setText('indisponível');
  }
}
function setLatencyMeterEnabled(enabled) {
  if (latencyMeterAvailable) worker.postMessage({ type: 'latency-monitor', enabled });
}
function startMonitorPolling() {
  if (monitoringActive) return;
  monitoringActive = true;
  previousMonitorCpu = null;
  monitorCpuLabel.setText('amostrando…');
  for (const core of monitorCoreLabels) core.widget.setText(`${core.name}: amostrando…`);
  monitorRamLabel.setText('lendo…');
  monitorVoicesLabel.setText('lendo…');
  monitorLatencyLabel.setText(latestLatencyMs === null ? 'aguardando nota' : `${latestLatencyMs.toFixed(1)} ms`);
  monitorVoltageLabel.setText('lendo…');
  setLatencyMeterEnabled(true);
  const refresh = () => {
    if (!monitoringActive) return;
    updateMonitorCpuRam();
    if (!monitorVoiceQueryPending) {
      monitorVoiceQueryPending = true;
      worker.postMessage({ type: 'monitor-voice-count' });
    }
  };
  refresh();
  monitorTimer = setInterval(refresh, 1000);
}
function stopMonitorPolling() {
  if (!monitoringActive) return;
  monitoringActive = false;
  clearInterval(monitorTimer);
  monitorTimer = null;
  previousMonitorCpu = null;
  monitorVoiceQueryPending = false;
  if (pendingNoteLatencyProbe) clearTimeout(pendingNoteLatencyProbe.timer);
  pendingNoteLatencyProbe = null;
  setLatencyMeterEnabled(false);
  monitorCpuLabel.setText('Desativado');
  for (const core of monitorCoreLabels) core.widget.setText(`${core.name}: Desativado`);
  monitorRamLabel.setText('Desativado');
  monitorVoicesLabel.setText('Desativado');
  monitorLatencyLabel.setText('Desativado');
  monitorVoltageLabel.setText('Desativado');
}
function closeMonitorWindow() {
  stopMonitorPolling();
  if (COMPACT_UI) closeCompactPanel(monitorWindow);
  else monitorWindow.reject();
}
function openMonitorWindow() {
  if (COMPACT_UI) showCompactPanel(monitorWindow);
  else showDialog(monitorWindow);
  startMonitorPolling();
}
if (!COMPACT_UI) {
  keepDialogUntilFinished(monitorWindow);
  monitorWindow.addEventListener('finished', stopMonitorPolling);
}
let startupAudioReady = false;
let startupDialogReleased = false;
let startupExpectedChannels = new Set();
let startupLoadedChannels = new Set();
const pendingStartupBanks = [];
let loadingStartupBank = null;
function loadNextStartupBank() {
  if (!startupDialogReleased || loadingStartupBank || clearingScene || !audioReady || appClosing) return;
  while (pendingStartupBanks.length) {
    const next = pendingStartupBanks.shift();
    const slot = slots[next.channel];
    if (!slot || slot.file !== next.file || slot.loaded) continue;
    loadingStartupBank = next;
    beginSoundFontProgress(next.channel);
    worker.postMessage(next);
    return;
  }
}
const startupDialog = new QDialog(window);
startupDialog.setWindowTitle('Preparando SamNat Synth');
startupDialog.setModal(true);
startupDialog.setMinimumWidth(COMPACT_UI ? 360 : 460);
startupDialog.setInlineStyle('background: #ffffff; color: #1c1e21;');
const startupLayout = new QBoxLayout(Direction.TopToBottom);
startupLayout.setContentsMargins(18, 16, 18, 16);
startupLayout.setSpacing(10);
startupDialog.setLayout(startupLayout);
startupLayout.addWidget(label('Preparando o instrumento para tocar', 'font-size: 17px; font-weight: 700; color: #344054;'));
const startupStatusLabel = label('Iniciando FluidSynth…', 'font-size: 13px; color: #475467;');
startupStatusLabel.setWordWrap(true);
startupLayout.addWidget(startupStatusLabel);
const startupProgressBar = new QProgressBar();
startupProgressBar.setRange(0, 100);
startupProgressBar.setValue(0);
startupProgressBar.setTextVisible(true);
startupProgressBar.setFormat('Inicializando · %p%');
startupProgressBar.setFixedHeight(22);
startupLayout.addWidget(startupProgressBar);
const startupChooseButton = button('Escolher timbre…', () => chooseStartupSoundFont());
startupChooseButton.setEnabled(false);
startupLayout.addWidget(startupChooseButton);
if (process.env.SAMNAT_PICORE === '1' && fs.existsSync(DISPLAY_ROTATION_PENDING_FILE)) {
  displayRotationConfirmButton = button('Manter display em 270° · 60s', () => {
    clearDisplayRotationPending();
    displayRotationConfirmButton.setText('Rotação 270° mantida');
    displayRotationConfirmButton.setEnabled(false);
  });
  displayRotationConfirmButton.setMinimumHeight(COMPACT_UI ? 51 : 44);
  startupLayout.addWidget(displayRotationConfirmButton);
}
startupDialog.addEventListener('finished', () => {
  if (!startupDialogReleased) setTimeout(showStartupDialog, 0);
});
function showStartupDialog() {
  if (startupDialogReleased) return;
  startupDialog.show();
  startupDialog.raise();
  startupDialog.update();
}
function startDisplayRotationConfirmation() {
  if (!displayRotationConfirmButton) return;
  let remaining = 60;
  displayRotationConfirmButton.setText(`Manter display em 270° · ${remaining}s`);
  displayRotationConfirmationTimer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      displayRotationConfirmButton.setText('Voltando o display para 90°…');
      displayRotationConfirmButton.setEnabled(false);
      revertDisplayRotationAndReboot();
      return;
    }
    displayRotationConfirmButton.setText(`Manter display em 270° · ${remaining}s`);
  }, 1000);
}
function setStartupProgress(text, value) {
  startupStatusLabel.setText(text);
  if (Number.isFinite(value)) startupProgressBar.setValue(Math.max(0, Math.min(100, Math.round(value))));
}
function expectStartupSoundFonts(channels, description) {
  startupExpectedChannels = new Set(channels);
  startupLoadedChannels = new Set();
  startupProgressBar.setValue(20);
  startupProgressBar.setFormat(`Carregando timbres · %p%`);
  startupStatusLabel.setText(description);
  startupChooseButton.setEnabled(startupAudioReady && startupExpectedChannels.size === 0);
  if (startupExpectedChannels.size === 0 && startupAudioReady) startupProgressBar.setValue(0);
}
function maybeReleaseStartupDialog() {
  if (startupDialogReleased || !startupAudioReady || startupExpectedChannels.size === 0) return;
  if (![...startupExpectedChannels].every(channel => startupLoadedChannels.has(channel))) return;
  startupDialogReleased = true;
  startupProgressBar.setValue(100);
  startupProgressBar.setFormat('Pronto para tocar');
  startupStatusLabel.setText('FluidSynth, buffer e timbres prontos. O app está liberado.');
  setTimeout(() => {
    startupDialog.hide();
    picoreStartupLog(`interface liberada; entradas MIDI=${midiInputs.size}; saída MIDI direta=${Boolean(fluidSynthMidiOutput)}`);
    loadNextStartupBank();
  }, fastBoot ? 0 : 250);
}
function updateStartupSoundFontProgress(channel, progress) {
  if (startupDialogReleased || !startupExpectedChannels.has(channel)) return;
  const total = startupExpectedChannels.size;
  const completed = [...startupExpectedChannels].filter(item => startupLoadedChannels.has(item)).length;
  const overall = 20 + 80 * (completed + Math.max(0, Math.min(100, progress)) / 100) / total;
  setStartupProgress(`FluidSynth pronto · carregando timbres (${completed}/${total} concluídos)…`, overall);
}
const SOUNDFONT_CATEGORY_LABELS = {
  "Banco de Bass": 'Baixos',
  "Banco de Bells": 'Sinos',
  "Banco de EP's": 'Pianos elétricos',
  "Banco de FX": 'Efeitos',
  "Banco de Leads": 'Leads',
  "Banco de Orgaos": 'Órgãos',
  "Banco de Pads": 'Pads',
  "Banco de Pianos": 'Pianos',
  "Banco de Strings": 'Cordas',
  "Banco de Voices": 'Vozes',
  'Bells e FX': 'Sinos e efeitos',
  'Guitar e Bass': 'Guitarras e baixos',
  Organs: 'Órgãos',
  'Strings e Brass': 'Cordas e metais'
};
function listBundledSoundFonts() {
  const files = [];
  const visited = new Set();
  function walk(directory, relativeDirectory = '') {
    let realDirectory;
    let entries;
    try {
      realDirectory = fs.realpathSync(directory);
      if (visited.has(realDirectory)) return;
      visited.add(realDirectory);
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (_) { return; }
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.join(relativeDirectory, entry.name);
      let stat;
      try { stat = fs.statSync(absolute); } catch (_) { continue; }
      if (stat.isDirectory()) {
        walk(absolute, relative);
      } else if (stat.isFile() && path.extname(entry.name).toLowerCase() === '.sf2') {
        const topFolder = relative.split(path.sep)[0];
        const category = relative.includes(path.sep)
          ? (SOUNDFONT_CATEGORY_LABELS[topFolder] || topFolder.replace(/^Banco de /, ''))
          : 'Outros';
        files.push({ file: absolute, relative, name: path.basename(entry.name, path.extname(entry.name)), category });
      }
    }
  }
  walk(SF_DIR);
  return files.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}
function openExternalSoundFont(onSelect, title) {
  const explorer = COMPACT_UI ? new QWidget(central) : new QDialog(window);
  if (COMPACT_UI) {
    explorer.samnatDisposable = true;
    explorer.hide();
    explorer.setInlineStyle('background: #ffffff; color: #1c1e21; border: 2px solid #2e90fa; border-radius: 10px;');
  } else {
    explorer.setWindowTitle(title);
    explorer.setMinimumSize(520, 480);
  }
  const explorerLayout = new QBoxLayout(Direction.TopToBottom);
  explorerLayout.setContentsMargins(COMPACT_UI ? 5 : 12, COMPACT_UI ? 4 : 12, COMPACT_UI ? 5 : 12, COMPACT_UI ? 4 : 12);
  explorerLayout.setSpacing(COMPACT_UI ? 4 : 8);
  explorer.setLayout(explorerLayout);

  const titleRow = new QWidget();
  const titleLayout = new QBoxLayout(Direction.LeftToRight);
  titleRow.setLayout(titleLayout);
  titleLayout.setContentsMargins(0, 0, 0, 0);
  titleLayout.addWidget(label('Explorar arquivos SF2', 'font-size: 18px; font-weight: 700; color: #165dba;'), 1);
  const closeButton = button('Fechar', () => closeExplorer());
  closeButton.setFixedSize(COMPACT_UI ? 92 : 100, COMPACT_UI ? 50 : 42);
  setButtonIcon(closeButton, 'close', 16);
  titleLayout.addWidget(closeButton);
  explorerLayout.addWidget(titleRow);

  const sourceRow = new QWidget();
  const sourceLayout = new QBoxLayout(Direction.LeftToRight);
  sourceRow.setLayout(sourceLayout);
  sourceLayout.setContentsMargins(0, 0, 0, 0);
  sourceLayout.setSpacing(5);
  const localButton = button('MicroSD', () => showDirectory(SF_DIR, SF_DIR, 'microSD'));
  setButtonIcon(localButton, 'piano', 16);
  localButton.setFixedHeight(COMPACT_UI ? 50 : 44);
  localButton.setSizePolicy(QSizePolicyPolicy.Expanding, QSizePolicyPolicy.Fixed);
  sourceLayout.addWidget(localButton, 1);
  const usbButton = button('Verificar pendrive TCE', openUsbSoundFonts);
  setButtonIcon(usbButton, 'folder', 16);
  usbButton.setFixedHeight(COMPACT_UI ? 50 : 44);
  usbButton.setSizePolicy(QSizePolicyPolicy.Expanding, QSizePolicyPolicy.Fixed);
  sourceLayout.addWidget(usbButton, 1);
  explorerLayout.addWidget(sourceRow);

  const locationRow = new QWidget();
  const locationLayout = new QBoxLayout(Direction.LeftToRight);
  locationRow.setLayout(locationLayout);
  locationLayout.setContentsMargins(0, 0, 0, 0);
  locationLayout.setSpacing(5);
  const upButton = button('↑ Voltar pasta', () => {
    if (currentDirectory && currentRoot && currentDirectory !== currentRoot)
      showDirectory(currentRoot, path.dirname(currentDirectory), currentSource);
  });
  upButton.setFixedHeight(COMPACT_UI ? 46 : 40);
  locationLayout.addWidget(upButton);
  const locationLabel = label('', 'font-size: 12px; font-weight: 600; color: #475467;');
  locationLabel.setWordWrap(true);
  locationLayout.addWidget(locationLabel, 1);
  explorerLayout.addWidget(locationRow);

  const infoLabel = label('Timbres internos do microSD.', 'font-size: 13px; font-weight: 600; color: #475467;');
  infoLabel.setWordWrap(true);
  infoLabel.setMinimumHeight(25);
  explorerLayout.addWidget(infoLabel);
  const entriesScroll = new QScrollArea();
  entriesScroll.setWidgetResizable(true);
  entriesScroll.setInlineStyle('border: 1px solid #d0d5dd; border-radius: 7px; background: #ffffff;');
  const entriesHost = new QWidget();
  const entriesLayout = new QBoxLayout(Direction.TopToBottom);
  entriesHost.setLayout(entriesLayout);
  entriesLayout.setContentsMargins(3, 3, 3, 3);
  entriesLayout.setSpacing(4);
  entriesScroll.setWidget(entriesHost);
  explorerLayout.addWidget(entriesScroll, 1);

  const copyProgress = new QProgressBar();
  copyProgress.setRange(0, 100);
  copyProgress.setTextVisible(true);
  copyProgress.setFixedHeight(COMPACT_UI ? 24 : 22);
  copyProgress.setInlineStyle('border: 1px solid #84adff; border-radius: 6px; background: #eff8ff; color: #1849a9; font-weight: 700; text-align: center;');
  copyProgress.hide();
  explorerLayout.addWidget(copyProgress);
  let currentRoot = '';
  let currentDirectory = '';
  let currentSource = '';
  let entryRows = [];

  function closeExplorer() {
    if (COMPACT_UI) closeCompactPanel(explorer);
    else explorer.reject();
  }
  function clearEntries() {
    for (const row of entryRows) {
      entriesLayout.removeWidget(row);
      row.hide();
      row.deleteLater();
    }
    entryRows = [];
  }
  function countSoundFonts(root) {
    let count = 0;
    const walk = directory => {
      let entries;
      try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (_) { return; }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.sf2') count++;
      }
    };
    walk(root);
    return count;
  }
  function startCopyToMicroSd(source, copyButton) {
    const importDirectory = path.join(SF_DIR, 'Importados do pendrive');
    let destination;
    try {
      fs.mkdirSync(importDirectory, { recursive: true });
      const extension = path.extname(source);
      const stem = path.basename(source, extension);
      destination = path.join(importDirectory, path.basename(source));
      for (let suffix = 2; fs.existsSync(destination); suffix++)
        destination = path.join(importDirectory, `${stem} (${suffix})${extension}`);
      const size = fs.statSync(source).size;
      let copied = 0, lastPaint = 0, settled = false;
      copyButton.setEnabled(false);
      copyProgress.setValue(0);
      copyProgress.setFormat('Copiando para o microSD · 0%');
      copyProgress.show();
      infoLabel.setText(`Copiando ${path.basename(source)} para a biblioteca do microSD…`);
      const input = fs.createReadStream(source);
      const output = fs.createWriteStream(destination, { flags: 'wx' });
      const failCopy = error => {
        if (settled) return;
        settled = true;
        input.destroy(); output.destroy();
        try { fs.unlinkSync(destination); } catch (_) {}
        copyButton.setEnabled(true);
        copyProgress.hide();
        infoLabel.setText(`Falha ao copiar o SF2: ${error.message}`);
      };
      input.on('data', chunk => {
        copied += chunk.length;
        const now = Date.now();
        if (now - lastPaint < 100 && copied < size) return;
        lastPaint = now;
        const percent = size > 0 ? Math.min(99, Math.floor(copied * 100 / size)) : 0;
        copyProgress.setValue(percent);
        copyProgress.setFormat(`Copiando para o microSD · ${percent}%`);
      });
      input.on('error', failCopy);
      output.on('error', failCopy);
      output.on('finish', () => {
        if (settled) return;
        settled = true;
        copyProgress.setValue(100);
        copyProgress.setFormat('Copiado para o microSD · 100%');
        infoLabel.setText(`Copiado para Importados do pendrive/${path.basename(destination)}.`);
        copyButton.setText('Copiado');
      });
      input.pipe(output);
    } catch (error) {
      copyButton.setEnabled(true);
      infoLabel.setText(`Não foi possível iniciar a cópia: ${error.message}`);
    }
  }
  function addEntry(directory, entry, source) {
    const file = path.join(directory, entry.name);
    const isFolder = entry.isDirectory();
    const row = new QWidget();
    const rowLayout = new QBoxLayout(Direction.LeftToRight);
    row.setLayout(rowLayout);
    rowLayout.setContentsMargins(0, 0, 0, 0);
    rowLayout.setSpacing(5);
    const open = button(entry.name);
    open.setFixedHeight(COMPACT_UI ? 58 : 50);
    open.setSizePolicy(QSizePolicyPolicy.Expanding, QSizePolicyPolicy.Fixed);
    open.setInlineStyle(`padding: 5px 9px; border: 1px solid ${isFolder ? '#cfe4ff' : '#d0d5dd'}; border-radius: 7px; background: #ffffff; color: #1d2939; font-size: ${COMPACT_UI ? 16 : 14}px; font-weight: 600; text-align: left;`);
    setButtonIcon(open, isFolder ? 'folder' : 'instrument', 20);
    open.setToolTip(file);
    open.addEventListener('clicked', () => {
      if (isFolder) {
        showDirectory(currentRoot, file, currentSource);
      } else {
        closeExplorer();
        onSelect(file);
      }
    });
    rowLayout.addWidget(open, 1);
    if (!isFolder && source === 'pendrive') {
      const copy = button('Copiar p/ SD', () => startCopyToMicroSd(file, copy));
      copy.setFixedSize(COMPACT_UI ? 116 : 110, COMPACT_UI ? 58 : 50);
      copy.setInlineStyle(`padding: 2px 4px; border: 1px solid #75e0a7; border-radius: 7px; background: #ecfdf3; color: #067647; font-size: ${COMPACT_UI ? 12 : 13}px; font-weight: 700;`);
      setButtonIcon(copy, 'save', 14);
      rowLayout.addWidget(copy);
    }
    entriesLayout.addWidget(row);
    entryRows.push(row);
  }
  function showDirectory(root, directory, source) {
    currentRoot = path.resolve(root);
    currentDirectory = path.resolve(directory);
    currentSource = source;
    const relative = path.relative(currentRoot, currentDirectory);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      infoLabel.setText('Não é permitido sair da pasta de timbres selecionada.');
      return;
    }
    clearEntries();
    locationLabel.setText(relative || (source === 'pendrive' ? 'Pendrive TCE · soundfonts' : 'Biblioteca do microSD'));
    upButton.setEnabled(currentDirectory !== currentRoot);
    let entries;
    try { entries = fs.readdirSync(currentDirectory, { withFileTypes: true }); }
    catch (error) {
      infoLabel.setText(`Não foi possível ler esta pasta: ${error.message}`);
      return;
    }
    entries = entries.filter(entry => !entry.isSymbolicLink() &&
      (entry.isDirectory() || (entry.isFile() && path.extname(entry.name).toLowerCase() === '.sf2')))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, 'pt-BR'));
    if (currentDirectory !== currentRoot) {
      const row = new QWidget();
      const back = button('..  Pasta anterior', () => showDirectory(currentRoot, path.dirname(currentDirectory), currentSource));
      back.setFixedHeight(COMPACT_UI ? 58 : 50);
      back.setInlineStyle('padding: 5px 9px; border: 1px solid #cfe4ff; border-radius: 7px; background: #f5faff; color: #175cd3; font-size: 16px; font-weight: 700; text-align: left;');
      setButtonIcon(back, 'folder', 20);
      const backLayout = new QBoxLayout(Direction.LeftToRight);
      row.setLayout(backLayout); backLayout.setContentsMargins(0, 0, 0, 0); backLayout.addWidget(back);
      entriesLayout.addWidget(row); entryRows.push(row);
    }
    for (const entry of entries) addEntry(currentDirectory, entry, source);
    const count = countSoundFonts(currentRoot);
    const sourceName = source === 'pendrive' ? 'no pendrive' : 'no microSD';
    infoLabel.setText(count
      ? `${count} arquivo(s) SF2 ${sourceName}. Toque em um timbre para usar ou copie-o para o microSD.`
      : `Nenhum arquivo SF2 encontrado ${sourceName}.`);
    if (!entries.length) {
      const empty = label('Esta pasta não contém SF2.', 'font-size: 16px; font-weight: 600; color: #667085; padding: 14px;');
      entriesLayout.addWidget(empty);
      entryRows.push(empty);
    }
  }
  function openUsbSoundFonts() {
    infoLabel.setText('Verificando o pendrive e procurando arquivos SF2…');
    clearEntries();
    locationLabel.setText('Pendrive TCE');
    const result = spawnSync(sdInstaller, ['--mount-soundfont-usb'], { encoding: 'utf8', timeout: 15000 });
    const root = result.status === 0 ? result.stdout.trim() : '';
    if (!root || !fs.existsSync(root)) {
      const message = result.stderr?.trim().replace(/^ERRO\s*/, '') || result.error?.message || 'Conecte o pendrive instalador e tente novamente.';
      infoLabel.setText(message);
      return;
    }
    showDirectory(root, root, 'pendrive');
  }

  if (!COMPACT_UI) keepDialogUntilFinished(explorer);
  showDirectory(SF_DIR, SF_DIR, 'microSD');
  if (COMPACT_UI) {
    explorer.setGeometry(0, 0, central.width(), central.height());
    showCompactPanel(explorer);
  } else {
    showDialog(explorer);
  }
}
function openSoundFontBrowser(title, onSelect, currentFile = '', slot = null) {
  const soundFonts = listBundledSoundFonts();
  const categories = [...new Set(soundFonts.map(item => item.category))]
    .sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const browser = COMPACT_UI ? new QWidget(central) : new QDialog(window);
  if (COMPACT_UI) {
    browser.samnatDisposable = true;
    browser.hide();
    browser.setInlineStyle('background: #ffffff; color: #1c1e21; border: 2px solid #2e90fa; border-radius: 10px;');
  } else {
    browser.setWindowTitle(title);
    browser.setMinimumSize(520, 480);
  }
  const browserLayout = new QBoxLayout(Direction.TopToBottom);
  browserLayout.setContentsMargins(COMPACT_UI ? 4 : 10, COMPACT_UI ? 3 : 8, COMPACT_UI ? 4 : 10, COMPACT_UI ? 3 : 8);
  browserLayout.setSpacing(7);
  browser.setLayout(browserLayout);

  const titleRow = new QWidget();
  const titleLayout = new QBoxLayout(Direction.LeftToRight);
  titleRow.setLayout(titleLayout);
  titleLayout.setContentsMargins(0, 0, 0, 0);
  titleLayout.addWidget(label(title, 'font-size: 15px; font-weight: 700; color: #165dba;'), 1);
  const closeButton = button('Fechar', () => closeBrowser());
  setButtonIcon(closeButton, 'close', 14);
  closeButton.setFixedSize(86, COMPACT_UI ? 51 : 42);
  closeButton.setInlineStyle('padding: 4px 8px; border: 2px solid #2e90fa; border-radius: 8px; background: #eaf2ff; color: #0866ff; font-weight: 700;');
  titleLayout.addWidget(closeButton);
  browserLayout.addWidget(titleRow);

  browserLayout.addWidget(label('Categoria', 'font-size: 12px; font-weight: 700; color: #475467;'));
  const categorySelect = createMidiNavigableSelect();
  const categoryCounts = new Map();
  for (const item of soundFonts) categoryCounts.set(item.category, (categoryCounts.get(item.category) || 0) + 1);
  categories.forEach(category => categorySelect.addItem(undefined, `${category} · ${categoryCounts.get(category)}`));
  const currentSoundFont = soundFonts.find(item => path.resolve(item.file) === path.resolve(currentFile));
  const initialCategory = currentSoundFont ? categories.indexOf(currentSoundFont.category) : 0;
  if (categories.length) categorySelect.setCurrentIndex(Math.max(0, initialCategory));
  const categoryRow = new QWidget();
  const categoryRowLayout = new QBoxLayout(Direction.LeftToRight);
  categoryRow.setLayout(categoryRowLayout);
  categoryRowLayout.setContentsMargins(0, 0, 0, 0);
  categoryRowLayout.setSpacing(5);
  categorySelect.setMinimumHeight(COMPACT_UI ? 51 : 38);
  categoryRowLayout.addWidget(categorySelect, 2);
  const externalButton = button('Explorar…', () => {
    closeBrowser();
    openExternalSoundFont(onSelect, title);
  });
  if (COMPACT_UI) externalButton.setMinimumHeight(51);
  externalButton.setToolTip('Explorar arquivos SF2…');
  setButtonIcon(externalButton, 'folder', 16);
  categoryRowLayout.addWidget(externalButton, 1);
  browserLayout.addWidget(categoryRow);

  browserLayout.addWidget(label('Timbre', 'font-size: 12px; font-weight: 700; color: #475467;'));
  const soundFontSelect = createMidiNavigableSelect();
  soundFontSelect.setMinimumHeight(COMPACT_UI ? 51 : 38);
  browserLayout.addWidget(soundFontSelect);

  if (slot) {
    browserLayout.addWidget(label('Controlador do slot', 'font-size: 12px; font-weight: 700; color: #475467;'));
    const controllerChoices = [{ id: null, name: 'Padrão · primeiro controlador conectado' }, ...midiPorts
      .filter(port => midiInputs.has(port.id))
      .map(port => ({ id: port.id, name: port.name }))];
    const controllerSelect = createMidiNavigableSelect();
    controllerSelect.setMinimumHeight(COMPACT_UI ? 51 : 38);
    controllerChoices.forEach(choice => controllerSelect.addItem(undefined, choice.name));
    const controllerIndex = controllerChoices.findIndex(choice => choice.id === (slot.controllerId || null));
    controllerSelect.setCurrentIndex(controllerIndex >= 0 ? controllerIndex : 0);
    controllerSelect.addEventListener('currentIndexChanged', index => {
      const choice = controllerChoices[index] || controllerChoices[0];
      slot.controllerId = choice.id;
      slot.controllerName = choice.id ? choice.name : '';
      updateSlotMidiButtons();
      status.setText(choice.id
        ? `Parte ${slot.channel + 1} controlada por “${choice.name}”.`
        : `Parte ${slot.channel + 1} seguirá o controlador padrão.`);
    });
    browserLayout.addWidget(controllerSelect);
  }

  function closeBrowser() {
    if (COMPACT_UI) closeCompactPanel(browser);
    else browser.reject();
  }
  let updatingSoundFontSelect = false;
  function renderCategory(index) {
    const category = categories[index];
    const entries = soundFonts.filter(item => item.category === category);
    updatingSoundFontSelect = true;
    soundFontSelect.clear();
    if (entries.length) {
      entries.forEach(item => soundFontSelect.addItem(undefined, item.name));
      const selectedIndex = currentSoundFont && path.resolve(currentSoundFont.file) === path.resolve(entries[0].file)
        ? 0
        : entries.findIndex(item => currentSoundFont && path.resolve(item.file) === path.resolve(currentSoundFont.file));
      soundFontSelect.setCurrentIndex(selectedIndex >= 0 ? selectedIndex : 0);
      soundFontSelect.setEnabled(true);
    } else {
      soundFontSelect.addItem(undefined, 'Nenhum SF2 nesta categoria');
      soundFontSelect.setEnabled(false);
    }
    updatingSoundFontSelect = false;
  }
  categorySelect.addEventListener('currentIndexChanged', renderCategory);
  soundFontSelect.addEventListener('currentIndexChanged', index => {
    if (updatingSoundFontSelect) return;
    const entries = soundFonts.filter(item => item.category === categories[categorySelect.currentIndex()]);
    const selected = entries[index];
    if (!selected) return;
    closeBrowser();
    onSelect(selected.file);
  });
  if (categories.length) renderCategory(Math.max(0, initialCategory));
  else {
    soundFontSelect.addItem(undefined, 'Nenhum SF2 instalado na biblioteca');
    soundFontSelect.setEnabled(false);
  }
  if (COMPACT_UI) {
    browser.setGeometry(0, 0, central.width(), central.height());
    showCompactPanel(browser);
  } else {
    keepDialogUntilFinished(browser);
    showDialog(browser);
  }
}
function chooseStartupSoundFont() {
  if (!startupAudioReady) return;
  openSoundFontBrowser('Escolher timbre inicial', file => {
    const slot = slots[0];
    expectStartupSoundFonts([0], `Carregando ${path.basename(file)} com o buffer ${selectedAudioBufferProfile().periodSize}×${selectedAudioBufferProfile().periods}…`);
    startupChooseButton.setEnabled(false);
    slot.file = file;
    slot.bank = 0;
    slot.program = 0;
    slot.loaded = false;
    setSlotName(rows[0], path.basename(file));
    setSlotInstrumentIcon(slot, file);
    beginSoundFontProgress(0);
    worker.postMessage({ type: 'load-soundfont', channel: 0, file, bank: 0, program: 0 });
  });
}
let activeMidiSelect = null;
let lastMidiSelectEncoder = null;
function createMidiNavigableSelect() {
  const widget = new QComboBox();
  if (!MIDI_SELECT_NAV_ENABLED) return widget;
  const activate = () => {
    activeMidiSelect = widget;
    lastMidiSelectEncoder = null;
  };
  widget.addEventListener(WidgetEventTypes.FocusIn, activate);
  widget.addEventListener(WidgetEventTypes.MouseButtonPress, activate);
  widget.addEventListener(WidgetEventTypes.Hide, () => {
    if (activeMidiSelect === widget) activeMidiSelect = null;
  });
  return widget;
}
function navigateActiveSelectFromMidi(inputId, channel, controller, value) {
  if (controller !== MIDI_SELECT_NAV_CC || inputId !== defaultMidiInputId) return false;
  // Keep DATA reserved on the default input, even with no selector active.
  if (!MIDI_SELECT_NAV_ENABLED) return true;
  const key = `${inputId}:${channel}`;
  if (lastMidiSelectEncoder?.key !== key) {
    lastMidiSelectEncoder = { key, value };
    return true;
  }
  const previous = lastMidiSelectEncoder.value;
  lastMidiSelectEncoder.value = value;
  const widget = activeMidiSelect;
  if (!widget || !widget.isEnabled() || !widget.isVisible() || widget.count() < 2 || previous === value) return true;
  let steps = value - previous;
  if (steps > 64) steps -= 128;
  else if (steps < -64) steps += 128;
  if (!steps) return true;
  const nextIndex = Math.max(0, Math.min(widget.count() - 1, widget.currentIndex() + steps));
  if (nextIndex !== widget.currentIndex()) {
    // A change can close the picker and schedule its controls for deletion.
    const count = widget.count();
    widget.setCurrentIndex(nextIndex);
    status.setText(`Opção ${nextIndex + 1} de ${count} · navegação MIDI CC ${MIDI_SELECT_NAV_CC}.`);
  }
  return true;
}
function setSlotInstrumentIcon(slot, name = slot.presetName || slot.file) {
  const text = String(name || '').toLowerCase();
  const categories = [
    { pattern: /drum|percussion|bateria/, icon: 'drums', label: 'Bateria' },
    { pattern: /electric[\s_-]?pianos?|e.?pianos?|\beps\b|rhodes|wurli/, icon: 'eps', label: 'Piano elétrico' },
    { pattern: /violin|viola|cello|contrabass/, icon: 'violin', label: 'Cordas · solista' },
    { pattern: /bass|baixo/, icon: 'bass', label: 'Baixo' },
    { pattern: /guitar|guitarra/, icon: 'guitars', label: 'Guitarras' },
    { pattern: /lead|saw/, icon: 'leads', label: 'Leads' },
    { pattern: /organ|drawbar|church|accordion|acordion|bandoneon/, icon: 'organs', label: 'Órgãos' },
    { pattern: /pad|warm|halo|space voice|sweep/, icon: 'pads', label: 'Pads' },
    { pattern: /piano|harpsi|grand|dx7/, icon: 'pianos', label: 'Pianos' },
    { pattern: /string|cordas/, icon: 'strings', label: 'Cordas' },
    { pattern: /world|ethnic|oriental/, icon: 'world', label: 'World' },
    { pattern: /ice rain|\bfx\b|effect/, icon: 'fx', label: 'Efeitos' },
    { pattern: /bell|chime|harp/, icon: 'bells', label: 'Sinos e harpa' },
    { pattern: /brass|trumpet|trombone/, icon: 'brass', label: 'Metais' },
    { pattern: /flute|piccolo/, icon: 'flute', label: 'Flauta' }
  ];
  const category = categories.find(({ pattern }) => pattern.test(text));
  const icon = category?.icon || 'instrument';
  const file = path.join(ICON_DIR, `${icon}.svg`);
  if (fs.existsSync(file)) rows[slot.channel]?.instrumentIcon.setPixmap(new QIcon(file).pixmap(26, 26));
  rows[slot.channel]?.instrumentIcon.setToolTip(`Categoria do timbre: ${category?.label || 'Instrumento'}`);
}
function slider(min, max, value, handler) {
  const widget = new QSlider();
  widget.setOrientation(Orientation.Horizontal);
  widget.setMinimum(min);
  widget.setMaximum(max);
  widget.setValue(value);
  widget.addEventListener('valueChanged', handler);
  return widget;
}
function slotVolumeText(value) {
  return COMPACT_UI ? `${value}%` : `Volume ${value}%`;
}
function horizontal(parent) {
  const line = new QWidget();
  const lineLayout = new QBoxLayout(Direction.LeftToRight);
  line.setLayout(lineLayout);
  lineLayout.setContentsMargins(0, 0, 0, 0);
  lineLayout.setSpacing(9);
  parent.addWidget(line);
  lineLayout.containerWidget = line;
  return lineLayout;
}

const header = new QWidget();
const headerLayout = new QBoxLayout(Direction.LeftToRight);
header.setLayout(headerLayout);
headerLayout.setContentsMargins(16, 10, 16, 10);
headerLayout.setSpacing(12);
header.setInlineStyle('background: #ffffff; border: 1px solid #e1e5eb; border-radius: 12px;');
const titleBlock = new QWidget();
const titleLayout = new QBoxLayout(Direction.TopToBottom);
titleBlock.setLayout(titleLayout);
titleLayout.setContentsMargins(0, 0, 0, 0);
titleLayout.setSpacing(2);
titleLayout.addWidget(label('SamNat Synth', 'font-size: 22px; font-weight: 700; color: #1c1e21;'));
titleLayout.addWidget(label('Mixer MIDI · FluidSynth nativo · até 8 partes', 'font-size: 12px; color: #65676b;'));
const status = label('Inicializando áudio...', 'font-size: 12px; color: #165dba; padding: 6px 9px; background: #e7f3ff; border: 1px solid #cfe4ff; border-radius: 9px;');
status.setAlignment(AlignmentFlag.AlignCenter);
status.setWordWrap(true);
status.setMinimumWidth(120);
status.setMinimumHeight(42);
let compactHeaderTitle = null;
let compactSoundFontProgress = null;
let compactSoundFontProgressHideTimer = null;
let activeSoundFontProgress = null;
function renderCompactSoundFontProgress(progress) {
  if (!compactSoundFontProgress || !compactHeaderTitle) return;
  clearTimeout(compactSoundFontProgressHideTimer);
  compactSoundFontProgressHideTimer = null;
  if (!progress) {
    compactSoundFontProgress.hide();
    compactHeaderTitle.show();
    return;
  }
  compactHeaderTitle.hide();
  compactSoundFontProgress.setGeometry(Math.max(0, Math.floor((central.width() - 360) / 2)), 6, 360, 32);
  compactSoundFontProgress.setValue(progress.value);
  compactSoundFontProgress.setFormat(`Parte ${progress.channel + 1} · ${progress.value}% estim. · ${progress.elapsedSeconds}s`);
  compactSoundFontProgress.setToolTip(progress.filename || 'Carregando SoundFont');
  compactSoundFontProgress.show();
  compactSoundFontProgress.raise();
  if (progress.value >= 100) {
    const completed = progress;
    compactSoundFontProgressHideTimer = setTimeout(() => {
      if (activeSoundFontProgress !== completed) return;
      activeSoundFontProgress = null;
      renderCompactSoundFontProgress(null);
    }, 1800);
  }
}
function showSoundFontProgress(channel, value, details = {}) {
  const progress = {
    channel,
    filename: details.filename || slots[channel]?.file || '',
    value: Math.max(0, Math.min(100, Math.round(Number(value) || 0))),
    elapsedSeconds: Math.max(0, Math.floor((Number(details.elapsedMs) || 0) / 1000))
  };
  activeSoundFontProgress = progress;
  renderCompactSoundFontProgress(progress);
  if (!COMPACT_UI && progress.value < 100) {
    const basename = progress.filename ? path.basename(progress.filename) : 'SoundFont';
    status.setText(`Carregando ${basename} na parte ${channel + 1} · ${progress.value}% estimado · ${progress.elapsedSeconds}s`);
  }
}
function clearSoundFontProgress(channel) {
  if (activeSoundFontProgress?.channel !== channel) return;
  activeSoundFontProgress = null;
  renderCompactSoundFontProgress(null);
}
const systemUsageLabel = label('CPU/RAM/polifonia desligados', 'font-size: 13px; font-weight: 600; color: #344054; padding: 8px 10px; background: #f2f4f7; border: 1px solid #e1e5eb; border-radius: 8px;');
const peakLabel = label('Pico\n--', 'font-size: 10px; font-weight: 700; color: #667085;');
peakLabel.setToolTip('Pico digital antes do volume da saída; LIMITE indica amostras no limite do sinal de 16 bits.');
let compactPeakLabel = null;
let lastPeakStyle = '';
let peakLimitUntil = 0;
let audioPeakAvailable = false;
let latencyMeterAvailable = false;
let monitoringActive = false;
let monitorTimer = null;
let monitorVoiceQueryPending = false;
let previousMonitorCpu = null;
let latestLatencyMs = null;
let noteLatencyProbeId = 0;
let pendingNoteLatencyProbe = null;
function showAudioPeak(message) {
  audioPeakAvailable = Boolean(message.available);
  const peak = Math.max(0, Math.min(32768, Number(message.peak) || 0));
  if (message.available && Number(message.clipped) > 0) peakLimitUntil = Date.now() + 2000;
  if (!message.available) peakLimitUntil = 0;
  const isLimit = message.available && Date.now() < peakLimitUntil;
  const db = peak > 0 ? 20 * Math.log10(peak / 32768) : -Infinity;
  const color = isLimit ? '#b42318' : message.available && db >= -3 ? '#b54708' : message.available ? '#067647' : '#667085';
  const text = !message.available ? 'Pico\n--' : isLimit ? 'Pico\nLIMITE' : `Pico\n${Number.isFinite(db) ? `${db.toFixed(0)} dB` : 'silêncio'}`;
  for (const widget of [peakLabel, compactPeakLabel]) {
    if (!widget) continue;
    widget.setText(text);
    if (lastPeakStyle !== color) widget.setInlineStyle(`font-size: 10px; font-weight: 700; color: ${color};`);
  }
  lastPeakStyle = color;
}
let compactUsageLabel = null;
function updateCompactUsage() {
  systemUsageLabel.setText('CPU/RAM/polifonia desligados');
  if (compactUsageLabel) compactUsageLabel.setText('CPU/RAM/polifonia desligados');
}
// Temporarily disabled while measuring audio latency impact.
const systemUsageTimer = null;
if (APP_LOGO_FILE) {
  const logo = new QLabel();
  logo.setFixedSize(58, 58);
  logo.setScaledContents(true);
  logo.setPixmap(new QIcon(APP_LOGO_FILE).pixmap(58, 58));
  headerLayout.addWidget(logo);
}
headerLayout.addWidget(titleBlock);
headerLayout.addWidget(status, 1);
const batteryStatusLabel = label('▰ --%', 'font-size: 15px; font-weight: 700; color: #344054; padding: 8px 10px; background: #f2f4f7; border: 1px solid #e1e5eb; border-radius: 8px;');
const batteryWarningLabel = label('Bateria abaixo de 20% · conecte o carregador.', 'font-size: 13px; font-weight: 700; color: #a12622; padding: 9px 12px; background: #fff1f0; border: 1px solid #fecdca; border-radius: 8px;');
batteryWarningLabel.setVisible(false);
headerLayout.addWidget(batteryStatusLabel);
const shutdownButton = button('Desligar');
setButtonIcon(shutdownButton, 'power');
shutdownButton.setInlineStyle('padding: 8px 16px; border: 1px solid #d92d20; border-radius: 8px; background: #fff5f4; color: #a12622; font-weight: 700;');
const midiPlayerButton = button('', openMidiPlayer);
const octaveKeyboardIconFile = path.join(ICON_DIR, 'octave-keyboard.svg');
if (fs.existsSync(octaveKeyboardIconFile)) {
  midiPlayerButton.setIcon(new QIcon(octaveKeyboardIconFile));
  midiPlayerButton.setIconSize(new QSize(28, 22));
} else setButtonIcon(midiPlayerButton, 'midi', 20);
midiPlayerButton.setToolTip('Abrir teclado virtual e player MIDI');
midiPlayerButton.setFixedSize(48, 44);
midiPlayerButton.setInlineStyle('padding: 4px; border: 1px solid #2e90fa; border-radius: 8px; background: #ffffff; color: #165dba; font-weight: 700;');
const masterGainButton = button('', openMasterGainDialog);
setButtonIcon(masterGainButton, 'audio', 19);
masterGainButton.setToolTip('Ajustar ganho mestre');
masterGainButton.setFixedSize(48, 44);
const midiActivityIndicator = label('', 'background: #98a2b3; border: 1px solid #667085; border-radius: 6px;');
midiActivityIndicator.setFixedSize(12, 12);
let sceneDialog = null;
let sceneKeyboardDialog = null;
let sceneNameButton = null;
let midiActivityTimer = null;
let midiActivityUpdateQueued = false;
let midiActivityLit = false;
function flashMidiActivity() {
  if (midiActivityUpdateQueued) return;
  midiActivityUpdateQueued = true;
  setImmediate(() => {
    midiActivityUpdateQueued = false;
    if (!midiActivityLit) {
      midiActivityIndicator.setInlineStyle('background: #12b76a; border: 1px solid #039855; border-radius: 6px;');
      midiActivityLit = true;
    }
    clearTimeout(midiActivityTimer);
    midiActivityTimer = setTimeout(() => {
      midiActivityLit = false;
      midiActivityIndicator.setInlineStyle('background: #98a2b3; border: 1px solid #667085; border-radius: 6px;');
    }, 180);
  });
}
const powerDialog = COMPACT_UI ? new QWidget(central) : new QDialog(window);
let installingSd = false;
powerDialog.setWindowTitle('Energia');
powerDialog.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8;');
if (COMPACT_UI) powerDialog.hide();
const powerLayout = new QBoxLayout(Direction.TopToBottom);
powerDialog.setLayout(powerLayout);
powerLayout.setContentsMargins(18, 16, 18, 16);
powerLayout.setSpacing(10);
powerLayout.addWidget(label('O que deseja fazer?', 'font-size: 16px; font-weight: 700; color: #344054;'));
function powerAction(action) {
  if (installingSd) return;
  status.setText(action === 'reboot' ? 'Reiniciando o sistema…' : 'Desligando o sistema…');
  const child = spawn(`/sbin/${action}`, [], { detached: true, stdio: 'ignore' });
  child.once('error', error => status.setText(`Falha ao ${action === 'reboot' ? 'reiniciar' : 'desligar'}: ${error.message}`));
  child.unref();
}
const powerOffChoice = button('Desligar', () => powerAction('poweroff'));
setButtonIcon(powerOffChoice, 'power');
powerLayout.addWidget(powerOffChoice);
const restartChoice = button('Reiniciar', () => powerAction('reboot'));
powerLayout.addWidget(restartChoice);
powerLayout.addWidget(button('Cancelar', () => COMPACT_UI ? closeCompactPanel(powerDialog) : powerDialog.reject()));
if (!COMPACT_UI) keepDialogUntilFinished(powerDialog);
function openPowerDialog() {
  if (COMPACT_UI) showCompactPanel(powerDialog);
  else showDialog(powerDialog);
}
shutdownButton.addEventListener('clicked', openPowerDialog);
if (!COMPACT_UI) headerLayout.addWidget(midiActivityIndicator);
headerLayout.addWidget(midiPlayerButton);
headerLayout.addWidget(masterGainButton);
headerLayout.addWidget(shutdownButton);
layout.addWidget(header);
layout.addWidget(batteryWarningLabel);

const midiConnectionPanel = new QWidget();
const midiConnectionLayout = new QBoxLayout(Direction.LeftToRight);
midiConnectionPanel.setLayout(midiConnectionLayout);
midiConnectionLayout.setContentsMargins(12, 8, 12, 8);
midiConnectionLayout.setSpacing(9);
midiConnectionPanel.setInlineStyle('background: #ffffff; border: 1px solid #e1e5eb; border-radius: 9px;');
midiConnectionLayout.addWidget(label('Controlador MIDI', 'font-size: 13px; font-weight: 700; color: #344054;'));
const midiList = createMidiNavigableSelect();
midiList.setMinimumHeight(36);
midiList.setMinimumWidth(150);
midiConnectionLayout.addWidget(midiList, 3);
const midiRouting = createMidiNavigableSelect();
midiRouting.addItem(undefined, 'Controlador: todas as partes');
midiRouting.addItem(undefined, 'Controlador: canal correspondente');
midiRouting.setMinimumHeight(36);
midiRouting.setMinimumWidth(170);
midiConnectionLayout.addWidget(midiRouting, 2);
const refreshMidiButton = button('Atualizar', () => refreshMidi(false));
setButtonIcon(refreshMidiButton, 'refresh');
midiConnectionLayout.addWidget(refreshMidiButton);
const defaultMidiButton = button('Usar como padrão', () => connectMidi(false));
setButtonIcon(defaultMidiButton, 'connect');
midiConnectionLayout.addWidget(defaultMidiButton);
const audioOptionsButton = button('Configurações', openSettingsMenu);
setButtonIcon(audioOptionsButton, 'settings');
audioOptionsButton.setToolTip('Calibração, áudio, monitores e MIDI');
midiConnectionLayout.addWidget(audioOptionsButton);
layout.addWidget(midiConnectionPanel);

function readPowerSupplyValue(supply, field) {
  try { return fs.readFileSync(path.join('/sys/class/power_supply', supply, field), 'utf8').trim(); }
  catch (_) { return ''; }
}
function updateBatteryStatus() {
  try {
    const supplies = fs.readdirSync('/sys/class/power_supply');
    const battery = supplies.find(name => readPowerSupplyValue(name, 'type') === 'Battery');
    if (!battery) {
      batteryStatusLabel.setVisible(false);
      batteryWarningLabel.setVisible(false);
      return;
    }
    const capacity = Number.parseInt(readPowerSupplyValue(battery, 'capacity'), 10);
    if (!Number.isFinite(capacity)) throw new Error('capacidade da bateria indisponível');
    const batteryState = readPowerSupplyValue(battery, 'status').toLowerCase();
    const externalPower = supplies.some(name => {
      const type = readPowerSupplyValue(name, 'type').toLowerCase();
      return ['mains', 'usb', 'usb_c', 'wireless'].includes(type) && readPowerSupplyValue(name, 'online') === '1';
    });
    const charging = batteryState === 'charging';
    const low = capacity < 20;
    batteryStatusLabel.setVisible(true);
    batteryStatusLabel.setText(`${charging || externalPower ? '▰+' : '▰'} ${capacity}%`);
    batteryStatusLabel.setToolTip(charging ? 'Bateria carregando' : externalPower ? 'Carregador conectado' : 'Bateria descarregando');
    batteryStatusLabel.setInlineStyle(low
      ? 'font-size: 15px; font-weight: 700; color: #b42318; padding: 8px 10px; background: #fff1f0; border: 1px solid #fecdca; border-radius: 8px;'
      : charging || externalPower
        ? 'font-size: 15px; font-weight: 700; color: #067647; padding: 8px 10px; background: #ecfdf3; border: 1px solid #abefc6; border-radius: 8px;'
        : 'font-size: 15px; font-weight: 700; color: #344054; padding: 8px 10px; background: #f2f4f7; border: 1px solid #e1e5eb; border-radius: 8px;');
    batteryWarningLabel.setVisible(low && !externalPower && !charging);
  } catch (_) {
    batteryStatusLabel.setVisible(true);
    batteryStatusLabel.setText('▰ --%');
    batteryStatusLabel.setToolTip('Estado da bateria indisponível');
    batteryWarningLabel.setVisible(false);
  }
}
updateBatteryStatus();
// Temporarily disabled while measuring audio latency impact.
const batteryStatusTimer = null;

const workspace = new QWidget();
const workspaceLayout = new QBoxLayout(Direction.LeftToRight);
workspace.setLayout(workspaceLayout);
workspaceLayout.setContentsMargins(0, 0, 0, 0);
workspaceLayout.setSpacing(12);
layout.addWidget(workspace, 1);
const sidePanel = new QWidget();
const sideLayout = new QBoxLayout(Direction.TopToBottom);
sidePanel.setLayout(sideLayout);
sideLayout.setContentsMargins(12, 12, 12, 12);
sideLayout.setSpacing(10);
sidePanel.setMinimumWidth(330);
sidePanel.setMaximumWidth(660);
sidePanel.setInlineStyle('background: #ffffff; border: 1px solid #e1e5eb; border-radius: 12px;');
workspaceLayout.addWidget(sidePanel);
const mixerPanel = new QWidget();
const mixerLayout = new QBoxLayout(Direction.TopToBottom);
mixerPanel.setLayout(mixerLayout);
mixerLayout.setContentsMargins(0, 0, 0, 0);
mixerLayout.setSpacing(10);
workspaceLayout.addWidget(mixerPanel, 1);
workspaceLayout.setStretch(0, 7);
workspaceLayout.setStretch(1, 13);

const worker = earlyAudio?.worker ?? createAudioWorker();
let audioReady = false;
let audioStartupStage = 'Inicializando o motor local de áudio...';
let audioStartupTimer = null;
let audioWorkerOnline = false;
let startupSceneLoadAttempted = false;
let pendingAudioOutput = null;
let audioWorkerFailure = null;
function writeAudioWorkerLog(details) {
  const filename = path.join(DATA_DIR, 'audio-worker.log');
  try {
    fs.appendFileSync(filename, `${new Date().toISOString()} ${details}\n`, 'utf8');
  } catch { /* Keep diagnostics from disrupting audio startup. */ }
  return filename;
}
function captureAudioDeviceSnapshot(reason) {
  const sections = [`ALSA PLATFORM SNAPSHOT: ${reason}`, `kernel=${(() => {
    try { return fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8').trim(); }
    catch (error) { return `unavailable (${error.message})`; }
  })()}`];
  for (const filename of ['/proc/asound/cards', '/proc/asound/pcm', '/proc/asound/devices']) {
    try { sections.push(`${filename}:\n${fs.readFileSync(filename, 'utf8').trim() || '(empty)'}`); }
    catch (error) { sections.push(`${filename}: unavailable (${error.message})`); }
  }
  try {
    const nodes = fs.readdirSync('/dev/snd').sort();
    sections.push(`/dev/snd: ${nodes.length ? nodes.join(', ') : '(empty)'}`);
  } catch (error) { sections.push(`/dev/snd: unavailable (${error.message})`); }
  try {
    const modules = fs.readFileSync('/proc/modules', 'utf8').split(/\r?\n/)
      .filter(line => /snd|sound|pwm|dma|bcm2835/i.test(line));
    sections.push(`/proc/modules (audio/PWM/DMA):\n${modules.join('\n') || '(no matching modules)'}`);
  } catch (error) { sections.push(`/proc/modules: unavailable (${error.message})`); }
  const kernelLog = spawnSync('dmesg', [], { encoding: 'utf8', timeout: 2500 });
  if (kernelLog.error || kernelLog.status !== 0) {
    sections.push(`dmesg: ${kernelLog.error?.message || `exit=${kernelLog.status}`} ${kernelLog.stderr || ''}`.trim());
  } else {
    const lines = kernelLog.stdout.split(/\r?\n/)
      .filter(line => /samnat|pwm|dma|snd|alsa|bcm2835.*audio/i.test(line));
    sections.push(`dmesg (audio/PWM/DMA, últimas 100 linhas):\n${lines.slice(-100).join('\n') || '(no matching kernel messages)'}`);
  }
  writeAudioWorkerLog(sections.join('\n'));
}
function requestAudioOutput(output) {
  if (audioWorkerOnline) worker.postMessage({ type: 'audio-device', output });
  else pendingAudioOutput = output;
}
function armAudioStartupWatchdog() {
  clearTimeout(audioStartupTimer);
  audioStartupTimer = setTimeout(() => {
    if (!audioReady) {
      if (!audioWorkerOnline) {
        const requestedOutput = pendingAudioOutput ? ` Saída solicitada: ${pendingAudioOutput.label}.` : '';
        audioStartupStage = `A thread local de áudio não iniciou; o FluidSynth ainda não foi chamado.${requestedOutput}`;
        status.setText(audioStartupStage);
      } else {
        status.setText(`Tempo esgotado aguardando FluidSynth. Última etapa: ${audioStartupStage}`);
      }
    }
  }, 20000);
}
worker.on('online', () => {
  audioWorkerOnline = true;
  audioWorkerFailure = null;
  writeAudioWorkerLog(`WORKER ONLINE: pid=${worker.threadId} period=${selectedAudioBufferProfile().periodSize}x${selectedAudioBufferProfile().periods} cpu-layout=${audioCpuLayoutId} picore=${process.env.SAMNAT_PICORE === '1'}`);
  const output = pendingAudioOutput;
  pendingAudioOutput = null;
  audioStartupStage = output
    ? `Motor local pronto; abrindo FluidSynth em ${output.label}...`
    : 'Motor local de áudio pronto; aguardando saída selecionada.';
  status.setText(audioStartupStage);
  if (output) worker.postMessage({ type: 'audio-device', output });
});
armAudioStartupWatchdog();
const audioDeviceList = createMidiNavigableSelect();
audioDeviceList.setMinimumHeight(COMPACT_UI ? 51 : 38);
audioDeviceList.setMinimumWidth(COMPACT_UI ? 70 : 300);
let audioDevices = [];
let refreshingAudioDevices = false;
// LinuxFB has no window manager; use an in-window panel on the compact
// appliance so a hidden modal window cannot block the rest of the interface.
const audioDialog = COMPACT_UI ? new QWidget(central) : new QDialog(window);
audioDialog.setWindowTitle('Buffer, CPU e áudio');
if (COMPACT_UI) {
  audioDialog.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8; border-radius: 8px;');
  audioDialog.hide();
}
audioDialog.setMinimumWidth(COMPACT_UI ? 440 : 560);
if (COMPACT_UI) {
  audioDialog.resize(470, 300);
  audioDialog.setMaximumSize(480, 310);
}
const audioDialogLayout = new QBoxLayout(Direction.TopToBottom);
audioDialogLayout.setContentsMargins(COMPACT_UI ? 3 : 18, COMPACT_UI ? 3 : 16, COMPACT_UI ? 3 : 18, COMPACT_UI ? 3 : 16);
audioDialogLayout.setSpacing(COMPACT_UI ? 5 : 12);
audioDialog.setLayout(audioDialogLayout);
const audioDialogContent = new QWidget();
const audioDialogContentLayout = new QBoxLayout(Direction.TopToBottom);
audioDialogContent.setLayout(audioDialogContentLayout);
audioDialogContentLayout.setContentsMargins(2, 2, 2, 2);
audioDialogContentLayout.setSpacing(COMPACT_UI ? 3 : 12);
if (COMPACT_UI) audioDialogLayout.addWidget(audioDialogContent, 1);
else {
  const audioDialogScroll = new QScrollArea();
  audioDialogScroll.setWidget(audioDialogContent);
  audioDialogScroll.setWidgetResizable(true);
  audioDialogScroll.setMinimumHeight(220);
  audioDialogScroll.setInlineStyle('border: 0; background: transparent;');
  audioDialogLayout.addWidget(audioDialogScroll, 1);
}
if (!COMPACT_UI && MIDI_SELECT_NAV_ENABLED) {
  audioDialogContentLayout.addWidget(label('Toque em uma lista e gire o DATA do Carbon (CC 10) para percorrer as opções.', 'font-size: 14px; font-weight: 600; color: #344054;'));
}
const audioDeviceLine = new QWidget();
const audioDeviceLineLayout = new QBoxLayout(Direction.LeftToRight);
audioDeviceLine.setLayout(audioDeviceLineLayout);
audioDeviceLineLayout.setContentsMargins(0, 0, 0, 0);
audioDeviceLineLayout.setSpacing(COMPACT_UI ? 4 : 8);
audioDeviceLineLayout.addWidget(label('Saída', 'font-size: 12px; font-weight: 700; color: #475467;'));
audioDeviceLineLayout.addWidget(audioDeviceList, 1);
const refreshAudioButton = button('Atualizar', refreshAudioDevices);
setButtonIcon(refreshAudioButton, 'refresh', 16);
if (COMPACT_UI) {
  refreshAudioButton.setText('');
  refreshAudioButton.setMinimumHeight(51);
}
audioDeviceLineLayout.addWidget(refreshAudioButton);
audioDialogContentLayout.addWidget(audioDeviceLine);
if (COMPACT_UI) audioDeviceList.setInlineStyle('font-size: 15px;');
if (COMPACT_UI) audioDeviceList.setMaximumWidth(300);
const audioBufferLine = new QWidget();
const audioBufferLineLayout = new QBoxLayout(Direction.LeftToRight);
audioBufferLine.setLayout(audioBufferLineLayout);
audioBufferLineLayout.setContentsMargins(0, 0, 0, 0);
audioBufferLineLayout.setSpacing(COMPACT_UI ? 4 : 8);
audioBufferLineLayout.addWidget(label('Buffer', 'font-size: 12px; font-weight: 700; color: #475467;'));
const audioBufferList = createMidiNavigableSelect();
audioBufferList.setMinimumHeight(COMPACT_UI ? 51 : 38);
AUDIO_BUFFER_PROFILES.forEach(profile => audioBufferList.addItem(undefined, profile.label));
audioBufferList.setCurrentIndex(Math.max(0, AUDIO_BUFFER_PROFILES.findIndex(profile => profile.id === audioBufferProfileId)));
audioBufferLineLayout.addWidget(audioBufferList, 1);
audioDialogContentLayout.addWidget(audioBufferLine);
if (COMPACT_UI) {
  audioBufferList.setInlineStyle('font-size: 15px;');
  audioBufferList.setMaximumWidth(300);
}
const audioCpuLayoutLine = new QWidget();
const audioCpuLayoutLineLayout = new QBoxLayout(Direction.LeftToRight);
audioCpuLayoutLine.setLayout(audioCpuLayoutLineLayout);
audioCpuLayoutLineLayout.setContentsMargins(0, 0, 0, 0);
audioCpuLayoutLineLayout.setSpacing(COMPACT_UI ? 4 : 8);
audioCpuLayoutLineLayout.addWidget(label('CPU', 'font-size: 12px; font-weight: 700; color: #475467;'));
const audioCpuLayoutList = createMidiNavigableSelect();
audioCpuLayoutList.setToolTip('Perfil de afinidade. O perfil 2+2 permite que a única thread de áudio rode em CPU 2 ou 3.');
audioCpuLayoutList.setMinimumHeight(COMPACT_UI ? 51 : 38);
AUDIO_CPU_LAYOUTS.forEach(layout => audioCpuLayoutList.addItem(undefined, layout.label));
audioCpuLayoutList.setCurrentIndex(Math.max(0, AUDIO_CPU_LAYOUTS.findIndex(layout => layout.id === audioCpuLayoutId)));
audioCpuLayoutLineLayout.addWidget(audioCpuLayoutList, 1);
audioCpuLayoutLine.setVisible(process.env.SAMNAT_PICORE === '1');
audioDialogContentLayout.addWidget(audioCpuLayoutLine);
if (COMPACT_UI) {
  audioCpuLayoutList.setInlineStyle('font-size: 15px;');
  audioCpuLayoutList.setMaximumWidth(300);
}
let audioBufferApplyTimer = null;
let audioCpuLayoutApplyTimer = null;
audioBufferList.addEventListener('currentIndexChanged', index => {
  const profile = AUDIO_BUFFER_PROFILES[index];
  if (!profile || profile.id === audioBufferProfileId) return;
  audioBufferProfileId = profile.id;
  clearTimeout(audioBufferApplyTimer);
  setAudioTestStatus(`Buffer ${profile.label} selecionado; aguardando você parar de girar o DATA...`);
  audioBufferApplyTimer = setTimeout(() => {
    audioBufferApplyTimer = null;
    worker.postMessage({ type: 'audio-buffer-profile', profile });
    setAudioTestStatus(`Aplicando buffer ${profile.label}; notas recebidas durante a troca serão descartadas.`);
  }, 850);
});
audioCpuLayoutList.addEventListener('currentIndexChanged', index => {
  const layout = AUDIO_CPU_LAYOUTS[index];
  if (!layout || layout.id === audioCpuLayoutId) return;
  audioCpuLayoutId = layout.id;
  clearTimeout(audioCpuLayoutApplyTimer);
  setAudioTestStatus(`Perfil ${layout.label} selecionado; aguardando você parar de girar o DATA...`);
  audioCpuLayoutApplyTimer = setTimeout(() => {
    audioCpuLayoutApplyTimer = null;
    worker.postMessage({ type: 'audio-cpu-layout', layoutId: layout.id });
    setAudioTestStatus(`Aplicando ${layout.label}; o FluidSynth será reiniciado e os timbres recarregados.`);
  }, 850);
});
const testAudioButton = button('Teste direto de som · 440 Hz', () => {
  const output = audioDevices[audioDeviceList.currentIndex()];
  if (!output) return;
  setAudioTestStatus(`Preparando teste de 440 Hz em ${output.label}...`);
  testAudioOutput(output);
});
setButtonIcon(testAudioButton, 'audio');
if (COMPACT_UI) {
  testAudioButton.setText('Testar áudio · 440 Hz');
  testAudioButton.setFixedHeight(48);
}
audioDialogContentLayout.addWidget(testAudioButton);
const audioShortcuts = label('Atalhos: volume F11/F12 · brilho F5 (−)/F6 (+) · teclas Fn', 'font-size: 12px; color: #65676b;');
audioShortcuts.setVisible(!COMPACT_UI);
audioDialogContentLayout.addWidget(audioShortcuts);
const audioDialogStatus = label('Pronto para testar a saída selecionada.', 'font-size: 12px; color: #165dba; padding: 8px 10px; background: #e7f3ff; border: 1px solid #cfe4ff; border-radius: 8px;');
audioDialogStatus.setWordWrap(true);
audioDialogStatus.setMinimumHeight(COMPACT_UI ? 30 : 48);
if (COMPACT_UI) audioDialogStatus.setInlineStyle('font-size: 12px; padding: 3px 6px; background: #e7f3ff; border: 1px solid #cfe4ff; border-radius: 6px;');
audioDialogContentLayout.addWidget(audioDialogStatus);
const audioDialogActions = new QWidget();
const audioDialogActionsLayout = new QBoxLayout(Direction.LeftToRight);
audioDialogActions.setLayout(audioDialogActionsLayout);
audioDialogActionsLayout.setContentsMargins(0, 0, 0, 0);
audioDialogActionsLayout.setSpacing(8);
const closeAudioDialogButton = button('Fechar', () => {
  if (COMPACT_UI) {
    closeCompactPanel(audioDialog);
  } else audioDialog.reject();
});
if (COMPACT_UI) closeAudioDialogButton.setMinimumHeight(44);
setButtonIcon(closeAudioDialogButton, 'close', 16);
audioDialogActionsLayout.addStretch(1);
audioDialogActionsLayout.addWidget(closeAudioDialogButton);
audioDialogLayout.addWidget(audioDialogActions);
function openAudioTestDialog() {
  if (!COMPACT_UI) {
    showDialog(audioDialog);
    return;
  }
  showCompactPanel(audioDialog);
}
if (!COMPACT_UI) keepDialogUntilFinished(audioDialog);
const settingsMenu = COMPACT_UI ? new QWidget(central) : new QDialog(window);
let midiSettingsDialog = null;
settingsMenu.setWindowTitle('Configurações');
settingsMenu.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8;');
if (COMPACT_UI) {
  settingsMenu.hide();
  settingsMenu.setMinimumWidth(440);
  settingsMenu.setMaximumSize(480, 310);
} else {
  settingsMenu.setMinimumWidth(400);
}
const settingsMenuLayout = new QBoxLayout(Direction.TopToBottom);
settingsMenuLayout.setContentsMargins(COMPACT_UI ? 3 : 18, COMPACT_UI ? 3 : 18, COMPACT_UI ? 8 : 18, COMPACT_UI ? 8 : 18);
settingsMenuLayout.setSpacing(COMPACT_UI ? 5 : 10);
settingsMenu.setLayout(settingsMenuLayout);
const settingsActions = new QWidget();
const settingsActionsLayout = new QBoxLayout(Direction.LeftToRight);
settingsActions.setLayout(settingsActionsLayout);
settingsActionsLayout.setContentsMargins(0, 0, 0, 0);
const settingsTitle = label('Configurações', 'font-size: 16px; font-weight: 700; color: #344054;');
if (COMPACT_UI) {
  settingsActionsLayout.setSpacing(5);
  settingsTitle.setFixedHeight(44);
  settingsMenuLayout.addWidget(settingsTitle);
} else settingsActionsLayout.addWidget(settingsTitle, 1);
const sdInstaller = '/usr/local/bin/samnat-install-sd';
if (COMPACT_UI && process.env.SAMNAT_PICORE === '1' && fs.existsSync(sdInstaller)) {
  const updateButton = button('Verificar atualizações', () =>
    openSdInstaller('connected-update'));
  updateButton.setFixedSize(180, 50);
  updateButton.setInlineStyle('padding: 0; font-size: 13px; font-weight: 700; background: #165dba; color: #ffffff; border-radius: 7px;');
  settingsActionsLayout.addWidget(updateButton);
}
if (COMPACT_UI && process.env.SAMNAT_SD_INSTALLER === '1' && fs.existsSync(sdInstaller)) {
  const installButton = button('Instalar no microSD\n(apaga o cartão)', () => openSdInstaller('install'));
  installButton.setFixedSize(170, 50);
  installButton.setInlineStyle('padding: 0; font-size: 13px; font-weight: 600; color: #b42318; background: #fff5f4; border: 1px solid #fda29b; border-radius: 7px;');
  settingsActionsLayout.addWidget(installButton);
}
if (COMPACT_UI) settingsActionsLayout.addStretch(1);
const settingsMenuClose = button('Fechar', () => closeSettingsMenu());
settingsMenuClose.setFixedSize(COMPACT_UI ? 96 : 104, COMPACT_UI ? 50 : 38);
settingsActionsLayout.addWidget(settingsMenuClose);
if (!COMPACT_UI) settingsMenuLayout.addWidget(settingsActions);
const settingsMenuGridRows = [];
let settingsMenuItemCount = 0;
function settingsMenuItem(title, iconName, tooltip, handler) {
  const item = button(COMPACT_UI && title.length > 12 ? title.replace(' ', '\n') : title, handler);
  setButtonIcon(item, iconName, 20);
  item.setFixedHeight(COMPACT_UI ? 82 : 58);
  item.setInlineStyle(`padding: ${COMPACT_UI ? '8px 4px' : '6px 12px'}; border: 1px solid #cfe4ff; border-radius: 10px; background: #ffffff; color: #165dba; font-size: ${COMPACT_UI ? 12 : 14}px; font-weight: 700; text-align: center;`);
  item.setToolTip(tooltip);
  const rowIndex = Math.floor(settingsMenuItemCount / 3);
  settingsMenuItemCount++;
  if (!settingsMenuGridRows[rowIndex]) {
    const row = new QWidget();
    const rowLayout = new QBoxLayout(Direction.LeftToRight);
    row.setLayout(rowLayout);
    rowLayout.setContentsMargins(0, 0, 0, 0);
    rowLayout.setSpacing(COMPACT_UI ? 6 : 8);
    settingsMenuLayout.addWidget(row);
    settingsMenuGridRows[rowIndex] = rowLayout;
  }
  settingsMenuGridRows[rowIndex].addWidget(item, 1);
  return item;
}
function closeSettingsMenu() {
  if (COMPACT_UI) closeCompactPanel(settingsMenu);
  else settingsMenu.reject();
}
function openSettingsMenu() {
  if (COMPACT_UI) showCompactPanel(settingsMenu);
  else showDialog(settingsMenu);
}

// Build the panel on first use. Reading the card never starts an installation.
function openSdInstaller(mode) {
  if (installingSd) return;
  const connected = mode === 'connected-update';
  const updating = mode === 'update' || connected;
  if (!updating && mode !== 'install') return;
  const panel = new QWidget(central);
  panel.samnatDisposable = true;
  panel.setInlineStyle('background: #ffffff; color: #1c1e21;');
  const box = new QBoxLayout(Direction.TopToBottom);
  panel.setLayout(box);
  box.setContentsMargins(12, 10, 12, 10);
  box.setSpacing(8);
  const title = label(updating ? 'Atualizar aplicativo no microSD' : 'Instalar o SamNat no microSD', 'font-size: 18px; font-weight: 700;');
  const detail = label('', 'font-size: 15px; color: #344054;');
  detail.setWordWrap(true);
  const message = label('', 'font-size: 15px; font-weight: 700; color: #a0291a;');
  message.setWordWrap(true);
  const bar = new QProgressBar();
  bar.setRange(0, 100);
  bar.setValue(0);
  bar.hide();
  box.addWidget(title);
  box.addWidget(detail, 1);
  box.addWidget(message, 1);
  box.addWidget(bar);
  const actions = new QWidget();
  const buttons = new QBoxLayout(Direction.LeftToRight);
  buttons.setContentsMargins(0, 0, 0, 0);
  actions.setLayout(buttons);
  const back = button('Cancelar', () => { if (!installingSd) closeCompactPanel(panel); });
  const proceed = button('Continuar');
  const confirm = button(updating ? 'Atualizar' : 'Apagar e instalar');
  confirm.setInlineStyle(`font-size: 15px; font-weight: 700; background: ${updating ? '#165dba' : '#b42318'}; color: white; border-radius: 7px;`);
  confirm.hide();
  // Keep the destructive action away from the previous touch position.
  for (const item of [confirm, back, proceed]) {
    item.setFixedHeight(53);
    buttons.addWidget(item, 1);
  }
  box.addWidget(actions);
  let token;
  function probe() {
    const probeArgs = connected
      ? ['--check-connected-update']
      : [updating ? '--probe-update' : '--probe'];
    const result = spawnSync(sdInstaller, probeArgs, { encoding: 'utf8', timeout: 8000 });
    const match = result.stdout?.trim().match(connected
      ? /^([\da-f]{32}-\d+) (\d+) ([\da-f]{32}) ([\da-f]{32})$/i
      : /^([\da-f]{32}-\d+) (\d+)$/i);
    token = result.status === 0 && match ? match[1] : null;
    if (!token) {
      detail.setText(connected
        ? 'Conecte o pendrive instalador e tente novamente.'
        : 'O pendrive é a origem. Insira o cartão no slot do Raspberry e tente novamente.');
      message.setText(result.stderr?.trim().replace(/^ERRO /, '') || 'Não foi possível detectar o cartão.');
      proceed.setText(connected ? 'Buscar novamente' : 'Detectar cartão');
      return;
    }
    const size = (Number(match[2]) / 1024).toFixed(1).replace('.', ',');
    detail.setText(`Destino  •  microSD de ${size} GiB  •  ID ${token.slice(24, 32)}\nOrigem  •  pendrive do SamNat`);
    if (updating) {
      message.setInlineStyle('font-size: 15px; font-weight: 700; color: #165dba;');
      if (connected && match[3].toLowerCase() === match[4].toLowerCase()) {
        message.setText('O Synth do microSD já está atualizado.');
        confirm.hide();
        proceed.setText('Verificar novamente');
        proceed.show();
        return;
      }
      if (connected) {
        detail.setText(`Destino  •  microSD de ${size} GiB  •  ID ${token.slice(24, 32)}\nAtualização no pendrive  •  ${match[4].slice(0, 8)}`);
      }
      message.setText('A atualização mantém seus timbres, cenas, configurações e calibração.');
      proceed.hide();
      confirm.show();
      return;
    }
    message.setText('Todos os arquivos do cartão serão apagados.');
    proceed.setText('Continuar');
  }
  proceed.addEventListener('clicked', () => {
    if (!token) return probe();
    message.setText('Confirme a exclusão de todos os dados do microSD para instalar o sistema e os timbres.');
    proceed.hide();
    confirm.show();
  });
  confirm.addEventListener('clicked', () => {
    if (!token || installingSd) return;
    installingSd = true;
    actions.hide();
    bar.show();
    title.setText(updating ? 'Atualizando o aplicativo' : 'Instalando no microSD');
    detail.setText('Conferindo o cartão…');
    message.setText('Mantenha o Raspberry ligado e as duas mídias conectadas.');
    const actionArgs = connected
      ? ['--apply-connected-update', token]
      : [updating ? '--update' : '--install', token];
    const installer = spawn(sdInstaller, actionArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let pending = '', errors = '';
    installer.stdout.setEncoding('utf8');
    installer.stdout.on('data', chunk => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const progress = line.match(/^(\d+) (.+)$/);
        if (!progress) continue;
        bar.setValue(Number(progress[1]));
        detail.setText(progress[2]);
      }
    });
    installer.stderr.setEncoding('utf8');
    installer.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4000); });
    installer.on('error', error => { errors = error.message; });
    installer.on('close', code => {
      installingSd = false;
      confirm.hide();
      back.setText('Fechar');
      actions.show();
      bar.hide();
      if (code === 0) {
        title.setText(updating ? 'Aplicativo atualizado' : 'microSD pronto');
        detail.setText(connected
          ? 'Reinicie pelo menu de energia para iniciar a versão atualizada.'
          : 'Desligue pelo menu de energia. Retire o pendrive e ligue com o microSD inserido.');
        message.setText('');
      } else {
        console.error('Instalador do microSD', code, errors);
        title.setText(updating ? 'Atualização interrompida' : 'Instalação interrompida');
        detail.setText(errors.trim().split('\n').pop().replace(/^ERRO /, '').slice(0, 140) || 'Não foi possível concluir a operação.');
        message.setText(connected
          ? 'Deixe o microSD e o pendrive conectados e tente novamente.'
          : 'Inicie pelo pendrive para tentar de novo.');
      }
    });
  });
  probe();
  showCompactPanel(panel);
}
function openMidiSettingsDialog() {
  if (COMPACT_UI) {
    if (midiSettingsDialog) showCompactPanel(midiSettingsDialog);
    return;
  }
  if (!midiSettingsDialog) {
    midiSettingsDialog = new QDialog(window);
    midiSettingsDialog.setWindowTitle('Controladores MIDI');
    midiSettingsDialog.setMinimumWidth(420);
    const midiSettingsLayout = new QBoxLayout(Direction.TopToBottom);
    midiSettingsLayout.setContentsMargins(COMPACT_UI ? 4 : 18, COMPACT_UI ? 4 : 16, COMPACT_UI ? 4 : 18, COMPACT_UI ? 4 : 16);
    midiSettingsLayout.setSpacing(10);
    midiSettingsDialog.setLayout(midiSettingsLayout);
    midiConnectionLayout.removeWidget(midiList);
    midiConnectionLayout.removeWidget(midiRouting);
    midiConnectionLayout.removeWidget(refreshMidiButton);
    midiConnectionLayout.removeWidget(defaultMidiButton);
    midiSettingsLayout.addWidget(label('Controlador MIDI', 'font-size: 13px; font-weight: 700; color: #344054;'));
    midiSettingsLayout.addWidget(midiList);
    midiSettingsLayout.addWidget(midiRouting);
    const actions = new QWidget();
    const actionsLayout = new QBoxLayout(Direction.LeftToRight);
    actions.setLayout(actionsLayout);
    actionsLayout.setContentsMargins(0, 0, 0, 0);
    actionsLayout.addWidget(refreshMidiButton);
    actionsLayout.addWidget(defaultMidiButton);
    midiSettingsLayout.addWidget(actions);
    const close = button('Fechar', () => midiSettingsDialog.reject());
    midiSettingsLayout.addWidget(close);
    keepDialogUntilFinished(midiSettingsDialog);
  }
  showDialog(midiSettingsDialog);
}
settingsMenuItem('Calibração', 'calibration', 'Calibrar o touchscreen', () => {
  closeSettingsMenu();
  setTimeout(startTouchCalibration, 180);
});
settingsMenuItem('Audio Buffer', 'audio', 'Selecionar saída, buffer e distribuição de CPU do FluidSynth', () => {
  closeSettingsMenu();
  setTimeout(openAudioTestDialog, 100);
});
settingsMenuItem('Diagnóstico ALSA', 'audio', 'Ver taxa, formato, período, buffer e atraso dos PCM de reprodução', () => {
  closeSettingsMenu();
  setTimeout(openAlsaDiagnosticsDialog, 100);
});
settingsMenuItem('Monitores', 'monitor', 'Carga total por núcleo (Synth CPU 0–2 e áudio CPU 3), RAM, polifonia, latência e tensão', () => {
  closeSettingsMenu();
  setTimeout(openMonitorWindow, 100);
});
settingsMenuItem('Controladores MIDI', 'midi', 'Escolher e atualizar os controladores MIDI conectados', () => {
  closeSettingsMenu();
  setTimeout(openMidiSettingsDialog, 100);
});
if (COMPACT_UI && process.env.SAMNAT_PICORE === '1') {
  settingsMenuItem('Tela · 270°', 'monitor', 'Reiniciar para testar 270°; confirme em 60 segundos ou volta à configuração anterior', () => {
    closeSettingsMenu();
    setTimeout(requestDisplayRotation270, 100);
  });
}
if (COMPACT_UI) settingsMenuLayout.addWidget(settingsActions);
else keepDialogUntilFinished(settingsMenu);

let midiSequence = null;
let midiSequenceFile = '';
let midiSequenceEventIndex = 0;
let midiSequencePosition = 0;
let midiSequenceStartedAt = 0;
let midiSequenceSpeed = 1;
let midiSequencePlaying = false;
let midiSequencePreparing = false;
let midiSequencePreparedFile = '';
let midiSequenceSoundFontFile = '';
let midiSequenceTimer = null;
let midiSequenceUiTimer = null;
let midiSequencePlayRequested = false;
let midiSequenceButton;
let midiSequenceStatus;
let midiSequencePositionLabel;
let midiPlayerPanel;

function midiSequenceCurrentPosition() {
  if (!midiSequence || !midiSequencePlaying) return midiSequencePosition;
  return Math.min(midiSequence.durationMillis, midiSequencePosition + (Date.now() - midiSequenceStartedAt) * midiSequenceSpeed);
}
function formatMidiTime(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
function updateMidiSequencePosition() {
  if (!midiSequence || !midiSequencePositionLabel) return;
  midiSequencePosition = midiSequenceCurrentPosition();
  midiSequencePositionLabel.setText(`${formatMidiTime(midiSequencePosition)} / ${formatMidiTime(midiSequence.durationMillis)}`);
}
function stopMidiSequenceTimer() {
  clearTimeout(midiSequenceTimer);
  clearInterval(midiSequenceUiTimer);
  midiSequenceTimer = null;
  midiSequenceUiTimer = null;
}
function scheduleMidiSequenceEvents() {
  if (!midiSequencePlaying || !midiSequence) return;
  const position = midiSequenceCurrentPosition();
  const due = [];
  while (midiSequenceEventIndex < midiSequence.events.length && midiSequence.events[midiSequenceEventIndex].timeMillis <= position + 1) {
    due.push(midiSequence.events[midiSequenceEventIndex++]);
  }
  if (due.length) worker.postMessage({ type: 'midi-file-events', events: due });
  updateMidiSequencePosition();
  if (midiSequenceEventIndex >= midiSequence.events.length) {
    if (position >= midiSequence.durationMillis) {
      midiSequencePlaying = false;
      midiSequencePosition = midiSequence.durationMillis;
      stopMidiSequenceTimer();
      worker.postMessage({ type: 'midi-file-stop' });
      midiSequenceButton.setText('▶');
      midiSequenceStatus.setText('Reprodução finalizada.');
      updateMidiSequencePosition();
      return;
    }
    midiSequenceTimer = setTimeout(scheduleMidiSequenceEvents, Math.max(1, (midiSequence.durationMillis - position) / midiSequenceSpeed));
    return;
  }
  const nextTime = midiSequence.events[midiSequenceEventIndex].timeMillis;
  midiSequenceTimer = setTimeout(scheduleMidiSequenceEvents, Math.max(0, (nextTime - position) / midiSequenceSpeed));
}
function startMidiSequenceClock() {
  if (!midiSequence) return;
  midiSequencePosition = Math.min(midiSequencePosition, midiSequence.durationMillis);
  midiSequenceEventIndex = midiSequence.events.findIndex(event => event.timeMillis >= midiSequencePosition);
  if (midiSequenceEventIndex < 0) midiSequenceEventIndex = midiSequence.events.length;
  midiSequenceStartedAt = Date.now();
  midiSequencePlaying = true;
  midiSequenceButton.setText('Ⅱ');
  midiSequenceStatus.setText(`Reproduzindo · ${midiSequenceSpeed.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}×`);
  midiSequenceUiTimer = setInterval(updateMidiSequencePosition, 250);
  scheduleMidiSequenceEvents();
}
function toggleMidiSequencePlayback() {
  if (!midiSequence) { chooseMidiSequenceFile(); return; }
  if (midiSequencePlaying) {
    midiSequencePosition = midiSequenceCurrentPosition();
    midiSequencePlaying = false;
    stopMidiSequenceTimer();
    worker.postMessage({ type: 'midi-file-stop' });
    midiSequenceButton.setText('▶');
    midiSequenceStatus.setText('Pausado.');
    updateMidiSequencePosition();
    return;
  }
  if (midiSequencePosition >= midiSequence.durationMillis) midiSequencePosition = 0;
  const sourceSlot = slots.find(slot => slot.loaded && slot.file);
  if (!sourceSlot) {
    midiSequenceStatus.setText('Carregue um SoundFont em uma parte antes de reproduzir MIDI.');
    return;
  }
  if (midiSequencePreparedFile === midiSequenceFile && midiSequenceSoundFontFile === sourceSlot.file) {
    startMidiSequenceClock();
    return;
  }
  midiSequencePreparing = true;
  midiSequencePlayRequested = true;
  midiSequenceStatus.setText(`Preparando canais MIDI com ${path.basename(sourceSlot.file)}…`);
  worker.postMessage({ type: 'midi-file-prepare', file: sourceSlot.file });
}
function seekMidiSequenceMeasure(direction) {
  if (!midiSequence) { chooseMidiSequenceFile(); return; }
  const wasPlaying = midiSequencePlaying;
  const tick = midiSequence.millisToTick(midiSequenceCurrentPosition());
  let signature = midiSequence.signatures[0];
  for (const item of midiSequence.signatures) { if (item.tick > tick) break; signature = item; }
  const measureTicks = midiSequence.division * signature.numerator * 4 / signature.denominator;
  const targetTick = Math.max(0, Math.min(midiSequence.millisToTick(midiSequence.durationMillis), tick + direction * measureTicks));
  midiSequencePosition = midiSequence.tickToMillis(targetTick);
  midiSequenceEventIndex = midiSequence.events.findIndex(event => event.tick >= targetTick);
  if (midiSequenceEventIndex < 0) midiSequenceEventIndex = midiSequence.events.length;
  worker.postMessage({ type: 'midi-file-stop' });
  if (wasPlaying) {
    midiSequencePlaying = false;
    stopMidiSequenceTimer();
    startMidiSequenceClock();
  } else updateMidiSequencePosition();
}
function chooseMidiSequenceFile() {
  const dialog = new QFileDialog(window, 'Abrir arquivo MIDI', os.homedir(), 'Arquivos MIDI (*.mid *.midi)');
  dialog.setOption(Option.DontUseNativeDialog, true);
  dialog.setFileMode(FileMode.ExistingFile);
  dialog.setNameFilter('Arquivos MIDI (*.mid *.midi)');
  dialog.setLabelText(DialogLabel.Accept, 'Abrir');
  dialog.setLabelText(DialogLabel.Reject, 'Fechar');
  if (COMPACT_UI) dialog.setGeometry(0, 0, central.width(), central.height());
  dialog.addEventListener('accepted', () => {
    const file = dialog.selectedFiles()[0];
    if (!file) return;
    try {
      if (midiSequencePlaying) {
        midiSequencePosition = midiSequenceCurrentPosition();
        midiSequencePlaying = false;
        stopMidiSequenceTimer();
        worker.postMessage({ type: 'midi-file-stop' });
      }
      const sequence = readStandardMidiFile(file);
      if (!sequence.events.length) throw new Error('O arquivo MIDI não contém eventos de reprodução.');
      midiSequence = sequence;
      midiSequenceFile = file;
      midiSequencePreparedFile = '';
      midiSequencePosition = 0;
      midiSequenceEventIndex = 0;
      midiSequenceStatus.setText(`Pronto · ${sequence.events.length} eventos · ${sequence.division} ticks/semínima`);
      midiSequenceButton.setText('▶');
      updateMidiSequencePosition();
    } catch (error) {
      midiSequenceStatus.setText(`Não foi possível abrir o MIDI: ${error.message}`);
    }
  });
  keepDialogUntilFinished(dialog);
  showDialog(dialog);
}
function openMidiPlayer() {
  if (!midiPlayerPanel) return;
  keyboard.show();
  if (COMPACT_UI) {
    showCompactPanel(midiPlayerPanel);
    refreshPianoKeyHighlights();
    return;
  }
  const width = Math.max(220, Math.floor(central.width() / 2));
  const height = Math.max(1, central.height());
  midiPlayerPanel.setGeometry(Math.max(0, central.width() - width), 0, width, height);
  midiPlayerPanel.show();
  midiPlayerPanel.raise();
  midiPlayerPanel.update();
}
function closeMidiPlayer() {
  if (!midiPlayerPanel) return;
  if (midiSequencePlaying) {
    midiSequencePosition = midiSequenceCurrentPosition();
    midiSequencePlaying = false;
    stopMidiSequenceTimer();
    worker.postMessage({ type: 'midi-file-stop' });
    midiSequenceButton.setText('▶');
  }
  keyboard.hide();
  if (COMPACT_UI) closeCompactPanel(midiPlayerPanel);
  else midiPlayerPanel.hide();
}
midiPlayerPanel = new QWidget(central);
midiPlayerPanel.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8;');
midiPlayerPanel.hide();
const midiPlayerPanelLayout = new QBoxLayout(Direction.TopToBottom);
midiPlayerPanel.setLayout(midiPlayerPanelLayout);
midiPlayerPanelLayout.setContentsMargins(0, 0, 0, 0);
const midiPlayerScroll = new QScrollArea();
midiPlayerScroll.setWidgetResizable(true);
midiPlayerScroll.setInlineStyle('border: 0; background: #ffffff;');
const midiPlayerContent = new QWidget();
const midiPlayerLayout = new QBoxLayout(Direction.TopToBottom);
midiPlayerContent.setLayout(midiPlayerLayout);
midiPlayerLayout.setContentsMargins(8, 8, 8, 8);
midiPlayerLayout.setSpacing(8);
midiPlayerScroll.setWidget(midiPlayerContent);
midiPlayerPanelLayout.addWidget(midiPlayerScroll);
const midiPlayerTitleRow = new QWidget();
const midiPlayerTitleLayout = new QBoxLayout(Direction.LeftToRight);
midiPlayerTitleRow.setLayout(midiPlayerTitleLayout);
midiPlayerTitleRow.setMinimumHeight(48);
midiPlayerTitleLayout.setContentsMargins(0, 0, 0, 0);
midiPlayerTitleLayout.addWidget(label('Teclado virtual · MIDI', 'font-size: 15px; font-weight: 700; color: #165dba;'), 1);
const midiPlayerCloseButton = button('Fechar', closeMidiPlayer);
setButtonIcon(midiPlayerCloseButton, 'close', 16);
midiPlayerCloseButton.setToolTip('Fechar teclado virtual e player MIDI');
midiPlayerCloseButton.setFixedSize(88, 44);
midiPlayerCloseButton.setInlineStyle('padding: 4px 8px; border: 2px solid #2e90fa; border-radius: 9px; background: #eaf2ff; color: #0866ff; font-size: 13px; font-weight: 700;');
midiPlayerTitleLayout.addWidget(midiPlayerCloseButton);
midiPlayerLayout.addWidget(midiPlayerTitleRow);
const midiPlayerOpenFileButton = button('Abrir arquivo MIDI', chooseMidiSequenceFile);
setButtonIcon(midiPlayerOpenFileButton, 'folder', 18);
midiPlayerOpenFileButton.setFixedHeight(52);
midiPlayerLayout.addWidget(midiPlayerOpenFileButton);
midiSequencePositionLabel = label('0:00 / 0:00', 'font-size: 13px; font-weight: 700; color: #165dba;');
midiPlayerLayout.addWidget(midiSequencePositionLabel);
const midiPlayerSeekRow = new QWidget();
const midiPlayerSeekLayout = new QBoxLayout(Direction.LeftToRight);
midiPlayerSeekRow.setLayout(midiPlayerSeekLayout);
midiPlayerSeekLayout.setContentsMargins(0, 0, 0, 0);
midiPlayerSeekLayout.setSpacing(8);
const midiPreviousMeasureButton = button('|◀', () => seekMidiSequenceMeasure(-1));
midiPreviousMeasureButton.setFixedSize(48, 52);
midiPlayerSeekLayout.addWidget(midiPreviousMeasureButton, 1);
midiSequenceButton = button('▶', toggleMidiSequencePlayback);
midiSequenceButton.setFixedSize(58, 58);
midiSequenceButton.setInlineStyle('padding: 4px; border: 2px solid #2e90fa; border-radius: 12px; background: #eaf2ff; color: #0866ff; font-size: 20px; font-weight: 700;');
midiPlayerSeekLayout.addWidget(midiSequenceButton, 1);
const midiNextMeasureButton = button('▶|', () => seekMidiSequenceMeasure(1));
midiNextMeasureButton.setFixedSize(48, 52);
midiPlayerSeekLayout.addWidget(midiNextMeasureButton, 1);
midiPlayerLayout.addWidget(midiPlayerSeekRow);
const midiPlayerSpeedRow = new QWidget();
const midiPlayerSpeedLayout = new QBoxLayout(Direction.LeftToRight);
midiPlayerSpeedRow.setLayout(midiPlayerSpeedLayout);
midiPlayerSpeedLayout.setContentsMargins(0, 0, 0, 0);
midiPlayerSpeedLayout.addWidget(label('Velocidade', 'font-size: 12px; font-weight: 700; color: #475467;'));
const midiPlayerSpeed = createMidiNavigableSelect();
[0.5, 0.75, 1, 1.25, 1.5, 2].forEach(speed => midiPlayerSpeed.addItem(undefined, `${speed}×`));
midiPlayerSpeed.setCurrentIndex(2);
midiPlayerSpeed.setMinimumHeight(42);
midiPlayerSpeed.addEventListener('currentIndexChanged', index => {
  const speed = [0.5, 0.75, 1, 1.25, 1.5, 2][index];
  if (!speed || speed === midiSequenceSpeed) return;
  const position = midiSequenceCurrentPosition();
  midiSequenceSpeed = speed;
  if (midiSequencePlaying) {
    midiSequencePlaying = false;
    stopMidiSequenceTimer();
    midiSequencePosition = position;
    startMidiSequenceClock();
  }
});
midiPlayerSpeedLayout.addWidget(midiPlayerSpeed, 1);
midiPlayerLayout.addWidget(midiPlayerSpeedRow);
midiSequenceStatus = label('Selecione um arquivo MIDI para começar.', 'font-size: 12px; color: #165dba; padding: 7px; background: #e7f3ff; border: 1px solid #cfe4ff; border-radius: 7px;');
midiSequenceStatus.setWordWrap(true);
midiPlayerLayout.addWidget(midiSequenceStatus);
midiPlayerLayout.addStretch(1);

let masterGainDialog = null;
let masterGainDisplay = null;
let masterGainStatus = null;
let masterGainWaitingForAudio = false;
let masterGainMidiInfo = null;
let masterGainLearnButton = null;
let learningMasterGain = false;
let lastGainMidiEvent = '';
function refreshMasterGainDisplay() {
  const db = masterGainDb();
  masterGainDisplay?.setText(`${db > 0 ? '+' : ''}${db.toFixed(1)} dB  ·  ${masterGainPercent}%`);
}
function applyMasterGain(next, fromMidi = false) {
  if (next === masterGainPercent && !fromMidi) return;
  masterGainPercent = next;
  refreshMasterGainDisplay();
  masterGainStatus?.setText('Aplicando ganho…');
  worker.postMessage({ type: 'master-gain', gainDb: masterGainDb() });
  clearTimeout(masterGainSaveTimer);
  if (fromMidi) masterGainSaveTimer = setTimeout(saveSettings, 300);
  else saveSettings();
}
function changeMasterGain(step) {
  applyMasterGain(Math.max(0, Math.min(100, masterGainPercent + step)));
}
function setGainLearning(enabled) {
  learningMasterGain = enabled;
  masterGainLearnButton.setText(enabled ? 'Cancelar' : 'Aprender CC');
  const mapping = masterGainBinding ? `CC7 ou CC${masterGainBinding.cc}` : 'CC7';
  masterGainMidiInfo.setText(enabled ? 'Mova o controle de volume do teclado'
    : lastGainMidiEvent || `MIDI · Aguardando ${mapping}`);
}
function handleMasterGainCC(inputId, channel, cc, value) {
  const visible = masterGainDialog?.isVisible();
  const name = midiInputs.get(inputId)?.name || inputId;
  // ALSA can allocate another client number after reconnecting the keyboard.
  const port = name.replace(/\s+\d+:\d+$/, '');
  const learn = visible && learningMasterGain && cc < 120;
  if (learn) masterGainBinding = cc === 7 ? null : { port, cc };
  const master = cc === 7 || (masterGainBinding?.cc === cc && masterGainBinding.port === port);
  if (master || visible) {
    lastGainMidiEvent = `${port.slice(0, 16)} · Ch ${channel + 1} · CC${cc} = ${value}${master ? ' · Master' : ''}`;
    if (learn) setGainLearning(false);
    else if (visible && !learningMasterGain) masterGainMidiInfo.setText(lastGainMidiEvent);
  }
  if (!master) return false;
  flashMidiActivity();
  applyMasterGain(Math.round(value * 100 / 127), true);
  return true;
}
function openMasterGainDialog() {
  refreshMidi(true);
  if (!masterGainDialog) {
    masterGainDialog = COMPACT_UI ? new QWidget(central) : new QDialog(window);
    masterGainDialog.setWindowTitle('Ganho mestre');
    masterGainDialog.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8;');
    if (COMPACT_UI) masterGainDialog.hide();
    masterGainDialog.setMinimumWidth(COMPACT_UI ? 300 : 360);
    const gainLayout = new QBoxLayout(Direction.TopToBottom);
    gainLayout.setContentsMargins(14, 8, 14, 8);
    gainLayout.setSpacing(6);
    masterGainDialog.setLayout(gainLayout);
    gainLayout.addWidget(label('Ganho mestre', 'font-size: 17px; font-weight: 700; color: #344054;'));
    gainLayout.addWidget(label('−45 dB a +5 dB  ·  50% = −7 dB  ·  5% por toque', 'font-size: 13px; color: #667085;'));
    masterGainDisplay = label('', 'font-size: 24px; font-weight: 700; color: #175cd3; padding: 6px; background: #eff8ff; border: 1px solid #b2ddff; border-radius: 9px; text-align: center;');
    masterGainDisplay.setAlignment(AlignmentFlag.AlignCenter);
    gainLayout.addWidget(masterGainDisplay);
    masterGainStatus = label('Aguardando ajuste.', 'font-size: 12px; color: #667085; text-align: center;');
    masterGainStatus.setAlignment(AlignmentFlag.AlignCenter);
    gainLayout.addWidget(masterGainStatus);
    masterGainMidiInfo = label('', 'font-size: 14px; font-weight: 600; color: #344054;');
    masterGainMidiInfo.setAlignment(AlignmentFlag.AlignCenter);
    gainLayout.addWidget(masterGainMidiInfo);
    const gainButtons = new QWidget();
    const gainButtonsLayout = new QBoxLayout(Direction.LeftToRight);
    gainButtons.setLayout(gainButtonsLayout);
    gainButtonsLayout.setContentsMargins(0, 0, 0, 0);
    gainButtonsLayout.setSpacing(14);
    const decrease = button('−', () => changeMasterGain(-5));
    decrease.setFixedSize(92, 68);
    decrease.setInlineStyle('border: 2px solid #98a2b3; border-radius: 12px; background: #f9fafb; color: #344054; font-size: 30px; font-weight: 700;');
    const increase = button('+', () => changeMasterGain(5));
    increase.setFixedSize(92, 68);
    increase.setInlineStyle('border: 2px solid #2e90fa; border-radius: 12px; background: #eff8ff; color: #175cd3; font-size: 30px; font-weight: 700;');
    gainButtonsLayout.addStretch(1);
    gainButtonsLayout.addWidget(decrease);
    gainButtonsLayout.addWidget(increase);
    gainButtonsLayout.addStretch(1);
    gainLayout.addWidget(gainButtons);
    const actions = new QWidget();
    const actionLayout = new QBoxLayout(Direction.LeftToRight);
    actions.setLayout(actionLayout);
    actionLayout.setContentsMargins(0, 0, 0, 0);
    masterGainLearnButton = button('Aprender CC', () => setGainLearning(!learningMasterGain));
    actionLayout.addWidget(masterGainLearnButton, 1);
    const close = button('Fechar', () => COMPACT_UI ? closeCompactPanel(masterGainDialog) : masterGainDialog.reject());
    close.setFixedHeight(46);
    actionLayout.addWidget(close, 1);
    gainLayout.addWidget(actions);
    if (!COMPACT_UI) keepDialogUntilFinished(masterGainDialog);
  }
  refreshMasterGainDisplay();
  lastGainMidiEvent = '';
  setGainLearning(false);
  if (![...midiInputs.values()].some(input => !isMidiThrough(input.name))) {
    masterGainMidiInfo.setText('Aguardando controlador MIDI…');
  }
  if (COMPACT_UI) showCompactPanel(masterGainDialog);
  else showDialog(masterGainDialog);
}

function setAudioTestStatus(message) {
  status.setText(message);
  audioDialogStatus.setText(message);
}
function audioProcessEnv() {
  const env = { ...process.env };
  if (env.SAMNAT_AUDIO_LIB_DIR) {
    env.LD_LIBRARY_PATH = [env.SAMNAT_AUDIO_LIB_DIR, env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter);
  }
  return env;
}
let audioTester = null;
let audioTestRequestId = 0;
let pendingAudioTest = null;

function finishAudioTest(result, resumeError = '') {
  const pending = pendingAudioTest;
  if (!pending) return;
  if (pending.shouldResume && !resumeError) {
    pending.result = result;
    pending.phase = 'resuming';
    setAudioTestStatus('Teste terminado; reabrindo FluidSynth e restaurando os timbres...');
    worker.postMessage({
      type: 'resume-audio-after-test',
      requestId: pending.requestId,
      shouldResume: true,
      output: pending.output
    });
    return;
  }

  pendingAudioTest = null;
  audioDeviceList.setEnabled(audioDevices.length > 0);
  testAudioButton.setEnabled(audioDevices.length > 0);
  if (resumeError) {
    audioReady = false;
    setAudioTestStatus(`O teste terminou, mas o FluidSynth não reabriu: ${resumeError}`);
  } else {
    setAudioTestStatus(`${result}${pending.wasRunning ? ' FluidSynth e os timbres foram restaurados.' : ''}`);
  }
}

function soundFontAssignmentsForAudioRecovery() {
  return slots.flatMap(slot => {
    const active = slot.loadingSoundFont && slot.pendingSoundFontState?.loaded
      ? slot.pendingSoundFontState
      : slot.loaded ? slot : null;
    if (!active?.file) return [];
    return [{ channel: slot.channel, file: active.file, bank: active.bank, program: active.program }];
  });
}

function testAudioOutput(output) {
  if (!output) return;
  if (audioTester || pendingAudioTest) {
    setAudioTestStatus('O teste de áudio já está em execução.');
    return;
  }
  const requestId = ++audioTestRequestId;
  pendingAudioTest = { requestId, output, phase: 'pausing', wasRunning: false };
  audioDeviceList.setEnabled(false);
  testAudioButton.setEnabled(false);
  setAudioTestStatus(`Liberando a saída ${output.label} para o teste ALSA...`);
  worker.postMessage({
    type: 'pause-audio-for-test', requestId, output,
    assignments: soundFontAssignmentsForAudioRecovery()
  });
}

function startAudioOutputTest(output) {
  const pulseSink = typeof output.sink === 'string' && output.sink.length > 0;
  const backend = pulseSink ? 'ALSA → PulseAudio/PipeWire' : 'ALSA direto';
  const command = pulseSink ? 'paplay' : 'aplay';
  const args = pulseSink
    ? ['--playback', '--raw', '--format=s16le', '--rate=44100', '--channels=2', '--device', output.sink]
    : ['-D', output.device, '-t', 'raw', '-f', 'S16_LE', '-r', '44100', '-c', '2', '-'];
  writeAudioWorkerLog(`ALSA TEST BEGIN: backend=${backend} command=${command} args=${JSON.stringify(args)} output=${output.label}`);
  const frames = 44100 * 1.25;
  const pcm = Buffer.alloc(frames * 4);
  const fadeFrames = 1102;
  for (let frame = 0; frame < frames; frame++) {
    const fadeIn = Math.min(1, frame / fadeFrames);
    const fadeOut = Math.min(1, (frames - 1 - frame) / fadeFrames);
    const envelope = Math.min(fadeIn, fadeOut);
    const sample = Math.round(Math.sin(2 * Math.PI * 440 * frame / 44100) * 0.22 * envelope * 32767);
    pcm.writeInt16LE(sample, frame * 4);
    pcm.writeInt16LE(sample, frame * 4 + 2);
  }
  let tester;
  try {
    tester = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...audioProcessEnv(), LC_ALL: 'C', ...(output.env || {}) }
    });
  } catch (error) {
    finishAudioTest(`Não foi possível iniciar ${command}: ${error.message}`);
    return;
  }
  audioTester = tester;
  setAudioTestStatus(`Processo ${command} criado para ${output.label}; enviando tom de 440 Hz por 1,25 s...`);
  let outputText = '';
  let finished = false;
  let timedOut = false;
  let watchdog;
  let forceKill;
  const finish = (code, signal, error) => {
    if (finished) return;
    finished = true;
    clearTimeout(watchdog);
    clearTimeout(forceKill);
    audioTester = null;
    const detail = [error, outputText.trim()].filter(Boolean).join('\n').slice(-1200);
    const result = code === 0 && !timedOut
      ? `Teste por ${backend} terminou sem erro em ${output.label}. Se ficou mudo, a rota abriu; confira mixer/saída física.`
      : `Falha no teste direto por ${backend} em ${output.label} (código ${code === null ? 1 : code}): ${detail || `${signal || command} terminou sem detalhes.`}`;
    writeAudioWorkerLog(`ALSA TEST ${code === 0 && !timedOut ? 'EXIT OK' : 'EXIT ERROR'}: code=${code} signal=${signal || 'none'} timeout=${timedOut} output=${output.label} detail=${detail || error || '(empty)'}`);
    captureAudioDeviceSnapshot(`após teste ALSA em ${output.label}`);
    finishAudioTest(result);
  };
  watchdog = setTimeout(() => {
    timedOut = true;
    setAudioTestStatus(`O teste excedeu 6 segundos; encerrando ${command}...`);
    tester.kill('SIGTERM');
    forceKill = setTimeout(() => {
      tester.kill('SIGKILL');
      finish(1, 'timeout', `O teste excedeu 6 segundos; ${command} foi encerrado à força.`);
    }, 750);
  }, 6000);
  const captureOutput = chunk => {
    outputText = (outputText + chunk.toString()).slice(-1200);
  };
  tester.stdout.on('data', captureOutput);
  tester.stderr.on('data', captureOutput);
  tester.stdin.on('error', error => { outputText = `${outputText}\npipe: ${error.message}`.slice(-1200); });
  tester.on('spawn', () => {
    writeAudioWorkerLog(`ALSA TEST PROCESS SPAWNED: command=${command} pid=${tester.pid || '(unknown)'}`);
    setAudioTestStatus(`Reproduzindo 440 Hz por 1,25 s via ${backend} em ${output.label}.`);
    tester.stdin.end(pcm);
  });
  tester.on('error', error => {
    writeAudioWorkerLog(`ALSA TEST SPAWN ERROR: ${error.stack || error.message}`);
    finish(1, null, `Não foi possível iniciar ${command}: ${error.message}`);
  });
  tester.on('exit', (code, signal) => finish(code, signal, null));
}
function detectAudioDevices() {
  const devices = [];
  const alsa = spawnSync('aplay', ['-l'], { encoding: 'utf8', timeout: 4000, env: audioProcessEnv() });
  writeAudioWorkerLog([
    `ALSA ENUMERATION: command=aplay -l status=${alsa.status} signal=${alsa.signal || 'none'}`,
    `spawn-error=${alsa.error?.message || 'none'}`,
    `stdout:\n${(alsa.stdout || '').trim().slice(-5000) || '(empty)'}`,
    `stderr:\n${(alsa.stderr || '').trim().slice(-3000) || '(empty)'}`
  ].join('\n'));
  if (!alsa.error && alsa.status === 0) {
    const pattern = /^card\s+(\d+):\s+[^[]+\[([^\]]+)\],\s+device\s+(\d+):\s+[^[]+\[([^\]]+)\]/gm;
    for (const match of alsa.stdout.matchAll(pattern)) {
      const [, card, cardName, device, deviceName] = match;
      const directPiCorePcm = process.env.SAMNAT_PICORE === '1'
        && /bcm2835|samnat.*pwm/i.test(`${cardName} ${deviceName}`);
      devices.push({
        label: `ALSA · ${cardName} · ${deviceName} (${card},${device})`,
        // The onboard BCM2835 PCM and the experimental SamNat PWM/DMA PCM
        // accept native 44.1 kHz S16_LE stereo. Keep plug conversion for USB DACs.
        device: `${directPiCorePcm ? 'hw' : 'plughw'}:${card},${device}`,
        env: {}
      });
      writeAudioWorkerLog(`ALSA DEVICE DETECTED: card=${card} device=${device} card-name=${cardName} pcm-name=${deviceName} selected-access=${directPiCorePcm ? 'hw' : 'plughw'}`);
    }
    // Prefer the experimental direct PWM/DMA card when it is enabled on piCore.
    // On laptops, prefer the analog ALC257 device over HDMI during startup.
    devices.sort((a, b) => {
      if (process.env.SAMNAT_PICORE === '1') {
        const pwmPriority = Number(/SamNat PWM/i.test(b.label)) - Number(/SamNat PWM/i.test(a.label));
        if (pwmPriority) return pwmPriority;
      }
      return Number(/ALC257|analog/i.test(b.label)) - Number(/ALC257|analog/i.test(a.label));
    });
  }

  if (fastBoot) return devices; // The piCore image has ALSA only.
  const sinks = spawnSync('pactl', ['list', 'short', 'sinks'], { encoding: 'utf8', timeout: 2500, env: audioProcessEnv() });
  writeAudioWorkerLog([
    `PULSE ENUMERATION: command=pactl list short sinks status=${sinks.status} signal=${sinks.signal || 'none'}`,
    `spawn-error=${sinks.error?.message || 'none'}`,
    `stdout:\n${(sinks.stdout || '').trim().slice(-3000) || '(empty)'}`,
    `stderr:\n${(sinks.stderr || '').trim().slice(-1500) || '(empty)'}`
  ].join('\n'));
  if (!sinks.error && sinks.status === 0) {
    const defaultSinkResult = spawnSync('pactl', ['get-default-sink'], { encoding: 'utf8', timeout: 1500, env: audioProcessEnv() });
    const defaultSink = !defaultSinkResult.error && defaultSinkResult.status === 0 ? defaultSinkResult.stdout.trim() : '';
    writeAudioWorkerLog(`PULSE DEFAULT SINK: status=${defaultSinkResult.status} error=${defaultSinkResult.error?.message || 'none'} sink=${defaultSink || '(none)'}`);
    const pulseDevices = sinks.stdout.split(/\r?\n/).filter(Boolean).map(line => {
      const fields = line.split(/\s+/);
      const sink = fields[1];
      return sink ? { label: `PulseAudio/PipeWire · ${sink}`, device: 'pulse', env: { PULSE_SINK: sink }, sink } : null;
    }).filter(Boolean);
    devices.unshift(...pulseDevices);
    devices.sort((a, b) => Number(b.sink === defaultSink) - Number(a.sink === defaultSink));
  }
  writeAudioWorkerLog(`AUDIO ENUMERATION RESULT: ${devices.length ? devices.map(item => `${item.label} => ${item.device}`).join(' | ') : 'no ALSA/PulseAudio output detected'}`);
  return devices;
}
function refreshAudioDevices(initial = false) {
  const previous = audioDevices[audioDeviceList.currentIndex()];
  const alreadyRequested = initial === true && earlyAudio?.devices.length > 0;
  audioDevices = alreadyRequested ? earlyAudio.devices : detectAudioDevices();
  const preferred = audioDevices.find(device => previous && device.device === previous.device && JSON.stringify(device.env) === JSON.stringify(previous.env)) || audioDevices[0];
  refreshingAudioDevices = true;
  audioDeviceList.clear();
  audioDevices.forEach(device => audioDeviceList.addItem(undefined, device.label));
  audioDeviceList.setCurrentIndex(preferred ? audioDevices.indexOf(preferred) : -1);
  refreshingAudioDevices = false;
  audioDeviceList.setEnabled(audioDevices.length > 0);
  testAudioButton.setEnabled(audioDevices.length > 0);
  if (preferred) {
    writeAudioWorkerLog(`AUDIO OUTPUT SELECTED: ${preferred.label}; backend=${preferred.sink ? 'pulseaudio' : 'alsa'} device=${preferred.sink || preferred.device}`);
    audioReady = false;
    audioStartupStage = audioWorkerOnline
      ? `Solicitando ao motor local a abertura de ${preferred.label}...`
      : `Iniciando o motor local de áudio para ${preferred.label}...`;
    armAudioStartupWatchdog();
    if (!alreadyRequested) requestAudioOutput(preferred);
  }
  else {
    audioStartupStage = 'Nenhuma saída real encontrada no ALSA ou PulseAudio/PipeWire.';
    writeAudioWorkerLog('AUDIO OUTPUT SELECTION: no output was selected after enumeration');
    captureAudioDeviceSnapshot('nenhuma saída encontrada durante a enumeração');
    clearTimeout(audioStartupTimer);
    status.setText(audioStartupStage);
    audioDialogStatus.setText(audioStartupStage);
  }
}

function readAlsaDiagnosticSnapshot() {
  let cards = '';
  try { cards = fs.readFileSync('/proc/asound/cards', 'utf8').trim(); }
  catch (error) { cards = `Não foi possível ler /proc/asound/cards: ${error.message}`; }

  const parseFields = contents => {
    const fields = {};
    for (const line of contents.split(/\r?\n/)) {
      const match = line.match(/^\s*([^:]+):\s*(.*?)\s*$/);
      if (match) fields[match[1].trim()] = match[2];
    }
    return fields;
  };
  const streams = [];
  try {
    const rootEntries = fs.readdirSync('/proc/asound');
    const cardDirs = rootEntries.filter(name => /^card\d+$/.test(name)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
    for (const cardDir of cardDirs) {
      const cardPath = path.join('/proc/asound', cardDir);
      const pcmDirs = fs.readdirSync(cardPath).filter(name => /^pcm\d+p$/.test(name)).sort();
      for (const pcmDir of pcmDirs) {
        const pcmPath = path.join(cardPath, pcmDir);
        let substreams = [];
        try { substreams = fs.readdirSync(pcmPath).filter(name => /^sub\d+$/.test(name)).sort(); }
        catch (_) { /* A PCM can disappear while devices are being refreshed. */ }
        for (const substream of substreams) {
          const subPath = path.join(pcmPath, substream);
          let hwText = '';
          let statusText = '';
          try { hwText = fs.readFileSync(path.join(subPath, 'hw_params'), 'utf8').trim(); } catch (_) { /* Device may close during the snapshot. */ }
          try { statusText = fs.readFileSync(path.join(subPath, 'status'), 'utf8').trim(); } catch (_) { /* Device may close during the snapshot. */ }
          streams.push({
            path: path.join('/proc/asound', cardDir, pcmDir, substream),
            hwText,
            hw: parseFields(hwText),
            status: parseFields(statusText),
            statusText
          });
        }
      }
    }
  } catch (error) {
    streams.push({ error: `Não foi possível enumerar /proc/asound: ${error.message}` });
  }

  const output = audioDevices[audioDeviceList.currentIndex()];
  const profile = selectedAudioBufferProfile();
  const formatMilliseconds = (frames, rate) => {
    const frameCount = Number.parseInt(frames, 10);
    const sampleRate = Number.parseInt(rate, 10);
    return Number.isFinite(frameCount) && Number.isFinite(sampleRate) && sampleRate > 0
      ? `${(frameCount * 1000 / sampleRate).toFixed(2)} ms`
      : 'indisponível';
  };
  const lines = [
    `Captura: ${new Date().toLocaleString()}`,
    `Saída selecionada: ${output?.label || 'nenhuma'}`,
    `Estado do motor: ${audioReady ? 'pronto' : audioStartupStage}`,
    `Buffer solicitado ao FluidSynth: ${profile.periodSize} frames × ${profile.periods} períodos; taxa solicitada: 44100 Hz`,
    '',
    'Placas ALSA (/proc/asound/cards):',
    cards || '(nenhuma placa listada)',
    '',
    'PCM de reprodução:'
  ];

  if (!streams.length) lines.push('(nenhum substream PCM de reprodução encontrado)');
  for (const stream of streams) {
    if (stream.error) {
      lines.push(stream.error);
      continue;
    }
    const { hw, status } = stream;
    const rate = hw.rate?.match(/^\s*(\d+)/)?.[1] || '';
    const delay = status.delay?.match(/^\s*(-?\d+)/)?.[1] || '';
    const hwClosed = !stream.hwText || /^closed$/i.test(stream.hwText);
    lines.push('', `${stream.path}${status.state ? ` · ${status.state}` : ''}`);
    lines.push(`  rate: ${rate ? `${rate} Hz` : 'indisponível'}`);
    lines.push(`  format: ${hw.format || (hwClosed ? 'fechado (sem hw_params)' : 'indisponível')}`);
    lines.push(`  period_size: ${hw.period_size ? `${hw.period_size} frames (${formatMilliseconds(hw.period_size, rate)})` : 'indisponível'}`);
    lines.push(`  buffer_size: ${hw.buffer_size ? `${hw.buffer_size} frames (${formatMilliseconds(hw.buffer_size, rate)})` : 'indisponível'}`);
    lines.push(`  delay: ${delay ? `${delay} frames (${formatMilliseconds(delay, rate)})` : 'indisponível'}`);
    if (hwClosed && stream.statusText) lines.push(`  status: ${stream.statusText.replace(/\r?\n/g, '; ')}`);
  }

  lines.push('', 'Para medir o delay, mantenha uma nota MIDI ou áudio tocando e toque em Atualizar.');
  return lines.join('\n');
}

let alsaDiagnosticText = '';
let alsaDiagnosticNotice = '';
const alsaDiagnosticsDialog = COMPACT_UI ? new QWidget(central) : new QDialog(window);
alsaDiagnosticsDialog.setWindowTitle('Diagnóstico ALSA');
if (COMPACT_UI) {
  alsaDiagnosticsDialog.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8; border-radius: 8px;');
  alsaDiagnosticsDialog.hide();
  alsaDiagnosticsDialog.resize(470, 300);
  alsaDiagnosticsDialog.setMaximumSize(480, 310);
}
alsaDiagnosticsDialog.setMinimumWidth(COMPACT_UI ? 440 : 620);
const alsaDiagnosticsLayout = new QBoxLayout(Direction.TopToBottom);
alsaDiagnosticsLayout.setContentsMargins(COMPACT_UI ? 5 : 18, COMPACT_UI ? 5 : 16, COMPACT_UI ? 5 : 18, COMPACT_UI ? 5 : 16);
alsaDiagnosticsLayout.setSpacing(COMPACT_UI ? 4 : 10);
alsaDiagnosticsDialog.setLayout(alsaDiagnosticsLayout);
const alsaDiagnosticsHelp = label('Parâmetros reais do ALSA. Compare o buffer solicitado com period_size e buffer_size informados pelo dispositivo.', 'font-size: 12px; color: #475467;');
alsaDiagnosticsHelp.setWordWrap(true);
alsaDiagnosticsLayout.addWidget(alsaDiagnosticsHelp);
const alsaDiagnosticsScroll = new QScrollArea();
const alsaDiagnosticsContent = new QWidget();
const alsaDiagnosticsContentLayout = new QBoxLayout(Direction.TopToBottom);
alsaDiagnosticsContent.setLayout(alsaDiagnosticsContentLayout);
alsaDiagnosticsContentLayout.setContentsMargins(4, 4, 4, 4);
const alsaDiagnosticsReport = label('Toque em Atualizar para ler /proc/asound.', 'font-family: monospace; font-size: 11px; color: #1c1e21;');
alsaDiagnosticsReport.setWordWrap(true);
alsaDiagnosticsContentLayout.addWidget(alsaDiagnosticsReport);
alsaDiagnosticsScroll.setWidget(alsaDiagnosticsContent);
alsaDiagnosticsScroll.setWidgetResizable(true);
alsaDiagnosticsScroll.setMinimumHeight(COMPACT_UI ? 120 : 290);
alsaDiagnosticsScroll.setInlineStyle('border: 1px solid #e1e5eb; background: #ffffff;');
alsaDiagnosticsLayout.addWidget(alsaDiagnosticsScroll, 1);
function renderAlsaDiagnosticReport() {
  alsaDiagnosticsReport.setText(`${alsaDiagnosticText}${alsaDiagnosticNotice ? `\n\n${alsaDiagnosticNotice}` : ''}`);
}
function refreshAlsaDiagnostics() {
  alsaDiagnosticNotice = '';
  alsaDiagnosticText = readAlsaDiagnosticSnapshot();
  renderAlsaDiagnosticReport();
}
function saveAlsaDiagnosticSnapshot(automatic = false) {
  if (!alsaDiagnosticText) refreshAlsaDiagnostics();
  try {
    const logDir = path.join(DATA_DIR, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = path.join(logDir, `alsa-diagnostics-${stamp}.txt`);
    fs.writeFileSync(filename, `${alsaDiagnosticText}\n`, 'utf8');
    alsaDiagnosticNotice = `${automatic ? 'Captura automática salva em' : 'Registro salvo em'}: ${filename}`;
  } catch (error) {
    alsaDiagnosticNotice = `Falha ao salvar o registro: ${error.message}`;
  }
  renderAlsaDiagnosticReport();
}
const alsaDiagnosticsActions = new QWidget();
const alsaDiagnosticsActionsLayout = new QBoxLayout(Direction.LeftToRight);
alsaDiagnosticsActions.setLayout(alsaDiagnosticsActionsLayout);
alsaDiagnosticsActionsLayout.setContentsMargins(0, 0, 0, 0);
alsaDiagnosticsActionsLayout.setSpacing(COMPACT_UI ? 4 : 8);
const alsaDiagnosticsRefresh = button('Atualizar', refreshAlsaDiagnostics);
setButtonIcon(alsaDiagnosticsRefresh, 'refresh', 16);
const alsaDiagnosticsSave = button('Salvar registro', () => saveAlsaDiagnosticSnapshot());
const alsaDiagnosticsClose = button('Fechar', () => {
  if (COMPACT_UI) closeCompactPanel(alsaDiagnosticsDialog);
  else alsaDiagnosticsDialog.reject();
});
alsaDiagnosticsActionsLayout.addWidget(alsaDiagnosticsRefresh, 1);
alsaDiagnosticsActionsLayout.addWidget(alsaDiagnosticsSave, 1);
alsaDiagnosticsActionsLayout.addWidget(alsaDiagnosticsClose, 1);
alsaDiagnosticsLayout.addWidget(alsaDiagnosticsActions);
if (!COMPACT_UI) keepDialogUntilFinished(alsaDiagnosticsDialog);
function openAlsaDiagnosticsDialog() {
  refreshAlsaDiagnostics();
  saveAlsaDiagnosticSnapshot(true);
  if (COMPACT_UI) showCompactPanel(alsaDiagnosticsDialog);
  else showDialog(alsaDiagnosticsDialog);
}

function adjustSystemVolume(action) {
  const output = audioDevices[audioDeviceList.currentIndex()];
  const target = output ? (output.sink ? 'pulse' : output.device) : '';
  const sink = output?.sink || '';
  const helper = '/usr/local/bin/samnat-volume';
  if (!fs.existsSync(helper)) {
    status.setText('Atalhos de volume disponíveis na imagem embarcada.');
    return;
  }
  const result = spawnSync(helper, [action, target, sink], { encoding: 'utf8', timeout: 2000, env: audioProcessEnv() });
  const detail = (result.stdout || result.stderr || '').trim().split(/\r?\n/).slice(-1)[0];
  status.setText(result.status === 0
    ? (detail || `Volume ${action === 'up' ? 'aumentado' : action === 'down' ? 'reduzido' : 'alternado'}.`)
    : `Não foi possível ajustar o volume${detail ? `: ${detail}` : '.'}`);
}
const volumeShortcuts = [];
function addVolumeShortcut(sequence, action) {
  try {
    const shortcut = new QShortcut(window);
    shortcut.setKey(new QKeySequence(sequence));
    shortcut.setContext(ShortcutContext.ApplicationShortcut);
    shortcut.setAutoRepeat(true);
    shortcut.addEventListener('activated', () => adjustSystemVolume(action));
    volumeShortcuts.push(shortcut);
  } catch (error) {
    writeAudioWorkerLog(`SHORTCUT unavailable (${sequence}): ${error.message}`);
  }
}
addVolumeShortcut('Ctrl+F11', 'down');
addVolumeShortcut('Ctrl+F12', 'up');
addVolumeShortcut('F11', 'down');
addVolumeShortcut('F12', 'up');
addVolumeShortcut('Volume Up', 'up');
addVolumeShortcut('Volume Down', 'down');
addVolumeShortcut('Volume Mute', 'mute');

function adjustScreenBrightness(action) {
  const helper = '/usr/local/bin/samnat-brightness';
  if (!fs.existsSync(helper)) {
    status.setText('Controle de brilho disponível na imagem embarcada.');
    return;
  }
  const result = spawnSync(helper, [action], { encoding: 'utf8', timeout: 2000 });
  const detail = (result.stdout || result.stderr || '').trim().split(/\r?\n/).slice(-1)[0];
  status.setText(result.status === 0
    ? (detail || `Brilho ${action === 'up' ? 'aumentado' : 'reduzido'}.`)
    : `Não foi possível ajustar o brilho${detail ? `: ${detail}` : '.'}`);
}
const brightnessShortcuts = [];
function addBrightnessShortcut(sequence, action) {
  try {
    const shortcut = new QShortcut(window);
    const key = new QKeySequence(sequence);
    if (key.isEmpty()) return;
    shortcut.setKey(key);
    shortcut.setContext(ShortcutContext.ApplicationShortcut);
    shortcut.setAutoRepeat(true);
    shortcut.addEventListener('activated', () => adjustScreenBrightness(action));
    brightnessShortcuts.push(shortcut);
  } catch (error) {
    writeAudioWorkerLog(`BRIGHTNESS SHORTCUT unavailable (${sequence}): ${error.message}`);
  }
}
addBrightnessShortcut('F5', 'down');
addBrightnessShortcut('F6', 'up');
audioDeviceList.addEventListener('currentIndexChanged', index => {
  if (refreshingAudioDevices) return;
  const output = audioDevices[index];
  if (!output) return;
  audioReady = false;
  audioStartupStage = audioWorkerOnline
    ? `Solicitando ao motor local a abertura de ${output.label}...`
    : `Iniciando o motor local de áudio para ${output.label}...`;
  armAudioStartupWatchdog();
  requestAudioOutput(output);
  setAudioTestStatus(`Abrindo ${output.label}...`);
});
const slots = [];
const slotCache = [];
const rows = [];
let midiLearnChannel = null;
let clearingScene = false;
let sceneOperation = null;
let slotCountLabel = null;
let addSlotButton = null;
const rowHost = new QWidget();
const rowLayout = new QBoxLayout(Direction.TopToBottom);
rowHost.setLayout(rowLayout);
rowLayout.setContentsMargins(COMPACT_UI ? 2 : 8, COMPACT_UI ? 2 : 8, COMPACT_UI ? 2 : 8, COMPACT_UI ? 2 : 8);
rowLayout.setSpacing(COMPACT_UI ? 1 : 8);
if (COMPACT_UI) rowLayout.addStretch(1);
rowHost.setInlineStyle(`background: ${COMPACT_UI ? '#aeb9c8' : '#f7f8fa'};`);
const scroll = new QScrollArea();
scroll.setWidget(rowHost);
scroll.setWidgetResizable(true);
scroll.setInlineStyle(COMPACT_UI ? 'border: 0; background: #aeb9c8;' : 'border: 1px solid #e1e5eb; border-radius: 10px; background: #f7f8fa;');

function defaultSlotVolumeCC(channel) {
  return channel >= 0 && channel < 4 ? 16 + channel : null;
}

function makeSlotState(channel) {
  return {
    channel, file: '', bank: 0, program: 0, presetName: '', loaded: false,
    programs: [],
    syncingPreset: false, syncingModulation: false, syncingControls: false,
    modulationEnabled: false,
    volume: 85, reverb: 0, chorus: 0, active: false, midiVolumeCC: defaultSlotVolumeCC(channel),
    controllerId: null, controllerName: ''
  };
}

function updateSlotToolbar() {
  if (slotCountLabel) slotCountLabel.setText(`Instrumentos · ${slots.length}/${SLOT_LIMIT} partes`);
  if (addSlotButton) addSlotButton.setEnabled(!clearingScene && slots.length < SLOT_LIMIT);
}

function setSlotName(row, text) {
  if (!COMPACT_UI) return row.name.setText(text);
  row.detailName.setText(text);
  row.name.setToolTip(text);
  fitSlotName(row.name, text);
}

function fitSlotName(name, text) {
  const shortName = text.replace(/^General_Montage_/, '').replace(/\.sf2\b/i, '').replace(/_/g, ' ');
  const metrics = new QFontMetrics(name.font());
  name.setText(metrics.elidedText(shortName, TextElideMode.ElideMiddle, name.width()));
}

function resetSlotUi(slot) {
  Object.assign(slot, makeSlotState(slot.channel));
  const row = rows[slot.channel];
  if (!row) return;
  slot.syncingControls = true;
  slot.syncingPreset = true;
  row.bank.setText('0');
  setSlotName(row, 'Sem SF2');
  row.soundFontProgress.setValue(0);
  row.soundFontProgress.setFormat('Timbre na memória · 0%');
  row.soundFontProgress.setVisible(false);
  row.test.setEnabled(false);
  row.volumeControl.setValue(85);
  row.volumeLabel.setText(slotVolumeText(85));
  row.reverb.setValue(0);
  row.chorus.setValue(0);
  setProgramOptions(slot, [], 0, 0);
  slot.syncingPreset = false;
  slot.syncingModulation = true;
  row.modulation.setChecked(false);
  row.modulation.setEnabled(false);
  row.instrumentIcon.clear();
  row.midiDevice.setText('MIDI · Padrão');
  row.midiDevice.setToolTip('Usar o controlador MIDI padrão neste slot');
  slot.syncingModulation = false;
  slot.syncingControls = false;
}

function ensureSlotCount(requestedCount) {
  const count = Math.max(1, Math.min(SLOT_LIMIT, requestedCount));
  while (slots.length > count) {
    const removed = slots.pop();
    rows[removed.channel]?.container.setVisible(false);
  }
  while (slots.length < count) {
    const channel = slots.length;
    let slot = slotCache[channel];
    if (!slot) {
      slot = makeSlotState(channel);
      slotCache[channel] = slot;
      makeSlot(slot);
    } else {
      resetSlotUi(slot);
      rows[channel].container.setVisible(true);
    }
    slots.push(slot);
  }
  updateSlotToolbar();
}

function addSlot() {
  if (clearingScene || slots.length >= SLOT_LIMIT) return;
  ensureSlotCount(slots.length + 1);
  if (COMPACT_UI) {
    const added = rows[slots.length - 1].container;
    // Qt must finish resizing the viewport for the new scrollbar first.
    setTimeout(() => {
      if (added.isVisible()) scroll.ensureWidgetVisible(added, 0, 2);
    }, 50);
  }
  status.setText(`Parte ${slots.length} adicionada.`);
}

function removeSlot(channel) {
  if (clearingScene || !slots[channel]) return;
  const remaining = slots.filter(slot => slot.channel !== channel).map(({ file, bank, program, volume, reverb, chorus, modulationEnabled, midiVolumeCC, controllerId, controllerName }) =>
    ({ file, bank, program, volume, reverb, chorus, modulationEnabled, midiVolumeCC, controllerId, controllerName }));
  if (!remaining.length) { startNewScene(); return; }
  beginSceneOperation({ kind: 'load', scene: { name: sceneName.text(), slotCount: remaining.length, slots: remaining } },
    `Removendo parte ${channel + 1} e reorganizando as partes restantes...`);
}

function chooseSoundFont(channel, focusCurrent = false) {
  if (clearingScene || !slots[channel] || !rows[channel]) return;
  openSoundFontBrowser(`Timbres · parte ${channel + 1}`, file => {
  if (!slots[channel] || !rows[channel]) return;
  if (slots[channel].loadingSoundFont) {
    status.setText(`Aguarde a carga do timbre atual na parte ${channel + 1} terminar.`);
    return;
  }
  const previous = slots[channel];
  previous.loadingSoundFont = true;
  previous.pendingSoundFontState = previous.loaded ? {
    file: previous.file,
    bank: previous.bank,
    program: previous.program,
    presetName: previous.presetName,
    programs: [...previous.programs],
    loaded: true
  } : null;
  if (!previous.loaded) slots[channel].loaded = false;
  rows[channel].test.setEnabled(false);
  rows[channel].modulation.setEnabled(audioReady);
  setSlotName(rows[channel], path.basename(file));
  setSlotInstrumentIcon(slots[channel], file);
  slots[channel].syncingPreset = true;
  slots[channel].program = 0;
  slots[channel].programs = [];
  slots[channel].file = file;
  setProgramOptions(slots[channel], [], 0, 0, 'Lendo presets...');
  slots[channel].syncingPreset = false;
  beginSoundFontProgress(channel);
  worker.postMessage({ type: 'load-soundfont', channel, file, bank: slots[channel].bank, program: slots[channel].program });
  status.setText(audioReady
    ? `Carregando ${path.basename(file)} no canal ${channel + 1}...`
    : `SF2 selecionado; aguardando áudio. Estado: ${audioStartupStage}`);
  }, focusCurrent ? slots[channel].file : '', slots[channel]);
}

function beginSoundFontProgress(channel) {
  const progress = rows[channel]?.soundFontProgress;
  if (!progress) return;
  progress.setValue(0);
  progress.setFormat('Carregando timbre na memória · 0% (estimativa)');
  progress.setVisible(true);
  showSoundFontProgress(channel, 0);
}

function setProgramOptions(slot, presets, selectedBank, selectedProgram, emptyLabel = 'Sem presets') {
  slot.programs = Array.isArray(presets) ? presets : [];
  const control = rows[slot.channel]?.program;
  if (!control) return;
  slot.syncingPreset = true;
  control.clear();
  if (slot.programs.length) {
    slot.programs.forEach(preset => {
      const bankLabel = preset.bank === 0 ? '' : ` (Banco ${preset.bank})`;
      control.addItem(undefined, `${preset.program + 1} — ${preset.name}${bankLabel}`);
    });
    const selected = slot.programs.findIndex(preset => preset.bank === selectedBank && preset.program === selectedProgram);
    control.setCurrentIndex(selected >= 0 ? selected : 0);
  } else {
    control.addItem(undefined, emptyLabel);
  }
  control.setEnabled(audioReady && Boolean(slot.file) && slot.programs.length > 0);
  slot.syncingPreset = false;
}

function makeCompactSlot(slot) {
  const row = new QWidget();
  const rowStack = new QBoxLayout(Direction.TopToBottom);
  row.setLayout(rowStack);
  rowStack.setContentsMargins(3, 1, 3, 1);
  rowStack.setSpacing(0);
  const controlsLine = new QWidget();
  const rowLine = new QBoxLayout(Direction.LeftToRight);
  controlsLine.setLayout(rowLine);
  rowLine.setContentsMargins(0, 0, 0, 0);
  rowLine.setSpacing(4);
  // 320 px minus header (46), menu (56), outer margins and gaps (12)
  // leaves 206 px for three rows and their spacing.
  const rowHeight = 66;
  const controlHeight = rowHeight - 8;
  row.setFixedHeight(rowHeight);
  rowStack.addWidget(controlsLine);
  row.setInlineStyle('background: #ffffff; border: 1px solid #e1e5eb; border-radius: 6px;');

  const nameVolumeColumn = new QWidget();
  const nameVolumeLayout = new QBoxLayout(Direction.TopToBottom);
  nameVolumeColumn.setLayout(nameVolumeLayout);
  nameVolumeLayout.setContentsMargins(0, 0, 0, 0);
  nameVolumeLayout.setSpacing(1);
  const titleLine = new QWidget();
  const titleLayout = new QBoxLayout(Direction.LeftToRight);
  titleLine.setLayout(titleLayout);
  titleLayout.setContentsMargins(0, 0, 0, 0);
  titleLayout.setSpacing(3);
  const channelLabel = label(String(slot.channel + 1), 'min-width: 16px; color: #0866ff; font-size: 13px; font-weight: 700;');
  channelLabel.setFixedWidth(16);
  titleLayout.addWidget(channelLabel);
  const instrumentIcon = new QLabel();
  instrumentIcon.setFixedSize(18, 18);
  instrumentIcon.setScaledContents(true);
  titleLayout.addWidget(instrumentIcon);
  const name = label('Sem SF2', 'font-size: 12px; color: #344054;');
  name.setMinimumWidth(0);
  name.setSizePolicy(QSizePolicyPolicy.Ignored, QSizePolicyPolicy.Preferred);
  titleLayout.addWidget(name, 1);
  nameVolumeLayout.addWidget(titleLine);
  const volumeLine = new QWidget();
  const volumeLineLayout = new QBoxLayout(Direction.LeftToRight);
  volumeLine.setLayout(volumeLineLayout);
  volumeLineLayout.setContentsMargins(0, 0, 0, 0);
  volumeLineLayout.setSpacing(3);
  const volumeLabel = label(`${slot.volume}%`, 'min-width: 34px; color: #344054; font-size: 11px; font-weight: 700;');
  volumeLabel.setFixedWidth(34);
  const volumeControl = slider(0, 100, slot.volume, value => {
    if (slot.syncingControls) return;
    slot.volume = value;
    volumeLabel.setText(`${value}%`);
    sendSlotVolume(slot.channel, value);
  });
  volumeControl.setMinimumWidth(34);
  volumeControl.setMaximumWidth(240);
  volumeControl.setFixedHeight(22);
  volumeLineLayout.addWidget(volumeControl, 1);
  volumeLineLayout.addWidget(volumeLabel);
  nameVolumeLayout.addWidget(volumeLine);
  nameVolumeColumn.setFixedHeight(controlHeight);
  rowLine.addWidget(nameVolumeColumn, 1);
  const midiLearn = button('CC', () => {
    midiLearnChannel = slot.channel;
    status.setText(`MIDI Learn: mova um controle para associar ao volume da parte ${slot.channel + 1}.`);
  });
  setButtonIcon(midiLearn, 'midi', 14);
  midiLearn.setFixedSize(72, controlHeight);
  midiLearn.setInlineStyle(`padding: 2px 4px; border: 1px solid #d8dee8; border-radius: 6px; background: #ffffff; color: #344054; font-size: ${COMPACT_UI ? 13 : 12}px; font-weight: 700;`);
  midiLearn.setToolTip(`MIDI Learn · volume da parte ${slot.channel + 1}`);
  rowLine.addWidget(midiLearn);
  const settingsButton = button('', () => chooseSoundFont(slot.channel, true));
  setButtonIcon(settingsButton, 'settings', 16);
  settingsButton.setFixedSize(72, controlHeight);
  settingsButton.setToolTip(`Selecionar timbre da parte ${slot.channel + 1}`);
  rowLine.addWidget(settingsButton);
  const removeButton = button('', () => removeSlot(slot.channel));
  setButtonIcon(removeButton, 'trash', 16);
  removeButton.setFixedSize(72, controlHeight);
  removeButton.setToolTip(`Apagar parte ${slot.channel + 1}`);
  rowLine.addWidget(removeButton);
  rowLayout.insertWidget(slot.channel, row);

  const dialog = COMPACT_UI ? new QWidget(central) : new QDialog(window);
  if (COMPACT_UI) {
    dialog.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8;');
    dialog.hide();
  }
  dialog.setWindowTitle(`Parte ${slot.channel + 1} · configurações`);
  dialog.setMinimumWidth(420);
  if (COMPACT_UI) {
    dialog.resize(460, 300);
    dialog.setMaximumSize(480, 310);
  }
  const dialogLayout = new QBoxLayout(Direction.TopToBottom);
  dialogLayout.setContentsMargins(COMPACT_UI ? 7 : 16, COMPACT_UI ? 7 : 16, COMPACT_UI ? 7 : 16, COMPACT_UI ? 7 : 16);
  dialogLayout.setSpacing(5);
  dialog.setLayout(dialogLayout);
  const detailContent = new QWidget();
  const detailLayout = new QBoxLayout(Direction.TopToBottom);
  detailContent.setLayout(detailLayout);
  detailLayout.setContentsMargins(2, 2, 2, 2);
  detailLayout.setSpacing(7);
  const detailScroll = new QScrollArea();
  detailScroll.setWidget(detailContent);
  detailScroll.setWidgetResizable(true);
  detailScroll.setInlineStyle('border: 0; background: transparent;');
  dialogLayout.addWidget(detailScroll, 1);

  const sourceLine = horizontal(detailLayout);
  const detailName = label('Sem SF2', 'font-size: 12px; color: #344054;');
  detailName.setWordWrap(true);
  detailName.setSizePolicy(QSizePolicyPolicy.Ignored, QSizePolicyPolicy.Preferred);
  name.addEventListener(WidgetEventTypes.Resize, () => {
    fitSlotName(name, detailName.text());
  }, { afterDefault: true });
  sourceLine.addWidget(detailName, 1);
  const openSoundFontButton = button('Abrir SF2', () => chooseSoundFont(slot.channel));
  setButtonIcon(openSoundFontButton, 'folder', 16);
  sourceLine.addWidget(openSoundFontButton);

  const soundFontProgress = new QProgressBar();
  soundFontProgress.setRange(0, 100);
  soundFontProgress.setValue(0);
  soundFontProgress.setFormat('Timbre na memória · %p%');
  soundFontProgress.setTextVisible(true);
  soundFontProgress.setFixedHeight(18);
  soundFontProgress.setInlineStyle('border: 1px solid #d0d5dd; border-radius: 5px; background: #f2f4f7; color: #344054; text-align: center;');
  soundFontProgress.setVisible(false);
  detailLayout.addWidget(soundFontProgress);

  const presetLine = horizontal(detailLayout);
  const bank = new QLineEdit();
  bank.setPlaceholderText('Banco');
  bank.setText('0');
  bank.setMaximumWidth(64);
  bank.addEventListener('textChanged', value => {
    const n = Number(value);
    if (!slot.syncingPreset && Number.isInteger(n) && n >= 0) {
      slot.bank = n;
      if (slot.file && slot.loaded) worker.postMessage({ type: 'program', channel: slot.channel, file: slot.file, bank: slot.bank, program: slot.program });
    }
  });
  presetLine.addWidget(label('Banco', 'font-size: 11px; color: #475467;'));
  presetLine.addWidget(bank);
  const program = createMidiNavigableSelect();
  program.addItem(undefined, 'Sem presets');
  program.setEnabled(false);
  program.addEventListener('currentIndexChanged', index => {
    if (slot.syncingPreset) return;
    const selected = slot.programs[index];
    if (!selected) return;
    slot.bank = selected.bank;
    slot.program = selected.program;
    slot.syncingPreset = true;
    bank.setText(String(selected.bank));
    slot.syncingPreset = false;
    if (slot.file && slot.loaded) worker.postMessage({ type: 'program', channel: slot.channel, bank: slot.bank, program: slot.program });
  });
  presetLine.addWidget(program, 1);

  const effectsLine = horizontal(detailLayout);
  const reverb = slider(0, 100, slot.reverb, value => {
    if (slot.syncingControls) return;
    slot.reverb = value;
    worker.postMessage({ type: 'effects', channel: slot.channel, reverb: value, chorus: slot.chorus });
  });
  const chorus = slider(0, 100, slot.chorus, value => {
    if (slot.syncingControls) return;
    slot.chorus = value;
    worker.postMessage({ type: 'effects', channel: slot.channel, reverb: slot.reverb, chorus: value });
  });
  effectsLine.addWidget(label('Reverb', 'font-size: 10px; color: #475467;'));
  effectsLine.addWidget(reverb, 1);
  effectsLine.addWidget(label('Chorus', 'font-size: 10px; color: #475467;'));
  effectsLine.addWidget(chorus, 1);

  const toolsLine = horizontal(detailLayout);
  const test = button('C4', () => {
    if (!slot.loaded) {
      status.setText(`Carregue um SF2 na parte ${slot.channel + 1} antes de testar C4.`);
      return;
    }
    trackActiveNoteRoute(`slot-test:${slot.channel}`, [slot.channel], true);
    if (!sendDirectNotes([slot.channel], true, 60, 100)) worker.postMessage({ type: 'note-on', channel: slot.channel, note: 60, velocity: 100 });
    setTimeout(() => {
      trackActiveNoteRoute(`slot-test:${slot.channel}`, [slot.channel], false);
      if (!sendDirectNotes([slot.channel], false, 60)) worker.postMessage({ type: 'note-off', channel: slot.channel, note: 60 });
    }, 350);
  });
  setButtonIcon(test, 'note', 14);
  test.setEnabled(false);
  toolsLine.addWidget(test);
  const modulation = new QCheckBox();
  modulation.setText('Modulação');
  modulation.setChecked(slot.modulationEnabled);
  modulation.setEnabled(false);
  modulation.addEventListener('toggled', enabled => {
    if (slot.syncingModulation) return;
    slot.modulationEnabled = enabled;
    worker.postMessage({ type: 'modulation-enabled', channel: slot.channel, enabled });
  });
  toolsLine.addWidget(modulation);
  const midiDevice = button('MIDI · Padrão', () => openSlotMidiDialog(slot));
  setButtonIcon(midiDevice, 'midi', 14);
  midiDevice.setToolTip('Escolher qual controlador MIDI controla este slot');
  toolsLine.addWidget(midiDevice, 1);

  const closeLine = new QWidget();
  const closeLayout = new QBoxLayout(Direction.LeftToRight);
  closeLine.setLayout(closeLayout);
  closeLayout.setContentsMargins(0, 0, 0, 0);
  const closeButton = button('Fechar', () => COMPACT_UI ? closeCompactPanel(dialog) : dialog.reject());
  setButtonIcon(closeButton, 'close', 14);
  closeLayout.addStretch(1);
  closeLayout.addWidget(closeButton);
  dialogLayout.addWidget(closeLine);

  if (!COMPACT_UI) keepDialogUntilFinished(dialog);
  rows[slot.channel] = {
    container: row, name, detailName, instrumentIcon, midiDevice, bank, program, test,
    soundFontProgress, volumeControl, volumeLabel, reverb, chorus, midiLearn,
    modulation, settingsButton, removeButton
  };
  row.setVisible(true);
}

function makeSlot(slot) {
  if (COMPACT_UI) {
    makeCompactSlot(slot);
    return;
  }
  const row = new QWidget();
  const stack = new QBoxLayout(Direction.TopToBottom);
  row.setLayout(stack);
  stack.setContentsMargins(11, 9, 11, 9);
  stack.setSpacing(8);
  row.setInlineStyle('background: #ffffff; border: 1px solid #e1e5eb; border-radius: 10px;');
  const sourceLine = horizontal(stack);
  sourceLine.addWidget(label(`PARTE ${slot.channel + 1}`, 'font-weight: 700; color: #0866ff; min-width: 64px;'));
  const instrumentIcon = new QLabel();
  instrumentIcon.setFixedSize(28, 28);
  instrumentIcon.setScaledContents(true);
  sourceLine.addWidget(instrumentIcon);
  const name = label('Sem SF2', 'color: #65676b;');
  sourceLine.addWidget(name, 1);
  const openSoundFontButton = button('Abrir SF2', () => chooseSoundFont(slot.channel));
  setButtonIcon(openSoundFontButton, 'folder');
  openSoundFontButton.setMinimumWidth(105);
  sourceLine.addWidget(openSoundFontButton);
  const midiDevice = button('MIDI · Padrão', () => openSlotMidiDialog(slot));
  setButtonIcon(midiDevice, 'midi');
  midiDevice.setMinimumWidth(118);
  midiDevice.setToolTip('Escolher qual controlador MIDI controla este slot');
  const soundFontProgress = new QProgressBar();
  soundFontProgress.setRange(0, 100);
  soundFontProgress.setValue(0);
  soundFontProgress.setFormat('Timbre na memória · %p%');
  soundFontProgress.setTextVisible(true);
  soundFontProgress.setFixedHeight(20);
  soundFontProgress.setInlineStyle('border: 1px solid #d0d5dd; border-radius: 6px; background: #f2f4f7; color: #344054; text-align: center;');
  soundFontProgress.setVisible(false);
  stack.addWidget(soundFontProgress);
  const bank = new QLineEdit(); bank.setPlaceholderText('Banco'); bank.setText('0'); bank.setMaximumWidth(58);
  bank.addEventListener('textChanged', value => {
    const n = Number(value);
    if (!slot.syncingPreset && Number.isInteger(n) && n >= 0) {
      slot.bank = n;
      if (slot.file && slot.loaded) worker.postMessage({ type: 'program', channel: slot.channel, file: slot.file, bank: slot.bank, program: slot.program });
    }
  });
  sourceLine.addWidget(bank);
  const program = createMidiNavigableSelect();
  program.setMinimumWidth(200);
  program.addItem(undefined, 'Sem presets');
  program.setEnabled(false);
  program.addEventListener('currentIndexChanged', index => {
    if (slot.syncingPreset) return;
    const selected = slot.programs[index];
    if (!selected) return;
    slot.bank = selected.bank;
    slot.program = selected.program;
    slot.syncingPreset = true;
    bank.setText(String(selected.bank));
    slot.syncingPreset = false;
    if (slot.file && slot.loaded) worker.postMessage({ type: 'program', channel: slot.channel, bank: slot.bank, program: slot.program });
  });
  program.setMinimumWidth(170);
  sourceLine.addWidget(program, 2);
  const mixLine = horizontal(stack);
  const volumeLabel = label(`Volume ${slot.volume}%`, 'min-width: 86px; color: #344054; font-weight: 600;');
  mixLine.addWidget(volumeLabel);
  const volumeControl = slider(0, 100, slot.volume, value => {
    if (slot.syncingControls) return;
    slot.volume = value; volumeLabel.setText(slotVolumeText(value));
    sendSlotVolume(slot.channel, value);
  });
  volumeControl.setMinimumWidth(130);
  mixLine.addWidget(volumeControl);
  const reverb = slider(0, 100, slot.reverb, value => {
    if (slot.syncingControls) return;
    slot.reverb = value; worker.postMessage({ type: 'effects', channel: slot.channel, reverb: value, chorus: slot.chorus });
  });
  reverb.setMaximumWidth(110); mixLine.addWidget(label('Reverb', 'color: #65676b;')); mixLine.addWidget(reverb);
  const chorus = slider(0, 100, slot.chorus, value => {
    if (slot.syncingControls) return;
    slot.chorus = value; worker.postMessage({ type: 'effects', channel: slot.channel, reverb: slot.reverb, chorus: value });
  });
  chorus.setMaximumWidth(110); mixLine.addWidget(label('Chorus', 'color: #65676b;')); mixLine.addWidget(chorus);
  const test = button('C4', () => {
    if (!slot.loaded) {
      status.setText(`Carregue um SF2 na parte ${slot.channel + 1} antes de testar C4.`);
      return;
    }
    trackActiveNoteRoute(`slot-test:${slot.channel}`, [slot.channel], true);
    if (!sendDirectNotes([slot.channel], true, 60, 100)) worker.postMessage({ type: 'note-on', channel: slot.channel, note: 60, velocity: 100 });
    setTimeout(() => {
      trackActiveNoteRoute(`slot-test:${slot.channel}`, [slot.channel], false);
      if (!sendDirectNotes([slot.channel], false, 60)) worker.postMessage({ type: 'note-off', channel: slot.channel, note: 60 });
    }, 350);
  });
  setButtonIcon(test, 'note', 16);
  test.setEnabled(false);
  mixLine.addWidget(test);
  const midiLearn = button('MIDI Learn', () => { midiLearnChannel = slot.channel; status.setText(`MIDI Learn: mova um controle para associar ao volume da parte ${slot.channel + 1}.`); });
  setButtonIcon(midiLearn, 'midi', 16);
  mixLine.addWidget(midiLearn);
  const modulationLine = horizontal(stack);
  const modulation = new QCheckBox();
  modulation.setText('Permitir modulação neste slot');
  modulation.setChecked(slot.modulationEnabled);
  modulation.setEnabled(false);
  modulation.addEventListener('toggled', enabled => {
    if (slot.syncingModulation) return;
    slot.modulationEnabled = enabled;
    worker.postMessage({ type: 'modulation-enabled', channel: slot.channel, enabled });
  });
  modulationLine.addWidget(modulation);
  modulationLine.addStretch(1);
  modulationLine.addWidget(midiDevice);
  rows[slot.channel] = { container: row, name, instrumentIcon, midiDevice, bank, program, test, soundFontProgress, volumeControl, volumeLabel, reverb, chorus, midiLearn, modulation };
  rowLayout.addWidget(row);
  row.setVisible(true);
}
ensureSlotCount(COMPACT_UI ? DEFAULT_SLOT_COUNT : 1);
const systemSoundFont = ['/usr/share/sounds/sf2/FluidR3_GM.sf2', '/usr/share/soundfonts/default.sf2']
  .find(file => fs.existsSync(file));

const keyboard = new QWidget();
const keyboardKeyHeight = COMPACT_UI ? 58 : 115;
const keyboardLayout = new QBoxLayout(Direction.TopToBottom);
keyboard.setLayout(keyboardLayout);
keyboardLayout.setContentsMargins(12, 10, 12, 10);
keyboardLayout.setSpacing(7);
keyboard.setInlineStyle('background: #ffffff; border: 1px solid #e1e5eb; border-radius: 11px;');
keyboardLayout.addWidget(label('Teclado virtual', 'font-size: 13px; font-weight: 700; color: #344054;'));
const keybed = new QWidget();
keybed.setMinimumHeight(keyboardKeyHeight);
keybed.setFixedHeight(keyboardKeyHeight);
keybed.setInlineStyle('background: #ffffff;');
keyboardLayout.addWidget(keybed);

// Four compact octaves or five desktop octaves, with white keys spanning the bed and black keys
// positioned over their usual semitone boundaries.
const noteNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const blackPitchClasses = [1, 3, 6, 8, 10];
const whiteNotes = [];
const keyboardLowestNote = COMPACT_UI ? 36 : 36;
const keyboardHighestNote = COMPACT_UI ? 83 : 95;
for (let note = keyboardLowestNote; note <= keyboardHighestNote; note++) {
  if (!blackPitchClasses.includes(note % 12)) whiteNotes.push(note);
}
const whiteKeys = [];
const blackKeys = [];
const pianoKeyWidgets = new Map();
const pianoKeyStyles = new Map();
const activePianoNoteSources = new Map();
const pendingPianoVisualNotes = new Set();
let pianoVisualUpdateQueued = false;
function updatePianoKeyHighlight(note, active) {
  const widget = pianoKeyWidgets.get(note);
  const styles = pianoKeyStyles.get(note);
  if (widget && styles) widget.setInlineStyle(active ? styles.active : styles.idle, false);
}
function schedulePianoKeyHighlight(note) {
  if (!keyboard.isVisible()) return;
  pendingPianoVisualNotes.add(note);
  if (pianoVisualUpdateQueued) return;
  pianoVisualUpdateQueued = true;
  setImmediate(() => {
    pianoVisualUpdateQueued = false;
    for (const pendingNote of pendingPianoVisualNotes) {
      updatePianoKeyHighlight(pendingNote, Boolean(activePianoNoteSources.get(pendingNote)?.size));
    }
    pendingPianoVisualNotes.clear();
  });
}
function refreshPianoKeyHighlights() {
  for (const note of pianoKeyWidgets.keys()) {
    updatePianoKeyHighlight(note, Boolean(activePianoNoteSources.get(note)?.size));
  }
}
function setPianoNoteActive(note, source, active) {
  if (!pianoKeyStyles.has(note)) return;
  let sources = activePianoNoteSources.get(note);
  const wasActive = Boolean(sources?.size);
  if (active) {
    if (!sources) {
      sources = new Set();
      activePianoNoteSources.set(note, sources);
    }
    sources.add(source);
  } else if (sources) {
    sources.delete(source);
    if (!sources.size) activePianoNoteSources.delete(note);
  }
  const isActive = Boolean(activePianoNoteSources.get(note)?.size);
  if (wasActive !== isActive) schedulePianoKeyHighlight(note);
}
function clearPianoVisualNotes(sourcePrefix = '') {
  for (const [note, sources] of activePianoNoteSources) {
    for (const source of sources) {
      if (!sourcePrefix || source.startsWith(sourcePrefix)) sources.delete(source);
    }
    if (!sources.size) {
      activePianoNoteSources.delete(note);
      schedulePianoKeyHighlight(note);
    }
  }
}
function createPianoKey(note, isBlack) {
  const key = new QPushButton(keybed);
  key.setText('');
  key.setMinimumSize(0, 0);
  key.setToolTip(`${noteNames[note % 12]}${Math.floor(note / 12) - 1}`);
  const idleStyle = isBlack
    ? 'QPushButton { background-color: #17191e; border: 1px solid #08090c; border-radius: 0 0 3px 3px; padding: 0; } QPushButton:hover { background-color: #35465d; } QPushButton:pressed { background-color: #1874e8; }'
    : 'QPushButton { background-color: #ffffff; border: 1px solid #9ca3af; border-radius: 0 0 3px 3px; padding: 0; } QPushButton:hover { background-color: #eaf2ff; } QPushButton:pressed { background-color: #b9d6ff; }';
  const activeStyle = isBlack
    ? 'QPushButton { background-color: #1874e8; border: 1px solid #0b55bd; border-radius: 0 0 3px 3px; padding: 0; } QPushButton:hover, QPushButton:pressed { background-color: #0b55bd; }'
    : 'QPushButton { background-color: #9bc2ff; border: 1px solid #1874e8; border-radius: 0 0 3px 3px; padding: 0; } QPushButton:hover, QPushButton:pressed { background-color: #b9d6ff; }';
  key.setInlineStyle(idleStyle, false);
  pianoKeyWidgets.set(note, key);
  pianoKeyStyles.set(note, { idle: idleStyle, active: activeStyle });
  key.addEventListener('pressed', () => {
    const channels = slots.filter(slot => slot.loaded && slot.volume > 0).map(slot => slot.channel);
    activeKeyboardNoteRoutes.set(note, channels);
    trackActiveNoteRoute(`keyboard:${note}`, channels, true);
    if (!sendDirectNotes(channels, true, note, 100)) worker.postMessage({ type: 'note-on', source: 'keyboard', note, velocity: 100 });
    setPianoNoteActive(note, 'virtual-keyboard', true);
  });
  key.addEventListener('released', () => {
    const channels = activeKeyboardNoteRoutes.get(note) || [];
    activeKeyboardNoteRoutes.delete(note);
    trackActiveNoteRoute(`keyboard:${note}`, channels, false);
    if (!sendDirectNotes(channels, false, note)) worker.postMessage({ type: 'note-off', source: 'keyboard', note });
    setPianoNoteActive(note, 'virtual-keyboard', false);
  });
  return key;
}
whiteNotes.forEach(note => {
  whiteKeys.push({ note, widget: createPianoKey(note, false) });
});
whiteNotes.forEach((note, whiteIndex) => {
  const hasBlackAfter = whiteIndex < whiteNotes.length - 1 && blackPitchClasses.includes((note + 1) % 12);
  if (hasBlackAfter) blackKeys.push({ note: note + 1, whiteIndex, widget: createPianoKey(note + 1, true) });
});
function resizePiano(width = keybed.width()) {
  const actualWidth = Math.floor(width);
  if (actualWidth <= 0) return;

  const height = keyboardKeyHeight;
  const whiteWidth = actualWidth / whiteKeys.length;
  const blackWidth = whiteWidth * 0.62;
  const blackHeight = Math.round(height * 0.63);

  whiteKeys.forEach(({ widget }, index) => {
    const x1 = Math.round(index * whiteWidth);
    const x2 = Math.round((index + 1) * whiteWidth);
    widget.setGeometry(x1, 0, x2 - x1, height);
  });

  blackKeys.forEach(({ whiteIndex, widget }) => {
    const boundary = (whiteIndex + 1) * whiteWidth;
    const x = Math.round(boundary - blackWidth / 2);
    widget.setGeometry(x, 0, Math.round(blackWidth), blackHeight);
    widget.raise();
  });
}
keybed.addEventListener(WidgetEventTypes.Resize, () => resizePiano(keybed.width()), { afterDefault: true });
resizePiano(840);
addSlotButton = button(COMPACT_UI ? '' : '+ Adicionar slot', addSlot);
setButtonIcon(addSlotButton, 'add');
if (!COMPACT_UI) {
  const slotsToolbar = horizontal(mixerLayout);
  slotCountLabel = label('', 'font-size: 16px; font-weight: 700; color: #344054;');
  slotsToolbar.addWidget(slotCountLabel);
  slotsToolbar.addStretch(1);
  slotsToolbar.addWidget(addSlotButton);
}
updateSlotToolbar();
scroll.setMinimumHeight(COMPACT_UI ? 0 : 240);
mixerLayout.addWidget(scroll, 1);
midiPlayerLayout.insertWidget(1, keyboard);
keyboard.hide();

const tools = new QWidget();
const toolsLayout = new QBoxLayout(Direction.TopToBottom);
tools.setLayout(toolsLayout);
toolsLayout.setContentsMargins(0, 0, 0, 0);
toolsLayout.setSpacing(12);
sideLayout.addWidget(tools, 1);

function sectionPanel(parent, titleText, stretch = 0) {
  const panel = new QWidget();
  const panelLayout = new QBoxLayout(Direction.TopToBottom);
  panel.setLayout(panelLayout);
  panelLayout.setContentsMargins(11, 10, 11, 10);
  panelLayout.setSpacing(8);
  panel.setInlineStyle('background: #ffffff; border: 1px solid #e1e5eb; border-radius: 10px;');
  panelLayout.addWidget(label(titleText, 'font-size: 14px; font-weight: 700; color: #344054;'));
  parent.addWidget(panel, stretch);
  return panelLayout;
}

const scenePanelLayout = sectionPanel(toolsLayout, 'Cenas', 1);
const sceneName = new QLineEdit();
sceneName.setPlaceholderText('Nome da cena');
sceneName.setMinimumHeight(36);
sceneName.addEventListener('textChanged', () => {
  if (sceneNameButton) sceneNameButton.setText(sceneName.text() || 'Nome da cena');
});
scenePanelLayout.addWidget(sceneName);
const sceneSaveLine = horizontal(scenePanelLayout);
const saveSceneButton = button('Salvar cena', () => saveScene());
setButtonIcon(saveSceneButton, 'save');
sceneSaveLine.addWidget(saveSceneButton, 1);
const newSceneButton = button('Nova Cena', startNewScene);
setButtonIcon(newSceneButton, 'add');
sceneSaveLine.addWidget(newSceneButton, 1);
const scenePadLabel = label('Pads para trocar de cena', 'font-size: 12px; font-weight: 700; color: #475467;');
scenePanelLayout.addWidget(scenePadLabel);
const scenePadHost = new QWidget();
const scenePadLayout = new QBoxLayout(Direction.TopToBottom);
scenePadHost.setLayout(scenePadLayout);
scenePadLayout.setContentsMargins(0, 0, 0, 0);
scenePadLayout.setSpacing(5);
const scenePadArea = new QScrollArea();
scenePadArea.setWidget(scenePadHost);
scenePadArea.setWidgetResizable(true);
scenePadArea.setMinimumHeight(240);
scenePadArea.setInlineStyle('border: 0; background: transparent;');
scenePanelLayout.addWidget(scenePadArea, 1);
let scenePadRows = [];

let midiInputs = new Map();
let midi;
let midiPorts = [];
let fluidSynthMidiOutput = null;
let firstMidiNoteLogged = false;
const pendingFluidSynthVolumes = new Map();
let fluidSynthVolumeTimer = null;
const activeMidiNoteRoutes = new Map();
const activeKeyboardNoteRoutes = new Map();
let defaultMidiInputId = null;
let defaultMidiSelectedManually = false;
let refreshingMidiList = false;
let midiHotplugTimer = null;
let midiDeviceWatcher = null;
let pendingSceneMidiLearn = null;
const midiCcState = new Map();
const midiOpenErrors = new Map();
function closeFluidSynthMidiOutput() {
  const output = fluidSynthMidiOutput;
  fluidSynthMidiOutput = null;
  if (output) {
    try { output.closePort(); } catch (_) { /* The FluidSynth ALSA port may already be gone. */ }
  }
}
function openFluidSynthMidiOutput() {
  closeFluidSynthMidiOutput();
  try {
    if (!midi) midi = require('midi');
    const output = new midi.Output();
    const portIndex = Array.from({ length: output.getPortCount() }, (_, index) => index)
      .find(index => /SamNatSynth/i.test(output.getPortName(index)));
    if (portIndex === undefined) {
      output.closePort();
      writeAudioWorkerLog('ALSA MIDI OUTPUT: FluidSynth port SamNatSynth was not found; native engine fallback remains active.');
      status.setText('Porta MIDI direta do FluidSynth indisponível; usando o motor nativo.');
      return false;
    }
    output.openPort(portIndex, 'SamNat app MIDI output');
    fluidSynthMidiOutput = output;
    writeAudioWorkerLog(`ALSA MIDI OUTPUT: connected to ${output.getPortName(portIndex)}`);
    return true;
  } catch (error) {
    closeFluidSynthMidiOutput();
    writeAudioWorkerLog(`ALSA MIDI OUTPUT ERROR: ${error.message}`);
    status.setText(`Falha na conexão MIDI direta do FluidSynth; usando o motor nativo: ${error.message}`);
    return false;
  }
}
function sendFluidSynthMidi(bytes) {
  if (!fluidSynthMidiOutput) return false;
  try {
    fluidSynthMidiOutput.sendMessage(bytes);
    return true;
  } catch (error) {
    writeAudioWorkerLog(`ALSA MIDI SEND ERROR: ${error.message}`);
    closeFluidSynthMidiOutput();
    return false;
  }
}
function sendSlotVolume(channel, value) {
  if (!fluidSynthMidiOutput) {
    worker.postMessage({ type: 'volume', channel, value });
    return;
  }
  pendingFluidSynthVolumes.set(channel, Math.max(0, Math.min(100, Number(value))));
  if (fluidSynthVolumeTimer) return;
  fluidSynthVolumeTimer = setTimeout(() => {
    fluidSynthVolumeTimer = null;
    const updates = [...pendingFluidSynthVolumes];
    pendingFluidSynthVolumes.clear();
    for (const [targetChannel, targetValue] of updates) {
      worker.postMessage({ type: 'volume', channel: targetChannel, value: targetValue });
    }
  }, 32);
}
function trackActiveNoteRoute(key, channels, active) {
  worker.postMessage({ type: 'active-note-route', key, channels, active });
}
function sendDirectNotes(channels, on, note, velocity = 100) {
  if (!fluidSynthMidiOutput) return false;
  for (const channel of channels) {
    const sent = sendFluidSynthMidi([on ? 0x90 | channel : 0x80 | channel, note, on ? velocity : 0]);
    if (!sent) return false;
  }
  return true;
}
midiList.addEventListener('currentIndexChanged', index => {
  if (refreshingMidiList) return;
  const port = midiPorts[index];
  if (!port || !midiInputs.has(port.id)) return;
  defaultMidiInputId = port.id;
  defaultMidiSelectedManually = true;
  updateSlotMidiButtons();
});
function isMidiThrough(name) {
  return /\bmidi[\s_-]*(?:through|thru)\b/i.test(name);
}
function getMidiPorts() {
  if (!midi) midi = require('midi');
  const probe = new midi.Input();
  try {
    const occurrences = new Map();
    const ports = Array.from({ length: probe.getPortCount() }, (_, index) => {
      const name = probe.getPortName(index);
      const occurrence = occurrences.get(name) || 0;
      occurrences.set(name, occurrence + 1);
      return { id: `${name}\u0000${occurrence}`, name, index };
    });
    return [...ports.filter(port => !isMidiThrough(port.name)), ...ports.filter(port => isMidiThrough(port.name))];
  } finally {
    probe.closePort();
  }
}
function closeMidiInput(id) {
  const connection = midiInputs.get(id);
  if (connection) {
    clearPianoVisualNotes(`midi:${id}:`);
    const routePrefix = `${id}\u0000`;
    for (const [key, channels] of activeMidiNoteRoutes) {
      if (!key.startsWith(routePrefix)) continue;
      const parts = key.split('\u0000');
      const midiChannel = Number(parts[1]);
      const note = Number(parts[2]);
      trackActiveNoteRoute(key, channels, false);
      if (Number.isInteger(note) && !sendDirectNotes(channels, false, note)) {
        worker.postMessage({ type: 'note-off', source: 'midi', inputId: id, channel: midiChannel % CHANNELS, note });
      }
      activeMidiNoteRoutes.delete(key);
    }
    try { connection.input.closePort(); } catch (_) { /* The ALSA port may already have disappeared. */ }
    midiInputs.delete(id);
  }
}
function closeAllMidiInputs() {
  for (const id of [...midiInputs.keys()]) closeMidiInput(id);
  defaultMidiInputId = null;
  defaultMidiSelectedManually = false;
}
function slotMidiInputId(slot) {
  return slot.controllerId || defaultMidiInputId;
}
function updateSlotMidiButtons() {
  rows.forEach((row, channel) => {
    const slot = slotCache[channel];
    if (!row || !slot) return;
    const id = slotMidiInputId(slot);
    const connection = id ? midiInputs.get(id) : null;
    const savedName = slot.controllerId ? slot.controllerName : '';
    const name = connection?.name || savedName || 'Aguardando controlador';
    const shortName = name.length > 15 ? `${name.slice(0, 13)}…` : name;
    row.midiDevice.setText(`MIDI · ${shortName}`);
    row.midiDevice.setToolTip(slot.controllerId
      ? `${connection ? 'Controlador deste slot' : 'Controlador desconectado'}: ${name}. Clique para trocar.`
      : `${connection ? 'Controlador padrão para este slot' : 'Nenhum controlador conectado'}. Clique para escolher um controlador específico.`);
  });
}
function openSlotMidiDialog(slot) {
  const dialog = COMPACT_UI ? new QWidget(central) : new QDialog(window);
  if (COMPACT_UI) {
    dialog.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8;');
    dialog.samnatDisposable = true;
    dialog.hide();
  }
  dialog.setWindowTitle(`Controlador MIDI · parte ${slot.channel + 1}`);
  dialog.setMinimumWidth(390);
  const dialogLayout = new QBoxLayout(Direction.TopToBottom);
  dialogLayout.setContentsMargins(COMPACT_UI ? 4 : 18, COMPACT_UI ? 4 : 16, COMPACT_UI ? 4 : 18, COMPACT_UI ? 4 : 16);
  dialogLayout.setSpacing(12);
  dialog.setLayout(dialogLayout);
  dialogLayout.addWidget(label('Escolha qual controlador toca este slot.', 'font-size: 14px; font-weight: 600; color: #344054;'));
  const choices = [{ id: null, name: 'Padrão · primeiro controlador conectado' }, ...midiPorts
    .filter(port => midiInputs.has(port.id))
    .map(port => ({ id: port.id, name: port.name }))];
  const selector = createMidiNavigableSelect();
  selector.setMinimumHeight(COMPACT_UI ? 51 : 38);
  choices.forEach(choice => selector.addItem(undefined, choice.name));
  const selectedIndex = choices.findIndex(choice => choice.id === (slot.controllerId || null));
  selector.setCurrentIndex(selectedIndex >= 0 ? selectedIndex : 0);
  dialogLayout.addWidget(selector);
  const actions = new QWidget();
  const actionsLayout = new QBoxLayout(Direction.LeftToRight);
  actionsLayout.setContentsMargins(0, 0, 0, 0);
  actionsLayout.setSpacing(8);
  actions.setLayout(actionsLayout);
  const cancel = button('Cancelar', () => COMPACT_UI ? closeCompactPanel(dialog) : dialog.reject());
  const apply = button('Aplicar', () => {
    if (COMPACT_UI) { applyChoice(); closeCompactPanel(dialog); }
    else dialog.accept();
  });
  if (COMPACT_UI) {
    cancel.setMinimumHeight(70);
    apply.setMinimumHeight(70);
  }
  setButtonIcon(cancel, 'close', 16);
  setButtonIcon(apply, 'check', 16);
  actionsLayout.addWidget(cancel, 1);
  actionsLayout.addWidget(apply, 1);
  dialogLayout.addWidget(actions);
  function applyChoice() {
  const choice = choices[selector.currentIndex()] || choices[0];
  slot.controllerId = choice.id;
  slot.controllerName = choice.id ? choice.name : '';
  updateSlotMidiButtons();
  status.setText(choice.id
    ? `Parte ${slot.channel + 1} controlada por “${choice.name}”.`
    : `Parte ${slot.channel + 1} seguirá o controlador padrão.`);
  }
  if (COMPACT_UI) showCompactPanel(dialog);
  else {
    dialog.addEventListener('accepted', applyChoice);
    keepDialogUntilFinished(dialog);
    showDialog(dialog);
  }
}
function refreshMidi(silent = false) {
  try {
    const previousConnectionCount = midiInputs.size;
    const previousDefaultInputId = defaultMidiInputId;
    const ports = getMidiPorts();
    const portsChanged = ports.length !== midiPorts.length || ports.some((port, index) => {
      const previous = midiPorts[index];
      return !previous || port.id !== previous.id || port.name !== previous.name || port.index !== previous.index;
    });
    const availableIds = new Set(ports.map(port => port.id));
    for (const id of [...midiInputs.keys()]) {
      if (!availableIds.has(id)) closeMidiInput(id);
    }
    for (const id of [...midiOpenErrors.keys()]) if (!availableIds.has(id)) midiOpenErrors.delete(id);
    midiPorts = ports;
    if (portsChanged) {
      refreshingMidiList = true;
      midiList.clear();
      ports.forEach(port => midiList.addItem(undefined, port.name));
    }
    for (const port of ports) {
      if (midiInputs.has(port.id)) continue;
      let input = null;
      try {
        if (!midi) midi = require('midi');
        input = new midi.Input();
        input.on('message', (_delta, bytes) => handleMidiMessage(port.id, bytes));
        input.openPort(port.index);
        midiInputs.set(port.id, { input, name: port.name });
        midiOpenErrors.delete(port.id);
      } catch (error) {
        try { input?.closePort(); } catch (_) { /* Failed MIDI open. */ }
        if (midiOpenErrors.get(port.id) !== error.message) {
          status.setText(`Não foi possível abrir o controlador “${port.name}”: ${error.message}`);
          midiOpenErrors.set(port.id, error.message);
        }
      }
    }
    if (!midiInputs.has(defaultMidiInputId)) {
      defaultMidiSelectedManually = false;
      defaultMidiInputId = ports.find(port => midiInputs.has(port.id))?.id || null;
    } else if (!defaultMidiSelectedManually && isMidiThrough(midiInputs.get(defaultMidiInputId).name)) {
      const preferred = ports.find(port => !isMidiThrough(port.name) && midiInputs.has(port.id));
      if (preferred) defaultMidiInputId = preferred.id;
    }
    const defaultIndex = ports.findIndex(port => port.id === defaultMidiInputId);
    if (defaultIndex >= 0 && midiList.currentIndex() !== defaultIndex) {
      refreshingMidiList = true;
      midiList.setCurrentIndex(defaultIndex);
    }
    if (portsChanged || defaultMidiInputId !== previousDefaultInputId || midiInputs.size !== previousConnectionCount) {
      refreshingMidiList = true;
      updateSlotMidiButtons();
    }
    refreshingMidiList = false;
    if (!ports.length) {
      if (!silent || previousConnectionCount) status.setText('MIDI pronto; aguardando controlador. Entradas novas conectarão automaticamente.');
      return;
    }
    if (!silent) {
      status.setText(`${midiInputs.size}/${ports.length} controlador(es) MIDI conectado(s). Padrão: ${midiInputs.get(defaultMidiInputId)?.name || 'nenhum'}.`);
    }
  } catch (error) {
    refreshingMidiList = false;
    if (!silent) status.setText(`Falha ao carregar MIDI: ${error.message}`);
  }
}
function watchMidiDevices() {
  if (process.platform !== 'linux') return;
  // Re-enumerate only on ALSA device changes. Scanning creates native MIDI
  // handles synchronously, so keep it out of the normal playback loop.
  const scheduleRefresh = () => {
    clearTimeout(midiHotplugTimer);
    midiHotplugTimer = setTimeout(() => refreshMidi(true), 350);
  };
  try {
    midiDeviceWatcher = fs.watch('/dev/snd', (event, name) => {
      if (event === 'rename' && (!name || /^(midiC|controlC)/.test(name))) scheduleRefresh();
    });
    midiDeviceWatcher.on('error', () => {
      midiDeviceWatcher.close();
      scheduleRefresh();
    });
  } catch (_) {
    scheduleRefresh();
  }
}
function midiTriggerLabel(trigger) {
  if (!trigger) return 'MIDI Learn';
  const source = trigger.type === 'note' ? `Nota ${trigger.data1}` : `CC ${trigger.data1}`;
  return `${source} · CH ${trigger.channel + 1}${trigger.inputName ? ` · ${trigger.inputName}` : ''}`;
}
function startSceneMidiLearn(sceneName) {
  if (!midiInputs.size) {
    status.setText('Conecte o controlador MIDI antes de associar um pad à cena.');
    return;
  }
  pendingSceneMidiLearn = sceneName;
  status.setText(`MIDI Learn para “${sceneName}”: toque um pad ou mova o controle que deseja associar.`);
}
function saveSceneMidiTrigger(sceneName, trigger) {
  const scenes = readScenes();
  const scene = scenes.find(item => item.name === sceneName);
  if (!scene) {
    pendingSceneMidiLearn = null;
    status.setText(`A cena “${sceneName}” não existe mais.`);
    return;
  }
  const conflict = scenes.find(item => item.name !== sceneName && item.midiTrigger &&
    item.midiTrigger.type === trigger.type && item.midiTrigger.channel === trigger.channel &&
    item.midiTrigger.data1 === trigger.data1 && item.midiTrigger.inputId === trigger.inputId);
  if (conflict) {
    status.setText(`Esse pad já aciona “${conflict.name}”. Escolha outro pad para “${sceneName}”.`);
    return;
  }
  scene.midiTrigger = trigger;
  writeScenes(scenes);
  pendingSceneMidiLearn = null;
  refreshScenes(sceneName);
  status.setText(`Pad MIDI associado à cena “${sceneName}”: ${midiTriggerLabel(trigger)}.`);
}
function findSceneForMidiTrigger(type, channel, data1, inputId) {
  return readScenes().find(scene => scene.midiTrigger && scene.midiTrigger.type === type &&
    scene.midiTrigger.channel === channel && scene.midiTrigger.data1 === data1 &&
    (!scene.midiTrigger.inputId || scene.midiTrigger.inputId === inputId));
}
function handleSceneMidiEvent(command, channel, data1, value, inputId) {
  // CC 10 belongs to DATA-knob navigation and must never launch or learn a scene.
  if (command === 0xb0 && data1 === MIDI_SELECT_NAV_CC) return false;
  const learningType = command === 0x90 && value > 0 ? 'note' : command === 0xb0 ? 'cc' : null;
  if (pendingSceneMidiLearn && learningType) {
    saveSceneMidiTrigger(pendingSceneMidiLearn, {
      type: learningType, channel, data1, inputId,
      inputName: midiInputs.get(inputId)?.name || ''
    });
    return true;
  }
  if (command === 0x90 && value > 0) {
    const scene = findSceneForMidiTrigger('note', channel, data1, inputId);
    if (scene) {
      loadSceneByName(scene.name);
      return true;
    }
  }
  if (command === 0x80 || (command === 0x90 && value === 0)) {
    return Boolean(findSceneForMidiTrigger('note', channel, data1, inputId));
  }
  if (command === 0xb0) {
    const key = `${inputId}:${channel}:${data1}`;
    const previousValue = midiCcState.get(key) ?? 0;
    midiCcState.set(key, value);
    if (previousValue === 0 && value > 0) {
      const scene = findSceneForMidiTrigger('cc', channel, data1, inputId);
      if (scene) {
        loadSceneByName(scene.name);
        return true;
      }
    }
  }
  return false;
}
function routedSlotsForMidi(inputId, midiChannel) {
  return slots.filter(slot => slotMidiInputId(slot) === inputId &&
    (midiRouting.currentIndex() === 0 || slot.channel === midiChannel % CHANNELS));
}
function handleMidiMessage(inputId, bytes) {
  if (!bytes || bytes.length < 2) return;
  const command = bytes[0] & 0xf0;
  const note = bytes[1];
  const value = bytes[2] || 0;
  const midiChannel = bytes[0] & 0x0f;
  // Master gain belongs to the whole engine, independent of scene and slot routing.
  if (command === 0xb0) {
    if (bytes.length < 3 || note > 127 || value > 127) return;
    if (handleMasterGainCC(inputId, midiChannel, note, value)) return;
  }
  if (clearingScene) return;
  if (command === 0x80 || command === 0x90) flashMidiActivity();
  if (command === 0xb0 && navigateActiveSelectFromMidi(inputId, midiChannel, note, value)) return;
  if (handleSceneMidiEvent(command, midiChannel, note, value, inputId)) return;
  const channel = midiChannel % CHANNELS;
  const targetSlots = routedSlotsForMidi(inputId, midiChannel);
  const channels = targetSlots.filter(slot => slot.loaded && slot.volume > 0).map(slot => slot.channel);
  const visualSource = `midi:${inputId}:${midiChannel}`;
  if (command === 0x90 && value > 0) {
    const latencyProbe = monitoringActive && latencyMeterAvailable && !pendingNoteLatencyProbe
      ? { id: String(++noteLatencyProbeId), startedAtNs: process.hrtime.bigint().toString() }
      : undefined;
    if (latencyProbe) {
      const timer = setTimeout(() => {
        if (pendingNoteLatencyProbe?.id === latencyProbe.id) pendingNoteLatencyProbe = null;
      }, 3000);
      pendingNoteLatencyProbe = { id: latencyProbe.id, timer };
    }
    const routeKey = `${inputId}\u0000${midiChannel}\u0000${note}`;
    activeMidiNoteRoutes.set(routeKey, channels);
    trackActiveNoteRoute(routeKey, channels, true);
    if (sendDirectNotes(channels, true, note, value)) {
      if (latencyProbe) worker.postMessage({ type: 'latency-probe', probe: latencyProbe });
    } else {
      worker.postMessage({ type: 'note-on', source: 'midi', route: 'slots', inputId, channel, channels, note, velocity: value, latencyProbe });
    }
    if (!firstMidiNoteLogged && channels.length) {
      firstMidiNoteLogged = true;
      picoreStartupLog('primeira nota MIDI encaminhada a um timbre ativo');
    }
    if (targetSlots.length) setPianoNoteActive(note, visualSource, true);
  } else if (command === 0x80 || (command === 0x90 && value === 0)) {
    const routeKey = `${inputId}\u0000${midiChannel}\u0000${note}`;
    const noteChannels = activeMidiNoteRoutes.get(routeKey) || channels;
    activeMidiNoteRoutes.delete(routeKey);
    trackActiveNoteRoute(routeKey, noteChannels, false);
    if (!sendDirectNotes(noteChannels, false, note)) worker.postMessage({ type: 'note-off', source: 'midi', inputId, channel, note });
    setPianoNoteActive(note, visualSource, false);
  } else if (command === 0xb0) {
    const learningSlot = midiLearnChannel === null ? null : slots[midiLearnChannel];
    if (bytes[1] === 64) {
      if (!channels.every(targetChannel => sendFluidSynthMidi([0xB0 | targetChannel, 64, value]))) {
        worker.postMessage({ type: 'control', channels, controller: 64, value });
      }
    } else if (bytes[1] === 1) {
      const controlChannels = targetSlots.filter(slot => slot.loaded && slot.modulationEnabled).map(slot => slot.channel);
      if (controlChannels.length) worker.postMessage({ type: 'control', channels: controlChannels, controller: bytes[1], value });
    }
    if (learningSlot && slotMidiInputId(learningSlot) === inputId) {
      learningSlot.midiVolumeCC = bytes[1];
      status.setText(`CC ${bytes[1]} associado ao volume da parte ${midiLearnChannel + 1}.`);
      midiLearnChannel = null;
    } else {
      targetSlots.filter(slot => slot.midiVolumeCC === bytes[1]).forEach(slot => {
        slot.volume = Math.round(value * 100 / 127);
        rows[slot.channel].volumeControl.setValue(slot.volume);
        rows[slot.channel].volumeLabel.setText(slotVolumeText(slot.volume));
      });
    }
  } else if (command === 0xe0) {
    const bend = bytes[1] | (value << 7);
    if (channels.length && !channels.every(targetChannel =>
      sendFluidSynthMidi([0xE0 | targetChannel, bend & 0x7f, (bend >> 7) & 0x7f]))) {
      worker.postMessage({ type: 'pitch-bend', channels, value: bend });
    }
  }
}
function connectMidi(silent = false) {
  const port = midiPorts[midiList.currentIndex()];
  if (!port || !midiInputs.has(port.id)) {
    if (!silent) status.setText('Selecione um controlador MIDI conectado.');
    return;
  }
  defaultMidiInputId = port.id;
  defaultMidiSelectedManually = true;
  updateSlotMidiButtons();
  status.setText(`Controlador padrão: ${port.name}. As entradas MIDI detectadas permanecem conectadas.`);
}

function readScenes() {
  try {
    const scenes = JSON.parse(fs.readFileSync(SCENE_FILE, 'utf8'));
    if (!Array.isArray(scenes)) return [];
    let removedReservedTrigger = false;
    for (const scene of scenes) {
      const trigger = scene?.midiTrigger;
      if (trigger?.type?.toLowerCase() === 'cc' && Number(trigger.data1) === MIDI_SELECT_NAV_CC) {
        scene.midiTrigger = null;
        removedReservedTrigger = true;
      }
    }
    if (removedReservedTrigger) writeScenes(scenes);
    return scenes;
  } catch (_) { return []; }
}
function resolveBundledSoundFont(relativePath) {
  const candidates = [path.join(SF_DIR, relativePath), path.join(__dirname, '..', 'soundfonts', relativePath)];
  return candidates.find(file => fs.existsSync(file)) || candidates[0];
}
function makeDefaultScene(limit = DEFAULT_SLOT_COUNT) {
  const definitions = [
    ['Pianos/k-pc88.sf2', 0, 0],
    ['Pads/General_Montage_Pads_Warm.sf2', 0, 89],
    ['Strings e Brass/General_Montage_Strings_Section.sf2', 0, 48],
    ['Organs/General_Montage_Organs_Drawbar.sf2', 0, 16],
    ['Pianos/General_Montage_DX7.sf2', 0, 5],
    ['Synths/General_Montage_Leads.sf2', 0, 81],
    ['General_Montage_Bells.sf2', 0, 6],
    ['Bells e FX/General_Montage_FX.sf2', 0, 96]
  ];
  const availableDefinitions = definitions.filter(([relativePath]) =>
    fs.existsSync(resolveBundledSoundFont(relativePath))
  );
  const sceneDefinitions = (availableDefinitions.length ? availableDefinitions : definitions).slice(0, limit);
  return {
    name: DEFAULT_SCENE_NAME,
    midiTrigger: null,
    slotCount: sceneDefinitions.length,
    slots: sceneDefinitions.map(([relativePath, bank, program], channel) => ({
      channel,
      file: resolveBundledSoundFont(relativePath),
      bank,
      program,
      volume: channel === 0 ? 100 : 0,
      reverb: 0,
      chorus: 0,
      modulationEnabled: false,
      midiVolumeCC: defaultSlotVolumeCC(channel),
      controllerId: null,
      controllerName: ''
    }))
  };
}
function sceneForPlayback(name) {
  const scene = readScenes().find(item => item.name === name);
  // Earlier piCore installs persisted all four factory parts in scenes.json.
  // Adapt that preset in memory only. A customized fourth part must survive.
  if (COMPACT_UI && name === DEFAULT_SCENE_NAME && scene?.slotCount === 4 &&
      require('util').isDeepStrictEqual(scene.slots, makeDefaultScene(4).slots)) {
    return { ...scene, slotCount: DEFAULT_SLOT_COUNT, slots: scene.slots.slice(0, DEFAULT_SLOT_COUNT) };
  }
  return scene;
}
function ensureDefaultScene() {
  const scenes = readScenes();
  if (scenes.some(scene => scene.name === DEFAULT_SCENE_NAME)) return;
  scenes.unshift(makeDefaultScene());
  writeScenes(scenes);
}
function refreshScenePads(scenes) {
  scenePadRows.forEach(row => {
    scenePadLayout.removeWidget(row);
    row.hide();
    row.deleteLater();
  });
  scenePadRows = [];
  scenes.forEach(scene => {
    const row = new QWidget();
    const rowLayout = new QBoxLayout(Direction.LeftToRight);
    row.setLayout(rowLayout);
    rowLayout.setContentsMargins(0, 0, 0, 0);
    rowLayout.setSpacing(4);
    const launch = button(scene.name, () => loadSceneByName(scene.name));
    setButtonIcon(launch, 'play', 16);
    launch.setMinimumHeight(COMPACT_UI ? 44 : 42);
    launch.setInlineStyle('padding: 8px 10px; border: 1px solid #b8c9e2; border-radius: 8px; background: #edf4ff; color: #174ea6; font-weight: 700;');
    const learn = button(midiTriggerLabel(scene.midiTrigger), () => startSceneMidiLearn(scene.name));
    setButtonIcon(learn, 'midi', 14);
    learn.setMinimumWidth(110);
    learn.setMaximumWidth(142);
    learn.setMinimumHeight(COMPACT_UI ? 44 : 42);
    learn.setInlineStyle(scene.midiTrigger
      ? 'padding: 6px 8px; border: 1px solid #c9b6e4; border-radius: 8px; background: #f4edff; color: #6236a0; font-size: 10px; font-weight: 700;'
      : 'padding: 6px 8px; border: 1px solid #d8dee8; border-radius: 8px; background: #ffffff; color: #475467; font-size: 10px; font-weight: 600;');
    rowLayout.addWidget(launch, 1);
    rowLayout.addWidget(learn);
    const remove = button('', () => deleteSceneByName(scene.name));
    setButtonIcon(remove, 'trash', 14);
    remove.setFixedSize(COMPACT_UI ? 42 : 36, COMPACT_UI ? 44 : 42);
    remove.setToolTip(`Excluir a cena ${scene.name}`);
    rowLayout.addWidget(remove);
    scenePadLayout.addWidget(row);
    scenePadRows.push(row);
  });
  scenePadHost.adjustSize();
  scenePadArea.setVisible(scenes.length > 0);
}
function refreshScenes(selectName) {
  const scenes = readScenes();
  refreshScenePads(scenes);
}
function writeScenes(scenes) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(SCENE_FILE, JSON.stringify(scenes, null, 2)); }
function resetSceneUi() {
  midiLearnChannel = null;
  ensureSlotCount(COMPACT_UI ? DEFAULT_SLOT_COUNT : 1);
  slots.forEach(resetSlotUi);
  updateSlotMidiButtons();
  sceneName.setText('');
}
function beginSceneOperation(operation, message) {
  if (clearingScene) return;
  pendingStartupBanks.length = 0;
  loadingStartupBank = null;
  clearPianoVisualNotes();
  activeMidiNoteRoutes.clear();
  activeKeyboardNoteRoutes.clear();
  pendingSceneMidiLearn = null;
  midiLearnChannel = null;
  sceneOperation = operation;
  clearingScene = true;
  newSceneButton.setEnabled(false);
  updateSlotToolbar();
  status.setText(message);
  if (startupDialogReleased) window.setEnabled(false);
  worker.postMessage({ type: 'clear-all' });
}
function startNewScene() {
  if (COMPACT_UI && sceneDialog) closeCompactPanel(sceneDialog);
  beginSceneOperation({ kind: 'new' }, 'Limpando os SoundFonts e preparando uma nova cena...');
}
function saveScene() {
  const name = sceneName.text().trim(); if (!name) { status.setText('Informe um nome para a cena.'); return; }
  const scenes = readScenes();
  const existing = scenes.findIndex(scene => scene.name === name);
  const data = {
    name,
    midiTrigger: existing >= 0 ? scenes[existing].midiTrigger || null : null,
    slotCount: slots.length,
    slots: slots.map(({ channel, file, bank, program, volume, reverb, chorus, modulationEnabled, midiVolumeCC, controllerId, controllerName }) => ({
      channel, file, bank, program, volume, reverb, chorus, modulationEnabled, midiVolumeCC, controllerId, controllerName
    }))
  };
  if (existing < 0) scenes.push(data); else scenes[existing] = data;
  writeScenes(scenes); refreshScenes(name); status.setText(`Cena “${name}” salva.`);
  if (COMPACT_UI && existing < 0 && sceneDialog) closeCompactPanel(sceneDialog);
}
function loadSceneByName(name) {
  if (clearingScene) return;
  const scene = sceneForPlayback(name);
  if (!scene) {
    status.setText(`A cena “${name}” não foi encontrada.`);
    refreshScenes();
    return;
  }
  beginSceneOperation({ kind: 'load', scene }, `Descarregando timbres anteriores para abrir a cena “${scene.name}”...`);
}
function applyScene(scene, initial = false) {
  const storedSlots = Array.isArray(scene.slots) ? scene.slots.slice(0, SLOT_LIMIT) : [];
  let slotCount = Number.isInteger(scene.slotCount)
    ? Math.max(1, Math.min(SLOT_LIMIT, scene.slotCount))
    : storedSlots.length;
  if (!Number.isInteger(scene.slotCount)) {
    while (slotCount > 0 && !storedSlots[slotCount - 1]?.file) slotCount--;
    slotCount = Math.max(1, slotCount);
  }
  const savedSlots = storedSlots.slice(0, slotCount);
  ensureSlotCount(Math.max(1, savedSlots.length));
  let missingFiles = 0;
  slots.forEach((slot, index) => {
    const saved = savedSlots[index] || {};
    Object.assign(slot, makeSlotState(index), saved, {
      channel: index,
      loaded: false,
      programs: [],
      modulationEnabled: Boolean(saved.modulationEnabled)
    });
    slot.bank = Number.isInteger(slot.bank) && slot.bank >= 0 ? slot.bank : 0;
    slot.program = Number.isInteger(slot.program) && slot.program >= 0 ? slot.program : 0;
    slot.volume = Number.isFinite(slot.volume) ? Math.max(0, Math.min(100, slot.volume)) : 85;
    slot.reverb = Number.isFinite(slot.reverb) ? Math.max(0, Math.min(100, slot.reverb)) : 0;
    slot.chorus = Number.isFinite(slot.chorus) ? Math.max(0, Math.min(100, slot.chorus)) : 0;
    if (saved.midiVolumeCC == null) slot.midiVolumeCC = defaultSlotVolumeCC(index);
    slot.controllerId = typeof slot.controllerId === 'string' ? slot.controllerId : null;
    slot.controllerName = typeof slot.controllerName === 'string' ? slot.controllerName : '';

    const row = rows[index];
    slot.syncingPreset = true;
    row.bank.setText(String(slot.bank));
    row.test.setEnabled(false);
    setSlotName(row, slot.file ? path.basename(slot.file) : 'Sem SF2');
    setSlotInstrumentIcon(slot);
    row.soundFontProgress.setValue(0);
    row.soundFontProgress.setFormat('Timbre na memória · 0%');
    row.soundFontProgress.setVisible(false);
    setProgramOptions(slot, [], slot.bank, slot.program, slot.file ? 'Lendo presets...' : 'Sem presets');
    slot.syncingControls = true;
    row.volumeControl.setValue(slot.volume); row.volumeLabel.setText(slotVolumeText(slot.volume));
    row.reverb.setValue(slot.reverb); row.chorus.setValue(slot.chorus);
    slot.syncingControls = false;
    slot.syncingModulation = true;
    row.modulation.setChecked(slot.modulationEnabled);
    row.modulation.setEnabled(audioReady && Boolean(slot.file));
    slot.syncingModulation = false;
    slot.syncingPreset = false;

    worker.postMessage({ type: 'modulation-enabled', channel: index, enabled: slot.modulationEnabled });
    if (slot.file && fs.existsSync(slot.file)) {
      const request = { type: 'load-soundfont', channel: index, file: slot.file, bank: slot.bank, program: slot.program };
      if (initial) worker.postMessage({ type: 'volume-state', channel: index, value: slot.volume });
      if (initial && !startupExpectedChannels.has(index)) {
        pendingStartupBanks.push(request);
      } else {
        beginSoundFontProgress(index);
        worker.postMessage(request);
      }
    } else if (slot.file) {
      missingFiles++;
      setSlotName(row, `${path.basename(slot.file)} · arquivo ausente`);
    }
    worker.postMessage({ type: 'volume', channel: index, value: slot.volume });
    worker.postMessage({ type: 'effects', channel: index, reverb: slot.reverb, chorus: slot.chorus });
  });
  updateSlotMidiButtons();
  status.setText(missingFiles
    ? `Cena “${scene.name}” carregada; ${missingFiles} arquivo(s) SF2 não encontrado(s).`
    : `Cena “${scene.name}” carregada com ${slots.length} parte(s).`);
}
function deleteSceneByName(name) {
  const scenes = readScenes();
  const index = scenes.findIndex(scene => scene.name === name);
  if (index < 0) return;
  if (pendingSceneMidiLearn === name) pendingSceneMidiLearn = null;
  scenes.splice(index, 1); writeScenes(scenes); refreshScenes(); status.setText(`Cena “${name}” removida.`);
}

let touchCalibrationActive = false;
const touchRequestPath = '/tmp/samnat-touch-calibration-request';
const touchResponsePath = '/tmp/samnat-touch-calibration-response';
const touchActivePath = '/tmp/samnat-touch-calibration-active';

function startTouchCalibration() {
  if (touchCalibrationActive) return;
  const destination = process.env.SAMNAT_TOUCH_CALIBRATION_FILE;
  const logDir = process.env.SAMNAT_TOUCH_LOG_DIR;
  if (!fs.existsSync('/tmp/samnat-touch-bridge-ready') || !destination || !logDir) {
    status.setText('A ponte de touch não está disponível para calibração.'); return;
  }
  const width = central.width(), height = central.height();
  if (width < 200 || height < 200 || !screenSize || width !== screenSize.width() || height !== screenSize.height()) {
    status.setText('A janela precisa ocupar a tela inteira para calibrar.'); return;
  }
  let logFile, bounds;
  try {
    const ready = fs.readFileSync('/tmp/samnat-touch-bridge-ready', 'utf8').trim().split(/\s+/).map(Number);
    if (ready.length !== 5 || !ready.every(Number.isFinite) || ready[1] >= ready[2] || ready[3] >= ready[4])
      throw new Error('A ponte não informou os limites dos eixos.');
    bounds = { minX: ready[1], maxX: ready[2], minY: ready[3], maxY: ready[4] };
    fs.mkdirSync(logDir, { recursive: true });
    logFile = path.join(logDir, `touch-calibration-${Date.now()}-${process.pid}.jsonl`);
    fs.writeFileSync(logFile, JSON.stringify({ event: 'start', time: new Date().toISOString(), width, height, bounds }) + '\n', { flag: 'wx' });
    fs.writeFileSync(touchActivePath, `${process.pid}\n`);
    if (process.env.SAMNAT_TOUCH_START_MARKER) {
      try { fs.unlinkSync(process.env.SAMNAT_TOUCH_START_MARKER); } catch (_) { /* optional one-shot marker */ }
    }
  } catch (error) { status.setText(`Não foi possível iniciar calibração: ${error.message}`); return; }
  touchCalibrationActive = true;
  const panel = new QWidget(central);
  panel.setGeometry(0, 0, width, height);
  panel.setInlineStyle('background: #101820; color: #ffffff;');
  const instructions = new QLabel(panel);
  instructions.setGeometry(4, 3, width - 8, 38);
  instructions.setInlineStyle(`background: #101820; color: white; font-size: ${COMPACT_UI ? 16 : 13}px; font-weight: bold;`);
  const marker = new QLabel(panel);
  marker.setInlineStyle('background: transparent; border: 2px solid #ffdc35; border-radius: 14px;');
  const markerCenter = new QLabel(marker);
  markerCenter.setGeometry(10, 10, 4, 4);
  markerCenter.setInlineStyle('background: #ff3838; border: 1px solid #ffffff; border-radius: 3px;');
  panel.show(); panel.raise();
  // Nine fitting points cover edges and center. Four separate points test the result.
  const targets = [];
  for (const fy of [0.22, 0.52, 0.82]) for (const fx of [0.08, 0.5, 0.92])
    targets.push({ x: Math.round((width - 1) * fx), y: Math.round((height - 1) * fy), phase: 'fit' });
  for (const [fx, fy] of [[0.27, 0.32], [0.73, 0.32], [0.27, 0.72], [0.73, 0.72]])
    targets.push({ x: Math.round((width - 1) * fx), y: Math.round((height - 1) * fy), phase: 'validate' });
  let index = 0, poll = null, delay = null, timeout = null, cancelShortcut = null;
  const samples = [];
  const validationAttempts = new Map();
  const log = entry => fs.appendFileSync(logFile, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n');
  const cleanup = () => {
    clearInterval(poll); clearTimeout(delay); clearTimeout(timeout);
    for (const file of [touchActivePath, touchRequestPath, touchResponsePath]) { try { fs.unlinkSync(file); } catch (_) {} }
    if (cancelShortcut) { cancelShortcut.setEnabled(false); cancelShortcut.deleteLater(); }
    panel.hide(); panel.deleteLater(); touchCalibrationActive = false; window.update();
  };
  const showCalibrationResult = (success, message) => {
    const result = COMPACT_UI ? new QWidget(central) : new QDialog(window);
    result.setWindowTitle(success ? 'Calibração aplicada' : 'Calibração não aplicada');
    result.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8;');
    if (COMPACT_UI) result.hide();
    const resultLayout = new QBoxLayout(Direction.TopToBottom);
    resultLayout.setContentsMargins(COMPACT_UI ? 18 : 22, COMPACT_UI ? 18 : 22, COMPACT_UI ? 18 : 22, COMPACT_UI ? 18 : 22);
    resultLayout.setSpacing(12);
    result.setLayout(resultLayout);
    resultLayout.addWidget(label(success ? 'Calibração aplicada' : 'Calibração não aplicada', 'font-size: 18px; font-weight: 700; color: #344054;'));
    const details = label(message, 'font-size: 14px; color: #475467;');
    details.setWordWrap(true);
    resultLayout.addWidget(details, 1);
    const actions = new QWidget();
    const actionsLayout = new QBoxLayout(Direction.LeftToRight);
    actions.setLayout(actionsLayout);
    actionsLayout.setContentsMargins(0, 0, 0, 0);
    if (!success) {
      const retry = button('Tentar novamente', () => {
        if (COMPACT_UI) closeCompactPanel(result);
        else result.reject();
        result.deleteLater();
        setTimeout(startTouchCalibration, 150);
      });
      actionsLayout.addWidget(retry);
    }
    const closeResult = button(success ? 'Fechar' : 'Entendi', () => {
      if (COMPACT_UI) closeCompactPanel(result);
      else result.reject();
      result.deleteLater();
    });
    actionsLayout.addWidget(closeResult);
    resultLayout.addWidget(actions);
    if (COMPACT_UI) showCompactPanel(result);
    else { keepDialogUntilFinished(result); showDialog(result); }
  };
  const fail = message => {
    try { log({ event: 'cancelled', reason: message }); } catch (_) {}
    cleanup();
    status.setText(`${message} Log: ${logFile}`);
    showCalibrationResult(false, `${message}\n\nNenhuma alteração foi salva. Log: ${logFile}`);
  };
  try {
    cancelShortcut = new QShortcut(window);
    cancelShortcut.setKey(new QKeySequence('Escape'));
    cancelShortcut.setContext(ShortcutContext.ApplicationShortcut);
    cancelShortcut.addEventListener('activated', () => fail('Calibração cancelada.'));
  } catch (_) { /* A timeout also permits recovery without a keyboard. */ }
  const finish = () => {
    try {
      const fitPoints = samples.filter(p => p.phase === 'fit');
      const validationPoints = samples.filter(p => p.phase === 'validate');
      const matrix = touchCalibration.fit(fitPoints, width, height, validationPoints);
      const displayRotationValue = Number(process.env.SAMNAT_DISPLAY_ROTATION);
      const calibrationRotation = [0, 90, 180, 270].includes(displayRotationValue) ? displayRotationValue : 90;
      const fitErrors = fitPoints.map(p => touchCalibration.errorPixels(p, matrix, width, height));
      const validationErrors = validationPoints.map(p => touchCalibration.errorPixels(p, matrix, width, height));
      const maxFit = Math.max(...fitErrors), maxValidation = Math.max(...validationErrors);
      log({ event: 'result', rotation: calibrationRotation, model: matrix.length === 12 ? 'quadratic' : 'affine', matrix, fitErrorsPx: fitErrors, validationErrorsPx: validationErrors, maxFitPx: maxFit, maxValidationPx: maxValidation });
      if (maxValidation > touchCalibration.MAX_VALIDATION_ERROR_PX) {
        const worstValidation = validationErrors.indexOf(maxValidation) + 1;
        throw new Error(`Teste ${worstValidation}/${validationPoints.length} desviou ${maxValidation.toFixed(1)} px. O limite é ${touchCalibration.MAX_VALIDATION_ERROR_PX} px. Toque no centro dos alvos.`);
      }
      if (fs.existsSync(destination)) fs.copyFileSync(destination, `${logFile}.previous-matrix`);
      const temporary = `${destination}.tmp-${process.pid}`;
      try {
        fs.writeFileSync(temporary, `rotation=${calibrationRotation};${matrix.map(n => n.toFixed(8)).join(',')}\n`);
        fs.renameSync(temporary, destination);
      } catch (error) { try { fs.unlinkSync(temporary); } catch (_) {} throw error; }
      try { fs.writeFileSync('/tmp/samnat-touch-calibration-reload', `${process.pid}\n`); }
      catch (_) { /* Keep the saved matrix; it will be loaded at next boot. */ }
      try { log({ event: 'applied', destination }); } catch (_) { /* Matrix was already applied. */ }
      cleanup();
      const resultMessage = `Matriz salva. Erro máximo nos testes: ${maxValidation.toFixed(1)} px. Log: ${logFile}`;
      status.setText(`Touch calibrado; ${resultMessage}`);
      showCalibrationResult(true, resultMessage);
    } catch (error) { fail(`Calibração não aplicada: ${error.message}`); }
  };
  const next = () => {
    if (!touchCalibrationActive) return;
    if (index === targets.length) { finish(); return; }
    const target = targets[index];
    const markerSize = 28;
    marker.setGeometry(target.x - markerSize / 2, target.y - markerSize / 2, markerSize, markerSize);
    marker.show(); marker.raise();
    instructions.setText(COMPACT_UI
      ? 'Toque no centro e solte  ' + (index + 1) + '/' + targets.length
      : 'Encoste a ponta no centro do ponto e solte  ' + (index + 1) + '/' + targets.length + '   Esc: cancelar');
    instructions.raise();
    const token = `${process.pid}-${Date.now()}-${index}`;
    try {
      try { fs.unlinkSync(touchResponsePath); } catch (_) {}
      log({ event: 'target', index: index + 1, phase: target.phase, targetXpx: target.x, targetYpx: target.y });
      fs.writeFileSync(touchRequestPath, token + '\n');
    } catch (error) { fail(`Falha ao registrar alvo: ${error.message}`); return; }
    timeout = setTimeout(() => fail('Tempo esgotado aguardando o toque.'), 120000);
    poll = setInterval(() => {
      let fields;
      try { fields = fs.readFileSync(touchResponsePath, 'utf8').trim().split(/\s+/); } catch (_) { return; }
      if (fields[0] !== token || fields.length !== 6) return;
      const values = fields.slice(1).map(Number);
      if (!values.every(Number.isFinite)) { fail('Resposta inválida da ponte de touch.'); return; }
      clearInterval(poll); clearTimeout(timeout);
      const [rawX, rawY, deviceX, deviceY, count] = values;
      const p = { phase: target.phase, rawX, rawY, targetX: target.x * 4095 / (width - 1), targetY: target.y * 4095 / (height - 1) };
      try { log({ event: 'touch', index: index + 1, phase: target.phase, targetXpx: target.x, targetYpx: target.y, deviceX, deviceY, rawX, rawY, samples: count }); }
      catch (error) { fail(`Falha ao gravar log: ${error.message}`); return; }
      if (target.phase === 'validate') {
        const fitPoints = samples.filter(sample => sample.phase === 'fit');
        const previousValidationPoints = samples.filter(sample => sample.phase === 'validate');
        try {
          const matrix = touchCalibration.fit(fitPoints, width, height, [...previousValidationPoints, p]);
          const errorPx = touchCalibration.errorPixels(p, matrix, width, height);
          const attempt = (validationAttempts.get(index) || 0) + 1;
          validationAttempts.set(index, attempt);
          if (errorPx > touchCalibration.MAX_VALIDATION_ERROR_PX && attempt < 3) {
            log({ event: 'validation-retry', index: index + 1, attempt, errorPx });
            try { fs.unlinkSync(touchResponsePath); } catch (_) {}
            try { fs.unlinkSync(touchRequestPath); } catch (_) {}
            instructions.setText(`Desvio de ${errorPx.toFixed(0)} px. Toque novamente no centro (${attempt + 1}/3)`);
            delay = setTimeout(next, 1200);
            return;
          }
          if (errorPx > touchCalibration.MAX_VALIDATION_ERROR_PX) {
            const testNumber = targets.slice(0, index + 1).filter(item => item.phase === 'validate').length;
            const testCount = targets.filter(item => item.phase === 'validate').length;
            fail(`Teste ${testNumber}/${testCount} desviou ${errorPx.toFixed(1)} px após ${attempt} tentativas. Toque no centro do alvo e tente calibrar novamente.`);
            return;
          }
        } catch (error) { fail(`Falha ao validar o toque: ${error.message}`); return; }
      }
      samples.push(p); index++; marker.hide();
      instructions.setText('Toque registrado. Solte e aguarde o próximo ponto...');
      delay = setTimeout(next, 2000);
    }, 100);
  };
  next();
}

function installCompactUi() {
  picoreStartupLog('interface compacta: preparando MIDI');
  const midiTitle = label('Controlador MIDI', 'font-size: 12px; font-weight: 700; color: #344054;');
  const midiActions = new QWidget();
  const midiActionsLayout = new QBoxLayout(Direction.LeftToRight);
  midiActions.setLayout(midiActionsLayout);
  midiActionsLayout.setContentsMargins(0, 0, 0, 0);
  midiActionsLayout.setSpacing(6);
  midiConnectionLayout.removeWidget(midiList);
  midiConnectionLayout.removeWidget(midiRouting);
  midiConnectionLayout.removeWidget(refreshMidiButton);
  midiConnectionLayout.removeWidget(defaultMidiButton);
  midiList.setMinimumWidth(0);
  midiList.setMinimumHeight(51);
  midiRouting.setMinimumWidth(0);
  midiRouting.setMinimumHeight(51);
  refreshMidiButton.setMinimumWidth(42);
  refreshMidiButton.setFixedHeight(51);
  refreshMidiButton.setText('');
  defaultMidiButton.setMinimumWidth(110);
  defaultMidiButton.setFixedHeight(51);
  defaultMidiButton.setText('Usar padrão');
  midiActionsLayout.addWidget(refreshMidiButton);
  midiActionsLayout.addWidget(defaultMidiButton, 1);
  midiSettingsDialog = new QWidget(central);
  midiSettingsDialog.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8; border-radius: 8px;');
  midiSettingsDialog.hide();
  midiSettingsDialog.setMinimumWidth(440);
  midiSettingsDialog.setMaximumSize(480, 310);
  const midiSettingsLayout = new QBoxLayout(Direction.TopToBottom);
  midiSettingsLayout.setContentsMargins(3, 3, 3, 3);
  midiSettingsLayout.setSpacing(6);
  midiSettingsDialog.setLayout(midiSettingsLayout);
  midiSettingsLayout.addWidget(midiTitle);
  midiSettingsLayout.addWidget(midiList);
  midiSettingsLayout.addWidget(midiRouting);
  midiSettingsLayout.addWidget(midiActions);
  const closeMidiSettingsButton = button('Fechar', () => closeCompactPanel(midiSettingsDialog));
  closeMidiSettingsButton.setMinimumHeight(70);
  midiSettingsLayout.addWidget(closeMidiSettingsButton);
  audioDialogStatus.setMinimumHeight(30);
  midiConnectionPanel.hide();
  audioDialog.setWindowTitle('Buffer e áudio');

  picoreStartupLog('interface compacta: preparando cenas');
  sceneDialog = COMPACT_UI ? new QWidget(central) : new QDialog(window);
  if (COMPACT_UI) {
    sceneDialog.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8;');
    sceneDialog.hide();
  } else keepDialogUntilFinished(sceneDialog);
  sceneDialog.setWindowTitle('Cenas e pads MIDI');
  sceneDialog.setMinimumWidth(420);
  sceneDialog.resize(460, 300);
  sceneDialog.setMaximumSize(480, 310);
  const sceneDialogLayout = new QBoxLayout(Direction.TopToBottom);
  sceneDialogLayout.setContentsMargins(7, 7, 7, 7);
  sceneDialogLayout.setSpacing(4);
  sceneDialog.setLayout(sceneDialogLayout);
  const sceneContent = new QWidget();
  const sceneContentLayout = new QBoxLayout(Direction.TopToBottom);
  sceneContent.setLayout(sceneContentLayout);
  sceneContentLayout.setContentsMargins(2, 2, 2, 2);
  sceneContentLayout.setSpacing(4);
  const sceneScroll = new QScrollArea();
  sceneScroll.setWidget(sceneContent);
  sceneScroll.setWidgetResizable(true);
  sceneScroll.setInlineStyle('border: 0; background: transparent;');
  sceneDialogLayout.addWidget(sceneScroll, 1);
  sceneContentLayout.addWidget(label('Toque no nome para abrir uma cena.', 'font-size: 12px; font-weight: 600; color: #344054;'));
  scenePanelLayout.removeWidget(sceneName);
  scenePanelLayout.removeWidget(sceneSaveLine.containerWidget);
  scenePanelLayout.removeWidget(scenePadLabel);
  scenePanelLayout.removeWidget(scenePadArea);
  sceneName.hide();
  const sceneNameLine = new QWidget();
  const sceneNameLineLayout = new QBoxLayout(Direction.LeftToRight);
  sceneNameLine.setLayout(sceneNameLineLayout);
  sceneNameLineLayout.setContentsMargins(0, 0, 0, 0);
  sceneNameLineLayout.setSpacing(4);
  sceneNameButton = button(sceneName.text() || 'Nome da cena', () => {
    sceneName.setCursorPosition(sceneName.text().length);
    showCompactPanel(sceneKeyboardDialog);
  });
  sceneNameButton.setFixedHeight(34);
  sceneNameButton.setInlineStyle('padding: 4px 8px; text-align: left; border: 1px solid #cbd5e1; border-radius: 6px; background: #ffffff; color: #344054; font-size: 14px; font-weight: 400;');
  sceneNameLineLayout.addWidget(sceneNameButton, 1);
  saveSceneButton.setText('Salvar');
  saveSceneButton.setIcon(new QIcon());
  saveSceneButton.setFixedSize(78, 34);
  sceneNameLineLayout.addWidget(saveSceneButton);
  sceneContentLayout.addWidget(sceneNameLine);
  newSceneButton.setText('Nova cena');
  newSceneButton.setFixedHeight(34);
  sceneContentLayout.addWidget(newSceneButton);
  sceneContentLayout.addWidget(scenePadLabel);
  scenePadArea.setMinimumHeight(65);
  scenePadArea.setMaximumHeight(150);
  sceneContentLayout.addWidget(scenePadArea, 1);
  const sceneCloseLine = new QWidget();
  const sceneCloseLayout = new QBoxLayout(Direction.LeftToRight);
  sceneCloseLine.setLayout(sceneCloseLayout);
  sceneCloseLayout.setContentsMargins(0, 0, 0, 0);
  const closeScenesButton = button('Fechar', () => COMPACT_UI ? closeCompactPanel(sceneDialog) : sceneDialog.reject());
  setButtonIcon(closeScenesButton, 'close', 14);
  sceneCloseLayout.addStretch(1);
  sceneCloseLayout.addWidget(closeScenesButton);
  sceneDialogLayout.addWidget(sceneCloseLine);

  sceneKeyboardDialog = new QWidget(central);
  sceneKeyboardDialog.setInlineStyle('background: #ffffff; color: #1c1e21; border: 1px solid #d8dee8; border-radius: 8px;');
  sceneKeyboardDialog.hide();
  sceneKeyboardDialog.setMinimumWidth(440);
  sceneKeyboardDialog.setMaximumSize(480, 310);
  const sceneKeyboardLayout = new QBoxLayout(Direction.TopToBottom);
  sceneKeyboardLayout.setContentsMargins(8, 8, 8, 8);
  sceneKeyboardLayout.setSpacing(5);
  sceneKeyboardDialog.setLayout(sceneKeyboardLayout);
  sceneKeyboardLayout.addWidget(label('Digite o nome da cena', 'font-size: 14px; font-weight: 700; color: #344054;'));
  const sceneKeyboardPreview = label('', 'font-size: 14px; padding: 5px 8px; border: 1px solid #cbd5e1; border-radius: 6px; color: #344054;');
  sceneKeyboardLayout.addWidget(sceneKeyboardPreview);
  const updateSceneNameDisplay = () => {
    const value = sceneName.text();
    sceneKeyboardPreview.setText(value || 'Nome da cena');
    if (sceneNameButton) sceneNameButton.setText(value || 'Nome da cena');
  };
  const addKeyboardRow = (letters, addBackspace = false) => {
    const row = new QWidget();
    const rowLayout = new QBoxLayout(Direction.LeftToRight);
    row.setLayout(rowLayout);
    rowLayout.setContentsMargins(0, 0, 0, 0);
    rowLayout.setSpacing(3);
    for (const letter of letters) {
      const key = button(letter, () => {
        sceneName.insert(letter.toLowerCase());
        updateSceneNameDisplay();
      });
      key.setFixedHeight(36);
      key.setInlineStyle('padding: 0; border: 1px solid #d8dee8; border-radius: 5px; background: #f8fafc; color: #1c1e21; font-size: 13px; font-weight: 700;');
      rowLayout.addWidget(key, 1);
    }
    if (addBackspace) {
      const backspace = button('⌫', () => { sceneName.backspace(); updateSceneNameDisplay(); });
      backspace.setFixedSize(52, 36);
      rowLayout.addWidget(backspace);
    }
    sceneKeyboardLayout.addWidget(row);
  };
  addKeyboardRow('QWERTYUIOP');
  addKeyboardRow('ASDFGHJKL');
  addKeyboardRow('ZXCVBNM', true);
  const keyboardActions = new QWidget();
  const keyboardActionsLayout = new QBoxLayout(Direction.LeftToRight);
  keyboardActions.setLayout(keyboardActionsLayout);
  keyboardActionsLayout.setContentsMargins(0, 0, 0, 0);
  const spaceKey = button('Espaço', () => { sceneName.insert(' '); updateSceneNameDisplay(); });
  spaceKey.setFixedHeight(36);
  keyboardActionsLayout.addWidget(spaceKey, 1);
  const clearNameKey = button('Apagar', () => { sceneName.setText(''); updateSceneNameDisplay(); });
  clearNameKey.setFixedHeight(36);
  keyboardActionsLayout.addWidget(clearNameKey, 1);
  const finishKeyboardKey = button('Concluir', () => closeCompactPanel(sceneKeyboardDialog));
  finishKeyboardKey.setFixedHeight(36);
  keyboardActionsLayout.addWidget(finishKeyboardKey, 1);
  sceneKeyboardLayout.addWidget(keyboardActions);
  sceneName.addEventListener('textChanged', updateSceneNameDisplay);

  picoreStartupLog('interface compacta: preparando cabeçalho');
  const compactHeader = new QWidget();
  const compactHeaderLayout = new QBoxLayout(Direction.LeftToRight);
  compactHeader.setLayout(compactHeaderLayout);
  compactHeaderLayout.setContentsMargins(7, 2, 12, 2);
  compactHeaderLayout.setSpacing(9);
  compactHeader.setFixedHeight(46);
  compactHeader.setInlineStyle('background: #ffffff; border: 1px solid #e1e5eb; border-radius: 7px;');
  if (APP_LOGO_FILE) {
    const compactLogo = new QLabel();
    compactLogo.setFixedSize(38, 38);
    compactLogo.setScaledContents(true);
    compactLogo.setPixmap(new QIcon(APP_LOGO_FILE).pixmap(38, 38));
    compactHeaderLayout.addWidget(compactLogo);
  }
  compactHeaderTitle = label('SAMNAT Synth', 'font-size: 20px; font-weight: 700; color: #1c1e21;');
  compactHeaderLayout.addWidget(compactHeaderTitle, 1);
  compactSoundFontProgress = new QProgressBar(central);
  compactSoundFontProgress.setRange(0, 100);
  compactSoundFontProgress.setTextVisible(true);
  compactSoundFontProgress.setFixedSize(360, 32);
  compactSoundFontProgress.setInlineStyle('border: 1px solid #84adff; border-radius: 6px; background: #eff8ff; color: #1849a9; font-size: 12px; font-weight: 700; text-align: center;');
  compactSoundFontProgress.hide();
  if (activeSoundFontProgress) renderCompactSoundFontProgress(activeSoundFontProgress);
  compactHeaderLayout.addWidget(midiActivityIndicator);

  const menu = new QWidget();
  const menuLayout = new QBoxLayout(Direction.LeftToRight);
  menu.setLayout(menuLayout);
  menu.setFixedHeight(56);
  menu.setInlineStyle('background: #ffffff; border: 1px solid #e1e5eb; border-radius: 7px;');
  menuLayout.setContentsMargins(4, 3, 4, 3);
  menuLayout.setSpacing(5);
  function addMenuButton(widget, tooltip, border, background = '#ffffff') {
    widget.setFixedHeight(48);
    widget.setSizePolicy(QSizePolicyPolicy.Expanding, QSizePolicyPolicy.Fixed);
    widget.setInlineStyle(`padding: 0; border: 1px solid ${border}; border-radius: 7px; background: ${background};`);
    widget.setToolTip(tooltip);
    menuLayout.addWidget(widget, 1);
  }
  const compactGainButton = button('', openMasterGainDialog);
  setButtonIcon(compactGainButton, 'audio', 19);
  addMenuButton(compactGainButton, 'Ajustar ganho mestre', '#2e90fa');
  const scenesButton = button('', () => showCompactPanel(sceneDialog));
  setButtonIcon(scenesButton, 'play', 14);
  scenesButton.setIconSize(new QSize(22, 22));
  addMenuButton(scenesButton, 'Abrir cenas e pads MIDI', '#2e90fa');
  const connectionsButton = button('', openSettingsMenu);
  setButtonIcon(connectionsButton, 'settings', 17);
  addMenuButton(connectionsButton, 'Configurações', '#fdb022');
  const keyboardButton = button('', openMidiPlayer);
  const octaveKeyboardIcon = path.join(ICON_DIR, 'octave-keyboard.svg');
  if (fs.existsSync(octaveKeyboardIcon)) {
    keyboardButton.setIcon(new QIcon(octaveKeyboardIcon));
    keyboardButton.setIconSize(new QSize(53, 26));
  }
  addMenuButton(keyboardButton, 'Abrir teclado virtual e player MIDI', '#344054');
  addMenuButton(addSlotButton, 'Adicionar teclado/parte', '#12b76a');
  const compactPowerButton = button('', openPowerDialog);
  setButtonIcon(compactPowerButton, 'power', 17);
  addMenuButton(compactPowerButton, 'Desligar', '#d92d20', '#fff5f4');

  header.hide();
  batteryWarningLabel.hide();
  midiConnectionPanel.hide();
  sidePanel.hide();
  workspaceLayout.setSpacing(0);
  mixerLayout.setContentsMargins(0, 0, 0, 0);
  mixerLayout.setSpacing(2);
  layout.insertWidget(0, compactHeader);
  layout.addWidget(menu);
  picoreStartupLog('interface compacta: pronta');
}

worker.on('message', message => {
  if (message.type === 'master-gain-applied' || message.type === 'master-gain-pending') {
    if (message.gainDb !== masterGainDb()) return;
    masterGainWaitingForAudio = message.type === 'master-gain-pending';
    masterGainStatus?.setText(masterGainWaitingForAudio ? 'Aguardando saída de áudio…'
      : `${message.confirmed ? 'Ganho confirmado' : 'Ganho enviado'} · ${message.gainDb.toFixed(1)} dB`);
    return;
  }
  if (message.type === 'error' && message.operation === 'master-gain') {
    if (masterGainStatus) masterGainStatus.setText('Ganho não confirmado pelo motor.');
    status.setText(message.message);
    return;
  }
  if (loadingStartupBank && message.channel === loadingStartupBank.channel &&
      (message.type === 'loaded' || (message.type === 'error' && message.operation === 'load-soundfont'))) {
    const previous = loadingStartupBank;
    loadingStartupBank = null;
    setImmediate(loadNextStartupBank);
    if (slots[message.channel]?.file !== previous.file) return;
  }
  if (message.type === 'audio-diagnostic') {
    writeAudioWorkerLog(message.message);
    return;
  }
  if (message.type === 'midi-file-ready') {
    midiSequencePreparing = false;
    midiSequencePreparedFile = midiSequenceFile;
    midiSequenceSoundFontFile = message.file;
    midiSequenceStatus.setText(`SoundFont pronto · ${message.presetCount} presets · canais independentes do MIDI físico.`);
    if (midiSequencePlayRequested) {
      midiSequencePlayRequested = false;
      startMidiSequenceClock();
    }
    return;
  }
  if (message.type === 'midi-output-disabled') {
    closeFluidSynthMidiOutput();
    activeMidiNoteRoutes.clear();
    activeKeyboardNoteRoutes.clear();
    return;
  }
  if (message.type === 'midi-output-ready') {
    openFluidSynthMidiOutput();
    return;
  }
  if (message.type === 'audio-peak') {
    showAudioPeak(message);
    return;
  }
  if (message.type === 'latency-meter-available') {
    latencyMeterAvailable = Boolean(message.available);
    if (monitoringActive) setLatencyMeterEnabled(latencyMeterAvailable);
    return;
  }
  if (message.type === 'monitor-voice-count') {
    monitorVoiceQueryPending = false;
    if (monitoringActive) {
      monitorVoicesLabel.setText(message.count === null
        ? 'indisponível'
        : `${message.count}/${message.limit} vozes`);
    }
    return;
  }
  if (message.type === 'note-latency') {
    const id = String(message.id);
    if (pendingNoteLatencyProbe?.id === id) {
      clearTimeout(pendingNoteLatencyProbe.timer);
      pendingNoteLatencyProbe = null;
      const milliseconds = Number(message.latencyNs) / 1e6;
      if (Number.isFinite(milliseconds) && milliseconds >= 0) {
        latestLatencyMs = milliseconds;
        if (monitoringActive) monitorLatencyLabel.setText(`${milliseconds.toFixed(1)} ms`);
      }
    }
    return;
  }
  if (message.type === 'note-latency-skipped') {
    if (pendingNoteLatencyProbe?.id === String(message.id)) {
      clearTimeout(pendingNoteLatencyProbe.timer);
      pendingNoteLatencyProbe = null;
    }
    return;
  }
  if (message.type === 'audio-buffer-reverted') {
    const index = AUDIO_BUFFER_PROFILES.findIndex(profile => profile.periodSize === message.periodSize && profile.periods === message.periods);
    const requestedProfile = selectedAudioBufferProfile();
    if (index >= 0 && requestedProfile.periodSize === message.periodSize && requestedProfile.periods === message.periods) {
      audioBufferProfileId = AUDIO_BUFFER_PROFILES[index].id;
      audioBufferList.setCurrentIndex(index);
      saveSettings();
    }
    setAudioTestStatus(message.message);
    return;
  }
  if (message.type === 'audio-buffer-applied') {
    const profile = AUDIO_BUFFER_PROFILES.find(item => item.periodSize === message.periodSize && item.periods === message.periods);
    const summary = profile?.label || `${message.periodSize} × ${message.periods}`;
    const selected = selectedAudioBufferProfile();
    if (selected.periodSize === message.periodSize && selected.periods === message.periods) saveSettings();
    setAudioTestStatus(message.deferred
      ? `Buffer ${summary} salvo; será usado quando uma saída de áudio abrir.`
      : selected.periodSize === message.periodSize && selected.periods === message.periods
        ? `Buffer ${summary} aplicado; FluidSynth e os timbres estão prontos.`
        : `Buffer ${summary} aplicado; preparando a seleção mais recente...`);
  }
  if (message.type === 'audio-cpu-layout-applied') {
    const layout = AUDIO_CPU_LAYOUTS.find(item => item.id === message.layoutId);
    if (message.layoutId === audioCpuLayoutId) saveSettings();
    refreshMonitorCpuLayout();
    setAudioTestStatus(message.deferred
      ? `Perfil ${layout?.label || message.layoutId} salvo; será usado quando uma saída de áudio abrir.`
      : message.unchanged
        ? `Perfil de CPU ${layout?.label || message.layoutId} já está aplicado.`
        : `Perfil ${layout?.label || message.layoutId} aplicado; FluidSynth e timbres prontos.`);
    return;
  }
  if (message.type === 'audio-cpu-layout-reverted') {
    if (audioCpuLayoutId === message.failedLayoutId) {
      audioCpuLayoutId = message.layoutId;
      audioCpuLayoutList.setCurrentIndex(Math.max(0, AUDIO_CPU_LAYOUTS.findIndex(item => item.id === audioCpuLayoutId)));
      refreshMonitorCpuLayout();
    }
    setAudioTestStatus(message.message);
    return;
  }
  if (message.type === 'audio-test-paused' && pendingAudioTest?.requestId === message.requestId) {
    pendingAudioTest.wasRunning = Boolean(message.wasRunning);
    pendingAudioTest.shouldResume = Boolean(message.shouldResume);
    pendingAudioTest.phase = 'playing';
    startAudioOutputTest(pendingAudioTest.output);
  }
  if (message.type === 'audio-test-resumed' && pendingAudioTest?.requestId === message.requestId) {
    const pending = pendingAudioTest;
    pendingAudioTest = null;
    audioDeviceList.setEnabled(audioDevices.length > 0);
    testAudioButton.setEnabled(audioDevices.length > 0);
    const failures = Array.isArray(message.restoreFailures) ? message.restoreFailures : [];
    setAudioTestStatus(failures.length
      ? `${pending.result} FluidSynth reabriu; ${failures.length} timbre(s) falharam ao restaurar. Verifique as mensagens das partes.`
      : `${pending.result} FluidSynth e os timbres foram restaurados.`);
  }
  if (message.type === 'audio-test-resume-error' && pendingAudioTest?.requestId === message.requestId) {
    finishAudioTest(pendingAudioTest.result, message.message);
  }
  if (message.type === 'error' && message.operation === 'pause-audio-for-test' && pendingAudioTest?.requestId === message.requestId) {
    finishAudioTest(`Não foi possível liberar a saída para o teste: ${message.message}`);
  }
  if (message.type === 'cleared' || message.type === 'clear-error') {
    const operation = sceneOperation;
    if (operation?.kind === 'load') applyScene(operation.scene);
    else resetSceneUi();
    sceneOperation = null;
    clearingScene = false;
    newSceneButton.setEnabled(true);
    updateSlotToolbar();
    window.setEnabled(true);
    if (message.type === 'clear-error') {
      status.setText(`${status.text()} Falha ao descarregar alguns timbres: ${message.message}`);
    } else if (operation?.kind !== 'load') {
      status.setText('Nova cena pronta; todos os timbres carregados foram removidos.');
    }
  }
  if (message.type === 'audio-stage') {
    audioStartupStage = message.stage;
    writeAudioWorkerLog(`AUDIO STAGE: ${message.stage}`);
    picoreStartupLog(`audio stage: ${message.stage}`);
    status.setText(message.stage);
    audioDialogStatus.setText(message.stage);
    if (!startupDialogReleased) setStartupProgress(message.stage, 5);
  }
  if (message.type === 'error' && message.channel === undefined) clearTimeout(audioStartupTimer);
  if (message.type === 'audio-output-error') {
    closeFluidSynthMidiOutput();
    audioReady = false;
    slots.forEach(slot => rows[slot.channel].modulation.setEnabled(false));
    audioStartupStage = `Erro ao abrir áudio: ${message.message}`;
    writeAudioWorkerLog(`AUDIO OUTPUT ERROR: ${message.message}`);
    captureAudioDeviceSnapshot('FluidSynth/ALSA informou falha ao abrir a saída');
    picoreStartupLog(`falha ao abrir saída ALSA: ${message.message}`);
    clearTimeout(audioStartupTimer);
    status.setText(audioStartupStage);
    audioDialogStatus.setText(audioStartupStage);
    setStartupProgress(`Não foi possível iniciar a saída de áudio: ${message.message}`, 0);
  }
  if (message.type === 'error' && message.channel !== undefined && startupExpectedChannels.has(message.channel)) {
    expectStartupSoundFonts([], `Falha ao carregar o timbre inicial: ${message.message}. Escolha outro arquivo SF2 para continuar.`);
  }
  if (message.type === 'ready') {
    audioReady = true;
    if (masterGainWaitingForAudio) {
      masterGainWaitingForAudio = false;
      worker.postMessage({ type: 'master-gain', gainDb: masterGainDb() });
    }
    startupAudioReady = true;
    slots.forEach(slot => {
      rows[slot.channel].modulation.setEnabled(Boolean(slot.file));
      rows[slot.channel].program.setEnabled(Boolean(slot.file) && slot.programs.length > 0);
    });
    audioStartupStage = `FluidSynth pronto em ${message.label}.`;
    const bufferText = `${message.periodSize || selectedAudioBufferProfile().periodSize}×${message.periods || selectedAudioBufferProfile().periods}`;
    setStartupProgress(`FluidSynth pronto em ${message.label} · buffer ${bufferText}.`, 20);
    writeAudioWorkerLog(`AUDIO READY: ${message.backend} ${message.label}`);
    if (!fastBoot) captureAudioDeviceSnapshot(`saída aberta: ${message.backend} ${message.label}`);
    picoreStartupLog(`saída de áudio pronta (${message.backend} ${message.label})`);
    clearTimeout(audioStartupTimer);
    status.setText(audioDevices.length
      ? `FluidSynth nativo abriu ${message.backend} em ${message.label} · carregue um SF2 para tocar teclado ou MIDI.`
      : 'FluidSynth nativo pronto, mas nenhuma saída real foi detectada no ALSA ou PulseAudio/PipeWire.');
    if (!startupSceneLoadAttempted) {
      startupSceneLoadAttempted = true;
      // The SamNat PWM PCM has no mixer. Avoid polling five nonexistent controls.
      if (!fastBoot || !/SamNat PWM/i.test(message.label)) adjustSystemVolume('init');
      const initialScene = earlyAudio?.scene ?? sceneForPlayback(DEFAULT_SCENE_NAME);
      const validInitialChannels = startupChannels(initialScene);
      if (validInitialChannels.length) {
        expectStartupSoundFonts(validInitialChannels, `FluidSynth pronto · carregando ${validInitialChannels.length} timbre(s) da cena inicial com buffer ${bufferText}…`);
        // This engine is new. clear-all would unload the preloaded banks and
        // reset each controller on all eight channels before the first note.
        if (fastBoot) applyScene(initialScene, true);
        else setTimeout(() => loadSceneByName(DEFAULT_SCENE_NAME), 0);
      } else if (systemSoundFont) {
        expectStartupSoundFonts([0], `FluidSynth pronto · carregando ${path.basename(systemSoundFont)} com buffer ${bufferText}…`);
        slots[0].file = systemSoundFont;
        setSlotName(rows[0], `${path.basename(systemSoundFont)} (sistema)`);
        setSlotInstrumentIcon(slots[0], systemSoundFont);
        beginSoundFontProgress(0);
        worker.postMessage({ type: 'load-soundfont', channel: 0, file: systemSoundFont, bank: 0, program: 0 });
        if (initialScene) status.setText(`A cena inicial está sem alguns SF2; abri ${path.basename(systemSoundFont)} como fallback.`);
      } else {
        const missing = (initialScene?.slots || []).filter(slot => slot.file && !fs.existsSync(slot.file)).length;
        const description = missing
          ? `A cena inicial tem ${missing} SF2 ausente(s). Escolha um timbre para liberar o app.`
          : 'FluidSynth e o buffer estão prontos. Escolha um timbre para liberar o app.';
        expectStartupSoundFonts([], description);
      }
    }
  }
  if (message.type === 'soundfont-progress') {
    updateStartupSoundFontProgress(message.channel, Number(message.progress) || 0);
    const progressBar = rows[message.channel]?.soundFontProgress;
    if (progressBar) {
      const progress = Math.max(0, Math.min(100, Number(message.progress) || 0));
      showSoundFontProgress(message.channel, progress, { elapsedMs: message.elapsedMs });
      progressBar.setValue(progress);
      if (progress === 100) {
        progressBar.setFormat('Timbre carregado na memória · 100%');
      } else if (message.residentBytes !== undefined && message.expectedBytes > 0) {
        const residentMiB = Math.round(message.residentBytes / 1048576);
        const expectedMiB = Math.round(message.expectedBytes / 1048576);
        progressBar.setFormat(`RAM do timbre · ${progress}% estimados (${residentMiB}/${expectedMiB} MiB)`);
      } else {
        progressBar.setFormat(`Carregando timbre na memória · ${progress}% (estimativa)`);
      }
      progressBar.setVisible(true);
    }
  }
  if (message.type === 'loaded') {
    const slot = slots[message.channel];
    if (!slot || !rows[message.channel]) return;
    const loadedRequestedFile = path.resolve(message.file).toLowerCase() === path.resolve(slot.file).toLowerCase();
    if (loadedRequestedFile) {
      slot.pendingSoundFontState = null;
      slot.loadingSoundFont = false;
    }
    slot.bank = message.bank;
    slot.program = message.program;
    slot.presetName = message.presetName;
    setSlotInstrumentIcon(slot, message.presetName || message.name);
    slot.syncingPreset = true;
    rows[message.channel].bank.setText(String(message.bank));
    slot.syncingPreset = false;
    setProgramOptions(slot, message.presets, message.bank, message.program);
    slot.loaded = true;
    if (!startupDialogReleased && startupExpectedChannels.has(message.channel)) {
      startupLoadedChannels.add(message.channel);
      picoreStartupLog(`SoundFont inicial carregado no slot ${message.channel + 1}`);
      updateStartupSoundFontProgress(message.channel, 100);
      maybeReleaseStartupDialog();
    }
    sendSlotVolume(slot.channel, slot.volume);
    rows[message.channel].test.setEnabled(true);
    rows[message.channel].modulation.setEnabled(audioReady);
    rows[message.channel].soundFontProgress.setValue(100);
    rows[message.channel].soundFontProgress.setFormat('Timbre carregado na memória · 100%');
    rows[message.channel].soundFontProgress.setVisible(true);
    showSoundFontProgress(message.channel, 100, { filename: message.file });
    setSlotName(rows[message.channel], `${message.name} · ${message.presetName}`);
    status.setText(message.usedFallback
      ? `Parte ${message.channel + 1}: ${message.name} não tem banco ${message.requestedBank}/preset ${message.requestedProgram}; selecionado ${message.bank}/${message.program} · ${message.presetName}.`
      : `Parte ${message.channel + 1}: ${message.name} carregada · preset ${message.bank}/${message.program} · ${message.presetName}.`);
  }
  if (message.type === 'closed') {
    clearTimeout(workerCloseTimer);
    worker.terminate();
  }
  if (message.type === 'error') {
    audioStartupStage = `Erro no motor de áudio${message.operation ? ` (${message.operation})` : ''}: ${message.message}`;
    if (message.operation === 'clear-all') {
      clearingScene = false;
      sceneOperation = null;
      newSceneButton.setEnabled(true);
      updateSlotToolbar();
      window.setEnabled(true);
    }
    if (message.operation === 'load-soundfont' && Number.isInteger(message.channel)) {
      const slot = slots[message.channel];
      if (slot && rows[message.channel]) {
        const previous = slot.pendingSoundFontState;
        slot.pendingSoundFontState = null;
        slot.loadingSoundFont = false;
        if (previous) {
          slot.file = previous.file;
          slot.bank = previous.bank;
          slot.program = previous.program;
          slot.presetName = previous.presetName;
          slot.programs = previous.programs;
          slot.loaded = previous.loaded;
          slot.syncingPreset = true;
          rows[message.channel].bank.setText(String(previous.bank));
          slot.syncingPreset = false;
          setProgramOptions(slot, previous.programs, previous.bank, previous.program);
          setSlotName(rows[message.channel], `${path.basename(previous.file)} · ${previous.presetName}`);
          setSlotInstrumentIcon(slot, previous.presetName || previous.file);
          rows[message.channel].test.setEnabled(previous.loaded);
          rows[message.channel].modulation.setEnabled(audioReady && Boolean(previous.file));
        } else {
          slot.loaded = false;
          rows[message.channel].test.setEnabled(false);
          rows[message.channel].modulation.setEnabled(false);
        }
        rows[message.channel].soundFontProgress.setVisible(false);
        clearSoundFontProgress(message.channel);
      }
    }
    status.setText(message.channel === undefined
      ? audioStartupStage
      : `Áudio · parte ${message.channel + 1}: ${message.message}`);
  }
});
let appClosing = false;
let workerCloseTimer = null;
worker.on('error', error => {
  closeFluidSynthMidiOutput();
  audioWorkerOnline = false;
  audioReady = false;
  if (clearingScene) {
    clearingScene = false;
    sceneOperation = null;
    newSceneButton.setEnabled(true);
    updateSlotToolbar();
    window.setEnabled(true);
  }
  audioWorkerFailure = { message: error.message, stack: error.stack || error.message };
  const logFile = writeAudioWorkerLog(`WORKER ERROR\n${audioWorkerFailure.stack}`);
  audioStartupStage = `Falha na thread local de áudio: ${error.message}`;
  pendingAudioOutput = null;
  clearTimeout(audioStartupTimer);
  status.setText(`${audioStartupStage} Detalhes: ${logFile}`);
});
worker.on('exit', code => {
  closeFluidSynthMidiOutput();
  if (!appClosing) {
    audioWorkerOnline = false;
    audioReady = false;
    if (clearingScene) {
      clearingScene = false;
      sceneOperation = null;
      newSceneButton.setEnabled(true);
      updateSlotToolbar();
      window.setEnabled(true);
    }
    pendingAudioOutput = null;
    clearTimeout(audioStartupTimer);
    const lastStage = audioStartupStage;
    const logFile = writeAudioWorkerLog([
      `WORKER EXIT code=${code}`,
      `last-stage=${lastStage}`,
      audioWorkerFailure ? `error=${audioWorkerFailure.stack}` : 'worker-error-event=none'
    ].join('\n'));
    audioStartupStage = audioWorkerFailure
      ? `Falha na thread local de áudio: ${audioWorkerFailure.message}`
      : `Thread local encerrou (código ${code}); última etapa: ${lastStage}`;
    status.setText(`${audioStartupStage}. Detalhes: ${logFile}`);
  }
});
function picoreStartupLog(stage) {
  if (process.env.SAMNAT_PICORE === '1') {
    let uptime = 'indisponível';
    try { uptime = `${Number(fs.readFileSync('/proc/uptime', 'utf8').split(/\s+/)[0]).toFixed(2)}s`; } catch (_) {}
    console.log(`[boot +${uptime}] SamNat: ${stage}`);
  }
}
picoreStartupLog('atualizando lista de saídas de áudio');
refreshAudioDevices(true);
picoreStartupLog('preparando cena inicial');
ensureDefaultScene();
refreshScenes(DEFAULT_SCENE_NAME);
picoreStartupLog('preparando interface compacta');
if (COMPACT_UI) installCompactUi();
picoreStartupLog('detectando controladores MIDI');
watchMidiDevices();
refreshMidi();
picoreStartupLog('abrindo janela');
// Temporarily disabled while measuring audio latency impact.
const voiceCountTimer = null;
app.addEventListener('aboutToQuit', () => {
  appClosing = true;
  clearInterval(systemUsageTimer);
  clearInterval(batteryStatusTimer);
  midiDeviceWatcher?.close();
  clearTimeout(midiHotplugTimer);
  if (masterGainSaveTimer) {
    clearTimeout(masterGainSaveTimer);
    saveSettings();
  }
  clearInterval(voiceCountTimer);
  clearTimeout(audioBufferApplyTimer);
  if (audioTester) audioTester.kill('SIGTERM');
  closeAllMidiInputs();
  worker.postMessage({ type: 'close' });
  workerCloseTimer = setTimeout(() => worker.terminate(), 3000);
});
if (process.env.SAMNAT_KIOSK === '1') {
  window.showFullScreen();
  setTimeout(() => {
    const splash = spawn('/usr/bin/psplash-write', ['QUIT'], { stdio: 'ignore' });
    splash.on('error', () => undefined);
  }, 600);
} else window.show();
showStartupDialog();
startDisplayRotationConfirmation();
picoreStartupLog('janela exibida; aguardando eventos');
if (COMPACT_UI && process.env.SAMNAT_PICORE === '1') {
  const shortcut = new QShortcut(window);
  shortcut.setKey(new QKeySequence('F8'));
  shortcut.setContext(ShortcutContext.ApplicationShortcut);
  shortcut.addEventListener('activated', startTouchCalibration);
  global.__samnatCalibrationShortcut = shortcut;
}
// Qode injects Qt's event loop into Node's loop. Calling app.exec() here
// starts a blocking Qt-only loop, which starves Node timers, Worker messages,
// and child-process events (including FluidSynth and the direct audio test).
global.__samnatNativeApp = app;
global.__samnatNativeWindow = window;
