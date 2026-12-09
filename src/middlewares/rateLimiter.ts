import rateLimit from 'express-rate-limit';
import type { Request } from 'express';
import httpStatus from 'http-status';
import config from '../config/config';
import { msg } from '../i18n/message';

/**
 * Brute-force limits on sign-in, password recovery and password change. Only failed attempts
 * count (a successful sign-in costs nothing), keyed by the visitor's address *and* the account:
 * guessing one account's password is slowed, and nobody can lock everyone else out. Behind a
 * proxy, TRUST_PROXY (app.ts) makes the address the visitor's rather than the proxy's; without it
 * the limit is simply per account.
 *
 * The numbers are settings (.env): RATE_LIMIT_WINDOW_MINUTES (default 15), RATE_LIMIT_LOGIN_MAX
 * (10), RATE_LIMIT_RECOVERY_MAX (10), RATE_LIMIT_PASSWORD_CHANGE_MAX (5); RATE_LIMIT_ENABLED=false
 * turns them off.
 *
 * Counted in this process's memory: with several API processes each one counts on its own.
 */
const limits = config.rateLimit;
const WINDOW_MINUTES = limits.windowMinutes;

const limitFailures = (max: number, key: (req: Request) => string) =>
  rateLimit({
    windowMs: WINDOW_MINUTES * 60 * 1000,
    max,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `${req.ip}|${key(req).trim().toLowerCase().slice(0, 320)}`,
    skip: () => process.env.NODE_ENV === 'test' || !limits.enabled,
    handler: (_req, res) =>
      res.status(httpStatus.TOO_MANY_REQUESTS).json({
        error: true,
        statusCode: httpStatus.TOO_MANY_REQUESTS,
        message: msg('Too many attempts. Please wait {{minutes}} minutes and try again.', { minutes: WINDOW_MINUTES }),
      }),
  });

/** POST /login: wrong passwords per account and address in the window (default 10 in 15 minutes). */
export const loginLimiter = limitFailures(limits.loginMax, (req) => String(req.body?.emailId ?? ''));

/** Forgot password, OTP check, reset, resend login details (default 10 in 15 minutes). */
export const recoveryLimiter = limitFailures(limits.recoveryMax, (req) => String(req.body?.email ?? ''));

/** Change password (after authenticate): wrong current passwords of a signed-in user (default 5 in 15 minutes). */
export const passwordChangeLimiter = limitFailures(limits.passwordChangeMax, (req: any) => String(req.viaExamUser?.userId ?? ''));
