import { config } from '../config.ts';

/** Replace with MSG91 once the business account and DLT templates exist. */
export async function sendCode(phone: string, code: string): Promise<void> {
  if (config.smsProvider === 'console') return; // development: the code is returned to the caller instead
  throw new Error(`SMS provider ${config.smsProvider} is not implemented yet (${phone.slice(-4)}, ${code.length})`);
}
export async function sendMessage(_channel: 'sms' | 'whatsapp' | 'push', _userId: string, _body: string): Promise<'logged'> {
  if (config.smsProvider === 'console') return 'logged';
  throw new Error('Message provider is not implemented yet');
}
