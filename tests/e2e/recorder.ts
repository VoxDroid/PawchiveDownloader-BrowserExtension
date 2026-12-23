/**
 * Records which code of the extension ran in the browser, over the Chrome
 * DevTools Protocol (Playwright's own page.coverage does not reach the service
 * worker, and loses data when a page goes).
 *
 * Three places run the code, each recorded in its own way:
 * - The service worker: the extension is loaded once the recording listens,
 *   so the worker is profiled from its first line.
 * - The extension's pages (dashboard, popup, offscreen): they share one
 *   process, where a hidden page of the extension records them all. A profiler
 *   on a page that closes would switch block coverage off for the others.
 * - The content script: in each tab of a site, read before the tab loads
 *   another page or closes, as the browser forgets it then. A breakpoint on
 *   `beforeunload` catches every way of leaving a page.
 */
import type { BrowserContext, Page } from '@playwright/test';
import { CoverageReport } from 'monocart-coverage-reports';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { coverage } from './coverage';

interface FunctionCoverage {
  functionName: string;
  isBlockCoverage: boolean;
  ranges: Array<{ startOffset: number; endOffset: number; count: number }>;
}
interface ScriptCoverage {
  scriptId: string;
  url: string;
  functions: FunctionCoverage[];
}
interface Target {
  targetId: string;
  type: string;
  url: string;
}
interface Message {
  id?: number;
  method?: string;
  result?: never;
  error?: { message: string };
  sessionId?: string;
  params?: { sessionId: string; targetInfo: Target };
}

/**
 * Start arguments for a browser that is going to be recorded. Without its
 * compilation cache the browser counts block by block on every page load, not
 * only on the first of a process.
 */
export const RECORDING_ARGS = [
  '--enable-unsafe-extension-debugging',
  '--remote-debugging-port=0',
  '--js-flags=--no-compilation-cache',
];

const isSite = (url: string) => /^https?:/.test(url);

/**
 * Functions the browser never counts block by block: a script's own top level
 * and the ones it makes for class fields. They hold no branches of ours.
 */
const synthetic = (f: FunctionCoverage) =>
  (f.functionName === '' && f.ranges[0]!.startOffset === 0) ||
  f.functionName === '<instance_members_initializer>' ||
  f.functionName === '<static_initializer>';

class Protocol {
  #socket: WebSocket;
  #last = 0;
  #waiting = new Map<number, { resolve(v: never): void; reject(e: Error): void }>();
  onAttached: (sessionId: string, target: Target) => void = () => undefined;
  onDetached: (sessionId: string) => void = () => undefined;
  onPaused: (sessionId: string) => void = () => undefined;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as Message;
      if (message.id !== undefined) {
        const call = this.#waiting.get(message.id);
        this.#waiting.delete(message.id);
        if (message.error) call?.reject(new Error(message.error.message));
        else call?.resolve(message.result as never);
      } else if (message.method === 'Target.attachedToTarget') {
        this.onAttached(message.params!.sessionId, message.params!.targetInfo);
      } else if (message.method === 'Target.detachedFromTarget') {
        this.onDetached(message.params!.sessionId);
      } else if (message.method === 'Debugger.paused') {
        this.onPaused(message.sessionId!);
      }
    });
    socket.addEventListener('close', () => {
      for (const call of this.#waiting.values()) call.reject(new Error('Browser closed'));
      this.#waiting.clear();
    });
  }

  static async connect(userDataDir: string): Promise<Protocol> {
    // The browser writes the port it chose into its profile.
    const file = join(userDataDir, 'DevToolsActivePort');
    for (let i = 0; i < 200 && !(existsSync(file) && readFileSync(file, 'utf8')); i++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    const [port, path] = readFileSync(file, 'utf8').trim().split('\n');
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    return new Protocol(socket);
  }

  send<T = object>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = ++this.#last;
    return new Promise<T>((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.#socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  close(): void {
    this.#socket.close();
  }
}

export class Recorder {
  #protocol: Protocol;
  #context: BrowserContext;
  #directory: string;
  /** The attached tabs, and the sessions that are being recorded. */
  #sessions = new Map<string, Target>();
  #covered = new Map<string, Promise<void>>();
  #taken: ScriptCoverage[] = [];
  #sources = new Map<string, string>();
  #targets = new WeakMap<Page, Promise<string>>();
  #extensionId = '';

  private constructor(protocol: Protocol, context: BrowserContext, directory: string) {
    this.#protocol = protocol;
    this.#context = context;
    this.#directory = directory;
  }

  /** Listens to the browser, then loads the extension into it. */
  static async start(
    context: BrowserContext,
    userDataDir: string,
    directory: string,
  ): Promise<Recorder> {
    const protocol = await Protocol.connect(userDataDir);
    const recorder = new Recorder(protocol, context, directory);
    // Something to listen for, so that the breakpoint on leaving a page hits.
    await context.addInitScript(() => addEventListener('beforeunload', () => undefined));
    await recorder.#load();
    recorder.#watchContext();
    return recorder;
  }

  async #load(): Promise<void> {
    this.#protocol.onDetached = (sessionId) => {
      this.#sessions.delete(sessionId);
      this.#covered.delete(sessionId);
    };
    // Paused on the way out of a page: read it, then let it go.
    this.#protocol.onPaused = (sessionId) => {
      void this.#take(sessionId)
        .then(() => this.#protocol.send('Debugger.resume', {}, sessionId))
        .catch(() => undefined);
    };
    this.#protocol.onAttached = (sessionId, target) => {
      this.#sessions.set(sessionId, target);
      void (async () => {
        if (target.type === 'service_worker') {
          await this.#cover(sessionId);
        } else if (target.type === 'page' && isSite(target.url)) {
          await this.#coverSite(sessionId);
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          void this.#protocol
            .send('Runtime.runIfWaitingForDebugger', {}, sessionId)
            .catch(() => undefined);
        });
    };
    await this.#protocol.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    const { id } = await this.#protocol.send<{ id: string }>('Extensions.loadUnpacked', {
      path: this.#directory,
    });
    this.#extensionId = id;
    // A picture of the extension, in a tab nobody sees: nothing runs in it,
    // but it shares the process of the extension's pages.
    const { targetId } = await this.#protocol.send<{ targetId: string }>('Target.createTarget', {
      url: `chrome-extension://${id}/icon/16.png`,
      hidden: true,
    });
    const { sessionId } = await this.#protocol.send<{ sessionId: string }>(
      'Target.attachToTarget',
      { targetId, flatten: true },
    );
    await this.#cover(sessionId);
  }

  /** Starts once per session; asking again waits for that start to finish. */
  #cover(sessionId: string, more: () => Promise<void> = async () => undefined): Promise<void> {
    let started = this.#covered.get(sessionId);
    if (!started) {
      started = (async () => {
        await this.#protocol.send('Profiler.enable', {}, sessionId);
        await this.#protocol.send(
          'Profiler.startPreciseCoverage',
          { callCount: true, detailed: true },
          sessionId,
        );
        await more();
      })();
      this.#covered.set(sessionId, started);
    }
    return started;
  }

  /** Records a tab of a site, and reads it whenever it is left. */
  #coverSite(sessionId: string): Promise<void> {
    return this.#cover(sessionId, async () => {
      await this.#protocol.send('Debugger.enable', {}, sessionId);
      await this.#protocol.send(
        'DOMDebugger.setEventListenerBreakpoint',
        { eventName: 'beforeunload' },
        sessionId,
      );
    });
  }

  /**
   * A tab about to show a page of the extension is not recorded itself: its
   * profiler would go along and, once the tab closes, stop the counting for
   * every page of the extension.
   */
  async #leaveSite(sessionId: string): Promise<void> {
    if (!this.#covered.has(sessionId)) return;
    await this.#take(sessionId);
    this.#covered.delete(sessionId);
    await this.#protocol.send('Debugger.disable', {}, sessionId);
    await this.#protocol.send('Profiler.stopPreciseCoverage', {}, sessionId);
    await this.#protocol.send('Profiler.disable', {}, sessionId);
  }

  async #take(sessionId: string): Promise<void> {
    if (!this.#covered.has(sessionId)) return;
    let result: ScriptCoverage[];
    try {
      ({ result } = await this.#protocol.send<{ result: ScriptCoverage[] }>(
        'Profiler.takePreciseCoverage',
        {},
        sessionId,
      ));
    } catch {
      return; // The tab is gone already.
    }
    for (const script of result) {
      if (!script.url.startsWith(`chrome-extension://${this.#extensionId}/`)) continue;
      // Without block coverage a function that ran would count as run all
      // through. Such a record is left out, so it can only lower the figures.
      // (What a worker loads before the profiler is on it is like that.)
      const functions = script.functions.filter(
        (f) => f.isBlockCoverage || f.ranges[0]!.count === 0 || synthetic(f),
      );
      this.#taken.push({ ...script, functions });
    }
  }

  /** The browser's id for a tab, which its session here goes by. */
  #targetOf(page: Page): Promise<string> {
    let target = this.#targets.get(page);
    if (!target) {
      target = (async () => {
        const session = await this.#context.newCDPSession(page);
        const { targetInfo } = await session.send('Target.getTargetInfo');
        await session.detach();
        return targetInfo.targetId;
      })();
      this.#targets.set(page, target);
    }
    return target;
  }

  /** This side can hear of a tab a little after Playwright does: waits for it. */
  async #sessionOf(page: Page): Promise<string | undefined> {
    const targetId = await this.#targetOf(page);
    for (let i = 0; i < 100 && !page.isClosed(); i++) {
      const found = [...this.#sessions].find(([, target]) => target.targetId === targetId);
      if (found) return found[0];
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return undefined;
  }

  #watchContext(): void {
    const watchPage = (page: Page) => {
      void this.#targetOf(page).catch(() => undefined);
      const goto = page.goto.bind(page);
      page.goto = async (url, options) => {
        const sessionId = await this.#sessionOf(page);
        if (sessionId && isSite(url)) await this.#coverSite(sessionId);
        else if (sessionId) await this.#leaveSite(sessionId);
        return goto(url, options);
      };
      // Closing does not ask the page first: read it before it goes.
      const close = page.close.bind(page);
      page.close = async (options) => {
        const sessionId = await this.#sessionOf(page).catch(() => undefined);
        if (sessionId) await this.#take(sessionId);
        return close(options);
      };
    };
    this.#context.pages().forEach(watchPage);
    this.#context.on('page', watchPage);
  }

  /** Reads everything once more and hands it to the report. */
  async save(): Promise<void> {
    for (const sessionId of [...this.#covered.keys()]) await this.#take(sessionId);
    this.#protocol.close();
    await new CoverageReport(coverage).add(
      this.#taken.map((script) => ({ ...script, source: this.#source(script.url) })),
    );
  }

  #source(url: string): string {
    let source = this.#sources.get(url);
    if (source === undefined) {
      source = readFileSync(join(this.#directory, new URL(url).pathname), 'utf8');
      this.#sources.set(url, source);
    }
    return source;
  }
}
