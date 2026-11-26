param(
    [switch]$ValidateOnly,
    [switch]$CleanNodes,
    [switch]$ConfirmClean,
    [switch]$SkipStagingImport,
    [switch]$RegenerateSeeds,
    [string]$LoginPath = "",
    [string]$MySqlBinDir = "",
    [string]$ReportSuffix = "_v2"
)

$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $OutputEncoding

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ZipPath = Join-Path $RepoRoot "MCO1_dataset_ecommerce.zip"
$ExpectedZipSha256 = "a10f11865ef05253672090e4d73d15a3d7fad96adffe6dbc6fb8c09c8037e862"
$ExpectedDumpSha256 = "4e59b06a591fc41252c51caf6ad7dabd99824c79baf98cdeac40bd87ad734cc7"
$ExpectedStagingXorHi = "15624891315769029473"
$ExpectedStagingXorLo = "17462702430818651746"

$SourceSql = Join-Path $RepoRoot "source_data\faker_Orders.sql"
$SchemaSql = Join-Path $RepoRoot "sql\01_schema.sql"
$PrepareSql = Join-Path $RepoRoot "sql\02_prepare_datasets.sql"
$ValidateSql = Join-Path $RepoRoot "sql\03_validate_datasets.sql"
$DatasetsDir = Join-Path $RepoRoot "datasets"
$ValidationDir = Join-Path $RepoRoot "validation"
$EnvFile = Join-Path $RepoRoot ".env"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $SourceSql), $DatasetsDir, $ValidationDir | Out-Null

# Restrict CleanNodes authorization and validate target database allowlist
if ($CleanNodes -and $ValidateOnly) {
    throw "Cannot combine -CleanNodes with -ValidateOnly."
}
if ($CleanNodes -and -not $ConfirmClean) {
    throw "Refusing destructive cleanup: -CleanNodes requires explicit -ConfirmClean authorization. Only local mco2_node1, mco2_node2, and mco2_node3 would be dropped; mco2_staging, source archives, and unrelated databases remain untouched."
}

$AllowedLocalNodeDbs = @("mco2_node1", "mco2_node2", "mco2_node3")
$UseDocker = [string]::IsNullOrWhiteSpace($LoginPath)
$DockerContainer = "mco2-mysql"
$MySqlHost = "127.0.0.1"
$MySqlUser = "root"
$MySqlPass = ""
$ContainerCnf = "/tmp/.mco2_client_$([System.Diagnostics.Process]::GetCurrentProcess().Id).cnf"
$ContainerStagingTmp = "/tmp/faker_Orders_$([System.Diagnostics.Process]::GetCurrentProcess().Id).sql"
$CreatedTempDbs = New-Object System.Collections.Generic.List[string]
$ClientConfigReady = $false

function Resolve-MySqlTool {
    param([string]$ToolName)
    if ([string]::IsNullOrWhiteSpace($MySqlBinDir) -and -not [string]::IsNullOrWhiteSpace($env:MYSQL_BIN_DIR)) {
        $MySqlBinDir = $env:MYSQL_BIN_DIR
    }
    if (-not [string]::IsNullOrWhiteSpace($MySqlBinDir)) {
        $candidate = Join-Path $MySqlBinDir "$ToolName.exe"
        if (Test-Path $candidate -PathType Leaf) { return $candidate }
        $candidateUnix = Join-Path $MySqlBinDir $ToolName
        if (Test-Path $candidateUnix -PathType Leaf) { return $candidateUnix }
        throw "MySQL tool '$ToolName' not found in configured MySqlBinDir '$MySqlBinDir'."
    }
    $cmd = Get-Command $ToolName -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }

    $commonDirs = @(
        "C:\Program Files\MySQL\bin",
        "C:\Program Files\MySQL\MySQL Server 8.0\bin",
        "/usr/bin",
        "/usr/local/bin"
    )
    foreach ($dir in $commonDirs) {
        if (Test-Path $dir -PathType Container) {
            foreach ($name in @("$ToolName.exe", $ToolName)) {
                $p = Join-Path $dir $name
                if (Test-Path $p -PathType Leaf) { return $p }
            }
        }
    }
    throw "Could not locate '$ToolName' on PATH or in standard MySQL directories. Add MySQL bin to PATH or pass -MySqlBinDir <path>."
}

function Assert-LocalHost {
    param([string]$HostName)
    if ($HostName -notin @("localhost", "127.0.0.1", "::1")) {
        throw "Safety abort: refusing execution against non-local MySQL host '$HostName'."
    }
}

$MySqlExe = $null
$MySqlDumpExe = $null
$MySqlConfigEditorExe = $null

if ($UseDocker) {
    if (-not (Test-Path $EnvFile -PathType Leaf)) {
        throw "Neither -LoginPath nor .env file found. Copy .env.example to .env or pass -LoginPath <name>."
    }
    Get-Content $EnvFile | ForEach-Object {
        if ($_ -match '^([^#=]+)=(.*)$') {
            $k = $matches[1].Trim(); $v = $matches[2].Trim()
            if ($k -eq 'MCO2_DOCKER_CONTAINER') { $DockerContainer = $v }
            elseif ($k -eq 'MCO2_MYSQL_HOST') { $MySqlHost = $v }
            elseif ($k -eq 'MCO2_MYSQL_USER') { $MySqlUser = $v }
            elseif ($k -eq 'MCO2_MYSQL_PASSWORD') { $MySqlPass = $v }
        }
    }
    if ($DockerContainer -ne "mco2-mysql") {
        throw "Safety abort: unexpected Docker container '$DockerContainer' (expected 'mco2-mysql')."
    }
    Assert-LocalHost -HostName $MySqlHost
    if ([string]::IsNullOrEmpty($MySqlPass)) {
        throw "MCO2_MYSQL_PASSWORD is empty in .env."
    }
} else {
    $MySqlExe = Resolve-MySqlTool -ToolName "mysql"
    $MySqlDumpExe = Resolve-MySqlTool -ToolName "mysqldump"
    $MySqlConfigEditorExe = Resolve-MySqlTool -ToolName "mysql_config_editor"
    $cfgOut = & $MySqlConfigEditorExe print "--login-path=$LoginPath" 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to inspect mysql_config_editor login-path '$LoginPath': $($cfgOut -join "`n")"
    }
    $cfgText = $cfgOut -join "`n"
    if ($cfgText -match 'host\s*=\s*"?([^"\r\n]+)"?') {
        Assert-LocalHost -HostName $matches[1].Trim()
    } else {
        throw "Safety abort: login-path '$LoginPath' must specify a local host (localhost or 127.0.0.1)."
    }
}

function Initialize-ClientCredentials {
    if ($UseDocker -and -not $script:ClientConfigReady) {
        # Write restricted 0600 [client] defaults-extra-file via stdin; never expose password in CLI args
        $cnfContent = "[client]`nuser=$MySqlUser`npassword=$MySqlPass`n"
        $out = $cnfContent | docker exec -i $DockerContainer sh -c "umask 077 && cat > $ContainerCnf" 2>&1
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to initialize protected MySQL client config inside ${DockerContainer}: $($out -join "`n")"
        }
        $script:ClientConfigReady = $true
    }
}

function Invoke-MySql {
    param([string]$Database = "", [string]$SqlText = "", [string]$Query = "", [switch]$Table, [switch]$NoHeader)
    $dbArgs = @()
    if ($Table) { $dbArgs += "-t" }
    if ($NoHeader) { $dbArgs += @("-N", "-s") }
    if ($Database) { $dbArgs += $Database }
    if ($Query) { $dbArgs += @("-e", $Query) }

    if ($UseDocker) {
        Initialize-ClientCredentials
        if ($SqlText) {
            $out = $SqlText | docker exec -i $DockerContainer mysql "--defaults-extra-file=$ContainerCnf" @dbArgs 2>&1
        } else {
            $out = docker exec $DockerContainer mysql "--defaults-extra-file=$ContainerCnf" @dbArgs 2>&1
        }
    } else {
        if ($SqlText) {
            $out = $SqlText | & $MySqlExe "--login-path=$LoginPath" @dbArgs 2>&1
        } else {
            $out = & $MySqlExe "--login-path=$LoginPath" @dbArgs 2>&1
        }
    }
    if ($LASTEXITCODE -ne 0) {
        throw "MySQL command failed (exit $LASTEXITCODE): $($out -join "`n")"
    }
    return $out
}

function Export-NodeInsertSql {
    param([string]$Database)
    $dumpArgs = @(
        "--no-create-info",
        "--skip-triggers",
        "--complete-insert",
        "--order-by-primary",
        "--no-tablespaces",
        "--single-transaction",
        "--skip-add-locks",
        "--compact",
        "--default-character-set=utf8mb4",
        $Database,
        "Orders"
    )
    if ($UseDocker) {
        Initialize-ClientCredentials
        $out = docker exec $DockerContainer mysqldump "--defaults-extra-file=$ContainerCnf" @dumpArgs 2>&1
    } else {
        $out = & $MySqlDumpExe "--login-path=$LoginPath" @dumpArgs 2>&1
    }
    if ($LASTEXITCODE -ne 0) {
        throw "mysqldump failed for $Database (exit $LASTEXITCODE): $($out -join "`n")"
    }
    return $out
}

function Test-StagingIntegrity {
    $checkSql = @"
SELECT CONCAT_WS('|',
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='mco2_staging' AND TABLE_NAME='Orders'),
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='mco2_staging' AND TABLE_NAME='Orders' AND COLUMN_NAME IN ('id','orderNumber','userId','deliveryDate','deliveryRiderId','createdAt','updatedAt')),
  COUNT(*),
  COUNT(DISTINCT id),
  COALESCE(MIN(id), 0),
  COALESCE(MAX(id), 0),
  COALESCE(BIT_XOR(CONV(SUBSTR(SHA2(CONCAT_WS('#', id, CAST(orderNumber AS BINARY), userId, CAST(deliveryDate AS BINARY), deliveryRiderId, createdAt, updatedAt), 256), 1, 16), 16, 10)), 0),
  COALESCE(BIT_XOR(CONV(SUBSTR(SHA2(CONCAT_WS('#', id, CAST(orderNumber AS BINARY), userId, CAST(deliveryDate AS BINARY), deliveryRiderId, createdAt, updatedAt), 256), 17, 16), 16, 10)), 0)
)
FROM mco2_staging.Orders;
"@
    try {
        $raw = (Invoke-MySql -Database "mco2_staging" -SqlText $checkSql -NoHeader | Select-Object -Last 1).ToString().Trim()
    } catch {
        return $false
    }
    $parts = $raw -split '\|'
    if ($parts.Count -ne 8) { return $false }
    return (
        $parts[0] -eq '7' -and
        $parts[1] -eq '7' -and
        $parts[2] -eq '1000000' -and
        $parts[3] -eq '1000000' -and
        $parts[4] -eq '1' -and
        $parts[5] -eq '1000000' -and
        $parts[6] -eq $ExpectedStagingXorHi -and
        $parts[7] -eq $ExpectedStagingXorLo
    )
}

try {
    # Verify original archive SHA-256
    if (-not (Test-Path $ZipPath -PathType Leaf)) {
        throw "Dataset archive not found at '$ZipPath'. Place canonical MCO1_dataset_ecommerce.zip in the repository root."
    }
    $actualZipHash = (Get-FileHash -Algorithm SHA256 -Path $ZipPath).Hash.ToLower()
    if ($actualZipHash -ne $ExpectedZipSha256) {
        throw "Original ZIP SHA-256 mismatch! Expected $ExpectedZipSha256, got $actualZipHash"
    }
    Write-Output "[OK] Archive SHA-256 verified: $actualZipHash"

    # Extract only if missing, and ALWAYS verify extracted faker_Orders.sql SHA-256
    if (-not (Test-Path $SourceSql -PathType Leaf)) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
        try {
            $entry = $zip.GetEntry("Dump20250923/faker_Orders.sql")
            if ($null -eq $entry) {
                throw "Dump20250923/faker_Orders.sql not found inside archive."
            }
            [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $SourceSql, $false)
        } finally {
            $zip.Dispose()
        }
        Write-Output "[OK] Extracted faker_Orders.sql"
    }

    $actualDumpHash = (Get-FileHash -Algorithm SHA256 -Path $SourceSql).Hash.ToLower()
    if ($actualDumpHash -ne $ExpectedDumpSha256) {
        throw "Extracted faker_Orders.sql SHA-256 mismatch! Expected $ExpectedDumpSha256, got $actualDumpHash. Delete/restore source_data\faker_Orders.sql from the verified ZIP."
    }
    Write-Output "[OK] Extracted faker_Orders.sql SHA-256 verified: $actualDumpHash"

    # Verify staging integrity (cannot be bypassed by SkipStagingImport)
    $stagingValid = Test-StagingIntegrity
    if (-not $stagingValid) {
        if ($SkipStagingImport -or $ValidateOnly) {
            throw "Staging integrity check failed for mco2_staging.Orders (schema, key range, or 128-bit content hash mismatch). Cannot proceed with -SkipStagingImport or -ValidateOnly."
        }
        Write-Output "[INFO] Importing verified faker_Orders.sql into mco2_staging..."
        Invoke-MySql -Query "CREATE DATABASE IF NOT EXISTS mco2_staging CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;" | Out-Null
        if ($UseDocker) {
            docker cp $SourceSql "${DockerContainer}:$ContainerStagingTmp" 2>&1 | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "docker cp of faker_Orders.sql failed (exit $LASTEXITCODE)." }
            try {
                Invoke-MySql -Database "mco2_staging" -Query "SOURCE $ContainerStagingTmp;" | Out-Null
            } finally {
                docker exec $DockerContainer rm -f $ContainerStagingTmp 2>&1 | Out-Null
                if ($LASTEXITCODE -ne 0) { Write-Warning "Failed to remove temporary dump $ContainerStagingTmp in container." }
            }
        } else {
            $sqlBody = [System.IO.File]::ReadAllText($SourceSql, $Utf8NoBom)
            Invoke-MySql -Database "mco2_staging" -SqlText $sqlBody | Out-Null
        }
        if (-not (Test-StagingIntegrity)) {
            throw "Staging integrity verification failed even after fresh import from verified faker_Orders.sql."
        }
    }
    Write-Output "[OK] Staging mco2_staging.Orders verified (1,000,000 rows + schema + 128-bit content hash)"

    $schemaBody = [System.IO.File]::ReadAllText($SchemaSql, $Utf8NoBom)

    if (-not $ValidateOnly) {
        if ($CleanNodes -and $ConfirmClean) {
            foreach ($db in $AllowedLocalNodeDbs) {
                if ($db -notin @("mco2_node1", "mco2_node2", "mco2_node3")) {
                    throw "Safety abort: database '$db' is not in CleanNodes allowlist."
                }
                Invoke-MySql -Query "DROP DATABASE IF EXISTS $db;" | Out-Null
            }
            Write-Output "[OK] Dropped authorized local node databases (mco2_node1..3); mco2_staging preserved."
        }

        foreach ($db in $AllowedLocalNodeDbs) {
            Invoke-MySql -Query "CREATE DATABASE IF NOT EXISTS $db CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;" | Out-Null
            Invoke-MySql -Database $db -SqlText $schemaBody | Out-Null
        }

        $prepareBody = [System.IO.File]::ReadAllText($PrepareSql, $Utf8NoBom)
        Invoke-MySql -Database "mco2_staging" -SqlText $prepareBody | Out-Null
        Write-Output "[OK] Normalized and fragmented first 20,000 rows into mco2_node1, mco2_node2, mco2_node3"

        if ($RegenerateSeeds) {
            $exports = @(
                @{ Db = "mco2_node1"; File = (Join-Path $DatasetsDir "node1_orders.sql"); Desc = "Node 1: Complete working dataset (first 20,000 records, IDs 1..20000)" },
                @{ Db = "mco2_node2"; File = (Join-Path $DatasetsDir "node2_orders_odd.sql"); Desc = "Node 2: Horizontal fragment - odd IDs (MOD(id, 2) = 1, 10,000 records)" },
                @{ Db = "mco2_node3"; File = (Join-Path $DatasetsDir "node3_orders_even.sql"); Desc = "Node 3: Horizontal fragment - even IDs (MOD(id, 2) = 0, 10,000 records)" }
            )
            foreach ($item in $exports) {
                $inserts = (Export-NodeInsertSql -Database $item.Db) -join "`n"
                $header = @"
-- Road Runner (STADVDB MCO2 Group 2) - $($item.Desc)
-- Import into an empty target database (no USE or DROP statements included):
--   mysql -u <user> -p <target_db> < $(Split-Path -Leaf $item.File)

SET NAMES utf8mb4;
SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

"@
                $fullContent = $header + $schemaBody.TrimEnd() + "`n`nSTART TRANSACTION;`n" + $inserts.TrimEnd() + "`nCOMMIT;`n"
                [System.IO.File]::WriteAllText($item.File, $fullContent, $Utf8NoBom)
                Write-Output "[OK] Regenerated $($item.File)"
            }
        }
    }

    # Primary validation on mco2_node1..3
    $validateBody = [System.IO.File]::ReadAllText($ValidateSql, $Utf8NoBom)
    $primaryReport = Invoke-MySql -Database "mco2_staging" -SqlText $validateBody -Table
    $primaryText = ($primaryReport -join "`n") + "`n"
    $primaryOutFile = Join-Path $ValidationDir "primary_validation$ReportSuffix.txt"
    [System.IO.File]::WriteAllText($primaryOutFile, $primaryText, $Utf8NoBom)
    if ($primaryText -notmatch "ALL_CORE_ASSERTIONS_PASS" -or $primaryText -match "\|\s*FAIL\s*\|") {
        throw "Primary validation failed! Check $primaryOutFile"
    }
    Write-Output "[OK] Primary validation passed -> $primaryOutFile"

    # Non-destructive clean-room reproducibility import into unique temporary DBs
    $runId = [System.Diagnostics.Process]::GetCurrentProcess().Id.ToString() + "_" + (Get-Date -Format "yyyyMMddHHmmss")
    $reproMap = @(
        @{ Db = "mco2_repro_${runId}_n1"; File = (Join-Path $DatasetsDir "node1_orders.sql") },
        @{ Db = "mco2_repro_${runId}_n2"; File = (Join-Path $DatasetsDir "node2_orders_odd.sql") },
        @{ Db = "mco2_repro_${runId}_n3"; File = (Join-Path $DatasetsDir "node3_orders_even.sql") }
    )
    foreach ($r in $reproMap) {
        if (-not (Test-Path $r.File -PathType Leaf)) {
            throw "Seed SQL file missing: $($r.File)"
        }
        $existsOut = Invoke-MySql -Query "SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '$($r.Db)';" -NoHeader
        if (([int]($existsOut | Select-Object -Last 1).ToString().Trim()) -ne 0) {
            throw "Safety abort: temporary database '$($r.Db)' unexpectedly exists."
        }
        Invoke-MySql -Query "CREATE DATABASE $($r.Db) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;" | Out-Null
        $CreatedTempDbs.Add($r.Db)
        $sqlArtifact = [System.IO.File]::ReadAllText($r.File, $Utf8NoBom)
        Invoke-MySql -Database $r.Db -SqlText $sqlArtifact | Out-Null
    }

    $reproValidateBody = $validateBody `
        -replace '\bmco2_node1\b', $reproMap[0].Db `
        -replace '\bmco2_node2\b', $reproMap[1].Db `
        -replace '\bmco2_node3\b', $reproMap[2].Db
    $reproReport = Invoke-MySql -Database "mco2_staging" -SqlText $reproValidateBody -Table
    $reproText = ($reproReport -join "`n") + "`n"
    $reproOutFile = Join-Path $ValidationDir "reproducibility_validation$ReportSuffix.txt"
    [System.IO.File]::WriteAllText($reproOutFile, $reproText, $Utf8NoBom)
    if ($reproText -notmatch "ALL_CORE_ASSERTIONS_PASS" -or $reproText -match "\|\s*FAIL\s*\|") {
        throw "Reproducibility validation failed! Check $reproOutFile"
    }
    Write-Output "[OK] Clean-room reproducibility validation passed -> $reproOutFile"
}
finally {
    foreach ($tmpDb in $CreatedTempDbs) {
        try {
            Invoke-MySql -Query "DROP DATABASE IF EXISTS $tmpDb;" | Out-Null
        } catch {
            Write-Warning "Failed to drop temporary database ${tmpDb}: $_"
        }
    }
    if ($UseDocker -and $ClientConfigReady) {
        docker exec $DockerContainer rm -f $ContainerCnf 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "Failed to remove temporary MySQL client config $ContainerCnf inside $DockerContainer."
        }
    }
}
