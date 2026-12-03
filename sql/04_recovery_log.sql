-- Road Runner (STADVDB MCO2 Group 2) — Role D: failure recovery.
-- Durable missed-write log ("outbox"), created on ALL three nodes with an
-- identical definition. Infrastructure only; the business schema stays the
-- 5-column `Orders` table in 01_schema.sql.
--
-- Each row is a redo record for one write that committed on `source_node` but
-- did not reach `target_node`. `seq` is the per-outbox log sequence number
-- (LSN); replay applies pending rows in log order. The app also runs this
-- statement lazily (CREATE TABLE IF NOT EXISTS) so existing volumes get it.

CREATE TABLE IF NOT EXISTS `RecoveryLog` (
  `seq` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `op` ENUM('insert', 'update', 'delete') NOT NULL,
  `order_id` INT NOT NULL,
  `before_json` JSON NULL,
  `after_json` JSON NULL,
  `source_node` ENUM('central', 'odd', 'even') NOT NULL,
  `target_node` ENUM('central', 'odd', 'even') NOT NULL,
  `reason` VARCHAR(64) NOT NULL,
  `status` ENUM('pending', 'applied', 'skipped_stale') NOT NULL DEFAULT 'pending',
  `attempts` INT UNSIGNED NOT NULL DEFAULT 0,
  `last_error` VARCHAR(255) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `applied_at` DATETIME(3) NULL,
  PRIMARY KEY (`seq`),
  KEY `ix_recovery_pending` (`target_node`, `status`, `seq`),
  KEY `ix_recovery_order` (`order_id`, `seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
