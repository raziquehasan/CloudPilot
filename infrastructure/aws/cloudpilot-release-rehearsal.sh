#!/usr/bin/env bash
# Destructive fixture setup. Run only on a fresh GitHub-hosted VM.
set -Eeuo pipefail
umask 077
[[ ( $# == 4 || $# == 5 ) && $EUID == 0 && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${GITHUB_ACTIONS:-} == true && ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ &&
   $(cat /proc/1/comm) == systemd ]]
[[ $4 =~ ^(cutover|migration-failure|startup-failure|interrupted-cutover|stopped-worker|gateway-failure|nginx-failure|trust-rotation|public-console)$ ]]
original_input=$(realpath -- "$1")
target_input=$(realpath -- "$2")
node_input=$(realpath -- "$3")
scenario=$4
profile=${5:-tunnel}
[[ $profile == tunnel || $profile == console || $profile == phase6 ]]
if [[ $scenario =~ ^(stopped-worker|gateway-failure|nginx-failure|trust-rotation|public-console)$ ]]; then [[ $profile == phase6 ]]; fi
export CLOUDPILOT_REHEARSAL_PROFILE=$profile
export CLOUDPILOT_REHEARSAL_SCENARIO=$scenario
# Disposable rehearsal builds are never published to the production CDN, so the
# console probe's live-asset check does not apply inside the rehearsal VM.
export CONSOLE_PROBE_ASSETS=skip
here=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")
old=/home/ubuntu/CloudPilot
new=/home/ubuntu/cloudpilot-releases/0a4afa1
tool=/usr/local/libexec/cloudpilot/release-0a4afa1
inputs=/etc/cloudpilot/release-0a4afa1
state=/var/lib/cloudpilot-release-0a4afa1
production_evidence=/var/lib/cloudpilot-release-evidence-0a4afa1
if [[ $profile == console ]]; then
  new=/home/ubuntu/cloudpilot-releases/7403edc
  tool=/usr/local/libexec/cloudpilot/release-7403edc
  inputs=/etc/cloudpilot/release-7403edc
  state=/var/lib/cloudpilot-release-7403edc
  production_evidence=/var/lib/cloudpilot-release-evidence-7403edc
elif [[ $profile == phase6 ]]; then
  candidate=$(git -c "safe.directory=$target_input" -C "$target_input" rev-parse HEAD)
  previous=$(git -c "safe.directory=$original_input" -C "$original_input" rev-parse HEAD)
  [[ $candidate =~ ^[a-f0-9]{40}$ && $previous == c676f1d88e5bccfd31da4fae4c0991bf36c9321f ]]
  export CLOUDPILOT_REHEARSAL_COMMIT=$candidate CLOUDPILOT_REHEARSAL_PREVIOUS=$previous
  tag="phase6-$candidate"
  new="/home/ubuntu/cloudpilot-releases/$candidate"
  tool="/usr/local/libexec/cloudpilot/release-$tag"
  inputs="/etc/cloudpilot/release-$tag"
  state="/var/lib/cloudpilot-release-$tag"
  production_evidence="/var/lib/cloudpilot-release-evidence-$tag"
fi
evidence=/var/lib/cloudpilot-release-rehearsal-evidence-$GITHUB_RUN_ID
marker=/run/cloudpilot-release-rehearsal-$GITHUB_RUN_ID
scope_file=/etc/cloudpilot/release-rehearsal-$GITHUB_RUN_ID-observers.json
observer_service=/etc/cloudpilot/release-rehearsal-$GITHUB_RUN_ID-observer.pg_service.conf
observer_pass=/etc/cloudpilot/release-rehearsal-$GITHUB_RUN_ID-observer.pgpass
scratch=$(mktemp -d /var/lib/cloudpilot-rehearsal.XXXXXXXX)
for path in "$old" "$new" "$tool" "$inputs" "$state" "$evidence" "$production_evidence" "$marker" \
  "$scope_file" "$observer_service" "$observer_pass" /var/lib/cloudpilot-release-5.8.3b \
  /var/lib/cloudpilot-emergency-recovery.b6FQfcBX; do
  [[ ! -e $path && ! -L $path ]]
done
for role in api web worker; do
  [[ ! -e /etc/systemd/system/cloudpilot-$role.service ]]
done

diagnostics() {
  local code=$?
  if (( code != 0 )); then
    if [[ -f $scratch/baseline.log ]]; then tail -n 24 "$scratch/baseline.log"; fi
    systemctl show cloudpilot-{api,web,worker}.service -p Id -p ActiveState -p SubState -p Result -p ExecMainStatus || true
    echo "=== Console listener diagnostics ==="
    for port in 8101 3101; do
      echo "Port: $port"
      ss -Hlnpt "sport = :$port" || true
    done

    for unit in cloudpilot-api.service cloudpilot-web.service; do
      systemctl show "$unit" \
        -p Id -p MainPID -p ControlGroup \
        -p InvocationID -p ActiveState || true

      group=$(systemctl show "$unit" -p ControlGroup --value)
      if [[ -n $group && -f /sys/fs/cgroup$group/cgroup.procs ]]; then
        cat "/sys/fs/cgroup$group/cgroup.procs"
      fi
    done

    iptables-save -c || true
    nft -a list table inet cloudpilot_metadata || true
    journalctl -u cloudpilot-api -u cloudpilot-worker -u cloudpilot-web -u cloudpilot-metadata-early \
      -u cloudpilot-execution-tunnel.service -u cloudpilot-rehearsal-backend.service -u ssh.service \
      --no-pager -n 45 || true
  fi
  rm -f -- "$marker"
}
trap diagnostics EXIT
printf '%s %s\n' "$GITHUB_RUN_ID" "$(cat /proc/sys/kernel/random/boot_id)" >"$marker"
chmod 0600 "$marker"
install -m 0755 "$node_input" /usr/bin/node.rehearsal
mv -fT /usr/bin/node.rehearsal /usr/bin/node
for account in ubuntu cloudpilot-api cloudpilot-web cloudpilot-worker rehearsal-migrator rehearsal-producer; do
  getent passwd "$account" >/dev/null || useradd --create-home --user-group --shell /usr/sbin/nologin "$account"
done
chmod 0755 /home/ubuntu
install -d -m 0755 /home/ubuntu/cloudpilot-releases "$tool"
mv -- "$original_input" "$old"
mv -- "$target_input" "$new"
# npm postinstall may hard-link binaries. Preserve bytes but give signed files independent inodes.
find "$new" -path "$new/.git" -prune -o -type f -links +1 -exec bash -ec '
  for file; do
    tmp=$(mktemp -- "${file%/*}/.release-copy.XXXXXXXX")
    cp --preserve=mode,timestamps -- "$file" "$tmp"
    mv -fT -- "$tmp" "$file"
  done
' bash {} +
chmod 0755 "$old" "$new"
chown -R root:root "$old" "$new"
chmod -R go-w "$old" "$new"
install -m 0755 "$here/cloudpilot-release.sh" "$tool/"
install -m 0755 "$here/cloudpilot-console-probe.sh" "$tool/"
install -m 0644 "$here"/cloudpilot-release-{migrate,verify,evidence,features}.py "$tool/"
install -m 0644 "$here/cloudpilot-release-console-config.py" "$tool/"
install -m 0644 "$here/cloudpilot-release-phase6.py" "$tool/"
install -m 0644 "$here/cloudpilot-release-hosting-schema.json" "$tool/"
install -m 0644 "$here/startup-readiness/readiness.mjs" /usr/local/libexec/cloudpilot/
install -m 0755 "$here/workload-security/apply-metadata-firewall.sh" /usr/local/sbin/cloudpilot-apply-metadata-firewall
install -m 0644 "$here/workload-security/cloudpilot-metadata-early.service" /etc/systemd/system/
install -d -m 0700 "$inputs" "$evidence"
if [[ $profile == phase6 ]]; then
  printf '{"previous_commit":"%s","previous_root":"%s","api_port":8000,"web_port":3000}\n' \
    "$previous" "$old" >"$inputs/baseline.json"
  usermod -a -G docker cloudpilot-worker
  install -d -m 0700 /etc/letsencrypt/live/cloudpilot-workloads
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=*.example.com' \
    -addext 'subjectAltName=DNS:*.example.com' -keyout /etc/letsencrypt/live/cloudpilot-workloads/privkey.pem \
    -out /etc/letsencrypt/live/cloudpilot-workloads/fullchain.pem 2>/dev/null
  systemctl start nginx
  bash "$here/workload-hosting/install-edge.sh" example.com
fi
systemctl daemon-reload
systemctl start cloudpilot-metadata-early.service docker.service
iptables -P FORWARD DROP
if [[ $(iptables -S FORWARD | sed -n '2p') != '-A FORWARD -j DOCKER-USER' ]]; then
  iptables -I FORWARD 1 -j DOCKER-USER
fi
docker_user_rules=$(iptables -S DOCKER-USER | sed -n 's/^-A DOCKER-USER //p')
if [[ $docker_user_rules == '-j RETURN' ]]; then
  iptables -D DOCKER-USER -j RETURN
elif [[ -n $docker_user_rules ]]; then
  printf 'Unexpected pre-existing DOCKER-USER rules: %s\n' "$docker_user_rules" >&2
  exit 1
fi
iptables -I DOCKER-USER 1 -d 169.254.169.254/32 -j DROP
iptables -A DOCKER-USER -j RETURN
ip link add cpmeta0 type dummy
ip address add 192.0.2.1/32 dev cpmeta0
ip -6 address add 2001:db8::1/128 dev cpmeta0
ip link set cpmeta0 up
ip route replace 169.254.169.254/32 dev cpmeta0
ip -6 route replace fd00:ec2::254/128 dev cpmeta0
ip netns add cloudpilot-release-nat
ip link add cpnat0 type veth peer name cpnat1
ip link set cpnat1 netns cloudpilot-release-nat
ip address add 198.18.0.1/30 dev cpnat0
ip link set cpnat0 up
ip netns exec cloudpilot-release-nat ip address add 198.18.0.2/30 dev cpnat1
ip netns exec cloudpilot-release-nat ip link set lo up
ip netns exec cloudpilot-release-nat ip link set cpnat1 up
printf '%s\n' 'Disposable metadata firewall and Docker active'

docker run -d --name release-fixture-pg -p 127.0.0.1:55432:5432 \
  -e POSTGRES_PASSWORD=fixture-admin postgres:16 >/dev/null
docker run -d --name release-fixture-redis -p 127.0.0.1:56379:6379 redis:7.4 >/dev/null
admin() {
  PGPASSWORD=fixture-admin psql -XwqAt -h 127.0.0.1 -p 55432 -U postgres -d "${1:-postgres}" -v ON_ERROR_STOP=1
}
timeout 45 bash -c 'until pg_isready -qh 127.0.0.1 -p 55432; do sleep 1; done'
# shellcheck disable=SC2016 # Poll inside the timeout-controlled shell.
timeout 45 bash -c 'until [[ $(redis-cli -p 56379 PING) == PONG ]]; do sleep 1; done'
admin <<'SQL'
CREATE ROLE fixture_migrator LOGIN PASSWORD 'fixture-migrator';
CREATE ROLE fixture_app LOGIN PASSWORD 'fixture-app';
CREATE ROLE fixture_observer LOGIN PASSWORD 'fixture-observer';
CREATE ROLE fixture_producer LOGIN PASSWORD 'fixture-producer';
CREATE DATABASE fixture OWNER fixture_migrator;
SQL
admin fixture <<'SQL'
GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO fixture_migrator, fixture_observer;
ALTER DEFAULT PRIVILEGES FOR ROLE fixture_migrator GRANT SELECT ON TABLES TO fixture_observer;
ALTER DEFAULT PRIVILEGES FOR ROLE fixture_migrator GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO fixture_app;
ALTER DEFAULT PRIVILEGES FOR ROLE fixture_migrator GRANT USAGE,SELECT ON SEQUENCES TO fixture_app;
SQL
baseline_url='postgresql://fixture_migrator:fixture-migrator@127.0.0.1:55432/fixture?schema=public'
(cd "$old/packages/database" && runuser -u rehearsal-migrator -- env DATABASE_URL="$baseline_url" \
  /usr/bin/node "$old/node_modules/prisma/build/index.js" migrate deploy >"$scratch/baseline.log" 2>&1)
printf '%s\n' 'Original database populated using the pinned Prisma baseline'
admin fixture <<'SQL'
CREATE TABLE public.rehearsal_writer (id integer);
GRANT INSERT ON public.rehearsal_writer TO fixture_producer;
SQL
redis-cli -p 56379 ACL SETUSER fixture_admin on '>fixture-redis-admin' '~*' '+@all' >/dev/null
redis-cli -p 56379 ACL SETUSER default off >/dev/null
redis() { REDISCLI_AUTH=fixture-redis-admin redis-cli -p 56379 --user fixture_admin "$@"; }
redis ACL SETUSER fixture_app on '>fixture-app' '~rehearsal:*' '+@all' >/dev/null
if [[ $scenario == public-console ]]; then
  redis ACL SETUSER fixture_app '&cloudpilot:logs:*' '&cloudpilot:logs:deployment:*' >/dev/null
fi
redis ACL SETUSER fixture_producer on '>fixture-producer' '~rehearsal:*' '+@all' >/dev/null
redis ACL SETUSER fixture_observer on '>fixture-observer' '~rehearsal:*' \
  +auth +hello +ping +acl\|whoami +select +role +multi +exec +exists +llen +zcard >/dev/null

# Public Persona Redis isolation (disposable rehearsal only).
redis ACL SETUSER fixture_persona reset on \
  '>fixture-persona' \
  '~cloudpilot:persona:public:*' \
  -@all +auth +hello +ping +info +select \
  +client\|setinfo +client\|setname \
  +get +set +incr +expire +eval >/dev/null

persona_redis() {
  REDISCLI_AUTH=fixture-persona redis-cli \
    -p 56379 --user fixture_persona --raw "$@"
}

persona_rate="cloudpilot:persona:public:rate:fixture"
persona_thread="cloudpilot:persona:public:thread:fixture"

[[ $(persona_redis PING) == PONG ]]

[[ $(persona_redis SET "$persona_thread" fixture EX 86400 NX) == OK ]]
[[ $(persona_redis GET "$persona_thread") == fixture ]]

persona_lua='local n=redis.call("INCR",KEYS[1]); if n==1 then redis.call("EXPIRE",KEYS[1],ARGV[1]) end; return n'

for expected in $(seq 1 21); do
  [[ $(persona_redis EVAL "$persona_lua" 1 "$persona_rate" 60) == "$expected" ]]
done

ttl=$(redis TTL "$persona_rate")
[[ $ttl -gt 0 && $ttl -le 60 ]]

# Refuse access to deployment queues and unrelated namespaces.
[[ $(persona_redis GET rehearsal:private 2>&1) == *NOPERM* ]]
[[ $(persona_redis SET rehearsal:private forbidden 2>&1) == *NOPERM* ]]
[[ $(persona_redis EVAL 'return redis.call("GET",KEYS[1])' 1 rehearsal:private 2>&1) == *NOPERM* ]]

# Refuse administrative and broad enumeration commands.
[[ $(persona_redis KEYS '*' 2>&1) == *NOPERM* ]]
[[ $(persona_redis FLUSHDB 2>&1) == *NOPERM* ]]
[[ $(persona_redis CONFIG GET '*' 2>&1) == *NOPERM* ]]
[[ $(persona_redis ACL LIST 2>&1) == *NOPERM* ]]


# Verify the same ACL gate used by production activation.
persona_acl_dir=$(mktemp -d)
chmod 0700 "$persona_acl_dir"

printf '%s\n' \
  'redis://fixture_persona:fixture-persona@127.0.0.1:56379/0' \
  >"$persona_acl_dir/public.redis"

printf '%s\n' \
  'redis://fixture_admin:fixture-redis-admin@127.0.0.1:56379/0' \
  >"$persona_acl_dir/public.redis-admin"

chmod 0600 "$persona_acl_dir/"*

persona_acl_verifier="$(dirname "$(realpath "${BASH_SOURCE[0]}")")/cloudpilot-persona-redis-acl.py"

verify_persona_acl() {
  python3 -I "$persona_acl_verifier" \
    "$persona_acl_dir/public.redis" \
    "$persona_acl_dir/public.redis-admin"
}

# Expected restricted policy must pass.
verify_persona_acl

# Excessive command permissions must fail.
redis ACL SETUSER fixture_persona +flushdb >/dev/null
if verify_persona_acl; then
  echo "FAIL: Excessive Redis permissions accepted" >&2
  exit 1
fi
redis ACL SETUSER fixture_persona -flushdb >/dev/null

# Unrelated key access must fail.
redis ACL SETUSER fixture_persona '~rehearsal:*' >/dev/null
if verify_persona_acl; then
  echo "FAIL: Unrelated Redis namespace accepted" >&2
  exit 1
fi

# Restore exact restricted fixture policy.
redis ACL SETUSER fixture_persona reset on \
  '>fixture-persona' \
  '~cloudpilot:persona:public:*' \
  -@all +auth +hello +ping +info +select \
  +client\|setinfo +client\|setname \
  +get +set +incr +expire +eval >/dev/null

verify_persona_acl

rm -f "$persona_acl_dir/public.redis" \
      "$persona_acl_dir/public.redis-admin"
rmdir "$persona_acl_dir"

printf '%s\n' 'PASS: Persona ACL activation gate regression'

redis DEL "$persona_rate" "$persona_thread" >/dev/null
redis ACL DELUSER fixture_persona >/dev/null

printf '%s\n' 'PASS: Public Persona Redis ACL isolation'

for queue in deployment build runtime rollback diagnostic; do
  redis HSET "rehearsal:$queue:meta" opts.maxLenEvents 10000 >/dev/null
done

cat >"$inputs/runtime.env" <<'ENV'
NODE_ENV=production
DATABASE_URL=postgresql://fixture_app:fixture-app@127.0.0.1:55432/fixture
REDIS_URL=redis://fixture_app:fixture-app@127.0.0.1:56379/0
QUEUE_PREFIX=rehearsal
HOST=127.0.0.1
PORT=8000
CORS_ORIGIN=http://localhost:3100
API_INTERNAL_URL=http://127.0.0.1:8000
AUTH_SECRET=fixture-disposable-do-not-use-as-a-real-secret
GITHUB_CLIENT_ID=fixture-client-id
GITHUB_CLIENT_SECRET=fixture-client-secret
GITHUB_CALLBACK_URL=http://localhost:8100/api/v1/auth/github/callback
AWS_INVENTORY_ENABLED=false
AWS_EC2_METADATA_DISABLED=true
AUTO_RECOVERY_ENABLED=false
MANUAL_RECOVERY_ENABLED=false
PERSONA_ASSISTANT_READ_ONLY=false
HEALTH_MONITORING_ENABLED=false
BUILD_ENABLED=false
RUNTIME_ENABLED=false
DEPLOYMENT_LOGS_ENABLED=false
BUILD_TRUSTED_LOCAL_ONLY=true
RUNTIME_TRUSTED_LOCAL_ONLY=true
BUILD_TRUSTED_REPOSITORIES=
SOURCE_WORKSPACE_ROOT=/var/lib/cloudpilot-rehearsal-worker
ENV
if [[ $profile == phase6 ]]; then
  sed -i -e 's/^RUNTIME_ENABLED=false$/RUNTIME_ENABLED=true/' \
    -e 's|^BUILD_TRUSTED_REPOSITORIES=$|BUILD_TRUSTED_REPOSITORIES=owner/pilot|' "$inputs/runtime.env"
fi
if [[ $scenario == public-console ]]; then
  sed -i 's/^DEPLOYMENT_LOGS_ENABLED=false$/DEPLOYMENT_LOGS_ENABLED=true/' "$inputs/runtime.env"
  printf '%s\n' MONITORING_API_ENABLED=true MONITORING_HISTORY_ENABLED=true >>"$inputs/runtime.env"
fi
install -d -m 0700 -o cloudpilot-worker -g cloudpilot-worker /var/lib/cloudpilot-rehearsal-worker
for role in api web worker; do
  case $role in
    api) command='/usr/bin/node apps/api/dist/server.js' ;;
    web) command='/usr/bin/node node_modules/next/dist/bin/next start apps/web --hostname 127.0.0.1 --port 3000' ;;
    worker) command='/usr/bin/node apps/worker/dist/worker.js' ;;
  esac
  install -d -m 0755 "/etc/systemd/system/cloudpilot-$role.service.d"
  cat >"/etc/systemd/system/cloudpilot-$role.service" <<UNIT
[Unit]
Description=Disposable CloudPilot $role
[Service]
Type=exec
User=cloudpilot-$role
Group=cloudpilot-$role
WorkingDirectory=$old
EnvironmentFile=$inputs/runtime.env
ExecStartPre=/usr/bin/test ! -e /var/lib/cloudpilot-rehearsal-fail-start
ExecStart=$command
TimeoutStopSec=30
SuccessExitStatus=143
UNIT
  chmod 0644 "/etc/systemd/system/cloudpilot-$role.service"
done
if [[ $profile == phase6 && $scenario == stopped-worker ]]; then
  # Genuine supervised SSH forwarding topology for the sealed-backend barrier:
  # a real sshd, real host-key pinning, a real systemd tunnel unit and a real
  # loopback listener owned by the forwarding process.
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq && apt-get install -y -qq openssh-server
  ssh-keygen -A
  install -m 0755 "$here/cloudpilot-rehearsal-sealed-backend.py" \
    /usr/local/libexec/cloudpilot/cloudpilot-rehearsal-sealed-backend.py
  cat >"/etc/systemd/system/cloudpilot-rehearsal-backend.service" <<'UNIT'
[Unit]
Description=Disposable sealed isolated-backend fixture
[Service]
ExecStart=/usr/bin/python3 /usr/local/libexec/cloudpilot/cloudpilot-rehearsal-sealed-backend.py
Restart=on-failure
RestartSec=2
UNIT
  install -d -m 0755 /etc/ssh/sshd_config.d
  cat >"/etc/ssh/sshd_config.d/60-cloudpilot-rehearsal.conf" <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowAgentForwarding no
AllowTcpForwarding yes
X11Forwarding no
PermitTunnel no
CONF
  systemctl restart ssh
  useradd --create-home --user-group --shell /usr/sbin/nologin cloudpilot-tunnel
  install -d -m 0700 -o cloudpilot-tunnel -g cloudpilot-tunnel /home/cloudpilot-tunnel/.ssh
  install -d -m 0700 -o ubuntu -g ubuntu /home/ubuntu/.ssh
  ssh-keygen -q -t ed25519 -N '' -f /home/ubuntu/.ssh/cloudpilot-execution-tunnel
  chown ubuntu:ubuntu /home/ubuntu/.ssh/cloudpilot-execution-tunnel \
    /home/ubuntu/.ssh/cloudpilot-execution-tunnel.pub
  chmod 0600 /home/ubuntu/.ssh/cloudpilot-execution-tunnel
  ssh-keygen -y -f /home/ubuntu/.ssh/cloudpilot-execution-tunnel \
    >"/home/cloudpilot-tunnel/.ssh/authorized_keys"
  chown cloudpilot-tunnel:cloudpilot-tunnel "/home/cloudpilot-tunnel/.ssh/authorized_keys"
  chmod 0600 "/home/cloudpilot-tunnel/.ssh/authorized_keys"
  printf '127.0.0.1 %s\n' "$(awk '{print $1, $2}' /etc/ssh/ssh_host_ed25519_key.pub)" \
    >"/home/ubuntu/.ssh/cloudpilot-execution-known-hosts"
  chown ubuntu:ubuntu /home/ubuntu/.ssh/cloudpilot-execution-known-hosts
  chmod 0600 /home/ubuntu/.ssh/cloudpilot-execution-known-hosts
  cat >"/etc/systemd/system/cloudpilot-execution-tunnel.service" <<'UNIT'
[Unit]
Description=CloudPilot encrypted execution backend tunnel
After=network-online.target ssh.service
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
Group=ubuntu
ExecStart=/usr/bin/ssh -NT \
    -i /home/ubuntu/.ssh/cloudpilot-execution-tunnel \
    -o IdentitiesOnly=yes \
    -o BatchMode=yes \
    -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile=/home/ubuntu/.ssh/cloudpilot-execution-known-hosts \
    -o GlobalKnownHostsFile=/dev/null \
    -o HostKeyAlgorithms=ssh-ed25519 \
    -o ExitOnForwardFailure=yes \
    -o ConnectTimeout=10 \
    -o ServerAliveInterval=15 \
    -o ServerAliveCountMax=3 \
    -L 127.0.0.1:18094:127.0.0.1:18099 \
    cloudpilot-tunnel@127.0.0.1
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=read-only
UMask=0077

[Install]
WantedBy=multi-user.target
UNIT
fi
systemctl daemon-reload
systemctl start cloudpilot-{api,web,worker}.service
if [[ $profile == phase6 && $scenario == stopped-worker ]]; then
  # The pinned previous worker (c676f1d) predates the isolated executor and
  # rejects these variables, so the overlay is installed only after the
  # baseline services are running. It then persists across the candidate
  # deploy and sealed rollback exactly like the production operator overlay.
  cat >"$inputs/isolated-worker.env" <<'ENV'
BUILD_EXECUTOR=isolated
RUNTIME_EXECUTOR=isolated
ISOLATED_BUILD_BACKEND_URL=http://127.0.0.1:18094
ISOLATED_RUNTIME_BACKEND_URL=http://127.0.0.1:18094
ISOLATED_BUILD_BACKEND_TOKEN=fixture-build-token
ISOLATED_RUNTIME_BACKEND_TOKEN=fixture-runtime-token
ISOLATED_BACKEND_ID=fixture-backend
ISOLATED_RUNTIME_HOST=10.0.0.1
ISOLATED_RUNTIME_PORT_MIN=20000
ISOLATED_RUNTIME_PORT_MAX=60999
ENV
  chmod 0600 "$inputs/isolated-worker.env"
  cat >"/etc/systemd/system/cloudpilot-worker.service.d/98-cloudpilot-isolated-executor.conf" <<CONF
[Service]
EnvironmentFile=$inputs/isolated-worker.env
CONF
  chmod 0644 "/etc/systemd/system/cloudpilot-worker.service.d/98-cloudpilot-isolated-executor.conf"
  systemctl daemon-reload
fi

IFS='|' read -r oid system_id < <(admin fixture <<'SQL'
SELECT oid, (SELECT system_identifier FROM pg_control_system()) FROM pg_database WHERE datname=current_database();
SQL
)
printf '{"port":55432,"database":"fixture","user":"fixture_migrator","password":"fixture-migrator","system_identifier":%s,"database_oid":%s,"os_user":"rehearsal-migrator"}\n' \
  "$system_id" "$oid" >"$inputs/migration.json"
if [[ $profile == phase6 ]]; then
  sed -i 's/}$/,"admission_epoch":0,"api_db_role":"fixture_app","worker_db_role":"fixture_app"}/' "$inputs/migration.json"
fi
cat >"$observer_service" <<'ENV'
[cloudpilot-release-observer]
host=127.0.0.1
port=55432
dbname=fixture
user=fixture_observer
ENV
printf '%s\n' '127.0.0.1:55432:fixture:fixture_observer:fixture-observer' >"$observer_pass"
origin=http://localhost:8100
profile_args=()
if [[ $profile == console || $profile == phase6 ]]; then
  origin=https://getcloudpilot.in
  release_id=$(<"$new/apps/web/.next/BUILD_ID")
  profile_args=(--console-release-id "$release_id")
  printf '%s\n' "$release_id" >"$inputs/console-release-id"
  cat >"$inputs/api.env" <<'ENV'
NODE_ENV=production
PUBLIC_EDGE_ENABLED=true
HOST=127.0.0.1
PORT=8101
API_VERSION=v1
CORS_ORIGIN=https://getcloudpilot.in
GITHUB_CALLBACK_URL=https://getcloudpilot.in/api/v1/auth/github/callback
GITHUB_INSTALLATION_OAUTH_CALLBACK_URL=https://getcloudpilot.in/api/v1/github/installations/authorize/callback
GITHUB_CLIENT_ID=fixture-client-id
GITHUB_CLIENT_SECRET=fixture-client-secret
GITHUB_APP_ID=123
GITHUB_APP_SLUG=fixture-app
GITHUB_APP_CLIENT_ID=fixture-app-id
GITHUB_APP_CLIENT_SECRET=fixture-app-secret
GITHUB_APP_PRIVATE_KEY_PATH=/etc/cloudpilot/rehearsal-only.pem
ENV
  if [[ $profile == phase6 ]]; then
    cat >"$inputs/worker.env" <<'ENV'
WORKLOAD_DOMAIN=example.com
WORKLOAD_EDGE_IPV4=1.1.1.1
WORKLOAD_AUTO_PUBLISH_SINCE=2026-12-05T12:00:00Z
WORKLOAD_APPROVED_PROJECTS=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:owner/pilot:42
ENV
    cat "$inputs/worker.env" >>"$inputs/api.env"
    printf '%s\n' RATE_LIMIT_WINDOW_MS=60000 RATE_LIMIT_MAX=300 >>"$inputs/api.env"
  fi
  cat >"$inputs/web.env" <<ENV
NODE_ENV=production
NEXT_PUBLIC_EDGE=true
NEXT_PUBLIC_API_URL=https://getcloudpilot.in
CLOUDPILOT_RELEASE_ID=$release_id
API_INTERNAL_URL=http://127.0.0.1:8101
CLOUDPILOT_READINESS_API_PORT=8101
PERSONA_PUBLIC_AGENT_ID=
NEXT_PUBLIC_PERSONA_PUBLIC_AGENT_ID=
ENV
  if [[ $profile == phase6 ]]; then
    # Production-shaped persistent operational overlay: approved manifest,
    # root-owned env file, and zzzzz drop-ins that sort after the release
    # overlay so operational policy keeps top EnvironmentFile precedence.
    # WORKLOAD_MULTI_TENANT_ENABLED stays unset here: multi-tenant admission
    # requires verified isolated executors the rehearsal worker does not
    # provide, while the override cutoff still proves precedence.
    install -d -m 0700 /etc/cloudpilot
    cat >"/etc/cloudpilot/multitenant-hosting.env" <<'ENV'
WORKLOAD_HOSTING_ENABLED=true
WORKLOAD_AUTO_PUBLISH_SINCE=2026-12-09T18:26:07Z
ENV
    chmod 0600 /etc/cloudpilot/multitenant-hosting.env
    printf '%s\n' /etc/cloudpilot/multitenant-hosting.env >"/etc/cloudpilot/operational-overlays"
    chmod 0600 /etc/cloudpilot/operational-overlays
    for role in api worker; do
      install -d -m 0755 "/etc/systemd/system/cloudpilot-$role.service.d"
      cat >"/etc/systemd/system/cloudpilot-$role.service.d/zzzzz-cloudpilot-ops.conf" <<'CONF'
[Service]
EnvironmentFile=/etc/cloudpilot/multitenant-hosting.env
CONF
      chmod 0644 "/etc/systemd/system/cloudpilot-$role.service.d/zzzzz-cloudpilot-ops.conf"
    done
    systemctl daemon-reload
  fi
fi
printf '%s\n' "$origin" >"$inputs/frontend-origin"
printf '{"platform":"linux","node":"22","npm":"ci","build":"pinned","tests":"isolated","frontend_inputs":"%s"}\n' "$origin" >"$scratch/provenance.json"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$scratch/key" 2>/dev/null
openssl pkey -in "$scratch/key" -pubout >"$inputs/signing.pub"
sha256sum "$inputs/signing.pub" | cut -d ' ' -f1 >"$inputs/signing.sha256"
python3 -I "$tool/cloudpilot-release-verify.py" manifest "$new" "$scratch/provenance.json" "${profile_args[@]}" >"$inputs/manifest.json"
openssl dgst -sha256 -sign "$scratch/key" -out "$inputs/manifest.sig" "$inputs/manifest.json"
if [[ $scenario == public-console ]]; then
  access_package="$scratch/console-access-package"
  install -d -m 0755 "$access_package" /etc/nginx/cloudpilot /etc/letsencrypt/live/getcloudpilot.in /srv/cloudpilot/landing/current
  for file in cloudpilot-site.conf access-closed.conf access-restricted.conf access-restricted-alerts.conf access-public.conf \
    console-proxy.conf console-allowlist.conf console-public-proxy.conf console-public-limits.conf \
    console-rate-limits.conf persona-public-proxy.conf; do
    install -m 0644 "$here/../nginx/$file" "$access_package/$file"
  done
  install -m 0644 "$here/submission-ingress.nginx.inc" "$here/cloudpilot-console-access.py" "$access_package/"
  install -m 0644 "$here/cloudpilot-console-access.py" /usr/local/libexec/cloudpilot/console-access.py
  # The canary permits a non-client address only. PUBLIC must work from other real source addresses.
  printf 'allow 192.0.2.1;\ndeny all;\n' >"$access_package/console-allowlist.conf"
  python3 -I "$access_package/cloudpilot-console-access.py" manifest "$access_package" "$candidate" PUBLIC disposable-public-console \
    >"$access_package/console-access.json"
  openssl dgst -sha256 -sign "$scratch/key" -out "$access_package/console-access.sig" "$access_package/console-access.json"
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=getcloudpilot.in' -addext 'subjectAltName=DNS:getcloudpilot.in' \
    -keyout /etc/letsencrypt/live/getcloudpilot.in/privkey.pem -out /etc/letsencrypt/live/getcloudpilot.in/fullchain.pem 2>/dev/null
  printf '<html>Disposable landing</html>\n' >/srv/cloudpilot/landing/current/index.html
  printf '<html>Closed</html>\n' >/srv/cloudpilot/landing/current/access.html
  install -m 0644 "$here/../nginx/landing-headers.conf" "$here/../nginx/access-closed.conf" /etc/nginx/cloudpilot/
  site=/etc/nginx/sites-available/cloudpilot-console-fixture.conf
  install -m 0644 "$here/../nginx/cloudpilot-site.conf" "$site"
  ln -s "$site" /etc/nginx/sites-enabled/cloudpilot-console-fixture.conf
  nginx -t
  systemctl reload nginx
  python3 -I /usr/local/libexec/cloudpilot/console-access.py activate "$access_package" "$inputs/signing.pub" \
    "$(cat "$inputs/signing.sha256")" "$(sha256sum "$access_package/console-access.json" | cut -d ' ' -f1)" \
    --site "$site" --previous-site-sha256 "$(sha256sum "$site" | cut -d ' ' -f1)"
  readlink /etc/nginx/cloudpilot/console-access/current >"$scratch/public-access-pointer"
fi
rm -- "$scratch/key"
python3 -I "$tool/cloudpilot-release-verify.py" verify "$new" \
  "$inputs/manifest.json" "$inputs/manifest.sig" "$inputs/signing.pub" "$(cat "$inputs/signing.sha256")" \
  --immutable --frontend-origin "$origin" "${profile_args[@]}"

release() { python3 -B -I "$here/cloudpilot-release-rehearsal.py" "$@" "$tool" "$scratch"; }
release smoke-original
# Use a real accepted BullMQ job and verify the original worker completes it after
# the external producer credentials are disabled.
cat >"$old/rehearsal-queue.mjs" <<'JS'
import { Queue } from 'bullmq';
const queue = new Queue('diagnostic', { prefix: 'rehearsal', connection: {
  host: '127.0.0.1', port: 56379, username: 'fixture_producer', password: 'fixture-producer',
}});
await queue.add('diagnostic', {kind:'diagnostic', correlationId:'release-rehearsal'}, {
  jobId:'release-rehearsal', delay: 12000,
});
await queue.close();
JS
/usr/bin/node "$old/rehearsal-queue.mjs"
rm -- "$old/rehearsal-queue.mjs"
PGPASSWORD=fixture-producer psql -Xwq -h 127.0.0.1 -p 55432 -U fixture_producer -d fixture \
  -v ON_ERROR_STOP=1 -c 'INSERT INTO public.rehearsal_writer VALUES (1)'
admin fixture <<'SQL'
ALTER ROLE fixture_producer NOLOGIN;
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename='fixture_producer';
SQL
redis ACL SETUSER fixture_producer off >/dev/null
redis CLIENT KILL USER fixture_producer >/dev/null
for port in 8000 8101; do
  iptables -I OUTPUT 1 -p tcp -d 127.0.0.1 --dport "$port" -m owner --uid-owner rehearsal-producer -j REJECT
done
[[ $(redis ZSCORE rehearsal:diagnostic:delayed release-rehearsal) ]]
# shellcheck disable=SC2016 # Poll inside the timeout-controlled shell.
timeout 40 bash -c 'until [[ $(REDISCLI_AUTH=fixture-redis-admin redis-cli -p 56379 --user fixture_admin ZSCORE rehearsal:diagnostic:completed release-rehearsal) =~ ^[0-9]+$ ]]; do sleep 1; done'
if [[ $scenario == stopped-worker ]]; then
  systemctl start cloudpilot-rehearsal-backend.service cloudpilot-execution-tunnel.service
  waited=0
  while (( waited < 30 )); do
    ss -ltnH 'sport = :18094' | grep -q . && break
    sleep 1; waited=$((waited + 1))
  done
  ss -ltnH 'sport = :18094' | grep -q . || {
    journalctl -u cloudpilot-execution-tunnel.service -u cloudpilot-rehearsal-backend.service \
      -u ssh.service --no-pager -n 80 || true
    exit 1
  }
  systemctl stop cloudpilot-worker.service
  [[ $(systemctl show -p ActiveState --value cloudpilot-worker.service) == inactive ]]
  # A stopped-worker cutover upgrades a database already carrying the hosting schema and containment guards.
  (cd "$new/packages/database" && runuser -u rehearsal-migrator -- env DATABASE_URL="$baseline_url" \
    /usr/bin/node "$new/node_modules/prisma/build/index.js" migrate deploy)
  admin fixture <<'SQL'
CREATE ROLE cloudpilot_api NOLOGIN;
CREATE ROLE cloudpilot_worker NOLOGIN;
SQL
  admin fixture <"$here/submission-database-fence.sql"
  admin fixture <<'SQL'
REVOKE INSERT, UPDATE, DELETE ON public.maintenance_admission, public.maintenance_admission_audit FROM fixture_app;
GRANT SELECT ON public.submission_fence TO fixture_app, fixture_observer;
SQL
  { printf '\\set epoch 0\n\\set sealed true\n'; cat "$here/submission-database-seal.sql"; } | admin fixture
  redis ACL SETUSER fixture_app resetkeys '%R~rehearsal:*' >/dev/null
fi
if [[ $scenario == migration-failure || $scenario == trust-rotation ]]; then
  if [[ $profile == phase6 ]]; then
    admin fixture <<'SQL'
CREATE FUNCTION public.rehearsal_refuse_route_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'fixture_migrator' THEN
    RAISE EXCEPTION 'disposable fixture migration failure';
  END IF;
END;
$$;
CREATE EVENT TRIGGER rehearsal_refuse_route_ddl ON ddl_command_start WHEN TAG IN ('CREATE TYPE')
EXECUTE FUNCTION public.rehearsal_refuse_route_ddl();
SQL
  else
    admin fixture <<< 'CREATE TABLE public.aws_inventory_connections (fixture integer);'
  fi
fi
release evidence-preflight
release preflight
if [[ $scenario == stopped-worker ]]; then
  # A stopped tunnel must produce a genuine NO-GO, then recover cleanly so
  # the deploy-scoped evidence binds the restarted tunnel identity.
  systemctl stop cloudpilot-execution-tunnel.service
  if python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$candidate" preflight \
      check-stopped-previous-worker >/dev/null 2>&1; then
    echo 'FAIL: stopped-worker check passed while the tunnel was down' >&2
    exit 1
  fi
  systemctl start cloudpilot-execution-tunnel.service
  waited=0
  while (( waited < 30 )); do
    ss -ltnH 'sport = :18094' | grep -q . && break
    sleep 1; waited=$((waited + 1))
  done
  python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$candidate" preflight \
    check-stopped-previous-worker >/dev/null
fi
release evidence-deploy
if [[ $scenario == startup-failure ]]; then touch /var/lib/cloudpilot-rehearsal-fail-start; fi
if [[ $profile == phase6 && $scenario == cutover ]]; then
  printf 'Production-sized fixture bytes: %s\n' "$(du -sb "$new" | cut -f1)"
  release deploy-expired-approval
  prepared_fingerprint=$(sha256sum "$state/fingerprint-key")
fi
if [[ $scenario == gateway-failure ]]; then
  chgrp cloudpilot-worker /run/cloudpilot-hosting
  chmod 2750 /run/cloudpilot-hosting
elif [[ $scenario == nginx-failure ]]; then
  printf '%s\n' 'cloudpilot_invalid_fixture;' >/etc/nginx/conf.d/cloudpilot-rehearsal-invalid.conf
fi
release "deploy-$scenario"
if [[ $profile == phase6 && $scenario == cutover ]]; then
  [[ $(sha256sum "$state/fingerprint-key") == "$prepared_fingerprint" ]]
fi
if [[ $scenario == stopped-worker ]]; then
  [[ $(<"$state/previous-worker-stopped") == "$previous" ]]
fi
if [[ $scenario == trust-rotation ]]; then
  admin fixture <<'SQL'
DROP EVENT TRIGGER rehearsal_refuse_route_ddl;
DROP FUNCTION public.rehearsal_refuse_route_ddl();
SQL
  (cd "$new/packages/database"
   runuser -u rehearsal-migrator -- env DATABASE_URL="$baseline_url" \
     /usr/bin/node "$new/node_modules/prisma/build/index.js" migrate resolve --rolled-back 20261205200000_application_hosting
   runuser -u rehearsal-migrator -- env DATABASE_URL="$baseline_url" \
     /usr/bin/node "$new/node_modules/prisma/build/index.js" migrate deploy)
  package="$scratch/rotation-package"
  mkdir -m 0700 "$package"
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$scratch/rotation-fixture.key" 2>/dev/null
  openssl pkey -in "$scratch/rotation-fixture.key" -pubout -out "$package/signing.pub"
  openssl dgst -sha256 -sign "$scratch/rotation-fixture.key" -out "$package/application.sig" "$inputs/manifest.json"
  python3 -I "$tool/cloudpilot-release-verify.py" recovery-manifest "$tool" "$candidate" "$candidate" \
    >"$tool/recovery-toolkit.json"
  openssl dgst -sha256 -sign "$scratch/rotation-fixture.key" -out "$tool/recovery-toolkit.sig" "$tool/recovery-toolkit.json"
  rm -- "$scratch/rotation-fixture.key"
  python3 -I "$tool/cloudpilot-release-verify.py" rotation-context "$state" "$inputs" "$candidate" |
    python3 -I -c '
import hashlib
import json
from pathlib import Path
import runpy
import sys

tool, package = map(Path, sys.argv[1:])
verify = runpy.run_path(str(tool / "cloudpilot-release-verify.py"))
record = json.load(sys.stdin)
raw = (tool / "recovery-toolkit.json").read_bytes()
record.update(format="phase6-trust-rotation-v1", review_base_commit=verify["ROTATION_REVIEW_BASE"],
              reference="disposable-independent-approval", toolkit_commit=json.loads(raw)["toolkit_commit"],
              toolkit_manifest_sha256=hashlib.sha256(raw).hexdigest(),
              new_signer_sha256=hashlib.sha256((package / "signing.pub").read_bytes()).hexdigest())
print(json.dumps(record, sort_keys=True))
' "$tool" "$package" >"$package/authorization.json"
  sha256sum "$package/authorization.json" | cut -d ' ' -f1 >"$scratch/rotation.approval"
  echo "=== Disposable rotation package verification ==="
  find "$tool" -mindepth 1 -printf "%P\n" | sort
  python3 -I "$tool/cloudpilot-release-verify.py" rotation-check \
    "$state" "$inputs" "$candidate" "$tool" "$package" \
    "$(cat "$scratch/rotation.approval")"
  release authorize-trust-rotation
  release evidence-recover-migration
  release recover-migration
  grep -q '^phase6-rotated-v1 ' "$state/migration-verified"
  release evidence-resume
  release resume
  release smoke-target
fi
if [[ $scenario == nginx-failure ]]; then
  rm -- /etc/nginx/conf.d/cloudpilot-rehearsal-invalid.conf
  release smoke-original
  nginx -t
  [[ ! -e $production_evidence && ! -L $production_evidence ]]
  exit 0
fi
if [[ $scenario == cutover || $scenario == public-console ]]; then release smoke-target; fi
if [[ $scenario == public-console ]]; then
  python3 -I /usr/local/libexec/cloudpilot/console-access.py verify-live
  cmp "$scratch/public-access-pointer" <(readlink /etc/nginx/cloudpilot/console-access/current)
  # Only this disposable fixture opens its ingress marker for authentication tests.
  install -d -m 0755 /var/lib/cloudpilot-submission
  touch /var/lib/cloudpilot-submission/ingress.open
  python3 -I "$here/cloudpilot-console-access-rehearsal.py" "$new"
  rm -- /var/lib/cloudpilot-submission/ingress.open
  [[ $(curl -q --noproxy '*' --cacert /etc/letsencrypt/live/getcloudpilot.in/fullchain.pem \
    --resolve getcloudpilot.in:443:127.0.0.1 -s -X POST https://getcloudpilot.in/api/v1/projects -w '%{http_code}') == $'cloudpilot submission ingress sealed\n503' ]]
  systemctl stop nginx
  systemctl start nginx
  python3 -I /usr/local/libexec/cloudpilot/console-access.py verify-live
  cmp "$scratch/public-access-pointer" <(readlink /etc/nginx/cloudpilot/console-access/current)
fi
if [[ $scenario == startup-failure ]]; then rm -- /var/lib/cloudpilot-rehearsal-fail-start; fi
if [[ $scenario == gateway-failure ]]; then
  systemctl stop cloudpilot-worker.service
  systemd-tmpfiles --create /etc/tmpfiles.d/cloudpilot-hosting.conf
fi
if [[ $profile == phase6 && $scenario =~ ^(startup-failure|interrupted-cutover|stopped-worker|gateway-failure)$ ]]; then
  release evidence-resume
  release resume
  release smoke-target
fi
release evidence-rollback
release "rollback-$scenario"
if [[ $scenario == public-console ]]; then
  python3 -I /usr/local/libexec/cloudpilot/console-access.py verify-live
  cmp "$scratch/public-access-pointer" <(readlink /etc/nginx/cloudpilot/console-access/current)
  printf '%s\n' 'PASS: approved PUBLIC access persisted across release, cold service start and rollback'
fi
if [[ $scenario != migration-failure ]]; then release smoke-original; fi
[[ ! -e $production_evidence && ! -L $production_evidence ]]
printf 'Actual release runner scenario passed: %s\n' "$scenario"
