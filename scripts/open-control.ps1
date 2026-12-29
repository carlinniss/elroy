# The browser exchanges a one-time fragment for a secure panel session.
$ErrorActionPreference = 'Stop'
try {
    $identity = Join-Path $env:USERPROFILE '.ssh\elroy_agent'
    $ticket = & "$env:WINDIR\System32\OpenSSH\ssh.exe" -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -o ConnectTimeout=10 -i $identity root@107.172.25.72 'cd ~/elroy && sh scripts/panel-link.sh'
    if ($LASTEXITCODE -ne 0 -or $ticket -isnot [string] -or $ticket -cnotmatch '^[a-f0-9]{64}$') {
        throw 'Panel sign-in unavailable.'
    }
    Start-Process -FilePath ('https://107-172-25-72.sslip.io/control#pair=' + $ticket)
} catch {
    Add-Type -AssemblyName PresentationFramework
    [void][System.Windows.MessageBox]::Show('Could not open the Elroy panel. Check the SSH connection and try again.', 'Elroy Control')
    exit 1
} finally {
    $ticket = $null
}
