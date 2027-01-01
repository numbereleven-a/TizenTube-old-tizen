param(
    [Parameter(Mandatory = $true)][string]$SdkRoot,
    [Parameter(Mandatory = $true)][string]$MbedTlsRoot,
    [Parameter(Mandatory = $true)][string]$ZlibRoot,
    [Parameter(Mandatory = $true)][string]$PicotlsRoot,
    [Parameter(Mandatory = $true)][string]$PicoquicRoot,
    [switch]$SkipLibraries,
    [switch]$LibrariesOnly
)
$ErrorActionPreference = 'Stop'
$projectRoot = $PSScriptRoot
$SdkRoot = (Resolve-Path -LiteralPath $SdkRoot).Path
$MbedTlsRoot = (Resolve-Path -LiteralPath $MbedTlsRoot).Path
$ZlibRoot = (Resolve-Path -LiteralPath $ZlibRoot).Path
$PicotlsRoot = (Resolve-Path -LiteralPath $PicotlsRoot).Path
$PicoquicRoot = (Resolve-Path -LiteralPath $PicoquicRoot).Path

$buildRoot = Join-Path $projectRoot 'build'
$quicBuildDir = Join-Path $buildRoot 'quic-obj'
$srcDir = Join-Path $projectRoot 'src'
$compatInc = Join-Path $srcDir 'compat_inc'
$newlibInc = Join-Path $SdkRoot 'include/newlib'
$compilerRoot = Join-Path $SdkRoot 'toolchain/win_arm_newlib/bin'
$cc = Join-Path $compilerRoot 'arm-nacl-gcc.exe'
$cxx = Join-Path $compilerRoot 'arm-nacl-g++.exe'
$ar = Join-Path $compilerRoot 'arm-nacl-ar.exe'

New-Item -ItemType Directory -Path $buildRoot, $quicBuildDir -Force | Out-Null

function Invoke-Compiler([string]$Program, [string[]]$CompilerArguments) {
    & $Program @CompilerArguments
    if ($LASTEXITCODE -ne 0) { throw ('Compilation failed: ' + [IO.Path]::GetFileName($Program)) }
}

$common = @('-O2', '-g0', '-DNDEBUG', '-ffunction-sections', '-fdata-sections')
$cCompat = $common + @('-w', '-fno-strict-aliasing', '-D_GNU_SOURCE', '-D_POSIX_C_SOURCE=200809L', '-DMBEDTLS_USER_CONFIG_FILE=<mbedtls_user_config.h>')
$mbedFlags = $cCompat + @('-std=gnu99', '-Iinclude', '-Ilibrary', ('-I' + $srcDir))
$ptlsFlags = $cCompat + @('-std=gnu11', '-DPTLS_WITHOUT_OPENSSL', '-DPTLS_WITHOUT_FUSION',
    ('-I' + $srcDir), ('-I' + (Join-Path $PicotlsRoot 'include')), ('-I' + (Join-Path $MbedTlsRoot 'include')),
    ('-I' + $compatInc), ('-I' + $newlibInc))
$pqFlags = $cCompat + @('-std=gnu11', '-include', 'pthread.h', '-DPICOQUIC_WITH_MBEDTLS', '-DPTLS_WITHOUT_OPENSSL', '-DPTLS_WITHOUT_FUSION', '-DDISABLE_DEBUG_PRINTF',
    ('-I' + $srcDir),
    ('-I' + (Join-Path $PicoquicRoot 'picoquic')),
    ('-I' + (Join-Path $PicoquicRoot 'picoquic_mbedtls')),
    ('-I' + (Join-Path $PicoquicRoot 'picohttp')),
    ('-I' + (Join-Path $PicoquicRoot 'c4/src')),
    ('-I' + (Join-Path $PicotlsRoot 'include')),
    ('-I' + (Join-Path $MbedTlsRoot 'include')),
    ('-I' + $compatInc), ('-I' + $newlibInc))
$ppapiFlags = $common + @('-std=gnu++11', '-Iinclude', '-pthread')

if (-not $SkipLibraries) {
    # Remove any legacy stale QUIC build directory before rebuilding cleanly.
    $staleQuicDir = Join-Path $buildRoot 'quic'
    if (Test-Path -LiteralPath $staleQuicDir) {
        Remove-Item -LiteralPath $staleQuicDir -Recurse -Force
    }
    Remove-Item -LiteralPath (Join-Path $quicBuildDir '*.o') -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $buildRoot 'libmbedtls.a') -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $buildRoot 'libpicotls.a') -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $buildRoot 'libpicoquic.a') -Force -ErrorAction SilentlyContinue

    $objects = @()
    Push-Location $MbedTlsRoot
    try {
        foreach ($file in Get-ChildItem -LiteralPath 'library' -Filter '*.c' -File | Where-Object { $_.Name -notin @('net_sockets.c', 'timing.c') } | Sort-Object Name) {
            $object = Join-Path $buildRoot ('mbed-' + $file.BaseName + '.o')
            Invoke-Compiler $cc ($mbedFlags + @('-c', ('library/' + $file.Name), '-o', $object))
            $objects += $object
        }
        Invoke-Compiler $ar (@('rcs', (Join-Path $buildRoot 'libmbedtls.a')) + $objects)
        Write-Output ('Built Mbed TLS library (' + $objects.Count + ' objects)')
    } finally { Pop-Location }

    $objects = @()
    Push-Location $SdkRoot
    try {
        foreach ($file in Get-ChildItem -LiteralPath 'src/ppapi_cpp' -Filter '*.cc' -File | Sort-Object Name) {
            $object = Join-Path $buildRoot ('ppapi-' + $file.BaseName + '.o')
            Invoke-Compiler $cxx ($ppapiFlags + @('-c', ('src/ppapi_cpp/' + $file.Name), '-o', $object))
            $objects += $object
        }
        Invoke-Compiler $ar (@('rcs', (Join-Path $buildRoot 'libppapi_cpp.a')) + $objects)
        Write-Output ('Built PPAPI library (' + $objects.Count + ' objects)')
    } finally { Pop-Location }

    $ptlsObjects = @()
    foreach ($name in @('picotls.c', 'pembase64.c', 'asn1.c', 'hpke.c')) {
        $src = Join-Path $PicotlsRoot ('lib/' + $name)
        $object = Join-Path $quicBuildDir ('pt-' + [IO.Path]::GetFileNameWithoutExtension($name) + '.o')
        Invoke-Compiler $cc ($ptlsFlags + @('-c', $src, '-o', $object))
        $ptlsObjects += $object
    }
    Invoke-Compiler $ar (@('rcs', (Join-Path $buildRoot 'libpicotls.a')) + $ptlsObjects)
    Write-Output ('Built picotls library (' + $ptlsObjects.Count + ' objects)')

    $pqCoreNames = @(
        'bbr.c','bbr1.c','bytestream.c','cc_common.c','cubic.c','c4.c',
        'dualq_aqm.c','ech.c','error_names.c','fastcc.c','frames.c','frame_names.c',
        'intformat.c','logger.c','logwriter.c','loss_recovery.c','newreno.c',
        'pacing.c','packet.c','packet_names.c','paths.c','performance_log.c',
        'picohash.c','picoquic_lb.c','picoquic_mbedtls.c','picorbtree.c','picosplay.c',
        'port_blocking.c','prague.c','qmux.c','quicctx.c',
        'register_all_cc_algorithms.c','sacks.c','scone.c','sender.c',
        'sim_link.c','siphash.c','spinbit.c','streams.c','ticket_store.c',
        'timing.c','tls_api.c','token_store.c','tp_names.c','transport.c',
        'unified_log.c','util.c'
    )
    $pqObjects = @()
    foreach ($name in $pqCoreNames) {
        $src = Join-Path $PicoquicRoot ('picoquic/' + $name)
        if (Test-Path -LiteralPath $src) {
            $object = Join-Path $quicBuildDir ('pq-' + [IO.Path]::GetFileNameWithoutExtension($name) + '.o')
            Invoke-Compiler $cc ($pqFlags + @('-c', $src, '-o', $object))
            $pqObjects += $object
        }
    }
    foreach ($name in @('ptls_mbedtls.c', 'ptls_mbedtls_sign.c')) {
        $src = Join-Path $PicoquicRoot ('picoquic_mbedtls/' + $name)
        $object = Join-Path $quicBuildDir ('pqm-' + [IO.Path]::GetFileNameWithoutExtension($name) + '.o')
        Invoke-Compiler $cc ($pqFlags + @('-c', $src, '-o', $object))
        $pqObjects += $object
    }
    foreach ($name in @('h3zero.c','h3zero_common.c','h3zero_client.c','h3zero_server.c','h3zero_uri.c','h3zero_url_template.c','demoserver.c','webtransport.c')) {
        $src = Join-Path $PicoquicRoot ('picohttp/' + $name)
        if (Test-Path -LiteralPath $src) {
            $object = Join-Path $quicBuildDir ('pqh-' + [IO.Path]::GetFileNameWithoutExtension($name) + '.o')
            Invoke-Compiler $cc ($pqFlags + @('-c', $src, '-o', $object))
            $pqObjects += $object
        }
    }
    Invoke-Compiler $ar (@('rcs', (Join-Path $buildRoot 'libpicoquic.a')) + $pqObjects)
    Write-Output ('Built picoquic + h3zero library (' + $pqObjects.Count + ' objects)')
}

if (-not $SkipLibraries -or -not (Test-Path -LiteralPath (Join-Path $buildRoot 'libz.a'))) {
    $objects = @()
    Push-Location $ZlibRoot
    try {
        foreach ($name in @('adler32','crc32','inflate','inffast','inftrees','zutil')) {
            $object = Join-Path $buildRoot ('zlib-' + $name + '.o')
            Invoke-Compiler $cc ($common + @('-w', '-std=c99', '-I.', '-c', ($name + '.c'), '-o', $object))
            $objects += $object
        }
        Invoke-Compiler $ar (@('rcs', (Join-Path $buildRoot 'libz.a')) + $objects)
        Write-Output 'Built zlib inflater'
    } finally { Pop-Location }
}

if ($LibrariesOnly) {
    Write-Output 'Libraries build complete.'
    exit 0
}

$pem = [IO.File]::ReadAllText((Join-Path $projectRoot 'assets/ca-roots.pem')).Replace("`r", '')
$literals = ($pem -split "`n" | ForEach-Object { '"' + $_.Replace('\', '\\').Replace('"', '\"') + '\n"' }) -join "`n"
[IO.File]::WriteAllText((Join-Path $buildRoot 'ca_roots.h'), "static const unsigned char ca_roots[] =`n" + $literals + ";`n")

Push-Location $projectRoot
try {
    Invoke-Compiler $cc ($cCompat + @('-std=gnu11', '-include', 'pthread.h', ('-I' + $srcDir), ('-I' + $compatInc), ('-I' + $newlibInc), '-c', 'src/quic_shims.c', '-o', 'build/quic_shims.o'))
    $clientFlags = $common + @('-std=gnu++11', '-Wall', '-Wextra', '-pthread',
        '-DPICOQUIC_WITH_MBEDTLS', '-DPTLS_WITHOUT_OPENSSL', '-DPTLS_WITHOUT_FUSION', '-DDISABLE_DEBUG_PRINTF',
        ('-I' + (Join-Path $SdkRoot 'include')),
        ('-I' + $newlibInc),
        ('-I' + $compatInc),
        ('-I' + (Join-Path $MbedTlsRoot 'include')),
        ('-I' + (Join-Path $PicotlsRoot 'include')),
        ('-I' + (Join-Path $PicoquicRoot 'picoquic')),
        ('-I' + (Join-Path $PicoquicRoot 'picoquic_mbedtls')),
        ('-I' + (Join-Path $PicoquicRoot 'picohttp')),
        ('-I' + $ZlibRoot),
        '-Isrc', '-Ibuild', '-DMBEDTLS_USER_CONFIG_FILE=<mbedtls_user_config.h>')
    Invoke-Compiler $cxx ($clientFlags + @('-c', 'src/quic_transport.cc', '-o', 'build/quic_transport.o'))
    Invoke-Compiler $cxx ($clientFlags + @('-c', 'src/client.cc', '-o', 'build/client.o'))
    Invoke-Compiler $cxx @('-pthread', '-Wl,--gc-sections', '-s', '-o', 'assets/tls-client.nexe',
        'build/client.o', 'build/quic_transport.o', 'build/quic_shims.o',
        '-Lbuild', '-Wl,--start-group', '-lpicoquic', '-lpicotls', '-lmbedtls', '-Wl,--end-group',
        '-lz', '-lppapi_cpp', '-lppapi')
    Copy-Item -LiteralPath (Join-Path $MbedTlsRoot 'LICENSE') -Destination 'assets/LICENSE-MbedTLS.txt'
    Copy-Item -LiteralPath (Join-Path $SdkRoot 'NOTICE') -Destination 'assets/NOTICE-NaCl.txt'
    Copy-Item -LiteralPath (Join-Path $ZlibRoot 'LICENSE') -Destination 'assets/LICENSE-zlib.txt'
    Copy-Item -LiteralPath (Join-Path $PicoquicRoot 'LICENSE') -Destination 'assets/LICENSE-picoquic.txt'
    Write-Output 'Built ARM NaCl client with QUIC/HTTP3'
} finally { Pop-Location }
