# VisionForge
FPGA-based real-time video processing and visual programming platform on PYNQ-Z2.

VisionForge Studio 0.4.0 是一个基于 PYNQ-Z2 的实时视频处理工程。电脑通过 HDMI 发送 1280 × 720、60 Hz 的画面，FPGA 完成采集和图像处理，板卡通过以太网将视频传回浏览器工作台。你可以在工作台中连接滤波、边缘检测和伪彩色节点，并对照同一帧的原始画面和处理结果。

[查看完整使用说明](./使用说明.md) · [查看示例处理流程](./host/projects/)

## 先打开工作台

在 Windows x64 上安装 Python 3.11 x64 和 PowerShell 7。克隆仓库或解压下载的 ZIP，进入含有 `visionforge.xpr` 的目录，在 PowerShell 7 中运行以下命令。

```powershell
& .\scripts\launch_host.ps1
```

首次启动会使用 `host/wheels/` 中的离线依赖创建本机环境。保持终端开启，用 Chrome 或 Edge 访问 [本机工作台](http://127.0.0.1:8080/)。未连接板卡时也可以浏览界面。实时预览和同帧对照需要连接板卡。

## 在 PYNQ-Z2 上运行

1. 按[使用说明](./使用说明.md)第二节连接 USB/JTAG、HDMI 和以太网，配置直连网卡并确认已安装 AMD XSDB。
2. 在工程根目录执行 `& .\scripts\run_board.ps1`。脚本使用 `build/` 中配套的 BIT、ELF 和 XSA 文件。
3. 将板卡对应的扩展屏设置为 1280 × 720、60 Hz，启动工作台并投射测试图。
4. 导入 [高斯滤波、Sobel 与伪彩色示例](./host/projects/gaussian-sobel-palette.json)，编译计划并应用到板卡。

## 查看和重建工程

用 Vivado 2026.1.1 打开 [visionforge.xpr](./visionforge.xpr)，目标器件为 `xc7z020clg400-1`。在设计源中打开 `vf_system.bd` 可查看系统模块图。建议在较短、无空格的英文路径下综合。

硬件 RTL 和约束在 [hardware/](./hardware/)，Cortex-A9 裸机程序在 [firmware/](./firmware/)，主机和网页在 [host/](./host/)。从源码构建需要 Vivado 和 Vitis，具体步骤见使用说明第六节。批处理构建使用 [build_hw.tcl](./scripts/build_hw.tcl) 重建设计，修改图形工程中的模块图后需同步更新脚本。

[third_party/](./third_party/) 包含 PYNQ-Z2 板卡定义和 Digilent HDMI 接收 IP。Digilent 组件的许可条款见[随附的许可证](./third_party/digilent/LICENSE)。
