import { expect } from "chai";
import { type SinonFakeTimers, useFakeTimers } from "sinon";
import { DeviceConnectionMode } from "../../helpers/enums";
import { ZenSdkIobDevice } from "./ZenSdkIobDevice";

const MINUTE_MS = 60 * 1000;

describe("ZenSdkIobDevice => turn off smartMode in standby", () => {
  let clock: SinonFakeTimers;
  let states: Record<string, number>;
  let writes: string[];
  let failWrites: boolean;
  /** Whether written values are reported back by the device. */
  let reportWrites: boolean;

  const createDevice = (resetSmartModeInStandby: boolean): ZenSdkIobDevice => {
    const device = Object.create(ZenSdkIobDevice.prototype);
    return Object.assign(device, {
      productKey: "p",
      deviceKey: "d",
      maxInputLimit: 1200,
      maxOutputLimit: 800,
      deviceConnectionMode: DeviceConnectionMode.zenSDK,
      adapter: {
        config: { resetSmartModeInStandby },
        log: { debug: () => {} },
        getStateAsync: (id: string) => Promise.resolve({ val: states[id.replace("p.d.", "")] }),
        setInterval: (callback: () => void, ms: number) => setInterval(callback, ms),
        clearInterval: (interval: NodeJS.Timeout) => clearInterval(interval),
      },
      updateProperty: (property: string, value: number) => {
        writes.push(`${property}=${value}`);
        if (!failWrites && reportWrites) {
          states[property] = value;
        }
        return Promise.resolve(!failWrites);
      },
      updateSolarFlowControlState: () => Promise.resolve(),
    }) as ZenSdkIobDevice;
  };

  beforeEach(() => {
    clock = useFakeTimers();
    states = { smartMode: 1, acMode: 2, inputLimit: 0, outputLimit: 0, solarInputPower: 0, electricLevel: 50 };
    writes = [];
    failWrites = false;
    reportWrites = true;
  });
  afterEach(() => clock.restore());

  it("leaves smartMode on if the setting is off", async () => {
    await createDevice(false).setDeviceAutomationInOutLimit(0);
    await clock.tickAsync(60 * MINUTE_MS);
    expect(writes).to.deep.equal([]);
  });

  it("turns smartMode off once after 10 minutes, also if 0 is set repeatedly", async () => {
    const device = createDevice(true);
    await device.setDeviceAutomationInOutLimit(0);
    await clock.tickAsync(5 * MINUTE_MS);
    await device.setDeviceAutomationInOutLimit(0);
    await clock.tickAsync(4.9 * MINUTE_MS);
    expect(writes).to.deep.equal([]);
    await clock.tickAsync(0.1 * MINUTE_MS);
    expect(writes).to.deep.equal(["smartMode=0"]);
    await device.setDeviceAutomationInOutLimit(0);
    await clock.tickAsync(60 * MINUTE_MS);
    expect(writes).to.deep.equal(["smartMode=0"]);
  });

  it("starts the delay again after a limit other than 0", async () => {
    const device = createDevice(true);
    await device.setDeviceAutomationInOutLimit(0);
    await clock.tickAsync(9 * MINUTE_MS);
    await device.setDeviceAutomationInOutLimit(100);
    await clock.tickAsync(20 * MINUTE_MS);
    await device.setDeviceAutomationInOutLimit(0);
    await clock.tickAsync(9 * MINUTE_MS);
    expect(writes).to.not.include("smartMode=0");
    await clock.tickAsync(MINUTE_MS);
    expect(writes).to.include("smartMode=0");
  });

  it("doesn't depend on solar input and SOC", async () => {
    states.solarInputPower = 200;
    states.electricLevel = 100;
    await createDevice(true).setDeviceAutomationInOutLimit(0);
    await clock.tickAsync(10 * MINUTE_MS);
    expect(writes).to.deep.equal(["smartMode=0"]);
  });

  it("turns smartMode on before any other write, even if the reported state is outdated", async () => {
    for (const limit of [100, -100]) {
      writes = [];
      reportWrites = false;
      const device = createDevice(true);
      await device.setDeviceAutomationInOutLimit(0);
      await clock.tickAsync(10 * MINUTE_MS);
      expect(writes).to.deep.equal(["smartMode=0"]);
      await device.setDeviceAutomationInOutLimit(limit);
      expect(writes[1]).to.equal("smartMode=1");
      expect(writes.length).to.be.greaterThan(2);
    }
  });

  it("repeats a failed write", async () => {
    failWrites = true;
    await createDevice(true).setDeviceAutomationInOutLimit(0);
    await clock.tickAsync(10 * MINUTE_MS);
    failWrites = false;
    await clock.tickAsync(10 * MINUTE_MS);
    expect(writes).to.deep.equal(["smartMode=0", "smartMode=0"]);
  });
});
