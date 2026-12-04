[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('NewRecipient', 'Request', 'Download', 'Stage', 'Sign')][string]$Action,
    [string]$Ref,
    [string]$PrivateDirectory,
    [string]$Certificate,
    [string]$TransportKey,
    [string]$Envelope,
    [string]$EnvelopeSha256,
    [string]$ToolkitCommit,
    [string]$RunId,
    [string]$Distribution,
    [string]$StageDirectory,
    [string]$OfflineSigningKey,
    [string]$TrustedSigningKeySha256,
    [string]$OpenSsl = 'openssl'
)

$ErrorActionPreference = 'Stop'
$repository = 'raziquehasan/CloudPilot'

function Invoke-Checked([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command exited with code $LASTEXITCODE" }
}

function Require-Input([string]$Value, [string]$Name, [string]$Pattern = '\S') {
    if ($Value -cnotmatch $Pattern) { throw "Supply a valid -$Name" }
}

function Convert-ToLinuxPath([string]$PathValue) {
    $resolved = (Resolve-Path -LiteralPath $PathValue).Path
    Invoke-Checked wsl @('-d', $Distribution, '--exec', 'wslpath', '-a', $resolved)
}

switch ($Action) {
    'NewRecipient' {
        Require-Input $PrivateDirectory 'PrivateDirectory'
        $target = [IO.Path]::GetFullPath($PrivateDirectory)
        if (Test-Path -LiteralPath $target) { throw 'Choose a new operator-owned directory outside the checkout' }
        $checkout = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
        if ($target.StartsWith($checkout + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Keep the transport key outside the checkout'
        }
        $parent = [IO.Path]::GetDirectoryName($target)
        $parentItem = Get-Item -LiteralPath $parent
        if ($parentItem.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Use a real private directory' }
        $directory = New-Item -ItemType Directory -Path $target
        $acl = Get-Acl -LiteralPath $directory.FullName
        $acl.SetAccessRuleProtection($true, $false)
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.SetAccessRule($rule)
        Set-Acl -LiteralPath $directory.FullName -AclObject $acl
        Invoke-Checked $OpenSsl @('req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '7',
            '-subj', '/CN=CloudPilot Release Transport', '-keyout', (Join-Path $target 'transport.key'),
            '-out', (Join-Path $target 'transport.pem'))
        Write-Output (Join-Path $target 'transport.pem')
    }
    'Request' {
        Require-Input $Ref 'Ref' '^[A-Za-z0-9._/-]+$'
        Require-Input $Certificate 'Certificate'
        $certificateFile = (Resolve-Path -LiteralPath $Certificate).Path
        Invoke-Checked $OpenSsl @('x509', '-in', $certificateFile, '-noout', '-checkend', '0')
        $publicCertificate = [Convert]::ToBase64String([IO.File]::ReadAllBytes($certificateFile))
        Invoke-Checked gh @('workflow', 'run', 'release-rehearsal.yml', '--repo', $repository, '--ref', $Ref,
            '-f', "recipient_certificate=$publicCertificate")
    }
    'Download' {
        Require-Input $RunId 'RunId' '^[1-9][0-9]*$'
        Require-Input $ToolkitCommit 'ToolkitCommit' '^[a-f0-9]{40}$'
        Require-Input $EnvelopeSha256 'EnvelopeSha256' '^[a-f0-9]{64}$'
        Require-Input $PrivateDirectory 'PrivateDirectory'
        $run = Invoke-Checked gh @('run', 'view', $RunId, '--repo', $repository,
            '--json', 'name,headSha,event,conclusion') | ConvertFrom-Json
        if ($run.name -ne 'Full-stack release rehearsal' -or $run.event -ne 'workflow_dispatch' -or
            $run.conclusion -ne 'success' -or $run.headSha -cne $ToolkitCommit) { throw 'Build run does not match the approved toolkit' }
        if (Test-Path -LiteralPath (Join-Path $PrivateDirectory 'cloudpilot-console.cms')) { throw 'Use a fresh download directory' }
        $attempt = Invoke-Checked gh @('api', "repos/$repository/actions/runs/$RunId", '--jq', '.run_attempt')
        Invoke-Checked gh @('run', 'download', $RunId, '--repo', $repository,
            '--name', "console-33ace87-$RunId-$attempt", '--dir', $PrivateDirectory)
        $payload = Join-Path $PrivateDirectory 'cloudpilot-console.cms'
        if ((Get-FileHash -LiteralPath $payload -Algorithm SHA256).Hash -ine $EnvelopeSha256) { throw 'Encrypted bundle digest mismatch' }
        Write-Output $payload
    }
    'Stage' {
        Require-Input $Distribution 'Distribution'
        Require-Input $StageDirectory 'StageDirectory' '^/home/[A-Za-z0-9._-]+/[A-Za-z0-9._/-]+$'
        Require-Input $EnvelopeSha256 'EnvelopeSha256' '^[a-f0-9]{64}$'
        Require-Input $ToolkitCommit 'ToolkitCommit' '^[a-f0-9]{40}$'
        Require-Input $Envelope 'Envelope'
        Require-Input $TransportKey 'TransportKey'
        if ($StageDirectory.Split('/') -contains '..') { throw 'Use a dedicated Linux filesystem directory' }
        $helper = Convert-ToLinuxPath (Join-Path $PSScriptRoot 'cloudpilot-release-console-bundle.py')
        Invoke-Checked wsl @('-d', $Distribution, '--exec', 'python3', '-I', $helper, 'stage',
            (Convert-ToLinuxPath $Envelope), (Convert-ToLinuxPath $TransportKey), $StageDirectory, $EnvelopeSha256, $ToolkitCommit)
    }
    'Sign' {
        Require-Input $Distribution 'Distribution'
        Require-Input $StageDirectory 'StageDirectory' '^/home/[A-Za-z0-9._-]+/[A-Za-z0-9._/-]+$'
        Require-Input $OfflineSigningKey 'OfflineSigningKey' '^/'
        Require-Input $TrustedSigningKeySha256 'TrustedSigningKeySha256' '^[a-f0-9]{64}$'
        if ($StageDirectory.Split('/') -contains '..') { throw 'Use the private staged Linux directory' }
        $sign = @'
set -eu
umask 077
directory=$1 key=$2 trusted=$3
test "$(realpath -- "$directory")" = "$directory"
test "$(stat -c '%u:%a' -- "$directory")" = "$(id -u):700"
test -f "$directory/manifest.json" && test ! -L "$directory/manifest.json"
test ! -e "$directory/manifest.sig" && test ! -e "$directory/signing.pub"
public=$(mktemp)
trap 'rm -f -- "$public"' EXIT
openssl pkey -in "$key" -pubout -out "$public"
test "$(sha256sum "$public" | cut -d ' ' -f1)" = "$trusted"
install -m 0600 "$public" "$directory/signing.pub"
openssl dgst -sha256 -sign "$key" -out "$directory/manifest.sig" "$directory/manifest.json"
openssl dgst -sha256 -verify "$public" -signature "$directory/manifest.sig" "$directory/manifest.json"
printf '%s\n' "$trusted" > "$directory/signing.sha256"
printf '%s\n' https://getcloudpilot.in > "$directory/frontend-origin"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["release"])' "$directory/receipt.json" > "$directory/console-release-id"
'@
        $localScript = New-TemporaryFile
        try {
            [IO.File]::WriteAllText($localScript.FullName, $sign.Replace("`r", ''))
            Invoke-Checked wsl @('-d', $Distribution, '--exec', 'bash', (Convert-ToLinuxPath $localScript.FullName),
                $StageDirectory, $OfflineSigningKey, $TrustedSigningKeySha256)
        } finally {
            Remove-Item -LiteralPath $localScript.FullName
        }
    }
}
