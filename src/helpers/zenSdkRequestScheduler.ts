/** Timer functions used by the scheduler, injectable for tests */
export interface ZenSdkSchedulerTimers {
  now: () => number;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

/** A poll that waits for the end of the quiet time after a write */
interface DeferredPoll {
  promise: Promise<boolean>;
  resolve: (success: boolean) => void;
  timer?: unknown;
  requestedAt: number;
}

/**
 * Coordinates the zenSDK requests to one device, so that a command (POST /properties/write) is never sent at
 * the same time as or shortly before a query of the current values (GET /properties/report):
 *
 * - Only one request at a time is sent to the device (queue).
 * - A command aborts a running or waiting query, so the command doesn't have to wait for it.
 * - After a command, no query is sent for QUIET_AFTER_WRITE_MS. Every further command restarts this time.
 * - A query in the quiet time is not dropped, but sent once when the quiet time is over. After a command, one
 *   query is always sent, so the new values are known shortly after the command.
 * - A query is delayed by at most MAX_POLL_DELAY_MS, so frequent commands can't prevent queries at all. Such
 *   an overdue query only waits for the running command and is not aborted by further commands.
 */
export class ZenSdkRequestScheduler {
  public static readonly QUIET_AFTER_WRITE_MS = 1500;
  public static readonly MAX_POLL_DELAY_MS = 5000;
  /** Check interval while a command is still running after the quiet time (e.g. retries) */
  private static readonly WRITE_RUNNING_RECHECK_MS = 250;

  private queue: Promise<unknown> = Promise.resolve();
  private quietUntil = 0;
  private writesInProgress = 0;
  private readonly abortablePolls = new Set<AbortController>();
  private deferredPoll?: DeferredPoll;
  private stopped = false;

  /**
   * @param pollFn queries the current values of the device; must stop and return false when the signal is aborted
   * @param timers timer functions (adapter timers, so they are cleared on unload)
   * @param shouldPollAfterWrite whether a query should be sent after a command (e.g. false if polling is disabled)
   */
  public constructor(
    private readonly pollFn: (signal: AbortSignal) => Promise<boolean>,
    private readonly timers: ZenSdkSchedulerTimers,
    private readonly shouldPollAfterWrite: () => boolean = () => true,
  ) {}

  /**
   * Sends a command to the device. Aborts running and waiting queries and starts the quiet time.
   *
   * @param writeFn sends the command
   */
  public write<T>(writeFn: () => Promise<T>): Promise<T> {
    this.writesInProgress++;
    this.extendQuietTime();
    this.abortablePolls.forEach((controller) => controller.abort());

    return this.enqueue(async () => {
      try {
        return await writeFn();
      } finally {
        this.writesInProgress--;
        this.extendQuietTime();
        if (!this.stopped && this.shouldPollAfterWrite()) {
          // Get the new values once the quiet time is over (combined with further commands and queries)
          void this.requestPoll();
        }
      }
    });
  }

  /**
   * Queries the current values of the device: immediately if no command was sent recently, otherwise once the
   * quiet time is over (at the latest after MAX_POLL_DELAY_MS). Requests in the meantime share this query.
   *
   * @returns whether the device answered
   */
  public requestPoll(): Promise<boolean> {
    if (this.stopped) {
      return Promise.resolve(false);
    }
    if (this.deferredPoll) {
      return this.deferredPoll.promise;
    }
    if (!this.isQuiet()) {
      return this.runPoll(true);
    }

    let resolve: (success: boolean) => void = () => {};
    const promise = new Promise<boolean>((r) => (resolve = r));
    this.deferredPoll = { promise, resolve, requestedAt: this.timers.now() };
    this.scheduleDeferredPoll();
    return promise;
  }

  /** Stops the scheduler on adapter unload: waiting queries are answered with false and not sent anymore. */
  public stop(): void {
    this.stopped = true;
    this.abortablePolls.forEach((controller) => controller.abort());
    if (this.deferredPoll) {
      if (this.deferredPoll.timer !== undefined) {
        this.timers.clearTimer(this.deferredPoll.timer);
      }
      this.deferredPoll.resolve(false);
      this.deferredPoll = undefined;
    }
  }

  private isQuiet(): boolean {
    return this.writesInProgress > 0 || this.timers.now() < this.quietUntil;
  }

  private extendQuietTime(): void {
    this.quietUntil = Math.max(this.quietUntil, this.timers.now() + ZenSdkRequestScheduler.QUIET_AFTER_WRITE_MS);
  }

  private scheduleDeferredPoll(): void {
    const deferred = this.deferredPoll;
    if (!deferred || this.stopped) {
      return;
    }

    const now = this.timers.now();
    const overdueAt = deferred.requestedAt + ZenSdkRequestScheduler.MAX_POLL_DELAY_MS;
    const isQuiet = this.isQuiet();

    if (!isQuiet || now >= overdueAt) {
      this.deferredPoll = undefined;
      // An overdue query is not aborted by further commands, otherwise frequent commands could prevent queries
      void this.runPoll(!isQuiet).then(deferred.resolve);
      return;
    }

    // The quiet time may be over while a command is still running (e.g. retries): check again shortly
    const untilQuietEnds =
      this.quietUntil > now ? this.quietUntil - now : ZenSdkRequestScheduler.WRITE_RUNNING_RECHECK_MS;
    deferred.timer = this.timers.setTimer(
      () => {
        deferred.timer = undefined;
        this.scheduleDeferredPoll();
      },
      Math.min(untilQuietEnds, overdueAt - now),
    );
  }

  private runPoll(abortable: boolean): Promise<boolean> {
    const controller = new AbortController();
    if (abortable) {
      this.abortablePolls.add(controller);
    }

    return this.enqueue(async () => {
      try {
        if (controller.signal.aborted) {
          return undefined;
        }
        const success = await this.pollFn(controller.signal);
        return controller.signal.aborted ? undefined : success;
      } finally {
        this.abortablePolls.delete(controller);
      }
    }).then((success) =>
      // Aborted by a command: the query is sent again after the quiet time, the caller gets that result
      success === undefined ? this.requestPoll() : success,
    );
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
