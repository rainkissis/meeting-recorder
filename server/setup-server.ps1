# 중계 서버(Cloudflare Worker)에 코드와 키를 한 번에 올려요.
# keys.txt 와 glossary.txt 에서 값을 읽어요. 키 값은 화면에 보여 주지 않아요.
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$tool = Split-Path -Parent $here
Set-Location $here

function Read-Keys($path) {
  $h = @{}
  foreach ($line in Get-Content $path -Encoding UTF8) {
    $l = $line.Trim()
    if ($l -eq "" -or $l.StartsWith("#") -or -not $l.Contains("=")) { continue }
    $i = $l.IndexOf("=")
    $h[$l.Substring(0, $i).Trim()] = $l.Substring($i + 1).Trim()
  }
  return $h
}

Write-Host "[1/5] Node.js 확인 중..."
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}

$keysPath = Join-Path $tool "keys.txt"
$k = Read-Keys $keysPath
if (-not $k["APP_KEY"]) {
  $chars = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789".ToCharArray()
  $k["APP_KEY"] = -join (1..20 | ForEach-Object { $chars | Get-Random })
  Add-Content $keysPath "`r`n# 아이패드 '회의 녹음' 앱 설정에 넣는 비밀번호`r`nAPP_KEY=$($k['APP_KEY'])" -Encoding UTF8
}

$missing = @("CLOVA_INVOKE_URL", "CLOVA_SECRET_KEY", "ANTHROPIC_API_KEY", "NOTION_TOKEN", "NOTION_DATA_SOURCE_ID") | Where-Object { -not $k[$_] }
if ($missing) { Write-Host "※ keys.txt 에 아직 값이 없어요: $($missing -join ', ')  (채운 뒤 이 파일을 다시 실행하면 돼요)" -ForegroundColor Yellow }

Write-Host "[2/5] Cloudflare 로그인 (브라우저가 열리면 Allow 를 눌러 주세요)..."
npx --yes wrangler@4 login

Write-Host "[3/5] 서버 코드 올리는 중..."
npx --yes wrangler@4 deploy

Write-Host "[4/5] 키 올리는 중..."
$glossary = (Get-Content (Join-Path $tool "glossary.txt") -Encoding UTF8 | Where-Object { $_.Trim() -and -not $_.Trim().StartsWith("#") }) -join "`n"
$secrets = [ordered]@{ APP_KEY = $k["APP_KEY"]; GLOSSARY = $glossary; TAGS = $(if ($k["TAGS"]) { $k["TAGS"] } else { "보고" }) }
foreach ($n in "CLOVA_INVOKE_URL", "CLOVA_SECRET_KEY", "ANTHROPIC_API_KEY", "NOTION_TOKEN", "NOTION_DATA_SOURCE_ID") { if ($k[$n]) { $secrets[$n] = $k[$n] } }
$tmp = Join-Path $env:TEMP "mr-secrets.json"
[IO.File]::WriteAllText($tmp, ($secrets | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
try { npx --yes wrangler@4 secret bulk $tmp } finally { Remove-Item $tmp -Force }

Write-Host "[5/5] 끝!" -ForegroundColor Green
Write-Host ""
Write-Host "아이패드 '회의 녹음' 앱 → ⚙ 설정에 아래 두 가지를 넣으세요."
Write-Host "  서버 주소   : https://dry-pond-4965-meeting-recorder.bluely47.workers.dev"
Write-Host "  앱 비밀번호 : $($k['APP_KEY'])"
