param(
    [Parameter(Mandatory = $true)][string]$OutputRoot,
    [string]$RunName = ('run-' + [Guid]::NewGuid().ToString('N')),
    [string]$Cases = 'zero,baseline,slow4,slow12,slow40,dynamic,readiness,cancel,disk-full,drain-timeout,sync60',
    [switch]$Build,
    [switch]$DebugGst
)
$ErrorActionPreference = 'Stop'
if ($RunName -notmatch '^[a-zA-Z0-9-]+$') { throw 'RunName must contain only letters, digits and hyphens' }
$projectRoot = Split-Path -Parent $PSScriptRoot
$outputPath = [IO.Path]::GetFullPath($OutputRoot)
New-Item -ItemType Directory -Force -Path $outputPath | Out-Null
if (Test-Path -LiteralPath (Join-Path $outputPath $RunName)) { throw 'Choose a new run directory; existing evidence is never replaced' }
if ($Build) {
    docker build -t colearnia-scrum122-poc -f (Join-Path $projectRoot 'infra/recording-poc/Dockerfile') $projectRoot
    if ($LASTEXITCODE -ne 0) { throw 'PoC image build failed' }
}
$imageId = docker image inspect colearnia-scrum122-poc --format '{{.Id}}'
if ($LASTEXITCODE -ne 0) { throw 'Build the image first with -Build' }
$sources = @('scripts/spike-recording-dynamic.py', 'apps/server/scripts/spike-recording-dynamic-rtp.mjs', 'infra/recording-poc/Dockerfile')
$hashes = @{}
foreach ($source in $sources) { $hashes[$source] = (Get-FileHash -LiteralPath (Join-Path $projectRoot $source) -Algorithm SHA256).Hash }
@{
    commit = (git -C $projectRoot rev-parse HEAD)
    image = $imageId
    utc = [DateTime]::UtcNow.ToString('o')
    cases = $Cases
    limits = @{ cpus = 2; memoryBytes = 1073741824; pids = 128; network = 'none'; uid = 1000 }
    sources = $hashes
} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $outputPath "$RunName-host.json") -Encoding utf8
$dockerArgs = @(
    'run', '--rm', '--cpus', '2', '--memory', '1g', '--pids-limit', '128',
    '--network', 'none', '--tmpfs', '/full:size=64k,uid=1000,gid=1000', '--read-only', '--tmpfs', '/tmp:size=768m,uid=1000,gid=1000',
    '--env', 'GST_REGISTRY=/tmp/registry.bin', '--env', 'XDG_CACHE_HOME=/tmp/cache',
    '--mount', "type=bind,source=$projectRoot/scripts,target=/spikes,readonly",
    '--mount', "type=bind,source=$projectRoot/apps/server/scripts/spike-recording-dynamic-rtp.mjs,target=/opt/fixture/dynamic.mjs,readonly",
    '--mount', "type=bind,source=$outputPath,target=/results",
    '--entrypoint', 'timeout', 'colearnia-scrum122-poc', '1800s', 'python3',
    '/spikes/spike-recording-dynamic.py', '--output-dir', "/results/$RunName", '--cases', $Cases, '--full-root', '/full'
)
if ($DebugGst) {
    $dockerArgs = $dockerArgs[0..($dockerArgs.IndexOf('--entrypoint') - 1)] + @('--env', 'GST_DEBUG=rtpvp8depay:5,videodecoder:6,vpxdec:6', '--env', "GST_DEBUG_FILE=/results/$RunName-gst.log") + $dockerArgs[$dockerArgs.IndexOf('--entrypoint')..($dockerArgs.Length - 1)]
}
& docker @dockerArgs 2>&1 | Tee-Object -FilePath (Join-Path $outputPath "$RunName.log")
if ($LASTEXITCODE -ne 0) { throw "PoC failed ($LASTEXITCODE). Results and partial artifacts remain in $outputPath/$RunName" }
