// Reverse SSH remote access: makes this machine reachable from a public host by
// dialing out with OpenSSH and forwarding local ports to the server.
//
// The portable/light desktop has no bundled runtime and no service manager, so
// this must not depend on systemd/frpc: the Electron main process owns the ssh
// child, restarts it with backoff, and reports state to the renderer.

import { spawn, type ChildProcess } from 'node:child_process'

export interface RemoteAccessForward {
  /** Port on this machine, e.g. 22 for sshd. */
  localPort: number
  /** Port bound on the remote server, e.g. 4022. */
  remotePort: number
}

export interface RemoteAccessConfig {
  enabled: boolean
  host: string
  port: number
  user: string
  identityFile: string
  forwards: RemoteAccessForward[]
  /** Connect automatically when the app starts. */
  autostart: boolean
}

export type RemoteAccessState = 'disabled' | 'connecting' | 'connected' | 'error'

export interface RemoteAccessStatus {
  state: RemoteAccessState
  pid: number | null
  since: number | null
  lastError: string | null
  log: string[]
}

export const DEFAULT_REMOTE_ACCESS: RemoteAccessConfig = {
  enabled: false,
  host: '',
  port: 22,
  user: '',
  identityFile: '',
  forwards: [{ localPort: 22, remotePort: 4022 }],
  autostart: true
}

const LOG_LIMIT = 120
const MAX_BACKOFF_MS = 30_000

function positiveInt(value: unknown, fallback: number): number {
  const n = Number(value)

  return Number.isInteger(n) && n > 0 && n <= 65_535 ? n : fallback
}

/** Accepts renderer/file input of unknown shape and returns a safe config. */
export function normalizeConfig(input: unknown): RemoteAccessConfig {
  const raw = (input ?? {}) as Partial<RemoteAccessConfig>
  const forwards = Array.isArray(raw.forwards)
    ? raw.forwards
        .map(item => ({
          localPort: positiveInt((item as RemoteAccessForward)?.localPort, 0),
          remotePort: positiveInt((item as RemoteAccessForward)?.remotePort, 0)
        }))
        .filter(item => item.localPort > 0 && item.remotePort > 0)
    : []

  return {
    enabled: raw.enabled === true,
    host: typeof raw.host === 'string' ? raw.host.trim() : '',
    port: positiveInt(raw.port, 22),
    user: typeof raw.user === 'string' ? raw.user.trim() : '',
    identityFile: typeof raw.identityFile === 'string' ? raw.identityFile.trim() : '',
    forwards: forwards.length > 0 ? forwards : DEFAULT_REMOTE_ACCESS.forwards.map(f => ({ ...f })),
    autostart: raw.autostart !== false
  }
}

export function isConfigRunnable(config: RemoteAccessConfig): boolean {
  return config.enabled && config.host.length > 0 && config.user.length > 0 && config.forwards.length > 0
}

/** ssh CLI arguments. Exported for tests: the exact flags matter for failures. */
export function buildSshArgs(config: RemoteAccessConfig): string[] {
  const args = [
    '-N',
    '-T',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-p',
    String(config.port)
  ]

  if (config.identityFile) {
    args.push('-i', config.identityFile, '-o', 'IdentitiesOnly=yes')
  }

  for (const forward of config.forwards) {
    args.push('-R', `${forward.remotePort}:127.0.0.1:${forward.localPort}`)
  }

  args.push(`${config.user}@${config.host}`)

  return args
}

/** Lines that mean the tunnel will never come up: no point retrying right away. */
const FATAL_PATTERNS = [
  'Permission denied',
  'Could not request remote forwarding',
  'remote port forwarding failed',
  'Host key verification failed',
  'Could not resolve hostname',
  'Connection refused',
  'no matching key exchange method'
]

export function isFatalSshError(line: string): boolean {
  return FATAL_PATTERNS.some(pattern => line.includes(pattern))
}

type StatusListener = (status: RemoteAccessStatus) => void

export interface SshSpawner {
  (args: string[]): ChildProcess
}

export const defaultSpawner: SshSpawner = args =>
  spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

export class RemoteAccessManager {
  private child: ChildProcess | null = null
  private config: RemoteAccessConfig = { ...DEFAULT_REMOTE_ACCESS }
  private log: string[] = []
  private backoff = 1_000
  private retryTimer: NodeJS.Timeout | null = null
  private status: RemoteAccessStatus = { state: 'disabled', pid: null, since: null, lastError: null, log: [] }
  private readonly listeners = new Set<StatusListener>()

  constructor(private readonly spawnSsh: SshSpawner = defaultSpawner) {}

  onStatus(listener: StatusListener): () => void {
    this.listeners.add(listener)

    return () => this.listeners.delete(listener)
  }

  getStatus(): RemoteAccessStatus {
    return { ...this.status, log: [...this.log] }
  }

  setConfig(config: RemoteAccessConfig): RemoteAccessStatus {
    this.config = config

    return this.getStatus()
  }

  start(): void {
    if (!isConfigRunnable(this.config)) {
      this.setState('disabled')

      return
    }

    if (this.child) {
      return
    }

    this.clearRetry()
    this.appendLog(`connecting ${this.config.user}@${this.config.host}:${this.config.port}`)
    this.setState('connecting')

    const child = this.spawnSsh(buildSshArgs(this.config))

    this.child = child

    const remember = (chunk: Buffer): void => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line.trim().length > 0) {
          this.appendLog(line.trim())
        }
      }
    }

    child.stderr?.on('data', (chunk: Buffer) => {
      remember(chunk)

      const text = chunk.toString()

      if (isFatalSshError(text)) {
        this.setState('error', text.split(/\r?\n/)[0] ?? 'ssh error')
      }
    })
    child.stdout?.on('data', remember)

    child.once('spawn', () => {
      // OpenSSH stays silent on success with -N; treat a live child as connected.
      setTimeout(() => {
        if (this.child === child) {
          this.backoff = 1_000
          this.setState('connected')
        }
      }, 1_500)
    })

    child.once('error', error => {
      this.child = null
      this.appendLog(`spawn failed: ${error.message}`)
      this.setState('error', error.message)
      this.scheduleRetry()
    })

    child.once('exit', (code, signal) => {
      this.child = null
      this.appendLog(`ssh exited (code=${code ?? 'null'} signal=${signal ?? 'null'})`)

      if (this.status.state !== 'error') {
        this.setState('error', `ssh exited (${code ?? signal ?? 'unknown'})`)
      }

      this.scheduleRetry()
    })
  }

  stop(): void {
    this.clearRetry()
    this.backoff = 1_000

    const child = this.child

    this.child = null

    if (child && !child.killed) {
      child.kill('SIGTERM')
      setTimeout(() => {
        if (!child.killed && child.exitCode === null) {
          child.kill('SIGKILL')
        }
      }, 3_000)
    }

    this.setState('disabled')
  }

  dispose(): void {
    this.stop()
    this.listeners.clear()
  }

  private scheduleRetry(): void {
    if (!isConfigRunnable(this.config) || this.retryTimer) {
      return
    }

    const delay = this.backoff

    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS)
    this.appendLog(`retrying in ${Math.round(delay / 1000)}s`)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.start()
    }, delay)
    this.retryTimer.unref?.()
  }

  private clearRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private appendLog(line: string): void {
    const stamped = `${new Date().toISOString()} ${line}`

    this.log = [...this.log, stamped].slice(-LOG_LIMIT)
    this.emit()
  }

  private setState(state: RemoteAccessState, lastError: string | null = null): void {
    this.status = {
      state,
      pid: this.child?.pid ?? null,
      since: state === 'connected' ? (this.status.state === 'connected' ? this.status.since : Date.now()) : null,
      lastError,
      log: this.log
    }
    this.emit()
  }

  private emit(): void {
    const snapshot: RemoteAccessStatus = { ...this.status, log: [...this.log] }

    for (const listener of this.listeners) {
      listener(snapshot)
    }
  }
}
