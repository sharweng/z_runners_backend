const https = require('https');
const { User } = require('../models/user');

const EXPO_PUSH_HOST = 'exp.host';
const EXPO_PUSH_PATH = '/--/api/v2/push/send';

const isExpoPushToken = (token) => {
    if (!token || typeof token !== 'string') {
        return false;
    }

    return /^Expo(nent)?PushToken\[.+\]$/.test(token.trim());
};

const shouldInvalidateToken = (ticketDetails = {}) => {
    const errorCode = String(ticketDetails?.error || '').trim();
    return errorCode === 'DeviceNotRegistered';
};

const clearStaleExpoPushToken = async (token) => {
    const normalizedToken = String(token || '').trim();
    if (!normalizedToken) {
        return;
    }

    await User.updateMany(
        { expoPushToken: normalizedToken },
        { $set: { expoPushToken: '' } }
    );
};

const postExpoPushMessage = (message) => new Promise((resolve, reject) => {
    const payload = JSON.stringify(message);

    const req = https.request(
        {
            hostname: EXPO_PUSH_HOST,
            path: EXPO_PUSH_PATH,
            method: 'POST',
            headers: {
                Accept: 'application/json',
                'Accept-Encoding': 'gzip, deflate',
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
            },
        },
        (res) => {
            let body = '';
            res.on('data', (chunk) => {
                body += chunk;
            });

            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(body);
                    return;
                }

                reject(new Error(`Expo push request failed: ${res.statusCode} ${body}`));
            });
        }
    );

    req.on('error', reject);
    req.write(payload);
    req.end();
});

const sendOrderStatusPushNotification = async ({ userId, orderId, status }) => {
    if (!userId || !orderId || !status) {
        return { sent: false, reason: 'missing_data' };
    }

    const user = await User.findById(userId).select('expoPushToken').lean();
    const token = (user?.expoPushToken || '').trim();

    if (!isExpoPushToken(token)) {
        return { sent: false, reason: 'missing_or_invalid_token' };
    }

    const normalizedStatus = String(status).trim().toLowerCase();
    const statusLabel = normalizedStatus.charAt(0).toUpperCase() + normalizedStatus.slice(1);
    const shortOrderId = String(orderId).slice(-8);

    const message = {
        to: token,
        sound: 'default',
        title: 'Order status updated',
        body: `Order #${shortOrderId} is now ${statusLabel}.`,
        data: {
            type: 'order_status_updated',
            orderId: String(orderId),
            status: normalizedStatus,
        },
        priority: 'high',
    };

    const rawResponse = await postExpoPushMessage(message);
    let parsedResponse = null;

    try {
        parsedResponse = rawResponse ? JSON.parse(rawResponse) : null;
    } catch (error) {
        parsedResponse = null;
    }

    const ticket = Array.isArray(parsedResponse?.data) ? parsedResponse.data[0] : parsedResponse?.data;
    const ticketStatus = String(ticket?.status || '').trim().toLowerCase();
    const ticketMessage = String(ticket?.message || '').trim();
    const ticketDetails = ticket?.details || null;

    if (ticketStatus === 'error') {
        if (shouldInvalidateToken(ticketDetails)) {
            await clearStaleExpoPushToken(token);
        }

        return {
            sent: false,
            reason: 'expo_ticket_error',
            detail: ticketMessage || undefined,
            ticketDetails,
        };
    }

    return {
        sent: true,
        ticketStatus: ticketStatus || 'ok',
    };
};

const sendNotificationToExpoToken = async ({ token, title, body, data = {} }) => {
    const normalizedToken = String(token || '').trim();
    if (!isExpoPushToken(normalizedToken)) {
        return { sent: false, reason: 'missing_or_invalid_token' };
    }

    const message = {
        to: normalizedToken,
        sound: 'default',
        title: String(title || '').trim() || 'Zone Runners',
        body: String(body || '').trim() || 'New update available.',
        data,
        priority: 'high',
    };

    const rawResponse = await postExpoPushMessage(message);
    let parsedResponse = null;

    try {
        parsedResponse = rawResponse ? JSON.parse(rawResponse) : null;
    } catch (error) {
        parsedResponse = null;
    }

    const ticket = Array.isArray(parsedResponse?.data) ? parsedResponse.data[0] : parsedResponse?.data;
    const ticketStatus = String(ticket?.status || '').trim().toLowerCase();
    const ticketMessage = String(ticket?.message || '').trim();
    const ticketDetails = ticket?.details || null;

    if (ticketStatus === 'error') {
        if (shouldInvalidateToken(ticketDetails)) {
            await clearStaleExpoPushToken(normalizedToken);
        }

        return {
            sent: false,
            reason: 'expo_ticket_error',
            detail: ticketMessage || undefined,
            ticketDetails,
        };
    }

    return { sent: true };
};

const sendDiscountAlertPushNotification = async ({
    title,
    body,
    data = {},
}) => {
    const users = await User.find({
        expoPushToken: { $exists: true, $ne: '' },
        isActive: true,
    }).select('expoPushToken').lean();

    const tokens = users
        .map((user) => String(user?.expoPushToken || '').trim())
        .filter((token) => isExpoPushToken(token));

    if (tokens.length === 0) {
        return {
            attemptedCount: 0,
            sentCount: 0,
        };
    }

    let sentCount = 0;

    await Promise.all(tokens.map(async (token) => {
        try {
            const result = await sendNotificationToExpoToken({ token, title, body, data });
            if (result?.sent) {
                sentCount += 1;
            }
        } catch (error) {
            // Best-effort broadcast.
        }
    }));

    return {
        attemptedCount: tokens.length,
        sentCount,
    };
};

module.exports = {
    isExpoPushToken,
    sendOrderStatusPushNotification,
    sendNotificationToExpoToken,
    sendDiscountAlertPushNotification,
};
