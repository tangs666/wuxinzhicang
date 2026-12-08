$parts = @('client/public/id4-model.glb.part1','client/public/id4-model.glb.part2','client/public/id4-model.glb.part3')
$out = 'client/public/id4-model.glb'
$stream = [System.IO.File]::Create($out)
foreach ($part in $parts) { if (Test-Path $part) { $bytes = [System.IO.File]::ReadAllBytes($part); $stream.Write($bytes,0,$bytes.Length) } }
$stream.Close()
Write-Host "Reassembled $out"
