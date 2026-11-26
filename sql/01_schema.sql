-- Road Runner (STADVDB MCO2 Group 2)
-- Canonical shared business schema for all three MySQL InnoDB nodes.
--
-- Notes:
-- 1. `id` intentionally omits AUTO_INCREMENT; global ID allocation is
--    coordinated separately across distributed nodes (Roles B & C).
-- 2. `UNIQUE (orderNumber)` enforces local node uniqueness under
--    utf8mb4_0900_ai_ci only; it does not by itself guarantee global
--    uniqueness across independent distributed writes.

CREATE TABLE IF NOT EXISTS `Orders` (
  `id` INT NOT NULL,
  `orderNumber` VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `userId` INT NOT NULL,
  `deliveryDate` DATE NOT NULL,
  `deliveryRiderId` INT NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_orders_orderNumber` (`orderNumber`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
