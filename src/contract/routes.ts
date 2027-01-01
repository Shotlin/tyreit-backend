// Every endpoint of contract v1. The server validates against these, filters responses with them,
// and contract/openapi.json is generated from them, so the document cannot drift from the code.
import { AUDIENCES, CHANGE_STATUSES, CHANGE_TYPES, CONDITIONS, EXCEPTION_KINDS, JOB_STATUSES, LANGS, OFFER_STATUSES, ORDER_STATUSES, PARTNER_STATUSES, PRODUCT_TYPES, SEGMENTS, SERVICE_TYPES, SUBORDER_STATUSES, TASK_STATUSES, TASK_TYPES, TICKET_STATUSES, TICKET_TOPICS, COUPON_KINDS, LEDGER_ACCOUNTS, PRIORITIES, RETURN_CONDITIONS, SEVERITIES, ROLES, type Role, PLATFORMS, STOCK_REASONS, PAYOUT_HOLDS, WARRANTY_DAMAGE, WARRANTY_STATUSES } from './enums.ts';
import * as M from './models.ts';
import { Bool, Day, Id, Int, items, json, Lat, Lng, list, nullable, Num, obj, ok, oneOf, opt, page, pageQuery, Paise, Phone, range, S, text, Time, type TSchema } from './schema.ts';

export type Auth = 'public' | 'optional' | readonly Role[];
export interface Route {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  auth: Auth;
  summary: string;
  query?: Record<string, TSchema>;
  body?: Record<string, TSchema>;
  response: TSchema;
  /** Needs an Idempotency-Key header. */
  idem?: boolean;
  /** Body is raw bytes, not JSON. */
  raw?: boolean;
}

const C: readonly Role[] = ['customer'];
const D: readonly Role[] = ['dealer'];
/** Work at the shop: the dealer and the helpers they added. Helpers get null for all money. */
const H: readonly Role[] = ['dealer', 'helper'];
const OWNER: readonly Role[] = ['owner'];
const OPS: readonly Role[] = ['owner', 'ops'];
const MONEY: readonly Role[] = ['owner', 'accounts'];
const STAFF: readonly Role[] = ['owner', 'ops', 'accounts'];
const DRIVER: readonly Role[] = ['driver', 'owner', 'ops'];
const ANYONE: readonly Role[] = ['customer', 'dealer', 'helper', 'owner', 'ops', 'accounts', 'driver', 'technician'];
const WORKSHOP: readonly Role[] = ['owner', 'ops', 'technician'];

const r = <R extends Route>(x: R) => x;
const get = <Res extends TSchema>(path: string, auth: Auth, summary: string, response: Res, query?: Record<string, TSchema>) => r({ method: 'GET', path, auth, summary, response, query });
const post = (path: string, auth: Auth, summary: string, body: Record<string, TSchema>, response: TSchema, more: Partial<Route> = {}) => r({ method: 'POST', path, auth, summary, body, response, ...more });
const patch = (path: string, auth: Auth, summary: string, body: Record<string, TSchema>, response: TSchema) => r({ method: 'PATCH', path, auth, summary, body, response });
const put = (path: string, auth: Auth, summary: string, body: Record<string, TSchema>, response: TSchema) => r({ method: 'PUT', path, auth, summary, body, response });
const del = (path: string, auth: Auth, summary: string, response: TSchema = ok) => r({ method: 'DELETE', path, auth, summary, response });

const location = { lat: opt(Lat), lng: opt(Lng), localityId: opt(S), addressId: opt(Id) };
const helper = obj({ name: text(80, 1), phone: Phone });
const lineInput = list(obj({ productId: Id, qty: range(1, 50) }), 20);
const fileIds = list(Id, 10);
const reason = text(500, 3);

export const routes = {
  // ---------------------------------------------------------------- public
  config: get('/v1/config', 'public', 'Fees, limits and switches. Never hard-code these in an app.', obj({
    currency: S, supportPhone: S, whatsappNumber: S, pickupFeePaise: Paise, pickupRadiusKm: Num, deliveryMinPerTyrePaise: Paise,
    holdMinutes: Int, quoteMinutes: Int, maxQtyPerItem: Int, maxQtyBySegment: json, deliverySlabs: list(obj({ uptoKm: Num, perTyrePaise: Paise })), sameDayBufferMinutes: Int, segments: list(oneOf(SEGMENTS)),
    conditions: list(oneOf(CONDITIONS)), vehicleYearMin: Int, vehicleYearMax: Int, returnPolicy: S, exchangePolicy: S,
    extras: list(M.Extra), banners: list(obj({ title: S, body: S, link: nullable(S) })), grievanceContact: S,
    vendorApp: obj({ minVersion: S, latestVersion: S, updateUrl: nullable(S) }),
  })),
  brands: get('/v1/brands', 'public', 'Active brands, in display order (MRF first).', items(M.Brand)),
  products: get('/v1/products', 'optional', 'Search and filter the catalogue. `fit` is filled when vehicleId or variantId is given.', page(M.Product), {
    ...pageQuery, q: opt(text(80)), segment: opt(oneOf(SEGMENTS)), type: opt(oneOf(PRODUCT_TYPES)), condition: opt(oneOf(CONDITIONS)),
    brandId: opt(S), size: opt(text(30)), variantId: opt(S), vehicleId: opt(Id), inStock: opt(Bool),
    sort: opt(oneOf(['recommended', 'price_asc', 'price_desc'])),
  }),
  product: get('/v1/products/:id', 'optional', 'One product.', M.Product, { variantId: opt(S), vehicleId: opt(Id) }),
  compare: get('/v1/compare', 'optional', 'Up to four products side by side.', items(M.Product), { ids: text(200, 36), variantId: opt(S) }),
  vehicles: get('/v1/vehicles', 'public', 'Vehicle models and their listed tyre sizes.', items(M.Vehicle), { segment: opt(oneOf(SEGMENTS)), q: opt(text(40)) }),
  localities: get('/v1/localities', 'public', 'Served localities, nearest first when lat/lng are given.', items(M.Locality), { q: opt(text(60)), lat: opt(Lat), lng: opt(Lng) }),
  locationResolve: post('/v1/location/resolve', 'public', 'Check a location from GPS, or from a map link / coordinates the customer pasted or shared on WhatsApp.', { lat: opt(Lat), lng: opt(Lng), text: opt(text(500)) }, M.LocationCheck),
  servicePartners: get('/v1/service-partners', 'public', 'Active service partners (contact details only), nearest first when lat/lng are given.', items(M.ServicePartner), { lat: opt(Lat), lng: opt(Lng) }),
  slots: get('/v1/slots', 'optional', 'Times for a service on a day, at the partner that would serve this location.', items(M.Slot), { service: oneOf(SERVICE_TYPES), date: Day, ...location }),

  // ---------------------------------------------------------------- auth
  otpRequest: post('/v1/auth/otp/request', 'public', 'Send a login code. `devCode` is present only with the development SMS provider.', { phone: Phone, audience: oneOf(AUDIENCES) }, obj({ requestId: Id, expiresInSec: Int, devCode: opt(S) })),
  otpVerify: post('/v1/auth/otp/verify', 'public', 'Exchange a code for tokens. `partner` works only for invited dealer phones; `staff` only for drivers and technicians.', { requestId: Id, code: text(8, 4), name: opt(text(80)), acceptPrivacy: opt(Bool), lang: opt(oneOf(LANGS)), device: opt(text(80)) }, M.Tokens),
  staffLogin: post('/v1/auth/staff/login', 'public', 'Dashboard step 1: phone and password. The test server answers with \`session\` and needs no step 2.', { phone: Phone, password: text(200, 8) }, obj({ challengeId: Id, expiresInSec: Int, devCode: opt(S), session: opt(M.Tokens) })),
  staffMfa: post('/v1/auth/staff/mfa', 'public', 'Dashboard step 2: authenticator code.', { challengeId: Id, code: text(8, 6) }, M.Tokens),
  refresh: post('/v1/auth/refresh', 'public', 'New tokens. The refresh token is single use; reuse ends the session.', { refreshToken: text(200, 20) }, M.Tokens),
  logout: post('/v1/auth/logout', ANYONE, 'End this session.', {}, ok),
  me: get('/v1/auth/me', ANYONE, 'The signed-in user.', M.User),

  // ---------------------------------------------------------------- customer account
  profile: get('/v1/me', C, 'Profile and notification consent.', obj({ user: M.User, email: nullable(S), gstin: nullable(S), consent: obj({ push: Bool, whatsapp: Bool, sms: Bool, marketing: Bool }), firstFittingFree: Bool })),
  profileUpdate: patch('/v1/me', C, 'Change profile or consent.', { name: opt(text(80, 1)), email: opt(text(120)), lang: opt(oneOf(LANGS)), push: opt(Bool), whatsapp: opt(Bool), sms: opt(Bool), marketing: opt(Bool), gstin: opt(text(20)) }, ok),
  accountDelete: del('/v1/me', C, 'Erase personal data. Orders and invoices are kept as the law requires.'),
  accountExport: get('/v1/me/export', C, 'Everything held about this customer.', obj({ data: json })),
  addresses: get('/v1/me/addresses', C, 'Address book.', items(M.Address)),
  addressAdd: post('/v1/me/addresses', C, 'Add an address.', M.AddressInput, M.Address),
  addressUpdate: put('/v1/me/addresses/:id', C, 'Replace an address.', M.AddressInput, M.Address),
  addressDelete: del('/v1/me/addresses/:id', C, 'Remove an address.'),
  garage: get('/v1/me/vehicles', C, 'My vehicles.', items(M.CustomerVehicle)),
  garageAdd: post('/v1/me/vehicles', C, 'Add a vehicle. Year may go back 15 years.', { variantId: opt(S), label: opt(text(60)), segment: opt(oneOf(SEGMENTS)), size: opt(text(30)), year: Int, plate: opt(text(16)), odometerKm: opt(range(0, 3000000)) }, M.CustomerVehicle),
  garageUpdate: patch('/v1/me/vehicles/:id', C, 'Change plate or odometer.', { plate: opt(text(16)), odometerKm: opt(range(0, 3000000)) }, M.CustomerVehicle),
  garageDelete: del('/v1/me/vehicles/:id', C, 'Remove a vehicle.'),
  cart: get('/v1/me/cart', C, 'Server cart with current prices and warnings.', M.Cart, { vehicleId: opt(Id) }),
  cartSet: put('/v1/me/cart/items/:productId', C, 'Set a quantity. 0 removes.', { qty: range(0, 50) }, M.Cart),
  cartClear: del('/v1/me/cart', C, 'Empty the cart.'),
  wishlist: get('/v1/me/wishlist', C, 'Saved products.', items(M.Product)),
  wishAdd: put('/v1/me/wishlist/:productId', C, 'Save a product.', {}, ok),
  wishRemove: del('/v1/me/wishlist/:productId', C, 'Remove a saved product.'),
  stockAlert: put('/v1/me/stock-alerts/:productId', C, 'Tell me when this is in stock.', {}, ok),
  checks: get('/v1/me/checks', C, 'Tyre self-checks.', items(M.TyreCheck)),
  checkAdd: post('/v1/me/checks', C, 'Record a self-check.', { vehicleId: opt(Id), depthsMm: list({ type: 'number', minimum: 0, maximum: 40 } as any, 24), dot: opt(text(4)) }, M.TyreCheck),
  reminders: get('/v1/me/reminders', C, 'Opted-in reminders.', items(obj({ code: S, since: Time }))),
  reminderSet: put('/v1/me/reminders/:code', C, 'Switch a reminder on, off, or mark it done.', { on: Bool }, ok),
  warranties: get('/v1/me/warranties', C, 'Warranty cards for delivered or fitted items.', items(obj({ orderId: Id, orderNumber: S, productId: Id, name: S, brandName: S, qty: Int, from: Day, until: Day }))),
  referral: get('/v1/me/referral', C, 'My referral code.', obj({ code: S })),

  // ---------------------------------------------------------------- buying
  quoteCreate: post('/v1/quotes', C, 'Server-priced quote for the cart (or `items`). Freezes prices until expiresAt.', {
    items: opt(lineInput), service: oneOf(SERVICE_TYPES), ...location, date: Day, slot: text(12, 2), extras: opt(list(S, 10)), vehicleId: opt(Id), couponCode: opt(text(30, 3)),
  }, M.Quote),
  orderCreate: post('/v1/orders', C, 'Place a quoted order and hold the stock. No money moves yet.', { quoteId: Id, acceptPolicies: Bool, helper: opt(helper), locationNote: opt(text(200)) }, M.Order, { idem: true }),
  orders: get('/v1/orders', C, 'My orders, newest first.', page(M.OrderSummary), { ...pageQuery }),
  order: get('/v1/orders/:id', C, 'One order with timeline and what may be done next.', M.Order),
  payStart: post('/v1/orders/:id/payment', C, 'Create the provider payment for whatever is due.', { method: oneOf(['upi', 'card', 'netbanking']) }, M.PaymentStart, { idem: true }),
  payStatus: get('/v1/orders/:id/payment', C, 'Result comes from the provider webhook, never from the client.', obj({ paymentStatus: S, orderStatus: S, duePaise: Paise })),
  orderCancel: post('/v1/orders/:id/cancel', C, 'Cancel the order, or one part of it. Refunds follow automatically.', { reason: text(300), subOrderId: opt(Id) }, M.Order, { idem: true }),
  modifyPreview: post('/v1/orders/:id/modifications', C, 'Price a change to an order. Nothing changes yet.', {
    items: opt(lineInput), service: opt(oneOf(SERVICE_TYPES)), addressId: opt(Id), date: opt(Day), slot: opt(text(12, 2)), extras: opt(list(S, 10)),
  }, M.ModifyPreview),
  modifyConfirm: post('/v1/orders/:id/modifications/:modificationId/confirm', C, 'Apply a change. If money is due, pay it with POST /payment; the change applies when paid.', {}, obj({ applied: Bool, duePaise: Paise, order: M.Order }), { idem: true }),
  changeRequest: post('/v1/orders/:id/change-requests', C, 'Return, replacement or size exchange after handover. No fee; a size change pays or refunds the difference.', { type: oneOf(CHANGE_TYPES), lineId: Id, newProductId: opt(Id), reason, fileIds: opt(fileIds) }, M.ChangeRequest, { idem: true }),
  changeRequests: get('/v1/orders/:id/change-requests', C, 'Requests on this order.', items(M.ChangeRequest)),
  approval: post('/v1/orders/:id/approvals/:lineId', C, 'Approve or decline extra workshop work.', { approve: Bool }, ok),
  invoices: get('/v1/orders/:id/invoices', C, 'Invoices with short-lived download links.', items(M.Invoice)),
  review: post('/v1/orders/:id/review', C, 'Rate a completed order.', { rating: range(1, 5), comment: opt(text(500)) }, ok),
  visits: get('/v1/visits', C, 'Service-only bookings.', items(M.Visit)),
  visitAdd: post('/v1/visits', C, 'Book a service without buying tyres.', { services: list(S, 10), date: Day, slot: text(12, 2), vehicleId: opt(Id), ...location }, M.Visit, { idem: true }),
  visitCancel: post('/v1/visits/:id/cancel', C, 'Cancel a booking.', {}, ok),
  tickets: get('/v1/tickets', ['customer', 'dealer'], 'My support tickets.', items(M.Ticket)),
  ticketAdd: post('/v1/tickets', ['customer', 'dealer'], 'Open a ticket.', { topic: oneOf(TICKET_TOPICS), orderId: opt(Id), message: text(2000, 3), fileIds: opt(fileIds) }, M.Ticket),
  ticket: get('/v1/tickets/:id', ['customer', 'dealer'], 'One ticket.', M.Ticket),
  ticketReply: post('/v1/tickets/:id/messages', ['customer', 'dealer'], 'Add a message.', { message: text(2000, 1) }, M.Ticket),

  // ---------------------------------------------------------------- files and payment provider
  fileUpload: post('/v1/files', ANYONE, 'Upload one file as the raw request body (PDF, JPEG, PNG; 8 MB).', {}, obj({ fileId: Id }), { raw: true, query: { purpose: oneOf(['invoice', 'kyc', 'proof', 'claim', 'product']) } }),
  fileGet: get('/v1/files/:id', 'public', 'Download through a signed, short-lived link.', json, { exp: Int, sig: S }),
  paymentWebhook: post('/v1/webhooks/payments', 'public', 'Payment provider only. Signed; replays are ignored.', {}, ok, { raw: true }),
  devPay: post('/v1/dev/payments/:providerOrderId/complete', 'public', 'Development only: pretend the customer paid. Sends a signed webhook to this server.', { outcome: oneOf(['success', 'failed']) }, ok),

  // ---------------------------------------------------------------- partner (vendor app)
  pProfile: get('/v1/partner/me', H, 'Own business record.', M.PartnerProfile),
  pToday: get('/v1/partner/today', H, 'What needs doing now.', obj({ toAccept: Int, toConfirmStock: Int, toPrepare: Int, ready: Int, invoicesDue: Int, staleStock: Int, pendingSettlementPaise: nullable(Paise), jobsToday: Int, orders: list(M.PartnerOrder) })),
  pOrders: get('/v1/partner/orders', H, 'Orders assigned to this partner.', page(M.PartnerOrder), { ...pageQuery, status: opt(oneOf(SUBORDER_STATUSES)) }),
  pOrder: get('/v1/partner/orders/:id', H, 'One assigned order. `id` is the part (sub-order) id.', M.PartnerOrder),
  pConfirmStock: post('/v1/partner/orders/:id/confirm-stock', H, 'Answer a stock check before the customer pays.', { available: Bool, reason: opt(text(300)) }, M.PartnerOrder, { idem: true }),
  pAccept: post('/v1/partner/orders/:id/accept', H, 'Accept a paid order.', {}, M.PartnerOrder, { idem: true }),
  pReject: post('/v1/partner/orders/:id/reject', H, 'Reject with a reason. Goes to the operations queue.', { reason }, M.PartnerOrder, { idem: true }),
  pReady: post('/v1/partner/orders/:id/ready', H, 'Tyres are ready. Attach a photo and the DOT week codes where possible.', { fileIds: opt(fileIds), dotCodes: opt(list(text(20), 50)) }, M.PartnerOrder, { idem: true }),
  pDispatch: post('/v1/partner/orders/:id/dispatch', H, 'Handed to a runner (needs the runner\'s 4-digit code when collectCodeRequired) or sent out.', { otp: opt(text(8, 4)), fileIds: opt(fileIds), serials: opt(list(text(40), 50)) }, M.PartnerOrder, { idem: true }),
  pHandover: post('/v1/partner/orders/:id/handover', H, 'Handed to the customer. Needs the customer\'s code.', { otp: text(8, 4), fileIds: opt(fileIds), serials: opt(list(text(40), 50)) }, M.PartnerOrder, { idem: true }),
  pInvoice: post('/v1/partner/orders/:id/invoice', D, 'Attach the seller\'s own tax invoice for the full customer price.', { fileId: Id, invoiceNumber: text(40, 1), amountPaise: Paise }, M.PartnerOrder, { idem: true }),
  pStock: get('/v1/partner/stock', H, 'Own stock. Retail selling price is not editable here.', page(M.StockItem), { ...pageQuery, q: opt(text(60)) }),
  pStockUpdate: patch('/v1/partner/stock/:offerId', H, 'Full count and price choices. Send `version` with a count: STOCK_CHANGED means someone changed it since.', { version: opt(Int), onHand: opt(range(0, 100000)), damaged: opt(range(0, 100000)), sellAtMrp: opt(Bool), proposedNetPricePaise: opt({ type: 'integer', minimum: 100 } as any) }, M.StockItem),
  pStockAdjust: post('/v1/partner/stock/:offerId/adjust', H, 'Change the count by +/- n. Safe to queue offline and repeat with the same Idempotency-Key.', { delta: range(-100000, 100000), damagedDelta: opt(range(-100000, 100000)), reason: oneOf(STOCK_REASONS), note: opt(text(200)) }, M.StockItem, { idem: true }),
  pStockConfirm: post('/v1/partner/stock/:offerId/confirm', H, 'The quantity is still correct. Refreshes the stock time.', {}, M.StockItem),
  pEvents: get('/v1/partner/events', H, 'What changed: new, modified and cancelled orders, stock checks, payouts. Poll with the returned cursor; newest last.', page(M.PartnerEvent), { ...pageQuery }),
  pEventAck: post('/v1/partner/events/:id/ack', H, 'Acknowledge a change or cancellation.', {}, ok),
  pDeviceAdd: post('/v1/partner/devices', H, 'Register this phone for order alerts. Call after every sign-in and when the push token changes.', { token: text(4096, 8), platform: oneOf(PLATFORMS), appVersion: opt(text(30)), model: opt(text(80)) }, obj({ delivery: oneOf(['live', 'simulated', 'off']) })),
  pDeviceRemove: post('/v1/partner/devices/remove', H, 'Stop alerts to this phone. Call before sign-out.', { token: text(4096, 8) }, ok),
  pDeviceTest: post('/v1/partner/devices/test', H, 'Ring this partner\'s own phones once, to check the setup.', {}, obj({ delivery: oneOf(['live', 'simulated', 'off']), sent: Int })),
  pRinging: get('/v1/partner/ringing', H, 'What is waiting for an answer right now. Use after opening from an alert or a restart.', items(M.RingingItem)),
  pSync: get('/v1/partner/sync', H, 'One small call for everything that changed since the cursor.', M.PartnerSync, { since: opt(text(200)) }),
  pAvailability: get('/v1/partner/availability', H, 'Open or closed now, weekly hours and holidays.', M.ShopAvailability),
  pPause: put('/v1/partner/availability/pause', D, 'Close until a time (reopens by itself), or null to reopen now. Orders already accepted stay.', { until: nullable(Time) }, M.ShopAvailability),
  pWeek: put('/v1/partner/availability/week', D, 'Weekly opening hours, all seven days. day 0 is Sunday.', { days: list(M.WeekDay, 7) }, M.ShopAvailability),
  pHolidays: put('/v1/partner/availability/holidays', D, 'Planned days off from today onwards. Replaces the list.', { holidays: list(obj({ date: Day, note: opt(text(100)) }), 100) }, M.ShopAvailability),
  pJobs: get('/v1/partner/jobs', H, 'Fitting and visit bookings at this shop. Without dates: everything unfinished and today.', items(M.PartnerJob), { from: opt(Day), to: opt(Day) }),
  pJob: get('/v1/partner/jobs/:id', H, 'One booking at this shop.', M.PartnerJob),
  pJobUpdate: patch('/v1/partner/jobs/:id', H, 'Move the job on. Finishing needs the customer\'s code when needsCustomerCode is true.', { status: opt(oneOf(['checked_in', 'in_progress', 'completed'])), fitmentVerified: opt(Bool), odometerKm: opt(range(0, 3000000)), notes: opt(text(1000)), refusedFitmentReason: opt(text(300, 3)), otp: opt(text(8, 4)) }, M.PartnerJob),
  pProfileChange: post('/v1/partner/profile-change-requests', D, 'Ask the owner to change business details. Opens a ticket.', { message: text(2000, 3) }, M.Ticket),
  pStatement: get('/v1/partner/statement', D, 'CSV statement of own payouts.', json, { from: Day, to: Day }),
  pStockBulk: post('/v1/partner/stock/bulk', H, 'Bulk quantity update by SKU. A row with a stale `version` is left alone and listed in errors.', { rows: list(obj({ sku: text(60, 1), onHand: range(0, 100000), version: opt(Int) }), 2000) }, obj({ updated: Int, errors: list(obj({ row: Int, sku: S, message: S })) })),
  pCatalog: get('/v1/partner/catalog', D, 'Master products of the assigned brands, to add an offer.', items(obj({ productId: Id, sku: S, name: S, size: S, brandName: S, mrpPaise: Paise, type: oneOf(PRODUCT_TYPES), condition: oneOf(CONDITIONS), offered: Bool })), { q: opt(text(60)) }),
  pChanges: get('/v1/partner/change-requests', H, 'Returns, replacements and exchanges on own items.', items(M.PartnerChange), { status: opt(oneOf(CHANGE_STATUSES)) }),
  pChangeReceived: post('/v1/partner/change-requests/:id/received', H, 'Record the old tyre that came back, and its condition. Only once the request is approved.', { condition: oneOf(RETURN_CONDITIONS), notes: opt(text(500)), fileIds: opt(fileIds) }, M.PartnerChange, { idem: true }),
  pOfferAdd: post('/v1/partner/offers', D, 'Offer a product. Waits for owner approval.', { productId: Id, netPricePaise: { type: 'integer', minimum: 100 } as any, onHand: range(0, 100000), retreader: opt(text(120)), inspectionNote: opt(text(1000)), treadDepthMm: opt({ type: 'number', minimum: 0, maximum: 200 } as any), manufactured: opt(text(10)) }, M.StockItem),
  pMoney: get('/v1/partner/money', D, 'What is coming, on which day, and what is held.', M.PartnerMoney),
  pBillSetup: get('/v1/partner/bill-setup', D, 'What your generated bills will carry.', M.BillSetup),
  pBillSetupSet: put('/v1/partner/bill-setup', D, 'Set up your bills once. Images are JPEG files uploaded with purpose=invoice.', { tradeName: opt(text(120)), address: opt(text(300, 5)), gstin: opt(text(15, 15)), prefix: { type: 'string', pattern: '^[A-Za-z0-9-]{1,4}$' } as any, startNumber: opt(range(1, 90000)), terms: opt(text(300)), signatureFileId: opt(nullable(Id)), stampFileId: opt(nullable(Id)), eInvoiceApplies: Bool, compositionScheme: Bool }, M.BillSetup),
  pBill: get('/v1/partner/orders/:id/bill', H, 'The bill for your part of an order: what it will say, or what was issued.', M.PartnerBill),
  pBillDraft: get('/v1/partner/orders/:id/bill/draft', D, 'The same as a PDF marked DRAFT, to check before issuing.', json),
  pBillIssue: post('/v1/partner/orders/:id/bill', H, 'Give it the next number, make the PDF and attach it to the order. It cannot be edited afterwards.', { buyerName: opt(text(100, 2)), buyerAddress: opt(text(300, 5)) }, M.PartnerBill, { idem: true }),
  pAcceptPartial: post('/v1/partner/orders/:id/accept-partial', H, '"I have 2 of the 4." Accept what you have; the rest goes back to the office and the customer is told. Say for every line how many you have.', { lines: list(obj({ lineId: Id, have: range(0, 1000) }), 50), reason: opt(text(300)) }, M.PartnerOrder, { idem: true }),
  pHelpers: get('/v1/partner/helpers', D, 'Who can sign in to this shop.', items(M.Helper)),
  pHelperAdd: post('/v1/partner/helpers', D, 'Add a helper. They sign in with this number like you do.', { name: text(80, 2), phone: Phone }, M.Helper, { idem: true }),
  pHelperRemove: post('/v1/partner/helpers/:id/remove', D, 'Remove a helper. They are signed out at once.', {}, ok),
  pCounterSale: post('/v1/partner/counter-sales', H, 'A walk-in sale: takes the tyres off your stock at once. Safe to queue offline and repeat with the same Idempotency-Key.', { items: list(obj({ offerId: Id, qty: range(1, 500) }), 20), note: opt(text(200)) }, M.CounterSale, { idem: true }),
  pCounterSales: get('/v1/partner/counter-sales', H, 'Walk-in sales of one day (today unless given).', items(M.CounterSale), { day: opt(Day) }),
  pCounterSaleUndo: post('/v1/partner/counter-sales/:id/undo', H, 'Put the tyres back. Within 24 hours.', {}, M.CounterSale, { idem: true }),
  pBarcode: get('/v1/partner/barcodes/:code', H, 'Which of your items carries this barcode. NOT_FOUND if not learnt yet.', M.StockItem),
  pBarcodeSet: put('/v1/partner/barcodes/:code', H, 'Remember a barcode for an item, after the first scan.', { offerId: Id }, M.StockItem),
  pInsights: get('/v1/partner/insights', H, 'This shop\'s own numbers: what sells, what is running out, what was asked for, how fast orders are answered.', M.ShopInsights, { days: opt(range(7, 90)) }),
  pAlerts: get('/v1/partner/alerts', D, 'WhatsApp alert choices.', M.AlertSettings),
  pAlertsSet: put('/v1/partner/alerts', D, 'Turn WhatsApp alerts on or off. Turning them on is the dealer\'s consent to receive them.', { whatsapp: Bool, number: opt(Phone) }, M.AlertSettings),
  pAlertsTest: post('/v1/partner/alerts/test', D, 'Send one test message.', {}, obj({ delivery: oneOf(['live', 'simulated', 'off']), status: oneOf(['sent', 'failed']) })),
  pWarrantyClaims: get('/v1/partner/warranty-claims', H, 'Own warranty claims, newest first.', items(M.WarrantyClaim), { status: opt(oneOf(WARRANTY_STATUSES)) }),
  pWarrantyClaim: get('/v1/partner/warranty-claims/:id', H, 'One claim.', M.WarrantyClaim),
  pWarrantyAdd: post('/v1/partner/warranty-claims', H, 'Send a claim to the office with photos (upload with purpose=claim).', { tyreName: text(120, 2), size: opt(text(40)), weekCode: opt({ type: 'string', pattern: '^(0[1-9]|[1-4]\\d|5[0-3])\\d\\d$' } as any), serial: opt(text(40)), damage: oneOf(WARRANTY_DAMAGE), notes: opt(text(1000)), orderNumber: opt(text(40)), customerName: opt(text(80)), customerPhone: opt(Phone), fileIds: list(Id, 6) }, M.WarrantyClaim, { idem: true }),
  pWarrantyPhotos: post('/v1/partner/warranty-claims/:id/photos', H, 'Add photos the office asked for.', { fileIds: list(Id, 6) }, M.WarrantyClaim),
  aWarrantyClaims: get('/v1/admin/warranty-claims', OPS, 'Warranty claims from dealers.', items(M.AdminWarrantyClaim), { status: opt(oneOf(WARRANTY_STATUSES)) }),
  aWarrantyUpdate: post('/v1/admin/warranty-claims/:id/status', OPS, 'Move a claim on. The dealer is told. A note is needed to reject.', { status: oneOf(WARRANTY_STATUSES), note: opt(text(500)) }, M.AdminWarrantyClaim),
  pSettlements: get('/v1/partner/settlements', D, 'Own payouts.', page(M.Settlement), { ...pageQuery }),

  // ---------------------------------------------------------------- staff (dashboard)
  aOverview: get('/v1/admin/overview', STAFF, 'Today at a glance.', M.Overview),
  aPartners: get('/v1/admin/partners', STAFF, 'Service partners.', items(M.Partner), { status: opt(oneOf(PARTNER_STATUSES)) }),
  aPartner: get('/v1/admin/partners/:id', STAFF, 'One partner.', M.Partner),
  aPartnerAdd: post('/v1/admin/partners', OPS, 'Onboard a new service partner (starts as draft).', M.PartnerInput, M.Partner),
  aPartnerUpdate: patch('/v1/admin/partners/:id', OPS, 'Edit a partner.', Object.fromEntries(Object.entries(M.PartnerInput).map(([k, v]) => [k, opt(v as TSchema)])), M.Partner),
  aPartnerDoc: post('/v1/admin/partners/:id/documents', OPS, 'Attach a KYC or authorisation document.', { fileId: Id, kind: text(40, 2) }, M.Partner),
  aPartnerStatus: post('/v1/admin/partners/:id/status', OWNER, 'Approve, suspend or return to draft.', { status: oneOf(PARTNER_STATUSES), reason: opt(reason) }, M.Partner),
  aPartnerUser: post('/v1/admin/partners/:id/users', OPS, 'Invite a phone to the vendor app.', { phone: Phone, name: text(80, 1) }, M.Partner),
  aPartnerUserOff: del('/v1/admin/partners/:id/users/:userId', OPS, 'Remove a person\'s access.'),
  aAssignments: get('/v1/admin/assignments', STAFF, 'Which partner supplies each brand.', items(M.Assignment), { history: opt(Bool) }),
  aAssign: put('/v1/admin/assignments', OPS, 'Set the primary partner for a brand in a city. Locked brands need the owner and a reason.', { brandId: S, city: text(40, 2), partnerId: Id, locked: opt(Bool), reason: opt(reason) }, M.Assignment),
  aBrandAdd: post('/v1/admin/brands', OWNER, 'Add or edit a brand.', { id: { type: 'string', pattern: '^[a-z0-9-]{2,30}$' } as any, name: text(60, 1), tagline: opt(text(120)), sortRank: opt(Int), active: opt(Bool) }, M.Brand),
  aProducts: get('/v1/admin/products', STAFF, 'Master catalogue.', page(M.AdminProduct), { ...pageQuery, q: opt(text(60)), segment: opt(oneOf(SEGMENTS)), brandId: opt(S) }),
  aProductAdd: post('/v1/admin/products', OPS, 'Create or update a product by SKU.', {
    sku: text(60, 2), brandId: S, name: text(100, 1), pattern: opt(text(100)), type: opt(oneOf(PRODUCT_TYPES)), condition: opt(oneOf(CONDITIONS)),
    segment: oneOf(SEGMENTS), size: text(30, 2), construction: opt(oneOf(['radial', 'bias'])), loadIndex: opt(text(12)), speedRating: opt(text(6)),
    tubeType: opt(oneOf(['tube', 'tubeless'])), use: opt(text(40)), warrantyMonths: opt(range(0, 120)), warrantyTerms: opt(text(1000)), origin: opt(text(60)),
    description: opt(text(1000)), imageKey: opt(text(100)), mrpPaise: { type: 'integer', minimum: 100 } as any, active: opt(Bool),
  }, M.AdminProduct),
  aProductImport: post('/v1/admin/products/import', OPS, 'CSV import. dryRun validates and previews without saving.', { csv: text(2_000_000, 10), dryRun: Bool }, obj({ valid: Int, created: Int, updated: Int, errors: list(obj({ row: Int, message: S })) })),
  aOffers: get('/v1/admin/offers', STAFF, 'Inventory across all partners, with net, retail and margin.', page(M.AdminOffer), { ...pageQuery, q: opt(text(60)), partnerId: opt(Id), status: opt(oneOf(OFFER_STATUSES)) }),
  aOfferUpdate: patch('/v1/admin/offers/:id', OWNER, 'Approve, pause, set net, override price or MRP choice.', { status: opt(oneOf(OFFER_STATUSES)), netPricePaise: opt({ type: 'integer', minimum: 100 } as any), overridePaise: opt(nullable(Paise)), sellAtMrp: opt(Bool), reason: opt(reason) }, M.AdminOffer),
  aRules: get('/v1/admin/price-rules', STAFF, 'Markup rules.', items(M.PriceRule)),
  aRuleAdd: post('/v1/admin/price-rules', OPS, 'Add a rule. Operations only propose it; it applies once the owner approves, from effectiveFrom. SKU beats brand price-band beats brand beats global. percent is in basis points (825 = 8.25%); fixed is paise.', { scope: oneOf(['sku', 'brand_band', 'brand', 'global']), brandId: opt(S), productId: opt(Id), minNetPaise: opt(Paise), maxNetPaise: opt(Paise), mode: oneOf(['percent', 'fixed']), value: range(0, 100_000_000), effectiveFrom: opt(Time) }, obj({ rule: M.PriceRule, repriced: Int })),
  aRuleOff: del('/v1/admin/price-rules/:id', OWNER, 'Retire a rule.', obj({ repriced: Int })),
  aRulePreview: post('/v1/admin/price-rules/preview', STAFF, 'What a rule would do, without saving.', { scope: oneOf(['sku', 'brand_band', 'brand', 'global']), brandId: opt(S), productId: opt(Id), minNetPaise: opt(Paise), maxNetPaise: opt(Paise), mode: oneOf(['percent', 'fixed']), value: range(0, 100_000_000) }, obj({ affected: Int, sample: list(obj({ sku: S, netPaise: Paise, oldPricePaise: nullable(Paise), newPricePaise: nullable(Paise) })) })),
  aSettings: get('/v1/admin/settings', STAFF, 'All business settings.', items(obj({ key: S, value: json, updatedAt: Time }))),
  aSettingSet: put('/v1/admin/settings/:key', OWNER, 'Change a setting.', { value: json, reason: opt(reason) }, ok),
  aLocalities: get('/v1/admin/localities', STAFF, 'Served localities.', items(obj({ id: S, city: S, name: S, pin: S, lat: Lat, lng: Lng, active: Bool }))),
  aLocalitySet: put('/v1/admin/localities/:id', OPS, 'Add or edit a locality.', { city: text(40, 2), name: text(80, 2), pin: { type: 'string', pattern: '^\\d{6}$' } as any, lat: Lat, lng: Lng, active: opt(Bool) }, ok),
  aOrders: get('/v1/admin/orders', STAFF, 'Every order.', page(M.AdminOrder), { ...pageQuery, status: opt(oneOf(ORDER_STATUSES)), attention: opt(Bool), q: opt(text(40)) }),
  aOrder: get('/v1/admin/orders/:id', STAFF, 'One order in full.', M.AdminOrder),
  aReassign: post('/v1/admin/orders/:id/parts/:partId/reassign', OPS, 'Move a part to a backup partner. The customer keeps the agreed price; approval note is required if anything they see changes.', { partnerId: Id, netPricePaise: { type: 'integer', minimum: 100 } as any, reason, customerApproval: opt(text(300)) }, M.AdminOrder, { idem: true }),
  aCancel: post('/v1/admin/orders/:id/cancel', OPS, 'Cancel an order or part for the customer.', { reason, subOrderId: opt(Id) }, M.AdminOrder, { idem: true }),
  aComplete: post('/v1/admin/orders/:id/complete', OPS, 'Close a fulfilled order.', {}, M.AdminOrder, { idem: true }),
  aExceptions: get('/v1/admin/exceptions', STAFF, 'Problems waiting for a person.', items(M.ExceptionTask), { status: opt(oneOf(['open', 'resolved'])), kind: opt(oneOf(EXCEPTION_KINDS)) }),
  aExceptionResolve: post('/v1/admin/exceptions/:id/resolve', OPS, 'Close with a note.', { resolution: reason }, ok),
  aRefunds: get('/v1/admin/refunds', STAFF, 'Refunds.', items(M.Refund), { status: opt(S) }),
  aRefundAdd: post('/v1/admin/refunds', ['owner', 'ops', 'accounts'], 'Manual refund. Above the approval limit it waits for the owner.', { orderId: Id, amountPaise: { type: 'integer', minimum: 1 } as any, reason }, M.Refund, { idem: true }),
  aRefundDecide: post('/v1/admin/refunds/:id/decide', OWNER, 'Approve or reject a waiting refund.', { approve: Bool, reason: opt(reason) }, M.Refund, { idem: true }),
  aChanges: get('/v1/admin/change-requests', STAFF, 'Returns, replacements and exchanges.', items(M.ChangeRequest), { status: opt(oneOf(CHANGE_STATUSES)) }),
  aChangeDecide: post('/v1/admin/change-requests/:id/decide', OPS, 'Approve, reject or complete.', { status: oneOf(['approved', 'rejected', 'completed']), note: opt(text(500)) }, M.ChangeRequest, { idem: true }),
  aLedger: get('/v1/admin/finance/ledger', MONEY, 'Append-only double-entry ledger.', page(M.LedgerEntry), { ...pageQuery, orderId: opt(Id), account: opt(S) }),
  aSettlements: get('/v1/admin/finance/settlements', MONEY, 'Payouts to partners.', items(obj({ id: Id, partnerId: Id, partnerName: S, orderNumber: S, amountPaise: Paise, status: S, createdAt: Time, reference: nullable(S), expectedOn: nullable(Day), holdReason: nullable(oneOf(PAYOUT_HOLDS)), holdText: nullable(S) })), { status: opt(S) }),
  aSettle: post('/v1/admin/finance/settlements/:id/mark', MONEY, 'Record the provider\'s payout result.', { status: oneOf(['processing', 'settled', 'failed']), reference: opt(text(80)) }, ok),
  aReconcile: post('/v1/admin/finance/reconcile', MONEY, 'Check payments, ledger and payouts agree. Mismatches join the exception queue.', {}, obj({ checkedPayments: Int, issues: list(obj({ kind: S, ref: S, detail: S })) })),
  aCustomers: get('/v1/admin/customers', ['owner', 'ops'], 'Customer list (no bulk export).', page(M.Customer), { ...pageQuery, q: opt(text(40)) }),
  aTickets: get('/v1/admin/tickets', STAFF, 'Support queue, escalated first.', items(M.AdminTicket), { status: opt(oneOf(TICKET_STATUSES)) }),
  aTicketReply: post('/v1/admin/tickets/:id/messages', OPS, 'Reply or change status. `internal` notes are never shown to the customer or partner.', { message: opt(text(2000, 1)), status: opt(oneOf(TICKET_STATUSES)), internal: opt(Bool) }, M.AdminTicket),
  aTicketUpdate: patch('/v1/admin/tickets/:id', OPS, 'Set priority, assignee or escalation.', { priority: opt(oneOf(PRIORITIES)), assigneeId: opt(Id), escalated: opt(Bool) }, M.AdminTicket),
  aStaff: get('/v1/admin/staff', OWNER, 'Staff and drivers.', items(M.Staff)),
  aStaffDirectory: get('/v1/admin/staff/directory', OPS, 'Names and roles only, to assign drivers, technicians, exceptions and tickets.', items(obj({ id: Id, name: nullable(S), role: oneOf(ROLES), active: Bool }))),
  aStaffAdd: post('/v1/admin/staff', OWNER, 'Invite staff. The password and authenticator secret are returned once.', { phone: Phone, name: text(80, 1), role: oneOf(['ops', 'accounts', 'driver', 'technician', 'owner']) }, obj({ staff: M.Staff, password: nullable(S), totpSecret: nullable(S) })),
  aStaffSet: patch('/v1/admin/staff/:id', OWNER, 'Enable or disable, change role, or set a personal refund limit (null for the usual one).', { active: opt(Bool), role: opt(oneOf(['ops', 'accounts', 'driver', 'technician', 'owner'])), refundLimitPaise: opt(nullable(Paise)) }, ok),
  aAudit: get('/v1/admin/audit', OWNER, 'Who changed what.', page(M.AuditEvent), { ...pageQuery, entity: opt(S), entityId: opt(S) }),
  aReport: get('/v1/admin/reports/:name', ['owner', 'accounts'], 'CSV report: sales, partners, finance, services.', json, { from: Day, to: Day }),
  aTasks: get('/v1/admin/tasks', ['owner', 'ops'], 'Pickup and delivery tasks.', items(M.Task), { status: opt(oneOf(TASK_STATUSES)), type: opt(oneOf(TASK_TYPES)) }),
  aTaskAssign: post('/v1/admin/tasks/:id/assign', OPS, 'Give a task to a driver.', { driverId: Id }, M.Task),
  aJobs: get('/v1/admin/jobs', WORKSHOP, 'Workshop job cards. A technician sees their own.', items(M.Job), { date: opt(Day), status: opt(oneOf(JOB_STATUSES)) }),
  aJobUpdate: patch('/v1/admin/jobs/:id', WORKSHOP, 'Move a job forward, record readings, the fitment check, sign-off or refused fitment. Completing an order job needs fitmentVerified.', { status: opt(oneOf(JOB_STATUSES)), bay: opt(text(20)), technicianId: opt(Id), fitmentVerified: opt(Bool), signOff: opt(Bool), odometerKm: opt(range(0, 3000000)), notes: opt(text(1000)), refusedFitmentReason: opt(reason) }, M.Job),
  aJobLine: post('/v1/admin/jobs/:id/lines', OPS, 'Add work. The customer must approve it before it is billed.', { serviceCode: S, qty: range(1, 24) }, M.Job),

  // ---------------------------------------------------------------- driver (dashboard, phone layout)
  // ---- added after v1: approvals, drivers, workshop booking, corrections, acting for others, marketing, triage
  aDrivers: get('/v1/admin/drivers', OPS, 'Drivers with licence, insurance, vehicle and availability.', items(M.Driver)),
  aDriverSet: put('/v1/admin/drivers/:id', OPS, 'Record a driver\'s papers or availability. Sent fields replace old ones.', { licenceNumber: opt(text(40, 4)), licenceExpires: opt(Day), insuranceRef: opt(text(60, 3)), insuranceExpires: opt(Day), vehicleType: opt(text(30, 2)), vehicleNumber: opt(text(20, 4)), available: opt(Bool) }, M.Driver),
  aJobBook: post('/v1/admin/jobs', OPS, 'Book a workshop job for an order or a walk-in customer. Uses the same slot capacity as customers.', { orderId: opt(Id), walkIn: opt(obj({ name: text(80, 1), phone: Phone, vehicle: opt(text(60)) })), partnerId: Id, date: Day, slot: text(12, 2), bay: opt(text(20)), technicianId: opt(Id), notes: opt(text(1000)) }, obj({ id: Id }), { idem: true }),
  aProductUpdate: patch('/v1/admin/products/:id', OPS, 'Edit, activate or deactivate a product. Deactivating needs a reason.', { brandId: opt(S), name: opt(text(100, 1)), pattern: opt(text(100)), segment: opt(oneOf(SEGMENTS)), size: opt(text(30, 2)), loadIndex: opt(text(12)), speedRating: opt(text(6)), use: opt(text(40)), warrantyMonths: opt(range(0, 120)), warrantyTerms: opt(text(1000)), origin: opt(text(60)), description: opt(text(1000)), imageKey: opt(text(100)), mrpPaise: opt({ type: 'integer', minimum: 100 } as any), active: opt(Bool), reason: opt(reason) }, M.AdminProduct),
  aImports: get('/v1/admin/products/imports', STAFF, 'Staged catalogue imports.', items(M.ProductImport)),
  aImportStage: post('/v1/admin/products/imports', OPS, 'Check a CSV and hold it for approval. Nothing changes yet.', { csv: text(2_000_000, 10) }, M.ProductImport),
  aImportApprove: post('/v1/admin/products/imports/:id/approve', OWNER, 'Apply a staged import.', {}, M.ProductImport, { idem: true }),
  aImportReject: post('/v1/admin/products/imports/:id/reject', OWNER, 'Discard a staged import.', {}, M.ProductImport),
  aImportRollback: post('/v1/admin/products/imports/:id/rollback', OWNER, 'Undo an applied import. Products it created are switched off.', {}, M.ProductImport, { idem: true }),
  aOfferStock: post('/v1/admin/offers/:id/stock', OPS, 'Correct a partner\'s stock or quarantine damaged units.', { onHand: opt(range(0, 100000)), damaged: opt(range(0, 100000)), reason }, M.AdminOffer),
  aOfferReconfirm: post('/v1/admin/offers/:id/reconfirm', OPS, 'Ask the partner to confirm a stock count.', { note: opt(text(300)) }, ok),
  aConfirmStock: post('/v1/admin/orders/:id/parts/:partId/confirm-stock', OPS, 'Record the partner\'s answer to a stock check, taken by phone.', { available: Bool, reason: opt(reason) }, M.AdminOrder, { idem: true }),
  aModifyPreview: post('/v1/admin/orders/:id/modify/preview', OPS, 'Change an order for a customer: see the new total.', { items: opt(lineInput), service: opt(oneOf(SERVICE_TYPES)), date: opt(Day), slot: opt(text(12, 2)), addressId: opt(Id), extras: opt(list(S, 10)) }, M.ModifyPreview),
  aModifyConfirm: post('/v1/admin/orders/:id/modify/:modificationId/confirm', OPS, 'Apply the previewed change. Extra money is paid by the customer in their app.', { reason }, obj({ applied: Bool, duePaise: Paise, order: M.AdminOrder }), { idem: true }),
  aOrderLocation: put('/v1/admin/orders/:id/location', OPS, 'Save the location a customer shared.', { lat: Lat, lng: Lng, note: opt(text(200)) }, M.AdminOrder),
  aOrderNote: post('/v1/admin/orders/:id/notes', OPS, 'Internal note on an order. The customer never sees it.', { note: text(1000, 1) }, M.AdminOrder),
  aPartRelease: post('/v1/admin/orders/:id/parts/:partId/release', OPS, 'Send a held part to its partner.', {}, M.AdminOrder, { idem: true }),
  aAssignmentPause: post('/v1/admin/assignments/:id/pause', OPS, 'Pause or resume automatic routing of a brand in a city.', { paused: Bool, reason: opt(reason) }, M.Assignment),
  aRuleDecide: post('/v1/admin/price-rules/:id/decide', OWNER, 'Approve or reject a proposed rule.', { approve: Bool, reason: opt(reason) }, obj({ repriced: Int })),
  aRefundRetry: post('/v1/admin/refunds/:id/retry', MONEY, 'Send an unfinished refund to the provider again.', {}, ok, { idem: true }),
  aAdjustment: post('/v1/admin/finance/adjustments', OWNER, 'Correct the books with a balanced entry.', { orderId: Id, debitAccount: oneOf(LEDGER_ACCOUNTS), creditAccount: oneOf(LEDGER_ACCOUNTS), partnerId: opt(Id), amountPaise: { type: 'integer', minimum: 1 } as any, reason }, ok, { idem: true }),
  aCoupons: get('/v1/admin/coupons', STAFF, 'Discount codes.', items(M.Coupon)),
  aCouponAdd: post('/v1/admin/coupons', OWNER, 'Create a code. percent is in basis points; fixed is paise. Paid for by the platform, on tyres only.', { code: { type: 'string', pattern: '^[A-Za-z0-9]{3,30}$' } as any, kind: oneOf(COUPON_KINDS), value: range(1, 100_000_000), maxDiscountPaise: opt(Paise), minItemsPaise: opt(Paise), brandId: opt(S), startsAt: opt(Time), endsAt: opt(Time), maxRedemptions: opt(range(1, 10_000_000)), perCustomer: opt(range(1, 100)), campaign: opt(text(80)) }, M.Coupon),
  aCouponOff: del('/v1/admin/coupons/:code', OWNER, 'Stop a code. Orders already placed keep their discount.'),
  aExceptionUpdate: patch('/v1/admin/exceptions/:id', OPS, 'Assign, grade or set a due time.', { assigneeId: opt(Id), severity: opt(oneOf(SEVERITIES)), dueAt: opt(Time) }, ok),

  dTasks: get('/v1/driver/tasks', DRIVER, 'My tasks.', items(M.Task), {}),
  dTaskUpdate: post('/v1/driver/tasks/:id/status', DRIVER, 'Progress with proof. `completed` needs the customer\'s code where one applies.', { status: oneOf(TASK_STATUSES), otp: opt(text(8, 4)), odometerKm: opt(range(0, 3000000)), fuel: opt(text(20)), notes: opt(text(500)), fileIds: opt(fileIds), lat: opt(Lat), lng: opt(Lng), customerAuthorised: opt(Bool) }, M.Task, { idem: true }),
} satisfies Record<string, Route>;

export type RouteId = keyof typeof routes;
