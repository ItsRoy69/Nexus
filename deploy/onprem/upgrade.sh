#!/bin/sh
# NEXUS node agent: upgrade (or roll back) the agent binary on a host set up by install.sh.
#
#   sudo sh upgrade.sh --binary PATH|URL --sha256 HEX [--dry-run]
#   sudo sh upgrade.sh --rollback [--dry-run]
#
# The enrolment, settings, allowlist and workloads are kept. The new binary is checked against its
# sha256 and must run before it replaces the old one, which is kept as nexus-agent.prev. On restart
# the agent finishes or undoes the step in flight and resumes it afterwards (README.md). If the new
# agent does not come up and stay up, the old binary is put back and started. POSIX sh.
set -eu
umask 022

BIN=/usr/local/bin/nexus-agent
PREV=$BIN.prev
ENV_FILE=/etc/nexus/agent.env
SERVICE=nexus-agent.service
START_WAIT=15 # seconds for the agent to become active
SETTLE=5      # seconds it must then stay active without being restarted

usage() {
	cat <<'EOF'
usage: sudo sh upgrade.sh --binary PATH|URL --sha256 HEX [--dry-run]
       sudo sh upgrade.sh --rollback [--dry-run]

  --binary PATH|URL   the new nexus-agent binary; a URL must be https (NEXUS_AGENT_BINARY)
  --sha256 HEX        its expected sha256 (NEXUS_AGENT_SHA256; default: SHA256SUMS beside a local binary)
  --rollback          put back the previous binary (/usr/local/bin/nexus-agent.prev)
  --dry-run           check everything and print the plan; change nothing
  -h, --help          this help
EOF
}

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
	printf 'upgrade.sh: %s\n' "$*" >&2
	exit 1
}
NL='
'
CR=$(printf '\r')
oneline() {
	case $1 in *"$NL"* | *"$CR"*) return 1 ;; esac
	return 0
}
matches() { oneline "$2" && printf '%s\n' "$2" | grep -Eqx -- "$1"; }

BINARY=${NEXUS_AGENT_BINARY:-}
BINARY_SHA256=${NEXUS_AGENT_SHA256:-}
ROLLBACK=0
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
	--binary) need "$@"; BINARY=$2; shift 2 ;;
	--sha256) need "$@"; BINARY_SHA256=$2; shift 2 ;;
	--rollback) ROLLBACK=1; shift ;;
	--dry-run) DRY_RUN=1; shift ;;
	-h | --help) usage; exit 0 ;;
	*) die "unknown option: $1 (see --help)" ;;
	esac
done

problems=0
problem() {
	printf 'FAIL  %s\n' "$*"
	problems=$((problems + 1))
}
ok() { printf 'OK    %s\n' "$*"; }

say "Checking this host"
if [ "$(id -u)" = 0 ]; then ok "running as root"; else problem "run as root (sudo)"; fi
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
	ok "systemd is the init system"
else
	problem "systemd is not running"
fi
if [ -x "$BIN" ] && [ -f "$ENV_FILE" ]; then
	old_version=$("$BIN" version 2>/dev/null || echo unknown)
	ok "installed: $BIN $old_version"
else
	old_version=none
	problem "the agent is not installed here ($BIN and $ENV_FILE); use install.sh"
fi

sums_note=
if [ "$ROLLBACK" = 1 ]; then
	[ -z "$BINARY" ] || problem "--rollback takes no --binary"
	if [ -x "$PREV" ]; then
		ok "previous binary: $PREV $("$PREV" version 2>/dev/null || echo unknown)"
	else
		problem "there is no previous binary to roll back to ($PREV)"
	fi
else
	case $BINARY in
	"") problem "pass --binary PATH|URL (see --help)" ;;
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
[ "$problems" = 0 ] || die "$problems problem(s) above; nothing was changed"

tmpd=$(mktemp -d)
trap 'rm -rf "$tmpd"' EXIT
trap 'exit 130' HUP INT TERM
new=$tmpd/nexus-agent
if [ "$ROLLBACK" = 1 ]; then
	cp -- "$PREV" "$new"
else
	case $BINARY in
	https://*)
		if [ "$DRY_RUN" = 1 ]; then
			say "(dry run: $BINARY is not downloaded)"
		elif command -v curl >/dev/null 2>&1; then
			curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 \
				--max-filesize 268435456 --output "$new" -- "$BINARY" || die "download failed: $BINARY"
		else
			wget --quiet --https-only --output-document="$new" -- "$BINARY" || die "download failed: $BINARY"
		fi
		;;
	*) cp -- "$BINARY" "$new" ;;
	esac
	if [ -f "$new" ]; then
		got=$(sha256sum "$new" | cut -d' ' -f1)
		[ "$got" = "$BINARY_SHA256" ] || die "the sha256 of $BINARY is $got, not $BINARY_SHA256; nothing was changed"
		[ -z "$sums_note" ] || warn "$sums_note"
	fi
fi
new_version=unknown
if [ -f "$new" ]; then
	chmod 0755 "$new"
	new_version=$("$new" version 2>/dev/null) || die "the new binary does not run here (built for another architecture?); nothing was changed"
	if [ "$(sha256sum "$new" | cut -d' ' -f1)" = "$(sha256sum "$BIN" | cut -d' ' -f1)" ]; then
		say "$BIN is already this binary ($new_version); nothing to do."
		exit 0
	fi
fi

if [ "$ROLLBACK" = 1 ]; then
	say "==> roll back $BIN from $old_version to $new_version (keeping $old_version as $PREV)"
else
	say "==> upgrade $BIN from $old_version to $new_version (keeping $old_version as $PREV)"
fi
if [ "$DRY_RUN" = 1 ]; then
	say "    would replace $BIN, keep the old binary as $PREV and run: systemctl restart $SERVICE"
	say "    would wait for the agent to stay active, put the old binary back if it does not, then run: nexus-agent check"
	say "Dry run: nothing was changed."
	exit 0
fi

# swap_in FILE: FILE becomes the agent binary and the current one becomes $PREV, both by rename.
swap_in() {
	install -m 0755 -o root -g root "$1" "$BIN.new"
	cp -p -- "$BIN" "$PREV.new"
	mv -f "$BIN.new" "$BIN"
	mv -f "$PREV.new" "$PREV"
}

# healthy: the unit becomes active within START_WAIT seconds and then stays active, without an
# automatic restart, for SETTLE seconds.
healthy() {
	i=0
	until systemctl is-active --quiet "$SERVICE"; do
		i=$((i + 1))
		[ "$i" -lt "$START_WAIT" ] || return 1
		sleep 1
	done
	before=$(systemctl show --property=NRestarts --value "$SERVICE" 2>/dev/null || echo 0)
	sleep "$SETTLE"
	after=$(systemctl show --property=NRestarts --value "$SERVICE" 2>/dev/null || echo 0)
	systemctl is-active --quiet "$SERVICE" && [ "$before" = "$after" ]
}

swap_in "$new"
systemctl restart "$SERVICE" || true
if ! healthy; then
	warn "the agent $new_version did not stay running; putting $old_version back"
	# The failed binary is kept aside, never as $PREV, so a later --rollback can't bring it back.
	cp -p -- "$BIN" "$BIN.failed"
	install -m 0755 -o root -g root "$PREV" "$BIN.new"
	mv -f "$BIN.new" "$BIN"
	systemctl restart "$SERVICE" || true
	if healthy; then
		die "$new_version did not stay running, so $old_version was put back and is running. The failed binary is $BIN.failed; see: journalctl -u nexus-agent -n 100"
	fi
	die "$new_version did not stay running, and neither did $old_version after it was put back. See: journalctl -u nexus-agent -n 100"
fi
say "    $new_version is running"

if (
	set -a
	. "$ENV_FILE"
	set +a
	exec "$BIN" check
); then
	say ""
	say "nexus-agent is now $new_version. To go back: sudo sh upgrade.sh --rollback"
else
	say ""
	warn "nexus-agent $new_version is running, but the check above found problems. To go back: sudo sh upgrade.sh --rollback"
	exit 1
fi
