// The only file that knows the payment provider. A Razorpay Route adapter replaces `simulated` once the
// account, seller KYC and CA approval exist; it must keep this interface.
import { config } from '../config.ts';
import { AppError } from '../contract/errors.ts';
import { code, hmac, safeEqual } from '../lib/ids.ts';

export interface ProviderEvent { id: string; type: 'paid' | 'failed'; providerOrderId: string; providerPaymentId: string; amountPaise: number; currency: string }
export interface PaymentProvider {
  name: string;
  publicKey: string;
  createOrder(input: { amountPaise: number; receipt: string }): Promise<{ providerOrderId: string }>;
  /** `key` makes a retried call return the same refund instead of a second one. */
  refund(input: { providerPaymentId: string; amountPaise: number; key: string }): Promise<{ providerRef: string }>;
  readWebhook(raw: Buffer, signature: string | undefined): ProviderEvent;
}

export const sign = (body: string | Buffer) => hmac(config.webhookSecret, body);

const simulated: PaymentProvider = {
  name: 'simulated',
  publicKey: 'sim_test_key',
  async createOrder() {
    return { providerOrderId: code('order_sim_', 16) };
  },
  async refund({ key }) {
    return { providerRef: `rfnd_sim_${key.slice(-12)}` };
  },
  readWebhook(raw, signature) {
    if (!signature || !safeEqual(sign(raw), signature)) throw new AppError('SIGNATURE_INVALID');
    const e = JSON.parse(raw.toString('utf8')) as ProviderEvent;
    if (typeof e.id !== 'string' || typeof e.providerOrderId !== 'string' || !Number.isInteger(e.amountPaise) || (e.type !== 'paid' && e.type !== 'failed')) throw new AppError('VALIDATION', 'Unknown event.');
    return e;
  },
};

export function provider(): PaymentProvider {
  if (config.paymentProvider !== 'simulated') throw new Error(`Payment provider ${config.paymentProvider} is not implemented yet`);
  return simulated;
}
