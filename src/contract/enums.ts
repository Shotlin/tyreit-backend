// The one place these names are spelled. The database, the API and contract/ all use them.
export const SEGMENTS = ['two_wheeler', 'three_wheeler', 'passenger_car', 'scv', 'lcv', 'hcv', 'tractor', 'otr'] as const;
export const PRODUCT_TYPES = ['tyre', 'tube'] as const;
export const CONDITIONS = ['new', 'retread', 'refurbished', 'used'] as const;
export const SERVICE_TYPES = ['partner', 'pickup', 'delivery'] as const;
export const ORDER_STATUSES = [
  'awaiting_confirmation', 'awaiting_payment', 'confirmed', 'in_progress', 'ready',
  'out_for_delivery', 'fulfilled', 'completed', 'cancelled', 'expired',
] as const;
export const SUBORDER_STATUSES = [
  'awaiting_confirmation', 'reserved', 'placed', 'accepted', 'ready', 'in_transit', 'fulfilled', 'completed', 'rejected', 'cancelled',
] as const;
export const PAYMENT_STATUSES = ['none', 'pending', 'paid', 'failed', 'refund_pending', 'part_refunded', 'refunded'] as const;
/** `helper` is a shop worker added by the dealer: orders and stock, never money. */
export const ROLES = ['customer', 'dealer', 'owner', 'ops', 'accounts', 'driver', 'technician', 'helper'] as const;
export const AUDIENCES = ['customer', 'partner', 'staff'] as const;
export const OFFER_STATUSES = ['pending_approval', 'active', 'paused', 'rejected'] as const;
export const PARTNER_STATUSES = ['draft', 'pending_review', 'active', 'suspended'] as const;
export const TASK_TYPES = ['vehicle_pickup', 'vehicle_return', 'tyre_delivery', 'tyre_transfer'] as const;
export const TASK_STATUSES = ['open', 'assigned', 'collected', 'in_transit', 'received', 'completed', 'failed'] as const;
export const JOB_STATUSES = ['scheduled', 'checked_in', 'awaiting_approval', 'in_progress', 'completed', 'cancelled'] as const;
export const TICKET_STATUSES = ['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'] as const;
export const TICKET_TOPICS = ['order', 'payment', 'wrong_tyre', 'damaged', 'fitting', 'warranty', 'other'] as const;
export const CHANGE_TYPES = ['return', 'replacement', 'size_exchange'] as const;
export const CHANGE_STATUSES = ['requested', 'approved', 'rejected', 'completed'] as const;
export const EXCEPTION_KINDS = [
  'payment_pending', 'payment_mismatch', 'late_payment', 'stale_stock', 'partner_rejected', 'missed_sla',
  'cancellation_refund', 'wrong_tyre', 'missed_appointment', 'failed_delivery', 'no_partner',
] as const;
export const COUPON_KINDS = ['percent', 'fixed'] as const;
export const SEVERITIES = ['low', 'medium', 'high'] as const;
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const RETURN_CONDITIONS = ['good', 'damaged', 'unusable'] as const;
export const LEDGER_ACCOUNTS = ['supplier_payable', 'platform_commission', 'delivery_income', 'service_income', 'marketing_expense', 'refund_expense', 'gateway_clearing', 'customer_balance'] as const;
export const LANGS = ['en', 'hi'] as const;
export const PAYOUT_HOLDS = ['invoice_missing', 'return_open', 'no_bank_account', 'bank_failed', 'delayed'] as const;
export const BILL_BLOCKERS = ['setup_needed', 'composition_scheme', 'e_invoice_needed', 'not_ready_for_bill', 'already_billed', 'buyer_address_needed', 'name_not_printable'] as const;
export const PLATFORMS = ['android', 'ios', 'web'] as const;
export const PARTNER_EVENT_KINDS = ['new_order', 'order_changed', 'order_cancelled', 'change_request', 'stock_check', 'payment_received', 'payout', 'booking', 'warranty'] as const;
export const STOCK_REASONS = ['counter_sale', 'received', 'damaged', 'found', 'correction'] as const;
export const OPEN_REASONS = ['open', 'paused', 'holiday', 'closed_day', 'outside_hours'] as const;
export const JOB_TYRE_STATES = ['to_prepare', 'ready', 'coming', 'arrived', 'fitted'] as const;
export const JOB_NEXT_STEPS = ['accept_order', 'mark_ready', 'add_invoice', 'wait_for_tyres', 'check_in', 'start', 'wait_for_approval', 'check_fitment', 'finish'] as const;

export type Segment = (typeof SEGMENTS)[number];
export type ServiceType = (typeof SERVICE_TYPES)[number];
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type SubOrderStatus = (typeof SUBORDER_STATUSES)[number];
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export type Role = (typeof ROLES)[number];
export type Audience = (typeof AUDIENCES)[number];
export type ExceptionKind = (typeof EXCEPTION_KINDS)[number];
export const INSIGHT_CODES = ['top_seller', 'running_out', 'asked_but_none', 'could_not_supply', 'answer_time', 'on_time', 'nothing_yet'] as const;
export const WARRANTY_DAMAGE = ['manufacturing_defect', 'sidewall_cut', 'bulge', 'tread_separation', 'uneven_wear', 'bead_damage', 'crack', 'other'] as const;
export const WARRANTY_STATUSES = ['submitted', 'reviewing', 'sent_to_maker', 'approved', 'rejected', 'closed'] as const;
