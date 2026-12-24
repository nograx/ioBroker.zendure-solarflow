"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var zenSdkRequestScheduler_exports = {};
__export(zenSdkRequestScheduler_exports, {
  ZenSdkRequestScheduler: () => ZenSdkRequestScheduler
});
module.exports = __toCommonJS(zenSdkRequestScheduler_exports);
class ZenSdkRequestScheduler {
  /**
   * @param pollFn queries the current values of the device; must stop and return false when the signal is aborted
   * @param timers timer functions (adapter timers, so they are cleared on unload)
   * @param shouldPollAfterWrite whether a query should be sent after a command (e.g. false if polling is disabled)
   */
  constructor(pollFn, timers, shouldPollAfterWrite = () => true) {
    this.pollFn = pollFn;
    this.timers = timers;
    this.shouldPollAfterWrite = shouldPollAfterWrite;
  }
  static QUIET_AFTER_WRITE_MS = 1500;
  static MAX_POLL_DELAY_MS = 5e3;
  /** Check interval while a command is still running after the quiet time (e.g. retries) */
  static WRITE_RUNNING_RECHECK_MS = 250;
  queue = Promise.resolve();
  quietUntil = 0;
  writesInProgress = 0;
  abortablePolls = /* @__PURE__ */ new Set();
  deferredPoll;
  stopped = false;
  /**
   * Sends a command to the device. Aborts running and waiting queries and starts the quiet time.
   *
   * @param writeFn sends the command
   */
  write(writeFn) {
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
  requestPoll() {
    if (this.stopped) {
      return Promise.resolve(false);
    }
    if (this.deferredPoll) {
      return this.deferredPoll.promise;
    }
    if (!this.isQuiet()) {
      return this.runPoll(true);
    }
    let resolve = () => {
    };
    const promise = new Promise((r) => resolve = r);
    this.deferredPoll = { promise, resolve, requestedAt: this.timers.now() };
    this.scheduleDeferredPoll();
    return promise;
  }
  /** Stops the scheduler on adapter unload: waiting queries are answered with false and not sent anymore. */
  stop() {
    this.stopped = true;
    this.abortablePolls.forEach((controller) => controller.abort());
    if (this.deferredPoll) {
      if (this.deferredPoll.timer !== void 0) {
        this.timers.clearTimer(this.deferredPoll.timer);
      }
      this.deferredPoll.resolve(false);
      this.deferredPoll = void 0;
    }
  }
  isQuiet() {
    return this.writesInProgress > 0 || this.timers.now() < this.quietUntil;
  }
  extendQuietTime() {
    this.quietUntil = Math.max(this.quietUntil, this.timers.now() + ZenSdkRequestScheduler.QUIET_AFTER_WRITE_MS);
  }
  scheduleDeferredPoll() {
    const deferred = this.deferredPoll;
    if (!deferred || this.stopped) {
      return;
    }
    const now = this.timers.now();
    const overdueAt = deferred.requestedAt + ZenSdkRequestScheduler.MAX_POLL_DELAY_MS;
    const isQuiet = this.isQuiet();
    if (!isQuiet || now >= overdueAt) {
      this.deferredPoll = void 0;
      void this.runPoll(!isQuiet).then(deferred.resolve);
      return;
    }
    const untilQuietEnds = this.quietUntil > now ? this.quietUntil - now : ZenSdkRequestScheduler.WRITE_RUNNING_RECHECK_MS;
    deferred.timer = this.timers.setTimer(
      () => {
        deferred.timer = void 0;
        this.scheduleDeferredPoll();
      },
      Math.min(untilQuietEnds, overdueAt - now)
    );
  }
  runPoll(abortable) {
    const controller = new AbortController();
    if (abortable) {
      this.abortablePolls.add(controller);
    }
    return this.enqueue(async () => {
      try {
        if (controller.signal.aborted) {
          return void 0;
        }
        const success = await this.pollFn(controller.signal);
        return controller.signal.aborted ? void 0 : success;
      } finally {
        this.abortablePolls.delete(controller);
      }
    }).then(
      (success) => (
        // Aborted by a command: the query is sent again after the quiet time, the caller gets that result
        success === void 0 ? this.requestPoll() : success
      )
    );
  }
  enqueue(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => void 0);
    return result;
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  ZenSdkRequestScheduler
});
//# sourceMappingURL=zenSdkRequestScheduler.js.map
