const THEME_KEY = "ohtoai-proxy-theme";

const els = {
  userChip: document.getElementById("user-chip"),
  userAvatar: document.getElementById("user-avatar"),
  userEmail: document.getElementById("user-email"),
  themeToggle: document.getElementById("theme-toggle"),
  statCount: document.getElementById("stat-count"),
  statSource: document.getElementById("stat-source"),
  statUpdated: document.getElementById("stat-updated"),
  kvNotice: document.getElementById("kv-notice"),
  errorNotice: document.getElementById("error-notice"),
  errorMessage: document.getElementById("error-message"),
  retryButton: document.getElementById("retry-button"),
  routeCount: document.getElementById("route-count"),
  search: document.getElementById("search"),
  resetButton: document.getElementById("reset-button"),
  addButton: document.getElementById("add-button"),
  routeList: document.getElementById("route-list"),
  loading: document.getElementById("loading"),
  emptyState: document.getElementById("empty-state"),
  emptyTitle: document.getElementById("empty-title"),
  emptyHint: document.getElementById("empty-hint"),
  dialog: document.getElementById("route-dialog"),
  dialogTitle: document.getElementById("route-dialog-title"),
  form: document.getElementById("route-form"),
  hostInput: document.getElementById("route-host"),
  originInput: document.getElementById("route-origin"),
  formError: document.getElementById("form-error"),
  dialogCancel: document.getElementById("dialog-cancel"),
  dialogSubmit: document.getElementById("dialog-submit"),
  toast: document.getElementById("toast"),
};

const state = {
  user: {},
  adminHost: "proxy.ohtoai.top",
  routes: {},
  defaults: {},
  source: "none",
  kvBound: false,
  kvError: false,
  updatedAt: null,
  filter: "",
  loaded: false,
  editingHost: null,
  saving: false,
  testResults: new Map(),
};

const rowRefs = new Map();
let toastTimer = null;

init();

function init() {
  bindEvents();
  load();
}

function bindEvents() {
  els.addButton.addEventListener("click", openAddDialog);
  els.resetButton.addEventListener("click", resetDefaults);
  els.retryButton.addEventListener("click", load);
  els.search.addEventListener("input", () => {
    state.filter = els.search.value.trim().toLowerCase();
    renderList();
  });
  els.routeList.addEventListener("click", handleRowAction);
  els.dialogCancel.addEventListener("click", () => els.dialog.close());
  els.form.addEventListener("submit", submitForm);
  els.dialog.addEventListener("close", () => {
    state.editingHost = null;
    hideFormError();
  });
  els.dialog.addEventListener("click", (event) => {
    if (event.target === els.dialog) els.dialog.close();
  });
  els.themeToggle.addEventListener("click", toggleTheme);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.closest("input, textarea, select") || target.isContentEditable)
    ) {
      return;
    }
    if (els.dialog.open) return;
    event.preventDefault();
    els.search.focus();
    els.search.select();
  });
}

async function api(path, options = {}) {
  const headers = { Accept: "application/json" };
  if (options.body) headers["Content-Type"] = "application/json";

  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // Non-JSON error bodies are reported below.
  }

  if (response.status === 401) {
    const loginUrl =
      payload && typeof payload.loginUrl === "string"
        ? payload.loginUrl
        : "/auth/login?return_to=%2Fadmin";
    location.href = loginUrl;
    const error = new Error("需要重新登录");
    error.redirecting = true;
    throw error;
  }

  if (!response.ok) {
    const error = new Error(
      payload && payload.error ? payload.error : `请求失败（HTTP ${response.status}）`,
    );
    error.status = response.status;
    error.payload = payload;
    throw error;
  }

  return payload;
}

async function load() {
  els.loading.hidden = false;
  els.errorNotice.hidden = true;
  try {
    const data = await api("/api/admin/routes");
    applyState(data);
    render();
  } catch (error) {
    if (error.redirecting) return;
    els.loading.hidden = true;
    els.errorMessage.textContent = error.message;
    els.errorNotice.hidden = false;
  }
}

function applyState(data) {
  state.user = data.user || {};
  state.adminHost = data.adminHost || "proxy.ohtoai.top";
  state.routes = { ...(data.routes || {}) };
  state.defaults = { ...(data.defaults || {}) };
  state.source = data.source || "none";
  state.kvBound = Boolean(data.kvBound);
  state.kvError = Boolean(data.kvError);
  state.updatedAt = data.updatedAt || null;
  state.loaded = true;
  state.testResults = new Map();
}

function render() {
  renderUser();
  renderMeta();
  renderList();
}

let userRenderToken = 0;

async function avatarUrlForEmail(email, size = 96) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) return "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `https://avatar.ohtoai.top/avatar/${hash}?s=${size}&d=identicon`;
}

async function renderUser() {
  const { email = "", name = "" } = state.user;
  const label = email || name;
  const token = ++userRenderToken;
  if (!label) {
    els.userChip.hidden = true;
    return;
  }
  els.userChip.hidden = false;
  const initial = (name || email).trim().charAt(0) || "?";
  els.userAvatar.textContent = initial;
  els.userEmail.textContent = email || name;
  els.userChip.title = name ? `${name} · ${email}` : email;
  const url = await avatarUrlForEmail(email);
  if (!url || token !== userRenderToken) return;
  const img = document.createElement("img");
  img.alt = "";
  img.width = 28;
  img.height = 28;
  img.referrerPolicy = "no-referrer";
  img.addEventListener("error", () => {
    if (token === userRenderToken) els.userAvatar.textContent = initial;
  }, { once: true });
  img.src = url;
  els.userAvatar.replaceChildren(img);
}

function renderMeta() {
  const total = Object.keys(state.routes).length;
  const sourceLabels = { kv: "KV 存储", env: "环境变量 ROUTES", none: "空" };

  els.statCount.textContent = String(total);
  els.statSource.textContent = sourceLabels[state.source] || state.source;
  els.statUpdated.textContent = state.updatedAt ? formatDate(state.updatedAt) : "—";
  els.statUpdated.title = state.updatedAt || "";

  els.kvNotice.hidden = state.kvBound;
  els.loading.hidden = state.loaded;
  els.errorNotice.hidden = true;

  els.resetButton.hidden = !(state.kvBound && state.source === "kv");
  els.addButton.disabled = !state.kvBound;
  els.addButton.title = state.kvBound ? "" : "未绑定 KV，无法在线保存";
}

function visibleEntries() {
  const entries = Object.entries(state.routes).sort(([a], [b]) => a.localeCompare(b));
  if (!state.filter) return entries;
  return entries.filter(
    ([host, origin]) =>
      host.toLowerCase().includes(state.filter) ||
      origin.toLowerCase().includes(state.filter),
  );
}

function renderList() {
  els.routeList.replaceChildren();
  rowRefs.clear();

  const entries = visibleEntries();
  const total = Object.keys(state.routes).length;
  els.routeCount.textContent = state.filter
    ? `${entries.length} / ${total} 条`
    : `${total} 条`;

  const showEmpty = state.loaded && entries.length === 0;
  els.emptyState.hidden = !showEmpty;
  if (showEmpty) {
    if (total === 0) {
      els.emptyTitle.textContent = "还没有配置任何路由";
      els.emptyHint.textContent = "点击右上角「新增路由」，添加第一个“域名 → 源站”映射。";
    } else {
      els.emptyTitle.textContent = "没有匹配的路由";
      els.emptyHint.textContent = `没有域名或源站包含“${state.filter}”。`;
    }
  }

  for (const [host, origin] of entries) {
    els.routeList.append(createRow(host, origin));
  }
}

function createRow(host, origin) {
  const row = document.createElement("article");
  row.className = "route-row";
  row.dataset.host = host;

  // Host
  const hostBox = document.createElement("div");
  hostBox.className = "route-host";
  const link = document.createElement("a");
  link.className = "host-link";
  link.href = `${location.protocol}//${host}/`;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.title = `打开 https://${host}/`;
  const icon = document.createElement("span");
  icon.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M9 7h8v8"/></svg>';
  link.append(document.createTextNode(host), icon);
  hostBox.append(link);

  // Origin
  const originBox = document.createElement("div");
  originBox.className = "route-origin";
  const originLine = document.createElement("div");
  originLine.className = "origin-line";
  const code = document.createElement("code");
  code.className = "origin-code";
  code.textContent = origin;
  const copyButton = document.createElement("button");
  copyButton.type = "button";
  copyButton.className = "mini-button";
  copyButton.dataset.action = "copy";
  copyButton.textContent = "复制";
  originLine.append(code, copyButton);

  const resultEl = document.createElement("span");
  resultEl.className = "test-result";
  resultEl.hidden = true;
  originBox.append(originLine, resultEl);

  // Actions
  const actions = document.createElement("div");
  actions.className = "route-actions";

  const testButton = miniButton("测试", "test");
  const editButton = miniButton("编辑", "edit");
  const deleteButton = miniButton("删除", "delete");
  deleteButton.classList.add("mini-danger");

  if (!state.kvBound) {
    for (const button of [editButton, deleteButton]) {
      button.disabled = true;
      button.title = "未绑定 KV，无法在线修改";
    }
  }
  actions.append(testButton, editButton, deleteButton);

  row.append(hostBox, originBox, actions);
  rowRefs.set(host, { resultEl, testButton, copyButton });
  renderTestResult(host);
  return row;
}

function miniButton(label, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "mini-button";
  button.dataset.action = action;
  button.textContent = label;
  return button;
}

function renderTestResult(host) {
  const ref = rowRefs.get(host);
  if (!ref) return;
  const result = state.testResults.get(host);
  const { resultEl, testButton } = ref;

  if (!result) {
    resultEl.hidden = true;
    resultEl.textContent = "";
    resultEl.className = "test-result";
    testButton.disabled = false;
    testButton.textContent = "测试";
    return;
  }

  if (result.pending) {
    resultEl.hidden = false;
    resultEl.className = "test-result";
    resultEl.textContent = "正在测试连通性…";
    testButton.disabled = true;
    testButton.textContent = "测试中";
    return;
  }

  testButton.disabled = false;
  testButton.textContent = "测试";
  resultEl.hidden = false;

  if (result.ok) {
    resultEl.className = "test-result is-ok";
    resultEl.textContent = `✓ HTTP ${result.status} · ${result.ms} ms`;
  } else if (result.status) {
    resultEl.className = "test-result is-bad";
    resultEl.textContent = `! HTTP ${result.status} · ${result.ms} ms`;
  } else {
    const reason =
      result.error === "timeout"
        ? "连接超时"
        : result.error === "unreachable"
          ? "无法连接"
          : result.error || "连接失败";
    resultEl.className = "test-result is-bad";
    resultEl.textContent = `✗ ${reason}`;
  }
}

function handleRowAction(event) {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const row = button.closest(".route-row");
  if (!row || !row.dataset.host) return;
  const host = row.dataset.host;
  const action = button.dataset.action;

  if (action === "test") testRoute(host);
  else if (action === "copy") copyOrigin(host);
  else if (action === "edit") openEditDialog(host);
  else if (action === "delete") deleteRoute(host);
}

async function testRoute(host) {
  if (state.testResults.get(host)?.pending) return;
  state.testResults.set(host, { pending: true });
  renderTestResult(host);
  try {
    const result = await api("/api/admin/test", {
      method: "POST",
      body: JSON.stringify({ host }),
    });
    state.testResults.set(host, result);
  } catch (error) {
    if (error.redirecting) return;
    state.testResults.set(host, {
      ok: false,
      status: 0,
      ms: 0,
      error: error.message,
    });
  }
  renderTestResult(host);
}

async function copyOrigin(host) {
  const origin = state.routes[host];
  if (!origin) return;
  try {
    await navigator.clipboard.writeText(origin);
    showToast(`已复制源站地址：${origin}`);
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = origin;
    textarea.setAttribute("readonly", "");
    textarea.className = "clipboard-helper";
    document.body.append(textarea);
    textarea.select();
    try {
      document.execCommand("copy");
      showToast(`已复制源站地址：${origin}`);
    } catch {
      showToast("复制失败，请手动选择源站地址", true);
    }
    textarea.remove();
  }
}

function openAddDialog() {
  if (!state.kvBound) {
    showToast("未绑定 KV，无法在线保存路由", true);
    return;
  }
  state.editingHost = null;
  els.dialogTitle.textContent = "新增路由";
  els.hostInput.value = "";
  els.originInput.value = "";
  els.hostInput.disabled = false;
  hideFormError();
  els.dialog.showModal();
  els.hostInput.focus();
}

function openEditDialog(host) {
  if (!state.kvBound) return;
  state.editingHost = host;
  els.dialogTitle.textContent = "编辑路由";
  els.hostInput.value = host;
  els.originInput.value = state.routes[host] || "";
  els.hostInput.disabled = false;
  hideFormError();
  els.dialog.showModal();
  els.originInput.focus();
  els.originInput.select();
}

async function submitForm(event) {
  event.preventDefault();
  if (state.saving) return;
  hideFormError();

  const host = els.hostInput.value.trim().toLowerCase();
  const origin = els.originInput.value.trim();
  const editingHost = state.editingHost;

  if (!host) return showFormError("请填写访问域名。");
  if (/[\s/:?#]/.test(host)) {
    return showFormError("域名只填写主机名，例如 cos.ohtoai.top（不要包含协议、端口或路径）。");
  }
  if (host === state.adminHost) {
    return showFormError("这是管理后台域名，不能配置为代理路由。");
  }
  if (!origin) return showFormError("请填写源站地址。");
  if (!/^https?:\/\//i.test(origin)) {
    return showFormError("源站地址需要以 http:// 或 https:// 开头。");
  }
  if (
    editingHost !== host &&
    Object.prototype.hasOwnProperty.call(state.routes, host)
  ) {
    return showFormError(
      editingHost === null
        ? "该域名已有路由，请直接编辑已有条目。"
        : "该域名已有其他路由，请先删除或使用其他域名。",
    );
  }

  const nextRoutes = { ...state.routes };
  if (editingHost !== null && editingHost !== host) {
    delete nextRoutes[editingHost];
  }
  nextRoutes[host] = origin;

  state.saving = true;
  els.dialogSubmit.disabled = true;
  els.dialogSubmit.textContent = "保存中…";

  try {
    const data = await api("/api/admin/routes", {
      method: "PUT",
      body: JSON.stringify({ routes: nextRoutes }),
    });
    applyState(data);
    render();
    els.dialog.close();
    showToast(editingHost === null ? "路由已添加" : "路由已更新");
  } catch (error) {
    if (error.redirecting) return;
    showFormError(error.message);
  } finally {
    state.saving = false;
    els.dialogSubmit.disabled = false;
    els.dialogSubmit.textContent = "保存";
  }
}

async function deleteRoute(host) {
  if (!state.kvBound) return;
  if (!window.confirm(`确定删除 ${host} 的路由？\n删除后访问该域名将返回 404。`)) return;

  const nextRoutes = { ...state.routes };
  delete nextRoutes[host];

  try {
    const data = await api("/api/admin/routes", {
      method: "PUT",
      body: JSON.stringify({ routes: nextRoutes }),
    });
    applyState(data);
    render();
    showToast(`已删除路由：${host}`);
  } catch (error) {
    if (error.redirecting) return;
    showToast(error.message, true);
  }
}

async function resetDefaults() {
  if (!state.kvBound) return;
  if (
    !window.confirm(
      "确定删除 KV 中的在线配置，并恢复为环境变量 ROUTES 中的默认路由吗？",
    )
  ) {
    return;
  }

  try {
    const data = await api("/api/admin/routes", { method: "DELETE" });
    applyState(data);
    render();
    showToast("已恢复为环境变量 ROUTES 中的默认配置");
  } catch (error) {
    if (error.redirecting) return;
    showToast(error.message, true);
  }
}

function showFormError(message) {
  els.formError.textContent = message;
  els.formError.hidden = false;
}

function hideFormError() {
  els.formError.hidden = true;
  els.formError.textContent = "";
}

function showToast(message, isError = false) {
  els.toast.textContent = message;
  els.toast.classList.toggle("is-error", Boolean(isError));
  els.toast.classList.add("is-visible");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.remove("is-visible");
  }, 2600);
}

function toggleTheme() {
  const next =
    document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // Ignore storage failures.
  }
  const meta = document.getElementById("theme-color");
  if (meta) meta.setAttribute("content", next === "light" ? "#f1f3f6" : "#07090c");
}

function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(5, 16).replace("T", " ");
  }
}
