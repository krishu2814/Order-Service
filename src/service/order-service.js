const OrderRepository = require("../repository/order-repository");
const CouponService = require("./coupon-service");
const axios = require("axios");
const {
  CART_SERVICE_URL,
  PRODUCT_SERVICE_URL,
  DEFAULT_CURRENCY,
  ALLOW_CLIENT_ITEM_FALLBACK,
} = require("../config/serverConfig");
const { publishEvent } = require("../config/rabbitmq");
const {
  NotFoundError,
  ForbiddenError,
  BadRequestError,
} = require("../utils/errors/app-error");

class OrderService {
  constructor() {
    this.orderRepository = new OrderRepository();
    this.couponService = new CouponService();
  }

  generateOrderNumber() {
    return `ORD-${Date.now()}`;
  }

  calculateTotal(items) {
    return items.reduce((total, item) => {
      return total + item.price * item.quantity;
    }, 0);
  }

  async getCart(token) {
    const response = await axios.get(`${CART_SERVICE_URL}/api/v1/cart`, {
      headers: {
        Authorization: token,
      },
    });

    return response.data.data;
  }

  async getProduct(productId) {
    const response = await axios.get(
      `${PRODUCT_SERVICE_URL}/api/v1/${productId}`,
    );

    return response.data.data;
  }

  async placeOrder(token, userId, deliveryAddress, couponCode = null, clientItems = null) {
    let itemsToProcess = [];
    if (Array.isArray(clientItems) && clientItems.length > 0) {
      itemsToProcess = clientItems;
    } else {
      try {
        const cart = await this.getCart(token);
        if (cart && Array.isArray(cart.items) && cart.items.length > 0) {
          itemsToProcess = cart.items;
        }
      } catch (err) {
        // Fallback if cart service is not available
      }
    }

    if (!itemsToProcess || itemsToProcess.length === 0) {
      throw new BadRequestError("Cart is empty", "CART_EMPTY");
    }

    const orderItems = [];

    for (const item of itemsToProcess) {
      let product = null;
      try {
        product = await this.getProduct(item.productId);
      } catch (err) {
        if (ALLOW_CLIENT_ITEM_FALLBACK && item.name && item.price !== undefined) {
          product = {
            _id: item.productId,
            name: item.name,
            price: item.price,
          };
        }
      }

      if (!product) {
        if (ALLOW_CLIENT_ITEM_FALLBACK && item.name && item.price !== undefined) {
          product = {
            _id: item.productId,
            name: item.name,
            price: item.price,
          };
        } else {
          throw new NotFoundError(`Product not found: ${item.productId}`, "PRODUCT_NOT_FOUND");
        }
      }

      orderItems.push({
        productId: product._id || item.productId,
        name: product.name,
        quantity: item.quantity,
        price: product.price,
      });
    }

    const originalTotal = this.calculateTotal(orderItems);
    let finalTotal = originalTotal;
    let discountAmount = 0;
    let appliedCoupon = null;

    if (couponCode) {
      const discountResult = await this.couponService.validateAndCalculateDiscount(
        couponCode,
        originalTotal,
        userId,
      );
      if (discountResult.isValid) {
        discountAmount = discountResult.discountAmount;
        finalTotal = discountResult.finalAmount;
        appliedCoupon = discountResult.couponCode;
      }
    }

    const order = await this.orderRepository.createOrder({
      userId,
      orderNumber: this.generateOrderNumber(),
      items: orderItems,
      originalAmount: originalTotal,
      discountAmount,
      couponCode: appliedCoupon,
      totalAmount: finalTotal,
      currency: DEFAULT_CURRENCY || "INR",
      deliveryAddress,
      orderStatus: "PENDING",
      paymentStatus: "PENDING",
    });

    await publishEvent("ORDER_CREATED", {
      event: "ORDER_CREATED",
      orderId: order._id,
      userId,
      amount: finalTotal,
      items: orderItems,
    });

    return order;
  }

  async getOrderById(orderId, requester = null) {
    const order = await this.orderRepository.getOrderById(orderId);
    if (!order) return null;
    if (
      requester &&
      requester.role !== "admin" &&
      String(order.userId) !== String(requester.userId)
    ) {
      throw new ForbiddenError("Unauthorized: You do not have permission to view this order", "ORDER_FORBIDDEN");
    }
    return order;
  }

  async updateOrderStatus(orderId, nextStatus, metadata = {}) {
    const ALLOWED_TRANSITIONS = {
      PENDING: ["READY_FOR_PAYMENT", "CANCELLED"],
      READY_FOR_PAYMENT: ["CONFIRMED", "CANCELLED"],
      CONFIRMED: ["DELIVERED"],
      DELIVERED: [],
      CANCELLED: [],
    };

    const order = await this.orderRepository.getOrderById(orderId);
    if (!order) {
      throw new NotFoundError(`Order not found with ID: ${orderId}`, "ORDER_NOT_FOUND");
    }

    const normalizedNext = String(nextStatus || "").toUpperCase();
    const allowed = ALLOWED_TRANSITIONS[order.orderStatus] || [];
    if (!allowed.includes(normalizedNext)) {
      throw new BadRequestError(
        `Invalid order status transition from ${order.orderStatus} to ${normalizedNext}`,
        "ORDER_STATE_INVALID",
      );
    }

    const updatePayload = { orderStatus: normalizedNext };
    if (metadata.trackingNumber) {
      updatePayload.trackingNumber = metadata.trackingNumber;
    }
    if (normalizedNext === "DELIVERED") {
      updatePayload.deliveredAt = metadata.deliveredAt
        ? new Date(metadata.deliveredAt)
        : new Date();
    }

    const updatedOrder = await this.orderRepository.updateOrder(orderId, updatePayload);

    if (normalizedNext === "DELIVERED") {
      await publishEvent("ORDER_DELIVERED", {
        event: "ORDER_DELIVERED",
        orderId: updatedOrder._id,
        userId: updatedOrder.userId,
        deliveredAt: updatedOrder.deliveredAt.toISOString(),
        trackingNumber: updatedOrder.trackingNumber || null,
        totalAmount: updatedOrder.totalAmount,
        currency: updatedOrder.currency || DEFAULT_CURRENCY || "INR",
        timestamp: new Date().toISOString(),
      });
    }

    return updatedOrder;
  }

  async getUserOrders(userId) {
    return await this.orderRepository.getOrdersByUserId(userId);
  }

  async cancelOrder(orderId, userId) {
    const order = await this.orderRepository.getOrderById(orderId);

    if (!order) {
      throw new NotFoundError(`Order not found with ID: ${orderId}`, "ORDER_NOT_FOUND");
    }

    if (String(order.userId) !== String(userId)) {
      throw new ForbiddenError("Unauthorized: You do not have permission to cancel this order", "ORDER_FORBIDDEN");
    }

    if (order.orderStatus === "CANCELLED") {
      return order; // idempotent
    }

    if (order.orderStatus === "CONFIRMED" || order.orderStatus === "DELIVERED") {
      throw new BadRequestError(`Cannot cancel order in ${order.orderStatus} status`, "ORDER_STATE_INVALID");
    }

    const updatedOrder = await this.orderRepository.updateOrder(orderId, {
      orderStatus: "CANCELLED",
      paymentStatus: order.paymentStatus === "SUCCESS" ? "REFUNDED" : "CANCELLED",
    });

    await publishEvent("ORDER_CANCELLED", {
      event: "ORDER_CANCELLED",
      orderId: order._id,
      userId: order.userId,
      items: order.items,
      timestamp: new Date().toISOString(),
    });

    return updatedOrder;
  }
}

module.exports = OrderService;
