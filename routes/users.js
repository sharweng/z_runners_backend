const { User } = require('../models/user');
const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const crypto = require('crypto');
const isAdmin = require('../helpers/is-admin');
const isAuthenticated = require('../helpers/is-authenticated');
const { verifyFirebaseIdToken } = require('../helpers/firebase-admin');

const FILE_TYPE_MAP = {
    'image/png': 'png',
    'image/jpeg': 'jpeg',
    'image/jpg': 'jpg'
};

const isExpoPushToken = (value) => /^Expo(nent)?PushToken\[.+\]$/.test(String(value || '').trim());

const getJwtSecret = () => String(process.env.JWT_SECRET || process.env.secret || '').trim();

const issueUserJwt = (user) => {
    const secret = getJwtSecret();
    if (!secret) {
        throw new Error('jwt_secret_missing');
    }

    return jwt.sign(
        {
            userId: user.id,
            isAdmin: user.isAdmin,
        },
        secret,
        { expiresIn: '1d' }
    );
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
router.get(`/`, isAdmin, async (req, res) => {
    const filters = {};

    if (typeof req.query.active !== 'undefined') {
        if (req.query.active !== 'true' && req.query.active !== 'false') {
            return res.status(400).json({
                success: false,
                message: 'active must be true or false'
            });
        }
        filters.isActive = req.query.active === 'true';
    }

    if (typeof req.query.role !== 'undefined') {
        if (req.query.role !== 'admin' && req.query.role !== 'user') {
            return res.status(400).json({
                success: false,
                message: 'role must be admin or user'
            });
        }
        filters.isAdmin = req.query.role === 'admin';
    }

    const userList = await User.find(filters).select('-passwordHash');

    if (!userList) {
        res.status(500).json({ success: false })
    }
    res.send(userList);
})
router.get('/:id', isAuthenticated, async (req, res) => {
    if (!req.auth.isAdmin && req.auth.userId !== req.params.id) {
        return res.status(403).json({ message: 'Not allowed to access this profile' });
    }

    const user = await User.findById(req.params.id).select('-passwordHash');

    if (!user) {
        res.status(500).json({ message: 'The user with the given ID was not found.' })
    }
    res.status(200).send(user);
})

router.post('/', isAdmin, async (req, res) => {
    const saltRounds = 10;
    const salt = bcrypt.genSaltSync(saltRounds);

    let password = await bcrypt.hashSync(req.body.password, salt)

    let user = new User({
        name: req.body.name,
        email: req.body.email,
        passwordHash: password,
        phone: req.body.phone,
        isAdmin: req.body.isAdmin,
        street: req.body.street,
        apartment: req.body.apartment,
        zip: req.body.zip,
        city: req.body.city,
        country: req.body.country,
    })
    user = await user.save();

    if (!user)
        return res.status(400).send('the user cannot be created!')

    res.send(user);
})

router.put('/:id', isAuthenticated, uploadOptions.single('image'), async (req, res) => {
    if (!req.auth.isAdmin && req.auth.userId !== req.params.id) {
        return res.status(403).json({ message: 'Not allowed to update this profile' });
    }

    const userExist = await User.findById(req.params.id);
    if (!userExist) {
        return res.status(404).send('User not found');
    }

    const file = req.file;
    let imagePath = userExist.image;

    if (file) {
        const basePath = `${req.protocol}://${req.get('host')}/public/uploads/`;
        imagePath = `${basePath}${file.filename}`;
    }

    let newPassword
    if (req.body.password && req.body.password.trim() !== '') {
        newPassword = bcrypt.hashSync(req.body.password, 10)
    } else {
        newPassword = userExist.passwordHash;
    }

    const nextIsAdmin = req.auth.isAdmin && typeof req.body.isAdmin !== 'undefined'
        ? req.body.isAdmin
        : userExist.isAdmin;

    const nextIsActive = req.auth.isAdmin && typeof req.body.isActive !== 'undefined'
        ? req.body.isActive
        : userExist.isActive;

    const user = await User.findByIdAndUpdate(
        req.params.id,
        {
            name: req.body.name || userExist.name,
            email: req.body.email || userExist.email,
            passwordHash: newPassword,
            image: imagePath,
            phone: req.body.phone || userExist.phone,
            isAdmin: nextIsAdmin,
            isActive: nextIsActive,
            street: req.body.street ?? userExist.street,
            apartment: req.body.apartment ?? userExist.apartment,
            zip: req.body.zip ?? userExist.zip,
            city: req.body.city ?? userExist.city,
            country: req.body.country ?? userExist.country,
        },
        { new: true }
    ).select('-passwordHash')

    if (!user)
        return res.status(400).send('the user cannot be created!')

    res.send(user);
})

router.put('/:id/push-token', isAuthenticated, async (req, res) => {
    if (!req.auth.isAdmin && req.auth.userId !== req.params.id) {
        return res.status(403).json({ message: 'Not allowed to update this push token' });
    }

    const expoPushToken = String(req.body?.expoPushToken || '').trim();

    if (expoPushToken && !isExpoPushToken(expoPushToken)) {
        return res.status(400).json({
            success: false,
            message: 'Invalid Expo push token format',
        });
    }

    const user = await User.findByIdAndUpdate(
        req.params.id,
        { expoPushToken },
        { new: true }
    ).select('-passwordHash');

    if (!user) {
        return res.status(404).json({ success: false, message: 'user not found!' });
    }

    return res.status(200).json({ success: true });
});

router.post('/firebase-auth', async (req, res) => {
    const idToken = String(req.body?.idToken || '').trim();
    const requestedProvider = String(req.body?.provider || '').trim().toLowerCase();
    const provider = ['google', 'facebook', 'firebase-email'].includes(requestedProvider)
        ? requestedProvider
        : 'firebase-email';

    if (!idToken) {
        return res.status(400).json({ message: 'Firebase id token is required' });
    }

    try {
        const decodedToken = await verifyFirebaseIdToken(idToken);
        const email = String(decodedToken?.email || req.body?.email || '').trim().toLowerCase();

        if (!email) {
            return res.status(400).json({ message: 'Firebase account email is required' });
        }

        let user = await User.findOne({ email: { $regex: `^${email}$`, $options: 'i' } });
        const firebaseUid = String(decodedToken?.uid || '').trim();

        if (!user) {
            const randomPasswordHash = bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10);
            const name = String(req.body?.name || decodedToken?.name || email.split('@')[0] || 'User').trim();
            const phone = String(req.body?.phone || '').trim();
            const image = String(req.body?.image || decodedToken?.picture || '').trim();
            const country = String(req.body?.country || '').trim();

            user = new User({
                name,
                email,
                image,
                passwordHash: randomPasswordHash,
                phone,
                isAdmin: false,
                isActive: true,
                country,
                firebaseUid,
                authProvider: provider,
            });

            user = await user.save();
        } else {
            const updatePayload = {};
            if (!user.firebaseUid && firebaseUid) {
                updatePayload.firebaseUid = firebaseUid;
            }
            if (!user.authProvider || user.authProvider === 'local') {
                updatePayload.authProvider = provider;
            }

            if (Object.keys(updatePayload).length > 0) {
                user = await User.findByIdAndUpdate(user.id, updatePayload, { new: true });
            }
        }

        if (!user) {
            return res.status(500).json({ message: 'Unable to load user account' });
        }

        if (user.isActive === false) {
            return res.status(403).json({ message: 'This account has been deactivated' });
        }

        const token = issueUserJwt(user);
        return res.status(200).json({ user: user.email, token });
    } catch (error) {
        if (String(error?.message || '').includes('firebase_admin_not_configured')) {
            return res.status(500).json({
                message: 'Firebase Admin SDK is not configured on the backend',
            });
        }

        const code = String(error?.code || '').trim();
        const detail = String(error?.message || '').trim();
        console.log('Firebase auth verification failed', { code, detail });

        return res.status(401).json({
            message: code ? `Invalid Firebase token (${code})` : 'Invalid Firebase token',
            detail: detail || undefined,
        });
    }
});

router.post('/login', async (req, res) => {
    const email = (req.body.email || '').trim().toLowerCase();
    const password = req.body.password || '';

    if (!email || !password) {
        return res.status(400).json({ message: 'Email and password are required' });
    }

    const user = await User.findOne({ email: { $regex: `^${email}$`, $options: 'i' } })

    if (!user) {
        return res.status(400).send('The user not found');
    }

    if (user.isActive === false) {
        return res.status(403).send('This account has been deactivated');
    }

    if (user && bcrypt.compareSync(password, user.passwordHash)) {
        const token = issueUserJwt(user);
        console.log(token)

        res.status(200).send({ user: user.email, token: token })
    } else {
        res.status(400).send('password is wrong!');
    }


})


router.post('/register', uploadOptions.single('image'), async (req, res) => {
    const file = req.file;
    if (!file) return res.status(400).send('No image in the request');
    const fileName = file.filename;
    const basePath = `${req.protocol}://${req.get('host')}/public/uploads/`;
    let user = new User({
        name: req.body.name,
        email: req.body.email,
        image: `${basePath}${fileName}`,
        passwordHash: bcrypt.hashSync(req.body.password, 10),
        phone: req.body.phone,
        isAdmin: false,
        isActive: true,
        street: req.body.street,
        apartment: req.body.apartment,
        zip: req.body.zip,
        city: req.body.city,
        country: req.body.country,
    })
    user = await user.save();

    if (!user)
        return res.status(400).send('the user cannot be created!')

    res.send(user);
})

router.put('/:id/activate', isAdmin, async (req, res) => {
    const user = await User.findByIdAndUpdate(
        req.params.id,
        { isActive: true },
        { new: true }
    ).select('-passwordHash');

    if (!user) {
        return res.status(404).json({ success: false, message: 'user not found!' });
    }

    return res.status(200).json({ success: true, message: 'user account activated', user });
});

router.put('/:id/deactivate', isAdmin, async (req, res) => {
    const user = await User.findByIdAndUpdate(
        req.params.id,
        { isActive: false },
        { new: true }
    ).select('-passwordHash');

    if (!user) {
        return res.status(404).json({ success: false, message: 'user not found!' });
    }

    return res.status(200).json({ success: true, message: 'user account deactivated', user });
});


router.delete('/:id', isAdmin, (req, res) => {
    User.findByIdAndDelete(req.params.id).then(user => {
        if (user) {
            return res.status(200).json({ success: true, message: 'the user is deleted!' })
        } else {
            return res.status(404).json({ success: false, message: "user not found!" })
        }
    }).catch(err => {
        return res.status(500).json({ success: false, error: err })
    })
})

router.get(`/get/count`, async (req, res) => {
    const userCount = await User.countDocuments((count) => count)

    if (!userCount) {
        res.status(500).json({ success: false })
    }
    res.send({
        userCount: userCount
    });
})
module.exports = router;