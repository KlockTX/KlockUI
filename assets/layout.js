/* KlockUI 多视图外壳（2026-12-28）
 *
 * 参考 ai-studio-md3 的壳层结构：导航轨 + 顶栏 + 工作区 + 底状态栏。
 * 本文件只做「外壳交互」：视图切换、把既有弹窗停靠成整页视图、
 * 快捷参数读出条、分区折叠、命令面板、状态栏读数、模型页与设置页。
 * 所有生成 / 作品库 / 队列 / 链式 / 择优逻辑仍在 app.js，不复制业务。
 */
(() => {
  "use strict";

  if (window.__klockuiLayoutReady) return;
  const KUI = window.KUI;
  if (!KUI) return;
  const { h, debounce } = KUI;
  const DATA = window.KLOCK_DATA || {};
  const ICONS = DATA.ICONS || {};

  const STORE_RAIL = "klockui.layout.rail.v1";
  const STORE_SECTIONS = "klockui.layout.sections.v1";
  const STORE_THEME = "simplegen.theme.v1";

  const VIEWS = {
    studio: { label: "创作", icon: "sparkles", title: "创作", sub: "文生图 · 本地 ComfyUI" },
    gallery: { label: "作品库", icon: "gallery", title: "作品库", sub: "本机出图目录与收藏", dock: "gallery", dialog: "galleryDialog" },
    canvas: { label: "画布", icon: "frame", title: "画布", sub: "无损放大与细节补全", dock: "canvas", dialog: "upscaleDialog" },
    queue: { label: "队列", icon: "clock", title: "任务队列", sub: "生成任务排队与进度", dock: "queue", dialog: "queueDialog" },
    library: { label: "灵感库", icon: "palette", title: "灵感与标签", sub: "整套配方、正向/负面标签", dock: "library", dialog: "inspirationDialog" },
    models: { label: "模型", icon: "layers", title: "模型", sub: "底模、推荐参数与 LoRA" },
    workflows: { label: "工作流", icon: "repeat", title: "工作流", sub: "链式双模二采与择优对比", dock: "workflows" },
    compare: { label: "对比", icon: "compare", title: "画面对比", sub: "并排对比画面与参数差异", dock: "compare", dialog: "compareDialog" },
    settings: { label: "设置", icon: "sliders", title: "设置", sub: "外观、引擎与工作区" }
  };

  /* 既有弹窗 → 停靠视图；弹窗仍然是 app.js 里那个元素，只是换了宿主。 */
  const DIALOG_VIEWS = {
    galleryDialog: { view: "gallery", dock: "gallery" },
    upscaleDialog: { view: "canvas", dock: "canvas" },
    queueDialog: { view: "queue", dock: "queue" },
    inspirationDialog: { view: "library", dock: "library" },
    chainDialog: { view: "workflows", dock: "workflows", tab: "chain" },
    rankDialog: { view: "workflows", dock: "workflows", tab: "rank" },
    compareDialog: { view: "compare", dock: "compare" }
  };

  const QUALITY_LABELS = { gacha: "抽卡", draft: "速写", standard: "标准", fine: "精细", hires: "高清" };
  const THEME_LABELS = { light: "浅色", dark: "深色", auto: "跟随系统" };
  const THEME_ICONS = { light: "sun", dark: "moon", auto: "monitor" };

  const state = {
    view: null,
    docked: null,
    dockedView: null,
    workflowTab: "chain",
    openingView: null,
    navigating: false,
    programmaticClose: new Set(),
    anchors: new Map(),
    returnTimer: 0,
    quickSig: "",
    sections: readSections(),
    sectionButtons: new Map(),
    modelsSig: "",
    cmdItems: [],
    cmdIndex: 0,
    lastHtmlClass: "",
    lastThemeSig: "",
    lastMode: "",
    lastQueueSig: "",
    lastParamsSig: "",
    flashTimer: 0
  };

  let els = {};

  /* ------------------------------------------------------------- 小工具 */
  function icon(name, size = 18) {
    const body = ICONS[name] || ICONS.sparkles || "";
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
  }

  function hydrate(root = document) {
    root.querySelectorAll("[data-icon]").forEach((node) => {
      if (node.dataset.iconReady === "1") return;
      node.innerHTML = icon(node.dataset.icon, Number(node.dataset.size || 18));
      node.dataset.iconReady = "1";
    });
  }

  function byId(id) {
    return id ? document.getElementById(id) : null;
  }

  function actions() {
    return window.__klockui && window.__klockui.actions ? window.__klockui.actions : {};
  }

  function panelFor(view) {
    return document.querySelector(`.app-main > [data-view-panel="${view}"]`);
  }

  function dockHostFor(view) {
    const panel = panelFor(view);
    return panel ? panel.querySelector(".view-dock") : null;
  }

  function dialogFor(view, tab = state.workflowTab) {
    if (view === "workflows") return tab === "rank" ? "rankDialog" : "chainDialog";
    return VIEWS[view] && VIEWS[view].dialog ? VIEWS[view].dialog : null;
  }

  function readSections() {
    try {
      const raw = localStorage.getItem(STORE_SECTIONS);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeSections() {
    try {
      localStorage.setItem(STORE_SECTIONS, JSON.stringify(state.sections));
    } catch { /* 忽略存储不可用 */ }
  }

  function storedTheme() {
    try {
      const value = localStorage.getItem(STORE_THEME);
      return value === "light" || value === "dark" || value === "auto" ? value : "auto";
    } catch {
      return "auto";
    }
  }

  /* --------------------------------------------------------------- 初始化 */
  function init() {
    els = {
      shell: byId("appShell"),
      navRail: byId("navRail"),
      navItems: byId("navItems"),
      railToggle: byId("railToggle"),
      railThemeBtn: byId("railThemeBtn"),
      railThemeIcon: byId("railThemeIcon"),
      railThemeLabel: byId("railThemeLabel"),
      navQueueBadge: byId("navQueueBadge"),
      topbarTitle: byId("topbarTitle"),
      topbarSub: byId("topbarSub"),
      cmdOpen: byId("cmdOpen"),
      cmdDialog: byId("cmdDialog"),
      cmdInput: byId("cmdInput"),
      cmdList: byId("cmdList"),
      quickParams: byId("quickParams"),
      modelsViewBody: byId("modelsViewBody"),
      modelsViewSub: byId("modelsViewSub"),
      modelsRefreshBtn: byId("modelsRefreshBtn"),
      settingsThemeGroup: byId("settingsThemeGroup"),
      settingsEngineText: byId("settingsEngineText"),
      settingsRecheck: byId("settingsRecheck"),
      settingsRefreshModels: byId("settingsRefreshModels"),
      settingsOpenOutput: byId("settingsOpenOutput"),
      settingsResetSections: byId("settingsResetSections"),
      settingsClearHistory: byId("settingsClearHistory"),
      settingsOpenHelp: byId("settingsOpenHelp"),
      canvasEmpty: byId("canvasEmpty"),
      compareEmpty: byId("compareEmpty"),
      sbDot: byId("sbDot"),
      sbEngineText: byId("sbEngineText"),
      sbModel: byId("sbModel"),
      sbParams: byId("sbParams"),
      sbQueue: byId("sbQueue"),
      workflowTabs: byId("workflowTabs")
    };
    if (!els.shell || !els.navItems) return;

    setupAnchors();
    hydrate();
    bindRail();
    bindTopbar();
    bindDockObservers();
    bindWorkflowTabs();
    bindViewEmptyButtons();
    bindQuickParams();
    bindSections();
    bindCommandPalette();
    bindSettings();
    bindModels();
    restoreRail();
    syncThemeUI();
    updateStatus();
    setInterval(updateStatus, 1000);

    const initial = initialViewFromHash();
    navigate(initial, { initial: true });

    window.addEventListener("hashchange", () => {
      const view = initialViewFromHash();
      if (view && view !== state.view) navigate(view);
    });
    window.addEventListener("resize", debounce(() => { refreshQuickParams(); }, 160));

    window.__klockuiLayoutReady = true;
    window.__klockui_layout = {
      views: Object.keys(VIEWS),
      navigate,
      currentView: () => state.view,
      dockedDialog: () => (state.docked ? state.docked.id : null),
      openDialog: () => (els.cmdDialog ? els.cmdDialog.open : false),
      _debug: () => ({
        view: state.view,
        docked: state.docked ? state.docked.id : null,
        flags: Array.from(state.programmaticClose).map((node) => node.id),
        timer: Boolean(state.returnTimer),
        tab: state.workflowTab
      })
    };
  }

  function initialViewFromHash() {
    const raw = String(location.hash || "").replace(/^#\/?/, "");
    if (raw && Object.prototype.hasOwnProperty.call(VIEWS, raw)) return raw;
    return "studio";
  }

  /* ------------------------------------------------------- 弹窗锚点与观察 */
  function setupAnchors() {
    Object.keys(DIALOG_VIEWS).forEach((id) => {
      const dialog = byId(id);
      if (!dialog || !dialog.parentNode) return;
      const anchor = document.createComment(`layout-anchor:${id}`);
      dialog.parentNode.insertBefore(anchor, dialog);
      state.anchors.set(id, anchor);
    });
  }

  function restoreDialog(dialog) {
    const anchor = state.anchors.get(dialog.id);
    if (anchor && anchor.parentNode) {
      anchor.after(dialog);
    } else if (dialog.parentNode !== document.body) {
      document.body.appendChild(dialog);
    }
  }

  function bindDockObservers() {
    Object.keys(DIALOG_VIEWS).forEach((id) => {
      const dialog = byId(id);
      if (!dialog) return;
      const observer = new MutationObserver(() => onDialogOpenChange(dialog));
      observer.observe(dialog, { attributes: true, attributeFilter: ["open"] });
    });
  }

  function onDialogOpenChange(dialog) {
    const meta = DIALOG_VIEWS[dialog.id];
    if (!meta) return;
    if (dialog.open) {
      if (meta.tab && state.workflowTab !== meta.tab) setWorkflowTabUI(meta.tab);
      if (state.docked && state.docked !== dialog) closeAndUndock(state.docked);
      if (state.view !== meta.view) {
        navigate(meta.view, { skipEnsure: true, fromDialog: dialog.id });
      }
      if (!document.contains(dialog)) return;
      dockDialog(dialog, meta.view);
    } else {
      if (state.docked === dialog) {
        const wasProgrammatic = state.programmaticClose.delete(dialog);
        dialog.classList.remove("is-docked");
        restoreDialog(dialog);
        state.docked = null;
        state.dockedView = null;
        if (!wasProgrammatic && state.view === meta.view) scheduleReturnToStudio(meta.view);
      } else {
        state.programmaticClose.delete(dialog);
      }
    }
  }

  function scheduleReturnToStudio(fromView) {
    clearTimeout(state.returnTimer);
    state.returnTimer = setTimeout(() => {
      if (!state.docked && state.view === fromView) navigate("studio");
    }, 70);
  }

  function closeAndUndock(dialog) {
    if (!dialog) return;
    if (dialog.open) state.programmaticClose.add(dialog);
    dialog.classList.remove("is-docked");
    restoreDialog(dialog);
    if (dialog.open) dialog.open = false;
    if (state.docked === dialog) {
      state.docked = null;
      state.dockedView = null;
    }
  }

  function dockDialog(dialog, view) {
    const host = dockHostFor(view);
    if (!host) return;
    if (state.docked && state.docked !== dialog) closeAndUndock(state.docked);
    host.hidden = false;
    hideEmpty(view);
    dialog.classList.add("is-docked");
    if (dialog.parentNode !== host) host.appendChild(dialog);
    state.docked = dialog;
    state.dockedView = view;
  }

  /* ----------------------------------------------------------- 视图内容 */
  function openAction(view) {
    const A = actions();
    switch (view) {
      case "gallery": return A.openGallery;
      case "canvas": return A.openUpscale;
      case "queue": return A.openQueue;
      case "library": return A.openInspiration;
      case "compare": return A.openCompare;
      case "workflows": return state.workflowTab === "rank" ? A.openRank : A.openChain;
      default: return null;
    }
  }

  function ensureViewContent(view) {
    if (!VIEWS[view] || !VIEWS[view].dock) return;
    const dialogId = dialogFor(view);
    const dialog = byId(dialogId);
    if (!dialog) return;
    if (dialog.open && state.docked === dialog) {
      hideEmpty(view);
      return;
    }
    // 画布：当前没有成图时直接展示空态，不调用 openUpscale（否则会弹一条重复的提示条）。
    if (view === "canvas") {
      const result = byId("result");
      const frame = byId("canvasFrame");
      const hasCurrent = Boolean(result && result.getAttribute("src") && frame && !frame.hidden);
      if (!hasCurrent) {
        showEmpty(view, true);
        return;
      }
    }
    if (state.openingView === view) return;
    state.openingView = view;
    try {
      const action = openAction(view);
      if (typeof action === "function") action();
    } catch (err) {
      console.warn("[layout] 打开视图内容失败", view, err);
    } finally {
      state.openingView = null;
    }
    if (dialog.open) {
      if (state.docked && state.docked !== dialog) closeAndUndock(state.docked);
      if (state.view === view) dockDialog(dialog, view);
    } else if (view === "canvas" || view === "compare") {
      showEmpty(view, true);
    }
  }

  function showEmpty(view, on) {
    const empty = view === "canvas" ? els.canvasEmpty : view === "compare" ? els.compareEmpty : null;
    const host = dockHostFor(view);
    if (!empty) return;
    empty.hidden = !on;
    if (host) host.hidden = Boolean(on);
  }

  function hideEmpty(view) {
    const empty = view === "canvas" ? els.canvasEmpty : view === "compare" ? els.compareEmpty : null;
    if (empty) empty.hidden = true;
  }

  function navigate(view, opts = {}) {
    if (!VIEWS[view]) view = "studio";
    if (opts.tab) setWorkflowTabUI(opts.tab);
    const same = view === state.view;
    if (same && !opts.force) {
      if (opts.skipEnsure) return false;
      if (VIEWS[view].dock) {
        const dialogId = dialogFor(view);
        const dialog = byId(dialogId);
        if (dialog && dialog.open && state.docked === dialog) {
          const action = openAction(view);
          if (typeof action === "function") action();
          return true;
        }
        ensureViewContent(view);
      }
      return false;
    }
    if (state.docked) closeAndUndock(state.docked);
    state.view = view;
    showPanel(view);
    if (VIEWS[view].dock && !opts.skipEnsure) ensureViewContent(view);
    if (view === "models") renderModels();
    if (view === "settings") syncSettings();
    return true;
  }

  function showPanel(view) {
    document.querySelectorAll(".app-main > [data-view-panel]").forEach((panel) => {
      const active = panel.dataset.viewPanel === view;
      panel.hidden = !active;
      panel.classList.toggle("is-active", active);
    });
    document.body.dataset.view = view;
    syncRail(view);
    syncTopbar(view);
    document.title = view === "studio" ? "KlockUI · 本地画室" : `KlockUI · ${VIEWS[view].label}`;
    window.scrollTo({ top: 0 });
  }

  function syncRail(view) {
    els.navItems.querySelectorAll(".nav-rail-item").forEach((item) => {
      const active = item.dataset.view === view;
      item.classList.toggle("is-active", active);
      if (active) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    });
  }

  function studioSubtitle() {
    const mode = document.body.dataset.mode === "img2img" ? "图生图" : "文生图";
    return `${mode} · 本地 ComfyUI`;
  }

  function syncTopbar(view) {
    if (!els.topbarTitle || !els.topbarSub) return;
    els.topbarTitle.textContent = VIEWS[view].title;
    els.topbarSub.textContent = view === "studio" ? studioSubtitle() : VIEWS[view].sub;
  }

  /* ------------------------------------------------------------- 导航轨 */
  function bindRail() {
    els.navItems.addEventListener("click", (event) => {
      const item = event.target instanceof Element ? event.target.closest(".nav-rail-item") : null;
      if (!item) return;
      navigate(item.dataset.view);
    });

    if (els.railToggle) {
      els.railToggle.addEventListener("click", () => {
        const expanded = !els.shell.classList.contains("rail-expanded");
        applyRailExpanded(expanded, { persist: true });
      });
    }

    if (els.railThemeBtn) {
      els.railThemeBtn.addEventListener("click", cycleTheme);
    }
  }

  function applyRailExpanded(expanded, { persist = false } = {}) {
    els.shell.classList.toggle("rail-expanded", expanded);
    if (els.railToggle) {
      els.railToggle.setAttribute("aria-expanded", String(expanded));
      els.railToggle.title = expanded ? "收起导航栏" : "展开导航栏";
      els.railToggle.setAttribute("aria-label", expanded ? "收起导航栏" : "展开导航栏");
    }
    if (persist) {
      try { localStorage.setItem(STORE_RAIL, expanded ? "expanded" : "collapsed"); } catch { /* ignore */ }
    }
  }

  function restoreRail() {
    let expanded = false;
    try { expanded = localStorage.getItem(STORE_RAIL) === "expanded"; } catch { /* ignore */ }
    applyRailExpanded(expanded, { persist: false });
  }

  function cycleTheme() {
    const current = storedTheme();
    const next = current === "light" ? "dark" : current === "dark" ? "auto" : "light";
    const option = document.querySelector(`#themeMenu .theme-option[data-theme-value="${next}"]`);
    if (option) option.click();
    syncThemeUI();
  }

  function themeSignature() {
    return `${storedTheme()}|${document.documentElement.className}`;
  }

  function syncThemeUI() {
    const current = storedTheme();
    if (els.railThemeIcon) {
      const name = THEME_ICONS[current] || "monitor";
      if (els.railThemeIcon.dataset.icon !== name || els.railThemeIcon.dataset.iconReady !== "1") {
        els.railThemeIcon.dataset.icon = name;
        els.railThemeIcon.innerHTML = icon(name, 20);
        els.railThemeIcon.dataset.iconReady = "1";
      }
    }
    if (els.railThemeLabel) els.railThemeLabel.textContent = THEME_LABELS[current] || "跟随系统";
    if (els.railThemeBtn) {
      els.railThemeBtn.title = `外观：${THEME_LABELS[current] || "跟随系统"}（点击切换）`;
      els.railThemeBtn.setAttribute("aria-label", `外观：${THEME_LABELS[current] || "跟随系统"}，点击切换`);
    }
    if (els.settingsThemeGroup) {
      els.settingsThemeGroup.querySelectorAll("[data-theme-set]").forEach((btn) => {
        const active = btn.dataset.themeSet === current;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-pressed", String(active));
      });
    }
    state.lastHtmlClass = document.documentElement.className;
    state.lastThemeSig = themeSignature();
  }

  /* ------------------------------------------------------------- 顶栏/命令 */
  function bindTopbar() {
    if (els.cmdOpen) els.cmdOpen.addEventListener("click", () => openCommandPalette());
    // 从顶栏外观菜单切换时也立刻同步设置页/导航轨的选中态。
    const themeMenu = byId("themeMenu");
    if (themeMenu) {
      themeMenu.addEventListener("click", (event) => {
        if (event.target instanceof Element && event.target.closest(".theme-option")) {
          setTimeout(syncThemeUI, 0);
        }
      });
    }
  }

  /* ----------------------------------------------------------- 工作流标签 */
  function bindWorkflowTabs() {
    if (!els.workflowTabs) return;
    els.workflowTabs.addEventListener("click", (event) => {
      const tab = event.target instanceof Element ? event.target.closest("[data-workflow-tab]") : null;
      if (!tab) return;
      const value = tab.dataset.workflowTab === "rank" ? "rank" : "chain";
      if (state.view !== "workflows") {
        navigate("workflows", { tab: value });
        return;
      }
      if (state.workflowTab === value) return;
      setWorkflowTabUI(value);
      if (state.docked) closeAndUndock(state.docked);
      ensureViewContent("workflows");
    });
  }

  function setWorkflowTabUI(tab) {
    state.workflowTab = tab === "rank" ? "rank" : "chain";
    if (!els.workflowTabs) return;
    els.workflowTabs.querySelectorAll("[data-workflow-tab]").forEach((btn) => {
      const active = btn.dataset.workflowTab === state.workflowTab;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    });
  }

  function bindViewEmptyButtons() {
    document.querySelectorAll(".view-empty [data-goto]").forEach((btn) => {
      btn.addEventListener("click", () => navigate(btn.dataset.goto));
    });
  }

  /* ----------------------------------------------------------- 快捷参数条 */
  const QUICK_DEFS = [
    {
      key: "mode",
      icon: "sparkles",
      label: "模式",
      target: () => document.querySelector(".side-top"),
      title: "跳到生成模式"
    },
    {
      key: "ratio",
      icon: "frame",
      label: "比例",
      target: () => byId("ratioGrid"),
      title: "跳到画面比例"
    },
    {
      key: "quality",
      icon: "checks",
      label: "画质",
      target: () => byId("qualityGroup"),
      title: "跳到画质档位"
    },
    {
      key: "steps",
      icon: "sliders",
      label: "步数",
      target: () => (byId("steps") ? byId("steps").closest(".slider-field") : null),
      title: "跳到采样步数"
    },
    {
      key: "cfg",
      icon: "sliders",
      label: "强度",
      target: () => (byId("cfg") ? byId("cfg").closest(".slider-field") : null),
      title: "跳到提示词强度"
    },
    {
      key: "sampler",
      icon: "repeat",
      label: "采样",
      target: () => byId("sampler"),
      title: "跳到采样器与调度器"
    },
    {
      key: "seed",
      icon: "dice",
      label: "种子",
      target: () => (byId("seedLock") ? byId("seedLock").closest(".sub-block") : null),
      title: "跳到种子设置"
    }
  ];

  function readQuickValues() {
    const ratioLabel = document.querySelector("#ratioGrid .ratio-tile.is-selected .ratio-label");
    const mode = byId("modeGroup") && byId("modeGroup").value === "img2img" ? "图生图" : "文生图";
    const qualityRaw = byId("qualityGroup") ? byId("qualityGroup").value : "standard";
    const quality = QUALITY_LABELS[qualityRaw] || "标准";
    const steps = byId("stepsOut") ? String(byId("stepsOut").textContent || "").trim() : "—";
    const cfg = byId("cfgOut") ? String(byId("cfgOut").textContent || "").trim() : "—";
    const sampler = byId("sampler") ? String(byId("sampler").value || "") : "—";
    const scheduler = byId("scheduler") ? String(byId("scheduler").value || "") : "";
    const locked = Boolean(byId("seedLock") && byId("seedLock").checked);
    const seed = locked ? String(byId("seed") ? byId("seed").value : "—") : "随机";
    return {
      mode,
      ratio: ratioLabel ? String(ratioLabel.textContent || "").trim() : "1:1",
      quality,
      steps,
      cfg,
      sampler,
      scheduler,
      seed
    };
  }

  function refreshQuickParams() {
    if (!els.quickParams) return;
    const values = readQuickValues();
    const text = {
      mode: values.mode,
      ratio: values.ratio,
      quality: values.quality,
      steps: `${values.steps} 步`,
      cfg: values.cfg,
      sampler: values.sampler,
      seed: values.seed
    };
    const sig = QUICK_DEFS.map((def) => `${def.key}:${text[def.key]}`).join("|");
    if (sig === state.quickSig) return;
    state.quickSig = sig;
    const frag = document.createDocumentFragment();
    QUICK_DEFS.forEach((def) => {
      const btn = h("button", {
        class: "quick-param",
        type: "button",
        title: def.title,
        dataset: { quick: def.key },
        on: { click: () => revealQuickTarget(def) }
      });
      btn.innerHTML = `
        <span class="quick-param__icon">${icon(def.icon, 13)}</span>
        <span class="quick-param__label">${def.label}</span>
        <strong>${escapeText(text[def.key])}</strong>
      `;
      if (def.key === "sampler" && values.scheduler) btn.title = `${def.title} · 当前 ${values.sampler} · ${values.scheduler}`;
      frag.appendChild(btn);
    });
    els.quickParams.replaceChildren(frag);
  }

  function escapeText(value) {
    const div = document.createElement("div");
    div.textContent = String(value == null ? "" : value);
    return div.innerHTML;
  }

  function bindQuickParams() {
    refreshQuickParams();
    const schedule = debounce(() => {
      if (state.view === "studio") refreshQuickParams();
    }, 80);
    ["change", "input", "click"].forEach((evt) => {
      document.addEventListener(evt, schedule, true);
    });
    const studio = panelFor("studio");
    if (studio) {
      const observer = new MutationObserver(debounce(() => {
        if (state.view === "studio") refreshQuickParams();
      }, 120));
      observer.observe(studio, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "value"] });
    }
  }

  function ensureMobileSection(node) {
    if (window.innerWidth > 960) return;
    const studio = panelFor("studio");
    if (!studio) return;
    let target = "";
    if (node.closest("#promptCard, #refBlock")) target = "prompt";
    else if (node.closest(".spec-card, #paramCard, .enhance-card, .side-top")) target = "params";
    else if (node.closest("#stage")) target = "canvas";
    if (!target) return;
    if (studio.dataset.mobileView === target) return;
    const btn = studio.querySelector(`.mobile-view[data-mobile-target="${target}"]`);
    if (btn) btn.click();
  }

  function revealQuickTarget(def) {
    const node = def.target();
    if (!node) return;
    // 从画面页点参数芯片：先切回对应分区，保证目标可见。
    const card = node.closest("#promptCard, #refBlock, .spec-card");
    if (card && card.classList.contains("is-collapsed")) {
      const key = cardSectionKey(card);
      if (key) setCardCollapsed(card, key, false, { persist: true });
    }
    const paramCard = node.closest("#paramCard");
    if (paramCard && paramCard.classList.contains("is-folded")) {
      const fold = byId("paramFold");
      if (fold) fold.click();
    }
    const details = node.closest("details");
    if (details && !details.open) details.open = true;
    ensureMobileSection(node);
    requestAnimationFrame(() => {
      node.scrollIntoView({ behavior: "smooth", block: "center" });
      node.classList.remove("k-flash");
      // 强制重排再播放高亮，连续点击同一芯片也有反馈。
      void node.offsetWidth;
      node.classList.add("k-flash");
      clearTimeout(state.flashTimer);
      state.flashTimer = setTimeout(() => node.classList.remove("k-flash"), 1200);
    });
  }

  /* ----------------------------------------------------------- 分区折叠 */
  const SECTION_DEFS = [
    {
      key: "promptCard",
      label: "画面描述",
      card: () => byId("promptCard"),
      mount: (card) => card.querySelector(".card-head .card-tools")
    },
    {
      key: "refBlock",
      label: "参考图",
      card: () => byId("refBlock"),
      mount: (card) => card.querySelector(".side-card-head")
    },
    {
      key: "specCard",
      label: "输出规格",
      card: () => document.querySelector(".spec-card"),
      mount: (card) => card.querySelector(".side-card-head")
    }
  ];

  function cardSectionKey(card) {
    if (card.id === "promptCard") return "promptCard";
    if (card.id === "refBlock") return "refBlock";
    if (card.classList.contains("spec-card")) return "specCard";
    return "";
  }

  function bindSections() {
    SECTION_DEFS.forEach((def) => {
      const card = def.card();
      if (!card) return;
      const mount = def.mount(card);
      if (!mount) return;
      card.classList.add("layout-collapsible");
      const btn = h("button", {
        type: "button",
        class: "card-fold layout-fold",
        title: `收起/展开「${def.label}」`,
        "aria-label": `收起或展开${def.label}`,
        "aria-expanded": "true",
        dataset: { foldKey: def.key }
      });
      btn.innerHTML = icon("chevron", 14);
      btn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const collapsed = !card.classList.contains("is-collapsed");
        setCardCollapsed(card, def.key, collapsed, { persist: true });
      });
      mount.appendChild(btn);
      state.sectionButtons.set(def.key, btn);
      if (state.sections[def.key] === true) {
        setCardCollapsed(card, def.key, true, { persist: false });
      }
    });
  }

  function setCardCollapsed(card, key, collapsed, { persist = false } = {}) {
    card.classList.toggle("is-collapsed", collapsed);
    const btn = state.sectionButtons.get(key);
    if (btn) {
      btn.setAttribute("aria-expanded", String(!collapsed));
      btn.title = collapsed ? `展开「${key === "specCard" ? "输出规格" : key === "refBlock" ? "参考图" : "画面描述"}」` : `收起「${key === "specCard" ? "输出规格" : key === "refBlock" ? "参考图" : "画面描述"}」`;
    }
    if (persist) {
      state.sections[key] = collapsed;
      writeSections();
    }
  }

  function resetSections() {
    state.sections = {};
    try { localStorage.removeItem(STORE_SECTIONS); } catch { /* ignore */ }
    SECTION_DEFS.forEach((def) => {
      const card = def.card();
      if (card) setCardCollapsed(card, def.key, false, { persist: false });
    });
    const paramCard = byId("paramCard");
    if (paramCard && paramCard.classList.contains("is-folded")) {
      const fold = byId("paramFold");
      if (fold) fold.click();
    }
  }

  /* ----------------------------------------------------------- 命令面板 */
  function bindCommandPalette() {
    if (!els.cmdDialog || !els.cmdInput || !els.cmdList) return;

    els.cmdInput.addEventListener("input", () => {
      state.cmdIndex = 0;
      renderCommandList(els.cmdInput.value);
    });

    els.cmdInput.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        moveCommand(1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        moveCommand(-1);
      } else if (event.key === "Enter") {
        event.preventDefault();
        runActiveCommand();
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeCommandPalette();
      }
    });

    // 弹窗内快捷键不要冒泡到 app.js 的全局键位（如 Ctrl+Enter 触发生成）。
    ["keydown", "keyup", "keypress"].forEach((evt) => {
      els.cmdDialog.addEventListener(evt, (event) => {
        if (evt === "keydown" && event.key === "Escape") {
          event.preventDefault();
          closeCommandPalette();
          return;
        }
        event.stopPropagation();
      });
    });
    els.cmdDialog.addEventListener("opened", focusCommandInput);

    window.addEventListener("keydown", (event) => {
      const key = String(event.key || "").toLowerCase();
      if ((event.ctrlKey || event.metaKey) && !event.altKey && key === "k") {
        event.preventDefault();
        event.stopPropagation();
        if (els.cmdDialog.open) closeCommandPalette();
        else openCommandPalette();
        return;
      }
      // 焦点还没落到输入框时（弹窗动画/焦点管理），Esc 也要能关掉命令面板。
      if (els.cmdDialog.open && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeCommandPalette();
        return;
      }
      if (els.cmdDialog.open && event.key && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (document.activeElement !== els.cmdInput) {
          focusCommandInput();
        }
      }
    }, true);
  }

  function focusCommandInput() {
    if (!els.cmdInput || !els.cmdDialog || !els.cmdDialog.open) return;
    try {
      els.cmdInput.focus({ preventScroll: true });
    } catch {
      els.cmdInput.focus();
    }
  }

  function commandList() {
    const A = actions();
    const theme = storedTheme();
    const items = [];
    Object.keys(VIEWS).forEach((id) => {
      const v = VIEWS[id];
      items.push({
        icon: v.icon,
        title: `前往${v.label}`,
        sub: v.sub,
        hint: "视图",
        keywords: `view ${id} ${v.label} ${v.title} 视图 切换 打开`,
        run: () => navigate(id)
      });
    });
    items.push(
      {
        icon: "sparkles",
        title: "生成画面",
        sub: "提交当前参数到 ComfyUI（与 Ctrl + Enter 相同）",
        hint: "Ctrl ↵",
        keywords: "generate create run 生成 出图 画图",
        run: () => {
          navigate("studio");
          if (typeof A.triggerGenerate === "function") A.triggerGenerate();
        }
      },
      {
        icon: "checks",
        title: "打开择优对比",
        sub: "按可核验信号排序本批结果",
        hint: "工作流",
        keywords: "rank compare 择优 二采 对比",
        run: () => navigate("workflows", { tab: "rank" })
      },
      {
        icon: "repeat",
        title: "打开链式二采",
        sub: "MOSS 构图 → 反推改写 → Krea2 精修",
        hint: "工作流",
        keywords: "chain workflow 链式 二采 精修",
        run: () => navigate("workflows", { tab: "chain" })
      },
      {
        icon: "layers",
        title: "管理 LoRA",
        sub: "选择并调整当前启用的 LoRA 权重",
        hint: "弹窗",
        keywords: "lora 增强 权重 管理",
        run: () => { if (typeof A.openLora === "function") A.openLora(); }
      },
      {
        icon: "bookmark",
        title: "参数预设",
        sub: "保存、载入或导出当前参数预设",
        hint: "弹窗",
        keywords: "preset 预设 保存 载入",
        run: () => { if (typeof A.openSavedPresets === "function") A.openSavedPresets(); }
      },
      {
        icon: "refresh",
        title: "刷新作品库",
        sub: "重新读取本机出图目录",
        hint: "作品库",
        keywords: "refresh gallery reload 刷新 作品库",
        run: () => navigate("gallery")
      },
      {
        icon: THEME_ICONS[theme] || "monitor",
        title: "切换明暗外观",
        sub: `当前：${THEME_LABELS[theme] || "跟随系统"}；点击切到下一档`,
        hint: "外观",
        keywords: "theme dark light 主题 明暗 外观 浅色 深色",
        run: () => cycleTheme()
      },
      {
        icon: "folder",
        title: "打开出图目录",
        sub: "在资源管理器里打开本机输出文件夹",
        hint: "本地",
        keywords: "folder output 文件夹 目录 出图",
        run: () => { if (typeof A.openOutputFolder === "function") A.openOutputFolder(); }
      },
      {
        icon: "external",
        title: "打开 ComfyUI 完整界面",
        sub: "http://127.0.0.1:8188",
        hint: "新窗口",
        keywords: "comfyui 8188 完整 界面 后端",
        run: () => window.open("http://127.0.0.1:8188", "_blank", "noopener")
      },
      {
        icon: "help",
        title: "使用说明",
        sub: "查看快捷键、工作流与显存说明",
        hint: "弹窗",
        keywords: "help 帮助 说明 文档 快捷键",
        run: () => { if (typeof A.openHelp === "function") A.openHelp(); }
      }
    );
    return items;
  }

  function openCommandPalette() {
    if (!els.cmdDialog) return;
    state.cmdIndex = 0;
    if (els.cmdInput) els.cmdInput.value = "";
    renderCommandList("");
    els.cmdDialog.open = true;
    // 弹窗打开动画会接管焦点，这里多补几次，确保键盘输入直接落到搜索框。
    [0, 80, 200, 360].forEach((ms) => setTimeout(focusCommandInput, ms));
  }

  function closeCommandPalette() {
    if (els.cmdDialog) els.cmdDialog.open = false;
  }

  function renderCommandList(query) {
    if (!els.cmdList) return;
    const q = String(query || "").trim().toLowerCase();
    const all = commandList();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    const matched = terms.length
      ? all.filter((item) => {
          const hay = `${item.title} ${item.sub || ""} ${item.keywords || ""}`.toLowerCase();
          return terms.every((term) => hay.includes(term));
        })
      : all;
    state.cmdItems = matched;
    if (state.cmdIndex >= matched.length) state.cmdIndex = 0;
    if (!matched.length) {
      els.cmdList.replaceChildren(h("div", { class: "cmd-empty", text: "没有匹配的命令，试试「作品库」「生成」「主题」。" }));
      return;
    }
    const frag = document.createDocumentFragment();
    matched.forEach((item, index) => {
      const active = index === state.cmdIndex;
      const row = h("button", {
        type: "button",
        class: `cmd-item${active ? " is-active" : ""}`,
        role: "option",
        "aria-selected": String(active),
        on: {
          mouseenter: () => {
            if (state.cmdIndex === index) return;
            state.cmdIndex = index;
            highlightCommand();
          },
          click: () => runCommand(index)
        }
      });
      row.innerHTML = `
        <span class="cmd-item__icon">${icon(item.icon, 18)}</span>
        <span class="cmd-item__text">
          <span class="cmd-item__title">${escapeText(item.title)}</span>
          ${item.sub ? `<span class="cmd-item__sub">${escapeText(item.sub)}</span>` : ""}
        </span>
        ${item.hint ? `<span class="cmd-item__hint">${escapeText(item.hint)}</span>` : ""}
      `;
      frag.appendChild(row);
    });
    els.cmdList.replaceChildren(frag);
  }

  function highlightCommand() {
    if (!els.cmdList) return;
    const rows = els.cmdList.querySelectorAll(".cmd-item");
    rows.forEach((row, index) => {
      const active = index === state.cmdIndex;
      row.classList.toggle("is-active", active);
      row.setAttribute("aria-selected", String(active));
      if (active) row.scrollIntoView({ block: "nearest" });
    });
  }

  function moveCommand(delta) {
    if (!state.cmdItems.length) return;
    state.cmdIndex = (state.cmdIndex + delta + state.cmdItems.length) % state.cmdItems.length;
    highlightCommand();
  }

  function runActiveCommand() {
    runCommand(state.cmdIndex);
  }

  function runCommand(index) {
    const item = state.cmdItems[index];
    if (!item) return;
    closeCommandPalette();
    try {
      item.run();
    } catch (err) {
      console.warn("[layout] 执行命令失败", item.title, err);
    }
  }

  /* ----------------------------------------------------------- 设置视图 */
  function bindSettings() {
    if (els.settingsThemeGroup) {
      els.settingsThemeGroup.addEventListener("click", (event) => {
        const btn = event.target instanceof Element ? event.target.closest("[data-theme-set]") : null;
        if (!btn) return;
        const option = document.querySelector(`#themeMenu .theme-option[data-theme-value="${btn.dataset.themeSet}"]`);
        if (option) option.click();
        syncThemeUI();
      });
    }
    const A = actions();
    if (els.settingsRecheck) els.settingsRecheck.addEventListener("click", () => {
      if (typeof A.recheckEngine === "function") A.recheckEngine();
    });
    if (els.settingsRefreshModels) els.settingsRefreshModels.addEventListener("click", () => {
      if (typeof A.reloadModels === "function") A.reloadModels();
      els.settingsRefreshModels.loading = true;
      setTimeout(() => { els.settingsRefreshModels.loading = false; }, 1200);
    });
    if (els.settingsOpenOutput) els.settingsOpenOutput.addEventListener("click", () => {
      if (typeof A.openOutputFolder === "function") A.openOutputFolder();
    });
    if (els.settingsResetSections) els.settingsResetSections.addEventListener("click", resetSections);
    if (els.settingsClearHistory) els.settingsClearHistory.addEventListener("click", () => {
      const clear = byId("clearHistory");
      if (clear) clear.click();
    });
    if (els.settingsOpenHelp) els.settingsOpenHelp.addEventListener("click", () => {
      if (typeof A.openHelp === "function") A.openHelp();
    });
  }

  function syncSettings() {
    syncThemeUI();
    const chip = byId("status");
    const text = els.settingsEngineText;
    if (!text || !chip) return;
    const online = chip.classList.contains("is-online");
    const offline = chip.classList.contains("is-offline");
    const model = byId("statusModel") ? String(byId("statusModel").textContent || "").trim() : "";
    if (online) text.textContent = `ComfyUI 引擎在线${model ? ` · 当前模型 ${model}` : ""}；模型列表与队列均来自本机 127.0.0.1。`;
    else if (offline) text.textContent = "ComfyUI 引擎离线：请先启动 ComfyUI（8188），再点「重新检查引擎」。";
    else text.textContent = "正在检查 ComfyUI 与本地接口…";
  }

  /* ----------------------------------------------------------- 模型视图 */
  function bindModels() {
    if (els.modelsRefreshBtn) {
      els.modelsRefreshBtn.addEventListener("click", () => {
        const A = actions();
        if (typeof A.reloadModels === "function") A.reloadModels();
        els.modelsRefreshBtn.loading = true;
        setTimeout(() => {
          els.modelsRefreshBtn.loading = false;
          if (state.view === "models") renderModels();
        }, 1200);
      });
    }
    if (els.modelsViewBody) {
      els.modelsViewBody.addEventListener("click", (event) => {
        const switchBtn = event.target instanceof Element ? event.target.closest("[data-model-switch]") : null;
        if (switchBtn) {
          const value = switchBtn.dataset.modelSwitch;
          const option = Array.from(document.querySelectorAll("#modelOptions .model-option"))
            .find((node) => node.dataset.value === value);
          if (option && !option.disabled) option.click();
          setTimeout(() => { if (state.view === "models") renderModels(); }, 500);
          return;
        }
        const applyBtn = event.target instanceof Element ? event.target.closest("[data-model-apply]") : null;
        if (applyBtn) {
          const apply = byId("applyModelProfile");
          if (apply && !apply.disabled) apply.click();
          return;
        }
        const loraBtn = event.target instanceof Element ? event.target.closest("[data-open-lora]") : null;
        if (loraBtn) {
          const A = actions();
          if (typeof A.openLora === "function") A.openLora();
        }
      });
    }
  }

  function findProfile(value, label) {
    const profiles = DATA.MODEL_PROFILES || {};
    const list = Object.keys(profiles).map((key) => profiles[key]);
    return list.find((profile) => {
      if (!profile || !profile.match) return false;
      try {
        profile.match.lastIndex = 0;
        return profile.match.test(value) || profile.match.test(label);
      } catch {
        return false;
      }
    }) || null;
  }

  function modelsSignature() {
    const options = Array.from(document.querySelectorAll("#modelOptions .model-option"));
    const lora = window.__klockui && typeof window.__klockui.loraState === "function"
      ? window.__klockui.loraState()
      : { loaded: false, available: [], active: [] };
    const optionPart = options.map((node) => `${node.dataset.value}:${node.getAttribute("aria-checked")}:${node.disabled ? 1 : 0}`).join(",");
    const loraPart = `${lora.loaded ? 1 : 0}:${(lora.available || []).length}:${(lora.active || []).map((item) => `${item.name}@${item.weight}`).join("+")}`;
    const chipPart = byId("status") ? byId("status").className : "";
    return `${optionPart}|${loraPart}|${chipPart}`;
  }

  function renderModels() {
    const body = els.modelsViewBody;
    if (!body) return;
    const A = actions();
    const options = Array.from(document.querySelectorAll("#modelOptions .model-option"));
    const cfg = window.__klockui && typeof window.__klockui.config === "function" ? window.__klockui.config() || {} : {};
    const lora = window.__klockui && typeof window.__klockui.loraState === "function"
      ? window.__klockui.loraState() || { loaded: false, available: [], active: [] }
      : { loaded: false, available: [], active: [] };
    state.modelsSig = modelsSignature();

    const activeOption = options.find((node) => node.getAttribute("aria-checked") === "true");
    const activeName = activeOption
      ? String(activeOption.querySelector(".model-option-name")?.textContent || activeOption.dataset.value || "").trim()
      : String(cfg.model || "").trim();
    const count = options.length;
    if (els.modelsViewSub) {
      els.modelsViewSub.textContent = count
        ? `${count} 个可用模型${activeName ? ` · 当前 ${activeName}` : ""}`
        : (byId("status") && byId("status").classList.contains("is-offline") ? "引擎离线，读不到模型列表" : "读取模型列表…");
    }

    const frag = document.createDocumentFragment();

    if (!options.length) {
      const chip = byId("status");
      const offline = chip && chip.classList.contains("is-offline");
      const empty = h("div", { class: "view-empty view-empty--inline" });
      empty.innerHTML = `
        <span class="view-empty__icon">${icon("layers", 22)}</span>
        <strong>${offline ? "引擎还没就绪" : "正在读取模型列表…"}</strong>
        <p>${offline ? "先启动 ComfyUI（8188），再回到这里刷新模型。" : "模型列表来自本机 /api/sdapi/v1/sd-models。"}</p>
        <div class="view-empty__actions">
          <mdui-button variant="tonal" id="modelsEmptyRecheck">重新检查引擎</mdui-button>
        </div>
      `;
      const recheck = empty.querySelector("#modelsEmptyRecheck");
      if (recheck) recheck.addEventListener("click", () => {
        if (typeof A.recheckEngine === "function") A.recheckEngine();
        setTimeout(() => { if (state.view === "models") renderModels(); }, 1200);
      });
      frag.appendChild(empty);
    } else {
      const grid = h("div", { class: "model-grid" });
      options.forEach((option) => {
        const value = option.dataset.value || "";
        const name = String(option.querySelector(".model-option-name")?.textContent || value).trim() || value;
        const active = option.getAttribute("aria-checked") === "true" || (cfg.model && value === cfg.model);
        const disabled = Boolean(option.disabled);
        const profile = findProfile(value, name);
        const card = h("article", { class: `model-card${active ? " is-active" : ""}` });
        const head = h("header", { class: "model-card__head" });
        head.innerHTML = `
          <span class="model-card__mark">${icon("layers", 18)}</span>
          <span class="model-card__title">
            <strong>${escapeText(name)}</strong>
            <span>${escapeText(profile && profile.kind ? profile.kind : "未登记档案")}</span>
          </span>
          ${active ? `<span class="model-card__badge">当前</span>` : ""}
        `;
        card.appendChild(head);
        if (profile) {
          const rows = [
            ["采样", `${profile.sampler || "—"} · ${profile.scheduler || "—"}`],
            ["标准档", profile.qualities && profile.qualities.standard ? `${profile.qualities.standard.steps} 步 · CFG ${profile.qualities.standard.cfg}` : "—"],
            ["精细档", profile.qualities && profile.qualities.fine ? `${profile.qualities.fine.steps} 步 · CFG ${profile.qualities.fine.cfg}` : "—"],
            ["CLIP 跳过", profile.clipSkip != null ? `${profile.clipSkip} 层` : "—"],
            ["质量前缀", profile.qualityPrefix ? "有" : "无"]
          ];
          if (profile.shift != null) rows.push(["Shift", String(profile.shift)]);
          const dl = h("dl", { class: "model-card__meta" });
          dl.innerHTML = rows.map(([k, v]) => `<div><dt>${escapeText(k)}</dt><dd>${escapeText(v)}</dd></div>`).join("");
          card.appendChild(dl);
          if (profile.qualityPrefix) dl.title = `质量前缀：${profile.qualityPrefix}`;
          if (profile.negativeHint) {
            const neg = h("p", { class: "model-card__neg" });
            neg.textContent = `负面建议：${profile.negativeHint}`;
            card.appendChild(neg);
          }
        } else {
          card.appendChild(h("p", { class: "model-card__neg", text: "未匹配到内置档案；切换后按引擎默认参数运行。" }));
        }
        const actionsRow = h("div", { class: "model-card__actions" });
        if (active) {
          actionsRow.appendChild(h("button", {
            type: "button",
            class: "model-card__btn",
            text: "套用推荐参数",
            dataset: { modelApply: "1" }
          }));
          actionsRow.appendChild(h("span", { class: "model-card__note", text: "用当前参数生成" }));
        } else {
          const btn = h("button", {
            type: "button",
            class: "model-card__btn is-primary",
            text: disabled ? "暂时不可切换" : "切换到此模型",
            dataset: { modelSwitch: value }
          });
          btn.disabled = disabled;
          actionsRow.appendChild(btn);
        }
        card.appendChild(actionsRow);
        grid.appendChild(card);
      });
      frag.appendChild(grid);
    }

    const loraCard = h("section", { class: "panel-card model-lora-card" });
    const activeLoras = Array.isArray(lora.active) ? lora.active : [];
    const available = Array.isArray(lora.available) ? lora.available : [];
    const loraHead = h("h3");
    loraHead.innerHTML = `<span class="icon">${icon("layers", 16)}</span>LoRA 增强`;
    loraCard.appendChild(loraHead);
    loraCard.appendChild(h("p", {
      class: "panel-card__desc",
      text: lora.loaded
        ? `已安装 ${available.length} 个 LoRA，当前启用 ${activeLoras.length} 个。启用后在提示词末尾追加 <lora:名称:权重>，触发词可写进描述框。`
        : "正在读取本机 LoRA 列表…"
    }));
    if (activeLoras.length) {
      const chips = h("div", { class: "model-lora-list" });
      activeLoras.forEach((item) => {
        chips.appendChild(h("span", { class: "model-lora-chip", text: `${item.name} · ${item.weight}` }));
      });
      loraCard.appendChild(chips);
    }
    const loraActions = h("div", { class: "panel-card__actions" });
    loraActions.appendChild(h("mdui-button", {
      variant: "tonal",
      "data-open-lora": "1",
      text: "管理 LoRA"
    }));
    loraCard.appendChild(loraActions);

    const note = h("p", {
      class: "view-note",
      text: "切换模型会自动套用各自的推荐参数并记住你调过的设置；下一张首次加载约 20–40 秒。模型列表来自本机 ComfyUI。"
    });

    body.replaceChildren(frag, loraCard, note);
  }

  /* ----------------------------------------------------------- 状态栏 */
  function updateStatus() {
    if (themeSignature() !== state.lastThemeSig) syncThemeUI();

    const chip = byId("status");
    const statusModel = byId("statusModel");
    const online = Boolean(chip && chip.classList.contains("is-online"));
    const offline = Boolean(chip && chip.classList.contains("is-offline"));
    if (els.sbEngineText) {
      const next = online ? "引擎在线" : offline ? "引擎离线" : "检查引擎…";
      if (els.sbEngineText.textContent !== next) els.sbEngineText.textContent = next;
    }
    if (els.sbDot) {
      els.sbDot.classList.toggle("is-online", online);
      els.sbDot.classList.toggle("is-offline", offline);
    }
    if (els.sbModel && statusModel) {
      const model = String(statusModel.textContent || "").trim() || "—";
      if (els.sbModel.textContent !== model) els.sbModel.textContent = model;
    }

    const summary = byId("sendSummary");
    if (els.sbParams && summary) {
      const params = String(summary.textContent || "").trim() || "—";
      if (els.sbParams.textContent !== params) els.sbParams.textContent = params;
    }

    // 队列徽标与状态栏镜像（refreshQueueBadge 只更新顶栏 #queueBtn）
    const queueCount = byId("queueCount");
    const queueBtn = byId("queueBtn");
    const count = queueCount && !queueCount.hidden ? String(queueCount.textContent || "").trim() : "";
    const pending = Number(count) || 0;
    const running = Boolean(queueBtn && queueBtn.classList.contains("is-busy"));
    const queueSig = `${pending}|${running}`;
    if (queueSig !== state.lastQueueSig) {
      state.lastQueueSig = queueSig;
      if (els.navQueueBadge) {
        els.navQueueBadge.hidden = pending === 0;
        els.navQueueBadge.textContent = String(pending);
      }
      const queueItem = els.navItems.querySelector('.nav-rail-item[data-view="queue"]');
      if (queueItem) queueItem.classList.toggle("is-busy", running);
      if (els.sbQueue) {
        els.sbQueue.textContent = pending === 0
          ? "队列空闲"
          : `${running ? "正在绘制" : "排队中"} · ${pending} 个任务`;
        els.sbQueue.classList.toggle("is-busy", running);
      }
    }

    // 创作页副标题跟随生成模式
    const mode = document.body.dataset.mode || "";
    if (state.view === "studio" && els.topbarSub && mode !== state.lastMode) {
      state.lastMode = mode;
      els.topbarSub.textContent = studioSubtitle();
    } else if (mode !== state.lastMode) {
      state.lastMode = mode;
    }

    if (state.view === "studio") {
      const sig = readQuickSignatureLite();
      if (sig !== state.quickSig) refreshQuickParams();
    }
    if (state.view === "models") {
      const sig = modelsSignature();
      if (sig !== state.modelsSig) renderModels();
    }
    if (state.view === "settings") syncSettings();
  }

  function readQuickSignatureLite() {
    const values = readQuickValues();
    return QUICK_DEFS.map((def) => {
      if (def.key === "quality") return `quality:${values.quality}`;
      if (def.key === "steps") return `steps:${values.steps} 步`;
      if (def.key === "sampler") return `sampler:${values.sampler}`;
      return `${def.key}:${values[def.key]}`;
    }).join("|");
  }

  /* --------------------------------------------------------------- 启动 */
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
