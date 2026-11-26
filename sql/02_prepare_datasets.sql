-- Road Runner (STADVDB MCO2 Group 2)
-- Reproducible extraction, strict date normalization, and horizontal fragmentation
-- from mco2_staging.Orders into mco2_node1, mco2_node2, and mco2_node3.
--
-- Prerequisites:
--   1. mco2_staging.Orders contains the unmodified 1,000,000 source records
--      matching the authenticated faker_Orders.sql dump.
--   2. sql/01_schema.sql has been applied to mco2_node1, mco2_node2, mco2_node3.

SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

DROP PROCEDURE IF EXISTS mco2_staging.sp_prepare_orders_datasets;

DELIMITER $$
CREATE PROCEDURE mco2_staging.sp_prepare_orders_datasets()
BEGIN
  DECLARE v_staging_cols INT DEFAULT 0;
  DECLARE v_staging_count BIGINT DEFAULT 0;
  DECLARE v_staging_distinct_ids BIGINT DEFAULT 0;
  DECLARE v_staging_min_id INT DEFAULT 0;
  DECLARE v_staging_max_id INT DEFAULT 0;
  DECLARE v_xor_hi BIGINT UNSIGNED DEFAULT 0;
  DECLARE v_xor_lo BIGINT UNSIGNED DEFAULT 0;
  DECLARE v_n1_existing INT DEFAULT 0;
  DECLARE v_n2_existing INT DEFAULT 0;
  DECLARE v_n3_existing INT DEFAULT 0;
  DECLARE v_selected_count INT DEFAULT 0;
  DECLARE v_invalid_count INT DEFAULT 0;

  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    ROLLBACK;
    RESIGNAL;
  END;

  -- 1. Guard source schema and full-table content integrity
  SELECT COUNT(*)
  INTO v_staging_cols
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = 'mco2_staging'
    AND TABLE_NAME = 'Orders'
    AND COLUMN_NAME IN ('id','orderNumber','userId','deliveryDate','deliveryRiderId','createdAt','updatedAt');

  IF v_staging_cols <> 7 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Staging validation failed: unexpected source column structure in mco2_staging.Orders.';
  END IF;

  SELECT
    COUNT(*),
    COUNT(DISTINCT id),
    MIN(id),
    MAX(id),
    BIT_XOR(CONV(SUBSTR(SHA2(CONCAT_WS('#', id, CAST(orderNumber AS BINARY), userId, CAST(deliveryDate AS BINARY), deliveryRiderId, createdAt, updatedAt), 256), 1, 16), 16, 10)),
    BIT_XOR(CONV(SUBSTR(SHA2(CONCAT_WS('#', id, CAST(orderNumber AS BINARY), userId, CAST(deliveryDate AS BINARY), deliveryRiderId, createdAt, updatedAt), 256), 17, 16), 16, 10))
  INTO
    v_staging_count,
    v_staging_distinct_ids,
    v_staging_min_id,
    v_staging_max_id,
    v_xor_hi,
    v_xor_lo
  FROM mco2_staging.Orders;

  IF v_staging_count <> 1000000
     OR v_staging_distinct_ids <> 1000000
     OR v_staging_min_id <> 1
     OR v_staging_max_id <> 1000000
     OR v_xor_hi <> 15624891315769029473
     OR v_xor_lo <> 17462702430818651746 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Staging validation failed: mco2_staging.Orders failed count, key-range, or 128-bit content integrity verification.';
  END IF;

  -- 2. Guard against silent duplication or accidental overwrite on re-run
  SELECT COUNT(*) INTO v_n1_existing FROM mco2_node1.Orders;
  SELECT COUNT(*) INTO v_n2_existing FROM mco2_node2.Orders;
  SELECT COUNT(*) INTO v_n3_existing FROM mco2_node3.Orders;
  IF v_n1_existing > 0 OR v_n2_existing > 0 OR v_n3_existing > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Target node table(s) are non-empty. Refusing to duplicate or overwrite existing data.';
  END IF;

  -- 3. Validate the first 20,000 records (ordered by ascending id) before inserting
  SELECT
    COUNT(*),
    SUM(
      CASE
        WHEN id IS NULL
          OR orderNumber IS NULL
          OR CHAR_LENGTH(orderNumber) > 50
          OR userId IS NULL
          OR deliveryDate IS NULL
          OR deliveryRiderId IS NULL
        THEN 1
        WHEN deliveryDate REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
          CASE
            WHEN STR_TO_DATE(deliveryDate, '%Y-%m-%d') IS NULL
              OR DATE_FORMAT(STR_TO_DATE(deliveryDate, '%Y-%m-%d'), '%Y-%m-%d') <> deliveryDate
            THEN 1 ELSE 0
          END
        WHEN deliveryDate REGEXP '^[0-9]{2}/[0-9]{2}/[0-9]{4}$' THEN
          CASE
            WHEN STR_TO_DATE(deliveryDate, '%m/%d/%Y') IS NULL
              OR DATE_FORMAT(STR_TO_DATE(deliveryDate, '%m/%d/%Y'), '%m/%d/%Y') <> deliveryDate
            THEN 1 ELSE 0
          END
        ELSE 1
      END
    )
  INTO v_selected_count, v_invalid_count
  FROM (
    SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId
    FROM mco2_staging.Orders
    ORDER BY id ASC
    LIMIT 20000
  ) AS src;

  IF v_selected_count <> 20000 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Selection failed: expected exactly 20,000 rows.';
  END IF;

  IF v_invalid_count <> 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Validation failed: malformed, NULL, or invalid calendar date detected in selected rows.';
  END IF;

  -- 4. Atomically populate Node 1 (all 20,000), Node 2 (odd IDs), Node 3 (even IDs)
  START TRANSACTION;

  INSERT INTO mco2_node1.Orders (id, orderNumber, userId, deliveryDate, deliveryRiderId)
  SELECT
    id,
    orderNumber,
    userId,
    CASE
      WHEN deliveryDate REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        THEN STR_TO_DATE(deliveryDate, '%Y-%m-%d')
      WHEN deliveryDate REGEXP '^[0-9]{2}/[0-9]{2}/[0-9]{4}$'
        THEN STR_TO_DATE(deliveryDate, '%m/%d/%Y')
    END AS deliveryDate,
    deliveryRiderId
  FROM mco2_staging.Orders
  ORDER BY id ASC
  LIMIT 20000;

  INSERT INTO mco2_node2.Orders (id, orderNumber, userId, deliveryDate, deliveryRiderId)
  SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId
  FROM mco2_node1.Orders
  WHERE MOD(id, 2) = 1
  ORDER BY id ASC;

  INSERT INTO mco2_node3.Orders (id, orderNumber, userId, deliveryDate, deliveryRiderId)
  SELECT id, orderNumber, userId, deliveryDate, deliveryRiderId
  FROM mco2_node1.Orders
  WHERE MOD(id, 2) = 0
  ORDER BY id ASC;

  COMMIT;
END$$
DELIMITER ;

CALL mco2_staging.sp_prepare_orders_datasets();
DROP PROCEDURE IF EXISTS mco2_staging.sp_prepare_orders_datasets;
