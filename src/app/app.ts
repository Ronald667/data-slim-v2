import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  PLATFORM_ID,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { CommonModule, isPlatformBrowser } from '@angular/common';
import { ReactiveFormsModule, FormBuilder, FormGroup, Validators } from '@angular/forms';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { DataUsageService, PageUsageRecord } from './data-usage.service';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-root',
  imports: [CommonModule, ReactiveFormsModule],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly platformId = inject(PLATFORM_ID);
  private readonly destroyRef = inject(DestroyRef);
  readonly usage = inject(DataUsageService);

  private readonly proxyFrame = viewChild<ElementRef<HTMLIFrameElement>>('proxyFrame');

  form: FormGroup;
  currentUrl = signal<string>('');
  currentProxyPath = '';
  proxyUrl = signal<SafeResourceUrl | null>(null);
  isLoading = signal<boolean>(false);
  isLoaded = signal<boolean>(false);
  errorMessage = signal<string>('');

  // Current page usage snapshot
  currentRecord = signal<PageUsageRecord | null>(null);
  currentDownloadedRatio = computed(() => {
    const rec = this.currentRecord();
    if (!rec || rec.estimatedOriginalBytes <= 0) return 20;
    return Math.min(100, Math.max(4, Math.round((rec.downloadedBytes / rec.estimatedOriginalBytes) * 100)));
  });

  // Tracker UI state
  showUsageHistory = signal<boolean>(false);
  confirmClearStats = signal<boolean>(false);

  // Settings
  blockImages = signal<boolean>(false);
  phoneFrameMode = signal<boolean>(false);

  // PWA & Connectivity state
  private readonly deferredPrompt = signal<BeforeInstallPromptEvent | null>(null);
  isInstallable = computed(() => this.deferredPrompt() !== null);
  isInstalled = signal<boolean>(false);
  isIOS = signal<boolean>(false);
  showIOSGuide = signal<boolean>(false);
  isOnline = signal<boolean>(true);

  private hasRecordedCurrentLoad = false;
  private loadFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.form = this.fb.group({
      urlInput: ['', [Validators.required]],
    });
  }

  ngOnInit(): void {
    if (!isPlatformBrowser(this.platformId)) return;

    // Register Service Worker for PWA installability & offline shell
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => undefined);
    }

    // Detect standalone installed mode
    const standalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
    this.isInstalled.set(standalone);

    // Detect iOS Safari for Add to Home Screen guide
    const ua = window.navigator.userAgent.toLowerCase();
    this.isIOS.set(/iphone|ipad|ipod/.test(ua));

    // Track online/offline connectivity
    this.isOnline.set(navigator.onLine);

    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      this.deferredPrompt.set(event as BeforeInstallPromptEvent);
    };

    const onAppInstalled = () => {
      this.isInstalled.set(true);
      this.deferredPrompt.set(null);
      this.showIOSGuide.set(false);
    };

    const onOnline = () => this.isOnline.set(true);
    const onOffline = () => this.isOnline.set(false);

    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('appinstalled', onAppInstalled);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    this.destroyRef.onDestroy(() => {
      this.clearFallbackTimer();
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onAppInstalled);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    });
  }

  async installApp(): Promise<void> {
    const promptEvent = this.deferredPrompt();
    if (!promptEvent) return;

    await promptEvent.prompt();
    const { outcome } = await promptEvent.userChoice;
    if (outcome === 'accepted') {
      this.isInstalled.set(true);
      this.deferredPrompt.set(null);
    }
  }

  openIOSGuide(): void {
    this.showIOSGuide.set(true);
  }

  closeIOSGuide(): void {
    this.showIOSGuide.set(false);
  }

  loadUrl(inputUrl?: string): void {
    let target = inputUrl || this.form.get('urlInput')?.value;
    if (!target) return;

    target = target.trim();
    if (!target.startsWith('http://') && !target.startsWith('https://')) {
      target = 'https://' + target;
    }

    this.clearFallbackTimer();
    this.hasRecordedCurrentLoad = false;

    this.currentUrl.set(target);
    this.form.patchValue({ urlInput: target });
    this.isLoading.set(true);
    this.isLoaded.set(false);
    this.errorMessage.set('');
    this.currentRecord.set(null);

    // Construct proxy URL
    const encoded = encodeURIComponent(target);
    this.currentProxyPath = `/api/proxy?url=${encoded}`;
    this.proxyUrl.set(this.sanitizer.bypassSecurityTrustResourceUrl(this.currentProxyPath));

    // Safety fallback if a proxied page hangs before firing load event
    if (isPlatformBrowser(this.platformId)) {
      this.loadFallbackTimer = setTimeout(() => {
        if (!this.hasRecordedCurrentLoad && this.currentUrl() === target) {
          this.finalizePageLoad();
        }
      }, 6000);
    }
  }

  onIframeLoad(): void {
    if (!this.currentUrl()) return;
    this.finalizePageLoad();
  }

  onIframeError(): void {
    this.clearFallbackTimer();
    this.hasRecordedCurrentLoad = true;
    this.isLoading.set(false);
    this.errorMessage.set(
      'Could not load site directly via proxy. The target site may block embedding or require direct access.'
    );
  }

  togglePhoneFrame(): void {
    this.phoneFrameMode.update((v) => !v);
  }

  toggleUsageHistory(): void {
    this.showUsageHistory.update((v) => !v);
    this.confirmClearStats.set(false);
  }

  requestClearStats(): void {
    this.confirmClearStats.set(true);
  }

  cancelClearStats(): void {
    this.confirmClearStats.set(false);
  }

  confirmResetStats(): void {
    this.usage.clearStats();
    this.currentRecord.set(null);
    this.confirmClearStats.set(false);
    this.showUsageHistory.set(false);
  }

  formatBytes(bytes: number): string {
    return this.usage.formatBytes(bytes);
  }

  formatTime(timestamp: number): string {
    return new Date(timestamp).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  private finalizePageLoad(): void {
    this.clearFallbackTimer();
    this.isLoading.set(false);
    this.isLoaded.set(true);

    if (this.hasRecordedCurrentLoad) return;
    this.hasRecordedCurrentLoad = true;

    const frame = this.proxyFrame()?.nativeElement ?? null;
    const record = this.usage.estimateAndRecord(
      this.currentUrl(),
      this.currentProxyPath,
      frame
    );
    this.currentRecord.set(record);
  }

  private clearFallbackTimer(): void {
    if (this.loadFallbackTimer !== null) {
      clearTimeout(this.loadFallbackTimer);
      this.loadFallbackTimer = null;
    }
  }
}
