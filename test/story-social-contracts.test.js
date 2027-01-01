import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import sharp from 'sharp';
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gleenc-story-contract-'));
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_PROVIDER: 'sqlite', DATABASE_PATH: path.join(directory, 'test.sqlite'),
  SHARED_PRIVATE_STORAGE_PATH: path.join(directory, 'private'), STORAGE_PROVIDER: 'local',
  JWT_SECRET: 'story-contract-test-secret-at-least-forty-eight-characters',
  AUTO_VERIFY_AUTH: 'true', PAYMENT_PROVIDER: 'local', EMAIL_PROVIDER: '', SMTP_HOST: '', BREVO_API_KEY: '',
  FRONTEND_URL: 'http://localhost:5173',
});
const { app } = await import('../src/app.js');
const { db } = await import('../src/db/database.js');
const { TERMS_VERSION, now } = await import('../src/shared/core.js');
const session = {};
const accounts = {};
const call = (who, method, route, body) => {
  const query = request(app)[method]('/api/v2' + route);
  if (who) query.set('Authorization', 'Bearer ' + session[who]);
  if (body !== undefined) query.send(body);
  return query;
};
const ok = async promise => { const result = await promise; assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body.data; };

test('story privacy, unique viewers, social edits, repost attribution and lifetime views', async () => {
  for (const [index, name] of ['author', 'friend', 'hidden'].entries()) {
    const account = await ok(call(null, 'post', '/auth/register', { name, email: `${name}@story-contract.test`, phone: `+23480123450${index}0`, password: 'StrongPassword123!', client: 'mobile' }));
    accounts[name] = account.user.id;
    session[name] = account.session.accessToken;
    await ok(call(name, 'post', '/me/terms', { version: TERMS_VERSION }));
  }
  const mediaId = 'story-contract-media';
  const privateDirectory=path.join(directory,'private');
  fs.mkdirSync(privateDirectory,{recursive:true});
  const storyFile=path.join(privateDirectory,'story.jpg');
  await sharp({ create: { width: 24, height: 24, channels: 3, background: '#e84439' } }).jpeg().toFile(storyFile);
  db.prepare("INSERT INTO shared_media(id,owner_id,kind,mime_type,name,bytes,private_path,public_url,scan_status,access_scope,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(mediaId, accounts.author, 'image', 'image/jpeg', 'story.jpg', fs.statSync(storyFile).size, storyFile, '', 'clean', 'story', now());
  await ok(call('author', 'put', '/me/story-settings', { audience: 'close_friends', allowReshare: false, closeFriends: [accounts.friend], hiddenUsers: [accounts.hidden] }));
  const story = await ok(call('author', 'post', '/stories', { mediaId, caption: 'Hello friends' }));
  assert.equal((await ok(call('friend', 'get', '/stories'))).stories.length, 1);
  assert.ok((await ok(call('friend', 'get', '/stories?q=author'))).stories.some(item => item.id === story.id));
  assert.equal((await ok(call('friend', 'get', '/stories?q=hidden'))).stories.length, 0);
  assert.equal((await ok(call('hidden', 'get', '/stories'))).stories.length, 0);
  assert.equal((await call('hidden', 'post', `/stories/${story.id}/view`, {})).status, 404);
  await ok(call('friend', 'post', `/stories/${story.id}/view`, {}));
  await ok(call('friend', 'post', `/stories/${story.id}/view`, {}));
  const viewers = await ok(call('author', 'get', `/stories/${story.id}/viewers`));
  assert.deepEqual(viewers.viewers.map(item => item.user.id), [accounts.friend]);
  assert.equal((await call('friend', 'get', `/stories/${story.id}/viewers`)).status, 404);
  await ok(call('author', 'put', '/me/story-settings', { audience: 'everyone', allowReshare: true, closeFriends: [accounts.friend], hiddenUsers: [accounts.hidden] }));
  await ok(call('author', 'put', '/me/story-settings', { audience: 'everyone', allowReshare: true }));
  assert.equal((await ok(call('hidden', 'get', '/stories'))).stories.length, 0);
  assert.equal((await ok(call('friend', 'get', `/people/${accounts.author}`))).hasStory, true);
  assert.equal((await ok(call('hidden', 'get', `/people/${accounts.author}`))).hasStory, false);
  const reply = await ok(call('friend', 'post', `/stories/${story.id}/reply`, { body: 'Nice story', requestKey: 'story-reply-contract-1' }));
  assert.equal(reply.context.storyId, story.id);
  assert.equal(reply.context.caption, 'Hello friends');
  assert.match(reply.context.previewDataUrl, /^data:image\/jpeg;base64,/);
  // Changing story defaults applies to future stories, not the original
  // item's explicit allowReshare=false. Cover both the denial and fresh share.
  assert.equal((await call('friend','post',`/stories/${story.id}/reshare`,{})).status,403);
  const shareable = await ok(call('author','post','/stories',{mediaId,caption:'Shareable story',audience:'close_friends',allowReshare:true}));
  const reshare = await ok(call('friend', 'post', `/stories/${shareable.id}/reshare`, { caption: 'My version of this story' }));
  assert.equal(reshare.originalStoryId, shareable.id);
  assert.equal(reshare.caption, 'My version of this story');
  assert.equal((await call('friend', 'post', `/stories/${shareable.id}/reshare`, {})).status, 409);
  assert.equal((await ok(call('friend', 'get', '/stories'))).stories.find(item => item.id === shareable.id).reshared, true);
  assert.equal((await call('hidden','get',`/stories/${reshare.id}`)).status,404);
  assert.equal((await call('hidden','post','/reports',{kind:'story',targetId:shareable.id,reason:'unsafe'})).status,404);
  const report=await ok(call('friend','post','/reports',{kind:'story',targetId:shareable.id,reason:'unsafe'}));
  assert.equal(report.status,'pending');
  assert.equal((await ok(call('friend','post','/reports',{kind:'story',targetId:shareable.id,reason:'unsafe'}))).id,report.id);


  const post = await ok(call('author', 'post', '/social/posts', { caption: 'A safe social post', hashtags: [], mentions: [], collaborators: [], mediaIds: [] }));
  await ok(call('friend', 'post', `/social/posts/${post.id}/view`, {}));
  db.prepare('UPDATE shared_social_views SET day=? WHERE post_id=? AND user_id=?').run('2020-01-01', post.id, accounts.friend);
  const view = await ok(call('friend', 'post', `/social/posts/${post.id}/view`, {}));
  assert.equal(view.views, 1);
  const comment = await ok(call('friend', 'post', `/social/posts/${post.id}/comments`, { body: 'First version' }));
  assert.equal((await call('author', 'put', `/social/posts/${post.id}/comments/${comment.id}`, { body: 'Not mine' })).status, 404);
  const edited = await ok(call('friend', 'put', `/social/posts/${post.id}/comments/${comment.id}`, { body: 'Edited version' }));
  assert.equal(edited.body, 'Edited version');
  assert.equal((await call('friend', 'delete', `/social/posts/${post.id}/comments/${comment.id}`)).status, 404);
  assert.equal((await call('author', 'delete', `/social/posts/${post.id}/comments/${comment.id}`)).status, 404);
  const repost = await ok(call('friend', 'post', `/social/posts/${post.id}/repost`, { quoteText: 'My thought' }));
  assert.equal(repost.repostedFromId, post.id);
  assert.equal(repost.originalAuthor.id, accounts.author);
  assert.equal(repost.media.length, 0);
  assert.ok((await ok(call('friend', 'get', `/social/feed?userId=${accounts.friend}`))).posts.some(item => item.id === repost.id));
  assert.ok((await ok(call('friend', 'get', '/social/feed?q=thought'))).posts.some(item => item.id === repost.id));
  const tagged = await ok(call('author', 'post', '/social/posts', { caption: 'Campus update #campus', hashtags: ['#campus'], mentions: [], collaborators: [], mediaIds: [] }));
  const hashtagFeed = await ok(call('friend', 'get', '/social/feed?filter=hashtags'));
  assert.ok(hashtagFeed.posts.some(item => item.id === tagged.id));
  assert.ok(hashtagFeed.posts.every(item => item.hashtags.length));
  assert.equal((await ok(call('friend', 'get', '/social/feed?filter=following'))).posts.length, 0);
  assert.ok((await ok(call('friend', 'get', '/social/feed?filter=recent'))).posts.some(item => item.id === tagged.id));
  await ok(call('friend', 'post', `/people/${accounts.author}/follow`, {}));
  assert.ok((await ok(call('friend', 'get', '/social/feed?filter=following'))).posts.some(item => item.id === tagged.id));
  assert.ok((await ok(call('author', 'get', '/social/feed?filter=following'))).posts.some(item => item.id === repost.id));
  const collaboration = await ok(call('author', 'post', '/social/posts', { caption: 'Together on campus', hashtags: [], mentions: [], collaborators: [accounts.friend], mediaIds: [] }));
  assert.ok((await ok(call('friend', 'get', `/social/feed?userId=${accounts.friend}`))).posts.some(item => item.id === collaboration.id));
});
