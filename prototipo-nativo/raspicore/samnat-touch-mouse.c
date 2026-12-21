#include <errno.h>
#include <ctype.h>
#include <fcntl.h>
#include <linux/input.h>
#include <linux/uinput.h>
#include <math.h>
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
static int parse_calibration(const char *text, double *coefficients, int *rotation) {
    int count = 0;
    const char *cursor = text;
    /* Calibration files written before the rotation= header were created at
     * 90 degrees. Keeping that legacy origin lets a 270-degree display invert
     * both output axes below, while new files carry their own explicit angle.
     */
    int saved_rotation = 90;
    if (strncmp(cursor, "rotation=", 9) == 0) {
        char *end = NULL;
        errno = 0;
        long value = strtol(cursor + 9, &end, 10);
        if (end == cursor + 9 || errno || *end != ';' ||
            (value != 0 && value != 90 && value != 180 && value != 270)) return 0;
        saved_rotation = (int)value;
        cursor = end + 1;
    }
    while (count < 12) {
        char *end = NULL;
        errno = 0;
        double value = strtod(cursor, &end);
        if (end == cursor || errno || !isfinite(value)) break;
        coefficients[count++] = value;
        cursor = end;
        if (*cursor != ',') break;
        cursor++;
    }
    while (isspace((unsigned char)*cursor)) cursor++;
    if (*cursor != '\0' || (count != 6 && count != 12)) return 0;
    if (rotation) *rotation = saved_rotation;
    return count;
}
static int parse_rotation(const char *text, int fallback) {
    if (!text || !*text) return fallback;
    char *end = NULL;
    errno = 0;
    long value = strtol(text, &end, 10);
    while (end && isspace((unsigned char)*end)) end++;
    if (end == text || errno || (end && *end) ||
        (value != 0 && value != 90 && value != 180 && value != 270)) return fallback;
    return (int)value;
}
static double map_axis(const double *coefficients, int polynomial, int nx, int ny) {
    if (!polynomial) return coefficients[0] * nx + coefficients[1] * ny + coefficients[2];
    double x = nx / 4095.0, y = ny / 4095.0;
    return coefficients[0] * x * x + coefficients[1] * y * y + coefficients[2] * x * y
        + coefficients[3] * x + coefficients[4] * y + coefficients[5];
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
    int calibrationTouch = 0;
    double calibration[12] = {1, 0, 0, 0, 1, 0};
    int calibrationCount = 6;
    int displayRotation = parse_rotation(getenv("SAMNAT_DISPLAY_ROTATION"), 270);
    int calibrationRotation = displayRotation;
    int invertCalibration;
    const char *matrix = getenv("SAMNAT_TOUCH_MATRIX");
    if (matrix && (calibrationCount = parse_calibration(matrix, calibration, &calibrationRotation)) == 0) {
        fprintf(stderr, "SamNat: matriz de calibração inválida; usando padrão\n");
        calibration[0]=1; calibration[1]=0; calibration[2]=0;
        calibration[3]=0; calibration[4]=1; calibration[5]=0;
        calibrationCount=6;
    }
    invertCalibration = (displayRotation - calibrationRotation + 360) % 360 == 180;
    fprintf(stderr, "SamNat: rotação display=%d°, calibração=%d°, inverter eixos=%s\n",
        displayRotation, calibrationRotation, invertCalibration ? "sim" : "não");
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
                calibrationTouch = access("/tmp/samnat-touch-calibration-active", F_OK) == 0;
                if (calibrationTouch) {
                    FILE *request = fopen("/tmp/samnat-touch-calibration-request", "r");
                    if (request) { if (fscanf(request, "%79s", touchToken) != 1) touchToken[0] = '\0'; fclose(request); }
                } else {
                    const char *reloadMarker = "/tmp/samnat-touch-calibration-reload";
                    if (access(reloadMarker, F_OK) == 0) {
                        unlink(reloadMarker);
                        const char *calibrationFile = getenv("SAMNAT_TOUCH_CALIBRATION_FILE");
                        if (calibrationFile) {
                            FILE *calibrationFileHandle = fopen(calibrationFile, "r");
                            if (calibrationFileHandle) {
                                char calibrationText[512];
                                if (fgets(calibrationText, sizeof(calibrationText), calibrationFileHandle)) {
                                    double updated[12] = {0};
                                    int updatedRotation = calibrationRotation;
                                    int updatedCount = parse_calibration(calibrationText, updated, &updatedRotation);
                                    if (updatedCount) {
                                        memcpy(calibration, updated, sizeof(calibration));
                                        calibrationCount = updatedCount;
                                        calibrationRotation = updatedRotation;
                                        invertCalibration = (displayRotation - calibrationRotation + 360) % 360 == 180;
                                        fprintf(stderr, "SamNat: calibração recarregada em %d°; inverter eixos=%s\n",
                                            calibrationRotation, invertCalibration ? "sim" : "não");
                                    }
                                }
                                fclose(calibrationFileHandle);
                            }
                        }
                    }
                }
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
            if (calibrationTouch) {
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
                if (!down) calibrationTouch = 0;
                continue;
            }
            int polynomial = calibrationCount == 12;
            double ox = map_axis(calibration, polynomial, nx, ny);
            double oy = map_axis(calibration + (polynomial ? 6 : 3), polynomial, nx, ny);
            int px = ox < 0 ? 0 : ox > 4095 ? 4095 : (int)ox;
            int py = oy < 0 ? 0 : oy > 4095 ? 4095 : (int)oy;
            if (invertCalibration) {
                px = 4095 - px;
                py = 4095 - py;
            }
            emit(out, EV_ABS, ABS_X, px); emit(out, EV_ABS, ABS_Y, py);
            if (down && !emittedDown) { emit(out, EV_KEY, BTN_LEFT, 1); emittedDown = 1; }
            if (!down && emittedDown) { emit(out, EV_KEY, BTN_LEFT, 0); emittedDown = 0; }
            emit(out, EV_SYN, SYN_REPORT, 0);
            if (!down) sampleCount = 0;
            changed = 0; positionChanged = 0;
        }
    }
    unlink("/tmp/samnat-touch-bridge-ready");
    ioctl(out, UI_DEV_DESTROY); close(out); close(in);
    return 0;
}
