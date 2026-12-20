// piCore 14.1 / Pi 3B+. The sole writable physical device is the built-in SD slot.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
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

static char target[] = "/tmp/samnat-sd-XXXXXX";
static int mounted, created;

static void cleanup(void) {
    if (mounted) umount2(target, MNT_DETACH);
    if (created) rmdir(target);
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

static void publish_boot(int card, int boot, uint64_t bytes) {
    unsigned char mbr[512] = {0};
    partition(mbr + 446, 0x0c, 8192, 131072);
    partition(mbr + 462, 0x83, 139264, bytes / 512 - 139264);
    memcpy(mbr + 440, "SNSD", 4);
    mbr[510] = 0x55;
    mbr[511] = 0xaa;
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
    int probe = argc == 2 && !strcmp(argv[1], "--probe");
    if (!probe && !(argc == 3 && !strcmp(argv[1], "--install"))) return 2;
    if (geteuid()) fail("O instalador precisa ser iniciado pelo sistema do SamNat.");
    clearenv();
    setenv("PATH", "/usr/sbin:/sbin:/bin:/usr/bin", 1);
    setvbuf(stdout, NULL, _IOLBF, 0);
    require_usb();
    struct stat image;
    int boot = open(MEDIA, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (boot < 0 || fstat(boot, &image) || !S_ISREG(image.st_mode) || image.st_size != 64 * MIB)
        fail("Arquivo de instalação ausente no pendrive.");
    uint64_t bytes;
    char token[96], loop[64];
    int card = connect_card(!probe, 0, token, &bytes);
    if (probe) {
        printf("%s %llu\n", token, bytes / MIB);
        close(card);
        return 0;
    }
    if (strcmp(argv[2], token)) fail("O cartão mudou. Abra o instalador novamente.");
    if (!mkdtemp(target)) fail("Sem espaço na memória temporária.");
    created = 1;
    atexit(cleanup);
    puts("3 Conferindo o pendrive");
    run((char *[]){"/bin/sh", SCRIPT, "check", NULL}, "Confira os arquivos do pendrive.");
    puts("6 Desmontando as partições atuais do microSD");
    unmount_sd_partitions();
    close(card);
    uint64_t locked_bytes;
    char locked_token[96];
    card = connect_card(1, 1, locked_token, &locked_bytes);
    if (strcmp(locked_token, token) || locked_bytes != bytes)
        fail("O cartão mudou durante a preparação. Abra o instalador novamente.");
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
