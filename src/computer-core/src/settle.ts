/**
 * "Wait for the page to settle" after a mutating action: no navigation in flight, DOMContentLoaded reached,
 * and a short quiet period without new requests. Always bounded.
 */
import type { Page, Request } from 'playwright';

export interface SettleOptions {
  /** Hard upper bound. Default 1500 ms. */
  maxMs?: number;
  /** How long the page must be quiet. Default 150 ms. */
  quietMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isMainFrameNavigation(page: Page, request: Request): boolean {
  try {
    return request.isNavigationRequest() && request.frame() === page.mainFrame();
  } catch {
    return false; // service worker requests have no frame
  }
}

/** Tracks network and navigation activity of one page. */
export class ActivityTracker {
  lastActivityAt = Date.now();
  private readonly pendingNavigations = new Set<Request>();
  private readonly disposers: (() => void)[] = [];

  constructor(page: Page) {
    const touch = (): void => {
      this.lastActivityAt = Date.now();
    };
    const onRequest = (request: Request): void => {
      touch();
      if (isMainFrameNavigation(page, request)) this.pendingNavigations.add(request);
    };
    const onRequestFailed = (request: Request): void => {
      touch();
      this.pendingNavigations.delete(request);
    };
    const onRequestFinished = (request: Request): void => {
      touch();
      // A document that finished downloading is still loading until DOMContentLoaded, except for 204/205 responses.
      void request.response().then(
        (response) => {
          if (response && (response.status() === 204 || response.status() === 205)) this.pendingNavigations.delete(request);
        },
        () => undefined,
      );
    };
    const onLoaded = (): void => {
      touch();
      this.pendingNavigations.clear();
    };
    page.on('request', onRequest);
    page.on('requestfailed', onRequestFailed);
    page.on('requestfinished', onRequestFinished);
    page.on('framenavigated', touch);
    page.on('domcontentloaded', onLoaded);
    page.on('download', onLoaded);
    page.on('load', touch);
    this.disposers.push(
      () => page.off('request', onRequest),
      () => page.off('requestfailed', onRequestFailed),
      () => page.off('requestfinished', onRequestFinished),
      () => page.off('framenavigated', touch),
      () => page.off('domcontentloaded', onLoaded),
      () => page.off('download', onLoaded),
      () => page.off('load', touch),
    );
  }

  get navigationPending(): boolean {
    return this.pendingNavigations.size > 0;
  }

  dispose(): void {
    for (const dispose of this.disposers) dispose();
    this.disposers.length = 0;
  }
}

async function isStillParsing(page: Page): Promise<boolean> {
  const probe = page.evaluate(() => document.readyState === 'loading').catch(() => false);
  return Promise.race([probe, sleep(300).then(() => false)]);
}

export async function settlePage(page: Page, tracker: ActivityTracker, options: SettleOptions = {}): Promise<void> {
  const maxMs = options.maxMs ?? 1500;
  const quietMs = options.quietMs ?? 150;
  const deadline = Date.now() + maxMs;
  // Give the browser a moment to start any navigation the input triggered.
  await sleep(Math.min(40, maxMs));
  while (Date.now() < deadline) {
    const quiet = Date.now() - tracker.lastActivityAt >= quietMs;
    if (quiet && !tracker.navigationPending && !(await isStillParsing(page))) return;
    await sleep(25);
  }
}
