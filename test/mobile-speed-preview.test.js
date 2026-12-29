import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { compressVideoBuffer } from '../src/services/video-compression.service.js';
const require = createRequire(import.meta.url);
test('mobile short-video encoder supports bundled FFmpeg and retains a decodable sized clip', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gleenc-video-test-'));
  try {
    const filename = path.join(dir,'input.mp4');
    const ffmpeg = require('@ffmpeg-installer/ffmpeg').path;
    execFileSync(ffmpeg, ['-y','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x1080:rate=24','-t','1','-c:v','libx264','-pix_fmt','yuv420p',filename]);
    const file = fs.readFileSync(filename);
    const result = await compressVideoBuffer(file,'mp4',{maxBytes:10*1024*1024,maxDuration:90,fastMobile:true});
    assert.ok(result.length > 0 && result.length <= 10*1024*1024);
    const output = path.join(dir,'output.mp4'); fs.writeFileSync(output,result);
    execFileSync(ffmpeg,['-loglevel','error','-i',output,'-f','null','-']);
    await assert.rejects(()=>compressVideoBuffer(file,'mp4',{maxDuration:.4,fastMobile:true}), /seconds or shorter/);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('share preview escapes user text, selects actual public media, rejects missing or inactive posts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'gleenc-share-test-'));
  Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_PATH:path.join(dir,'db.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(dir,'private'),JWT_SECRET:'temporary-share-test-not-for-deployment-1234567890',PAYMENT_PROVIDER:'local',FRONTEND_URL:'http://localhost:5173',RENDER_EXTERNAL_URL:'https://gleank.onrender.com',CLOUDINARY_CLOUD_NAME:'test-cloud',STORAGE_PROVIDER:'local',AUTO_VERIFY_AUTH:'true'});
  await import('../src/app.js');
  const {db}=await import('../src/db/database.js');
  const {now,TERMS_VERSION}=await import('../src/shared/core.js');
  const {createSocialPost}=await import('../src/shared/community.js');
  const {acceptTerms,account}=await import('../src/shared/account.js');
  const {serveSharePreview,sharePreviewHtml}=await import('../src/routes/share-preview.routes.js');
  const id='share-preview-owner';
  db.prepare("INSERT INTO users(id,name,email,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run(id,'Preview Author','preview@example.test','not-a-valid-login','buyer',now(),now());
  db.prepare("UPDATE users SET email_verified=1 WHERE id=?").run(id);
  acceptTerms(id,TERMS_VERSION);
  assert.equal(account(id).store,null);
  const image='https://res.cloudinary.com/test-cloud/image/upload/v1/preview.jpg';
  db.prepare("INSERT INTO shared_media(id,owner_id,kind,mime_type,name,bytes,private_path,public_url,scan_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run('preview-media',id,'image','image/jpeg','preview.jpg',100,'',image,'clean',now());
  const post=createSocialPost(id,{caption:'Preview photo',hashtags:[],mentions:[],collaborators:[],mediaIds:['preview-media']});
  function call(postId, kind = "social") {
    const res={ status:200, body:'', set(){return this}, type(){return this}, send(body){this.body=body;return this}, sendStatus(code){this.status=code;return this} };
    serveSharePreview({params:{kind,id:postId},query:{}},res);
    return res;
  }
  process.env.SHARE_PUBLIC_ORIGIN='https://api.gleenc.com';
  db.prepare("UPDATE users SET avatar_url=? WHERE id=?").run(image,id);
  const profile=call(id,'profile');
  assert.equal(profile.status,200);
  assert.match(profile.body,/gleencexpo:\/\/store\?userId=share-preview-owner/);
  assert.match(profile.body,/https:\/\/api.gleenc.com\/share\/profile\/share-preview-owner/);
  assert.ok(profile.body.includes(image));
  assert.ok(!profile.body.includes('preview@example.test'));
  assert.equal(call('missing','profile').status,404);
  db.prepare('UPDATE users SET email_verified=0 WHERE id=?').run(id);
  assert.equal(call(id,'profile').status,404);
  db.prepare('UPDATE users SET email_verified=1 WHERE id=?').run(id);
  db.prepare('UPDATE users SET is_active=0 WHERE id=?').run(id);
  assert.equal(call(id,'profile').status,404);
  db.prepare('UPDATE users SET is_active=1 WHERE id=?').run(id);
  const response=call(post.id);
  assert.equal(response.status,200);
  assert.match(response.body,/og:image/);
  assert.ok(response.body.includes(image));
  assert.match(sharePreviewHtml({title:'"><script>',description:'<bad>',image:null,target:'https://example.test',preview:'https://example.test'}), /&lt;script&gt;/);
  assert.equal(call('missing').status,404);
  db.prepare('UPDATE shared_social_posts SET active=0 WHERE id=?').run(post.id);
  assert.equal(call(post.id).status,404);
});
