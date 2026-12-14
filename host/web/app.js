const el = (id) => document.getElementById(id);
const feedback = el("feedback");
const connection = el("connection");
const previewEmpty = el("preview-empty");
let previousStatus;
let statusError;
let drewVideo = false;
let previewFailure;

function initStudioAppearance() {
  const key = "visionforge.studio-appearance.v1";
  const root = document.documentElement;
  const theme = el("studio-theme");
  const motion = el("studio-motion");
  const sliders = [
    ["glow", "--glow-strength"],
    ["grid", "--grid-opacity"],
    ["glass", "--glass-alpha"],
  ].map(([name, css]) => ({name, css, input: el("studio-" + name), output: el("studio-" + name + "-value")}));
  const defaults = {theme: theme.value, motion: motion.defaultChecked};
  sliders.forEach(({name, input}) => { defaults[name] = Number(input.defaultValue); });

  function select(values) {
    theme.value = [...theme.options].some(option => option.value === values.theme) ? values.theme : defaults.theme;
    motion.checked = typeof values.motion === "boolean" ? values.motion : defaults.motion;
    sliders.forEach(({name, input}) => {
      input.value = Number.isFinite(values[name]) ? values[name] : defaults[name];
    });
  }

  function apply() {
    const values = {theme: theme.value, motion: motion.checked};
    root.dataset.theme = values.theme;
    root.dataset.motion = values.motion ? "on" : "off";
    for (const {name, css, input, output} of sliders) {
      values[name] = input.valueAsNumber;
      root.style.setProperty(css, values[name] / 100);
      output.textContent = values[name] + "%";
    }
    return values;
  }

  function save() {
    const values = apply();
    try {
      localStorage.setItem(key, JSON.stringify(values));
    } catch (error) {
      console.warn("无法保存工作台外观设置", error);
    }
  }

  try {
    select(JSON.parse(localStorage.getItem(key)) ?? defaults);
  } catch (error) {
    console.warn("无法读取工作台外观设置", error);
    select(defaults);
  }
  apply();
  theme.addEventListener("change", save);
  motion.addEventListener("change", save);
  sliders.forEach(({input}) => input.addEventListener("input", save));
  el("studio-theme-reset").onclick = () => { select(defaults); save(); };
}

function showPreviewEmpty(state, title, detail) {
  if (drewVideo) return;
  if (previewFailure) ({state, title, detail} = previewFailure);
  previewEmpty.dataset.state = state;
  el("preview-empty-title").textContent = title;
  el("preview-empty-detail").textContent = detail;
}

function showPreviewFailure(title, detail) {
  previewFailure = {state: "error", title, detail};
  showPreviewEmpty("error", title, detail);
}

initStudioAppearance();
connection.dataset.state = "connecting";
showPreviewEmpty("connecting", "正在连接板卡", "连接后将自动接收实时画面。");

el("snapshot").onclick = async () => {
  try {
    const response = await fetch("/snapshot", {method: "POST"});
    const data = await response.json();
    feedback.textContent = response.ok ? "等待同帧原图和处理结果" : data.detail;
  } catch (error) {
    feedback.textContent = error.message;
  }
};

const renderOriginal = renderer(el("original"));
const renderPaired = renderer(el("paired"));

function adjustComparison() {
  const mode = el("compare-mode").value;
  const percentage = el("compare-slider").value;
  const images = el("comparison-images");
  images.dataset.mode = mode;
  el("compare-amount").hidden = mode === "pair";
  el("compare-label").textContent = mode === "blend" ? "处理图权重" : "原图占比";
  el("compare-value").textContent = percentage + "%";
  images.style.setProperty("--split", percentage + "%");
  images.style.setProperty("--weight", Number(percentage) / 100);
}

el("compare-mode").onchange = adjustComparison;
el("compare-slider").oninput = adjustComparison;

const options = new URLSearchParams(location.search);
const drawTiming = options.has("measure") ? [] : null;
const focusChanges = [];
if (drawTiming) {
  const recordFocus = (event) => focusChanges.push([event.timeStamp, document.visibilityState, document.hasFocus()]);
  document.addEventListener("visibilitychange", recordFocus);
  window.addEventListener("focus", recordFocus);
  window.addEventListener("blur", recordFocus);
}

const previewWorker = new Worker("/preview.js");
const liveCanvas = el("result").transferControlToOffscreen();
let playoutDrops = 0;
let watchdogDraws = 0;
let resolveSync;
let previewRate = 30;

function syncPlayback() {
  return new Promise((resolve) => {
    resolveSync = resolve;
    previewWorker.postMessage({type: "sync"});
  });
}

previewWorker.onmessage = ({data}) => {
  if (data.type === "draw") {
    if (!drewVideo) {
      drewVideo = true;
      previewEmpty.dataset.state = "live";
      previewEmpty.hidden = true;
    }
    playoutDrops = data.playoutDrops;
    watchdogDraws = data.watchdogDraws;
    if (drawTiming) {
      const sample = [data.frame, data.timestamp, data.renderMs, document.visibilityState, document.hasFocus()];
      if (data.motion) sample.push(...data.motion);
      sample.push(data.schedule, data.version);
      drawTiming.push(sample);
    }
    el("frame").textContent = "帧 " + data.frame + " · 配置 v" + data.version;
  } else if (data.type === "snapshot") {
    renderOriginal(data.original);
    renderPaired(data.paired);
    data.original.pixels.buffer.transfer(0);
    data.paired.pixels.buffer.transfer(0);
    el("pair-frame").textContent = "帧 " + data.paired.frame;
    el("comparison").hidden = false;
    feedback.textContent = "";
  } else if (data.type === "sync") {
    playoutDrops = data.playoutDrops;
    watchdogDraws = data.watchdogDraws;
    resolveSync(data.fps);
  } else if (data.type === "closed") {
    feedback.textContent = "本地预览连接关闭";
    showPreviewFailure("本地预览连接关闭", "重新打开工作台可连接本地预览。");
  }
};
previewWorker.onerror = (error) => {
  feedback.textContent = error.message;
  showPreviewFailure("预览出现错误", error.message);
};
previewWorker.postMessage({
  type: "start",
  canvas: liveCanvas,
  videoUrl: "ws://" + location.host + "/video",
  timeOrigin: performance.timeOrigin,
  measure: drawTiming !== null,
  checkMotion: options.has("pattern"),
}, [liveCanvas]);

async function poll() {
  try {
    const response = await fetch("/graph/status");
    const status = await response.json();
    if (!response.ok) throw new Error(status.detail);
    const targetRate = status.fps ?? 30;
    if (targetRate !== previewRate) {
      previewRate = targetRate;
      previewWorker.postMessage({type: "rate", fps: previewRate});
    }
    const now = performance.now();
    if (previousStatus) {
      const seconds = (now - previousStatus.time) / 1000;
      for (const key of ["capture", "process", "complete"]) {
        el(key).textContent = (Math.max(0, status[key] - previousStatus[key]) / seconds).toFixed(1) + " fps";
      }
    }
    previousStatus = {...status, time: now};
    if (feedback.textContent === statusError) feedback.textContent = "";
    statusError = undefined;
    connection.textContent = status.fault ? "流水线错误" :
      status.paused ? "采集已暂停" : status.lock ? "HDMI 已锁定" : "等待 HDMI";
    connection.dataset.state = status.fault ? "error" : status.paused ? "paused" :
      status.lock && status.link ? "live" : "waiting";
    connection.classList.toggle("live", connection.dataset.state === "live");
    if (status.fault) {
      showPreviewEmpty("error", "板端流水线错误", "请查看 DMA 错误计数和板端状态。");
    } else if (status.paused) {
      showPreviewEmpty("paused", "采集已暂停", "恢复采集后将显示实时画面。");
    } else if (!status.lock) {
      showPreviewEmpty("waiting", "等待 HDMI 输入", "板卡锁定 HDMI 信号后将开始采集。");
    } else {
      showPreviewEmpty("waiting", "等待视频回传", "HDMI 已锁定，正在等待第一张完整帧。");
    }
    el("version").textContent = "配置 v" + status.cfg + (status.pending ? " · 待生效 v" + status.pending : "");
    document.dispatchEvent(new CustomEvent("board-status", {detail: status}));
    el("errors").textContent = status.errors;
  } catch (error) {
    connection.textContent = "板卡未连接";
    connection.classList.remove("live");
    connection.dataset.state = "disconnected";
    showPreviewEmpty("disconnected", "板卡未连接", "工作台正在重试连接。");
    statusError = error.message;
    feedback.textContent = statusError;
    previousStatus = undefined;
    document.dispatchEvent(new CustomEvent("board-status", {detail: null}));
  } finally {
    setTimeout(poll, 500);
  }
}
poll();
