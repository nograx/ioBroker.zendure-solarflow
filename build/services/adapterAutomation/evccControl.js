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
var evccControl_exports = {};
__export(evccControl_exports, {
  EVCC_TIMEOUT_MS: () => EVCC_TIMEOUT_MS,
  getEvccHeartbeat: () => getEvccHeartbeat,
  getEvccOverride: () => getEvccOverride,
  isEvccControlConfigured: () => isEvccControlConfigured,
  isEvccControlState: () => isEvccControlState,
  isEvccModeRequestState: () => isEvccModeRequestState,
  parseEvccBatteryMode: () => parseEvccBatteryMode,
  refreshEvccControl: () => refreshEvccControl,
  startEvccControl: () => startEvccControl
});
module.exports = __toCommonJS(evccControl_exports);
const LOG = "[evccControl]";
const EVCC_TIMEOUT_MS = 15 * 60 * 1e3;
const EVCC_MODE_NUMBERS = ["unknown", "normal", "holddischarge", "charge", "holdcharge", "discharge"];
const SUPPORTED_MODES = ["normal", "holddischarge", "charge", "holdcharge"];
const OVERRIDES = {
  normal: { forceAcCharging: false, disableDischarge: false, disableAcCharging: false },
  holddischarge: { forceAcCharging: false, disableDischarge: true, disableAcCharging: false },
  charge: { forceAcCharging: true, disableDischarge: true, disableAcCharging: false },
  holdcharge: { forceAcCharging: false, disableDischarge: false, disableAcCharging: true },
  // evcc wants to charge, but grid charging is blocked: still save the battery
  chargeBlocked: { forceAcCharging: false, disableDischarge: true, disableAcCharging: false },
  paused: { forceAcCharging: false, disableDischarge: false, disableAcCharging: false },
  unavailable: { forceAcCharging: false, disableDischarge: false, disableAcCharging: false }
};
const parseEvccBatteryMode = (value) => {
  var _a;
  let mode = String(value != null ? value : "").trim().toLowerCase();
  if (/^\d+$/.test(mode)) {
    mode = (_a = EVCC_MODE_NUMBERS[Number(mode)]) != null ? _a : "";
  }
  if (mode === "hold") {
    mode = "holddischarge";
  }
  return SUPPORTED_MODES.includes(mode) ? mode : void 0;
};
const getEvccHeartbeat = (stateId) => {
  var _a, _b;
  const adapterInstance = (_a = /^(evcc\.\d+)\./.exec(stateId)) == null ? void 0 : _a[1];
  if (adapterInstance) {
    return {
      type: "connection",
      stateIds: [`${adapterInstance}.info.connection`, `system.adapter.${adapterInstance}.alive`]
    };
  }
  const mqttRoot = (_b = /^(.+)\.site\.batteryMode$/.exec(stateId)) == null ? void 0 : _b[1];
  if (mqttRoot) {
    return { type: "timestamp", stateId: `${mqttRoot}.updated` };
  }
  return void 0;
};
const isEvccModeRequestState = (stateId) => /^evcc\.\d+\.control\./.test(stateId);
const isOn = (value) => value === true || typeof value === "number" && value !== 0 || ["true", "1", "on"].includes(String(value));
let status = "normal";
let lastUnsupportedValue;
let refreshCounter = 0;
const isEvccControlConfigured = (adapter) => !!adapter.config.enableAutomation && !!adapter.config.evccBatteryModeStateId && !isEvccModeRequestState(adapter.config.evccBatteryModeStateId);
const getEvccOverride = () => OVERRIDES[status];
const isEvccAvailable = async (adapter, now) => {
  const heartbeat = getEvccHeartbeat(adapter.config.evccBatteryModeStateId);
  if ((heartbeat == null ? void 0 : heartbeat.type) === "timestamp") {
    const state = await adapter.getForeignStateAsync(heartbeat.stateId);
    return (state == null ? void 0 : state.ts) != null && now - state.ts <= EVCC_TIMEOUT_MS;
  }
  if ((heartbeat == null ? void 0 : heartbeat.type) === "connection") {
    for (const stateId of heartbeat.stateIds) {
      const state = await adapter.getForeignStateAsync(stateId);
      if (state && state.val !== true && now - state.lc > EVCC_TIMEOUT_MS) {
        return false;
      }
    }
  }
  return true;
};
const determineStatus = async (adapter) => {
  var _a, _b;
  if (((_a = await adapter.getStateAsync("adapterAutomation.evccControlEnabled")) == null ? void 0 : _a.val) === false) {
    return "paused";
  }
  if (!await isEvccAvailable(adapter, Date.now())) {
    return "unavailable";
  }
  const value = (_b = await adapter.getForeignStateAsync(adapter.config.evccBatteryModeStateId)) == null ? void 0 : _b.val;
  const mode = parseEvccBatteryMode(value);
  if (!mode) {
    if (lastUnsupportedValue !== String(value)) {
      lastUnsupportedValue = String(value);
      adapter.log.warn(`${LOG} Battery mode '${value}' of evcc is unknown or not supported, using 'normal'!`);
    }
    return "normal";
  }
  lastUnsupportedValue = void 0;
  if (mode === "charge" && adapter.config.evccChargeBlockStateId) {
    const blockState = await adapter.getForeignStateAsync(adapter.config.evccChargeBlockStateId);
    if (isOn(blockState == null ? void 0 : blockState.val)) {
      return "chargeBlocked";
    }
  }
  return mode;
};
const refreshEvccControl = async (adapter) => {
  if (!isEvccControlConfigured(adapter)) {
    status = "normal";
    return;
  }
  const refreshId = ++refreshCounter;
  const newStatus = await determineStatus(adapter);
  if (refreshId !== refreshCounter) {
    return;
  }
  if (newStatus !== status) {
    const message = `${LOG} Status changed: ${status} -> ${newStatus}`;
    if (newStatus === "unavailable") {
      adapter.log.warn(`${message} (no sign of life from evcc for more than ${EVCC_TIMEOUT_MS / 6e4} minutes)`);
    } else {
      adapter.log.info(message);
    }
    status = newStatus;
  }
  await adapter.setStateChangedAsync("adapterAutomation.evccStatus", newStatus, true);
};
const startEvccControl = async (adapter) => {
  var _a, _b;
  const { evccBatteryModeStateId, evccChargeBlockStateId } = adapter.config;
  if (!evccBatteryModeStateId) {
    return;
  }
  if (isEvccModeRequestState(evccBatteryModeStateId)) {
    adapter.log.error(
      `${LOG} '${evccBatteryModeStateId}' is the mode requested from evcc, not its current battery mode - control by evcc is off! Please select 'status.batteryMode' of the evcc adapter instead.`
    );
    return;
  }
  await adapter.extendObject("adapterAutomation.evccControlEnabled", {
    type: "state",
    common: {
      name: {
        de: "Steuerung durch evcc aktiv",
        en: "Control by evcc enabled"
      },
      type: "boolean",
      desc: "evccControlEnabled",
      role: "switch.enable",
      read: true,
      write: true,
      def: true
    },
    native: {}
  });
  await adapter.extendObject("adapterAutomation.evccStatus", {
    type: "state",
    common: {
      name: {
        de: "Aktuelle Vorgabe von evcc",
        en: "Current demand of evcc"
      },
      type: "string",
      desc: "evccStatus",
      role: "text",
      read: true,
      write: false,
      states: {
        normal: "normal",
        holddischarge: "holddischarge",
        charge: "charge",
        holdcharge: "holdcharge",
        chargeBlocked: "chargeBlocked",
        paused: "paused",
        unavailable: "unavailable"
      }
    },
    native: {}
  });
  if (((_a = await adapter.getStateAsync("adapterAutomation.evccControlEnabled")) == null ? void 0 : _a.val) == null) {
    await adapter.setState("adapterAutomation.evccControlEnabled", true, true);
  }
  for (const stateId of [evccBatteryModeStateId, evccChargeBlockStateId]) {
    if (!stateId) {
      continue;
    }
    if (((_b = await adapter.getForeignObjectAsync(stateId)) == null ? void 0 : _b.type) !== "state") {
      adapter.log.error(`${LOG} State '${stateId}' does not exist! Please check the adapter settings.`);
    }
    adapter.subscribeForeignStates(stateId);
  }
  adapter.subscribeStates("adapterAutomation.evccControlEnabled");
  await refreshEvccControl(adapter);
};
const isEvccControlState = (adapter, id) => isEvccControlConfigured(adapter) && (id === adapter.config.evccBatteryModeStateId || id === adapter.config.evccChargeBlockStateId || id === `${adapter.namespace}.adapterAutomation.evccControlEnabled`);
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  EVCC_TIMEOUT_MS,
  getEvccHeartbeat,
  getEvccOverride,
  isEvccControlConfigured,
  isEvccControlState,
  isEvccModeRequestState,
  parseEvccBatteryMode,
  refreshEvccControl,
  startEvccControl
});
//# sourceMappingURL=evccControl.js.map
