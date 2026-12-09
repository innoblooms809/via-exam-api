import dotenv from 'dotenv';
import path from 'path';
import Joi from 'joi';

dotenv.config({ path: path.join(process.cwd(), '.env') });

const envVarsSchema = Joi.object()
  .keys({
    NODE_ENV: Joi.string().valid('production', 'development', 'test').required(),
    PORT: Joi.number().default(3000),
    JWT_SECRET: Joi.string().required().description('JWT secret key'),
    JWT_ACCESS_EXPIRATION_MINUTES: Joi.number()
      .positive()
      .default(15)
      .description('minutes after which access tokens expire'),
    JWT_REFRESH_EXPIRATION_MINUTES: Joi.number()
      .positive()
      .default(30)
      .description('minutes without use after which a sign-in session ends'),
    JWT_RESET_PASSWORD_EXPIRATION_MINUTES: Joi.number()
      .default(10)
      .description('minutes after which reset password token expires'),
    JWT_VERIFY_EMAIL_EXPIRATION_MINUTES: Joi.number()
      .default(10)
      .description('minutes after which verify email token expires'),
    SMTP_HOST: Joi.string().description('server that will send the emails'),
    SMTP_PORT: Joi.number().description('port to connect to the email server'),
    SMTP_USERNAME: Joi.string().description('username for email server'),
    SMTP_PASSWORD: Joi.string().description('password for email server'),
    EMAIL_FROM: Joi.string().description('the from field in the emails sent by the app'),
    CORS_ORIGIN: Joi.string().default('http://localhost:3000'),
    SESSION_SECRET: Joi.string().default('a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6'),
    FRONTEND_URL: Joi.string().default('http://localhost:3000'),
    FIREBASE_SERVICE_ACCOUNT_PATH: Joi.string().description('Path to the Firebase service-account JSON (push notifications)'),
    FIREBASE_SERVICE_ACCOUNT_JSON: Joi.string().description('Firebase service-account JSON, raw or base64 (instead of the path)'),
    STRIPE_SECRET_KEY: Joi.string().description('Stripe secret key (sk_test_… / sk_live_…)'),
    STRIPE_WEBHOOK_SECRET: Joi.string().description('Stripe webhook signing secret (whsec_…)'),
    STRIPE_CURRENCY: Joi.string().lowercase().length(3).default('inr').description('Currency of plan prices and checkout')
  })
  .unknown();

const { value: envVars, error } = envVarsSchema
  .prefs({ errors: { label: 'key' } })
  .validate(process.env);

if (error) {
  throw new Error(`Config validation error: ${error.message}`);
}

// ─── Operational settings: log files, rate limits, request size ───────────────────────────────
// Every one has a default, so none has to be set (they are all in .env.example). A value that
// isn't valid never stops the server: its default is used and the logger says so once at start.

/** Settings below whose value wasn't valid, reported by logger.ts once the logger exists. */
export const settingProblems: string[] = [];

const setting = (name: string): string | undefined => {
  const raw = String(process.env[name] ?? '').trim();
  return raw === '' ? undefined : raw;
};

const wholeNumber = (name: string, fallback: number, min = 0): number => {
  const raw = setting(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= min) return n;
  settingProblems.push(`${name}="${raw}" is not a whole number${min > 0 ? ` of at least ${min}` : ''}: using ${fallback}.`);
  return fallback;
};

const onOff = (name: string, fallback: boolean): boolean => {
  const raw = setting(name)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (['true', 'on', 'yes', '1'].includes(raw)) return true;
  if (['false', 'off', 'no', '0'].includes(raw)) return false;
  settingProblems.push(`${name}="${raw}" is not true or false: using ${fallback}.`);
  return fallback;
};

const oneOf = <T extends string>(name: string, choices: readonly T[], fallback: T): T => {
  const raw = setting(name)?.toLowerCase();
  if (raw === undefined) return fallback;
  const found = choices.find((choice) => choice === raw);
  if (found) return found;
  settingProblems.push(`${name}="${raw}" is not one of ${choices.join(', ')}: using ${fallback}.`);
  return fallback;
};

const LOG_LEVELS = ['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly'] as const;

export default {
  env: envVars.NODE_ENV,
  port: envVars.PORT,
  corsOrigin: envVars.CORS_ORIGIN,
  sessionSecret: envVars.SESSION_SECRET,
  frontendUrl: envVars.FRONTEND_URL,
  jwt: {
    secret: envVars.JWT_SECRET,
    accessExpirationMinutes: envVars.JWT_ACCESS_EXPIRATION_MINUTES,
    refreshExpirationMinutes: envVars.JWT_REFRESH_EXPIRATION_MINUTES,
    resetPasswordExpirationMinutes: envVars.JWT_RESET_PASSWORD_EXPIRATION_MINUTES,
    verifyEmailExpirationMinutes: envVars.JWT_VERIFY_EMAIL_EXPIRATION_MINUTES
  },
  email: {
    smtp: {
      host: envVars.SMTP_HOST,
      port: envVars.SMTP_PORT,
      auth: {
        user: envVars.SMTP_USERNAME,
        pass: envVars.SMTP_PASSWORD
      }
    },
    from: envVars.EMAIL_FROM
  },
  ACCESS_SECRET: envVars.ACCESS_SECRET,
  REFRESH_SECTRET: envVars.REFRESH_SECTRET,
  payment: {
    secret_key: envVars.SECRET_KEY,
    secret_iv: envVars.SECRET_IV,
    ecnryption_method: envVars.ECNRYPTION_METHOD
  },
  firebase: {
    serviceAccountPath: envVars.FIREBASE_SERVICE_ACCOUNT_PATH,
    serviceAccountJson: envVars.FIREBASE_SERVICE_ACCOUNT_JSON
  },
  stripe: {
    secretKey: envVars.STRIPE_SECRET_KEY as string | undefined,
    webhookSecret: envVars.STRIPE_WEBHOOK_SECRET as string | undefined,
    currency: envVars.STRIPE_CURRENCY as string
  },
  logs: {
    /** Lowest level that is logged, on the console and in the files. */
    level: oneOf('LOG_LEVEL', LOG_LEVELS, envVars.NODE_ENV === 'development' ? 'debug' : 'info'),
    /** false: no log files (the console still shows every line). */
    save: onOff('LOG_SAVE', true),
    /** Folder of the daily log files, relative to the folder the server is started in. */
    dir: setting('LOG_DIR') ?? 'logs',
    /** Days a day's log files are kept after that day; older ones are deleted. 0 keeps them all. */
    keepDays: wholeNumber('LOG_KEEP_DAYS', 14),
    /** Largest size of one day's log file in MB; past it the file gets nothing more that day. 0: no limit. */
    maxFileMb: wholeNumber('LOG_MAX_FILE_MB', 100),
    /** Which requests get a line: all of them, only the failed ones (status 400 and above), or none. */
    http: oneOf('LOG_HTTP', ['all', 'errors', 'off'] as const, 'all'),
    /** A line for each request of a signed-in user ("[WINSTON_ACTIVITY] User: … | Action: …"). */
    userActivity: onOff('LOG_USER_ACTIVITY', true),
  },
  rateLimit: {
    /** false turns off the sign-in, password and contact-form limits (not the partner keys' own). */
    enabled: onOff('RATE_LIMIT_ENABLED', true),
    /** Minutes over which failed sign-in, recovery and password-change attempts are counted. */
    windowMinutes: wholeNumber('RATE_LIMIT_WINDOW_MINUTES', 15, 1),
    /** Wrong passwords per account and address in the window. */
    loginMax: wholeNumber('RATE_LIMIT_LOGIN_MAX', 10, 1),
    /** Failed forgot-password / OTP / reset attempts per email and address in the window. */
    recoveryMax: wholeNumber('RATE_LIMIT_RECOVERY_MAX', 10, 1),
    /** Wrong current passwords per signed-in user and address in the window. */
    passwordChangeMax: wholeNumber('RATE_LIMIT_PASSWORD_CHANGE_MAX', 5, 1),
    /** Contact-form messages per address in RATE_LIMIT_CONTACT_WINDOW_MINUTES. */
    contactMax: wholeNumber('RATE_LIMIT_CONTACT_MAX', 5, 1),
    contactWindowMinutes: wholeNumber('RATE_LIMIT_CONTACT_WINDOW_MINUTES', 60, 1),
    /** Partner API requests per minute for a key that has no limit of its own. */
    partnerPerMinute: wholeNumber('RATE_LIMIT_PARTNER_PER_MINUTE', 60, 1),
  },
  /** Largest JSON or form request body in MB (answer-sheet uploads have their own limits: ANSWER_SHEET_*). */
  requestBodyLimitMb: wholeNumber('REQUEST_BODY_LIMIT_MB', 25, 1),
};
