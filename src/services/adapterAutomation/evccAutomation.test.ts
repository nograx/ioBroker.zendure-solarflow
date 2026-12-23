import { expect } from "chai";
import { type SinonFakeTimers, useFakeTimers } from "sinon";
import type { ZendureSolarflow } from "../../main";
import type { ZenIobDevice } from "../../models/deviceModels/ZenIobDevice";
import { runZeroFeedInAutomation, updateAutomationDeviceMetrics } from "./adapterAutomation";
import { refreshEvccControl } from "./evccControl";

const MODE = "adapterAutomation.evccBatteryMode";
const ONE_HOUR_MS = 60 * 60 * 1000;

describe("adapterAutomation => control by evcc", () => {
  const states = new Map<string, unknown>();
  const errors: string[] = [];
  let gridPower = 500;
  let clock: SinonFakeTimers;

  const createDevice = (deviceKey: string, isAcOnly: boolean, canChargeByAc: boolean): ZenIobDevice => {
    const id = `test.${deviceKey}`;
    states.set(`${id}.adapterAutomation.automationEnabled`, true);
    states.set(`${id}.adapterAutomation.suggestedInverseMaxPower`, 800);
    states.set(`${id}.electricLevel`, 60);
    states.set(`${id}.minSoc`, 10);
    states.set(`${id}.chargeMaxLimit`, 1200);
    states.set(`${id}.solarInputPower`, 0);
    return {
      productKey: "test",
      deviceKey,
      isAcOnly,
      canChargeByAc,
      isZenSdkSupported: true,
      hasPackData: true,
      controlStates: ["setDeviceAutomationInOutLimit"],
      maxInputLimit: 1200,
      nominalCapacityWh: 2000,
      getMaxBatteryChargePower: () => undefined,
      setDeviceAutomationInOutLimit: (limit: number) =>
        states.set(`${id}.control.setDeviceAutomationInOutLimit`, limit),
    } as unknown as ZenIobDevice;
  };

  const devices = [
    createDevice("hybrid", false, true),
    createDevice("acOnly", true, true),
    createDevice("excluded", true, true),
    createDevice("hub", false, false),
  ];
  states.set("test.excluded.adapterAutomation.disableAcCharging", true);

  // All changes are reported as old, so the control cycle doesn't wait for the devices to settle
  const getState = (id: string) => {
    const time = Date.now() - ONE_HOUR_MS;
    return Promise.resolve(states.has(id) ? { val: states.get(id), ts: time, lc: time } : undefined);
  };
  const ignore = (): void => {};
  const adapter = {
    namespace: "zendure-solarflow.0",
    config: { enableAutomation: true, useEvccControl: true },
    log: { debug: ignore, info: ignore, warn: ignore, error: (message: string) => errors.push(message) },
    zenIobDeviceList: devices,
    getStateAsync: getState,
    getForeignStateAsync: getState,
    setState: (id: string, val: unknown) => Promise.resolve(void states.set(id, val)),
    setStateChangedAsync: (id: string, val: unknown) => Promise.resolve(void states.set(id, val)),
    // Run delayed commands right away
    setTimeout: (callback: () => void) => void callback(),
    clearTimeout: ignore,
  } as unknown as ZendureSolarflow;

  const runWithMode = async (mode: string, grid = ++gridPower): Promise<Record<string, number>> => {
    clock.tick(20 * 1000);
    states.set(MODE, mode);
    await refreshEvccControl(adapter);
    await updateAutomationDeviceMetrics(adapter);
    await runZeroFeedInAutomation(adapter, grid);
    return Object.fromEntries(
      devices.map((device) => [
        device.deviceKey,
        Number(states.get(`test.${device.deviceKey}.control.setDeviceAutomationInOutLimit`) ?? 0),
      ]),
    );
  };

  before(() => {
    clock = useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    states.set("adapterAutomation.automationEnabled", true);
    states.set("adapterAutomation.setPoint", 10);
  });

  after(async () => {
    states.set(MODE, "normal");
    await refreshEvccControl(adapter);
    clock.restore();
  });

  it("should charge all devices that can charge by AC and aren't excluded", async () => {
    expect(await runWithMode("charge")).to.deep.equal({ hybrid: -1200, acOnly: -1200, excluded: 0, hub: 0 });
    expect(errors).to.deep.equal([]);
  });

  it("should stop charging and not discharge in mode holddischarge", async () => {
    const limits = await runWithMode("holddischarge");
    expect(limits.hybrid).to.equal(0);
    expect(limits.acOnly).to.be.within(-50, 0); // charge keep-alive before it stops
    expect(limits.excluded).to.equal(0);
    expect(limits.hub).to.equal(0);
  });

  it("should feed in again in mode normal", async () => {
    // The first cycle only wakes up the lead device
    await runWithMode("normal");
    await runWithMode("normal");
    const limits = await runWithMode("normal");
    expect(Object.values(limits).reduce((sum, limit) => sum + Math.max(limit, 0), 0)).to.be.greaterThan(100);
  });

  const getTotalFeedIn = (limits: Record<string, number>): number =>
    Object.values(limits).reduce((sum, limit) => sum + Math.max(limit, 0), 0);

  it("should keep the limits while the grid power is within the target range", async () => {
    const limits = await runWithMode("normal");
    expect(getTotalFeedIn(limits)).to.be.greaterThan(100);
    expect(await runWithMode("normal", 15)).to.deep.equal(limits);
  });

  it("should stop discharging although the grid power is within the target range", async () => {
    expect(getTotalFeedIn(await runWithMode("holddischarge", 16))).to.equal(0);
  });

  it("should start and stop grid charging although the grid power is within the target range", async () => {
    clock.tick(60 * 1000);
    expect((await runWithMode("charge", 17)).hybrid).to.equal(-1200);
    expect((await runWithMode("holdcharge", 18)).hybrid).to.be.at.least(0);
  });

  it("should apply a new mode although the grid meter sends the same value again", async () => {
    for (let i = 0; i < 3; i++) {
      await runWithMode("normal");
    }
    const limits = await runWithMode("normal", 700);
    expect(getTotalFeedIn(limits)).to.be.greaterThan(100);
    expect(await runWithMode("normal", 700)).to.deep.equal(limits);
    expect(getTotalFeedIn(await runWithMode("holddischarge", 700))).to.equal(0);
  });

  // Status code without the lead device flag (see deviceStatus.ts)
  const taskOf = (deviceKey: string): number => {
    const code = Number(states.get(`test.${deviceKey}.adapterAutomation.status`));
    return code - (code % 10);
  };

  it("should report in the status of each device what it does on demand of evcc", async () => {
    clock.tick(60 * 1000);
    await runWithMode("charge", 300);
    expect(taskOf("hybrid")).to.equal(140); // charging from the grid, demanded by evcc
    expect(taskOf("acOnly")).to.equal(140);
    expect(taskOf("hub")).to.equal(170); // can't charge by AC: discharge locked by evcc
    expect(taskOf("excluded")).to.not.equal(140); // its own 'disableAcCharging' has priority

    await runWithMode("holddischarge", 300);
    expect(taskOf("hybrid")).to.equal(170);
    expect(taskOf("hub")).to.equal(170);

    // Grid export: the AC-only device would charge from surplus, but evcc blocks it
    for (let i = 0; i < 3; i++) {
      await runWithMode("holdcharge", -400);
    }
    expect(taskOf("acOnly")).to.equal(180);

    // Without a demand of evcc the regular codes are back
    for (let i = 0; i < 3; i++) {
      await runWithMode("normal", 400);
    }
    for (const device of devices) {
      expect(taskOf(device.deviceKey)).to.be.below(140);
    }
  });

  it("should never change the switches of the devices", () => {
    for (const device of devices) {
      expect(states.has(`test.${device.deviceKey}.adapterAutomation.forceAcCharging`)).to.equal(false);
      expect(states.has(`test.${device.deviceKey}.adapterAutomation.disableDischarge`)).to.equal(false);
    }
  });
});
