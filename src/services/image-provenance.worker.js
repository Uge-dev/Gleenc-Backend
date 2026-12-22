import { Reader, Context } from '@contentauth/c2pa-node';

const [path, mimeType] = process.argv.slice(2);
const none = { use: 'none', source: 'none' };
try {
  const context = new Context({ verify: { verifyAfterReading: true, verifyTrust: true } });
  const reader = await Reader.fromAsset({ path, mimeType }, context);
  const store = reader?.json();
  if (String(store?.validation_state || '').toLowerCase() !== 'trusted') {
    process.stdout.write(JSON.stringify(none));
  } else {
    const manifest = store?.manifests?.[store.active_manifest];
    const assertions = Array.isArray(manifest?.assertions) ? manifest.assertions : [];
    const sourceTypes = assertions.filter(assertion => /^c2pa\.actions(?:\.v2)?$/.test(assertion?.label || ''))
      .flatMap(assertion => assertion?.data?.actions || [])
      .map(action => String(action?.digitalSourceType || ''));
    const use = sourceTypes.some(type => type.endsWith('/trainedAlgorithmicMedia')) ? 'generated'
      : sourceTypes.some(type => type.endsWith('/compositeWithTrainedAlgorithmicMedia')) ? 'edited' : 'none';
    process.stdout.write(JSON.stringify(use === 'none' ? none : { use, source: 'credential' }));
  }
} catch {
  process.stdout.write(JSON.stringify(none));
}
