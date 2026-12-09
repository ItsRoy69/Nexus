#!/bin/sh
# NEXUS node agent: install on a customer-managed Linux host that runs systemd.
#
#   sudo env NEXUS_FLEET_URL=https://fleet.example.com:8443 NEXUS_CA_FINGERPRINT=sha256:<hex> \
#            NEXUS_ENROL_TOKEN=<one-time token> [NEXUS_NODE_NAME=<name>] sh install.sh [options]
#
# Those are the variables in the fleet's installCommand; the options below override them. The
# script checks the host and every setting first and changes nothing if anything is wrong. Then it
# installs the binary after checking its sha256, writes the allowlist and the agent's settings,
# enrols once with the token (which is never written to disk, logged or printed), installs a
# hardened systemd unit, starts it and runs `nexus-agent check`. It is POSIX sh and safe to run
# again. --dry-run changes nothing and prints what it would do. See README.md.
set -eu
umask 022

BIN=/usr/local/bin/nexus-agent
CONF_DIR=/etc/nexus
SECRETS_DIR=$CONF_DIR/secrets
ALLOWLIST=$CONF_DIR/allow.yaml
ENV_FILE=$CONF_DIR/agent.env
CA_COPY=$CONF_DIR/fleet-ca.crt
STATE_DIR=/var/lib/nexus
SRV_DIR=/srv/nexus
RELEASES_DIR=$SRV_DIR/releases
UNIT=/etc/systemd/system/nexus-agent.service
WORKLOAD_USER=nexus-svc

usage() {
	cat <<'EOF'
usage: sudo env NEXUS_FLEET_URL=… NEXUS_CA_FINGERPRINT=… NEXUS_ENROL_TOKEN=… [NEXUS_NODE_NAME=…] \
         sh install.sh [options]

Fleet and identity (each option overrides the variable named):
  --fleet-url URL          fleet node API, https only                (NEXUS_FLEET_URL)
  --ca-fingerprint FP      sha256:<64 hex> of the fleet CA            (NEXUS_CA_FINGERPRINT)
  --token-file FILE        read the one-time enrolment token from FILE (NEXUS_ENROL_TOKEN_FILE;
                           otherwise NEXUS_ENROL_TOKEN)
  --node-name NAME         node name (default: the host name)        (NEXUS_NODE_NAME)
  --ca-cert FILE           optional trusted copy of the fleet CA certificate; must match the fingerprint
  --force-enrol            enrol again with a new key even if this host is enrolled (needs a new token)

Agent binary:
  --binary PATH|URL        the nexus-agent binary; a URL must be https (NEXUS_AGENT_BINARY; default:
                           nexus-agent or nexus-agent-linux-<arch> beside this script, else the installed one)
  --sha256 HEX             its expected sha256 (NEXUS_AGENT_SHA256; default: SHA256SUMS beside it)

Allowlist, written to /etc/nexus/allow.yaml unless that file exists (then it is kept):
  --allowlist FILE         install this allowlist instead of writing one
  --services LIST          services this node may run, comma-separated (default: none)
  --sources LIST           artifact source prefixes, comma-separated (default: none)
  --managers LIST          process managers: systemd, cron, container (default: systemd)
  --runtimes LIST          runtimes (default: node,python,java,go,binary)
  --kinds LIST             step kinds (default: all seven)
  --max-timeout SEC        longest step timeout in seconds (default: 1800)
  --replace-allowlist      write the allowlist even if one exists

Traffic:
  --traffic embedded|caddy (default: embedded)
  --proxy-bind ADDR        address the embedded proxy listens on (default: 127.0.0.1)
  --caddy-admin URL        Caddy admin API on this host (default: http://127.0.0.1:2019)

  --dry-run                check everything and print the plan; change nothing
  -h, --help               this help

Running install.sh again keeps what it is not given: the settings in /etc/nexus/agent.env, the
allowlist, the enrolment and the binary, so `sudo sh install.sh` alone repairs an installed host.
EOF
}

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
	printf 'install.sh: %s\n' "$*" >&2
	exit 1
}

NL='
'
CR=$(printf '\r')
oneline() {
	case $1 in *"$NL"* | *"$CR"*) return 1 ;; esac
	return 0
}
# matches ERE VALUE: the whole value is one line and matches the extended regular expression.
matches() { oneline "$2" && printf '%s\n' "$2" | grep -Eqx -- "$1"; }

# saved KEY: the value an earlier run wrote to agent.env, so running the installer again keeps
# the settings it is not given (read with sed, never sourced; validated like any other input).
saved() {
	if [ -r "$ENV_FILE" ]; then
		sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1
	fi
}

# Inputs, lowest precedence last: options, then the fleet's installCommand variables, then
# agent.env from an earlier run, then defaults. The token lives only in an unexported shell
# variable (unset first in case the environment exported one of that name).
unset enrol_token
FLEET_URL=${NEXUS_FLEET_URL:-$(saved NEXUS_FLEET_URL)}
FINGERPRINT=${NEXUS_CA_FINGERPRINT:-$(saved NEXUS_CA_FINGERPRINT)}
NODE_NAME=${NEXUS_NODE_NAME:-$(saved NEXUS_NODE_NAME)}
enrol_token=${NEXUS_ENROL_TOKEN:-}
TOKEN_FILE=${NEXUS_ENROL_TOKEN_FILE:-}
both_tokens=0
[ -z "$enrol_token" ] || [ -z "$TOKEN_FILE" ] || both_tokens=1
unset NEXUS_ENROL_TOKEN NEXUS_ENROL_TOKEN_FILE
CA_CERT=
FORCE_ENROL=0
BINARY=${NEXUS_AGENT_BINARY:-}
BINARY_SHA256=${NEXUS_AGENT_SHA256:-}
ALLOW_FILE=
ALLOW_SERVICES=
ALLOW_SOURCES=
ALLOW_MANAGERS=systemd
ALLOW_RUNTIMES=node,python,java,go,binary
ALLOW_KINDS=pull,start,health_check,switch_traffic,stop,run_suite,bake
MAX_TIMEOUT=1800
REPLACE_ALLOWLIST=0
TRAFFIC=$(saved NEXUS_TRAFFIC)
TRAFFIC=${TRAFFIC:-embedded}
PROXY_BIND=$(saved NEXUS_PROXY_BIND)
PROXY_BIND=${PROXY_BIND:-127.0.0.1}
CADDY_ADMIN=$(saved NEXUS_CADDY_ADMIN)
CADDY_ADMIN=${CADDY_ADMIN:-http://127.0.0.1:2019}
SAVED_CA=$(saved NEXUS_CA_CERT_FILE)
DRY_RUN=0

need() { [ $# -ge 2 ] || die "$1 needs a value"; }
while [ $# -gt 0 ]; do
	case $1 in
	--*=*)
		opt=${1%%=*}
		val=${1#*=}
		shift
		set -- "$opt" "$val" "$@"
		continue
		;;
	--fleet-url) need "$@"; FLEET_URL=$2; shift 2 ;;
	--ca-fingerprint) need "$@"; FINGERPRINT=$2; shift 2 ;;
	--token-file) need "$@"; TOKEN_FILE=$2; enrol_token=; both_tokens=0; shift 2 ;;
	--node-name) need "$@"; NODE_NAME=$2; shift 2 ;;
	--ca-cert) need "$@"; CA_CERT=$2; shift 2 ;;
	--force-enrol) FORCE_ENROL=1; shift ;;
	--binary) need "$@"; BINARY=$2; shift 2 ;;
	--sha256) need "$@"; BINARY_SHA256=$2; shift 2 ;;
	--allowlist) need "$@"; ALLOW_FILE=$2; shift 2 ;;
	--services) need "$@"; ALLOW_SERVICES=$2; shift 2 ;;
	--sources) need "$@"; ALLOW_SOURCES=$2; shift 2 ;;
	--managers) need "$@"; ALLOW_MANAGERS=$2; shift 2 ;;
	--runtimes) need "$@"; ALLOW_RUNTIMES=$2; shift 2 ;;
	--kinds) need "$@"; ALLOW_KINDS=$2; shift 2 ;;
	--max-timeout) need "$@"; MAX_TIMEOUT=$2; shift 2 ;;
	--replace-allowlist) REPLACE_ALLOWLIST=1; shift ;;
	--traffic) need "$@"; TRAFFIC=$2; shift 2 ;;
	--proxy-bind) need "$@"; PROXY_BIND=$2; shift 2 ;;
	--caddy-admin) need "$@"; CADDY_ADMIN=$2; shift 2 ;;
	--dry-run) DRY_RUN=1; shift ;;
	-h | --help) usage; exit 0 ;;
	*) die "unknown option: $1 (see --help)" ;;
	esac
done

# ---------------------------------------------------------------------------------------------
# Checks. Every problem is listed before anything changes.
problems=0
problem() {
	printf 'FAIL  %s\n' "$*"
	problems=$((problems + 1))
}
ok() { printf 'OK    %s\n' "$*"; }

say "Checking this host and the settings"
if [ "$(id -u)" = 0 ]; then ok "running as root"; else problem "run as root (sudo)"; fi
if [ "$(uname -s)" = Linux ]; then ok "Linux"; else problem "customer-managed nodes run Linux; this is $(uname -s)"; fi
case $(uname -m) in
x86_64 | amd64) ARCH=amd64 ;;
aarch64 | arm64) ARCH=arm64 ;;
*) ARCH=$(uname -m); problem "architecture $ARCH is not supported (amd64 or arm64)" ;;
esac
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
	ok "systemd is the init system"
else
	problem "systemd is not running; the agent and its workloads run as systemd units"
fi
for tool in sha256sum install mktemp useradd groupadd getent grep sed awk tr cut; do
	command -v "$tool" >/dev/null 2>&1 || problem "$tool is missing"
done

if matches 'https://(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?' "$FLEET_URL"; then
	ok "fleet $FLEET_URL"
else
	problem "set NEXUS_FLEET_URL (or --fleet-url) to the fleet's https URL"
fi
if matches 'sha256:[0-9A-Fa-f]{64}' "$FINGERPRINT"; then
	FINGERPRINT=$(printf '%s' "$FINGERPRINT" | tr 'A-F' 'a-f')
	ok "CA fingerprint $FINGERPRINT"
else
	problem "set NEXUS_CA_FINGERPRINT (or --ca-fingerprint) to sha256:<64 hex digits> from the fleet"
fi
[ -n "$NODE_NAME" ] || NODE_NAME=$(hostname 2>/dev/null || uname -n)
if matches '[A-Za-z0-9][A-Za-z0-9._-]{0,63}' "$NODE_NAME"; then
	ok "node name $NODE_NAME"
else
	problem "the node name must be 1-64 letters, digits, dots, dashes or underscores"
fi
if [ -n "$CA_CERT" ]; then
	if [ -r "$CA_CERT" ]; then
		ok "CA certificate $CA_CERT (the agent refuses it unless it matches the fingerprint)"
	else
		problem "can't read --ca-cert $CA_CERT"
	fi
fi

# Enrolment: a token is needed unless this host is enrolled already.
enrolled=0
[ ! -f "$STATE_DIR/enrolment.json" ] || enrolled=1
revoked=0
[ ! -f "$STATE_DIR/revoked" ] || revoked=1
[ "$both_tokens" = 0 ] || problem "set NEXUS_ENROL_TOKEN or NEXUS_ENROL_TOKEN_FILE, not both"
if [ -n "$TOKEN_FILE" ]; then
	if [ -r "$TOKEN_FILE" ]; then
		enrol_token=$(tr -d ' \t\r\n' <"$TOKEN_FILE")
	else
		problem "can't read the token file $TOKEN_FILE"
	fi
fi
if [ -n "$enrol_token" ]; then
	if ! oneline "$enrol_token" || [ "${#enrol_token}" -lt 16 ] || [ "${#enrol_token}" -gt 4096 ]; then
		problem "the enrolment token is not valid (16 to 4096 characters on one line)"
	else
		ok "enrolment token given (not shown)"
	fi
	if [ "$enrolled" = 1 ] && [ "$revoked" = 1 ]; then
		FORCE_ENROL=1
		ok "the fleet refused this node's certificate earlier, so it enrols again with a new key"
	elif [ "$enrolled" = 1 ] && [ "$FORCE_ENROL" = 0 ]; then
		warn "this host is enrolled already, so the token is not used; --force-enrol enrols again with a new key"
	fi
elif [ "$enrolled" = 1 ] && [ "$revoked" = 1 ]; then
	problem "the fleet refused this node's certificate (the node was revoked or deleted): get a new enrolment token"
elif [ "$enrolled" = 1 ] && [ "$FORCE_ENROL" = 0 ]; then
	ok "enrolled already; no token needed"
else
	problem "set NEXUS_ENROL_TOKEN (or --token-file) to the one-time token from the fleet"
fi

case $TRAFFIC in
embedded | caddy) ok "traffic: $TRAFFIC" ;;
*) problem "--traffic must be embedded or caddy" ;;
esac
matches '[0-9.]+|[0-9A-Fa-f:]+' "$PROXY_BIND" || problem "--proxy-bind must be an IP address"
matches 'http://(127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}' "$CADDY_ADMIN" || problem "--caddy-admin must be on this host"

# The allowlist: an existing file is kept, so running the installer again never widens it.
allow_mode=keep
if [ -n "$ALLOW_FILE" ]; then
	allow_mode=copy
	[ -r "$ALLOW_FILE" ] || problem "can't read --allowlist $ALLOW_FILE"
elif [ ! -f "$ALLOWLIST" ] || [ "$REPLACE_ALLOWLIST" = 1 ]; then
	allow_mode=write
fi
# check_list NAME ERE VALUES: each comma-separated value must match.
check_list() {
	if ! oneline "$3"; then
		problem "--$1 has a line break"
		return 0
	fi
	old_ifs=$IFS
	IFS=,
	set -f
	for item in $3; do
		[ -n "$item" ] || continue
		matches "$2" "$item" || problem "--$1: \"$item\" is not allowed here"
	done
	set +f
	IFS=$old_ifs
}
if [ "$allow_mode" = write ]; then
	check_list services '[a-z][a-z0-9-]{1,39}' "$ALLOW_SERVICES"
	check_list sources '(https?://)?[A-Za-z0-9][A-Za-z0-9._~:/%+@-]*' "$ALLOW_SOURCES"
	check_list managers 'systemd|cron|container' "$ALLOW_MANAGERS"
	check_list runtimes 'node|python|java|go|binary|container|auto' "$ALLOW_RUNTIMES"
	check_list kinds 'pull|start|health_check|switch_traffic|stop|run_suite|bake' "$ALLOW_KINDS"
	matches '[1-9][0-9]{0,4}' "$MAX_TIMEOUT" || problem "--max-timeout must be 1-99999 seconds"
	[ -n "$ALLOW_SERVICES" ] || warn "no --services: the node refuses every job (NOT_ALLOWED) until services are listed in $ALLOWLIST"
	[ -n "$ALLOW_SOURCES" ] || warn "no --sources: the node refuses every artifact until sources are listed in $ALLOWLIST"
fi

# The binary: a path or an https URL, always checked against a sha256 before it is installed.
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
binary_mode=install
if [ -z "$BINARY" ]; then
	for c in "$script_dir/nexus-agent" "$script_dir/nexus-agent-linux-$ARCH"; do
		if [ -f "$c" ]; then
			BINARY=$c
			break
		fi
	done
fi
if [ -z "$BINARY" ]; then
	if [ -x "$BIN" ]; then
		binary_mode=keep
		ok "keeping the installed $BIN ($("$BIN" version 2>/dev/null || echo unknown version))"
	else
		problem "no nexus-agent binary: pass --binary PATH|URL"
	fi
fi
sums_note=
if [ "$binary_mode" = install ]; then
	case $BINARY in
	https://*)
		command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 || problem "curl or wget is needed to download $BINARY"
		[ -n "$BINARY_SHA256" ] || problem "a downloaded binary needs --sha256 from a source you trust"
		;;
	*://*) problem "--binary URL must be https" ;;
	*)
		if [ ! -r "$BINARY" ]; then
			problem "can't read $BINARY"
		elif [ -z "$BINARY_SHA256" ] && [ -r "$(dirname -- "$BINARY")/SHA256SUMS" ]; then
			name=$(basename -- "$BINARY")
			BINARY_SHA256=$(awk -v f="$name" '$2 == f || $2 == "*" f { print $1; exit }' "$(dirname -- "$BINARY")/SHA256SUMS")
			sums_note="the binary was checked against the SHA256SUMS beside it, which catches corruption but not tampering; pass --sha256 from a source you trust"
		fi
		[ -n "$BINARY_SHA256" ] || problem "no sha256 for $BINARY: pass --sha256 HEX or put SHA256SUMS beside it"
		;;
	esac
	if [ -n "$BINARY_SHA256" ]; then
		if matches '[0-9A-Fa-f]{64}' "$BINARY_SHA256"; then
			BINARY_SHA256=$(printf '%s' "$BINARY_SHA256" | tr 'A-F' 'a-f')
		else
			problem "--sha256 must be 64 hex digits"
		fi
	fi
fi

tmpd=$(mktemp -d)
trap 'rm -rf "$tmpd"' EXIT
trap 'exit 130' HUP INT TERM
# Fetch and verify the binary in a private temporary folder; only the verified copy is installed.
if [ "$binary_mode" = install ] && [ "$problems" = 0 ]; then
	case $BINARY in
	https://*)
		if [ "$DRY_RUN" = 1 ]; then
			say "(dry run: $BINARY is not downloaded; it would be checked against sha256 $BINARY_SHA256)"
		elif command -v curl >/dev/null 2>&1; then
			curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 \
				--max-filesize 268435456 --output "$tmpd/nexus-agent" -- "$BINARY" || die "download failed: $BINARY"
		else
			wget --quiet --https-only --output-document="$tmpd/nexus-agent" -- "$BINARY" || die "download failed: $BINARY"
		fi
		;;
	*) cp -- "$BINARY" "$tmpd/nexus-agent" ;;
	esac
	if [ -f "$tmpd/nexus-agent" ]; then
		got=$(sha256sum "$tmpd/nexus-agent" | cut -d' ' -f1)
		[ "$got" = "$BINARY_SHA256" ] || die "the sha256 of $BINARY is $got, not $BINARY_SHA256; nothing was changed"
		chmod 0755 "$tmpd/nexus-agent"
		new_version=$("$tmpd/nexus-agent" version 2>/dev/null) || die "$BINARY does not run here (built for another architecture?); nothing was changed"
		ok "binary $BINARY: sha256 matches, version $new_version"
		[ -z "$sums_note" ] || warn "$sums_note"
	fi
fi

if [ "$problems" -gt 0 ]; then
	[ "$DRY_RUN" = 1 ] || die "$problems problem(s) above; nothing was changed"
	say ""
	say "Dry run: fix the $problems problem(s) above first. This is what would happen then:"
elif [ "$DRY_RUN" = 1 ]; then
	say ""
	say "Dry run: nothing below is changed."
fi

# ---------------------------------------------------------------------------------------------
# Changes. In a dry run each one is printed instead.
step() { say "==> $*"; }
act() {
	if [ "$DRY_RUN" = 1 ]; then
		say "    would run: $*"
	else
		"$@"
	fi
}
# put MODE PATH: install stdin as PATH atomically, owned by root, with MODE.
put() {
	if [ "$DRY_RUN" = 1 ]; then
		say "    would write $2 (mode $1):"
		sed 's/^/      | /'
		return 0
	fi
	t=$(mktemp "$(dirname -- "$2")/.nexus-install.XXXXXX")
	cat >"$t"
	chmod "$1" "$t"
	chown root:root "$t"
	mv -f "$t" "$2"
}
yaml_list() {
	out=
	old_ifs=$IFS
	IFS=,
	set -f
	for item in $1; do
		[ -z "$item" ] || out="${out:+$out, }\"$item\""
	done
	set +f
	IFS=$old_ifs
	printf '[%s]' "$out"
}

step "workload user $WORKLOAD_USER (services run as this user, never as root)"
if id -u "$WORKLOAD_USER" >/dev/null 2>&1; then
	say "    $WORKLOAD_USER exists"
else
	nologin=$(command -v nologin 2>/dev/null || echo /usr/sbin/nologin)
	[ -x "$nologin" ] || nologin=/bin/false
	getent group "$WORKLOAD_USER" >/dev/null 2>&1 || act groupadd --system "$WORKLOAD_USER"
	act useradd --system --gid "$WORKLOAD_USER" --no-create-home --home-dir /nonexistent --shell "$nologin" "$WORKLOAD_USER"
fi

step "folders"
act install -d -m 0755 -o root -g root "$CONF_DIR" "$SRV_DIR" "$RELEASES_DIR"
act install -d -m 0700 -o root -g root "$SECRETS_DIR" "$STATE_DIR"
act chown root:root "$CONF_DIR" "$SECRETS_DIR" "$STATE_DIR" "$SRV_DIR" "$RELEASES_DIR"
act chmod 0700 "$SECRETS_DIR" "$STATE_DIR"

if [ "$binary_mode" = install ]; then
	step "binary $BIN"
	if [ "$DRY_RUN" = 1 ]; then
		say "    would install the verified binary as $BIN (mode 0755)"
	else
		install -m 0755 -o root -g root "$tmpd/nexus-agent" "$BIN.new"
		mv -f "$BIN.new" "$BIN"
	fi
fi

step "allowlist $ALLOWLIST"
case $allow_mode in
keep) say "    keeping the existing allowlist (--replace-allowlist or --allowlist change it)" ;;
copy)
	if [ -r "$ALLOW_FILE" ]; then
		put 0644 "$ALLOWLIST" <"$ALLOW_FILE"
	else
		say "    would copy $ALLOW_FILE"
	fi
	;;
write)
	put 0644 "$ALLOWLIST" <<EOF
# NEXUS node allowlist, written by install.sh. The agent refuses (NOT_ALLOWED) any job outside it
# before anything runs. Restart the agent after editing: systemctl restart nexus-agent
kinds: $(yaml_list "$ALLOW_KINDS")
services: $(yaml_list "$ALLOW_SERVICES")
artifactSources: $(yaml_list "$ALLOW_SOURCES")
managers: $(yaml_list "$ALLOW_MANAGERS")
runtimes: $(yaml_list "$ALLOW_RUNTIMES")
maxTimeoutSec: $MAX_TIMEOUT
EOF
	;;
esac

ca_line=
if [ -n "$CA_CERT" ]; then
	step "fleet CA certificate $CA_COPY"
	if [ -r "$CA_CERT" ]; then
		put 0644 "$CA_COPY" <"$CA_CERT"
	else
		say "    would copy $CA_CERT"
	fi
	ca_line="NEXUS_CA_CERT_FILE=$CA_COPY"
elif [ "$SAVED_CA" = "$CA_COPY" ] && [ -f "$CA_COPY" ]; then
	ca_line="NEXUS_CA_CERT_FILE=$CA_COPY"
fi

step "agent settings $ENV_FILE (no secrets: the enrolment token is never stored)"
put 0600 "$ENV_FILE" <<EOF
# Written by install.sh; read by the nexus-agent unit. Restart the agent after editing.
NEXUS_FLEET_URL=$FLEET_URL
NEXUS_CA_FINGERPRINT=$FINGERPRINT
${ca_line}
NEXUS_NODE_NAME=$NODE_NAME
NEXUS_STATE_DIR=$STATE_DIR
NEXUS_ALLOWLIST=$ALLOWLIST
NEXUS_RELEASES_DIR=$RELEASES_DIR
NEXUS_SECRETS_DIR=$SECRETS_DIR
NEXUS_WORKLOAD_USER=$WORKLOAD_USER
NEXUS_TRAFFIC=$TRAFFIC
NEXUS_PROXY_BIND=$PROXY_BIND
NEXUS_CADDY_ADMIN=$CADDY_ADMIN
EOF

step "enrol with the fleet (TLS 1.3, CA pinned by its fingerprint; the node's private key never leaves this host)"
force_flag=
[ "$FORCE_ENROL" = 0 ] || force_flag=--force
if [ "$DRY_RUN" = 1 ]; then
	say "    would run: nexus-agent enrol $force_flag (the token only in its environment, never shown)"
else
	# The agent gets exactly the settings in the env file, and only this process sees the token.
	(
		set -a
		. "$ENV_FILE"
		set +a
		if [ -n "$enrol_token" ]; then
			NEXUS_ENROL_TOKEN=$enrol_token
			export NEXUS_ENROL_TOKEN
		fi
		exec "$BIN" enrol $force_flag
	) || die "enrolment failed (see above). Fix it and run install.sh again; it is safe to repeat. A token the fleet refused needs a new one."
fi
enrol_token=

step "systemd unit $UNIT"
put 0644 "$UNIT" <<'EOF'
# Installed by install.sh: the NEXUS node agent. It dials out to the fleet only; what it listens
# on is each service's public port, through the embedded proxy (NEXUS_PROXY_BIND).
[Unit]
Description=NEXUS node agent
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/nexus/agent.env
ExecStart=/usr/local/bin/nexus-agent run
Restart=on-failure
RestartSec=5
TimeoutStopSec=40
# The agent runs as root because it writes the workloads' systemd units and cron files; the
# workloads themselves run as nexus-svc in their own hardened units. Everything else is locked
# down; read README.md before relaxing any of it.
UMask=0022
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/nexus /srv/nexus /etc/systemd/system -/etc/cron.d
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
RestrictNamespaces=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
SystemCallArchitectures=native
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
AmbientCapabilities=

[Install]
WantedBy=multi-user.target
EOF

step "start the agent"
act systemctl daemon-reload
act systemctl enable nexus-agent.service
act systemctl restart nexus-agent.service

step "check"
if [ "$DRY_RUN" = 1 ]; then
	say "    would run: nexus-agent check"
	say ""
	if [ "$problems" -gt 0 ]; then
		say "Dry run finished with $problems problem(s)."
		exit 1
	fi
	say "Dry run finished: no problems found."
	exit 0
fi
i=0
until systemctl is-active --quiet nexus-agent.service; do
	i=$((i + 1))
	[ "$i" -lt 15 ] || die "nexus-agent did not start; see: journalctl -u nexus-agent -n 50"
	sleep 1
done
if (
	set -a
	. "$ENV_FILE"
	set +a
	exec "$BIN" check
); then
	say ""
	say "nexus-agent is installed, enrolled and running as node $NODE_NAME."
else
	say ""
	warn "nexus-agent is running, but the check above found problems."
	exit 1
fi
say "Logs:  journalctl -u nexus-agent -f"
say "Check: sudo sh -c 'set -a; . $ENV_FILE; exec $BIN check'"
