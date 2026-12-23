import { expect } from "chai";
import { type SinonFakeTimers, useFakeTimers } from "sinon";
import type { ZendureSolarflow } from "../../main";
import type { ZenIobDevice } from "../../models/deviceModels/ZenIobDevice";
import {
  checkGridMeter,
  noteGridMeterMessage,
  refreshAutomationStatuses,
  runZeroFeedInAutomation,
  updateAutomationDeviceMetrics,
} from "./adapterAutomation";
import { refreshEvccControl } from "./evccControl";

const MINUTE_MS = 60 * 1000;
const MODE = "adapterAutomation.evccBatteryMode";

describe("adapterAutomation => grid meter outage", () => {
  const states = new Map<string, unknown>();
  const warnings: string[] = [];
  const infos: string[] = [];
  let commands: string[] = [];
  let clock: SinonFakeTimers;
  // The time never goes back between the tests, as the automation remembers when a device last stopped charging
  let startTime = Date.now();

  const limitId = (key: string): string => `watchdog.${key}.control.setDeviceAutomationInOutLimit`;
  const statusOf = (key: string): unknown => states.get(`watchdog.${key}.adapterAutomation.status`);

  const createDevice = (deviceKey: string): ZenIobDevice => {
    const id = `watchdog.${deviceKey}`;
    states.set(`${id}.electricLevel`, 60);
    states.set(`${id}.minSoc`, 10);
    states.set(`${id}.chargeMaxLimit`, 1200);
    states.set(`${id}.adapterAutomation.suggestedInverseMaxPower`, 800);
    return {
      productKey: "watchdog",
      deviceKey,
      isAcOnly: false,
      canChargeByAc: true,
      isZenSdkSupported: true,
      hasPackData: true,
      controlStates: ["setDeviceAutomationInOutLimit"],
      maxInputLimit: 1200,
      nominalCapacityWh: 2000,
      getMaxBatteryChargePower: () => undefined,
      setDeviceAutomationInOutLimit: (limit: number) => {
        commands.push(`${deviceKey}=${limit}`);
        states.set(limitId(deviceKey), limit);
      },
    } as unknown as ZenIobDevice;
  };

  const getState = (id: string) => {
    const time = Date.now() - 60 * MINUTE_MS;
    return Promise.resolve(states.has(id) ? { val: states.get(id), ts: time, lc: time } : undefined);
  };
  const ignore = (): void => {};
  const adapter = {
    namespace: "zendure-solarflow.0",
    config: { enableAutomation: true, useEvccControl: true },
    log: {
      debug: ignore,
      info: (message: string) => infos.push(message),
      warn: (message: string) => warnings.push(message),
      error: ignore,
    },
    zenIobDeviceList: [createDevice("a"), createDevice("manual")],
    getStateAsync: getState,
    getForeignStateAsync: getState,
    setState: (id: string, val: unknown) => Promise.resolve(void states.set(id, val)),
    setStateChangedAsync: (id: string, val: unknown) => Promise.resolve(void states.set(id, val)),
    setTimeout: (callback: () => void) => void callback(),
    clearTimeout: ignore,
  } as unknown as ZendureSolarflow;

  /** Runs the relevant part of the job that runs every minute. */
  const runMinutes = async (minutes: number): Promise<void> => {
    for (let i = 0; i < minutes; i++) {
      clock.tick(MINUTE_MS);
      await refreshEvccControl(adapter);
      await updateAutomationDeviceMetrics(adapter);
      await checkGridMeter(adapter);
      await refreshAutomationStatuses(adapter);
    }
  };

  beforeEach(async () => {
    clock = useFakeTimers({ now: startTime, toFake: ["Date"] });
    states.set("adapterAutomation.automationEnabled", true);
    states.set("adapterAutomation.gridMeterTimeout", 5);
    states.set("watchdog.a.adapterAutomation.automationEnabled", true);
    states.set("watchdog.manual.adapterAutomation.automationEnabled", false);
    states.set("watchdog.a.adapterAutomation.forceAcCharging", false);
    states.set("watchdog.a.electricLevel", 60);
    states.set(limitId("a"), 400);
    states.set(limitId("manual"), 300);
    states.set(MODE, "normal");
    await refreshEvccControl(adapter);
    noteGridMeterMessage(adapter);
    warnings.length = 0;
    infos.length = 0;
    commands = [];
  });

  afterEach(async () => {
    states.set(MODE, "normal");
    await refreshEvccControl(adapter);
    noteGridMeterMessage(adapter);
    startTime = Date.now() + 10 * MINUTE_MS;
    clock.restore();
  });

  it("sets the automated devices to 0 W after the timeout and warns once", async () => {
    await runMinutes(4);
    expect(commands).to.deep.equal([]);
    await runMinutes(10);
    expect(commands).to.deep.equal(["a=0"]);
    expect(statusOf("a")).to.equal(3);
    expect(statusOf("manual")).to.equal(1);
    expect(warnings.length).to.equal(1);
  });

  it("accepts unchanged values as sign of life", async () => {
    for (let i = 0; i < 5; i++) {
      await runMinutes(4);
      noteGridMeterMessage(adapter);
    }
    expect(commands).to.deep.equal([]);
  });

  it("can be switched off", async () => {
    states.set("adapterAutomation.gridMeterTimeout", 0);
    await runMinutes(60);
    expect(commands).to.deep.equal([]);
  });

  it("does nothing while the automation is off", async () => {
    states.set("adapterAutomation.automationEnabled", false);
    await runMinutes(60);
    expect(commands).to.deep.equal([]);
    expect(warnings).to.deep.equal([]);
  });

  it("repeats the command if a device didn't accept it", async () => {
    await runMinutes(5);
    states.set(limitId("a"), 400);
    await runMinutes(1);
    expect(commands).to.deep.equal(["a=0", "a=0"]);
  });

  it("resumes with the next value, even if it's the same as before", async () => {
    await runZeroFeedInAutomation(adapter, 500);
    await runMinutes(6);
    expect(states.get(limitId("a"))).to.equal(0);
    commands = [];
    noteGridMeterMessage(adapter);
    await refreshAutomationStatuses(adapter);
    expect(statusOf("a")).to.equal(2);
    await runZeroFeedInAutomation(adapter, 500);
    expect(infos.some((message) => message.includes("sends values again"))).to.equal(true);
    expect(Number(states.get(limitId("a")))).to.be.greaterThan(0);
  });

  it("keeps charging from the grid and stops when evcc's mode changes", async () => {
    states.set(limitId("a"), -1200);
    states.set(MODE, "charge");
    await runMinutes(10);
    expect(commands).to.deep.equal([]);
    expect(statusOf("a")).to.equal(140); // charging demanded by evcc
    states.set(MODE, "normal");
    await runMinutes(1);
    expect(commands).to.deep.equal(["a=0"]);
  });

  it("starts charging from the grid via 0 W and stops when the battery is full", async () => {
    states.set(MODE, "charge");
    await runMinutes(5);
    expect(commands).to.deep.equal(["a=0"]);
    expect(statusOf("a")).to.equal(150); // waiting before the charge demanded by evcc
    await runMinutes(1);
    expect(commands).to.deep.equal(["a=0", "a=-1200"]);
    states.set("watchdog.a.electricLevel", 100);
    await runMinutes(1);
    expect(commands).to.deep.equal(["a=0", "a=-1200", "a=0"]);
  });
});
