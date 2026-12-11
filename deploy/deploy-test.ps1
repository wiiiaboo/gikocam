# Deploy the working tree (committed or not) to the test site, cam-test.gikochan.net.
# The live site (cam.gikochan.net) is not touched.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$key = "$HOME\.ssh\swash_deploy"
$hostname = 'debian@208.113.212.33'
$tgz = Join-Path $env:TEMP 'gikocam-test.tgz'
$list = Join-Path $env:TEMP 'gikocam-test.files'
# Tracked and new (not ignored) files, as they are on disk now.
git -C $root ls-files -co --exclude-standard | Where-Object { Test-Path (Join-Path $root $_) } | Set-Content -Encoding ascii $list
tar -czf $tgz -C $root -T $list
scp -i $key $tgz "${hostname}:/tmp/gikocam-test.tgz"
scp -i $key (Join-Path $PSScriptRoot 'remote-deploy-test.sh') "${hostname}:/tmp/gikocam-deploy-test.sh"
ssh -i $key $hostname 'bash /tmp/gikocam-deploy-test.sh'
