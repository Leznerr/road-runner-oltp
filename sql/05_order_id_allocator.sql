-- Road Runner (STADVDB MCO2 Group 2)
-- Global order ID allocator. Apply to Node 1 (central) ONLY.
--
-- Identity rule: an order id, once handed out, is never handed out again.
-- `nextId` is a persistent high-water mark that only moves forward. The
-- transaction coordinator reads it FOR UPDATE under the `rr:alloc` global lock,
-- uses max(nextId, MAX(Orders.id) + 1), and advances it in the same InnoDB
-- transaction as the INSERT (src/transactions/index.js, allocateNextOrderId).
--
-- Idempotent: safe to re-run. Re-running never moves the mark backwards.
-- Apply with: npm run migrate:central

CREATE TABLE IF NOT EXISTS `OrderIdAllocator` (
  `name` VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `nextId` BIGINT NOT NULL,
  PRIMARY KEY (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

INSERT INTO `OrderIdAllocator` (`name`, `nextId`)
SELECT 'Orders', COALESCE(MAX(`id`), 0) + 1 FROM `Orders`
ON DUPLICATE KEY UPDATE `nextId` = GREATEST(`nextId`, VALUES(`nextId`));
