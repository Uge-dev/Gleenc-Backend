import { logOperationalError } from "../lib/operational-log.js";
import { validationMessage, validationErrors } from "../lib/validation-message.js";
import { ZodError } from 'zod';
import multer from "multer";
import { HttpError } from "../lib/http-error.js";
import { safeErrorMessage, shouldLogTechnicalError } from "../lib/safe-error-message.js";
import { deleteUploadedFiles } from "./upload.js";

export function notFoundHandler(req, _res, next) {
  next(new HttpError(404, `Route not found: ${req.method} ${req.path}`));
}

export function errorHandler(error, req, res, _next) {
  const files = Array.isArray(req.files)
    ? req.files
    : Object.values(req.files || {}).flat();
  deleteUploadedFiles(files);

  if (error instanceof multer.MulterError) {
    const message =
      error.code === "LIMIT_FILE_SIZE"
        ? "One of the selected images is too large."
        : safeErrorMessage(error, {
            status: 422,
            fallback: "One of the selected files could not be uploaded. Please check the file and try again.",
          });
    res.status(422).json({
      success: false,
      message,
      code: error.code || "UPLOAD_ERROR",
      error: {
        message,
      },
    });
    return;
  }

  if (error instanceof ZodError) return res.status(422).json({ success: false, code: "VALIDATION_ERROR", message: validationMessage(error.issues[0] || {}), fieldErrors: validationErrors(error) });
  const proposedStatus = Number(error.status || error.statusCode || 500);
  const status = Number.isInteger(proposedStatus) && proposedStatus >= 400 && proposedStatus <= 599 ? proposedStatus : 500;

  if (shouldLogTechnicalError(error, status)) {
    logOperationalError("http-request-failed", error, { status, requestId: req.requestId });
  }

  const message = status === 401 && /\/auth\/login$/.test(req.originalUrl?.split("?")[0] || "")
    ? "The email or password is incorrect. Please check them and try again."
    : safeErrorMessage(error, { status });

  res.status(status).json({
    success: false,
    message,
    code: status >= 500 ? "SERVER_ERROR" : error instanceof HttpError && error.code ? error.code : "REQUEST_ERROR",
    error: {
      message,
      ...(status < 500 && error instanceof HttpError ? { details: error.details } : {}),
    },
  });
}
