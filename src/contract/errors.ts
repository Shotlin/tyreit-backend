/** Every error the API can return: code -> [HTTP status, meaning]. Clients switch on `code`, never on `message`. */
export const ERRORS = {
  VALIDATION: [400, 'The request body or query is not valid. `details` names the fields.'],
  UNAUTHENTICATED: [401, 'No valid access token. Refresh or log in again.'],
  FORBIDDEN: [403, 'The signed-in role may not do this.'],
  NOT_FOUND: [404, 'No such record, or it is not yours. Other people\'s records are reported as not found.'],
  CONFLICT: [409, 'The record changed or already exists.'],
  INVALID_STATE: [409, 'Not allowed in the current state of the order, task or record.'],
  IDEMPOTENCY_KEY_REQUIRED: [400, 'Send an Idempotency-Key header (a fresh UUID per user action, reused on retry).'],
  IDEMPOTENCY_MISMATCH: [422, 'This Idempotency-Key was already used with a different request.'],
  IDEMPOTENCY_IN_PROGRESS: [409, 'The same request is still being processed. Retry shortly.'],
  RATE_LIMITED: [429, 'Too many requests. Wait for Retry-After seconds.'],
  OTP_INVALID: [401, 'Wrong or expired code.'],
  OTP_LOCKED: [429, 'Too many wrong codes. Request a new one later.'],
  INVALID_CREDENTIALS: [401, 'Wrong phone, password or second-factor code.'],
  ACCOUNT_DISABLED: [403, 'This account is switched off.'],
  NOT_INVITED: [403, 'This phone has not been invited for this app.'],
  OUT_OF_STOCK: [409, 'Not enough stock. `details` lists the products.'],
  QUOTE_EXPIRED: [409, 'Prices are only held for a short time. Ask for a new quote.'],
  HOLD_EXPIRED: [409, 'The stock hold ran out before payment. Place the order again.'],
  STOCK_CONFIRMATION_PENDING: [409, 'The service partner has not confirmed stock yet. No payment is taken until then.'],
  NOT_SERVICEABLE: [422, 'We do not serve this location yet.'],
  PICKUP_OUT_OF_RANGE: [422, 'Pickup and drop is only offered within the set radius of a service partner.'],
  SLOT_UNAVAILABLE: [409, 'That time is full or closed.'],
  SLOT_TOO_SOON: [409, 'Same-day times must be at least the buffer (30 minutes) after payment.'],
  MAX_QUANTITY: [422, 'Too many of one item.'],
  PRICE_BELOW_FLOOR: [422, 'The price is below the minimum margin. Only the owner may override, with a reason.'],
  BRAND_LOCKED: [403, 'This brand assignment is locked. Only the owner may change it, with a reason.'],
  REASON_REQUIRED: [400, 'This override needs a written reason.'],
  APPROVAL_REQUIRED: [403, 'The amount is above your approval limit. The owner must approve.'],
  CONDITION_DISABLED: [403, 'This tyre condition category is not released yet.'],
  SIGNATURE_INVALID: [401, 'Webhook or file link signature is wrong or expired.'],
  PAYMENT_PROVIDER: [502, 'The payment provider did not answer. Safe to retry with the same Idempotency-Key.'],
  STOCK_CHANGED: [409, 'The count changed since you read it. details has the current onHand and version.'],
  UNAVAILABLE: [503, 'The service cannot reach its database just now. Wait for Retry-After seconds and retry, with the same Idempotency-Key.'],
  INTERNAL: [500, 'Unexpected error. Quote `requestId` to support.'],
} as const satisfies Record<string, readonly [number, string]>;

export type ErrorCode = keyof typeof ERRORS;

export class AppError extends Error {
  code: ErrorCode;
  details?: unknown;
  constructor(code: ErrorCode, message?: string, details?: unknown) {
    super(message ?? ERRORS[code][1]);
    this.code = code;
    this.details = details;
  }
  get status(): number {
    return ERRORS[this.code][0];
  }
}
