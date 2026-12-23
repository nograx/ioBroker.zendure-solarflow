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
  EVCC_BATTERY_MODE_STATE: () => EVCC_BATTERY_MODE_STATE,
  getEvccOverride: () => getEvccOverride,
  isEvccControlConfigured: () => isEvccControlConfigured,
  isEvccControlState: () => isEvccControlState,
  parseEvccBatteryMode: () => parseEvccBatteryMode,
  refreshEvccControl: () => refreshEvccControl,
  startEvccControl: () => startEvccControl
});
module.exports = __toCommonJS(evccControl_exports);
const LOG = "[evccControl]";
const EVCC_BATTERY_MODE_STATE = "adapterAutomation.evccBatteryMode";
const EVCC_MODE_NUMBERS = ["unknown", "normal", "holddischarge", "charge", "holdcharge", "discharge"];
const SUPPORTED_MODES = ["normal", "holddischarge", "charge", "holdcharge"];
const OVERRIDES = {
  normal: { forceAcCharging: false, disableDischarge: false, disableAcCharging: false },
  holddischarge: { forceAcCharging: false, disableDischarge: true, disableAcCharging: false },
  charge: { forceAcCharging: true, disableDischarge: true, disableAcCharging: false },
  holdcharge: { forceAcCharging: false, disableDischarge: false, disableAcCharging: true },
  // evcc wants to charge, but grid charging is blocked: still save the battery
  chargeBlocked: { forceAcCharging: false, disableDischarge: true, disableAcCharging: false },
  paused: { forceAcCharging: false, disableDischarge: false, disableAcCharging: false }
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
const isOn = (value) => value === true || typeof value === "number" && value !== 0 || ["true", "1", "on"].includes(String(value));
let status = "normal";
let lastUnsupportedValue;
let refreshCounter = 0;
const isEvccControlConfigured = (adapter) => !!adapter.config.enableAutomation && !!adapter.config.useEvccControl;
const getEvccOverride = () => OVERRIDES[status];
const determineStatus = async (adapter) => {
  var _a, _b;
  if (((_a = await adapter.getStateAsync("adapterAutomation.evccControlEnabled")) == null ? void 0 : _a.val) === false) {
    return "paused";
  }
  const value = (_b = await adapter.getStateAsync(EVCC_BATTERY_MODE_STATE)) == null ? void 0 : _b.val;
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
    adapter.log.info(`${LOG} Status changed: ${status} -> ${newStatus}`);
    status = newStatus;
  }
  await adapter.setStateChangedAsync("adapterAutomation.evccStatus", newStatus, true);
};
const startEvccControl = async (adapter) => {
  var _a, _b;
  if (!isEvccControlConfigured(adapter)) {
    return;
  }
  await adapter.extendObject(EVCC_BATTERY_MODE_STATE, {
    type: "state",
    common: {
      name: {
        de: "Batteriemodus von evcc (von evcc geschrieben)",
        en: "Battery mode of evcc (written by evcc)"
      },
      type: "number",
      desc: "evccBatteryMode",
      role: "level.mode",
      read: true,
      write: true,
      states: { 1: "normal", 2: "holddischarge", 3: "charge", 4: "holdcharge" }
    },
    native: {}
  });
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
        paused: "paused"
      }
    },
    native: {}
  });
  if (((_a = await adapter.getStateAsync("adapterAutomation.evccControlEnabled")) == null ? void 0 : _a.val) == null) {
    await adapter.setState("adapterAutomation.evccControlEnabled", true, true);
  }
  const { evccChargeBlockStateId } = adapter.config;
  if (evccChargeBlockStateId) {
    if (((_b = await adapter.getForeignObjectAsync(evccChargeBlockStateId)) == null ? void 0 : _b.type) !== "state") {
      adapter.log.error(`${LOG} State '${evccChargeBlockStateId}' does not exist! Please check the adapter settings.`);
    }
    adapter.subscribeForeignStates(evccChargeBlockStateId);
  }
  adapter.subscribeStates(EVCC_BATTERY_MODE_STATE);
  adapter.subscribeStates("adapterAutomation.evccControlEnabled");
  await refreshEvccControl(adapter);
};
const isEvccControlState = (adapter, id) => isEvccControlConfigured(adapter) && (id === `${adapter.namespace}.${EVCC_BATTERY_MODE_STATE}` || !!adapter.config.evccChargeBlockStateId && id === adapter.config.evccChargeBlockStateId || id === `${adapter.namespace}.adapterAutomation.evccControlEnabled`);
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  EVCC_BATTERY_MODE_STATE,
  getEvccOverride,
  isEvccControlConfigured,
  isEvccControlState,
  parseEvccBatteryMode,
  refreshEvccControl,
  startEvccControl
});
//# sourceMappingURL=evccControl.js.map
