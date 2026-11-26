-- Road Runner (STADVDB MCO2 Group 2)
-- Independent validation suite for prepared node datasets.
-- Portable across MySQL 8.0+ (uses standard JOINs, no MySQL 8.0.31-only EXCEPT).
-- Validates:
--   - Full-table staging schema and 128-bit content integrity verification
--   - Complete canonical 5-column schema, index, engine, charset/collation checks on all 3 nodes
--   - Byte-exact bidirectional reconstruction and field-level equality

-- 1. Staging Source Integrity (schema, row count, unique IDs, key range, 128-bit content hash)
SELECT
  'SOURCE_INTEGRITY' AS check_group,
  COUNT(*) AS staging_total_rows,
  COUNT(DISTINCT id) AS staging_distinct_ids,
  MIN(id) AS staging_min_id,
  MAX(id) AS staging_max_id,
  BIT_XOR(CONV(SUBSTR(SHA2(CONCAT_WS('#', id, CAST(orderNumber AS BINARY), userId, CAST(deliveryDate AS BINARY), deliveryRiderId, createdAt, updatedAt), 256), 1, 16), 16, 10)) AS xor_hi,
  BIT_XOR(CONV(SUBSTR(SHA2(CONCAT_WS('#', id, CAST(orderNumber AS BINARY), userId, CAST(deliveryDate AS BINARY), deliveryRiderId, createdAt, updatedAt), 256), 17, 16), 16, 10)) AS xor_lo,
  CASE
    WHEN (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'mco2_staging' AND TABLE_NAME = 'Orders'
          AND COLUMN_NAME IN ('id','orderNumber','userId','deliveryDate','deliveryRiderId','createdAt','updatedAt')) = 7
      AND (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'mco2_staging' AND TABLE_NAME = 'Orders') = 7
      AND COUNT(*) = 1000000
      AND COUNT(DISTINCT id) = 1000000
      AND MIN(id) = 1
      AND MAX(id) = 1000000
      AND BIT_XOR(CONV(SUBSTR(SHA2(CONCAT_WS('#', id, CAST(orderNumber AS BINARY), userId, CAST(deliveryDate AS BINARY), deliveryRiderId, createdAt, updatedAt), 256), 1, 16), 16, 10)) = 15624891315769029473
      AND BIT_XOR(CONV(SUBSTR(SHA2(CONCAT_WS('#', id, CAST(orderNumber AS BINARY), userId, CAST(deliveryDate AS BINARY), deliveryRiderId, createdAt, updatedAt), 256), 17, 16), 16, 10)) = 17462702430818651746
    THEN 'PASS' ELSE 'FAIL'
  END AS status
FROM mco2_staging.Orders;

-- 2. Engine, Charset, Collation, and Auto-Increment Metadata across Nodes
SELECT
  n.node_db,
  t.TABLE_NAME,
  t.ENGINE,
  t.TABLE_COLLATION,
  t.AUTO_INCREMENT,
  CASE
    WHEN t.TABLE_NAME = 'Orders'
      AND t.ENGINE = 'InnoDB'
      AND t.TABLE_COLLATION = 'utf8mb4_0900_ai_ci'
      AND t.AUTO_INCREMENT IS NULL
    THEN 'PASS' ELSE 'FAIL'
  END AS status
FROM (
  SELECT 'mco2_node1' AS node_db
  UNION ALL SELECT 'mco2_node2'
  UNION ALL SELECT 'mco2_node3'
) n
LEFT JOIN information_schema.TABLES t
  ON t.TABLE_SCHEMA = n.node_db AND t.TABLE_NAME = 'Orders'
ORDER BY n.node_db;

-- 3. Complete Canonical Five-Column Schema Validation per Node
SELECT
  n.node_db,
  COUNT(c.COLUMN_NAME) AS actual_col_count,
  SUM(
    CASE
      WHEN e.ORDINAL_POSITION IS NOT NULL
        AND c.ORDINAL_POSITION = e.ORDINAL_POSITION
        AND c.COLUMN_NAME = e.COLUMN_NAME
        AND LOWER(c.COLUMN_TYPE) = e.COLUMN_TYPE
        AND c.IS_NULLABLE = e.IS_NULLABLE
        AND c.COLUMN_KEY = e.COLUMN_KEY
        AND COALESCE(c.CHARACTER_SET_NAME, '') = e.CHARACTER_SET_NAME
        AND COALESCE(c.COLLATION_NAME, '') = e.COLLATION_NAME
        AND COALESCE(c.EXTRA, '') = e.EXTRA
      THEN 1 ELSE 0
    END
  ) AS matched_canonical_cols,
  SUM(
    CASE
      WHEN e.ORDINAL_POSITION IS NULL
        OR c.ORDINAL_POSITION <> e.ORDINAL_POSITION
        OR LOWER(c.COLUMN_TYPE) <> e.COLUMN_TYPE
        OR c.IS_NULLABLE <> e.IS_NULLABLE
        OR c.COLUMN_KEY <> e.COLUMN_KEY
        OR COALESCE(c.CHARACTER_SET_NAME, '') <> e.CHARACTER_SET_NAME
        OR COALESCE(c.COLLATION_NAME, '') <> e.COLLATION_NAME
        OR COALESCE(c.EXTRA, '') <> e.EXTRA
      THEN 1 ELSE 0
    END
  ) AS extra_or_mismatched_cols,
  CASE
    WHEN COUNT(c.COLUMN_NAME) = 5
      AND SUM(
        CASE
          WHEN e.ORDINAL_POSITION IS NOT NULL
            AND c.ORDINAL_POSITION = e.ORDINAL_POSITION
            AND c.COLUMN_NAME = e.COLUMN_NAME
            AND LOWER(c.COLUMN_TYPE) = e.COLUMN_TYPE
            AND c.IS_NULLABLE = e.IS_NULLABLE
            AND c.COLUMN_KEY = e.COLUMN_KEY
            AND COALESCE(c.CHARACTER_SET_NAME, '') = e.CHARACTER_SET_NAME
            AND COALESCE(c.COLLATION_NAME, '') = e.COLLATION_NAME
            AND COALESCE(c.EXTRA, '') = e.EXTRA
          THEN 1 ELSE 0
        END
      ) = 5
    THEN 'PASS' ELSE 'FAIL'
  END AS status
FROM (
  SELECT 'mco2_node1' AS node_db
  UNION ALL SELECT 'mco2_node2'
  UNION ALL SELECT 'mco2_node3'
) n
LEFT JOIN information_schema.COLUMNS c
  ON c.TABLE_SCHEMA = n.node_db AND c.TABLE_NAME = 'Orders'
LEFT JOIN (
  SELECT 1 AS ORDINAL_POSITION, 'id' AS COLUMN_NAME, 'int' AS COLUMN_TYPE, 'NO' AS IS_NULLABLE, 'PRI' AS COLUMN_KEY, '' AS CHARACTER_SET_NAME, '' AS COLLATION_NAME, '' AS EXTRA
  UNION ALL SELECT 2, 'orderNumber', 'varchar(50)', 'NO', 'UNI', 'utf8mb4', 'utf8mb4_0900_ai_ci', ''
  UNION ALL SELECT 3, 'userId', 'int', 'NO', '', '', '', ''
  UNION ALL SELECT 4, 'deliveryDate', 'date', 'NO', '', '', '', ''
  UNION ALL SELECT 5, 'deliveryRiderId', 'int', 'NO', '', '', '', ''
) e
  ON c.COLUMN_NAME = e.COLUMN_NAME
GROUP BY n.node_db
ORDER BY n.node_db;

-- 4. Canonical Index Validation per Node (PRIMARY on id + single-column UNIQUE on orderNumber)
SELECT
  n.node_db,
  COUNT(s.INDEX_NAME) AS total_index_cols,
  SUM(CASE WHEN s.INDEX_NAME = 'PRIMARY' AND s.NON_UNIQUE = 0 AND s.SEQ_IN_INDEX = 1 AND s.COLUMN_NAME = 'id' THEN 1 ELSE 0 END) AS has_pk_id,
  SUM(CASE WHEN s.INDEX_NAME <> 'PRIMARY' AND s.NON_UNIQUE = 0 AND s.SEQ_IN_INDEX = 1 AND s.COLUMN_NAME = 'orderNumber' THEN 1 ELSE 0 END) AS has_uq_orderNumber,
  CASE
    WHEN COUNT(s.INDEX_NAME) = 2
      AND SUM(CASE WHEN s.INDEX_NAME = 'PRIMARY' AND s.NON_UNIQUE = 0 AND s.SEQ_IN_INDEX = 1 AND s.COLUMN_NAME = 'id' THEN 1 ELSE 0 END) = 1
      AND SUM(CASE WHEN s.INDEX_NAME <> 'PRIMARY' AND s.NON_UNIQUE = 0 AND s.SEQ_IN_INDEX = 1 AND s.COLUMN_NAME = 'orderNumber' THEN 1 ELSE 0 END) = 1
    THEN 'PASS' ELSE 'FAIL'
  END AS status
FROM (
  SELECT 'mco2_node1' AS node_db
  UNION ALL SELECT 'mco2_node2'
  UNION ALL SELECT 'mco2_node3'
) n
LEFT JOIN information_schema.STATISTICS s
  ON s.TABLE_SCHEMA = n.node_db AND s.TABLE_NAME = 'Orders'
GROUP BY n.node_db
ORDER BY n.node_db;

-- 5. Detailed Column Inspection across All Three Nodes
SELECT
  TABLE_SCHEMA AS node_db,
  ORDINAL_POSITION,
  COLUMN_NAME,
  COLUMN_TYPE,
  IS_NULLABLE,
  COLUMN_KEY,
  CHARACTER_SET_NAME,
  COLLATION_NAME,
  EXTRA
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA IN ('mco2_node1', 'mco2_node2', 'mco2_node3')
  AND TABLE_NAME = 'Orders'
ORDER BY TABLE_SCHEMA, ORDINAL_POSITION;

-- 6. Row Counts, Key Ranges, Null Checks, Uniqueness, and Odd/Even Parity
SELECT
  'mco2_node1' AS node_db,
  COUNT(*) AS row_count,
  COUNT(DISTINCT id) AS distinct_ids,
  COUNT(DISTINCT orderNumber) AS distinct_orderNumbers_ci,
  COUNT(DISTINCT CAST(orderNumber AS BINARY)) AS distinct_orderNumbers_exact,
  MIN(id) AS min_id,
  MAX(id) AS max_id,
  SUM(CASE WHEN id IS NULL OR orderNumber IS NULL OR userId IS NULL OR deliveryDate IS NULL OR deliveryRiderId IS NULL THEN 1 ELSE 0 END) AS null_violations,
  SUM(CASE WHEN MOD(id, 2) = 1 THEN 1 ELSE 0 END) AS odd_ids,
  SUM(CASE WHEN MOD(id, 2) = 0 THEN 1 ELSE 0 END) AS even_ids
FROM mco2_node1.Orders
UNION ALL
SELECT
  'mco2_node2' AS node_db,
  COUNT(*) AS row_count,
  COUNT(DISTINCT id) AS distinct_ids,
  COUNT(DISTINCT orderNumber) AS distinct_orderNumbers_ci,
  COUNT(DISTINCT CAST(orderNumber AS BINARY)) AS distinct_orderNumbers_exact,
  MIN(id) AS min_id,
  MAX(id) AS max_id,
  SUM(CASE WHEN id IS NULL OR orderNumber IS NULL OR userId IS NULL OR deliveryDate IS NULL OR deliveryRiderId IS NULL THEN 1 ELSE 0 END) AS null_violations,
  SUM(CASE WHEN MOD(id, 2) = 1 THEN 1 ELSE 0 END) AS odd_ids,
  SUM(CASE WHEN MOD(id, 2) = 0 THEN 1 ELSE 0 END) AS even_ids
FROM mco2_node2.Orders
UNION ALL
SELECT
  'mco2_node3' AS node_db,
  COUNT(*) AS row_count,
  COUNT(DISTINCT id) AS distinct_ids,
  COUNT(DISTINCT orderNumber) AS distinct_orderNumbers_ci,
  COUNT(DISTINCT CAST(orderNumber AS BINARY)) AS distinct_orderNumbers_exact,
  MIN(id) AS min_id,
  MAX(id) AS max_id,
  SUM(CASE WHEN id IS NULL OR orderNumber IS NULL OR userId IS NULL OR deliveryDate IS NULL OR deliveryRiderId IS NULL THEN 1 ELSE 0 END) AS null_violations,
  SUM(CASE WHEN MOD(id, 2) = 1 THEN 1 ELSE 0 END) AS odd_ids,
  SUM(CASE WHEN MOD(id, 2) = 0 THEN 1 ELSE 0 END) AS even_ids
FROM mco2_node3.Orders;

-- 7. Disjointness Check (Node 2 intersect Node 3 must be 0)
SELECT
  'DISJOINTNESS_CHECK' AS check_group,
  COUNT(*) AS overlap_count,
  CASE WHEN COUNT(*) = 0 THEN 'PASS' ELSE 'FAIL' END AS status
FROM mco2_node2.Orders n2
INNER JOIN mco2_node3.Orders n3 ON n2.id = n3.id;

-- 8. Byte-Exact Bidirectional Reconstruction Check ((Node 2 U Node 3) == Node 1)
SELECT
  'EXACT_RECONSTRUCTION_CHECK' AS check_group,
  (SELECT COUNT(*) FROM (
    SELECT id FROM mco2_node2.Orders
    UNION ALL
    SELECT id FROM mco2_node3.Orders
  ) uc) AS union_total_rows,
  (SELECT COUNT(*) FROM mco2_node1.Orders n1
   LEFT JOIN (
     SELECT id FROM mco2_node2.Orders
     UNION ALL
     SELECT id FROM mco2_node3.Orders
   ) u ON n1.id = u.id
   WHERE u.id IS NULL) AS missing_in_union,
  (SELECT COUNT(*) FROM (
     SELECT id FROM mco2_node2.Orders
     UNION ALL
     SELECT id FROM mco2_node3.Orders
   ) u
   LEFT JOIN mco2_node1.Orders n1 ON u.id = n1.id
   WHERE n1.id IS NULL) AS unexpected_in_union,
  (SELECT COUNT(*) FROM (
     SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM mco2_node2.Orders
     UNION ALL
     SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM mco2_node3.Orders
   ) u
   INNER JOIN mco2_node1.Orders n1 ON u.id = n1.id
   WHERE CAST(u.orderNumber AS BINARY) <> CAST(n1.orderNumber AS BINARY)
      OR u.userId <> n1.userId
      OR u.deliveryDate <> n1.deliveryDate
      OR u.deliveryRiderId <> n1.deliveryRiderId) AS field_mismatch_count,
  CASE
    WHEN (SELECT COUNT(*) FROM (SELECT id FROM mco2_node2.Orders UNION ALL SELECT id FROM mco2_node3.Orders) uc) = 20000
      AND (SELECT COUNT(*) FROM mco2_node1.Orders n1
           LEFT JOIN (SELECT id FROM mco2_node2.Orders UNION ALL SELECT id FROM mco2_node3.Orders) u ON n1.id = u.id
           WHERE u.id IS NULL) = 0
      AND (SELECT COUNT(*) FROM (SELECT id FROM mco2_node2.Orders UNION ALL SELECT id FROM mco2_node3.Orders) u
           LEFT JOIN mco2_node1.Orders n1 ON u.id = n1.id
           WHERE n1.id IS NULL) = 0
      AND (SELECT COUNT(*) FROM (
             SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM mco2_node2.Orders
             UNION ALL
             SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM mco2_node3.Orders
           ) u
           INNER JOIN mco2_node1.Orders n1 ON u.id = n1.id
           WHERE CAST(u.orderNumber AS BINARY) <> CAST(n1.orderNumber AS BINARY)
              OR u.userId <> n1.userId
              OR u.deliveryDate <> n1.deliveryDate
              OR u.deliveryRiderId <> n1.deliveryRiderId) = 0
    THEN 'PASS' ELSE 'FAIL'
  END AS status;

-- 9. Bidirectional Full Record-Value Fidelity vs. Original Staging First 20,000 Rows
SELECT
  'STAGING_FIDELITY_CHECK' AS check_group,
  COUNT(*) AS staging_selected_count,
  (SELECT COUNT(*) FROM mco2_node1.Orders n1
   LEFT JOIN (
     SELECT id FROM mco2_staging.Orders ORDER BY id ASC LIMIT 20000
   ) s2 ON n1.id = s2.id
   WHERE s2.id IS NULL) AS unexpected_in_node1,
  SUM(
    CASE
      WHEN n1.id IS NULL
        OR s.id IS NULL
        OR CAST(n1.orderNumber AS BINARY) <> CAST(s.orderNumber AS BINARY)
        OR n1.userId <> s.userId
        OR n1.deliveryRiderId <> s.deliveryRiderId
        OR (
          s.deliveryDate REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          AND DATE_FORMAT(n1.deliveryDate, '%Y-%m-%d') <> s.deliveryDate
        )
        OR (
          s.deliveryDate REGEXP '^[0-9]{2}/[0-9]{2}/[0-9]{4}$'
          AND DATE_FORMAT(n1.deliveryDate, '%m/%d/%Y') <> s.deliveryDate
        )
        OR s.deliveryDate NOT REGEXP '^([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}/[0-9]{2}/[0-9]{4})$'
      THEN 1 ELSE 0
    END
  ) AS mismatched_or_missing_records,
  CASE
    WHEN COUNT(*) = 20000
      AND (SELECT COUNT(*) FROM mco2_node1.Orders n1
           LEFT JOIN (SELECT id FROM mco2_staging.Orders ORDER BY id ASC LIMIT 20000) s2 ON n1.id = s2.id
           WHERE s2.id IS NULL) = 0
      AND SUM(
        CASE
          WHEN n1.id IS NULL OR s.id IS NULL
            OR CAST(n1.orderNumber AS BINARY) <> CAST(s.orderNumber AS BINARY)
            OR n1.userId <> s.userId OR n1.deliveryRiderId <> s.deliveryRiderId
            OR (s.deliveryDate REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND DATE_FORMAT(n1.deliveryDate, '%Y-%m-%d') <> s.deliveryDate)
            OR (s.deliveryDate REGEXP '^[0-9]{2}/[0-9]{2}/[0-9]{4}$' AND DATE_FORMAT(n1.deliveryDate, '%m/%d/%Y') <> s.deliveryDate)
            OR s.deliveryDate NOT REGEXP '^([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}/[0-9]{2}/[0-9]{4})$'
          THEN 1 ELSE 0
        END
      ) = 0
    THEN 'PASS' ELSE 'FAIL'
  END AS status
FROM (
  SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId
  FROM mco2_staging.Orders
  ORDER BY id ASC
  LIMIT 20000
) s
LEFT JOIN mco2_node1.Orders n1 ON s.id = n1.id;

-- 10. Comprehensive Acceptance Gate (incorporates source, schema, index, parity, and exact reconstruction checks)
SELECT
  CASE
    WHEN
      -- Staging schema, counts, and 128-bit content hash
      (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'mco2_staging' AND TABLE_NAME = 'Orders'
       AND COLUMN_NAME IN ('id','orderNumber','userId','deliveryDate','deliveryRiderId','createdAt','updatedAt')) = 7
      AND (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'mco2_staging' AND TABLE_NAME = 'Orders') = 7
      AND (SELECT COUNT(*) FROM mco2_staging.Orders) = 1000000
      AND (SELECT COUNT(DISTINCT id) FROM mco2_staging.Orders) = 1000000
      AND (SELECT MIN(id) FROM mco2_staging.Orders) = 1
      AND (SELECT MAX(id) FROM mco2_staging.Orders) = 1000000
      AND (SELECT BIT_XOR(CONV(SUBSTR(SHA2(CONCAT_WS('#', id, CAST(orderNumber AS BINARY), userId, CAST(deliveryDate AS BINARY), deliveryRiderId, createdAt, updatedAt), 256), 1, 16), 16, 10)) FROM mco2_staging.Orders) = 15624891315769029473
      AND (SELECT BIT_XOR(CONV(SUBSTR(SHA2(CONCAT_WS('#', id, CAST(orderNumber AS BINARY), userId, CAST(deliveryDate AS BINARY), deliveryRiderId, createdAt, updatedAt), 256), 17, 16), 16, 10)) FROM mco2_staging.Orders) = 17462702430818651746

      -- Table engine, collation, and no AUTO_INCREMENT across all 3 nodes
      AND (SELECT COUNT(*) FROM information_schema.TABLES
           WHERE TABLE_SCHEMA IN ('mco2_node1','mco2_node2','mco2_node3')
             AND TABLE_NAME = 'Orders'
             AND ENGINE = 'InnoDB'
             AND TABLE_COLLATION = 'utf8mb4_0900_ai_ci'
             AND AUTO_INCREMENT IS NULL) = 3

      -- Exact canonical 5 columns on EVERY node (catches equally wrong schemas too)
      AND (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'mco2_node1' AND TABLE_NAME = 'Orders') = 5
      AND (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'mco2_node2' AND TABLE_NAME = 'Orders') = 5
      AND (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'mco2_node3' AND TABLE_NAME = 'Orders') = 5
      AND (
        SELECT COUNT(*)
        FROM information_schema.COLUMNS c
        INNER JOIN (
          SELECT 'mco2_node1' AS node_db UNION ALL SELECT 'mco2_node2' UNION ALL SELECT 'mco2_node3'
        ) n ON c.TABLE_SCHEMA = n.node_db AND c.TABLE_NAME = 'Orders'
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
      ) = 15

      -- Exact indexes on all 3 nodes (PRIMARY on id + single-column UNIQUE on orderNumber)
      AND (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA IN ('mco2_node1','mco2_node2','mco2_node3') AND TABLE_NAME = 'Orders') = 6
      AND (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA IN ('mco2_node1','mco2_node2','mco2_node3') AND TABLE_NAME = 'Orders' AND INDEX_NAME = 'PRIMARY' AND NON_UNIQUE = 0 AND SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'id') = 3
      AND (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA IN ('mco2_node1','mco2_node2','mco2_node3') AND TABLE_NAME = 'Orders' AND INDEX_NAME <> 'PRIMARY' AND NON_UNIQUE = 0 AND SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'orderNumber') = 3

      -- Row counts, uniqueness, nullability, odd/even parity
      AND (SELECT COUNT(*) FROM mco2_node1.Orders) = 20000
      AND (SELECT COUNT(DISTINCT id) FROM mco2_node1.Orders) = 20000
      AND (SELECT COUNT(DISTINCT orderNumber) FROM mco2_node1.Orders) = 20000
      AND (SELECT COUNT(*) FROM mco2_node2.Orders) = 10000
      AND (SELECT COUNT(DISTINCT id) FROM mco2_node2.Orders) = 10000
      AND (SELECT COUNT(DISTINCT orderNumber) FROM mco2_node2.Orders) = 10000
      AND (SELECT COUNT(*) FROM mco2_node3.Orders) = 10000
      AND (SELECT COUNT(DISTINCT id) FROM mco2_node3.Orders) = 10000
      AND (SELECT COUNT(DISTINCT orderNumber) FROM mco2_node3.Orders) = 10000
      AND (SELECT COUNT(*) FROM mco2_node1.Orders WHERE id IS NULL OR orderNumber IS NULL OR userId IS NULL OR deliveryDate IS NULL OR deliveryRiderId IS NULL) = 0
      AND (SELECT COUNT(*) FROM mco2_node2.Orders WHERE MOD(id, 2) <> 1) = 0
      AND (SELECT COUNT(*) FROM mco2_node3.Orders WHERE MOD(id, 2) <> 0) = 0

      -- Disjointness + byte-exact bidirectional reconstruction
      AND (SELECT COUNT(*) FROM mco2_node2.Orders n2 INNER JOIN mco2_node3.Orders n3 ON n2.id = n3.id) = 0
      AND (SELECT COUNT(*) FROM mco2_node1.Orders n1 LEFT JOIN (SELECT id FROM mco2_node2.Orders UNION ALL SELECT id FROM mco2_node3.Orders) u ON n1.id = u.id WHERE u.id IS NULL) = 0
      AND (SELECT COUNT(*) FROM (SELECT id FROM mco2_node2.Orders UNION ALL SELECT id FROM mco2_node3.Orders) u LEFT JOIN mco2_node1.Orders n1 ON u.id = n1.id WHERE n1.id IS NULL) = 0
      AND (SELECT COUNT(*) FROM (
             SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM mco2_node2.Orders
             UNION ALL
             SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM mco2_node3.Orders
           ) u
           INNER JOIN mco2_node1.Orders n1 ON u.id = n1.id
           WHERE CAST(u.orderNumber AS BINARY) <> CAST(n1.orderNumber AS BINARY)
              OR u.userId <> n1.userId
              OR u.deliveryDate <> n1.deliveryDate
              OR u.deliveryRiderId <> n1.deliveryRiderId) = 0

      -- Bidirectional byte-exact staging fidelity for first 20,000 rows
      AND (SELECT COUNT(*) FROM mco2_node1.Orders n1 LEFT JOIN (SELECT id FROM mco2_staging.Orders ORDER BY id ASC LIMIT 20000) s2 ON n1.id = s2.id WHERE s2.id IS NULL) = 0
      AND (SELECT SUM(CASE
            WHEN n1.id IS NULL OR s.id IS NULL
              OR CAST(n1.orderNumber AS BINARY) <> CAST(s.orderNumber AS BINARY)
              OR n1.userId <> s.userId OR n1.deliveryRiderId <> s.deliveryRiderId
              OR (s.deliveryDate REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND DATE_FORMAT(n1.deliveryDate, '%Y-%m-%d') <> s.deliveryDate)
              OR (s.deliveryDate REGEXP '^[0-9]{2}/[0-9]{2}/[0-9]{4}$' AND DATE_FORMAT(n1.deliveryDate, '%m/%d/%Y') <> s.deliveryDate)
              OR s.deliveryDate NOT REGEXP '^([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}/[0-9]{2}/[0-9]{4})$'
            THEN 1 ELSE 0 END)
           FROM (SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId FROM mco2_staging.Orders ORDER BY id ASC LIMIT 20000) s
           LEFT JOIN mco2_node1.Orders n1 ON s.id = n1.id) = 0
    THEN 'ALL_CORE_ASSERTIONS_PASS'
    ELSE 'VALIDATION_FAILED'
  END AS overall_gate;
