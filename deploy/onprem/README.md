# NEXUS node agent on customer-managed Linux hosts

These scripts put the NEXUS node agent (`nexus-agent`) on a Linux host you run yourself, so the fleet can deploy, health-check, switch and test your services there. The agent only dials out to the fleet. It runs a job only after these checks pass: the job's Ed25519 signature, the node ID, a ±30 s time window, the replay store and this host's allowlist.

| Script | What it does |
|---|---|
| `install.sh` | Checks the host and every setting, installs the binary after checking its sha256, writes the allowlist and settings, enrols once, installs a hardened systemd unit, starts it and runs `nexus-agent check` |
| `upgrade.sh` | Replaces the binary and keeps the old one. It puts the old one back if the new agent does not stay running. `--rollback` goes back one version |
| `uninstall.sh` | Removes the agent; `--purge --yes` also removes its workloads, settings, identity and releases |

All three are POSIX `sh` and take `--dry-run`, which checks everything and prints the plan without changing anything. `--help` lists every option.

## What you need

- Linux on amd64 or arm64 with systemd as the init system, and root (sudo).
- Outbound HTTPS from the host to the fleet's node API (for example `https://fleet.example.com:8443`). The fleet speaks TLS 1.3 only, and the connection must not go through a TLS-intercepting proxy, because the agent pins the fleet's CA. Nothing needs to reach the host from outside, except the public ports of your services if you serve them directly.
- The clock kept within a few seconds of real time (NTP): jobs more than 30 s off are refused as `JOB_EXPIRED`.
- `sha256sum`, `install`, `mktemp`, `useradd`, `groupadd`, `getent`, `grep`, `sed`, `awk`, `tr` and `cut`, which every Debian, Ubuntu, RHEL and SUSE host has. You need `curl` or `wget` only to install the binary from a URL.
- The interpreters for the runtimes you allow: `node`, `python3` or `java`. Install Docker only if you allow the `container` manager, and cron only if you allow `cron`.
- From the fleet: its node API URL, its CA fingerprint (`sha256:<64 hex>`) and a one-time enrolment token. The fleet's "add a node" answer has all three in `installCommand`.
- The agent binary for your architecture and its sha256, from a source you trust. To build it from this repository, see [Building the binary](#building-the-binary).

## Install

Put `install.sh`, the binary (`nexus-agent-linux-amd64` or `nexus-agent-linux-arm64`) and `SHA256SUMS` in one folder on the host. Then run the command the fleet gave you in that folder:

```sh
sudo env NEXUS_FLEET_URL=https://fleet.example.com:8443 \
  NEXUS_CA_FINGERPRINT=sha256:<64 hex> \
  NEXUS_ENROL_TOKEN=<one-time token> \
  NEXUS_NODE_NAME=web-1 \
  sh install.sh --services checkout,payments --sources https://artifacts.example.com/releases/
```

Flags override the variables (`--fleet-url`, `--ca-fingerprint`, `--token-file`, `--node-name`), and `NEXUS_NODE_NAME` defaults to the host name. If `SHA256SUMS` came from the same place as the binary, it only catches a damaged download, and the script warns about that. For protection against tampering, pass `--sha256 <hex>` with a value from a source you trust.

The token is a secret until it is used, and on a command line it lands in your shell history and, briefly, in the process list. To keep it out of both, put it in a root-only file and pass `--token-file`:

```sh
sudo install -m 0600 /dev/null /root/nexus-token
sudo vi /root/nexus-token          # paste the token
sudo env NEXUS_FLEET_URL=… NEXUS_CA_FINGERPRINT=… sh install.sh --token-file /root/nexus-token --services checkout
sudo rm /root/nexus-token
```

Inside the script the token goes only to `nexus-agent enrol`, through its environment. It is never written to disk, logged or printed. The fleet issues it for one enrolment.

### Options

| Option | Default | Meaning |
|---|---|---|
| `--services LIST` | none | Services this node may run. With none, every job is refused (`NOT_ALLOWED`) |
| `--sources LIST` | none | Artifact URL prefixes (or image prefixes) the node may pull from. With none, every artifact is refused |
| `--managers LIST` | `systemd` | `systemd`, `cron` (scheduled jobs only) and `container` (Docker). `supervised` exists for development only and is refused here |
| `--runtimes LIST` | `node,python,java,go,binary` | Also `container` and `auto` |
| `--kinds LIST` | all seven | `pull`, `start`, `health_check`, `switch_traffic`, `stop`, `run_suite`, `bake` |
| `--max-timeout SEC` | `1800` | Longest step the node accepts |
| `--allowlist FILE` | | Install your own allowlist file instead |
| `--replace-allowlist` | | Write the allowlist even though one exists |
| `--traffic embedded\|caddy` | `embedded` | Who serves each service's public port: the agent's own proxy, or Caddy through its admin API on this host |
| `--proxy-bind ADDR` | `127.0.0.1` | Where the embedded proxy listens. Use `0.0.0.0` to serve clients directly, or keep the default behind your own load balancer on this host |
| `--caddy-admin URL` | `http://127.0.0.1:2019` | Must be on this host |
| `--binary PATH\|URL`, `--sha256 HEX` | the binary beside the script, checked against `SHA256SUMS` | A URL must be https and needs `--sha256` |
| `--ca-cert FILE` | | A trusted copy of the fleet CA. The agent refuses it unless it matches the fingerprint |
| `--force-enrol` | | Enrol again with a new key (needs a new token) |

Running `install.sh` again is safe. Anything you don't pass is kept: the settings in `/etc/nexus/agent.env`, the allowlist, the enrolment and the binary. So `sudo sh install.sh` on its own repairs an installed host. If the fleet refused this node's certificate (see [Troubleshooting](#troubleshooting)), running it with a new token enrols again by itself.

### What it changes

| Path | Mode | Contents |
|---|---|---|
| `/usr/local/bin/nexus-agent` | 0755 | The agent. `upgrade.sh` keeps the previous one as `nexus-agent.prev` |
| `/etc/nexus/agent.env` | 0600 | Settings (fleet URL, CA pin, node name, folders, traffic). No secrets |
| `/etc/nexus/allow.yaml` | 0644 | The allowlist |
| `/etc/nexus/secrets/` | 0700 | Optional per-service secrets, `<service>.env` with `KEY=value` lines, mode 0600, which the agent passes to that service |
| `/var/lib/nexus/` | 0700 | The node's private key (`node.key`, 0600, never sent anywhere), certificate, fleet CA and signing keys, the replay store, the event spool and the workload environment files |
| `/srv/nexus/releases/` | 0755 | Unpacked releases, read-only to the workloads |
| `/etc/systemd/system/nexus-agent.service` | 0644 | The agent's unit |
| user and group `nexus-svc` | | The workloads run as this system user, which has no login shell |

The agent later writes `/etc/systemd/system/nexus-<site>-<service>@.service` with a drop-in per version, and `/etc/cron.d/nexus-<site>-<service>` for scheduled services. Each of these begins with `# Managed by nexus-agent.`

## Security notes

- **The node dials out only.** It listens on nothing for the fleet. It listens on each service's public port, through the embedded proxy and on `--proxy-bind`. The workloads listen on internal ports in `NEXUS_PORT_RANGE` (20000-29999 by default), so keep those closed in the host firewall.
- **Deny by default.** A new allowlist allows no services and no sources until you list them, and running the installer again never widens an existing allowlist. Commands come only as argv from the runtime profiles and the admin catalog, never from a shell or from ticket text. Health checks are paths on 127.0.0.1.
- **The agent runs as root** because it writes the workloads' systemd units and cron files. Its unit sets `NoNewPrivileges` and `ProtectSystem=strict`, with write access only to `/var/lib/nexus`, `/srv/nexus`, `/etc/systemd/system` and `/etc/cron.d`. It also sets `PrivateTmp`, `PrivateDevices`, the kernel and cgroup protections, `MemoryDenyWriteExecute`, native syscalls only, IP and Unix sockets only, and `CAP_NET_BIND_SERVICE` as its only capability. Being able to write units still makes the agent equivalent to root on this host, so guard the host, and the fleet that signs its jobs, as you would any root service.
- **The workloads run as `nexus-svc`** in their own hardened units: no capabilities, `NoNewPrivileges`, `ProtectSystem=strict`, a private `/tmp` and a read-only release folder. Suites run as `nexus-svc` too, in transient units (`systemd-run`) with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, a private `/tmp` and devices, and a read-only release folder.
- **The identity stays on this host.** The node creates its ECDSA P-256 key and gets a 30-day client certificate. Every later request uses mutual TLS 1.3 with the fleet CA pinned by its SubjectPublicKeyInfo fingerprint. Logs and step outputs redact secrets and the token.

## Operating the agent

```sh
systemctl status nexus-agent
sudo systemctl restart nexus-agent     # after editing /etc/nexus/agent.env or allow.yaml
journalctl -u nexus-agent -f           # JSON lines
sudo sh -c 'set -a; . /etc/nexus/agent.env; exec nexus-agent check'
```

`nexus-agent check` prints OK, WARN or FAIL for each of these: the OS, the architecture, the allowlist, the process managers, the runtimes, the state folder and key modes, the CA pin, the enrolment and the fleet (`/node/v1/healthz` over TLS 1.3 with the pinned CA). It exits 0 when nothing fails, so you can use it as a health check.

A restart is safe while jobs run. The agent finishes or undoes the step in flight, keeps its events on disk until the fleet confirms them, and after the restart resumes what can be resumed. The workloads keep running. With the embedded proxy, though, the agent itself serves the public ports, so they are closed for the few seconds a restart takes. Use `--traffic caddy` if that matters.

Optional settings for `/etc/nexus/agent.env`:

| Variable | Default | Meaning |
|---|---|---|
| `NEXUS_PORT_RANGE` | `20000-29999` | Internal ports for workload instances |
| `NEXUS_MAX_JOBS` | `4` | Steps run at once (1-32) |
| `NEXUS_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

## Upgrade and roll back

```sh
sudo sh upgrade.sh --binary ./nexus-agent-linux-amd64 --sha256 <hex>
sudo sh upgrade.sh --rollback
```

The upgrade goes in this order:
1. The new binary is checked against its sha256 and must run on this host before anything changes.
2. The current binary is kept as `nexus-agent.prev` and the agent restarts.
3. The new agent must be active within 15 s and then stay active for 5 s without an automatic restart.
4. If it doesn't, the old binary is put back and started. The failed one is kept as `nexus-agent.failed`, and the script exits 1.
5. If it does, `nexus-agent check` runs.

`--rollback` swaps the current and previous binaries the same way.

## Uninstall

```sh
sudo sh uninstall.sh --dry-run          # see what would go
sudo sh uninstall.sh                    # the agent only
sudo sh uninstall.sh --purge --yes      # everything
```

Without `--purge`, the settings, the identity, the releases and the workloads stay, and `install.sh` brings the agent back. The workloads keep running, but with the embedded proxy their public ports stay closed until the agent runs again.

`--purge --yes` also does the following:
- stops and removes the workload units and cron files whose first line is `# Managed by nexus-agent.`, and the containers labelled `nexus.service` and `nexus.version`
- deletes `/etc/nexus`, `/var/lib/nexus` and `/srv/nexus`
- deletes the `nexus-svc` user

Units and cron files without that line are left alone. Deleting the private key means the node's certificate can't be used again. The fleet API has no per-node removal yet, so the fleet keeps listing the node until its site is deleted or its certificate expires.

## Troubleshooting

| What you see | Why | What to do |
|---|---|---|
| `install.sh`: `systemd is not running` | A container, WSL or another init system | Use a VM or host that boots with systemd |
| `check`: `fleet FAIL … certificate` | Wrong `NEXUS_CA_FINGERPRINT`, or a proxy intercepting TLS | Take the fingerprint from the fleet again; let the host reach the fleet directly |
| `check`: `enrolment FAIL … revoked or unknown to the fleet`, or `(401)` in the journal | The node's site was deleted or its certificate revoked; the node takes no jobs | Get a new token and run `sudo env NEXUS_ENROL_TOKEN=… sh install.sh` (it enrols again by itself), or run `nexus-agent enrol --force` with the settings loaded |
| Jobs refused with `NOT_ALLOWED` | The service, source, manager, runtime, kind or timeout is not in `allow.yaml` | Add it, then `systemctl restart nexus-agent` |
| Jobs refused with `JOB_EXPIRED` | This host's clock is more than 30 s off | `timedatectl set-ntp true` |
| Journal: `the fleet no longer knows this job … events are dropped` | The job's site was deleted while it ran | Nothing; this is expected |
| `install.sh`: `the token is not used` | The host is enrolled already | Nothing, or `--force-enrol` with a new token to get a new identity |
| `upgrade.sh`: `… was put back` | The new agent exited or kept restarting | `journalctl -u nexus-agent -n 100`; the binary is in `/usr/local/bin/nexus-agent.failed` |

## Manual install

These are the same steps `install.sh` takes, for hosts where you'd rather run them yourself. To see the exact files it would write, with your values, run `sh install.sh --dry-run …`.

```sh
# 1. The binary, after comparing its sha256 with a value from a source you trust
sha256sum nexus-agent-linux-amd64
sudo install -m 0755 -o root -g root nexus-agent-linux-amd64 /usr/local/bin/nexus-agent

# 2. The workload user and the folders
sudo groupadd --system nexus-svc
sudo useradd --system --gid nexus-svc --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin nexus-svc
sudo install -d -m 0755 /etc/nexus /srv/nexus /srv/nexus/releases
sudo install -d -m 0700 /etc/nexus/secrets /var/lib/nexus
```

3. Write `/etc/nexus/allow.yaml` (mode 0644). Every key is required, and unknown keys or values are refused:

```yaml
kinds: ["pull", "start", "health_check", "switch_traffic", "stop", "run_suite", "bake"]
services: ["checkout"]
artifactSources: ["https://artifacts.example.com/releases/"]
managers: ["systemd"]
runtimes: ["node", "python", "java", "go", "binary"]
maxTimeoutSec: 1800
```

4. Write `/etc/nexus/agent.env` (mode 0600, owned by root):

```sh
NEXUS_FLEET_URL=https://fleet.example.com:8443
NEXUS_CA_FINGERPRINT=sha256:<64 hex>
NEXUS_NODE_NAME=web-1
NEXUS_STATE_DIR=/var/lib/nexus
NEXUS_ALLOWLIST=/etc/nexus/allow.yaml
NEXUS_RELEASES_DIR=/srv/nexus/releases
NEXUS_SECRETS_DIR=/etc/nexus/secrets
NEXUS_WORKLOAD_USER=nexus-svc
NEXUS_TRAFFIC=embedded
NEXUS_PROXY_BIND=127.0.0.1
NEXUS_CADDY_ADMIN=http://127.0.0.1:2019
```

5. Enrol, with the token in a root-only file:

```sh
sudo install -m 0600 /dev/null /root/nexus-token && sudo vi /root/nexus-token
sudo sh -c 'set -a; . /etc/nexus/agent.env; NEXUS_ENROL_TOKEN_FILE=/root/nexus-token; exec nexus-agent enrol'
sudo rm /root/nexus-token
```

6. Write `/etc/systemd/system/nexus-agent.service` (mode 0644). Copy it from the `systemd unit` step of `install.sh`, or from what `install.sh --dry-run` prints. Then start the agent and check it:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now nexus-agent
sudo sh -c 'set -a; . /etc/nexus/agent.env; exec nexus-agent check'
```

## Building the binary

From the repository root, with Docker (the image has the Go version the module needs). This makes a bundle in `dist/`, which git ignores:

```sh
for arch in amd64 arm64; do
  docker run --rm -v "$PWD":/src -w /src/node-agent -e GOWORK=off -e CGO_ENABLED=0 -e GOOS=linux -e GOARCH=$arch \
    golang:1.27-bookworm go build -trimpath -ldflags "-s -w -X main.version=1.0.0" -o /src/dist/nexus-agent-linux-$arch ./cmd/nexus-agent
done
cp deploy/onprem/install.sh deploy/onprem/upgrade.sh deploy/onprem/uninstall.sh dist/
(cd dist && sha256sum nexus-agent-linux-* > SHA256SUMS)   # on macOS: shasum -a 256
```

Send the sha256 values to the host's operator by a channel other than the bundle itself, so they can pass `--sha256`.

## Testing these scripts

```sh
bash deploy/onprem/test/run.sh
```

This builds the agent twice (1.0.0-test and 1.0.1-test) and a fake fleet ([node-agent/internal/testkit/fakefleet](../../node-agent/internal/testkit/fakefleet/main.go)), then runs [test/in-container.sh](test/in-container.sh) as root in a throwaway Debian bookworm container. The container has no network except loopback. [test/systemctl-stub](test/systemctl-stub) stands in for systemd and starts the agent from the unit's own `EnvironmentFile=` and `ExecStart=`. The test covers:
- `sh -n` and `bash -n` on every script
- dry runs that change nothing
- refusals of bad input
- a real install that enrols, starts and heartbeats against the fake fleet, with file modes and contents checked and the token found nowhere on disk or in any output
- running the installer again
- re-enrolment after a revocation
- upgrade, automatic rollback of a broken binary, and `--rollback`
- uninstall, and a purge that keeps units and cron files the agent did not write

It does not cover real systemd, so neither the unit's sandboxing nor the workload units are tested here. It also does not cover downloading the binary from a URL, cron, Docker or a real fleet.
