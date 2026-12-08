const { DataTypes } = require("sequelize");

/**
 * A physical coffee machine placed at a customer (migration 20261208_customer_machines.sql).
 * Usually linked to the order that sold it; the model comes from the machine catalog (coffeeMachines).
 * Admin APIs: /api/v1/admin/coffee-machine-units (controllers/admin/customerMachineController.js).
 */
module.exports = (sequelize) => {
  const customerMachine = sequelize.define(
    "customerMachine",
    {
      userId: { type: DataTypes.INTEGER, allowNull: false },
      orderId: { type: DataTypes.INTEGER, allowNull: true },
      coffeeMachineId: { type: DataTypes.INTEGER, allowNull: true },
      modelName: { type: DataTypes.STRING(255), allowNull: false },
      serialNumber: { type: DataTypes.STRING(120), allowNull: true },
      // Machine sale price; null = taken from the machine line on the order.
      salePrice: { type: DataTypes.DECIMAL(15, 2), allowNull: true },
      installDate: { type: DataTypes.DATEONLY, allowNull: true },
      installAddress: { type: DataTypes.STRING(500), allowNull: true },
      warrantyEndDate: { type: DataTypes.DATEONLY, allowNull: true },
      lastServiceDate: { type: DataTypes.DATEONLY, allowNull: true },
      nextServiceDate: { type: DataTypes.DATEONLY, allowNull: true },
      status: {
        type: DataTypes.ENUM("installed", "returned"),
        allowNull: false,
        defaultValue: "installed",
      },
      returnedDate: { type: DataTypes.DATEONLY, allowNull: true },
      notes: { type: DataTypes.TEXT, allowNull: true },
      updatedByName: { type: DataTypes.STRING(255), allowNull: true },
      deleted: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    },
    { tableName: "customerMachines", timestamps: true },
  );

  return customerMachine;
};
