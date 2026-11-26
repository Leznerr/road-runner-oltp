param(
    [string]$EnvFile = "",
    [string]$ProjectName = ""
)

$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $OutputEncoding

$RepoRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($EnvFile)) {
    $EnvFile = Join-Path $RepoRoot ".env"
}
if (-not (Test-Path $EnvFile -PathType Leaf)) {
    throw "Environment file not found at '$EnvFile'. Copy .env.example to .env and configure local credentials first."
}

$envMap = @{}
Get-Content $EnvFile | ForEach-Object {
    if ($_ -match '^([^#=]+)=(.*)$') {
        $envMap[$matches[1].Trim()] = $matches[2].Trim()
    }
}

$appUser = if ($envMap['MYSQL_APP_USER']) { $envMap['MYSQL_APP_USER'] } else { "roadrunner_app" }
$appPass = $envMap['MYSQL_APP_PASSWORD']
if ([string]::IsNullOrWhiteSpace($appPass)) {
    throw "MYSQL_APP_PASSWORD is missing or empty in $EnvFile."
}
if ($appPass -eq "replace_with_local_app_password") {
    throw "MYSQL_APP_PASSWORD in $EnvFile still uses the placeholder value."
}

$composeArgs = @("--env-file", $EnvFile, "-f", (Join-Path $RepoRoot "compose.yaml"))
if (-not [string]::IsNullOrWhiteSpace($ProjectName)) {
    $composeArgs += @("-p", $ProjectName)
}

$nodes = @(
    @{ Service = "node1-central"; Db = "roadrunner_central"; ExpectedRows = 20000; Parity = "ALL" },
    @{ Service = "node2-odd";     Db = "roadrunner_shard_odd"; ExpectedRows = 10000; Parity = "ODD" },
    @{ Service = "node3-even";    Db = "roadrunner_shard_even"; ExpectedRows = 10000; Parity = "EVEN" }
)

$cnfPath = "/tmp/.roadrunner_verify_$([System.Diagnostics.Process]::GetCurrentProcess().Id).cnf"
$cnfContent = "[client]`nuser=$appUser`npassword=$appPass`n"

function Invoke-ComposeMySql {
    param([string]$Service, [string]$Database, [string]$SqlText, [switch]$RawRows)
    $flags = if ($RawRows) { @("-N", "-B") } else { @("-t") }
    $out = $SqlText | docker compose @composeArgs exec -T $Service mysql "--defaults-extra-file=$cnfPath" @flags $Database 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "Query failed on service '$Service' ($Database): $($out -join "`n")"
    }
    return $out
}

$nodeData = @{}

try {
    foreach ($n in $nodes) {
        $initOut = $cnfContent | docker compose @composeArgs exec -T $n.Service sh -c "umask 077 && cat > $cnfPath" 2>&1
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to create temporary client config on $($n.Service): $($initOut -join "`n")"
        }

        # 1. Verify non-root user privileges are strictly scoped to the node database
        $grants = (Invoke-ComposeMySql -Service $n.Service -Database $n.Db -SqlText "SHOW GRANTS FOR CURRENT_USER();" -RawRows) -join "`n"
        if ($grants -match "ON \*\.\*" -and $grants -notmatch "GRANT USAGE ON \*\.\*") {
            throw "Unexpected global privileges for '$appUser' on $($n.Service): $grants"
        }
        $grantsNorm = $grants -replace '\\\\_', '_' -replace '\\_', '_'
        if ($grantsNorm -notmatch [regex]::Escape('`' + $n.Db + '`.*')) {
            throw "Missing expected database privilege for '$appUser' on $($n.Db). Actual grants: $grants"
        }

        # 2. Verify InnoDB, charset/collation, canonical 5 columns, exact 2 indexes, counts, and parity
        $checkSql = @"
SELECT
  t.ENGINE,
  t.TABLE_COLLATION,
  COALESCE(CAST(t.AUTO_INCREMENT AS CHAR), 'NULL'),
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders'),
  (SELECT COUNT(*)
   FROM information_schema.COLUMNS c
   INNER JOIN (
     SELECT 1 AS ORDINAL_POSITION, 'id' AS COLUMN_NAME, 'int' AS COLUMN_TYPE, 'NO' AS IS_NULLABLE, 'PRI' AS COLUMN_KEY, '' AS CHARACTER_SET_NAME, '' AS COLLATION_NAME, '' AS EXTRA
     UNION ALL SELECT 2, 'orderNumber', 'varchar(50)', 'NO', 'UNI', 'utf8mb4', 'utf8mb4_0900_ai_ci', ''
     UNION ALL SELECT 3, 'userId', 'int', 'NO', '', '', '', ''
     UNION ALL SELECT 4, 'deliveryDate', 'date', 'NO', '', '', '', ''
     UNION ALL SELECT 5, 'deliveryRiderId', 'int', 'NO', '', '', '', ''
   ) e ON c.ORDINAL_POSITION = e.ORDINAL_POSITION
      AND c.COLUMN_NAME = e.COLUMN_NAME
      AND LOWER(c.COLUMN_TYPE) = e.COLUMN_TYPE
      AND c.IS_NULLABLE = e.IS_NULLABLE
      AND c.COLUMN_KEY = e.COLUMN_KEY
      AND COALESCE(c.CHARACTER_SET_NAME, '') = e.CHARACTER_SET_NAME
      AND COALESCE(c.COLLATION_NAME, '') = e.COLLATION_NAME
      AND COALESCE(c.EXTRA, '') = e.EXTRA
   WHERE c.TABLE_SCHEMA = DATABASE() AND c.TABLE_NAME = 'Orders'),
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders'),
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders' AND INDEX_NAME = 'PRIMARY' AND NON_UNIQUE = 0 AND SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'id'),
  (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Orders' AND INDEX_NAME <> 'PRIMARY' AND NON_UNIQUE = 0 AND SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'orderNumber'),
  (SELECT COUNT(*) FROM Orders),
  (SELECT COUNT(DISTINCT id) FROM Orders),
  (SELECT COUNT(DISTINCT orderNumber) FROM Orders),
  (SELECT COUNT(DISTINCT CAST(orderNumber AS BINARY)) FROM Orders),
  (SELECT COUNT(*) FROM Orders WHERE id IS NULL OR orderNumber IS NULL OR userId IS NULL OR deliveryDate IS NULL OR deliveryRiderId IS NULL),
  (SELECT SUM(CASE WHEN MOD(id, 2) = 1 THEN 1 ELSE 0 END) FROM Orders),
  (SELECT SUM(CASE WHEN MOD(id, 2) = 0 THEN 1 ELSE 0 END) FROM Orders)
FROM information_schema.TABLES t
WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME = 'Orders';
"@
        $metaLine = (Invoke-ComposeMySql -Service $n.Service -Database $n.Db -SqlText $checkSql -RawRows | Select-Object -Last 1).ToString().Trim()
        $p = $metaLine -split "`t"
        if ($p.Count -ne 15) { throw "Unexpected metadata columns on $($n.Service): $metaLine" }
        if ($p[0] -ne "InnoDB" -or $p[1] -ne "utf8mb4_0900_ai_ci" -or $p[2] -ne "NULL") {
            throw "Table engine/collation/auto_increment mismatch on $($n.Service): $($p[0..2] -join ',')"
        }
        if ($p[3] -ne "5" -or $p[4] -ne "5") {
            throw "Canonical 5-column schema check failed on $($n.Service): actual=$($p[3]) matched=$($p[4])"
        }
        if ($p[5] -ne "2" -or $p[6] -ne "1" -or $p[7] -ne "1") {
            throw "Index check failed on $($n.Service): total=$($p[5]) pk=$($p[6]) uq=$($p[7])"
        }
        if ([int]$p[8] -ne $n.ExpectedRows -or [int]$p[9] -ne $n.ExpectedRows -or [int]$p[10] -ne $n.ExpectedRows -or [int]$p[11] -ne $n.ExpectedRows) {
            throw "Row count or uniqueness mismatch on $($n.Service): count=$($p[8]) ids=$($p[9]) ci=$($p[10]) exact=$($p[11])"
        }
        if ([int]$p[12] -ne 0) {
            throw "NULL violation detected on $($n.Service): $($p[12])"
        }
        if ($n.Parity -eq "ODD" -and ([int]$p[13] -ne 10000 -or [int]$p[14] -ne 0)) {
            throw "Odd-ID parity violation on $($n.Service): odd=$($p[13]) even=$($p[14])"
        }
        if ($n.Parity -eq "EVEN" -and ([int]$p[13] -ne 0 -or [int]$p[14] -ne 10000)) {
            throw "Even-ID parity violation on $($n.Service): odd=$($p[13]) even=$($p[14])"
        }

        # 3. Export deterministic ordered rows for cross-instance byte-exact reconstruction check
        $rows = Invoke-ComposeMySql -Service $n.Service -Database $n.Db -SqlText "SELECT CONCAT_WS('|', id, orderNumber, userId, DATE_FORMAT(deliveryDate, '%Y-%m-%d'), deliveryRiderId) FROM Orders ORDER BY id ASC;" -RawRows
        $nodeData[$n.Service] = @($rows | ForEach-Object { $_.ToString().TrimEnd("`r") } | Where-Object { $_ -ne "" })
        Write-Output "[OK] $($n.Service) ($($n.Db)): $($nodeData[$n.Service].Count) rows, InnoDB utf8mb4_0900_ai_ci, canonical 5-col schema, scoped user '$appUser'"
    }

    # 4. Cross-instance disjointness and byte-exact full-record reconstruction
    $n1Rows = $nodeData["node1-central"]
    $n2Rows = $nodeData["node2-odd"]
    $n3Rows = $nodeData["node3-even"]

    $n2Ids = [System.Collections.Generic.HashSet[int]]::new()
    foreach ($line in $n2Rows) {
        $id = [int](($line -split '\|', 2)[0])
        if (-not $n2Ids.Add($id)) { throw "Duplicate ID $id in node2-odd" }
    }
    $overlap = 0
    foreach ($line in $n3Rows) {
        $id = [int](($line -split '\|', 2)[0])
        if ($n2Ids.Contains($id)) { $overlap++ }
    }
    if ($overlap -ne 0) {
        throw "Disjointness failure: $overlap overlapping IDs between node2-odd and node3-even."
    }

    $combined = @($n2Rows + $n3Rows) | Sort-Object { [int](($_ -split '\|', 2)[0]) }
    if ($combined.Count -ne $n1Rows.Count) {
        throw "Reconstruction count mismatch: combined=$($combined.Count) vs central=$($n1Rows.Count)"
    }
    $mismatches = 0
    for ($i = 0; $i -lt $n1Rows.Count; $i++) {
        if (-not [string]::Equals($n1Rows[$i], $combined[$i], [System.StringComparison]::Ordinal)) {
            $mismatches++
        }
    }
    if ($mismatches -ne 0) {
        throw "Byte-exact cross-instance reconstruction failed with $mismatches mismatched row(s)."
    }

    Write-Output "[OK] Cross-instance disjointness verified: 0 overlapping IDs"
    Write-Output "[OK] Cross-instance byte-exact reconstruction verified: 20,000/20,000 rows identical"
    Write-Output "ALL_THREE_NODES_VERIFIED"
}
finally {
    foreach ($n in $nodes) {
        docker compose @composeArgs exec -T $n.Service rm -f $cnfPath 2>&1 | Out-Null
    }
}
