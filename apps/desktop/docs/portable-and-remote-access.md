# Portable builds, remote access and self-update

Green/portable builds of the light desktop variant (remote-only client, no
bundled Python or Node runtime).

## Artifacts

| Platform | Artifact | Notes |
|---|---|---|
| Windows x64 | `*.exe` (electron-builder `portable`) | Single self-extracting exe. No installer, no registry. State lives in `data/` next to the exe. |
| Linux x64 | `*.tar.gz` | Unpack anywhere, run the `hermes-desktop` binary inside. State lives in `data/` next to the binary when launched from a portable dir, otherwise in the normal XDG userData dir. |

Built by `.github/workflows/portable-release.yml` on standard GitHub runners.
Trigger with **workflow_dispatch**, or push a `portable-v*` tag to also publish a
GitHub Release (assets + `.sha256` files) that the in-app updater reads.

## Remote access (reverse SSH)

The portable app dials out to a public host and forwards local ports there, so
the machine stays reachable without frpc, systemd or TUN.

Config file: `<userData>/remote-access.json` — created with a template on first
run. On Windows portable builds that resolves to `<exe dir>/data/remote-access.json`.

```json
{
  "enabled": true,
  "host": "chonghua.top",
  "port": 2248,
  "user": "root",
  "identityFile": "/home/you/.ssh/id_ed25519",
  "forwards": [{ "localPort": 22, "remotePort": 4022 }],
  "autostart": true
}
```

Resulting command:

```
ssh -N -T -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
    -o ServerAliveCountMax=3 -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
    -p 2248 -i <identityFile> -o IdentitiesOnly=yes \
    -R 4022:127.0.0.1:22 root@chonghua.top
```

Behaviour:

- reconnect with exponential backoff (1s → 30s, reset on success);
- fatal conditions (permission denied, `remote port forwarding failed`, host key
  mismatch, unresolvable host) are reported immediately instead of retried blindly;
- status and a 120-line log ring are available over IPC
  (`hermes:remote-access:read|save|start|stop`, plus the
  `hermes:remote-access:status` push event).

Server side: append this machine's public key to `~/.ssh/authorized_keys` on the
public host. The forwarding binds to loopback there (OpenSSH default), so connect
with `ssh -p 4022 <user>@127.0.0.1` **from the public host** — set
`GatewayPorts clientspecified` on the server if you need it bound publicly.

## Self-update

`electron/portable-updater.ts` reads
`https://api.github.com/repos/Chonghua-05/hermes-agent/releases/latest`
(override with `HERMES_PORTABLE_UPDATE_REPO`), picks the asset matching this
platform/arch, downloads it, verifies the published `.sha256`, then spawns a
swap script that waits for this process to exit, replaces files and relaunches.

No AUR, no package manager, no registry.
