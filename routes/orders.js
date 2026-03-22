const { Order } = require('../models/order');
const express = require('express');
const { OrderItem } = require('../models/order-item');
const { Product } = require('../models/product');
const { Discount } = require('../models/discount');
const router = express.Router();
const isAdmin = require('../helpers/is-admin');
const isAuthenticated = require('../helpers/is-authenticated');
const { sendOrderStatusPushNotification } = require('../helpers/push-notifications');

const TAX_RATE = 0;
const SHIPPING_FEE = 75;
const inFlightIdempotencyKeys = new Set();

const ORDER_STATUS_MAP = {
    ongoing: 'pending',
    shipped: 'shipped',
    delivered: 'delivered',
    cancelled: 'cancelled',
    canceled: 'cancelled',
    pending: 'pending',
    '3': 'pending',
    '2': 'shipped',
    '1': 'delivered',
};

const ADMIN_ALLOWED_STATUSES = new Set(['pending', 'shipped', 'cancelled']);
const USER_ALLOWED_ACTION_STATUSES = new Set(['delivered', 'cancelled']);

function normalizeOrderStatus(input) {
    if (typeof input === 'undefined' || input === null) {
        return null;
    }

    const key = String(input).trim().toLowerCase();
    return ORDER_STATUS_MAP[key] || null;
}

const notifyOrderStatusChange = async (orderDoc, status) => {
    const userId = String(orderDoc?.user || '').trim();
    const orderId = String(orderDoc?.id || orderDoc?._id || '').trim();
    const normalizedStatus = normalizeOrderStatus(status || orderDoc?.status);

    if (!userId || !orderId || !normalizedStatus) {
        return;
    }

    try {
        const result = await sendOrderStatusPushNotification({
            userId,
            orderId,
            status: normalizedStatus,
        });

        if (!result?.sent) {
            console.warn('Order status push notification skipped/failed', {
                orderId,
                userId,
                status: normalizedStatus,
                reason: result?.reason || 'unknown',
                detail: result?.detail || null,
            });
            return;
        }

        console.log('Order status push notification sent', {
            orderId,
            userId,
            status: normalizedStatus,
            ticketStatus: result?.ticketStatus || 'ok',
        });
    } catch (error) {
        console.error('Failed to send push notification for order status update', error?.message || error);
    }
};

const parseQuantity = (value) => {
    const quantity = Number(value);
    if (!Number.isFinite(quantity) || quantity <= 0) {
        return 0;
    }

    return Math.floor(quantity);
};

const normalizeObjectId = (value) => {
    if (!value) {
        return null;
    }

    if (typeof value === 'string') {
        return value;
    }

    return value._id || value.id || null;
};

const normalizeDiscountCode = (value) => String(value || '').trim().toUpperCase();

const resolveDiscountForSubtotal = async (discountCodeInput, subtotal) => {
    const discountCode = normalizeDiscountCode(discountCodeInput);

    if (!discountCode) {
        return {
            discountCode: '',
            discountType: '',
            discountValue: 0,
            discountAmount: 0,
            discountError: null,
            discountId: null,
        };
    }

    const discount = await Discount.findOne({ code: discountCode }).lean();
    if (!discount) {
        return {
            discountCode,
            discountType: '',
            discountValue: 0,
            discountAmount: 0,
            discountError: 'Discount code not found',
            discountId: null,
        };
    }

    if (!discount.isActive) {
        return {
            discountCode,
            discountType: '',
            discountValue: 0,
            discountAmount: 0,
            discountError: 'Discount code is inactive',
            discountId: null,
        };
    }

    if (discount.expiresAt && new Date(discount.expiresAt).getTime() <= Date.now()) {
        return {
            discountCode,
            discountType: '',
            discountValue: 0,
            discountAmount: 0,
            discountError: 'Discount code is expired',
            discountId: null,
        };
    }

    if (Number(discount.usageLimit) > 0 && Number(discount.timesUsed || 0) >= Number(discount.usageLimit)) {
        return {
            discountCode,
            discountType: '',
            discountValue: 0,
            discountAmount: 0,
            discountError: 'Discount code usage limit reached',
            discountId: null,
        };
    }

    const minOrderAmount = Number(discount.minOrderAmount || 0);
    if (subtotal < minOrderAmount) {
        return {
            discountCode,
            discountType: '',
            discountValue: 0,
            discountAmount: 0,
            discountError: `Minimum order amount is ${minOrderAmount.toFixed(2)}`,
            discountId: null,
        };
    }

    const type = String(discount.type || '').toLowerCase();
    const value = Number(discount.value || 0);
    let discountAmount = 0;

    if (type === 'percentage') {
        discountAmount = subtotal * (value / 100);
    } else if (type === 'fixed') {
        discountAmount = value;
    }

    const maxDiscountAmount = Number(discount.maxDiscountAmount || 0);
    if (maxDiscountAmount > 0) {
        discountAmount = Math.min(discountAmount, maxDiscountAmount);
    }

    discountAmount = Math.max(0, Math.min(subtotal, Number(discountAmount.toFixed(2))));

    return {
        discountCode,
        discountType: type,
        discountValue: value,
        discountAmount,
        discountError: null,
        discountId: String(discount._id),
    };
};

const computePricing = (lineItems, discountAmount = 0) => {
    const subtotal = lineItems.reduce((sum, line) => sum + (line.price * line.quantity), 0);
    const appliedDiscount = Math.max(0, Math.min(subtotal, Number(discountAmount || 0)));
    const taxableSubtotal = Math.max(0, subtotal - appliedDiscount);
    const taxAmount = Number((taxableSubtotal * TAX_RATE).toFixed(2));
    const shippingFee = lineItems.length > 0 ? SHIPPING_FEE : 0;
    const totalPrice = Number((taxableSubtotal + taxAmount + shippingFee).toFixed(2));

    return {
        subtotal: Number(subtotal.toFixed(2)),
        discountAmount: Number(appliedDiscount.toFixed(2)),
        taxAmount,
        shippingFee,
        totalPrice,
    };
};

const buildQuoteLines = async (orderItems = []) => {
    if (!Array.isArray(orderItems) || orderItems.length === 0) {
        return [];
    }

    const requested = orderItems
        .map((item) => {
            const productId = normalizeObjectId(item?.product || item?.id || item?._id);
            const quantity = parseQuantity(item?.quantity);
            return { productId, quantity };
        })
        .filter((item) => item.productId && item.quantity > 0);

    const uniqueProductIds = [...new Set(requested.map((item) => item.productId))];
    const products = await Product.find({ _id: { $in: uniqueProductIds } }).select('name price countInStock image').lean();
    const productMap = products.reduce((acc, product) => {
        acc[String(product._id)] = product;
        return acc;
    }, {});

    return requested.map((item) => {
        const product = productMap[item.productId];
        const price = Number(product?.price) || 0;
        const countInStock = Number(product?.countInStock) || 0;
        const available = !!product && countInStock >= item.quantity;

        return {
            productId: item.productId,
            quantity: item.quantity,
            price,
            available,
            availableStock: countInStock,
            name: product?.name || 'Unavailable product',
            image: product?.image || '',
        };
    });
};

const authorizePayment = async ({ paymentToken, paymentMethod }) => {
    const normalizedMethod = String(paymentMethod || 'cash_on_delivery').trim().toLowerCase();
    const requiresPaymentToken = normalizedMethod.includes('card');

    if (requiresPaymentToken && !paymentToken) {
        return {
            success: false,
            code: 'missing_payment_token',
            message: 'Payment token is required',
        };
    }

    // Payment gateway integration placeholder.
    return {
        success: true,
        paymentStatus: 'captured',
        paymentReference: requiresPaymentToken ? `PAY-${Date.now()}` : `OFFLINE-${Date.now()}`,
        paymentMethod: paymentMethod || 'Cash on Delivery',
    };
};

router.get(`/`, isAdmin, async (req, res) => {
    const orderList = await Order.find().populate('user', 'name').sort({ 'dateOrdered': -1 });

    if (!orderList) {
        return res.status(500).json({ success: false })
    }
   
    res.status(201).json(orderList)
})

router.get('/my-order/:id', isAuthenticated, async (req, res) => {
    const order = await Order.findById(req.params.id)
        .populate('user', 'name')
        .populate('orderItems');

    if (!order) {
        return res.status(404).json({ success: false, message: 'order not found!' });
    }

    if (!req.auth.isAdmin && String(order.user?._id || order.user) !== req.auth.userId) {
        return res.status(403).json({ success: false, message: 'Cannot access another user order' });
    }

    return res.status(200).json(order);
});

router.get(`/:id`, isAdmin, async (req, res) => {
    const order = await Order.findById(req.params.id)
        .populate('user', 'name')
        .populate('orderItems');

    if (!order) {
       return res.status(500).json({ success: false })
    }
    res.send(order);
})

router.post('/quote', isAuthenticated, async (req, res) => {
    const lineItems = await buildQuoteLines(req.body?.orderItems || []);
    const unavailableItems = lineItems.filter((line) => !line.available);
    const subtotal = lineItems.reduce((sum, line) => sum + (line.price * line.quantity), 0);
    const discountResolution = await resolveDiscountForSubtotal(req.body?.discountCode, subtotal);

    const pricing = computePricing(lineItems, discountResolution.discountAmount);
    return res.status(200).json({
        quoteId: `QUOTE-${Date.now()}`,
        expiresAt: new Date(Date.now() + (10 * 60 * 1000)).toISOString(),
        items: lineItems,
        unavailableItems,
        discountCode: discountResolution.discountCode,
        discountType: discountResolution.discountType,
        discountValue: discountResolution.discountValue,
        discountError: discountResolution.discountError,
        ...pricing,
    });
});

router.post('/', isAuthenticated, async (req, res) => {
    if (!req.auth.isAdmin && req.auth.userId !== req.body.user) {
        return res.status(403).send('Cannot create order for another user');
    }

    const rawIdempotencyKey =
        req.get('Idempotency-Key')
        || req.get('idempotency-key')
        || req.body?.idempotencyKey
        || req.body?.idempotency_key
        || req.body?.IdempotencyKey
        || '';

    const idempotencyKey = String(rawIdempotencyKey).trim()
        || `AUTO-${req.auth.userId || 'anonymous'}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;

    if (inFlightIdempotencyKeys.has(idempotencyKey)) {
        return res.status(409).json({ success: false, message: 'Order request is already being processed' });
    }

    const existingOrder = await Order.findOne({ idempotencyKey }).populate({
        path: 'orderItems',
        populate: { path: 'product', populate: 'category' },
    });

    if (existingOrder) {
        return res.status(200).json(existingOrder);
    }

    const requestedStatus = normalizeOrderStatus(req.body.status);
    const status = req.auth.isAdmin
        ? (requestedStatus && ADMIN_ALLOWED_STATUSES.has(requestedStatus) ? requestedStatus : 'pending')
        : 'pending';

    inFlightIdempotencyKeys.add(idempotencyKey);
    const deductedStockRecords = [];

    try {
        const quoteLines = await buildQuoteLines(req.body.orderItems || []);
        if (quoteLines.length === 0) {
            return res.status(400).json({ success: false, message: 'Order items are required' });
        }

        const unavailableItems = quoteLines.filter((line) => !line.available);
        if (unavailableItems.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'Some items are out of stock',
                unavailableItems,
            });
        }

        const subtotal = quoteLines.reduce((sum, line) => sum + (line.price * line.quantity), 0);
        const discountResolution = await resolveDiscountForSubtotal(req.body?.discountCode, subtotal);
        if (discountResolution.discountCode && discountResolution.discountError) {
            return res.status(400).json({
                success: false,
                message: discountResolution.discountError,
                code: 'invalid_discount_code',
            });
        }

        const paymentResult = await authorizePayment({
            paymentToken: req.body?.paymentToken,
            paymentMethod: req.body?.paymentMethod,
        });

        if (!paymentResult.success) {
            return res.status(402).json({
                success: false,
                message: paymentResult.message || 'Payment authorization failed',
                code: paymentResult.code || 'payment_failed',
            });
        }

        for (const line of quoteLines) {
            const updatedProduct = await Product.findOneAndUpdate(
                {
                    _id: line.productId,
                    countInStock: { $gte: line.quantity },
                },
                {
                    $inc: { countInStock: -line.quantity },
                },
                { new: true }
            );

            if (!updatedProduct) {
                throw new Error(`out_of_stock:${line.productId}`);
            }

            deductedStockRecords.push({ productId: line.productId, quantity: line.quantity });
        }

        const orderItemsIdsResolved = await Promise.all(
            quoteLines.map(async (line) => {
                let newOrderItem = new OrderItem({
                    quantity: line.quantity,
                    name: line.name,
                    image: line.image,
                    unitPrice: line.price,
                    productId: line.productId,
                    product: line.productId,
                });

                newOrderItem = await newOrderItem.save();
                return newOrderItem.id;
            })
        );

        const pricing = computePricing(quoteLines, discountResolution.discountAmount);

        let order = new Order({
            orderItems: orderItemsIdsResolved,
            shippingAddress1: req.body.shippingAddress1,
            shippingAddress2: req.body.shippingAddress2,
            city: req.body.city,
            zip: req.body.zip,
            country: req.body.country,
            phone: req.body.phone,
            status,
            subtotal: pricing.subtotal,
            discountCode: discountResolution.discountCode,
            discountType: discountResolution.discountType,
            discountValue: discountResolution.discountValue,
            discountAmount: pricing.discountAmount,
            taxAmount: pricing.taxAmount,
            shippingFee: pricing.shippingFee,
            totalPrice: pricing.totalPrice,
            paymentStatus: paymentResult.paymentStatus,
            paymentMethod: paymentResult.paymentMethod,
            paymentReference: paymentResult.paymentReference,
            idempotencyKey,
            user: req.body.user,
        });

        order = await order.save();

        if (!order) {
            throw new Error('order_persist_failed');
        }

        if (discountResolution.discountId) {
            await Discount.findByIdAndUpdate(discountResolution.discountId, { $inc: { timesUsed: 1 } });
        }

        return res.status(200).json(order);
    } catch (error) {
        if (deductedStockRecords.length > 0) {
            await Promise.all(
                deductedStockRecords.map((record) => Product.findByIdAndUpdate(
                    record.productId,
                    { $inc: { countInStock: record.quantity } }
                ))
            );
        }

        if (String(error?.message || '').startsWith('out_of_stock:')) {
            const productId = String(error.message).split(':')[1];
            return res.status(409).json({ success: false, message: 'Some items are out of stock', productId });
        }

        return res.status(500).json({ success: false, message: 'Failed to complete order transaction' });
    } finally {
        inFlightIdempotencyKeys.delete(idempotencyKey);
    }
})



router.put('/:id', isAdmin, async (req, res) => {
    const status = normalizeOrderStatus(req.body.status);
    if (!status || !ADMIN_ALLOWED_STATUSES.has(status)) {
        return res.status(400).json({
            success: false,
            message: 'admin status must be pending, shipped, or cancelled'
        });
    }

    const existingOrder = await Order.findById(req.params.id);
    if (!existingOrder) {
        return res.status(404).json({ success: false, message: 'order not found!' });
    }

    const currentStatus = normalizeOrderStatus(existingOrder.status) || existingOrder.status;
    if (existingOrder.isLocked || currentStatus === 'delivered' || currentStatus === 'cancelled') {
        return res.status(400).json({
            success: false,
            message: 'This order is locked and cannot be updated. Delivered or cancelled orders are locked.'
        });
    }

    const updateData = { status };
    if (status === 'delivered' || status === 'cancelled') {
        updateData.isLocked = true;
    }

    const order = await Order.findByIdAndUpdate(
        req.params.id,
        updateData,
        { new: true }
    )

    if (!order)
        return res.status(400).send('the order cannot be update!')

    await notifyOrderStatusChange(order, status);

    res.send(order);
})

router.put('/:id/status', isAdmin, async (req, res) => {
    const status = normalizeOrderStatus(req.body.status);
    if (!status || !ADMIN_ALLOWED_STATUSES.has(status)) {
        return res.status(400).json({
            success: false,
            message: 'admin status must be pending, shipped, or cancelled'
        });
    }

    const existingOrder = await Order.findById(req.params.id);
    if (!existingOrder) {
        return res.status(404).json({ success: false, message: 'order not found!' });
    }

    const currentStatus = normalizeOrderStatus(existingOrder.status) || existingOrder.status;
    if (existingOrder.isLocked || currentStatus === 'delivered' || currentStatus === 'cancelled') {
        return res.status(400).json({
            success: false,
            message: 'This order is locked and cannot be updated. Delivered or cancelled orders are locked.'
        });
    }

    const updateData = { status };
    if (status === 'delivered' || status === 'cancelled') {
        updateData.isLocked = true;
    }

    const order = await Order.findByIdAndUpdate(
        req.params.id,
        updateData,
        { new: true }
    );

    if (!order) {
        return res.status(404).json({ success: false, message: 'order not found!' });
    }

    await notifyOrderStatusChange(order, status);

    return res.status(200).json(order);
});

router.put('/:id/my-status', isAuthenticated, async (req, res) => {
    if (req.auth.isAdmin) {
        return res.status(403).json({ success: false, message: 'Admins must use admin order update endpoint' });
    }

    const nextStatus = normalizeOrderStatus(req.body.status);
    if (!nextStatus || !USER_ALLOWED_ACTION_STATUSES.has(nextStatus)) {
        return res.status(400).json({
            success: false,
            message: 'status must be delivered or cancelled'
        });
    }

    const order = await Order.findById(req.params.id);
    if (!order) {
        return res.status(404).json({ success: false, message: 'order not found!' });
    }

    if (String(order.user) !== req.auth.userId) {
        return res.status(403).json({ success: false, message: 'Cannot update another user order' });
    }

    if (order.isLocked) {
        return res.status(400).json({
            success: false,
            message: 'This order is locked and cannot be updated. Delivered or cancelled orders are locked.'
        });
    }

    const currentStatus = normalizeOrderStatus(order.status) || order.status;

    if (nextStatus === 'delivered' && currentStatus !== 'shipped') {
        return res.status(400).json({
            success: false,
            message: 'Only shipped orders can be marked delivered'
        });
    }

    if (nextStatus === 'cancelled' && currentStatus !== 'pending') {
        return res.status(400).json({
            success: false,
            message: 'Only pending orders can be cancelled'
        });
    }

    order.status = nextStatus;
    if (nextStatus === 'delivered' || nextStatus === 'cancelled') {
        order.isLocked = true;
    }
    const updatedOrder = await order.save();

    await notifyOrderStatusChange(updatedOrder, nextStatus);

    return res.status(200).json(updatedOrder);
});


router.delete('/:id', isAdmin, (req, res) => {
    Order.findById(req.params.id).then(async order => {
        if (!order) {
            return res.status(404).json({ success: false, message: "order not found!" });
        }
        
        if (order.isLocked) {
            return res.status(400).json({
                success: false,
                message: 'Locked orders (delivered or cancelled) cannot be deleted. They are retained in purchase history.'
            });
        }

        await Order.findByIdAndDelete(req.params.id);
        await order.orderItems.map(async orderItem => {
            await OrderItem.findByIdAndDelete(orderItem)
        })
        return res.status(200).json({ success: true, message: 'the order is deleted!' })
    }).catch(err => {
        return res.status(500).json({ success: false, error: err })
    })
})

router.get('/get/totalsales', isAdmin, async (req, res) => {
    const totalSales = await Order.aggregate([
        { $group: { _id: null, totalsales: { $sum: '$totalPrice' } } }
    ])

    if (!totalSales) {
        return res.status(400).send('The order sales cannot be generated')
    }

    res.send({ totalsales: totalSales.pop().totalsales })
})

router.get(`/get/count`, isAdmin, async (req, res) => {
    const orderCount = await Order.countDocuments((count) => count)

    if (!orderCount) {
        res.status(500).json({ success: false })
    }
    res.send({
        orderCount: orderCount
    });
})

router.get(`/my-orders/:id`, isAuthenticated, async (req, res) => {
    if (!req.auth.isAdmin && req.auth.userId !== req.params.id) {
        return res.status(403).send('Cannot access orders for another user');
    }

    const userOrderList = await Order.find({ user: req.params.id })
        .populate('orderItems')
        .sort({ 'dateOrdered': -1 });

    if (!userOrderList) {
        res.status(500).json({ success: false })
    }
    res.send(userOrderList);
})



module.exports = router;