const noop = () => {};
const emptySnap = { docs: [], empty: true, size: 0, forEach() {} };
const docSnap = { exists: () => false, data: () => undefined, id: 'x' };
export const initializeApp = () => ({});
// Signed-in user that already carries claims. Since Step 6a every valid app
// session belongs to a real (non-anonymous) Auth user, so the seeded sessions
// below carry uid 'stub-user'.
const anonUser = { uid: 'stub-user', isAnonymous: false, getIdToken: async () => 'token', getIdTokenResult: async () => ({ claims: { role: 'staff' } }) };
export const getAuth = () => ({ currentUser: anonUser, signOut: async () => {}, authStateReady: async () => {} });
export const signInAnonymously = async () => ({});
export const onAuthStateChanged = (a, cb) => { setTimeout(() => cb(anonUser)); return noop; };
export const signInWithEmailAndPassword = async () => ({ user: anonUser });
export const signInWithCustomToken = async () => ({ user: anonUser });
export const sendPasswordResetEmail = async () => {};
export const sendSignInLinkToEmail = async () => {};
export const signOut = async () => {};
export const getFirestore = () => ({});
export const initializeFirestore = () => ({});
export const enableIndexedDbPersistence = async () => {};
export const doc = (...a) => ({ path: a.slice(1).join('/') });
export const collection = (...a) => ({ path: a.slice(1).join('/') });
export const query = (...a) => ({});
export const where = noop, orderBy = noop, limit = noop, startAfter = noop, documentId = noop, getCountFromServer = async () => ({ data: () => ({ count: 0 }) });
export const getDoc = async () => globalThis.__userDoc ? { exists: () => true, data: () => globalThis.__userDoc, id: 'x' } : docSnap;
export const getDocs = async () => emptySnap;
export const setDoc = async () => {}, updateDoc = async () => {}, addDoc = async () => ({}), deleteDoc = async () => {};
export const runTransaction = async () => {};
export const writeBatch = () => ({ set: noop, update: noop, delete: noop, commit: async () => {} });
export const serverTimestamp = () => new Date();
export const Timestamp = { fromDate: d => ({ toDate: () => d }), now: () => ({ toDate: () => new Date() }) };
export const onSnapshot = () => noop;
export const increment = n => n, arrayUnion = (...a) => a, deleteField = noop;
export const getFunctions = () => ({}), httpsCallable = () => async () => ({ data: {} });
