function Read-NativeProofPath {
    $snapshot = @{}
    foreach ($scope in @('User','Machine')) {
        $base = if ($scope -eq 'User') { [Microsoft.Win32.Registry]::CurrentUser } else { [Microsoft.Win32.Registry]::LocalMachine }
        $subkey = if ($scope -eq 'User') { 'Environment' } else { 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment' }
        $key = $base.OpenSubKey($subkey)
        try {
            $exists = $key -and $key.GetValueNames() -contains 'Path'
            $snapshot[$scope] = @{exists=[bool]$exists;value=$(if ($exists) { $key.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) });kind=$(if ($exists) { [string]$key.GetValueKind('Path') })}
        } finally { if ($key) { $key.Dispose() } }
    }
    return $snapshot
}
function Test-NativeProofPath($expected) {
    $actual = Read-NativeProofPath
    foreach ($scope in @('User','Machine')) {
        foreach ($field in @('exists','value','kind')) { if ($actual[$scope][$field] -cne $expected[$scope][$field]) { return $false } }
    }
    return $true
}
function Restore-NativeProofPath($expected) {
    $actual = Read-NativeProofPath
    foreach ($scope in @('User','Machine')) {
        if ($actual[$scope].exists -eq $expected[$scope].exists -and $actual[$scope].value -ceq $expected[$scope].value -and $actual[$scope].kind -ceq $expected[$scope].kind) { continue }
        $base = if ($scope -eq 'User') { [Microsoft.Win32.Registry]::CurrentUser } else { [Microsoft.Win32.Registry]::LocalMachine }
        $subkey = if ($scope -eq 'User') { 'Environment' } else { 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment' }
        $key = $base.OpenSubKey($subkey,$true)
        try {
            if ($expected[$scope].exists) { $key.SetValue('Path',$expected[$scope].value,[Microsoft.Win32.RegistryValueKind]$expected[$scope].kind) } else { $key.DeleteValue('Path',$false) }
        } finally { $key.Dispose() }
    }
}
