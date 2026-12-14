cmake_minimum_required(VERSION 3.20)
project(visionforge C ASM)

list(APPEND CMAKE_MODULE_PATH "${BSP}")
set(CMAKE_INCLUDE_PATH "${CMAKE_BINARY_DIR}/include")
set(CMAKE_LIBRARY_PATH "${CMAKE_BINARY_DIR}/lib")
set(EMACPS_NUM_DRIVER_INSTANCES "ethernet@e000b000")
file(MAKE_DIRECTORY "${CMAKE_INCLUDE_PATH}")
include_directories("${BSP}/include" "${CMAKE_INCLUDE_PATH}")
add_compile_definitions(SDT)
add_compile_options(-mcpu=cortex-a9 -mfpu=vfpv3 -mfloat-abi=hard -O2
                    -ffunction-sections -fdata-sections)
# The GEM transmit ISR frees lwIP heap blocks allocated by the main loop.
set(LWIP_ALLOW_MEM_FREE_FROM_OTHER_CONTEXT 1)
add_subdirectory("${LWIP_SOURCE}" lwip220)
target_compile_options(lwip220 PRIVATE
    -include "${CMAKE_CURRENT_SOURCE_DIR}/src/lwip_heap.h")
# GEM still has to flush cached TX buffers; its lwIP heap is normal non-cacheable.
set_property(SOURCE "${LWIP_SOURCE}/lwip-2.2.0/contrib/ports/xilinx/netif/xemacpsif_dma.c"
    TARGET_DIRECTORY lwip220 APPEND PROPERTY COMPILE_DEFINITIONS
    Xil_DCacheFlushRange=vf_gem_tx_flush)

set(irq_vectors "${BSP}/libsrc/standalone/src/arm/cortexa9/gcc/asm_vectors.S")
# Vitis generates integer-only vectors for this SDT BSP even with hard-float C.
# GEM IRQ code calls memcpy, so save VFP registers across asynchronous entry.
set_source_files_properties("${irq_vectors}" PROPERTIES
    COMPILE_DEFINITIONS FPU_HARD_FLOAT_ABI_ENABLED=1)
add_executable(visionforge.elf src/main.c src/network.c "${irq_vectors}"
               "${BSP}/libsrc/standalone/src/xcortexa9_g.c")
target_compile_options(visionforge.elf PRIVATE -Wall -Wextra)
target_link_directories(visionforge.elf PRIVATE "${BSP}/lib")
target_link_options(visionforge.elf PRIVATE
    -mcpu=cortex-a9 -mfpu=vfpv3 -mfloat-abi=hard
    "-specs=${BSP}/Xilinx.spec" "-T${LINKER_SCRIPT}"
    -Wl,--gc-sections -Wl,--require-defined=_vector_table
    "-Wl,-Map=${CMAKE_BINARY_DIR}/visionforge.map")
target_link_libraries(visionforge.elf PRIVATE
    -Wl,--start-group lwip220 xil xilstandalone xiltimer c m gcc -Wl,--end-group)
