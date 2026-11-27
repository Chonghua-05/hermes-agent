import { describe, expect, it } from 'vitest'

import {
  DEFAULT_REMOTE_ACCESS,
  buildSshArgs,
  isConfigRunnable,
  isFatalSshError,
  normalizeConfig
} from './remote-access'

describe('normalizeConfig', () => {
  it('falls back to defaults for junk input', () => {
    const config = normalizeConfig({ host: 42, port: 'x', forwards: 'nope' })

    expect(config.host).toBe('')
    expect(config.port).toBe(22)
    expect(config.forwards).toEqual(DEFAULT_REMOTE_ACCESS.forwards)
    expect(config.enabled).toBe(false)
  })

  it('keeps valid forwards and drops invalid ports', () => {
    const config = normalizeConfig({
      enabled: true,
      host: ' example.com ',
      user: ' root ',
      port: 2222,
      forwards: [
        { localPort: 22, remotePort: 4022 },
        { localPort: 0, remotePort: 1 },
        { localPort: 9119, remotePort: 70000 }
      ]
    })

    expect(config.host).toBe('example.com')
    expect(config.user).toBe('root')
    expect(config.port).toBe(2222)
    expect(config.forwards).toEqual([{ localPort: 22, remotePort: 4022 }])
  })
})

describe('buildSshArgs', () => {
  it('forwards every mapping and never allocates a shell', () => {
    const args = buildSshArgs({
      enabled: true,
      host: 'chonghua.top',
      port: 2248,
      user: 'root',
      identityFile: '/root/.ssh/id_ed25519',
      forwards: [
        { localPort: 22, remotePort: 4022 },
        { localPort: 9119, remotePort: 4023 }
      ],
      autostart: true
    })

    expect(args).toContain('-N')
    expect(args).toContain('ExitOnForwardFailure=yes')
    expect(args).toEqual(expect.arrayContaining(['-p', '2248']))
    expect(args).toEqual(expect.arrayContaining(['-i', '/root/.ssh/id_ed25519']))
    expect(args.join(' ')).toContain('-R 4022:127.0.0.1:22')
    expect(args.join(' ')).toContain('-R 4023:127.0.0.1:9119')
    expect(args.at(-1)).toBe('root@chonghua.top')
  })

  it('omits the identity flag when no key is configured', () => {
    const args = buildSshArgs({ ...DEFAULT_REMOTE_ACCESS, host: 'h', user: 'u' })

    expect(args).not.toContain('-i')
  })
})

describe('isConfigRunnable', () => {
  it('needs enabled, host, user and a forward', () => {
    expect(isConfigRunnable({ ...DEFAULT_REMOTE_ACCESS, enabled: true, host: 'h', user: 'u' })).toBe(true)
    expect(isConfigRunnable({ ...DEFAULT_REMOTE_ACCESS, enabled: false, host: 'h', user: 'u' })).toBe(false)
    expect(isConfigRunnable({ ...DEFAULT_REMOTE_ACCESS, enabled: true, host: '', user: 'u' })).toBe(false)
  })
})

describe('isFatalSshError', () => {
  it('recognises auth and forwarding failures', () => {
    expect(isFatalSshError('Permission denied (publickey).')).toBe(true)
    expect(isFatalSshError('Warning: remote port forwarding failed for listen port 4022')).toBe(true)
    expect(isFatalSshError('debug1: client_input_channel_req')).toBe(false)
  })
})
