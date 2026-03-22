const mongoose = require('mongoose');

const discountAlertSchema = new mongoose.Schema(
    {
        discount: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Discount',
            required: true,
        },
        title: {
            type: String,
            required: true,
            trim: true,
        },
        body: {
            type: String,
            required: true,
            trim: true,
        },
        sentCount: {
            type: Number,
            default: 0,
        },
        attemptedCount: {
            type: Number,
            default: 0,
        },
        sentBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
    },
    {
        timestamps: true,
    }
);

discountAlertSchema.virtual('id').get(function () {
    return this._id.toHexString();
});

discountAlertSchema.set('toJSON', {
    virtuals: true,
});

exports.DiscountAlert = mongoose.model('DiscountAlert', discountAlertSchema);
