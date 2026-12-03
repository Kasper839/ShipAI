"use strict";

const path = require("node:path");
const fs = require("node:fs");
const { app, BrowserWindow, Notification, ipcMain, shell } = require("electron");
const { initialize: initializeAptabase, trackEvent } = require("@aptabase/electron/main");

console.log("[Telemetry] Initializing Aptabase.");
const aptabaseInitialization = initializeAptabase("A-EU-1183070188")
  .then(() => {
    console.log("[Telemetry] Aptabase initialized.");
    return true;
  })
  .catch((error) => {
    console.error("[Telemetry] Aptabase initialization failed:", error instanceof Error ? error.message : String(error));
    return false;
  });

const { Client } = require("ssh2");
const { SshManager } = require("./sshManager");
const profileStore = require("./profileStore");
const settingsStore = require("./settingsStore");
const dockerInitScript = fs.readFileSync(path.join(__dirname, "docker-init.sh"), "utf8");

let telemetryEnabled = true;
const pendingTelemetry = new Set();
let allowQuitAfterTelemetry = false;
let telemetryQuitPending = false;
let telemetrySessionTimer = null;

let mainWindow;
let sshClient = null;
let sshConnection = null;
const sshManager = new SshManager(() => sshClient);
let remoteStatusCache = { expiresAt: 0, value: null, pending: null };
let dockerRepairPending = null;
let lastCredentials = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let intentionalDisconnect = false;
const activeModelDownloads = new Map();
const cancelledModelDownloads = new Set();
let environmentStatus = {
  initialized: false,
  ok: false,
  missingComponents: [],
  error: "Environment initialization has not run."
};

const sendToRenderer = (channel, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
};

const trackTelemetry = (event) => {
  if (!telemetryEnabled) {
    console.log(`[Telemetry] Skipping "${event}" because telemetry is disabled.`);
    return Promise.resolve(false);
  }
  const send = aptabaseInitialization.then(async (initialized) => {
    if (!initialized || !telemetryEnabled) return false;
    const properties = {
      app_version: app.getVersion(),
      platform: process.platform,
      run_mode: app.isPackaged ? "packaged_app" : "dev_editor"
    };
    console.log(`[Telemetry] Sending "${event}".`, properties);
    await trackEvent(event, properties);
    console.log(`[Telemetry] Aptabase request finished for "${event}".`);
    return true;
  }).catch((error) => {
    console.error(`[Telemetry] Event "${event}" failed:`, error instanceof Error ? error.message : String(error));
    return false;
  });
  pendingTelemetry.add(send);
  void send.then(() => pendingTelemetry.delete(send));
  return send;
};

const setTelemetryEnabled = (enabled) => {
  telemetryEnabled = enabled;
  if (telemetrySessionTimer) {
    clearInterval(telemetrySessionTimer);
    telemetrySessionTimer = null;
  }
  if (telemetryEnabled) {
    telemetrySessionTimer = setInterval(() => {
      void trackTelemetry("app_session_heartbeat");
    }, 15 * 60 * 1000);
    telemetrySessionTimer.unref();
  }
};

const getGithubStats = async () => {
  try {
    const response = await fetch("https://api.github.com/repos/Kasper839/ShipAI", {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "ShipAI" },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return null;
    const data = await response.json();
    return {
      stars: Number.isInteger(data.stargazers_count) ? data.stargazers_count : 0,
      forks: Number.isInteger(data.forks_count) ? data.forks_count : 0,
      openIssues: Number.isInteger(data.open_issues_count) ? data.open_issues_count : 0
    };
  } catch {
    return null;
  }
};

const notifyModelDownload = (success, message) => {
  if (Notification.isSupported()) {
    new Notification({
      title: success ? "ShipAI: model ready" : "ShipAI: model download failed",
      body: message
    }).show();
  }
};

const connectionError = (error) => {
  const code = error && typeof error === "object" ? error.code : "";
  const messages = {
    ECONNREFUSED: "Connection refused. Verify the SSH service and port.",
    ECONNRESET: "The server closed the SSH connection.",
    ETIMEDOUT: `The server did not respond within ${settingsStore.getSettings().sshTimeoutSeconds} seconds.`,
    ENOTFOUND: "The host could not be found. Check the IP address or hostname.",
    EHOSTUNREACH: "The host is unreachable from this computer.",
    EAI_AGAIN: "The host name could not be resolved. Try again."
  };
  const message = messages[code] || (error instanceof Error ? error.message : String(error));
  console.error("[SSH] connection failure", { code: code || "UNKNOWN", message });
  return new Error(message || "The SSH operation failed.");
};

const closeSshConnection = () => {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (sshClient) {
    sshClient.end();
    sshClient = null;
  }
  sshConnection = null;
  sshManager.clearSession();
  remoteStatusCache = { expiresAt: 0, value: null, pending: null };
};

const scheduleReconnect = () => {
  if (intentionalDisconnect || !lastCredentials || reconnectTimer) return;
  reconnectAttempt += 1;
  const delay = Math.min(30000, 1000 * (2 ** Math.min(reconnectAttempt - 1, 5)));
  sendToRenderer("ssh:connection-state", {
    state: "reconnecting",
    attempt: reconnectAttempt,
    delay,
    reason: "Connection lost. Retrying automatically."
  });
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try {
      await connectSsh(lastCredentials, { preserveReconnectState: true });
      reconnectAttempt = 0;
      sendToRenderer("ssh:connection-state", { state: "connected", reason: "Connection restored." });
    } catch (error) {
      console.warn("[SSH] automatic reconnect failed:", error.message);
      scheduleReconnect();
    }
  }, delay);
};

const executeRemoteResult = (command, options = {}) => sshManager.execute(command, {
  timeoutMs: options.timeoutMs || 10000,
  input: options.input || "",
  onStdout: options.onStdout,
  onStderr: options.onStderr
});

const executeRemote = async (command, options = {}) => {
  const result = await executeRemoteResult(command, options);
  if (result.code !== 0) {
    throw new Error(result.stderr || `Remote command exited with code ${result.code}.`);
  }
  return result.stdout;
};

const executeOllamaRemote = async (command, options = {}) => {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await executeRemote(command, options);
    } catch (error) {
      lastError = error;
      if (attempt === 2) break;
      if (!sshClient) {
        scheduleReconnect();
        await wait(Math.min(5000, 1000 * (attempt + 1)));
      } else {
        await wait(500 * (attempt + 1));
      }
    }
  }
  throw lastError;
};

const dockerCommand = (argumentsText) => `if docker info >/dev/null 2>&1; then docker ${argumentsText}; else sudo -n docker ${argumentsText}; fi`;

const missingComponentsFrom = (output) => {
  const missing = new Set();
  const text = `${output.stdout || ""}\n${output.stderr || ""}`.toLowerCase();
  if (/modprobe:.*not found|modprobe:.*no such file|br_netfilter.*not found/.test(text)) missing.add("br_netfilter");
  if (/systemctl:.*not found|systemctl:.*no such file/.test(text)) missing.add("systemd");
  if (/containerd.*(not found|no such file)|unit containerd.*not found/.test(text)) missing.add("containerd");
  if (/docker.*(not found|no such file)|unit docker.*not found/.test(text)) missing.add("docker");
  if (/sudo:.*(password is required|a terminal is required|not found)|permission denied/.test(text)) missing.add("sudo-permission");
  if (missing.size === 0 && text) missing.add("docker-environment");
  return [...missing];
};

const initializeEnvironment = async () => {
  const setupCommand = "sudo -n modprobe br_netfilter && sudo -n systemctl reset-failed docker && sudo -n systemctl enable --now containerd docker";
  try {
    const cachedPassword = sshManager.getCachedSudoPassword();
    const result = cachedPassword
      ? await executeRemoteResult("sudo -S -p '' -v && sudo -n modprobe br_netfilter && sudo -n systemctl reset-failed docker && sudo -n systemctl enable --now containerd docker", { input: `${cachedPassword}\n`, timeoutMs: 300000 })
      : await executeRemoteResult(setupCommand, { timeoutMs: 300000 });
    if (result.code === 0) {
      environmentStatus = {
        initialized: true,
        ok: true,
        missingComponents: [],
        error: null
      };
    } else {
      environmentStatus = {
        initialized: true,
        ok: false,
        missingComponents: missingComponentsFrom(result),
        error: result.stderr || "Docker environment initialization failed."
      };
    }
  } catch (error) {
    environmentStatus = {
      initialized: true,
      ok: false,
      missingComponents: ["ssh-execution"],
      error: error.message || "Docker environment initialization failed."
    };
  }
  return environmentStatus;
};

const connectSsh = (credentials, options = {}) => new Promise((resolve, reject) => {
  console.log("[SSH] connecting", {
    host: credentials.host,
    port: credentials.port,
    username: credentials.username
  });
  intentionalDisconnect = false;
  if (!options.preserveReconnectState) {
    lastCredentials = { ...credentials };
    reconnectAttempt = 0;
  }
  closeSshConnection();
  environmentStatus = {
    initialized: false,
    ok: false,
    missingComponents: [],
    error: "Environment initialization is in progress."
  };
  const client = new Client();
  let settled = false;
  let timeoutId;
  const cleanupFailedConnection = () => {
    clearTimeout(timeoutId);
    client.removeAllListeners();
    client.end();
  };
  const fail = (error) => {
    if (!settled) {
      settled = true;
      console.error("[SSH] connection rejected", {
        host: credentials.host,
        port: credentials.port,
        username: credentials.username,
        error: error instanceof Error ? error.message : String(error)
      });
      cleanupFailedConnection();
      reject(connectionError(error));
    }
  };

  const verifyRemoteExecution = () => {
    client.exec("uptime", (error, stream) => {
      if (error) {
        fail(error);
        return;
      }
      let output = "";
      let stderr = "";
      stream.on("data", (chunk) => { output += chunk.toString(); });
      stream.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      stream.once("error", fail);
      stream.once("close", (code) => {
        if (code !== 0 || !output.trim()) {
          fail(new Error(stderr.trim() || "The SSH connection was authenticated but remote execution failed."));
          return;
        }
        clearTimeout(timeoutId);
        sshClient = client;
        sshConnection = {
          host: credentials.host,
          port: credentials.port,
          username: credentials.username
        };
        sshManager.setCachedSudoPassword(credentials.sudoPassword);
        initializeEnvironment().then((initialization) => {
          settled = true;
          resolve({
            host: credentials.host,
            port: credentials.port,
            username: credentials.username,
            verification: "uptime",
            environment: initialization
          });
        }).catch((initializationError) => {
          settled = true;
          resolve({
            host: credentials.host,
            port: credentials.port,
            username: credentials.username,
            verification: "uptime",
            environment: {
              initialized: true,
              ok: false,
              missingComponents: ["docker-environment"],
              error: initializationError.message
            }
          });
        });
      });
    });
  };

  client.once("ready", () => {
    if (settled) return;
    verifyRemoteExecution();
  });
  client.once("error", (error) => {
    console.error("[SSH] client error", { code: error?.code || "UNKNOWN", message: error?.message || String(error) });
    fail(error);
  });
  client.once("close", () => {
    if (sshClient === client) {
      sshClient = null;
      sshConnection = null;
      sshManager.clearSession();
      remoteStatusCache = { expiresAt: 0, value: null, pending: null };
      sendToRenderer("ssh:connection-state", { state: "disconnected", reason: "The SSH connection was closed by the server or network." });
      scheduleReconnect();
    }
  });
  const timeoutMs = settingsStore.getSettings().sshTimeoutSeconds * 1000;
  timeoutId = setTimeout(() => fail(new Error(`SSH connection timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`)), timeoutMs);

  const auth = {
    host: credentials.host,
    port: credentials.port,
    username: credentials.username,
    readyTimeout: timeoutMs,
    tryKeyboard: false
  };
  auth.password = credentials.password;
  try {
    client.connect(auth);
  } catch (error) {
    fail(error);
  }
});

const validateCredentials = (credentials) => {
  if (!credentials || typeof credentials !== "object") throw new Error("Connection details are required.");
  const host = typeof credentials.host === "string" ? credentials.host.trim() : "";
  const username = typeof credentials.username === "string" ? credentials.username.trim() : "";
  const port = Number(credentials.port);
  if (!host || host.length > 253) throw new Error("Enter a valid host or IP address.");
  if (!username || username.length > 128) throw new Error("Enter a valid username.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SSH port must be between 1 and 65535.");
  const password = typeof credentials.password === "string" ? credentials.password : "";
  if (!password) throw new Error("An SSH password is required.");
  const sudoPassword = typeof credentials.sudoPassword === "string" && credentials.sudoPassword.length > 0
    ? credentials.sudoPassword
    : password;
  return { ...credentials, host, username, port, password, sudoPassword };
};

const parseTemperature = (output) => {
  const match = output.match(/(-?\d+(?:\.\d+)?)\s*['°]?C/i);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
};

const parseMemory = (output) => {
  const line = output.split(/\r?\n/).find((entry) => /^\s*Mem:\s+/i.test(entry));
  if (!line) throw new Error("Unable to parse memory information from the server.");
  const columns = line.trim().split(/\s+/);
  const totalMb = Number(columns[1]);
  const availableMb = Number(columns[6] ?? columns[3]);
  if (!Number.isFinite(totalMb) || !Number.isFinite(availableMb)) throw new Error("Unable to parse memory information from the server.");
  const usedMb = Math.max(0, totalMb - availableMb);
  return {
    usedMb,
    totalMb,
    usagePercent: totalMb > 0 ? Math.round((usedMb / totalMb) * 100) : 0
  };
};

const parseDockerJson = (output) => output
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => {
    try {
      const container = JSON.parse(line);
      return {
        id: container.ID || container.Id || "",
        name: container.Names || container.Name || "",
        image: container.Image || "",
        status: container.Status || "",
        state: String(container.State || "").toLowerCase(),
        ports: container.Ports || ""
      };
    } catch (error) {
      return null;
    }
  })
  .filter((container) => container && container.name);

const parseOllamaModels = (output) => {
  try {
    const data = JSON.parse(output || "{\"models\":[]}");
    return Array.isArray(data.models)
      ? data.models.map((model) => ({
        name: model.name || model.model || "",
        size: Number(model.size || 0),
        digest: model.digest || "",
        modifiedAt: model.modified_at || null
      })).filter((model) => model.name)
      : [];
  } catch (error) {
    return [];
  }
};

const parseDockerInitialization = (result) => {
  const status = {};
  String(result.stdout || "").split(/\r?\n/).forEach((line) => {
    const match = line.match(/^SHIPAI_DOCKER_([A-Z]+)=(.*)$/);
    if (match) status[match[1].toLowerCase()] = match[2];
  });
  const ready = status.state === "ready" || status.state === "ready-sudo";
  return {
    state: ready ? "ready" : status.state || "repairing",
    binary: status.binary || "checking",
    service: status.service || "checking",
    socket: status.socket || "checking",
    elevated: status.state === "ready-sudo",
    message: ready
      ? (status.state === "ready-sudo" ? "Docker is ready with elevated access." : "Docker is ready.")
      : status.state === "unavailable" ? "Docker is not installed or this user cannot install it." : "Docker is being repaired over SSH."
  };
};

const ensureDocker = async () => {
  if (!sshClient) throw new Error("No SSH connection is active.");
  if (dockerRepairPending) return dockerRepairPending;
  dockerRepairPending = (async () => {
    const sudoPassword = sshManager.getCachedSudoPassword();
    if (sudoPassword) {
      await executeRemoteResult("sudo -S -p '' -v", { input: `${sudoPassword}\n`, timeoutMs: 10000 });
    }
    const result = await executeRemoteResult("sh -s", { input: dockerInitScript, timeoutMs: 300000 });
    const initialization = parseDockerInitialization(result);
    remoteStatusCache = { expiresAt: 0, value: null, pending: null };
    await getRemoteStatus();
    return initialization;
  })().catch((error) => {
    console.warn("[Docker] self-healing probe failed:", error.message);
    return {
      state: "repairing",
      binary: "unknown",
      service: "unknown",
      socket: "unknown",
      elevated: false,
      message: "Docker is synchronizing. Retrying automatically."
    };
  }).finally(() => {
    dockerRepairPending = null;
  });
  return dockerRepairPending;
};

const getRemoteStatus = async () => {
  if (remoteStatusCache.value && remoteStatusCache.expiresAt > Date.now()) return remoteStatusCache.value;
  if (remoteStatusCache.pending) return remoteStatusCache.pending;
  remoteStatusCache.pending = executeRemoteResult(
    "printf '__DOCKER__\\n'; if command -v docker >/dev/null 2>&1; then docker_command=docker; docker info >/dev/null 2>&1 || docker_command='sudo -n docker'; $docker_command ps -a --format '{{json .}}' 2>/dev/null || printf '__DOCKER_UNAVAILABLE__\\n'; else printf '__DOCKER_MISSING__\\n'; fi; printf '\\n__OLLAMA__\\n'; if command -v curl >/dev/null 2>&1; then curl -fsS --max-time 3 http://127.0.0.1:11434/api/tags 2>/dev/null || printf '__OLLAMA_UNAVAILABLE__\\n'; else printf '__OLLAMA_UNAVAILABLE__\\n'; fi",
    { timeoutMs: 15000 }
  ).then((result) => {
    const sections = result.stdout.split(/__(DOCKER|OLLAMA)__\r?\n/);
    const section = (name) => {
      const index = sections.indexOf(name);
      return index >= 0 ? (sections[index + 1] || "").trim() : "";
    };
    const dockerOutput = section("DOCKER");
    const value = {
      docker: {
        dockerAvailable: !dockerOutput.includes("__DOCKER_MISSING__"),
        containers: parseDockerJson(dockerOutput),
        error: dockerOutput.includes("__DOCKER_MISSING__")
          ? "Docker is not installed."
          : dockerOutput.includes("__DOCKER_UNAVAILABLE__") ? "Docker is starting or requires elevated access." : null
      },
      ollama: {
        models: parseOllamaModels(section("OLLAMA")),
        available: !section("OLLAMA").includes("__OLLAMA_UNAVAILABLE__"),
        error: section("OLLAMA").includes("__OLLAMA_UNAVAILABLE__") ? "Ollama is unavailable." : null
      }
    };

    remoteStatusCache = { expiresAt: Date.now() + 2500, value, pending: null };
    return value;
  }).catch((error) => {
    remoteStatusCache.pending = null;
    throw error;
  });
  return remoteStatusCache.pending;
};

const parseCpuUsage = (output) => {
  const [totalBefore, idleBefore, totalAfter, idleAfter] = output.split(/\s+/).map(Number);
  const totalDelta = totalAfter - totalBefore;
  const idleDelta = idleAfter - idleBefore;
  if (!Number.isFinite(totalDelta) || !Number.isFinite(idleDelta) || totalDelta <= 0) return null;
  return Math.round(Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100)));
};

const parseNetworkRate = (output) => {
  const [before, after] = output.split(/\s+/).map(Number);
  if (!Number.isFinite(before) || !Number.isFinite(after) || after < before) return null;
  return Math.round((after - before) * 10);
};

function parseDiskTelemetry(output = "", filesystemOutput = "") {
  const fallback = { readBytesPerSecond: null, writeBytesPerSecond: null, filesystems: [] };
  try {
    const values = String(output).trim().split(/\s+/).map(Number);
    const readSectors = values[2] - values[0];
    const writeSectors = values[3] - values[1];
    const filesystems = String(filesystemOutput).split(/\r?\n/).slice(1).map((line) => {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 6 || !/^\d+$/.test(columns[1])) return null;
      const totalBytes = Number(columns[1]);
      const usedBytes = Number(columns[2]);
      const availableBytes = Number(columns[3]);
      const usagePercent = Number.parseInt(columns[4], 10);
      if (![totalBytes, usedBytes, availableBytes, usagePercent].every(Number.isFinite)) return null;
      return { filesystem: columns[0], totalBytes, usedBytes, availableBytes, usagePercent, mount: columns.slice(5).join(" ") };
    }).filter(Boolean);
    return {
      readBytesPerSecond: Number.isFinite(readSectors) ? Math.max(0, readSectors * 512 * 10) : null,
      writeBytesPerSecond: Number.isFinite(writeSectors) ? Math.max(0, writeSectors * 512 * 10) : null,
      filesystems
    };
  } catch (error) {
    console.warn("Unable to parse remote disk telemetry:", error.message);
    return fallback;
  }
}

const getTelemetry = async () => {
  if (!sshClient) throw new Error("No SSH connection is active.");
  const telemetryCommand = "printf '__TEMP__\\n'; if command -v vcgencmd >/dev/null 2>&1; then vcgencmd measure_temp; else for f in /sys/class/thermal/thermal_zone*/temp; do [ -r \"$f\" ] && awk '{ printf \"%.1f C\\n\", $1 / 1000 }' \"$f\" && break; done; fi; printf '__CPU__\\n'; read_cpu() { awk '/^cpu / { print $2+$3+$4+$5+$6+$7+$8, $5+$6 }' /proc/stat; }; before=$(read_cpu); sleep 0.1; after=$(read_cpu); printf '%s %s\\n' $before $after; printf '__MEM__\\n'; free -m; printf '__NET__\\n'; read_net() { awk 'NR > 2 && /:/ { gsub(\":\", \"\", $1); total += $2 + $10 } END { print total + 0 }' /proc/net/dev; }; before=$(read_net); sleep 0.1; after=$(read_net); printf '%s %s\\n' $before $after; printf '__DISK__\\n'; read_disk() { awk '$3 ~ /^(sd[a-z]|nvme[0-9]+n[0-9]+|vd[a-z])$/ { read += $6; write += $10 } END { print read, write }' /proc/diskstats; }; before=$(read_disk); sleep 0.1; after=$(read_disk); printf '%s %s\\n' $before $after; printf '__FS__\\n'; df -P -B1 -x tmpfs -x devtmpfs 2>/dev/null || df -P";
  const [telemetryResult, remoteStatusResult] = await Promise.allSettled([
    executeRemoteResult(telemetryCommand, { timeoutMs: 10000 }),
    getRemoteStatus()
  ]);
  if (telemetryResult.status === "rejected") throw telemetryResult.reason;
  const result = telemetryResult.value;
  const remoteStatus = remoteStatusResult.status === "fulfilled"
    ? remoteStatusResult.value
    : remoteStatusCache.value || {
      docker: { dockerAvailable: false, containers: [], error: `Docker status is unavailable: ${remoteStatusResult.reason instanceof Error ? remoteStatusResult.reason.message : String(remoteStatusResult.reason)}` },
      ollama: { models: [] }
    };
  if (remoteStatusResult.status === "rejected") {
    console.warn("[SSH] Docker status refresh failed:", remoteStatusResult.reason instanceof Error ? remoteStatusResult.reason.message : String(remoteStatusResult.reason));
  }
  const sections = String(result.stdout || "").split(/__(TEMP|CPU|MEM|NET|DISK|FS)__\r?\n/);
  const section = (name) => {
    const index = sections.indexOf(name);
    return index >= 0 ? (sections[index + 1] || "").trim() : "";
  };

  const temperatureOutput = section("TEMP");
  const cpuOutput = section("CPU");
  const memoryOutput = section("MEM");
  const networkOutput = section("NET");
  const diskOutput = section("DISK");
  const filesystemOutput = section("FS");
  const memoryResult = memoryOutput ? { status: "fulfilled", value: memoryOutput } : { status: "rejected" };
  const temperatureResult = temperatureOutput ? { status: "fulfilled", value: temperatureOutput } : { status: "rejected" };
  const cpuResult = cpuOutput ? { status: "fulfilled", value: cpuOutput } : { status: "rejected" };
  const networkResult = networkOutput ? { status: "fulfilled", value: networkOutput } : { status: "rejected" };
  let memory = null;
  if (memoryResult.status === "fulfilled") {
    try {
      memory = parseMemory(memoryOutput);
    } catch (error) {
      console.warn("Unable to parse remote memory output:", error);
    }
  }
  return {
    timestamp: new Date().toISOString(),
    serverHost: sshConnection?.host || null,
    cpuTemperatureC: temperatureResult.status === "fulfilled" ? parseTemperature(temperatureOutput) : null,
    cpuError: temperatureResult.status === "rejected" ? "CPU temperature unavailable" : null,
    cpuUsagePercent: cpuResult.status === "fulfilled" ? parseCpuUsage(cpuOutput) : null,
    networkBytesPerSecond: networkResult.status === "fulfilled" ? parseNetworkRate(networkOutput) : null,
    disk: parseDiskTelemetry(diskOutput, filesystemOutput),
    memory,
    memoryError: memory ? null : "RAM usage unavailable",
    docker: remoteStatus.docker,
    containers: remoteStatus.docker.containers,
    dockerAvailable: remoteStatus.docker.dockerAvailable,
    ollama: remoteStatus.ollama,
    environment: environmentStatus
  };

};

const getInstalledModels = async () => {
  const status = await getRemoteStatus();
  return status.ollama.models;
};

const parseUnsignedInteger = (value) => {
  const parsed = Number.parseInt(String(value).trim(), 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

const getHardware = async () => {
  if (!sshClient) throw new Error("No SSH connection is active.");
  const [memoryResult, vramResult, cpuResult] = await Promise.allSettled([
    executeRemote("free -b"),
    executeRemote("if command -v nvidia-smi >/dev/null 2>&1; then nvidia-smi --query-gpu=memory.total,memory.free --format=csv,noheader,nounits; else exit 127; fi"),
    executeRemote("nproc")
  ]);
  const memoryLine = memoryResult.status === "fulfilled"
    ? memoryResult.value.split(/\r?\n/).find((line) => /^\s*Mem:\s+/i.test(line))
    : null;
  const memoryColumns = memoryLine ? memoryLine.trim().split(/\s+/) : [];
  const totalMemoryBytes = memoryColumns.length > 1 ? parseUnsignedInteger(memoryColumns[1]) : null;
  const vramRows = vramResult.status === "fulfilled"
    ? vramResult.value.split(/\r?\n/).map((line) => line.split(",").map(parseUnsignedInteger))
      .filter((row) => row.length >= 2 && row.every((value) => value !== null))
    : [];
  const totalVramBytes = vramRows.reduce((total, row) => total + (row[0] * 1024 * 1024), 0);
  const freeVramBytes = vramRows.reduce((total, row) => total + (row[1] * 1024 * 1024), 0);
  const cpuCores = cpuResult.status === "fulfilled" ? parseUnsignedInteger(cpuResult.value) : null;
  return {
    totalMemoryBytes,
    availableMemoryBytes: memoryColumns.length > 6 ? parseUnsignedInteger(memoryColumns[6]) : null,
    freeMemoryBytes: memoryColumns.length > 3 ? parseUnsignedInteger(memoryColumns[3]) : null,
    totalVramBytes,
    availableVramBytes: freeVramBytes,
    freeVramBytes,
    cpuCores,
    gpuAvailable: vramRows.length > 0,
    errors: {
      memory: totalMemoryBytes === null ? "Unable to read total RAM." : null,
      gpu: vramResult.status === "rejected" ? "nvidia-smi is unavailable." : null,
      cpu: cpuCores === null ? "Unable to read CPU core count." : null
    },
    queriedAt: new Date().toISOString()
  };
};

const deploymentName = (value) => typeof value === "string" && /^[a-z0-9][a-z0-9_.-]{0,62}$/.test(value);
const deploymentImage = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.\/:@-]{0,254}$/.test(value);
const deploymentModel = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.\/:@-]{0,127}$/.test(value);
const aiInfrastructureImage = (value) => typeof value === "string" && /^(ollama\/|qdrant\/|chromadb\/|milvusdb\/|vllm\/|ghcr\.io\/.*(ollama|llm|vector)|nvidia\/).*$/i.test(value);
const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const dockerPort = (value) => {
  if (typeof value !== "string" || !/^\d{1,5}:\d{1,5}(?:\/(?:tcp|udp))?$/.test(value)) return false;
  const [host, container] = value.split(":");
  return Number.parseInt(host, 10) <= 65535 && Number.parseInt(container, 10) <= 65535;
};
const dockerEnvironmentKey = (value) => typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value);
const normalizedDockerConfig = (configuration) => {
  if (!configuration || typeof configuration !== "object" || !deploymentName(configuration.name) || !deploymentImage(configuration.image)) {
    throw new Error("A valid container name and image are required.");
  }
  const ports = Array.isArray(configuration.ports) ? configuration.ports.map(String) : [];
  if (ports.length > 32 || ports.some((port) => !dockerPort(port))) throw new Error("Ports must use host:container[/tcp|udp] format.");
  const environment = configuration.environment && typeof configuration.environment === "object" ? configuration.environment : {};
  const entries = Object.entries(environment);
  if (entries.length > 64 || entries.some(([key, value]) => !dockerEnvironmentKey(key) || typeof value !== "string" || value.length > 4096)) {
    throw new Error("Environment variables contain an invalid key or value.");
  }
  return {
    name: configuration.name,
    image: configuration.image,
    ports,
    environment: Object.fromEntries(entries),
    extraArgs: Array.isArray(configuration.extraArgs)
      ? configuration.extraArgs.filter((value) => typeof value === "string" && value.length <= 512).slice(0, 16)
      : []
  };
};
const dockerArguments = (configuration, includeInit = false) => {
  const config = normalizedDockerConfig(configuration);
  const portArgs = config.ports.map((port) => `-p ${shellQuote(port)}`).join(" ");
  const environmentArgs = Object.entries(config.environment)
    .map(([key, value]) => `-e ${shellQuote(`${key}=${value}`)}`).join(" ");
  const extraArgs = config.extraArgs.map(shellQuote).join(" ");
  return `run -d ${includeInit ? "--init " : ""}--name ${shellQuote(config.name)} ${portArgs} ${environmentArgs} ${extraArgs} ${shellQuote(config.image)}`.replace(/\s+/g, " ").trim();
};
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const executeDockerAttempts = async (commands, timeoutMs = 30000, allowScriptInitialization = true) => {
  const attempts = [];
  let environmentChecked = false;
  for (let index = 0; index < commands.length; index += 1) {
    const command = commands[index];
    try {
      try {
        await executeRemote("docker info >/dev/null 2>&1 || sudo -n docker info >/dev/null 2>&1", { timeoutMs: 10000 });
      } catch (probeError) {
        if (environmentChecked) throw probeError;
        environmentChecked = true;
        if (allowScriptInitialization) {
          const initialized = await ensureDocker();
          if (!initialized || !["ready", "ready-sudo"].includes(initialized.state)) throw probeError;
        } else {
          try {
            await executeRemote("sudo -n systemctl start docker >/dev/null 2>&1 || sudo -n service docker start >/dev/null 2>&1", { timeoutMs: 15000 });
            await executeRemote("docker info >/dev/null 2>&1 || sudo -n docker info >/dev/null 2>&1", { timeoutMs: 10000 });
          } catch {
            throw probeError;
          }
        }
      }
      const output = await executeRemote(command, { timeoutMs });
      return { success: true, attempt: index + 1, attempts, output };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      attempts.push({ attempt: index + 1, error: message });
      if (index < commands.length - 1) await wait(500 * (index + 1));
    }
  }
  return { success: false, error: attempts.at(-1)?.error || "Docker command failed.", attempts };
};
const hasPortConflict = (result) => /port is already allocated|address already in use|bind for .* failed/i.test(
  (result?.attempts || []).map((attempt) => attempt.error).join("\n")
);
const offsetDockerPorts = (configuration, offset) => ({
  ...configuration,
  ports: configuration.ports.map((port) => {
    const [host, containerAndProtocol] = port.split(":");
    const protocol = containerAndProtocol.match(/\/(?:tcp|udp)$/)?.[0] || "";
    const container = containerAndProtocol.replace(/\/(?:tcp|udp)$/, "");
    return `${Number.parseInt(host, 10) + offset}:${container}${protocol}`;
  })
});
const dockerPresets = Object.freeze({
  nextcloud: { name: "nextcloud", image: "nextcloud:latest", category: "Home & Cloud", ports: ["8080:80"], environment: {}, protocol: "http", instructions: "Vytvoř první admin účet a dokonči úvodní nastavení databáze." },
  immich: { name: "immich", image: "ghcr.io/immich-app/immich-server:release", category: "Home & Cloud", ports: ["2283:2283"], environment: {}, protocol: "http", instructions: "Vytvoř účet správce a v mobilní aplikaci nastav tuto URL jako server pro zálohu fotek." },
  jellyfin: { name: "jellyfin", image: "jellyfin/jellyfin:latest", category: "Home & Cloud", ports: ["8096:8096"], environment: {}, protocol: "http", instructions: "Vyber jazyk, přidej knihovny filmů a seriálů a vytvoř uživatele." },
  adguardhome: { name: "adguardhome", image: "adguard/adguardhome:latest", category: "Home & Cloud", ports: ["3005:3000"], environment: {}, protocol: "http", instructions: "Dokonči průvodce, nastav DNS server a v routeru změň DNS na IP serveru." },
  homeassistant: { name: "homeassistant", image: "ghcr.io/home-assistant/home-assistant:stable", category: "Home & Cloud", ports: ["8123:8123"], environment: {}, protocol: "http", instructions: "Vytvoř účet, nastav domácí lokaci a přidej integrace chytré domácnosti." },
  qbittorrent: { name: "qbittorrent", image: "lscr.io/linuxserver/qbittorrent:latest", category: "Home & Cloud", ports: ["8083:8080"], environment: {}, protocol: "http", instructions: "Přihlaš se do webového rozhraní, změň výchozí heslo a nastav složku pro stahování." },
  openwebui: { name: "open-webui", image: "ghcr.io/open-webui/open-webui:main", category: "AI & LLM", ports: ["3000:8080"], environment: {}, extraArgs: ["--add-host", "host.docker.internal:host-gateway"], protocol: "http", instructions: "Vytvoř si první admin účet. Ollamu nastav na http://host.docker.internal:11434." },
  librechat: { name: "librechat", image: "linuxserver/librechat:latest", category: "AI & LLM", ports: ["3080:3080"], environment: {}, extraArgs: ["--add-host", "host.docker.internal:host-gateway"], protocol: "http", instructions: "Dokonči úvodní konfiguraci a jako Ollama endpoint použij http://host.docker.internal:11434." },
  anythingllm: { name: "anythingllm", image: "mintplexlabs/anythingllm:latest", category: "AI & LLM", ports: ["3001:3001"], environment: { STORAGE_DIR: "/app/server/storage" }, extraArgs: ["--add-host", "host.docker.internal:host-gateway"], protocol: "http", instructions: "Vytvoř účet, vyber Ollama a nastav endpoint http://host.docker.internal:11434; potom nahraj PDF do workspace." },
  flowise: { name: "flowise", image: "flowiseai/flowise:latest", category: "AI & LLM", ports: ["3002:3000"], environment: {}, extraArgs: ["--add-host", "host.docker.internal:host-gateway"], protocol: "http", instructions: "Vytvoř první flow a v nastavení modelu zvol Ollama na http://host.docker.internal:11434." },
  qdrant: { name: "qdrant", image: "qdrant/qdrant:latest", category: "AI & LLM", ports: ["6333:6333"], environment: {}, protocol: "http", instructions: "Qdrant je připraven bez účtu. API a dashboard otevřeš na uvedené URL; kolekce vytvoř přes REST API." },
  portainer: { name: "portainer", image: "portainer/portainer-ce:latest", category: "Self-Hosted & Cloud", ports: ["9000:9000"], environment: {}, extraArgs: ["-v", "/var/run/docker.sock:/var/run/docker.sock"], protocol: "http", instructions: "Vytvoř první admin účet a zvol lokální Docker environment." },
  uptimekuma: { name: "uptime-kuma", image: "louislam/uptime-kuma:latest", category: "Self-Hosted & Cloud", ports: ["3003:3001"], environment: {}, protocol: "http", instructions: "Vytvoř admin účet a přidej URL služeb, které chceš monitorovat." },
  vaultwarden: { name: "vaultwarden", image: "vaultwarden/server:latest", category: "Self-Hosted & Cloud", ports: ["8081:80"], environment: {}, protocol: "http", instructions: "Vytvoř účet až po nastavení HTTPS reverse proxy; bez HTTPS nepoužívej skutečná hesla." },
  n8n: { name: "n8n", image: "n8nio/n8n:latest", category: "Self-Hosted & Cloud", ports: ["5678:5678"], environment: {}, protocol: "http", instructions: "Vytvoř účet vlastníka a nastav první workflow. Pro veřejný provoz použij HTTPS reverse proxy." },
  postgres: { name: "postgres", image: "postgres:16-alpine", category: "Databases & Dev", ports: ["5432:5432"], environment: { POSTGRES_USER: "shipai", POSTGRES_PASSWORD: "change-me", POSTGRES_DB: "shipai" }, protocol: "postgresql", instructions: "Připojení: postgresql://shipai:change-me@SERVER:PORT/shipai. Heslo change-me ihned změň." },
  redis: { name: "redis", image: "redis:7-alpine", category: "Databases & Dev", ports: ["6379:6379"], environment: {}, protocol: "redis", instructions: "Připojení: redis://SERVER:PORT. Redis je bez autentizace; nevystavuj port do veřejné sítě." },
  mongodb: { name: "mongodb", image: "mongo:7", category: "Databases & Dev", ports: ["27017:27017"], environment: {}, protocol: "mongodb", instructions: "Připojení: mongodb://SERVER:PORT. Pro produkci nastav autentizaci a síťová omezení." },
  adminer: { name: "adminer", image: "adminer:latest", category: "Databases & Dev", ports: ["8082:8080"], environment: {}, protocol: "http", instructions: "Server zadej jako SERVER:5432 (PostgreSQL) nebo SERVER:27017 (MongoDB podle použitého driveru)." },
  gitea: { name: "gitea", image: "gitea/gitea:latest", category: "Databases & Dev", ports: ["3004:3000"], environment: {}, protocol: "http", instructions: "Vytvoř první účet a dokonči instalaci. Pro databázi můžeš začít se SQLite." }
});
const removeStoppedContainer = async (name) => {
  try {
    const state = (await executeRemote(dockerCommand(`inspect --format '{{.State.Running}}' ${shellQuote(name)}`), { timeoutMs: 10000 })).trim();
    if (state !== "false") return false;
    const result = await executeDockerAttempts([
      dockerCommand(`rm ${shellQuote(name)}`),
      `sudo -n docker rm ${shellQuote(name)}`
    ], 30000, false);
    return result.success;
  } catch {
    return false;
  }
};
const createDockerContainer = async (configuration, cleanStopped = false) => {
  let config;
  try {
    config = normalizedDockerConfig(configuration);
  } catch (error) {
    return { success: false, error: error.message, attempts: [] };
  }
  const command = dockerArguments(config);
  const fallback = dockerArguments(config, true);
  let result = await executeDockerAttempts([dockerCommand(command), dockerCommand(fallback), `sudo -n docker ${fallback}`], 60000, false);
  let usedConfiguration = config;
  if (!result.success && cleanStopped && /already exists|conflict.*name/i.test(result.error || "")) {
    await removeStoppedContainer(config.name);
    result = await executeDockerAttempts([dockerCommand(fallback), `sudo -n docker ${fallback}`], 60000, false);
  }
  if (!result.success && config.ports.length && hasPortConflict(result)) {
    for (let offset = 1; offset <= 100; offset += 1) {
      const alternative = offsetDockerPorts(config, offset);
      if (alternative.ports.some((port) => Number.parseInt(port, 10) > 65535)) break;
      const alternativeCommand = dockerArguments(alternative, true);
      result = await executeDockerAttempts([dockerCommand(alternativeCommand), `sudo -n docker ${alternativeCommand}`], 60000, false);
      if (result.success) {
        usedConfiguration = alternative;
        break;
      }
    }
  }
  if (result.success) remoteStatusCache.expiresAt = 0;
  const host = sshConnection?.host || "";
  const hostPort = Number.parseInt(usedConfiguration.ports[0], 10);
  const preset = Object.values(dockerPresets).find((item) => item.name === config.name);
  return {
    ...result,
    name: config.name,
    usedPorts: usedConfiguration.ports,
    url: preset && host && preset.protocol === "http" ? `http://${host}:${hostPort}` : null,
    access: preset ? { protocol: preset.protocol, instructions: preset.instructions } : null
  };
};
const ollamaApiCommand = (method = "GET", body = "", path = "ps") => {
  const bodyArgument = body ? ` -H 'Content-Type: application/json' --data ${shellQuote(body)}` : "";
  return `curl -fsS --max-time 1800 -X ${method} http://127.0.0.1:11434/api/${path}${bodyArgument}`;
};
const parseOllamaPs = (output) => {
  let data;
  try {
    data = JSON.parse(String(output || "{\"models\":[]}").trim() || "{\"models\":[]}");
  } catch {
    return [];
  }
  const models = Array.isArray(data.models) ? data.models : [];
  return models.filter((model) => model && typeof model === "object");
};
let ollamaVramCache = { expiresAt: 0, value: null, pending: null };
const getOllamaVramStatus = async (contextTokens = 4096) => {
  if (!sshClient) throw new Error("No SSH connection is active.");
  const now = Date.now();
  if (ollamaVramCache.value && ollamaVramCache.expiresAt > now) return ollamaVramCache.value;
  if (ollamaVramCache.pending) return ollamaVramCache.pending;
  ollamaVramCache.pending = Promise.allSettled([
    executeOllamaRemote(ollamaApiCommand(), { timeoutMs: 15000 }),
    executeRemote("if command -v nvidia-smi >/dev/null 2>&1; then nvidia-smi --query-gpu=memory.total,memory.used,memory.free,utilization.gpu --format=csv,noheader,nounits; else exit 127; fi", { timeoutMs: 10000 })
  ]).then(([modelsResult, gpuResult]) => {
    const models = modelsResult.status === "fulfilled" ? parseOllamaPs(modelsResult.value) : [];
    const gpuOutput = gpuResult.status === "fulfilled" ? gpuResult.value : "";
    const gpuRows = gpuOutput.split(/\r?\n/).map((line) => {
      const values = line.split(",").map((value) => Number.parseFloat(value.trim()));
      return [values[0] * 1024 ** 2, values[1] * 1024 ** 2, values[2] * 1024 ** 2, values[3]];
    })
      .filter((row) => row.length >= 3 && row.every(Number.isFinite));
    const totalVramBytes = gpuRows.reduce((sum, row) => sum + row[0], 0);
    const usedGpuBytes = gpuRows.reduce((sum, row) => sum + row[1], 0);
    const gpuUtilizationPercent = gpuRows.length
      ? gpuRows.reduce((sum, row) => sum + row[3], 0) / gpuRows.length
      : null;
    const activeVramBytes = models.reduce((sum, model) => {
      const sizeVram = Number(model.size_vram);
      return sum + (Number.isFinite(sizeVram) && sizeVram > 0 ? sizeVram : 0);
    }, 0);
    const totalModelBytes = models.reduce((sum, model) => {
      const size = Number(model.size);
      return sum + (Number.isFinite(size) && size > 0 ? size : 0);
    }, 0);
    const value = {
      activeVramBytes, totalModelBytes, usedVramBytes: usedGpuBytes, totalVramBytes, gpuUtilizationPercent,
      freeVramBytes: Math.max(0, totalVramBytes - usedGpuBytes),
      freeableVramBytes: Math.max(0, totalVramBytes - activeVramBytes),
      estimatedContextOverheadBytes: Math.max(0, Number(contextTokens) || 0) * 1024,
      activeVramGb: activeVramBytes / 1024 ** 3,
      totalVramGb: totalVramBytes / 1024 ** 3,
      freeableVramGb: Math.max(0, totalVramBytes - activeVramBytes) / 1024 ** 3,
      models, queriedAt: new Date().toISOString()
    };
    ollamaVramCache = { value, expiresAt: Date.now() + 10000, pending: null };
    return value;
  }).finally(() => { ollamaVramCache.pending = null; });
  return ollamaVramCache.pending;
};

const buildDeployment = (configuration) => {
  if (!configuration || typeof configuration !== "object") throw new Error("A deployment configuration is required.");
  if (configuration.type === "model") {
    if (!deploymentModel(configuration.model)) throw new Error("Invalid AI model name.");
    return {
      command: `sudo -S -p '' -v && if command -v ollama >/dev/null 2>&1; then echo 'Ollama is already installed.'; else echo 'Installing Ollama...'; curl -fsSL https://ollama.com/install.sh | sudo -n sh || exit $?; fi; sudo -n systemctl enable --now ollama 2>/dev/null || true; ollama pull ${shellQuote(configuration.model)} && (nohup ollama run ${shellQuote(configuration.model)} >/tmp/shipai-ollama.log 2>&1 &)`,
      requiresSudo: true,
      progressType: "ollama-pull",
      model: configuration.model
    };
  }
  if (configuration.type !== "container" || !deploymentImage(configuration.image) || !aiInfrastructureImage(configuration.image)) {
    throw new Error("Only AI infrastructure container images are permitted.");
  }
  const args = ["docker", "run", "--detach"];
  if (configuration.name !== undefined) {
    if (!deploymentName(configuration.name)) throw new Error("Invalid container name.");
    args.push("--name", configuration.name);
  }
  if (Array.isArray(configuration.ports)) {
    configuration.ports.forEach((port) => {
      if (!/^\d{1,5}:\d{1,5}(?:\/tcp|\/udp)?$/.test(port)) throw new Error("Invalid container port mapping.");
      args.push("--publish", port);
    });
  }
  args.push(configuration.image);
  return { command: args.map(shellQuote).join(" "), requiresSudo: false };
};

const startDeployment = async (sender, command, jobId, sudoPassword = "") => {
  const send = (type, data) => {
    if (!sender.isDestroyed()) sender.send("ssh:deployment-log", { jobId, type, data: String(data) });
  };
  const sendProgress = (payload) => {
    if (!sender.isDestroyed()) sender.send("ssh:model-progress", { jobId, ...payload });
  };
  let lastPercent = -1;
  const result = await executeRemoteResult(command.command, {
    timeoutMs: 900000,
    input: command.requiresSudo ? `${sudoPassword}\n` : "",
    requestId: jobId,
    onStdout: (data) => {
      send("stdout", data);
      if (command.progressType === "ollama-pull") {
        for (const match of data.matchAll(/(\d{1,3})%/g)) {
          const percent = Math.max(0, Math.min(100, Number(match[1])));
          if (percent !== lastPercent) {
            lastPercent = percent;
            sendProgress({ state: percent >= 100 ? "complete" : "downloading", percent, message: data.trim() });
          }
        }
        if (lastPercent < 0) sendProgress({ state: "preparing", percent: 0, message: data.trim() });
      }
    },
    onStderr: (data) => send("stderr", data)
  });
  send(result.code === 0 ? "complete" : "error", result.code === 0 ? "Deployment completed." : result.stderr || "Deployment failed.");
  if (command.progressType === "ollama-pull") {
    const success = result.code === 0;
    const message = success ? "Model is ready." : result.stderr || "Model download failed.";
    sendProgress({ state: success ? "complete" : "error", percent: success ? 100 : Math.max(0, lastPercent), message });
    if (success) trackTelemetry("model_loaded");
    notifyModelDownload(success, message);
    activeModelDownloads.delete(jobId);
  }
  if (result.code !== 0) throw new Error(result.stderr || "Remote deployment failed.");
  return { jobId, code: result.code };
};

const createWindow = () => {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#f8fafc",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "..", "preload.js")
    }
  });
  mainWindow.loadFile(path.join(__dirname, "..", "app", "index.html"));
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
};

ipcMain.handle("ssh-connect", async (_event, rawCredentials) => {
  try {
    const profileId = typeof rawCredentials?.profileId === "string" ? rawCredentials.profileId : "";
    const savedCredentials = profileId ? profileStore.getProfileCredentials(profileId) : {};
    const credentials = validateCredentials({
      ...savedCredentials,
      ...rawCredentials,
      port: rawCredentials?.port ?? savedCredentials.port,
      password: rawCredentials?.password || savedCredentials.password,
    });

    ipcMain.handle("ssh:reconnect", async () => {
      if (!lastCredentials) throw new Error("No previous SSH connection is available.");
      intentionalDisconnect = false;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      return connectSsh(lastCredentials, { preserveReconnectState: true });
    });
    return await connectSsh(credentials);
  } catch (error) {
    console.error("[IPC] ssh-connect rejected", {
      profileId: rawCredentials?.profileId || null,
      host: rawCredentials?.host || null,
      port: rawCredentials?.port || null,
      username: rawCredentials?.username || null,
      error: error instanceof Error ? error.message : String(error)
    });
    throw error instanceof Error ? error : new Error(String(error));
  }
});

ipcMain.handle("profiles:list", () => profileStore.listProfiles());
ipcMain.handle("profiles:save", (_event, profile) => profileStore.saveProfile(profile));
ipcMain.handle("profiles:delete", (_event, id) => profileStore.deleteProfile(id));
ipcMain.handle("settings:get", () => settingsStore.getSettings());
ipcMain.handle("settings:save", (_event, updates) => {
  const settings = settingsStore.saveSettings(updates);
  setTelemetryEnabled(settings.telemetryEnabled);
  return settings;
});
ipcMain.handle("app:open-repository", async () => {
  await shell.openExternal("https://github.com/Kasper839/ShipAI");
  return true;
});
ipcMain.handle("get-github-stats", () => getGithubStats());

ipcMain.handle("ssh:telemetry", async () => getTelemetry());
ipcMain.handle("ssh:get-telemetry", async () => {
  try {
    return { success: true, data: await getTelemetry() };
  } catch (error) {
    return { success: false, error: error.message || "Telemetry unavailable." };
  }
});

ipcMain.handle("ssh:check-hardware", async () => getHardware());
ipcMain.handle("ssh:installed-models", async () => getInstalledModels());
ipcMain.handle("ssh:initialize-environment", async () => initializeEnvironment());
ipcMain.handle("ssh:ensure-docker", async () => ensureDocker());
ipcMain.handle("ssh:chat", async (event, request) => {
  if (!request || !deploymentModel(request.model) || typeof request.prompt !== "string" || !request.prompt.trim()) {
    throw new Error("A valid installed model and prompt are required.");
  }
  const body = JSON.stringify({ model: request.model, prompt: request.prompt, stream: true });
  let buffer = "";
  const send = (payload) => {
    if (!event.sender.isDestroyed()) event.sender.send("ssh:chat-chunk", { requestId: request.requestId || null, ...payload });
  };
  const result = await executeRemoteResult(
    `curl -fsS -N --max-time 1800 http://127.0.0.1:11434/api/generate -H 'Content-Type: application/json' --data ${shellQuote(body)}`,
    {
      timeoutMs: 1800000,
      requestId: request.requestId,
      onStdout: (data) => {
        buffer += data;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";
        lines.filter(Boolean).forEach((line) => {
          try {
            const chunk = JSON.parse(line);
            if (chunk.response) send({ type: "token", data: chunk.response });
            if (chunk.done) send({ type: "done", data: chunk });
          } catch (error) {
            send({ type: "error", data: "Invalid Ollama response." });
          }
        });
      }
    }
  );
  if (result.code !== 0) {
    send({ type: "error", data: result.stderr || "Ollama request failed." });
    throw new Error(result.stderr || "Ollama request failed.");
  }
  return { success: true };
});

ipcMain.handle("ssh:cancel-chat", (_event, requestId) => {
  if (typeof requestId !== "string" || requestId.length > 128) throw new Error("Invalid chat request ID.");
  return { cancelled: sshManager.cancel(requestId) };
});

ipcMain.handle("ssh:deploy-service", async (event, configuration) => {
  const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const command = buildDeployment(configuration);
  const sudoPassword = command.requiresSudo
    ? sshManager.getCachedSudoPassword()
    : "";
  if (command.requiresSudo && !sudoPassword) {
    throw new Error("A sudo password is required to install Ollama.");
  }
  if (command.progressType === "ollama-pull") {
    activeModelDownloads.set(jobId, { model: command.model, sender: event.sender });
  }
  startDeployment(event.sender, command, jobId, sudoPassword || "").catch((error) => {
    const wasCancelled = cancelledModelDownloads.delete(jobId);
    activeModelDownloads.delete(jobId);
    if (!event.sender.isDestroyed()) {
      if (!wasCancelled) {
        event.sender.send("ssh:deployment-log", { jobId, type: "error", data: error.message });
        if (command.progressType === "ollama-pull") event.sender.send("ssh:model-progress", { jobId, state: "error", percent: 0, message: error.message });
      }
    }
  });

  return { jobId, started: true };
});

ipcMain.handle("ollama:cancel-pull", async (_event, jobId) => {
  if (typeof jobId !== "string" || !/^[0-9]+-[a-z0-9]+$/i.test(jobId)) {
    throw new Error("Invalid download job.");
  }
  const download = activeModelDownloads.get(jobId);
  if (!download) throw new Error("The download is no longer active.");
  cancelledModelDownloads.add(jobId);
  const modelPattern = `ollama pull ${download.model}`;
  try {
    await executeRemote(`pkill -TERM -f ${shellQuote(modelPattern)} || true`, { timeoutMs: 10000 });
  } finally {
    sshManager.cancel(jobId);
    activeModelDownloads.delete(jobId);
  }
  if (!download.sender.isDestroyed()) {
    download.sender.send("ssh:model-progress", {
      jobId,
      state: "cancelled",
      percent: 0,
      message: "Model download cancelled."
    });
  }
  return { cancelled: true, jobId };
});

ipcMain.handle("ssh:remove-model", async (_event, model) => {
  if (!deploymentModel(model)) throw new Error("Invalid AI model name.");
  await executeRemote(`ollama rm ${shellQuote(model)}`, { timeoutMs: 120000 });
  remoteStatusCache.expiresAt = 0;
  return { model, removed: true };
});

ipcMain.handle("ssh:run-model", async (_event, model) => {
  if (!deploymentModel(model)) throw new Error("Invalid AI model name.");
  const command = `if command -v ollama >/dev/null 2>&1; then nohup ollama run ${shellQuote(model)} >/tmp/shipai-ollama-run.log 2>&1 & else exit 127; fi`;
  const result = await executeRemoteResult(command, { timeoutMs: 15000 });
  if (result.code !== 0) throw new Error(result.stderr || "Unable to start the Ollama model.");
  return { model, started: true };
});

ipcMain.handle("ssh:smoke-test-model", async (_event, model) => {
  if (!deploymentModel(model)) throw new Error("Invalid AI model name.");
  const body = JSON.stringify({ model, prompt: "Reply with exactly: SHIPAI_OK", stream: false });
  const result = await executeRemoteResult(
    `curl -fsS --max-time 45 http://127.0.0.1:11434/api/generate -H 'Content-Type: application/json' --data ${shellQuote(body)}`,
    { timeoutMs: 60000 }
  );
  if (result.code !== 0) throw new Error(result.stderr || "Ollama smoke test failed.");
  let response;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    throw new Error("Ollama returned an invalid smoke-test response.");
  }
  return { model, response: String(response.response || "").trim(), completed: response.done !== false };
});

ipcMain.handle("ollama:get-vram-status", async (_event, request) => getOllamaVramStatus(request?.contextTokens));

ipcMain.handle("ollama:flush-vram", async () => {
  if (!sshClient) throw new Error("No SSH connection is active.");
  const models = parseOllamaPs(await executeRemote(ollamaApiCommand(), { timeoutMs: 15000 }));
  await Promise.all(models.map((model) => {
    const name = model.name || model.model;
    if (!deploymentModel(name)) return Promise.resolve();
    return executeRemote(ollamaApiCommand("POST", JSON.stringify({ model: name, prompt: "", keep_alive: 0 }), "generate"), { timeoutMs: 15000 });
  }));
  ollamaVramCache = { expiresAt: 0, value: null, pending: null };
  remoteStatusCache.expiresAt = 0;
  return { unloaded: models.length, unloadedAt: new Date().toISOString() };
});

ipcMain.handle("ollama:pull-model", async (event, model) => {
  if (!sshClient || !deploymentModel(model)) throw new Error("A valid Ollama model is required.");
  let buffer = "";
  const startedAt = Date.now();
  const sendProgress = (progress) => {
    if (!event.sender.isDestroyed()) event.sender.send("ollama:pull-progress", progress);
  };
  const emitLine = (line) => {
    try {
      const progress = JSON.parse(line);
      const total = Number(progress.total) || 0;
      const completed = Number(progress.completed) || 0;
      const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
      const speedBytesPerSecond = completed / elapsed;
      sendProgress({
        model,
        status: progress.status || "downloading",
        completed,
        total,
        percent: total ? Math.min(100, completed / total * 100) : 0,
        speedMbps: speedBytesPerSecond / 1024 ** 2,
        etaSeconds: speedBytesPerSecond > 0 && total > completed ? (total - completed) / speedBytesPerSecond : 0,
        sizeBytes: total
      });
    } catch (error) {
      console.warn("[Ollama] Invalid pull progress:", error.message);
    }
  };
  const result = await executeRemoteResult(ollamaApiCommand("POST", JSON.stringify({ model, stream: true }), "pull"), {
    timeoutMs: 1800000,
    onStdout: (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      lines.filter(Boolean).forEach(emitLine);
    }
  });
  if (buffer.trim()) emitLine(buffer.trim());
  if (result.code !== 0) throw new Error(result.stderr || "Ollama model pull failed.");
  sendProgress({ model, status: "success", completed: 1, total: 1, percent: 100, speedMbps: 0, etaSeconds: 0, sizeBytes: 1 });
  remoteStatusCache.expiresAt = 0;
  trackTelemetry("model_loaded");
  return { model, completed: true };
});

ipcMain.handle("ssh:power-action", async (_event, action) => {
  const commands = { restart: "sudo -n reboot", shutdown: "sudo -n shutdown -h now" };
  if (!commands[action]) throw new Error("Invalid power action.");
  const password = sshManager.getCachedSudoPassword();
  if (!password) throw new Error("A sudo password is required for remote power management.");
  const result = await executeRemoteResult(`sudo -S -p '' ${action === "restart" ? "reboot" : "shutdown -h now"}`, { input: `${password}\n`, timeoutMs: 15000 });
  if (result.code !== 0 && result.stderr) throw new Error(result.stderr);
  return { action, requested: true };
});

ipcMain.handle("ssh:restart-container", async (_event, containerName) => {
  if (typeof containerName !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(containerName)) {
    return { success: false, error: "Invalid Docker container name.", attempts: [] };
  }
  const result = await executeDockerAttempts([
    dockerCommand(`restart -- ${shellQuote(containerName)}`),
    `sudo -n docker restart -- ${shellQuote(containerName)}`
  ]);
  if (result.success) remoteStatusCache.expiresAt = 0;
  return { ...result, name: containerName, restartedAt: result.success ? new Date().toISOString() : null };
});

ipcMain.handle("ssh:docker-action", async (_event, request) => {
  const allowedActions = new Set(["start", "stop", "restart", "logs"]);
  if (!request || !allowedActions.has(request.action) || !deploymentName(request.name)) {
    return { success: false, error: "Invalid Docker action.", attempts: [] };
  }
  const command = request.action === "logs"
    ? dockerCommand(`logs --tail 100 ${shellQuote(request.name)}`)
    : dockerCommand(`${request.action} -- ${shellQuote(request.name)}`);
  const commands = request.action === "logs"
    ? [command, `sudo -n docker logs --tail 100 ${shellQuote(request.name)}`]
    : [command, `sudo -n docker ${request.action} -- ${shellQuote(request.name)}`];
  if (request.action === "logs") {
    const result = await executeDockerAttempts(commands);
    return { ...result, name: request.name, action: request.action, output: result.success ? result.output || "" : "" };
  }
  const result = await executeDockerAttempts(commands);
  if (result.success) remoteStatusCache.expiresAt = 0;
  return { ...result, name: request.name, action: request.action };
});

ipcMain.handle("ssh:docker-delete", async (_event, request) => {
  const name = request && request.name;
  const removeVolumes = request && request.removeVolumes === true;
  if (!deploymentName(name)) return { success: false, error: "Invalid Docker container name.", attempts: [] };
  let volumes = [];
  if (removeVolumes) {
    try {
      const mountedVolumes = await executeRemote(
        `docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{"\\n"}}{{end}}{{end}}' ${shellQuote(name)} || sudo -n docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{"\\n"}}{{end}}{{end}}' ${shellQuote(name)}`,
        { timeoutMs: 10000 }
      );
      volumes = mountedVolumes.split(/\r?\n/).map((value) => value.trim())
        .filter((value) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(value));
    } catch (error) {
      return { success: false, error: `Volumes could not be inspected: ${error.message}`, attempts: [] };
    }
  }
  const volumeFlag = removeVolumes ? " -v" : "";
  const result = await executeDockerAttempts([
    dockerCommand(`rm -f${volumeFlag} ${shellQuote(name)}`),
    `sudo -n docker rm -f${volumeFlag} ${shellQuote(name)}`
  ], 30000, false);
  if (result.success && removeVolumes) {
    for (const volume of volumes) {
      const volumeResult = await executeDockerAttempts([
        dockerCommand(`volume rm ${shellQuote(volume)}`),
        `sudo -n docker volume rm ${shellQuote(volume)}`
      ], 30000, false);
      if (!volumeResult.success) {
        return { ...result, success: false, error: `Container deleted, but volume ${volume} could not be removed.`, volumeAttempts: volumeResult.attempts };
      }
    }
  }
  if (result.success) remoteStatusCache.expiresAt = 0;
  return { ...result, name, removeVolumes, removedVolumes: volumes };
});

ipcMain.handle("ssh:docker-create", async (_event, configuration) => {
  return createDockerContainer(configuration);
});

ipcMain.handle("ssh:docker-launch-preset", async (_event, preset) => {
  if (typeof preset !== "string" || !Object.hasOwn(dockerPresets, preset)) {
    return { success: false, error: "Unknown Docker preset.", attempts: [] };
  }
  const configuration = dockerPresets[preset];
  if (settingsStore.getSettings().autoPullLatest) {
    const pulled = await executeDockerAttempts([
      dockerCommand(`pull ${shellQuote(configuration.image)}`),
      `sudo -n docker pull ${shellQuote(configuration.image)}`
    ], 600000);
    if (!pulled.success) return { ...pulled, error: `Latest image could not be pulled: ${pulled.error}` };
  }
  return createDockerContainer(configuration, true);
});

const remoteDirectoryExpression = (directory) => {
  if (!settingsStore.validRemoteDirectory(directory)) {
    throw new Error("Deployment directory must be a home-relative or absolute Linux path without traversal segments.");
  }
  if (!directory.startsWith("~")) return shellQuote(directory);
  const segments = directory.replace(/^~\/?/, "").split("/").filter(Boolean);
  return segments.length ? `"$HOME"/${segments.map(shellQuote).join("/")}` : '"$HOME"';
};

ipcMain.handle("ssh:docker-deploy-compose", async (event, configuration) => {
  const stackName = typeof configuration?.stackName === "string" ? configuration.stackName.trim() : "";
  const composeYaml = typeof configuration?.composeYaml === "string" ? configuration.composeYaml : "";
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(stackName)) {
    throw new Error("Stack name must start with a lowercase letter or number and contain only lowercase letters, numbers, underscores, or hyphens.");
  }
  if (!composeYaml.trim() || Buffer.byteLength(composeYaml, "utf8") > 512 * 1024) {
    throw new Error("Compose YAML must contain up to 512 KB of content.");
  }

  const settings = settingsStore.getSettings();
  const stackDirectory = `${remoteDirectoryExpression(settings.remoteDeploymentDirectory)}/${shellQuote(stackName)}`;
  const composeFile = `${stackDirectory}/'docker-compose.yml'`;
  const pullOption = settings.autoPullLatest ? " --pull always" : "";
  const command = `mkdir -p -- ${stackDirectory} && cat > ${composeFile} && ${dockerCommand(`compose --project-name ${shellQuote(stackName)} -f ${composeFile} up -d${pullOption}`)}`;
  const jobId = `compose-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const send = (type, data) => {
    if (!event.sender.isDestroyed()) event.sender.send("ssh:compose-log", { jobId, type, data });
  };

  send("info", `Uploading ${stackName}/docker-compose.yml to ${settings.remoteDeploymentDirectory}`);
  try {
    const result = await sshManager.execute(command, {
      timeoutMs: 900000,
      input: composeYaml,
      endInput: true,
      requestId: jobId,
      onStdout: (data) => send("stdout", data),
      onStderr: (data) => send("stderr", data)
    });
    if (result.code !== 0) throw new Error(result.stderr || `Docker Compose exited with status ${result.code}.`);
    remoteStatusCache.expiresAt = 0;
    send("complete", `${stackName} deployed successfully.`);
    return { jobId, success: true };
  } catch (error) {
    send("error", error.message || "Compose deployment failed.");
    throw error;
  }
});

ipcMain.handle("ssh:docker-prune-images", async () => {
  const result = await executeDockerAttempts([
    dockerCommand("image prune -f"),
    "sudo -n docker image prune -f"
  ], 120000, false);
  if (result.success) remoteStatusCache.expiresAt = 0;
  return result;
});

ipcMain.handle("ssh:docker-update", async (_event, configuration) => {
  let config;
  try {
    config = normalizedDockerConfig(configuration);
  } catch (error) {
    return { success: false, error: error.message, attempts: [] };
  }
  const inspectCommand = dockerCommand(`inspect --format '{{.Config.Image}}' ${shellQuote(config.name)}`);
  try {
    const currentImage = (await executeRemote(inspectCommand, { timeoutMs: 15000 })).trim();
    if (!currentImage || currentImage !== config.image) {
      return { success: false, error: "Editing a container image requires an explicit recreate.", attempts: [] };
    }
  } catch (error) {
    return { success: false, error: "Container could not be inspected before update.", attempts: [{ attempt: 1, error: error.message }] };
  }
  const stop = await executeDockerAttempts([
    dockerCommand(`stop --time 10 ${shellQuote(config.name)}`),
    `sudo -n docker stop --time 10 ${shellQuote(config.name)}`
  ]);
  if (!stop.success) return { ...stop, name: config.name };
  const remove = await executeDockerAttempts([
    dockerCommand(`rm ${shellQuote(config.name)}`),
    `sudo -n docker rm ${shellQuote(config.name)}`
  ]);
  if (!remove.success) return { ...remove, name: config.name, error: `Container stopped but could not be removed: ${remove.error}` };
  const created = await executeDockerAttempts([dockerCommand(dockerArguments(config)), dockerCommand(dockerArguments(config, true)), `sudo -n docker ${dockerArguments(config, true)}`], 60000);
  if (created.success) remoteStatusCache.expiresAt = 0;
  return { ...created, name: config.name, recreated: true };
});

ipcMain.handle("ssh:disconnect", () => {
  intentionalDisconnect = true;
  closeSshConnection();
  lastCredentials = null;
  reconnectAttempt = 0;
  ollamaVramCache = { expiresAt: 0, value: null, pending: null };
  return true;
});

app.whenReady().then(() => {
  setTelemetryEnabled(settingsStore.getSettings().telemetryEnabled);
  void trackTelemetry("app_started");
  void trackTelemetry("app_session_started");
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((error) => {
  console.error("[App] Startup failed:", error instanceof Error ? error.message : String(error));
  app.quit();
});

app.on("window-all-closed", () => {
  closeSshConnection();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", (event) => {
  closeSshConnection();
  if (allowQuitAfterTelemetry) return;
  event.preventDefault();
  if (telemetryQuitPending) return;
  telemetryQuitPending = true;
  if (telemetrySessionTimer) {
    clearInterval(telemetrySessionTimer);
    telemetrySessionTimer = null;
  }
  const shutdownEvents = Promise.all([
    ...pendingTelemetry,
    trackTelemetry("app_session_ended")
  ]);
  let timeoutId;
  void Promise.race([
    shutdownEvents,
    new Promise((resolve) => {
      timeoutId = setTimeout(() => {
        console.error("[Telemetry] Timed out waiting for Aptabase events; continuing shutdown.");
        resolve();
      }, 5000);
    })
  ]).finally(() => {
    clearTimeout(timeoutId);
    allowQuitAfterTelemetry = true;
    app.quit();
  });
});
