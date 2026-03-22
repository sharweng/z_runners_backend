const express = require('express');
const router = express.Router();
const isAdmin = require('../helpers/is-admin');
const { Discount } = require('../models/discount');
const { DiscountAlert } = require('../models/discount-alert');
const { sendDiscountAlertPushNotification } = require('../helpers/push-notifications');

const normalizeCode = (code) => String(code || '').trim().toUpperCase();

const parseOptionalNumber = (value) => {
    if (value === undefined || value === null || value === '') {
        return null;
    }

    const number = Number(value);
    return Number.isFinite(number) ? number : NaN;
};

router.get('/', isAdmin, async (req, res) => {
    const discounts = await Discount.find().sort({ createdAt: -1 });
    return res.status(200).json(discounts || []);
});

router.post('/', isAdmin, async (req, res) => {
    const code = normalizeCode(req.body?.code);
    const type = String(req.body?.type || 'percentage').trim().toLowerCase();
    const value = Number(req.body?.value);
    const minOrderAmount = Number(req.body?.minOrderAmount || 0);
    const maxDiscountAmountRaw = req.body?.maxDiscountAmount;
    const usageLimitRaw = req.body?.usageLimit;

    if (!code) {
        return res.status(400).json({ success: false, message: 'Discount code is required' });
    }

    if (!['percentage', 'fixed'].includes(type)) {
        return res.status(400).json({ success: false, message: 'Discount type must be percentage or fixed' });
    }

    if (!Number.isFinite(value) || value <= 0) {
        return res.status(400).json({ success: false, message: 'Discount value must be greater than 0' });
    }

    if (type === 'percentage' && value > 100) {
        return res.status(400).json({ success: false, message: 'Percentage discount cannot exceed 100' });
    }

    if (!Number.isFinite(minOrderAmount) || minOrderAmount < 0) {
        return res.status(400).json({ success: false, message: 'Minimum order amount must be 0 or higher' });
    }

    const maxDiscountAmount =
        maxDiscountAmountRaw === undefined || maxDiscountAmountRaw === null || maxDiscountAmountRaw === ''
            ? null
            : Number(maxDiscountAmountRaw);

    if (maxDiscountAmount !== null && (!Number.isFinite(maxDiscountAmount) || maxDiscountAmount < 0)) {
        return res.status(400).json({ success: false, message: 'Maximum discount amount must be a positive number' });
    }

    const usageLimit =
        usageLimitRaw === undefined || usageLimitRaw === null || usageLimitRaw === ''
            ? null
            : Number(usageLimitRaw);

    if (usageLimit !== null && (!Number.isFinite(usageLimit) || usageLimit < 1)) {
        return res.status(400).json({ success: false, message: 'Usage limit must be at least 1' });
    }

    const expiresAt = req.body?.expiresAt ? new Date(req.body.expiresAt) : null;
    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid expiration date' });
    }

    const existing = await Discount.findOne({ code });
    if (existing) {
        return res.status(409).json({ success: false, message: 'Discount code already exists' });
    }

    const discount = new Discount({
        code,
        description: String(req.body?.description || '').trim(),
        type,
        value,
        minOrderAmount,
        maxDiscountAmount,
        usageLimit,
        expiresAt,
        isActive: req.body?.isActive !== false,
        createdBy: req.auth?.userId || null,
    });

    const savedDiscount = await discount.save();
    return res.status(201).json(savedDiscount);
});

router.put('/:id', isAdmin, async (req, res) => {
    const existing = await Discount.findById(req.params.id);
    if (!existing) {
        return res.status(404).json({ success: false, message: 'Discount not found' });
    }

    const nextCode = req.body?.code === undefined ? existing.code : normalizeCode(req.body.code);
    const nextType = req.body?.type === undefined ? existing.type : String(req.body.type || '').trim().toLowerCase();
    const nextValue = req.body?.value === undefined ? Number(existing.value) : Number(req.body.value);
    const nextMinOrderAmount = req.body?.minOrderAmount === undefined
        ? Number(existing.minOrderAmount || 0)
        : Number(req.body.minOrderAmount);
    const nextMaxDiscountAmount = req.body?.maxDiscountAmount === undefined
        ? (existing.maxDiscountAmount ?? null)
        : parseOptionalNumber(req.body.maxDiscountAmount);
    const nextUsageLimit = req.body?.usageLimit === undefined
        ? (existing.usageLimit ?? null)
        : parseOptionalNumber(req.body.usageLimit);

    if (!nextCode) {
        return res.status(400).json({ success: false, message: 'Discount code is required' });
    }

    if (!['percentage', 'fixed'].includes(nextType)) {
        return res.status(400).json({ success: false, message: 'Discount type must be percentage or fixed' });
    }

    if (!Number.isFinite(nextValue) || nextValue <= 0) {
        return res.status(400).json({ success: false, message: 'Discount value must be greater than 0' });
    }

    if (nextType === 'percentage' && nextValue > 100) {
        return res.status(400).json({ success: false, message: 'Percentage discount cannot exceed 100' });
    }

    if (!Number.isFinite(nextMinOrderAmount) || nextMinOrderAmount < 0) {
        return res.status(400).json({ success: false, message: 'Minimum order amount must be 0 or higher' });
    }

    if (nextMaxDiscountAmount !== null && (!Number.isFinite(nextMaxDiscountAmount) || nextMaxDiscountAmount < 0)) {
        return res.status(400).json({ success: false, message: 'Maximum discount amount must be a positive number' });
    }

    if (nextUsageLimit !== null && (!Number.isFinite(nextUsageLimit) || nextUsageLimit < 1)) {
        return res.status(400).json({ success: false, message: 'Usage limit must be at least 1' });
    }

    const duplicateCode = await Discount.findOne({ code: nextCode, _id: { $ne: existing._id } }).lean();
    if (duplicateCode) {
        return res.status(409).json({ success: false, message: 'Discount code already exists' });
    }

    const next = {
        code: nextCode,
        type: nextType,
        value: nextValue,
        minOrderAmount: nextMinOrderAmount,
        maxDiscountAmount: nextMaxDiscountAmount,
        usageLimit: nextUsageLimit,
        description: req.body?.description === undefined ? existing.description : String(req.body.description || '').trim(),
        isActive: req.body?.isActive === undefined ? existing.isActive : !!req.body.isActive,
        expiresAt: req.body?.expiresAt === undefined
            ? existing.expiresAt
            : (req.body.expiresAt ? new Date(req.body.expiresAt) : null),
    };

    if (next.expiresAt && Number.isNaN(next.expiresAt.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid expiration date' });
    }

    const updated = await Discount.findByIdAndUpdate(req.params.id, next, { new: true });
    return res.status(200).json(updated);
});

router.post('/:id/alert', isAdmin, async (req, res) => {
    const discount = await Discount.findById(req.params.id).lean();
    if (!discount) {
        return res.status(404).json({ success: false, message: 'Discount not found' });
    }

    const title = String(req.body?.title || `New Discount: ${discount.code}`).trim();
    const percentOrFixed = String(discount.type || '').toLowerCase() === 'percentage'
        ? `${Number(discount.value || 0)}% OFF`
        : `$${Number(discount.value || 0).toFixed(2)} OFF`;
    const minOrder = Number(discount.minOrderAmount || 0);
    const expiryLabel = discount.expiresAt ? ` Ends ${new Date(discount.expiresAt).toLocaleDateString()}.` : '';
    const body = String(
        req.body?.body
        || `${discount.code}: ${percentOrFixed}. Min order $${minOrder.toFixed(2)}.${expiryLabel}`
    ).trim();

    const alertRecord = await new DiscountAlert({
        discount: discount._id,
        title,
        body,
        sentBy: req.auth?.userId || null,
    }).save();

    const result = await sendDiscountAlertPushNotification({
        title,
        body,
        data: {
            type: 'discount_alert',
            alertId: String(alertRecord._id),
            discountId: String(discount._id),
            code: discount.code,
            discountType: discount.type,
            discountValue: Number(discount.value || 0),
            minOrderAmount: Number(discount.minOrderAmount || 0),
            expiresAt: discount.expiresAt || null,
            details: body,
        },
    });

    await DiscountAlert.findByIdAndUpdate(alertRecord._id, {
        attemptedCount: Number(result?.attemptedCount || 0),
        sentCount: Number(result?.sentCount || 0),
    });

    return res.status(200).json({
        success: true,
        alertId: String(alertRecord._id),
        attemptedCount: Number(result?.attemptedCount || 0),
        sentCount: Number(result?.sentCount || 0),
    });
});

router.delete('/:id', isAdmin, async (req, res) => {
    const deleted = await Discount.findByIdAndDelete(req.params.id);
    if (!deleted) {
        return res.status(404).json({ success: false, message: 'Discount not found' });
    }

    return res.status(200).json({ success: true, message: 'Discount deleted' });
});

module.exports = router;
