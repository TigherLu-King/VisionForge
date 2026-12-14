(() => {
  const control = name => document.getElementById("source-" + name);
  const status = control("status");
  const display = control("display");
  const library = control("assets");
  const load = control("load");
  const remove = control("remove");
  const loop = control("loop");
  const seek = control("seek");
  const speed = control("speed");
  const play = control("play");
  const stop = control("stop");
  const time = control("time");
  const images = new Set(["png", "jpg", "jpeg", "webp", "bmp", "gif", "avif"]);
  const patterns = {bars: "彩条", checker: "棋盘格", gradient: "渐变", motion: "运动图形"};
  const assets = new Map();
  let source;
  let sourceRevision = 0;
  let popup;
  let popupState;
  let screenDetails;
  let targetScreen = "";
  let checkingPopup;

  const database = new Promise((resolve, reject) => {
    const request = indexedDB.open("visionforge-sources", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("assets", {keyPath: "id"});
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  async function stored(mode, action) {
    const db = await database;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("assets", mode);
      const request = action(transaction.objectStore("assets"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error);
    });
  }

  const fail = error => { status.textContent = error.message; };
  const handle = action => async (...args) => {
    try {
      await action(...args);
    } catch (error) {
      fail(error);
    }
  };

  function fillLibrary(selection = library.value) {
    library.replaceChildren(new Option(assets.size ? "选择素材" : "素材库为空", ""));
    for (const asset of assets.values()) {
      const kind = asset.kind === "lut" ? asset.lut : asset.kind === "image" ? "图片" : "视频";
      library.add(new Option(asset.name + " · " + kind, asset.id));
    }
    library.value = selection;
    const selected = assets.get(library.value);
    load.disabled = !selected || selected.kind === "lut";
    remove.disabled = !selected;
  }

  async function importAsset(file) {
    const ext = file.name.split(".").at(-1).toLowerCase();
    let kind;
    let blob = file;
    let lut;
    if (images.has(ext)) {
      kind = "image";
    } else if (ext === "mp4" || ext === "avi") {
      kind = "video";
      if (ext === "avi") {
        const reply = await fetch("/sources/avi", {
          method: "POST",
          headers: {"Content-Type": "application/x-visionforge-avi"},
          body: file,
        });
        if (!reply.ok) throw new Error((await reply.json()).detail);
        blob = await reply.blob();
      }
    } else if (ext === "cube") {
      kind = "lut";
      const table = (await file.text()).match(/^\s*LUT_(1D|3D)_SIZE\s+(\d+)\s*$/mi);
      if (!table || Number(table[2]) < 2) throw new Error("缺少有效的 .cube LUT 尺寸。");
      lut = table[1] + " LUT · " + table[2] + (table[1] === "3D" ? "³" : "");
    } else {
      throw new Error("支持 PNG、JPEG、WebP、BMP、GIF、AVIF、MP4、AVI 和 .cube。");
    }
    return {id: crypto.randomUUID(), name: file.name, kind, blob, lut};
  }

  const player = () => popup && !popup.closed ? popup.visionForgeProjector : null;

  function clock(seconds) {
    const total = Math.floor(seconds);
    const part = number => String(number).padStart(2, "0");
    const minutes = Math.floor(total / 60);
    return (minutes >= 60 ? Math.floor(minutes / 60) + ":" + part(minutes % 60) : part(minutes))
      + ":" + part(total % 60);
  }

  function updatePlayback() {
    const state = popupState;
    play.disabled = !state?.canPlay;
    play.textContent = state?.playing ? "暂停" : "播放";
    loop.disabled = !state?.duration;
    speed.disabled = !state?.canPlay;
    seek.disabled = !state?.duration;
    seek.max = state?.duration || 0;
    seek.value = state?.time || 0;
    time.textContent = state?.duration ? clock(state.time) + " / " + clock(state.duration) :
      source?.kind === "capture" ? "实时" : "—";
  }

  function releaseCapture(entry) {
    if (entry?.kind === "capture") entry.stream.getTracks().forEach(track => track.stop());
  }

  function chooseSource(next) {
    ++sourceRevision;
    releaseCapture(source);
    source = next;
    stop.hidden = source?.kind !== "capture";
    popupState = null;
    updatePlayback();
    player()?.setSource(source, {loop: loop.checked, speed: Number(speed.value)});
  }

  function screenKey(screen) {
    return [screen.left, screen.top, screen.width, screen.height].join(",");
  }

  function screenLabel(screen) {
    const width = Math.round(screen.width * screen.devicePixelRatio);
    const height = Math.round(screen.height * screen.devicePixelRatio);
    return screen.label + " · " + width + "×" + height;
  }

  function setProjectorStatus() {
    const target = selectedScreen();
    const label = target ? " · 目标 " + screenLabel(target) : "";
    const opened = popup && !popup.closed;
    let text = "投射窗口未打开";
    if (opened) {
      if (popupState?.fullscreen) text = "已全屏投射 · " + popupState.screen;
      else if (popupState?.windowedProjection) text = "投射中 · 窗口模式 · " + popupState.screen;
      else text = "投射窗口已打开 · 等待全屏";
    }
    control("projector-status").textContent = text + label;
  }

  function selectedScreen() {
    return screenDetails?.screens.find(screen => screenKey(screen) === targetScreen);
  }

  function sendTarget() {
    const screen = selectedScreen();
    player()?.setTarget(screen ? {key: targetScreen, name: screenLabel(screen)} : null);
    setProjectorStatus();
  }

  function fillDisplays() {
    display.replaceChildren(new Option("在投射窗口中选择显示器", ""));
    for (const screen of screenDetails?.screens ?? []) {
      display.add(new Option(screenLabel(screen), screenKey(screen)));
    }
    if (!screenDetails) display.add(new Option("识别显示器…", "identify"));
    if (!selectedScreen()) targetScreen = "";
    display.value = targetScreen;
    sendTarget();
  }

  async function identifyDisplays() {
    if (!window.getScreenDetails) throw new Error("浏览器未提供显示器识别，请在投射窗口中手动移动和全屏。");
    if (!screenDetails) {
      screenDetails = await window.getScreenDetails();
      screenDetails.addEventListener("screenschange", fillDisplays);
    }
    fillDisplays();
  }

  display.onchange = handle(async () => {
    if (display.value === "identify") {
      display.value = targetScreen;
      await identifyDisplays();
      return;
    }
    targetScreen = display.value;
    sendTarget();
  });

  function projectorClosed() {
    ++sourceRevision;
    popup = null;
    popupState = null;
    clearInterval(checkingPopup);
    if (source?.kind === "capture") {
      const name = source.name;
      chooseSource(null);
      status.textContent = name + "捕获已随投射窗口停止。";
    }
    updatePlayback();
    setProjectorStatus();
  }

  control("open").onclick = () => {
    if (popup && !popup.closed) {
      if (!popupState?.fullscreen) popup.focus();
      return;
    }
    popup = window.open("/projector", "visionforge-projector", "popup,width=850,height=510");
    setProjectorStatus();
    if (!popup) {
      fail(new Error("浏览器拦截了投射窗口。请允许本地工作台打开弹窗。"));
      return;
    }
    clearInterval(checkingPopup);
    checkingPopup = setInterval(() => { if (popup?.closed) projectorClosed(); }, 1000);
  };

  window.addEventListener("message", event => {
    if (event.origin !== location.origin || event.source !== popup || event.data?.app !== "visionforge-projector") return;
    const {type, state, message} = event.data;
    if (type === "ready") {
      sendTarget();
      player().setSource(source, {loop: loop.checked, speed: Number(speed.value)});
    } else if (type === "state") {
      popupState = state;
      updatePlayback();
      setProjectorStatus();
    } else if (type === "error") {
      fail(new Error(message));
    } else if (type === "closed") {
      projectorClosed();
    }
  });
  window.addEventListener("pagehide", () => {
    ++sourceRevision;
    releaseCapture(source);
    if (popup && !popup.closed) popup.close();
  });

  const input = control("import");
  input.onchange = handle(async () => {
    const files = [...input.files];
    if (!files.length) return;
    input.disabled = true;
    const imported = [];
    const errors = [];
    try {
      for (const file of files) {
        status.textContent = "正在导入 " + file.name + "…";
        try {
          const asset = await importAsset(file);
          await stored("readwrite", store => store.add(asset));
          assets.set(asset.id, asset);
          imported.push(asset.id);
        } catch (error) {
          errors.push(file.name + "：" + error.message);
        }
      }
      fillLibrary(imported.at(-1) ?? library.value);
      status.textContent = ["已导入 " + imported.length + " 项。", ...errors].join(" ");
    } finally {
      input.value = "";
      input.disabled = false;
    }
  });

  library.onchange = () => {
    const asset = assets.get(library.value);
    load.disabled = !asset || asset.kind === "lut";
    remove.disabled = !asset;
  };
  load.onclick = () => {
    const asset = assets.get(library.value);
    if (!asset || asset.kind === "lut") return;
    chooseSource(asset);
    status.textContent = "信号源：" + asset.name;
  };
  remove.onclick = handle(async () => {
    const asset = assets.get(library.value);
    if (!asset) return;
    await stored("readwrite", store => store.delete(asset.id));
    assets.delete(asset.id);
    if (source?.id === asset.id) chooseSource(null);
    fillLibrary();
    status.textContent = "已移除 " + asset.name + "。";
  });

  const camera = control("camera");
  const desktop = control("desktop");
  async function capture(kind) {
    const media = navigator.mediaDevices;
    if (!media) throw new Error("当前浏览器无法请求相机或桌面捕获。");
    const revision = ++sourceRevision;
    const name = kind === "camera" ? "相机" : "桌面";
    const settings = {video: {width: {ideal: 1280}, height: {ideal: 720}, frameRate: {ideal: 60}}, audio: false};
    camera.disabled = desktop.disabled = true;
    try {
      status.textContent = "等待选择" + name + "来源…";
      const stream = kind === "camera" ? await media.getUserMedia(settings) :
        await media.getDisplayMedia({...settings, selfBrowserSurface: "exclude"});
      const entry = {kind: "capture", name, stream};
      if (revision !== sourceRevision) {
        releaseCapture(entry);
        return;
      }
      stream.getVideoTracks()[0].addEventListener("ended", () => {
        if (source === entry) {
          chooseSource(null);
          status.textContent = name + "捕获已停止。";
        }
      }, {once: true});
      chooseSource(entry);
      status.textContent = name + "捕获已开启。";
    } finally {
      camera.disabled = desktop.disabled = false;
    }
  }
  camera.onclick = handle(() => capture("camera"));
  desktop.onclick = handle(() => capture("desktop"));
  stop.onclick = () => {
    const name = source.name;
    chooseSource(null);
    status.textContent = name + "捕获已停止。";
  };

  control("show-pattern").onclick = () => {
    const pattern = control("pattern").value;
    chooseSource({kind: "pattern", pattern, name: patterns[pattern]});
    status.textContent = "测试图：" + patterns[pattern];
  };
  play.onclick = () => player()?.togglePlay();
  loop.onchange = () => player()?.setLoop(loop.checked);
  seek.oninput = () => player()?.seek(seek.valueAsNumber);
  speed.onchange = () => player()?.setSpeed(Number(speed.value));

  fillDisplays();
  fillLibrary();
  updatePlayback();
  stored("readonly", store => store.getAll()).then(list => {
    for (const asset of list) assets.set(asset.id, asset);
    fillLibrary();
  }).catch(fail);
})();
