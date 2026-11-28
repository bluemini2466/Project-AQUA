import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('aquaAPI', {
  getBootstrap: () => ipcRenderer.invoke('aqua:get-bootstrap'),
  selectCharacter: (characterId: string) =>
    ipcRenderer.invoke('aqua:set-active-character', characterId),
  getLocalSettings: () => ipcRenderer.invoke('aqua:get-local-settings'),
  updateLocalSettings: (patch: Record<string, unknown>) =>
    ipcRenderer.invoke('aqua:update-local-settings', patch),
  getSecretsStatus: () => ipcRenderer.invoke('aqua:secrets-status'),
  hasSecret: (key: string) => ipcRenderer.invoke('aqua:secrets-has', key),
  listSecretKeys: () => ipcRenderer.invoke('aqua:secrets-list-keys'),
  setSecret: (key: string, value: string) =>
    ipcRenderer.invoke('aqua:secrets-set', key, value),
  deleteSecret: (key: string) => ipcRenderer.invoke('aqua:secrets-delete', key),
  importCharacterZip: (options?: { confirmOverwriteToken?: string }) =>
    ipcRenderer.invoke('aqua:import-character-zip', options ?? {}),
  getRuntimeInfo: () => ({
    electron: process.versions.electron ?? 'unknown',
    chrome: process.versions.chrome ?? 'unknown',
    node: process.versions.node ?? 'unknown',
    platform: process.platform,
  }),
});
