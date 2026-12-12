<#
  MyDrop: deploy ขึ้น Cloudflare + เก็บขึ้น GitHub ในคำสั่งเดียว

  วิธีใช้ (ในโฟลเดอร์โปรเจกต์):
    npm run ship
    npm run ship -- -Message "แก้หน้าส่งไฟล์"
  หรือดับเบิลคลิก "Deploy MyDrop.cmd"
  หรือ:
    powershell -ExecutionPolicy Bypass -File .\scripts\deploy.ps1 [-Message "..."] [-SkipGit]

  ขั้นตอน:
    1) ตรวจว่าอยู่ในโฟลเดอร์ MyDrop + ติดตั้งแพ็กเกจถ้ายังไม่มี
    2) ตั้งเลขเวอร์ชัน (ปี.เดือน.วัน-ครั้งที่ เช่น 2026.12.12-1)
    3) git add / commit (ถ้ามีไฟล์เปลี่ยน)
    4) npx wrangler deploy
    5) git tag v<เวอร์ชัน> + push ขึ้น GitHub
#>
param(
  [string]$Message = "",
  [switch]$SkipGit
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$Worker = "mydrop"
$Remote = "https://github.com/PEEMPR/Mydrop.git"

function Step($text) { Write-Host "`n==> $text" -ForegroundColor Magenta }
function Ok($text) { Write-Host "    $text" -ForegroundColor Green }
function Fail($text) { Write-Host "`n[x] $text" -ForegroundColor Red; exit 1 }
function Run($exe, [string[]]$argv) {
  & $exe @argv
  if ($LASTEXITCODE -ne 0) {
    $hint = if ($argv -contains "wrangler") { " (ถ้ายังไม่ได้ล็อกอิน ให้รัน: npx wrangler login)" } else { "" }
    Fail "$exe $($argv -join ' ') ล้มเหลว (exit $LASTEXITCODE)$hint"
  }
}

# 1) ตรวจโฟลเดอร์
Set-Location (Split-Path -Parent $PSScriptRoot)
if (-not (Test-Path "wrangler.toml") -or -not (Select-String -Path "wrangler.toml" -Pattern "name\s*=\s*`"$Worker`"" -Quiet)) {
  Fail "ไม่พบโปรเจกต์ MyDrop (wrangler.toml) ในโฟลเดอร์ $(Get-Location)"
}
Step "โปรเจกต์: $(Get-Location)"
if (-not (Test-Path "node_modules")) { Step "ติดตั้งแพ็กเกจ (ครั้งแรก)"; Run "npm" @("install") }

# 2) เลขเวอร์ชัน
Step "ตั้งเลขเวอร์ชัน"
$inv = [System.Globalization.CultureInfo]::InvariantCulture
$today = (Get-Date).ToString("yyyy.MM.dd", $inv)
$ErrorActionPreference = "Continue"
$tags = @(& git tag --list "v$today-*" 2>$null)
$ErrorActionPreference = "Stop"
$n = 1
foreach ($t in $tags) {
  if ($t -match ("^v" + [regex]::Escape($today) + "-(\d+)$")) {
    $k = [int]$Matches[1]
    if ($k -ge $n) { $n = $k + 1 }
  }
}
$Version = "$today-$n"
Ok "เวอร์ชัน $Version"

# 3) commit
if (-not $SkipGit) {
  Step "commit โค้ดที่จะ deploy"
  $changes = (& git status --porcelain)
  if (-not $changes) {
    Ok "ไม่มีไฟล์เปลี่ยน ไม่ต้อง commit"
  } else {
    if (-not $Message) { $Message = "Deploy $Version" }
    Run "git" @("add", "-A")
    Run "git" @("commit", "-m", $Message)
  }
}

# 4) Deploy
Step "Deploy ขึ้น Cloudflare"
Run "npx" @("wrangler", "deploy")
Ok "Deploy สำเร็จ → https://$Worker.peem.workers.dev (เวอร์ชัน $Version)"

# 5) GitHub
if ($SkipGit) { Step "ข้าม git (-SkipGit)"; exit 0 }
Step "เก็บขึ้น GitHub"
$ErrorActionPreference = "Continue"
$origin = (& git remote get-url origin 2>$null)
$ErrorActionPreference = "Stop"
if (-not $origin) { Run "git" @("remote", "add", "origin", $Remote); Ok "ตั้ง origin → $Remote" }
$branch = ((& git rev-parse --abbrev-ref HEAD) | Out-String).Trim()
Run "git" @("tag", "-a", "v$Version", "-m", "Deploy $Version")
Run "git" @("push", "-u", "origin", $branch)
Run "git" @("push", "origin", "v$Version")
Ok "Push เรียบร้อย (แท็ก v$Version)"

Write-Host "`nเสร็จแล้ว 🎉 เปิด https://$Worker.peem.workers.dev แล้วรีเฟรชเพื่อโหลดเวอร์ชันใหม่" -ForegroundColor Cyan
