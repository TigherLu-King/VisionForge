# XSDB: program.tcl BIT ELF PS7_INIT
if {[llength $argv] != 3} {
    error "Usage: xsdb program.tcl BIT ELF PS7_INIT"
}
lassign $argv bit elf ps_init
source $ps_init
connect
targets -set -filter {name =~ "ARM Cortex-A9 MPCore #0"}
rst -system -stop
after 1500
targets -set -filter {name =~ "xc7z020*"}
fpga -file $bit
targets -set -filter {name =~ "ARM Cortex-A9 MPCore #0"}
ps7_init
ps7_post_config
rst -processor -stop

set scratch 0x1ff0fff0
mwr $scratch 0x56465247
if {[mrd -value $scratch] != 0x56465247} {
    error "Zynq DDR readback failed at $scratch"
}
puts "DDR readback passed"
dow $elf
con
disconnect
puts "VISIONFORGE JTAG STARTED"
