import { Injectable, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';

export interface PageUsageRecord {
  id: string;
  url: string;
  host: string;
  timestamp: number;
  downloadedBytes: number;
  estimatedOriginalBytes: number;
  savedBytes: number;
  savingsPercent: number;
  method: 'measured' | 'estimated';
  resourceCounts: {
    images: number;
    scripts: number;
    stylesheets: number;
    media: number;
  };
}

interface StoredUsageState {
  records: PageUsageRecord[];
  totalDownloadedBytes: number;
  totalEstimatedOriginalBytes: number;
  totalPageCount: number;
}

const STORAGE_KEY = 'data-slim-v2-usage-v1';
const MAX_HISTORY_RECORDS = 25;
const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_KB = 1024;

@Injectable({ providedIn: 'root' })
export class DataUsageService {
  private readonly platformId = inject(PLATFORM_ID);

  readonly records = signal<PageUsageRecord[]>([]);
  readonly totalDownloadedBytes = signal<number>(0);
  readonly totalEstimatedOriginalBytes = signal<number>(0);
  readonly totalPageCount = signal<number>(0);

  readonly totalSavedBytes = computed(() =>
    Math.max(0, this.totalEstimatedOriginalBytes() - this.totalDownloadedBytes())
  );

  readonly totalSavedMB = computed(() =>
    (this.totalSavedBytes() / BYTES_PER_MB).toFixed(2)
  );

  readonly totalDownloadedFormatted = computed(() =>
    this.formatBytes(this.totalDownloadedBytes())
  );

  readonly totalOriginalFormatted = computed(() =>
    this.formatBytes(this.totalEstimatedOriginalBytes())
  );

  readonly averageSavingsPercent = computed(() => {
    const original = this.totalEstimatedOriginalBytes();
    if (original <= 0) return 0;
    return Math.min(99, Math.max(0, Math.round((this.totalSavedBytes() / original) * 100)));
  });

  readonly latestRecord = computed(() => {
    const list = this.records();
    return list.length > 0 ? list[0] : null;
  });

  constructor() {
    this.loadFromStorage();
  }

  estimateAndRecord(
    targetUrl: string,
    proxyPath: string,
    iframeEl: HTMLIFrameElement | null
  ): PageUsageRecord {
    const now = Date.now();
    const host = this.extractHost(targetUrl);

    let htmlBytes = 0;
    let transferBytes = 0;
    let method: 'measured' | 'estimated' = 'estimated';

    const resourceCounts = {
      images: 0,
      scripts: 0,
      stylesheets: 0,
      media: 0,
    };

    if (isPlatformBrowser(this.platformId)) {
      // 1. Inspect ResourceTiming for real wire transfer size when available
      try {
        const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
        for (let i = entries.length - 1; i >= 0; i--) {
          const entry = entries[i];
          if (entry.name.includes(proxyPath)) {
            if (entry.transferSize > 0) {
              transferBytes = entry.transferSize;
              method = 'measured';
            } else if (entry.encodedBodySize > 0) {
              transferBytes = entry.encodedBodySize;
              method = 'measured';
            }
            if (entry.decodedBodySize > 0) {
              htmlBytes = entry.decodedBodySize;
            }
            break;
          }
        }
      } catch {
        // ResourceTiming unavailable in restricted environments
      }

      // 2. Inspect same-origin proxied iframe DOM for HTML length and asset references
      try {
        const doc = iframeEl?.contentDocument;
        if (doc?.documentElement) {
          const rawHtml = doc.documentElement.outerHTML || '';
          const measuredHtmlBytes = new TextEncoder().encode(rawHtml).length;
          if (measuredHtmlBytes > 0) {
            htmlBytes = Math.max(htmlBytes, measuredHtmlBytes);
          }

          resourceCounts.images = doc.querySelectorAll('img, picture').length;
          resourceCounts.scripts = doc.querySelectorAll('script[src]').length;
          resourceCounts.stylesheets = doc.querySelectorAll('link[rel="stylesheet"]').length;
          resourceCounts.media = doc.querySelectorAll('video, audio, iframe').length;
        }
      } catch {
        // Cross-origin frame access blocked; fall back to heuristic estimation
      }
    }

    // 3. Derive estimated bytes downloaded (wire size)
    let downloadedBytes: number;
    if (transferBytes > 0) {
      downloadedBytes = transferBytes;
    } else if (htmlBytes > 0) {
      // Typical gzip/brotli HTML compression ratio (~28% of raw HTML size)
      downloadedBytes = Math.max(2048, Math.round(htmlBytes * 0.28));
    } else {
      // Conservative fallback estimate for a lightweight proxied HTML page
      downloadedBytes = this.fallbackDownloadedBytes(host);
    }

    // 4. Derive estimated full original page size (HTML + unproxied scripts/images/styles/media)
    const detectedAssetWeight =
      resourceCounts.images * 110_000 +
      resourceCounts.scripts * 78_000 +
      resourceCounts.stylesheets * 36_000 +
      resourceCounts.media * 650_000;

    let estimatedOriginalBytes: number;
    if (htmlBytes > 0 && detectedAssetWeight > 0) {
      estimatedOriginalBytes = htmlBytes + detectedAssetWeight;
    } else if (htmlBytes > 0) {
      // Lightweight text page still saves compression + typical trackers/overhead
      estimatedOriginalBytes = Math.round(htmlBytes * 2.4 + downloadedBytes * 1.4);
    } else {
      estimatedOriginalBytes = Math.round(downloadedBytes * 4.2);
    }

    // Always ensure original >= downloaded
    estimatedOriginalBytes = Math.max(estimatedOriginalBytes, Math.round(downloadedBytes * 1.15));

    const savedBytes = Math.max(0, estimatedOriginalBytes - downloadedBytes);
    const savingsPercent =
      estimatedOriginalBytes > 0
        ? Math.min(99, Math.max(0, Math.round((savedBytes / estimatedOriginalBytes) * 100)))
        : 0;

    const record: PageUsageRecord = {
      id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
      url: targetUrl,
      host,
      timestamp: now,
      downloadedBytes,
      estimatedOriginalBytes,
      savedBytes,
      savingsPercent,
      method,
      resourceCounts,
    };

    this.records.update((list) => [record, ...list].slice(0, MAX_HISTORY_RECORDS));
    this.totalDownloadedBytes.update((v) => v + downloadedBytes);
    this.totalEstimatedOriginalBytes.update((v) => v + estimatedOriginalBytes);
    this.totalPageCount.update((v) => v + 1);
    this.saveToStorage();

    return record;
  }

  clearStats(): void {
    this.records.set([]);
    this.totalDownloadedBytes.set(0);
    this.totalEstimatedOriginalBytes.set(0);
    this.totalPageCount.set(0);

    if (isPlatformBrowser(this.platformId)) {
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch {
        // Ignore storage errors
      }
    }
  }

  formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < BYTES_PER_KB) return `${Math.round(bytes)} B`;
    if (bytes < BYTES_PER_MB) return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`;
    return `${(bytes / BYTES_PER_MB).toFixed(2)} MB`;
  }

  private extractHost(rawUrl: string): string {
    try {
      return new URL(rawUrl).hostname.replace(/^www\./, '');
    } catch {
      return rawUrl;
    }
  }

  private fallbackDownloadedBytes(host: string): number {
    // Deterministic lightweight estimate based on known site class
    if (host.includes('wikipedia')) return 48_000;
    if (host.includes('duckduckgo') || host.includes('lite.')) return 22_000;
    return 64_000;
  }

  private loadFromStorage(): void {
    if (!isPlatformBrowser(this.platformId)) return;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<StoredUsageState>;
      if (Array.isArray(parsed.records)) {
        this.records.set(parsed.records.slice(0, MAX_HISTORY_RECORDS));
      }
      if (typeof parsed.totalDownloadedBytes === 'number' && parsed.totalDownloadedBytes >= 0) {
        this.totalDownloadedBytes.set(parsed.totalDownloadedBytes);
      }
      if (
        typeof parsed.totalEstimatedOriginalBytes === 'number' &&
        parsed.totalEstimatedOriginalBytes >= 0
      ) {
        this.totalEstimatedOriginalBytes.set(parsed.totalEstimatedOriginalBytes);
      }
      if (typeof parsed.totalPageCount === 'number' && parsed.totalPageCount >= 0) {
        this.totalPageCount.set(parsed.totalPageCount);
      }
    } catch {
      // Corrupt or inaccessible localStorage; start fresh
    }
  }

  private saveToStorage(): void {
    if (!isPlatformBrowser(this.platformId)) return;
    try {
      const payload: StoredUsageState = {
        records: this.records(),
        totalDownloadedBytes: this.totalDownloadedBytes(),
        totalEstimatedOriginalBytes: this.totalEstimatedOriginalBytes(),
        totalPageCount: this.totalPageCount(),
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Storage quota exceeded or disabled
    }
  }
}
