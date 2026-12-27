#requires -Version 5.1
# Windows: run once. Back up the encrypted keystore and password separately.
[CmdletBinding()]
param(
    [string] $OutputDirectory = (Join-Path $PSScriptRoot '..\..\private-signing'),
    [Security.SecureString] $Password
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$keytool = (Get-Command keytool.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath.TrimEnd('\')
$directory = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory).TrimEnd('\')
if ($directory -eq $project -or $directory.StartsWith($project + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Choose a new private folder outside the HydroVocab project.'
}
if (Test-Path -LiteralPath $directory) {
    throw 'Output directory already exists. Refusing to replace any signing material.'
}
$parent = Get-Item -LiteralPath (Split-Path -Parent $directory)
if (!$parent.PSIsContainer -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Use an existing local parent folder without directory links.'
}

function Get-HydroPasswordText([Security.SecureString] $Value) {
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Value)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

$created = $false
$plain = $null
$confirm = $null
$envName = 'HYDROVOCAB_KEY_' + [Guid]::NewGuid().ToString('N')
try {
    if ($null -eq $Password) {
        $Password = Read-Host 'New signing password (16-128 printable ASCII characters, no spaces)' -AsSecureString
        $confirm = Read-Host 'Repeat signing password' -AsSecureString
    }
    $plain = Get-HydroPasswordText $Password
    if ($plain -cnotmatch '^[!-~]{16,128}$') { throw 'Invalid password length or character.' }
    if ($null -ne $confirm -and $plain -cne (Get-HydroPasswordText $confirm)) {
        throw 'Passwords do not match.'
    }

    # No -Force: a concurrent attempt must fail before changing any permissions.
    $null = New-Item -ItemType Directory -Path $directory -ErrorAction Stop
    $created = $true
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = Get-Acl -LiteralPath $directory
    $acl.SetAccessRuleProtection($true, $false)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        $sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $directory -AclObject $acl

    $store = Join-Path $directory 'HydroVocab-release.p12'
    $encoded = Join-Path $directory 'HydroVocab-release.keystore.base64'
    $keyAlias = 'hydrovocab'
    [Environment]::SetEnvironmentVariable($envName, $plain, 'Process')
    & $keytool -genkeypair -storetype PKCS12 -keystore $store -alias $keyAlias `
        -keyalg RSA -keysize 3072 -sigalg SHA256withRSA -validity 15000 `
        -dname 'CN=HydroVocab' -storepass:env $envName -keypass:env $envName -noprompt
    if ($LASTEXITCODE -ne 0) { throw 'keytool generation failed.' }
    & $keytool -list -keystore $store -storetype PKCS12 -alias $keyAlias -storepass:env $envName
    if ($LASTEXITCODE -ne 0) { throw 'Keystore verification failed.' }
    $bytes = [IO.File]::ReadAllBytes($store)
    $text = [Convert]::ToBase64String($bytes)
    $stream = [IO.File]::Open($encoded, 'CreateNew', 'Write', 'None')
    try {
        $ascii = [Text.Encoding]::ASCII.GetBytes($text)
        $stream.Write($ascii, 0, $ascii.Length)
    } finally { $stream.Dispose() }
    Write-Host "Keystore: $store"
    Write-Host "ANDROID_KEYSTORE_BASE64: use the contents of $encoded"
    Write-Host "ANDROID_KEY_ALIAS: $keyAlias"
    Write-Host 'ANDROID_KEYSTORE_PASSWORD and ANDROID_KEY_PASSWORD: use the same password you entered.'
    Write-Host 'Keep both files private. Do not regenerate this key for updates.'
} catch {
    if ($created) { Write-Warning "Inspect the newly created folder before retrying: $directory" }
    throw
} finally {
    [Environment]::SetEnvironmentVariable($envName, $null, 'Process')
    $plain = $null
    if ($null -ne $confirm) { $confirm.Dispose() }
}
