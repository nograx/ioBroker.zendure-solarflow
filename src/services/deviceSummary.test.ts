import { expect } from "chai";
import type { ZendureSolarflow } from "../main";
import type { ZenIobDevice } from "../models/deviceModels/ZenIobDevice";
import { SUMMARY_CHANNEL, updateDeviceSummary } from "./deviceSummary";

describe("deviceSummary => sum of all devices", () => {
  const states = new Map<string, unknown>();
  let devices: ZenIobDevice[] = [];

  const summary = (key: string): unknown => states.get(`${SUMMARY_CHANNEL}.${key}`);

  const addDevice = (
    productKey: string,
    deviceKey: string,
    values: Record<string, unknown>,
    nominalCapacityWh?: number,
  ): void => {
    for (const [key, value] of Object.entries(values)) {
      states.set(`${productKey}.${deviceKey}.${key}`, value);
    }
    devices.push({ productKey, deviceKey, nominalCapacityWh, maxInputLimit: 1200 } as unknown as ZenIobDevice);
  };

  const ignore = (): void => {};
  const adapter = {
    log: { debug: ignore, info: ignore, warn: ignore, error: ignore },
    get zenIobDeviceList() {
      return devices;
    },
    getStateAsync: (id: string) => Promise.resolve(states.has(id) ? { val: states.get(id) } : undefined),
    setStateChangedAsync: (id: string, val: unknown) => Promise.resolve(void states.set(id, val)),
    setTimeout: ignore,
    clearTimeout: ignore,
  } as unknown as ZendureSolarflow;

  beforeEach(() => {
    states.clear();
    devices = [];
  });

  it("weights the SOC by the capacity of the batteries and sums up the powers", async () => {
    addDevice(
      "pk",
      "big",
      {
        electricLevel: 80,
        outputPackPower: 0,
        packInputPower: 400,
        outputHomePower: 390,
        gridInputPower: 0,
        solarInputPower: 0,
        chargeMaxLimit: 1200,
        inverseMaxPower: 800,
      },
      3000,
    );
    addDevice(
      "pk",
      "small",
      {
        electricLevel: 20,
        outputPackPower: 300,
        packInputPower: 0,
        outputHomePower: 0,
        gridInputPower: 100,
        solarInputPower: 220,
        chargeMaxLimit: 800,
        inverseMaxPower: 600,
      },
      1000,
    );

    await updateDeviceSummary(adapter);

    expect(summary("electricLevel")).to.equal(65); // (80 * 3000 + 20 * 1000) / 4000
    expect(summary("capacityWh")).to.equal(4000);
    expect(summary("energyWh")).to.equal(2600);
    expect(summary("outputPackPower")).to.equal(300);
    expect(summary("packInputPower")).to.equal(400);
    expect(summary("packPower")).to.equal(-100); // positive = charging, same as the device state
    expect(summary("outputHomePower")).to.equal(390);
    expect(summary("gridInputPower")).to.equal(100);
    expect(summary("solarInputPower")).to.equal(220);
    expect(summary("chargeMaxLimit")).to.equal(2000);
    expect(summary("inverseMaxPower")).to.equal(1400);
    expect(summary("devicesOnline")).to.equal(2);
    expect(summary("devicesTotal")).to.equal(2);
  });

  it("leaves out smart meters and devices that are offline", async () => {
    addDevice("pk", "online", { electricLevel: 50, outputHomePower: 200, chargeMaxLimit: 1000, wifiState: 1 }, 2000);
    addDevice("pk", "offline", { electricLevel: 10, outputHomePower: 800, chargeMaxLimit: 1000, wifiState: 0 }, 2000);
    addDevice("smartmeter3ct", "meter", { outputHomePower: 999 });

    await updateDeviceSummary(adapter);

    expect(summary("electricLevel")).to.equal(50);
    expect(summary("outputHomePower")).to.equal(200);
    expect(summary("chargeMaxLimit")).to.equal(1000);
    expect(summary("capacityWh")).to.equal(2000);
    expect(summary("devicesOnline")).to.equal(1);
    expect(summary("devicesTotal")).to.equal(2);
  });

  it("uses the counted capacity if the battery type is unknown, otherwise weights like an average device", async () => {
    addDevice("pk", "known", { electricLevel: 100 }, 2000);
    addDevice("pk", "counted", { electricLevel: 50, "calculations.energyWhMax": 1000 });
    addDevice("pk", "unknown", { electricLevel: 0 });

    await updateDeviceSummary(adapter);

    // unknown device counts with the average known capacity (1500 Wh)
    expect(summary("electricLevel")).to.equal(55.6); // (100 * 2000 + 50 * 1000 + 0 * 1500) / 4500
    expect(summary("capacityWh")).to.equal(3000);
    expect(summary("energyWh")).to.equal(2500);
  });

  it("weights min. SOC and max. SOC by capacity and falls back to the maximum input for the charge limit", async () => {
    addDevice("pk", "big", { electricLevel: 50, minSoc: 10, socSet: 100, chargeMaxLimit: 2400 }, 3000);
    addDevice("pk", "small", { electricLevel: 50, minSoc: 30, socSet: 80 }, 1000);

    await updateDeviceSummary(adapter);

    expect(summary("minSoc")).to.equal(15); // (10 * 3000 + 30 * 1000) / 4000
    expect(summary("maxSoc")).to.equal(95); // (100 * 3000 + 80 * 1000) / 4000
    expect(summary("chargeMaxLimit")).to.equal(3600); // 'small' has no chargeMaxLimit: its maxInputLimit (1200)
  });

  it("calculates the remaining times until min. SOC and max. SOC", async () => {
    addDevice("pk", "a", { electricLevel: 60, minSoc: 10, socSet: 100, packInputPower: 500 }, 2000);
    addDevice("pk", "b", { electricLevel: 60, minSoc: 20, socSet: 90, packInputPower: 500 }, 2000);

    await updateDeviceSummary(adapter);

    // (50 % + 40 %) of 2000 Wh = 1800 Wh at 1000 W
    expect(summary("remainOutTime")).to.equal("1h 48m");
    expect(summary("remainInputTime")).to.equal("");

    states.set("pk.a.packInputPower", 0);
    states.set("pk.b.packInputPower", 0);
    states.set("pk.a.outputPackPower", 400);
    states.set("pk.b.outputPackPower", 400);
    await updateDeviceSummary(adapter);

    // (40 % + 30 %) of 2000 Wh = 1400 Wh at 800 W
    expect(summary("remainInputTime")).to.equal("1h 45m");
    expect(summary("remainOutTime")).to.equal("");
  });

  it("does not write a SOC while no device reports one", async () => {
    addDevice("pk", "a", { outputHomePower: 100 });

    await updateDeviceSummary(adapter);

    expect(summary("electricLevel")).to.equal(undefined);
    expect(summary("outputHomePower")).to.equal(100);
    expect(summary("remainOutTime")).to.equal("");
  });
});
