const STANDARD_HOLD_HOURS = 7 * 24;
const PERISHABLE_HOLD_HOURS = 1;

export function physicalEscrowPolicy(returnPolicyType, approvedTier) {
  const sellerTier = approvedTier === 3 ? 3 : approvedTier === 2 ? 2 : 1;
  return { sellerTier, returnPolicyType, payoutHoldHours: returnPolicyType === 'perishable' ? PERISHABLE_HOLD_HOURS : STANDARD_HOLD_HOURS };
}

export function payoutHoldHours(snapshot) {
  if (snapshot.kind !== 'physical') return STANDARD_HOLD_HOURS;
  // Preserve a previously promised longer hold for perishables; never shorten a standard hold below seven days.
  const minimum = snapshot.returnPolicyType === 'perishable' ? PERISHABLE_HOLD_HOURS : STANDARD_HOLD_HOURS;
  const previous = Number(snapshot.payoutHoldHours);
  return Number.isSafeInteger(previous) && previous >= minimum && previous <= STANDARD_HOLD_HOURS ? previous : minimum;
}

export function payoutEligibleAt(snapshot, fulfilledAt) {
  return new Date(Date.parse(fulfilledAt) + payoutHoldHours(snapshot) * 3600000).toISOString();
}
