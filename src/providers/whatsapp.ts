// WhatsApp messages to shops. 'simulated' keeps them in memory; 'cloud' sends through Meta's WhatsApp Cloud API,
// where each text below must first be approved as a message template under the same name.
import { config } from '../config.ts';

export const TEMPLATES = {
  tyreit_new_order: 'New order {{1}} on Tyre It. Please open the app and answer by {{2}}.',
  tyreit_answer_now: 'Order {{1}} on Tyre It is still waiting for your answer. Please open the app now.',
  tyreit_test: 'This is a test message from Tyre It. Your WhatsApp alerts are on.',
} as const;
export type Template = keyof typeof TEMPLATES;

export const whatsappDelivery = () => (config.whatsappProvider === 'cloud' ? 'live' : config.whatsappProvider === 'off' ? 'off' : 'simulated');
/** What the simulated provider "sent", newest last. */
export const simulatedWhatsapps: { to: string; template: Template; text: string }[] = [];

export async function sendWhatsapp(to: string, template: Template, params: string[]): Promise<'sent' | 'failed'> {
  if (config.whatsappProvider === 'off') return 'failed';
  if (config.whatsappProvider !== 'cloud') {
    simulatedWhatsapps.push({ to, template, text: params.reduce((s, p, i) => s.replace(`{{${i + 1}}}`, p), TEMPLATES[template] as string) });
    if (simulatedWhatsapps.length > 500) simulatedWhatsapps.shift();
    return 'sent';
  }
  const r = await fetch(`https://graph.facebook.com/${config.whatsappApiVersion}/${config.whatsappPhoneId}/messages`, {
    method: 'POST', signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${config.whatsappToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp', to: to.replace('+', ''), type: 'template',
      template: { name: template, language: { code: 'en' }, components: params.length ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }] : [] },
    }),
  });
  return r.ok ? 'sent' : 'failed';
}
