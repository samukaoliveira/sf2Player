################################################################################
# SamNat native helpers
################################################################################

SAMNAT_RPI_RUNTIME_VERSION = 1
SAMNAT_RPI_RUNTIME_SITE = $(BR2_EXTERNAL_SAMNAT_PATH)/package/samnat-rpi-runtime
SAMNAT_RPI_RUNTIME_SITE_METHOD = local
SAMNAT_RPI_RUNTIME_DEPENDENCIES = fluidsynth alsa-lib

define SAMNAT_RPI_RUNTIME_COPY_SOURCES
	$(INSTALL) -m 0644 $(addprefix $(BR2_EXTERNAL_SAMNAT_PATH)/../raspicore/, \
		samnat-fluidsynth.c samnat-peak-meter.c samnat-touch-mouse.c) $(@D)/
endef
SAMNAT_RPI_RUNTIME_POST_RSYNC_HOOKS += SAMNAT_RPI_RUNTIME_COPY_SOURCES

# vcgencmd is from raspberrypi/utils 0042bc493d71c86f15c502c3cf34a1e2bab62842.
define SAMNAT_RPI_RUNTIME_BUILD_CMDS
	$(TARGET_CC) $(TARGET_CPPFLAGS) $(TARGET_CFLAGS) \
		$(BR2_EXTERNAL_SAMNAT_PATH)/package/samnat-rpi-runtime/vcgencmd.c \
		-o $(@D)/vcgencmd $(TARGET_LDFLAGS)
	$(TARGET_CC) $(TARGET_CPPFLAGS) $(TARGET_CFLAGS) -O3 -pthread \
		-I$(STAGING_DIR)/usr/include $(@D)/samnat-fluidsynth.c \
		-o $(@D)/samnat-fluidsynth $(TARGET_LDFLAGS) -lfluidsynth
	$(TARGET_CC) $(TARGET_CPPFLAGS) $(TARGET_CFLAGS) -O2 -fPIC -shared -pthread \
		$(@D)/samnat-peak-meter.c -o $(@D)/libsamnat-peak-meter.so $(TARGET_LDFLAGS) -ldl
	$(TARGET_CC) $(TARGET_CPPFLAGS) $(TARGET_CFLAGS) -O2 \
		$(@D)/samnat-touch-mouse.c -o $(@D)/samnat-touch-mouse $(TARGET_LDFLAGS) -lm
endef

define SAMNAT_RPI_RUNTIME_INSTALL_TARGET_CMDS
	$(INSTALL) -D -m 0755 $(@D)/vcgencmd $(TARGET_DIR)/usr/bin/vcgencmd
	$(INSTALL) -D -m 0644 $(BR2_EXTERNAL_SAMNAT_PATH)/package/samnat-rpi-runtime/VCGENCMD-LICENSE \
		$(TARGET_DIR)/usr/share/licenses/vcgencmd/LICENSE
	$(INSTALL) -D -m 0755 $(@D)/samnat-fluidsynth $(TARGET_DIR)/usr/bin/samnat-fluidsynth
	$(INSTALL) -D -m 0755 $(@D)/samnat-touch-mouse $(TARGET_DIR)/usr/local/bin/samnat-touch-mouse
	$(INSTALL) -D -m 0755 $(@D)/libsamnat-peak-meter.so $(TARGET_DIR)/usr/lib/samnat/libsamnat-peak-meter.so
endef

$(eval $(generic-package))
