(() => {
  const control = name => document.getElementById("projector-" + name);
  const stage = control("stage");
  const video = control("video");
  const image = control("image");
  const canvas = control("canvas");
  const motionLayer = control("motion");
  const marker = control("marker");
  const displays = control("display");
  const feedback = control("feedback");
  const ctx = canvas.getContext("2d", {alpha: false});
  const {width, height} = canvas;
  const colors = ["#ffffff", "#ffff00", "#00ffff", "#00ff00", "#ff00ff", "#ff0000", "#0000ff", "#101010"];
  let source;
  let url;
  let target;
  let screenDetails;
  let projectionBounds;
  let motionAnimation;
  let speed = 1;

  function send(type, fields) {
    window.opener?.postMessage({app: "visionforge-projector", type, ...fields}, location.origin);
  }

  function label(screen) {
    const scale = screen.devicePixelRatio ?? window.devicePixelRatio;
    return (screen.label || "当前显示器") + " · " + Math.round(screen.width * scale)
      + "×" + Math.round(screen.height * scale);
  }

  function publish() {
    const file = source?.kind === "video";
    const motion = source?.kind === "pattern" && source.pattern === "motion";
    const actualScreen = screenDetails?.currentScreen ?? window.screen;
    send("state", {state: {
      canPlay: file ? video.readyState >= 1 : motion,
      playing: file ? !video.paused && !video.ended : motionAnimation?.playState === "running",
      time: file ? video.currentTime : 0,
      duration: file && Number.isFinite(video.duration) ? video.duration : 0,
      fullscreen: !!document.fullscreenElement,
      windowedProjection: projectionBounds != null && !document.hidden && onProjectionScreen(actualScreen),
      screen: label(actualScreen),
    }});
  }

  function fail(error) {
    feedback.textContent = error.message;
    send("error", {message: error.message});
  }

  function clearSource() {
    motionAnimation?.cancel();
    motionAnimation = undefined;
    motionLayer.hidden = true;
    video.pause();
    video.srcObject = null;
    video.removeAttribute("src");
    image.removeAttribute("src");
    if (url) URL.revokeObjectURL(url);
    url = undefined;
  }

  function paintBars() {
    colors.forEach((color, index) => {
      ctx.fillStyle = color;
      ctx.fillRect(index * 160, 0, 160, height);
    });
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 680, width, height - 680);
    ctx.fillStyle = "#ffffff";
    for (let x = 0; x < width; x += 2) ctx.fillRect(x, 680, 1, 16);
    for (let y = 704; y < height; y += 2) ctx.fillRect(0, y, width, 1);
  }

  function paintChecker() {
    for (let y = 0; y < height; y += 32) {
      for (let x = 0; x < width; x += 32) {
        ctx.fillStyle = ((x / 32 + y / 32) % 2) ? "#111924" : "#dce9f3";
        ctx.fillRect(x, y, 32, 32);
      }
    }
  }

  function paintGradient() {
    const gray = ctx.createLinearGradient(0, 0, width, 0);
    gray.addColorStop(0, "#000000");
    gray.addColorStop(1, "#ffffff");
    ctx.fillStyle = gray;
    ctx.fillRect(0, 0, width, height / 2);
    const spectrum = ctx.createLinearGradient(0, 0, width, 0);
    ["#ff0000", "#ffff00", "#00ff00", "#00ffff", "#0000ff", "#ff00ff", "#ff0000"]
      .forEach((color, index) => spectrum.addColorStop(index / 6, color));
    ctx.fillStyle = spectrum;
    ctx.fillRect(0, height / 2, width, height / 2);
  }

  function paintMotion() {
    paintBars();
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 348, width, 92);
    motionLayer.hidden = false;
    // A 128-pixel marker moves across the other 1,152 source pixels.
    // Only its transform animates, keeping the canvas and marker paint static.
    const travel = width - 128;
    motionAnimation = marker.animate([
      {transform: "translateX(0)"},
      {transform: "translateX(" + travel / 128 * 100 + "%)"},
    ], {
      duration: travel / 0.35,
      iterations: Infinity,
      easing: "steps(" + travel + ", jump-end)",
    });
    motionAnimation.updatePlaybackRate(speed);
  }

  function startVideo(entry) {
    video.play().catch(error => { if (source === entry) fail(error); });
  }

  function setSource(entry, options) {
    clearSource();
    source = entry;
    speed = options.speed;
    const kind = source?.kind;
    const showingVideo = kind === "video" || kind === "capture";
    video.hidden = !showingVideo;
    image.hidden = kind !== "image";
    canvas.hidden = kind !== "pattern";
    control("idle").hidden = !!source;
    if (!source) {
      publish();
      return;
    }
    feedback.textContent = "信号源：" + source.name;
    if (showingVideo) {
      video.loop = kind === "video" && options.loop;
      video.defaultPlaybackRate = kind === "video" ? speed : 1;
      video.playbackRate = video.defaultPlaybackRate;
      if (kind === "video") {
        url = URL.createObjectURL(source.blob);
        video.src = url;
      } else {
        video.srcObject = source.stream;
      }
      startVideo(source);
    } else if (kind === "image") {
      url = URL.createObjectURL(source.blob);
      image.src = url;
    } else {
      const painters = {bars: paintBars, checker: paintChecker, gradient: paintGradient, motion: paintMotion};
      painters[source.pattern]();
    }
    publish();
  }

  function togglePlay() {
    if (source?.kind === "video") {
      if (video.paused || video.ended) startVideo(source);
      else video.pause();
    } else if (motionAnimation) {
      if (motionAnimation.playState === "paused") motionAnimation.play();
      else motionAnimation.pause();
      publish();
    }
  }

  function screenKey(screen) {
    return [screen.left, screen.top, screen.width, screen.height].join(",");
  }

  function listDisplays() {
    const previous = displays.value;
    displays.replaceChildren(new Option("当前显示器", ""));
    for (const screen of screenDetails?.screens ?? []) {
      displays.add(new Option(label(screen), screenKey(screen)));
    }
    if (!screenDetails) {
      if (target) displays.add(new Option(target.name, target.key));
      displays.add(new Option("识别显示器…", "identify"));
    }
    displays.value = [...displays.options].some(option => option.value === previous) ? previous : "";
  }

  async function identifyDisplays() {
    if (!window.getScreenDetails) throw new Error("无法识别显示器。请移动窗口到 HDMI 扩展屏后按 F。");
    if (!screenDetails) {
      screenDetails = await window.getScreenDetails();
      screenDetails.addEventListener("screenschange", listDisplays);
      screenDetails.addEventListener("currentscreenchange", publish);
    }
    listDisplays();
    return screenDetails.screens;
  }

  function setTarget(next) {
    target = next;
    listDisplays();
    displays.value = target?.key ?? "";
  }

  function onProjectionScreen(screen) {
    return screen.availLeft === projectionBounds.left && screen.availTop === projectionBounds.top;
  }

  function placeProjectionWindow(bounds) {
    // Chromium restores the underlying popup when browser fullscreen is dismissed.
    window.moveTo(bounds.left, bounds.top);
    window.resizeTo(bounds.width, bounds.height);
  }

  async function fullscreen() {
    const key = displays.value;
    let screen;
    if (key && key !== "identify") {
      screen = (await identifyDisplays()).find(item => screenKey(item) === key);
      if (!screen) throw new Error("所选显示器已断开，请重新选择。");
    }
    const display = screen ?? screenDetails?.currentScreen ?? window.screen;
    const bounds = {
      left: display.availLeft ?? window.screenX,
      top: display.availTop ?? window.screenY,
      width: display.availWidth,
      height: display.availHeight,
    };
    if (screen || window.opener) placeProjectionWindow(bounds);
    await stage.requestFullscreen(screen ? {screen, navigationUI: "hide"} : {navigationUI: "hide"});
    projectionBounds = bounds;
    publish();
  }

  displays.onchange = () => {
    if (displays.value === "identify") {
      displays.value = "";
      identifyDisplays().catch(fail);
    }
  };
  control("fullscreen").onclick = () => fullscreen().catch(fail);
  control("close").onclick = () => window.close();
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && projectionBounds) placeProjectionWindow(projectionBounds);
    publish();
  });
  window.addEventListener("resize", publish);
  document.addEventListener("visibilitychange", publish);
  document.addEventListener("keydown", event => {
    if (event.key.toLowerCase() === "f" && !document.fullscreenElement) fullscreen().catch(fail);
  });
  for (const event of ["loadedmetadata", "play", "pause", "ended", "timeupdate", "seeked"]) {
    video.addEventListener(event, publish);
  }
  video.onerror = () => {
    if (source?.kind === "video" && video.error) {
      fail(new Error("无法解码所选视频：" + source.name));
      publish();
    }
  };
  image.onerror = () => {
    if (source?.kind === "image") fail(new Error("无法解码所选图片：" + source.name));
  };
  window.addEventListener("pagehide", () => {
    if (source?.kind === "capture") source.stream.getTracks().forEach(track => track.stop());
    clearSource();
    send("closed");
  });

  window.visionForgeProjector = {
    setSource, setTarget, togglePlay,
    setLoop(enabled) { video.loop = enabled; },
    setSpeed(value) {
      speed = value;
      if (source?.kind === "video") video.playbackRate = value;
      motionAnimation?.updatePlaybackRate(value);
    },
    seek(seconds) { if (Number.isFinite(video.duration)) video.currentTime = seconds; },
  };
  listDisplays();
  send("ready");
})();
