const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
require('dotenv/config');

const { Category } = require('./models/category');
const { Product } = require('./models/product');

const mongoUri = (process.env.MONGODB_URI || process.env.CONNECTION_STRING || '').trim();

const parseJson = (filePath) => JSON.parse(fs.readFileSync(filePath, 'utf8'));

const toObjectId = (value) => {
  if (!value) return null;
  if (typeof value === 'string' && mongoose.Types.ObjectId.isValid(value)) {
    return new mongoose.Types.ObjectId(value);
  }

  const oid = value?.$oid;
  if (oid && mongoose.Types.ObjectId.isValid(oid)) {
    return new mongoose.Types.ObjectId(oid);
  }

  return null;
};

async function seed() {
  if (!mongoUri) {
    throw new Error('Missing MongoDB URI. Set MONGODB_URI or CONNECTION_STRING in backend/.env');
  }

  const categoriesPath = path.resolve(__dirname, '../Frontend/data/categories.json');
  const productsPath = path.resolve(__dirname, '../Frontend/data/products.json');

  if (!fs.existsSync(categoriesPath) || !fs.existsSync(productsPath)) {
    throw new Error('Seed source files not found in Frontend/data.');
  }

  const categoriesRaw = parseJson(categoriesPath);
  const productsRaw = parseJson(productsPath);

  await mongoose.connect(mongoUri);

  await Product.deleteMany({});
  await Category.deleteMany({});

  const categories = categoriesRaw.map((item) => ({
    _id: toObjectId(item._id),
    name: item.name,
    icon: item.icon || '',
    color: item.color || ''
  }));

  const validCategories = categories.filter((item) => item._id && item.name);
  await Category.insertMany(validCategories);

  const products = productsRaw
    .map((item) => ({
      _id: toObjectId(item._id),
      name: item.name,
      description: item.description || '',
      richDescription: item.richDescription || '',
      image: item.image || '',
      images: Array.isArray(item.images) ? item.images : [],
      brand: item.brand || '',
      price: Number(item.price) || 0,
      category: toObjectId(item.category),
      countInStock: Number(item.countInStock) || 0,
      rating: Number(item.rating) || 0,
      numReviews: Number(item.numReviews) || 0,
      isFeatured: Boolean(item.isFeatured)
    }))
    .filter((item) => item._id && item.category && item.name);

  await Product.insertMany(products);

  console.log(`Seed complete: ${validCategories.length} categories, ${products.length} products.`);

  await mongoose.disconnect();
}

seed()
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error(err.message || err);
    try {
      await mongoose.disconnect();
    } catch {
      // no-op
    }
    process.exit(1);
  });
