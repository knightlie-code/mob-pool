# mobpool installer for Windows. The pool serves this file with its own address filled in; the
# Download page gives the command, for PowerShell:
#
#   $env:MODE='hopper'; $env:ADDRESS='bc1q...'; irm https://POOL/install.ps1 | iex
#
# MODE is joey, hopper or bigred; ADDRESS is your payout address (leave it out to contribute
# anonymously). It keeps everything in %USERPROFILE%\.mobpool: a private Node.js from nodejs.org
# (only when this PC has no Node 20 or newer), the CPU worker from the pool, and your identity
# and credit. Nothing is installed system-wide and nothing needs administrator rights. Ctrl-C
# stops the worker and hands its walks back to the pool; run the same command to start again.
# While it runs, updates install themselves. Needs Windows 10 (1803) or newer for tar.exe.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'   # the progress bar makes downloads many times slower
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $pool = if ($env:SERVER) { $env:SERVER.TrimEnd('/') } else { '__POOL__' }
  $mode = if ($env:MODE) { $env:MODE } else { 'hopper' }
  $dir = Join-Path $HOME '.mobpool\.install'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  if (-not (Get-Command tar.exe -ErrorAction SilentlyContinue)) { throw 'mobpool needs Windows 10 (version 1803) or newer' }

  function Get-Web($url, $out) { Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing }

  # the worker as this pool serves it, swapped in whole
  function Get-Client {
    $tgz = Join-Path $dir 'client.tar.gz'
    $new = Join-Path $dir 'app.new'
    Get-Web "$pool/client.tar.gz" $tgz
    Remove-Item -Recurse -Force $new -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $new | Out-Null
    tar.exe -xzf $tgz -C $new
    if ($LASTEXITCODE -ne 0) { throw 'could not unpack the worker' }
    Remove-Item -Recurse -Force (Join-Path $dir 'app') -ErrorAction SilentlyContinue
    Rename-Item $new 'app'
    Remove-Item $tgz
  }

  # this PC's own Node.js if it is 20 or newer, else a copy of the current Node.js 24 from
  # nodejs.org, checked against its published SHA-256, downloaded once
  $node = $null
  $found = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($found) {
    try { if ([int](& $found.Source -p "process.versions.node.split('.')[0]") -ge 20) { $node = $found.Source } } catch { }
  }
  if (-not $node) {
    $node = Join-Path $dir 'node\node.exe'
    if (-not (Test-Path $node)) {
      Write-Host 'mobpool: fetching Node.js from nodejs.org (one time)'
      $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
      $base = 'https://nodejs.org/dist/latest-v24.x'
      $sums = Join-Path $dir 'SHASUMS256.txt'
      Get-Web "$base/SHASUMS256.txt" $sums
      $line = Get-Content $sums | Where-Object { $_ -match "^[0-9a-f]{64}\s+node-v[0-9.]+-win-$arch\.zip$" } | Select-Object -First 1
      if (-not $line) { throw "nodejs.org has no Node.js for win-${arch}: install Node.js 20 or newer from nodejs.org and run this again" }
      $want, $file = $line -split '\s+'
      $zip = Join-Path $dir $file
      Get-Web "$base/$file" $zip
      if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $want) { throw 'the Node.js download does not match its checksum; run this again' }
      $tmp = Join-Path $dir 'node.tmp'
      Remove-Item -Recurse -Force $tmp, (Join-Path $dir 'node') -ErrorAction SilentlyContinue
      New-Item -ItemType Directory -Path $tmp | Out-Null
      tar.exe -xf $zip -C $tmp
      if ($LASTEXITCODE -ne 0) { throw 'could not unpack Node.js' }
      Move-Item (Join-Path $tmp ($file -replace '\.zip$', '')) (Join-Path $dir 'node')
      Remove-Item -Recurse -Force $tmp, $zip, $sums
    }
  }

  Write-Host "mobpool: downloading the worker from $pool"
  Get-Client

  if (Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue) {
    Write-Host 'mobpool: this PC has an NVIDIA GPU, which is thousands of times faster than its CPU.'
    Write-Host "         To use it instead, see the Windows tab at $pool/download.html#windows"
  }

  # Ctrl-C reaches the worker, which stops gently. Exit code 75 means a newer client is out:
  # fetch it and start again.
  $argv = @((Join-Path $dir 'app\worker\cli.js'), '--server', $pool, '--mode', $mode)
  if ($env:ADDRESS) { $argv += @('--address', $env:ADDRESS) }
  $env:MOBPOOL_AUTOUPDATE = '1'
  try {
    $tries = 0
    while ($true) {
      $started = Get-Date
      & $node @argv
      if ($LASTEXITCODE -ne 75) { break }
      if (((Get-Date) - $started).TotalMinutes -gt 10) { $tries = 0 }
      $tries++
      if ($tries -gt 5) { throw 'updating keeps failing; run this again later' }
      Start-Sleep -Seconds 3
      Write-Host 'mobpool: updating the worker'
      Get-Client
    }
  } finally {
    Remove-Item Env:MOBPOOL_AUTOUPDATE -ErrorAction SilentlyContinue
  }
}
