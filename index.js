/* global cockpit */
(function () {
  "use strict";

  const PLUGIN_NAME = "usb-passthrough";
  const SELECTED_VM_KEY = "usb-passthrough:selected-vm";
  const POLL_INTERVAL_MS = 4000;

  function readManifestConfig() {
    try {
      const manifests = (window.cockpit && cockpit.manifests) || {};
      const manifest = manifests[PLUGIN_NAME] || {};
      return manifest.config && typeof manifest.config === "object" ? manifest.config : {};
    } catch (err) {
      return {};
    }
  }

  const pluginConfig = readManifestConfig();
  const HELPER = typeof pluginConfig.helper === "string" && pluginConfig.helper
    ? pluginConfig.helper
    : "/usr/lib/cockpit/cockpit-usb-passthrough";
  const CONFIG_PATH = typeof pluginConfig.configPath === "string" ? pluginConfig.configPath : "";
  const USE_SUPERUSER = pluginConfig.superuser !== false;

  const els = {
    refreshBtn: document.getElementById("refresh-btn"),
    errorBanner: document.getElementById("error-banner"),
    errorText: document.getElementById("error-text"),
    retryBtn: document.getElementById("retry-btn"),
    serviceBanner: document.getElementById("service-banner"),
    serviceText: document.getElementById("service-text"),
    serviceBtn: document.getElementById("service-btn"),
    vmNotice: document.getElementById("vm-notice"),
    controls: document.getElementById("controls"),
    vmSelect: document.getElementById("vm-select"),
    vmState: document.getElementById("vm-state"),
    summary: document.getElementById("summary"),
    loading: document.getElementById("loading"),
    emptyVms: document.getElementById("empty-vms"),
    devicesLoading: document.getElementById("devices-loading"),
    emptyDevices: document.getElementById("empty-devices"),
    deviceSection: document.getElementById("device-section"),
    deviceRows: document.getElementById("device-rows"),
    updatedAt: document.getElementById("updated-at"),
    message: document.getElementById("message"),
    fixedDialog: document.getElementById("fixed-dialog"),
    fixedDialogText: document.getElementById("fixed-dialog-text"),
  };

  const state = {
    vms: [],
    selectedVm: null,
    running: false,
    devices: [],
    autoDaemon: { available: false, active: false },
    busy: new Set(),
    loading: true,
    loaded: false,
    loadingDevices: false,
    error: null,
    message: null,
    lastUpdated: null,
  };

  let runningRefresh = null;
  let queuedRefreshOpts = null;
  let lastVmsSignature = null;
  let lastTableSignature = null;
  let messageTimer = null;
  let parentThemeObserver = null;

  // ------------------------------------------------------------------ 通用工具
  function setHidden(el, hidden) {
    el.hidden = Boolean(hidden);
  }

  function node(tag, className) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    return el;
  }

  function normalizeDaemon(value) {
    const obj = value && typeof value === "object" ? value : {};
    return { available: Boolean(obj.available), active: Boolean(obj.active) };
  }

  function describeError(err) {
    if (!err) return "未知错误";
    if (typeof err === "string") return err.trim() || "未知错误";
    if (typeof err.message === "string" && err.message.trim()) return err.message.trim();
    if (typeof err.problem === "string" && err.problem) return err.problem;
    try {
      const text = String(err);
      return text && text !== "[object Object]" ? text : "未知错误";
    } catch (e) {
      return "未知错误";
    }
  }

  function readSavedVm() {
    try {
      return localStorage.getItem(SELECTED_VM_KEY) || "";
    } catch (err) {
      return "";
    }
  }

  function saveSelectedVm(vm) {
    try {
      if (vm) localStorage.setItem(SELECTED_VM_KEY, vm);
    } catch (err) {
      /* 忽略隐私模式等场景下的 localStorage 错误 */
    }
  }

  // ------------------------------------------------------------------ 主题同步
  function systemPrefersDark() {
    return Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  }

  function syncTheme() {
    let dark = systemPrefersDark();
    try {
      if (window.parent && window.parent !== window && window.parent.document &&
          window.parent.document.documentElement) {
        const parentRoot = window.parent.document.documentElement;
        dark = parentRoot.classList.contains("pf-v6-theme-dark");
        if (!parentThemeObserver && window.MutationObserver) {
          parentThemeObserver = new MutationObserver(syncTheme);
          parentThemeObserver.observe(parentRoot, { attributes: true, attributeFilter: ["class"] });
        }
      }
    } catch (err) {
      dark = systemPrefersDark();
    }
    document.documentElement.classList.toggle("theme-dark", dark);
    document.documentElement.classList.toggle("theme-light", !dark);
  }

  // ------------------------------------------------------------------ 后端调用
  function callHelper(args) {
    const options = { err: "message" };
    if (USE_SUPERUSER) options.superuser = "try";
    if (CONFIG_PATH) options.environ = ["USB_PASSTHROUGH_CONFIG=" + CONFIG_PATH];
    return cockpit.spawn([HELPER].concat(args), options).then(
      function (out) {
        const text = typeof out === "string" ? out.trim() : "";
        try {
          return JSON.parse(text);
        } catch (err) {
          throw new Error(text || "后端助手没有返回有效数据");
        }
      },
      function (err) {
        throw new Error(describeError(err));
      }
    );
  }

  // ------------------------------------------------------------------ 数据刷新
  function reconcileSelection() {
    const names = state.vms.map(function (vm) { return vm.name; });
    if (state.selectedVm && names.indexOf(state.selectedVm) !== -1) return;
    const saved = readSavedVm();
    if (saved && names.indexOf(saved) !== -1) {
      state.selectedVm = saved;
      return;
    }
    const running = state.vms.find(function (vm) { return vm.running; });
    state.selectedVm = running ? running.name : (names.length ? names[0] : null);
  }

  async function doRefresh(opts) {
    if (opts.showLoading) {
      state.loadingDevices = true;
      render();
    }
    if (opts.spinner) {
      els.refreshBtn.classList.add("is-spinning");
      els.refreshBtn.disabled = true;
    }
    try {
      const vmsRes = await callHelper(["vms"]);
      if (!vmsRes.ok) throw new Error(vmsRes.msg || "读取虚拟机列表失败");
      state.vms = Array.isArray(vmsRes.vms) ? vmsRes.vms : [];
      if (vmsRes.autoDaemon) state.autoDaemon = normalizeDaemon(vmsRes.autoDaemon);

      const previousVm = state.selectedVm;
      reconcileSelection();
      if (state.selectedVm !== previousVm) {
        state.devices = [];
        state.running = false;
        lastTableSignature = null;
      }

      const targetVm = state.selectedVm;
      let devRes = null;
      if (targetVm) {
        devRes = await callHelper(["devices", "--vm", targetVm]);
        if (!devRes.ok) throw new Error(devRes.msg || "读取设备列表失败");
      }
      if (targetVm && state.selectedVm === targetVm && devRes && devRes.vm === targetVm) {
        state.running = Boolean(devRes.running);
        state.devices = Array.isArray(devRes.devices) ? devRes.devices : [];
        if (devRes.autoDaemon) state.autoDaemon = normalizeDaemon(devRes.autoDaemon);
      } else if (state.selectedVm === targetVm) {
        state.running = false;
        state.devices = [];
      }
      state.error = null;
      state.lastUpdated = new Date();
    } catch (err) {
      state.error = describeError(err);
    } finally {
      state.loading = false;
      state.loaded = true;
      if (!queuedRefreshOpts) state.loadingDevices = false;
      els.refreshBtn.classList.remove("is-spinning");
      els.refreshBtn.disabled = false;
      render();
    }
  }

  function mergeRefreshOpts(first, second) {
    if (!first) return second || {};
    if (!second) return first;
    return {
      spinner: Boolean(first.spinner || second.spinner),
      showLoading: Boolean(first.showLoading || second.showLoading),
    };
  }

  function refresh(opts) {
    const options = opts || {};
    if (runningRefresh) {
      queuedRefreshOpts = mergeRefreshOpts(queuedRefreshOpts, options);
      return runningRefresh;
    }
    runningRefresh = doRefresh(options).finally(function () {
      runningRefresh = null;
      if (queuedRefreshOpts) {
        const next = queuedRefreshOpts;
        queuedRefreshOpts = null;
        refresh(next);
      }
    });
    return runningRefresh;
  }

  // ------------------------------------------------------------------ 消息提示
  function renderMessage() {
    const msg = state.message;
    if (!msg) {
      setHidden(els.message, true);
      els.message.textContent = "";
      return;
    }
    els.message.className = "toast toast-" + msg.kind;
    els.message.textContent = msg.text;
    setHidden(els.message, false);
  }

  function showMessage(kind, text) {
    state.message = { kind: kind, text: text };
    if (messageTimer) clearTimeout(messageTimer);
    renderMessage();
    const duration = kind === "error" ? 8000 : kind === "warning" ? 7000 : 4500;
    messageTimer = setTimeout(function () {
      state.message = null;
      renderMessage();
    }, duration);
  }

  // ------------------------------------------------------------------ 渲染
  function renderControls() {
    const hasVms = state.vms.length > 0;
    setHidden(els.controls, !(state.loaded && hasVms));
    if (!hasVms) {
      setHidden(els.vmState, true);
      els.summary.textContent = "";
      return;
    }

    const vmsSig = state.vms.map(function (vm) {
      return vm.name + ":" + (vm.running ? "1" : "0");
    }).join("\n");
    if (vmsSig !== lastVmsSignature) {
      const options = document.createDocumentFragment();
      state.vms.forEach(function (vm) {
        const opt = document.createElement("option");
        opt.value = vm.name;
        opt.textContent = vm.running ? vm.name : vm.name + "（未运行）";
        options.appendChild(opt);
      });
      els.vmSelect.replaceChildren(options);
      lastVmsSignature = vmsSig;
    }
    if (state.selectedVm) els.vmSelect.value = state.selectedVm;

    const showInfo = Boolean(state.loaded && state.selectedVm && !state.loadingDevices);
    if (showInfo) {
      setHidden(els.vmState, false);
      els.vmState.textContent = state.running ? "运行中" : "未运行";
      els.vmState.className = "state-pill " + (state.running ? "is-running" : "is-stopped");

      const total = state.devices.length;
      const attached = state.devices.filter(function (d) { return d.attached; }).length;
      const auto = state.devices.filter(function (d) { return d.auto; }).length;
      let text = state.running
        ? total + " 个设备，" + attached + " 个已直通"
        : total + " 个设备";
      if (auto > 0) text += "，" + auto + " 条自动规则";
      els.summary.textContent = text;
    } else {
      setHidden(els.vmState, true);
      els.summary.textContent = "";
    }
  }

  function renderBanners() {
    setHidden(els.errorBanner, !state.error);
    els.errorText.textContent = state.error || "";
    els.retryBtn.disabled = Boolean(runningRefresh);

    const daemon = state.autoDaemon;
    const anyAuto = state.devices.some(function (d) { return d.auto; });
    let serviceText = "";
    let canStart = false;
    if (daemon.available && !daemon.active) {
      serviceText = "自动直通后台服务未运行，自动规则暂时不会生效。";
      canStart = true;
    } else if (!daemon.available && anyAuto) {
      serviceText = "未找到自动直通后台服务（usb-passthrough-cockpit-auto.service），自动规则暂时不会生效。";
    }
    setHidden(els.serviceBanner, !serviceText);
    els.serviceText.textContent = serviceText;
    setHidden(els.serviceBtn, !canStart);
    const serviceBusy = state.busy.has("service-start");
    els.serviceBtn.disabled = serviceBusy;
    els.serviceBtn.textContent = serviceBusy ? "正在启动…" : "启动服务";

    const showVmNotice = Boolean(
      state.loaded && !state.loadingDevices && state.vms.length > 0 &&
      state.selectedVm && !state.running && !state.error
    );
    setHidden(els.vmNotice, !showVmNotice);
  }

  function renderStates() {
    const hasVms = state.vms.length > 0;
    setHidden(els.loading, state.loaded);
    setHidden(els.emptyVms, !(state.loaded && !state.error && !hasVms));
    const showDevicesLoading = Boolean(state.loaded && state.loadingDevices && hasVms && state.selectedVm);
    setHidden(els.devicesLoading, !showDevicesLoading);
    const showEmptyDevices = Boolean(
      state.loaded && !state.loadingDevices && hasVms && state.selectedVm &&
      !state.error && state.devices.length === 0
    );
    setHidden(els.emptyDevices, !showEmptyDevices);
  }

  function tableSignature() {
    return JSON.stringify({
      vm: state.selectedVm,
      running: state.running,
      devices: state.devices.map(function (d) {
        return [d.id, d.name, d.bus, d.device, d.attached, d.fixed, d.auto];
      }),
      busy: Array.from(state.busy).sort(),
    });
  }

  function buildSwitch(options) {
    const wrapper = node("label", "switch");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.setAttribute("role", "switch");
    input.checked = Boolean(options.checked);
    input.disabled = Boolean(options.busy);
    input.setAttribute("aria-label", options.label);
    if (options.title) wrapper.title = options.title;

    const track = node("span", "track");
    track.appendChild(node("span", "thumb"));
    wrapper.appendChild(input);
    wrapper.appendChild(track);

    input.addEventListener("change", function () {
      options.onChange(input, input.checked);
    });
    return wrapper;
  }

  function buildRow(dev) {
    const tr = node("tr", "device-row" + (dev.attached ? " is-attached" : ""));

    const tdDevice = node("td", "col-device");
    const name = node("div", "device-name");
    name.textContent = dev.name || "未命名设备";
    const meta = node("div", "device-meta");
    const code = node("code");
    code.textContent = dev.id;
    const loc = node("span", "device-loc");
    loc.textContent = "总线 " + dev.bus + "，设备 " + dev.device;
    meta.appendChild(code);
    meta.appendChild(loc);
    tdDevice.appendChild(name);
    tdDevice.appendChild(meta);
    tr.appendChild(tdDevice);

    const tdStatus = node("td");
    const tag = node("span", "tag " + (dev.attached ? "tag-on" : "tag-off"));
    tag.textContent = dev.attached ? "已直通" : "在主机上";
    tdStatus.appendChild(tag);
    tr.appendChild(tdStatus);

    const tdAuto = node("td", "col-toggle");
    tdAuto.appendChild(buildSwitch({
      checked: dev.auto,
      busy: state.busy.has("auto:" + dev.id),
      label: "自动直通 " + dev.id,
      title: "插上这个设备就自动直通",
      onChange: function (input, checked) {
        onAutoChange(dev, input, checked);
      },
    }));
    tr.appendChild(tdAuto);

    const tdFixed = node("td", "col-toggle");
    tdFixed.appendChild(buildSwitch({
      checked: dev.fixed,
      busy: state.busy.has("fixed:" + dev.id),
      label: "固定直通 " + dev.id,
      title: "写入虚拟机持久配置，开机自动挂载",
      onChange: function (input, checked) {
        onFixedChange(dev, input, checked);
      },
    }));
    tr.appendChild(tdFixed);

    const tdAction = node("td", "col-action");
    const busy = state.busy.has("hotplug:" + dev.id);
    const btn = node("button", "btn btn-small " + (dev.attached ? "btn-danger" : "btn-primary"));
    btn.type = "button";
    btn.textContent = busy ? "处理中…" : (dev.attached ? "拔出" : "直通");
    btn.disabled = !state.running || busy;
    if (!state.running) btn.title = "虚拟机未运行时无法直通或拔出";
    btn.addEventListener("click", function () {
      onHotplug(dev);
    });
    tdAction.appendChild(btn);
    tr.appendChild(tdAction);

    return tr;
  }

  function renderDevices() {
    const showTable = Boolean(
      state.loaded && !state.loadingDevices && state.vms.length > 0 &&
      state.selectedVm && state.devices.length > 0
    );
    setHidden(els.deviceSection, !showTable);
    if (!showTable) {
      lastTableSignature = null;
      els.deviceRows.replaceChildren();
      return;
    }
    const signature = tableSignature();
    if (signature === lastTableSignature) return;
    lastTableSignature = signature;
    const rows = document.createDocumentFragment();
    state.devices.forEach(function (dev) {
      rows.appendChild(buildRow(dev));
    });
    els.deviceRows.replaceChildren(rows);
  }

  function renderFooter() {
    els.updatedAt.textContent = state.lastUpdated
      ? state.lastUpdated.toLocaleTimeString("zh-CN", { hour12: false })
      : "—";
  }

  function render() {
    renderControls();
    renderBanners();
    renderStates();
    renderDevices();
    renderFooter();
    renderMessage();
  }

  // ------------------------------------------------------------------ 操作处理
  function runAction(key, action, rollback) {
    if (state.busy.has(key)) return Promise.resolve(false);
    state.busy.add(key);
    render();
    let succeeded = false;
    return Promise.resolve()
      .then(action)
      .then(function () {
        succeeded = true;
      })
      .catch(function (err) {
        if (typeof rollback === "function") {
          try { rollback(err); } catch (e) { /* 忽略回滚异常 */ }
        }
        showMessage("error", describeError(err));
      })
      .finally(function () {
        state.busy.delete(key);
        render();
      })
      .then(function () {
        return succeeded;
      });
  }

  function onAutoChange(dev, input, checked) {
    const vm = state.selectedVm;
    const previous = dev.auto;
    dev.auto = checked;
    runAction("auto:" + dev.id, async function () {
      const res = await callHelper(["auto", "--vm", vm, "--id", dev.id, "--on", checked ? "1" : "0"]);
      if (res.autoDaemon) state.autoDaemon = normalizeDaemon(res.autoDaemon);
      if (!res.ok) throw new Error(res.msg || "设置自动直通失败");
      dev.auto = checked;
      let text = dev.id + "：" + (res.msg || (checked ? "自动直通已开启" : "自动直通已关闭"));
      if (res.serviceError) text += "（" + res.serviceError + "）";
      showMessage(res.serviceError ? "warning" : "success", text);
    }, function () {
      dev.auto = previous;
      input.checked = previous;
    });
  }

  function confirmFixed(dev, vm) {
    return new Promise(function (resolve) {
      els.fixedDialogText.textContent =
        "将「" + (dev.name || dev.id) + "」（" + dev.id + "）写进虚拟机「" + vm + "」的持久配置？";
      els.fixedDialog.returnValue = "";
      function onClose() {
        els.fixedDialog.removeEventListener("close", onClose);
        resolve(els.fixedDialog.returnValue === "confirm");
      }
      els.fixedDialog.addEventListener("close", onClose);
      try {
        els.fixedDialog.showModal();
      } catch (err) {
        els.fixedDialog.removeEventListener("close", onClose);
        resolve(false);
      }
    });
  }

  async function onFixedChange(dev, input, checked) {
    const vm = state.selectedVm;
    if (checked) {
      const confirmed = await confirmFixed(dev, vm);
      if (!confirmed) {
        input.checked = dev.fixed;
        return;
      }
    }
    const previous = dev.fixed;
    dev.fixed = checked;
    runAction("fixed:" + dev.id, async function () {
      const res = await callHelper(["fixed", "--vm", vm, "--id", dev.id, "--on", checked ? "1" : "0"]);
      if (!res.ok) throw new Error(res.msg || "修改固定直通失败");
      dev.fixed = checked;
      showMessage("success", dev.id + "：" + (res.msg || (checked ? "已加入固定直通" : "已移除固定直通")));
    }, function () {
      dev.fixed = previous;
      input.checked = previous;
    });
  }

  function onHotplug(dev) {
    const vm = state.selectedVm;
    const adding = !dev.attached;
    runAction("hotplug:" + dev.id, async function () {
      const res = await callHelper([adding ? "attach" : "detach", "--vm", vm, "--id", dev.id]);
      if (!res.ok) throw new Error(res.msg || (adding ? "直通失败" : "拔出失败"));
      showMessage("success", dev.id + "：" + (res.msg || (adding ? "已直通" : "已拔出")));
    }).then(function (ok) {
      if (ok) refresh();
    });
  }

  function onStartService() {
    runAction("service-start", async function () {
      const res = await callHelper(["service-start"]);
      if (res.autoDaemon) state.autoDaemon = normalizeDaemon(res.autoDaemon);
      if (!res.ok) throw new Error(res.msg || "启动后台服务失败");
      showMessage("success", res.msg || "后台自动直通服务已启动");
    });
  }

  function onVmChange() {
    const vm = els.vmSelect.value;
    if (!vm || vm === state.selectedVm) return;
    state.selectedVm = vm;
    saveSelectedVm(vm);
    state.devices = [];
    state.running = false;
    state.error = null;
    lastTableSignature = null;
    refresh({ showLoading: true });
  }

  // ------------------------------------------------------------------ 初始化
  function init() {
    syncTheme();
    if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").addEventListener) {
      window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", syncTheme);
    }
    els.refreshBtn.addEventListener("click", function () { refresh({ spinner: true }); });
    els.retryBtn.addEventListener("click", function () { refresh({ spinner: true }); });
    els.vmSelect.addEventListener("change", onVmChange);
    els.serviceBtn.addEventListener("click", onStartService);

    render();
    refresh();

    setInterval(function () {
      if (document.hidden || runningRefresh || state.busy.size > 0) return;
      if (els.fixedDialog.open) return;
      refresh();
    }, POLL_INTERVAL_MS);

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && !runningRefresh && state.busy.size === 0) refresh();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
