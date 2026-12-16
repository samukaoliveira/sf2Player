################################################################################
# SamNat experimental PWM/DMA audio
################################################################################

SAMNAT_RPI_PWM_VERSION = 1
SAMNAT_RPI_PWM_SITE = $(BR2_EXTERNAL_SAMNAT_PATH)/package/samnat-rpi-pwm
SAMNAT_RPI_PWM_SITE_METHOD = local
SAMNAT_RPI_PWM_DEPENDENCIES = host-dtc
SAMNAT_RPI_PWM_MODULE_MAKE_OPTS = EXTRA_CFLAGS="-DSAMNAT_PWM_BITS=8 -DSAMNAT_PWM_DEFAULT_DITHER=0"

define SAMNAT_RPI_PWM_COPY_SOURCES
	$(INSTALL) -m 0644 $(addprefix $(BR2_EXTERNAL_SAMNAT_PATH)/../raspicore/pwm-dma/, \
		Makefile snd-samnat-pwm.c samnat-pwm-audio-overlay.dts) $(@D)/
endef
SAMNAT_RPI_PWM_POST_RSYNC_HOOKS += SAMNAT_RPI_PWM_COPY_SOURCES

$(eval $(kernel-module))

SAMNAT_RPI_PWM_INSTALL_IMAGES = YES
define SAMNAT_RPI_PWM_INSTALL_IMAGES_CMDS
	$(HOST_DIR)/bin/dtc -@ -I dts -O dtb \
		-o $(@D)/samnat-pwm-audio.dtbo $(@D)/samnat-pwm-audio-overlay.dts
	$(INSTALL) -D -m 0644 $(@D)/samnat-pwm-audio.dtbo \
		$(BINARIES_DIR)/rpi-firmware/overlays/samnat-pwm-audio.dtbo
endef

$(eval $(generic-package))
