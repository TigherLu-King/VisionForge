"""VisionForge direct-link client and local browser preview."""
import argparse
import asyncio
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
import socket
import struct
import threading
import time
from typing import Literal

from fastapi import Body, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
import uvicorn

from vf_graph import ALGORITHMS, PRESETS, PROJECT_VERSION, compile_graph
from vf_sources import convert_avi

BOARD = "169.254.74.128"
CONTROL_PORT = 5000
VIDEO_PORT = 5001
DEFAULT_FPS = 30
WIDTH = 1280
HEIGHT = 720
FRAME_BYTES = WIDTH * HEIGHT * 2
CHUNK_BYTES = 1368
CHUNKS = (FRAME_BYTES + CHUNK_BYTES - 1) // CHUNK_BYTES
TAIL_BYTES = FRAME_BYTES - (CHUNKS - 1) * CHUNK_BYTES
HEADER = struct.Struct("!4s4BII6HI")
WEB_HEADER = struct.Struct("!B3xIIHH")
RECEIVE_BUFFER = 8 * 1024 * 1024
WEB_ROOT = Path(__file__).with_name("web")


class Assembly:
    def __init__(self, number, config, tick, stream, now):
        self.number = number
        self.config = config
        self.tick = tick
        self.wire = bytearray(WEB_HEADER.size + FRAME_BYTES)
        WEB_HEADER.pack_into(self.wire, 0, stream, number, config, WIDTH, HEIGHT)
        self.pixels = memoryview(self.wire)[WEB_HEADER.size:]
        self.received = bytearray(CHUNKS)
        self.chunks = 0
        self.started = now


class Video:
    def __init__(self):
        self.partial = [None, None]
        self.frames = [None, None]
        self.pair = None
        self.clients = set()
        self.received = 0
        self.errors = 0
        self.incomplete = 0
        self.incomplete_frames = deque(maxlen=128)
        self.late_datagrams = 0
        self.missing = 0
        self.complete = 0
        self.receive_buffer = 0
        self.receive_times = deque(maxlen=18000)
        self.stop = threading.Event()

    def receive(self, sock, board, loop):
        # A blocking receiver drains bursts independently of HTTP and WebSocket writes.
        packet = memoryview(bytearray(65535))
        while not self.stop.is_set():
            try:
                length, peer = sock.recvfrom_into(packet)
            except ConnectionResetError:
                # Winsock reports an ICMP port-unreachable reply to a pending recv.
                continue
            except OSError:
                if not self.stop.is_set():
                    raise
                return
            if peer == board:
                self.datagram(packet, length, loop)

    def datagram(self, packet, length, loop):
        self.received += 1
        if length < HEADER.size:
            self.errors += 1
            return
        magic, version, flags, fmt, header_size, number, config, width, height, chunk, count, size, stream, tick = HEADER.unpack_from(packet)
        last = chunk == CHUNKS - 1
        if (
            magic != b"VFRG" or version != 1 or fmt != 1
            or header_size != HEADER.size or width != WIDTH or height != HEIGHT or count != CHUNKS
            or stream not in (0, 1)
            or chunk >= CHUNKS
            or size != (TAIL_BYTES if last else CHUNK_BYTES)
            or length != HEADER.size + size
            or flags != last
        ):
            self.errors += 1
            return

        current = self.partial[stream]
        if current is None or number != current.number or tick != current.tick:
            now = time.perf_counter_ns()
            if current:
                gap = (number - current.number) & 0xffffffff
                if gap > 0x80000000 and now - current.started < 1_000_000_000:
                    self.late_datagrams += 1
                    return
                if current.chunks != CHUNKS:
                    self.incomplete += 1
                    self.incomplete_frames.append({
                        "incomplete": self.incomplete, "stream": stream, "frame": current.number,
                        "received_chunks": current.chunks, "first_missing_chunk": current.received.index(0),
                    })
                if stream == 0 and 1 < gap < 0x80000000:
                    self.missing += gap - 1
            current = self.partial[stream] = Assembly(number, config, tick, stream, now)
        if current.config != config:
            self.errors += 1
            return
        if current.received[chunk]:
            return
        offset = chunk * CHUNK_BYTES
        current.pixels[offset:offset + size] = packet[HEADER.size:length]
        current.received[chunk] = 1
        current.chunks += 1
        if current.chunks == CHUNKS:
            loop.call_soon_threadsafe(self.publish, stream, current, time.perf_counter_ns())

    def publish(self, stream, frame, now):
        self.frames[stream] = frame
        if stream == 1:
            return
        original = self.frames[1]
        if original and (original.number, original.config, original.tick) == (frame.number, frame.config, frame.tick):
            self.pair = (original, frame)
        self.complete += 1
        self.receive_times.append((self.complete, now, (now - frame.started) / 1_000_000,
                                   frame.number, frame.tick))
        for event in self.clients:
            event.set()

    async def hello(self, sock, board):
        while True:
            try:
                sock.sendto(b"VF01", board)
            except OSError:
                # The direct link can disappear while the host application stays open.
                self.errors += 1
            await asyncio.sleep(1)

    def measurements(self):
        frame = self.frames[0]
        return {
            "host_width": WIDTH if frame else 0, "host_height": HEIGHT if frame else 0,
            "complete": self.complete, "incomplete": self.incomplete, "missing": self.missing,
            "packets": self.received, "udp_errors": self.errors,
            "late_datagrams": self.late_datagrams, "udp_rcvbuf": self.receive_buffer,
            "host_time": time.perf_counter(),
        }


class Control:
    def __init__(self, address, port):
        self.address = address
        self.port = port
        self.reader = self.writer = None
        self.lock = asyncio.Lock()

    async def command(self, command):
        data = command.encode("ascii") if isinstance(command, str) else command
        async with self.lock:
            try:
                async with asyncio.timeout(1.5):
                    if self.writer is None:
                        self.reader, self.writer = await asyncio.open_connection(self.address, self.port)
                    self.writer.write(struct.pack("!H", len(data)) + data)
                    await self.writer.drain()
                    size, = struct.unpack("!H", await self.reader.readexactly(2))
                    return (await self.reader.readexactly(size)).decode("ascii")
            except (OSError, TimeoutError, asyncio.IncompleteReadError):
                self.close()
                raise

    def close(self):
        if self.writer is not None:
            self.writer.close()
            self.reader = self.writer = None


class Configuration(BaseModel):
    mask: int = Field(ge=0, le=7)
    threshold: int = Field(ge=0, le=255)


class FrameRate(BaseModel):
    fps: Literal[30, 50]


def create_app(address, *, board_control_port=CONTROL_PORT, board_video_port=VIDEO_PORT, listen_video_port=VIDEO_PORT):
    control = Control(address, board_control_port)
    video = Video()
    plans = {}

    @asynccontextmanager
    async def lifespan(app):
        board = (socket.gethostbyname(address), board_video_port)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, RECEIVE_BUFFER)
            sock.bind(("", listen_video_port))
            video.receive_buffer = sock.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF)
            worker = threading.Thread(target=video.receive, daemon=True,
                                      args=(sock, board, asyncio.get_running_loop()))
            worker.start()
            hello = asyncio.create_task(video.hello(sock, board))
            try:
                yield
            finally:
                hello.cancel()
                video.stop.set()
                # Wake the blocked receiver before its socket is closed.
                sock.sendto(b"", ("127.0.0.1", sock.getsockname()[1]))
                worker.join()
                control.close()

    app = FastAPI(lifespan=lifespan)

    async def send_command(command):
        try:
            return await control.command(command)
        except (OSError, TimeoutError, asyncio.IncompleteReadError) as exc:
            raise HTTPException(503, f"PYNQ-Z2 {address}: TCP control unavailable ({type(exc).__name__})") from exc

    @app.get("/")
    async def index():
        return FileResponse(WEB_ROOT / "index.html")

    @app.get("/app.js")
    async def script():
        return FileResponse(WEB_ROOT / "app.js", media_type="text/javascript")

    @app.get("/graph.js")
    async def graph_script():
        return FileResponse(WEB_ROOT / "graph.js", media_type="text/javascript")

    @app.get("/sources.js")
    async def source_manager_script():
        return FileResponse(WEB_ROOT / "sources.js", media_type="text/javascript")

    @app.get("/projector")
    async def projector():
        return FileResponse(WEB_ROOT / "projector.html")

    @app.get("/projector.js")
    async def projector_script():
        return FileResponse(WEB_ROOT / "projector.js", media_type="text/javascript")

    @app.post("/sources/avi")
    async def import_avi(request: Request):
        return await convert_avi(request)

    @app.get("/render.js")
    async def renderer():
        return FileResponse(WEB_ROOT / "render.js", media_type="text/javascript")

    @app.get("/preview.js")
    async def playback():
        return FileResponse(WEB_ROOT / "preview.js", media_type="text/javascript")

    @app.get("/style.css")
    async def style():
        return FileResponse(WEB_ROOT / "style.css", media_type="text/css")

    @app.get("/status")
    async def status():
        return {"board": address, **await live_status()}

    async def board_status(command):
        reply = await send_command(command)
        fields = reply.split()
        if not fields or fields[0] != "OK":
            raise HTTPException(409, reply)
        return {key: int(value, 16 if value.startswith("0x") else 10)
                for key, value in (entry.split("=", 1) for entry in fields[1:])}

    async def live_status():
        return {"fps": DEFAULT_FPS, **await board_status("STATUS"), **video.measurements()}

    @app.get("/perf")
    async def perf():
        return await board_status("PERF")

    @app.get("/receive-timing")
    async def receive_timing(after: int):
        return [sample for sample in video.receive_times if sample[0] > after]

    @app.get("/incomplete-frames")
    async def incomplete_frames(after: int):
        return [frame for frame in tuple(video.incomplete_frames) if frame["incomplete"] > after]

    @app.post("/config")
    async def configure(config: Configuration):
        reply = await send_command(f"CONFIG {config.mask} {config.threshold}")
        if reply == "BUSY":
            raise HTTPException(409, reply)
        if not reply.startswith("ACCEPTED "):
            raise HTTPException(422, reply)
        return {"accepted": int(reply.split()[1])}

    @app.post("/rate")
    async def configure_rate(rate: FrameRate):
        reply = await send_command(f"RATE {rate.fps}")
        if reply != "OK":
            raise HTTPException(409, reply)
        return {"requested_fps": rate.fps}

    def graph_plan(graph):
        try:
            return compile_graph(graph)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc

    @app.get("/graph/catalog")
    async def graph_catalog():
        return {"version": PROJECT_VERSION, "algorithms": ALGORITHMS, "presets": PRESETS}

    @app.post("/graph/compile")
    async def graph_compile(graph: dict = Body()):
        plan, _ = graph_plan(graph)
        return {"plan": plan}

    @app.post("/graph/apply")
    async def graph_apply(graph: dict = Body()):
        plan, data = graph_plan(graph)
        reply = await send_command(data)
        if reply == "BUSY":
            raise HTTPException(409, reply)
        if not reply.startswith("ACCEPTED "):
            raise HTTPException(422, reply)
        accepted = int(reply.split()[1])
        plans[accepted] = plan
        if len(plans) > 32:
            del plans[next(iter(plans))]
        return {"accepted": accepted, "plan": plan}

    @app.get("/graph/status")
    async def graph_status():
        status = await live_status()
        return {**status, "plan": plans.get(status["cfg"]) if status.get("graph") else None}

    @app.get("/graph/trace")
    async def graph_trace(snapshot: bool = False):
        return await board_status("TRACE SNAPSHOT" if snapshot else "TRACE")

    @app.get("/graph/plan/{pass_number}")
    async def graph_readback(pass_number: int):
        if pass_number not in (1, 2):
            raise HTTPException(422, "遍次必须为 1 或 2")
        reply = await send_command(f"PLAN {pass_number}")
        if not reply.startswith("OK "):
            raise HTTPException(409, reply)
        fields = dict(field.split("=", 1) for field in reply.split()[1:])
        packed = fields["words"]
        return {"cfg": int(fields["cfg"]), "words": [int(packed[i:i + 8], 16) for i in range(0, len(packed), 8)]}

    @app.post("/snapshot")
    async def snapshot():
        reply = await send_command("SNAPSHOT")
        if reply != "OK":
            raise HTTPException(409, reply)
        return {"requested": True}

    @app.websocket("/video")
    async def preview(socket_: WebSocket):
        await socket_.accept()
        ready = asyncio.Event()
        video.clients.add(ready)
        ready.set()

        async def wait_disconnect():
            await socket_.receive()
            ready.set()

        disconnect = asyncio.create_task(wait_disconnect())
        shown = None
        shown_pair = None
        try:
            while not disconnect.done():
                await ready.wait()
                ready.clear()
                pair, frame = video.pair, video.frames[0]
                if pair is not None and pair is not shown_pair:
                    await socket_.send_bytes(pair[0].wire)
                    await socket_.send_bytes(pair[1].wire)
                    shown = pair[1]
                    shown_pair = pair
                if frame is not None and frame is not shown:
                    await socket_.send_bytes(frame.wire)
                    shown = frame
        except WebSocketDisconnect:
            return
        finally:
            video.clients.remove(ready)
            disconnect.cancel()

    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--board", default=BOARD)
    args = parser.parse_args()
    uvicorn.run(create_app(args.board), host="127.0.0.1", port=8080, log_level="warning",
                ws_per_message_deflate=False)
