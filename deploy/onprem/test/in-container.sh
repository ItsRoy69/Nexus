#!/bin/sh
# Runs as root inside a throwaway Debian container started by run.sh; never run it on a real host.
# It tests install.sh, upgrade.sh and uninstall.sh against the fake fleet
# (node-agent/internal/testkit/fakefleet) with systemctl-stub standing in for systemd. Each check
# prints PASS or FAIL; the exit status is 1 if any check failed.
set -u
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
cd / || exit 1
onprem=$(dirname -- "$here")
bin=${NEXUS_TEST_BIN:-/opt/bin}
out=/tmp/out
WUSER=nexus-svc
UNIT=/etc/systemd/system/nexus-agent.service
AGENT=/usr/local/bin/nexus-agent
CTL_LOG=/var/log/systemctl-stub.log
E="env -i PATH=$PATH HOME=/root"
mkdir -p "$out"

pass=0
fail=0
PASS() {
	pass=$((pass + 1))
	printf 'PASS  %s\n' "$*"
}
FAIL() {
	fail=$((fail + 1))
	printf 'FAIL  %s\n' "$*"
}
section() { printf '\n== %s\n' "$*"; }
show() { sed 's/^/      | /' "$out/$1"; }
# POSIX sh has no local variables, so the helpers' own variables start with an underscore.
# check DESC CMD...: CMD must succeed.
check() {
	_d=$1
	shift
	if "$@"; then PASS "$_d"; else FAIL "$_d"; fi
}
# run NAME CMD...: CMD's output goes to $out/NAME and its status to $rc.
run() {
	_n=$1
	shift
	"$@" >"$out/$_n" 2>&1
	rc=$?
}
has() { grep -qF -- "$2" "$out/$1"; }
lacks() { ! grep -qF -- "$2" "$out/$1"; }
# expect_rc NAME WANT: the last run exited WANT; otherwise its output is shown.
expect_rc() {
	if [ "$rc" = "$2" ]; then
		PASS "$1: exits $2"
	else
		FAIL "$1: exits $rc, not $2"
		show "$1"
	fi
}
# refuses NAME TEXT CMD...: CMD fails and says TEXT.
refuses() {
	_rn=$1
	_rt=$2
	shift 2
	run "$_rn" "$@"
	if [ "$rc" != 0 ] && has "$_rn" "$_rt"; then
		PASS "refuses $_rn"
	else
		FAIL "refuses $_rn (exit $rc; wanted \"$_rt\")"
		show "$_rn"
	fi
}
# wait_for SECONDS CMD...: CMD succeeds within SECONDS.
wait_for() {
	_limit=$(($1 * 10))
	shift
	_i=0
	until "$@"; do
		_i=$((_i + 1))
		[ "$_i" -lt "$_limit" ] || return 1
		sleep 0.1
	done
}
mode() { stat -c '%a %U:%G' "$1"; }
version_of() { "$1" version 2>/dev/null; }
beats() { grep -c '^POST /node/v1/heartbeat 200' /tmp/fleet/log; }
more_beats() { [ "$(beats)" -gt "$1" ]; }
agent_active() { systemctl is-active --quiet nexus-agent.service; }
no_user() { ! id -u "$WUSER" >/dev/null 2>&1; }
no_group() { ! getent group "$WUSER" >/dev/null 2>&1; }
token_nowhere() { ! grep -rlF -- "$token" /etc /var/lib/nexus /srv /usr/local /var/log /root /run "$out" 2>/dev/null | grep -q .; }
# snapshot: names, modes, owners, sizes and times of everything the scripts may touch.
snapshot() {
	{
		for p in /etc/nexus /var/lib/nexus /srv/nexus /usr/local/bin /etc/systemd/system /etc/cron.d; do
			[ ! -e "$p" ] || find "$p" -exec stat -c '%n %a %U:%G %s %Y' {} +
		done
		getent passwd "$WUSER"
		getent group "$WUSER"
		cat "$CTL_LOG" 2>/dev/null
	} | sort | md5sum
}

section "syntax"
for f in install.sh upgrade.sh uninstall.sh test/in-container.sh test/systemctl-stub; do
	check "dash -n $f" sh -n "$onprem/$f"
	check "bash -n $f" bash -n "$onprem/$f"
done
check "bash -n test/run.sh" bash -n "$onprem/test/run.sh"

section "setup: a clean Debian host, a fake fleet and a systemctl stand-in"
unset NEXUS_STATE_DIR NEXUS_ALLOWLIST
rm -f "$AGENT"
rm -rf /etc/nexus /var/lib/nexus /srv/nexus /run/systemd/system
userdel nexus 2>/dev/null || true
install -m 0755 "$here/systemctl-stub" /usr/local/sbin/systemctl
mkdir -p /etc/systemd/system /tmp/fleet /tmp/broken /tmp/bundle
case $(uname -m) in aarch64 | arm64) arch=arm64 ;; *) arch=amd64 ;; esac
token=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
printf '%s\n' "$token" >/tmp/fleet/token
"$bin/fakefleet" --addr 127.0.0.1:8443 --token-file /tmp/fleet/token --fingerprint-file /tmp/fleet/fp >/tmp/fleet/log 2>&1 &
check "the fake fleet wrote its CA fingerprint" wait_for 10 test -s /tmp/fleet/fp
fp=$(cat /tmp/fleet/fp)
fleet=https://127.0.0.1:8443
sha=$(sha256sum "$bin/nexus-agent" | cut -d' ' -f1)
sha2=$(sha256sum "$bin/nexus-agent-v2" | cut -d' ' -f1)
zeros=$(printf '%064d' 0)
fleet_env="NEXUS_FLEET_URL=$fleet NEXUS_CA_FINGERPRINT=$fp NEXUS_ENROL_TOKEN=$token"
I=$onprem/install.sh
B="--binary $bin/nexus-agent --sha256 $sha"

section "install.sh --dry-run"
# shellcheck disable=SC2086 # $E, $fleet_env and $B are word lists
{
	run no-systemd $E $fleet_env sh "$I" --dry-run $B
	expect_rc no-systemd 1
	check "without systemd: says so" has no-systemd "FAIL  systemd is not running"
	mkdir -p /run/systemd/system

	run no-variables $E sh "$I" --dry-run $B
	expect_rc no-variables 1
	check "no variables: asks for NEXUS_FLEET_URL" has no-variables "set NEXUS_FLEET_URL"
	check "no variables: asks for NEXUS_CA_FINGERPRINT" has no-variables "set NEXUS_CA_FINGERPRINT"
	check "no variables: asks for NEXUS_ENROL_TOKEN" has no-variables "set NEXUS_ENROL_TOKEN"

	before=$(snapshot)
	run dry $E $fleet_env NEXUS_NODE_NAME=onprem-1 sh "$I" --dry-run $B \
		--services checkout,payments --sources https://artifacts.example.com/releases/
	expect_rc dry 0
	check "dry run: no problems" has dry "Dry run finished: no problems found."
	check "dry run: binary checked" has dry "sha256 matches, version 1.0.0-test"
	check "dry run: shows the allowlist" has dry 'services: ["checkout", "payments"]'
	check "dry run: shows the unit" has dry "ExecStart=/usr/local/bin/nexus-agent run"
	check "dry run: never shows the token" lacks dry "$token"
	check "dry run: changed nothing" test "$(snapshot)" = "$before"
	check "dry run: created no user" no_user

	run flags $E NEXUS_FLEET_URL=https://env.invalid:8443 NEXUS_CA_FINGERPRINT="sha256:$zeros" \
		NEXUS_ENROL_TOKEN="$token" NEXUS_NODE_NAME=from-env sh "$I" --dry-run $B \
		--fleet-url "$fleet" --ca-fingerprint="$fp" --node-name=from-flag
	expect_rc flags 0
	check "--fleet-url overrides NEXUS_FLEET_URL" has flags "OK    fleet $fleet"
	check "--ca-fingerprint overrides NEXUS_CA_FINGERPRINT" has flags "OK    CA fingerprint $fp"
	check "--node-name overrides NEXUS_NODE_NAME" has flags "OK    node name from-flag"
	check "the overridden values are not used" lacks flags "env.invalid"
	check "the overridden name is not used" lacks flags "from-env"

	run token-file $E NEXUS_FLEET_URL="$fleet" NEXUS_CA_FINGERPRINT="$fp" sh "$I" --dry-run $B --token-file /tmp/fleet/token
	expect_rc token-file 0
	check "--token-file: token read, not shown" has token-file "enrolment token given (not shown)"
	check "--token-file: never shows the token" lacks token-file "$token"

	refuses http-fleet "to the fleet's https URL" $E NEXUS_FLEET_URL=http://127.0.0.1:8443 \
		NEXUS_CA_FINGERPRINT="$fp" NEXUS_ENROL_TOKEN="$token" sh "$I" --dry-run $B
	refuses short-fingerprint "sha256:<64 hex digits>" $E NEXUS_FLEET_URL="$fleet" \
		NEXUS_CA_FINGERPRINT=sha256:abcd NEXUS_ENROL_TOKEN="$token" sh "$I" --dry-run $B
	refuses short-token "the enrolment token is not valid" $E NEXUS_FLEET_URL="$fleet" \
		NEXUS_CA_FINGERPRINT="$fp" NEXUS_ENROL_TOKEN=short sh "$I" --dry-run $B
	refuses both-tokens "not both" $E $fleet_env NEXUS_ENROL_TOKEN_FILE=/tmp/fleet/token sh "$I" --dry-run $B
	refuses newline-name "the node name must be" $E $fleet_env "NEXUS_NODE_NAME=a
b" sh "$I" --dry-run $B
	refuses wrong-sha256 "nothing was changed" $E $fleet_env sh "$I" --dry-run --binary "$bin/nexus-agent" --sha256 "$zeros"
	refuses http-binary "--binary URL must be https" $E $fleet_env sh "$I" --dry-run --binary http://example.com/nexus-agent
	refuses https-binary-without-sha256 "needs --sha256" $E $fleet_env sh "$I" --dry-run --binary https://example.com/nexus-agent
	refuses bad-service 'is not allowed here' $E $fleet_env sh "$I" --dry-run $B --services Checkout
	refuses supervised-manager 'is not allowed here' $E $fleet_env sh "$I" --dry-run $B --managers supervised
	refuses remote-caddy "--caddy-admin must be on this host" $E $fleet_env sh "$I" --dry-run $B --caddy-admin http://10.0.0.1:2019
	refuses unknown-option "unknown option" $E $fleet_env sh "$I" --dry-run $B --bogus
	refuses not-root "run as root" setpriv --reuid=65534 --regid=65534 --clear-groups $E $fleet_env sh "$I" --dry-run $B
	check "refusals changed nothing" test "$(snapshot)" = "$before"

	cp "$I" /tmp/bundle/install.sh
	cp "$bin/nexus-agent" "/tmp/bundle/nexus-agent-linux-$arch"
	(cd /tmp/bundle && sha256sum "nexus-agent-linux-$arch" >SHA256SUMS)
	run bundle $E $fleet_env sh /tmp/bundle/install.sh --dry-run
	expect_rc bundle 0
	check "bundle: finds nexus-agent-linux-$arch beside the script" has bundle "binary /tmp/bundle/nexus-agent-linux-$arch: sha256 matches"
	check "bundle: warns that SHA256SUMS only catches corruption" has bundle "SHA256SUMS beside it"
	printf '%s  nexus-agent-linux-%s\n' "$zeros" "$arch" >/tmp/bundle/SHA256SUMS
	refuses tampered-bundle "nothing was changed" $E $fleet_env sh /tmp/bundle/install.sh --dry-run
}

section "install.sh"
# shellcheck disable=SC2086
{
	run install $E $fleet_env NEXUS_NODE_NAME=onprem-1 sh "$I" $B \
		--services checkout,payments --sources https://artifacts.example.com/releases/ --proxy-bind 0.0.0.0
	expect_rc install 0
	check "install: reports success" has install "nexus-agent is installed, enrolled and running as node onprem-1."
	check "install: enrolled" has install "enrolled as nod_"
	check "install: the check passed with the fleet reachable" has install "answers /node/v1/healthz over TLS 1.3 with the pinned CA"
	check "install: the agent loaded the allowlist" has install "7 kinds, 2 services, 1 sources, managers systemd"
	check "install: never shows the token" lacks install "$token"
	check "binary is 1.0.0-test" test "$(version_of "$AGENT")" = 1.0.0-test
	check "binary 0755 root" test "$(mode "$AGENT")" = "755 root:root"
	check "/etc/nexus 0755" test "$(mode /etc/nexus)" = "755 root:root"
	check "/etc/nexus/secrets 0700" test "$(mode /etc/nexus/secrets)" = "700 root:root"
	check "/var/lib/nexus 0700" test "$(mode /var/lib/nexus)" = "700 root:root"
	check "/srv/nexus/releases 0755" test "$(mode /srv/nexus/releases)" = "755 root:root"
	check "agent.env 0600" test "$(mode /etc/nexus/agent.env)" = "600 root:root"
	check "allow.yaml 0644" test "$(mode /etc/nexus/allow.yaml)" = "644 root:root"
	check "unit 0644" test "$(mode "$UNIT")" = "644 root:root"
	check "node key 0600" test "$(mode /var/lib/nexus/node.key)" = "600 root:root"
	check "agent.env: fleet URL" grep -qx "NEXUS_FLEET_URL=$fleet" /etc/nexus/agent.env
	check "agent.env: CA pin" grep -qx "NEXUS_CA_FINGERPRINT=$fp" /etc/nexus/agent.env
	check "agent.env: node name" grep -qx "NEXUS_NODE_NAME=onprem-1" /etc/nexus/agent.env
	check "agent.env: no token" sh -c '! grep -q ENROL_TOKEN /etc/nexus/agent.env'
	check "allowlist: services" grep -qx 'services: \["checkout", "payments"\]' /etc/nexus/allow.yaml
	check "allowlist: managers" grep -qx 'managers: \["systemd"\]' /etc/nexus/allow.yaml
	for line in 'ExecStart=/usr/local/bin/nexus-agent run' 'EnvironmentFile=/etc/nexus/agent.env' 'NoNewPrivileges=yes' \
		'ProtectSystem=strict' 'CapabilityBoundingSet=CAP_NET_BIND_SERVICE' 'MemoryDenyWriteExecute=yes'; do
		check "unit: $line" grep -qx "$line" "$UNIT"
	done
	check "workload user has no login shell" test "$(getent passwd "$WUSER" | cut -d: -f7)" = /usr/sbin/nologin
	check "workload user is a system user" test "$(id -u "$WUSER")" -lt 1000
	check "systemctl daemon-reload" grep -qx 'daemon-reload' "$CTL_LOG"
	check "systemctl enable" grep -qx 'enable nexus-agent.service' "$CTL_LOG"
	check "systemctl restart" grep -qx 'restart nexus-agent.service' "$CTL_LOG"
	check "the agent runs from the unit file" agent_active
	check "the agent heartbeats to the fleet" wait_for 25 more_beats 0
	check "agent log: running" grep -q 'agent running' /var/log/nexus-agent.log
	check "the token is nowhere on disk or in any output" token_nowhere

	check "agent.env: proxy bind" grep -qx "NEXUS_PROXY_BIND=0.0.0.0" /etc/nexus/agent.env

	# Again with no variables and no binary: everything comes from the earlier run.
	keysum=$(sha256sum /var/lib/nexus/node.key)
	envsum=$(sha256sum /etc/nexus/agent.env)
	run again $E sh "$I"
	expect_rc again 0
	check "again: no token needed" has again "enrolled already; no token needed"
	check "again: keeps the installed binary" has again "keeping the installed $AGENT (1.0.0-test)"
	check "again: the allowlist is kept" has again "keeping the existing allowlist"
	check "again: the allowlist is unchanged" grep -qx 'services: \["checkout", "payments"\]' /etc/nexus/allow.yaml
	check "again: agent.env is unchanged (fleet, pin, name, proxy bind)" test "$(sha256sum /etc/nexus/agent.env)" = "$envsum"
	check "again: the same key" test "$(sha256sum /var/lib/nexus/node.key)" = "$keysum"
	check "again: the agent runs" agent_active

	run unused $E $fleet_env sh "$I" $B
	expect_rc unused 0
	check "a token on an enrolled host is not used" has unused "so the token is not used"
	check "unused token: the same key" test "$(sha256sum /var/lib/nexus/node.key)" = "$keysum"

	# The agent leaves this mark when the fleet answers its heartbeat with 401.
	systemctl stop nexus-agent.service
	(umask 077 && date -u +%Y-%m-%dT%H:%M:%SZ >/var/lib/nexus/revoked)
	run revoked-without-token $E NEXUS_FLEET_URL="$fleet" NEXUS_CA_FINGERPRINT="$fp" sh "$I" $B
	expect_rc revoked-without-token 1
	check "revoked: asks for a new token" has revoked-without-token "get a new enrolment token"
	run revoked $E $fleet_env sh "$I" $B
	expect_rc revoked 0
	check "revoked: enrols again" has revoked "enrols again with a new key"
	check "revoked: a new key" test "$(sha256sum /var/lib/nexus/node.key)" != "$keysum"
	check "revoked: the mark is gone" test ! -e /var/lib/nexus/revoked
	check "revoked: the agent runs again" agent_active
}

section "upgrade.sh"
cat >/tmp/broken/nexus-agent <<'EOF'
#!/bin/sh
if [ "${1:-}" = version ]; then echo 9.9.9-broken; exit 0; fi
echo "this build exits at once" >&2
exit 1
EOF
chmod 0755 /tmp/broken/nexus-agent
bsha=$(sha256sum /tmp/broken/nexus-agent | cut -d' ' -f1)
U=$onprem/upgrade.sh
# shellcheck disable=SC2086
{
	run upgrade-dry $E sh "$U" --binary "$bin/nexus-agent-v2" --sha256 "$sha2" --dry-run
	expect_rc upgrade-dry 0
	check "upgrade dry run: the binary is unchanged" test "$(version_of "$AGENT")" = 1.0.0-test
	refuses upgrade-wrong-sha256 "nothing was changed" $E sh "$U" --binary "$bin/nexus-agent-v2" --sha256 "$zeros"
	check "wrong sha256: the binary is unchanged" test "$(version_of "$AGENT")" = 1.0.0-test

	run upgrade-broken $E sh "$U" --binary /tmp/broken/nexus-agent --sha256 "$bsha"
	expect_rc upgrade-broken 1
	check "broken upgrade: put back" has upgrade-broken "1.0.0-test was put back and is running"
	check "broken upgrade: the old binary is back" test "$(version_of "$AGENT")" = 1.0.0-test
	check "broken upgrade: the old agent runs" agent_active
	check "broken upgrade: kept aside as .failed" test "$(version_of "$AGENT.failed")" = 9.9.9-broken
	check "broken upgrade: .prev is not the broken binary" test "$(version_of "$AGENT.prev")" = 1.0.0-test

	beats_before=$(beats)
	run upgrade $E sh "$U" --binary "$bin/nexus-agent-v2" --sha256 "$sha2"
	expect_rc upgrade 0
	check "upgrade: now 1.0.1-test" test "$(version_of "$AGENT")" = 1.0.1-test
	check "upgrade: 1.0.0-test kept as .prev" test "$(version_of "$AGENT.prev")" = 1.0.0-test
	check "upgrade: the check passed" has upgrade "nexus-agent is now 1.0.1-test"
	check "upgrade: the new agent heartbeats with the same identity" wait_for 25 more_beats "$beats_before"

	run upgrade-same $E sh "$U" --binary "$bin/nexus-agent-v2" --sha256 "$sha2"
	expect_rc upgrade-same 0
	check "upgrade to the same binary: nothing to do" has upgrade-same "already this binary"

	run rollback $E sh "$U" --rollback
	expect_rc rollback 0
	check "rollback: 1.0.0-test again" test "$(version_of "$AGENT")" = 1.0.0-test
	check "rollback: 1.0.1-test is now .prev" test "$(version_of "$AGENT.prev")" = 1.0.1-test
	check "rollback: running" agent_active
}

section "uninstall.sh"
X=$onprem/uninstall.sh
mkdir -p '/etc/systemd/system/nexus-abc123-checkout@2.3.service.d' /etc/cron.d /srv/nexus/releases/abc123/checkout/2.3
printf '# Managed by nexus-agent. One instance per version; the command comes from the drop-in.\n[Unit]\n' \
	>'/etc/systemd/system/nexus-abc123-checkout@.service'
printf '[Service]\nExecStart=\n' >'/etc/systemd/system/nexus-abc123-checkout@2.3.service.d/10-nexus.conf'
printf '[Unit]\nDescription=someone else\x27s unit\n' >'/etc/systemd/system/nexus-custom@.service'
printf '# Managed by nexus-agent. version=1.0\nSHELL=/bin/sh\n' >/etc/cron.d/nexus-abc123-report
printf 'SHELL=/bin/sh\n' >/etc/cron.d/nexus-custom
echo release >/srv/nexus/releases/abc123/checkout/2.3/server.js
{
	before=$(snapshot)
	run uninstall-dry $E sh "$X" --dry-run
	expect_rc uninstall-dry 0
	run purge-dry $E sh "$X" --purge --dry-run
	expect_rc purge-dry 0
	check "purge dry run: lists the agent's template" has purge-dry "would run: rm -f -- /etc/systemd/system/nexus-abc123-checkout@.service"
	check "purge dry run: keeps a unit the agent did not write" has purge-dry "keeping /etc/systemd/system/nexus-custom@.service"
	check "purge dry run: keeps a cron file the agent did not write" has purge-dry "keeping /etc/cron.d/nexus-custom"
	refuses purge-without-yes "add --yes" $E sh "$X" --purge
	check "dry runs and refusals changed nothing" test "$(snapshot)" = "$before"
	check "the agent still runs" agent_active

	run uninstall $E sh "$X"
	expect_rc uninstall 0
	check "uninstall: the agent is stopped" sh -c '! systemctl is-active --quiet nexus-agent.service'
	check "uninstall: disable --now" grep -qx 'disable --now nexus-agent.service' "$CTL_LOG"
	check "uninstall: the unit is gone" test ! -e "$UNIT"
	check "uninstall: the binaries are gone" sh -c "test ! -e $AGENT && test ! -e $AGENT.prev && test ! -e $AGENT.failed"
	check "uninstall: settings kept" test -f /etc/nexus/agent.env
	check "uninstall: identity kept" test -f /var/lib/nexus/node.key
	check "uninstall: workloads kept" test -f '/etc/systemd/system/nexus-abc123-checkout@.service'

	run purge $E sh "$X" --purge --yes
	expect_rc purge 0
	check "purge: stops the agent's workload units" grep -qx 'stop nexus-abc123-checkout@\*.service nexus-abc123-checkout-suite-\*.service' "$CTL_LOG"
	check "purge: the template is gone" test ! -e '/etc/systemd/system/nexus-abc123-checkout@.service'
	check "purge: the drop-in is gone" test ! -e '/etc/systemd/system/nexus-abc123-checkout@2.3.service.d'
	check "purge: the agent's cron file is gone" test ! -e /etc/cron.d/nexus-abc123-report
	check "purge: someone else's unit is kept" test -f '/etc/systemd/system/nexus-custom@.service'
	check "purge: someone else's cron file is kept" test -f /etc/cron.d/nexus-custom
	check "purge: settings, identity and releases are gone" sh -c 'test ! -e /etc/nexus && test ! -e /var/lib/nexus && test ! -e /srv/nexus'
	check "purge: the workload user is gone" no_user
	check "purge: the workload group is gone" no_group
	check "the token is nowhere on disk or in any output" token_nowhere
}

if [ "$fail" -gt 0 ]; then
	section "agent log (last 30 lines)"
	tail -n 30 /var/log/nexus-agent.log 2>/dev/null
	section "fake fleet log (last 15 lines)"
	tail -n 15 /tmp/fleet/log
fi
printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
