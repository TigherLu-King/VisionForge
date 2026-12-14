"""Independent integer pixel reference. The graph is evaluated one node at a time."""
from array import array

from vf_graph import ordered_nodes


def saturate(value):
    return 0 if value < 0 else 255 if value > 255 else value


def luminance(rgb):
    return bytes((r * 77 + g * 150 + b * 29 + 128) // 256 for r, g, b in zip(*rgb))


def interleave(rgb):
    frame = bytearray(len(rgb[0]) * 4)
    frame[2::4], frame[1::4], frame[0::4] = rgb
    return bytes(frame)


def palette_pixel(name, shade):
    if name == "neon":
        fraction = shade & 63
        ramp = (fraction << 2) | (fraction >> 4)
        if shade < 64:
            return 0, 0, ramp
        if shade < 128:
            return ramp, 0, 255
        if shade < 192:
            return 255, ramp, 255 ^ ramp
        return 255, 255, 0
    if name == "blueprint":
        endpoints = ((8, 218), (26, 239), (67, 255))
    elif name == "ink":
        endpoints = ((255, 0), (252, 2), (244, 1))
    elif name == "purple-gold":
        endpoints = ((29, 255), (9, 204), (64, 87))
    elif name == "print":
        endpoints = ((26, 250), (45, 230), (61, 172))
    elif name == "heat":
        return tuple(saturate(3 * shade - 255 * step) for step in range(3))
    elif name == "night":
        return round(shade / 6 + 1e-8), shade, round(shade / 3)
    elif name == "bands":
        band_colors = (0x0A1031, 0x1F4372, 0x1B7A78, 0x39A579, 0xB1BB4A, 0xEEA052, 0xF4D99F, 0xFFF8E3)
        band = band_colors[shade >> 5]
        return band >> 16, band >> 8 & 255, band & 255
    else:
        raise ValueError(f"Unknown reference palette {name}")
    return tuple((a * (255 - shade) + b * shade + 127) // 255 for a, b in endpoints)


def point_node(id_, params, rgb):
    if id_ == "grayscale" and params["amount"] == 256:
        channel = luminance(rgb)
        return channel, channel, channel
    if id_ == "channel-swap":
        return tuple(rgb["rgb".index(channel)] for channel in params["order"])
    if id_ == "threshold":
        channel = bytes(255 * (shade >= params["level"]) for shade in luminance(rgb))
        return channel, channel, channel
    if id_ == "pseudocolor":
        table = tuple(bytes(values) for values in zip(*(palette_pixel(params["palette"], i) for i in range(256))))
        gray = luminance(rgb)
        return tuple(gray.translate(channel) for channel in table)
    if id_ == "color-matrix":
        result = []
        for channel in "rgb":
            r, g, b = [params[channel + source] for source in "rgb"]
            bias = params[channel + "_bias"]
            result.append(bytes(saturate((r * x + g * y + b * z + 128) // 256 + bias)
                                for x, y, z in zip(*rgb)))
        return tuple(result)
    if id_ in ("grayscale", "desaturate"):
        weight = params["amount"]
        r, b = (77 * weight + 128) // 256, (29 * weight + 128) // 256
        base = [r * x + (weight - r - b) * y + b * z + 128 for x, y, z in zip(*rgb)]
        return tuple(bytes((shade + (256 - weight) * i) // 256 for shade, i in zip(base, channel))
                     for channel in rgb)

    def mapping(i, channel):
        if id_ == "invert":
            return (i * 256 + params["amount"] * (255 - 2 * i) + 128) // 256
        if id_ == "brightness":
            return saturate(i + params["offset"])
        if id_ == "contrast":
            return saturate(int(((i - 128) * params["gain"] + 12850) // 100))
        if id_ == "gamma":
            return min(255, int((i / 255) ** (params["gamma"] * 0.01) * 255 + 0.5))
        if id_ == "rgb-gain":
            return saturate((i * params[channel] + 50) // 100)
        if id_ == "quantize":
            count = params["levels"] - 1
            return round(255 * round(i * count / 255) / count + 1e-8)
        raise ValueError(f"Unknown reference pixel algorithm {id_}")

    return tuple(data.translate(bytes(mapping(i, channel) for i in range(256)))
                 for channel, data in zip("rgb", rgb))


def edge_plane(id_, level, gray, width, height):
    edged = bytearray(len(gray))
    weight = 2 if id_ == "sobel" else 1
    for row in range(1, height - 1):
        for i in range(row * width + 1, (row + 1) * width - 1):
            up, down = i - width, i + width
            west, east = gray[i - 1], gray[i + 1]
            north, south = gray[up], gray[down]
            if id_ == "laplacian":
                magnitude = abs(4 * gray[i] - west - east - north - south)
            else:
                nw, ne = gray[up - 1], gray[up + 1]
                sw, se = gray[down - 1], gray[down + 1]
                horizontal = ne + se - nw - sw + weight * (east - west)
                vertical = sw + se - nw - ne + weight * (south - north)
                magnitude = abs(horizontal) + abs(vertical)
            if magnitude >= level:
                edged[i] = min(magnitude, 255)
    return bytes(edged)


def filter_plane(id_, amount, source, width, height):
    result = bytearray(source)
    for row in range(1, height - 1):
        for i in range(row * width + 1, (row + 1) * width - 1):
            top, bottom = i - width, i + width
            c = source[i]
            if id_ == "emboss":
                filtered = saturate(128 + source[bottom + 1] - source[top - 1])
            else:
                cross = source[top] + source[bottom] + source[i - 1] + source[i + 1]
                if id_ == "sharpen":
                    filtered = saturate(5 * c - cross)
                elif id_ == "median":
                    filtered = sorted(source[top - 1:top + 2] + source[i - 1:i + 2] + source[bottom - 1:bottom + 2])[4]
                else:
                    diagonals = source[top - 1] + source[top + 1] + source[bottom - 1] + source[bottom + 1]
                    filtered = ((diagonals + 2 * cross + 4 * c + 8) // 16 if id_ == "gaussian"
                                else (diagonals + cross + c + 4) // 9)
            result[i] = (c * 256 + amount * (filtered - c) + 128) // 256
    return bytes(result)


def spatial_plane(id_, params, source, width, height):
    if id_ == "horizontal-mirror":
        return b"".join(source[y:y+width][::-1] for y in range(0, len(source), width))
    if id_ == "scanlines":
        table = bytes((value * params["amount"] + 128) // 256 for value in range(256))
        rows = (source[y:y+width] for y in range(0, len(source), width))
        return b"".join(row.translate(table) if y % 2 else row for y, row in enumerate(rows))
    tile_width, tile_height = int(params["width"]), int(params["height"])
    result = bytearray()
    for top in range(0, height, tile_height):
        row = b"".join(bytes([source[top * width + left]]) * min(width - left, tile_width)
                       for left in range(0, width, tile_width))
        result.extend(row * min(height - top, tile_height))
    return bytes(result)


def reference_pixels(project, frame_xrgb888, width, height, *, output_xrgb=False, traces=None):
    """Apply high-level nodes to little-endian XRGB888 and return little-endian pixels."""
    if len(frame_xrgb888) != 4 * width * height:
        raise ValueError("XRGB888 data length does not match frame dimensions")
    rgb = (frame_xrgb888[2::4], frame_xrgb888[1::4], frame_xrgb888[0::4])
    for node in ordered_nodes(project):
        if node.get("bypass", False):
            continue
        id_, params = node["algorithm"], node["params"]
        if id_ in ("sobel", "prewitt", "laplacian"):
            edge = edge_plane(id_, params["threshold"], luminance(rgb), width, height)
            if params.get("compose") == "comic":
                level = params["outline_threshold"]
                rgb = tuple(bytes(pixel >> 2 if magnitude >= level else pixel
                                  for pixel, magnitude in zip(plane, edge)) for plane in rgb)
            else:
                rgb = edge, edge, edge
        elif id_ in ("gaussian", "mean", "sharpen", "emboss", "median"):
            rgb = tuple(filter_plane(id_, params["amount"], source, width, height) for source in rgb)
        elif id_ in ("mosaic", "horizontal-mirror", "scanlines"):
            rgb = tuple(spatial_plane(id_, params, source, width, height) for source in rgb)
        else:
            rgb = point_node(id_, params, rgb)
        if traces is not None:
            traces.append(interleave(rgb))
    if output_xrgb:
        return interleave(rgb)
    return array("H", ((red >> 3) << 11 | (green >> 2) << 5 | blue >> 3
                       for red, green, blue in zip(*rgb))).tobytes()
