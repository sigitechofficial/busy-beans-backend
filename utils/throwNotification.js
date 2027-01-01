const admin = require('firebase-admin');
// const { pushNotification } = require('../models')

// On AWS the service-account key comes from Secrets Manager (busybeans/<env>/firebase) through
// FIREBASE_SERVICE_ACCOUNT. Never commit a key: this repository is public, and a key that Google
// finds in public gets disabled. Without the variable, firebase.json is used as before.
const firebaseCredential = () => {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    try {
      return admin.credential.cert(
        JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT),
      );
    } catch (error) {
      // The message of a JSON error can quote the key, so it is not logged.
      console.error(
        'FIREBASE_SERVICE_ACCOUNT is not a valid key; using firebase.json',
      );
    }
  }
  return admin.credential.cert(require('../firebase.json'));
};

admin.initializeApp({ credential: firebaseCredential() });

// Function to send notification using Firebase Admin SDK
module.exports = async function Throw(
  to,
  notification,
  data,
  userId = null,
  broadcastTo = null,
) {
  console.log('🚀 ~ Throw ~ to:', to);
  // Ensure `data` is an object and has string values

  const validData = data && typeof data === 'object' ? data : {};

  for (const key in validData) {
    if (typeof validData[key] !== 'string') {
      validData[key] = String(validData[key]); // Convert non-string values to strings
    }
  }

  input = {
    at: new Date(),
    title: notification.title,
    body: notification.body,
    data: validData,
    // userId: userId,
  };
  if (validData.rating) input.type = 'rating';
  if (broadcastTo) input.to = broadcastTo;

  // pushNotification.create(input)

  const message = {
    tokens: [...new Set(to)], // Use tokens for multiple devices
    notification,
    data: validData, // Ensure data is a valid object
  };
  console.log('🚀 ~ Throw ~ message:', message);

  try {
    if (to && to.length > 0) {
      console.log('🚀 ~ Throw ~ to: Not-Empty');
      const response = await admin.messaging().sendEachForMulticast(message);
      const errors = {};
      for (const { error } of response.responses) {
        if (error) errors[error.code] = (errors[error.code] || 0) + 1;
      }
      console.log(
        `Push notification: ${response.successCount} sent, ${response.failureCount} failed`,
        response.failureCount ? errors : '',
      );
    }
  } catch (error) {
    console.error('Error sending message:', error);
  }
};
