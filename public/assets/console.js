const state = {
  token: "",
  user: null,
  bindings: [],
  tasks: [],
  selectedBindingId: "",
  selectedTaskId: "",
};

const nodes = {
  loginPanel: document.getElementById("login-panel"),
  loginForm: document.getElementById("login-form"),
  loginError: document.getElementById("login-error"),
  console: document.getElementById("console"),
  userChip: document.getElementById("user-chip"),
  bindingList: document.getElementById("binding-list"),
  taskList: document.getElementById("task-list"),
  taskFilterLabel: document.getElementById("task-filter-label"),
  metricBindings: document.getElementById("metric-bindings"),
  metricTasks: document.getElementById("metric-tasks"),
  metricOpen: document.getElementById("metric-open"),
  refresh: document.getElementById("refresh"),
  detailEmpty: document.getElementById("detail-empty"),
  detailCard: document.getElementById("detail-card"),
  detailBinding: document.getElementById("detail-binding"),
  detailTitle: document.getElementById("detail-title"),
  detailStatus: document.getElementById("detail-status"),
  messages: document.getElementById("messages"),
  composeForm: document.getElementById("compose-form"),
  message: document.getElementById("message"),
  replyPreview: document.getElementById("reply-preview"),
};

nodes.loginForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const form = new FormData(nodes.loginForm);
  const token = String(form.get("token") ?? "").trim();
  if (!token) {
    nodes.loginError.textContent = "请输入访问令牌。";
    return;
  }
  void login(token);
});

nodes.refresh.addEventListener("click", () => {
  void loadConsole();
});

nodes.composeForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void sendMessage();
});

async function login(token) {
  state.token = token;
  nodes.loginError.textContent = "";
  try {
    const data = await api("/api/me");
    state.user = data.user;
    nodes.loginPanel.classList.add("hidden");
    nodes.console.classList.remove("hidden");
    await loadConsole();
  } catch (error) {
    state.token = "";
    nodes.loginError.textContent = error instanceof Error ? error.message : "登录失败。";
  }
}

async function loadConsole() {
  const [bindings, tasks] = await Promise.all([api("/api/bindings"), api("/api/tasks")]);
  state.bindings = bindings.bindings;
  state.tasks = tasks.tasks;
  if (!state.selectedBindingId && state.bindings.length) state.selectedBindingId = state.bindings[0].id;
  render();
}

async function sendMessage() {
  const text = nodes.message.value.trim();
  if (!text || !state.selectedBindingId) return;
  const result = await api(`/api/messages/${encodeURIComponent(state.selectedBindingId)}`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
  nodes.message.value = "";
  nodes.replyPreview.textContent = result.replyText;
  state.selectedTaskId = result.task.id;
  await loadConsole();
}

function render() {
  nodes.userChip.textContent = state.user ? `${state.user.name ?? state.user.id} · ${state.user.role === "admin" ? "管理员" : "用户"}` : "";
  nodes.metricBindings.textContent = String(state.bindings.length);
  nodes.metricTasks.textContent = String(state.tasks.length);
  nodes.metricOpen.textContent = String(state.tasks.filter((task) => task.status === "open").length);
  renderBindings();
  renderTasks();
  renderDetail();
}

function renderBindings() {
  nodes.bindingList.replaceChildren();
  for (const binding of state.bindings) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `binding-item${binding.id === state.selectedBindingId ? " active" : ""}`;
    button.append(textBlock(binding.name ?? binding.id, "strong"));
    button.append(textBlock(`${binding.targets.length} 个微信目标 · ${binding.enabled ? "启用" : "停用"}`, "span"));
    button.addEventListener("click", () => {
      state.selectedBindingId = binding.id;
      state.selectedTaskId = "";
      render();
    });
    nodes.bindingList.append(button);
  }
}

function renderTasks() {
  nodes.taskList.replaceChildren();
  const filtered = state.tasks.filter((task) => !state.selectedBindingId || task.bindingId === state.selectedBindingId);
  nodes.taskFilterLabel.textContent = state.selectedBindingId ? state.selectedBindingId : "全部";
  for (const task of filtered) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `task-item${task.id === state.selectedTaskId ? " active" : ""}`;
    button.append(textBlock(task.title, "strong"));
    button.append(textBlock(`${task.id} · ${task.status === "open" ? "开放" : "关闭"}`, "span"));
    button.addEventListener("click", () => {
      state.selectedTaskId = task.id;
      renderDetail();
    });
    nodes.taskList.append(button);
  }
}

function renderDetail() {
  const task = state.tasks.find((item) => item.id === state.selectedTaskId);
  nodes.detailEmpty.classList.toggle("hidden", Boolean(task));
  nodes.detailCard.classList.toggle("hidden", !task);
  if (!task) return;

  nodes.detailBinding.textContent = task.bindingId;
  nodes.detailTitle.textContent = task.title;
  nodes.detailStatus.textContent = task.status === "open" ? "开放" : "关闭";
  nodes.messages.replaceChildren();
  for (const message of task.messages) {
    const item = document.createElement("article");
    item.className = "message";
    const header = document.createElement("header");
    header.append(textBlock(`${message.direction === "inbound" ? "用户消息" : "任务事件"} · ${message.authorName ?? message.authorId ?? "system"}`, "span"));
    header.append(textBlock(formatTime(message.receivedAt), "span"));
    const body = document.createElement("pre");
    body.textContent = message.text;
    item.append(header, body);
    nodes.messages.append(item);
  }
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      authorization: `Bearer ${state.token}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `请求失败: ${res.status}`);
  return data;
}

function textBlock(text, tag) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", { hour12: false });
}
