(() => {
  "use strict";
  if (!window.api) return;

  const $ = (id) => document.getElementById(id);
  const t = (key, fallback = key) => {
    const translated = window.shipaiI18n ? window.shipaiI18n.translate(key) : key;
    return translated === key ? fallback : translated;
  };
  const elements = {
    temperature: $("cpu-temperature"), ramUsage: $("ram-usage"), ramTotal: $("ram-total"),
    ramProgress: $("ram-progress"),
    disconnect: $("disconnect-button"), error: $("dashboard-error"),
    environmentWarning: $("environment-warning"), updated: $("charts-status"),
    dockerStatus: $("docker-status"),
    containerCount: $("container-count"), containerGrid: $("docker-container-grid"),
    chartCpuValue: $("chart-cpu-value"), chartRamValue: $("chart-ram-value"),
    chartNetworkValue: $("chart-network-value"), chartDiskValue: $("chart-disk-value"),
    storageList: $("storage-list"), vramActive: $("active-vram"), vramFreeable: $("freeable-vram"),
    vramContext: $("context-overhead"), vramProgress: $("vram-progress"), flushVram: $("flush-vram"),
    cancelDownload: $("cancel-download")
  };
  const setComposeStatus = (key) => {
    composeStatusKey = key;
    $("compose-deploy-status").textContent = t(key, key);
  };
  const refreshInstalledModels = async () => {
    if (modelRequest) return modelRequest;
    modelRequest = window.api.getInstalledModels().then((models) => {
      const nextModels = Array.isArray(models) ? models : [];
      const previous = installedModels.map((model) => model.name).sort().join("|");
      const next = nextModels.map((model) => model.name).sort().join("|");
      installedModels = nextModels;
      installedModelsLoaded = true;
      populateChatModels();
      if (previous !== next) renderCatalogue();
      return nextModels;
    }).catch((error) => {
      console.warn("Unable to refresh installed Ollama models:", error.message);
      return [];
    }).finally(() => { modelRequest = null; });
    return modelRequest;
  };
  const history = { cpu: [], ram: [], network: [], disk: [] };
  let refreshInFlight = false;
  let refreshTimer;
  let dockerLogTimer;
  let modelSyncTimer;
  let hardwareSyncTimer;
  let dockerRepairTimer;
  let hardware = null;
  let catalogue = [];
  let installedModels = [];
  let installedModelsLoaded = false;
  let cachedTelemetry = null;
  let cachedVram = null;
  let lastMemoryKey = "";
  let telemetryRequest = null;
  let vramRequest = null;
  let modelRequest = null;
  let chatModel = null;
  let chatResponse = null;
  const taskTabs = new Map();
  let activeDownloadModel = "";
  let activeDownloadJobId = "";
  let appSettings = {
    remoteDeploymentDirectory: "~/shipai-stacks",
    refreshIntervalSeconds: 3,
    viewDensity: "comfortable",
    sshTimeoutSeconds: 10,
    autoPullLatest: false,
    telemetryEnabled: true
  };
  let composeJobId = "";
  let composeRunning = false;
  let composeStatusKey = "ready";
  let settingsStatusKey = "";
  const cancelledDownloadJobs = new Set();
  let downloadProgressFrame = 0;

  const showError = (error) => { elements.error.textContent = error.message || "Unable to retrieve server telemetry."; elements.error.hidden = false; };
  const showToast = (message) => { const toast = $("dashboard-toast"); toast.textContent = message; toast.hidden = false; window.setTimeout(() => { toast.hidden = true; }, 2600); };
  const dockerPresets = {
    nextcloud: { name: "Nextcloud", category: "Home & Cloud", ports: "8080:80", description: "Soukromý cloud, disk a kalendář." },
    immich: { name: "Immich", category: "Home & Cloud", ports: "2283:2283", description: "Záloha fotek a videí z mobilu." },
    jellyfin: { name: "Jellyfin", category: "Home & Cloud", ports: "8096:8096", description: "Vlastní domácí Netflix." },
    adguardhome: { name: "AdGuard Home", category: "Home & Cloud", ports: "3005:3000", description: "Blokování reklam v domácí síti." },
    homeassistant: { name: "Home Assistant", category: "Home & Cloud", ports: "8123:8123", description: "Ovládání chytré domácnosti." },
    qbittorrent: { name: "qBittorrent", category: "Home & Cloud", ports: "8083:8080", description: "Stahování souborů přes web." },
    openwebui: { name: "Open WebUI", category: "AI & LLM", ports: "3000:8080", description: "ChatGPT rozhraní pro Ollamu." },
    librechat: { name: "LibreChat", category: "AI & LLM", ports: "3080:3080", description: "Univerzální chatové rozhraní." },
    anythingllm: { name: "AnythingLLM", category: "AI & LLM", ports: "3001:3001", description: "Chat s vlastními PDF dokumenty." },
    flowise: { name: "Flowise", category: "AI & LLM", ports: "3002:3000", description: "Vizuální tvorba AI agentů." },
    qdrant: { name: "Qdrant", category: "AI & LLM", ports: "6333:6333", description: "Vektorová databáze." },
    portainer: { name: "Portainer", category: "Self-Hosted & Cloud", ports: "9000:9000", description: "Pokročilá správa Dockeru." },
    uptimekuma: { name: "Uptime Kuma", category: "Self-Hosted & Cloud", ports: "3003:3001", description: "Hlídání dostupnosti serverů a webů." },
    vaultwarden: { name: "Vaultwarden", category: "Self-Hosted & Cloud", ports: "8081:80", description: "Správce hesel kompatibilní s Bitwarden." },
    n8n: { name: "n8n", category: "Self-Hosted & Cloud", ports: "5678:5678", description: "Automatizace workflow." },
    postgres: { name: "PostgreSQL", category: "Databases & Dev", ports: "5432:5432", description: "Relační databáze." },
    redis: { name: "Redis", category: "Databases & Dev", ports: "6379:6379", description: "Rychlá cache a fronta." },
    mongodb: { name: "MongoDB", category: "Databases & Dev", ports: "27017:27017", description: "Dokumentová databáze." },
    adminer: { name: "Adminer", category: "Databases & Dev", ports: "8082:8080", description: "Webová správa databází." },
    gitea: { name: "Gitea", category: "Databases & Dev", ports: "3004:3000", description: "Vlastní Git hosting." }
  };
  const dockerLaunches = new Map();
  const serviceKey = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const dockerProtocols = { postgres: "postgresql", redis: "redis", mongodb: "mongodb" };
  const dockerInstructions = {
    openwebui: "Vytvoř první admin účet a nastav Ollamu na http://host.docker.internal:11434.",
    librechat: "Dokonči úvodní konfiguraci a jako Ollama endpoint použij http://host.docker.internal:11434.",
    anythingllm: "Vytvoř účet, vyber Ollama na http://host.docker.internal:11434 a nahraj PDF do workspace.",
    flowise: "Vytvoř první flow a jako Ollama endpoint použij http://host.docker.internal:11434.",
    qdrant: "Vytvoř kolekci přes REST API; Qdrant je připraven bez účtu.",
    nextcloud: "Vytvoř administrátora a dokonči úvodní nastavení databáze.",
    portainer: "Vytvoř první admin účet a zvol lokální Docker environment.",
    uptimekuma: "Vytvoř admin účet a přidej URL služeb, které chceš monitorovat.",
    vaultwarden: "Vytvoř účet až po nastavení HTTPS reverse proxy; bez HTTPS nepoužívej skutečná hesla.",
    n8n: "Vytvoř účet vlastníka a nastav první workflow.",
    postgres: "Připojení: postgresql://shipai:change-me@SERVER:PORT/shipai. Heslo ihned změň.",
    redis: "Připojení: redis://SERVER:PORT. Redis je bez autentizace; nevystavuj ho veřejně.",
    mongodb: "Připojení: mongodb://SERVER:PORT. Pro produkci nastav autentizaci.",
    adminer: "Přihlas se údaji databáze a jako server zadej SERVER:5432.",
    gitea: "Vytvoř první účet a dokonči instalaci; pro databázi lze začít se SQLite."
  };
  const renderDockerPresets = () => {
    const target = $("docker-presets");
    if (!target) return;
    target.replaceChildren();
    const groups = new Map();
    Object.entries(dockerPresets).forEach(([id, preset]) => {
      if (!groups.has(preset.category)) groups.set(preset.category, []);
      groups.get(preset.category).push([id, preset]);
    });
    groups.forEach((presets, category) => {
      const section = document.createElement("section");
      section.className = "docker-preset-category";
      section.innerHTML = `<h3>${escapeHtml(category)}</h3><div class="docker-preset-grid"></div>`;
      const grid = section.querySelector(".docker-preset-grid");
      presets.forEach(([id, preset]) => {
        const card = document.createElement("article");
        card.className = "docker-preset-card";
        card.innerHTML = `<div><h4></h4><p class="docker-preset-purpose"></p><p class="docker-preset-connect"></p></div><button class="button button-primary button-small" type="button" data-docker-preset="${id}">Spustit</button>`;
        card.querySelector("h4").textContent = preset.name;
        card.querySelector(".docker-preset-purpose").textContent = preset.description;
        card.querySelector(".docker-preset-connect").textContent = `Port: ${preset.ports.split(":")[0]}`;
        grid.append(card);
      });
      target.append(section);
    });
  };
  const renderDocker = (telemetry) => {
    const containers = Array.isArray(telemetry?.containers) ? telemetry.containers : [];
    if (!elements.containerGrid) return;
    elements.containerCount.textContent = `${containers.length} container${containers.length === 1 ? "" : "s"}`;
    elements.containerGrid.replaceChildren();
    if (telemetry.docker?.error) {
      elements.containerGrid.innerHTML = `<p class="catalogue-loading">${escapeHtml(telemetry.docker.error)} Retrying with the next telemetry refresh.</p>`;
      return;
    }
    if (!containers.length) {
      elements.containerGrid.innerHTML = '<p class="catalogue-loading">No Docker containers found.</p>';
      return;
    }
    containers.forEach((container) => {
      const name = String(container.name || "").replace(/^\/+/, "");
      const running = String(container.state || "").toLowerCase() === "running";
      const card = document.createElement("article");
      card.className = "container-card";
      const launch = dockerLaunches.get(serviceKey(name));
      const host = telemetry.serverHost || "";
      const mappedPort = launch?.usedPorts?.[0]?.split(":")[0] || String(container.ports || "").match(/(?:^|, )[^:]+:(\d+)->/)?.[1] || "";
      const preset = Object.values(dockerPresets).find((item) => serviceKey(item.name) === serviceKey(name));
      const protocol = dockerProtocols[Object.keys(dockerPresets).find((key) => dockerPresets[key] === preset)] || "http";
      const url = launch?.url || (host && mappedPort && preset ? `${protocol}://${host}:${mappedPort}` : "");
      card.innerHTML = `<div class="container-card-heading"><div class="container-identity"><strong class="service-name"></strong><span class="service-id"></span></div><span class="container-state ${running ? "is-running" : "is-stopped"}"><span class="status-dot"></span>${running ? "Running" : "Stopped"}</span></div><div class="container-details"><span class="container-image"></span><span class="container-ports"></span><span class="container-status"></span></div>${url ? `<div class="container-next"><strong>Next step</strong><a class="container-url" target="_blank" rel="noreferrer"></a><button class="button button-small button-quiet" type="button" data-copy-url>Copy URL</button><p class="container-instructions"></p></div>` : ""}<div class="container-card-actions"><button class="button button-small button-secondary" type="button" data-docker-action="${running ? "stop" : "start"}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${running ? "M7 5h10v14H7z" : "m8 5 11 7-11 7z"}"/></svg>${running ? "Stop" : "Start"}</button><button class="button button-small button-secondary" type="button" data-docker-action="restart"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0 1 4M20 4v7h-7"/></svg>Restart</button><button class="button button-small button-secondary" type="button" data-docker-action="logs"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16M4 10h16M4 15h10M4 20h8"/></svg>Logs</button><button class="button button-small button-danger" type="button" data-docker-action="delete"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3"/></svg>Remove</button></div>`;
      card.dataset.containerName = name;
      card.querySelector(".service-name").textContent = name;
      card.querySelector(".service-id").textContent = String(container.id || "").slice(0, 12);
      card.querySelector(".container-image").textContent = String(container.image || "Image unavailable");
      card.querySelector(".container-status").textContent = String(container.status || "No status details");
      card.querySelector(".container-ports").textContent = String(container.ports || "No published ports");
      if (url) {
        card.querySelector(".container-url").textContent = url;
        card.querySelector(".container-url").href = url;
        const presetId = Object.keys(dockerPresets).find((key) => dockerPresets[key] === preset);
        card.querySelector(".container-instructions").textContent = launch?.access?.instructions || dockerInstructions[presetId] || "Otevři službu a dokonči její úvodní nastavení.";
      }
      card.querySelector('[data-docker-action="restart"]').disabled = !running;
      elements.containerGrid.append(card);
    });
  };
  const showDockerLogs = (name, output) => {
    window.clearInterval(dockerLogTimer);
    const existing = $("docker-logs-modal");
    if (existing) existing.remove();
    const modal = document.createElement("div");
    modal.id = "docker-logs-modal";
    modal.className = "modal-backdrop";
    modal.dataset.containerName = name;
    modal.innerHTML = '<article class="modal-card docker-logs-card" role="dialog" aria-modal="true" aria-labelledby="docker-logs-title"><button class="modal-close" type="button" aria-label="Close">×</button><h2 id="docker-logs-title"></h2><pre class="docker-logs-output"></pre></article>';
    modal.querySelector("h2").textContent = `${name} logs`;
    modal.querySelector(".docker-logs-output").textContent = output || "No logs returned.";
    const close = () => { window.clearInterval(dockerLogTimer); modal.remove(); };
    modal.querySelector(".modal-close").addEventListener("click", close);
    modal.addEventListener("click", (event) => { if (event.target === modal) close(); });
    document.body.append(modal);
    dockerLogTimer = window.setInterval(async () => {
      try {
        const result = await window.api.dockerAction("logs", name);
        if (!result.success) throw new Error(result.error || "Container logs could not be refreshed.");
        if (modal.isConnected) modal.querySelector(".docker-logs-output").textContent = result.output || "No logs returned.";
      } catch (error) {
        if (modal.isConnected) modal.querySelector(".docker-logs-output").textContent = `Unable to refresh logs: ${error.message}`;
      }
    }, appSettings.refreshIntervalSeconds * 1000);
  };
  const dockerAction = async (button) => {
    const card = button.closest(".container-card");
    const name = card?.dataset.containerName;
    const action = button.dataset.dockerAction;
    if (!name || !action) return;
    button.disabled = true;
    try {
      if (action === "delete") {
        if (!window.confirm(`Stop and permanently delete ${name}?`)) return;
        const removeVolumes = window.confirm("Also delete attached Docker volumes and their data? This cannot be undone.");
        const result = await window.api.deleteDockerContainer(name, removeVolumes);
        if (!result?.success) throw new Error(result?.error || "Container could not be deleted.");
        showToast(`${name} deleted${removeVolumes ? " with volumes" : ""}.`);
        await refresh();
        return;
      }
      const result = await window.api.dockerAction(action, name);
      if (!result?.success) throw new Error(result?.error || "Docker action failed after all safe retries.");
      if (action === "logs") showDockerLogs(name, result.output);
      else showToast(`${action[0].toUpperCase()}${action.slice(1)} requested for ${name}.`);
      await refresh();
    } catch (error) {
      showError(error);
    } finally {
      button.disabled = false;
    }
  };
  const launchDockerPreset = async (button) => {
    const preset = button.dataset.dockerPreset;
    if (!preset || !dockerPresets[preset]) return;
    button.disabled = true;
    try {
      const result = await window.api.launchDockerPreset(preset);
      if (!result?.success) throw new Error(result?.error || "Docker preset could not be started.");
      dockerLaunches.set(serviceKey(result.name || dockerPresets[preset].name), result);
      const portNotice = result.usedPorts?.join(", ") !== dockerPresets[preset].ports
        ? ` Available ports: ${result.usedPorts.join(", ")}.`
        : "";
      showToast(`${dockerPresets[preset].name} started.${portNotice}`);
      await refresh();
    } catch (error) {
      showError(error);
    } finally {
      button.disabled = false;
    }
  };
  const copyValue = async (value, label = "Value") => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      showToast(`${label} copied`);
    } catch (error) {
      console.warn("Unable to copy value:", error.message);
    }
  };
  const makeCopyable = (element, value, label) => {
    if (!element || !value) return;
    element.textContent = value;
    element.dataset.copyValue = value;
    element.dataset.copyLabel = label;
    element.title = `Copy ${label}`;
    element.tabIndex = 0;
    element.setAttribute("role", "button");
  };
  const populateChatModels = () => {
    const select = $("chat-model-select");
    if (!select) return;
    const previous = chatModel;
    select.replaceChildren();
    if (!installedModels.length) {
      select.add(new Option(t("noModels", "No installed models found"), ""));
      setChatModel(null);
      return;
    }
    installedModels.forEach((model) => select.add(new Option(model.name, model.name)));
    const selected = installedModels.some((model) => model.name === previous) ? previous : installedModels[0].name;
    select.value = selected;
    setChatModel(selected);
  };
  const setChatModel = (model) => {
    chatModel = model || null;
    const select = $("chat-model-select");
    const send = $("chat-send");
    const empty = $("chat-empty-state");
    if (select && chatModel) select.value = chatModel;
    if (send) send.disabled = !chatModel;
    if (empty) empty.hidden = Boolean(chatModel);
  };
  const createTaskTab = (model) => {
    const taskId = `model-${model.ollama.replace(/[^a-zA-Z0-9_-]/g, "-")}-${Date.now()}`;
    const state = { taskId, model, jobId: null, requestId: null };
    taskTabs.set(taskId, state);
    setDashboardTab("marketplace");
    return state;
  };
  const updateTaskProgress = (payload) => {
    const state = [...taskTabs.values()].find((task) => task.jobId === payload.jobId);
    if (!state) return;
    updateModelProgress({ ...payload, model: state.model.name });
  };
  const updateTaskLog = (entry) => {
    if (entry.jobId && [...taskTabs.values()].some((task) => task.jobId === entry.jobId)) {
      updateModelProgress({ model: "active model", message: entry.data || "Receiving download status..." });
    }
  };
  const openTaskChat = (state) => {
    setChatModel(state.model.ollama);
    setDashboardTab("ai-chat");
  };
  const setDashboardTab = (name) => {
    document.querySelectorAll("[data-dashboard-tab]").forEach((tab) => { const active = tab.dataset.dashboardTab === name; tab.classList.toggle("is-active", active); tab.setAttribute("aria-selected", String(active)); });
    document.querySelectorAll("[data-dashboard-view]").forEach((view) => { const active = view.dataset.dashboardView === name; view.hidden = !active; view.classList.toggle("hidden", !active); });
    document.querySelector(".dashboard-layout").classList.toggle("is-chat-studio", name === "ai-chat");
    $("model-progress").hidden = name === "ai-chat" || $("model-progress").dataset.active !== "true";
    if (name === "overview") void ensureDockerAccess();
    if (name === "marketplace" || name === "ai-chat") void refreshInstalledModels();
  };

  const sidebarToggle = document.getElementById("sidebar-toggle");
  const sidebar = document.getElementById("workspace-sidebar");
  sidebarToggle?.addEventListener("click", () => {
    const collapsed = sidebar?.classList.toggle("is-collapsed") || false;
    sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
  });
  sidebar?.addEventListener("click", (event) => {
    if (event.target.closest("[data-dashboard-tab]") && window.innerWidth <= 720) {
      sidebar.classList.add("is-collapsed");
      sidebarToggle?.setAttribute("aria-expanded", "false");
    }
  });
  const addHistoryPoint = (key, value) => { if (Number.isFinite(value)) history[key].push(value); if (history[key].length > 30) history[key].shift(); };
  const renderChart = (id, values, color, min = null, max = null) => {
    const chart = $(id); if (!chart) return;
    if (!values.length) {
      chart.innerHTML = '<path d="M 0 96 H 320 M 0 57 H 320 M 0 18 H 320" stroke="#e2e8f0" stroke-width="1" fill="none"/>';
      return;
    }
    const lower = min ?? Math.min(...values); const upper = max ?? Math.max(...values); const range = upper - lower || 1;
    const points = values.map((value, index) => `${values.length === 1 ? 160 : (index / (values.length - 1)) * 320},${96 - ((value - lower) / range) * 78}`).join(" ");
    chart.innerHTML = `<path d="M 0 96 H 320 M 0 57 H 320 M 0 18 H 320" stroke="#30363d" stroke-width="1" fill="none"/><polyline points="${points}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
  };

  const renderDockerStatus = (docker) => {
    if (!elements.dockerStatus) return;
    const available = docker?.dockerAvailable === true;
    const dockerValue = $("capacity-docker-value");
    const dockerMeta = $("capacity-docker-meta");
    if (dockerValue) dockerValue.textContent = available ? "Ready" : "Offline";
    if (dockerMeta) dockerMeta.textContent = available ? "Connected environment" : "Requires attention";
    elements.dockerStatus.hidden = available;
    if (!available) elements.dockerStatus.textContent = docker?.error || "Docker is synchronizing over SSH.";
    renderDocker({ containers: available ? (docker.containers || []) : [], docker });
  };
  const renderDockerRepair = (status) => {
    if (!elements.dockerStatus) return;
    const ready = status?.state === "ready";
    elements.dockerStatus.hidden = ready;
    elements.dockerStatus.textContent = ready ? "" : status?.message || "Docker is synchronizing over SSH.";
  };
  const ensureDockerAccess = async () => {
    renderDockerRepair({ state: "repairing", message: "Checking Docker and repairing access over SSH..." });
    try {
      const status = await window.api.ensureDocker();
      renderDockerRepair(status);
      if (status.state === "ready") {
        window.clearTimeout(dockerRepairTimer);
        await refresh();
      } else {
        window.clearTimeout(dockerRepairTimer);
        dockerRepairTimer = window.setTimeout(() => { void ensureDockerAccess(); }, 5000);
      }
    } catch (error) {
      renderDockerRepair({ state: "repairing", message: "Docker is synchronizing. Retrying automatically." });
      window.clearTimeout(dockerRepairTimer);
      dockerRepairTimer = window.setTimeout(() => { void ensureDockerAccess(); }, 5000);
    }
  };
  const renderEnvironmentStatus = (environment) => {
    if (!environment || environment.ok === true) { elements.environmentWarning.hidden = true; return; }
    const missing = environment.missingComponents?.length ? ` Missing components: ${environment.missingComponents.join(", ")}.` : "";
    elements.environmentWarning.textContent = `AI runtime environment is incomplete.${missing} ${environment.error || ""}`.trim(); elements.environmentWarning.hidden = false;
  };
  const renderStorage = (disk) => {
    const root = elements.storageList;
    if (!root) return;
    root.replaceChildren();
    if (!disk.filesystems?.length) { root.textContent = "Filesystem telemetry is unavailable."; return; }
    disk.filesystems.forEach((filesystem) => {
      const item = document.createElement("article"); item.className = "storage-item";
      item.innerHTML = `<div class="storage-heading"><strong></strong><span></span></div><div class="progress-track"><span class="progress-value"></span></div><div class="storage-meta"><span></span><span></span></div>`;
      item.querySelector("strong").textContent = filesystem.mount; item.querySelector(".storage-heading span").textContent = `${filesystem.usagePercent}% used`;
      item.querySelector(".progress-value").style.width = `${Math.min(100, filesystem.usagePercent)}%`;
      item.querySelector(".storage-meta span:first-child").textContent = `${formatBytes(filesystem.usedBytes)} used of ${formatBytes(filesystem.totalBytes)}`;
      item.querySelector(".storage-meta span:last-child").textContent = `${formatBytes(filesystem.availableBytes)} free`;
      root.append(item);
    });
  };
  const formatBytes = (bytes) => { if (!Number.isFinite(bytes)) return "N/A"; if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`; return `${(bytes / 1024 ** 3).toFixed(1)} GB`; };
  const updateCapacityCard = (kind, percent, meta) => {
    const value = $(`capacity-${kind}-value`);
    const meter = $(`capacity-${kind}-meter`);
    const detail = $(`capacity-${kind}-meta`);
    if (!value || !meter || !detail || !Number.isFinite(Number(percent))) return;
    const safePercent = Math.max(0, Math.min(100, Number(percent)));
    value.textContent = `${Math.round(safePercent)}%`;
    meter.style.width = `${safePercent}%`;
    detail.textContent = meta;
  };
  const memorySnapshot = () => {
    const totalRam = Number(hardware?.totalMemoryBytes);
    const freeRam = Number(hardware?.availableMemoryBytes ?? hardware?.freeMemoryBytes);
    const totalVram = Number(cachedVram?.totalVramBytes);
    const usedVram = Number(cachedVram?.usedVramBytes ?? cachedVram?.activeVramBytes);
    const ramGb = Number.isFinite(freeRam) ? freeRam / 1024 ** 3 : null;
    const vramGb = Number.isFinite(totalVram) && Number.isFinite(usedVram) ? Math.max(0, totalVram - usedVram) / 1024 ** 3 : null;
    return {
      totalRamGb: Number.isFinite(totalRam) ? totalRam / 1024 ** 3 : null,
      freeRamGb: ramGb,
      totalVramGb: Number.isFinite(totalVram) ? totalVram / 1024 ** 3 : null,
      freeVramGb: vramGb
    };
  };
  const renderRuntimeMemory = () => {
    const memory = memorySnapshot();
    const format = (value) => value === null ? "—" : `${value.toFixed(1)} GB`;
    const text = `RAM ${format(memory.freeRamGb)} free · VRAM ${format(memory.freeVramGb)} free`;
    const marketplace = $("marketplace-memory-status");
    const chat = $("chat-memory-status");
    if (marketplace) marketplace.textContent = text;
    if (chat) chat.textContent = text;
    return `${memory.freeRamGb}|${memory.freeVramGb}`;
  };
  const renderVram = (status) => {
    if (!status) return;
    const active = Number(status.activeVramBytes);
    const total = Number(status.totalVramBytes);
    const activeBytes = Number.isFinite(active) ? active : 0;
    const totalBytes = Number.isFinite(total) ? total : 0;
    const overCapacity = totalBytes > 0 && activeBytes > totalBytes;
    elements.vramActive.textContent = `${formatBytes(activeBytes)} / ${formatBytes(totalBytes)}`;
    elements.vramFreeable.textContent = formatBytes(Number.isFinite(Number(status.freeableVramBytes)) ? Number(status.freeableVramBytes) : 0);
    elements.vramContext.textContent = formatBytes(Number.isFinite(Number(status.estimatedContextOverheadBytes)) ? Number(status.estimatedContextOverheadBytes) : 0);
    elements.vramProgress.style.width = `${totalBytes > 0 ? Math.min(100, activeBytes / totalBytes * 100) : 0}%`;
    const panel = document.querySelector(".vram-panel");
    const card = document.querySelector(".capacity-card--vram");
    [panel, card].forEach((element) => element?.classList.toggle("is-over-capacity", overCapacity));
    updateCapacityCard("vram", totalBytes > 0 ? activeBytes / totalBytes * 100 : 0, `${formatBytes(activeBytes)} active · ${formatBytes(totalBytes)} total`);
    const warning = $("environment-warning");
    if (warning && overCapacity) {
      warning.hidden = false;
      warning.textContent = "Active model memory exceeds available VRAM. Inference may fall back to system RAM or run slowly.";
    } else if (warning && warning.textContent.startsWith("Active model memory exceeds")) {
      warning.hidden = true;
    }
  };
  const refreshVram = async () => {
    if (vramRequest) return vramRequest;
    vramRequest = window.api.getOllamaVramStatus(4096).then((status) => {
      cachedVram = status;
      renderVram(status);
      const memoryKey = renderRuntimeMemory();
      if (catalogue.length && memoryKey !== lastMemoryKey) {
        lastMemoryKey = memoryKey;
        renderCatalogue();
      }
      return status;
    }).catch((error) => {
      elements.vramActive.textContent = "N/A";
      elements.vramFreeable.textContent = "N/A";
      elements.vramContext.textContent = "N/A";
      elements.vramProgress.style.width = "0%";
      console.warn("Unable to retrieve Ollama VRAM status:", error.message);
      return null;
    }).finally(() => { vramRequest = null; });
    return vramRequest;
  };
  const modelInstalled = (model) => installedModels.find((installed) => installed.name.toLowerCase() === model.ollama.toLowerCase() || installed.name.toLowerCase().startsWith(`${model.ollama.toLowerCase()}:`));
  const specGb = (value) => Number.parseFloat(String(value).replace(",", "."));
  const compatibility = (model) => {
    const memory = memorySnapshot();
    if (memory.freeRamGb === null) return { state: "unknown", label: "CHECKING HARDWARE", reason: "Hardware telemetry is still being collected.", memory: "RAM / VRAM pending" };
    const minRam = specGb(model.minimum.ram); const minVram = specGb(model.minimum.vram);
    const recommendedRam = specGb(model.recommended.ram); const recommendedVram = specGb(model.recommended.vram);
    const hasVram = minVram > 0 || recommendedVram > 0;
    const enoughMinimum = memory.freeRamGb >= minRam && (!hasVram || (memory.freeVramGb !== null && memory.freeVramGb >= minVram));
    const enoughRecommended = memory.freeRamGb >= recommendedRam && (!recommendedVram || (memory.freeVramGb !== null && memory.freeVramGb >= recommendedVram));
    const memoryText = `free RAM ${memory.freeRamGb.toFixed(1)} GB${memory.freeVramGb === null ? "" : ` · free VRAM ${memory.freeVramGb.toFixed(1)} GB`}`;
    if (!enoughMinimum) return { state: "incompatible", label: "INSUFFICIENT MEMORY", reason: `Needs at least ${model.minimum.ram} RAM${minVram ? ` / ${model.minimum.vram} VRAM` : ""}; ${memoryText}.`, memory: memoryText };
    if (enoughRecommended) return { state: "full", label: "FITS CURRENTLY", reason: `Recommended profile fits available memory; ${memoryText}.`, memory: memoryText };
    return { state: "slow", label: "MINIMUM FIT / SLOW", reason: `Minimum fits, but recommended capacity may use system RAM or swap; ${memoryText}.`, memory: memoryText };
  };
  const openModelDetails = (model) => {
    const existing = $("model-modal"); if (existing) existing.remove();
    const modal = document.createElement("div"); modal.id = "model-modal"; modal.className = "modal-backdrop"; modal.innerHTML = `<article class="modal-card model-modal-card" role="dialog" aria-modal="true" aria-labelledby="model-modal-title"><button class="modal-close" type="button" aria-label="Close">×</button><div class="section-kicker">${model.category}</div><h2 id="model-modal-title"></h2><p class="section-lead"></p><div class="model-modal-tags"></div><dl class="spec-list"></dl><div class="modal-actions"></div></article>`;
    modal.querySelector("h2").textContent = model.name; modal.querySelector(".section-lead").textContent = model.description;
    modal.querySelector(".model-modal-tags").innerHTML = model.capabilities.map((item) => `<span class="model-tag">${item}</span>`).join("");
    modal.querySelector(".spec-list").innerHTML = [["Scale", model.scale], ["Architecture", model.architecture], ["Context window", model.context], ["License", model.license], ["Minimum (Q4_K_M)", `${model.minimum.ram} RAM / ${model.minimum.vram} VRAM`], ["Recommended", `${model.recommended.ram} RAM / ${model.recommended.vram} VRAM (${model.recommended.precision})`], ["Compatibility", model.badge]].map(([key, value]) => `<dt>${key}</dt><dd>${value}</dd>`).join("");
    modal.querySelector(".modal-close").addEventListener("click", () => modal.remove()); modal.addEventListener("click", (event) => { if (event.target === modal) modal.remove(); }); document.body.append(modal);
  };
  const deployModel = async (model, button) => {
    const task = createTaskTab(model);
    activeDownloadModel = model.name;
    updateModelProgress({ model: model.name, state: "preparing", percent: 0, message: "Starting Ollama pull..." });
    elements.cancelDownload.hidden = true;
    button.disabled = true; button.textContent = t("pulling", "Pulling...");
    try { const result = await window.api.deployService({ type: "model", model: model.ollama }); task.jobId = result.jobId; activeDownloadJobId = result.jobId; elements.cancelDownload.hidden = false; showToast(`Pull started for ${model.name}`); }
    catch (error) { showError(error); button.disabled = false; button.textContent = t("download", "Download"); }
  };
  const removeModel = async (model, button) => {
    button.disabled = true;
    try { await window.api.removeModel(model.ollama); await refreshInstalledModels(); showToast(`${model.name} removed`); }
    catch (error) { showError(error); button.disabled = false; }
  };
  const runModel = async (model, button) => {
    const task = createTaskTab(model);
    openTaskChat(task);
    button.disabled = true;
    try { await window.api.runModel(model.ollama); showToast(`Spuštění modelu ${model.name} bylo zahájeno.`); }
    catch (error) { showError(error); }
    finally { button.disabled = false; }
  };
  const smokeTestModel = async (model, button) => {
    button.disabled = true;
    const original = button.textContent;
    button.textContent = t("testing", "Testing...");
    try {
      const installed = modelInstalled(model);
      const result = await window.api.smokeTestModel(installed?.name || model.ollama);
      showToast(`${model.name}: ${result.response || "smoke test passed"}`);
    } catch (error) {
      showError(error);
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  };
  const downloadCustomModel = async (event) => {
    event.preventDefault();
    const input = $("custom-model-name");
    const button = event.currentTarget.querySelector("button");
    const model = input.value.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.\/:@-]{0,127}$/.test(model)) { showError(new Error("Zadejte platný název Ollama modelu.")); return; }
    button.disabled = true;
    try { const task = createTaskTab({ name: model, ollama: model }); activeDownloadModel = model; updateModelProgress({ model, state: "preparing", percent: 0, message: "Starting Ollama pull..." }); elements.cancelDownload.hidden = true; const result = await window.api.deployService({ type: "model", model }); task.jobId = result.jobId; activeDownloadJobId = result.jobId; elements.cancelDownload.hidden = false; input.value = ""; showToast(`Stahování modelu ${model} bylo zahájeno.`); }
    catch (error) { showError(error); }
    finally { button.disabled = false; }
  };
  const renderCatalogue = () => {
    const query = ($("model-search").value || "").toLowerCase(); const category = $("model-category").value;
    const visible = catalogue.filter((model) => (category === "all" || model.category === category) && `${model.name} ${model.description} ${model.capabilities.join(" ")}`.toLowerCase().includes(query)).sort((left, right) => (Number.parseFloat(left.minimum?.vram) || 0) - (Number.parseFloat(right.minimum?.vram) || 0));
    const root = $("model-catalogue"); root.replaceChildren();
    const groups = [...new Set(visible.map((model) => model.category))];
    groups.forEach((group) => { const section = document.createElement("section"); section.className = "model-group"; section.innerHTML = `<div class="model-group-heading"><h3>${group}</h3><span>${visible.filter((model) => model.category === group).length} engines</span></div><div class="model-grid"></div>`; const grid = section.querySelector(".model-grid");
      visible.filter((model) => model.category === group).forEach((model) => { const installed = modelInstalled(model); const fit = compatibility(model); const card = document.createElement("article"); card.className = "model-card"; card.dataset.modelId = model.id; card.innerHTML = `<button class="model-card-main" type="button"><span class="model-card-top"><span class="model-category">${model.category}</span><span class="model-status ${installed ? "is-installed" : ""}">${installed ? "Installed" : "Available"}</span></span><h4></h4><p class="model-description"></p><span class="model-card-meta"></span><span class="model-digest"></span><span class="model-tags"></span><span class="model-performance" title=""></span><span class="model-memory-fit is-unknown"></span></button><div class="model-card-actions"><button class="button button-small button-secondary model-run" type="button">Try / Run</button><button class="button button-small button-secondary model-smoke" type="button">Smoke test</button><button class="button button-small button-primary model-download" type="button">Download</button><button class="button button-small button-secondary model-remove" type="button">Remove</button></div>`;
        card.querySelector("h4").textContent = model.name; card.querySelector(".model-description").textContent = model.description; card.querySelector(".model-card-meta").textContent = `${model.architecture} · ${model.context}`; if (installed?.digest) makeCopyable(card.querySelector(".model-digest"), installed.digest, "Model hash"); card.querySelector(".model-tags").innerHTML = model.capabilities.slice(0, 3).map((item) => `<span class="model-tag">${item}</span>`).join("");
        const performance = card.querySelector(".model-performance"); performance.textContent = model.vram || `~${model.minimum?.vram || "N/A"} VRAM`; performance.title = fit.reason; const memoryFit = card.querySelector(".model-memory-fit"); memoryFit.textContent = fit.memory || "Memory data pending"; memoryFit.title = fit.reason; memoryFit.className = `model-memory-fit is-${fit.state}`; const run = card.querySelector(".model-run"); const smoke = card.querySelector(".model-smoke"); const download = card.querySelector(".model-download"); const remove = card.querySelector(".model-remove");
        card.querySelector(".model-status").textContent = installed ? t("installed", "Installed") : t("available", "Available");
        run.textContent = t("tryRun", "Try / Run"); download.textContent = t("download", "Download"); remove.textContent = t("remove", "Remove");
        download.disabled = Boolean(installed); remove.disabled = !installed; smoke.disabled = !installed; run.addEventListener("click", () => runModel(model, run)); smoke.addEventListener("click", () => smokeTestModel(model, smoke)); download.addEventListener("click", () => deployModel(model, download)); remove.addEventListener("click", () => removeModel(model, remove)); card.querySelector(".model-card-main").addEventListener("click", () => openModelDetails(model)); grid.append(card);
      }); root.append(section);
    });
    $("catalogue-count").textContent = `${catalogue.length}`; $("installed-count").textContent = installedModelsLoaded ? `${installedModels.length} ${t("modelInstalled", "installed in Ollama")}` : t("checkingOllama", "Checking Ollama...");
  };
  const updateModelStatus = (models) => {
    const previous = installedModels.map((model) => model.name).sort().join("|");
    const next = models.map((model) => model.name).sort().join("|");
    installedModels = models;
    installedModelsLoaded = true;
    if (catalogue.length && previous !== next) renderCatalogue();
  };
  const loadCatalogue = async () => {
    try { const response = await fetch("data/models.json"); if (!response.ok) throw new Error("Model catalogue could not be loaded."); catalogue = await response.json(); [...new Set(catalogue.map((model) => model.category))].forEach((category) => { const option = document.createElement("option"); option.value = category; option.textContent = category; $("model-category").append(option); }); renderCatalogue(); }
    catch (error) { showError(error); $("model-catalogue").textContent = "Unable to load model catalogue."; }
  };

  const updateHardwareStatus = async () => { try { hardware = await window.api.checkHardware(); const memoryKey = renderRuntimeMemory(); if (catalogue.length && memoryKey !== lastMemoryKey) { lastMemoryKey = memoryKey; renderCatalogue(); } } catch (error) { hardware = null; renderRuntimeMemory(); showError(error); } };
  const appendDeploymentLog = (entry) => { const log = $("deployment-log"); log.hidden = false; log.textContent += `${entry.data}\n`; log.scrollTop = log.scrollHeight; };
  const updateModelProgress = (payload) => {
    const panel = $("model-progress");
    const percentValue = Number(payload.percent);
    const percent = Number.isFinite(percentValue) ? Math.max(0, Math.min(100, percentValue)) : 0;
    if (payload.model) activeDownloadModel = payload.model;
    const finished = payload.state === "complete" || payload.state === "error" || payload.state === "cancelled";
    panel.hidden = finished && payload.state !== "complete";
    panel.dataset.active = finished ? "false" : "true";
    if (elements.cancelDownload) {
      elements.cancelDownload.hidden = panel.hidden || panel.dataset.active !== "true";
      elements.cancelDownload.disabled = false;
    }
    $("download-model").textContent = activeDownloadModel || t("modelDownload", "Model download");
    document.getElementById("download-percent").textContent = `${percent}%`;
    document.getElementById("progress-bar-fill").style.width = `${percent}%`;
    const message = payload.message || "";
    const speedMbps = Number(payload.speedMbps);
    const speed = Number.isFinite(speedMbps) ? `${speedMbps.toFixed(2)} MB/s` : message.match(/(\d+(?:\.\d+)?\s*(?:KB|MB|GB)\/s)/i)?.[1];
    const size = message.match(/(\d+(?:\.\d+)?\s*(?:KB|MB|GB)\s*\/\s*\d+(?:\.\d+)?\s*(?:KB|MB|GB))/i);
    const etaSeconds = Number(payload.etaSeconds);
    const eta = Number.isFinite(etaSeconds) && etaSeconds > 0 ? ` · ETA ${Math.ceil(etaSeconds)}s` : "";
    $("download-speed").textContent = speed ? `${speed}${eta}` : (payload.state === "complete" ? t("downloadComplete", "Download complete") : t("transferring", "Transferring over SSH"));
    const total = Number(payload.total || payload.sizeBytes);
    const completed = Number(payload.completed);
    $("download-sizes").textContent = Number.isFinite(total) && total > 0 ? `${formatBytes(Number.isFinite(completed) ? completed : 0)} / ${formatBytes(total)}` : (size ? size[1] : (message || t("calculating", "Calculating transfer size...")));
    window.cancelAnimationFrame(downloadProgressFrame);
    downloadProgressFrame = window.requestAnimationFrame(() => {
      document.getElementById("progress-bar-fill").style.width = percent + "%";
      panel.querySelector(".progress-track").setAttribute("aria-valuenow", String(percent));
    });
    if (payload.state === "complete") {
      $("download-speed").textContent = t("downloadComplete", "Download complete");
      $("download-sizes").textContent = t("modelInstalledRemote", "Model installed on remote host");
    }
    if (payload.state === "error") $("download-speed").textContent = t("downloadFailed", "Download failed");
  };
  const renderTelemetry = (telemetry) => {
    if (!telemetry) return;
    elements.error.hidden = true;
    const vitals = $("server-vitals");
    const cpuVital = $("vital-cpu");
    const ramVital = $("vital-ram");
    const diskVital = $("vital-disk");
    if (vitals && cpuVital && ramVital && diskVital) {
      const rootDisk = telemetry.disk?.filesystems?.find((filesystem) => filesystem.mount === "/");
      vitals.hidden = false;
      cpuVital.textContent = Number.isFinite(telemetry.cpuUsagePercent) ? `${telemetry.cpuUsagePercent}%` : "—";
      ramVital.textContent = telemetry.memory
        ? `${(telemetry.memory.usedMb / 1024).toFixed(1)} / ${(telemetry.memory.totalMb / 1024).toFixed(1)} GB`
        : "—";
      diskVital.textContent = rootDisk ? `${rootDisk.usagePercent}% · ${formatBytes(rootDisk.usedBytes)} / ${formatBytes(rootDisk.totalBytes)}` : "—";
    }
    renderDockerStatus(telemetry.docker);
    elements.temperature.textContent = telemetry.cpuTemperatureC === null ? "N/A" : telemetry.cpuTemperatureC.toFixed(1);
    if (telemetry.cpuUsagePercent !== null) { addHistoryPoint("cpu", telemetry.cpuUsagePercent); elements.chartCpuValue.textContent = `${telemetry.cpuUsagePercent}%`; }
    if (telemetry.networkBytesPerSecond !== null) { addHistoryPoint("network", telemetry.networkBytesPerSecond); elements.chartNetworkValue.textContent = `${(telemetry.networkBytesPerSecond / 1024).toFixed(1)} KB/s`; }
    if (telemetry.memory) { elements.ramUsage.textContent = (telemetry.memory.usedMb / 1024).toFixed(1); elements.ramTotal.textContent = (telemetry.memory.totalMb / 1024).toFixed(1); elements.ramProgress.style.width = `${telemetry.memory.usagePercent}%`; addHistoryPoint("ram", telemetry.memory.usagePercent); elements.chartRamValue.textContent = `${telemetry.memory.usagePercent}%`; updateCapacityCard("ram", telemetry.memory.usagePercent, `${(telemetry.memory.usedMb / 1024).toFixed(1)} / ${(telemetry.memory.totalMb / 1024).toFixed(1)} GB`); }
    if (telemetry.disk) { const diskRate = (telemetry.disk.readBytesPerSecond || 0) + (telemetry.disk.writeBytesPerSecond || 0); addHistoryPoint("disk", diskRate); elements.chartDiskValue.textContent = `${(diskRate / 1024 / 1024).toFixed(1)} MB/s`; renderStorage(telemetry.disk); }
    renderChart("cpu-chart", history.cpu, "#2ea043", 0, 100); renderChart("ram-chart", history.ram, "#56d364", 0, 100); renderChart("network-chart", history.network, "#8b949e"); renderChart("disk-chart", history.disk, "#c9d1d9"); elements.updated.textContent = `Updated ${new Date(telemetry.timestamp).toLocaleTimeString()}`;
  };
  const refresh = async () => {
    if (cachedTelemetry) renderTelemetry(cachedTelemetry);
    if (cachedVram) renderVram(cachedVram);
    if (refreshInFlight) return;
    refreshInFlight = true;
    telemetryRequest = window.api.getTelemetry().then((telemetry) => {
      cachedTelemetry = telemetry;
      renderTelemetry(telemetry);
      return telemetry;
    }).catch((error) => { showError(error); return null; });
    await Promise.allSettled([telemetryRequest, refreshVram()]);
    refreshInFlight = false;
  };
  const setRefreshTimer = () => {
    window.clearInterval(refreshTimer);
    refreshTimer = window.setInterval(refresh, appSettings.refreshIntervalSeconds * 1000);
    const logModal = $("docker-logs-modal");
    if (logModal) {
      window.clearInterval(dockerLogTimer);
      dockerLogTimer = window.setInterval(async () => {
        try {
          const result = await window.api.dockerAction("logs", logModal.dataset.containerName);
          if (!result.success) throw new Error(result.error || "Container logs could not be refreshed.");
          if (logModal.isConnected) logModal.querySelector(".docker-logs-output").textContent = result.output || "No logs returned.";
        } catch (error) {
          if (logModal.isConnected) logModal.querySelector(".docker-logs-output").textContent = `Unable to refresh logs: ${error.message}`;
        }
      }, appSettings.refreshIntervalSeconds * 1000);
    }
  };

  const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[character]));
  const markdownToHtml = (value, streaming = false) => {
    let html = escapeHtml(value);
    html = html.replace(/```([\w+-]*)\n?([\s\S]*?)(?:```|$)/g, (_match, language, code) => `<pre class="chat-code"><button type="button" class="copy-code" data-code="${encodeURIComponent(code)}">Copy Code</button><code class="language-${language || "text"}">${code}</code></pre>`);
    html = html.replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/\n/g, "<br>");
    return streaming ? html : html;
  };
  const bindCopyButtons = (root) => root.querySelectorAll(".copy-code").forEach((button) => button.addEventListener("click", async () => {
    await navigator.clipboard.writeText(decodeURIComponent(button.dataset.code));
    button.textContent = t("copied", "Copied");
  }));

  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-copy-value]");
    if (target) void copyValue(target.dataset.copyValue, target.dataset.copyLabel || "Value");
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = event.target.closest("[data-copy-value]");
    if (!target) return;
    event.preventDefault();
    void copyValue(target.dataset.copyValue, target.dataset.copyLabel || "Value");
  });

  const initializeChat = () => {
    $("chat-model-select").addEventListener("change", (event) => { setChatModel(event.target.value); $("chat-messages").replaceChildren(); });
    $("clear-chat").addEventListener("click", () => { $("chat-messages").replaceChildren(); chatResponse = null; });
    const input = $("chat-prompt");
    input.addEventListener("input", () => { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 180)}px`; });
    input.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); $("chat-form").requestSubmit(); } });
    $("chat-stop").addEventListener("click", async () => {
      const response = chatResponse;
      if (!response?.requestId || !response.streaming) return;
      response.cancelled = true;
      response.streaming = false;
      $("chat-stop").hidden = true;
      $("chat-send").disabled = !chatModel;
      try { await window.api.cancelChat(response.requestId); }
      catch (error) { console.error("[Chat] Unable to cancel generation:", error); }
    });
    window.api.onChatChunk((payload) => {
      if (payload.requestId !== chatResponse?.requestId || chatResponse.cancelled) return;
      if (payload.type === "token") chatResponse.querySelector(".chat-markdown").insertAdjacentHTML("beforeend", markdownToHtml(payload.data, true));
      if (payload.type === "error") chatResponse.querySelector(".chat-markdown").insertAdjacentHTML("beforeend", `<p class="chat-error">${escapeHtml(payload.data)}</p>`);
      if (payload.type === "done" || payload.type === "error") { chatResponse.streaming = false; bindCopyButtons(chatResponse); $("chat-stop").hidden = true; $("chat-send").disabled = !chatModel; }
      $("chat-messages").scrollTop = $("chat-messages").scrollHeight;
    });
    $("chat-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!chatModel || chatResponse?.streaming) return;
      const prompt = input.value.trim();
      if (!prompt) return;
      const messages = $("chat-messages");
      const user = document.createElement("article"); user.className = "chat-message chat-message--user"; user.textContent = prompt; messages.append(user);
      chatResponse = document.createElement("article"); chatResponse.className = "chat-message chat-message--assistant"; chatResponse.requestId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; chatResponse.streaming = true; chatResponse.cancelled = false; chatResponse.innerHTML = '<div class="chat-markdown"></div>'; messages.append(chatResponse);
      input.value = ""; input.style.height = "auto"; $("chat-send").disabled = true; $("chat-stop").hidden = false;
      try { await window.api.sendChatPrompt(chatModel, prompt, chatResponse.requestId); }
      catch (error) { if (!chatResponse.cancelled) chatResponse.querySelector(".chat-markdown").innerHTML = `<p class="chat-error">${escapeHtml(error.message)}</p>`; }
      finally { chatResponse.streaming = false; $("chat-send").disabled = !chatModel; $("chat-stop").hidden = true; }
    });
  };
  const applySettings = (settings) => {
    appSettings = { ...appSettings, ...settings };
    $("setting-deployment-directory").value = appSettings.remoteDeploymentDirectory;
    $("setting-refresh-interval").value = String(appSettings.refreshIntervalSeconds);
    $("setting-density").value = appSettings.viewDensity;
    $("setting-ssh-timeout").value = String(appSettings.sshTimeoutSeconds);
    $("setting-auto-pull").checked = appSettings.autoPullLatest;
    $("setting-telemetry").checked = appSettings.telemetryEnabled;
    document.body.classList.toggle("density-compact", appSettings.viewDensity === "compact");
    $("telemetry-save-status").textContent = t(appSettings.telemetryEnabled ? "telemetryEnabled" : "telemetryDisabled", appSettings.telemetryEnabled
      ? "Enabled by default. Your choice is saved on this computer."
      : "Disabled. Your choice is saved on this computer.");
    setRefreshTimer();
  };
  const loadSettings = async () => {
    try {
      applySettings(await window.api.getSettings());
    } catch (error) {
      showError(error);
    }
  };
  const closeComposeModal = () => {
    if (composeRunning) return;
    $("compose-modal").hidden = true;
  };
  $("open-compose-modal").addEventListener("click", () => {
    $("compose-modal").hidden = false;
    $("compose-stack-name").focus();
  });
  $("close-compose-modal").addEventListener("click", closeComposeModal);
  $("cancel-compose").addEventListener("click", closeComposeModal);
  $("compose-modal").addEventListener("click", (event) => {
    if (event.target === $("compose-modal")) closeComposeModal();
  });
  $("compose-yaml").addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    event.preventDefault();
    const editor = event.currentTarget;
    const lineStart = editor.value.lastIndexOf("\n", editor.selectionStart - 1) + 1;
    if (event.shiftKey) {
      const indentation = editor.value.slice(lineStart).match(/^ {1,2}/)?.[0] || "";
      if (!indentation) return;
      editor.setRangeText("", lineStart, lineStart + indentation.length, "select");
      editor.setSelectionRange(Math.max(lineStart, editor.selectionStart - indentation.length), Math.max(lineStart, editor.selectionEnd - indentation.length));
      return;
    }
    editor.setRangeText("  ", editor.selectionStart, editor.selectionEnd, "end");
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("compose-modal").hidden) closeComposeModal();
  });
  window.api.onComposeLog((entry) => {
    if (!composeRunning) return;
    if (!composeJobId) composeJobId = entry.jobId;
    if (entry.jobId !== composeJobId) return;
    const log = $("compose-log");
    $("compose-log-wrap").hidden = false;
    if (entry.data) {
      log.append(document.createTextNode(`${entry.data}${entry.data.endsWith("\n") ? "" : "\n"}`));
      log.scrollTop = log.scrollHeight;
    }
    if (entry.type === "info") setComposeStatus("uploading");
    if (entry.type === "stdout" || entry.type === "stderr") setComposeStatus("deploying");
    if (entry.type === "complete") setComposeStatus("complete");
    if (entry.type === "error") setComposeStatus("failed");
  });
  $("compose-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (composeRunning) return;
    const stackName = $("compose-stack-name").value.trim();
    const composeYaml = $("compose-yaml").value;
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(stackName)) {
      showError(new Error(t("composeNameError", "Enter a valid Compose project name (lowercase letters, numbers, underscores, and hyphens).")));
      return;
    }
    if (!composeYaml.trim() || new TextEncoder().encode(composeYaml).length > 512 * 1024) {
      showError(new Error(t("composeYamlError", "Compose YAML must contain up to 512 KB of content.")));
      return;
    }
    composeRunning = true;
    composeJobId = "";
    $("compose-log").textContent = "";
    $("compose-log-wrap").hidden = false;
    setComposeStatus("uploading");
    $("deploy-compose").disabled = true;
    $("cancel-compose").disabled = true;
    $("close-compose-modal").disabled = true;
    try {
      const result = await window.api.deployCompose({ stackName, composeYaml });
      composeJobId = result.jobId;
      if (!result.success) throw new Error("Compose deployment did not complete successfully.");
      if (composeStatusKey !== "complete") {
        $("compose-log").append(document.createTextNode(t("composeSuccess", "{stack} deployed.").replace("{stack}", stackName) + "\n"));
      }
      setComposeStatus("complete");
      showToast(t("composeSuccess", "{stack} deployed.").replace("{stack}", stackName));
      await refresh();
    } catch (error) {
      setComposeStatus("failed");
      $("compose-log").append(document.createTextNode(`${error.message}\n`));
      showError(error);
    } finally {
      composeRunning = false;
      $("deploy-compose").disabled = false;
      $("cancel-compose").disabled = false;
      $("close-compose-modal").disabled = false;
    }
  });
  $("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const updates = {
      remoteDeploymentDirectory: $("setting-deployment-directory").value.trim(),
      refreshIntervalSeconds: Number($("setting-refresh-interval").value),
      viewDensity: $("setting-density").value,
      sshTimeoutSeconds: Number($("setting-ssh-timeout").value),
      autoPullLatest: $("setting-auto-pull").checked
    };
    const status = $("settings-save-status");
    try {
      const settings = await window.api.saveSettings(updates);
      applySettings(settings);
      settingsStatusKey = "settingsSaved";
      status.textContent = t(settingsStatusKey, "Settings saved.");
    } catch (error) {
      status.textContent = "";
      showError(error);
    }
  });
  $("setting-telemetry").addEventListener("change", async (event) => {
    const toggle = event.currentTarget;
    toggle.disabled = true;
    try {
      const settings = await window.api.saveSettings({ telemetryEnabled: toggle.checked });
      appSettings = { ...appSettings, ...settings };
      $("telemetry-save-status").textContent = t(settings.telemetryEnabled ? "telemetryEnabled" : "telemetryDisabled", settings.telemetryEnabled
        ? "Enabled by default. Your choice is saved on this computer."
        : "Disabled. Your choice is saved on this computer.");
    } catch (error) {
      toggle.checked = !toggle.checked;
      showError(error);
    } finally {
      toggle.disabled = false;
    }
  });
  $("prune-images").addEventListener("click", async (event) => {
    if (!window.confirm(t("pruneConfirm", "Remove all unused Docker images from the connected host? Images used by containers will be kept."))) return;
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await window.api.pruneDockerImages();
      if (!result.success) throw new Error(result.error || "Unused Docker images could not be pruned.");
      showToast(result.output || t("pruneSuccess", "Unused Docker images pruned."));
    } catch (error) {
      showError(error);
    } finally {
      button.disabled = false;
    }
  });
  $("open-repository").addEventListener("click", async () => {
    try {
      await window.api.openRepository();
    } catch (error) {
      showError(error);
    }
  });
  $("dashboard-tabs").addEventListener("click", (event) => {
    const tab = event.target.closest("[data-dashboard-tab]");
    if (!tab || event.target.closest(".temporary-tab-close")) return;
    setDashboardTab(tab.dataset.dashboardTab);
  });
  $("dashboard-tabs").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const tab = event.target.closest("[data-dashboard-tab]");
    if (!tab || event.target.closest(".temporary-tab-close")) return;
    event.preventDefault();
    setDashboardTab(tab.dataset.dashboardTab);
  });
  document.querySelectorAll("[data-dashboard-tab]:not(#dashboard-tabs [data-dashboard-tab])").forEach((tab) => tab.addEventListener("click", () => setDashboardTab(tab.dataset.dashboardTab)));
  $("model-search").addEventListener("input", renderCatalogue); $("model-category").addEventListener("change", renderCatalogue); $("custom-model-form").addEventListener("submit", downloadCustomModel);
  elements.flushVram.addEventListener("click", async () => { elements.flushVram.disabled = true; try { await window.api.flushOllamaVram(); await refreshVram(); showToast("VRAM flushed."); } catch (error) { showError(error); } finally { elements.flushVram.disabled = false; } });
  const requestPowerAction = (action, label) => {
    if (!window.confirm(`Are you sure you want to ${label} the remote server?`)) return;
    window.api.powerAction(action).then(() => showToast(`${label[0].toUpperCase()}${label.slice(1)} requested.`)).catch(showError);
  };
  $("restart-server").addEventListener("click", () => requestPowerAction("restart", "reboot"));
  $("shutdown-server").addEventListener("click", () => requestPowerAction("shutdown", "shutdown"));
  $("start-chat")?.addEventListener("click", () => { $("chat-panel").hidden = false; $("chat-prompt").focus(); });
  window.addEventListener("shipai:language-changed", () => {
    populateChatModels();
    if (catalogue.length) renderCatalogue();
    if (cachedTelemetry?.docker) renderDockerStatus(cachedTelemetry.docker);
    $("telemetry-save-status").textContent = t(appSettings.telemetryEnabled ? "telemetryEnabled" : "telemetryDisabled", "Your choice is saved on this computer.");
    if (settingsStatusKey) $("settings-save-status").textContent = t(settingsStatusKey, "Settings saved.");
    setComposeStatus(composeStatusKey);
  });
  const onPullProgress = (data) => {
    const percent = Math.max(0, Math.min(100, Number(data.percent)));
    if (!Number.isFinite(percent)) return;
    document.getElementById("download-percent").textContent = `${percent}%`;
    document.getElementById("progress-bar-fill").style.width = `${percent}%`;
    const speedMbps = Number(data.speedMbps);
    if (Number.isFinite(speedMbps)) document.getElementById("download-speed").textContent = `${speedMbps.toFixed(2)} MB/s`;
    const total = Number(data.total || data.sizeBytes);
    const completed = Number(data.completed);
    if (Number.isFinite(total) && total > 0) {
      document.getElementById("download-sizes").textContent = `${formatBytes(Number.isFinite(completed) ? completed : 0)} / ${formatBytes(total)}`;
    }
    updateModelProgress({ ...data, state: data.status === "success" ? "complete" : "downloading" });
  };
  window.api.onOllamaPullProgress(onPullProgress); window.api.onDeploymentLog((entry) => { updateTaskLog(entry); }); window.api.onInstallProgress((entry) => { updateTaskLog(entry); }); window.api.onModelProgress((payload) => { const wasCancelled = cancelledDownloadJobs.has(payload.jobId); if (!wasCancelled) updateModelProgress(payload); updateTaskProgress(payload); if (payload.state === "complete" || payload.state === "error" || payload.state === "cancelled") { const task = [...taskTabs.values()].find((item) => item.jobId === payload.jobId); if (payload.jobId === activeDownloadJobId) activeDownloadJobId = ""; if ((payload.state === "error" || payload.state === "cancelled") && task) taskTabs.delete(task.taskId); if (task && payload.state === "complete" && !wasCancelled) openTaskChat(task); if (payload.state === "error" && !wasCancelled && payload.message !== "Model download cancelled.") showError(new Error(payload.message || "Model download failed.")); if (payload.state === "complete" && !wasCancelled) void refreshInstalledModels(); if (wasCancelled) cancelledDownloadJobs.delete(payload.jobId); } });
  elements.containerGrid?.addEventListener("click", (event) => {
    const copyButton = event.target.closest("[data-copy-url]");
    if (copyButton) {
      const url = copyButton.parentElement?.querySelector(".container-url")?.textContent;
      if (url) navigator.clipboard.writeText(url).then(() => showToast("URL copied.")).catch(showError);
      return;
    }
    const button = event.target.closest("[data-docker-action]");
    if (button) void dockerAction(button);
  });
  renderDockerPresets();
  $("docker-presets")?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-docker-preset]");
    if (button) void launchDockerPreset(button);
  });
  window.api.onConnectionState((payload) => {
    const reconnecting = payload?.state === "reconnecting";
    const layout = document.querySelector(".dashboard-layout");
    const lostView = $("connection-lost-view");
    if (reconnecting) {
      if (layout) layout.hidden = false;
      if (lostView) lostView.hidden = true;
      showError(new Error(`Connection interrupted. Retrying automatically (attempt ${payload.attempt || 1})...`));
      return;
    }
    if (payload?.state === "connected") {
      if (lostView) lostView.hidden = true;
      if (layout) layout.hidden = false;
      elements.error.hidden = true;
      window.clearInterval(refreshTimer); window.clearInterval(modelSyncTimer); window.clearInterval(hardwareSyncTimer);
      setRefreshTimer();
      modelSyncTimer = window.setInterval(() => { void refreshInstalledModels(); }, 10000);
      hardwareSyncTimer = window.setInterval(() => { void updateHardwareStatus(); }, 10000);
      void refresh();
      return;
    }
    window.clearInterval(refreshTimer); window.clearInterval(modelSyncTimer); window.clearInterval(hardwareSyncTimer);
    if (layout) layout.hidden = true;
    if (lostView) lostView.hidden = false;
  });
  $("reconnect-button")?.addEventListener("click", async () => { $("reconnect-button").disabled = true; try { await window.api.reconnect(); } catch (error) { showError(error); } finally { $("reconnect-button").disabled = false; } });
  elements.cancelDownload?.addEventListener("click", async () => { const cancelledJobId = activeDownloadJobId; if (!cancelledJobId) return; cancelledDownloadJobs.add(cancelledJobId); const cancelledModel = activeDownloadModel; activeDownloadJobId = ""; const panel = $("model-progress"); panel.hidden = true; panel.dataset.active = "false"; elements.cancelDownload.hidden = true; elements.cancelDownload.disabled = true; const task = [...taskTabs.values()].find((item) => item.jobId === cancelledJobId); if (task) taskTabs.delete(task.taskId); try { await window.api.cancelOllamaPull(cancelledJobId); } catch { } showToast(`${cancelledModel || "Model"} download cancelled.`);   }); setDashboardTab("overview"); initializeChat(); loadCatalogue(); void loadSettings(); void updateHardwareStatus(); void refresh(); void refreshInstalledModels(); setRefreshTimer(); modelSyncTimer = window.setInterval(() => { void refreshInstalledModels(); }, 10000); hardwareSyncTimer = window.setInterval(() => { void updateHardwareStatus(); }, 10000);
  elements.disconnect.addEventListener("click", async () => { window.clearInterval(refreshTimer); window.clearInterval(modelSyncTimer); await window.api.disconnect(); window.location.assign("index.html"); });
})();
