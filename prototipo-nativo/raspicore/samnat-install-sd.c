// piCore 14.1 / Pi 3B+. The sole writable physical device is the built-in SD slot.
#define _GNU_SOURCE
#include <errno.h>
#include <dirent.h>
#include <fcntl.h>
#include <limits.h>
#include <mntent.h>
#include <sys/mount.h>
#include <linux/fs.h>
#include <linux/loop.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/wait.h>
#include <unistd.h>

#define MIB (1024ULL * 1024)
#define DATA_OFFSET (68 * MIB)
#define SD "/dev/mmcblk0"
#define SYS "/sys/block/mmcblk0/"
#define MEDIA "samnat-synth-data/sd-boot.fat"
#define SCRIPT "/usr/local/bin/samnat-sd-files"
#define UPDATE_SCRIPT "/usr/local/bin/samnat-update-app"

static char target[] = "/tmp/samnat-sd-XXXXXX";
static char usb_target[] = "/tmp/samnat-usb-XXXXXX";
static int mounted, created, usb_mounted, usb_created;

static void cleanup(void) {
    if (mounted) umount2(target, MNT_DETACH);
    if (created) rmdir(target);
    if (usb_mounted) umount2(usb_target, MNT_DETACH);
    if (usb_created) rmdir(usb_target);
}

static void fail(const char *message) {
    fprintf(stderr, "ERRO %s\n", message);
    exit(1);
}

static void read_line(const char *path, char *out, size_t size) {
    FILE *f = fopen(path, "r");
    if (!f || !fgets(out, size, f)) fail("Não foi possível identificar a mídia.");
    out[strcspn(out, "\r\n")] = 0;
    fclose(f);
}

static void require_usb(void) {
    char cmd[4096], path[4096], sys[128], node[32], letter;
    struct stat src, dev;
    int end = 0;
    read_line("/proc/cmdline", cmd, sizeof cmd);
    if (!strstr(cmd, " samnat_install=usb ") ||
        !realpath("/etc/sysconfig/tcedir", path) ||
        sscanf(path, "/mnt/sd%c2/tce%n", &letter, &end) != 1 || !end || path[end] ||
        letter < 'a' || letter > 'z')
        fail("Inicie pelo pendrive instalador do SamNat.");
    snprintf(node, sizeof node, "/dev/sd%c2", letter);
    snprintf(sys, sizeof sys, "/sys/block/sd%c/device", letter);
    if (stat(node, &dev) || !S_ISBLK(dev.st_mode) || stat(path, &src) ||
        src.st_dev != dev.st_rdev || chdir(path) || !realpath(sys, path) || !strstr(path, "/usb"))
        fail("A partição do SamNat precisa estar em um pendrive USB.");
}

static int connect_card(int writing, int exclusive, char token[96], uint64_t *bytes) {
    char cid[64], type[16], numbers[32];
    unsigned maj, min;
    unsigned long long seq;
    struct stat st;
    int ro, sector_size;
    int flags = (writing ? O_RDWR : O_RDONLY) | O_CLOEXEC | O_NOFOLLOW;
    if (exclusive) flags |= O_EXCL;
    int fd = open(SD, flags);
    if (fd < 0) fail(errno == EBUSY ? "O cartão está em uso. Desmonte-o antes de instalar."
                                   : "Insira um microSD gravável no slot do Raspberry.");
    read_line(SYS "device/type", type, sizeof type);
    read_line(SYS "device/cid", cid, sizeof cid);
    read_line(SYS "dev", numbers, sizeof numbers);
    if (strcmp(type, "SD") || strlen(cid) != 32 || strspn(cid, "0123456789abcdefABCDEF") != 32 ||
        sscanf(numbers, "%u:%u", &maj, &min) != 2 || fstat(fd, &st) || !S_ISBLK(st.st_mode) ||
        st.st_rdev != makedev(maj, min) || ioctl(fd, BLKGETDISKSEQ, &seq) ||
        ioctl(fd, BLKSSZGET, &sector_size) || sector_size != 512 ||
        ioctl(fd, BLKGETSIZE64, bytes) || ioctl(fd, BLKROGET, &ro) || ro)
        fail("O dispositivo não foi reconhecido como microSD gravável.");
    if (*bytes < 6468 * MIB || *bytes / 512 > UINT32_MAX)
        fail("Use um cartão de 8 GB a 2 TB.");
    snprintf(token, 96, "%s-%llu", cid, seq);
    return fd;
}

static void unmount_sd_partitions(void) {
    char *mountpoints[32];
    size_t count = 0;
    FILE *mounts = setmntent("/proc/mounts", "r");
    if (!mounts) fail("Não foi possível conferir as partições montadas do cartão.");
    struct mntent *entry;
    const size_t prefix = sizeof(SD) - 1;
    while ((entry = getmntent(mounts))) {
        if (strncmp(entry->mnt_fsname, SD, prefix) != 0) continue;
        const char *partition = entry->mnt_fsname + prefix;
        if (*partition++ != 'p' || !*partition ||
            strspn(partition, "0123456789") != strlen(partition)) continue;
        if (count == sizeof mountpoints / sizeof mountpoints[0]) {
            endmntent(mounts);
            fail("O cartão tem muitas partições montadas para instalar com segurança.");
        }
        mountpoints[count] = strdup(entry->mnt_dir);
        if (!mountpoints[count++]) {
            endmntent(mounts);
            fail("Sem memória para desmontar as partições do cartão.");
        }
    }
    endmntent(mounts);
    for (size_t i = 0; i < count; i++) {
        if (umount2(mountpoints[i], 0) < 0 && errno != EINVAL && errno != ENOENT) {
            for (size_t j = i; j < count; j++) free(mountpoints[j]);
            fail("Feche os aplicativos que usam o cartão; não consegui desmontar suas partições.");
        }
        free(mountpoints[i]);
    }
}

// Pin this exact open card, including during formatting. A hot swap cannot
// redirect a later operation by reusing the same /dev/mmcblk0p2 path.
static int map_data(int card, uint64_t bytes, char loop[64]) {
    int ctl = open("/dev/loop-control", O_RDWR | O_CLOEXEC);
    int n = ioctl(ctl, LOOP_CTL_GET_FREE);
    if (n < 0) fail("Não foi possível reservar o dispositivo de instalação.");
    close(ctl);
    snprintf(loop, 64, "/dev/loop%d", n);
    int fd = -1;
    for (int i = 0; i < 40 && fd < 0; i++) {
        fd = open(loop, O_RDWR | O_CLOEXEC | O_NOFOLLOW);
        if (fd < 0) usleep(50000);
    }
    struct loop_config cfg = { .fd = card, .info = {
        .lo_offset = DATA_OFFSET, .lo_sizelimit = bytes - DATA_OFFSET,
        .lo_flags = LO_FLAGS_AUTOCLEAR
    }};
    struct stat st;
    if (fd < 0 || fstat(fd, &st) || !S_ISBLK(st.st_mode) ||
        major(st.st_rdev) != 7 || minor(st.st_rdev) != (unsigned)n ||
        ioctl(fd, LOOP_CONFIGURE, &cfg))
        fail("Falha ao reservar a partição de dados do cartão.");
    return fd;
}

static void run(char *const args[], const char *error) {
    int status;
    pid_t pid = fork();
    if (!pid) {
        execv(args[0], args);
        _exit(127);
    }
    if (pid < 0 || waitpid(pid, &status, 0) != pid ||
        !WIFEXITED(status) || WEXITSTATUS(status)) fail(error);
}

static void transfer(int fd, void *buf, size_t count, off_t offset, int writing) {
    ssize_t n = writing ? pwrite(fd, buf, count, offset) : pread(fd, buf, count, offset);
    if (n != (ssize_t)count) fail("Erro de leitura ou gravação. Verifique o cartão e o pendrive.");
}

static void partition(unsigned char *p, int type, uint32_t start, uint32_t count) {
    memcpy(p + 1, "\xfe\xff\xff", 3);
    p[4] = type;
    memcpy(p + 5, "\xfe\xff\xff", 3);
    // Raspberry Pi and the packaging host both use little endian.
    memcpy(p + 8, &start, 4);
    memcpy(p + 12, &count, 4);
}

static unsigned char buffer[MIB], check[MIB];

static void make_mbr(unsigned char mbr[512], uint64_t bytes) {
    partition(mbr + 446, 0x0c, 8192, 131072);
    partition(mbr + 462, 0x83, 139264, bytes / 512 - 139264);
    memcpy(mbr + 440, "SNSD", 4);
    mbr[510] = 0x55;
    mbr[511] = 0xaa;
}

// Only update media laid out by this installer. Check the exact partitions
// before using DATA_OFFSET, then the ext4 superblock magic and volume name.
static void require_samnat_card(int card, uint64_t bytes) {
    unsigned char expected[512] = {0}, actual[512], sb[1024];
    make_mbr(expected, bytes);
    transfer(card, actual, sizeof actual, 0, 0);
    transfer(card, sb, sizeof sb, DATA_OFFSET + 1024, 0);
    if (memcmp(actual + 440, expected + 440, 72) ||
        sb[0x38] != 0x53 || sb[0x39] != 0xef ||
        memcmp(sb + 0x78, "piCore64_SD", sizeof "piCore64_SD"))
        fail("Insira o microSD já instalado pelo SamNat. O cartão não foi alterado.");
}

static int active_tce(char tce[PATH_MAX], char root[PATH_MAX]) {
    char resolved[PATH_MAX];
    if (!realpath("/etc/sysconfig/tcedir", resolved)) return 0;
    size_t len = strlen(resolved);
    if (len < 5 || strcmp(resolved + len - 4, "/tce")) return 0;
    if (len >= PATH_MAX) return 0;
    strcpy(tce, resolved);
    strcpy(root, resolved);
    root[len - 4] = 0;
    return 1;
}

static int usb_device(const char *tce, char *partition, size_t size) {
    char sys[PATH_MAX], resolved[PATH_MAX], dev[32];
    struct stat block, dir;
    int end = 0;
    char letter;
    if (sscanf(tce, "/mnt/sd%c2/tce%n", &letter, &end) != 1 || !end || tce[end] ||
        letter < 'a' || letter > 'z') return 0;
    snprintf(dev, sizeof dev, "/dev/sd%c2", letter);
    snprintf(sys, sizeof sys, "/sys/block/sd%c/device", letter);
    if (!realpath(sys, resolved) || !strstr(resolved, "/usb") ||
        stat(dev, &block) || !S_ISBLK(block.st_mode) ||
        stat(tce, &dir) || dir.st_dev != block.st_rdev) return 0;
    if (strlen(dev) >= size) return 0;
    strcpy(partition, dev);
    return 1;
}

static int has_regular_file(const char *path) {
    struct stat st;
    return !lstat(path, &st) && S_ISREG(st.st_mode) && st.st_size > 0;
}

static int valid_usb_tce(const char *root) {
    char path[PATH_MAX];
    if (snprintf(path, sizeof path, "%s/tce/samnat-synth-data/sd-boot.fat", root) >= (int)sizeof path ||
        !has_regular_file(path)) return 0;
    if (snprintf(path, sizeof path, "%s/tce/onboot.lst", root) >= (int)sizeof path ||
        !has_regular_file(path)) return 0;
    FILE *f = fopen(path, "r");
    if (!f) return 0;
    char line[256];
    int found = 0;
    while (fgets(line, sizeof line, f)) {
        line[strcspn(line, "\r\n")] = 0;
        if (!strcmp(line, "SamNatSynth.tcz")) found = 1;
    }
    fclose(f);
    if (!found) return 0;
    if (snprintf(path, sizeof path, "%s/tce/optional/SamNatSynth.tcz", root) >= (int)sizeof path ||
        !has_regular_file(path)) return 0;
    return 1;
}

static int already_mounted(const char *device, char root[PATH_MAX]) {
    FILE *mounts = setmntent("/proc/mounts", "r");
    if (!mounts) return 0;
    struct mntent *entry;
    int found = 0;
    while ((entry = getmntent(mounts))) {
        if (!strcmp(entry->mnt_fsname, device) && !strcmp(entry->mnt_type, "ext4")) {
            if (strlen(entry->mnt_dir) + 1 < PATH_MAX) {
                strcpy(root, entry->mnt_dir);
                found = 1;
            }
            break;
        }
    }
    endmntent(mounts);
    return found;
}

static int connected_usb_root(char root[PATH_MAX], int keep_mounted) {
    char active[PATH_MAX], active_root[PATH_MAX], device[64];
    if (active_tce(active, active_root) && usb_device(active, device, sizeof device) &&
        valid_usb_tce(active_root)) {
        strcpy(root, active_root);
        return 1;
    }

    DIR *blocks = opendir("/sys/block");
    if (!blocks) fail("Não foi possível procurar o pendrive USB.");
    struct dirent *entry;
    int matches = 0;
    char selected[PATH_MAX] = {0};
    char preserved[PATH_MAX] = {0};
    int preserved_owned = 0;
    while ((entry = readdir(blocks))) {
        if (strncmp(entry->d_name, "sd", 2) || entry->d_name[2] < 'a' ||
            entry->d_name[2] > 'z' || entry->d_name[3]) continue;
        char sys[PATH_MAX], resolved[PATH_MAX], partition[PATH_MAX], node[64];
        if (snprintf(sys, sizeof sys, "/sys/block/%s/device", entry->d_name) >= (int)sizeof sys ||
            !realpath(sys, resolved) || !strstr(resolved, "/usb")) continue;
        if (snprintf(partition, sizeof partition, "/sys/block/%s/%s2", entry->d_name, entry->d_name) >=
            (int)sizeof partition || access(partition, F_OK)) continue;
        if (snprintf(node, sizeof node, "/dev/%s2", entry->d_name) >= (int)sizeof node) continue;
        struct stat block;
        if (stat(node, &block) || !S_ISBLK(block.st_mode)) continue;
        char candidate[PATH_MAX];
        int owned = 0;
        if (!already_mounted(node, candidate)) {
            char fresh[] = "/tmp/samnat-usb-XXXXXX";
            if (!mkdtemp(fresh)) {
                closedir(blocks);
                fail("Não foi possível preparar a leitura do pendrive.");
            }
            if (mount(node, fresh, "ext4", MS_RDONLY | MS_NODEV | MS_NOSUID | MS_NOEXEC, NULL)) {
                rmdir(fresh);
                continue;
            }
            owned = 1;
            strcpy(candidate, fresh);
        }
        if (!valid_usb_tce(candidate)) {
            if (owned) {
                umount2(candidate, 0);
                rmdir(candidate);
            }
            continue;
        }
        if (++matches > 1) {
            if (owned) {
                umount2(candidate, 0);
                rmdir(candidate);
            }
            if (preserved_owned) {
                umount2(preserved, 0);
                rmdir(preserved);
            }
            closedir(blocks);
            fail("Conecte apenas um pendrive instalador do SamNat.");
        }
        if (owned) {
            if (keep_mounted) {
                strcpy(preserved, candidate);
                preserved_owned = 1;
            } else {
                strcpy(usb_target, candidate);
                usb_mounted = usb_created = 1;
            }
        }
        strcpy(selected, candidate);
    }
    closedir(blocks);
    if (!matches) fail("Conecte o pendrive instalador do SamNat para buscar atualizações.");
    strcpy(root, selected);
    return 1;
}

static int package_digest(const char *tce, char digest[33]) {
    char path[PATH_MAX], package[PATH_MAX];
    if (snprintf(path, sizeof path, "%s/optional/SamNatSynth.tcz.md5.txt", tce) >= (int)sizeof path ||
        snprintf(package, sizeof package, "%s/optional/SamNatSynth.tcz", tce) >= (int)sizeof package ||
        !has_regular_file(path) || !has_regular_file(package)) return 0;
    FILE *file = fopen(path, "r");
    if (!file) return 0;
    char line[128], name[80];
    int ok = fgets(line, sizeof line, file) != NULL;
    fclose(file);
    if (!ok || strlen(line) < 34 || line[32] != ' ' ||
        sscanf(line + 34, "%79s", name) != 1 || strcmp(name, "SamNatSynth.tcz")) return 0;
    for (int i = 0; i < 32; i++)
        if (!((line[i] >= '0' && line[i] <= '9') ||
              (line[i] >= 'a' && line[i] <= 'f') ||
              (line[i] >= 'A' && line[i] <= 'F'))) return 0;
    memcpy(digest, line, 32);
    digest[32] = 0;
    return 1;
}

static void connected_update(const char *expected_token, int probe) {
    char tce[PATH_MAX], active_root[PATH_MAX], source_root[PATH_MAX];
    char active_device[64], token[96], usb_digest[33], installed_digest[33];
    uint64_t bytes;
    atexit(cleanup);
    int usb_boot, card = connect_card(0, 0, token, &bytes);
    require_samnat_card(card, bytes);
    if (expected_token && strcmp(expected_token, token)) {
        close(card);
        fail("O microSD mudou. Faça a busca novamente.");
    }
    if (!active_tce(tce, active_root)) {
        close(card);
        fail("Não encontrei a pasta persistente TCE do piCore.");
    }
    usb_boot = usb_device(tce, active_device, sizeof active_device);
    if (usb_boot) {
        if (!valid_usb_tce(active_root)) {
            close(card);
            fail("O pendrive ativo não contém a extensão do SamNat.");
        }
        strcpy(source_root, active_root);
    } else {
        if (strcmp(tce, "/mnt/mmcblk0p2/tce") || strcmp(active_root, "/mnt/mmcblk0p2")) {
            close(card);
            fail("A origem precisa ser o instalador USB ou o microSD do SamNat.");
        }
        struct stat block, dir;
        if (stat("/dev/mmcblk0p2", &block) || !S_ISBLK(block.st_mode) ||
            stat(tce, &dir) || dir.st_dev != block.st_rdev) {
            close(card);
            fail("A pasta TCE atual não pertence ao microSD do SamNat.");
        }
        connected_usb_root(source_root, 0);
    }

    char source_tce[PATH_MAX], destination_tce[PATH_MAX];
    if (snprintf(source_tce, sizeof source_tce, "%s/tce", source_root) >= (int)sizeof source_tce) {
        close(card);
        fail("Caminho do pendrive inválido.");
    }
    if (!package_digest(source_tce, usb_digest)) {
        close(card);
        fail("O pacote do pendrive está incompleto ou sem MD5 válido.");
    }

    int data = -1;
    if (usb_boot) {
        if (!mkdtemp(target)) {
            close(card);
            fail("Sem espaço na memória temporária.");
        }
        created = 1;
        char loop[64];
        data = map_data(card, bytes, loop);
        if (mount(loop, target, "ext4", MS_RDONLY | MS_NODEV | MS_NOSUID | MS_NOEXEC, NULL)) {
            close(data);
            close(card);
            fail("Não foi possível ler os dados atuais do microSD.");
        }
        mounted = 1;
        if (snprintf(destination_tce, sizeof destination_tce, "%s/tce", target) >=
            (int)sizeof destination_tce) {
            close(data);
            close(card);
            fail("Caminho do microSD inválido.");
        }
    } else {
        strcpy(destination_tce, tce);
    }
    if (!package_digest(destination_tce, installed_digest)) {
        close(card);
        fail("O microSD não contém o pacote SamNat instalado.");
    }
    if (probe) {
        printf("%s %llu %s %s\n", token, bytes / MIB, installed_digest, usb_digest);
        if (data >= 0) close(data);
        close(card);
        return;
    }
    if (usb_boot) {
        if (umount(target)) {
            close(data);
            close(card);
            fail("Não foi possível fechar a leitura do microSD.");
        }
        mounted = 0;
        if (data >= 0) close(data);
        puts("6 Preparando o microSD");
        unmount_sd_partitions();
        close(card);
        uint64_t locked_bytes;
        char locked_token[96], loop[64];
        card = connect_card(1, 1, locked_token, &locked_bytes);
        if (strcmp(locked_token, token) || locked_bytes != bytes) {
            close(card);
            fail("O cartão mudou durante a preparação. Faça a busca novamente.");
        }
        data = map_data(card, bytes, loop);
        if (mount(loop, target, "ext4", MS_NODEV | MS_NOSUID | MS_NOEXEC, NULL)) {
            close(data);
            close(card);
            fail("Não foi possível abrir os dados do microSD.");
        }
        mounted = 1;
        char source_optional[PATH_MAX];
        if (snprintf(source_optional, sizeof source_optional, "%s/tce/optional", source_root) >=
            (int)sizeof source_optional) fail("Caminho do pendrive inválido.");
        run((char *[]){"/bin/sh", UPDATE_SCRIPT, source_optional, target, NULL},
            "Falha ao atualizar o aplicativo. Confira o espaço e os arquivos.");
        if (umount(target)) fail("Falha ao sincronizar os dados do microSD.");
        mounted = 0;
        if (fsync(data) || fsync(card)) fail("Falha ao gravar a atualização.");
        close(data);
        close(card);
    } else {
        char source_optional[PATH_MAX];
        if (snprintf(source_optional, sizeof source_optional, "%s/tce/optional", source_root) >=
            (int)sizeof source_optional) fail("Caminho do pendrive inválido.");
        run((char *[]){"/bin/sh", UPDATE_SCRIPT, source_optional, active_root, NULL},
            "Falha ao atualizar o aplicativo. Confira o espaço e os arquivos.");
        close(card);
    }
    puts("100 Aplicativo atualizado");
}

static void update_app(int card, uint64_t bytes) {
    char loop[64];
    require_samnat_card(card, bytes);
    int data = map_data(card, bytes, loop);
    if (mount(loop, target, "ext4", MS_NODEV | MS_NOSUID | MS_NOEXEC, NULL))
        fail("Não foi possível abrir os dados do SamNat no microSD.");
    mounted = 1;
    run((char *[]){"/bin/sh", UPDATE_SCRIPT, "optional", target, NULL},
        "Falha ao atualizar o aplicativo. Confira o espaço e os arquivos do SamNat.");
    if (umount(target)) fail("Falha ao desmontar o microSD após a atualização.");
    mounted = 0;
    if (fsync(data) || fsync(card)) fail("Falha ao sincronizar a atualização.");
    close(data);
    puts("100 Aplicativo atualizado");
}

static void publish_boot(int card, int boot, uint64_t bytes) {
    unsigned char mbr[512] = {0};
    make_mbr(mbr, bytes);
    for (int i = 0; i < 64; i++) {
        transfer(boot, buffer, MIB, i * MIB, 0);
        transfer(card, buffer, MIB, (4 + i) * MIB, 1);
    }
    if (fsync(card) || ioctl(card, BLKFLSBUF)) fail("Falha ao sincronizar a inicialização.");
    for (int i = 0; i < 64; i++) {
        transfer(boot, buffer, MIB, i * MIB, 0);
        transfer(card, check, MIB, (4 + i) * MIB, 0);
        if (memcmp(buffer, check, MIB)) fail("A cópia da partição de boot não confere.");
    }
    transfer(card, mbr, sizeof mbr, 0, 1);
    if (fsync(card) || ioctl(card, BLKFLSBUF)) fail("Erro ao finalizar o microSD.");
    transfer(card, check, sizeof mbr, 0, 0);
    if (memcmp(mbr, check, sizeof mbr)) fail("A tabela de partições não confere.");
}

int main(int argc, char **argv) {
    int mount_soundfont_usb = argc == 2 && !strcmp(argv[1], "--mount-soundfont-usb");
    if (mount_soundfont_usb) {
        if (geteuid()) fail("O acesso ao pendrive precisa ser iniciado pelo sistema do SamNat.");
        clearenv();
        setenv("PATH", "/usr/sbin:/sbin:/bin:/usr/bin", 1);
        setvbuf(stdout, NULL, _IOLBF, 0);
        char root[PATH_MAX], soundfonts[PATH_MAX];
        connected_usb_root(root, 1);
        if (snprintf(soundfonts, sizeof soundfonts, "%s/tce/samnat-synth-data/soundfonts", root) >=
            (int)sizeof soundfonts) fail("Caminho dos timbres no pendrive inválido.");
        struct stat dir;
        if (stat(soundfonts, &dir) || !S_ISDIR(dir.st_mode))
            fail("A pasta de timbres não existe no pendrive SamNat.");
        printf("%s\n", soundfonts);
        return 0;
    }
    int connected_probe = argc == 2 && !strcmp(argv[1], "--check-connected-update");
    int connected_apply = argc == 3 && !strcmp(argv[1], "--apply-connected-update");
    if (connected_probe || connected_apply) {
        if (geteuid()) fail("O atualizador precisa ser iniciado pelo sistema do SamNat.");
        clearenv();
        setenv("PATH", "/usr/sbin:/sbin:/bin:/usr/bin", 1);
        setvbuf(stdout, NULL, _IOLBF, 0);
        connected_update(connected_apply ? argv[2] : NULL, connected_probe);
        return 0;
    }
    int update = (argc == 2 && !strcmp(argv[1], "--probe-update")) ||
                 (argc == 3 && !strcmp(argv[1], "--update"));
    int probe = argc == 2 && (update || !strcmp(argv[1], "--probe"));
    if (!update && !probe && !(argc == 3 && !strcmp(argv[1], "--install"))) return 2;
    if (geteuid()) fail("O instalador precisa ser iniciado pelo sistema do SamNat.");
    clearenv();
    setenv("PATH", "/usr/sbin:/sbin:/bin:/usr/bin", 1);
    setvbuf(stdout, NULL, _IOLBF, 0);
    require_usb();
    int boot = -1;
    if (!update) {
        struct stat image;
        boot = open(MEDIA, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
        if (boot < 0 || fstat(boot, &image) || !S_ISREG(image.st_mode) || image.st_size != 64 * MIB)
            fail("Arquivo de instalação ausente no pendrive.");
    }
    uint64_t bytes;
    char token[96], loop[64];
    int card = connect_card(0, 0, token, &bytes);
    if (update) require_samnat_card(card, bytes);
    if (probe) {
        printf("%s %llu\n", token, bytes / MIB);
        close(card);
        return 0;
    }
    if (strcmp(argv[2], token)) fail("O cartão mudou. Abra o instalador novamente.");
    if (!mkdtemp(target)) fail("Sem espaço na memória temporária.");
    created = 1;
    atexit(cleanup);
    if (!update) {
        puts("3 Conferindo o pendrive");
        run((char *[]){"/bin/sh", SCRIPT, "check", NULL}, "Confira os arquivos do pendrive.");
    }
    puts("6 Desmontando as partições atuais do microSD");
    unmount_sd_partitions();
    close(card);
    uint64_t locked_bytes;
    char locked_token[96];
    card = connect_card(1, 1, locked_token, &locked_bytes);
    if (strcmp(locked_token, token) || locked_bytes != bytes)
        fail("O cartão mudou durante a preparação. Abra o instalador novamente.");
    if (update) {
        update_app(card, bytes);
        close(card);
        return 0;
    }
    int data = map_data(card, bytes, loop);
    puts("8 Preparando o microSD");
    // Erase the old MBR, FAT header and both GPT headers only after validation.
    for (int i = 0; i < 5; i++) transfer(card, buffer, MIB, i * MIB, 1);
    transfer(card, buffer, MIB, bytes - MIB, 1);
    if (fsync(card)) fail("Falha ao preparar o cartão.");
    run((char *[]){"/usr/sbin/mke2fs", "-q", "-F", "-t", "ext4", "-E", "nodiscard",
                   "-m", "0", "-L", "piCore64_SD", loop, NULL}, "Falha ao formatar a partição de dados.");
    unsigned long flags = MS_NODEV | MS_NOSUID | MS_NOEXEC;
    if (mount(loop, target, "ext4", flags, NULL)) fail("Falha ao montar o cartão.");
    mounted = 1;
    run((char *[]){"/bin/sh", SCRIPT, "copy", target, NULL}, "Falha ao copiar os dados.");
    if (umount(target)) fail("Falha ao sincronizar os dados.");
    mounted = 0;
    if (fsync(data) || ioctl(data, BLKFLSBUF) || fsync(card) || ioctl(card, BLKFLSBUF))
        fail("Falha ao gravar os dados do cartão.");
    if (mount(loop, target, "ext4", flags | MS_RDONLY, NULL)) fail("Falha ao reabrir o cartão.");
    mounted = 1;
    run((char *[]){"/bin/sh", SCRIPT, "verify", target, NULL}, "A verificação dos dados falhou.");
    if (umount(target)) fail("O cartão ainda está em uso.");
    mounted = 0;
    close(data);
    puts("96 Gravando e verificando o boot");
    publish_boot(card, boot, bytes);
    close(card);
    puts("100 Instalação concluída");
    return 0;
}
