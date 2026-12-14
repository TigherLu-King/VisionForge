#include "vf.h"

#include <stdio.h>
#include <string.h>
#include "xaxivdma_hw.h"
#include "xil_cache.h"
#include "xil_io.h"
#include "xil_mmu.h"
#include "xil_printf.h"
#include "xparameters.h"
#include "xiltimer.h"
#include "xuartps_hw.h"

enum {
    GPIO_CAPTURE = 0x41200000,
    GPIO_EFFECTS = 0x41210000,
    CAP_DMA = 0x43000000,
    FX_DMA = 0x43010000,
    CAP_CONTROL = CAP_DMA + 0x30,
    FX_READ = FX_DMA,
    FX_WRITE = FX_DMA + 0x30,
    GLOBAL_TIMER_COUNT_LOW = 0xf8f00200u,
    GLOBAL_TIMER_CONTROL = 0xf8f00208u,
    GPIO_STATUS = 8,
    FX_DATA = GPIO_EFFECTS + 8,
    FX_WRITE_STROBE = 1u << 30,
    FX_SOFT_RESET = 1u << 31,
    FX_WINDOW_A = 24,
    FX_OUTPUT_FORMAT = 26,
    FX_SPATIAL = 27,
    FX_LUT_BASE = 0x100,
    FX_LUT_END = FX_LUT_BASE + 3 * VF_GRAPH_LUT,
    FX_RGB565 = 0,
    FX_XRGB888 = 1,
    CAP_HPD = 1,
    CAP_ENABLE = 2,
    CAP_AUTH = 4,
    CAP_RATE_50 = 8,
    CAP_LOCKED = 1,
    CAP_FAULT = 2,
    CAP_AUTH_ACK = 4,
    RAW_SLOTS = 3,
    RESULT_SLOTS = 3,
    MMU_SECTION_BYTES = 0x100000,
    RESULT_SECTION_BYTES = 6 * MMU_SECTION_BYTES,
    SNAPSHOT_PIXELS = 4096,
    RAW_ROW_BYTES = 4 * VF_WIDTH,
    RESULT_ROW_BYTES = 2 * VF_WIDTH,
    DMA_ONCE = XAXIVDMA_CR_RUNSTOP_MASK | XAXIVDMA_CR_FRMCNT_EN_MASK |
               XAXIVDMA_IXR_FRMCNT_MASK | (1u << 16)
};

// Raw slots stay held through PL reads and snapshot conversion.
// Result slots stay held until GEM releases their packet payloads.
static uint32_t input[RAW_SLOTS][VF_PIXELS] __attribute__((aligned(64)));
static uint32_t intermediate[VF_PIXELS] __attribute__((aligned(64)));
static union {
    uint16_t pixels[RESULT_SLOTS][VF_PIXELS];
    uint8_t section[RESULT_SECTION_BYTES];
} results __attribute__((aligned(MMU_SECTION_BYTES)));
_Static_assert(sizeof(results.pixels) <= RESULT_SECTION_BYTES, "result pool exceeds MMU reservation");
_Static_assert(VF_PIXELS % SNAPSHOT_PIXELS == 0, "snapshot cache ranges must be whole chunks");

static uint16_t original[VF_PIXELS] __attribute__((aligned(64)));
static struct vf_tx_buffer result_tx[RESULT_SLOTS] = {
    { .pixels = results.pixels[0] }, { .pixels = results.pixels[1] }, { .pixels = results.pixels[2] }
};
static struct vf_tx_buffer original_tx = { .pixels = original };
struct frame_info {
    uint32_t number, version, tick;
    bool paired;
};
static struct frame_info raw_frame[RAW_SLOTS], result_frame[RESULT_SLOTS];
static unsigned capture_slot, next_raw, raw_pending, snapshot_offset, next_result;
static int processing_input, processing_result, ready_result, sending_result;
static int snapshot_input = -1;
static uint32_t capture_control, captured, processed, sent, drops, errors, applied_frame;
static uint32_t capture_since, capture_begin, capture_completed, effects_since, pass_since, send_begin;
static uint32_t tx_retries;
static unsigned capture_fps = 30, requested_fps = 30;
static bool paused, fault, snapshot, capturing, capture_started;
static unsigned stream, chunk;

struct duration {
    uint32_t us, max_us;
};
static struct duration capture_time, capture_wait, capture_rearm, effects_time, send_time;
static volatile struct duration drain_time;
static struct duration pass_time[2];

struct graph_pass {
    uint32_t regs[VF_GRAPH_REGS];
    uint8_t lut[3][VF_GRAPH_LUT];
};

struct effects_config {
    struct graph_pass pass[2];
    uint32_t version;
    unsigned passes, mask, threshold;
    bool graph;
};

// The CPU config slots own two PL banks each. The current frame keeps its
// slot through the last DMA completion. Uploads only write the other slot.
static struct effects_config configs[2];
static unsigned active_slot, requested_slot, processing_slot, processing_pass, selected_bank;
static uint32_t active_version;
static unsigned legacy_threshold = 72;
static struct {
    unsigned pass, address;
    bool running;
} upload;

struct pass_trace {
    uint32_t source, destination, row_bytes, read_status, write_status, us;
};

struct effects_trace {
    uint32_t frame, version, us;
    unsigned passes;
    struct pass_trace pass[2];
};

static struct effects_trace processing_trace, latest_trace, snapshot_trace;

static struct {
    const char *reason;
    uint32_t video, capture_dma, read_dma, write_dma;
    uint32_t captured, frame, version;
    unsigned pass;
} last_fault;

static uint32_t timer_count(void)
{
    return Xil_In32(GLOBAL_TIMER_COUNT_LOW);
}

static bool timer_expired(uint32_t start, unsigned ms)
{
    return timer_count() - start > (COUNTS_PER_SECOND / 1000) * ms;
}

static void record_duration(volatile struct duration *metric, uint32_t start)
{
    uint32_t ticks = timer_count() - start;
    metric->us = ticks / (COUNTS_PER_SECOND / 1000000);
    if (metric->us > metric->max_us)
        metric->max_us = metric->us;
}

void vf_send_drained(uint32_t started)
{
    record_duration(&drain_time, started);
}

bool vf_video_buffer_coherent(uintptr_t address, unsigned length)
{
    uintptr_t offset = address - (uintptr_t)&results;
    if (offset < sizeof(results) && length <= sizeof(results) - offset)
        return true;
    offset = address - (uintptr_t)original;
    return offset < sizeof(original) && length <= sizeof(original) - offset;
}

uint32_t sys_now(void)
{
    XTime timer;
    XTime_GetTime(&timer);
    return timer / (COUNTS_PER_SECOND / 1000);
}

static uint32_t dma_status(unsigned channel)
{
    return Xil_In32(channel + 4);
}

static void set_capture(unsigned value)
{
    capture_control = (value & ~CAP_RATE_50) | (capture_fps == 50 ? CAP_RATE_50 : 0);
    Xil_Out32(GPIO_CAPTURE, capture_control);
}

static bool uses_lut(unsigned mode)
{
    return mode == 1 || mode == 7;
}

static bool config_busy(void)
{
    return configs[requested_slot].version != active_version;
}

static void queue_config(unsigned slot)
{
    configs[slot].version = active_version + 1;
    requested_slot = slot;
    upload.pass = upload.address = 0;
    upload.running = true;
}

static void legacy_config(struct effects_config *config, unsigned mask, unsigned threshold)
{
    uint32_t *regs = config->pass[0].regs;
    memset(regs, 0, sizeof(config->pass[0].regs));
    regs[0] = mask & 1 ? 2 : 0;             // Grayscale
    regs[FX_WINDOW_A] = mask & 2 ? (threshold << 8) | 3 : 0; // Sobel
    regs[16] = mask & 4 ? 4 : 0;            // Neon pseudocolor
    config->passes = 1;
    config->mask = mask;
    config->threshold = threshold;
    config->graph = false;
}

static void select_bank(unsigned bank)
{
    selected_bank = bank;
    Xil_Out32(GPIO_EFFECTS, bank << 16);
}

static void program_config(unsigned budget)
{
    const struct effects_config *config = &configs[requested_slot];
    while (upload.running && budget--) {
        const struct graph_pass *pass = &config->pass[upload.pass];
        unsigned address = upload.address;
        uint32_t value;
        if (address < FX_OUTPUT_FORMAT)
            value = pass->regs[address];
        else if (address == FX_OUTPUT_FORMAT)
            value = upload.pass + 1 < config->passes ? FX_XRGB888 : FX_RGB565;
        else if (address == FX_SPATIAL)
            value = pass->regs[VF_GRAPH_SPATIAL];
        else {
            unsigned offset = address - FX_LUT_BASE;
            value = pass->lut[offset / VF_GRAPH_LUT][offset % VF_GRAPH_LUT];
        }
        unsigned bank = 2 * requested_slot + upload.pass;
        unsigned command = (selected_bank << 16) | (bank << 12) | address;
        Xil_Out32(FX_DATA, value);
        Xil_Out32(GPIO_EFFECTS, command | FX_WRITE_STROBE);
        Xil_Out32(GPIO_EFFECTS, command);

        if (++upload.address == FX_SPATIAL + 1)
            upload.address = FX_LUT_BASE;
        while (upload.address >= FX_LUT_BASE && upload.address < FX_LUT_END) {
            unsigned slot = (upload.address - FX_LUT_BASE) / VF_GRAPH_LUT;
            if (uses_lut(pass->regs[8 * slot]))
                break;
            upload.address = FX_LUT_BASE + (slot + 1) * VF_GRAPH_LUT;
        }
        if (upload.address == FX_LUT_END) {
            upload.address = 0;
            upload.running = ++upload.pass < config->passes;
        }
    }
}

static void start_dma(unsigned channel, unsigned geometry,
                      void *buffer, unsigned row_bytes)
{
    Xil_Out32(channel + 4, XAXIVDMA_IXR_ALL_MASK | XAXIVDMA_SR_ERR_ALL_MASK);
    Xil_Out32(channel, DMA_ONCE);
    Xil_Out32(geometry + 12, (uintptr_t)buffer);
    Xil_Out32(geometry + 8, row_bytes);
    Xil_Out32(geometry + 4, row_bytes);
    Xil_Out32(geometry, VF_HEIGHT);
}

static bool reset_dma(unsigned channel)
{
    Xil_Out32(channel, XAXIVDMA_CR_RESET_MASK);
    uint32_t start = sys_now();
    while (Xil_In32(channel) & XAXIVDMA_CR_RESET_MASK) {
        if (sys_now() - start > 10)
            return false;
    }
    return true;
}

static void pipeline_error(const char *reason)
{
    last_fault.reason = reason;
    last_fault.video = Xil_In32(GPIO_CAPTURE + GPIO_STATUS);
    last_fault.capture_dma = dma_status(CAP_CONTROL);
    last_fault.read_dma = dma_status(FX_READ);
    last_fault.write_dma = dma_status(FX_WRITE);
    last_fault.captured = captured;
    last_fault.frame = processing_result >= 0 ? processing_trace.frame : 0;
    last_fault.version = last_fault.frame ? processing_trace.version : 0;
    last_fault.pass = last_fault.frame ? processing_pass + 1 : 0;
    ++errors;
    fault = true;
    set_capture(capture_control & ~CAP_ENABLE);
    xil_printf("ERR %s frame=%u cfg=%u pass=%u VIDEO=%08x CAP=%08x RD=%08x WR=%08x\r\n",
               reason, last_fault.frame, last_fault.version, last_fault.pass, last_fault.video,
               last_fault.capture_dma, last_fault.read_dma, last_fault.write_dma);
}

static bool clear_pipeline(void)
{
    capture_fps = requested_fps;
    set_capture(CAP_HPD);
    Xil_Out32(GPIO_EFFECTS, (selected_bank << 16) | FX_SOFT_RESET);
    if (!reset_dma(CAP_CONTROL) || !reset_dma(FX_READ) || !reset_dma(FX_WRITE))
        return false;
    select_bank(2 * active_slot);
    fault = false;
    capturing = false;
    capture_completed = 0;
    capture_slot = next_raw = raw_pending = 0;
    processing_input = processing_result = -1;
    ready_result = sending_result = -1;
    snapshot = false;
    snapshot_input = -1;
    return true;
}

static bool finished(uint32_t status)
{
    return (status & (XAXIVDMA_IXR_FRMCNT_MASK | XAXIVDMA_SR_HALTED_MASK)) ==
           (XAXIVDMA_IXR_FRMCNT_MASK | XAXIVDMA_SR_HALTED_MASK);
}

static void poll_snapshot(void)
{
    if (snapshot_input < 0)
        return;
    const uint32_t *in = input[snapshot_input] + snapshot_offset;
    uint16_t *out = original + snapshot_offset;
    Xil_DCacheInvalidateRange((uintptr_t)in, SNAPSHOT_PIXELS * sizeof(*in));
    for (unsigned i = 0; i < SNAPSHOT_PIXELS; ++i) {
        uint32_t rgb = in[i];
        out[i] = ((rgb >> 8) & 0xf800) | ((rgb >> 5) & 0x07e0) | ((rgb >> 3) & 0x001f);
    }
    Xil_DCacheFlushRange((uintptr_t)out, SNAPSHOT_PIXELS * sizeof(*out));
    snapshot_offset += SNAPSHOT_PIXELS;
    if (snapshot_offset == VF_PIXELS)
        snapshot_input = -1;
}

static void poll_capture(uint32_t video, uint32_t ms)
{
    if (!(video & CAP_LOCKED) && capturing) {
        set_capture(CAP_HPD);
        capturing = false;
        capture_completed = 0;
        if (!reset_dma(CAP_CONTROL))
            pipeline_error("capture reset timeout");
        return;
    }
    if (capturing) {
        uint32_t status = dma_status(CAP_CONTROL);
        if (status & XAXIVDMA_SR_ERR_ALL_MASK) {
            pipeline_error("capture DMA");
            return;
        }
        if (!capture_started &&
            !!(video & CAP_AUTH_ACK) == !!(capture_control & CAP_AUTH)) {
            capture_started = true;
            capture_begin = timer_count();
        }
        if (!finished(status)) {
            if (timer_expired(capture_since, 250))
                pipeline_error("capture DMA timeout");
            return;
        }
        raw_frame[capture_slot].number = ++captured;
        raw_frame[capture_slot].tick = ms;
        ++raw_pending;
        record_duration(&capture_time, capture_begin);
        record_duration(&capture_wait, capture_since);
        capture_completed = timer_count();
        capture_slot = (capture_slot + 1) % RAW_SLOTS;
        capturing = false;
    }
    if (capture_fps != requested_fps) {
        capture_fps = requested_fps;
        capture_completed = 0;
        set_capture(CAP_HPD);
        return;
    }
    if (!(video & CAP_LOCKED))
        return;
    if (paused) {
        if (capture_control & CAP_ENABLE)
            set_capture(CAP_HPD);
        capture_completed = 0;
        return;
    }
    if (raw_pending == RAW_SLOTS || processing_input == (int)capture_slot ||
        snapshot_input == (int)capture_slot)
        return;
    if (!(capture_control & CAP_ENABLE)) {
        set_capture(capture_control | CAP_ENABLE);
        return;
    }
    start_dma(CAP_CONTROL, CAP_DMA + 0xa0, input[capture_slot], RAW_ROW_BYTES);
    capture_since = timer_count();
    capture_begin = capture_since;
    capture_started = false;
    set_capture(capture_control ^ CAP_AUTH);
    if (capture_completed) {
        record_duration(&capture_rearm, capture_completed);
        capture_completed = 0;
    }
    capturing = true;
}

static void start_effects_pass(void)
{
    struct pass_trace *trace = &processing_trace.pass[processing_pass];
    bool final = processing_pass + 1 == processing_trace.passes;
    void *source = processing_pass == 0 ? (void *)input[processing_input] : intermediate;
    void *destination = final ? (void *)results.pixels[processing_result] : intermediate;
    unsigned row_bytes = final ? RESULT_ROW_BYTES : RAW_ROW_BYTES;

    trace->source = (uintptr_t)source;
    trace->destination = (uintptr_t)destination;
    trace->row_bytes = row_bytes;
    pass_since = timer_count();
    select_bank(2 * processing_slot + processing_pass);
    start_dma(FX_WRITE, FX_DMA + 0xa0, destination, row_bytes);
    start_dma(FX_READ, FX_DMA + 0x50, source, RAW_ROW_BYTES);
}

static void poll_effects(void)
{
    if (processing_result >= 0) {
        uint32_t read = dma_status(FX_READ), write = dma_status(FX_WRITE);
        if ((read | write) & XAXIVDMA_SR_ERR_ALL_MASK) {
            pipeline_error("effects DMA");
            return;
        }
        if (!finished(read) || !finished(write)) {
            if (timer_expired(pass_since, 100))
                pipeline_error("effects DMA timeout");
            return;
        }
        struct pass_trace *trace = &processing_trace.pass[processing_pass];
        record_duration(&pass_time[processing_pass], pass_since);
        trace->read_status = read;
        trace->write_status = write;
        trace->us = pass_time[processing_pass].us;
        if (++processing_pass < processing_trace.passes) {
            // The halted first S2MM has published XRGB888 in DDR; MM2S of
            // the second pass owns the intermediate until its completion.
            start_effects_pass();
            return;
        }
        record_duration(&effects_time, effects_since);
        if (processing_trace.passes == 1)
            pass_time[1].us = 0;
        processing_trace.us = effects_time.us;
        latest_trace = processing_trace;
        ++processed;
        const struct frame_info *frame = &result_frame[processing_result];
        if (frame->paired)
            snapshot_trace = processing_trace;
        if (active_version != frame->version) {
            active_slot = processing_slot;
            active_version = frame->version;
            applied_frame = frame->number;
            xil_printf("APPLIED %u %u\r\n", active_version, applied_frame);
        }
        if (vf_net_ready())
            ready_result = processing_result;
        processing_input = processing_result = -1;
    }
    if (!raw_pending || ready_result >= 0)
        return;
    unsigned slot = 0;
    while (slot < RESULT_SLOTS &&
           (sending_result == (int)next_result || result_tx[next_result].pending)) {
        next_result = (next_result + 1) % RESULT_SLOTS;
        ++slot;
    }
    if (slot == RESULT_SLOTS)
        return;
    processing_input = next_raw;
    processing_result = next_result;
    next_raw = (next_raw + 1) % RAW_SLOTS;
    --raw_pending;
    next_result = (next_result + 1) % RESULT_SLOTS;
    struct frame_info *frame = &result_frame[processing_result];
    *frame = raw_frame[processing_input];
    processing_slot = upload.running ? active_slot : requested_slot;
    processing_pass = 0;
    const struct effects_config *config = &configs[processing_slot];
    frame->version = config->version;
    frame->paired = snapshot;
    snapshot = false;
    processing_trace.frame = frame->number;
    processing_trace.version = frame->version;
    processing_trace.passes = config->passes;
    effects_since = timer_count();
    start_effects_pass();
    if (frame->paired) {
        snapshot_input = processing_input;
        snapshot_offset = 0;
    }
}

static void poll_send(void)
{
    if (sending_result < 0) {
        if (ready_result < 0 || (result_frame[ready_result].paired && snapshot_input >= 0))
            return;
        sending_result = ready_result;
        ready_result = -1;
        stream = result_frame[sending_result].paired ? 1 : 0;
        chunk = 0;
        send_begin = timer_count();
    }

    const struct frame_info *frame = &result_frame[sending_result];
    if (!vf_net_ready())
        goto drop;
    if (!vf_net_arp_ready()) {
        ++tx_retries;
        if (!timer_expired(send_begin, 250))
            return;
        goto drop;
    }
    for (unsigned i = 0; i < 8; ++i) {
        enum vf_tx_status status = vf_send_chunk(stream ? &original_tx : &result_tx[sending_result],
                         frame->number, frame->version, frame->tick, stream, chunk,
                         send_begin, frame->paired);
        if (status == VF_TX_RETRY) {
            ++tx_retries;
            if (!timer_expired(send_begin, 250))
                return;
        }
        if (status != VF_TX_SENT)
            goto drop;
        if (++chunk != VF_CHUNKS)
            continue;
        if (stream) {
            stream = 0;
            chunk = 0;
        } else {
            if (!frame->paired)
                record_duration(&send_time, send_begin);
            ++sent;
            sending_result = -1;
            return;
        }
    }
    return;

drop:
    ++drops;
    sending_result = -1;
}

static void pipeline(uint32_t ms)
{
    if (fault)
        return;
    // Bound GPIO writes per poll so live GEM and capture keep making progress.
    program_config(4);
    uint32_t video = Xil_In32(GPIO_CAPTURE + GPIO_STATUS);
    if (video & CAP_FAULT) {
        pipeline_error("HDMI size or FIFO");
        return;
    }
    poll_capture(video, ms);
    if (fault)
        return;
    poll_effects();
    if (!fault) {
        poll_snapshot();
        poll_send();
    }
}

static uint32_t load_word(const uint8_t *data)
{
    return (uint32_t)data[0] | (uint32_t)data[1] << 8 |
           (uint32_t)data[2] << 16 | (uint32_t)data[3] << 24;
}

static void accepted(char reply[VF_REPLY], unsigned slot)
{
    queue_config(slot);
    snprintf(reply, VF_REPLY, "ACCEPTED %lu", (unsigned long)configs[slot].version);
}

void vf_graph_command(const uint8_t *message, unsigned length, char reply[VF_REPLY])
{
    if (length < 5 || (message[3] != 1 && message[3] != 2) || message[4] < 1 || message[4] > 2) {
        strcpy(reply, "ERR graph header requires VFG version 1 or 2 and 1-2 passes");
        return;
    }
    if (config_busy()) {
        strcpy(reply, "BUSY");
        return;
    }

    unsigned slot = active_slot ^ 1;
    struct effects_config *config = &configs[slot];
    unsigned words = message[3] == 1 ? VF_GRAPH_SPATIAL : VF_GRAPH_REGS;
    unsigned offset = 5;
    config->passes = message[4];
    for (unsigned i = 0; i < config->passes; ++i) {
        struct graph_pass *pass = &config->pass[i];
        if (length - offset < 4 * words) {
            snprintf(reply, VF_REPLY, "ERR pass %u register block length", i + 1);
            return;
        }
        pass->regs[VF_GRAPH_SPATIAL] = 0;
        for (unsigned reg = 0; reg < words; ++reg)
            pass->regs[reg] = load_word(message + offset + 4 * reg);
        offset += 4 * words;
        for (unsigned pixel = 0; pixel < 3; ++pixel) {
            unsigned mode = pass->regs[8 * pixel];
            if (mode > 7 || (mode == 6 && pixel != 2)) {
                snprintf(reply, VF_REPLY, "ERR pass %u pixel slot %u instruction", i + 1, pixel);
                return;
            }
            if (uses_lut(mode)) {
                if (length - offset < VF_GRAPH_LUT) {
                    snprintf(reply, VF_REPLY, "ERR pass %u pixel slot %u LUT length", i + 1, pixel);
                    return;
                }
                memcpy(pass->lut[pixel], message + offset, VF_GRAPH_LUT);
                offset += VF_GRAPH_LUT;
            }
        }
        for (unsigned window = 0; window < 2; ++window) {
            uint32_t word = pass->regs[FX_WINDOW_A + window];
            unsigned mode = word & 255;
            unsigned parameter = word >> 8;
            if (mode > 8 || parameter > 256 || (mode >= 3 && mode <= 5 && parameter > 255)) {
                snprintf(reply, VF_REPLY, "ERR pass %u window %u instruction", i + 1, window);
                return;
            }
        }
        uint32_t spatial = pass->regs[VF_GRAPH_SPATIAL];
        unsigned mode = spatial & 255;
        unsigned parameter = spatial >> 8;
        unsigned x_shift = parameter & 15, y_shift = parameter >> 4;
        if (mode > 3 || (mode == 1 && (!x_shift || x_shift > 5 || !y_shift || y_shift > 5)) ||
            (mode == 3 ? parameter > 256 : mode != 1 && parameter)) {
            snprintf(reply, VF_REPLY, "ERR pass %u spatial instruction", i + 1);
            return;
        }
    }
    if (offset != length) {
        strcpy(reply, "ERR unexpected bytes after graph plan");
        return;
    }
    config->mask = 0;
    config->threshold = legacy_threshold;
    config->graph = true;
    accepted(reply, slot);
}

static void trace_reply(const struct effects_trace *trace, char reply[VF_REPLY])
{
    if (!trace->frame) {
        strcpy(reply, "ERR no completed frame trace");
        return;
    }
    unsigned length = snprintf(reply, VF_REPLY, "OK frame=%lu cfg=%lu passes=%u total_us=%lu",
                               (unsigned long)trace->frame, (unsigned long)trace->version,
                               trace->passes, (unsigned long)trace->us);
    for (unsigned i = 0; i < trace->passes; ++i) {
        const struct pass_trace *pass = &trace->pass[i];
        unsigned n = i + 1;
        length += snprintf(reply + length, VF_REPLY - length,
                           " p%u_us=%lu p%u_rd=0x%08lx p%u_wr=0x%08lx"
                           " p%u_src=0x%08lx p%u_dst=0x%08lx p%u_row=%lu",
                           n, (unsigned long)pass->us, n, (unsigned long)pass->read_status,
                           n, (unsigned long)pass->write_status, n, (unsigned long)pass->source,
                           n, (unsigned long)pass->destination, n, (unsigned long)pass->row_bytes);
    }
}

void vf_command(const char *command, char reply[VF_REPLY])
{
    const struct effects_config *active = &configs[active_slot];
    unsigned mask, threshold;
    char extra;
    if (!strcmp(command, "TXPROFILE")) {
        vf_net_tx_profile(reply);
        return;
    }
    if (!strcmp(command, "PERF")) {
        snprintf(reply, VF_REPLY,
                 "OK cap_us=%lu cap_max_us=%lu fx_us=%lu fx_max_us=%lu"
                 " cache_us=0 cache_max_us=0 tx_us=%lu tx_max_us=%lu cap_wait_us=%lu skip=%lu"
                 " p1_us=%lu p1_max_us=%lu p2_us=%lu p2_max_us=%lu"
                 " tx_drain_us=%lu tx_drain_max_us=%lu tx_retries=%lu"
                 " cap_rearm_us=%lu cap_rearm_max_us=%lu",
                 (unsigned long)capture_time.us, (unsigned long)capture_time.max_us,
                 (unsigned long)effects_time.us, (unsigned long)effects_time.max_us,
                 (unsigned long)send_time.us, (unsigned long)send_time.max_us,
                 (unsigned long)capture_wait.us,
                 (unsigned long)(Xil_In32(GPIO_CAPTURE + GPIO_STATUS) >> 8),
                 (unsigned long)pass_time[0].us, (unsigned long)pass_time[0].max_us,
                 (unsigned long)pass_time[1].us, (unsigned long)pass_time[1].max_us,
                 (unsigned long)drain_time.us, (unsigned long)drain_time.max_us,
                 (unsigned long)tx_retries, (unsigned long)capture_rearm.us,
                 (unsigned long)capture_rearm.max_us);
        return;
    }
    if (!strcmp(command, "STATUS")) {
        uint32_t state = Xil_In32(GPIO_CAPTURE + GPIO_STATUS);
        snprintf(reply, VF_REPLY,
                 "OK lock=%u paused=%u fault=%u link=%u capture=%lu process=%lu sent=%lu"
                 " drops=%lu errors=%lu cfg=%lu pending=%lu applied=%lu mask=%u threshold=%u"
                 " width=%u height=%u skip=%lu passes=%u graph=%u fps=%u",
                 !!(state & CAP_LOCKED), paused, fault, vf_net_ready(),
                 (unsigned long)captured, (unsigned long)processed, (unsigned long)sent,
                 (unsigned long)drops, (unsigned long)errors, (unsigned long)active_version,
                 (unsigned long)(config_busy() ? configs[requested_slot].version : 0),
                 (unsigned long)applied_frame, active->mask, active->threshold,
                 VF_WIDTH, VF_HEIGHT, (unsigned long)(state >> 8), active->passes, active->graph,
                 capture_fps);
        return;
    }
    if (!strcmp(command, "TRACE") || !strcmp(command, "TRACE SNAPSHOT")) {
        trace_reply(command[5] ? &snapshot_trace : &latest_trace, reply);
        return;
    }
    if (!strcmp(command, "FAULT")) {
        snprintf(reply, VF_REPLY,
                 "OK fault=%u captured=%lu frame=%lu cfg=%lu pass=%u"
                 " video=0x%08lx cap=0x%08lx rd=0x%08lx wr=0x%08lx reason=%s",
                 fault, (unsigned long)last_fault.captured, (unsigned long)last_fault.frame,
                 (unsigned long)last_fault.version, last_fault.pass, (unsigned long)last_fault.video,
                 (unsigned long)last_fault.capture_dma, (unsigned long)last_fault.read_dma,
                 (unsigned long)last_fault.write_dma, last_fault.reason ? last_fault.reason : "none");
        return;
    }
    if (!strcmp(command, "PLAN 1") || !strcmp(command, "PLAN 2")) {
        unsigned pass = command[5] - '1';
        if (!active_version || pass >= active->passes) {
            strcpy(reply, "ERR no active plan for pass");
            return;
        }
        unsigned length = snprintf(reply, VF_REPLY, "OK cfg=%lu words=", (unsigned long)active_version);
        for (unsigned i = 0; i < VF_GRAPH_REGS; ++i)
            length += snprintf(reply + length, VF_REPLY - length, "%08lx",
                               (unsigned long)active->pass[pass].regs[i]);
        return;
    }
    if (!strcmp(command, "HELP")) {
        strcpy(reply, "OK STATUS | PERF | FAULT | TRACE [SNAPSHOT] | PLAN 1/2 | CONFIG mask threshold"
                      " | PRESET NEON | BYPASS ON | PAUSE | RESUME | SNAPSHOT | RATE 30/50 | RESET");
        return;
    }
    if (!strcmp(command, "PAUSE") || !strcmp(command, "RESUME")) {
        paused = command[0] == 'P';
        strcpy(reply, "OK");
        return;
    }
    if (!strncmp(command, "RATE ", 5)) {
        if (strcmp(command, "RATE 30") && strcmp(command, "RATE 50")) {
            strcpy(reply, "ERR expected RATE 30 or 50");
            return;
        }
        requested_fps = command[5] == '5' ? 50 : 30;
        strcpy(reply, "OK");
        return;
    }
    if (!strcmp(command, "RESET")) {
        if (clear_pipeline()) {
            strcpy(reply, "OK");
        } else {
            pipeline_error("DMA reset timeout");
            strcpy(reply, "ERR DMA reset timeout");
        }
        return;
    }
    if (!strcmp(command, "SNAPSHOT")) {
        if (!vf_net_ready()) {
            strcpy(reply, "ERR no video receiver");
            return;
        }
        if (snapshot || snapshot_input >= 0 || original_tx.pending ||
            (processing_result >= 0 && result_frame[processing_result].paired) ||
            (ready_result >= 0 && result_frame[ready_result].paired) ||
            (sending_result >= 0 && result_frame[sending_result].paired)) {
            strcpy(reply, "BUSY");
            return;
        }
        snapshot = true;
        strcpy(reply, "OK");
        return;
    }
    if (!strcmp(command, "PRESET NEON")) {
        mask = 7;
        threshold = 72;
    } else if (!strcmp(command, "BYPASS ON")) {
        mask = 0;
        threshold = legacy_threshold;
    } else if (sscanf(command, "CONFIG %u %u %c", &mask, &threshold, &extra) != 2 ||
               mask > 7 || threshold > 255) {
        strcpy(reply, "ERR expected CONFIG mask(0-7) threshold(0-255)");
        return;
    }
    if (config_busy()) {
        strcpy(reply, "BUSY");
        return;
    }
    unsigned slot = active_slot ^ 1;
    legacy_config(&configs[slot], mask, threshold);
    legacy_threshold = threshold;
    accepted(reply, slot);
}

static void uart_poll(void)
{
    static char line[VF_COMMAND];
    static unsigned length;
    static bool too_long;
    unsigned base = XPAR_XUARTPS_0_BASEADDR;
    for (unsigned i = 0; i < 32 && XUartPs_IsReceiveData(base); ++i) {
        char ch = XUartPs_ReadReg(base, XUARTPS_FIFO_OFFSET);
        if (ch == '\r' || ch == '\n') {
            if (too_long) {
                xil_printf("ERR command too long\r\n");
            } else if (length) {
                char reply[VF_REPLY];
                line[length] = '\0';
                vf_command(line, reply);
                xil_printf("%s\r\n", reply);
            }
            length = 0;
            too_long = false;
        } else if (length == sizeof(line) - 1) {
            too_long = true;
        } else if (!too_long) {
            line[length++] = ch;
        }
    }
}

int main(void)
{
    xil_printf("VisionForge 0.4.0 PYNQ-Z2 / UART0\r\n");
    Xil_Out32(GLOBAL_TIMER_CONTROL, 1);
    Xil_DCacheFlushRange((uintptr_t)input, sizeof(input));
    Xil_DCacheFlushRange((uintptr_t)intermediate, sizeof(intermediate));
    for (unsigned offset = 0; offset < sizeof(results); offset += MMU_SECTION_BYTES)
        Xil_SetTlbAttributes((uintptr_t)results.section + offset, NORM_NONCACHE);
    legacy_config(&configs[0], 7, legacy_threshold);
    queue_config(0);
    if (!clear_pipeline()) {
        pipeline_error("initial DMA reset");
        return 1;
    }
    program_config(FX_SPATIAL + 1);
    if (!vf_net_init()) {
        xil_printf("ERR Ethernet initialization\r\n");
        return 1;
    }
    xil_printf("READY 169.254.74.128 TCP 5000 UDP 5001\r\n");
    for (;;) {
        uint32_t ms = sys_now();
        vf_net_poll(ms);
        uart_poll();
        pipeline(ms);
    }
}
