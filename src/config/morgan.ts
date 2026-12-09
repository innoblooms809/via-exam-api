import { RequestHandler, Response } from 'express';
import morgan from 'morgan';
import config from './config';
import logger from './logger';

morgan.token('message', (req, res: Response) => res.locals.errorMessage || '');

const getIpFormat = () => (config.env === 'production' ? ':remote-addr - ' : '');
const successResponseFormat = `${getIpFormat()}:method :url :status - :response-time ms`;
const errorResponseFormat = `${getIpFormat()}:method :url :status - :response-time ms - message: :message`;

// LOG_HTTP: "all" (every request), "errors" (status 400 and above) or "off".
const http = config.logs.http;

export const successHandler = morgan(successResponseFormat, {
  skip: (req, res) => http !== 'all' || res.statusCode >= 400,
  stream: { write: (message) => logger.info(message.trim()) }
});

// A refused request (4xx: wrong password, missing page, too many attempts) is a warning; only
// the server's own failures (5xx) are errors, so error-*.log shows what needs fixing.
const clientErrorHandler = morgan(errorResponseFormat, {
  skip: (req, res) => http === 'off' || res.statusCode < 400 || res.statusCode >= 500,
  stream: { write: (message) => logger.warn(message.trim()) }
});

const serverErrorHandler = morgan(errorResponseFormat, {
  skip: (req, res) => http === 'off' || res.statusCode < 500,
  stream: { write: (message) => logger.error(message.trim()) }
});

export const errorHandler: RequestHandler = (req, res, next) =>
  clientErrorHandler(req, res, (err?: unknown) => (err ? next(err) : serverErrorHandler(req, res, next)));

export default {
  successHandler,
  errorHandler
};
