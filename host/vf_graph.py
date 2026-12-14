"""Compile a linear editor graph into the bounded VisionForge graph protocol."""
from dataclasses import dataclass, field
import struct


PROJECT_VERSION = 1
PROTOCOL_VERSION = 2
INPUT = "input"
OUTPUT = "output"
REALTIME_BUDGET_US = 26_667
PALETTES = (
    ("neon", "Neon"), ("blueprint", "工程蓝图"), ("ink", "白底墨线"),
    ("heat", "热图"), ("night", "夜视绿"), ("bands", "等高色带"),
    ("purple-gold", "紫金双色"), ("print", "双色版画"),
)
SWAPS = (("bgr", "红蓝互换"), ("gbr", "RGB 左循环"), ("brg", "RGB 右循环"))
TILE_SIZES = tuple((str(size), str(size)) for size in (2, 4, 8, 16, 32))
PASS_REGISTERS = struct.Struct("<27I")


def integer(label, default, low, high):
    return {"label": label, "default": default, "min": low, "max": high}


def choice(label, default, options):
    return {"label": label, "default": default, "options": dict(options)}


AMOUNT = integer("强度（Q8）", 256, 0, 256)
GAIN = integer("增益（%）", 100, 0, 199)
COEFFICIENT = integer("系数（Q8）", 0, -512, 511)
BIAS = integer("偏移", 0, -256, 255)
MATRIX_PARAMS = {
    **{out + src: dict(COEFFICIENT, label=f"{out.upper()} ← {src.upper()}（Q8）",
                     default=256 if out == src else 0) for out in "rgb" for src in "rgb"},
    **{out + "_bias": dict(BIAS, label=f"{out.upper()} 偏移") for out in "rgb"},
}

ALGORITHMS = {
    "grayscale": {"label": "灰度", "kind": "pixel", "mode": 2,
                  "params": {"amount": AMOUNT}},
    "invert": {"label": "反色", "kind": "curve", "params": {"amount": AMOUNT}},
    "brightness": {"label": "亮度", "kind": "curve",
                   "params": {"offset": integer("偏移", 0, -255, 255)}},
    "contrast": {"label": "对比度", "kind": "curve",
                 "params": {"gain": integer("对比度（%）", 125, 0, 300)}},
    "gamma": {"label": "Gamma", "kind": "curve",
              "params": {"gamma": integer("指数（%）", 80, 10, 300)}},
    "rgb-gain": {"label": "RGB 增益", "kind": "curve",
                 "params": {c: dict(GAIN, label=f"{c.upper()} 增益（%）") for c in "rgb"}},
    "desaturate": {"label": "去饱和", "kind": "pixel", "mode": 5,
                    "params": {"amount": dict(AMOUNT, default=128)}},
    "quantize": {"label": "色阶量化", "kind": "curve",
                 "params": {"levels": integer("每通道色阶", 5, 2, 32)}},
    "channel-swap": {"label": "通道交换", "kind": "pixel", "mode": 5,
                      "params": {"order": choice("通道顺序", "bgr", SWAPS)}},
    "threshold": {"label": "二值化", "kind": "pixel", "mode": 3,
                   "params": {"level": integer("亮度阈值", 128, 0, 255)}},
    "pseudocolor": {"label": "伪彩", "kind": "pixel", "mode": 7,
                    "params": {"palette": choice("调色板", "neon", PALETTES)}},
    "color-matrix": {"label": "色彩矩阵", "kind": "pixel", "mode": 5,
                     "params": MATRIX_PARAMS},
    "gaussian": {"label": "高斯模糊", "kind": "window", "mode": 1, "params": {"amount": AMOUNT}},
    "mean": {"label": "均值滤波", "kind": "window", "mode": 2, "params": {"amount": AMOUNT}},
    "sobel": {"label": "Sobel", "kind": "window", "mode": 3,
              "params": {"threshold": integer("梯度阈值", 72, 0, 255),
                         "compose": choice("输出", "edge", (("edge", "灰度边缘"), ("comic", "叠加漫画轮廓"))),
                         "outline_threshold": integer("漫画轮廓阈值", 100, 1, 255)}},
    "prewitt": {"label": "Prewitt", "kind": "window", "mode": 4,
                "params": {"threshold": integer("梯度阈值", 48, 0, 255)}},
    "laplacian": {"label": "拉普拉斯", "kind": "window", "mode": 5,
                  "params": {"threshold": integer("梯度阈值", 40, 0, 255)}},
    "sharpen": {"label": "锐化", "kind": "window", "mode": 6,
                "params": {"amount": dict(AMOUNT, default=96)}},
    "emboss": {"label": "浮雕", "kind": "window", "mode": 7, "params": {"amount": AMOUNT}},
    "median": {"label": "中值滤波", "kind": "window", "mode": 8, "params": {"amount": AMOUNT}},
    "mosaic": {"label": "马赛克", "kind": "spatial", "mode": 1,
               "params": {"width": choice("块宽（像素）", "8", TILE_SIZES),
                          "height": choice("块高（像素）", "8", TILE_SIZES)}},
    "horizontal-mirror": {"label": "水平镜像", "kind": "spatial", "mode": 2, "params": {}},
    "scanlines": {"label": "扫描线", "kind": "spatial", "mode": 3,
                  "params": {"amount": integer("暗行亮度（Q8）", 160, 0, 256)}},
}


def node(algorithm, id_, **params):
    schema = ALGORITHMS[algorithm]["params"]
    return {"id": id_, "algorithm": algorithm,
            "params": {**{key: field["default"] for key, field in schema.items()}, **params}}


def chain(nodes):
    ids = [INPUT, *(node["id"] for node in nodes), OUTPUT]
    return [{"source": a, "target": b} for a, b in zip(ids, ids[1:])]


def project(*nodes):
    instances = []
    for index, item in enumerate(nodes, 1):
        algorithm, params = item if isinstance(item, tuple) else (item, {})
        instances.append(node(algorithm, f"n{index}", **params))
    return {"version": PROJECT_VERSION, "nodes": instances}


def preset(id_, label, scene, *nodes):
    return {"id": id_, "label": label, "scene": scene, "project": project(*nodes)}


PRESETS = [
    preset("neon-edge", "Neon Edge", "高对比物体与移动边缘", "grayscale", "sobel", "pseudocolor"),
    preset("blueprint", "工程蓝图", "工件、建筑和轮廓线", "gaussian", "sobel", ("pseudocolor", {"palette": "blueprint"})),
    preset("blueprint-two-pass", "工程蓝图 · 两遍", "纹理与噪点混合的轮廓", "median", "gaussian", "sobel", ("pseudocolor", {"palette": "blueprint"})),
    preset("color-comic", "彩色漫画", "彩色人物与道具", ("gaussian", {"amount": 160}), ("quantize", {"levels": 7}), ("sobel", {"compose": "comic"})),
    preset("teal-orange", "青橙电影", "肤色、阴影与亮背景",
           ("color-matrix", {"rr": 284, "rg": -11, "rb": -16, "r_bias": 3,
                              "gg": 242, "gb": 24, "g_bias": -5, "br": -32, "bg": 19, "bb": 263, "b_bias": 8}),
           ("contrast", {"gain": 112}), ("gamma", {"gamma": 110})),
    preset("white-ink", "白底线稿", "平面图与文字边缘", "prewitt", ("pseudocolor", {"palette": "ink"})),
    preset("black-ink", "黑底线稿", "亮色轮廓", ("sobel", {"threshold": 100})),
    preset("threshold-outline", "双阈值轮廓", "清晰、粗壮的边缘", ("sobel", {"threshold": 28}), ("threshold", {"level": 118})),
    preset("three-tone", "三色海报", "突出大块明暗", "grayscale", ("quantize", {"levels": 3})),
    preset("silhouette", "高反差剪影", "逆光物体", ("contrast", {"gain": 170}), ("threshold", {"level": 124})),
    preset("woodcut", "双色版画", "高对比静物", ("threshold", {"level": 120}), ("pseudocolor", {"palette": "print"})),
    preset("block-print", "粗色块插画", "纯色背景和色块", ("mean", {"amount": 208}), ("quantize", {"levels": 4})),
    preset("warm-film", "暖色胶片", "日照与暖调室内", ("rgb-gain", {"r": 113, "g": 103, "b": 83}), ("gamma", {"gamma": 110})),
    preset("cold-night", "冷青夜景", "冷色光源", ("rgb-gain", {"r": 77, "g": 107, "b": 125}), ("brightness", {"offset": -15})),
    preset("soft-highlights", "柔和高光", "亮背景与反光", ("contrast", {"gain": 78}), ("gamma", {"gamma": 90})),
    preset("documentary", "低饱和纪实", "室内与肤色", ("desaturate", {"amount": 146}), ("contrast", {"gain": 106})),
    preset("heatmap", "热图色", "亮度分布", ("pseudocolor", {"palette": "heat"})),
    preset("night-vision", "夜视绿", "偏暗画面", ("gamma", {"gamma": 70}), ("pseudocolor", {"palette": "night"})),
    preset("contour-bands", "等高色带", "缓慢变化的明暗", ("pseudocolor", {"palette": "bands"})),
    preset("purple-gold", "紫金双色", "渐变和剪影", ("pseudocolor", {"palette": "purple-gold"})),
    preset("negative", "负片", "自然色场景", "invert"),
    preset("detail", "细节锐化", "细线与纹理", ("sharpen", {"amount": 96})),
    preset("soft-cleanup", "轻度降噪", "轻微噪点", ("gaussian", {"amount": 144})),
    preset("salt-pepper", "椒盐清理", "孤立亮点和暗点", "median"),
    preset("shadow-lift", "暗部提升", "较暗细节", ("gamma", {"gamma": 67})),
    preset("text", "文字增强", "高对比小字", ("sharpen", {"amount": 192}), ("threshold", {"level": 147})),
    preset("metal", "金属浮雕", "方向性纹理", "grayscale", "emboss", ("contrast", {"gain": 156})),
    preset("stone", "石刻浮雕", "边缘与表面纹理", "mean", ("emboss", {"amount": 184}), ("desaturate", {"amount": 180})),
    preset("sketch", "素描纹理", "细小轮廓", ("laplacian", {"threshold": 20}), ("pseudocolor", {"palette": "ink"})),
    preset("retro-terminal", "复古终端", "字形与高对比线条", "prewitt", ("pseudocolor", {"palette": "night"})),
    preset("mosaic-poster", "马赛克海报", "高饱和色块与大轮廓",
           ("mosaic", {"width": "16", "height": "16"}), ("quantize", {"levels": 6})),
    preset("mirror-crt", "镜像显像管", "带方向标记和运动的画面",
           "horizontal-mirror", ("scanlines", {"amount": 148}), ("gamma", {"gamma": 87})),
]


def limit_byte(value):
    return min(255, max(0, value))


def palette(palette_id, value):
    if palette_id == "neon":
        ramp = (value % 64) * 4 + (value % 64) // 16
        return ((0, 0, ramp), (ramp, 0, 255), (255, ramp, 255 - ramp), (255, 255, 0))[value // 64]
    if palette_id == "blueprint":
        return 8 + (210 * value + 127) // 255, 26 + (213 * value + 127) // 255, 67 + (188 * value + 127) // 255
    if palette_id == "ink":
        return 255 - value, 252 - (250 * value + 127) // 255, 244 - (243 * value + 127) // 255
    if palette_id == "heat":
        return limit_byte(3 * value), limit_byte(3 * value - 255), limit_byte(3 * value - 510)
    if palette_id == "night":
        return (value + 3) // 6, value, (value + 1) // 3
    if palette_id == "bands":
        stops = ((10, 16, 49), (31, 67, 114), (27, 122, 120), (57, 165, 121),
                 (177, 187, 74), (238, 160, 82), (244, 217, 159), (255, 248, 227))
        return stops[value // 32]
    if palette_id == "purple-gold":
        return 29 + (226 * value + 127) // 255, 9 + (195 * value + 127) // 255, 64 + (23 * value + 127) // 255
    if palette_id == "print":
        return 26 + (224 * value + 127) // 255, 45 + (185 * value + 127) // 255, 61 + (111 * value + 127) // 255
    raise ValueError(f"未知调色板 {palette_id}")


def curve(id_, params, channel, value):
    if id_ == "invert":
        return (value * (256 - params["amount"]) + (255 - value) * params["amount"] + 128) >> 8
    if id_ == "brightness":
        return limit_byte(value + params["offset"])
    if id_ == "contrast":
        return limit_byte(128 + ((value - 128) * params["gain"] + 50) // 100)
    if id_ == "gamma":
        return int(255 * (value / 255) ** (params["gamma"] / 100) + 0.5)
    if id_ == "rgb-gain":
        return limit_byte((value * params[channel] + 50) // 100)
    if id_ == "quantize":
        last = params["levels"] - 1
        return (((value * last + 127) // 255) * 255 + last // 2) // last
    raise ValueError(f"未知曲线 {id_}")


def coefficients(id_, params):
    if id_ == "color-matrix":
        return ([tuple(params[out + src] for src in "rgb") for out in "rgb"],
                tuple(params[out + "_bias"] for out in "rgb"))
    if id_ == "channel-swap":
        return [tuple(256 if src == mapped else 0 for src in "rgb") for mapped in params["order"]], (0, 0, 0)
    amount = params["amount"]
    luma_weights = (77, 150, 29)
    gray_weights = [(value * amount + 128) >> 8 for value in luma_weights]
    gray_weights[1] += amount - sum(gray_weights)
    return [tuple(g + (256 - amount if channel == row else 0)
                 for channel, g in enumerate(gray_weights)) for row in range(3)], (0, 0, 0)


def ordered_nodes(graph):
    """Validate the whole project and return only the connected HDMI-to-preview path."""
    if not isinstance(graph, dict) or type(graph.get("version")) is not int or graph["version"] != PROJECT_VERSION:
        raise ValueError("工程格式版本必须为 1")
    nodes = graph.get("nodes")
    if not isinstance(nodes, list):
        raise ValueError("请提供节点列表")
    indexed = {}
    for entry in nodes:
        if not isinstance(entry, dict):
            raise ValueError("节点必须包含实例 ID、算法和参数")
        id_, algorithm, params = (entry.get(key) for key in ("id", "algorithm", "params"))
        if not isinstance(id_, str) or not id_ or id_ in indexed or id_ in (INPUT, OUTPUT):
            raise ValueError(f"重复或无效的节点 ID {id_}")
        if not isinstance(algorithm, str) or algorithm not in ALGORITHMS:
            raise ValueError(f"{id_} 的算法 {algorithm} 不在能力表")
        if type(entry.get("bypass", False)) is not bool:
            raise ValueError(f"{id_} 的 bypass 必须是布尔值")
        fields = ALGORITHMS[algorithm]["params"]
        if not isinstance(params, dict) or params.keys() != fields.keys():
            raise ValueError(f"{id_} 参数集合应为 {', '.join(fields)}")
        for name, value in params.items():
            spec = fields[name]
            if "options" in spec:
                valid = isinstance(value, str) and value in spec["options"]
            else:
                valid = type(value) is int and spec["min"] <= value <= spec["max"]
            if not valid:
                raise ValueError(f"{id_} 的参数 {name} 超出允许值，收到 {value}")
        indexed[id_] = entry

    edges = graph["edges"] if "edges" in graph else chain(nodes)
    if not isinstance(edges, list):
        raise ValueError("请提供连线列表")
    successors, predecessors = {}, set()
    for edge in edges:
        if not isinstance(edge, dict):
            raise ValueError("连线必须指定输入端和输出端")
        src, dst = edge.get("source"), edge.get("target")
        if not isinstance(src, str) or (src != INPUT and src not in indexed):
            raise ValueError(f"未知或无输出端口的节点 {src}")
        if not isinstance(dst, str) or (dst != OUTPUT and dst not in indexed):
            raise ValueError(f"未知或无输入端口的节点 {dst}")
        if src in successors or dst in predecessors:
            raise ValueError(f"连线 {src} → {dst} 形成分支或重复输入")
        successors[src] = dst
        predecessors.add(dst)

    ordered, visited = [], {INPUT}
    current = INPUT
    while current != OUTPUT:
        if current not in successors:
            raise ValueError(f"{current} 未连到下游节点")
        current = successors[current]
        if current in visited:
            raise ValueError(f"节点 {current} 形成环路")
        visited.add(current)
        if current != OUTPUT:
            ordered.append(indexed[current])
    return ordered


SPATIAL_SLOT = -1
SPATIAL_WORD = 26
SLOTS = {SPATIAL_SLOT: "空间", 0: "P0", 1: "窗口 A", 2: "P1", 3: "窗口 B", 4: "P2"}
PIXEL_SLOTS = (0, 2, 4)
WINDOW_SLOTS = (1, 3)
KIND_SLOTS = {"spatial": (SPATIAL_SLOT,), "window": WINDOW_SLOTS, "pixel": PIXEL_SLOTS, "curve": PIXEL_SLOTS}


@dataclass
class Pass:
    slots: dict = field(default_factory=dict)
    # Word 26 on the wire programs hardware word 27. Firmware sets the output format.
    words: list = field(default_factory=lambda: [0] * (PASS_REGISTERS.size // 4))
    luts: dict = field(default_factory=dict)
    cursor: int = SPATIAL_SLOT - 1

    def add(self, entries):
        first = entries[0]
        algorithm, params = first["algorithm"], first["params"]
        capability = ALGORITHMS[algorithm]
        kind = capability["kind"]
        comic = algorithm == "sobel" and params["compose"] == "comic"
        compatible = (3,) if comic else KIND_SLOTS[kind]
        available = next((slot for slot in compatible if slot > self.cursor), None)
        if available is None:
            return False
        self.cursor = available
        self.slots[available] = entries
        mode = capability.get("mode", 1)
        if kind == "spatial":
            if algorithm == "mosaic":
                width_log2 = int(params["width"]).bit_length() - 1
                height_log2 = int(params["height"]).bit_length() - 1
                mode |= width_log2 << 8 | height_log2 << 12
            elif algorithm == "scanlines":
                mode |= params["amount"] << 8
            self.words[SPATIAL_WORD] = mode
            return True
        if kind == "window":
            self.words[24 + available // 2] = mode | (params.get("threshold", params.get("amount")) << 8)
            if comic:
                self.words[16:18] = [6, params["outline_threshold"]]
                self.slots[4] = []
                self.cursor = 4
            return True

        base = 8 * (available // 2)
        if mode == 2 and params["amount"] != 256:
            mode = 5
        self.words[base] = mode
        if mode == 1:
            maps = []
            for channel in "rgb":
                lut = bytes(range(256))
                for entry in entries:
                    lut = bytes(curve(entry["algorithm"], entry["params"], channel, value) for value in lut)
                maps.append(lut)
            self.luts[base] = b"".join(maps)
        elif mode == 3:
            self.words[base + 1] = params["level"]
        elif mode == 5:
            rows, bias = coefficients(algorithm, params)
            self.words[base + 1:base + 4] = [sum((value & 1023) << (10 * k) for k, value in enumerate(row))
                                             for row in rows]
            self.words[base + 4] = sum((value & 511) << (9 * k) for k, value in enumerate(bias))
        elif mode == 7:
            colors = [palette(params["palette"], value) for value in range(256)]
            self.luts[base] = b"".join(bytes(color) for color in zip(*colors))
        return True

    def wire(self):
        return PASS_REGISTERS.pack(*self.words) + b"".join(self.luts[base] for base in sorted(self.luts))


def compile_graph(graph):
    ordered = ordered_nodes(graph)
    groups = []
    bypassed = []
    for entry in ordered:
        if entry.get("bypass", False):
            bypassed.append(entry["id"])
            continue
        if (groups and ALGORITHMS[entry["algorithm"]]["kind"] == "curve"
                and ALGORITHMS[groups[-1][0]["algorithm"]]["kind"] == "curve"):
            groups[-1].append(entry)
        else:
            groups.append([entry])

    passes = [Pass()]
    for group in groups:
        if passes[-1].add(group):
            continue
        if len(passes) == 2:
            first = group[0]
            raise ValueError(f"{first['id']}（{ALGORITHMS[first['algorithm']]['label']}）需要第三遍，超出槽位预算")
        passes.append(Pass())
        passes[-1].add(group)

    descriptions = []
    for index, pass_ in enumerate(passes, 1):
        # Nominal 100 MHz at one pixel/clock, plus a flush row for each window stage.
        mirror_cycle_cost = 1282 if pass_.words[SPATIAL_WORD] == 2 else 0
        model_us = (1280 * 720 + len(WINDOW_SLOTS) * 1281 + mirror_cycle_cost + 64 + 99) // 100
        descriptions.append({
            "pass": index, "width": 1280, "height": 720,
            "output_format": "XRGB888" if index < len(passes) else "RGB565",
            "model_us": model_us,
            "slots": [{"slot": SLOTS[slot], "nodes": [node["id"] for node in entries],
                       "operations": [ALGORITHMS[node["algorithm"]]["label"] for node in entries] or ["漫画轮廓合成"]}
                      for slot, entries in pass_.slots.items()],
        })
    model_us = sum(item["model_us"] for item in descriptions)
    if model_us > REALTIME_BUDGET_US:
        raise ValueError(f"估算处理时间 {model_us} µs 超出每帧 {REALTIME_BUDGET_US} µs 的目标")
    plan = {"passes": descriptions, "model_us": model_us, "budget_us": REALTIME_BUDGET_US,
            "order": [entry["id"] for entry in ordered]}
    if bypassed:
        plan["bypassed"] = bypassed
    return plan, b"VFG" + bytes((PROTOCOL_VERSION, len(passes))) + b"".join(pass_.wire() for pass_ in passes)
