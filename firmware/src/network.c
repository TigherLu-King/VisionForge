#include "vf.h"
#include "lwip_heap.h"

#include <stdio.h>
#include <string.h>
#include "lwip/etharp.h"
#include "lwip/inet_chksum.h"
#include "lwip/init.h"
#include "lwip/netif.h"
#include "lwip/prot/ethernet.h"
#include "lwip/prot/ieee.h"
#include "lwip/prot/ip4.h"
#include "lwip/prot/udp.h"
#include "lwip/sys.h"
#include "lwip/tcp.h"
#include "lwip/timeouts.h"
#include "lwip/udp.h"
#include "netif/xadapter.h"
#include "netif/xemacpsif.h"
#include "xemac_ieee_reg.h"
#include "xil_cache.h"
#include "xil_io.h"
#include "xil_mmu.h"
#include "xil_printf.h"
#include "xparameters.h"
#include "xiltimer.h"

enum { CONTROL_PORT = 5000, VIDEO_PORT = 5001, HEADER_BYTES = 32,
       PHY_SPEED_RESOLVED = 1u << 10, TX_CONTROL_RESERVE = 5, VIDEO_TX_BDS = 2,
       PROFILE_SAMPLE_MASK = 31, ARP_REFRESH_MS = 60000,
       LAST_PAYLOAD = 2 * VF_PIXELS - (VF_CHUNKS - 1) * VF_PAYLOAD };
static const uint32_t profile_timer = 0xf8f00200u;
extern u32_t phyaddrforemac;
static struct netif ethernet;
static xemacpsif_s *gem;
static struct udp_pcb *video;
static ip_addr_t viewer;
static uint16_t viewer_port;
static uint32_t last_poll, last_viewer, last_arp, now;
static unsigned next_packet;
static struct eth_hdr link_header;
static uint32_t tx_profile_samples;
static uint64_t prep_ticks, submit_ticks;
static uint32_t reap_calls, reaped_bds, reap_max_bds, reap_max_ticks;
static uint64_t reap_ticks;

struct video_header {
    struct ip_hdr ip;
    struct udp_hdr udp;
    uint32_t vfrg[HEADER_BYTES / sizeof(uint32_t)];
};
static struct video_header header_template[2];

_Static_assert(sizeof(struct video_header) == IP_HLEN + UDP_HLEN + HEADER_BYTES,
               "video headers must be contiguous");
_Static_assert(sizeof(struct video_header) + VF_PAYLOAD <= 1500,
               "video packets must fit the Ethernet MTU");
_Static_assert(ETH_PAD_SIZE == 0 && sizeof(struct eth_hdr) == SIZEOF_ETH_HDR,
               "raw video header must be an unpadded Ethernet header");

struct video_packet {
    struct pbuf_custom payload;
    struct pbuf_custom header;
    struct vf_tx_buffer *source;
    uint32_t started;
    bool last, submitted;
    volatile bool held;
};
static struct video_packet packets[XLWIP_CONFIG_N_TX_DESC];

struct video_header_buffer {
    _Alignas(MEM_ALIGNMENT) uint8_t bytes[SIZEOF_ETH_HDR +
                                        sizeof(struct video_header)];
};

// Reserve the complete Cortex-A9 MMU section for GEM-visible non-cacheable RAM.
static union {
    struct {
        unsigned char heap[VF_LWIP_SECTION_SIZE / 2];
        struct video_header_buffer packet[XLWIP_CONFIG_N_TX_DESC];
    } data;
    unsigned char section[VF_LWIP_SECTION_SIZE];
} __attribute__((aligned(VF_LWIP_SECTION_SIZE))) dma;

_Static_assert(LWIP_MEM_ALIGN_SIZE(MEM_SIZE) + 4 * MEM_ALIGNMENT <= sizeof(dma.data.heap),
               "lwIP heap requires allocator header space");
_Static_assert(sizeof(dma.data) <= VF_LWIP_SECTION_SIZE, "TX pool exceeds non-cacheable section");
unsigned char *const vf_lwip_heap = dma.data.heap;

// Used in GEM TX by the per-source definition in CMakeLists.txt.
void vf_gem_tx_flush(INTPTR address, u32 length)
{
    uintptr_t offset = (uintptr_t)address - (uintptr_t)&dma;
    if ((offset < sizeof(dma) && length <= sizeof(dma) - offset) ||
        vf_video_buffer_coherent(address, length))
        __asm__ volatile ("dsb sy" ::: "memory");
    else
        Xil_DCacheFlushRange(address, length);
}

struct connection {
    uint8_t bytes[VF_TCP_COMMAND + 2];
    uint16_t count;
};
static struct connection control;
static struct tcp_pcb *client;

static void client_closed(void *arg, err_t status)
{
    (void)arg;
    (void)status;
    client = NULL;
}

static err_t receive_command(void *arg, struct tcp_pcb *pcb, struct pbuf *p,
                             err_t status)
{
    (void)arg;
    if (p == NULL) {
        tcp_err(pcb, NULL);
        client = NULL;
        if (tcp_close(pcb) != ERR_OK) {
            tcp_abort(pcb);
            return ERR_ABRT;
        }
        return ERR_OK;
    }
    if (status != ERR_OK) {
        pbuf_free(p);
        tcp_abort(pcb);
        return ERR_ABRT;
    }

    for (uint16_t i = 0; i < p->tot_len; ++i) {
        control.bytes[control.count++] = pbuf_get_at(p, i);
        if (control.count < 2)
            continue;
        unsigned length = (control.bytes[0] << 8) | control.bytes[1];
        if (length == 0 || length > VF_TCP_COMMAND) {
            pbuf_free(p);
            tcp_abort(pcb);
            return ERR_ABRT;
        }
        if (control.count != length + 2)
            continue;
        char reply[VF_REPLY + 2];
        const uint8_t *message = control.bytes + 2;
        if (length >= 3 && memcmp(message, "VFG", 3) == 0) {
            vf_graph_command(message, length, reply + 2);
        } else if (length >= VF_COMMAND || memchr(message, '\0', length) != NULL) {
            strcpy(reply + 2, "ERR invalid command");
        } else {
            char command[VF_COMMAND];
            memcpy(command, message, length);
            command[length] = '\0';
            vf_command(command, reply + 2);
        }
        unsigned reply_length = strlen(reply + 2);
        reply[0] = reply_length >> 8;
        reply[1] = reply_length & 255;
        control.count = 0;
        if (tcp_write(pcb, reply, reply_length + 2, TCP_WRITE_FLAG_COPY) != ERR_OK) {
            pbuf_free(p);
            tcp_abort(pcb);
            return ERR_ABRT;
        }
    }
    tcp_recved(pcb, p->tot_len);
    pbuf_free(p);
    tcp_output(pcb);
    return ERR_OK;
}

static err_t accept_client(void *arg, struct tcp_pcb *pcb, err_t status)
{
    (void)arg;
    if (status != ERR_OK)
        return status;
    if (client != NULL) {
        tcp_abort(pcb);
        return ERR_ABRT;
    }
    client = pcb;
    control.count = 0;
    tcp_nagle_disable(pcb);
    tcp_recv(pcb, receive_command);
    tcp_err(pcb, client_closed);
    return ERR_OK;
}

static void prepare_video_headers(void)
{
    for (unsigned last = 0; last < 2; ++last) {
        unsigned length = last ? LAST_PAYLOAD : VF_PAYLOAD;
        struct video_header *header = &header_template[last];
        *header = (struct video_header) {
            .udp = {
                .src = PP_HTONS(VIDEO_PORT),
                .dest = __builtin_bswap16(viewer_port),
                .len = __builtin_bswap16(UDP_HLEN + HEADER_BYTES + length),
                .chksum = 0
            },
            .vfrg = {
                [0] = PP_HTONL(0x56465247), // VFRG
                [1] = __builtin_bswap32((1u << 24) | (last << 16) | (1u << 8) | HEADER_BYTES),
                [4] = PP_HTONL((VF_WIDTH << 16) | VF_HEIGHT),
                [6] = __builtin_bswap32(length << 16)
            }
        };
        IPH_VHL_SET(&header->ip, 4, IP_HLEN / 4);
        IPH_LEN_SET(&header->ip, __builtin_bswap16(sizeof(*header) + length));
        IPH_OFFSET_SET(&header->ip, PP_HTONS(IP_DF));
        IPH_TTL_SET(&header->ip, UDP_TTL);
        IPH_PROTO_SET(&header->ip, IP_PROTO_UDP);
        ip4_addr_copy(header->ip.src, *netif_ip4_addr(&ethernet));
        ip4_addr_copy(header->ip.dest, *ip_2_ip4(&viewer));
        IPH_CHKSUM_SET(&header->ip, inet_chksum(&header->ip, IP_HLEN));
    }
}

static void receive_hello(void *arg, struct udp_pcb *pcb, struct pbuf *p,
                          const ip_addr_t *address, u16_t port)
{
    (void)arg;
    (void)pcb;
    if (p->tot_len == 4 && pbuf_memcmp(p, 0, "VF01", 4) == 0) {
        bool new_address = viewer_port == 0 || !ip_addr_cmp(&viewer, address);
        bool changed = new_address || viewer_port != port;
        if (new_address)
            last_arp = now - ARP_REFRESH_MS;
        ip_addr_copy(viewer, *address);
        viewer_port = port;
        if (changed)
            prepare_video_headers();
        last_viewer = now;
    }
    pbuf_free(p);
}

bool vf_net_init(void)
{
    // Locally administered unicast address for this direct board connection.
    uint8_t mac[] = {0x02, 0x56, 0x46, 0x52, 0x47, 0x01};
    ip_addr_t board, mask, gateway;
    IP4_ADDR(ip_2_ip4(&board), 169, 254, 74, 128);
    IP4_ADDR(ip_2_ip4(&mask), 255, 255, 0, 0);
    IP4_ADDR(ip_2_ip4(&gateway), 0, 0, 0, 0);
    Xil_SetTlbAttributes((uintptr_t)&dma, NORM_NONCACHE);
    lwip_init();
    if (!xemac_add(&ethernet, &board, &mask, &gateway, mac,
                   XPAR_XEMACPS_0_BASEADDR))
        return false;
    struct xemac_s *adapter = ethernet.state;
    gem = adapter->state;
    XEmacPs_IntDisable(&gem->emacps, XEMACPS_IXR_TXCOMPL_MASK);
    memcpy(link_header.src.addr, ethernet.hwaddr, ETH_HWADDR_LEN);
    link_header.type = PP_HTONS(ETHTYPE_IP);
    netif_set_default(&ethernet);
    netif_set_up(&ethernet);
    video = udp_new();
    if (video == NULL || udp_bind(video, IP_ADDR_ANY, VIDEO_PORT) != ERR_OK)
        return false;
    udp_recv(video, receive_hello, NULL);
    struct tcp_pcb *listener = tcp_new();
    if (listener == NULL || tcp_bind(listener, IP_ADDR_ANY, CONTROL_PORT) != ERR_OK)
        return false;
    listener = tcp_listen(listener);
    if (!listener)
        return false;
    tcp_accept(listener, accept_client);
    return true;
}

static void poll_link(void)
{
    XEmacPs *mac = &gem->emacps;
    const uint16_t ready = IEEE_STAT_LINK_STATUS | IEEE_STAT_AUTONEGOTIATE_COMPLETE;
    uint16_t status;

    // The PHY latches link loss until the first status read.
    if (XEmacPs_PhyRead(mac, phyaddrforemac, IEEE_STATUS_REG_OFFSET, &status) != XST_SUCCESS ||
        XEmacPs_PhyRead(mac, phyaddrforemac, IEEE_STATUS_REG_OFFSET, &status) != XST_SUCCESS) {
        xil_printf("ERR Ethernet PHY status\r\n");
        return;
    }
    bool up = (status & ready) == ready;
    if (up == !!netif_is_link_up(&ethernet))
        return;
    if (!up) {
        netif_set_link_down(&ethernet);
        viewer_port = 0;
        if (client != NULL)
            tcp_abort(client);
        xil_printf("Ethernet Link down\r\n");
        return;
    }

    // Reuse the completed Realtek negotiation without resetting the PHY.
    if (XEmacPs_PhyRead(mac, phyaddrforemac, IEEE_SPECIFIC_STATUS_REG, &status) != XST_SUCCESS) {
        xil_printf("ERR Ethernet PHY speed\r\n");
        return;
    }
    static const uint16_t speeds[] = {10, 100, 1000, 0};
    uint16_t speed = speeds[(status & IEEE_SPEED_MASK) >> 14];
    if (!(status & PHY_SPEED_RESOLVED) || !speed)
        return;
    XEmacPs_SetOperatingSpeed(mac, speed);
    netif_set_link_up(&ethernet);
    xil_printf("Ethernet Link up %u Mbps\r\n", speed);
}

static void poll_tx_completions(void)
{
    XEmacPs *mac = &gem->emacps;
    XEmacPs_BdRing *ring = &XEmacPs_GetTxRing(mac);
    if (!ring->HwCnt)
        return;

    SYS_ARCH_DECL_PROTECT(level);
    SYS_ARCH_PROTECT(level);
    uintptr_t base = mac->Config.BaseAddress;
    if (XEmacPs_ReadReg(base, XEMACPS_TXSR_OFFSET) & XEMACPS_TXSR_TXCOMPL_MASK) {
        uint32_t started = Xil_In32(profile_timer);
        unsigned before = ring->HwCnt;
        // Acknowledge only completion. RX and genuine TX errors still use
        // the installed GEM IRQ handler and keep their status bits.
        XEmacPs_WriteReg(base, XEMACPS_ISR_OFFSET, XEMACPS_IXR_TXCOMPL_MASK);
        XEmacPs_WriteReg(base, XEMACPS_TXSR_OFFSET, XEMACPS_TXSR_TXCOMPL_MASK);
        xemacps_process_sent_bds(gem, ring);
        unsigned count = before - ring->HwCnt;
        uint32_t elapsed = Xil_In32(profile_timer) - started;
        reaped_bds += count;
        reap_ticks += elapsed;
        ++reap_calls;
        if (count > reap_max_bds)
            reap_max_bds = count;
        if (elapsed > reap_max_ticks)
            reap_max_ticks = elapsed;
    }
    SYS_ARCH_UNPROTECT(level);
}

void vf_net_poll(uint32_t ms)
{
    now = ms;
    xemacif_input(&ethernet);
    poll_tx_completions();
    sys_check_timeouts();
    if (ms - last_poll >= 1000) {
        poll_link();
        last_poll = ms;
    }
}

bool vf_net_ready(void)
{
    return netif_is_link_up(&ethernet) && viewer_port != 0 && now - last_viewer < 4000;
}

bool vf_net_arp_ready(void)
{
    struct eth_addr *mac;
    const ip4_addr_t *resolved;
    bool ready = etharp_find_addr(&ethernet, ip_2_ip4(&viewer), &mac, &resolved) >= 0;
    if (ready)
        link_header.dest = *mac;
    if (now - last_arp >= (ready ? ARP_REFRESH_MS : 1000)) {
        etharp_request(&ethernet, ip_2_ip4(&viewer));
        last_arp = now;
    }
    return ready;
}

void vf_net_tx_profile(char reply[VF_REPLY])
{
    unsigned clocks_per_us = COUNTS_PER_SECOND / 1000000;
    snprintf(reply, VF_REPLY,
             "OK samples=%lu prep_us=%llu submit_us=%llu reap_calls=%lu reap_bds=%lu"
             " reap_us=%llu reap_max_us=%lu reap_max_bds=%lu",
             (unsigned long)tx_profile_samples, (unsigned long long)(prep_ticks / clocks_per_us),
             (unsigned long long)(submit_ticks / clocks_per_us),
             (unsigned long)reap_calls, (unsigned long)reaped_bds,
             (unsigned long long)(reap_ticks / clocks_per_us),
             (unsigned long)(reap_max_ticks / clocks_per_us), (unsigned long)reap_max_bds);
}

static void release_header(struct pbuf *p)
{
    // The tail callback releases the shell after both pbufs are done.
    (void)p;
}

static void release_payload(struct pbuf *p)
{
    struct video_packet *packet = (struct video_packet *)p;
    if (packet->last && packet->submitted)
        vf_send_drained(packet->started);
    SYS_ARCH_DEC(packet->source->pending, 1);
    packet->held = false;
}

enum vf_tx_status vf_send_chunk(struct vf_tx_buffer *buffer, uint32_t frame, uint32_t version,
                               uint32_t tick, unsigned stream, unsigned chunk,
                               uint32_t started, bool paired)
{
    bool last = chunk == VF_CHUNKS - 1;
    unsigned offset = chunk * VF_PAYLOAD;
    unsigned length = last ? LAST_PAYLOAD : VF_PAYLOAD;
    struct video_packet *packet = &packets[next_packet];
    if (packet->held)
        return VF_TX_RETRY;
    bool measured = (chunk & PROFILE_SAMPLE_MASK) == 0;
    uint32_t prep_start = measured ? Xil_In32(profile_timer) : 0;
    packet->held = true;
    packet->source = buffer;
    packet->started = started;
    packet->last = !paired && last;
    packet->submitted = false;
    packet->payload.custom_free_function = release_payload;
    packet->header.custom_free_function = release_header;
    struct video_header_buffer *storage = &dma.data.packet[next_packet];
    struct pbuf *p = pbuf_alloced_custom(PBUF_RAW, sizeof(storage->bytes), PBUF_REF,
                                        &packet->header, storage->bytes, sizeof(storage->bytes));
    const uint8_t *pixels = (const uint8_t *)buffer->pixels + offset;
    struct pbuf *payload = pbuf_alloced_custom(PBUF_RAW, length, PBUF_REF, &packet->payload,
                                              (void *)pixels, length);
    SYS_ARCH_INC(buffer->pending, 1);
    pbuf_cat(p, payload);
    struct video_header header = header_template[last];
    header.vfrg[2] = __builtin_bswap32(frame);
    header.vfrg[3] = __builtin_bswap32(version);
    header.vfrg[5] = __builtin_bswap32((chunk << 16) | VF_CHUNKS);
    header.vfrg[6] |= __builtin_bswap32(stream);
    header.vfrg[7] = __builtin_bswap32(tick);
    memcpy(storage->bytes, &link_header, sizeof(link_header));
    memcpy(storage->bytes + SIZEOF_ETH_HDR, &header, sizeof(header));
    uint32_t submit_start = measured ? Xil_In32(profile_timer) : 0;
    XStatus status = XST_FAILURE;
    SYS_ARCH_DECL_PROTECT(level);
    SYS_ARCH_PROTECT(level);
    if (xemacps_is_tx_space_available(gem) >= TX_CONTROL_RESERVE + VIDEO_TX_BDS)
        status = emacps_sgsend(gem, p);
    SYS_ARCH_UNPROTECT(level);
    packet->submitted = status == XST_SUCCESS;
    // The app keeps the head reference until after recording the submit status.
    // GEM releases its own references to head and payload on descriptor completion.
    pbuf_free(p);
    if (measured) {
        prep_ticks += submit_start - prep_start;
        submit_ticks += Xil_In32(profile_timer) - submit_start;
        ++tx_profile_samples;
    }
    if (status == XST_SUCCESS) {
        next_packet = (next_packet + 1) % XLWIP_CONFIG_N_TX_DESC;
        return VF_TX_SENT;
    }
    return VF_TX_RETRY;
}
