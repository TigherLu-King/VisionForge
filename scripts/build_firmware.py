"""Run with Vitis 2026.1.1: vitis.bat -s scripts/build_firmware.py."""
from pathlib import Path
from shutil import copyfile, copytree
from subprocess import run

import vitis

root = Path(__file__).resolve().parents[1]
build = root / "build"
workspace = build / "sw"
workspace.mkdir(exist_ok=True)
sdk = Path(vitis.__file__).resolve().parents[2]
client = vitis.create_client()
try:
    client.set_workspace(path=str(workspace))
    xsa = str(build / "visionforge_hw.xsa")
    if (workspace / "vf_platform" / "vitis-comp.json").is_file():
        platform = client.get_component("vf_platform")
        platform_xsa = next((workspace / "vf_platform/hw").glob("*.xsa"))
        if platform_xsa.read_bytes() != Path(xsa).read_bytes():
            platform.update_hw(hw_design=xsa)
    else:
        platform = client.create_platform_component(
            name="vf_platform", hw_design=xsa, cpu="ps7_cortexa9_0",
            os="standalone", domain_name="a9", no_boot_bsp=True, generate_dtb=False
        )
    domain = platform.get_domain("a9")
    domain.set_config(option="os", param="standalone_stdin", value="ps7_uart_0")
    domain.set_config(option="os", param="standalone_stdout", value="ps7_uart_0")
    if platform.build() != 0:
        raise RuntimeError("Vitis platform/BSP build failed")

    xpfm = workspace / "vf_platform/export/vf_platform/vf_platform.xpfm"
    if not (workspace / "vf_firmware" / "vitis-comp.json").is_file():
        client.create_app_component(
            name="vf_firmware", platform=str(xpfm), domain="a9", template="empty_application"
        )
finally:
    vitis.dispose()

# This SDT BSP contains GEM0, but Vitis 2026.1.1 omits lwip220 from its
# applicable-library list. Build the installed AMD library's CMake target.
bsp = workspace / "vf_platform/ps7_cortexa9_0/a9/bsp"
vendor = sdk / "data/embeddedsw/ThirdParty/sw_services/lwip220_v1_4/src"
local = build / "lwip220"
if not local.exists():
    copytree(vendor, local, copy_function=copyfile)
copyfile(root / "firmware/xtopology_g.c", local / "xtopology_g.c")
vendor_project = local / "CMakeLists.txt"
vendor_project.chmod(0o666)
cmake_source = (vendor / "CMakeLists.txt").read_text(encoding="utf-8")
cmake_source = cmake_source.replace("project(lwip220)", "project(lwip220 C)")
cmake_source = cmake_source.replace(
    "include(${CMAKE_CURRENT_SOURCE_DIR}/Lwip220Example.cmake NO_POLICY_SCOPE)\n", ""
)
vendor_project.write_text(
    cmake_source,
    encoding="utf-8",
)
linker = next((workspace / "vf_firmware").rglob("lscript.ld"))
cmake = sdk / "tps/win64/cmake-4.0.1/bin/cmake.exe"
compiler = sdk / "gnu/aarch32/nt/gcc-arm-none-eabi/bin/arm-none-eabi-gcc.exe"
target = build / "fw"

run([
    str(cmake), "-S", str(root / "firmware"), "-B", str(target), "-G", "Ninja",
    f"-DCMAKE_MAKE_PROGRAM={sdk / 'bin/ninja.exe'}",
    f"-DCMAKE_C_COMPILER={compiler}", f"-DCMAKE_ASM_COMPILER={compiler}",
    "-DCMAKE_SYSTEM_NAME=Generic",
    "-DCMAKE_SYSTEM_PROCESSOR=cortexa9", "-DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY",
    f"-DBSP={bsp.as_posix()}", f"-DLWIP_SOURCE={local.as_posix()}",
    f"-DLINKER_SCRIPT={linker.as_posix()}", "-Dlwip220_no_sys_no_timers=OFF"
], check=True)
run([str(cmake), "--build", str(target), "--parallel", "4"], check=True)
copyfile(target / "visionforge.elf", build / "visionforge.elf")
print("FIRMWARE BUILD PASS: build/visionforge.elf")
