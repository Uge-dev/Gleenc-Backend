// Admit only the maximum accepted beta video size before Multer buffers it.
// The installed scanner or restricted beta mode still validates the actual file.
const MB = 1024 * 1024;
export function mediaAdmissionPolicy(env, variables = process.env) {
  const limitedBeta = variables.MEDIA_SECURITY_MODE === 'beta' && !variables.CLAMAV_HOST;
  const blockedInLive = limitedBeta && env.paymentProvider === 'paystack' && env.paystackMode === 'live';
  return {
    limitedBeta,
    blockedInLive,
    maxBytes: (limitedBeta ? 25 : 256) * MB,
    concurrency: limitedBeta ? 1 : 3,
    securityMode: blockedInLive ? 'unavailable' : limitedBeta ? 'beta-limited' : 'scanner-required',
  };
}
