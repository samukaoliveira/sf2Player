#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <linux/uinput.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

static int emit(int fd, unsigned short type, unsigned short code, int value) {
    struct input_event ev = {0};
    ev.type = type; ev.code = code; ev.value = value;
    return write(fd, &ev, sizeof(ev)) == sizeof(ev) ? 0 : -1;
}
static int normalize(int value, struct input_absinfo *axis) {
    if (axis->maximum <= axis->minimum) return -1;
    long long v = (long long)(value - axis->minimum) * 4095 / (axis->maximum - axis->minimum);
    return v < 0 ? 0 : v > 4095 ? 4095 : (int)v;
}
static int median(const int *values, int count) {
    int sorted[5];
    for (int i = 0; i < count; i++) {
        int j = i;
        while (j > 0 && sorted[j - 1] > values[i]) { sorted[j] = sorted[j - 1]; j--; }
        sorted[j] = values[i];
    }
    return sorted[count / 2];
}
int main(int argc, char **argv) {
    if (argc != 2) return 2;
    int in = open(argv[1], O_RDONLY), out = open("/dev/uinput", O_WRONLY | O_NONBLOCK);
    if (in < 0 || out < 0) { perror("touch bridge open"); return 1; }
    struct input_absinfo x, y;
    if (ioctl(in, EVIOCGABS(ABS_X), &x) || ioctl(in, EVIOCGABS(ABS_Y), &y) || x.maximum <= x.minimum || y.maximum <= y.minimum) {
        fprintf(stderr, "touch bridge: limites ABS_X/ABS_Y inválidos\n"); return 1;
    }
    if (ioctl(out, UI_SET_EVBIT, EV_KEY) || ioctl(out, UI_SET_KEYBIT, BTN_LEFT) ||
        ioctl(out, UI_SET_EVBIT, EV_ABS) || ioctl(out, UI_SET_ABSBIT, ABS_X) ||
        ioctl(out, UI_SET_ABSBIT, ABS_Y)) { perror("touch bridge uinput"); return 1; }
    ioctl(out, UI_SET_PROPBIT, INPUT_PROP_POINTER);
    struct uinput_user_dev dev = {0};
    snprintf(dev.name, sizeof(dev.name), "SamNat Touch Mouse");
    dev.id.bustype = BUS_VIRTUAL; dev.id.vendor = 0x534e; dev.id.product = 1;
    dev.absmax[ABS_X] = dev.absmax[ABS_Y] = 4095;
    if (write(out, &dev, sizeof(dev)) != sizeof(dev) || ioctl(out, UI_DEV_CREATE)) { perror("touch bridge create"); return 1; }
    FILE *ready = fopen("/tmp/samnat-touch-bridge-ready", "w");
    if (ready) { fprintf(ready, "%ld %d %d %d %d\n", (long)getpid(), x.minimum, x.maximum, y.minimum, y.maximum); fclose(ready); }
    fprintf(stderr, "SamNat: touch bridge pronto; ABS X=%d..%d Y=%d..%d\n", x.minimum, x.maximum, y.minimum, y.maximum);
    int rawx = x.minimum, rawy = y.minimum, down = 0, changed = 0, positionChanged = 0;
    int samplesX[5], samplesY[5], sampleCount = 0, sampleNext = 0, emittedDown = 0;
    unsigned long touchStarted = 0, touchEnded = 0, missingPosition = 0, droppedEvents = 0;
    int resyncing = 0;
    char touchToken[80] = {0};
    double a=1, b=0, c=0, d=0, e=1, f=0;
    const char *matrix = getenv("SAMNAT_TOUCH_MATRIX");
    if (matrix && sscanf(matrix, "%lf,%lf,%lf,%lf,%lf,%lf", &a,&b,&c,&d,&e,&f) != 6) {
        fprintf(stderr, "SamNat: matriz de calibração inválida; usando padrão\n");
        a=1; b=0; c=0; d=0; e=1; f=0;
    }
    struct input_event ev;
    while (read(in, &ev, sizeof(ev)) == sizeof(ev)) {
        if (resyncing) {
            if (ev.type == EV_SYN && ev.code == SYN_REPORT) resyncing = 0;
            continue;
        }
        if (ev.type == EV_ABS && (ev.code == ABS_X || ev.code == ABS_Y)) {
            if (ev.code == ABS_X) rawx = ev.value; else rawy = ev.value;
            positionChanged = 1;
            changed = 1;
        } else if (ev.type == EV_KEY && ev.code == BTN_TOUCH) {
            down = ev.value != 0;
            if (down) {
                touchStarted++;
                sampleCount = 0; sampleNext = 0;
                touchToken[0] = '\0';
                FILE *request = fopen("/tmp/samnat-touch-calibration-request", "r");
                if (request) { if (fscanf(request, "%79s", touchToken) != 1) touchToken[0] = '\0'; fclose(request); }
                /* A new touch can reuse an unchanged axis, so the kernel may
                 * omit its ABS event. Read both current values as fallback. */
                struct input_absinfo currentX, currentY;
                if (ioctl(in, EVIOCGABS(ABS_X), &currentX) == 0 &&
                    ioctl(in, EVIOCGABS(ABS_Y), &currentY) == 0) {
                    rawx = currentX.value; rawy = currentY.value;
                    positionChanged = 1;
                }
            } else {
                touchEnded++;
            }
            changed = 1;
        } else if (ev.type == EV_SYN && ev.code == SYN_DROPPED) {
            droppedEvents++;
            fprintf(stderr, "SamNat: entrada touch perdeu eventos (SYN_DROPPED=%lu)\n", droppedEvents);
            if (emittedDown) {
                emit(out, EV_KEY, BTN_LEFT, 0); emit(out, EV_SYN, SYN_REPORT, 0);
                emittedDown = 0;
            }
            down = 0; changed = 0; positionChanged = 0; sampleCount = 0;
            touchToken[0] = '\0';
            resyncing = 1;
        } else if (ev.type == EV_SYN && ev.code == SYN_REPORT && changed) {
            if (down && positionChanged) {
                samplesX[sampleNext] = rawx; samplesY[sampleNext] = rawy;
                sampleNext = (sampleNext + 1) % 5;
                if (sampleCount < 5) sampleCount++;
            }
            if (!sampleCount) {
                if (!down) {
                    missingPosition++;
                    fprintf(stderr, "SamNat: touch sem posição (inícios=%lu fins=%lu sem_posição=%lu perdidos=%lu)\n",
                        touchStarted, touchEnded, missingPosition, droppedEvents);
                }
                changed = 0; positionChanged = 0; continue;
            }
            int filteredX = median(samplesX, sampleCount), filteredY = median(samplesY, sampleCount);
            int nx = normalize(filteredX, &x), ny = normalize(filteredY, &y);
            const char *requestPath = "/tmp/samnat-touch-calibration-request";
            if (access("/tmp/samnat-touch-calibration-active", F_OK) == 0) {
                FILE *request = fopen(requestPath, "r");
                char token[80] = {0};
                int valid = request && fscanf(request, "%79s", token) == 1;
                if (request) fclose(request);
                if (emittedDown) {
                    emit(out, EV_KEY, BTN_LEFT, 0); emit(out, EV_SYN, SYN_REPORT, 0);
                    emittedDown = 0;
                }
                if (!down && valid && touchToken[0] && strcmp(token, touchToken) == 0) {
                    FILE *response = fopen("/tmp/samnat-touch-calibration-response.tmp", "w");
                    if (response) {
                        fprintf(response, "%s %d %d %d %d %d\n", token, nx, ny, filteredX, filteredY, sampleCount);
                        if (fclose(response) == 0)
                            rename("/tmp/samnat-touch-calibration-response.tmp", "/tmp/samnat-touch-calibration-response");
                    }
                    unlink(requestPath);
                    sampleCount = 0;
                }
                changed = 0; positionChanged = 0;
                continue;
            }
            /* Calibration lives on the USB data partition. Reload it only
             * after the app drops a RAM-backed marker, never on every touch. */
            const char *reloadMarker = "/tmp/samnat-touch-calibration-reload";
            if (access(reloadMarker, F_OK) == 0) {
                unlink(reloadMarker);
                const char *calibrationFile = getenv("SAMNAT_TOUCH_CALIBRATION_FILE");
                if (calibrationFile) {
                    FILE *calibration = fopen(calibrationFile, "r");
                    if (calibration) {
                        double aa,bb,cc,dd,ee,ff;
                        if (fscanf(calibration, "%lf,%lf,%lf,%lf,%lf,%lf", &aa,&bb,&cc,&dd,&ee,&ff) == 6) {
                            a=aa; b=bb; c=cc; d=dd; e=ee; f=ff;
                        }
                        fclose(calibration);
                    }
                }
            }
            double ox = a * nx + b * ny + c, oy = d * nx + e * ny + f;
            int px = ox < 0 ? 0 : ox > 4095 ? 4095 : (int)ox;
            int py = oy < 0 ? 0 : oy > 4095 ? 4095 : (int)oy;
            emit(out, EV_ABS, ABS_X, px); emit(out, EV_ABS, ABS_Y, py);
            if (down && !emittedDown) { emit(out, EV_KEY, BTN_LEFT, 1); emittedDown = 1; }
            if (!down && emittedDown) { emit(out, EV_KEY, BTN_LEFT, 0); emittedDown = 0; }
            emit(out, EV_SYN, SYN_REPORT, 0);
            if (!down) {
                fprintf(stderr, "SamNat: touch filtrado x=%d y=%d amostras=%d\n", filteredX, filteredY, sampleCount);
                sampleCount = 0;
            }
            changed = 0; positionChanged = 0;
        }
    }
    unlink("/tmp/samnat-touch-bridge-ready");
    ioctl(out, UI_DEV_DESTROY); close(out); close(in);
    return 0;
}
