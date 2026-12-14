# vivado -mode batch -source scripts/build_hw.tcl
set root [file normalize [file join [file dirname [info script]] ..]]
set build [file join $root build]
set iprepo [file join $root third_party digilent]
if {![file isfile [file join $iprepo ip dvi2rgb component.xml]]} {
    error "Bundled Digilent dvi2rgb IP is missing. Extract the complete project folder."
}
set board_repo [file join $root third_party board_files]
if {[info exists ::env(VISIONFORGE_BOARD_REPO)] && $::env(VISIONFORGE_BOARD_REPO) ne ""} {
    set board_repo [file normalize $::env(VISIONFORGE_BOARD_REPO)]
}
set_param board.repoPaths [linsert [get_param board.repoPaths] 0 $board_repo]
set board_part tul.com.tw:pynq-z2:part0:1.0
if {[llength [get_board_parts -quiet $board_part]] == 0} {
    error "Check third_party/board_files/pynq-z2, or point VISIONFORGE_BOARD_REPO at the board repository."
}
create_project -force visionforge [file join $build hw] -part xc7z020clg400-1
set_property board_part $board_part [current_project]
set_property ip_repo_paths [list [file join $iprepo if tmds_v1_0] [file join $iprepo ip dvi2rgb]] [current_project]
update_ip_catalog
add_files [glob [file join $root hardware rtl *.v]]
create_bd_design vf_system

proc ip {name vlnv {config {}}} {
    set cell [create_bd_cell -type ip -vlnv $vlnv $name]
    if {[llength $config]} {set_property -dict $config $cell}
    return $cell
}
proc pins {args} {
    connect_bd_net {*}[lmap pin $args {get_bd_pins $pin}]
}
proc bus {one two} {
    connect_bd_intf_net [get_bd_intf_pins $one] [get_bd_intf_pins $two]
}
proc video_stream {from to} {
    foreach signal {tdata tvalid tready tlast tuser} {
        pins ${from}_$signal ${to}_$signal
    }
}

ip ps7 xilinx.com:ip:processing_system7:5.5
apply_bd_automation -rule xilinx.com:bd_rule:processing_system7 \
    -config {make_external "FIXED_IO, DDR" apply_board_preset "1"} [get_bd_cells ps7]
set_property -dict {
    CONFIG.PCW_USE_M_AXI_GP0 1
    CONFIG.PCW_USE_S_AXI_HP0 1
    CONFIG.PCW_EN_CLK0_PORT 1
    CONFIG.PCW_EN_CLK2_PORT 1
    CONFIG.PCW_FPGA0_PERIPHERAL_FREQMHZ 100
    CONFIG.PCW_FPGA2_PERIPHERAL_FREQMHZ 200
} [get_bd_cells ps7]

ip one xilinx.com:ip:xlconstant:1.1 {CONFIG.CONST_VAL 1}
ip zero xilinx.com:ip:xlconstant:1.1 {CONFIG.CONST_VAL 0}
foreach domain {control reference} {
    ip rst_$domain xilinx.com:ip:proc_sys_reset:5.0 {
        CONFIG.C_AUX_RESET_HIGH 0
    }
    pins ps7/FCLK_RESET0_N rst_$domain/ext_reset_in rst_$domain/aux_reset_in
    pins one/dout rst_$domain/dcm_locked
    pins zero/dout rst_$domain/mb_debug_sys_rst
}
pins ps7/FCLK_CLK0 rst_control/slowest_sync_clk
pins ps7/FCLK_CLK2 rst_reference/slowest_sync_clk

ip config_axi xilinx.com:ip:smartconnect:1.0 {CONFIG.NUM_SI 1 CONFIG.NUM_MI 4}
ip memory_axi xilinx.com:ip:smartconnect:1.0 {CONFIG.NUM_SI 3 CONFIG.NUM_MI 1}
bus ps7/M_AXI_GP0 config_axi/S00_AXI
bus memory_axi/M00_AXI ps7/S_AXI_HP0
pins ps7/FCLK_CLK0 ps7/M_AXI_GP0_ACLK ps7/S_AXI_HP0_ACLK config_axi/aclk memory_axi/aclk
pins rst_control/interconnect_aresetn config_axi/aresetn memory_axi/aresetn

ip hdmi_rx digilentinc.com:ip:dvi2rgb:2.0 {
    CONFIG.kClkRange 2 CONFIG.kEdidFileName dgl_720p_cea.data
    CONFIG.kAddBUFG true CONFIG.kRstActiveHigh false CONFIG.kDebug false
}
make_bd_intf_pins_external [get_bd_intf_pins hdmi_rx/TMDS]
set_property name hdmi_tmds [get_bd_intf_ports TMDS_0]
make_bd_intf_pins_external [get_bd_intf_pins hdmi_rx/DDC]
set_property name hdmi_ddc [get_bd_intf_ports DDC_0]
pins ps7/FCLK_CLK2 hdmi_rx/RefClk
pins rst_reference/peripheral_aresetn hdmi_rx/aRst_n
pins one/dout hdmi_rx/pRst_n

ip detector xilinx.com:ip:v_tc:6.2 {
    CONFIG.HAS_AXI4_LITE false CONFIG.HAS_INTC_IF true CONFIG.enable_generation false
    CONFIG.horizontal_blank_detection false CONFIG.vertical_blank_detection false
}
ip vid_in xilinx.com:ip:v_vid_in_axi4s:5.0 {CONFIG.C_HAS_ASYNC_CLK 1 CONFIG.C_ADDR_WIDTH 12}
ip pixel_reset xilinx.com:ip:util_vector_logic:2.0 {CONFIG.C_OPERATION not CONFIG.C_SIZE 1}
ip timing_lock xilinx.com:ip:xlslice:1.0 {
    CONFIG.DIN_WIDTH 32 CONFIG.DIN_FROM 8 CONFIG.DIN_TO 8 CONFIG.DOUT_WIDTH 1
}
pins hdmi_rx/PixelClk detector/clk vid_in/vid_io_in_clk
pins hdmi_rx/pLocked detector/resetn pixel_reset/Op1
pins pixel_reset/Res vid_in/vid_io_in_reset
pins detector/intc_if timing_lock/Din
pins timing_lock/Dout vid_in/axis_enable
pins one/dout detector/clken detector/det_clken vid_in/vid_io_in_ce vid_in/aclken
pins hdmi_rx/vid_pData vid_in/vid_data
pins hdmi_rx/vid_pVDE detector/active_video_in vid_in/vid_active_video
pins hdmi_rx/vid_pHSync detector/hsync_in vid_in/vid_hsync
pins hdmi_rx/vid_pVSync detector/vsync_in vid_in/vid_vsync
pins zero/dout vid_in/vid_hblank vid_in/vid_vblank vid_in/vid_field_id
pins ps7/FCLK_CLK0 vid_in/aclk
pins rst_control/peripheral_aresetn vid_in/aresetn

create_bd_cell -type module -reference vf_capture capture
create_bd_cell -type module -reference vf_effects_graph effects
pins ps7/FCLK_CLK0 capture/aclk effects/aclk
pins rst_control/peripheral_aresetn capture/aresetn effects/aresetn
create_bd_port -dir O hdmi_hpd
connect_bd_net [get_bd_ports hdmi_hpd] [get_bd_pins capture/hpd]
pins timing_lock/Dout capture/locked
pins vid_in/overflow capture/overflow
video_stream vid_in/m_axis_video capture/s_axis

ip cap_gpio xilinx.com:ip:axi_gpio:2.0 {
    CONFIG.C_IS_DUAL 1 CONFIG.C_ALL_OUTPUTS 1 CONFIG.C_GPIO_WIDTH 32
    CONFIG.C_ALL_INPUTS_2 1 CONFIG.C_GPIO2_WIDTH 32
}
ip fx_gpio xilinx.com:ip:axi_gpio:2.0 {
    CONFIG.C_IS_DUAL 1 CONFIG.C_ALL_OUTPUTS 1 CONFIG.C_GPIO_WIDTH 32
    CONFIG.C_ALL_OUTPUTS_2 1 CONFIG.C_GPIO2_WIDTH 32
}
pins cap_gpio/gpio_io_o capture/control
pins capture/status cap_gpio/gpio2_io_i
pins fx_gpio/gpio_io_o effects/control
pins fx_gpio/gpio2_io_o effects/config_data

# The capture gate and the filter each supply exactly one frame. Count the
# programmed lines in free-run mode so completion does not depend on a new SOF.
ip cap_dma xilinx.com:ip:axi_vdma:6.3 {
    CONFIG.c_include_mm2s 0 CONFIG.c_num_fstores 1
    CONFIG.c_m_axi_s2mm_data_width 64
    CONFIG.c_s2mm_genlock_mode 0 CONFIG.c_use_s2mm_fsync 0 CONFIG.c_flush_on_fsync 0
}
ip fx_dma xilinx.com:ip:axi_vdma:6.3 {
    CONFIG.c_num_fstores 1
    CONFIG.c_m_axis_mm2s_tdata_width 32 CONFIG.c_m_axi_s2mm_data_width 64
    CONFIG.c_m_axi_mm2s_data_width 64
    CONFIG.c_s2mm_genlock_mode 0 CONFIG.c_mm2s_genlock_mode 0
    CONFIG.c_use_s2mm_fsync 0 CONFIG.c_use_mm2s_fsync 0 CONFIG.c_flush_on_fsync 0
}
foreach dma {cap_dma fx_dma} {
    pins ps7/FCLK_CLK0 $dma/s_axi_lite_aclk $dma/m_axi_s2mm_aclk $dma/s_axis_s2mm_aclk
    pins rst_control/peripheral_aresetn $dma/axi_resetn
}
pins ps7/FCLK_CLK0 fx_dma/m_axi_mm2s_aclk fx_dma/m_axis_mm2s_aclk
video_stream capture/m_axis cap_dma/s_axis_s2mm
video_stream fx_dma/m_axis_mm2s effects/s_axis
if {[get_property LEFT [get_bd_pins effects/m_axis_tdata]] != 31 ||
    [get_property LEFT [get_bd_pins fx_dma/s_axis_s2mm_tdata]] != 31} {
    error "Effects streams require 32-bit XRGB888 or packed RGB565 beats"
}
video_stream effects/m_axis fx_dma/s_axis_s2mm
bus cap_dma/M_AXI_S2MM memory_axi/S00_AXI
bus fx_dma/M_AXI_MM2S memory_axi/S01_AXI
bus fx_dma/M_AXI_S2MM memory_axi/S02_AXI

foreach {cell port address} {
    cap_gpio M00_AXI 0x41200000
    fx_gpio  M01_AXI 0x41210000
    cap_dma  M02_AXI 0x43000000
    fx_dma   M03_AXI 0x43010000
} {
    if {$cell in {cap_gpio fx_gpio}} {
        bus config_axi/$port $cell/S_AXI
        pins ps7/FCLK_CLK0 $cell/s_axi_aclk
        pins rst_control/peripheral_aresetn $cell/s_axi_aresetn
        set segment $cell/S_AXI/Reg
    } else {
        bus config_axi/$port $cell/S_AXI_LITE
        set segment $cell/S_AXI_LITE/Reg
    }
    assign_bd_address -offset $address -range 64K -target_address_space [get_bd_addr_spaces ps7/Data] \
        [get_bd_addr_segs $segment]
}
assign_bd_address
validate_bd_design
save_bd_design
set bd [get_files */vf_system.bd]
generate_target all $bd
add_files [make_wrapper -files $bd -top]
add_files -fileset constrs_1 [file join $root hardware constraints pynq_z2.xdc]
set_property top vf_system_wrapper [current_fileset]
update_compile_order -fileset sources_1
write_hw_platform -fixed -force -file [file join $build visionforge_hw.xsa]

launch_runs impl_1 -to_step write_bitstream -jobs 1
wait_on_run impl_1
if {[get_property PROGRESS [get_runs impl_1]] ne "100%" ||
    ![string match "write_bitstream Complete*" [get_property STATUS [get_runs impl_1]]]} {
    error "Vivado implementation failed; inspect build/hw/visionforge.runs"
}
open_run impl_1
report_timing_summary -file [file join $build timing.rpt]
report_utilization -file [file join $build utilization.rpt]
set worst [get_timing_paths -delay_type max -max_paths 1]
if {[get_property SLACK $worst] < 0} {error "Setup timing failed; see build/timing.rpt"}
set worst_hold [get_timing_paths -delay_type min -max_paths 1]
if {[get_property SLACK $worst_hold] < 0} {error "Hold timing failed; see build/timing.rpt"}
write_hw_platform -fixed -include_bit -force -file [file join $build visionforge.xsa]
file copy -force [file join $build hw visionforge.runs impl_1 vf_system_wrapper.bit] [file join $build visionforge.bit]
