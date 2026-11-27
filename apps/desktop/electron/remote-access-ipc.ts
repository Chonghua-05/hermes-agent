// IPC + persistence for the reverse SSH tunnel (remote-access.ts).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import type { IpcMain } from 'electron'

import {
  DEFAULT_REMOTE_ACCESS,
  type RemoteAccessConfig,
  type RemoteAccessManager,
  type RemoteAccessStatus,
  isConfigRunnable,
  normalizeConfig
} from './remote-access'

export interface RemoteAccessIpcDeps {
  ipcMain: Pick<IpcMain, 'handle'>
  manager: RemoteAccessManager
  configPath: string
  /** Pushes status to open windows; main.ts owns the webContents fan-out. */
  broadcast: (status: RemoteAccessStatus) => void
}

export function readRemoteAccessConfig(configPath: string): RemoteAccessConfig {
  try {
    return normalizeConfig(JSON.parse(readFileSync(configPath, 'utf8')))
  } catch {
    return { ...DEFAULT_REMOTE_ACCESS, forwards: DEFAULT_REMOTE_ACCESS.forwards.map(f => ({ ...f })) }
  }
}

export function writeRemoteAccessConfig(configPath: string, config: RemoteAccessConfig): void {
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
}

export function registerRemoteAccessIpc(deps: RemoteAccessIpcDeps): RemoteAccessConfig {
  const { ipcMain, manager, configPath, broadcast } = deps
  let config = readRemoteAccessConfig(configPath)

  // First run: drop a template next to the app data so the tunnel can be
  // configured without any UI (portable installs have no settings app).
  if (!existsSync(configPath)) {
    writeRemoteAccessConfig(configPath, config)
  }

  manager.setConfig(config)
  manager.onStatus(broadcast)

  ipcMain.handle('hermes:remote-access:read', () => ({ config, status: manager.getStatus() }))

  ipcMain.handle('hermes:remote-access:save', (_event, payload: unknown) => {
    const next = normalizeConfig(payload)
    const wasRunning = manager.getStatus().state === 'connected' || manager.getStatus().state === 'connecting'

    config = next
    writeRemoteAccessConfig(configPath, config)
    manager.setConfig(config)

    if (wasRunning && !isConfigRunnable(config)) {
      manager.stop()
    } else if (wasRunning) {
      manager.stop()
      manager.start()
    }

    return { config, status: manager.getStatus() }
  })

  ipcMain.handle('hermes:remote-access:start', () => {
    manager.start()

    return manager.getStatus()
  })

  ipcMain.handle('hermes:remote-access:stop', () => {
    manager.stop()

    return manager.getStatus()
  })

  return config
}
