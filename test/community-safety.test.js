import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-community-safety-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_URL:'',DATABASE_PATH:path.join(dir,'data.sqlite'),UPLOADS_PATH:path.join(dir,'uploads'),SHARED_PRIVATE_STORAGE_PATH:path.join(dir,'private'),JWT_SECRET:'isolated-community-safety-test-not-for-deployment-1234567890',PAYMENT_PROVIDER:'local',FRONTEND_URL:'http://localhost:5173',AUTO_VERIFY_AUTH:'true',STORAGE_PROVIDER:'local',CHILD_SAFETY_EMAIL:'safety@example.test'});
await import('../src/app.js');
const {db}=await import('../src/db/database.js');
const {now,TERMS_VERSION}=await import('../src/shared/core.js');
const {createStory,reshareStory,listStories,getStory,viewStory,likeStory,getSocialPost,socialFeed,socialComments,likeSocialPost,likeSocialComment,addSocialComment}=await import('../src/shared/community.js');
const {report,person}=await import('../src/shared/social.js');
const {blockAccount}=await import('../src/shared/account.js');
const {directConversation,sendChat,conversationMessages}=await import('../src/shared/chat.js');
const {operationsQueue,resolveAdminReport,getOperationsMedia}=await import('../src/shared/admin-operations.js');
const {operationsDashboard}=await import('../src/shared/admin-operations-pages.js');
const {legalDocument}=await import('../src/shared/legal.js');
for(const [id,role] of [['author','buyer'],['friend','buyer'],['outsider','buyer'],['staff','admin'],['witness','buyer']]){
  db.prepare('INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,id,id+'@example.test','test-only',role,now(),now());
  db.prepare('INSERT INTO shared_profiles(user_id,terms_version,updated_at) VALUES(?,?,?)').run(id,TERMS_VERSION,now());
}
db.prepare('INSERT INTO shared_media(id,owner_id,kind,mime_type,name,bytes,private_path,public_url,scan_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run('fixture-image','author','image','image/png','fixture.png',100,'/not-a-file','https://example.test/fixture.png','clean',now());
const expires=new Date(Date.now()+3600000).toISOString();
function story(id,who,audience,original=null){db.prepare('INSERT INTO shared_stories(id,owner_id,media_id,caption,audience,allow_reshare,reshared_from_id,expires_at,active,created_at) VALUES(?,?,?,?,?,1,?,?,1,?)').run(id,who,'fixture-image','Ordinary test story',audience,original,expires,now());}
function post(id,who,original=null){db.prepare('INSERT INTO shared_social_posts(id,author_id,caption,media_ids_json,active,created_at,reposted_from_id) VALUES(?,?,?,?,1,?,?)').run(id,who,'Ordinary test post','[]',now(),original);}
story('private-story','author','followers');story('public-story','author','everyone');
db.prepare('INSERT INTO shared_media(id,owner_id,kind,mime_type,name,bytes,private_path,public_url,scan_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run('ordinary-image','author','image','image/png','ordinary.png',100,'/not-a-file','https://example.test/ordinary.png','clean',now());
story('ordinary-story','author','everyone');
db.prepare('UPDATE shared_stories SET media_id=? WHERE id=?').run('ordinary-image','ordinary-story');
db.prepare('INSERT INTO shared_follows(user_id,target_id,created_at) VALUES(?,?,?)').run('friend','author',now());
post('public-post','author');post('reposted','friend','public-post');post('friend-post','friend');
db.prepare('INSERT INTO shared_social_comments(id,post_id,user_id,body,created_at) VALUES(?,?,?,?,?)').run('author-comment','friend-post','author','An ordinary comment',now());

test('private story reports and reshared copies respect the original audience',()=>{
  assert.equal(getStory('friend','private-story').id,'private-story');
  assert.throws(()=>report('outsider',{kind:'story',targetId:'private-story',reason:'unsafe'}),{status:404});
  const copy=reshareStory('friend','private-story',{caption:'Reshare'});
  assert.equal(copy.expiresAt,expires);
  assert.throws(()=>getStory('outsider',copy.id),{status:404});
  assert.ok(!listStories('outsider').stories.some(s=>s.id===copy.id));
  assert.equal(report('friend',{kind:'story',targetId:'private-story',reason:'other'}).status,'pending');
});
test('child-safety reports escalate ordinary cases and are deduplicated, urgent and restricted',()=>{
  const regular=report('outsider',{kind:'post',targetId:'public-post',reason:'spam'});
  const first=report('friend',{kind:'story',targetId:'public-story',reason:'child_safety',details:'Test report with benign fixture only'});
  assert.deepEqual(report('friend',{kind:'story',targetId:'public-story',reason:'child_safety'}),first);
  const queue=operationsQueue('staff',{section:'reports'});
  assert.equal(queue.entries[0].id,first.id);assert.equal(queue.entries[0].priority,'urgent');assert.deepEqual(queue.entries[0].target.media,[]);
  assert.throws(()=>getOperationsMedia('staff','reports',first.id,'fixture-image'),{status:403});
  assert.throws(()=>operationsQueue('outsider',{section:'reports'}),{status:403});
  let html='';const response={status(){return this},set(){return this},send(x){html=x;return this}};
  operationsDashboard(response,queue,{name:'Staff'});assert.match(html,/Urgent child-safety concern/);assert.doesNotMatch(html,/fixture\.png/);
  assert.equal(report('outsider',{kind:'post',targetId:'public-post',reason:'child_safety'}).id,regular.id);
  assert.equal(db.prepare('SELECT reason FROM shared_reports WHERE id=?').get(regular.id).reason,'child_safety');
  assert.throws(()=>report('author',{kind:'post',targetId:'public-post',reason:'spam'}),{status:422});
});
test('private message reporting requires actual conversation membership',()=>{
  const c=directConversation('author','friend');
  const m=sendChat('author',c.id,{body:'A benign test message'},'message-fixture-01');
  assert.equal(conversationMessages('friend',c.id).participant.id,'author');
  assert.throws(()=>report('outsider',{kind:'message',targetId:m.id,reason:'harassment'}),{status:404});
  assert.equal(report('friend',{kind:'message',targetId:m.id,reason:'harassment'}).status,'pending');
});
test('blocking removes stories and social reposts and prevents blocked interactions',()=>{
  blockAccount('outsider','author',true);
  assert.throws(()=>getStory('outsider','public-story'),{status:404});
  assert.throws(()=>viewStory('outsider','public-story'),{status:404});
  assert.throws(()=>likeStory('outsider','public-story'),{status:404});
  assert.equal(person('author','outsider').hasStory,false);
  assert.throws(()=>getSocialPost('outsider','reposted'),{status:404});
  assert.ok(!socialFeed('outsider').posts.some(p=>['public-post','reposted'].includes(p.id)));
  assert.throws(()=>likeSocialPost('outsider','public-post'),{status:403});
  assert.ok(!socialComments('outsider','friend-post').comments.some(c=>c.id==='author-comment'));
  assert.throws(()=>likeSocialComment('outsider','friend-post','author-comment'),{status:404});
  assert.throws(()=>addSocialComment('outsider','friend-post',{body:'A test reply',parentId:'author-comment'}),{status:404});
});
test('staff story takedown makes originals and copies unavailable; ordinary media is case scoped',()=>{
  const copy=reshareStory('friend','ordinary-story',{});
  const r=report('witness',{kind:'story',targetId:'ordinary-story',reason:'unsafe'});
  assert.equal(getOperationsMedia('staff','reports',r.id,'ordinary-image').id,'ordinary-image');
  assert.throws(()=>getOperationsMedia('staff','reports',r.id,'unknown'),{status:404});
  assert.throws(()=>resolveAdminReport('witness',r.id,{note:'Unauthorized action',hide:true}),{status:403});
  assert.equal(resolveAdminReport('staff',r.id,{note:'Confirmed test violation',hide:true}).hidden,true);
  assert.throws(()=>getStory('friend',copy.id),{status:404});
  assert.equal(report('witness',{kind:'story',targetId:'ordinary-story',reason:'unsafe'}).status,'resolved');
});
test('the public child safety policy uses an explicitly configured contact',()=>{
  const d=legalDocument('child-safety');assert.equal(d.contactConfigured,true);assert.equal(d.supportEmail,'safety@example.test');assert.match(d.title,/GleencIt/);assert.match(JSON.stringify(d.sections),/CSAE/);
});
