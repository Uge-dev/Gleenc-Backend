import express from 'express';
export const appLinkAssociationRouter = express.Router();
const paths = ['/share/social/*','/share/product/*','/share/profile/*'];
export function androidAssociation(value = process.env.APP_LINK_ANDROID_SHA256 || '') {
  const fingerprints = [...new Set(String(value).split(',').map(v => v.trim().toUpperCase()).filter(Boolean))];
  if (!fingerprints.length || fingerprints.length > 8 || fingerprints.some(v => !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(v))) return null;
  return [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: 'com.gleenc.app', sha256_cert_fingerprints: fingerprints } }];
}
export function iosAssociation(value = process.env.APP_LINK_IOS_TEAM_ID || '') {
  const team = String(value).trim();
  if (!/^[A-Z0-9]{10}$/.test(team)) return null;
  return { applinks: { apps: [], details: [{ appID: team + '.com.gleenc.app', paths }] } };
}
for (const [route, get] of [['/assetlinks.json',androidAssociation],['/apple-app-site-association',iosAssociation]]) appLinkAssociationRouter.get(route, (_req,res) => {
  const association = get();
  res.set('Cache-Control', association ? 'public, max-age=300' : 'no-store');
  if (!association) return res.sendStatus(404);
  return res.json(association);
});
