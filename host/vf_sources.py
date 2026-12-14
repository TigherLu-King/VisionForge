"""Convert locally selected AVI material to a seekable browser video."""
import asyncio
import os
from pathlib import Path
from shutil import which
import subprocess
from tempfile import TemporaryDirectory

from fastapi import HTTPException, Request
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask


AVI_UPLOAD_TYPE = "application/x-visionforge-avi"


async def convert_avi(request: Request):
    origin = f"{request.url.scheme}://{request.url.netloc}"
    if request.headers.get("origin") != origin:
        raise HTTPException(403, "AVI 转码仅接受本地工作台提交的文件。")
    if request.headers.get("content-type") != AVI_UPLOAD_TYPE:
        raise HTTPException(415, "请选择要导入的 AVI 文件。")

    ffmpeg = os.environ.get("VF_FFMPEG") or which("ffmpeg")
    if not ffmpeg or not Path(ffmpeg).is_file():
        raise HTTPException(503, "找不到 FFmpeg。请将 FFmpeg 加入 PATH，或通过 VF_FFMPEG 指定支持 libopenh264 的 ffmpeg.exe。")

    temporary = TemporaryDirectory(prefix="visionforge-avi-")
    source = Path(temporary.name, "source.avi")
    target = Path(temporary.name, "playback.mp4")
    try:
        with source.open("wb") as file:
            async for chunk in request.stream():
                if chunk:
                    await asyncio.to_thread(file.write, chunk)
        result = await asyncio.to_thread(
            subprocess.run,
            [str(ffmpeg), "-nostdin", "-hide_banner", "-loglevel", "error",
             "-protocol_whitelist", "file,pipe", "-f", "avi", "-i", str(source),
             "-map", "0:v:0", "-an", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
             "-c:v", "libopenh264", "-b:v", "12M", "-pix_fmt", "yuv420p",
             "-movflags", "+faststart", str(target)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            creationflags=subprocess.CREATE_NO_WINDOW,
            check=False,
        )
        if result.returncode:
            details = result.stderr.decode("utf-8", errors="replace").strip().splitlines()
            raise HTTPException(422, "AVI 转码失败：" + "\n".join(details[-3:]))
        return FileResponse(target, media_type="video/mp4", background=BackgroundTask(temporary.cleanup))
    except BaseException:
        temporary.cleanup()
        raise
