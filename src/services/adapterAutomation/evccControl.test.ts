import { expect } from "chai";
import type { ZendureSolarflow } from "../../main";
import {
  EVCC_BATTERY_MODE_STATE,
  getEvccOverride,
  isEvccControlState,
  parseEvccBatteryMode,
  refreshEvccControl,
  startEvccControl,
} from "./evccControl";

const MODE = EVCC_BATTERY_MODE_STATE;
const BLOCK = "shelly.0.relay.Status";
const ENABLED = "adapterAutomation.evccControlEnabled";
const STATUS = "adapterAutomation.evccStatus";

const OFF = { forceAcCharging: false, disableDischarge: false, disableAcCharging: false };

const createAdapter = (config: Record<string, unknown>) => {
  const states = new Map<string, { val: unknown; ts: number; lc: number }>();
  const logs: string[] = [];
  const subscriptions: string[] = [];
  const put = (id: string, val: unknown, ageMs = 0): void => {
    const time = Date.now() - ageMs;
    states.set(id, { val, ts: time, lc: time });
  };
  const log = (level: string) => (message: string) => logs.push(`${level}: ${message}`);
  const adapter = {
    namespace: "zendure-solarflow.0",
    config: { enableAutomation: true, useEvccControl: false, evccChargeBlockStateId: "", ...config },
    log: { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") },
    getStateAsync: (id: string) => Promise.resolve(states.get(id)),
    getForeignStateAsync: (id: string) => Promise.resolve(states.get(id)),
    getForeignObjectAsync: (id: string) => Promise.resolve(states.has(id) ? { type: "state" } : undefined),
    extendObject: () => Promise.resolve(),
    setState: (id: string, val: unknown) => Promise.resolve(put(id, val)),
    setStateChangedAsync: (id: string, val: unknown) => Promise.resolve(put(id, val)),
    subscribeStates: (id: string) => subscriptions.push(id),
    subscribeForeignStates: (id: string) => subscriptions.push(id),
  } as unknown as ZendureSolarflow;
  return { adapter, put, logs, subscriptions, value: (id: string) => states.get(id)?.val };
};

describe("evccControl => parseEvccBatteryMode", () => {
  it("should accept names and numbers", () => {
    expect(parseEvccBatteryMode("normal")).to.equal("normal");
    expect(parseEvccBatteryMode(1)).to.equal("normal");
    expect(parseEvccBatteryMode("hold")).to.equal("holddischarge");
    expect(parseEvccBatteryMode("holddischarge")).to.equal("holddischarge");
    expect(parseEvccBatteryMode("2")).to.equal("holddischarge");
    expect(parseEvccBatteryMode("Charge")).to.equal("charge");
    expect(parseEvccBatteryMode(3)).to.equal("charge");
    expect(parseEvccBatteryMode(4)).to.equal("holdcharge");
  });

  it("should reject unknown and not supported modes", () => {
    for (const value of [null, undefined, "", "unknown", 0, "discharge", 5, 99, true]) {
      expect(parseEvccBatteryMode(value)).to.equal(undefined);
    }
  });
});

describe("evccControl => refreshEvccControl", () => {
  it("should apply the modes written by evcc", async () => {
    const { adapter, put, value, subscriptions } = createAdapter({ useEvccControl: true });
    put(MODE, 3, 5 * 60 * 60 * 1000); // only written on a change
    await startEvccControl(adapter);
    expect(subscriptions).to.include(MODE);
    expect(value(ENABLED)).to.equal(true);
    expect(value(STATUS)).to.equal("charge");
    expect(getEvccOverride()).to.deep.equal({
      forceAcCharging: true,
      disableDischarge: true,
      disableAcCharging: false,
    });

    put(MODE, "2"); // the REST API adapter may write the number as text
    await refreshEvccControl(adapter);
    expect(getEvccOverride()).to.deep.equal({ ...OFF, disableDischarge: true });

    put(MODE, 4);
    await refreshEvccControl(adapter);
    expect(getEvccOverride()).to.deep.equal({ ...OFF, disableAcCharging: true });

    put(MODE, 1);
    await refreshEvccControl(adapter);
    expect(getEvccOverride()).to.deep.equal(OFF);
  });

  it("should not charge from the grid while charging is blocked", async () => {
    const { adapter, put, value } = createAdapter({ useEvccControl: true, evccChargeBlockStateId: BLOCK });
    put(MODE, 3);
    put(BLOCK, true);
    await refreshEvccControl(adapter);
    expect(value(STATUS)).to.equal("chargeBlocked");
    expect(getEvccOverride()).to.deep.equal({ ...OFF, disableDischarge: true });

    put(BLOCK, false);
    await refreshEvccControl(adapter);
    expect(getEvccOverride().forceAcCharging).to.equal(true);
  });

  it("should ignore evcc while it is paused", async () => {
    const { adapter, put, value } = createAdapter({ useEvccControl: true });
    put(MODE, 3);
    put(ENABLED, false);
    await refreshEvccControl(adapter);
    expect(value(STATUS)).to.equal("paused");
    expect(getEvccOverride()).to.deep.equal(OFF);
  });

  it("should use normal for a not supported mode and warn once", async () => {
    const { adapter, put, value, logs } = createAdapter({ useEvccControl: true });
    put(MODE, 5);
    await refreshEvccControl(adapter);
    await refreshEvccControl(adapter);
    expect(value(STATUS)).to.equal("normal");
    expect(getEvccOverride()).to.deep.equal(OFF);
    expect(logs.filter((x) => x.startsWith("warn"))).to.have.length(1);
  });

  it("should do nothing while control by evcc is off", async () => {
    const { adapter, subscriptions, value } = createAdapter({});
    await startEvccControl(adapter);
    await refreshEvccControl(adapter);
    expect(subscriptions).to.deep.equal([]);
    expect(value(STATUS)).to.equal(undefined);
    expect(getEvccOverride()).to.deep.equal(OFF);
  });
});

describe("evccControl => isEvccControlState", () => {
  it("should only match the states used for the control", () => {
    const { adapter } = createAdapter({ useEvccControl: true, evccChargeBlockStateId: BLOCK });
    expect(isEvccControlState(adapter, `zendure-solarflow.0.${MODE}`)).to.equal(true);
    expect(isEvccControlState(adapter, BLOCK)).to.equal(true);
    expect(isEvccControlState(adapter, `zendure-solarflow.0.${ENABLED}`)).to.equal(true);
    expect(isEvccControlState(adapter, "zendure-solarflow.0.adapterAutomation.automationEnabled")).to.equal(false);
    expect(isEvccControlState(createAdapter({}).adapter, `zendure-solarflow.0.${MODE}`)).to.equal(false);
    expect(isEvccControlState(createAdapter({ useEvccControl: true }).adapter, "")).to.equal(false);
  });
});
