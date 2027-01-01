const env = process.env;
const production = env.NODE_ENV === 'production';
/** The hosted test server: made-up data, fixed test sign-ins, nothing real is paid or sent. */
const demo = env.DEMO_SERVER === '1';
if (demo && production) throw new Error('DEMO_SERVER=1 and NODE_ENV=production cannot both be set: a real server has no demo behaviour');
if (env.VERCEL && !demo && !production) throw new Error('A hosted server needs DEMO_SERVER=1 (test) or NODE_ENV=production (real)');

function secret(name: string, dev: string): string {
  const v = env[name];
  if (v && v.length >= 32) return v;
  if (production) throw new Error(`${name} must be set (32+ characters) in production`);
  return v ?? dev;
}

export const config = {
  production,
  demo,
  demoOtp: env.DEMO_OTP ?? '',
  port: Number(env.PORT ?? 4400),
  host: env.HOST ?? '0.0.0.0',
  databaseUrl: env.DATABASE_URL ?? 'postgres://tyreit:tyreit-dev-only@127.0.0.1:5480/tyreit',
  /** Optional read replica for browsing traffic. Falls back to the primary. */
  databaseReadUrl: env.DATABASE_READ_URL ?? '',
  poolSize: Number(env.DB_POOL ?? (demo ? 5 : 15)),
  /** Through a transaction pooler, session settings cannot be sent at connect time. */
  pooled: demo || env.DB_POOLER === '1',
  /** Empty string uses an in-process cache (single instance only). */
  redisUrl: env.REDIS_URL ?? (demo ? '' : 'redis://127.0.0.1:6391'),
  /** Several instances and no Redis: sign-outs and attempt counts are kept in the database. */
  sharedInDatabase: demo && !env.REDIS_URL,
  /** Where uploads are kept. A function has no disk. */
  fileStore: demo ? ('database' as const) : ('disk' as const),
  jwtSecret: secret('JWT_SECRET', 'dev-only-jwt-secret-not-for-production-use'),
  signingSecret: secret('SIGNING_SECRET', 'dev-only-signing-secret-not-for-production'),
  webhookSecret: secret('PAYMENT_WEBHOOK_SECRET', 'dev-only-webhook-secret-not-for-production'),
  paymentProvider: env.PAYMENT_PROVIDER ?? 'simulated',
  smsProvider: env.SMS_PROVIDER ?? 'console',
  /** 'simulated', 'fcm' (needs FIREBASE_SERVICE_ACCOUNT_FILE) or 'off'. */
  pushProvider: env.PUSH_PROVIDER ?? 'simulated',
  firebaseAccountFile: env.FIREBASE_SERVICE_ACCOUNT_FILE ?? '',
  whatsappProvider: env.WHATSAPP_PROVIDER ?? 'simulated',
  whatsappToken: env.WHATSAPP_TOKEN ?? '',
  whatsappPhoneId: env.WHATSAPP_PHONE_NUMBER_ID ?? '',
  whatsappApiVersion: env.WHATSAPP_API_VERSION ?? '',
  fileDir: env.FILE_DIR ?? 'var/files',
  publicUrl: env.PUBLIC_URL ?? `http://localhost:${env.PORT ?? 4400}`,
  corsOrigins: (env.CORS_ORIGINS ?? [5173, 5180, 5190, 5200, 5300, 4173].flatMap((p) => [`http://localhost:${p}`, `http://127.0.0.1:${p}`]).join(',')).split(','),
  logLevel: env.LOG_LEVEL ?? 'info',
  city: env.DEFAULT_CITY ?? 'Jhansi',
  /** Set only for load tests on a development machine. Never honoured in production. */
  rateLimitOff: !production && !demo && env.RATE_LIMIT_OFF === '1',
};

if (production && (config.paymentProvider === 'simulated' || config.smsProvider === 'console')) {
  throw new Error('Simulated payment and console SMS providers are not allowed in production');
}
if (production) {
  const missing = ['DATABASE_URL', 'REDIS_URL', 'PUBLIC_URL', 'CORS_ORIGINS'].filter((name) => !env[name]);
  if (missing.length) throw new Error(`Set ${missing.join(', ')} in production`);
  if (!config.publicUrl.startsWith('https://')) throw new Error('PUBLIC_URL must be https in production');
  if (config.corsOrigins.some((o) => /localhost|127\.0\.0\.1|\*/.test(o))) throw new Error('CORS_ORIGINS must list the real web addresses in production');
  if (!['fcm', 'off'].includes(config.pushProvider)) throw new Error('PUSH_PROVIDER must be fcm or off in production');
  if (!['cloud', 'off'].includes(config.whatsappProvider)) throw new Error('WHATSAPP_PROVIDER must be cloud or off in production');
}
if (config.pushProvider === 'fcm' && !config.firebaseAccountFile) throw new Error('PUSH_PROVIDER=fcm needs FIREBASE_SERVICE_ACCOUNT_FILE');
if (config.whatsappProvider === 'cloud' && !(config.whatsappToken && config.whatsappPhoneId && config.whatsappApiVersion)) throw new Error('WHATSAPP_PROVIDER=cloud needs WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_API_VERSION');
/** Codes are handed back to the caller on a development machine only. The test server never returns one. */
export const devProviders = { payment: config.paymentProvider === 'simulated', sms: config.smsProvider === 'console' && !demo };

/** The test server is on the open internet, so it may not fall back to anything written in this repository. */
export function checkTestServer() {
  if (!demo) return;
  const missing = ['DATABASE_URL', 'PUBLIC_URL', 'CORS_ORIGINS', 'DEMO_OTP'].filter((name) => !env[name]);
  missing.push(...['JWT_SECRET', 'SIGNING_SECRET', 'PAYMENT_WEBHOOK_SECRET'].filter((name) => (env[name]?.length ?? 0) < 32));
  if (missing.length) throw new Error(`Set ${missing.join(', ')} for the test server (secrets need 32+ characters)`);
  if (!/^\d{6}$/.test(config.demoOtp)) throw new Error('DEMO_OTP must be 6 digits');
  if (config.paymentProvider !== 'simulated' || config.smsProvider !== 'console' || config.pushProvider === 'fcm' || config.whatsappProvider === 'cloud') {
    throw new Error('The test server pays and sends nothing real: leave the providers simulated');
  }
}
