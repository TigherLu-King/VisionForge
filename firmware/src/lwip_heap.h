#pragma once

#define VF_LWIP_SECTION_SIZE 0x100000u
extern unsigned char *const vf_lwip_heap;
#define LWIP_RAM_HEAP_POINTER vf_lwip_heap
