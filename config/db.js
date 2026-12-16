const mongoose = require('mongoose');

// Connect once and let the MongoDB driver handle reconnects by itself.
//
// Before: every 'disconnected' event called connectDB() again and added one
// more 'disconnected' listener. One short Atlas blip (2026-12-16 02:01) made
// dozens of parallel mongoose.connect() calls; they failed with
// "Can't call openUri() on an active connection with different connection
// strings" and the catch block called process.exit(1), so the whole portal
// went down even though the database was reachable again.

let connecting = null;      // the in-flight first connection, if any
let listenersAdded = false;

const OPTS = { dbName: 'wiom_helpdesk', serverSelectionTimeoutMS: 8000 };

// Find primary MongoDB node directly (Windows SRV DNS workaround, local dev only)
const findPrimaryUri = async (srvUri) => {
  const match = srvUri.match(/mongodb\+srv:\/\/([^:]+):([^@]+)@([^/]+)\/([^?]*)/);
  if (!match) return null;
  const [, user, pass, host, db] = match;
  const base = host.replace(/^[^.]+\./, '');
  const dbName = db || 'wiom_helpdesk';
  for (const node of ['shard-00-00', 'shard-00-01', 'shard-00-02']) {
    const nodeUri = `mongodb://${user}:${pass}@ac-iqzzmqw-${node}.${base}:27017/${dbName}?ssl=true&authSource=admin&directConnection=true`;
    try {
      const temp = mongoose.createConnection(nodeUri, { serverSelectionTimeoutMS: 6000, directConnection: true });
      await temp.asPromise();
      const result = await temp.db.admin().command({ isMaster: 1 });
      await temp.close();
      if (result.ismaster) {
        console.log(`✅ MongoDB primary found: ac-iqzzmqw-${node}.${base}`);
        return nodeUri;
      }
    } catch { /* try next node */ }
  }
  return null;
};

const addListenersOnce = () => {
  if (listenersAdded) return;
  listenersAdded = true;
  // The driver reconnects on its own; only log here, never reconnect or exit.
  mongoose.connection.on('disconnected', () => console.warn('⚠️  MongoDB disconnected — driver will reconnect automatically'));
  mongoose.connection.on('reconnected',  () => console.log('✅ MongoDB reconnected'));
  mongoose.connection.on('error', (err) => console.error('❌ MongoDB error:', err.message));
};

const connectOnce = async () => {
  const uri = process.env.MONGODB_URI;
  try {
    const conn = await mongoose.connect(uri, OPTS);
    console.log(`✅ MongoDB connected: ${conn.connection.host}`);
  } catch (srvErr) {
    console.warn('⚠️  SRV connect failed:', srvErr.message, '— trying primary node directly');
    const primaryUri = await findPrimaryUri(uri);
    if (!primaryUri) throw srvErr;
    const conn = await mongoose.connect(primaryUri, { ...OPTS, directConnection: true });
    console.log(`✅ MongoDB connected (primary): ${conn.connection.host}`);
  }
};

const connectDB = async () => {
  addListenersOnce();
  if (mongoose.connection.readyState === 1) return;
  if (connecting) return connecting;

  // First connection: keep retrying with backoff instead of killing the server.
  connecting = (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        await connectOnce();
        return;
      } catch (err) {
        const wait = Math.min(30000, 2000 * attempt);
        console.error(`❌ MongoDB connection failed (attempt ${attempt}): ${err.message} — retrying in ${wait / 1000}s`);
        try { await mongoose.disconnect(); } catch { /* ignore */ }
        await new Promise(r => setTimeout(r, wait));
      }
    }
  })().finally(() => { connecting = null; });

  return connecting;
};

module.exports = connectDB;
