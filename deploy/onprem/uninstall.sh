#!/bin/sh
# NEXUS node agent: remove it from a host set up by install.sh.
#
#   sudo sh uninstall.sh [--dry-run]                # the agent only; settings, identity and workloads stay
#   sudo sh uninstall.sh --purge --yes [--dry-run]  # also every workload, setting, release and the identity
#
# Only what nexus-agent wrote is removed: workload units and cron files are recognised by the
# "# Managed by nexus-agent." line the agent puts first, containers by their nexus.* labels.
# --purge deletes the node's private key, so its certificate can't be used again. POSIX sh.
set -eu

BIN=/usr/local/bin/nexus-agent
UNIT_DIR=/etc/systemd/system
UNIT=$UNIT_DIR/nexus-agent.service
CRON_DIR=/etc/cron.d
DIRS="/etc/nexus /var/lib/nexus /srv/nexus"
WORKLOAD_USER=nexus-svc
MARK='# Managed by nexus-agent.'

usage() {
	cat <<'EOF'
usage: sudo sh uninstall.sh [--purge --yes] [--dry-run]

  (no option)   stop the agent and remove its unit and binary; keep /etc/nexus, /var/lib/nexus
                (the node's identity), /srv/nexus and the workloads, so install.sh can bring it back
  --purge       also stop and remove every workload the agent started (systemd units, cron files,
                containers), /etc/nexus, /var/lib/nexus, /srv/nexus and the nexus-svc user
  --yes         confirm --purge
  --dry-run     print what would be removed; change nothing
  -h, --help    this help
EOF
}

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
	printf 'uninstall.sh: %s\n' "$*" >&2
	exit 1
}

PURGE=0
YES=0
DRY_RUN=0
while [ $# -gt 0 ]; do
	case $1 in
	--purge) PURGE=1 ;;
	--yes) YES=1 ;;
	--dry-run) DRY_RUN=1 ;;
	-h | --help)
		usage
		exit 0
		;;
	*) die "unknown option: $1 (see --help)" ;;
	esac
	shift
done

[ "$(id -u)" = 0 ] || die "run as root (sudo)"
[ "$(uname -s)" = Linux ] || die "this is for Linux hosts"
if [ "$PURGE" = 1 ] && [ "$YES" = 0 ] && [ "$DRY_RUN" = 0 ]; then
	die "--purge deletes every workload the agent started, the node's identity, its settings and its releases; add --yes to go ahead, or --dry-run to see the list first"
fi
have_systemctl=0
command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] && have_systemctl=1
[ "$have_systemctl" = 1 ] || warn "systemd is not running here, so no unit is stopped; files are still removed"

step() { say "==> $*"; }
# act CMD...: run it (or print it in a dry run); a failure is reported and the removal goes on.
act() {
	if [ "$DRY_RUN" = 1 ]; then
		say "    would run: $*"
		return 0
	fi
	"$@" || {
		warn "failed: $*"
		return 0
	}
}
ctl() { [ "$have_systemctl" = 0 ] || act systemctl "$@"; }
# marked FILE: the agent wrote FILE (its first line is the marker).
marked() { [ -f "$1" ] && head -n 1 -- "$1" | grep -qF -- "$MARK"; }

[ "$DRY_RUN" = 0 ] || say "Dry run: nothing is changed."

step "stop the agent and remove it"
ctl disable --now nexus-agent.service
for f in "$UNIT" "$BIN" "$BIN.prev" "$BIN.failed" "$BIN.new"; do
	[ ! -e "$f" ] || act rm -f -- "$f"
done
ctl daemon-reload
ctl reset-failed nexus-agent.service

if [ "$PURGE" = 0 ]; then
	say ""
	say "The agent is removed. Kept: /etc/nexus (settings, allowlist), /var/lib/nexus (the node's"
	say "identity and state), /srv/nexus (releases) and the workloads, which keep running. With the"
	say "embedded proxy their public ports are closed until the agent runs again."
	say "Run install.sh to bring the agent back, or uninstall.sh --purge --yes to remove everything."
	exit 0
fi

step "stop and remove the workloads' systemd units"
for t in "$UNIT_DIR"/nexus-*@.service; do
	[ -f "$t" ] || continue
	if ! marked "$t"; then
		say "    keeping $t: nexus-agent did not write it"
		continue
	fi
	base=$(basename -- "$t" "@.service")
	ctl stop "$base@*.service" "$base-suite-*.service"
	for d in "$UNIT_DIR/$base@"*.service.d; do
		[ -d "$d" ] || continue
		[ ! -f "$d/10-nexus.conf" ] || act rm -f -- "$d/10-nexus.conf"
		if [ "$DRY_RUN" = 1 ]; then
			say "    would remove $d if nothing else is in it"
		else
			rmdir -- "$d" 2>/dev/null || say "    keeping $d: it holds other files"
		fi
	done
	act rm -f -- "$t"
done
ctl daemon-reload

step "remove the workloads' cron files"
for c in "$CRON_DIR"/nexus-*; do
	[ -f "$c" ] || continue
	if marked "$c"; then
		act rm -f -- "$c"
	else
		say "    keeping $c: nexus-agent did not write it"
	fi
done

step "remove the workloads' containers"
if command -v docker >/dev/null 2>&1; then
	ids=$(docker ps --all --quiet --filter label=nexus.service --filter label=nexus.version 2>/dev/null || true)
	if [ -n "$ids" ]; then
		# shellcheck disable=SC2086 # one argument per container id
		act docker rm --force $ids
	else
		say "    none"
	fi
else
	say "    docker is not installed"
fi

step "remove settings, identity, state and releases"
for d in $DIRS; do
	[ ! -e "$d" ] || act rm -rf -- "$d"
done

step "remove the workload user $WORKLOAD_USER"
if id -u "$WORKLOAD_USER" >/dev/null 2>&1; then
	act userdel "$WORKLOAD_USER"
fi
if getent group "$WORKLOAD_USER" >/dev/null 2>&1; then
	if [ "$DRY_RUN" = 1 ]; then
		say "    would remove the group $WORKLOAD_USER if userdel leaves it"
	else
		groupdel "$WORKLOAD_USER" 2>/dev/null || true
	fi
fi

say ""
if [ "$DRY_RUN" = 1 ]; then
	say "Dry run finished: nothing was changed."
else
	say "NEXUS is removed from this host. The node's private key is deleted, so its certificate can't"
	say "be used again; the fleet lists the node until its site is deleted or the certificate expires."
fi
