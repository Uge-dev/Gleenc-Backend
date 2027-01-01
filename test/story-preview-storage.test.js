import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import sharp from 'sharp';
const dir=await fs.mkdtemp(path.join(os.tmpdir(),'gleenc-story-preview-'));
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PROVIDER:'sqlite',DATABASE_URL:'',DATABASE_PATH:path.join(dir,'db.sqlite'),SHARED_PRIVATE_STORAGE_PATH:path.join(dir,'private'),JWT_SECRET:'test-only-story-preview-not-a-deployment-secret-1234567890',PAYMENT_PROVIDER:'local',STORAGE_PROVIDER:'local',FRONTEND_URL:'http://localhost:5173'});
await import('../src/app.js');
const {storyReplyPreview}=await import('../src/shared/story-preview.js');const {localMediaFile}=await import('../src/shared/media-file-storage.js');
test('story preview decodes actual protected JPEG, while outside-root and symlink escape remain denied',async()=>{
 const good=path.join(dir,'private','story.jpg'),outside=path.join(dir,'outside.jpg'),link=path.join(dir,'private','link.jpg');await fs.mkdir(path.dirname(good),{recursive:true});
 const bytes=await sharp({create:{width:24,height:24,channels:3,background:'#e84439'}}).jpeg().toBuffer();await fs.writeFile(good,bytes);await fs.writeFile(outside,bytes);await fs.symlink(outside,link);
 const row={kind:'image',private_path:good,bytes:bytes.length,public_url:''};const preview=await storyReplyPreview(row);assert.match(preview,/^data:image\/jpeg;base64,/);assert.equal((await sharp(Buffer.from(preview.split(',')[1],'base64')).metadata()).format,'jpeg');
 assert.equal(await localMediaFile({...row,private_path:outside}),null);assert.equal(await localMediaFile({...row,private_path:link}),null);
 await assert.rejects(storyReplyPreview({...row,private_path:outside}),{status:404});await assert.rejects(storyReplyPreview({...row,private_path:link}),{status:404});
});
