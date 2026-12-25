<#
.SYNOPSIS
    Chuyển tác vụ SpaBackendAutoUpdate của O'HINA sang chu kỳ tự động kiểm tra và kéo tag backend-ohina-v* mỗi 15 phút.
#>
[CmdletBinding()]
param(
    [string]$Root = 'D:\SpaBackend',
    [string]$ServerId = 'spa-ohina',
    [string]$TagPattern = 'backend-ohina-v*',
    [string]$RepositoryUrl = 'https://github.com/dungameo0204/spa-management-backend.git',
    [string]$HealthUri = 'http://127.0.0.1:5000/health',
    [ValidateRange(5, 1440)][int]$IntervalMinutes = 15,
    [string]$TaskName = 'SpaBackendAutoUpdate'
)

$ErrorActionPreference = 'Stop'

$installScript = Join-Path $PSScriptRoot 'Install-SpaBackendAutoUpdate.ps1'
if (-not (Test-Path -LiteralPath $installScript -PathType Leaf)) {
    throw "Không tìm thấy script cài đặt auto-update: $installScript"
}

& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $installScript `
    -ServerId $ServerId `
    -TagPattern $TagPattern `
    -RepositoryUrl $RepositoryUrl `
    -Root $Root `
    -HealthUri $HealthUri `
    -IntervalMinutes $IntervalMinutes `
    -TaskName $TaskName
