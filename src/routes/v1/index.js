const express = require("express");
const router = express.Router();

const OrderController = require("../../controller/order-controller");
const AuthenticUser = require("../../middleware/Authentication");
const { requireRole } = AuthenticUser;
const orderController = new OrderController();

router.post(
  "/",
  AuthenticUser,
  orderController.placeOrder.bind(orderController),
);
router.get(
  "/",
  AuthenticUser,
  orderController.getUserOrders.bind(orderController),
);
router.get(
  "/my-orders",
  AuthenticUser,
  orderController.getUserOrders.bind(orderController),
);
router.get(
  "/:id",
  AuthenticUser,
  orderController.getOrderById.bind(orderController),
);
router.patch(
  "/:id/status",
  AuthenticUser,
  requireRole("admin"),
  orderController.updateOrderStatus.bind(orderController),
);
router.post(
  "/:id/cancel",
  AuthenticUser,
  orderController.cancelOrder.bind(orderController),
);
router.patch(
  "/:id/cancel",
  AuthenticUser,
  orderController.cancelOrder.bind(orderController),
);

module.exports = router;
