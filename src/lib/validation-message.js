const labels = {
  legalName: 'name on your identity document', name: 'name', username: 'username',
  displayName: 'display name', email: 'email address', password: 'password',
  newPassword: 'new password', currentPassword: 'current password',
  address: 'address', city: 'city', state: 'state', country: 'country',
  phone: 'phone number', code: 'verification code', documentType: 'identity document type',
  documentIds: 'identity document', addressEvidenceIds: 'address evidence',
  businessName: 'business name', sourceOfGoods: 'source-of-goods description',
  description: 'description', category: 'category', priceKobo: 'price',
  stock: 'stock quantity', mediaIds: 'product photo or video', publishAt: 'scheduled date',
  fileIds: 'digital file', tier: 'verification tier', body: 'message',
};
export function validationMessage(issue) {
  const field = [...(issue.path || [])].reverse().find(part => typeof part === 'string');
  const label = labels[field] || 'information';
  if (issue.code === 'custom' && issue.message && !/invalid input|too small|too big/i.test(issue.message)) return issue.message;
  if (issue.code === 'too_small') {
    if (issue.origin === 'array' || ['documentIds','addressEvidenceIds','mediaIds','fileIds'].includes(field))
      return `Add at least ${issue.minimum || 1} ${label}${issue.minimum > 1 ? 's' : ''}.`;
    if (issue.origin === 'number') return `Enter a ${label} of at least ${issue.minimum}.`;
    return `Enter your ${label}${issue.minimum > 1 ? ` using at least ${issue.minimum} characters` : ''}.`;
  }
  if (issue.code === 'too_big') return `Your ${label} is too long or exceeds the allowed limit. Please reduce it.`;
  if (field === 'email') return 'Enter a valid email address.';
  if (field === 'code') return 'Enter the complete verification code from the latest message.';
  if (field === 'phone') return 'Enter a valid phone number including its country code, such as +234.';
  if (field === 'publishAt') return 'Choose a valid future date and time.';
  if (issue.code === 'unrecognized_keys') return 'Some information is not supported. Refresh the page and try again.';
  return `Check your ${label} and try again.`;
}
export function validationErrors(error) {
  return Object.fromEntries((error.issues || []).map(issue => [(issue.path || []).join('.'), validationMessage(issue)]));
}
