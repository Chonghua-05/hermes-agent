// Portable (green) self-update: the packaged app is a single .exe on Windows and
// a plain directory on Linux, so electron-updater's NSIS/AppImage flows do not
// apply. We read GitHub Releases of the fork, download the matching asset,
// verify the published SHA-256, then swap files after the app exits.

import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

export interface GitHubAsset {
  name: string
  browser_download_url: string
  size: number
}

export interface GitHubRelease {
  tag_name: string
  name?: string
  assets: GitHubAsset[]
}

export interface PortableUpdateInfo {
  version: string
  tag: string
  asset: GitHubAsset
  checksumUrl: string | null
}

/** "portable-v1.2.3" / "v1.2.3" -> "1.2.3". */
export function parseReleaseVersion(tag: string): string {
  return tag.replace(/^portable-v?/, '').replace(/^v/, '')
}

/** Numeric semver comparison; prerelease suffixes are compared lexically. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const parse = (value: string): number[] =>
    value
      .split('-')[0]
      .split('.')
      .map(part => Number.parseInt(part, 10))
      .map(n => (Number.isFinite(n) ? n : 0))

  const a = parse(candidate)
  const b = parse(current)

  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i] ?? 0
    const right = b[i] ?? 0

    if (left !== right) {
      return left > right
    }
  }

  return false
}

export function selectAsset(
  assets: GitHubAsset[],
  platform: NodeJS.Platform,
  arch: string
): GitHubAsset | null {
  const wanted =
    platform === 'win32'
      ? assets.find(a => /\.exe$/i.test(a.name) && /portable/i.test(a.name) && a.name.includes(arch))
      : assets.find(a => /\.tar\.gz$/i.test(a.name) && /linux/i.test(a.name) && a.name.includes(arch))

  return wanted ?? null
}

export function pickUpdate(
  release: GitHubRelease,
  currentVersion: string,
  platform: NodeJS.Platform,
  arch: string
): PortableUpdateInfo | null {
  const version = parseReleaseVersion(release.tag_name)

  if (!isNewerVersion(version, currentVersion)) {
    return null
  }

  const asset = selectAsset(release.assets, platform, arch)

  if (!asset) {
    return null
  }

  const checksum = release.assets.find(a => a.name === `${asset.name}.sha256`)

  return {
    version,
    tag: release.tag_name,
    asset,
    checksumUrl: checksum?.browser_download_url ?? null
  }
}

export interface FetchLike {
  (url: string, init?: { headers?: Record<string, string> }): Promise<{
    ok: boolean
    status: number
    json: () => Promise<unknown>
    arrayBuffer: () => Promise<ArrayBuffer>
    text: () => Promise<string>
  }>
}

export async function fetchLatestRelease(
  repo: string,
  fetchImpl: FetchLike,
  userAgent = 'hermes-desktop-portable'
): Promise<GitHubRelease | null> {
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': userAgent }
  })

  if (!response.ok) {
    return null
  }

  const data = (await response.json()) as Partial<GitHubRelease>

  if (!data.tag_name || !Array.isArray(data.assets)) {
    return null
  }

  return { tag_name: data.tag_name, name: data.name, assets: data.assets }
}

export function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Parses "<hex>  <name>" (sha256sum output). */
export function parseChecksumFile(text: string): string | null {
  const match = /([0-9a-f]{64})/i.exec(text)

  return match ? match[1].toLowerCase() : null
}

export interface DownloadResult {
  file: string
  checksumVerified: boolean
}

export async function downloadUpdate(
  info: PortableUpdateInfo,
  targetDir: string,
  fetchImpl: FetchLike
): Promise<DownloadResult> {
  mkdirSync(targetDir, { recursive: true })

  const response = await fetchImpl(info.asset.browser_download_url, {
    headers: { 'User-Agent': 'hermes-desktop-portable' }
  })

  if (!response.ok) {
    throw new Error(`download failed: HTTP ${response.status}`)
  }

  const buffer = Buffer.from(await response.arrayBuffer())
  const file = join(targetDir, basename(info.asset.name))

  writeFileSync(file, buffer)

  let checksumVerified = false

  if (info.checksumUrl) {
    const sumResponse = await fetchImpl(info.checksumUrl, {
      headers: { 'User-Agent': 'hermes-desktop-portable' }
    })

    if (sumResponse.ok) {
      const expected = parseChecksumFile(await sumResponse.text())

      if (expected) {
        if (expected !== sha256(buffer)) {
          throw new Error('checksum mismatch')
        }

        checksumVerified = true
      }
    }
  }

  return { file, checksumVerified }
}

/** Bash script that waits for the old process, unpacks over the app dir, relaunches. */
export function linuxSwapScript(pid: number, archive: string, appRoot: string, exeName: string): string {
  return `#!/bin/bash
set -e
while kill -0 ${pid} 2>/dev/null; do sleep 1; done
tar -xzf '${archive}' -C '${appRoot}'
chmod +x '${appRoot}/${exeName}'
nohup '${appRoot}/${exeName}' >/dev/null 2>&1 &
`
}

/** PowerShell script that waits for the old exe, replaces it, relaunches. */
export function windowsSwapScript(pid: number, newExe: string, targetExe: string): string {
  return `$ErrorActionPreference = 'Stop'
while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 1 }
Move-Item -LiteralPath '${targetExe}' -Destination "${targetExe}.old" -Force -ErrorAction SilentlyContinue
Copy-Item -LiteralPath '${newExe}' -Destination '${targetExe}' -Force
Start-Process -FilePath '${targetExe}'
`
}

export interface ApplyOptions {
  pid: number
  platform: NodeJS.Platform
  /** Directory the app was unpacked into. */
  appRoot: string
  /** Executable to relaunch (absolute). */
  executable: string
  downloadedFile: string
  updateDir: string
}

/** Writes the swap script and returns its path; the caller spawns it detached. */
export function writeSwapScript(options: ApplyOptions): { script: string; args: string[] } {
  const { pid, platform, appRoot, executable, downloadedFile, updateDir } = options

  mkdirSync(updateDir, { recursive: true })

  if (platform === 'win32') {
    const script = join(updateDir, 'swap.ps1')

    writeFileSync(script, windowsSwapScript(pid, downloadedFile, executable), 'utf8')

    return {
      script: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script]
    }
  }

  const script = join(updateDir, 'swap.sh')
  const exeName = basename(executable)

  writeFileSync(script, linuxSwapScript(pid, downloadedFile, appRoot, exeName), 'utf8')
  chmodSync(script, 0o755)

  return { script: '/bin/bash', args: [script] }
}

export function readPortableVersionFile(versionFile: string): string | null {
  try {
    return existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : null
  } catch {
    return null
  }
}
