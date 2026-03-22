const admin = require('firebase-admin');

const parsePrivateKey = (value) => {
    if (!value) {
        return '';
    }

    return String(value).replace(/\\n/g, '\n');
};

const getFirebaseConfigFromEnv = () => {
    const projectId = String(process.env.FIREBASE_PROJECT_ID || '').trim();
    const clientEmail = String(process.env.FIREBASE_CLIENT_EMAIL || '').trim();
    const privateKey = parsePrivateKey(process.env.FIREBASE_PRIVATE_KEY);

    if (!projectId || !clientEmail || !privateKey) {
        return null;
    }

    return {
        credential: admin.credential.cert({
            projectId,
            clientEmail,
            privateKey,
        }),
    };
};

const ensureFirebaseAdmin = () => {
    if (admin.apps.length > 0) {
        return admin.app();
    }

    const config = getFirebaseConfigFromEnv();
    if (!config) {
        throw new Error('firebase_admin_not_configured');
    }

    return admin.initializeApp(config);
};

const verifyFirebaseIdToken = async (idToken) => {
    const app = ensureFirebaseAdmin();
    return app.auth().verifyIdToken(idToken);
};

module.exports = {
    verifyFirebaseIdToken,
};
