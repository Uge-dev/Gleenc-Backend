// Shared registration rules. Login deliberately retains its existing rules for older accounts.
const providers = {
  gmail: ['gmail.com', 'Gmail'],
  googlemail: ['googlemail.com', 'Google Mail'],
  yahoo: ['yahoo.com', 'Yahoo Mail'],
  ymail: ['ymail.com', 'Yahoo Mail'],
  outlook: ['outlook.com', 'Outlook'],
  hotmail: ['hotmail.com', 'Hotmail'],
  live: ['live.com', 'Microsoft Mail'],
  icloud: ['icloud.com', 'iCloud Mail'],
  protonmail: ['protonmail.com', 'Proton Mail'],
  proton: ['proton.me', 'Proton Mail'],
  aol: ['aol.com', 'AOL'],
};
const misspellings = {
  gmial: 'gmail', gmal: 'gmail', gmai: 'gmail', gamil: 'gmail', gnail: 'gmail', gmaill: 'gmail', gmaili: 'gmail',
  yahho: 'yahoo', yaho: 'yahoo', yhoo: 'yahoo', yhaoo: 'yahoo', outlok: 'outlook', outloook: 'outlook',
  hotmal: 'hotmail', hotmial: 'hotmail', iclud: 'icloud', icoud: 'icloud', protomail: 'protonmail',
};
const typoSuffixes = new Set(['come','con','cmo','comm','coom','om','comn','coms','cm','vom','ocm','cpm','copm','comcom']);
export function signupEmailError(value) {
  const email = String(value ?? '').trim();
  if (!email) return 'Email address is required.';
  const parts = email.split('@');
  if (parts.length !== 2 || email.length > 160) return 'Enter a valid email address.';
  const [local, domainRaw] = parts;
  const domain = domainRaw.toLowerCase(), labels = domain.split('.');
  if (!local || local.length > 64 || !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..') || labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || !/^[a-z][a-z0-9-]{1,62}$/.test(labels.at(-1))) return 'Enter a valid email address.';
  const [brand, suffix] = labels;
  const known = providers[brand], corrected = providers[misspellings[brand]];
  // Do not reject custom or regional domains simply because they are unfamiliar.
  if ((corrected && labels.length === 2 && (suffix === 'com' || typoSuffixes.has(suffix))) ||
      (known && labels.length === 2 && typoSuffixes.has(suffix)) ||
      (['gmail','googlemail'].includes(brand) && domain !== known[0]) ||
      (['gmail','googlemail','icloud'].includes(brand) && labels.length === 2 && suffix === 'co')) {
    const [expected, name] = corrected || known;
    return name + ' addresses should end in @' + expected + '. Check your email address.';
  }
  return null;
}
