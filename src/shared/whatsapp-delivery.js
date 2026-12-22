import { db, transaction } from '../db/database.js';
import { now, parse } from './core.js';
import { orderFollowupContact } from './delivery-contact.js';

export function arrivalMessage(row) {
  const data = parse(row.data_json), product = parse(row.snapshot_json).product || {};
  const contact = data.deliveryContact || {};
  const deadline = data.pickupDeadline ? new Intl.DateTimeFormat('en-NG',{dateStyle:'medium',timeStyle:'short',timeZone:'Africa/Lagos'}).format(new Date(data.pickupDeadline))+' WAT' : 'Not specified';
  const transport = data.method === 'transport' ? data.transportName || 'Transport provider' : 'Personal delivery';
  const instructions = [data.pickupInstructions,data.trackingReference?'Waybill/reference: '+data.trackingReference:''].filter(Boolean).join(' · ') || 'Contact the delivery provider at the destination.';
  const productText = (product.name || 'Product') + ' (ID: '+row.product_id+')';
  const fields = [row.order_id,productText,data.destination||'See Gleenc order details',transport,contact.name||'Delivery contact',contact.phone||'See Gleenc',instructions,deadline].map(v=>String(v).replace(/\s+/g,' ').trim().slice(0,1000)||'Not specified');
  const message = `Gleenc: your product has arrived.\nOrder ID: ${fields[0]}\nProduct: ${fields[1]}\nPickup/delivery location: ${fields[2]}\nProvider: ${fields[3]}\nCollection contact: ${fields[4]} (${fields[5]})\nInstructions: ${fields[6]}\nCollect by: ${fields[7]}\nConfirm receipt only after every purchased item in this seller order has been physically received.`;
  return {message,fields};
}
function setting() {
  if (process.env.WHATSAPP_AUTO_DELIVERY_ENABLED !== 'true') return null;
  const phoneId=process.env.WHATSAPP_PHONE_NUMBER_ID, token=process.env.WHATSAPP_ACCESS_TOKEN, version=process.env.WHATSAPP_GRAPH_API_VERSION, template=process.env.WHATSAPP_ARRIVAL_TEMPLATE, language=process.env.WHATSAPP_TEMPLATE_LANGUAGE||'en_US';
  if (!/^\d+$/.test(phoneId||'') || !token || !/^v\d+\.\d+$/.test(version||'') || !/^[a-z0-9_]+$/.test(template||'') || !/^[a-z]{2}(?:_[A-Z]{2})?$/.test(language)) return null;
  return {phoneId,token,version,template,language};
}
export function queueWhatsAppArrival(orderId,packageId) {
  if (!setting() || !orderFollowupContact(orderId)) return;
  db.prepare("INSERT INTO shared_whatsapp_delivery_jobs(package_id,order_id,status,created_at,updated_at) VALUES(?,?,'queued',?,?) ON CONFLICT(package_id) DO NOTHING").run(packageId,orderId,now(),now());
}
export async function sendWhatsAppDeliveryJobs() {
  const config=setting();
  if (!config) return;
  // Never automatically retry a job whose provider outcome is unknown.
  db.prepare("UPDATE shared_whatsapp_delivery_jobs SET status='unknown',error_code='interrupted',updated_at=? WHERE status='sending' AND updated_at<?").run(now(),new Date(Date.now()-60000).toISOString());
  const jobs=db.prepare("SELECT * FROM shared_whatsapp_delivery_jobs WHERE status='queued' ORDER BY created_at LIMIT 20").all();
  for (const job of jobs) {
    const request=transaction(()=>{
      const row=db.prepare("SELECT p.data_json,p.status,l.snapshot_json,l.product_id,l.order_id,l.refund_state FROM shared_packages p JOIN shared_order_lines l ON l.id=p.line_id WHERE p.id=? AND l.order_id=?").get(job.package_id,job.order_id);
      const contact=orderFollowupContact(job.order_id);
      if (!contact || !row || row.status!=='dispatched' || row.refund_state || parse(row.data_json).progressStage!=='arrived') {
        db.prepare("UPDATE shared_whatsapp_delivery_jobs SET status='cancelled',updated_at=? WHERE package_id=? AND status='queued'").run(now(),job.package_id);
        return null;
      }
      if (db.prepare("UPDATE shared_whatsapp_delivery_jobs SET status='sending',updated_at=? WHERE package_id=? AND status='queued'").run(now(),job.package_id).changes!==1) return null;
      return {phone:contact.phone.slice(1),fields:arrivalMessage(row).fields};
    });
    if (!request) continue;
    let status='unknown', error='provider_outcome_unknown', messageId=null;
    try {
      const response=await fetch(`https://graph.facebook.com/${config.version}/${config.phoneId}/messages`,{
        method:'POST',headers:{Authorization:'Bearer '+config.token,'Content-Type':'application/json'},
        body:JSON.stringify({messaging_product:'whatsapp',to:request.phone,type:'template',template:{name:config.template,language:{code:config.language},components:[{type:'body',parameters:request.fields.map(text=>({type:'text',text}))}]}}),
        signal:AbortSignal.timeout(10000),
      });
      const data=await response.json();
      if (response.ok && typeof data.messages?.[0]?.id==='string') {status='accepted';error=null;messageId=data.messages[0].id;}
      else if (!response.ok) {status=response.status>=500?'unknown':'failed';error='http_'+response.status;}
    } catch {}
    db.prepare("UPDATE shared_whatsapp_delivery_jobs SET status=?,error_code=?,provider_message_id=?,updated_at=? WHERE package_id=? AND status='sending'").run(status,error,messageId,now(),job.package_id);
  }
}
