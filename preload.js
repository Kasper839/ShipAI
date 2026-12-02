"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", Object.freeze({
  connectSSH: (credentials) => ipcRenderer.invoke("ssh-connect", credentials),
  listProfiles: () => ipcRenderer.invoke("profiles:list"),
  getSettings: () => ipcRenderer.invoke("settings:get"),
  saveSettings: (settings) => ipcRenderer.invoke("settings:save", settings),
  pruneDockerImages: () => ipcRenderer.invoke("ssh:docker-prune-images"),
  deployCompose: (configuration) => ipcRenderer.invoke("ssh:docker-deploy-compose", configuration),
  onComposeLog: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on("ssh:compose-log", handler);
    return () => ipcRenderer.removeListener("ssh:compose-log", handler);
  },
  openRepository: () => ipcRenderer.invoke("app:open-repository"),
  saveProfile: (profile) => ipcRenderer.invoke("profiles:save", profile),
  deleteProfile: (id) => ipcRenderer.invoke("profiles:delete", id),
  getTelemetry: () => ipcRenderer.invoke("ssh:telemetry"),
  getTelemetrySafe: () => ipcRenderer.invoke("ssh:get-telemetry"),
  checkHardware: () => ipcRenderer.invoke("ssh:check-hardware"),
  getInstalledModels: () => ipcRenderer.invoke("ssh:installed-models"),
  getOllamaVramStatus: (contextTokens) => ipcRenderer.invoke("ollama:get-vram-status", { contextTokens }),
  flushOllamaVram: () => ipcRenderer.invoke("ollama:flush-vram"),
  pullOllamaModel: (model) => ipcRenderer.invoke("ollama:pull-model", model),
  cancelOllamaPull: (jobId) => ipcRenderer.invoke("ollama:cancel-pull", jobId),
  onOllamaPullProgress: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on("ollama:pull-progress", handler);
    return () => ipcRenderer.removeListener("ollama:pull-progress", handler);
  },
  ensureDocker: () => ipcRenderer.invoke("ssh:ensure-docker"),
  initializeEnvironment: () => ipcRenderer.invoke("ssh:initialize-environment"),
  deployService: (configuration) => ipcRenderer.invoke("ssh:deploy-service", configuration),
  removeModel: (model) => ipcRenderer.invoke("ssh:remove-model", model),
  runModel: (model) => ipcRenderer.invoke("ssh:run-model", model),
  smokeTestModel: (model) => ipcRenderer.invoke("ssh:smoke-test-model", model),
  powerAction: (action) => ipcRenderer.invoke("ssh:power-action", action),
  sendChatPrompt: (model, prompt, requestId) => ipcRenderer.invoke("ssh:chat", { model, prompt, requestId }),
  cancelChat: (requestId) => ipcRenderer.invoke("ssh:cancel-chat", requestId),
  onChatChunk: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on("ssh:chat-chunk", handler);
    return () => ipcRenderer.removeListener("ssh:chat-chunk", handler);
  },
  onDeploymentLog: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on("ssh:deployment-log", handler);
    return () => ipcRenderer.removeListener("ssh:deployment-log", handler);
  },
  onInstallProgress: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on("ssh:install-progress", handler);
    return () => ipcRenderer.removeListener("ssh:install-progress", handler);
  },
  onModelProgress: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on("ssh:model-progress", handler);
    return () => ipcRenderer.removeListener("ssh:model-progress", handler);
  },
  onConnectionState: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on("ssh:connection-state", handler);
    return () => ipcRenderer.removeListener("ssh:connection-state", handler);
  },
  restartContainer: (name) => ipcRenderer.invoke("ssh:restart-container", name),
  dockerAction: (action, name) => ipcRenderer.invoke("ssh:docker-action", { action, name }),
  deleteDockerContainer: (name, removeVolumes) => ipcRenderer.invoke("ssh:docker-delete", { name, removeVolumes }),
  launchDockerPreset: (preset) => ipcRenderer.invoke("ssh:docker-launch-preset", preset),
  createDockerContainer: (configuration) => ipcRenderer.invoke("ssh:docker-create", configuration),
  updateDockerContainer: (configuration) => ipcRenderer.invoke("ssh:docker-update", configuration),
  reconnect: () => ipcRenderer.invoke("ssh:reconnect"),
  disconnect: () => ipcRenderer.invoke("ssh:disconnect")
}));
