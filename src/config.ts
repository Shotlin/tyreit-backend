const env = process.env;
const production = env.NODE_ENV === 'production';

function secret(name: string, dev: string): string {
  const v = env[name];
  if (v && v.length >= 32) return v;
  if (production) throw new Error(`${name} must be set (32+ characters) in production`);
  return v ?? dev;
}

export const config = {
  production,
  port: Number(env.PORT ?? 4400),
  host: env.HOST ?? '0.0.0.0',
  databaseUrl: env.DATABASE_URL ?? 'postgres://tyreit:tyreit-dev-only@127.0.0.1:5480/tyreit',
  /** Optional read replica for browsing traffic. Falls back to the primary. */
  databaseReadUrl: env.DATABASE_READ_URL ?? '',
  poolSize: Number(env.DB_POOL ?? 15),
  /** Empty string uses an in-process cache (single instance only). */
  redisUrl: env.REDIS_URL ?? 'redis://127.0.0.1:6391',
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
  rateLimitOff: !production && env.RATE_LIMIT_OFF === '1',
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
export const devProviders = { payment: config.paymentProvider === 'simulated', sms: config.smsProvider === 'console' };
