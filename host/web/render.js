const rgba565 = new Uint32Array(1 << 16);
const palette = new Uint8ClampedArray(rgba565.buffer);
for (let rgb = 0; rgb < rgba565.length; ++rgb) {
  const base = 4 * rgb;
  palette[base] = (rgb >> 11) * 255 / 31;
  palette[base + 1] = ((rgb >> 5) & 63) * 255 / 63;
  palette[base + 2] = (rgb & 31) * 255 / 31;
  palette[base + 3] = 255;
}

function renderer(canvas) {
  const ctx = canvas.getContext("2d", {alpha: false});
  let image;
  let colors;
  return ({width, height, pixels}) => {
    if (!image || image.width !== width || image.height !== height) {
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      image = ctx.createImageData(width, height);
      colors = new Uint32Array(image.data.buffer);
    }
    for (let i = 0; i < pixels.length; ++i) {
      colors[i] = rgba565[pixels[i]];
    }
    ctx.putImageData(image, 0, 0);
  };
}
