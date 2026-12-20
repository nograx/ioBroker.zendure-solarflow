import { expect } from "chai";
import type { ZendureSolarflow } from "../../main";
import {
  EVCC_TIMEOUT_MS,
  getEvccHeartbeat,
  getEvccOverride,
  isEvccControlState,
  parseEvccBatteryMode,
  refreshEvccControl,
  startEvccControl,
} from "./evccControl";

const MQTT_MODE = "mqtt.1.evcc.site.batteryMode";
const MQTT_UPDATED = "mqtt.1.evcc.updated";
const ADAPTER_MODE = "evcc.0.status.batteryMode";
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
    config: { enableAutomation: true, evccBatteryModeStateId: "", evccChargeBlockStateId: "", ...config },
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

describe("evccControl => getEvccHeartbeat", () => {
  it("should derive the heartbeat from the battery mode state", () => {
    expect(getEvccHeartbeat(MQTT_MODE)).to.deep.equal({ type: "timestamp", stateId: MQTT_UPDATED });
    expect(getEvccHeartbeat(ADAPTER_MODE)).to.deep.equal({
      type: "connection",
      stateIds: ["evcc.0.info.connection", "system.adapter.evcc.0.alive"],
    });
    expect(getEvccHeartbeat("0_userdata.0.EVCC.battery.mode")).to.equal(undefined);
  });
});

describe("evccControl => refreshEvccControl", () => {
  it("should apply the modes received via MQTT", async () => {
    const { adapter, put, value } = createAdapter({ evccBatteryModeStateId: MQTT_MODE });
    put(MQTT_UPDATED, 1);
    put(MQTT_MODE, "charge", 5 * 60 * 60 * 1000); // only written on a change
    await startEvccControl(adapter);
    expect(value(ENABLED)).to.equal(true);
    expect(value(STATUS)).to.equal("charge");
    expect(getEvccOverride()).to.deep.equal({
      forceAcCharging: true,
      disableDischarge: true,
      disableAcCharging: false,
    });

    put(MQTT_MODE, "holddischarge");
    await refreshEvccControl(adapter);
    expect(getEvccOverride()).to.deep.equal({ ...OFF, disableDischarge: true });

    put(MQTT_MODE, "holdcharge");
    await refreshEvccControl(adapter);
    expect(getEvccOverride()).to.deep.equal({ ...OFF, disableAcCharging: true });

    put(MQTT_MODE, "normal");
    await refreshEvccControl(adapter);
    expect(getEvccOverride()).to.deep.equal(OFF);
  });

  it("should return to normal while evcc is silent and resume afterwards", async () => {
    const { adapter, put, value, logs } = createAdapter({ evccBatteryModeStateId: MQTT_MODE });
    put(MQTT_MODE, "charge");
    put(MQTT_UPDATED, 1, EVCC_TIMEOUT_MS + 1000);
    await refreshEvccControl(adapter);
    await refreshEvccControl(adapter);
    expect(value(STATUS)).to.equal("unavailable");
    expect(getEvccOverride()).to.deep.equal(OFF);
    expect(logs.filter((x) => x.startsWith("warn"))).to.have.length(1);

    put(MQTT_UPDATED, 2);
    await refreshEvccControl(adapter);
    expect(getEvccOverride().forceAcCharging).to.equal(true);
  });

  it("should monitor the connection of the evcc adapter", async () => {
    const { adapter, put, value } = createAdapter({ evccBatteryModeStateId: ADAPTER_MODE });
    put(ADAPTER_MODE, "holddischarge");
    put("evcc.0.info.connection", true, EVCC_TIMEOUT_MS * 10);
    put("system.adapter.evcc.0.alive", true, EVCC_TIMEOUT_MS * 10);
    await refreshEvccControl(adapter);
    expect(value(STATUS)).to.equal("holddischarge");

    put("evcc.0.info.connection", false, 60 * 1000);
    await refreshEvccControl(adapter);
    expect(value(STATUS)).to.equal("holddischarge");

    put("evcc.0.info.connection", false, EVCC_TIMEOUT_MS + 1000);
    await refreshEvccControl(adapter);
    expect(value(STATUS)).to.equal("unavailable");

    put("evcc.0.info.connection", true);
    put("system.adapter.evcc.0.alive", false, EVCC_TIMEOUT_MS + 1000);
    await refreshEvccControl(adapter);
    expect(value(STATUS)).to.equal("unavailable");
  });

  it("should not charge from the grid while charging is blocked", async () => {
    const { adapter, put, value } = createAdapter({
      evccBatteryModeStateId: "own.mode",
      evccChargeBlockStateId: BLOCK,
    });
    put("own.mode", 3);
    put(BLOCK, true);
    await refreshEvccControl(adapter);
    expect(value(STATUS)).to.equal("chargeBlocked");
    expect(getEvccOverride()).to.deep.equal({ ...OFF, disableDischarge: true });

    put(BLOCK, false);
    await refreshEvccControl(adapter);
    expect(getEvccOverride().forceAcCharging).to.equal(true);
  });

  it("should ignore evcc while it is paused", async () => {
    const { adapter, put, value } = createAdapter({ evccBatteryModeStateId: "own.mode" });
    put("own.mode", "charge");
    put(ENABLED, false);
    await refreshEvccControl(adapter);
    expect(value(STATUS)).to.equal("paused");
    expect(getEvccOverride()).to.deep.equal(OFF);
  });

  it("should use normal for a not supported mode and warn once", async () => {
    const { adapter, put, value, logs } = createAdapter({ evccBatteryModeStateId: "own.mode" });
    put("own.mode", "discharge");
    await refreshEvccControl(adapter);
    await refreshEvccControl(adapter);
    expect(value(STATUS)).to.equal("normal");
    expect(getEvccOverride()).to.deep.equal(OFF);
    expect(logs.filter((x) => x.startsWith("warn"))).to.have.length(1);
  });

  it("should do nothing without a battery mode state", async () => {
    const { adapter, subscriptions, value } = createAdapter({});
    await startEvccControl(adapter);
    await refreshEvccControl(adapter);
    expect(subscriptions).to.deep.equal([]);
    expect(value(STATUS)).to.equal(undefined);
    expect(getEvccOverride()).to.deep.equal(OFF);
  });

  it("should reject the requested mode of the evcc adapter", async () => {
    const { adapter, put, logs, subscriptions } = createAdapter({
      evccBatteryModeStateId: "evcc.0.control.batteryMode",
    });
    put("evcc.0.control.batteryMode", "charge");
    await startEvccControl(adapter);
    await refreshEvccControl(adapter);
    expect(logs.filter((x) => x.startsWith("error"))).to.have.length(1);
    expect(subscriptions).to.deep.equal([]);
    expect(getEvccOverride()).to.deep.equal(OFF);
  });
});

describe("evccControl => isEvccControlState", () => {
  it("should only match the states used for the control", () => {
    const { adapter } = createAdapter({ evccBatteryModeStateId: MQTT_MODE, evccChargeBlockStateId: BLOCK });
    expect(isEvccControlState(adapter, MQTT_MODE)).to.equal(true);
    expect(isEvccControlState(adapter, BLOCK)).to.equal(true);
    expect(isEvccControlState(adapter, `zendure-solarflow.0.${ENABLED}`)).to.equal(true);
    expect(isEvccControlState(adapter, "zendure-solarflow.0.adapterAutomation.automationEnabled")).to.equal(false);
    expect(isEvccControlState(createAdapter({}).adapter, "")).to.equal(false);
  });
});
