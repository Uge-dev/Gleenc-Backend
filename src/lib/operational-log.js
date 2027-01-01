// Deliberately allow-list fields rather than attempting to redact arbitrary
// provider/database errors, messages, headers, tokens, paths or request bodies.
const knownCodes = new Set(["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN",
  "SQLITE_BUSY", "SQLITE_LOCKED", "23505", "23503", "40001", "40P01", "57014"]);
export function operationalErrorRecord(event, error, { status, requestId } = {}) {
  const record = { event: /^[a-z][a-z0-9-]{0,63}$/.test(event) ? event : "operation-failed",
    category: error?.name === "HttpError" ? "http" : error?.name === "ZodError" ? "validation" : "technical" };
  if (Number.isInteger(status) && status >= 400 && status <= 599) record.status = status;
  if (typeof requestId === "string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId))
    record.requestId = requestId;
  if (knownCodes.has(error?.code)) record.code = error.code;
  return record;
}
export function logOperationalError(event, error, context) {
  console.error(JSON.stringify(operationalErrorRecord(event, error, context)));
}
