import { Resolver } from 'node:dns/promises';
import { HttpError } from './http-error.js';
import { signupEmailError } from './email-address.js';
const absent = error => ['ENODATA', 'ENOTFOUND'].includes(error?.code);
export async function assertRegistrationEmail(email, { checkDns = true, resolver = new Resolver({ timeout: 2500, tries: 2 }) } = {}) {
  const error = signupEmailError(email);
  if (error) throw new HttpError(422, error);
  if (!checkDns) return;
  const domain = email.split('@')[1].toLowerCase();
  let records;
  try { records = await resolver.resolveMx(domain); }
  catch (err) {
    if (!absent(err)) throw new HttpError(503, 'We could not check your email domain right now. Please try again.');
    if (err.code === 'ENOTFOUND') throw new HttpError(422, 'This email domain does not exist. Check your email address.');
    records = [];
  }
  if (records.some(record => record.exchange && record.exchange !== '.')) return;
  if (!records.length) {
    // RFC 5321 implicit MX: an address record is permitted when no MX exists.
    const answers = await Promise.allSettled([resolver.resolve4(domain), resolver.resolve6(domain)]);
    if (answers.some(answer => answer.status === 'fulfilled' && answer.value.length)) return;
    if (answers.some(answer => answer.status === 'rejected' && !absent(answer.reason))) throw new HttpError(503, 'We could not check your email domain right now. Please try again.');
  }
  throw new HttpError(422, 'This email domain cannot receive mail. Check your email address.');
}
