# Kept so older instructions ("run install.ps1") still work: the setup is now setup.cmd / setup.ps1.
& (Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'setup.ps1') @args
exit $LASTEXITCODE
