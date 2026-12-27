#requires -Version 5.1
<#
Run locally on the Windows account that created the signing keys.
Default: validate only. No network requests and no secrets printed.
  .\tools\github_setup.ps1
To configure a trusted application repository after reviewing its workflows:
  .\tools\github_setup.ps1 -Repository OWNER/HydroVocab -Apply
This does not upload source files, create releases or configure a study PAT.
#>
[CmdletBinding()]
param(
  [string]$SigningDirectory,
  [string]$Repository,
  [switch]$Apply
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$SigningDirectory) { $SigningDirectory = Join-Path $PSScriptRoot '..\..\private-signing' }
$dir = (Resolve-Path -LiteralPath $SigningDirectory).ProviderPath
function Read-HydroPrivateFile([string]$name) {
  return [IO.File]::ReadAllText((Join-Path $dir $name)).Trim()
}
function Get-HydroPassphrase([string]$name) {
  $secure = ConvertTo-SecureString (Read-HydroPrivateFile $name)
  try { return [Net.NetworkCredential]::new('', $secure).Password }
  finally { $secure.Dispose() }
}
$values = [ordered]@{}
try {
  $store = Join-Path $dir 'HydroVocab-release.p12'
  $values.ANDROID_KEYSTORE_BASE64 = Read-HydroPrivateFile 'HydroVocab-release.keystore.base64'
  if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($store)) -cne $values.ANDROID_KEYSTORE_BASE64) {
    throw 'Keystore copies do not match.'
  }
  $values.ANDROID_KEY_ALIAS = 'hydrovocab'
  $values.ANDROID_KEYSTORE_PASSWORD = Get-HydroPassphrase 'android-password.dpapi'
  $values.ANDROID_KEY_PASSWORD = $values.ANDROID_KEYSTORE_PASSWORD
  $values.UPDATE_SIGNING_PASSWORD = Get-HydroPassphrase 'updates-password.dpapi'
  $values.UPDATE_SIGNING_PRIVATE_KEY = Read-HydroPrivateFile 'updates\update-private.pem'
  $pub = Read-HydroPrivateFile 'updates\update-public.base64'
  $der = [IO.File]::ReadAllBytes((Join-Path $dir 'updates\update-public.der'))
  if ([Convert]::ToBase64String($der) -cne $pub) { throw 'Update public key mismatch.' }
  # Check the signing certificate in memory without OS key persistence.
  $flag = [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
  $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($store,$values.ANDROID_KEYSTORE_PASSWORD,$flag)
  try {
    if (!$cert.HasPrivateKey -or $cert.NotAfter -le (Get-Date)) { throw 'Invalid APK certificate.' }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      $fingerprint = [BitConverter]::ToString($sha.ComputeHash($cert.RawData)).Replace('-','').ToLowerInvariant()
      $pubHash = [BitConverter]::ToString($sha.ComputeHash($der)).Replace('-','').ToLowerInvariant()
    } finally { $sha.Dispose() }
  } finally { $cert.Dispose() }
  if ($fingerprint -ne '54d8612e30ba8dac13b7cb57eb309844e9825b2de83a6a48d42595dc48cbd985' -or
      $pubHash -ne 'fecdde4eddce09c116c26b47c2b75b1ec6b05a6f2c1139d5bc6e9eed20f58325') {
    throw 'Signing identity differs from HydroVocab 2.0.0 build 1. No changes made.'
  }
  $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
  $check = @'
const crypto = require('node:crypto');
try {
  const data = JSON.parse(require('node:fs').readFileSync(0,'utf8').replace(/^\uFEFF/,''));
  const key = crypto.createPrivateKey({key:data.pem,passphrase:data.password});
  const publicKey = crypto.createPublicKey(key).export({type:'spki',format:'der'});
  if (publicKey.toString('base64') !== data.pub) process.exit(1);
} catch { process.exit(1); }
'@
  if ($env:NODE_OPTIONS) { throw 'Run with NODE_OPTIONS unset.' }
  @{pem=$values.UPDATE_SIGNING_PRIVATE_KEY;password=$values.UPDATE_SIGNING_PASSWORD;pub=$pub} |
    ConvertTo-Json -Compress | & $node --input-type=commonjs -e $check
  if ($LASTEXITCODE) { throw 'Unable to verify the encrypted update key.' }
  Write-Host "APK certificate SHA-256 $fingerprint"
  Write-Host "Update public key SHA-256 $pubHash"
  if (!$Apply) { Write-Host 'Local verification passed. No GitHub changes.'; return }
  if ($Repository -notmatch '^[a-z0-9][a-z0-9-]{0,38}/[a-z0-9_-][a-z0-9_.-]{0,99}$') {
    throw 'Use -Repository OWNER/REPO for a trusted GitHub.com application repository.'
  }
  $gh = (Get-Command gh.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
  $repo = "github.com/$Repository"
  $canonical = & $gh repo view $repo --json nameWithOwner --jq '.nameWithOwner'
  if ($LASTEXITCODE -or $canonical -ne $Repository) { throw 'Repository not accessible or redirected.' }
  Write-Warning "This will set or REPLACE six signing secrets and UPDATE_PUBLIC_KEY in $repo. Its workflows will be able to use them. Never use the progress repository."
  if ((Read-Host "Type $canonical to confirm") -cne $canonical) { throw 'Cancelled.' }
  foreach ($name in $values.Keys) {
    $values[$name] | & $gh secret set $name --repo $repo
    if ($LASTEXITCODE) { throw "Stopped at $name. Check repository settings before retrying." }
  }
  $pub | & $gh variable set UPDATE_PUBLIC_KEY --repo $repo
  if ($LASTEXITCODE) { throw 'Signing secrets set, but the public key variable was not set.' }
  Write-Host "Configured $repo. No code or releases uploaded."
} finally {
  $values.Clear()
}
