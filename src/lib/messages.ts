import { browser } from 'wxt/browser';
import type { SyncOutcome } from './appwatch';
import type { AppJobAction, AppJobSummary, BridgeStatus } from './bridge';
import type { SiteFavorite } from './pawchive/account';
import type { Backup } from './backup';
import type { Favorite } from './favorites';
import type { Job, JobRequest, JobSummary } from './jobs/types';
import type { JobAction } from './jobs/engine';
import type { HistoryEntry } from './storage/db';
import type { LogEntry } from './log';
import type { WatchEntry } from './watch';
import type { ZipSpec } from './zip/builder';

/**
 * Every request a UI can send to the background, with its response type.
 * One table keeps both sides in agreement at compile time.
 */
export interface BackgroundApi {
  'jobs:create': { req: { request: JobRequest }; res: { jobId: string; duplicate: boolean } };
  /** In the desktop app when downloads go to it and it runs, else here. */
  'jobs:start': {
    req: { request: JobRequest };
    /** `large`: the app may leave out large temporary files. */
    res: { duplicate: boolean; inApp: boolean; large?: boolean };
  };
  'jobs:action': { req: { jobId: string; action: JobAction }; res: null };
  'jobs:all': { req: { action: 'pause' | 'resume' }; res: null };
  'jobs:clear-finished': { req: Record<string, never>; res: null };
  'jobs:list': { req: Record<string, never>; res: JobSummary[] };
  'jobs:detail': { req: { jobId: string }; res: Job | null };
  'history:list': { req: Record<string, never>; res: HistoryEntry[] };
  'history:remove': { req: { ids: string[] }; res: null };
  'history:clear': { req: { forgetFiles: boolean }; res: null };
  'history:known-hashes': { req: { hashes: string[] }; res: string[] };
  'history:known-posts': { req: { keys: string[] }; res: string[] };
  'history:stats': {
    req: Record<string, never>;
    res: { files: number; posts: number; history: number };
  };
  'history:requeue': {
    req: { id: string };
    res: { duplicate: boolean; inApp: boolean; large?: boolean } | null;
  };
  'links:save': { req: { name: string; text: string }; res: null };
  'watch:list': { req: Record<string, never>; res: WatchEntry[] };
  /**
   * Without a name the site is asked for it. `app` says what became of telling
   * the paired desktop app, where it was told.
   */
  'watch:add': {
    req: { service: string; creatorId: string; name?: string; tag?: string };
    res: WatchEntry & { app?: SyncOutcome };
  };
  'watch:remove': { req: { key: string }; res: { app?: SyncOutcome } };
  'watch:update': {
    req: { key: string; patch: Partial<Pick<WatchEntry, 'autoDownload' | 'name'>> };
    res: null;
  };
  'watch:check': { req: { key?: string }; res: { found: number; failed: number } };
  'watch:download-new': {
    req: { key: string };
    res: { duplicate: boolean; inApp: boolean; large?: boolean } | null;
  };
  'watch:mark-seen': { req: { key?: string; ids?: string[] }; res: null };
  /** `failed` could not be looked up, the first for the reason `error`. */
  'watch:import': {
    req: { lines: string[] };
    res: { added: number; failed: number; error?: string; app?: SyncOutcome };
  };
  'media:check': { req: { url: string }; res: { reachable: boolean; host: string } };
  'reads:mark': { req: { key: string }; res: null };
  'favorites:list': { req: Record<string, never>; res: Favorite[] };
  'backup:create': { req: Record<string, never>; res: Backup };
  'backup:restore': {
    req: { text: string };
    res: { ok: true; watch: number; favorites: number; history: number } | { ok: false };
  };
  'favorites:toggle': {
    req: { favorite: Omit<Favorite, 'key' | 'addedAt' | 'note'> };
    res: { favorite: boolean };
  };
  'favorites:remove': { req: { keys: string[] }; res: null };
  /** Puts one back that was removed, as it was and where it was in the list. */
  'favorites:restore': { req: { favorite: Favorite; at: number }; res: null };
  'favorites:update': { req: { key: string; title?: string; note?: string }; res: null };
  'favorites:import': { req: { text: string }; res: { added: number; found: number } };
  'reads:known': { req: { keys: string[] }; res: string[] };
  'bridge:status': { req: Record<string, never>; res: BridgeStatus & { pairedAt: number | null } };
  'bridge:pair': { req: { code: string }; res: BridgeOutcome<BridgeStatus> };
  'bridge:unpair': { req: Record<string, never>; res: null };
  'bridge:send': {
    req: { request: JobRequest };
    res: BridgeOutcome<{ jobId: string; duplicate: boolean; large?: boolean }>;
  };
  'bridge:jobs': { req: Record<string, never>; res: AppJobSummary[] };
  'bridge:action': { req: { jobId: string; action: AppJobAction }; res: null };
  /** Puts favorites read from a site on a list, here or in the desktop app. */
  'sitefav:add': {
    req: { items: SiteFavorite[]; list: 'watch' | 'favorites'; where: 'extension' | 'app' };
    res: BridgeOutcome<{ added: number; already: number; skipped?: number; app?: SyncOutcome }>;
  };
  /** The one-time offer, taken or not. */
  'app:offer': { req: { add: boolean }; res: { app?: SyncOutcome } };
  /**
   * Watch changes the app has not taken: how many wait, which of them a newer
   * app is needed for, and how many creators watched earlier can be offered,
   * or still added after a "no" (`later`).
   */
  'app:watches': {
    req: Record<string, never>;
    res: { waiting: number; blocked: string[]; offer: number; later: number };
  };
  /** A newer published version, or null. */
  'update:status': { req: Record<string, never>; res: { version: string | null } };
  /** Looks for one now; `ok` is false when it could not. */
  'update:check': { req: Record<string, never>; res: { ok: boolean; version: string | null } };
  'logs:list': { req: Record<string, never>; res: LogEntry[] };
  'logs:clear': { req: Record<string, never>; res: null };
  'app:open-dashboard': { req: { tab?: string }; res: null };
  'app:show-file': { req: { path: string }; res: boolean };
  'app:open-downloads-folder': { req: Record<string, never>; res: null };
}

/** A bridge call that may find the app closed or unpaired; that is not an error. */
export type BridgeOutcome<T> = ({ ok: true } & T) | { ok: false; code: string };

export type BackgroundRequest = {
  [K in keyof BackgroundApi]: { type: K } & BackgroundApi[K]['req'];
}[keyof BackgroundApi];

export type Reply<T> = { ok: true; data: T } | { ok: false; error: string };

export class MessageError extends Error {
  override name = 'MessageError';
}

/** Sends a request to the background and unwraps its reply. */
export async function call<K extends keyof BackgroundApi>(
  type: K,
  ...args: BackgroundApi[K]['req'] extends Record<string, never> ? [] : [BackgroundApi[K]['req']]
): Promise<BackgroundApi[K]['res']> {
  // Firefox structured-clones messages and cannot clone the proxies that
  // Svelte state is made of; a JSON round trip gives plain data everywhere
  // (Chrome serializes messages as JSON anyway).
  const message = JSON.parse(JSON.stringify({ type, ...(args[0] ?? {}) })) as BackgroundRequest;
  const reply = (await browser.runtime.sendMessage(message)) as
    Reply<BackgroundApi[K]['res']> | undefined;
  if (!reply) throw new MessageError(`No answer to ${type}`);
  if (!reply.ok) throw new MessageError(reply.error);
  return reply.data;
}

/** Messages the background sends to a tab's content script. */
export type TabMessage =
  | { type: 'panel:toggle' }
  | { type: 'panel:open' }
  | { type: 'panel:quick-download' }
  | { type: 'page:context' };

export interface PageContext {
  kind: 'post' | 'creator' | 'listing' | 'other';
  title: string;
  fileCount?: number;
  selected?: number;
}

/** Live updates pushed over the `live` port to every open UI. */
export type LiveEvent =
  | { type: 'jobs'; jobs: JobSummary[] }
  /** A finished download is in the history, and its files count as saved. */
  | { type: 'saved' }
  /** The queue cannot be written: it is gone when the browser closes. */
  | { type: 'unsaved' }
  | { type: 'watch'; newCount: number }
  | { type: 'log'; entry: LogEntry };

export const LIVE_PORT = 'pdl-live';

/** Messages between the background and Chrome's offscreen document. */
export type OffscreenMessage =
  | { target: 'offscreen'; type: 'zip:run'; runId: string; spec: ZipSpec }
  | { target: 'offscreen'; type: 'zip:cancel'; runId: string }
  | { target: 'offscreen'; type: 'zip:release'; urls: string[] }
  | { target: 'offscreen'; type: 'blob:text'; text: string; mime: string };

export type OffscreenReport =
  | { type: 'zip:pace'; runId: string; url: string }
  | { type: 'zip:note'; runId: string; url: string; status: number; retryAfter: string | null }
  | { type: 'zip:progress'; runId: string; bytes: number };
