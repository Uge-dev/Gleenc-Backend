import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signupEmailError } from '../src/lib/email-address.js';
import { assertRegistrationEmail } from '../src/lib/registration-email.js';
test('provider errors are specific; legitimate custom and regional providers remain valid', () => {
  for (const value of ['a@gmail.come','a@gmial.com','a@gmail.con','a@Gmail.come']) assert.match(signupEmailError(value), /@gmail\.com/);
  assert.match(signupEmailError('a@yahoo.come'), /@yahoo\.com/);
  assert.match(signupEmailError('a@outlok.com'), /@outlook\.com/);
  for (const value of ['a+test@gmail.com','a@yahoo.co.uk','a@googlemail.com','a@business.com.ng','a@proton.me','a@outlook.com']) assert.equal(signupEmailError(value),null);
  for (const value of ['a..b@gmail.com','a@-mail.com','a@domain','@gmail.com','a@@gmail.com']) assert.ok(signupEmailError(value));
});
test('DNS refuses null MX and nonexistent domains, handles implicit MX and transient errors', async () => {
  const err = code => Object.assign(new Error(code),{code});
  const fake = (mx, ipv4 = async()=>{throw err('ENODATA')}) => ({ resolveMx: mx, resolve4: ipv4, resolve6: async()=>{throw err('ENODATA')} });
  await assertRegistrationEmail('a@example.com',{resolver:fake(async()=>[{exchange:'mx.example.com',priority:10}])});
  await assertRegistrationEmail('a@example.com',{resolver:fake(async()=>{throw err('ENODATA')},async()=>['192.0.2.10'])});
  await assert.rejects(assertRegistrationEmail('a@example.com',{resolver:fake(async()=>[{exchange:'.',priority:0}])}),{status:422});
  await assert.rejects(assertRegistrationEmail('a@example.com',{resolver:fake(async()=>{throw err('ENOTFOUND')})}),{status:422});
  await assert.rejects(assertRegistrationEmail('a@example.com',{resolver:fake(async()=>{throw err('ETIMEOUT')})}),{status:503});
});
