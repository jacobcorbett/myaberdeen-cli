import test from 'node:test';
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
function archive(t: TestContext) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'myab-panopto-test-'));
 const db=new ArchiveDatabase(path.join(dir,'test.sqlite'));
 t.after(()=>{try{db.close();}catch(e){if(errorCode(e)!=='ERR_INVALID_STATE')throw e;}fs.rmSync(dir,{recursive:true,force:true});});return {db,dir};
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
 const {db}=archive(t);const run=db.startRun();storeRecording(db,'course-a',record());
 storeRecording(db,'course-b',{...record(),title:'Other course'});
 const count=db.changes({courseIds:['course-a'],since:0,limit:100}).length;
 storeRecording(db,'course-a',{...record(),playback:{position:20}});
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
 const {db}=archive(t);const first=db.startRun();storeRecording(db,'a',record());storeRecording(db,'b',record());db.finishRun(first,'completed',2);
 const second=db.startRun();db.finishSection(second,'a','panopto','partial');
 assert.equal(getRecordings(db,['a'])[0].presence,'current');
 db.finishSection(second,'a','panopto','completed');
 assert.equal(getRecordings(db,['a'])[0].presence,'historical');assert.equal(getRecordings(db,['b'])[0].presence,'current');
});
test('exports readable transcripts without rewriting unchanged files',t=>{
 const {db,dir}=archive(t);db.startRun();storeRecording(db,'a',record());exportRecordings(db,'a',dir);
 const filename=path.join(dir,'recordings',id,'English.srt');const before=fs.statSync(filename).mtimeMs;
 assert.match(fs.readFileSync(filename,'utf8'),/Access control/);exportRecordings(db,'a',dir);assert.equal(fs.statSync(filename).mtimeMs,before);
 assert.match(fs.readFileSync(path.join(dir,'recordings',id,'README.md'),'utf8'),/start=1.25/);
});
test('v2 upgrade makes a private backup and retains existing archive',t=>{
 const {db,dir}=archive(t);db.db.exec('PRAGMA user_version=2');db.close();
 const reopened=new ArchiveDatabase(path.join(dir,'test.sqlite'));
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
   config: { baseUrl: 'https://example.invalid' },
   context: {
     request: { post },
     newPage: async () => { throw new Error('Unexpected browser launch'); },
     cookies: async () => []
   }
 });
}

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
  const { record, downloadUrl } = await readDelivery(client, id, [null, raw, []]);
  assert.deepEqual(languages, ['1', '2']);
  assert.equal(downloadUrl, raw.DownloadUrl);
  storeRecording(db, 'a', record);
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
  await assert.rejects(readDelivery(client, id, [{ Delivery: { ...raw.Delivery, AvailableCaptions: [null] } }, []]), /language/);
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
  storeRecording(db, 'a', record());
  storeRecording(db, 'a', { ...record(), id: folder, url: viewerUrl(folder), title: 'Second lecture' });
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
  storeRecording(db, 'a', record());
  db.db.prepare("INSERT INTO recording_assets VALUES('a',?,'video','hash','example',9223372036854775807,'checked')").run(folder);
  assert.deepEqual(getRecordings(db, ['a'])[0].assets, []);
  storeRecording(db, 'a', { ...record(), id: folder });
  assert.throws(() => getRecordings(db, ['a']), RangeError);
  assert.equal(db.db.isTransaction, false);
  db.db.exec('DROP TABLE recording_assets');
});

test('brief releases the recording iterator after a provenance conversion error', t => {
  const { db } = archive(t);
  db.upsertCourse({ id: 'a', courseId: 'EX1000' });
  db.startRun();
  storeRecording(db, 'a', record());
  db.db.exec("UPDATE record_state SET last_seen_run=9223372036854775807 WHERE dataset='recordings'");
  assert.throws(() => brief(db, { databasePath: db.path }, ['a']), RangeError);
  assert.equal(db.db.isTransaction, false);
  db.db.exec('DROP TABLE recordings');
});

test('brief batches scoped recordings, retaining title ties, course-specific assets and presence', t => {
  const { db } = archive(t);
  for (const key of ['b', 'a', 'empty', 'other']) db.upsertCourse({ id: key, courseId: key });
  storeRecording(db, 'b', record());
  db.startRun();
  storeRecording(db, 'a', record());
  storeRecording(db, 'b', { ...record(), id: folder, title: 'Earlier' });
  storeRecording(db, 'other', record());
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
  storeRecording(db, 'a', record());
  const update = db.db.prepare('UPDATE recordings SET json=? WHERE course_id=? AND id=?');
  for (const duration of ['', '   ', '1800s', 'Infinity', '1e999', true, [1800]]) {
    update.run(JSON.stringify({ ...record(), duration }), 'a', id);
    assert.throws(() => getRecordings(db, ['a']), /Invalid archived recording/);
  }
});

test('invalid archived transcripts are rejected only within the requested scope', t => {
  const { db } = archive(t);
  storeRecording(db, 'a', record());
  storeRecording(db, 'b', record());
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
    database: db, config: { downloadDir: dir }, courseId: 'a', id,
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
  const { db } = archive(t);
  const progress: string[] = [];
  let listings = 0;
  const result = await syncPanopto({
    database: db,
    config: { panoptoFolders: { a: [folder], b: [folder] } },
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
 const {db}=archive(t);
 const courses = [
   { id: 'a', course_code: 'CS1000_27', available: 1 },
   { id: 'b', course_code: 'CS1000_27', available: 1 }
 ] satisfies Pick<CourseRow, 'id' | 'course_code' | 'available'>[];
 for (const course of courses) db.upsertCourse({ id: course.id, courseId: course.course_code, name: course.id, isAvailable: true });
 const first=db.startRun();storeRecording(db,'a',record());db.finishRun(first,'completed',1);
 let attempts=0;const client={folderSessions:async()=>[{Id:id},{Id:folder}],recording:async()=>{attempts++;throw new Error('Temporary failure');}};
 const result=await syncPanopto({database:db,config:{panoptoFolders:{a:[folder],b:[folder]}},courses,limitRecordings:1,client});
 assert.equal(attempts,1);assert.equal(result.deferred,3);assert.equal(result.status,'partial');
 assert.equal(getRecordings(db,['a'])[0].transcripts.English.captions.length,2);
 assert.equal(getRecordings(db,['a'])[0].presence,'current');
});
test('download only follows supported HTTPS hosts and never forwards Panopto cookies to CDN',async t=>{
 const {db,dir}=archive(t);assert.throws(()=>allowedMediaUrl('http://abdn.cloud.panopto.eu/test'));
 assert.throws(()=>allowedMediaUrl('https://abdn.cloud.panopto.eu.evil.test/file'));
 const requests: {url: string; headers: Record<string,string>}[]=[];const client={context:{cookies:async()=>[{name:'session',value:'synthetic'}]},recording:async()=>({record:{id,title:'Test',downloadable:true},downloadUrl:'https://abdn.cloud.panopto.eu/allowed.mp4'})};
 const progress: string[]=[];
 const result=await downloadRecording({client,database:db,config:{downloadDir:dir},courseId:'a',id,onProgress:message=>progress.push(message),fetchImpl:async(url,options)=>{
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
 for(const type of ['video/mp4','text/html'])await assert.rejects(downloadRecording({client,database:db,config:{downloadDir:dir},courseId:'a',id,maxBytes:2,fetchImpl:async()=>new Response(new Uint8Array([1,2,3]),{headers:{'content-type':type}})}));
 assert.deepEqual(fs.readdirSync(path.join(dir,'_panopto-media',id)),[]);assert.equal(db.db.prepare('SELECT COUNT(*) n FROM recording_assets').get()?.n,0);
});

test('an unsolicited partial-content response is not catalogued as a complete video',async t=>{
 const {db,dir}=archive(t);
 const client={context:{cookies:async()=>[]},recording:async()=>({record:{id,title:'Test',downloadable:true},downloadUrl:'https://abdn.cloud.panopto.eu/allowed.mp4'})};
 await assert.rejects(downloadRecording({client,database:db,config:{downloadDir:dir},courseId:'a',id,fetchImpl:async()=>new Response(new Uint8Array([1,2,3]),{status:206,headers:{'content-type':'video/mp4','content-range':'bytes 0-2/100'}})}),/206/);
 assert.equal(db.db.prepare('SELECT COUNT(*) n FROM recording_assets').get()?.n,0);
});
