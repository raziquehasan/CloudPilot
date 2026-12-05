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
    [string]$Phase6Commit,
    [string]$RunId,
    [string]$StageDirectory,
    [string]$OfflineSigningKey,
    [string]$TrustedSigningKeySha256,
    [string]$OpenSsl = 'openssl'
)

$ErrorActionPreference = 'Stop'
$repository = 'raziquehasan/CloudPilot'
if ($Phase6Commit -and $Phase6Commit -cnotmatch '^[a-f0-9]{40}$') { throw 'Supply the full reviewed Phase 6 commit' }
$profileArguments = @()
if ($Phase6Commit) { $profileArguments = @('--phase6-commit', $Phase6Commit) }

function Invoke-Checked([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command exited with code $LASTEXITCODE" }
}

function Require-Input([string]$Value, [string]$Name, [string]$Pattern = '\S') {
    if ($Value -cnotmatch $Pattern) { throw "Supply a valid -$Name" }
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
        $workflowArguments = @('workflow', 'run', 'release-rehearsal.yml', '--repo', $repository, '--ref', $Ref,
            '-f', "recipient_certificate=$publicCertificate")
        if ($Phase6Commit) { $workflowArguments += @('-f', "phase6_commit=$Phase6Commit") }
        Invoke-Checked gh $workflowArguments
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
        $channel = if ($Phase6Commit) { "phase6-$Phase6Commit" } else { '7403edc' }
        Invoke-Checked gh @('run', 'download', $RunId, '--repo', $repository,
            '--name', "console-$channel-$RunId-$attempt", '--dir', $PrivateDirectory)
        $payload = Join-Path $PrivateDirectory 'cloudpilot-console.cms'
        if ((Get-FileHash -LiteralPath $payload -Algorithm SHA256).Hash -ine $EnvelopeSha256) { throw 'Encrypted bundle digest mismatch' }
        Write-Output $payload
    }
    'Stage' {
        Require-Input $StageDirectory 'StageDirectory'
        Require-Input $EnvelopeSha256 'EnvelopeSha256' '^[a-f0-9]{64}$'
        Require-Input $ToolkitCommit 'ToolkitCommit' '^[a-f0-9]{40}$'
        Require-Input $Envelope 'Envelope'
        Require-Input $TransportKey 'TransportKey'
        $stage = [IO.Path]::GetFullPath($StageDirectory)
        $key = (Resolve-Path -LiteralPath $TransportKey).Path
        if ([IO.Path]::GetDirectoryName($stage) -ne [IO.Path]::GetDirectoryName($key)) {
            throw 'Choose a new staging subdirectory alongside the transport key to inherit its private ACL'
        }
        $helper = Join-Path $PSScriptRoot 'cloudpilot-release-console-bundle.py'
        Invoke-Checked python (@('-I', $helper, 'stage', (Resolve-Path -LiteralPath $Envelope).Path,
            $key, $stage, $EnvelopeSha256, $ToolkitCommit, '--openssl', $OpenSsl) + $profileArguments)
    }
    'Sign' {
        Require-Input $StageDirectory 'StageDirectory'
        Require-Input $OfflineSigningKey 'OfflineSigningKey'
        Require-Input $TrustedSigningKeySha256 'TrustedSigningKeySha256' '^[a-f0-9]{64}$'
        $stage = (Resolve-Path -LiteralPath $StageDirectory).Path
        $receipt = Get-Content -LiteralPath (Join-Path $stage 'receipt.json') -Raw | ConvertFrom-Json
        $manifest = Join-Path $stage 'manifest.json'
        $signature = Join-Path $stage 'manifest.sig'
        $public = Join-Path $stage 'signing.pub'
        $releasePattern = '^7403edcf92e6aeb40fd39f9ea3f44d0d64864c8e-[1-9][0-9]*-[1-9][0-9]*$'
        if ($Phase6Commit) { $releasePattern = "^$Phase6Commit-[1-9][0-9]*-[1-9][0-9]*$" }
        if ($receipt.release -cnotmatch $releasePattern -or
            ($Phase6Commit -and ($receipt.application_commit -cne $Phase6Commit -or $receipt.toolkit_commit -cne $Phase6Commit)) -or
            (Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash -ine $receipt.sha256.'manifest.json' -or
            (Test-Path -LiteralPath $signature) -or (Test-Path -LiteralPath $public)) {
            throw 'Stage the reviewed release into a fresh directory before signing'
        }
        $publicProbe = New-TemporaryFile
        try {
            $key = (Resolve-Path -LiteralPath $OfflineSigningKey).Path
            Invoke-Checked $OpenSsl @('pkey', '-in', $key, '-pubout', '-out', $publicProbe.FullName)
            [IO.File]::WriteAllText($publicProbe.FullName, [IO.File]::ReadAllText($publicProbe.FullName).Replace("`r`n", "`n"))
            if ((Get-FileHash -LiteralPath $publicProbe.FullName -Algorithm SHA256).Hash -ine $TrustedSigningKeySha256) {
                throw 'The offline signing key does not match the trusted public digest'
            }
            Invoke-Checked $OpenSsl @('dgst', '-sha256', '-sign', $key, '-out', $signature, $manifest)
            Invoke-Checked $OpenSsl @('dgst', '-sha256', '-verify', $publicProbe.FullName, '-signature', $signature, $manifest)
            Copy-Item -LiteralPath $publicProbe.FullName -Destination $public
            [IO.File]::WriteAllText((Join-Path $stage 'signing.sha256'), $TrustedSigningKeySha256 + "`n")
            [IO.File]::WriteAllText((Join-Path $stage 'frontend-origin'), "https://getcloudpilot.in`n")
            [IO.File]::WriteAllText((Join-Path $stage 'console-release-id'), $receipt.release + "`n")
        } finally {
            Remove-Item -LiteralPath $publicProbe.FullName
        }
    }
}
