#pragma once

#include <stdbool.h>
#include <stdint.h>

enum {
    VF_WIDTH = 1280,
    VF_HEIGHT = 720,
    VF_PIXELS = VF_WIDTH * VF_HEIGHT,
    VF_PAYLOAD = 1368,
    VF_CHUNKS = (2 * VF_PIXELS + VF_PAYLOAD - 1) / VF_PAYLOAD,
    VF_COMMAND = 64,
    VF_GRAPH_SPATIAL = 26,
    VF_GRAPH_REGS = VF_GRAPH_SPATIAL + 1,
    VF_GRAPH_LUT = 3 * 256,
    VF_TCP_COMMAND = 5 + 2 * (4 * VF_GRAPH_REGS + 3 * VF_GRAPH_LUT),
    VF_REPLY = 448
};

struct vf_tx_buffer {
    const uint16_t *pixels;
    volatile unsigned pending;
};

void vf_command(const char *command, char reply[VF_REPLY]);
void vf_graph_command(const uint8_t *message, unsigned length, char reply[VF_REPLY]);
bool vf_net_init(void);
void vf_net_poll(uint32_t ms);
bool vf_net_ready(void);
bool vf_net_arp_ready(void);
void vf_net_tx_profile(char reply[VF_REPLY]);
enum vf_tx_status { VF_TX_SENT, VF_TX_RETRY, VF_TX_ERROR };
enum vf_tx_status vf_send_chunk(struct vf_tx_buffer *buffer, uint32_t frame, uint32_t version,
                               uint32_t tick, unsigned stream, unsigned chunk,
                               uint32_t started, bool paired);
bool vf_video_buffer_coherent(uintptr_t address, unsigned length);
void vf_send_drained(uint32_t started);
