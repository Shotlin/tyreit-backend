// Shapes returned by the API. Customer-facing shapes never carry a partner's name, net price or commission.
import { AUDIENCES, BILL_BLOCKERS, CHANGE_STATUSES, CHANGE_TYPES, CONDITIONS, COUPON_KINDS, EXCEPTION_KINDS, JOB_NEXT_STEPS, JOB_STATUSES, JOB_TYRE_STATES, LANGS, OFFER_STATUSES, OPEN_REASONS, ORDER_STATUSES, PARTNER_EVENT_KINDS, PARTNER_STATUSES, PAYMENT_STATUSES, PAYOUT_HOLDS, PRIORITIES, PRODUCT_TYPES, RETURN_CONDITIONS, ROLES, SEGMENTS, SERVICE_TYPES, SEVERITIES, SUBORDER_STATUSES, TASK_STATUSES, TASK_TYPES, TICKET_STATUSES, TICKET_TOPICS, INSIGHT_CODES, WARRANTY_DAMAGE, WARRANTY_STATUSES } from './enums.ts';
import { Bool, Day, Id, Int, json, Lat, Lng, list, nullable, Num, obj, oneOf, opt, Paise, Phone, S, text, Time, HHMM, range } from './schema.ts';

export const User = obj({ id: Id, phone: Phone, name: nullable(S), role: oneOf(ROLES), lang: oneOf(LANGS), partnerId: nullable(Id) });
export const Tokens = obj({ accessToken: S, refreshToken: S, expiresInSec: Int, audience: oneOf(AUDIENCES), user: User });

export const Brand = obj({ id: S, name: S, tagline: nullable(S), sortRank: Int, active: Bool });
export const Extra = obj({ code: S, name: S, description: S, perTyre: Bool, pricePaise: Paise, wasPaise: nullable(Paise) });

export const Price = obj({
  mrpPaise: Paise,
  pricePaise: Paise,
  discountPaise: Paise,
  discountPercent: Int,
});
export const Availability = oneOf(['in_stock', 'needs_confirmation', 'out_of_stock']);
export const Retread = obj({ retreader: nullable(S), inspectionNote: nullable(S), treadDepthMm: nullable(Num), manufactured: nullable(S) });
export const Product = obj({
  id: Id, sku: S, brandId: S, brandName: S, name: S, pattern: nullable(S), type: oneOf(PRODUCT_TYPES), condition: oneOf(CONDITIONS),
  segment: oneOf(SEGMENTS), size: S, width: nullable(Num), aspect: nullable(Num), rim: nullable(Num), construction: nullable(S),
  loadIndex: nullable(S), speedRating: nullable(S), tubeType: nullable(oneOf(['tube', 'tubeless'])), use: nullable(S),
  warrantyMonths: Int, warrantyTerms: nullable(S), origin: nullable(S), description: nullable(S), imageKey: nullable(S),
  price: nullable(Price), availability: Availability,
  /** Only for retread and refurbished listings. */
  retread: nullable(Retread),
  fit: oneOf(['fits', 'no', 'unknown']),
});

export const Vehicle = obj({
  id: S, segment: oneOf(SEGMENTS), make: S, model: S, yearFrom: Int, yearTo: Int, imageKey: nullable(S),
  variants: list(obj({ id: S, name: S, frontSize: S, rearSize: S })),
});
export const Locality = obj({ id: S, city: S, name: S, pin: S, lat: Lat, lng: Lng });
export const LocationCheck = obj({
  lat: Lat, lng: Lng, locality: nullable(Locality), deliveryAvailable: Bool, pickupAvailable: Bool, nearestPartnerKm: nullable(Num),
});

export const Address = obj({
  id: Id, label: S, name: S, phone: Phone, line: S, landmark: nullable(S), localityId: nullable(S), pin: S, lat: nullable(Lat), lng: nullable(Lng),
});
export const AddressInput = {
  label: text(30, 1), name: text(80, 1), phone: Phone, line: text(200, 3), landmark: opt(text(100)),
  localityId: opt(S), pin: Type_Pin(), lat: opt(Lat), lng: opt(Lng),
};
function Type_Pin() { return { type: 'string', pattern: '^\\d{6}$' } as any; }

export const CustomerVehicle = obj({
  id: Id, variantId: nullable(S), label: S, segment: oneOf(SEGMENTS), year: Int, plate: nullable(S), odometerKm: nullable(Int),
  frontSize: nullable(S), rearSize: nullable(S),
});

export const CartLine = obj({ product: Product, qty: Int });
export const Cart = obj({ lines: list(CartLine), count: Int, tyresPaise: Paise, warnings: list(obj({ code: S, message: S })) });

export const Bill = obj({
  itemsPaise: Paise, mrpPaise: Paise, discountPaise: Paise, fittingPaise: Paise, fittingFree: Bool,
  extrasPaise: Paise, serviceFeePaise: Paise, totalPaise: Paise,
  /** Present only when a discount code applies; totalPaise is already reduced by it. */
  couponPaise: opt(Paise),
});
/** The only way a customer sees a dealer. */
export const ServicePartner = obj({ id: Id, label: S, locality: S, address: S, phone: S, whatsapp: nullable(S), lat: Lat, lng: Lng, openHours: S, sellerDetails: nullable(obj({ legalName: S, gstin: nullable(S) })) });

export const Slot = obj({ time: S, label: S, available: Bool, reason: nullable(oneOf(['full', 'too_soon', 'closed'])) });

export const QuoteLine = obj({ productId: Id, name: S, size: S, qty: Int, mrpPaise: Paise, unitPricePaise: Paise, totalPaise: Paise, availability: Availability });
export const Quote = obj({
  id: Id, service: oneOf(SERVICE_TYPES), date: Day, slot: S, lines: list(QuoteLine), extras: list(S), couponCode: nullable(S), bill: Bill,
  needsStockConfirmation: Bool, warnings: list(obj({ code: S, message: S })), partners: list(ServicePartner), expiresAt: Time,
});

export const OrderLine = obj({ id: Id, productId: Id, name: S, brandName: S, size: S, qty: Int, unitPricePaise: Paise, mrpPaise: Paise, warrantyMonths: Int });
export const OrderEvent = obj({ at: Time, code: S, message: S });
export const Order = obj({
  id: Id, number: S, createdAt: Time, status: oneOf(ORDER_STATUSES), paymentStatus: oneOf(PAYMENT_STATUSES),
  service: oneOf(SERVICE_TYPES), date: Day, slot: S, promisedAt: nullable(Time), holdExpiresAt: nullable(Time),
  address: nullable(Address), extras: list(S), bill: Bill, vehicleId: nullable(Id),
  helper: nullable(obj({ name: S, phone: S })),
  handoverOtp: nullable(S),
  parts: list(obj({ id: Id, status: oneOf(SUBORDER_STATUSES), partner: ServicePartner, lines: list(OrderLine) })),
  events: list(OrderEvent),
  canCancel: Bool, canModify: Bool, canPay: Bool, duePaise: Paise,
  pendingApprovals: list(obj({ id: Id, name: S, pricePaise: Paise })),
});
export const OrderSummary = obj({
  id: Id, number: S, createdAt: Time, status: oneOf(ORDER_STATUSES), paymentStatus: oneOf(PAYMENT_STATUSES),
  service: oneOf(SERVICE_TYPES), date: Day, slot: S, totalPaise: Paise, itemCount: Int, title: S,
});
export const PaymentStart = obj({
  paymentId: Id, provider: S, providerOrderId: S, amountPaise: Paise, currency: S, publicKey: S, expiresAt: nullable(Time),
});
export const Invoice = obj({ id: Id, kind: oneOf(['tyre_invoice', 'service_invoice']), label: S, amountPaise: Paise, number: nullable(S), url: nullable(S) });

const ticketFields = { id: Id, number: S, topic: oneOf(TICKET_TOPICS), status: oneOf(TICKET_STATUSES), orderId: nullable(Id), createdAt: Time, escalated: Bool };
export const Ticket = obj({ ...ticketFields, messages: list(obj({ at: Time, from: oneOf(['you', 'support']), body: S })) });
export const AdminTicket = obj({ ...ticketFields, priority: oneOf(PRIORITIES), assigneeId: nullable(Id), messages: list(obj({ at: Time, from: oneOf(['you', 'support']), body: S, internal: Bool })) });
export const ModifyPreview = obj({ modificationId: Id, oldTotalPaise: Paise, newTotalPaise: Paise, differencePaise: Paise, sizeChanged: Bool, message: S, expiresAt: Time });
export const ChangeRequest = obj({
  id: Id, orderId: Id, type: oneOf(CHANGE_TYPES), status: oneOf(CHANGE_STATUSES), reason: S, priceDifferencePaise: Paise, createdAt: Time, note: nullable(S),
});
export const Visit = obj({ id: Id, date: Day, slot: S, services: list(S), status: oneOf(['booked', 'cancelled', 'completed']), vehicleId: nullable(Id), partner: ServicePartner, estimatePaise: Paise });
export const TyreCheck = obj({ id: Id, vehicleId: nullable(Id), at: Time, depthsMm: list(Num), dot: nullable(S) });

// ---- Partner (vendor app). Own records only.
export const PartnerProfile = obj({
  id: Id, legalName: S, status: oneOf(PARTNER_STATUSES), gstin: nullable(S), phone: S, address: S, locality: S, openHours: S,
  payoutReady: Bool, payoutAccountMasked: nullable(S), whatsapp: nullable(S), brands: list(S), slaMinutes: Int,
});
export const PartnerOrder = obj({
  id: Id, orderId: Id, orderNumber: S, createdAt: Time, status: oneOf(SUBORDER_STATUSES), paid: Bool, service: oneOf(SERVICE_TYPES), date: Day, slot: S,
  acceptBy: nullable(Time), readyBy: nullable(Time), collectCodeRequired: Bool, lines: list(obj({ id: Id, sku: S, name: S, size: S, type: oneOf(PRODUCT_TYPES), qty: Int, unitNetPaise: nullable(Paise), unitPricePaise: nullable(Paise) })),
  /** Money is null for a helper, here and everywhere. */
  netPayablePaise: nullable(Paise), invoiceAmountPaise: nullable(Paise), invoiceUploaded: Bool,
  destination: obj({ type: oneOf(['at_partner', 'collect_by_runner', 'deliver_to_customer']), address: nullable(S), locality: nullable(S), lat: nullable(Lat), lng: nullable(Lng) }),
  billing: nullable(obj({ name: S, phone: S, address: nullable(S), gstin: nullable(S) })),
});
export const StockItem = obj({
  offerId: Id, productId: Id, sku: S, brandName: S, name: S, size: S, segment: oneOf(SEGMENTS), type: oneOf(PRODUCT_TYPES), condition: oneOf(CONDITIONS),
  onHand: Int, reserved: Int, damaged: Int, netPricePaise: nullable(Paise), proposedNetPricePaise: nullable(Paise), mrpPaise: nullable(Paise),
  sellAtMrp: Bool, status: oneOf(OFFER_STATUSES), stockUpdatedAt: Time, stale: Bool,
  /** Goes up whenever onHand or damaged changes, by anyone. Send it back with a full count. */
  version: Int,
});
export const PartnerEvent = obj({ id: Id, at: Time, kind: oneOf(PARTNER_EVENT_KINDS), partId: nullable(Id), orderNumber: nullable(S), message: S, needsAck: Bool, ackedAt: nullable(Time) });
export const Settlement = obj({ id: Id, partId: Id, orderNumber: S, netPaise: Paise, adjustmentPaise: Paise, amountPaise: Paise, status: oneOf(['pending', 'processing', 'settled', 'reversed', 'failed']), createdAt: Time, settledAt: nullable(Time), reference: nullable(S),
  /** When an unpaid payout is expected. Null once it is paid or reversed. */
  expectedOn: nullable(Day), holdReason: nullable(oneOf(PAYOUT_HOLDS)), holdText: nullable(S) });
export const PartnerMoney = obj({
  /** Handed over and not yet paid to you. */
  comingPaise: Paise,
  /** Part of comingPaise that waits for something. */
  heldPaise: Paise,
  /** Accepted orders not yet handed over. */
  notHandedOverPaise: Paise,
  paidThisMonthPaise: Paise,
  dates: list(obj({ date: Day, amountPaise: Paise, orders: Int })),
  holds: list(obj({ reason: oneOf(PAYOUT_HOLDS), text: S, amountPaise: Paise, orders: Int })),
});
export const BillSetup = obj({
  ready: Bool, missing: list(S),
  /** From your business record. Ask the office to correct them. */
  legalName: S, gstin: nullable(S), stateCode: nullable(S), stateName: nullable(S),
  tradeName: nullable(S), address: S, prefix: nullable(S), nextNumber: nullable(S), terms: nullable(S),
  signatureUrl: nullable(S), signatureFileId: nullable(Id), stampUrl: nullable(S), stampFileId: nullable(Id),
  eInvoiceApplies: Bool, compositionScheme: Bool,
});
export const PartnerBill = obj({
  issued: Bool, number: nullable(S), issuedAt: nullable(Time), url: nullable(S), canIssue: Bool,
  blockers: list(obj({ code: oneOf(BILL_BLOCKERS), text: S })),
  seller: obj({ name: S, gstin: nullable(S), address: S }),
  buyer: obj({ name: S, phone: nullable(S), address: nullable(S), gstin: nullable(S) }),
  placeOfSupply: S, interState: Bool,
  lines: list(obj({ name: S, hsn: S, qty: Int, unitPricePaise: nullable(Paise), taxablePaise: nullable(Paise), ratePercent: Num, cgstPaise: nullable(Paise), sgstPaise: nullable(Paise), igstPaise: nullable(Paise), totalPaise: nullable(Paise) })),
  totals: obj({ taxablePaise: nullable(Paise), cgstPaise: nullable(Paise), sgstPaise: nullable(Paise), igstPaise: nullable(Paise), totalPaise: nullable(Paise) }),
});

export const PartnerChange = obj({
  id: Id, orderId: Id, orderNumber: S, subOrderId: Id, type: oneOf(CHANGE_TYPES), status: oneOf(CHANGE_STATUSES), reason: S, createdAt: Time,
  item: obj({ sku: S, name: S, size: S, qty: Int }), replaceWith: nullable(obj({ sku: S, name: S, size: S })),
  received: nullable(obj({ condition: oneOf(RETURN_CONDITIONS), notes: nullable(S), at: Time })),
});

export const RingingItem = obj({ eventId: Id, kind: oneOf(PARTNER_EVENT_KINDS), partId: nullable(Id), orderNumber: nullable(S), message: S, since: Time, answerBy: nullable(Time) });
export const WeekDay = obj({ day: range(0, 6), open: Bool, from: HHMM, to: HHMM });
export const ShopAvailability = obj({
  openNow: Bool, reason: oneOf(OPEN_REASONS), nextOpenAt: nullable(Time), pausedUntil: nullable(Time),
  week: list(WeekDay), holidays: list(obj({ date: Day, note: nullable(S) })),
});
export const PartnerJob = obj({
  id: Id, kind: oneOf(['order', 'visit', 'walk_in']), orderNumber: nullable(S), partId: nullable(Id), service: nullable(oneOf(SERVICE_TYPES)),
  date: Day, slot: S, status: oneOf(JOB_STATUSES), customerName: nullable(S), customerPhone: nullable(S), vehicle: nullable(S),
  tyres: list(obj({ name: S, size: S, qty: Int, type: oneOf(PRODUCT_TYPES), yours: Bool, state: oneOf(JOB_TYRE_STATES) })),
  work: list(obj({ name: S, qty: Int, approval: oneOf(['included', 'pending', 'approved', 'declined']) })),
  odometerKm: nullable(Int), notes: nullable(S), refusedFitmentReason: nullable(S), fitmentVerified: Bool,
  next: nullable(oneOf(JOB_NEXT_STEPS)), needsCustomerCode: Bool,
});
export const PartnerCounts = obj({ toAccept: Int, toConfirmStock: Int, toPrepare: Int, ready: Int, invoicesDue: Int, staleStock: Int, jobsToday: Int, pendingSettlementPaise: nullable(Paise) });
export const PartnerSync = obj({
  cursor: S, changed: Bool,
  /** True on the first call, or when too much changed: read the lists again with the normal calls. */
  full: Bool,
  counts: nullable(PartnerCounts), orders: list(PartnerOrder), removedOrderIds: list(Id), stock: list(StockItem), jobs: list(PartnerJob), events: list(PartnerEvent),
  availability: nullable(ShopAvailability), moneyChanged: Bool, changeRequestsChanged: Bool,
  ringing: list(RingingItem), nextPollSeconds: Int,
});

// ---- Staff (dashboard)
export const Partner = obj({
  id: Id, legalName: S, status: oneOf(PARTNER_STATUSES), gstin: nullable(S), phone: S, address: S, localityId: S, locality: S, lat: Lat, lng: Lng,
  openHours: S, whatsapp: nullable(S), isOwnShowroom: Bool, doesPickup: Bool, payoutAccountRef: nullable(S), slaMinutes: Int, slotCapacity: Int, createdAt: Time,
  checks: obj({ legalEntity: Bool, gstin: Bool, dealershipEvidence: Bool, paymentKyc: Bool, pickupLocation: Bool }), settlementDays: Int, commissionTerms: nullable(S),
  users: list(obj({ id: Id, phone: Phone, name: nullable(S), active: Bool })), documents: list(obj({ fileId: Id, kind: S, url: nullable(S) })),
  stats: obj({ accepted: Int, rejected: Int, fulfilled: Int, avgAcceptMinutes: nullable(Int), readyOnTimePercent: nullable(Int) }),
});
export const PartnerInput = {
  legalName: text(160, 2), gstin: opt(text(20)), phone: Phone, address: text(300, 5), localityId: S, lat: opt(Lat), lng: opt(Lng),
  openHours: opt(text(60)), whatsapp: opt(Phone), isOwnShowroom: opt(Bool), doesPickup: opt(Bool), payoutAccountRef: opt(text(80)),
  slaMinutes: opt({ type: 'integer', minimum: 5, maximum: 10080 } as any), slotCapacity: opt({ type: 'integer', minimum: 1, maximum: 100 } as any),
  checks: opt(obj({ legalEntity: opt(Bool), gstin: opt(Bool), dealershipEvidence: opt(Bool), paymentKyc: opt(Bool), pickupLocation: opt(Bool) })),
  settlementDays: opt({ type: 'integer', minimum: 0, maximum: 90 } as any), commissionTerms: opt(text(500)),
};
export const Assignment = obj({ id: Id, brandId: S, city: S, partnerId: Id, partnerName: S, locked: Bool, paused: Bool, from: Time, to: nullable(Time) });
export const AdminProduct = obj({
  id: Id, sku: S, brandId: S, name: S, pattern: nullable(S), type: oneOf(PRODUCT_TYPES), condition: oneOf(CONDITIONS), segment: oneOf(SEGMENTS),
  size: S, construction: nullable(S), loadIndex: nullable(S), speedRating: nullable(S), tubeType: nullable(S), use: nullable(S),
  warrantyMonths: Int, warrantyTerms: nullable(S), origin: nullable(S), description: nullable(S), imageKey: nullable(S), mrpPaise: Paise, active: Bool,
});
export const AdminOffer = obj({
  id: Id, productId: Id, sku: S, name: S, size: S, brandId: S, partnerId: Id, partnerName: S, onHand: Int, reserved: Int, damaged: Int,
  netPricePaise: Paise, proposedNetPricePaise: nullable(Paise), mrpPaise: Paise, pricePaise: nullable(Paise), overridePaise: nullable(Paise),
  sellAtMrp: Bool, marginPaise: nullable(Paise), status: oneOf(OFFER_STATUSES), blockedReason: nullable(S), stockUpdatedAt: Time,
});
export const PriceRule = obj({
  id: Id, scope: oneOf(['sku', 'brand_band', 'brand', 'global']), brandId: nullable(S), productId: nullable(Id),
  minNetPaise: nullable(Paise), maxNetPaise: nullable(Paise), mode: oneOf(['percent', 'fixed']), value: Int, active: Bool, status: oneOf(['proposed', 'approved', 'rejected']), effectiveFrom: Time, createdAt: Time,
});
export const AdminOrderLine = obj({ ...OrderLine.properties, unitNetPaise: Paise });
export const AdminOrder = obj({
  id: Id, number: S, createdAt: Time, status: oneOf(ORDER_STATUSES), paymentStatus: oneOf(PAYMENT_STATUSES), service: oneOf(SERVICE_TYPES),
  date: Day, slot: S, customer: obj({ id: Id, name: nullable(S), phone: S }), bill: Bill, netPaise: Paise, commissionPaise: Paise, attention: Bool,
  parts: list(obj({ id: Id, status: oneOf(SUBORDER_STATUSES), partnerId: Id, partnerName: S, netPaise: Paise, rejectReason: nullable(S), held: Bool, lines: list(AdminOrderLine) })),
  address: nullable(Address), location: nullable(obj({ lat: Lat, lng: Lng, note: nullable(S) })),
  vehicle: nullable(obj({ label: S, segment: oneOf(SEGMENTS), size: nullable(S), year: Int, plate: nullable(S) })),
  invoices: list(Invoice), duePaise: Paise,
  events: list(obj({ at: Time, code: S, message: S, actor: nullable(S) })),
});
export const ExceptionTask = obj({ id: Id, kind: oneOf(EXCEPTION_KINDS), orderId: nullable(Id), orderNumber: nullable(S), subOrderId: nullable(Id), detail: S, status: oneOf(['open', 'resolved']), createdAt: Time, resolution: nullable(S), severity: oneOf(SEVERITIES), assigneeId: nullable(Id), dueAt: nullable(Time) });
export const Refund = obj({ id: Id, orderId: Id, orderNumber: S, amountPaise: Paise, reason: S, status: oneOf(['awaiting_approval', 'processing', 'processed', 'failed', 'rejected']), createdAt: Time });
export const LedgerEntry = obj({ id: Id, journalId: Id, at: Time, account: S, partnerId: nullable(Id), debitPaise: Paise, creditPaise: Paise, orderId: nullable(Id), memo: S });
export const Task = obj({
  id: Id, type: oneOf(TASK_TYPES), status: oneOf(TASK_STATUSES), orderId: Id, orderNumber: S, driverId: nullable(Id), scheduledFor: S,
  from: S, to: S, items: list(obj({ name: S, size: S, type: oneOf(PRODUCT_TYPES), qty: Int })), contact: obj({ name: S, phone: S }), lat: nullable(Lat), lng: nullable(Lng), notes: nullable(S),
  proofs: list(obj({ at: Time, status: S, odometerKm: nullable(Int), fuel: nullable(S), notes: nullable(S), photoUrls: list(S) })),
});
export const Job = obj({
  id: Id, orderId: nullable(Id), visitId: nullable(Id), partnerId: Id, date: Day, slot: S, status: oneOf(JOB_STATUSES),
  lines: list(obj({ id: Id, name: S, qty: Int, pricePaise: Paise, approval: oneOf(['included', 'pending', 'approved', 'declined']) })),
  odometerKm: nullable(Int), notes: nullable(S), refusedFitmentReason: nullable(S),
  customerName: nullable(S), vehicle: nullable(S),
  bay: nullable(S), technicianId: nullable(Id), technicianName: nullable(S), fitmentVerified: Bool, signedOffAt: nullable(Time),
  walkIn: nullable(obj({ name: S, phone: S, vehicle: opt(S) })),
});
export const Driver = obj({
  userId: Id, name: nullable(S), phone: S, active: Bool, licenceNumber: nullable(S), licenceExpires: nullable(Day), insuranceRef: nullable(S),
  insuranceExpires: nullable(Day), vehicleType: nullable(S), vehicleNumber: nullable(S), available: Bool,
});
export const ProductImport = obj({
  id: Id, status: oneOf(['staged', 'applied', 'rejected', 'rolled_back']), rows: Int, errors: list(obj({ row: Int, message: S })),
  createdAt: Time, decidedAt: nullable(Time), sample: list(obj({ sku: S, name: S })),
});
export const Coupon = obj({
  code: S, kind: oneOf(COUPON_KINDS), value: Int, maxDiscountPaise: nullable(Paise), minItemsPaise: Paise, brandId: nullable(S), startsAt: Time,
  endsAt: nullable(Time), maxRedemptions: nullable(Int), perCustomer: Int, used: Int, campaign: nullable(S), active: Bool,
});
export const AuditEvent = obj({ id: Id, at: Time, actorId: nullable(Id), actorRole: nullable(S), action: S, entity: S, entityId: nullable(S), reason: nullable(S), detail: json });
export const Overview = obj({
  date: Day, ordersToday: Int, awaitingConfirmation: Int, unfulfilled: Int, completedToday: Int, gmvTodayPaise: Paise,
  commissionEarnedPaise: Paise, commissionSettledPaise: Paise, refundsPaise: Paise, serviceVisitsToday: Int, openExceptions: Int, openTickets: Int,
});
export const Customer = obj({ id: Id, name: nullable(S), phone: S, createdAt: Time, orders: Int, spentPaise: Paise, consentWhatsapp: Bool });
export const Staff = obj({ id: Id, phone: Phone, name: nullable(S), role: oneOf(['owner', 'ops', 'accounts', 'driver', 'technician']), active: Bool, refundLimitPaise: nullable(Paise) });

export const Helper = obj({ id: Id, name: nullable(S), phone: S, role: oneOf(['dealer', 'helper']), you: Bool, addedAt: Time, lastSignInAt: nullable(Time) });
export const CounterSale = obj({
  id: Id, at: Time, by: nullable(S), note: nullable(S),
  items: list(obj({ offerId: Id, sku: S, name: S, size: S, qty: Int, onHand: Int })),
  undone: Bool, canUndo: Bool,
  /** True when fewer tyres are left than are promised to online orders. */
  shortForOrders: Bool,
});

export const ShopInsights = obj({
  days: Int, since: Day,
  /** What to tell the dealer first, in order. Translate by `code` with `values`. */
  sentences: list(obj({ code: oneOf(INSIGHT_CODES), tone: oneOf(['good', 'warn', 'info']), text: S, values: json })),
  topSellers: list(obj({ offerId: Id, name: S, size: S, sold: Int, online: Int, counter: Int, free: Int })),
  runningOut: list(obj({ offerId: Id, name: S, size: S, free: Int, soldPerWeek: Num, daysLeft: nullable(Int) })),
  missed: list(obj({ productId: Id, name: S, size: S, waiting: Int, refused: Int })),
  answers: obj({ orders: Int, medianMinutes: nullable(Int), onTimePercent: nullable(Int), late: Int }),
});
export const AlertSettings = obj({ whatsapp: Bool, number: nullable(S), delivery: oneOf(['live', 'simulated', 'off']), lastSentAt: nullable(Time), lastStatus: nullable(S) });
const claim = {
  id: Id, number: S, at: Time, updatedAt: Time, status: oneOf(WARRANTY_STATUSES), tyreName: S, size: nullable(S), weekCode: nullable(S), serial: nullable(S),
  damage: oneOf(WARRANTY_DAMAGE), notes: nullable(S), orderNumber: nullable(S), customerName: nullable(S), customerPhone: nullable(S), officeNote: nullable(S),
  photos: list(obj({ fileId: Id, url: S })), history: list(obj({ at: Time, status: oneOf(WARRANTY_STATUSES), note: nullable(S) })),
};
export const WarrantyClaim = obj(claim);
export const AdminWarrantyClaim = obj({ ...claim, partnerId: Id, partnerName: S });
