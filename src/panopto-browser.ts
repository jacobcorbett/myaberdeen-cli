import type { APIRequestContext, APIResponse, BrowserContext, Page, Response } from 'playwright-core';
import type { Config, JsonReader } from './types.ts';
import type { Recording, Transcript } from './panopto-data.ts';
import { AuthenticationRequiredError } from './browser.ts';
import { PANOPTO_ORIGIN, recordingId, viewerUrl, normaliseCaptions, normaliseDuration, isList, isFiniteNumber } from './panopto-data.ts';
import { isRecord, throwIfAborted } from './io.ts';

type ReadResponse = Pick<APIResponse<unknown>, 'status' | 'headers' | 'dispose' | 'json'>;
type PostOptions = NonNullable<Parameters<APIRequestContext['post']>[1]>;
type ReadBody =
  | { data?: { queryParameters: Record<string, string | number | boolean | null> }; form?: never }
  | { form: { deliveryId: string; getCaptions: 'true'; language: string; responseType: 'json' }; data?: never };
type PanoptoContext = Pick<BrowserContext, 'newPage' | 'cookies'> & {
  request: { post(url: string, options: PostOptions): Promise<ReadResponse> };
};

export interface PanoptoSession extends JsonReader {
  config: Pick<Config, 'baseUrl'>;
  context: PanoptoContext | null;
}

interface SessionRow {
  Id: string;
  FolderName?: string | null;
}

function hasContentRange(response: Pick<ReadResponse, 'headers'>) {
  return Object.keys(response.headers()).some(name => name.toLowerCase() === 'content-range');
}

function hasDelivery(value: unknown): value is { Delivery: Record<string, unknown> } & Record<string, unknown> {
  return isRecord(value) && isRecord(value.Delivery);
}

function optionalRows(value: unknown): unknown[] {
  if (value == null) return [];
  if (!isList(value)) throw new Error('Unexpected Panopto list.');
  return value;
}

function optionalNumber(value: unknown) {
  if (value == null || isFiniteNumber(value)) return value;
  throw new Error('Unexpected Panopto number.');
}

function optionalText(value: unknown) {
  if (value == null || typeof value === 'string') return value;
  throw new Error('Unexpected Panopto text.');
}

export class PanoptoAccessError extends Error {}
export function panoptoAuthRequired() {
  return new AuthenticationRequiredError('Panopto sign-in is required. Run: myab panopto-login');
}
// Uses only the existing Chrome context and the site's ordinary sign-in flow.
// No OAuth client, copied credentials, or cross-origin Blackboard headers.
export class PanoptoClient {
  readonly context: PanoptoContext;
  readonly blackboard: JsonReader;
  private readonly baseUrl: string;
  private readonly signal?: AbortSignal;
  private readonly interactive: boolean;
  private activePage?: Page;

  constructor(session: PanoptoSession, { signal, interactive = false }: { signal?: AbortSignal; interactive?: boolean } = {}) {
    if (!session.context) throw new Error('Open the browser session before accessing Panopto.');
    this.blackboard = session;
    this.baseUrl = session.config.baseUrl;
    this.context = session.context;
    this.signal = signal;
    this.interactive = interactive;
  }
  private get page() {
    if (!this.activePage) throw new Error('Open Panopto before navigating.');
    return this.activePage;
  }
  async open() {
    this.activePage = await this.context.newPage();
    await this.page.route('**/*', route => route.request().resourceType() === 'media' ? route.abort() : route.continue());
    await this.navigate(`${PANOPTO_ORIGIN}/Panopto/Pages/Sessions/List.aspx`);
    return this;
  }
  async navigate(url: string) {
    throwIfAborted(this.signal);
    if (new URL(url).origin !== PANOPTO_ORIGIN) throw new Error('Refusing a page outside the Panopto origin.');
    try {
      await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      const deadline = Date.now() + (this.interactive ? 15 * 60_000 : 20_000);
      let panoptoClicked = false, blackboardClicked = false;
      while (Date.now() < deadline) {
        throwIfAborted(this.signal);
        const current = new URL(this.page.url());
        if (current.origin === PANOPTO_ORIGIN && !/\/Auth\//i.test(current.pathname)) {
          // Wait for delayed redirects before treating a login landing page as success.
          await this.page.waitForTimeout(750);
          const final = new URL(this.page.url());
          if (final.origin === PANOPTO_ORIGIN && !/\/Auth\//i.test(final.pathname)) return;
        }
        if (current.origin === PANOPTO_ORIGIN && !panoptoClicked) {
          const provider = this.page.locator('#providerDropdown');
          const button = this.page.locator('#PageContentPlaceholder_loginControl_externalLoginButton');
          if (await provider.isVisible() && await button.isVisible()) {
            const available = await provider.locator('option').evaluateAll(es => es.map(e => e instanceof HTMLOptionElement ? e.value : null));
            if (!available.includes('BlackboardUltraLTI')) throw panoptoAuthRequired();
            await provider.selectOption('BlackboardUltraLTI'); await button.click(); panoptoClicked = true;
          }
        } else if (current.origin === this.baseUrl && !blackboardClicked) {
          const button = this.page.getByRole('link', { name: 'Sign In', exact: true }).or(this.page.getByRole('button', { name: 'Sign In', exact: true })).first();
          if (await button.isVisible()) { await button.click(); blackboardClicked = true; }
        }
        await this.page.waitForTimeout(500);
      }
      throw panoptoAuthRequired();
    } catch (error) {
      if (error instanceof AuthenticationRequiredError || this.signal?.aborted) throw error;
      throw new Error('Could not load Panopto through the normal browser flow. Retry, or run myab panopto-login.');
    }
  }
  async readJson(route: string, body: ReadBody): Promise<unknown> {
    const url = new URL(route, PANOPTO_ORIGIN);
    if (url.origin !== PANOPTO_ORIGIN || !['/Panopto/Services/Data.svc/GetSessions', '/Panopto/Pages/Viewer/DeliveryInfo.aspx'].includes(url.pathname)) throw new Error('Unsupported Panopto read endpoint.');
    for (let attempt = 0; attempt < 3; attempt++) {
      throwIfAborted(this.signal);
      let response: ReadResponse;
      try { response = await this.context.request.post(url.href, { ...body, maxRedirects: 0, timeout: 30_000, headers: { Accept: 'application/json' } }); }
      catch { throw new Error('Panopto request failed; no response was archived.'); }
      try {
        const status = response.status();
        if (status === 401 || status >= 300 && status < 400) throw panoptoAuthRequired();
        if (status === 403) throw new PanoptoAccessError('Panopto denied access to this folder or recording.');
        if (status === 404) throw new PanoptoAccessError('Panopto recording or folder is unavailable.');
        if ((status === 429 || status >= 500) && attempt < 2) {
          const retry = Number(response.headers()['retry-after']);
          await this.page.waitForTimeout(Math.min(10_000, Number.isFinite(retry) && retry > 0 ? retry * 1000 : 1000 * (attempt + 1))); continue;
        }
        if (status !== 200) throw new Error(`Panopto read failed (HTTP ${status}).`);
        if (hasContentRange(response)) throw new Error('Partial Panopto JSON response. Retry the request.');
        try { return await response.json(); } catch { throw panoptoAuthRequired(); }
      } finally { await response.dispose(); }
    }
  }
  async sessions({ query = null, folder = null }: { query?: string | null; folder?: string | null } = {}) {
    if (!query && !folder) throw new Error('Panopto enumeration requires an explicit course search or folder.');
    const results: SessionRow[] = [], seen = new Set<string>(), subfolders = new Set<string>();
    let advertised = 0;
    for (let page = 0; page < 200; page++) {
      const payload = await this.readJson('/Panopto/Services/Data.svc/GetSessions', { data: { queryParameters: {
        query, sortColumn: 1, sortAscending: false, maxResults: 25, page, startDate: null, endDate: null,
        folderID: folder ? recordingId(folder) : null, bookmarked: false, getFolderData: !!folder,
        isSharedWithMe: false, isSubscriptionsPage: false, includeArchived: true,
        includeArchivedStateCount: false, sessionListOnlyArchived: false, includePlaylists: false
      } } });
      const data = isRecord(payload) ? payload.d : undefined;
      checkPanoptoResponse(payload);
      checkPanoptoResponse(data);
      if (!isRecord(data) || !isList(data.Results) || typeof data.TotalNumber !== 'number'
        || !Number.isSafeInteger(data.TotalNumber) || data.TotalNumber < 0) throw new Error('Unexpected Panopto session-list response; completeness is unknown.');
      for (const child of optionalRows(data.Subfolders)) {
        if (!isRecord(child)) throw new Error('Invalid Panopto subfolder.');
        checkPanoptoResponse(child);
        subfolders.add(recordingId(child.ID || child.Id || child.FolderID));
      }
      for (const item of data.Results) {
        if (!isRecord(item)) throw new Error('Invalid Panopto session.');
        checkPanoptoResponse(item);
        optionalText(item.FolderName);
        const id = recordingId(item.DeliveryID);
        if (seen.has(id)) throw new Error('Panopto pagination repeated a recording; completeness is unknown.');
        seen.add(id); results.push({ ...item, Id: id });
      }
      advertised = Math.max(advertised, data.TotalNumber);
      if (results.length >= advertised) return Object.assign(results, { subfolders: [...subfolders] });
      if (!data.Results.length) throw new Error('Panopto pagination ended before the advertised total.');
    }
    throw new Error('Panopto pagination limit reached; completeness is unknown.');
  }
  searchSessions(code: string) { return this.sessions({ query: `"${code.replace(/[^a-z0-9]/gi, '')}"` }); }
  async folderSessions(id: string) {
    const folders = new Set([recordingId(id)]), recordings = new Map<string, SessionRow>();
    for (const folder of folders) {
      if (folders.size > 200) throw new Error('Panopto subfolder limit reached; completeness is unknown.');
      const rows = await this.sessions({ folder });
      for (const child of rows.subfolders) folders.add(child);
      for (const row of rows) recordings.set(row.Id, row);
    }
    return [...recordings.values()];
  }
  async launchLti(route: string, courseId: string) {
    const url = new URL(route, this.baseUrl);
    if (url.origin !== this.baseUrl || url.pathname !== '/webapps/blackboard/execute/blti/launchLink'
      || url.searchParams.get('course_id') !== courseId || !/^_\d+_\d+$/.test(url.searchParams.get('content_id') || '')) throw new Error('Invalid course-scoped Panopto launch link.');
    try {
      await this.page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await this.page.waitForURL(u => u.origin === PANOPTO_ORIGIN && /\/Pages\/(Viewer|Embed)\.aspx$/.test(u.pathname), { timeout: 30_000 });
      return recordingId(new URL(this.page.url()).searchParams.get('id'));
    } catch { throw panoptoAuthRequired(); }
  }
  async recording(id: string) {
    id = recordingId(id);
    const payloads: unknown[] = [], pending: Promise<void>[] = [];
    let partial = false;
    const checkDelivery = () => {
      if (partial) throw new Error('Partial Panopto delivery response.');
    };
    const listener = (response: Response) => {
      const u = new URL(response.url());
      if (u.origin !== PANOPTO_ORIGIN || u.pathname !== '/Panopto/Pages/Viewer/DeliveryInfo.aspx') return;
      if (response.status() !== 200 || hasContentRange(response)) { partial = true; return; }
      pending.push((async () => {
        try {
          const payload: unknown = await response.json();
          checkPanoptoResponse(payload);
          payloads.push(payload);
        } catch { partial = true; }
      })());
    };
    this.page.on('response', listener);
    try {
      await this.navigate(viewerUrl(id));
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        throwIfAborted(this.signal);
        await Promise.allSettled(pending);
        checkDelivery();
        const meta = payloads.find(hasDelivery);
        if (meta && (!meta.Delivery.HasCaptions || payloads.some(isList))) break;
        await this.page.waitForTimeout(250);
      }
      const received = payloads.length;
      const delivery = await readDelivery(this, id, payloads);
      await Promise.allSettled(pending);
      checkDelivery();
      for (const payload of payloads.slice(received)) {
        if (hasDelivery(payload)) checkPanoptoResponse(payload.Delivery);
        if (isList(payload)) checkViewerCaptions(payload, delivery.record.transcripts);
      }
      return delivery;
    } catch (error) {
      if (error instanceof AuthenticationRequiredError || error instanceof PanoptoAccessError || this.signal?.aborted) throw error;
      // Playwright errors can contain signed SSO/media URLs and request data.
      throw new Error('Could not read a complete Panopto recording; existing data retained.');
    } finally { this.page.off('response', listener); await Promise.allSettled(pending); }
  }
  async close() { await this.activePage?.close(); }
}

function checkPanoptoResponse(value: unknown) {
  if (!isRecord(value)) return;
  for (const [key, field] of Object.entries(value)) {
    const error = /^(?:errors?|errorCode|errorMessage|hasErrors?|isError|isPartial)$/i.test(key);
    if (error && field && field !== '0' && !(isList(field) && !field.length)
      || /^(?:success|isSuccess|isSuccessful)$/i.test(key) && field === false) {
      throw new Error('Panopto reported an error. Previous recordings and captions retained.');
    }
  }
}

function captionTrack(rows: unknown) {
  if (isList(rows)) rows.forEach(checkPanoptoResponse);
  const captions = normaliseCaptions(rows);
  if (!captions.length || captions.some(cue => !cue.text.trim())) throw new Error('Incomplete Panopto captions; previous transcript retained.');
  return captions;
}

function checkViewerCaptions(rows: unknown[], transcripts: Record<string, Transcript>) {
  const tracks = Object.values(transcripts);
  if (!tracks.length && !rows.length) return;
  const count = captionTrack(rows).length;
  if (!tracks.some(track => track.captions.length >= count)) {
    throw new Error('Fewer captions than the Panopto viewer returned; previous transcript retained.');
  }
}

export async function readDelivery(client: Pick<PanoptoClient, 'readJson'>, id: string, payloads: readonly unknown[]) {
  const raw = payloads.find(hasDelivery);
  if (!raw) throw new PanoptoAccessError('Panopto did not expose recording metadata; it may be unavailable or require sign-in.');
  const d = raw.Delivery;
  if (recordingId(d.PublicID) !== id) throw new Error('Panopto returned a different recording; nothing was archived.');
  if (d.HasCaptions !== undefined && typeof d.HasCaptions !== 'boolean') throw new Error('Invalid caption availability.');
  for (const payload of payloads) {
    checkPanoptoResponse(payload);
    if (hasDelivery(payload)) checkPanoptoResponse(payload.Delivery);
  }
  const languages = optionalRows(d.AvailableCaptions);
  const viewer = payloads.filter(isList);
  if (d.HasCaptions && !viewer.length) throw new Error('Panopto captions did not load; existing transcript retained.');
  if (!languages.length && (d.HasCaptions || viewer.some(rows => rows.length))) throw new Error('Caption languages were missing; previous transcript retained.');
  if (languages.length && d.HasCaptions === false) throw new Error('Conflicting Panopto caption availability.');
  const transcripts: Record<string, Transcript> = {};
  for (const track of languages) {
    checkPanoptoResponse(track);
    if (!isRecord(track) || typeof track.Language !== 'number' || !Number.isSafeInteger(track.Language)) throw new Error('Unknown caption language.');
    const language = String(track.Language);
    if (Object.hasOwn(transcripts, language)) throw new Error('Repeated Panopto caption language.');
    const captionRows = await client.readJson('/Panopto/Pages/Viewer/DeliveryInfo.aspx', { form: { deliveryId: id, getCaptions: 'true', language, responseType: 'json' } });
    transcripts[language] = { language: track.Language, automatic: track.ShowDisclaimer === true, captions: captionTrack(captionRows) };
  }
  for (const rows of viewer) checkViewerCaptions(rows, transcripts);
  const downloadUrl = optionalText(raw.DownloadUrl) ?? null;
  const record = {
    id, url: viewerUrl(id), title: optionalText(d.SessionName) || '', description: optionalText(d.SessionAbstract) || '',
    folderId: optionalText(d.SessionGroupPublicID) || null, folderName: optionalText(d.SessionGroupLongName) || optionalText(d.SessionGroupShortName) || '',
    duration: optionalNumber(normaliseDuration(d.Duration)), startTime: isFiniteNumber(d.SessionStartTime) ? new Date((d.SessionStartTime - 11644473600) * 1000).toISOString() : null, owner: optionalText(d.OwnerDisplayName) || '',
    aiSummary: typeof d.AISummary === 'string' ? d.AISummary : '',
    aiKeyPoints: optionalRows(d.AIKeyPoints).filter(x => typeof x === 'string'),
    chapters: optionalRows(d.AIChapters).flatMap(x => isRecord(x) && isFiniteNumber(x.Start) && typeof x.Summary === 'string'
      ? [{ start: x.Start, end: optionalNumber(x.End), title: x.Summary, aiGenerated: true }] : []),
    contents: optionalRows(d.Timestamps).flatMap(x => {
      if (!isRecord(x) || !x.ShowInTableOfContents || !isFiniteNumber(x.Time)) return [];
      const type = x.EventTargetType || '';
      if (typeof type !== 'string' && !isFiniteNumber(type)) throw new Error('Invalid timestamp type.');
      return [{ start: x.Time, title: optionalText(x.Caption) || '', type, sequence: optionalNumber(x.ObjectSequenceNumber) || null }];
    }),
    transcripts,
    hasCaptions: languages.length > 0, downloadable: !!downloadUrl,
    playback: { position: optionalNumber(raw.LastViewingPosition) ?? null, percentCompleted: optionalNumber(raw.CompletionPercentage) ?? null }
  } satisfies Recording;
  // Raw responses contain user identifiers and expiring URLs: never persist them.
  return { record, downloadUrl };
}
