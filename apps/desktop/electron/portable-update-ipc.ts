// IPC for portable self-update (portable-updater.ts).

import { spawn } from 'node:child_process'
import { join } from 'node:path'

import type { IpcMain } from 'electron'

import {
  type FetchLike,
  type PortableUpdateInfo,
  downloadUpdate,
  fetchLatestRelease,
  pickUpdate,
  writeSwapScript
} from './portable-updater'

export const PORTABLE_UPDATE_REPO = process.env.HERMES_PORTABLE_UPDATE_REPO ?? 'Chonghua-05/hermes-agent'

export interface PortableUpdateIpcDeps {
  ipcMain: Pick<IpcMain, 'handle'>
  appVersion: string
  platform: NodeJS.Platform
  arch: string
  /** Where downloads and swap scripts are staged. */
  stagingDir: string
  appRoot: string
  executable: string
  fetchImpl?: FetchLike
  quit: () => void
}

interface CheckResult {
  currentVersion: string
  available: boolean
  version: string | null
  assetName: string | null
  error: string | null
}

export function registerPortableUpdateIpc(deps: PortableUpdateIpcDeps): void {
  const { ipcMain, appVersion, platform, arch, stagingDir, appRoot, executable, quit } = deps
  const fetchImpl = deps.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
  let pending: PortableUpdateInfo | null = null

  ipcMain.handle('hermes:portable-update:check', async (): Promise<CheckResult> => {
    try {
      const release = await fetchLatestRelease(PORTABLE_UPDATE_REPO, fetchImpl)

      if (!release) {
        return { currentVersion: appVersion, available: false, version: null, assetName: null, error: 'no release' }
      }

      pending = pickUpdate(release, appVersion, platform, arch)

      return {
        currentVersion: appVersion,
        available: pending !== null,
        version: pending?.version ?? null,
        assetName: pending?.asset.name ?? null,
        error: null
      }
    } catch (error) {
      return {
        currentVersion: appVersion,
        available: false,
        version: null,
        assetName: null,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  })

  ipcMain.handle('hermes:portable-update:apply', async (): Promise<{ ok: boolean; error?: string }> => {
    if (!pending) {
      return { ok: false, error: 'no pending update' }
    }

    try {
      const downloaded = await downloadUpdate(pending, join(stagingDir, pending.version), fetchImpl)
      const swap = writeSwapScript({
        pid: process.pid,
        platform,
        appRoot,
        executable,
        downloadedFile: downloaded.file,
        updateDir: join(stagingDir, pending.version)
      })

      const child = spawn(swap.script, swap.args, { detached: true, stdio: 'ignore' })

      child.unref()
      quit()

      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
}
