#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

/* FluidSynth's ALSA 16-bit driver writes interleaved stereo frames. Measure
 * these samples without changing them or doing IO on the audio thread. */
typedef long (*pcm_writei_fn)(void *, const void *, unsigned long);
typedef int (*pcm_delay_fn)(void *, long *);
static pcm_writei_fn real_writei;
static pcm_delay_fn real_delay;
static _Atomic unsigned int peak_sample;
static _Atomic unsigned int saturated_samples;
static _Atomic int peak_reporting_enabled;
static _Atomic int latency_monitor_enabled;
static _Atomic unsigned long long probe_id;
static _Atomic unsigned long long probe_started_ns;
static _Atomic int probe_armed;
static _Atomic unsigned long long last_active_ns;
static int meter_fd = -1;
static int latency_control_fd = -1;
static int latency_result_fd = -1;
static pthread_mutex_t result_lock = PTHREAD_MUTEX_INITIALIZER;

static unsigned long long monotonic_ns(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (unsigned long long)now.tv_sec * 1000000000ULL + (unsigned long long)now.tv_nsec;
}

static void send_result(const char *line, size_t length) {
  if (latency_result_fd < 0) return;
  pthread_mutex_lock(&result_lock);
  (void)write(latency_result_fd, line, length);
  pthread_mutex_unlock(&result_lock);
}

static void *read_latency_requests(void *unused) {
  (void)unused;
  char input[128];
  size_t used = 0;
  for (;;) {
    char chunk[64];
    ssize_t count = read(latency_control_fd, chunk, sizeof(chunk));
    if (count <= 0) return NULL;
    for (ssize_t i = 0; i < count; ++i) {
      if (chunk[i] != '\n' && used + 1 < sizeof(input)) { input[used++] = chunk[i]; continue; }
      input[used] = '\0';
      if (strcmp(input, "ON") == 0) {
        atomic_store_explicit(&latency_monitor_enabled, 1, memory_order_release);
        used = 0;
        continue;
      }
      if (strcmp(input, "OFF") == 0) {
        atomic_store_explicit(&latency_monitor_enabled, 0, memory_order_release);
        atomic_store_explicit(&probe_armed, 0, memory_order_release);
        used = 0;
        continue;
      }
      unsigned long long id = 0, started = 0;
      char extra = '\0';
      if (atomic_load_explicit(&latency_monitor_enabled, memory_order_acquire) &&
          sscanf(input, "%llu %llu %c", &id, &started, &extra) == 2 && id && started) {
        unsigned long long now = monotonic_ns();
        unsigned long long last = atomic_load_explicit(&last_active_ns, memory_order_relaxed);
        int expected = 0;
        char response[48];
        int n;
        if (now - last >= 400000000ULL && atomic_compare_exchange_strong(&probe_armed, &expected, 2)) {
          atomic_store(&probe_id, id);
          atomic_store(&probe_started_ns, started);
          atomic_store_explicit(&probe_armed, 1, memory_order_release);
          n = snprintf(response, sizeof(response), "A %llu\n", id);
        } else n = snprintf(response, sizeof(response), "B %llu\n", id);
        if (n > 0 && (size_t)n < sizeof(response)) send_result(response, (size_t)n);
      }
      used = 0;
    }
  }
}

static void *report_peaks(void *unused) {
  (void)unused;
  sigset_t blocked;
  sigemptyset(&blocked);
  sigaddset(&blocked, SIGPIPE);
  pthread_sigmask(SIG_BLOCK, &blocked, NULL);
  const struct timespec interval = { .tv_sec = 0, .tv_nsec = 250000000L };
  for (;;) {
    nanosleep(&interval, NULL);
    unsigned int peak = atomic_exchange_explicit(&peak_sample, 0, memory_order_relaxed);
    unsigned int clipped = atomic_exchange_explicit(&saturated_samples, 0, memory_order_relaxed);
    char line[64];
    int n = snprintf(line, sizeof(line), "%u %u\n", peak, clipped);
    if (n > 0 && (size_t)n < sizeof(line) && write(meter_fd, line, (size_t)n) < 0 && errno == EPIPE) return NULL;
  }
  return NULL;
}

__attribute__((constructor)) static void initialize_meter(void) {
  real_writei = (pcm_writei_fn)dlsym(RTLD_NEXT, "snd_pcm_writei");
  real_delay = (pcm_delay_fn)dlsym(RTLD_NEXT, "snd_pcm_delay");
  const char *fd_text = getenv("SAMNAT_METER_FD");
  if (!real_writei || !fd_text) return;
  char *end = NULL;
  pthread_t thread;
  long fd = strtol(fd_text, &end, 10);
  if (!end || *end || fd < 3 || fd > 1024) return;
  meter_fd = (int)fd;
  int flags = fcntl(meter_fd, F_GETFL);
  if (flags < 0 || fcntl(meter_fd, F_SETFL, flags | O_NONBLOCK) < 0) {
    meter_fd = -1;
  }
  const char *peak_report_text = getenv("SAMNAT_PEAK_REPORT");
  if (meter_fd >= 0 && (!peak_report_text || peak_report_text[0] != '0')) {
    if (pthread_create(&thread, NULL, report_peaks, NULL) == 0) {
      pthread_detach(thread);
      atomic_store(&peak_reporting_enabled, 1);
    } else meter_fd = -1;
  }
  const char *control_text = getenv("SAMNAT_LATENCY_CONTROL_FD");
  const char *result_text = getenv("SAMNAT_LATENCY_RESULT_FD");
  if (control_text && result_text) {
    long control = strtol(control_text, &end, 10);
    long result = strtol(result_text, &end, 10);
    if (control >= 3 && control <= 1024 && result >= 3 && result <= 1024) {
      latency_control_fd = (int)control;
      latency_result_fd = (int)result;
      int result_flags = fcntl(latency_result_fd, F_GETFL);
      if (result_flags >= 0) fcntl(latency_result_fd, F_SETFL, result_flags | O_NONBLOCK);
      if (pthread_create(&thread, NULL, read_latency_requests, NULL) == 0) pthread_detach(thread);
      else latency_control_fd = latency_result_fd = -1;
    }
  }
}

long snd_pcm_writei(void *pcm, const void *buffer, unsigned long frames) {
  if (!real_writei) { errno = ENOSYS; return -ENOSYS; }
  int latency_enabled = atomic_load_explicit(&latency_monitor_enabled, memory_order_relaxed);
  if (latency_enabled && atomic_load_explicit(&probe_armed, memory_order_relaxed) == 1) {
    unsigned long long started = atomic_load_explicit(&probe_started_ns, memory_order_relaxed);
    if (monotonic_ns() - started > 2500000000ULL) {
      int expected = 1;
      atomic_compare_exchange_strong(&probe_armed, &expected, 0);
    }
  }
  if (buffer && (latency_enabled || atomic_load_explicit(&peak_reporting_enabled, memory_order_relaxed))) {
    const int16_t *samples = buffer;
    unsigned int peak = 0, clipped = 0;
    int report_peak = atomic_load_explicit(&peak_reporting_enabled, memory_order_relaxed);
    for (unsigned long i = 0; i < frames * 2; ++i) {
      int value = samples[i];
      unsigned int magnitude = (unsigned int)(value < 0 ? -value : value);
      if (report_peak) {
        if (magnitude > peak) peak = magnitude;
        if (magnitude >= 32767) ++clipped;
      }
      if (magnitude > 512) {
        unsigned long long now = monotonic_ns();
        atomic_store_explicit(&last_active_ns, now, memory_order_relaxed);
        int expected = 1;
        if (atomic_compare_exchange_strong_explicit(&probe_armed, &expected, 0, memory_order_acquire, memory_order_relaxed)) {
          unsigned long long id = atomic_load(&probe_id);
          unsigned long long started = atomic_load(&probe_started_ns);
          unsigned long long queued_ns = 0;
          long queued_frames = 0;
          if (real_delay && real_delay(pcm, &queued_frames) == 0 && queued_frames > 0)
            queued_ns = (unsigned long long)queued_frames * 1000000000ULL / 44100ULL;
          queued_ns += (unsigned long long)(i / 2) * 1000000000ULL / 44100ULL;
          unsigned long long latency = now >= started ? now - started + queued_ns : queued_ns;
          char result[64];
          int result_length = snprintf(result, sizeof(result), "L %llu %llu\n", id, latency);
          if (result_length > 0 && (size_t)result_length < sizeof(result)) send_result(result, (size_t)result_length);
        }
      }
    }
    if (report_peak) {
      unsigned int previous = atomic_load_explicit(&peak_sample, memory_order_relaxed);
      while (peak > previous && !atomic_compare_exchange_weak_explicit(
        &peak_sample, &previous, peak, memory_order_relaxed, memory_order_relaxed)) {}
      if (clipped) atomic_fetch_add_explicit(&saturated_samples, clipped, memory_order_relaxed);
    }
  }
  return real_writei(pcm, buffer, frames);
}
