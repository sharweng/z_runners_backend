const express = require('express');
const { Product } = require('../models/product');
const { Category } = require('../models/category');
const { User } = require('../models/user');
const { Order } = require('../models/order');
const { OrderItem } = require('../models/order-item');
const router = express.Router();
const mongoose = require('mongoose');
const multer = require('multer');
const isAdmin = require('../helpers/is-admin');
const isAuthenticated = require('../helpers/is-authenticated');
const { censorReviewText } = require('../helpers/regex');

const FILE_TYPE_MAP = {
    'image/png': 'png',
    'image/jpeg': 'jpeg',
    'image/jpg': 'jpg'
};

const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        const isValid = FILE_TYPE_MAP[file.mimetype];
        let uploadError = new Error('invalid image type');

        if (isValid) {
            uploadError = null;
        }
        cb(uploadError, 'public/uploads');
    },
    filename: function (req, file, cb) {
        const fileName = file.originalname.split(' ').join('-');
        const extension = FILE_TYPE_MAP[file.mimetype];
        cb(null, `${fileName}-${Date.now()}.${extension}`);
    }
});

const uploadOptions = multer({ storage: storage });

async function hasUserPurchasedProduct(userId, productId) {
    const matchingOrderItemIds = await OrderItem.find({ product: productId }).distinct('_id');

    if (!matchingOrderItemIds.length) {
        return false;
    }

    const existingOrder = await Order.exists({
        user: userId,
        status: { $in: ['delivered', '1'] },
        orderItems: { $in: matchingOrderItemIds },
    });

    return !!existingOrder;
}

function recomputeProductRating(product) {
    product.numReviews = product.reviews.length;

    if (!product.numReviews) {
        product.rating = 0;
        return;
    }

    const ratingSum = product.reviews.reduce((sum, review) => sum + review.rating, 0);
    product.rating = ratingSum / product.numReviews;
}

router.get(`/`, async (req, res) =>{
    // localhost:3000/api/v1/products?categories=2342342,234234
    console.log(req.query)
    let filter = {};
    if(req.query.categories)
    {
         filter = {category: req.query.categories.split(',')}
    }

    const productList = await Product.find(filter).populate('category');
    // console.log(productList.category)

    if(!productList) {
        return res.status(500).json({success: false})
    } 
    return res.send(productList);
})

router.get(`/:id`, async (req, res) =>{
    const product = await Product.findById(req.params.id).populate('category');

    if(!product) {
        return res.status(404).json({success: false, message: 'Product not found'})
    } 
    return res.send(product);
})

router.post('/:id/reviews', isAuthenticated, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).send('Invalid Product Id');
    }

    const rating = Number(req.body.rating);
    const comment = censorReviewText((req.body.comment || '').trim());

    if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
        return res.status(400).send('Rating must be a number between 1 and 5');
    }

    if (!comment) {
        return res.status(400).send('Comment is required');
    }

    const product = await Product.findById(req.params.id);
    if (!product) {
        return res.status(404).send('Product not found');
    }

    const alreadyReviewed = product.reviews.some(
        (review) => review.user.toString() === req.auth.userId
    );

    if (alreadyReviewed) {
        return res.status(409).send('User already reviewed this product');
    }

    const purchased = await hasUserPurchasedProduct(req.auth.userId, req.params.id);
    if (!purchased) {
        return res.status(403).send('Only verified buyers can leave a review');
    }

    const currentUser = await User.findById(req.auth.userId).select('name');

    product.reviews.push({
        user: req.auth.userId,
        name: currentUser?.name || 'User',
        rating,
        comment,
    });

    recomputeProductRating(product);
    await product.save();

    return res.status(201).send(product);
});

router.put('/:id/reviews/:reviewId', isAuthenticated, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.reviewId)) {
        return res.status(400).send('Invalid Product/Review Id');
    }

    const rating = Number(req.body.rating);
    const comment = censorReviewText((req.body.comment || '').trim());

    if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
        return res.status(400).send('Rating must be a number between 1 and 5');
    }

    if (!comment) {
        return res.status(400).send('Comment is required');
    }

    const product = await Product.findById(req.params.id);
    if (!product) {
        return res.status(404).send('Product not found');
    }

    const review = product.reviews.id(req.params.reviewId);
    if (!review) {
        return res.status(404).send('Review not found');
    }

    if (review.user.toString() !== req.auth.userId) {
        return res.status(403).send('Users can only update their own reviews');
    }

    review.rating = rating;
    review.comment = comment;
    review.dateUpdated = new Date();

    recomputeProductRating(product);
    await product.save();

    return res.send(product);
});

router.delete('/:id/reviews/:reviewId', isAuthenticated, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.reviewId)) {
        return res.status(400).send('Invalid Product/Review Id');
    }

    const product = await Product.findById(req.params.id);
    if (!product) {
        return res.status(404).send('Product not found');
    }

    const review = product.reviews.id(req.params.reviewId);
    if (!review) {
        return res.status(404).send('Review not found');
    }

    if (review.user.toString() !== req.auth.userId) {
        return res.status(403).send('Users can only delete their own reviews');
    }

    product.reviews.pull(req.params.reviewId);
    recomputeProductRating(product);
    await product.save();

    return res.send(product);
});

router.post(`/`, isAdmin, uploadOptions.single('image'), async (req, res) => {
    const category = await Category.findById(req.body.category);
    if (!category) return res.status(400).send('Invalid Category');

    const file = req.file;
    if (!file) return res.status(400).send('No image in the request');

    const fileName = file.filename;
    const basePath = `${req.protocol}://${req.get('host')}/public/uploads/`;
    let product = new Product({
        name: req.body.name,
        description: req.body.description,
        richDescription: req.body.richDescription,
        image: `${basePath}${fileName}`, // "http://localhost:3000/public/upload/image-2323232"
        brand: req.body.brand,
        price: req.body.price,
        category: req.body.category,
        countInStock: req.body.countInStock,
        rating: req.body.rating,
        numReviews: req.body.numReviews,
        isFeatured: req.body.isFeatured
    });

    product = await product.save();

    if (!product) return res.status(500).send('The product cannot be created');

    res.send(product);
});


router.put('/:id', isAdmin, uploadOptions.single('image'), async (req, res) => {
    console.log(req.body);
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).send('Invalid Product Id');
    }
    const category = await Category.findById(req.body.category);
    if (!category) return res.status(400).send('Invalid Category');

    const product = await Product.findById(req.params.id);
    if (!product) return res.status(400).send('Invalid Product!');

    const file = req.file;
    let imagepath;
    const imagePathFromBody = req.body.imagePath;

    if (file) {
        const fileName = file.filename;
        const basePath = `${req.protocol}://${req.get('host')}/public/uploads/`;
        imagepath = `${basePath}${fileName}`;
    } else if (typeof imagePathFromBody === 'string' && imagePathFromBody.trim()) {
        imagepath = imagePathFromBody.trim();
    } else {
        imagepath = product.image;
    }

    const updatedProduct = await Product.findByIdAndUpdate(
        req.params.id,
        {
            name: req.body.name,
            description: req.body.description,
            richDescription: req.body.richDescription,
            image: imagepath,
            brand: req.body.brand,
            price: req.body.price,
            category: req.body.category,
            countInStock: req.body.countInStock,
            rating: req.body.rating,
            numReviews: req.body.numReviews,
            isFeatured: req.body.isFeatured
        },
        { new: true }
    );

    if (!updatedProduct) return res.status(500).send('the product cannot be updated!');

    res.send(updatedProduct);
});

router.delete('/:id', isAdmin, (req, res)=>{
    Product.findByIdAndDelete(req.params.id).then(product =>{
        if(product) {
            return res.status(200).json({success: true, message: 'the product is deleted!'})
        } else {
            return res.status(404).json({success: false , message: "product not found!"})
        }
    }).catch(err=>{
       return res.status(500).json({success: false, error: err}) 
    })
})

router.get(`/get/count`, async (req, res) =>{
    const productCount = await Product.countDocuments((count) => count)

    return res.send({
        productCount: productCount
    });
})

router.get(`/get/featured/:count`, async (req, res) =>{
    const count = req.params.count ? req.params.count : 0
    const products = await Product.find({isFeatured: true}).limit(+count);

    if(!products) {
        return res.status(500).json({success: false})
    } 
    return res.send(products);
})

router.put('/gallery-images/:id', isAdmin, uploadOptions.array('images', 10), async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).send('Invalid Product Id');
    }

    const parseExistingImages = (value) => {
        if (!value) {
            return [];
        }

        if (Array.isArray(value)) {
            return value.filter((item) => typeof item === 'string' && item.trim());
        }

        if (typeof value === 'string') {
            try {
                const parsed = JSON.parse(value);
                if (Array.isArray(parsed)) {
                    return parsed.filter((item) => typeof item === 'string' && item.trim());
                }
            } catch (error) {
                // Non-JSON strings are treated as a single image URL.
            }

            return value.trim() ? [value] : [];
        }

        return [];
    };

    const files = req.files;
    const existingImages = parseExistingImages(req.body.existingImages);
    let imagesPaths = [...existingImages];
    const basePath = `${req.protocol}://${req.get('host')}/public/uploads/`;

    if (files) {
        files.map((file) => {
            imagesPaths.push(`${basePath}${file.filename}`);
        });
    }

    const product = await Product.findByIdAndUpdate(
        req.params.id,
        {
            images: imagesPaths
        },
        { new: true }
    );
        
    if (!product) return res.status(500).send('the gallery cannot be updated!');

    res.send(product);
});

module.exports=router;