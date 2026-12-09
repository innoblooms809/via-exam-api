import { ErrorRequestHandler } from 'express';

import httpStatus from 'http-status';
import config from '../config/config';
import logger from '../config/logger';
import ApiError from '../utils/ApiError';

export const errorConverter: ErrorRequestHandler = (err, req, res, next) => {
  let error = err;
  if (!(error instanceof ApiError)) {
    const statusCode =
      error.statusCode || error instanceof Error
        ? httpStatus.BAD_REQUEST
        : httpStatus.INTERNAL_SERVER_ERROR;
    const message = error.message || httpStatus[statusCode];
    error = new ApiError(statusCode, message, false, err.stack);
  }
  next(error);
};

// eslint-disable-next-line no-unused-vars, @typescript-eslint/no-unused-vars
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  let { statusCode } = err;
  // A message with values goes out as one, to be written in the request's language.
  let message = err.localized ?? err.message;
  if (config.env === 'production' && !err.isOperational) {
    statusCode = httpStatus.INTERNAL_SERVER_ERROR;
    message = httpStatus[httpStatus.INTERNAL_SERVER_ERROR];
  }

  res.locals.errorMessage = err.message;

  const response = {
    code: statusCode,
    message,
    ...(config.env === 'development' && { stack: err.stack })
  };

  // Every failed request already has its line (config/morgan: 4xx a warning, 5xx an error, with the
  // message). A failure of the server's own (5xx, or an error that wasn't raised on purpose) adds its
  // stack here, whatever NODE_ENV is: that is what error-YYYY-MM-DD.log is for.
  if (statusCode >= 500 || !err.isOperational) {
    logger.error(`${req.method} ${req.originalUrl} ${statusCode}: ${err.stack || err.message}`);
  }

  res.status(statusCode).send(response);
};
