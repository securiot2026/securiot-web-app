import { Component, ElementRef, NgZone, OnDestroy, OnInit, computed, inject, signal, viewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { AppDatePipe } from '../../../../shared/pipes/app-date.pipe';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { TranslateModule } from '@ngx-translate/core';
import { Subscription, catchError, exhaustMap, of, timer } from 'rxjs';
import { DevicesService } from '../../../../core/services/devices.service';
import { PageTitleService } from '../../../../core/services/page-title.service';
import { DeviceStatus, LatestFrame, Occupancy } from '../../../../core/models/device.model';
import { readMjpeg } from './mjpeg';

const FRAME_INTERVAL_MS = 250;
const OCCUPANCY_INTERVAL_MS = 5000;

@Component({
  selector: 'app-device-live-feed',
  standalone: true,
  imports: [CommonModule, AppDatePipe, RouterLink, MatButtonModule, MatIconModule, MatProgressSpinnerModule, TranslateModule],
  templateUrl: './device-live-feed.component.html',
  styleUrl: './device-live-feed.component.scss'
})
export class DeviceLiveFeedComponent implements OnInit, OnDestroy {
  private readonly deviceId: string;
  private readonly subscriptions = new Subscription();
  private readonly zone = inject(NgZone);
  private readonly videoCanvas = viewChild.required<ElementRef<HTMLCanvasElement>>('videoCanvas');
  private streamAbort?: AbortController;
  private streamRetry?: ReturnType<typeof setTimeout>;
  private readonly onVisibility = () => {
    if (document.hidden) {
      clearTimeout(this.streamRetry);
      this.streamAbort?.abort();
    } else if (this.device()?.edgeUrl) {
      this.startStream();
    }
  };

  readonly device = signal<DeviceStatus | null>(null);
  readonly frame = signal<LatestFrame | null>(null);
  readonly occupancy = signal<Occupancy | null>(null);
  readonly loading = signal(true);
  readonly errorKey = signal<string | null>(null);
  readonly streaming = signal(false);
  readonly landscape = signal(false);
  readonly showRecognition = signal(false);

  toggleRecognition(): void {
    this.showRecognition.update((enabled) => !enabled);
    if (this.showRecognition()) {
      clearTimeout(this.streamRetry);
      this.streamAbort?.abort();
      this.streaming.set(false);
    } else {
      this.startStream();
    }
  }
  readonly edgeUrlMissing = computed(() => this.device() !== null && !this.device()?.edgeUrl);
  readonly frameSrc = computed(() => {
    const current = this.frame();
    return current ? `data:image/jpeg;base64,${current.frame}` : null;
  });

  constructor(
    private readonly route: ActivatedRoute,
    private readonly devicesService: DevicesService,
    private readonly pageTitle: PageTitleService
  ) {
    this.deviceId = this.route.snapshot.paramMap.get('id')!;
  }

  ngOnInit(): void {
    this.pageTitle.set('liveFeed.title');
    document.addEventListener('visibilitychange', this.onVisibility);

    this.subscriptions.add(this.devicesService.get(this.deviceId).subscribe((device) => {
      this.device.set(device);
      if (device.edgeUrl) {
        this.startPolling();
        this.startStream();
      } else {
        this.loading.set(false);
      }
    }));
  }

  ngOnDestroy(): void {
    document.removeEventListener('visibilitychange', this.onVisibility);
    clearTimeout(this.streamRetry);
    this.streamAbort?.abort();
    this.subscriptions.unsubscribe();
  }

  private startStream(): void {
    if (this.showRecognition() || document.hidden || this.streamAbort || this.subscriptions.closed) return;
    clearTimeout(this.streamRetry);
    const abort = new AbortController();
    this.streamAbort = abort;
    this.zone.runOutsideAngular(async () => {
      const timeout = setTimeout(() => abort.abort(), 7000);
      let retryDelay = 15_000;
      try {
        const response = await this.devicesService.openFrameStream(this.deviceId, abort.signal);
        if (!response.ok || !response.body ||
            !response.headers.get('content-type')?.startsWith('multipart/x-mixed-replace;')) return;
        const rotation = Number(response.headers.get('x-camera-rotation'));
        const canvas = this.videoCanvas().nativeElement;
        const context = canvas.getContext('2d');
        if (!context) return;
        for await (const jpeg of readMjpeg(response.body)) {
          if (abort.signal.aborted) break;
          const frame = await createImageBitmap(jpeg);
          try {
            if (abort.signal.aborted) break;
            const portrait = rotation === 90 || rotation === 270;
            const width = portrait ? frame.height : frame.width;
            const height = portrait ? frame.width : frame.height;
            if (canvas.width !== width) canvas.width = width;
            if (canvas.height !== height) canvas.height = height;
            context.setTransform(1, 0, 0, 1, width / 2, height / 2);
            context.rotate(-rotation * Math.PI / 180);
            context.drawImage(frame, -frame.width / 2, -frame.height / 2);
            if (!this.streaming()) {
              retryDelay = 2000;
              clearTimeout(timeout);
              this.zone.run(() => {
                this.streaming.set(true);
                this.loading.set(false);
                this.errorKey.set(null);
              });
            }
          } finally {
            frame.close();
          }
        }
      } catch {
        // The snapshot path remains available if the stream is interrupted.
      } finally {
        clearTimeout(timeout);
        abort.abort();
        this.streamAbort = undefined;
        if (this.streaming()) this.zone.run(() => this.streaming.set(false));
        if (!this.showRecognition() && !document.hidden && !this.subscriptions.closed) {
          this.streamRetry = setTimeout(() => this.startStream(), retryDelay);
        }
      }
    });
  }

  private startPolling(): void {
    this.subscriptions.add(timer(0, FRAME_INTERVAL_MS)
      .pipe(
        exhaustMap(() => document.hidden || this.streaming()
          ? of(null)
          : this.devicesService.getLatestFrame(this.deviceId).pipe(catchError(() => of(null))))
      )
      .subscribe((frame) => {
        if (document.hidden || this.streaming()) return;
        this.loading.set(false);
        if (frame) {
          if (this.frame()?.captured_at !== frame.captured_at) this.frame.set(frame);
          this.errorKey.set(null);
        } else {
          this.errorKey.set('liveFeed.loadError');
        }
      }));

    this.subscriptions.add(timer(0, OCCUPANCY_INTERVAL_MS)
      .pipe(exhaustMap(() => this.devicesService.getOccupancy(this.deviceId).pipe(catchError(() => of(null)))))
      .subscribe((occupancy) => {
        if (occupancy) this.occupancy.set(occupancy);
      }));
  }
}
