$ErrorActionPreference = 'Stop'
$RepoUrl = 'https://github.com/tangs666/wuxinzhicang.git'
$WorkDir = Join-Path $env:TEMP 'wuxinzhicang-publish'
$SourceDir = Split-Path -Parent $PSScriptRoot

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Write-Host 'Git not found. Install Git for Windows first: https://git-scm.com/download/win'
  exit 1
}

if (Test-Path $WorkDir) { Remove-Item $WorkDir -Recurse -Force }
git clone $RepoUrl $WorkDir
robocopy $SourceDir $WorkDir /E /XD .git node_modules /XF .env.local memory.json *.log | Out-Null
Set-Location $WorkDir
git add -A
git commit -m 'Publish complete package assets' 2>$null
git push origin main
Write-Host 'Pushed complete package to GitHub.'

if (Get-Command gh -ErrorAction SilentlyContinue) {
  $Zip = Join-Path $env:TEMP 'wuxinzhicang-complete.zip'
  if (Test-Path $Zip) { Remove-Item $Zip -Force }
  Compress-Archive -Path (Join-Path $WorkDir '*') -DestinationPath $Zip
  gh release create v0.2.6-public $Zip --repo tangs666/wuxinzhicang --title '悟心智舱 v0.2.6-public' --notes '公开查看，禁止商用和比赛使用。完整包包含 3D 车模、截图、短视频和文档。'
  Write-Host 'Release created.'
} else {
  Write-Host 'GitHub CLI not found; repository push done, Release asset not created.'
}
