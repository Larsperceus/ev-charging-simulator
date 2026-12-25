export type FirmwareStatus =
  | 'Idle'
  | 'Downloading'
  | 'Downloaded'
  | 'Installing'
  | 'Installed'
  | 'DownloadFailed'
  | 'InstallationFailed';

export type FirmwareFailureStage = 'download' | 'install' | null;

export type FirmwareSchedule = {
  downloadMs: number;
  installMs: number;
};

export type FirmwareJob = {
  location: string;
  retrieveDate: Date;
  schedule?: Partial<FirmwareSchedule>;
  failStage?: FirmwareFailureStage;
  version?: string;
  retries?: number;
  retryIntervalMs?: number;
};

export type FirmwareManagerOptions = {
  schedule: FirmwareSchedule;
  onStatus: (status: Exclude<FirmwareStatus, 'Idle'>) => Promise<void> | void;
  onInstalled: (version: string) => void;
  onVersionResolve: (location: string) => string;
  /** Really downloads the file, on top of the time in the schedule. Rejects when that fails. */
  download?: (location: string) => Promise<unknown>;
  /** The update is over, installed or not. */
  onDone?: () => void;
  /** Runs before installing, e.g. to let transactions end. Answers false to give up. */
  beforeInstall?: () => Promise<boolean>;
  /** Restarts the charger with the new version, before it reports Installed. */
  reboot?: () => Promise<void>;
  /** Asked once per attempt whether this step has to fail. */
  shouldFail?: (stage: 'download' | 'install') => boolean;
};

export class FirmwareManager {
  private state: FirmwareStatus = 'Idle';
  private busy = false;
  private timers: NodeJS.Timeout[] = [];
  private schedule: FirmwareSchedule;

  constructor(private readonly options: FirmwareManagerOptions) {
    this.schedule = { ...options.schedule };
  }

  public getState() {
    return this.state;
  }

  /** Idle unless an update is running, as reported on a TriggerMessage. */
  public getActivity(): FirmwareStatus {
    return this.busy ? this.state : 'Idle';
  }

  public getSchedule(): FirmwareSchedule {
    return { ...this.schedule };
  }

  public setSchedule(overrides: Partial<FirmwareSchedule>) {
    this.schedule = { ...this.schedule, ...overrides };
  }

  public start(job: FirmwareJob): boolean {
    if (this.busy) return false;
    this.busy = true;

    const schedule = { ...this.schedule, ...job.schedule };
    const startDelay = Math.max(0, job.retrieveDate.getTime() - Date.now());
    const maxRetries = Number.isInteger(job.retries) && (job.retries as number) > 0 ? (job.retries as number) : 0;
    const retryIntervalMs = Number.isInteger(job.retryIntervalMs) && (job.retryIntervalMs as number) > 0
      ? (job.retryIntervalMs as number)
      : 0;
    let attemptsRemaining = maxRetries + 1;

    const fails = (stage: 'download' | 'install') => job.failStage === stage || this.options.shouldFail?.(stage) === true;

    const runAttempt = () => {
      this.scheduleTransition(0, 'Downloading', async () => {
        await this.options.onStatus('Downloading');

        let downloadFails = fails('download');
        if (!downloadFails) await this.options.download?.(job.location).catch(() => { downloadFails = true; });
        this.scheduleTransition(schedule.downloadMs, downloadFails ? 'DownloadFailed' : 'Downloaded', async () => {
          if (downloadFails) {
            attemptsRemaining -= 1;
            if (attemptsRemaining === 0) this.finish(); // the CSMS may send a new update as soon as it hears this
            await this.options.onStatus('DownloadFailed');
            if (attemptsRemaining > 0) this.scheduleTransition(retryIntervalMs, this.state, runAttempt);
            return;
          }

          await this.options.onStatus('Downloaded');
          if (this.options.beforeInstall && !await this.options.beforeInstall()) {
            this.finish();
            return;
          }

          this.scheduleTransition(0, 'Installing', async () => {
            await this.options.onStatus('Installing');

            const installFails = fails('install');
            this.scheduleTransition(schedule.installMs, installFails ? 'InstallationFailed' : 'Installed', async () => {
              if (installFails) {
                attemptsRemaining -= 1;
                if (attemptsRemaining === 0) this.finish();
                await this.options.onStatus('InstallationFailed');
                if (attemptsRemaining > 0) this.scheduleTransition(retryIntervalMs, this.state, runAttempt);
                return;
              }

              this.options.onInstalled(job.version ?? this.options.onVersionResolve(job.location));
              await this.options.reboot?.();
              this.finish();
              await this.options.onStatus('Installed');
            });
          });
        });
      });
    };

    this.clearTimers();
    this.scheduleTransition(startDelay, this.state, runAttempt);

    return true;
  }

  private finish(): void {
    this.busy = false;
    this.options.onDone?.();
  }

  private scheduleTransition(delayMs: number, next: FirmwareStatus, fn: () => Promise<void> | void) {
    const timer = setTimeout(async () => {
      this.state = next;
      await fn();
    }, Math.min(delayMs, 2 ** 31 - 1)); // a longer timer would go off at once
    this.timers.push(timer);
  }

  private clearTimers() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }
}