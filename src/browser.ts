import fs from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import type { APIResponse, Browser, BrowserContext, Locator, Page, Request } from 'playwright-core';
import type { BinaryReader, BinaryResponse, Config, FileValidators, JsonReader } from './types.ts';
import { hasId, reportedFailure } from './api.ts';
import { spawn } from 'node:child_process';
import { prepareLocalState } from './config.ts';
import { errorCode, isRecord, safeMessage, throwIfAborted } from './io.ts';
import { setTimeout as delay } from 'node:timers/promises';

export class AuthenticationRequiredError extends Error {
  constructor(message = 'The MyAberdeen session is not authenticated. Run: myab login') {
    super(message);
    this.name = 'AuthenticationRequiredError';
  }
}

type SessionConfig = Pick<Config, 'baseUrl'> & Partial<Pick<Config, 'stateDir' | 'profileDir' | 'chromePath' | 'downloadDir'>>;
type SessionOptions = { headless?: boolean; signal?: AbortSignal; retries?: number };
type RequestOptions = { headers: Record<string, string>; timeout: number; maxRedirects: number };
type Response = Pick<APIResponse<unknown>, 'status' | 'headers' | 'dispose'>
  & Partial<Pick<APIResponse<unknown>, 'ok' | 'body' | 'json' | 'url'>>;

interface RequestClient {
  get(url: string, options: RequestOptions & { maxRetries: number; signal?: AbortSignal }): Promise<Response>;
  dispose?(): Promise<void>;
}

export interface SignInControl extends Pick<Locator, 'click' | 'isVisible'> {
  or(other: SignInControl): SignInControl;
  first(): SignInControl;
}

interface AuthenticationPage {
  reload?: Page['reload'];
  url?: Page['url'];
  getByRole?(role: 'link' | 'button', options: { name: string; exact: boolean }): SignInControl;
  waitForURL?(predicate: (url: URL) => boolean, options: { timeout: number; waitUntil: 'domcontentloaded' }): Promise<void>;
}

function launchConfig(config: SessionConfig) {
  const { stateDir, profileDir, chromePath, downloadDir } = config;
  if (!stateDir || !profileDir || !chromePath || !downloadDir) throw new Error('Incomplete Chrome session configuration.');
  return { stateDir, profileDir, chromePath, downloadDir };
}

export class BlackboardSession implements JsonReader, BinaryReader {
  readonly config: SessionConfig;
  readonly signal?: AbortSignal;
  readonly retries: number;
  readonly stats = { requests: 0, retries: 0, fileBytes: 0, notModified: 0 };
  readonly headless: boolean;
  private activeContext: BrowserContext | { request: RequestClient } | null = null;
  private activePage: Page | AuthenticationPage | null = null;
  private browser: Browser | null = null;
  private launcher: ChildProcess | null = null;
  private verifiedId?: string;
  private closing: Promise<void> | null = null;
  fileRequest: RequestClient | null = null;
  xsrfToken: string | null = null;

  get context(): BrowserContext {
    if (!this.activeContext || !('newPage' in this.activeContext)) throw new Error('Chrome session is not open.');
    return this.activeContext;
  }
  set context(context: { request: RequestClient }) { this.activeContext = context; }

  get page(): Page {
    if (!this.activePage || !('goto' in this.activePage)) throw new Error('Chrome page is not open.');
    return this.activePage;
  }
  set page(page: AuthenticationPage) { this.activePage = page; }

  constructor(config: SessionConfig, { headless = true, signal, retries = 2 }: SessionOptions = {}) {
    this.config = config;
    this.signal = signal;
    this.retries = retries;
    this.headless = headless;
  }

  // Playwright navigation/launch diagnostics can contain SSO URLs and headers.
  private async redact<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (error instanceof AuthenticationRequiredError || error instanceof HttpError || this.signal?.aborted) throw error;
      const message = safeMessage(error);
      if (error instanceof Error && message === error.message) throw error;
      throw new Error(message);
    }
  }

  async open({ requireAuthentication = true } = {}) {
    return this.redact(async () => {
      const { chromium } = await import('playwright-core');
      throwIfAborted(this.signal);
      const config = launchConfig(this.config);
      prepareLocalState(config);
      if (!fs.existsSync(config.chromePath)) {
        throw new Error(`Google Chrome was not found at ${config.chromePath}`);
      }
      this.assertProfileAvailable(config.profileDir);
      this.context = await chromium.launchPersistentContext(config.profileDir, {
        executablePath: config.chromePath,
        headless: this.headless,
        acceptDownloads: true,
        viewport: { width: 1280, height: 900 },
        args: ['--password-store=basic', '--use-mock-keychain', '--disable-sync', '--disable-background-networking', '--restore-last-session', '--new-window', '--start-maximized']
      });
      // Cancellation may have finished cleanup while Chrome was still launching.
      // Make the newly returned context eligible for the caller's final cleanup.
      this.closing = null;
      throwIfAborted(this.signal);
      this.context.on('request', request => this.captureXsrf(request));
      this.page = this.context.pages()[0] || await this.context.newPage();
      await this.page.goto(`${this.config.baseUrl}/ultra/course`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await this.page.bringToFront();
      await this.waitForXsrf(15_000);
      if (requireAuthentication) await this.ensureAuthentication();
      return this;
    });
  }

  async openInteractive() {
    return this.redact(async () => {
      const { chromium } = await import('playwright-core');
      throwIfAborted(this.signal);
      const config = launchConfig(this.config);
      prepareLocalState(config);
      this.assertProfileAvailable(config.profileDir);
      const portFile = `${config.profileDir}/DevToolsActivePort`;
      try { fs.unlinkSync(portFile); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
      if (!fs.existsSync(config.chromePath)) throw new Error('Configured Google Chrome executable was not found. Run: myab doctor');
      await new Promise<void>((resolve, reject) => {
        this.launcher = spawn(config.chromePath, [
          `--user-data-dir=${config.profileDir}`, '--remote-debugging-address=127.0.0.1',
          '--remote-debugging-port=0', '--no-first-run', '--password-store=basic', '--use-mock-keychain',
          '--disable-sync', '--new-window', `${this.config.baseUrl}/ultra/course`
        ], { stdio: 'ignore' });
        this.launcher.once('error', () => reject(new Error('Could not launch the configured Google Chrome executable.')));
        this.launcher.once('spawn', resolve);
      });
      const deadline = Date.now() + 30_000;
      while (!fs.existsSync(portFile) && Date.now() < deadline) {
        throwIfAborted(this.signal);
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      if (!fs.existsSync(portFile)) throw new Error('Chrome did not start its local debugging connection.');
      const port = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
      this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      this.closing = null;
      throwIfAborted(this.signal);
      this.context = this.browser.contexts()[0];
      this.context.on('request', request => this.captureXsrf(request));
      this.page = this.context.pages().find(page => page.url().includes('abdn.blackboard.com'))
        || this.context.pages()[0]
        || await this.context.newPage();
      await this.page.bringToFront();
      return this;
    });
  }

  captureXsrf(request: Pick<Request, 'url' | 'headers'>) {
    if (new URL(request.url()).origin !== new URL(this.config.baseUrl).origin) return;
    const token = request.headers()['x-blackboard-xsrf'];
    if (token) this.xsrfToken = token;
  }

  async waitForXsrf(timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (!this.xsrfToken && Date.now() < deadline) {
      throwIfAborted(this.signal);
      await this.page.waitForTimeout(250);
    }
    return this.xsrfToken;
  }

  async verifyAuthentication(): Promise<{ id: string; userName?: string | null; name?: { given?: string | null } | null }> {
    return this.redact(async () => {
      if (!this.xsrfToken) {
        if (!this.activePage?.reload) throw new AuthenticationRequiredError();
        await this.activePage.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });
        await this.waitForXsrf(15_000);
      }
      if (!this.xsrfToken) throw new AuthenticationRequiredError();
      const user = await this.getJson('/learn/api/v1/users/me?expand=systemRoles,insRoles', { allowAuthError: true });
      if (!hasId(user) || reportedFailure(user) || (user.userName != null && typeof user.userName !== 'string')
          || (user.name != null && (!isRecord(user.name) || (user.name.given != null && typeof user.name.given !== 'string')))) {
        throw new AuthenticationRequiredError();
      }
      this.verifiedId = user.id;
      return user;
    });
  }

  async ensureAuthentication() {
    return this.redact(async () => {
      try {
        return await this.verifyAuthentication();
      } catch (error) {
        if (!(error instanceof AuthenticationRequiredError)) throw error;
      }

      // A Blackboard session can expire while the university SSO session is still
      // valid. Follow the site's own sign-in entry once to reuse that session.
      // Never interact with password, MFA, account-choice or consent prompts.
      const page: AuthenticationPage | null = this.activePage;
      if (!page?.url || !page.getByRole || !page.waitForURL || new URL(page.url()).origin !== new URL(this.config.baseUrl).origin) {
        throw new AuthenticationRequiredError();
      }
      const signIn = page.getByRole('link', { name: 'Sign In', exact: true })
        .or(page.getByRole('button', { name: 'Sign In', exact: true })).first();
      if (!await signIn.isVisible()) throw new AuthenticationRequiredError();
      this.xsrfToken = null;
      try {
        await signIn.click({ timeout: 10_000 });
        await page.waitForURL(url => url.origin === new URL(this.config.baseUrl).origin
          && url.pathname.startsWith('/ultra/'), { timeout: 30_000, waitUntil: 'domcontentloaded' });
      } catch (error) {
        // Browser timeout messages may contain SSO URLs. Keep diagnostics private.
        if (isRecord(error) && error.name === 'TimeoutError') throw new AuthenticationRequiredError();
        throw new Error('Could not complete the MyAberdeen sign-in redirect. Retry the command.');
      }
      await this.waitForXsrf(15_000);
      return await this.verifyAuthentication();
    });
  }

  headers() {
    if (!this.xsrfToken) throw new AuthenticationRequiredError();
    return {
      Accept: 'application/json',
      'X-Blackboard-XSRF': this.xsrfToken,
      'X-Requested-With': 'XMLHttpRequest'
    };
  }

  private assertProfileAvailable(profileDir: string) {
    // lstat also detects Chrome's dangling lock symlink. Never delete a live/stale lock here.
    try { fs.lstatSync(`${profileDir}/SingletonLock`); }
    catch (error) { if (errorCode(error) === 'ENOENT') return; throw error; }
    throw new Error('The dedicated MyAberdeen Chrome profile is locked. Close that Chrome window and retry. If it remains locked, restart Chrome normally; do not remove a live profile lock.');
  }

  requestUrl(route: string) {
    const url = new URL(route, this.config.baseUrl);
    if (url.origin !== new URL(this.config.baseUrl).origin || url.username || url.password) {
      throw new Error('Refusing a request outside the Blackboard origin.');
    }
    return url.href;
  }

  async request(route: string, options: RequestOptions, { fileRedirects = false } = {}) {
    let url = this.requestUrl(route);
    for (let redirects = 0; redirects <= 5; redirects++) {
      const external = new URL(url).origin !== new URL(this.config.baseUrl).origin;
      if (external && !this.fileRequest) {
        const { request } = await import('playwright-core');
        throwIfAborted(this.signal);
        this.fileRequest = await request.newContext();
      }
      const client: RequestClient | null | undefined = external ? this.fileRequest : this.activeContext?.request;
      if (!client) throw new Error('Chrome session is not open.');
      let response;
      for (let attempt = 0; ; attempt++) {
        throwIfAborted(this.signal);
        const headers: Record<string, string> = external ? { Accept: '*/*' } : options.headers;
        if (external) for (const name of ['If-None-Match', 'If-Modified-Since']) if (options.headers?.[name]) headers[name] = options.headers[name];
        try {
          this.stats.requests++;
          response = await client.get(url, { ...options, headers, maxRedirects: 0, maxRetries: 0, signal: this.signal });
        } catch {
          throwIfAborted(this.signal);
          if (attempt >= this.retries) throw new Error(`Blackboard transport failed for ${new URL(url).pathname}`);
          this.stats.retries++;
          await delay(500 * 2 ** attempt, undefined, { signal: this.signal });
          continue;
        }
        if (![429, 500, 502, 503, 504].includes(response.status()) || attempt >= this.retries) break;
        const retryAfter = response.headers()['retry-after'];
        const seconds = Number(retryAfter);
        const wait = retryAfter ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now()) : 500 * 2 ** attempt;
        await response.dispose();
        this.stats.retries++;
        await delay(Math.min(30_000, Math.max(0, Number.isFinite(wait) ? wait : 1000)), undefined, { signal: this.signal });
      }
      if (![301, 302, 303, 307, 308].includes(response.status())) return response;
      const location = response.headers().location;
      await response.dispose();
      if (!location) throw new Error('Blackboard returned a redirect without a destination.');
      // Validate every hop before attaching headers, including relative redirects.
      const next = new URL(location, url);
      if (fileRedirects && next.protocol === 'https:' && next.hostname.endsWith('.blackboard.com') && !next.username && !next.password) {
        url = next.href;
      } else {
        url = this.requestUrl(next.href);
      }
    }
    throw new Error('Blackboard exceeded the redirect limit.');
  }

  async getJson(route: string, { allowAuthError = false } = {}): Promise<unknown> {
    const url = this.requestUrl(route);
    const response = await this.request(url, {
      headers: this.headers(), timeout: 60_000, maxRedirects: 0
    });
    try {
      if (response.status() === 401 || (allowAuthError && response.status() === 403)) {
        if (allowAuthError) return null;
        throw new AuthenticationRequiredError();
      }
      if (!response.ok?.()) throw new HttpError(response.status(), new URL(url).pathname);
      if (response.status() === 206 || Object.keys(response.headers()).some(key => key.toLowerCase() === 'content-range')) {
        throw new Error('Partial Blackboard JSON response. Retry the request.');
      }
      if (!response.json) throw new Error('Missing JSON response.');
      let data: unknown;
      try { data = await response.json(); } catch { throw new Error(`Invalid JSON from ${new URL(url).pathname}.`); }
      if (this.verifiedId && new URL(url).pathname === '/learn/api/v1/users/me' && hasId(data) && data.id !== this.verifiedId) {
        throw new AuthenticationRequiredError('Blackboard account changed. Sign in again.');
      }
      return data;
    } finally { await response.dispose(); }
  }

  async getBinary(route: string, { etag, lastModified }: FileValidators = {}): Promise<BinaryResponse> {
    const url = this.requestUrl(route);
    const response = await this.request(url, {
      headers: { ...this.headers(), Accept: '*/*', ...(etag ? { 'If-None-Match': etag } : lastModified ? { 'If-Modified-Since': lastModified } : {}) },
      timeout: 120_000,
      maxRedirects: 0
    }, { fileRedirects: true });
    try {
      if (response.status() === 401) throw new AuthenticationRequiredError();
      const headers = response.headers();
      const validators = { etag: headers.etag || null, lastModified: headers['last-modified'] || null };
      if (response.status() === 304) { this.stats.notModified++; return { notModified: true, ...validators }; }
      if (response.status() !== 200 || !response.ok?.()) throw new HttpError(response.status(), new URL(url).pathname);
      if (headers['content-range'] !== undefined) throw new Error('Unexpected byte range in Blackboard file response.');
      if (!response.body || !response.url) throw new Error('Missing file response.');
      const body = Buffer.from(await response.body());
      const length = headers['content-length'];
      const encoding = headers['content-encoding']?.trim().toLowerCase();
      if (length !== undefined && (!encoding || encoding === 'identity') && (!/^\d+$/.test(length) || Number(length) !== body.length)) {
        throw new Error('Unexpected Blackboard file length.');
      }
      this.stats.fileBytes += body.length;
      return {
        body, ...validators,
        contentType: headers['content-type'] || '',
        disposition: headers['content-disposition'] || '',
        finalUrl: response.url()
      };
    } finally { await response.dispose(); }
  }

  async close() {
    if (!this.closing) this.closing = this.closeResources();
    return this.closing;
  }

  async closeResources() {
    if (this.fileRequest) await this.fileRequest.dispose?.();
    this.fileRequest = null;
    if (this.browser) {
      try {
        const cdp = await this.browser.newBrowserCDPSession();
        await cdp.send('Browser.close');
      } catch {
        await this.browser.close().catch(() => {});
      }
    }
    else if (this.activeContext && 'close' in this.activeContext) await this.activeContext.close();
    // Browser.close acknowledges before Chrome has released its profile on macOS.
    const deadline = Date.now() + (this.activeContext || this.browser || this.launcher ? 10_000 : 0);
    while (this.config.profileDir && Date.now() < deadline) {
      try { fs.lstatSync(`${this.config.profileDir}/SingletonLock`); }
      catch (error) { if (errorCode(error) === 'ENOENT') break; throw error; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (this.launcher && this.launcher.exitCode === null) this.launcher.kill('SIGTERM');
    this.launcher = null;
    this.activeContext = null;
    this.browser = null;
    this.activePage = null;
    this.xsrfToken = null;
  }
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, route: string) { super(`Blackboard request failed (${status}) for ${route}`); this.status = status; }
}
