import { env } from '../config/env.js';
import { HttpError } from '../lib/http-error.js';
import { providerRequest } from './payments.js';

const validId=value=>(typeof value!=='number'||Number.isSafeInteger(value)) && /^[0-9]{1,30}$/.test(String(value));
// Paystack's Fetch Refund may return transaction as its numeric ID rather
// than a populated object. In that case fetch the transaction read-only to
// verify its original reference. Never infer success from an amount alone.
export async function verifyProviderRefundRecord(providerId,localId,reference,amountKobo) {
  if(!validId(providerId))throw new HttpError(422,'Invalid provider refund ID.');
  const result=await providerRequest('/refund/'+encodeURIComponent(String(providerId)));
  if(!result || !validId(result.id) || String(result.id)!==String(providerId) ||
     result.currency!=='NGN' || result.domain!==env.paystackMode ||
     !Number.isSafeInteger(Number(amountKobo)) || Number(amountKobo)<=0 ||
     (typeof result.amount!=='number' && !(typeof result.amount==='string' && /^\d+$/.test(result.amount))) ||
     Number(result.amount)!==Number(amountKobo) || result.merchant_note!==localId)
    throw new HttpError(409,'Provider refund does not match the local amount, mode or review reference.');
  let payment=result.transaction;
  if(typeof payment!=='object'||payment===null||!payment.reference){
    const transactionId=typeof payment==='object'&&payment!==null?payment.id:payment;
    if(!validId(transactionId))throw new HttpError(409,'Provider transaction identity is unavailable.');
    payment=await providerRequest('/transaction/'+encodeURIComponent(String(transactionId)));
    if(!validId(payment?.id)||String(payment.id)!==String(transactionId))throw new HttpError(409,'Provider transaction identity mismatch.');
  }
  if(payment.reference!==reference||(payment.currency&&payment.currency!=='NGN')||(payment.domain&&payment.domain!==env.paystackMode))
    throw new HttpError(409,'Provider refund transaction does not match.');
  return result;
}
