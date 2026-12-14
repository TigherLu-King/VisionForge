importScripts("/render.js");

const WEB_HEADER = 16;
const MAX_QUEUED_FRAMES = 4;
const queuedFrames = [];
let fps = 30;
let framePeriod = 1000 / fps;
let renderResult;
let measure;
let checkMotion;
let clockOffset;
let pendingOriginal;
let nextPresentation;
let alignedToRefresh = false;
let presentationFrame = 0;
let presentationTimer = 0;
let playoutDrops = 0;
let watchdogDraws = 0;
let lastReceived;

function motionSignature({pixels, width}) {
  const row = 385 * width;
  const middle = 399 * width;
  const bottom = 415 * width;
  let signature = 0;
  let aligned = true;
  // These odd rows and the symmetric interior share one pattern band after
  // a 32-pixel mosaic, horizontal mirroring or odd-row dimming.
  for (let x = 128; x < 1152; ++x) {
    const pixel = pixels[row + x];
    aligned = aligned && pixel === pixels[middle + x] && pixel === pixels[bottom + x];
    signature = Math.imul(signature, 31) + pixel | 0;
  }
  return [signature, aligned];
}

function schedulePresentation() {
  presentationFrame = requestAnimationFrame(presentOnRefresh);
  const grace = alignedToRefresh ? 0 : 18;
  presentationTimer = setTimeout(presentOnTimeout, Math.ceil(nextPresentation + grace - performance.now()));
}

function presentOnRefresh(timestamp) {
  if (timestamp + 2 < nextPresentation) {
    presentationFrame = requestAnimationFrame(presentOnRefresh);
    return;
  }
  if (!alignedToRefresh) {
    nextPresentation = timestamp;
    alignedToRefresh = true;
  }
  present("refresh");
}

function presentOnTimeout() {
  ++watchdogDraws;
  present("timer");
}

function present(trigger) {
  cancelAnimationFrame(presentationFrame);
  clearTimeout(presentationTimer);
  presentationFrame = 0;
  presentationTimer = 0;
  const image = queuedFrames.shift();
  const start = performance.now();
  renderResult(image);
  const end = performance.now();
  const message = {type: "draw", frame: image.frame, version: image.version, playoutDrops, watchdogDraws};
  if (measure) {
    message.timestamp = end + clockOffset;
    message.renderMs = end - start;
    message.schedule = [trigger, start - nextPresentation, queuedFrames.length, start - lastReceived];
    if (checkMotion) message.motion = motionSignature(image);
  }
  release(image);
  postMessage(message);
  nextPresentation += framePeriod;
  if (queuedFrames.length) schedulePresentation();
}

function enqueue(image) {
  lastReceived = performance.now();
  if (!queuedFrames.length && (!nextPresentation || lastReceived > nextPresentation)) {
    nextPresentation = lastReceived + 2 * framePeriod;
    alignedToRefresh = false;
  }
  if (queuedFrames.length === MAX_QUEUED_FRAMES) {
    release(queuedFrames.shift());
    ++playoutDrops;
  }
  queuedFrames.push(image);
  const receiveLead = fps === 30 ? 6 : 1;
  if (alignedToRefresh && lastReceived + receiveLead >= nextPresentation) {
    present("receive");
  } else if (!presentationTimer) {
    schedulePresentation();
  }
}

function release({pixels}) {
  // Release the consumed WebSocket allocation before V8's next collection.
  pixels.buffer.transfer(0);
}

function acceptVideo({data}) {
  const header = new DataView(data, 0, WEB_HEADER);
  const stream = header.getUint8(0);
  const frame = header.getUint32(4);
  const version = header.getUint32(8);
  const width = header.getUint16(12);
  const height = header.getUint16(14);
  if (data.byteLength !== WEB_HEADER + width * height * 2) {
    throw new Error("预览帧尺寸与像素数据不一致");
  }
  const image = {frame, version, width, height, pixels: new Uint16Array(data, WEB_HEADER)};
  if (stream === 1) {
    if (pendingOriginal) release(pendingOriginal);
    pendingOriginal = image;
    return;
  }
  if (pendingOriginal?.frame === frame && pendingOriginal.version === version) {
    const original = pendingOriginal;
    const paired = {...image, pixels: image.pixels.slice()};
    pendingOriginal = undefined;
    postMessage({type: "snapshot", original, paired}, [original.pixels.buffer, paired.pixels.buffer]);
  }
  enqueue(image);
}

onmessage = ({data}) => {
  if (data.type === "sync") {
    postMessage({type: "sync", playoutDrops, watchdogDraws, fps});
    return;
  }
  if (data.type === "rate") {
    fps = data.fps;
    framePeriod = 1000 / fps;
    return;
  }
  renderResult = renderer(data.canvas);
  measure = data.measure;
  checkMotion = data.checkMotion;
  clockOffset = performance.timeOrigin - data.timeOrigin;
  const video = new WebSocket(data.videoUrl);
  video.binaryType = "arraybuffer";
  video.onmessage = acceptVideo;
  video.onclose = () => postMessage({type: "closed"});
};
