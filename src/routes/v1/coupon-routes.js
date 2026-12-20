const express = require("express");
const CouponController = require("../../controller/coupon-controller");
const AuthenticUser = require("../../middleware/Authentication");
const { requireRole } = AuthenticUser;

const router = express.Router();
const couponController = new CouponController();

router.post("/", AuthenticUser, requireRole("admin"), couponController.createCoupon.bind(couponController));
router.get("/", AuthenticUser, couponController.getActiveCoupons.bind(couponController));
router.post("/validate", AuthenticUser, couponController.validateCoupon.bind(couponController));
router.post("/apply", AuthenticUser, couponController.validateCoupon.bind(couponController));

module.exports = router;
