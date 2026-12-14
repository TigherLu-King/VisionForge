const inputId = "input";
const outputId = "output";
const graphViewport = el("graph-viewport");
const graphCanvas = el("graph-canvas");
const linkSvg = el("graph-links");
const graphFeedback = el("graph-feedback");
const projectsKey = "VisionForge.projects.v1";
const svgNamespace = "http://www.w3.org/2000/svg";
const camera = {x: 0, y: 0, scale: 1};
const minZoom = 0.16;
const maxZoom = 2.5;
// The board's CONFIG bitmask routes these stages to fixed hardware slots.
const basicEffects = [
  {bit: 1, algorithm: "grayscale", slot: "P0"},
  {bit: 2, algorithm: "sobel", slot: "窗口 A"},
  {bit: 4, algorithm: "pseudocolor", slot: "P2"},
];
let fitOnResize = true;
let layoutColumns = 3;
let graphCards = new Map();
let graphLinks = [];
let pan;
let catalog;
let draft;
let openedName = "";
let selectedNode;
let previewNode;
let visibleGroup;
let groupStart;
let groupNameForm;
let pendingSource;
let nextId = 1;
let revision = 0;
let previewKey;
let boardStatus;
let lastAppliedStatus;
let queuedPreview;
let submitTimer;
let submitting = false;
let lastSubmissionAt = -Infinity;
let waitingForBoard = false;
let pendingConfig;
let appliedPreview;
let activeTrace;
let lastTraceAt = -Infinity;

const make = (tag, text) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
};

async function graphApi(url, payload) {
  const response = await fetch(url, payload ? {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(payload),
  } : undefined);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail));
    error.status = response.status;
    throw error;
  }
  return data;
}

function chainEdges(nodes) {
  const ids = [inputId, ...nodes.map(node => node.id), outputId];
  return ids.slice(0, -1).map((source, i) => ({source, target: ids[i + 1]}));
}

function savedGroups(project) {
  if (project.groups === undefined) return [];
  if (!Array.isArray(project.groups)) throw new Error("工程分组须为数组。");
  const nodeIds = new Set(project.nodes.map(node => node.id));
  const assigned = new Set();
  const ids = new Set(nodeIds);
  ids.add(inputId).add(outputId);
  for (const group of project.groups) {
    if (!group || typeof group.id !== "string" || !group.id || ids.has(group.id) ||
        typeof group.label !== "string" || !group.label || !Array.isArray(group.nodes) || !group.nodes.length) {
      throw new Error("工程分组缺少唯一标识、名称或节点。");
    }
    for (const id of group.nodes) {
      if (!nodeIds.has(id) || assigned.has(id)) {
        throw new Error("分组“" + group.label + "”含有缺失或重复归组的节点。");
      }
      assigned.add(id);
    }
    ids.add(group.id);
  }
  return project.groups;
}

function loadProject(project, name = "") {
  const next = structuredClone(project);
  if (next.edges === undefined) next.edges = chainEdges(next.nodes);
  next.groups = savedGroups(next);
  ++revision;
  draft = next;
  openedName = name;
  selectedNode = draft.nodes.find(node => !groupForNode(node.id))?.id;
  previewNode = visibleGroup = groupStart = undefined;
  groupNameForm = undefined;
  nextId = 1;
  pendingSource = undefined;
  fitOnResize = true;
  layoutColumns = Math.max(3, Math.floor(graphViewport.clientWidth / 184));
  el("graph-name").value = name;
  el("graph-file-name").textContent = name || "未命名工程";
  el("graph-saved").value = name;
  el("graph-open").disabled = !name;
  el("graph-plan").textContent = "";
  renderGraph();
}

function chainOrder() {
  const downstream = new Map(draft.edges.map(edge => [edge.source, edge.target]));
  const result = [];
  let current = downstream.get(inputId);
  while (current && current !== outputId && result.length < draft.nodes.length) {
    result.push(current);
    current = downstream.get(current);
  }
  return current === outputId ? result : null;
}

function changed() {
  requestPreview();
  renderGraph();
}

function newNodeId() {
  let id;
  do { id = "n" + nextId++; } while (draft.nodes.some(node => node.id === id) || draft.groups.some(group => group.id === id));
  return id;
}

function groupForNode(id) {
  return draft.groups.find(group => group.nodes.includes(id));
}

function currentGroup() {
  return draft.groups.find(group => group.id === visibleGroup);
}

function insertNode(node, after, group) {
  if (after !== undefined) {
    const edge = draft.edges.findIndex(item => item.source === after);
    if (edge >= 0) {
      const target = draft.edges[edge].target;
      draft.edges.splice(edge, 1, {source: after, target: node.id}, {source: node.id, target});
    } else {
      draft.edges.push({source: after, target: node.id});
    }
  }
  const at = draft.nodes.findIndex(item => item.id === after);
  draft.nodes.splice(at < 0 ? draft.nodes.length : at + 1, 0, node);
  if (group) group.nodes.splice(group.nodes.indexOf(after) + 1, 0, node.id);
  selectedNode = node.id;
  changed();
}

function defaultParameters(algorithm) {
  const fields = catalog.algorithms[algorithm].params;
  return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.default]));
}

function addAlgorithm(algorithm) {
  const params = defaultParameters(algorithm);
  const group = currentGroup();
  if (group) {
    const after = group.nodes.includes(selectedNode) ? selectedNode : group.nodes.at(-1);
    insertNode({id: newNodeId(), algorithm, params}, after, group);
  } else {
    const source = draft.edges.find(item => item.target === outputId)?.source;
    insertNode({id: newNodeId(), algorithm, params}, source);
  }
}

function duplicateNode(node) {
  const copy = structuredClone(node);
  copy.id = newNodeId();
  delete copy.position;
  insertNode(copy, node.id, groupForNode(node.id));
}

function connect(source, target) {
  const sourceGroup = groupForNode(source);
  if (source === target || (!visibleGroup && sourceGroup && sourceGroup === groupForNode(target))) {
    graphFeedback.textContent = "不能在同一个节点或折叠组内连接这两个端口。";
    return;
  }
  draft.edges = draft.edges.filter(edge => edge.source !== source && edge.target !== target);
  draft.edges.push({source, target});
  pendingSource = undefined;
  graphFeedback.textContent = "";
  changed();
}

function removeNode(node) {
  const preceding = draft.edges.find(edge => edge.target === node.id);
  const following = draft.edges.find(edge => edge.source === node.id);
  draft.edges = draft.edges.filter(edge => edge.source !== node.id && edge.target !== node.id);
  if (preceding && following) draft.edges.push({source: preceding.source, target: following.target});
  draft.nodes = draft.nodes.filter(item => item.id !== node.id);
  const group = groupForNode(node.id);
  if (group) {
    group.nodes = group.nodes.filter(id => id !== node.id);
    if (!group.nodes.length) {
      draft.groups = draft.groups.filter(item => item !== group);
      visibleGroup = undefined;
      groupNameForm = undefined;
      fitOnResize = true;
    }
  }
  if (selectedNode === node.id) selectedNode = undefined;
  if (pendingSource === node.id) pendingSource = undefined;
  if (previewNode === node.id) previewNode = undefined;
  if (groupStart === node.id) groupStart = undefined;
  changed();
}

function canMove(order, id, step) {
  const index = order?.indexOf(id) ?? -1;
  if (index < 0) return false;
  const other = order[index + step];
  return other !== undefined && groupForNode(id) === groupForNode(other);
}

function moveNode(id, step) {
  const order = chainOrder();
  const other = order[order.indexOf(id) + step];
  const firstIndex = draft.nodes.findIndex(node => node.id === id);
  const secondIndex = draft.nodes.findIndex(node => node.id === other);
  const first = draft.nodes[firstIndex], second = draft.nodes[secondIndex];
  draft.nodes[firstIndex] = {...second, position: first.position};
  draft.nodes[secondIndex] = {...first, position: second.position};
  const swap = value => value === id ? other : value === other ? id : value;
  draft.edges = draft.edges.map(({source, target}) => ({source: swap(source), target: swap(target)}));
  const group = groupForNode(id);
  if (group) group.nodes = group.nodes.map(swap);
  changed();
}

function openGroup(group) {
  visibleGroup = group?.id;
  selectedNode = group?.nodes[0];
  groupStart = pendingSource = undefined;
  groupNameForm = undefined;
  fitOnResize = true;
  renderGraph();
}

function groupRenameButton(group) {
  return cardButton("重命名", "rename-group", "重命名分组 " + group.label, () => {
    const form = make("form");
    form.className = "graph-group-name-form";
    const input = make("input");
    input.id = "graph-group-name";
    input.type = "text";
    input.value = group.label;
    input.required = true;
    input.maxLength = 60;
    input.setAttribute("aria-label", "组名称");
    input.oninput = () => input.setCustomValidity("");
    const close = save => {
      groupNameForm = undefined;
      if (save) renderGraph();
      else renderGroupTools();
      const source = currentGroup() ? el("graph-group-tools") : graphCards.get(group.id);
      source?.querySelector('[data-action="rename-group"]')?.focus({preventScroll: true});
    };
    form.onsubmit = event => {
      event.preventDefault();
      const label = input.value.trim();
      if (!label) {
        input.setCustomValidity("请输入组名称。");
        input.reportValidity();
        return;
      }
      group.label = label;
      close(true);
    };
    input.onkeydown = event => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close(false);
    };
    const save = cardButton("保存", "save-group-name", "保存组名称", null);
    save.type = "submit";
    form.append(input, save, cardButton("取消", "cancel-group-name", "取消重命名", () => close(false)));
    groupNameForm = form;
    renderGroupTools();
    input.focus();
    input.select();
  });
}

function finishGroup() {
  const order = chainOrder();
  const from = order.indexOf(groupStart), to = order.indexOf(selectedNode);
  const members = order.slice(Math.min(from, to), Math.max(from, to) + 1);
  if (members.length < 2 || members.some(id => groupForNode(id))) {
    graphFeedback.textContent = "请选择至少两个尚未归组的相邻节点。";
    return;
  }
  let number = 1, id;
  do { id = "g" + number++; }
  while (draft.groups.some(group => group.id === id) || draft.nodes.some(node => node.id === id));
  draft.groups.push({id, label: "组 " + (number - 1), nodes: members});
  openGroup();
}

function graphProjection() {
  const group = currentGroup();
  const byId = new Map(draft.nodes.map(node => [node.id, node]));
  if (group) {
    const members = new Set(group.nodes);
    const edges = draft.edges.filter(edge => members.has(edge.source) || members.has(edge.target)).map(edge =>
      ({...edge, from: members.has(edge.source) ? edge.source : inputId,
        to: members.has(edge.target) ? edge.target : outputId}));
    return {nodes: group.nodes.map(id => byId.get(id)), edges, group};
  }
  const displayId = id => groupForNode(id)?.id ?? id;
  const seen = new Set();
  const nodes = [];
  for (const node of draft.nodes) {
    const group = groupForNode(node.id);
    if (!group) nodes.push(node);
    else if (!seen.has(group.id)) {
      nodes.push(group);
      seen.add(group.id);
    }
  }
  const edges = draft.edges.map(edge => ({...edge, from: displayId(edge.source), to: displayId(edge.target)}))
    .filter(edge => edge.from !== edge.to);
  return {nodes, edges};
}

function renderGroupTools() {
  const tools = el("graph-group-tools");
  tools.replaceChildren();
  const group = currentGroup();
  if (group) {
    tools.append(
      cardButton("返回主画布", "leave-group", "返回主节点画布", () => openGroup()),
      make("strong", group.label),
      groupRenameButton(group),
      cardButton("解组", "ungroup", "解除此分组，保留节点与连线", () => {
        draft.groups = draft.groups.filter(item => item !== group);
        openGroup();
      }),
    );
  } else {
    const order = chainOrder();
    const canPick = order?.includes(selectedNode) && !groupForNode(selectedNode);
    if (!groupStart) {
      tools.append(cardButton("设为分组起点", "group-start", "以选中节点开始建立连续分组", () => {
        groupStart = selectedNode;
        renderGraph();
      }, !canPick));
    } else {
      tools.append(
        cardButton("到此分组", "group-finish", "把起点至当前节点建立为一个分组", finishGroup,
          !canPick || !order.includes(groupStart) || groupStart === selectedNode),
        cardButton("取消", "group-cancel", "取消当前分组选择", () => {
          groupStart = undefined;
          renderGraph();
        }),
      );
    }
  }
  if (groupNameForm) tools.append(groupNameForm);
}

function cardButton(label, action, title, handler, disabled = false) {
  const button = make("button", label);
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", title);
  button.dataset.action = action;
  button.disabled = disabled;
  button.onclick = handler;
  return button;
}

function port(direction, id, disabled) {
  const source = direction === "out";
  const caption = source ? "输出" : "输入";
  const button = cardButton(caption, direction, caption + "端口", () => {
    if (source) {
      pendingSource = id;
      graphFeedback.textContent = "请选择要连接的输入端口。";
      renderGraph();
    } else if (pendingSource) {
      connect(pendingSource, id);
    } else {
      graphFeedback.textContent = "请先选择输出端口。";
    }
  }, disabled);
  button.className = "port";
  if (disabled) return button;
  if (source) {
    button.classList.toggle("connecting", pendingSource === id);
    button.setAttribute("aria-pressed", String(pendingSource === id));
    button.draggable = true;
    button.ondragstart = event => {
      event.dataTransfer.setData("application/x-visionforge-node", id);
      event.dataTransfer.effectAllowed = "link";
    };
  } else {
    button.ondragover = event => {
      if (event.dataTransfer.types.includes("application/x-visionforge-node")) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "link";
      }
    };
    button.ondrop = event => {
      event.preventDefault();
      const from = event.dataTransfer.getData("application/x-visionforge-node");
      if (from) connect(from, id);
    };
  }
  return button;
}

function applyCamera() {
  graphCanvas.style.transform = `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})`;
  const grid = 23 * camera.scale;
  graphViewport.style.setProperty("--graph-grid-size", Math.max(8, grid) + "px");
  graphViewport.style.setProperty("--graph-grid-x", camera.x + "px");
  graphViewport.style.setProperty("--graph-grid-y", camera.y + "px");
  el("graph-zoom-level").textContent = Math.round(camera.scale * 100) + "%";
  el("graph-zoom-out").disabled = camera.scale <= minZoom;
  el("graph-zoom-in").disabled = camera.scale >= maxZoom;
}

function fitGraph() {
  const width = graphViewport.clientWidth, height = graphViewport.clientHeight;
  if (!width || !height || !graphCards.size) return;
  const cards = [...graphCards.values()];
  const x = Math.min(...cards.map(card => card.offsetLeft));
  const y = Math.min(...cards.map(card => card.offsetTop));
  const graphWidth = Math.max(...cards.map(card => card.offsetLeft + card.offsetWidth)) - x;
  const graphHeight = Math.max(...cards.map(card => card.offsetTop + card.offsetHeight)) - y;
  const gutter = Math.min(24, width / 8, height / 8);
  camera.scale = Math.min(1, (width - 2 * gutter) / graphWidth,
                             (height - 2 * gutter) / graphHeight);
  camera.x = (width - graphWidth * camera.scale) / 2 - x * camera.scale;
  camera.y = (height - graphHeight * camera.scale) / 2 - y * camera.scale;
  fitOnResize = true;
  applyCamera();
}

function zoomGraph(factor, x = graphViewport.clientWidth / 2, y = graphViewport.clientHeight / 2) {
  // A fitted project with widely separated cards can start below minZoom.
  const minimum = Math.min(minZoom, camera.scale);
  const scale = Math.max(minimum, Math.min(maxZoom, camera.scale * factor));
  if (scale === camera.scale) return;
  fitOnResize = false;
  camera.x = x + (camera.x - x) * scale / camera.scale;
  camera.y = y + (camera.y - y) * scale / camera.scale;
  camera.scale = scale;
  applyCamera();
}

function moveCamera(dx, dy) {
  fitOnResize = false;
  camera.x += dx;
  camera.y += dy;
  applyCamera();
}

function connectViewport() {
  el("graph-zoom-out").onclick = () => zoomGraph(1 / 1.2);
  el("graph-zoom-in").onclick = () => zoomGraph(1.2);
  el("graph-zoom-reset").onclick = fitGraph;
  graphViewport.addEventListener("wheel", event => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const bounds = graphViewport.getBoundingClientRect();
    const delta = event.deltaY * [1, 16, graphViewport.clientHeight][event.deltaMode];
    zoomGraph(Math.exp(-delta * 0.002),
      event.clientX - bounds.left - graphViewport.clientLeft,
      event.clientY - bounds.top - graphViewport.clientTop);
  }, {passive: false});
  graphViewport.addEventListener("pointerdown", event => {
    if (event.button !== 0 || pan || event.target.closest(".graph-card")) return;
    pan = {id: event.pointerId, x: event.clientX, y: event.clientY};
    graphViewport.setPointerCapture(event.pointerId);
    graphViewport.classList.add("panning");
  });
  graphViewport.addEventListener("pointermove", event => {
    if (pan?.id !== event.pointerId) return;
    moveCamera(event.clientX - pan.x, event.clientY - pan.y);
    pan.x = event.clientX;
    pan.y = event.clientY;
  });
  graphViewport.addEventListener("lostpointercapture", event => {
    if (pan?.id !== event.pointerId) return;
    pan = undefined;
    graphViewport.classList.remove("panning");
  });
  const arrows = {ArrowLeft: [48, 0], ArrowRight: [-48, 0], ArrowUp: [0, 48], ArrowDown: [0, -48]};
  graphViewport.addEventListener("keydown", event => {
    if (event.target !== graphViewport) return;
    const direction = arrows[event.key];
    if (direction) moveCamera(...direction);
    else if (event.key === "+" || event.key === "=") zoomGraph(1.2);
    else if (event.key === "-") zoomGraph(1 / 1.2);
    else if (event.key === "0") fitGraph();
    else return;
    event.preventDefault();
  });
  new ResizeObserver(() => {
    if (fitOnResize) fitGraph();
    drawLinks();
  }).observe(graphViewport);
}

function drawLinks() {
  const bounds = graphCanvas.getBoundingClientRect();
  for (const {from, to, path, flow} of graphLinks) {
    const a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
    const x1 = (a.right - bounds.left) / camera.scale;
    const y1 = ((a.top + a.bottom) / 2 - bounds.top) / camera.scale;
    const x2 = (b.left - bounds.left) / camera.scale;
    const y2 = ((b.top + b.bottom) / 2 - bounds.top) / camera.scale;
    const bend = Math.max(35, Math.abs(x2 - x1) / 3);
    const curve = `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
    path.setAttribute("d", curve);
    flow.setAttribute("d", curve);
  }
}

function showGraphFlow() {
  if (!draft) return;
  const connected = chainOrder();
  const onPath = new Set(connected ?? []);
  const boardLive = boardStatus?.lock && boardStatus.link && !boardStatus.paused && !boardStatus.fault;
  const graphLive = boardLive && boardStatus.plan && appliedPreview?.revision === revision &&
                    appliedPreview.version === boardStatus.cfg && appliedPreview.frame === boardStatus.applied;
  const bypassLive = boardLive && !boardStatus.graph && boardStatus.mask === 0 && boardStatus.applied &&
                     connected?.length === 0;
  const resting = !connected ? "disconnected" : bypassLive ? "bypass" : "idle";
  const active = new Set();
  if (graphLive && connected) {
    active.add(inputId);
    for (const id of appliedPreview.order) active.add(id);
    if (appliedPreview.order.length === connected.length) active.add(outputId);
  }
  const group = currentGroup();
  for (const [id, card] of graphCards) {
    const block = draft.groups.find(item => item.id === id);
    const node = draft.nodes.find(item => item.id === id);
    const scopedTerminal = group && (id === inputId || id === outputId);
    const terminalFlow = scopedTerminal && graphLinks.some(edge =>
      (id === inputId ? edge.fromId === id : edge.toId === id) && active.has(edge.source) && active.has(edge.target));
    const spare = connected && (block ? !block.nodes.some(member => onPath.has(member)) : node && !onPath.has(id));
    const participates = block ? block.nodes.some(member => active.has(member)) :
      scopedTerminal ? terminalFlow : active.has(id);
    const state = spare ? "spare" : node?.bypass ? "bypassed" : participates ? "active" : resting;
    if (card.dataset.flow !== state) card.dataset.flow = state;
  }
  for (const {source, target, path, flow} of graphLinks) {
    const spare = connected && ((source !== inputId && !onPath.has(source)) ||
      (target !== outputId && !onPath.has(target)));
    const state = spare ? "spare" : active.has(source) && active.has(target) ? "active" : resting;
    if (path.dataset.flow !== state) {
      path.dataset.flow = state;
      flow.dataset.flow = state;
    }
  }
}

function renderGraph() {
  const available = chainOrder();
  const focus = graphCanvas.contains(document.activeElement) ? document.activeElement : null;
  const focusNode = focus?.closest("[data-node-id]")?.dataset.nodeId;
  const focusAction = focus?.dataset.action;
  graphCards = new Map();
  graphCanvas.replaceChildren(linkSvg);
  const projection = graphProjection();
  const scope = projection.group;
  const layout = scope ?? draft;
  const nodes = [{id: inputId}, ...projection.nodes, {id: outputId}];
  nodes.forEach((node, index) => {
    const terminal = node.id === inputId || node.id === outputId;
    const block = !terminal && Array.isArray(node.nodes);
    const inPort = block ? node.nodes[0] : node.id;
    const outPort = block ? node.nodes.at(-1) : node.id;
    const canConnectIn = !scope || (!terminal && inPort !== scope.nodes[0]);
    const canConnectOut = !scope || (!terminal && outPort !== scope.nodes.at(-1));
    const card = make("article");
    card.dataset.nodeId = node.id;
    card.dataset.kind = terminal ? "terminal" : block ? "group" : catalog.algorithms[node.algorithm].kind;
    card.className = terminal ? "graph-card terminal" : block ? "graph-card graph-group" : "graph-card";
    card.classList.toggle("selected", node.id === selectedNode);
    card.classList.toggle("group-start", node.id === groupStart);
    const position = (terminal ? layout.terminalPositions?.[node.id] : node.position) ?? {
      x: 16 + index % layoutColumns * 184,
      y: 16 + Math.floor(index / layoutColumns) * 140,
    };
    card.style.left = position.x + "px";
    card.style.top = position.y + "px";
    const caption = node.id === inputId ? (scope ? "组输入" : "HDMI 输入") :
      node.id === outputId ? (scope ? "组输出" : "预览输出") : block ? node.label : nodeLabel(node.id);
    let titleMoved = false;
    const title = cardButton(caption, block ? "enter-group" : "select", block ? "打开" + caption + "子画布" : caption, event => {
      if (event.detail && titleMoved) return;
      if (block) openGroup(node);
      else if (!terminal) {
        selectedNode = node.id;
        renderGraph();
      }
    });
    title.className = "card-title";
    if (!terminal && !block) title.setAttribute("aria-pressed", String(node.id === selectedNode));
    const ports = make("div");
    ports.className = "ports";
    if (node.id !== inputId) ports.append(port("in", inPort, !canConnectIn));
    if (node.id !== outputId) ports.append(port("out", outPort, !canConnectOut));
    card.append(title, ports);
    const actions = make("div");
    actions.className = "card-actions";
    if (block) {
      actions.append(make("span", node.nodes.length + " 个节点"), groupRenameButton(node));
    } else if (!terminal) {
      actions.append(
        cardButton("←", "left", "前移", () => moveNode(node.id, -1), !canMove(available, node.id, -1)),
        cardButton("→", "right", "后移", () => moveNode(node.id, +1), !canMove(available, node.id, +1)),
        cardButton("删除", "delete", "删除 " + caption, () => removeNode(node))
      );
    }
    title.onpointerdown = event => {
      if (event.button !== 0) return;
      const left = card.offsetLeft, top = card.offsetTop;
      const originX = event.clientX, originY = event.clientY;
      titleMoved = false;
      title.setPointerCapture(event.pointerId);
      title.onpointermove = move => {
        if (!titleMoved && Math.hypot(move.clientX - originX, move.clientY - originY) < 4) return;
        titleMoved = true;
        fitOnResize = false;
        const x = Math.round(left + (move.clientX - originX) / camera.scale);
        const y = Math.round(top + (move.clientY - originY) / camera.scale);
        if (terminal) (layout.terminalPositions ??= {})[node.id] = {x, y};
        else node.position = {x, y};
        card.style.left = x + "px";
        card.style.top = y + "px";
        drawLinks();
      };
      title.onlostpointercapture = () => { title.onpointermove = null; };
    };
    if (node.id !== outputId && canConnectOut && draft.edges.some(edge => edge.source === outPort)) {
      actions.append(cardButton("断线", "disconnect", "断开 " + caption + " 的输出", () => {
        draft.edges = draft.edges.filter(edge => edge.source !== outPort);
        changed();
      }));
    }
    card.append(actions);
    graphCanvas.append(card);
    graphCards.set(node.id, card);
  });
  const layer = document.createElementNS(svgNamespace, "g");
  graphLinks = projection.edges.map(({source, target, from: fromId, to: toId}) => {
    const from = graphCards.get(fromId).querySelector('[data-action="out"]');
    const to = graphCards.get(toId).querySelector('[data-action="in"]');
    const path = document.createElementNS(svgNamespace, "path");
    const flow = document.createElementNS(svgNamespace, "path");
    path.setAttribute("class", "graph-link");
    flow.setAttribute("class", "graph-link-flow");
    layer.append(path, flow);
    return {source, target, fromId, toId, from, to, path, flow};
  });
  linkSvg.replaceChildren(layer);
  if (fitOnResize) fitGraph();
  drawLinks();
  showGraphFlow();
  renderParameters();
  renderGroupTools();
  if (focusAction) {
    graphCards.get(focusNode)?.querySelector(`[data-action="${focusAction}"]`)?.focus({preventScroll: true});
  }
}

function renderParameters() {
  const node = draft.nodes.find(item => item.id === selectedNode);
  const order = chainOrder();
  const spare = node && order && !order.includes(node.id);
  el("board-algorithm").value = node?.algorithm ?? "";
  renderParameterForm(el("board-parameters"), el("board-node-title"), node, spare);
  renderParameterForm(el("graph-parameters"), el("graph-node-title"), node, spare);
  renderNodeTools(node);
  renderNodeStats(node);
}

function nodeLabel(id) {
  const node = draft.nodes.find(item => item.id === id);
  return node ? catalog.algorithms[node.algorithm].label : "";
}

function previewThrough(id) {
  previewNode = id;
  requestPreview(false, true);
  renderNodeTools(draft.nodes.find(node => node.id === selectedNode));
}

function renderNodeTools(node) {
  const tools = el("graph-node-tools");
  tools.replaceChildren();
  if (node) {
    const bypass = cardButton(node.bypass ? "启用" : "旁路", "bypass-node", "旁路当前节点", () => {
      node.bypass = !node.bypass;
      changed();
    });
    bypass.setAttribute("aria-pressed", String(Boolean(node.bypass)));
    const preview = cardButton("预览此节点", "preview-node", "预览处理到当前节点的板端输出",
      () => previewThrough(node.id), !chainOrder()?.includes(node.id));
    preview.setAttribute("aria-pressed", String(previewNode === node.id));
    tools.append(cardButton("复制", "duplicate", "复制当前节点及参数", () => duplicateNode(node)), bypass, preview);
  }
  if (previewNode || (appliedPreview?.target && appliedPreview.version === boardStatus?.cfg)) {
    tools.append(cardButton("恢复整图", "restore-full", "恢复完整节点图的板端输出", () => previewThrough(undefined)));
  }
}

function renderNodeStats(node = draft?.nodes.find(item => item.id === selectedNode)) {
  const box = el("graph-node-stats");
  const entries = [];
  if (node?.bypass) {
    entries.push("该节点设置为旁路");
  } else if (node && appliedPreview?.revision === revision && boardStatus?.cfg === appliedPreview.version &&
             boardStatus.plan && boardStatus.applied === appliedPreview.frame) {
    const pass = boardStatus.plan.passes.find(item => item.slots.some(slot => slot.nodes.includes(node.id)));
    if (pass) {
      const slot = pass.slots.find(item => item.nodes.includes(node.id));
      entries.push("第 " + pass.pass + " 遍 · " + slot.slot +
        (slot.nodes.length > 1 ? " · " + slot.nodes.length + " 个节点共用查表" : ""));
      const elapsed = activeTrace?.cfg === boardStatus.cfg && activeTrace["p" + pass.pass + "_us"];
      if (elapsed) entries.push("该遍实测 " + (elapsed / 1000).toFixed(2) + " ms · 帧 " + activeTrace.frame);
    } else if (appliedPreview.target) {
      entries.push("该节点在当前预览输出之后");
    }
  }
  for (const [index, text] of entries.entries()) {
    if (box.children[index]?.textContent === text) continue;
    const line = make("p", text);
    if (box.children[index]) box.children[index].replaceWith(line);
    else box.append(line);
  }
  while (box.children.length > entries.length) box.lastElementChild.remove();
}

function connectCatalogSearch() {
  const search = el("graph-search"), select = el("graph-algorithm"), add = el("graph-add");
  const algorithms = Object.entries(catalog.algorithms);
  const filter = () => {
    const term = search.value.trim().toLocaleLowerCase();
    const previous = select.value;
    const matches = algorithms.filter(([id, item]) =>
      id.includes(term) || item.label.toLocaleLowerCase().includes(term));
    select.replaceChildren(...matches.map(([id, item]) => new Option(item.label, id)));
    if (!matches.length) select.add(new Option("没有匹配的算法", ""));
    else if (matches.some(([id]) => id === previous)) select.value = previous;
    add.disabled = !matches.length;
  };
  search.oninput = filter;
  search.onkeydown = event => {
    if (event.key === "Enter" && !add.disabled) {
      event.preventDefault();
      add.click();
    }
  };
  filter();
}

function connectPresetSearch() {
  const search = el("graph-preset-search"), select = el("graph-preset");
  const filter = () => {
    const term = search.value.trim().toLocaleLowerCase();
    const previous = select.value;
    const matches = catalog.presets.filter(({id, label}) =>
      id.includes(term) || label.toLocaleLowerCase().includes(term));
    select.replaceChildren(new Option(matches.length ? "加载预设…" : "没有匹配的预设", ""),
      ...matches.map(({id, label}) => new Option(label, id)));
    select.disabled = !matches.length;
    if (matches.some(({id}) => id === previous)) select.value = previous;
  };
  const load = () => {
    const preset = catalog.presets.find(item => item.id === select.value);
    if (!preset) return;
    loadProject(preset.project);
    el("graph-name").value = preset.label;
    requestPreview(false, true);
  };
  search.oninput = filter;
  search.onkeydown = event => {
    if (event.key !== "Enter" || event.isComposing || select.disabled) return;
    event.preventDefault();
    if (!select.value) select.selectedIndex = 1;
    load();
  };
  select.onchange = load;
  filter();
}

function changeParameter(node, name, value) {
  if (node.params[name] === value) return;
  node.params[name] = value;
  for (const control of document.querySelectorAll("#board-parameters [data-param], #graph-parameters [data-param]")) {
    if (control.dataset.param === name && control.value !== String(value)) control.value = value;
  }
  requestPreview();
}

function renderParameterForm(form, title, node, spare) {
  form.replaceChildren();
  title.textContent = node ? catalog.algorithms[node.algorithm].label : "原视频";
  if (!node) {
    form.append(make("p", "选择一个算法开始调节。"));
    return;
  }
  if (spare) form.append(make("p", "备用节点 · 未接入当前处理链"));
  for (const [name, field] of Object.entries(catalog.algorithms[node.algorithm].params)) {
    const row = make("div");
    row.className = "parameter-field";
    const heading = make("div");
    heading.className = "parameter-heading";
    heading.append(make("span", field.label));
    row.append(heading);
    form.append(row);
    if (field.options) {
      const input = make("select");
      for (const [value, caption] of Object.entries(field.options)) input.add(new Option(caption, value));
      input.setAttribute("aria-label", field.label);
      input.dataset.param = name;
      input.value = node.params[name];
      input.oninput = () => changeParameter(node, name, input.value);
      heading.append(input);
      continue;
    }
    const slider = make("input");
    const number = make("input");
    slider.type = "range";
    number.type = "number";
    slider.setAttribute("aria-label", field.label);
    number.setAttribute("aria-label", field.label + "数值");
    for (const input of [number, slider]) {
      input.min = field.min;
      input.max = field.max;
      input.step = 1;
      input.dataset.param = name;
      input.value = node.params[name];
      input.oninput = () => {
        if (input.value && input.validity.valid) changeParameter(node, name, input.valueAsNumber);
      };
    }
    number.onchange = () => {
      if (number.value) {
        const value = Math.min(field.max, Math.max(field.min, Math.round(number.valueAsNumber)));
        changeParameter(node, name, value);
      }
      number.value = node.params[name];
    };
    heading.append(number);
    row.append(slider);
  }
}

function showPlan(container, plan) {
  const list = make("ol");
  for (const pass of plan.passes) {
    const stages = pass.slots.map(slot => slot.slot + " " + slot.operations.join(" → ")).join("  ·  ");
    list.append(make("li", pass.output_format + " · " + (stages || "原图旁路")));
  }
  container.replaceChildren(list);
  if (plan.model_us !== undefined) {
    container.append(make("p", "PL 处理估算 " + (plan.model_us / 1000).toFixed(2) + " ms"));
  }
}

async function compileDraft() {
  const submittedRevision = revision;
  const {plan} = await graphApi("/graph/compile", draft);
  if (revision === submittedRevision) {
    showPlan(el("graph-plan"), plan);
    graphFeedback.textContent = "编译完成";
  }
  return plan;
}

function previewStatus(message) {
  for (const element of [graphFeedback, el("board-preview-state")]) {
    if (element.textContent !== message) element.textContent = message;
  }
}

function processingNode({id, algorithm, params, bypass}) {
  return {id, algorithm, params, bypass};
}

function requestPreview(original = false, immediate = false) {
  const order = original ? [] : chainOrder();
  const target = order?.includes(previewNode) ? previewNode : undefined;
  if (order) previewNode = target;
  const effective = target ? order.slice(0, order.indexOf(target) + 1) : order;
  const byId = new Map(draft.nodes.map(node => [node.id, node]));
  const nodes = effective?.map(id => processingNode(byId.get(id)));
  const key = nodes && JSON.stringify([target, nodes]);
  if (!immediate && key && key === previewKey) return;
  previewKey = key;
  ++revision;
  showGraphFlow();
  renderNodeStats();
  queuedPreview = nodes && {
    revision, target, order: effective, original: nodes.length === 0, immediate,
    project: {version: draft.version, nodes: structuredClone(nodes), edges: chainEdges(nodes)},
  };
  if (immediate || !order) {
    clearTimeout(submitTimer);
    submitTimer = undefined;
  }
  if (!order) {
    previewStatus("请连完整 HDMI 输入到预览输出的链路。当前画面继续播放。");
    return;
  }
  const plan = el("graph-plan");
  const progress = queuedPreview.original ? "原视频旁路" : target ? "正在编译节点预览…" : "正在更新计划…";
  if (plan.textContent !== progress) plan.textContent = progress;
  previewStatus(queuedPreview.original ? "正在还原原视频…" :
    target ? "正在切换到“" + nodeLabel(target) + "”的板端输出…" : "正在更新预览…");
  schedulePreview();
}

function schedulePreview(delay) {
  if (!queuedPreview || submitTimer !== undefined || submitting || waitingForBoard) return;
  if (boardStatus?.paused || boardStatus?.fault) {
    previewStatus("板卡恢复后应用最新设置。");
    return;
  }
  const wait = queuedPreview.immediate ? 0 : Math.max(0, 60 - (performance.now() - lastSubmissionAt));
  submitTimer = setTimeout(() => {
    submitTimer = undefined;
    submitPreview();
  }, delay ?? wait);
}

async function submitPreview() {
  const request = queuedPreview;
  queuedPreview = undefined;
  submitting = true;
  lastSubmissionAt = performance.now();
  let retry = false;
  try {
    const {accepted, plan} = request.original
      ? await graphApi("/config", {mask: 0, threshold: boardStatus?.threshold ?? 72})
      : await graphApi("/graph/apply", request.project);
    pendingConfig = {...request, version: accepted};
    if (revision === request.revision) {
      if (plan) showPlan(el("graph-plan"), plan);
      previewStatus("配置 v" + accepted + " 等待板端首帧");
    }
  } catch (error) {
    if (revision === request.revision) {
      if (error.status === 409 || error.status === 503) {
        queuedPreview = request;
        retry = true;
        waitingForBoard = error.status === 503;
        if (waitingForBoard) previewStatus("等待板卡连接，连接后应用最新设置。");
      } else {
        previewStatus(error.message);
        if (!request.original) el("graph-plan").textContent = "调整节点或参数后重新预览。";
      }
    }
  } finally {
    submitting = false;
    if (retry) schedulePreview(75);
    else schedulePreview();
  }
}

function savedProjects() {
  return JSON.parse(localStorage.getItem(projectsKey) || "{}");
}

function refreshProjects() {
  const select = el("graph-saved");
  select.replaceChildren(new Option("选择工程…", ""));
  for (const name of Object.keys(savedProjects()).sort()) select.add(new Option(name, name));
  select.value = openedName;
  el("graph-open").disabled = !select.value;
}

function serialProject(snapshot) {
  const project = {version: catalog.version, nodes: snapshot.nodes, edges: snapshot.edges};
  if (snapshot.terminalPositions) project.terminalPositions = snapshot.terminalPositions;
  if (snapshot.groups.length) project.groups = savedGroups({...project, groups: snapshot.groups});
  return project;
}

async function saveProject(saveAs) {
  const name = saveAs || !openedName ? el("graph-name").value.trim() : openedName;
  if (!name) throw new Error("请填写工程名。");
  const snapshot = structuredClone(draft);
  await graphApi("/graph/compile", snapshot);
  const projects = new Map(Object.entries(savedProjects()));
  if (saveAs && projects.has(name)) throw new Error("已有同名工程，请输入新名称。");
  projects.set(name, serialProject(snapshot));
  localStorage.setItem(projectsKey, JSON.stringify(Object.fromEntries(projects)));
  el("graph-name").value = name;
  el("graph-file-name").textContent = openedName = name;
  graphFeedback.textContent = "已保存 " + name;
  refreshProjects();
}

function runGraphAction(action) {
  return async (...args) => {
    try {
      await action(...args);
    } catch (error) {
      graphFeedback.textContent = error.message;
    }
  };
}

function basicConfiguration(status) {
  const effects = basicEffects.filter(effect => status.mask & effect.bit);
  const nodes = effects.map(({algorithm}, index) => {
    const params = defaultParameters(algorithm);
    if (algorithm === "sobel") params.threshold = status.threshold;
    return {id: "n" + (index + 1), algorithm, params};
  });
  const slots = effects.map(({algorithm, slot}, index) => ({
    slot, nodes: [nodes[index].id], operations: [catalog.algorithms[algorithm].label],
  }));
  return {nodes, plan: slots.length ? {passes: [{pass: 1, output_format: "RGB565", slots}]} : null};
}

function showBasicConfiguration(status, basic) {
  // Readback replaces the working view without sending it back to the board.
  clearTimeout(submitTimer);
  submitTimer = queuedPreview = pendingConfig = undefined;
  const positions = new Map(draft.nodes.map(node => [node.algorithm, node.position]));
  for (const node of basic.nodes) {
    node.position = positions.get(node.algorithm);
  }
  el("graph-preset").value = "";
  loadProject({version: catalog.version, nodes: basic.nodes, terminalPositions: draft.terminalPositions});
  previewKey = JSON.stringify([null, basic.nodes.map(processingNode)]);
  appliedPreview = {revision, version: status.cfg, frame: status.applied, order: basic.nodes.map(node => node.id)};
  if (basic.plan) showPlan(el("graph-plan"), basic.plan);
  else el("graph-plan").textContent = "原视频旁路";
  const label = basic.nodes.length ? basic.nodes.map(node => nodeLabel(node.id)).join(" → ") : "原视频";
  previewStatus("板端配置 v" + status.cfg + " 已生效于帧 " + status.applied + " · " + label);
}

function showActive(status) {
  const panel = el("graph-active");
  if (!status) {
    panel.textContent = "板卡未连接";
    return;
  }
  const mode = status.graph ? status.passes + " 遍图计划" : status.mask === 0 ? "原视频旁路" : "基础配置";
  panel.replaceChildren(make("p", mode + " · 首帧 " + (status.applied || "—") +
    (status.host_width ? " · " + status.host_width + "×" + status.host_height : "")));
  if (status.plan) {
    const details = make("div");
    showPlan(details, status.plan);
    panel.append(details);
  }
  if (activeTrace?.cfg === status.cfg && status.plan) {
    const timings = ["第 1 遍 " + (activeTrace.p1_us / 1000).toFixed(2) + " ms"];
    if (activeTrace.passes === 2) timings.push("第 2 遍 " + (activeTrace.p2_us / 1000).toFixed(2) + " ms");
    panel.append(make("p", "帧 " + activeTrace.frame + " · " + timings.join(" · ")));
  }
}

function syncAppliedStatus(status, basic) {
  if (!draft || !status?.applied || submitting) return;
  const previous = lastAppliedStatus;
  const restarted = previous && (status.cfg < previous.cfg || status.applied < previous.applied ||
    status.capture < previous.capture || status.process < previous.process);
  const changed = !previous || restarted || status.cfg !== previous.cfg || status.applied !== previous.applied ||
                  status.graph !== previous.graph || status.mask !== previous.mask || status.threshold !== previous.threshold;
  if (restarted) {
    pendingConfig = appliedPreview = activeTrace = undefined;
  }
  if (pendingConfig && status.cfg < pendingConfig.version) return;
  lastAppliedStatus = status;
  let matches = false;
  if (pendingConfig) {
    matches = status.cfg === pendingConfig.version &&
      (pendingConfig.original ? !status.graph && status.mask === 0 : Boolean(status.graph));
    const refreshTools = pendingConfig.target || appliedPreview?.target;
    if (matches) {
      appliedPreview = {...pendingConfig, frame: status.applied};
    }
    if (revision === pendingConfig.revision) {
      const output = pendingConfig.target ? " · 预览到“" + nodeLabel(pendingConfig.target) + "”" :
        !status.graph && status.mask === 0 ? " · 原视频" : "";
      previewStatus(matches ? "板端配置 v" + status.cfg + " 已生效于帧 " + status.applied + output :
        "板端已切换到其他配置 v" + status.cfg + "。");
    }
    pendingConfig = undefined;
    if (refreshTools) renderNodeTools(draft.nodes.find(node => node.id === selectedNode));
  }
  if (changed && basic && !matches) showBasicConfiguration(status, basic);
}

async function updateBoardStatus(status) {
  const basic = catalog && status?.applied && !status.graph ? basicConfiguration(status) : null;
  boardStatus = basic ? {...status, plan: basic.plan} : status;
  syncAppliedStatus(boardStatus, basic);
  showActive(boardStatus);
  showGraphFlow();
  renderNodeStats();
  if (status) {
    waitingForBoard = false;
    schedulePreview();
  }
  if (!boardStatus?.plan) return;
  if (performance.now() - lastTraceAt < 2000) return;
  lastTraceAt = performance.now();
  try {
    activeTrace = await graphApi("/graph/trace");
    renderNodeStats();
  } catch (error) {
    el("graph-active").append(make("p", "DMA 记录：" + error.message));
  }
}

document.addEventListener("board-status", ({detail: status}) => updateBoardStatus(status));

runGraphAction(async () => {
  catalog = await graphApi("/graph/catalog");
  const algorithms = el("graph-algorithm");
  const boardAlgorithms = el("board-algorithm");
  for (const [id, capability] of Object.entries(catalog.algorithms)) {
    boardAlgorithms.add(new Option(capability.label, id));
  }
  connectCatalogSearch();
  boardAlgorithms.onchange = () => {
    if (!boardAlgorithms.value) return;
    const node = draft.nodes.find(item => item.algorithm === boardAlgorithms.value);
    if (node) {
      const group = groupForNode(node.id);
      if (group?.id !== visibleGroup) openGroup(group);
      selectedNode = node.id;
      renderGraph();
    } else {
      addAlgorithm(boardAlgorithms.value);
    }
  };
  connectPresetSearch();
  const blank = () => loadProject({version: catalog.version, nodes: []});
  const restoreOriginal = () => {
    el("graph-preset").value = "";
    algorithms.selectedIndex = 0;
    blank();
    requestPreview(true, true);
  };
  el("bypass").onclick = el("graph-bypass").onclick = el("graph-new").onclick = restoreOriginal;
  el("graph-add").onclick = () => addAlgorithm(algorithms.value);
  el("graph-compile").onclick = runGraphAction(compileDraft);
  el("graph-apply").onclick = () => previewThrough(undefined);
  el("graph-save").onclick = runGraphAction(() => saveProject(false));
  el("graph-save-as").onclick = runGraphAction(() => saveProject(true));
  el("graph-saved").onchange = event => { el("graph-open").disabled = !event.target.value; };
  el("graph-open").onclick = runGraphAction(() => {
    const name = el("graph-saved").value;
    loadProject(savedProjects()[name], name);
    el("graph-preset").value = "";
    requestPreview(false, true);
  });
  el("graph-export").onclick = runGraphAction(async () => {
    const snapshot = structuredClone(draft);
    await graphApi("/graph/compile", snapshot);
    const url = URL.createObjectURL(new Blob([JSON.stringify(serialProject(snapshot), null, 2)], {type: "application/json"}));
    const download = make("a");
    download.href = url;
    download.download = (openedName || el("graph-name").value.trim() || "visionforge") + ".json";
    download.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  el("graph-import").onchange = runGraphAction(async event => {
    const file = event.target.files[0];
    if (!file) return;
    const project = JSON.parse(await file.text());
    if (!Array.isArray(project?.nodes)) throw new Error("工程文件缺少节点。");
    await graphApi("/graph/compile", project);
    loadProject(project);
    el("graph-preset").value = "";
    el("graph-name").value = file.name.replace(/\.json$/i, "");
    event.target.value = "";
    requestPreview(false, true);
  });
  for (const form of [el("board-parameters"), el("graph-parameters")]) {
    form.onsubmit = event => event.preventDefault();
  }
  blank();
  refreshProjects();
  connectViewport();
  if (boardStatus) updateBoardStatus(boardStatus);
})();
