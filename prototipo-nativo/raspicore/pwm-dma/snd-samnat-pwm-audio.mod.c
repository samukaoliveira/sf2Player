#include <linux/module.h>
#define INCLUDE_VERMAGIC
#include <linux/build-salt.h>
#include <linux/elfnote-lto.h>
#include <linux/export-internal.h>
#include <linux/vermagic.h>
#include <linux/compiler.h>

BUILD_SALT;
BUILD_LTO_INFO;

MODULE_INFO(vermagic, VERMAGIC_STRING);
MODULE_INFO(name, KBUILD_MODNAME);

__visible struct module __this_module
__section(".gnu.linkonce.this_module") = {
	.name = KBUILD_MODNAME,
	.init = init_module,
#ifdef CONFIG_MODULE_UNLOAD
	.exit = cleanup_module,
#endif
	.arch = MODULE_ARCH_INIT,
};

#ifdef CONFIG_RETPOLINE
MODULE_INFO(retpoline, "Y");
#endif


static const struct modversion_info ____versions[]
__used __section("__versions") = {
	{ 0x63713aaf, "devm_platform_ioremap_resource" },
	{ 0x4589e7b6, "platform_driver_unregister" },
	{ 0xf25f39f5, "snd_pcm_new" },
	{ 0x656e4a6e, "snprintf" },
	{ 0x3db5e5b3, "snd_card_register" },
	{ 0x510abc69, "snd_card_free" },
	{ 0x4829a47e, "memcpy" },
	{ 0x48f383c2, "dma_release_channel" },
	{ 0x76d9b876, "clk_set_rate" },
	{ 0xcd332d0a, "devm_clk_get" },
	{ 0x7c9a7371, "clk_prepare" },
	{ 0x8da6585d, "__stack_chk_fail" },
	{ 0x1249c32d, "_dev_info" },
	{ 0xcf12e895, "snd_card_new" },
	{ 0x56d7964, "snd_pcm_lib_malloc_pages" },
	{ 0x8e97a3d0, "_dev_err" },
	{ 0x4c1a8cca, "snd_pcm_lib_ioctl" },
	{ 0xa9a6ad41, "snd_pcm_lib_free_pages" },
	{ 0x23912872, "platform_get_resource" },
	{ 0x45576dc0, "dma_alloc_attrs" },
	{ 0x10c6cb91, "snd_pcm_set_ops" },
	{ 0x143d675d, "snd_pcm_set_managed_buffer_all" },
	{ 0xdcb764ad, "memset" },
	{ 0xfd384dd1, "_dev_warn" },
	{ 0xf8f941a8, "__platform_driver_register" },
	{ 0xa4b043a9, "dma_set_coherent_mask" },
	{ 0xaf8c45f8, "dma_request_chan" },
	{ 0xfef3df9c, "snd_pcm_hw_constraint_integer" },
	{ 0x556e4390, "clk_get_rate" },
	{ 0xdd64e639, "strscpy" },
	{ 0x16b90833, "dma_free_attrs" },
	{ 0x16253c8, "param_ops_bool" },
	{ 0xeae3dfd6, "__const_udelay" },
	{ 0xb43f9365, "ktime_get" },
	{ 0x12a4e128, "__arch_copy_from_user" },
	{ 0xb6e6d99d, "clk_disable" },
	{ 0x8631c9ba, "alt_cb_patch_nops" },
	{ 0xb51214e, "dma_set_mask" },
	{ 0xb1b572d5, "snd_pcm_period_elapsed" },
	{ 0x815588a6, "clk_enable" },
	{ 0xb077e70a, "clk_unprepare" },
	{ 0xe28e8a80, "module_layout" },
};

MODULE_INFO(depends, "snd-pcm,snd");

MODULE_ALIAS("of:N*T*Csamnat,bcm2835-pwm-audio");
MODULE_ALIAS("of:N*T*Csamnat,bcm2835-pwm-audioC*");

MODULE_INFO(srcversion, "439E3DC0C45F3F76A1FD3F6");
