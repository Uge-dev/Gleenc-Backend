import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { db } from '../db/database.js';
import { HttpError } from '../lib/http-error.js';

export const NIGERIA_REGIONS = {
  'North Central': ['Benue', 'FCT', 'Kogi', 'Kwara', 'Nasarawa', 'Niger', 'Plateau'],
  'North East': ['Adamawa', 'Bauchi', 'Borno', 'Gombe', 'Taraba', 'Yobe'],
  'North West': ['Jigawa', 'Kaduna', 'Kano', 'Katsina', 'Kebbi', 'Sokoto', 'Zamfara'],
  'South East': ['Abia', 'Anambra', 'Ebonyi', 'Enugu', 'Imo'],
  'South South': ['Akwa Ibom', 'Bayelsa', 'Cross River', 'Delta', 'Edo', 'Rivers'],
  'South West': ['Ekiti', 'Lagos', 'Ogun', 'Ondo', 'Osun', 'Oyo'],
};
export const NIGERIA_STATES = Object.values(NIGERIA_REGIONS).flat();
// State/LGA names adapted from Open Admin Data, Nigeria Administrative Divisions,
// Source: https://github.com/open-admin-data/nigeria-administrative-divisions
// License: https://creativecommons.org/licenses/by/4.0/
export const NIGERIA_LGAS = JSON.parse(readFileSync(new URL('./data/nigeria-lgas.json',import.meta.url),'utf8'));
export const PRODUCT_DELIVERY_UNAVAILABLE='This product cannot be delivered to your selected area.';
export const productDeliveryRestrictionSchema=z.array(z.object({
  state:z.enum(NIGERIA_STATES),lgas:z.array(z.string().trim().min(1).max(100)).max(44).default([])
}).strict()).min(1).max(37).superRefine((rules,ctx)=>{
  if(new Set(rules.map(r=>r.state)).size!==rules.length)ctx.addIssue({code:'custom',message:'Choose each delivery state once.'});
  for(const rule of rules)if(new Set(rule.lgas).size!==rule.lgas.length || rule.lgas.some(lga=>!NIGERIA_LGAS[rule.state]?.includes(lga)))ctx.addIssue({code:'custom',message:'Choose valid LGAs in '+rule.state+'.'});
}).nullable().transform(stateOnlyRestriction);
export function isValidDeliveryLga(address) {
  if (!address?.lga) return true;
  if (normalized(address.country||'Nigeria')!=='nigeria') return true;
  const state=NIGERIA_STATES.find(name=>normalized(name)===normalizeDeliveryState('Nigeria',address.state));
  return !!state && NIGERIA_LGAS[state].some(lga=>normalized(lga)===normalized(address.lga));
}
// Retain the previous JSON shape for older clients, but coverage is now whole states.
export function stateOnlyRestriction(value) {
  if(value==null)return null;
  return NIGERIA_STATES.filter(state=>value.some(rule=>normalizeDeliveryState('Nigeria',rule.state)===normalized(state))).map(state=>({state,lgas:[]}));
}
export function productDeliveryRestriction(productId) {
  if(!productId)return null;
  const data=db.prepare('SELECT data_json FROM shared_products WHERE product_id=?').get(productId)?.data_json;
  if (!data) return null;
  return stateOnlyRestriction(JSON.parse(data).deliveryRestriction);
}
export function restrictionAllows(restriction,address) {
  if(restriction==null)return true;
  if(normalized(address?.country||'Nigeria')!=='nigeria' || !isValidDeliveryLga(address))return false;
  const state=normalizeDeliveryState('Nigeria',address?.state);
  const rule=restriction.find(r=>normalized(r.state)===state);
  return !!rule;
}

const coverageSchema = z.object({
  worldwide: z.boolean().default(false),
  countries: z.array(z.string().trim().min(2).max(80)).max(100).default([]),
  states: z.array(z.enum(NIGERIA_STATES)).max(37).default([]),
  regions: z.array(z.enum(Object.keys(NIGERIA_REGIONS))).max(6).default([]),
  localities: z.array(z.object({ state: z.enum(NIGERIA_STATES), city: z.string().trim().min(2).max(100) }).strict()).max(100).default([]),
}).strict().superRefine((value, ctx) => {
  if (!value.worldwide && !value.countries.length && !value.states.length && !value.regions.length) ctx.addIssue({ code: 'custom', message: 'Choose at least one country, Nigerian state, or region.' });
  if (value.countries.some(c => c.toLowerCase() === 'nigeria') && !value.states.length && !value.regions.length && !value.worldwide) ctx.addIssue({ code: 'custom', message: 'Choose a Nigerian state or region.' });
});
export function deliveryCoverage(ownerId) {
  const row = db.prepare('SELECT coverage FROM seller_fulfillment_settings WHERE user_id=?').get(ownerId);
  if (!row?.coverage) return null;
  try {
    const value = JSON.parse(row.coverage);
    if (value && typeof value === 'object' && Array.isArray(value.countries)) return {...value,localities:[]};
  } catch {}
  // Existing seller settings used a free-text field. Keep those listings available
  // until the seller replaces their text with a precise catalogue-wide policy.
  const legacy = String(row.coverage).trim();
  const legacyRegions = Object.keys(NIGERIA_REGIONS).filter(region => legacy.toLowerCase().includes(region.toLowerCase()));
  const legacyStates = /nigeria/i.test(legacy) && !legacyRegions.length ? NIGERIA_STATES : [...new Set([...NIGERIA_STATES.filter(state => new RegExp(`\\b${state}\\b`, 'i').test(legacy)), ...legacyRegions.flatMap(region => NIGERIA_REGIONS[region])])];
  return { worldwide: /worldwide|international|global/i.test(legacy), countries: legacyStates.length || /nigeria/i.test(legacy) ? ['Nigeria'] : [], states: legacyStates, regions: legacyRegions, localities: [], legacy: true };
}
export function normalizeCoverage(raw) {
  const value = coverageSchema.parse(raw);
  const countries = [...new Set(value.countries.map(c => c.toLowerCase() === 'nigeria' ? 'Nigeria' : c))];
  if ((value.states.length || value.regions.length) && !countries.includes('Nigeria')) countries.push('Nigeria');
  const states = [...new Set([...value.states, ...value.regions.flatMap(region => NIGERIA_REGIONS[region])])];
  return { ...value, countries, states, localities:[] };
}
export function saveDeliveryCoverage(ownerId, raw) {
  const saved=normalizeCoverage(raw);
  const result = db.prepare('UPDATE seller_fulfillment_settings SET coverage=?,updated_at=? WHERE user_id=?').run(JSON.stringify(saved), new Date().toISOString(), ownerId);
  if (!result.changes) throw new HttpError(422, 'Complete seller details before setting delivery areas.');
  return saved;
}
// Normalize the same location for discovery and checkout. In particular, Abuja and FCT
// must never bypass city restrictions or miss an approved exception.
const normalized = value => String(value || '').trim().toLowerCase();
export function normalizeDeliveryState(country, state) {
  const value = normalized(state);
  return normalized(country) === 'nigeria' && /^(abuja|fct|federal capital territory)$/.test(value) ? 'fct' : value;
}
export function deliveryDestination(query = {}) {
  if (query.deliveryCountry === undefined && query.deliveryState === undefined && query.deliveryCity === undefined && query.deliveryLga === undefined) return null;
  const country = z.string().trim().min(2).max(80).parse(query.deliveryCountry);
  const state = z.string().trim().max(100).default('').parse(query.deliveryState);
  const city = z.string().trim().max(100).default('').parse(query.deliveryCity);
  const lga = z.string().trim().max(100).default('').parse(query.deliveryLga);
  if (normalized(country) === 'nigeria' && !NIGERIA_STATES.some(name => normalized(name) === normalizeDeliveryState(country,state))) {
    throw new HttpError(422, 'Select a valid Nigerian state for delivery discovery.');
  }
  if (city && !state && normalized(country) === 'nigeria') throw new HttpError(422, 'Select a state before a city.');
  if(!isValidDeliveryLga({country,state,lga}))throw new HttpError(422,"Choose an LGA in the selected state.");
  return { country, state, city, lga };
}
export function productDeliveryArea(productId, address) {
  if (!productId || !address) return null;
  const country = normalized(address.country || 'Nigeria');
  const state = normalizeDeliveryState(country,address.state), city = normalized(address.city);
  const areas = db.prepare('SELECT * FROM shared_product_delivery_areas WHERE product_id=? AND lower(country)=?').all(productId,country);
  return areas.filter(place => (!normalized(place.state) || normalizeDeliveryState(country,place.state) === state) && (!normalized(place.city) || normalized(place.city) === city))
    .sort((a,b) => Number(!!normalized(b.state))-Number(!!normalized(a.state)) || Number(!!normalized(b.city))-Number(!!normalized(a.city)) || String(a.state).localeCompare(String(b.state)) || String(a.city).localeCompare(String(b.city)))[0] || null;
}
// Seller-defined Nigerian coverage is state-wide. Historic negotiated exceptions retain their
// original location and fee; explicit product-level state restrictions still take precedence.
export function deliveryEligibility(coverage, address, exception = null, restriction = null) {
  if (!isValidDeliveryLga(address)) return {allowed:false,message:PRODUCT_DELIVERY_UNAVAILABLE};
  // Explicit product rules supersede seller-wide coverage and historical delivery exceptions.
  if (restriction !== null) return restrictionAllows(restriction,address)
    ? {allowed:true,fee:exception?Number(exception.delivery_fee_kobo):null}
    : {allowed:false,message:PRODUCT_DELIVERY_UNAVAILABLE};
  if (exception) return { allowed: true, fee: Number(exception.delivery_fee_kobo) };
  if (!coverage) return { allowed:false, message:'This seller has not set delivery areas yet.' };
  if (coverage.worldwide) return { allowed:true, fee:null };
  const country = normalized(address?.country || 'Nigeria');
  if (!(coverage.countries || []).some(c => normalized(c) === country)) return { allowed:false, message:'The seller does not deliver to the selected country.' };
  if (country !== 'nigeria') return { allowed:true, fee:null };
  const state = normalizeDeliveryState(country,address?.state);
  if (!(coverage.states || []).some(s => normalizeDeliveryState(country,s) === state)) return { allowed:false, message:'The seller does not deliver to the selected state.' };
  return { allowed:true, fee:null };
}
export function assertDeliveryCoverage(ownerId, address, productId) {
  const result = deliveryEligibility(deliveryCoverage(ownerId),address,productDeliveryArea(productId,address),productDeliveryRestriction(productId));
  if (!result.allowed) throw new HttpError(422,result.message);
  return result.fee;
}
// Request-local caches prevent redundant seller/product lookups for repeated reshares.
export function deliveryMatcher(destination) {
  const sellers = new Map(), exceptions = new Map(), restrictions=new Map();
  return (ownerId, productId) => {
    if (!destination) return true;
    if (!sellers.has(ownerId)) sellers.set(ownerId,deliveryCoverage(ownerId));
    if (productId && !exceptions.has(productId)) exceptions.set(productId,productDeliveryArea(productId,destination));
    if(productId&&!restrictions.has(productId))restrictions.set(productId,productDeliveryRestriction(productId));
    return deliveryEligibility(sellers.get(ownerId),destination,productId ? exceptions.get(productId) : null,productId ? restrictions.get(productId) : null).allowed;
  };
}
// Offsets refer to matching results, not raw candidates. Read in bounded batches
// and look one result ahead so a leading block of ineligible listings cannot hide a match.
export function deliveryPage(fetch, paging, matches) {
  if (!matches) {
    const rows=fetch(paging.limit,paging.offset);
    return { rows, nextOffset:rows.length === paging.limit ? paging.offset+paging.limit : null };
  }
  let rawOffset=0, skipped=0;
  const rows=[], batch=100;
  for (;;) {
    const candidates=fetch(batch,rawOffset);
    for (const row of candidates) {
      if (!matches(row)) continue;
      if (skipped < paging.offset) { skipped++; continue; }
      if (rows.length === paging.limit) return { rows, nextOffset:paging.offset+paging.limit };
      rows.push(row);
    }
    if (candidates.length < batch) return { rows, nextOffset:null };
    rawOffset+=candidates.length;
  }
}
