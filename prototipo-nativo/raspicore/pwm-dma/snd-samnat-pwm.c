// SPDX-License-Identifier: GPL-2.0-only
/*
 * Experimental ALSA playback driver for the Raspberry Pi 3B+ PWM audio path.
 * The BCM2835 DMA engine feeds stereo samples to the PWM FIFO using DREQ 5.
 */
#include <linux/atomic.h>
#include <linux/bits.h>
#include <linux/clk.h>
#include <linux/dma-mapping.h>
#include <linux/dmaengine.h>
#include <linux/io.h>
#include <linux/iopoll.h>
#include <linux/kernel.h>
#include <linux/module.h>
#include <linux/of.h>
#include <linux/platform_device.h>
#include <linux/slab.h>
#include <linux/uaccess.h>
#include <linux/uio.h>
#include <linux/version.h>
#if LINUX_VERSION_CODE >= KERNEL_VERSION(6, 12, 0)
#include <linux/unaligned.h>
#else
#include <asm/unaligned.h>
#endif
#include <sound/core.h>
#include <sound/pcm.h>
#include <sound/pcm_params.h>

#define SAMNAT_PWM_CTL             0x00
#define SAMNAT_PWM_STA             0x04
#define SAMNAT_PWM_DMAC            0x08
#define SAMNAT_PWM_RNG1            0x10
#define SAMNAT_PWM_FIF1            0x18
#define SAMNAT_PWM_RNG2            0x20

#define SAMNAT_PWM_CTL_PWEN1       BIT(0)
#define SAMNAT_PWM_CTL_USEF1       BIT(5)
#define SAMNAT_PWM_CTL_CLRF1       BIT(6)
#define SAMNAT_PWM_CTL_MSEN1       BIT(7)
#define SAMNAT_PWM_CTL_PWEN2       BIT(8)
#define SAMNAT_PWM_CTL_USEF2       BIT(13)
#define SAMNAT_PWM_CTL_MSEN2       BIT(15)
#define SAMNAT_PWM_DMAC_ENAB       BIT(31)
/* Keep the FIFO full; assert panic priority as soon as it starts draining. */
#define SAMNAT_PWM_DMAC_DREQ_THRESHOLD  15
#define SAMNAT_PWM_DMAC_PANIC_THRESHOLD 15
#define SAMNAT_PWM_STA_FULL1       BIT(0)
#define SAMNAT_PWM_STA_EMPTY1      BIT(1)
#define SAMNAT_PWM_STA_BERR        BIT(8)
#define SAMNAT_PWM_STA_GAPO2       BIT(5)
#define SAMNAT_PWM_STA_GAPO1       BIT(4)
#define SAMNAT_PWM_STA_RERR1       BIT(3)
#define SAMNAT_PWM_STA_WERR1       BIT(2)
#define SAMNAT_PWM_STA_ERROR_MASK  (SAMNAT_PWM_STA_BERR | \
					SAMNAT_PWM_STA_GAPO2 | \
					SAMNAT_PWM_STA_GAPO1 | \
					SAMNAT_PWM_STA_RERR1 | \
					SAMNAT_PWM_STA_WERR1)
#ifndef SAMNAT_PWM_BITS
#define SAMNAT_PWM_BITS            7
#endif
#if SAMNAT_PWM_BITS < 7 || SAMNAT_PWM_BITS > 9
#error "SAMNAT_PWM_BITS must be 7, 8 or 9"
#endif
#define SAMNAT_PWM_RANGE           (1 << SAMNAT_PWM_BITS)
#define SAMNAT_PWM_QUANT_SHIFT     (16 - SAMNAT_PWM_BITS)
#define SAMNAT_PWM_QUANT_MASK      ((1 << SAMNAT_PWM_QUANT_SHIFT) - 1)
#define SAMNAT_PWM_RATE            44100
#define SAMNAT_PWM_OVERSAMPLE      (2048 / SAMNAT_PWM_RANGE)
#define SAMNAT_PWM_BYTES_PER_FRAME (8 * SAMNAT_PWM_OVERSAMPLE)
#define SAMNAT_PCM_BYTES_PER_FRAME 4
/* Each PCM frame expands into a DMA buffer according to the oversampling. */
#define SAMNAT_MAX_BUFFER_BYTES    (16 * 1024)

#define SAMNAT_PWM_DMAC_CONFIG \
	((SAMNAT_PWM_DMAC_DREQ_THRESHOLD) | \
	 (SAMNAT_PWM_DMAC_PANIC_THRESHOLD << 8) | \
	 SAMNAT_PWM_DMAC_ENAB)

/* Override at build time for a repeatable no-dither diagnostic module. */
#ifndef SAMNAT_PWM_DEFAULT_DITHER
#define SAMNAT_PWM_DEFAULT_DITHER 0
#endif
static bool samnat_pwm_dither = SAMNAT_PWM_DEFAULT_DITHER;
module_param_named(dither, samnat_pwm_dither, bool, 0644);
MODULE_PARM_DESC(dither,
		 "Enable low-level TPDF dither before the sigma-delta modulator");

struct samnat_pwm_audio {
	struct device *dev;
	struct snd_card *card;
	struct snd_pcm_substream *substream;
	void __iomem *regs;
	struct clk *pwm_clk;
	struct dma_chan *dma_chan;
	struct dma_async_tx_descriptor *dma_desc;
	dma_cookie_t dma_cookie;
	dma_addr_t fifo_addr;
	void *dma_area;
	dma_addr_t dma_addr;
	size_t dma_bytes;
	s32 mash_error1[2];
	s32 mash_error2[2];
	s32 mash_previous_carry[2];
	s16 previous_sample[2];
	unsigned long next_frame;
	bool next_frame_valid;
	u32 dither_state[2];
	atomic_t opened;
	atomic_t first_pcm_logged;
	atomic_t first_signal_logged;
	atomic_t first_dma_period_logged;
	atomic_t dma_error_logged;
	atomic_t pwm_error_periods;
	bool clock_enabled;
};

static const struct snd_pcm_hardware samnat_pwm_pcm_hw = {
	.info = SNDRV_PCM_INFO_INTERLEAVED | SNDRV_PCM_INFO_BLOCK_TRANSFER,
	.formats = SNDRV_PCM_FMTBIT_S16_LE,
	.rates = SNDRV_PCM_RATE_44100,
	.rate_min = SAMNAT_PWM_RATE,
	.rate_max = SAMNAT_PWM_RATE,
	.channels_min = 2,
	.channels_max = 2,
	.buffer_bytes_max = SAMNAT_MAX_BUFFER_BYTES,
	.period_bytes_min = 128,
	.period_bytes_max = SAMNAT_MAX_BUFFER_BYTES,
	.periods_min = 1,
	.periods_max = 16,
};

static u32 samnat_dither_random(u32 *state)
{
	u32 value = *state;

	/* xorshift32; seeds are nonzero and independent for L/R. */
	value ^= value << 13;
	value ^= value >> 17;
	value ^= value << 5;
	*state = value;
	/* Use the high bits, which have better short-term distribution. */
	return value >> 27;
}

static u32 samnat_sample_to_pwm(struct samnat_pwm_audio *chip, int channel,
				s32 sample, bool dither)
{
	/* MASH 1-1: two bounded first-order stages with second-order output. */
	s32 input = 32768 + (sample * 31) / 32;
	s32 first, second, carry, output;

	if (dither) {
		/* 31 PCM units peak, below one PWM quantization step. */
		input += samnat_dither_random(&chip->dither_state[channel]);
		input -= samnat_dither_random(&chip->dither_state[channel]);
	}
	first = input + chip->mash_error1[channel];
	chip->mash_error1[channel] = first & SAMNAT_PWM_QUANT_MASK;
	second = chip->mash_error1[channel] + chip->mash_error2[channel];
	chip->mash_error2[channel] = second & SAMNAT_PWM_QUANT_MASK;
	carry = second >> SAMNAT_PWM_QUANT_SHIFT;
	output = (first >> SAMNAT_PWM_QUANT_SHIFT) + carry - chip->mash_previous_carry[channel];
	chip->mash_previous_carry[channel] = carry;
	return clamp(output, 0, SAMNAT_PWM_RANGE - 1);
}

static void samnat_convert_frames(struct samnat_pwm_audio *chip,
				  struct snd_pcm_runtime *runtime,
				  unsigned long pos, unsigned long bytes)
{
	unsigned long frame_count = bytes / SAMNAT_PCM_BYTES_PER_FRAME;
	unsigned long frame = pos / SAMNAT_PCM_BYTES_PER_FRAME;
	unsigned long i;
	int peak_left = 0;
	int peak_right = 0;
	bool dither_enabled = READ_ONCE(samnat_pwm_dither);
	bool dither_left;
	bool dither_right;

	if (chip->next_frame_valid && frame != chip->next_frame) {
		memset(chip->mash_error1, 0, sizeof(chip->mash_error1));
		memset(chip->mash_error2, 0, sizeof(chip->mash_error2));
		memset(chip->mash_previous_carry, 0, sizeof(chip->mash_previous_carry));
		memset(chip->previous_sample, 0, sizeof(chip->previous_sample));
	}

	/* Skip dither only for an entirely silent PCM block. */
	for (i = 0; i < frame_count; i++) {
		unsigned long source_frame = (frame + i) % runtime->buffer_size;
		const u8 *source = runtime->dma_area +
			source_frame * SAMNAT_PCM_BYTES_PER_FRAME;
		s16 left = (s16)get_unaligned_le16(source);
		s16 right = (s16)get_unaligned_le16(source + sizeof(__le16));
		int abs_left = abs((int)left);
		int abs_right = abs((int)right);

		peak_left = max(peak_left, abs_left);
		peak_right = max(peak_right, abs_right);
	}
	dither_left = dither_enabled && peak_left;
	dither_right = dither_enabled && peak_right;

	for (i = 0; i < frame_count; i++) {
		unsigned long source_frame = (frame + i) % runtime->buffer_size;
		const u8 *source = runtime->dma_area +
			source_frame * SAMNAT_PCM_BYTES_PER_FRAME;
		u32 *destination = (u32 *)(chip->dma_area +
			source_frame * SAMNAT_PWM_BYTES_PER_FRAME);
		s16 left = (s16)get_unaligned_le16(source);
		s16 right = (s16)get_unaligned_le16(source + sizeof(__le16));
		bool silent_left = !peak_left && !chip->previous_sample[0];
		bool silent_right = !peak_right && !chip->previous_sample[1];
		int step;

		/* Clear idle tones only after the previous sample has ramped to zero. */
		if (silent_left) {
			chip->mash_error1[0] = 0;
			chip->mash_error2[0] = 0;
			chip->mash_previous_carry[0] = 0;
		}
		if (silent_right) {
			chip->mash_error1[1] = 0;
			chip->mash_error2[1] = 0;
			chip->mash_previous_carry[1] = 0;
		}
		for (step = 1; step <= SAMNAT_PWM_OVERSAMPLE; step++) {
			s32 l = chip->previous_sample[0] +
				((s32)left - chip->previous_sample[0]) * step /
				SAMNAT_PWM_OVERSAMPLE;
			s32 r = chip->previous_sample[1] +
				((s32)right - chip->previous_sample[1]) * step /
				SAMNAT_PWM_OVERSAMPLE;

			destination[(step - 1) * 2] =
				silent_left ? SAMNAT_PWM_RANGE / 2 :
				samnat_sample_to_pwm(chip, 0, l, dither_left);
			destination[(step - 1) * 2 + 1] =
				silent_right ? SAMNAT_PWM_RANGE / 2 :
				samnat_sample_to_pwm(chip, 1, r, dither_right);
		}
		chip->previous_sample[0] = left;
		chip->previous_sample[1] = right;
	}
	chip->next_frame = (frame + frame_count) % runtime->buffer_size;
	chip->next_frame_valid = true;

	if ((peak_left || peak_right) &&
	    atomic_cmpxchg(&chip->first_signal_logged, 0, 1) == 0)
		dev_info(chip->dev,
			 "first non-silent PCM block: peak L=%d/32768 R=%d/32768 frames=%lu\n",
			 peak_left, peak_right, frame_count);
}

#if LINUX_VERSION_CODE >= KERNEL_VERSION(6, 12, 0)
static int samnat_copy(struct snd_pcm_substream *substream, int channel,
                       unsigned long pos, struct iov_iter *iter,
                       unsigned long bytes)
{
	struct snd_pcm_runtime *runtime = substream->runtime;
	struct samnat_pwm_audio *chip = snd_pcm_substream_chip(substream);
	unsigned long buffer_bytes = frames_to_bytes(runtime, runtime->buffer_size);
	unsigned long first;

	if (channel != 0 || !buffer_bytes ||
	    (pos | bytes) % SAMNAT_PCM_BYTES_PER_FRAME || bytes > buffer_bytes)
		return -EINVAL;
	pos %= buffer_bytes;
	first = min(bytes, buffer_bytes - pos);
	if (copy_from_iter(runtime->dma_area + pos, first, iter) != first ||
	    (bytes > first && copy_from_iter(runtime->dma_area, bytes - first, iter) != bytes - first))
		return -EFAULT;
	samnat_convert_frames(chip, runtime, pos, bytes);
	dma_wmb();
	if (atomic_cmpxchg(&chip->first_pcm_logged, 0, 1) == 0)
		dev_info(chip->dev, "first PCM buffer copied and converted: pos=%lu bytes=%lu\n",
			 pos, bytes);
	return 0;
}
#else
static int samnat_copy_user(struct snd_pcm_substream *substream, int channel,
			    unsigned long pos, void __user *buffer,
			    unsigned long bytes)
{
	struct snd_pcm_runtime *runtime = substream->runtime;
	struct samnat_pwm_audio *chip = snd_pcm_substream_chip(substream);
	unsigned long buffer_bytes = frames_to_bytes(runtime, runtime->buffer_size);
	unsigned long first;

	/* ALSA 6.1 passes channel 0 for a single interleaved transfer. */
	if (channel != 0 || (pos | bytes) % SAMNAT_PCM_BYTES_PER_FRAME ||
	    bytes > buffer_bytes) {
		dev_err(chip->dev, "invalid user PCM copy: channel=%d pos=%lu bytes=%lu buffer=%lu\n",
			channel, pos, bytes, buffer_bytes);
		return -EINVAL;
	}

	pos %= buffer_bytes;
	first = min(bytes, buffer_bytes - pos);
	if (copy_from_user(runtime->dma_area + pos, buffer, first)) {
		dev_err(chip->dev, "copy_from_user failed for PCM data: pos=%lu bytes=%lu\n", pos, first);
		return -EFAULT;
	}
	if (bytes > first && copy_from_user(runtime->dma_area,
						   (u8 __user *)buffer + first,
						   bytes - first)) {
		dev_err(chip->dev, "copy_from_user failed for wrapped PCM data: bytes=%lu\n", bytes - first);
		return -EFAULT;
	}

	samnat_convert_frames(chip, runtime, pos, bytes);
	dma_wmb();
	if (atomic_cmpxchg(&chip->first_pcm_logged, 0, 1) == 0)
		dev_info(chip->dev, "first PCM user buffer copied and converted: pos=%lu bytes=%lu\n",
			 pos, bytes);
	return 0;
}

static int samnat_copy_kernel(struct snd_pcm_substream *substream, int channel,
			      unsigned long pos, void *buffer,
			      unsigned long bytes)
{
	struct snd_pcm_runtime *runtime = substream->runtime;
	struct samnat_pwm_audio *chip = snd_pcm_substream_chip(substream);
	unsigned long buffer_bytes = frames_to_bytes(runtime, runtime->buffer_size);
	unsigned long first;

	/* Keep the kernel-copy path consistent with ALSA's interleaved path. */
	if (channel != 0 || (pos | bytes) % SAMNAT_PCM_BYTES_PER_FRAME ||
	    bytes > buffer_bytes) {
		dev_err(chip->dev, "invalid kernel PCM copy: channel=%d pos=%lu bytes=%lu buffer=%lu\n",
			channel, pos, bytes, buffer_bytes);
		return -EINVAL;
	}

	pos %= buffer_bytes;
	first = min(bytes, buffer_bytes - pos);
	memcpy(runtime->dma_area + pos, buffer, first);
	if (bytes > first)
		memcpy(runtime->dma_area, (u8 *)buffer + first, bytes - first);

	samnat_convert_frames(chip, runtime, pos, bytes);
	dma_wmb();
	if (atomic_cmpxchg(&chip->first_pcm_logged, 0, 1) == 0)
		dev_info(chip->dev, "first PCM kernel buffer copied and converted: pos=%lu bytes=%lu\n",
			 pos, bytes);
	return 0;
}

#endif

static int samnat_fill_silence(struct snd_pcm_substream *substream, int channel,
			       unsigned long pos, unsigned long bytes)
{
	struct snd_pcm_runtime *runtime = substream->runtime;
	struct samnat_pwm_audio *chip = snd_pcm_substream_chip(substream);
	unsigned long buffer_bytes = frames_to_bytes(runtime, runtime->buffer_size);
	unsigned long count, frame, i, j;

	if (channel != 0 || !buffer_bytes ||
	    (pos | bytes) % SAMNAT_PCM_BYTES_PER_FRAME || bytes > buffer_bytes)
		return -EINVAL;
	frame = (pos % buffer_bytes) / SAMNAT_PCM_BYTES_PER_FRAME;
	count = bytes / SAMNAT_PCM_BYTES_PER_FRAME;
	for (i = 0; i < count; i++) {
		unsigned long index = (frame + i) % runtime->buffer_size;
		u32 *dest = (u32 *)(chip->dma_area + index * SAMNAT_PWM_BYTES_PER_FRAME);

		memset(runtime->dma_area + index * SAMNAT_PCM_BYTES_PER_FRAME,
		       0, SAMNAT_PCM_BYTES_PER_FRAME);
		for (j = 0; j < 2 * SAMNAT_PWM_OVERSAMPLE; j++)
			dest[j] = SAMNAT_PWM_RANGE / 2;
	}
	dma_wmb();
	return 0;
}

static void samnat_dma_period_elapsed(void *data)
{
	struct samnat_pwm_audio *chip = data;
	struct snd_pcm_substream *substream = READ_ONCE(chip->substream);
	u32 pwm_status = readl(chip->regs + SAMNAT_PWM_STA);
	u32 error_flags = pwm_status & SAMNAT_PWM_STA_ERROR_MASK;

	if (atomic_cmpxchg(&chip->first_dma_period_logged, 0, 1) == 0)
		dev_info(chip->dev,
			 "DMA first period callback received: PWM status=0x%08x error_flags=0x%08x\n",
			 pwm_status, error_flags);
	if (error_flags) {
		int error_periods;

		/* PWM error bits are write-one-to-clear; count new events per period. */
		writel(error_flags, chip->regs + SAMNAT_PWM_STA);
		error_periods = atomic_inc_return(&chip->pwm_error_periods);
		if (error_periods <= 5 || !(error_periods % 1024))
			dev_err(chip->dev,
				"PWM FIFO/status errors on DMA periods=%d: status=0x%08x flags=0x%08x (GAPO1/2=FIFO gaps, WERR1=FIFO overrun)\n",
				error_periods, pwm_status, error_flags);
	}
	if (substream)
		snd_pcm_period_elapsed(substream);
}

static void samnat_log_pwm_error_summary(struct samnat_pwm_audio *chip,
					 const char *stage)
{
	int error_periods = atomic_xchg(&chip->pwm_error_periods, 0);

	dev_info(chip->dev,
		 "PWM FIFO/status error summary at %s: periods_with_errors=%d\n",
		 stage, error_periods);
}

static int samnat_pcm_open(struct snd_pcm_substream *substream)
{
	struct samnat_pwm_audio *chip = snd_pcm_substream_chip(substream);
	struct snd_pcm_runtime *runtime = substream->runtime;
	int ret;

	if (atomic_cmpxchg(&chip->opened, 0, 1)) {
		dev_warn(chip->dev, "ALSA playback open rejected: device is already open\n");
		return -EBUSY;
	}

	runtime->hw = samnat_pwm_pcm_hw;
	runtime->private_data = chip;
	WRITE_ONCE(chip->substream, substream);
	dev_info(chip->dev, "ALSA playback open: stream=%d\n", substream->number);
	ret = snd_pcm_hw_constraint_integer(runtime, SNDRV_PCM_HW_PARAM_PERIODS);
	if (ret < 0) {
		dev_err(chip->dev, "failed to set integer period constraint: %d\n", ret);
		WRITE_ONCE(chip->substream, NULL);
		atomic_set(&chip->opened, 0);
		return ret;
	}
	dev_info(chip->dev, "integer period constraint applied: result=%d\n", ret);
	return 0;
}

static int samnat_pcm_close(struct snd_pcm_substream *substream)
{
	struct samnat_pwm_audio *chip = snd_pcm_substream_chip(substream);

	WRITE_ONCE(chip->substream, NULL);
	atomic_set(&chip->opened, 0);
	dev_info(chip->dev, "ALSA playback close\n");
	return 0;
}

static int samnat_pcm_hw_params(struct snd_pcm_substream *substream,
				struct snd_pcm_hw_params *params)
{
	struct samnat_pwm_audio *chip = snd_pcm_substream_chip(substream);
	size_t pcm_bytes = params_buffer_bytes(params);
	snd_pcm_uframes_t frames = params_buffer_size(params);
	int ret;

	dev_info(chip->dev,
		 "hw_params requested: rate=%u channels=%u format=%u period=%u frames periods=%u buffer=%zu bytes\n",
		 params_rate(params), params_channels(params), (unsigned int)params_format(params),
		 params_period_size(params), params_periods(params), pcm_bytes);
	if (params_rate(params) != SAMNAT_PWM_RATE ||
	    params_channels(params) != 2 ||
	    pcm_bytes % SAMNAT_PCM_BYTES_PER_FRAME) {
		dev_err(chip->dev, "hw_params rejected: expected 44100 Hz, stereo, S16_LE frame alignment\n");
		return -EINVAL;
	}

	ret = snd_pcm_lib_malloc_pages(substream, pcm_bytes);
	if (ret < 0) {
		dev_err(chip->dev, "failed to allocate ALSA PCM pages (%zu bytes): %d\n", pcm_bytes, ret);
		return ret;
	}
	dev_info(chip->dev, "ALSA PCM pages allocated: %zu bytes\n", pcm_bytes);

	if (chip->dma_area) {
		dma_free_coherent(chip->dev, chip->dma_bytes, chip->dma_area,
				  chip->dma_addr);
		chip->dma_area = NULL;
	}
	chip->dma_bytes = frames * SAMNAT_PWM_BYTES_PER_FRAME;
	chip->dma_area = dma_alloc_coherent(chip->dev, chip->dma_bytes,
					    &chip->dma_addr, GFP_KERNEL);
	if (!chip->dma_area) {
		dev_err(chip->dev, "failed to allocate coherent DMA buffer: %zu bytes\n", chip->dma_bytes);
		snd_pcm_lib_free_pages(substream);
		return -ENOMEM;
	}
	dev_info(chip->dev, "coherent PWM DMA buffer allocated: cpu=%p dma=%pad bytes=%zu frames=%lu\n",
		 chip->dma_area, &chip->dma_addr, chip->dma_bytes, frames);
	{
		u32 silence = SAMNAT_PWM_RANGE / 2;
		size_t i;

		for (i = 0; i < chip->dma_bytes / sizeof(u32); i++)
			((u32 *)chip->dma_area)[i] = silence;
	}

	if (chip->clock_enabled) {
		clk_disable_unprepare(chip->pwm_clk);
		chip->clock_enabled = false;
	}

	ret = clk_set_rate(chip->pwm_clk, SAMNAT_PWM_RATE * SAMNAT_PWM_RANGE *
			   SAMNAT_PWM_OVERSAMPLE);
	if (ret) {
		dev_err(chip->dev, "cannot set PWM clock rate: %d\n", ret);
		goto err_dma;
	}
	ret = clk_prepare_enable(chip->pwm_clk);
	if (ret) {
		dev_err(chip->dev, "cannot prepare/enable PWM clock: %d\n", ret);
		goto err_dma;
	}
	chip->clock_enabled = true;
	dev_info(chip->dev, "PWM clock enabled: requested=%u Hz actual=%lu Hz\n",
		 (unsigned int)(SAMNAT_PWM_RATE * SAMNAT_PWM_RANGE * SAMNAT_PWM_OVERSAMPLE),
		 clk_get_rate(chip->pwm_clk));

	return ret;

err_dma:
	dma_free_coherent(chip->dev, chip->dma_bytes, chip->dma_area,
			  chip->dma_addr);
	chip->dma_area = NULL;
	chip->dma_bytes = 0;
	snd_pcm_lib_free_pages(substream);
	return ret;
}

static int samnat_pcm_hw_free(struct snd_pcm_substream *substream)
{
	struct samnat_pwm_audio *chip = snd_pcm_substream_chip(substream);
	int terminate_ret;
	int ret;

	dev_info(chip->dev, "hw_free: stopping DMA and releasing PCM resources\n");
	terminate_ret = dmaengine_terminate_sync(chip->dma_chan);
	if (terminate_ret)
		dev_err(chip->dev, "DMA terminate during hw_free failed: %d\n", terminate_ret);
	samnat_log_pwm_error_summary(chip, "hw_free");
	chip->dma_desc = NULL;
	writel(0, chip->regs + SAMNAT_PWM_DMAC);
	writel(0, chip->regs + SAMNAT_PWM_CTL);
	if (chip->clock_enabled) {
		clk_disable_unprepare(chip->pwm_clk);
		chip->clock_enabled = false;
	}
	if (chip->dma_area) {
		dma_free_coherent(chip->dev, chip->dma_bytes, chip->dma_area,
				  chip->dma_addr);
		chip->dma_area = NULL;
	}
	chip->dma_bytes = 0;
	ret = snd_pcm_lib_free_pages(substream);
	if (ret)
		dev_err(chip->dev, "failed to free ALSA PCM pages: %d\n", ret);
	else
		dev_info(chip->dev, "hw_free complete\n");
	return ret;
}

static int samnat_pcm_prepare(struct snd_pcm_substream *substream)
{
	struct samnat_pwm_audio *chip = snd_pcm_substream_chip(substream);
	struct snd_pcm_runtime *runtime = substream->runtime;
	struct dma_slave_config config = { };
	struct dma_async_tx_descriptor *desc;
	size_t period_bytes;
	int ret;

	dev_info(chip->dev, "prepare: DMA buffer=%zu bytes, PWM clock=%s, FIFO=%pad\n",
		 chip->dma_bytes, chip->clock_enabled ? "enabled" : "disabled", &chip->fifo_addr);
	if (!chip->dma_area || !chip->dma_bytes || !chip->clock_enabled) {
		dev_err(chip->dev, "prepare rejected: DMA buffer or PWM clock is unavailable\n");
		return -EINVAL;
	}

	memset(chip->mash_error1, 0, sizeof(chip->mash_error1));
	memset(chip->mash_error2, 0, sizeof(chip->mash_error2));
	memset(chip->mash_previous_carry, 0, sizeof(chip->mash_previous_carry));
	memset(chip->previous_sample, 0, sizeof(chip->previous_sample));
	chip->next_frame_valid = false;
	chip->dither_state[0] = 0x6d2b79f5;
	chip->dither_state[1] = 0x1b56c4e9;
	chip->dma_cookie = 0;
	dmaengine_terminate_sync(chip->dma_chan);
	atomic_set(&chip->first_signal_logged, 0);
	atomic_set(&chip->first_dma_period_logged, 0);
	atomic_set(&chip->dma_error_logged, 0);
	atomic_set(&chip->pwm_error_periods, 0);
	dev_info(chip->dev,
		 "PCM modulator: %u-bit mark-space, %ux linear interpolation, second-order MASH 1-1, TPDF dither=%s\n",
		 SAMNAT_PWM_BITS, SAMNAT_PWM_OVERSAMPLE,
		 READ_ONCE(samnat_pwm_dither) ? "enabled" : "disabled");
	config.direction = DMA_MEM_TO_DEV;
	config.dst_addr = chip->fifo_addr;
	config.dst_addr_width = DMA_SLAVE_BUSWIDTH_4_BYTES;
	config.dst_maxburst = 1;
	ret = dmaengine_slave_config(chip->dma_chan, &config);
	if (ret) {
		dev_err(chip->dev, "DMA slave configuration failed (FIFO=%pad): %d\n",
			&config.dst_addr, ret);
		return ret;
	}

	period_bytes = frames_to_bytes(runtime, runtime->period_size) *
		(SAMNAT_PWM_BYTES_PER_FRAME / SAMNAT_PCM_BYTES_PER_FRAME);
	if (!period_bytes || period_bytes > chip->dma_bytes) {
		dev_err(chip->dev, "invalid cyclic DMA period: period=%zu buffer=%zu\n",
			period_bytes, chip->dma_bytes);
		return -EINVAL;
	}

	desc = dmaengine_prep_dma_cyclic(chip->dma_chan, chip->dma_addr,
					 chip->dma_bytes, period_bytes,
					 DMA_MEM_TO_DEV,
					 DMA_PREP_INTERRUPT | DMA_CTRL_ACK);
	if (!desc) {
		dev_err(chip->dev, "DMA engine could not prepare cyclic transfer: buffer=%pad bytes=%zu period=%zu\n",
			&chip->dma_addr, chip->dma_bytes, period_bytes);
		return -ENOMEM;
	}
	desc->callback = samnat_dma_period_elapsed;
	desc->callback_param = chip;
	chip->dma_desc = desc;

	writel(0, chip->regs + SAMNAT_PWM_CTL);
	writel(SAMNAT_PWM_CTL_CLRF1, chip->regs + SAMNAT_PWM_CTL);
	/* Select the FIFO while keeping PWM output disabled until DMA primes it. */
	writel(SAMNAT_PWM_CTL_USEF1 | SAMNAT_PWM_CTL_USEF2 |
	       SAMNAT_PWM_CTL_MSEN1 | SAMNAT_PWM_CTL_MSEN2,
	       chip->regs + SAMNAT_PWM_CTL);
	writel(SAMNAT_PWM_RANGE, chip->regs + SAMNAT_PWM_RNG1);
	writel(SAMNAT_PWM_RANGE, chip->regs + SAMNAT_PWM_RNG2);
	writel(GENMASK(8, 2), chip->regs + SAMNAT_PWM_STA);
	writel(SAMNAT_PWM_DMAC_CONFIG, chip->regs + SAMNAT_PWM_DMAC);
	dev_info(chip->dev,
		 "PWM timing: clock=%lu Hz RANGE=%u PWM rate=%lu Hz; PCM rate=%u Hz; mark-space mode\n",
		 clk_get_rate(chip->pwm_clk), SAMNAT_PWM_RANGE,
		 clk_get_rate(chip->pwm_clk) / SAMNAT_PWM_RANGE,
		 SAMNAT_PWM_RATE);
	dev_info(chip->dev,
		 "PWM FIFO DMA thresholds: DREQ=%u PANIC=%u\n",
		 SAMNAT_PWM_DMAC_DREQ_THRESHOLD,
		 SAMNAT_PWM_DMAC_PANIC_THRESHOLD);
	dev_info(chip->dev, "prepare complete: cyclic DMA buffer=%pad bytes=%zu period=%zu; PWM FIFO configured\n",
		&chip->dma_addr, chip->dma_bytes, period_bytes);
	return 0;
}

static int samnat_pcm_trigger(struct snd_pcm_substream *substream, int command)
{
	struct samnat_pwm_audio *chip = snd_pcm_substream_chip(substream);
	struct dma_async_tx_descriptor *desc;
	u32 pwm_status;
	int ret;

	switch (command) {
	case SNDRV_PCM_TRIGGER_START:
		dev_info(chip->dev, "trigger START: submitting cyclic DMA descriptor\n");
		desc = chip->dma_desc;
		if (!desc) {
			dev_err(chip->dev, "trigger START rejected: DMA descriptor is missing; call prepare first\n");
			return -EINVAL;
		}
		chip->dma_cookie = dmaengine_submit(desc);
		ret = dma_submit_error(chip->dma_cookie);
		if (ret) {
			chip->dma_cookie = 0;
			dev_err(chip->dev, "DMA descriptor submission failed: %d\n", ret);
			return ret;
		}
		dma_async_issue_pending(chip->dma_chan);
		writel(SAMNAT_PWM_DMAC_CONFIG, chip->regs + SAMNAT_PWM_DMAC);
		/* Wait briefly for data; DREQ thresholds need not fill the FIFO. */
		ret = readl_poll_timeout_atomic(chip->regs + SAMNAT_PWM_STA,
						pwm_status,
						!(pwm_status & SAMNAT_PWM_STA_EMPTY1),
						1, 100);
		if (ret)
			dev_warn(chip->dev,
				 "PWM FIFO nonempty wait timed out: status=0x%08x; starting output anyway\n",
				 pwm_status);
		else
			dev_info(chip->dev,
				 "PWM FIFO nonempty before output: status=0x%08x\n",
				 pwm_status);
		writel(SAMNAT_PWM_CTL_USEF1 | SAMNAT_PWM_CTL_PWEN1 | SAMNAT_PWM_CTL_MSEN1 |
		       SAMNAT_PWM_CTL_USEF2 | SAMNAT_PWM_CTL_PWEN2 | SAMNAT_PWM_CTL_MSEN2,
		       chip->regs + SAMNAT_PWM_CTL);
		dev_info(chip->dev, "trigger START complete: DMA cookie=%d; PWM channels 1+2 enabled\n",
			 chip->dma_cookie);
		return 0;
	case SNDRV_PCM_TRIGGER_STOP:
		dev_info(chip->dev, "trigger STOP: disabling PWM and terminating DMA\n");
		writel(0, chip->regs + SAMNAT_PWM_CTL);
		writel(0, chip->regs + SAMNAT_PWM_DMAC);
		dmaengine_terminate_async(chip->dma_chan);
		chip->dma_desc = NULL;
		chip->dma_cookie = 0;
		dev_info(chip->dev, "trigger STOP complete\n");
		return 0;
	default:
		dev_warn(chip->dev, "unsupported PCM trigger command: %d\n", command);
		return -EINVAL;
	}
}

static snd_pcm_uframes_t samnat_pcm_pointer(struct snd_pcm_substream *substream)
{
	struct samnat_pwm_audio *chip = snd_pcm_substream_chip(substream);
	struct dma_tx_state state;
	enum dma_status status;
	size_t position;

	if (!chip->dma_bytes || !substream->runtime->buffer_size)
		return 0;
	if (!chip->dma_cookie)
		return 0;

	status = dmaengine_tx_status(chip->dma_chan, chip->dma_cookie, &state);
	if (status == DMA_ERROR || state.residue > chip->dma_bytes) {
		if (atomic_cmpxchg(&chip->dma_error_logged, 0, 1) == 0)
			dev_err(chip->dev, "DMA status error: status=%d residue=%u buffer=%zu\n",
				status, state.residue, chip->dma_bytes);
		return SNDRV_PCM_POS_XRUN;
	}
	position = chip->dma_bytes - state.residue;
	return bytes_to_frames(substream->runtime,
			       position / (SAMNAT_PWM_BYTES_PER_FRAME /
					   SAMNAT_PCM_BYTES_PER_FRAME)) %
		substream->runtime->buffer_size;
}

static const struct snd_pcm_ops samnat_pcm_ops = {
	.open = samnat_pcm_open,
	.close = samnat_pcm_close,
	.ioctl = snd_pcm_lib_ioctl,
	.hw_params = samnat_pcm_hw_params,
	.hw_free = samnat_pcm_hw_free,
	.prepare = samnat_pcm_prepare,
	.trigger = samnat_pcm_trigger,
	.pointer = samnat_pcm_pointer,
	.fill_silence = samnat_fill_silence,
#if LINUX_VERSION_CODE >= KERNEL_VERSION(6, 12, 0)
	.copy = samnat_copy,
#else
	.copy_user = samnat_copy_user,
	.copy_kernel = samnat_copy_kernel,
#endif
};

static int samnat_pwm_audio_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct samnat_pwm_audio *chip;
	struct snd_card *card;
	struct snd_pcm *pcm;
	struct resource *resource;
	resource_size_t resource_bytes;
	int ret;

	dev_info(dev, "probe start: device=%s compatible=samnat,bcm2835-pwm-audio\n",
		 dev_name(dev));
	ret = dma_set_mask_and_coherent(dev, DMA_BIT_MASK(32));
	if (ret) {
		dev_err(dev, "failed to set 32-bit coherent DMA mask: %d\n", ret);
		return ret;
	}
	dev_info(dev, "32-bit DMA mask configured\n");

	ret = snd_card_new(dev, -1, "SamNatPWM", THIS_MODULE,
			   sizeof(*chip), &card);
	if (ret) {
		dev_err(dev, "failed to allocate ALSA sound card: %d\n", ret);
		return ret;
	}
	dev_info(dev, "ALSA sound card allocated\n");

	chip = card->private_data;
	chip->dev = dev;
	chip->card = card;
	atomic_set(&chip->opened, 0);
	atomic_set(&chip->first_pcm_logged, 0);
	atomic_set(&chip->first_signal_logged, 0);
	atomic_set(&chip->first_dma_period_logged, 0);
	atomic_set(&chip->dma_error_logged, 0);
	atomic_set(&chip->pwm_error_periods, 0);
	chip->regs = devm_platform_ioremap_resource(pdev, 0);
	if (IS_ERR(chip->regs)) {
		ret = PTR_ERR(chip->regs);
		dev_err(dev, "failed to map PWM registers: %d\n", ret);
		goto err_card;
	}
	dev_info(dev, "PWM registers mapped\n");
	resource = platform_get_resource(pdev, IORESOURCE_MEM, 0);
	if (!resource) {
		ret = -ENODEV;
		dev_err(dev, "PWM memory resource is missing\n");
		goto err_card;
	}
	chip->fifo_addr = resource->start + SAMNAT_PWM_FIF1;
	resource_bytes = resource_size(resource);
	dev_info(dev, "PWM resource: start=%pa size=%pa FIFO=%pad\n",
		&resource->start, &resource_bytes, &chip->fifo_addr);
	chip->pwm_clk = devm_clk_get(dev, NULL);
	if (IS_ERR(chip->pwm_clk)) {
		ret = PTR_ERR(chip->pwm_clk);
		dev_err(dev, "failed to get PWM clock: %d\n", ret);
		goto err_card;
	}
	dev_info(dev, "PWM clock acquired: initial rate=%lu Hz\n",
		 clk_get_rate(chip->pwm_clk));
	chip->dma_chan = dma_request_chan(dev, "tx");
	if (IS_ERR(chip->dma_chan)) {
		ret = PTR_ERR(chip->dma_chan);
		dev_err(dev, "failed to request DMA channel 'tx': %d\n", ret);
		goto err_card;
	}
	dev_info(dev, "DMA channel 'tx' acquired\n");

	strscpy(card->driver, "SamNat PWM DMA", sizeof(card->driver));
	strscpy(card->shortname, "SamNat PWM", sizeof(card->shortname));
	snprintf(card->longname, sizeof(card->longname),
		 "SamNat PWM DMA at %s", dev_name(dev));
	ret = snd_pcm_new(card, "PWM playback", 0, 1, 0, &pcm);
	if (ret) {
		dev_err(dev, "failed to create ALSA PCM playback device: %d\n", ret);
		goto err_dma;
	}
	pcm->private_data = chip;
	strscpy(pcm->name, "SamNat PWM playback", sizeof(pcm->name));
	snd_pcm_set_ops(pcm, SNDRV_PCM_STREAM_PLAYBACK, &samnat_pcm_ops);
	ret = snd_pcm_set_managed_buffer_all(pcm, SNDRV_DMA_TYPE_DEV, dev,
					     4096, SAMNAT_MAX_BUFFER_BYTES);
	if (ret) {
		dev_err(dev, "failed to configure ALSA PCM buffer limits: %d\n", ret);
		goto err_dma;
	}
	dev_info(dev, "ALSA PCM playback configured: S16_LE stereo 44100 Hz, max buffer=%u\n",
		 (unsigned int)SAMNAT_MAX_BUFFER_BYTES);

	platform_set_drvdata(pdev, chip);
	ret = snd_card_register(card);
	if (ret) {
		dev_err(dev, "failed to register ALSA sound card: %d\n", ret);
		goto err_dma;
	}
	dev_info(dev, "registered ALSA PWM/DMA playback device; card=%s\n",
		 card->id);
	return 0;

err_dma:
	dev_err(dev, "probe failed after DMA channel acquisition; releasing channel (error=%d)\n", ret);
	dma_release_channel(chip->dma_chan);
err_card:
	dev_err(dev, "probe cleanup: freeing ALSA card (error=%d)\n", ret);
	snd_card_free(card);
	return ret;
}

#if LINUX_VERSION_CODE >= KERNEL_VERSION(6, 11, 0)
static void samnat_pwm_audio_remove(struct platform_device *pdev)
#else
static int samnat_pwm_audio_remove(struct platform_device *pdev)
#endif
{
	struct samnat_pwm_audio *chip = platform_get_drvdata(pdev);
	struct dma_chan *dma_chan = chip->dma_chan;

	dev_info(&pdev->dev, "remove: stopping PWM/DMA and unregistering ALSA card\n");
	WRITE_ONCE(chip->substream, NULL);
	dmaengine_terminate_sync(chip->dma_chan);
	writel(0, chip->regs + SAMNAT_PWM_DMAC);
	writel(0, chip->regs + SAMNAT_PWM_CTL);
	if (chip->dma_area) {
		dma_free_coherent(chip->dev, chip->dma_bytes, chip->dma_area,
				  chip->dma_addr);
		chip->dma_area = NULL;
	}
	if (chip->clock_enabled) {
		clk_disable_unprepare(chip->pwm_clk);
		chip->clock_enabled = false;
	}
	snd_card_free(chip->card);
	dma_release_channel(dma_chan);
	dev_info(&pdev->dev, "remove complete\n");
#if LINUX_VERSION_CODE < KERNEL_VERSION(6, 11, 0)
	return 0;
#endif
}

static const struct of_device_id samnat_pwm_audio_of_match[] = {
	{ .compatible = "samnat,bcm2835-pwm-audio" },
	{ }
};
MODULE_DEVICE_TABLE(of, samnat_pwm_audio_of_match);

static struct platform_driver samnat_pwm_audio_driver = {
	.probe = samnat_pwm_audio_probe,
	.remove = samnat_pwm_audio_remove,
	.driver = {
		.name = "snd-samnat-pwm-audio",
		.of_match_table = samnat_pwm_audio_of_match,
	},
};
module_platform_driver(samnat_pwm_audio_driver);

MODULE_AUTHOR("SamNat Synth");
MODULE_DESCRIPTION("Experimental BCM2835 PWM ALSA driver with DMAengine");
MODULE_LICENSE("GPL");
