CREATE TABLE IF NOT EXISTS `customerMachines` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `userId` INT NOT NULL,
  `orderId` INT NULL,
  `coffeeMachineId` INT NULL,
  `modelName` VARCHAR(255) NOT NULL,
  `serialNumber` VARCHAR(120) NULL,
  `salePrice` DECIMAL(15,2) NULL,
  `installDate` DATE NULL,
  `installAddress` VARCHAR(500) NULL,
  `warrantyEndDate` DATE NULL,
  `lastServiceDate` DATE NULL,
  `nextServiceDate` DATE NULL,
  `status` ENUM('installed','returned') NOT NULL DEFAULT 'installed',
  `returnedDate` DATE NULL,
  `notes` TEXT NULL,
  `updatedByName` VARCHAR(255) NULL,
  `deleted` TINYINT(1) NOT NULL DEFAULT 0,
  `createdAt` DATETIME NOT NULL,
  `updatedAt` DATETIME NOT NULL,
  PRIMARY KEY (`id`),
  KEY `customer_machines_user_idx` (`userId`),
  KEY `customer_machines_order_idx` (`orderId`),
  KEY `customer_machines_next_service_idx` (`nextServiceDate`)
);

-- Machine tracking (models/customerMachine.js): one row per physical coffee machine placed at a
-- customer, usually linked to the order that sold it. Serial, install, warranty and service dates.
-- Comments stay at the end: migrate.js drops statements that start with a comment.
