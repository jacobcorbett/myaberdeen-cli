import { bindArchive } from '../src/ownership.ts';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import type { TestContext } from 'node:test';
import type { PanoptoSession } from '../src/panopto-browser.ts';
import type { CourseRow } from '../src/types.ts';
import { errorCode } from '../src/io.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ArchiveDatabase } from '../src/database.ts';
import { brief } from '../src/health.ts';
import { panoptoLinks, normaliseCaptions, transcriptText, viewerUrl, storeRecording, getRecordings, searchRecordings, exportRecordings } from '../src/panopto-data.ts';
import { PanoptoClient, readDelivery } from '../src/panopto-browser.ts';
import { matchesCourseFolder, syncPanopto } from '../src/panopto-sync.ts';
import { parseArgs } from '../src/cli-options.ts';
import { allowedMediaUrl, downloadRecording } from '../src/panopto-download.ts';

const id = '11111111-1111-1111-1111-111111111111';
const folder = '22222222-2222-2222-2222-222222222222';
const session = { getJson: async () => ({ id: 'student' }) };
function archive(t: TestContext) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'myab-panopto-test-'));
 const db=new ArchiveDatabase(path.join(dir,'test.sqlite'));
 const downloadDir = path.join(dir, 'downloads');
 bindArchive(db.db, 'student', downloadDir);
 t.after(()=>{try{db.close();}catch(e){if(errorCode(e)!=='ERR_INVALID_STATE')throw e;}fs.rmSync(dir,{recursive:true,force:true});});return {db,dir:downloadDir};
}
const record = () => ({id,title:'Sample lecture',url:viewerUrl(id),duration:90,folderId:folder,chapters:[{start:0,title:'Introduction'}],aiSummary:'An example',transcripts:{English:{captions:[{start:1.25,duration:2.5,text:'Access control'}, {start:4,duration:2,text:'Second topic'}],automatic:true}},playback:{position:0}});
test('discover only approved-host viewer and folder links, including HTML entities',()=>{
 const found=panoptoLinks({body:`<a href="${viewerUrl(id)}&amp;start=3">View</a> https://abdn.cloud.panopto.eu/Panopto/Pages/Sessions/List.aspx#folderID=${folder}`,bad:`https://abdn.cloud.panopto.eu.evil.test/Panopto/Pages/Viewer.aspx?id=${folder}`});
 assert.deepEqual(found,{recordings:[id],folders:[folder]});
 assert.throws(()=>viewerUrl('../file'));
});
test('recording summaries count captions without reading individual cues', () => {
  const lecture = record();
  const captions = lecture.transcripts.English.captions;
  Object.defineProperty(captions, 0, { get() { throw new Error('Unexpected caption read'); } });
  for (const search of [undefined, '']) {
    const [summary] = searchRecordings([lecture], search);
    assert.equal(summary.captionCount, 2);
    assert.equal('matches' in summary, false);
  }
});

test('caption parsing rejects malformed data and preserves sorted fractional timings',()=>{
 const captions=normaliseCaptions([{Time:4,CaptionDuration:2,Caption:'Later'},{Time:1.25,CaptionDuration:2.5,Caption:'First'}]);
 assert.equal(captions[0].text,'First');
 assert.match(transcriptText(captions,'srt'),/00:00:01,250 --> 00:00:03,750/);
 assert.match(transcriptText(captions,'vtt'),/^WEBVTT\n/);
 assert.throws(()=>normaliseCaptions({error:'denied'}));
 assert.throws(()=>normaliseCaptions([{Time:-2,CaptionDuration:1,Caption:'bad'}]));
 assert.throws(()=>normaliseCaptions([{Time:2,CaptionDuration:NaN,Caption:'bad'}]));
});
test('archive scopes reads and changes; viewing progress does not change lecture content',t=>{
 const {db}=archive(t);const run=db.startRun();storeRecording(db,'course-a',record(), 'student');
 storeRecording(db,'course-b',{...record(),title:'Other course'}, 'student');
 const count=db.changes({courseIds:['course-a'],since:0,limit:100}).length;
 storeRecording(db,'course-a',{...record(),playback:{position:20}}, 'student');
 assert.equal(db.changes({courseIds:['course-a'],since:0,limit:100}).length,count);
 assert.equal(getRecordings(db,['course-a']).length,1);
 assert.equal(getRecordings(db,['course-a'])[0].playback?.position,20);
 const hits=searchRecordings(getRecordings(db,['course-a']),'access');
 assert.equal(hits.length,1);
 const matches = hits[0].matches;
 assert.ok(matches);
 assert.equal(matches[0].start,1.25);assert.match(matches[0].url,/start=1.25/);
 db.finishRun(run,'completed',1);
});
test('partial folder refresh preserves presence; only complete scoped enumeration marks absence',t=>{
 const {db}=archive(t);const first=db.startRun();storeRecording(db,'a',record(), 'student');storeRecording(db,'b',record(), 'student');db.finishRun(first,'completed',2);
 const second=db.startRun();db.finishSection(second,'a','panopto','partial');
 assert.equal(getRecordings(db,['a'])[0].presence,'current');
 db.finishSection(second,'a','panopto','completed');
 assert.equal(getRecordings(db,['a'])[0].presence,'historical');assert.equal(getRecordings(db,['b'])[0].presence,'current');
});
test('exports readable transcripts without rewriting unchanged files',t=>{
 const {db,dir}=archive(t);db.startRun();storeRecording(db,'a',record(), 'student');exportRecordings(db,'a',dir);
 const filename=path.join(dir,'recordings',id,'English.srt');const before=fs.statSync(filename).mtimeMs;
 assert.match(fs.readFileSync(filename,'utf8'),/Access control/);exportRecordings(db,'a',dir);assert.equal(fs.statSync(filename).mtimeMs,before);
 assert.match(fs.readFileSync(path.join(dir,'recordings',id,'README.md'),'utf8'),/start=1.25/);
});
test('v2 upgrade makes a private backup and retains existing archive',t=>{
 const {db}=archive(t);db.db.exec('PRAGMA user_version=2');db.close();
 const reopened=new ArchiveDatabase(db.path);
 try {
  assert.equal(reopened.db.prepare('PRAGMA user_version').get()?.user_version,6);assert.ok(reopened.backupPath && fs.existsSync(reopened.backupPath));
  if(process.platform!=='win32')assert.equal(fs.statSync(reopened.backupPath).mode&0o777,0o600);
 } finally { reopened.close(); }
});

test('recording commands reject unbounded scope and invalid options',()=>{
 for(const command of ['panopto-sync','recordings','recording','transcript','panopto-download']) assert.throws(()=>parseArgs([command]));
 assert.throws(()=>parseArgs(['transcript','--active','--id',id,'--format','html']));
 assert.throws(()=>parseArgs(['check','--active','--limit-recordings','1']));
 assert.equal(parseArgs(['check','--active','--panopto','--limit-recordings','1']).options.limitRecordings,1);
});
test('course discovery requires the correct code and academic year, including highlighted search results',()=>{
 assert.equal(matchesCourseFolder('<span class="match">CS4028</span>-2026-27','CS4028_27'),true);
 assert.equal(matchesCourseFolder('CS4028-2025-26','CS4028_27'),false);
 assert.equal(matchesCourseFolder('CS4048 (2026-27): Robotics','CS4028_27'),false);
 assert.equal(matchesCourseFolder('CS4028','CS4028_27'),false);
});
function browserClient(post: NonNullable<PanoptoSession['context']>['request']['post']) {
 return new PanoptoClient({
   ...session,
   config: { baseUrl: 'https://example.invalid' },
   context: {
     request: { post },
     newPage: async () => { throw new Error('Unexpected browser launch'); },
     cookies: async () => []
   }
 });
}

const secondId = '33333333-3333-3333-3333-333333333333';

for (const failure of ['ranged captions', 'ranged folder', 'falling total', '206 captions', '206 folder']) {
  test(`Panopto sync retains transcripts and presence after ${failure}`, async t => {
    const { db, dir } = archive(t);
    const courses = [{ id: 'a', course_code: 'CS1000_27', available: 1 }] as const;
    const config = { downloadDir: dir, panoptoFolders: { a: [folder] } };
    let mode = 'initial', page = 0, requests = 0, disposed = 0;
    const captions = [{ Time: 0, CaptionDuration: 2, Caption: 'First' }, { Time: 3, CaptionDuration: 2, Caption: 'Second' }];
    const reader = browserClient(async url => {
      requests++;
      const list = url.endsWith('/GetSessions');
      const partial = mode.endsWith(list ? 'folder' : 'captions');
      const ids = mode === 'initial' ? [id, secondId] : partial || page > 0 ? [] : [id];
      const total = mode === 'falling total' && page === 0 ? 2 : ids.length;
      if (list) page++;
      return {
        status: () => partial && mode.startsWith('206') ? 206 : 200,
        headers: (): Record<string, string> => partial && mode.startsWith('ranged') ? { 'Content-Range': 'items 0-0/2' } : {},
        json: async () => list ? { d: { Results: ids.map(DeliveryID => ({ DeliveryID })), TotalNumber: total } }
          : mode === 'initial' ? captions : captions.slice(0, 1),
        dispose: async () => { disposed++; }
      };
    });
    const client = {
      folderSessions: (key: string) => reader.folderSessions(key),
      searchSessions: async () => [],
      recording: (key: string) => readDelivery(reader, key, [
        { Delivery: { PublicID: key, HasCaptions: true, AvailableCaptions: [{ Language: 1 }] } }, mode === 'initial' ? captions : captions.slice(0, 1)
      ])
    };
    const run = (next: string) => {
      mode = next;
      page = 0;
      return syncPanopto({ database: db, session, config, courses, client });
    };
    assert.equal((await run('initial')).status, 'completed');
    const saved = getRecordings(db, ['a']);
    assert.deepEqual(saved.map(r => [r.presence, r.transcripts['1'].captions.length]), [['current', 2], ['current', 2]]);
    const failed = await run(failure);
    assert.equal(failed.status, 'partial');
    assert.equal(failed.recordings, 0);
    assert.equal(failed.errors.length, 1);
    assert.equal(db.errors(failed.runId).length, 1);
    assert.deepEqual(getRecordings(db, ['a']), saved);
    assert.equal((await run('complete')).status, 'completed');
    const refreshed = getRecordings(db, ['a']);
    assert.equal(refreshed.find(r => r.id === id)?.transcripts['1'].captions.length, 1);
    assert.equal(refreshed.find(r => r.id === secondId)?.presence, 'historical');
    assert.equal(disposed, requests);
  });
}

test('an empty advertised language preserves each recording and its exports until a complete retry', async t => {
  const { db, dir } = archive(t);
  const courses = [{ id: 'a', course_code: 'CS1000_27', available: 1 }] as const;
  const config = { downloadDir: dir, panoptoFolders: { a: [folder] } };
  const original = [{ Time: 0, CaptionDuration: 2, Caption: 'First' }, { Time: 3, CaptionDuration: 2, Caption: 'Second' }];
  const updated = [{ Time: 0, CaptionDuration: 4, Caption: 'Revised' }];
  let mode = 'initial';
  const client = {
    folderSessions: async () => [{ Id: id }, { Id: secondId }],
    recording: (key: string) => {
      const languages = key === id ? [1] : [1, 2];
      const viewer = mode === 'initial' ? original : updated;
      return readDelivery({
        readJson: async (_, body) => mode === 'empty' && body.form?.language === String(languages.at(-1)) ? [] : viewer
      }, key, [
        { Delivery: { PublicID: key, HasCaptions: true, AvailableCaptions: languages.map(Language => ({ Language })) } }, viewer
      ]);
    }
  };
  const run = () => syncPanopto({ database: db, session, config, courses, client });
  const files = () => {
    exportRecordings(db, 'a', dir);
    return [id, secondId].flatMap(key => {
      const root = path.join(dir, 'recordings', key);
      return fs.readdirSync(root).sort().map(name => fs.readFileSync(path.join(root, name), 'utf8'));
    });
  };
  assert.equal((await run()).status, 'completed');
  const saved = getRecordings(db, ['a']), before = files();
  assert.equal(before.filter(text => text === transcriptText(normaliseCaptions(original))).length, 3);
  mode = 'empty';
  const failed = await run();
  assert.equal(failed.status, 'partial');
  assert.equal(failed.recordings, 0);
  assert.equal(failed.errors.length, 2);
  assert.deepEqual(getRecordings(db, ['a']), saved);
  assert.deepEqual(files(), before);
  mode = 'complete';
  assert.equal((await run()).status, 'completed');
  assert.equal(files().filter(text => text === transcriptText(normaliseCaptions(updated))).length, 3);
});

test('viewer and language replies must give consistent caption evidence without service errors', async () => {
  const cue = { Time: 0, CaptionDuration: 2, Caption: 'Intro' };
  const rows = [cue, { ...cue, Time: 3, Caption: 'Second' }];
  const track = { Language: 1 };
  const delivery = { PublicID: id, HasCaptions: true, AvailableCaptions: [track] };
  const read = (viewer: unknown, reply: unknown, metadata = {}, envelope = {}) =>
    readDelivery({ readJson: async () => reply }, id, [{ Delivery: { ...delivery, ...metadata }, ...envelope }, viewer]);
  for (const bad of [[], [cue, { ...cue, Caption: ' ' }], [cue, { ...cue, Time: -1 }], [cue, { ...cue, Error: 'failed' }]]) {
    await assert.rejects(read(bad, rows), /caption/i);
    await assert.rejects(read(rows, bad), /caption/i);
  }
  await assert.rejects(read(rows, [cue]), /caption/i);
  await assert.rejects(read(rows, rows, {}, { Error: 'failed' }), /caption/i);
  await assert.rejects(read(rows, rows, { Success: false }), /caption/i);
  await assert.rejects(read(rows, rows, { AvailableCaptions: [{ ...track, Error: 'failed' }] }), /caption/i);
  await assert.rejects(read(rows, rows, { AvailableCaptions: [track, track] }), /language/i);
  await assert.rejects(read(rows, rows, { HasCaptions: false, AvailableCaptions: [] }), /caption/i);
  const bilingual = await readDelivery({
    readJson: async (_, body) => body.form?.language === '1' ? rows : [cue]
  }, id, [{ Delivery: { ...delivery, AvailableCaptions: [track, { Language: 2 }], Errors: [] } }, rows]);
  assert.deepEqual(Object.values(bilingual.record.transcripts).map(track => track.captions.length), [2, 1]);
  const none = { Delivery: { PublicID: id, HasCaptions: false, AvailableCaptions: [] }, Error: null };
  const client = { readJson: async () => { throw new Error('Unexpected caption request'); } };
  for (const payloads of [[none], [none, []]]) {
    const { record } = await readDelivery(client, id, payloads);
    assert.equal(record.hasCaptions, false);
    assert.deepEqual(record.transcripts, {});
  }
});

test('explicit Panopto failures cannot establish a complete folder listing', async () => {
  const client = browserClient(async () => { throw new Error('Unexpected request'); });
  const empty = { Results: [], TotalNumber: 0 };
  for (const reply of [
    { Error: 'unavailable', d: empty },
    { d: { ...empty, Success: false } },
    { d: { Results: [{ DeliveryID: id, Error: 'unavailable' }], TotalNumber: 1 } },
    { d: { ...empty, Subfolders: [{ ID: id, Error: 'unavailable' }] } }
  ]) {
    client.readJson = async () => reply;
    await assert.rejects(client.folderSessions(folder), /Panopto reported/);
  }
  client.readJson = async () => ({ d: { ...empty, Errors: [], Success: true } });
  assert.deepEqual(await client.folderSessions(folder), []);
});

test('a lower later total cannot truncate a still-progressing session list', async () => {
  const client = browserClient(async () => { throw new Error('Unexpected request'); });
  const pages = [id, secondId, '44444444-4444-4444-4444-444444444444'];
  let page = 0;
  client.readJson = async () => ({ d: { TotalNumber: page === 0 ? 3 : 2, Results: [{ DeliveryID: pages[page++] }] } });
  assert.deepEqual((await client.folderSessions(folder)).map(row => row.Id), pages);
});

test('viewer rejects partial delivery responses even alongside usable metadata', async () => {
  const client = browserClient(async () => { throw new Error('Unexpected request'); });
  const page = new EventEmitter();
  Object.defineProperty(client, 'activePage', { value: page });
  const emit = (status: number, headers: Record<string, string>, json: () => Promise<unknown> = async () => ({ Delivery: { PublicID: id } })) => page.emit('response', {
    url: () => 'https://abdn.cloud.panopto.eu/Panopto/Pages/Viewer/DeliveryInfo.aspx',
    status: () => status, headers: () => headers, json
  });
  for (const status of [200, 206, 500]) {
    client.navigate = async () => {
      emit(200, {});
      emit(status, status === 200 ? { 'content-range': 'bytes 0-9/100' } : {});
    };
    await assert.rejects(client.recording(id), /complete Panopto recording/);
    assert.equal(page.listenerCount('response'), 0);
  }
  for (const json of [async () => ({ Error: 'failed' }), async () => { throw new Error('Invalid response'); }]) {
    client.navigate = async () => { emit(200, {}); emit(200, {}, json); };
    await assert.rejects(client.recording(id), /complete Panopto recording/);
  }
  const cues = [{ Time: 0, CaptionDuration: 2, Caption: 'First' }];
  client.navigate = async () => {
    emit(200, {}, async () => ({ Delivery: { PublicID: id, HasCaptions: true, AvailableCaptions: [{ Language: 1 }] } }));
    emit(200, {}, async () => cues);
  };
  client.readJson = async () => { emit(200, {}, async () => []); return cues; };
  await assert.rejects(client.recording(id), /complete Panopto recording/);
  client.navigate = async () => { emit(200, {}); };
  assert.equal((await client.recording(id)).record.id, id);
});

test('a ranged HTTP 200 cannot replace a complete video even when its fragment length matches', async t => {
  const { db, dir } = archive(t);
  const client = {
    context: { cookies: async () => [] },
    recording: async () => ({ record: { title: 'Lecture', downloadable: true },
      downloadUrl: 'https://abdn.cloud.panopto.eu/lecture.mp4' })
  };
  const download = (bytes: number[], headers: Record<string, string>) => downloadRecording({
    client, session, database: db, config: { downloadDir: dir }, courseId: 'a', id,
    fetchImpl: async () => new Response(new Uint8Array(bytes), {
      status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length), ...headers }
    })
  });
  const original = await download([1, 2, 3, 4], {});
  assert.ok('path' in original);
  const assets = () => db.db.prepare('SELECT * FROM recording_assets').all();
  const before = assets();
  await assert.rejects(download([1, 2, 3], { 'Content-Range': 'bytes 0-2/100' }), /partial/i);
  assert.deepEqual(assets(), before);
  assert.deepEqual(fs.readdirSync(path.dirname(original.path)), [path.basename(original.path)]);
  assert.deepEqual(fs.readFileSync(original.path), Buffer.from([1, 2, 3, 4]));
});

test('website pagination does not stop early on short pages and rejects repeated pages',async()=>{
 const client=browserClient(async () => { throw new Error('Unexpected request'); });let calls=0;
 client.readJson=async()=>({d:{Results:[{DeliveryID:id}],TotalNumber:2}});
 await assert.rejects(client.sessions({folder}),/repeated/);
 client.readJson=async()=>({d:{Results:calls++===0?[{DeliveryID:id}]:[{DeliveryID:folder}],TotalNumber:2}});
 assert.equal((await client.sessions({folder})).length,2);
 client.readJson=async()=>({d:{Results:[],TotalNumber:1}});
 await assert.rejects(client.sessions({folder}),/before the advertised total/);
 await assert.rejects(client.sessions(),/explicit/);
});
test('read transport rejects writes, redirects and authentication errors without leaking request URLs',async()=>{
 const client=browserClient(async () => ({status:()=>302,headers:()=>({}),json:async()=>null,dispose:async()=>{}}));
 await assert.rejects(client.readJson('/Panopto/Services/Data.svc/DeleteSessions',{}),/Unsupported/);
 await assert.rejects(client.readJson('/Panopto/Services/Data.svc/GetSessions',{}),/sign-in/);
});

test('delivery reads only advertised languages and archives no raw player fields or media URLs', async t => {
  const { db } = archive(t);
  const raw = {
    Delivery: {
      PublicID: id, SessionName: 'Lecture', Duration: 30, HasCaptions: true,
      AvailableCaptions: [{ Language: 1, ShowDisclaimer: true }, { Language: 2 }],
      AIChapters: [{ Start: 3, End: 9, Summary: 'Example' }],
      Timestamps: [{ ShowInTableOfContents: true, Time: 3, Caption: 'Topic', EventTargetType: 1 }],
      OwnerID: 'synthetic-owner'
    },
    LastViewingPosition: 0, CompletionPercentage: 25,
    DownloadUrl: 'https://abdn.cloud.panopto.eu/synthetic-media.mp4'
  };
  const languages: string[] = [];
  const client: Pick<PanoptoClient, 'readJson'> = {
    async readJson(route, body) {
      assert.equal(route, '/Panopto/Pages/Viewer/DeliveryInfo.aspx');
      const language = String(body.form?.language);
      assert.deepEqual(body.form, { deliveryId: id, getCaptions: 'true', language, responseType: 'json' });
      languages.push(language);
      return [{ Time: 3, CaptionDuration: 1.5, Caption: 'Fractional timing' }];
    }
  };
  const viewer = [{ Time: 3, CaptionDuration: 1.5, Caption: 'Fractional timing' }];
  const { record, downloadUrl } = await readDelivery(client, id, [null, raw, viewer]);
  assert.deepEqual(languages, ['1', '2']);
  assert.equal(downloadUrl, raw.DownloadUrl);
  storeRecording(db, 'a', record, 'student');
  const [saved] = getRecordings(db, ['a']);
  assert.doesNotMatch(JSON.stringify(saved), /synthetic-owner|synthetic-media|DownloadUrl/);
  assert.deepEqual(saved.playback, { position: 0, percentCompleted: 25 });
  assert.equal(saved.transcripts['1'].automatic, true);
  assert.equal(saved.transcripts['2'].automatic, false);
  assert.equal(saved.contents?.[0].title, 'Topic');
  assert.equal(saved.chapters?.[0].title, 'Example');
  const [summary] = searchRecordings([saved]);
  assert.equal(summary.captionCount, 2);
  assert.equal('matches' in summary, false);
  assert.equal('transcripts' in summary, false);
  await assert.rejects(readDelivery(client, id, [raw]), /did not load/);
  await assert.rejects(readDelivery(client, folder, [raw, []]), /different recording/);
  await assert.rejects(readDelivery(client, id, [{ Delivery: { ...raw.Delivery, AvailableCaptions: [null] } }, viewer]), /language/);
  assert.deepEqual(languages, ['1', '2']);
});

test('delivery accepts the same numeric duration strings as older archives', async () => {
  const client = { readJson: async () => { throw new Error('Unexpected caption request'); } };
  const delivery = (Duration: string) => readDelivery(client, id, [{ Delivery: { PublicID: id, Duration } }]);
  assert.equal((await delivery('12.75')).record.duration, 12.75);
  await assert.rejects(delivery('12s'), /number/);
});

test('legacy duration strings remain readable in recordings and brief without rewriting the archive', t => {
  const { db } = archive(t);
  db.upsertCourse({ id: 'a', courseId: 'CS1000_27', name: 'Example' });
  storeRecording(db, 'a', record(), 'student');
  storeRecording(db, 'a', { ...record(), id: folder, url: viewerUrl(folder), title: 'Second lecture' }, 'student');
  const update = db.db.prepare('UPDATE recordings SET json=? WHERE course_id=? AND id=?');
  for (const duration of ['1800', '0', '12.75']) {
    const json = JSON.stringify({ ...record(), duration });
    update.run(json, 'a', id);
    const recordings = getRecordings(db, ['a']);
    assert.deepEqual(recordings.map(r => r.duration), [Number(duration), 90]);
    assert.deepEqual(recordings[0].transcripts, record().transcripts);
    const [course] = brief(db, { databasePath: db.path }, ['a']).courses;
    assert.deepEqual(course.recordings.map(r => [r.id, r.duration]), [[id, Number(duration)], [folder, 90]]);
    assert.equal(db.db.prepare('SELECT json FROM recordings WHERE course_id=? AND id=?').get('a', id)?.json, json);
  }
});

test('recording reads ignore orphan assets but reject unsafe sizes on linked assets', t => {
  const { db } = archive(t);
  storeRecording(db, 'a', record(), 'student');
  db.db.prepare("INSERT INTO recording_assets VALUES('a',?,'video','hash','example',9223372036854775807,'checked')").run(folder);
  assert.deepEqual(getRecordings(db, ['a'])[0].assets, []);
  storeRecording(db, 'a', { ...record(), id: folder }, 'student');
  assert.throws(() => getRecordings(db, ['a']), RangeError);
  assert.equal(db.db.isTransaction, false);
  db.db.exec('DROP TABLE recording_assets');
});

test('brief releases the recording iterator after a provenance conversion error', t => {
  const { db } = archive(t);
  db.upsertCourse({ id: 'a', courseId: 'EX1000' });
  db.startRun();
  storeRecording(db, 'a', record(), 'student');
  db.db.exec("UPDATE record_state SET last_seen_run=9223372036854775807 WHERE dataset='recordings'");
  assert.throws(() => brief(db, { databasePath: db.path }, ['a']), RangeError);
  assert.equal(db.db.isTransaction, false);
  db.db.exec('DROP TABLE recordings');
});

test('brief batches scoped recordings, retaining title ties, course-specific assets and presence', t => {
  const { db } = archive(t);
  for (const key of ['b', 'a', 'empty', 'other']) db.upsertCourse({ id: key, courseId: key });
  storeRecording(db, 'b', record(), 'student');
  db.startRun();
  storeRecording(db, 'a', record(), 'student');
  storeRecording(db, 'b', { ...record(), id: folder, title: 'Earlier' }, 'student');
  storeRecording(db, 'other', record(), 'student');
  db.db.exec("UPDATE recordings SET json='invalid' WHERE course_id='other'");
  const asset = db.db.prepare("INSERT INTO recording_assets VALUES(?,?,'video',?,?,42,'checked')");
  for (const key of ['a', 'b']) for (const hash of ['2', '1']) asset.run(key, id, hash, key + hash);
  const prepare = t.mock.method(db.db, 'prepare');
  const courses = brief(db, { databasePath: db.path }, ['a', 'b', 'empty']).courses;
  assert.equal(prepare.mock.calls.filter(call => /FROM recordings\b/i.test(call.arguments[0])).length, 1);
  assert.equal(prepare.mock.calls.filter(call => /FROM recording_assets\b/i.test(call.arguments[0])).length, 1);
  assert.deepEqual(courses.map(c => c.recordings.map(r => [r.id, r.presence, r.assets.map(a => a.local_path)])), [
    [[id, 'current', ['a1', 'a2']]], [[folder, 'current', []], [id, 'unknown', ['b1', 'b2']]], []
  ]);
  assert.deepEqual(getRecordings(db, ['a', 'b', 'a']).map(r => r.courseId), ['b', 'b', 'a']);
  assert.deepEqual(getRecordings(db, []), []);
});

test('invalid archived durations still fail explicitly instead of losing a recording or inventing a duration', t => {
  const { db } = archive(t);
  storeRecording(db, 'a', record(), 'student');
  const update = db.db.prepare('UPDATE recordings SET json=? WHERE course_id=? AND id=?');
  for (const duration of ['', '   ', '1800s', 'Infinity', '1e999', true, [1800]]) {
    update.run(JSON.stringify({ ...record(), duration }), 'a', id);
    assert.throws(() => getRecordings(db, ['a']), /Invalid archived recording/);
  }
});

test('invalid archived transcripts are rejected only within the requested scope', t => {
  const { db } = archive(t);
  storeRecording(db, 'a', record(), 'student');
  storeRecording(db, 'b', record(), 'student');
  db.db.prepare('UPDATE recordings SET json=? WHERE course_id=?').run(
    JSON.stringify({ ...record(), transcripts: { English: { captions: [null] } } }), 'b');
  assert.equal(getRecordings(db, ['a']).length, 1);
  assert.throws(() => getRecordings(db, ['b']), /Invalid archived recording/);
});

test('malformed pages and nested folder errors cannot establish a complete inventory', async () => {
  const client = browserClient(async () => { throw new Error('Unexpected request'); });
  for (const data of [
    { Results: [], TotalNumber: '0' }, { Results: [null], TotalNumber: 1 },
    { Results: [], TotalNumber: 0, Subfolders: [null] }
  ]) {
    client.readJson = async () => ({ d: data });
    await assert.rejects(client.sessions({ folder }), /Panopto/);
  }
  let pages = 0;
  client.readJson = async () => ({ d: {
    Results: [{ DeliveryID: id }], TotalNumber: 1, Subfolders: [{ ID: pages++ === 0 ? id : folder }]
  } });
  assert.deepEqual((await client.folderSessions(folder)).map(row => row.Id), [id]);
  assert.equal(pages, 2);
});

test('download previews and denied downloads never request media or save assets', async t => {
  const { db, dir } = archive(t);
  let permitted = true, requests = 0;
  const options = {
    database: db, session, config: { downloadDir: dir }, courseId: 'a', id,
    client: {
      context: { cookies: async () => { requests++; return []; } },
      recording: async () => ({ record: { title: 'Lecture', downloadable: permitted },
        downloadUrl: 'https://abdn.cloud.panopto.eu/allowed.mp4' })
    },
    fetchImpl: async () => { requests++; throw new Error('Unexpected download'); }
  };
  assert.deepEqual(await downloadRecording({ ...options, dryRun: true }), {
    dryRun: true, id, title: 'Lecture', downloadable: true, maxBytes: 2 * 1024 ** 3
  });
  permitted = false;
  await assert.rejects(downloadRecording(options), /does not permit/);
  assert.equal(requests, 0);
  assert.equal(fs.existsSync(path.join(dir, '_panopto-media')), false);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM recording_assets').get()?.n, 0);
});
test('unavailable courses are skipped and partial sync errors stay redacted in reports and storage', async t => {
  const { db, dir } = archive(t);
  const progress: string[] = [];
  let listings = 0;
  const result = await syncPanopto({
    database: db, session,
    config: { downloadDir: dir, panoptoFolders: { a: [folder], b: [folder] } },
    courses: [
      { id: 'a', course_code: 'CS1000_27', available: 0 },
      { id: 'b', course_code: 'CS1001_27', available: 1 }
    ],
    client: {
      async folderSessions() { listings++; return [{ Id: id }]; },
      async recording() { throw new Error('Request failed https://example.invalid/private-media'); }
    },
    onProgress: message => progress.push(message)
  });
  assert.equal(listings, 1);
  assert.equal(result.status, 'partial');
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[1].error, /URL redacted/);
  assert.doesNotMatch(JSON.stringify([result, db.errors(result.runId), progress]), /private-media|https:/);
  assert.equal(db.sections('a')[0].status, 'unavailable');
  assert.equal(db.sections('b')[0].status, 'partial');
  assert.equal(progress.at(-1), 'Panopto partial · 0 archived · 0 deferred');
});

test('scoped sync retains good transcripts after failures and enforces a global attempt limit',async t=>{
 const {db,dir}=archive(t);
 const courses = [
   { id: 'a', course_code: 'CS1000_27', available: 1 },
   { id: 'b', course_code: 'CS1000_27', available: 1 }
 ] satisfies Pick<CourseRow, 'id' | 'course_code' | 'available'>[];
 for (const course of courses) db.upsertCourse({ id: course.id, courseId: course.course_code, name: course.id, isAvailable: true });
 const first=db.startRun();storeRecording(db,'a',record(), 'student');db.finishRun(first,'completed',1);
 let attempts=0;const client={folderSessions:async()=>[{Id:id},{Id:folder}],recording:async()=>{attempts++;throw new Error('Temporary failure');}};
 const result=await syncPanopto({database:db,session,config:{downloadDir:dir,panoptoFolders:{a:[folder],b:[folder]}},courses,limitRecordings:1,client});
 assert.equal(attempts,1);assert.equal(result.deferred,3);assert.equal(result.status,'partial');
 assert.equal(getRecordings(db,['a'])[0].transcripts.English.captions.length,2);
 assert.equal(getRecordings(db,['a'])[0].presence,'current');
});
test('download only follows supported HTTPS hosts and never forwards Panopto cookies to CDN',async t=>{
 const {db,dir}=archive(t);assert.throws(()=>allowedMediaUrl('http://abdn.cloud.panopto.eu/test'));
 assert.throws(()=>allowedMediaUrl('https://abdn.cloud.panopto.eu.evil.test/file'));
 const requests: {url: string; headers: Record<string,string>}[]=[];const client={context:{cookies:async()=>[{name:'session',value:'synthetic'}]},recording:async()=>({record:{id,title:'Test',downloadable:true},downloadUrl:'https://abdn.cloud.panopto.eu/allowed.mp4'})};
 const progress: string[]=[];
 const result=await downloadRecording({client,session,database:db,config:{downloadDir:dir},courseId:'a',id,onProgress:message=>progress.push(message),fetchImpl:async(url,options)=>{
   requests.push({url,headers:options.headers});
   return requests.length===1?new Response(null,{status:302,headers:{location:'https://download.cdn.cloud.panopto.eu/allowed.mp4'}}):new Response(new Uint8Array([1,2,3]),{headers:{'content-type':'video/mp4','content-length':'3'}});
 }});
 assert.equal(requests[0].headers.Cookie,'session=synthetic');assert.equal(requests[1].headers.Cookie,undefined);
 assert.ok('path' in result);assert.equal(result.bytes,3);assert.equal(fs.readFileSync(result.path).length,3);
 assert.match(progress.at(-1) ?? '',/saved.*3 bytes/);
 assert.doesNotMatch(progress.join(' '),/https|session|cookie/i);
 assert.equal(db.db.prepare('SELECT COUNT(*) n FROM recording_assets').get()?.n,1);
});
test('oversized and HTML downloads leave no file or catalogue entry',async t=>{
 const {db,dir}=archive(t);const client={context:{cookies:async()=>[]},recording:async()=>({record:{id,title:'Test',downloadable:true},downloadUrl:'https://abdn.cloud.panopto.eu/allowed.mp4'})};
 for(const type of ['video/mp4','text/html'])await assert.rejects(downloadRecording({client,session,database:db,config:{downloadDir:dir},courseId:'a',id,maxBytes:2,fetchImpl:async()=>new Response(new Uint8Array([1,2,3]),{headers:{'content-type':type}})}));
 assert.deepEqual(fs.readdirSync(path.join(dir,'_panopto-media',id)),[]);assert.equal(db.db.prepare('SELECT COUNT(*) n FROM recording_assets').get()?.n,0);
});

test('an unsolicited partial-content response is not catalogued as a complete video',async t=>{
 const {db,dir}=archive(t);
 const client={context:{cookies:async()=>[]},recording:async()=>({record:{id,title:'Test',downloadable:true},downloadUrl:'https://abdn.cloud.panopto.eu/allowed.mp4'})};
 await assert.rejects(downloadRecording({client,session,database:db,config:{downloadDir:dir},courseId:'a',id,fetchImpl:async()=>new Response(new Uint8Array([1,2,3]),{status:206,headers:{'content-type':'video/mp4','content-range':'bytes 0-2/100'}})}),/206/);
 assert.equal(db.db.prepare('SELECT COUNT(*) n FROM recording_assets').get()?.n,0);
});
