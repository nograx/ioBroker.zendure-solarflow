import { expect } from "chai";
import { ZenSdkRequestScheduler, type ZenSdkSchedulerTimers } from "./zenSdkRequestScheduler";

describe("zenSdkRequestScheduler => commands and queries of zenSDK", () => {
  const QUIET = ZenSdkRequestScheduler.QUIET_AFTER_WRITE_MS;
  const MAX_DELAY = ZenSdkRequestScheduler.MAX_POLL_DELAY_MS;

  let now = 0;
  let timers: { at: number; callback: () => void; id: number }[] = [];
  let nextTimerId = 0;
  /** Order of the requests sent to the device, with the time they were started */
  let requests: string[] = [];
  let pollResolvers: ((success: boolean) => void)[] = [];
  let writeResolvers: (() => void)[] = [];
  let pollsAfterWrite = true;

  const fakeTimers: ZenSdkSchedulerTimers = {
    now: () => now,
    setTimer: (callback, ms) => {
      const id = ++nextTimerId;
      timers.push({ at: now + ms, callback, id });
      return id;
    },
    clearTimer: (handle) => {
      timers = timers.filter((timer) => timer.id !== handle);
    },
  };

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
  };

  // Advances the simulated time and runs the timers that are due
  const advance = async (ms: number): Promise<void> => {
    const end = now + ms;
    for (;;) {
      await flush();
      const due = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) {
        break;
      }
      timers = timers.filter((timer) => timer !== due);
      now = due.at;
      due.callback();
    }
    now = end;
    await flush();
  };

  const createScheduler = (): ZenSdkRequestScheduler =>
    new ZenSdkRequestScheduler(
      (signal) =>
        new Promise<boolean>((resolve) => {
          requests.push(`poll@${now}`);
          pollResolvers.push(resolve);
          signal.addEventListener("abort", () => {
            requests.push(`abort@${now}`);
            pollResolvers = pollResolvers.filter((r) => r !== resolve);
            resolve(false);
          });
        }),
      fakeTimers,
      () => pollsAfterWrite,
    );

  const write = (scheduler: ZenSdkRequestScheduler): Promise<void> =>
    scheduler.write(
      () =>
        new Promise<void>((resolve) => {
          requests.push(`write@${now}`);
          writeResolvers.push(resolve);
        }),
    );

  // Answers the oldest open query or command of the device
  const answerPoll = async (success = true): Promise<void> => {
    pollResolvers.shift()?.(success);
    await flush();
  };
  const answerWrite = async (): Promise<void> => {
    writeResolvers.shift()?.();
    await flush();
  };

  beforeEach(() => {
    now = 1000;
    timers = [];
    requests = [];
    pollResolvers = [];
    writeResolvers = [];
    pollsAfterWrite = true;
  });

  it("queries immediately when no command was sent", async () => {
    const scheduler = createScheduler();
    const result = scheduler.requestPoll();
    await flush();
    expect(requests).to.deep.equal(["poll@1000"]);
    await answerPoll(true);
    expect(await result).to.equal(true);
  });

  it("queries once after the quiet time following a command", async () => {
    const scheduler = createScheduler();
    void write(scheduler);
    await flush();
    await answerWrite();

    // A query during the quiet time waits
    const result = scheduler.requestPoll();
    await advance(QUIET - 1);
    expect(requests).to.deep.equal(["write@1000"]);

    await advance(1);
    expect(requests).to.deep.equal(["write@1000", `poll@${1000 + QUIET}`]);
    await answerPoll(true);
    expect(await result).to.equal(true);

    // The query after the command and the requested one were combined into one
    await advance(MAX_DELAY);
    expect(requests).to.have.length(2);
  });

  it("restarts the quiet time with every further command", async () => {
    const scheduler = createScheduler();
    void write(scheduler);
    await flush();
    await answerWrite();
    await advance(1000);
    void write(scheduler);
    await flush();
    await answerWrite();

    await advance(QUIET - 1);
    expect(requests).to.deep.equal(["write@1000", "write@2000"]);
    await advance(1);
    expect(requests).to.deep.equal(["write@1000", "write@2000", `poll@${2000 + QUIET}`]);
  });

  it("aborts a running query for a command and repeats it after the quiet time", async () => {
    const scheduler = createScheduler();
    const result = scheduler.requestPoll();
    await flush();
    void write(scheduler);
    await flush();
    // The command is sent right after the aborted query, not after its timeout
    expect(requests).to.deep.equal(["poll@1000", "abort@1000", "write@1000"]);
    await answerWrite();

    await advance(QUIET);
    expect(requests).to.deep.equal(["poll@1000", "abort@1000", "write@1000", `poll@${1000 + QUIET}`]);
    await answerPoll(true);
    // The caller of the aborted query gets the result of the repeated one
    expect(await result).to.equal(true);
  });

  it("sends a query at the latest after the maximum delay, even with frequent commands", async () => {
    const scheduler = createScheduler();
    void write(scheduler);
    await flush();
    await answerWrite();
    void scheduler.requestPoll();

    // A command every second keeps the quiet time running
    for (let i = 0; i < 4; i++) {
      await advance(1000);
      void write(scheduler);
      await flush();
      await answerWrite();
    }
    expect(requests.filter((r) => r.startsWith("poll"))).to.have.length(0);

    await advance(1000);
    expect(requests.at(-1)).to.equal(`poll@${1000 + MAX_DELAY}`);

    // The overdue query is not aborted by the next command, the command waits for it
    void write(scheduler);
    await flush();
    expect(requests.at(-1)).to.equal(`poll@${1000 + MAX_DELAY}`);
    await answerPoll(true);
    expect(requests.at(-1)).to.equal(`write@${1000 + MAX_DELAY}`);
  });

  it("waits for a command that is still running after the quiet time (e.g. retries)", async () => {
    const scheduler = createScheduler();
    void write(scheduler);
    await flush();
    void scheduler.requestPoll();

    await advance(QUIET + 1000);
    expect(requests).to.deep.equal(["write@1000"]);

    await answerWrite();
    await advance(QUIET);
    expect(requests.at(-1)).to.match(/^poll@/);
  });

  it("doesn't query after a command when polling is disabled", async () => {
    pollsAfterWrite = false;
    const scheduler = createScheduler();
    void write(scheduler);
    await flush();
    await answerWrite();
    await advance(MAX_DELAY);
    expect(requests).to.deep.equal(["write@1000"]);
  });

  it("answers waiting queries with false when stopped", async () => {
    const scheduler = createScheduler();
    void write(scheduler);
    await flush();
    await answerWrite();
    const result = scheduler.requestPoll();
    scheduler.stop();
    expect(await result).to.equal(false);
    await advance(MAX_DELAY);
    expect(requests).to.deep.equal(["write@1000"]);
  });
});
