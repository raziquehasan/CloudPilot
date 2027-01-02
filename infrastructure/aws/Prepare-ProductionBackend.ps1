#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $ConfigPath,
    [ValidateSet('Boot', 'Verify', 'Enroll', 'Stage')] [string] $Action = 'Verify',
    [string] $ActionApproval,
    [switch] $StartStoppedInstances,
    [string] $InstanceStartApproval
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$Action = (Get-Culture).TextInfo.ToTitleCase($Action.ToLowerInvariant())
$config = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json -AsHashtable
$reference = '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'
$digest = '^[0-9a-f]{64}$'
$remotePath = '^/(?:[A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+$'
$controlId = $config.ControlInstanceId
$executionId = $config.ExecutionInstanceId
$region = $config.AwsRegion
$release = $config.ReleaseCommit
$files = @('cloudpilot-backend-handoff.py', 'cloudpilot-backend-release.py', 'cloudpilot-release-verify.py',
    'submission-backend.nginx.conf', 'cloudpilot-release-evidence.py', 'cloudpilot-release-migrate.py')
$needsRelease = $Action -ne 'Boot'
$changesHost = $Action -in @('Enroll', 'Stage')

function Require($Condition, [string] $Message) {
    if (!$Condition) { throw "NO-GO [$Message]" }
}

function Invoke-Native([string] $Program, [string[]] $Arguments) {
    $output = & $Program @Arguments
    Require ($LASTEXITCODE -eq 0) "$Program command failed"
    return $output
}

function Invoke-Aws([string[]] $Arguments) {
    $json = Invoke-Native 'aws.exe' (@('--profile', 'default', '--region', $region, '--no-cli-pager') + $Arguments)
    if ($json) { return ($json -join "`n") | ConvertFrom-Json -AsHashtable }
}

function Invoke-Node([string] $Target, [string] $Alias, [string] $Body, [string[]] $Arguments) {
    # Only reviewed paths, pins and references are passed. Configuration/credentials stay on their hosts.
    $payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Body.Replace("`r", '')))
    foreach ($argument in $Arguments) {
        Require ($argument -match '^[A-Za-z0-9/._:-]+$') 'unsafe SSH argument'
    }
    $command = "set -o pipefail && /usr/bin/printf %s '$payload' | /usr/bin/base64 -d | sudo -n /bin/bash -s -- " +
        ($Arguments -join ' ')
    Invoke-Native 'ssh.exe' @('-F', $config.SshConfig, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
        '-o', 'StrictHostKeyChecking=yes', '-o', "UserKnownHostsFile=$($config.KnownHosts)",
        '-o', 'GlobalKnownHostsFile=none', '-o', "HostKeyAlias=$Alias", $Target, $command)
}

if ($needsRelease) {
    Require ($release -cmatch '^[0-9a-f]{40}$' -and $config.ReleaseId -cmatch "^$release-[0-9]+-[0-9]+$") 'invalid release identity'
    Require ($config.PriorCommit -cmatch '^[0-9a-f]{40}$' -and $config.PriorCommit -cne $release) 'invalid running backend commit'
}
Require ($config.AwsAccountId -cmatch '^[0-9]{12}$' -and $region -cmatch '^[a-z]{2}(?:-[a-z]+)+-[0-9]+$') 'invalid AWS account or region pin'
Require ($controlId -cmatch '^i-[0-9a-f]{17}$' -and $executionId -cmatch '^i-[0-9a-f]{17}$' -and
    $controlId -cne $executionId) 'two distinct existing instance IDs required'
foreach ($role in @('Control', 'Execution')) {
    Require ($config["${role}InstanceType"] -cmatch '^[a-z0-9-]+\.[a-z0-9]+$') "invalid $role instance type"
    Require ($config["${role}PrivateIp"] -match '^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$') "invalid $role private address"
}
$digestKeys = @('ExecutionMachineSha256', 'PriorContainer', 'RollbackContainer', 'BaseUnitSha256', 'SocketDropinSha256')
$pathKeys = @('BackupPath')
if ($needsRelease) {
    Require ($config.TrustEvidenceReference -match $reference) 'independently authenticated signer evidence required'
    $digestKeys += @('SignerSha256', 'ManifestSha256', 'ToolkitArchiveSha256', 'BackendReceiptSha256',
        'PriorReceiptSha256', 'BackupSha256')
    if ($config.PriorSignerSha256) {
        # Retired-signer pin for the running prior backend's receipt. Required
        # only for a trust rotation; omit when the prior receipt uses the
        # active signer. The matching public PEM must be staged as
        # prior-signing.pub inside ExecutionInputs.
        $digestKeys += 'PriorSignerSha256'
    }
    $pathKeys += @('ReleaseStage', 'Materialized', 'ControlTrustKey', 'MigrationConfig', 'ExecutionInputs', 'StageBundle', 'ProxyPath')
    Require ($config.ProxyPath -match '^/etc/nginx/(?:conf\.d|sites-available)/[A-Za-z0-9_.-]+$') 'unexpected Nginx config path'
    foreach ($file in $files) {
        Require ($config.ToolkitSha256[$file] -cmatch $digest) "missing approved digest for $file"
    }
} elseif ($config.BackupSha256) {
    $digestKeys += 'BackupSha256'
}
foreach ($key in $digestKeys) {
    Require ($config[$key] -cmatch $digest) "invalid $key"
}
Require ($config.PriorContainer -cne $config.RollbackContainer) 'identical production and rollback containers'
foreach ($key in $pathKeys) {
    Require ($config[$key] -match $remotePath -and $config[$key] -notmatch '(?:^|/)\.{1,2}(?:/|$)') "unsafe $key"
}
foreach ($key in @('ControlSsh', 'ExecutionSsh')) {
    Require ($config[$key] -match '^[A-Za-z0-9][A-Za-z0-9_.@-]*$') "unsafe $key"
}
foreach ($key in @('SshConfig', 'KnownHosts')) {
    Require (Test-Path -LiteralPath $config[$key] -PathType Leaf) "missing pinned $key"
}
if ($changesHost) {
    Require ($ActionApproval -match $reference) 'specific enrollment or staging approval required'
    Require ($config.BarrierEvidenceReference -match $reference) 'fresh signed barrier evidence reference required'
    Require ([string]$config.BarrierEpoch -match '^[0-9]{1,18}$') 'approved closed epoch required'
}
if ($StartStoppedInstances) {
    Require (!$changesHost -and $InstanceStartApproval -match $reference) 'instance start requires a separate Boot or Verify invocation and approval'
}
if ($Action -eq 'Enroll') {
    Require ($config.PreviousProxySha256 -cmatch $digest) 'the loaded proxy config must have an approved baseline'
}

if ($StartStoppedInstances) { "Instance start approval $InstanceStartApproval" }
if ($changesHost) { "$Action approval $ActionApproval" }
if ($needsRelease) { "Release $($config.ReleaseId) | signer evidence $($config.TrustEvidenceReference)" }
$identity = Invoke-Aws @('sts', 'get-caller-identity', '--output', 'json')
Require ($identity.Account -ceq $config.AwsAccountId) 'unexpected AWS account'
$instances = @(Invoke-Aws @('ec2', 'describe-instances', '--instance-ids', $controlId, $executionId, '--query',
    'Reservations[].Instances[].{Id:InstanceId,State:State.Name,Type:InstanceType,PrivateIp:PrivateIpAddress}', '--output', 'json'))
$control = @($instances | Where-Object Id -CEQ $controlId)
$execution = @($instances | Where-Object Id -CEQ $executionId)
Require ($control.Count -eq 1 -and $execution.Count -eq 1 -and $instances.Count -eq 2) 'unexpected instance inventory'
Require ($control[0].Type -ceq $config.ControlInstanceType -and $control[0].PrivateIp -ceq $config.ControlPrivateIp -and
    $execution[0].Type -ceq $config.ExecutionInstanceType -and
    $execution[0].PrivateIp -ceq $config.ExecutionPrivateIp) 'instance shape or private address drift'
if ($StartStoppedInstances) {
    Require (@($instances | Where-Object State -CNE 'stopped').Count -eq 0) 'start approval covers two stopped instances'
    $null = Invoke-Aws @('ec2', 'start-instances', '--instance-ids', $controlId, $executionId, '--output', 'json')
    $null = Invoke-Aws @('ec2', 'wait', 'instance-running', '--instance-ids', $controlId, $executionId)
} else {
    Require (@($instances | Where-Object State -CNE 'running').Count -eq 0) 'instances require a separately approved start'
}
$null = Invoke-Aws @('ec2', 'wait', 'instance-status-ok', '--instance-ids', $controlId, $executionId)
$status = @(Invoke-Aws @('ec2', 'describe-instance-status', '--instance-ids', $controlId, $executionId, '--query',
    'InstanceStatuses[].{Id:InstanceId,State:InstanceState.Name,Instance:InstanceStatus.Status,System:SystemStatus.Status}', '--output', 'json'))
Require ($status.Count -eq 2 -and @($status | Where-Object {
    $_.Id -cnotin @($controlId, $executionId) -or $_.State -cne 'running' -or $_.Instance -cne 'ok' -or $_.System -cne 'ok'
}).Count -eq 0) 'AWS instance or system status is unhealthy'

$controlCheck = @'
set -euo pipefail
umask 077
action=$1 release=$2 release_id=$3 stage=$4 tree=$5 key=$6 signer=$7 manifest=$8
migration=$9 backup=${10} backup_sha=${11} epoch=${12} toolkit_sha=${13} private_ip=${14}
shift 14
check_file() {
  local mode
  [[ -f "$2" && ! -L "$2" && $(stat -c '%u' -- "$2") == 0 ]]
  mode=$(stat -c '%a' -- "$2")
  (( (8#$mode & 022) == 0 ))
  [[ $(sha256sum -- "$2" | cut -d' ' -f1) == "$1" ]]
}
hostname -I | tr ' ' '\n' | grep -Fxq -- "$private_ip"
for unit in cloudpilot-api cloudpilot-web cloudpilot-worker cloudpilot-execution-tunnel; do
  systemctl is-active --quiet "$unit.service"
done
python3 -I - "$(systemctl show -p MainPID --value cloudpilot-api.service)" \
  "$(systemctl show -p MainPID --value cloudpilot-worker.service)" <<'PY'
import pathlib
import sys
for pid in sys.argv[1:]:
    assert pid.isdecimal() and int(pid) > 1
    entries = pathlib.Path('/proc', pid, 'environ').read_bytes().split(b'\0')
    assert [part for part in entries if part.startswith(b'AUTO_RECOVERY_ENABLED=')] == [b'AUTO_RECOVERY_ENABLED=false']
PY
if [[ $action == Boot ]]; then
  [[ -f "$backup" && ! -L "$backup" && -s "$backup" && $(stat -c '%u' -- "$backup") == 0 ]]
  if [[ $backup_sha == unused ]]; then
    echo RETAINED_BACKUP_CHECKSUM_REVIEW_REQUIRED
  else
    check_file "$backup_sha" "$backup"
    echo RETAINED_BACKUP_CHECKSUM_PASSED
  fi
  echo CONTROL_BOOT_BASELINE_PASSED
  exit 0
fi
tool="$tree/toolkit/infrastructure/aws"
for name in cloudpilot-backend-handoff.py cloudpilot-backend-release.py cloudpilot-release-verify.py \
  submission-backend.nginx.conf cloudpilot-release-evidence.py cloudpilot-release-migrate.py; do
  check_file "$1" "$tool/$name"
  shift
done
check_file "$signer" "$key"
check_file "$manifest" "$stage/manifest.json"
check_file "$toolkit_sha" "$stage/toolkit.tar.gz"
check_file "$backup_sha" "$backup"
[[ $(git -C "$tree/application" rev-parse --verify HEAD) == "$release" ]]
python3 -I "$tool/cloudpilot-release-verify.py" verify "$tree/application" \
  "$stage/manifest.json" "$stage/manifest.sig" "$key" "$signer" --immutable --console-release-id "$release_id" >/dev/null
if [[ $action != Verify ]]; then
  # The existing approved observer reads the pinned DB/Redis, tunnel, sealed dispatch and workload state.
  python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$release" deploy check-submission-barrier
  python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$release" deploy check-retained-runtimes
  python3 -I "$tool/cloudpilot-release-migrate.py" baseline "$tree/application" "$migration" --phase6
  [[ $(jq -er '.admission_epoch' "$migration" 2>/dev/null) == "$epoch" ]]
  python3 -I - "$tool/cloudpilot-release-migrate.py" "$migration" <<'PY'
import pathlib
import runpy
import sys
try:
    module = runpy.run_path(sys.argv[1])
    target, _ = module["config"](pathlib.Path(sys.argv[2]), phase6=True)
    rows = module["postgres"](target, f"""
      SELECT CASE WHEN to_regclass('public.projects') IS NULL THEN 'NOT_APPLICABLE'
        WHEN has_column_privilege('{target["api_db_role"]}', 'public.projects', 'id', 'UPDATE')
         AND has_column_privilege('{target["worker_db_role"]}', 'public.projects', 'id', 'UPDATE')
        THEN 'PRESENT'
        WHEN has_column_privilege(current_user, 'public.projects', 'id', 'UPDATE WITH GRANT OPTION')
        THEN 'EXECUTOR_CAN_GRANT' ELSE 'CUTOVER_REVIEW_REQUIRED' END;
    """)
    assert len(rows) == 1 and rows[0] in {"NOT_APPLICABLE", "PRESENT", "EXECUTOR_CAN_GRANT",
                                         "CUTOVER_REVIEW_REQUIRED"}
    print("PROJECT_LOCK_PRIVILEGES=" + rows[0])
except Exception:
    raise SystemExit("NO-GO [project lock grant authority check failed]") from None
PY
fi
echo CONTROL_CHECKS_PASSED
'@

$executionCheck = @'
set -euo pipefail
umask 077
action=$1 candidate=$2 prior=$3 rollback=$4 machine=$5 base_sha=$6 socket_sha=$7
source=$8 signer=$9 bundle=${10} receipt=${11} proxy=${12} old_proxy=${13} barrier=${14} epoch=${15}
prior_commit=${16} prior_receipt=${17} private_ip=${18} prior_signer=${19}
shift 19
tools=/usr/local/libexec/cloudpilot/backend-handoff
trust=/etc/cloudpilot/backend-handoff-trust
state=/var/lib/cloudpilot-backend-handoff
unit=cloudpilot-execution-backend-sealed.service
check_file() {
  local mode
  [[ -f "$2" && ! -L "$2" && $(stat -c '%u' -- "$2") == 0 ]]
  mode=$(stat -c '%a' -- "$2")
  (( (8#$mode & 022) == 0 ))
  [[ $(sha256sum -- "$2" | cut -d' ' -f1) == "$1" ]]
}
hostname -I | tr ' ' '\n' | grep -Fxq -- "$private_ip"
[[ $(tr -d '\r\n' </etc/machine-id | sha256sum | cut -d' ' -f1) == "$machine" ]]
check_file "$base_sha" "/etc/systemd/system/$unit"
check_file "$socket_sha" "/etc/systemd/system/$unit.d/10-socket-readiness.conf"
systemctl is-active --quiet "$unit"
engine=(/usr/bin/docker --host unix:///var/run/docker.sock)
[[ $("${engine[@]}" container inspect --format '{{.Id}} {{.State.Status}} {{.HostConfig.RestartPolicy.Name}}' "$prior") == "$prior running no" ]]
[[ $("${engine[@]}" container inspect --format '{{.Id}} {{.State.Status}} {{.HostConfig.RestartPolicy.Name}}' "$rollback") == "$rollback exited no" ]]
echo EXECUTION_BASELINE_PASSED
[[ $action != Verify && $action != Boot ]] || exit 0

[[ $(stat -c '%u:%a' -- "$source") == 0:700 && -d "$source" && ! -L "$source" ]]
check_file "$signer" "$source/signing.pub"
# The running prior backend may carry a receipt issued under the retired
# signer. Its public key travels in the reviewed inputs as prior-signing.pub
# and must hash to the independently pinned PriorSignerSha256.
if [[ $prior_signer == unused ]]; then
  prior_pin=$signer
  prior_key="$source/signing.pub"
else
  prior_pin=$prior_signer
  prior_key="$source/prior-signing.pub"
  check_file "$prior_pin" "$prior_key"
fi
files=(cloudpilot-backend-handoff.py cloudpilot-backend-release.py cloudpilot-release-verify.py)
for i in "${!files[@]}"; do
  check_file "${@:i+1:1}" "$source/${files[$i]}"
done
check_file "$4" "$source/submission-backend.nginx.conf"
check_file "$prior_receipt" "$source/prior.json"
python3 -I "$source/cloudpilot-backend-release.py" verify "$prior_commit" "$source/prior.json" \
  "$source/prior.sig" "$prior_key" "$prior_pin" --container "$prior" >/dev/null
python3 -I "$source/cloudpilot-backend-handoff.py" stage --help >/dev/null
[[ ! -e /var/lib/cloudpilot-submission/dispatch.open && ! -L /var/lib/cloudpilot-submission/dispatch.open
   && ! -e /var/lib/cloudpilot-submission/backend-handoff.blocked && ! -L /var/lib/cloudpilot-submission/backend-handoff.blocked ]]

if [[ $action == Enroll ]]; then
  [[ ! -L "$state" ]]
  if [[ -e "$state" ]]; then [[ -d "$state" && $(stat -c '%u:%a' -- "$state") == 0:700 ]]; fi
  install -d -o root -g root -m 0700 -- "$state"
  [[ ! -L "$state/lock" ]]
  exec 9>>"$state/lock"
  [[ -f "$state/lock" && $(stat -c '%u:%a:%h' -- "$state/lock") == 0:600:1 ]]
  flock -n 9
  [[ ! -e "$state/state.json" && ! -L "$state/state.json" ]]
  for dir in "$tools" "$trust"; do
    [[ ! -L "$dir" ]]
    if [[ -e "$dir" ]]; then [[ -d "$dir" && $(stat -c '%u:%a' -- "$dir") == 0:755 ]]; fi
    install -d -o root -g root -m 0755 -- "$dir"
  done
  install_once() {
    local pending
    if [[ -e "$3" || -L "$3" ]]; then
      check_file "$1" "$3"
    else
      pending=$(mktemp --tmpdir="$(dirname -- "$3")" .cloudpilot-enrollment.XXXXXXXX)
      install -T -o root -g root -m 0644 -- "$2" "$pending"
      check_file "$1" "$pending"
      mv -T -- "$pending" "$3"
    fi
    [[ $(stat -c '%u:%a' -- "$3") == 0:644 ]]
  }
  for i in "${!files[@]}"; do
    install_once "${@:i+1:1}" "$source/${files[$i]}" "$tools/${files[$i]}"
  done
  install_once "$signer" "$source/signing.pub" "$trust/signing.pub"
  if [[ $prior_signer != unused && $prior_signer != "$signer" ]]; then
    install -d -o root -g root -m 0755 -- "$trust/historical"
    install_once "$prior_signer" "$source/prior-signing.pub" "$trust/historical/$prior_signer.pub"
  fi
  if [[ ! -e "$trust/signing.sha256" && ! -L "$trust/signing.sha256" ]]; then
    pinfile=$(mktemp --tmpdir="$trust" .pin.XXXXXXXX)
    printf '%s\n' "$signer" >"$pinfile"
    mv -T -- "$pinfile" "$trust/signing.sha256"
  fi
  [[ ! -L "$trust/signing.sha256" && $(stat -c '%u:%a' -- "$trust/signing.sha256") == 0:600
     && $(cat "$trust/signing.sha256") == "$signer" ]]

  # The operator pins the single currently loaded dispatch include. Never replace an unrelated vhost.
  [[ -f "$proxy" && ! -L "$proxy" && $(stat -c '%u:%a' -- "$proxy") == 0:644 ]]
  nginx -T 2>/dev/null | awk -v direct="# configuration file $proxy:" \
    -v enabled="# configuration file /etc/nginx/sites-enabled/${proxy##*/}:" \
    '$0 == direct || $0 == enabled { seen=1 } END { exit !seen }'
  if [[ $proxy == /etc/nginx/sites-available/* ]]; then
    [[ $(readlink -f "/etc/nginx/sites-enabled/${proxy##*/}") == "$proxy" ]]
  fi
  rendered=$(mktemp)
  trap 'rm -f -- "$rendered"' EXIT
  sed -e 's/@PRIVATE_ADDRESS@/127.0.0.1/g' -e 's/@DISPATCH_PORT@/18094/g' -e 's/@UPSTREAM_PORT@/18090/g' \
    "$source/submission-backend.nginx.conf" >"$rendered"
  saved="$source/proxy-before-enrollment"
  if cmp -s -- "$rendered" "$proxy" &&
     python3 -I "$tools/cloudpilot-backend-handoff.py" observe-staging "$prior" "$rollback" 2>/dev/null; then
    exit 0
  fi
  if ! cmp -s -- "$rendered" "$proxy"; then
    check_file "$old_proxy" "$proxy"
    install_once "$old_proxy" "$proxy" "$saved"
    pending=$(mktemp --tmpdir="$(dirname -- "$proxy")" .cloudpilot-proxy.XXXXXXXX)
    install -T -o root -g root -m 0644 -- "$rendered" "$pending"
    mv -T -- "$pending" "$proxy"
  fi
  check_file "$old_proxy" "$saved"
  if ! nginx -t -q || ! systemctl reload nginx ||
     ! python3 -I "$tools/cloudpilot-backend-handoff.py" observe-staging "$prior" "$rollback"; then
    pending=$(mktemp --tmpdir="$(dirname -- "$proxy")" .cloudpilot-proxy.XXXXXXXX)
    install -T -o root -g root -m 0644 -- "$saved" "$pending"
    mv -T -- "$pending" "$proxy"
    nginx -t -q && systemctl reload nginx
    exit 1
  fi
  exit 0
fi

for i in "${!files[@]}"; do
  check_file "${@:i+1:1}" "$tools/${files[$i]}"
done
check_file "$signer" "$trust/signing.pub"
if [[ $prior_signer != unused && $prior_signer != "$signer" ]]; then
  # Receipt verification for the running prior backend depends on this pin.
  check_file "$prior_signer" "$trust/historical/$prior_signer.pub"
fi
check_file "$receipt" "$bundle/candidate.json"
check_file "$prior_receipt" "$bundle/prior.json"
# Authenticate the host-bound staging authorization before any registry access.
python3 -I - "$tools/cloudpilot-backend-handoff.py" "$bundle" "$trust" "$machine" "$candidate" "$barrier" "$prior" "$rollback" "$epoch" <<'PY'
import pathlib
import runpy
import sys
import time
try:
    program, bundle, trust, host, candidate, barrier, prior, rollback, epoch = sys.argv[1:]
    tools = runpy.run_path(program)
    doc, _ = tools["authorize_staging"](pathlib.Path(bundle), pathlib.Path(trust), host, int(time.time()))
    scope = doc["scope"]
    assert scope["candidate"]["commit"] == candidate and doc["barrier"]["reference"] == barrier
    assert doc["barrier"]["epoch"] == int(epoch)
    assert scope["prior"]["container"] == prior and scope["rollback"] == rollback
except Exception:
    raise SystemExit("NO-GO [invalid candidate staging authorization]") from None
PY
verifier="$tools/cloudpilot-backend-release.py"
image=$(python3 -I "$verifier" verify "$candidate" "$bundle/candidate.json" "$bundle/candidate.sig" \
  "$trust/signing.pub" "$signer" --reference-only)
if ! "${engine[@]}" image inspect --platform linux/amd64 "$image" >/dev/null 2>&1; then
  "${engine[@]}" pull --platform linux/amd64 "$image" >/dev/null 2>&1 || { echo 'NO-GO [approved digest pull failed]' >&2; exit 1; }
fi
python3 -I "$tools/cloudpilot-backend-handoff.py" stage "$bundle"
'@

$pins = if ($needsRelease) { @($files | ForEach-Object { $config.ToolkitSha256[$_] }) } else { @() }
$epoch = if ($changesHost) { [string]$config.BarrierEpoch } else { 'unused' }
$barrierRef = if ($changesHost) { $config.BarrierEvidenceReference } else { 'unused' }
$backupPin = if ($config.BackupSha256) { $config.BackupSha256 } else { 'unused' }
if (!$needsRelease) {
    Invoke-Node $config.ControlSsh 'cloudpilot-control' $controlCheck @(
        'Boot', 'unused', 'unused', 'unused', 'unused', 'unused', 'unused', 'unused', 'unused',
        $config.BackupPath, $backupPin, 'unused', 'unused', $config.ControlPrivateIp)
    Invoke-Node $config.ExecutionSsh 'cloudpilot-execution' $executionCheck @(
        'Boot', 'unused', $config.PriorContainer, $config.RollbackContainer, $config.ExecutionMachineSha256,
        $config.BaseUnitSha256, $config.SocketDropinSha256, 'unused', 'unused', 'unused', 'unused',
        'unused', 'unused', 'unused', 'unused', 'unused', 'unused', $config.ExecutionPrivateIp, 'unused')
    return
}
$controlArgs = @($Action, $release, $config.ReleaseId, $config.ReleaseStage, $config.Materialized, $config.ControlTrustKey,
    $config.SignerSha256, $config.ManifestSha256, $config.MigrationConfig, $config.BackupPath, $config.BackupSha256,
    $epoch, $config.ToolkitArchiveSha256, $config.ControlPrivateIp) + $pins
$proxyPin = if ($Action -eq 'Enroll') { $config.PreviousProxySha256 } else { 'unused' }
$priorSigner = if ($config.PriorSignerSha256) { $config.PriorSignerSha256 } else { 'unused' }
$executionArgs = @($Action, $release, $config.PriorContainer, $config.RollbackContainer, $config.ExecutionMachineSha256,
    $config.BaseUnitSha256, $config.SocketDropinSha256, $config.ExecutionInputs, $config.SignerSha256,
    $config.StageBundle, $config.BackendReceiptSha256, $config.ProxyPath, $proxyPin, $barrierRef, $epoch,
    $config.PriorCommit, $config.PriorReceiptSha256, $config.ExecutionPrivateIp, $priorSigner) + $pins

Invoke-Node $config.ControlSsh 'cloudpilot-control' $controlCheck $controlArgs
Invoke-Node $config.ExecutionSsh 'cloudpilot-execution' $executionCheck $executionArgs
