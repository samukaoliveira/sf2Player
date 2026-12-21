#define _GNU_SOURCE
#include <fluidsynth.h>
#include <errno.h>
#include <math.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Small command adapter for the existing audio worker. Audio rendering and
 * MIDI operations call libfluidsynth directly; no fluidsynth CLI is involved. */
static fluid_settings_t *settings;
static fluid_synth_t *synth;
static fluid_audio_driver_t *audio;
static fluid_midi_driver_t *midi;
static int quit_requested;
static unsigned core_mask_from_env(const char *name, unsigned fallback) {
  const char *value = getenv(name);
  if (!value || !*value) return fallback;
  char *end = NULL;
  unsigned long mask = strtoul(value, &end, 0);
  if (end == value || *end || mask == 0 || mask > 0x0f) return fallback;
  return (unsigned)mask;
}

static fluid_sfont_t *font_by_id(int id) {
  for (int i = 0; i < fluid_synth_sfcount(synth); i++) {
    fluid_sfont_t *font = fluid_synth_get_sfont(synth, i);
    if (font && fluid_sfont_get_id(font) == id) return font;
  }
  return NULL;
}

static void set_core_mask(unsigned mask) {
  cpu_set_t cpus;
  CPU_ZERO(&cpus);
  for (int cpu = 0; cpu < 4; cpu++) if (mask & (1u << cpu)) CPU_SET(cpu, &cpus);
  (void)pthread_setaffinity_np(pthread_self(), sizeof(cpus), &cpus);
}

static int tokenize(char *line, char **argv, int limit) {
  int argc = 0;
  char *p = line;
  while (*p && argc < limit) {
    while (*p == ' ' || *p == '\t' || *p == '\r') p++;
    if (!*p || *p == '\n') break;
    argv[argc++] = p;
    char quote = 0;
    char *out = p;
    while (*p) {
      if (quote) {
        if (*p == '\\' && p[1]) { *out++ = p[1]; p += 2; }
        else if (*p == quote) { quote = 0; p++; }
        else { *out++ = *p++; }
      } else if (*p == '"' || *p == '\'') { quote = *p++; }
      else if (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') {
        char *next = p + 1;
        *out = 0;
        p = next;
        break;
      } else { *out++ = *p++; }
    }
    if (!*out) { /* already terminated at a delimiter */ }
    else *out = 0;
  }
  return argc;
}

static int set_option_value(const char *name, const char *value) {
  switch (fluid_settings_get_type(settings, name)) {
    case FLUID_STR_TYPE:
      return fluid_settings_setstr(settings, name, value);
    case FLUID_INT_TYPE:
      return fluid_settings_setint(settings, name, atoi(value));
    case FLUID_NUM_TYPE:
      return fluid_settings_setnum(settings, name, atof(value));
    default:
      return FLUID_FAILED;
  }
}

static void handle(char *line) {
  char *argv[16];
  int argc = tokenize(line, argv, 16);
  if (!argc) return;
  int ch, a, b;
  if (!strcmp(argv[0], "quit")) { quit_requested = 1; return; }
  if (!strcmp(argv[0], "load") && argc >= 2) {
    int id = fluid_synth_sfload(synth, argv[1], 0);
    if (id < 0) puts("Error: SoundFont load failed");
    else printf("loaded SoundFont has ID %d\n", id);
  } else if (!strcmp(argv[0], "inst") && argc >= 2) {
    fluid_sfont_t *font = font_by_id(atoi(argv[1]));
    if (!font) { puts("Error: SoundFont not found"); return; }
    fluid_sfont_iteration_start(font);
    fluid_preset_t *preset;
    while ((preset = fluid_sfont_iteration_next(font)))
      printf("%03d-%03d %s\n", fluid_preset_get_banknum(preset),
             fluid_preset_get_num(preset), fluid_preset_get_name(preset));
  } else if (!strcmp(argv[0], "select") && argc >= 5) {
    int rc = fluid_synth_program_select(synth, atoi(argv[1]), atoi(argv[2]),
                                       atoi(argv[3]), atoi(argv[4]));
    if (rc != FLUID_OK) puts("Error: preset selection failed");
  } else if ((!strcmp(argv[0], "noteon") || !strcmp(argv[0], "noteoff") ||
              !strcmp(argv[0], "cc") || !strcmp(argv[0], "pitch_bend")) && argc >= 3) {
    ch = atoi(argv[1]); a = atoi(argv[2]); b = argc > 3 ? atoi(argv[3]) : 0;
    int rc = FLUID_FAILED;
    if (!strcmp(argv[0], "noteon")) rc = fluid_synth_noteon(synth, ch, a, b);
    else if (!strcmp(argv[0], "noteoff")) rc = fluid_synth_noteoff(synth, ch, a);
    else if (!strcmp(argv[0], "cc")) rc = fluid_synth_cc(synth, ch, a, b);
    else rc = fluid_synth_pitch_bend(synth, ch, a);
    if (rc != FLUID_OK) puts("Error: MIDI operation failed");
  } else if (!strcmp(argv[0], "gain")) {
    char *end;
    errno = 0;
    float gain = argc == 2 ? strtof(argv[1], &end) : -1.0f;
    if (argc != 2 || errno || end == argv[1] || *end || !isfinite(gain) ||
        gain < 0.0f || gain > 10.0f) {
      puts("Error: invalid gain");
      return;
    }
    fluid_synth_set_gain(synth, gain);
    printf("gain: %.9g\n", fluid_synth_get_gain(synth));
  } else if (!strcmp(argv[0], "set") && argc >= 3) {
    int enabled = atoi(argv[2]) != 0;
    if (!strcmp(argv[1], "synth.reverb.active")) fluid_synth_reverb_on(synth, -1, enabled);
    else if (!strcmp(argv[1], "synth.chorus.active")) fluid_synth_chorus_on(synth, -1, enabled);
    else puts("Error: unsupported setting");
  } else if (!strcmp(argv[0], "voice_count")) {
    printf("voice_count: %d\n", fluid_synth_get_active_voice_count(synth));
  } else if (!strcmp(argv[0], "fonts")) {
    for (int i = 0; i < fluid_synth_sfcount(synth); i++) {
      fluid_sfont_t *font = fluid_synth_get_sfont(synth, i);
      if (font) printf("%d %s\n", fluid_sfont_get_id(font), fluid_sfont_get_name(font));
    }
  } else if (!strcmp(argv[0], "unload") && argc >= 2) {
    if (fluid_synth_sfunload(synth, atoi(argv[1]), 1) != FLUID_OK) puts("Error: unload failed");
  } else puts("Error: unsupported command");
}

static int configure_settings(int argc, char **argv) {
  settings = new_fluid_settings();
  if (!settings) return 0;
  fluid_settings_setstr(settings, "audio.driver", "alsa");
  fluid_settings_setint(settings, "synth.polyphony", 160);
  fluid_settings_setint(settings, "synth.cpu-cores", 3);
  fluid_settings_setint(settings, "synth.midi-channels", 24);
  fluid_settings_setint(settings, "synth.reverb.active", 0);
  fluid_settings_setint(settings, "synth.chorus.active", 0);
  fluid_settings_setint(settings, "midi.autoconnect", 0);
  fluid_settings_setnum(settings, "synth.gain", 0.2);
  fluid_settings_setnum(settings, "synth.sample-rate", 44100.0);
  fluid_settings_setint(settings, "audio.period-size", 256);
  fluid_settings_setint(settings, "audio.periods", 4);
  fluid_settings_setint(settings, "audio.realtime-prio", 85);
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "-a") && i + 1 < argc) fluid_settings_setstr(settings, "audio.driver", argv[++i]);
    else if (!strcmp(argv[i], "-m") && i + 1 < argc) fluid_settings_setstr(settings, "midi.driver", argv[++i]);
    else if (!strcmp(argv[i], "-K") && i + 1 < argc) i++;
    else if (!strcmp(argv[i], "-r") && i + 1 < argc) fluid_settings_setnum(settings, "synth.sample-rate", atof(argv[++i]));
    else if (!strcmp(argv[i], "-g") && i + 1 < argc) fluid_settings_setnum(settings, "synth.gain", atof(argv[++i]));
    else if (!strcmp(argv[i], "-z") && i + 1 < argc) fluid_settings_setint(settings, "audio.period-size", atoi(argv[++i]));
    else if (!strcmp(argv[i], "-c") && i + 1 < argc) fluid_settings_setint(settings, "audio.periods", atoi(argv[++i]));
    else if (!strcmp(argv[i], "-o") && i + 1 < argc) {
      char *eq = strchr(argv[++i], '=');
      if (!eq) continue;
      *eq++ = 0;
      (void)set_option_value(argv[i], eq);
    }
  }
  return 1;
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  if (argc == 2 && !strcmp(argv[1], "--version")) {
    puts("SamNat libfluidsynth engine (direct C API)");
    return 0;
  }
  if (!configure_settings(argc, argv)) return 2;
  const unsigned synth_mask = core_mask_from_env("SAMNAT_FLUIDSYNTH_CPU_MASK", 0x7);
  const unsigned audio_mask = core_mask_from_env("SAMNAT_AUDIO_CPU_MASK", 0x8);
  /* Threads inherit the affinity of their creator: assign the synth workers,
   * then the ALSA render thread, before constructing each FluidSynth object. */
  set_core_mask(synth_mask);
  synth = new_fluid_synth(settings);
  if (!synth) { fprintf(stderr, "Could not create libfluidsynth synth\n"); return 3; }
  midi = new_fluid_midi_driver(settings, fluid_synth_handle_midi_event, synth);
  set_core_mask(audio_mask);
  audio = new_fluid_audio_driver(settings, synth);
  if (!audio) { fprintf(stderr, "Could not open libfluidsynth audio driver\n"); return 4; }
  set_core_mask(synth_mask);
  printf("> "); fflush(stdout);
  char *line = NULL;
  size_t capacity = 0;
  while (getline(&line, &capacity, stdin) >= 0) {
    handle(line);
    if (quit_requested) break;
    printf("\n> "); fflush(stdout);
  }
  free(line);
  delete_fluid_audio_driver(audio);
  if (midi) delete_fluid_midi_driver(midi);
  delete_fluid_synth(synth);
  delete_fluid_settings(settings);
  return 0;
}
