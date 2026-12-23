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
var deviceStatus_exports = {};
__export(deviceStatus_exports, {
  DEVICE_STATUS_AUTOMATION_DISABLED: () => DEVICE_STATUS_AUTOMATION_DISABLED,
  DEVICE_STATUS_DEVICE_DISABLED: () => DEVICE_STATUS_DEVICE_DISABLED,
  DEVICE_STATUS_GRID_METER_SILENT: () => DEVICE_STATUS_GRID_METER_SILENT,
  DEVICE_STATUS_WAITING_FOR_TRIGGER: () => DEVICE_STATUS_WAITING_FOR_TRIGGER,
  getDeviceStatusStates: () => getDeviceStatusStates,
  getDeviceTaskCode: () => getDeviceTaskCode
});
module.exports = __toCommonJS(deviceStatus_exports);
const DEVICE_STATUS_AUTOMATION_DISABLED = 0;
const DEVICE_STATUS_DEVICE_DISABLED = 1;
const DEVICE_STATUS_WAITING_FOR_TRIGGER = 2;
const DEVICE_STATUS_GRID_METER_SILENT = 3;
const DEVICE_TASK_CODES = {
  feedIn: 10,
  standby: 20,
  surplusCharging: 30,
  chargeKeepAlive: 40,
  forceCharging: 50,
  chargeBlocked: 60,
  waitingForSurplus: 70,
  full: 80,
  idle: 90,
  atMinSoc: 100,
  noOutputHeadroom: 110,
  calibrating: 120,
  dischargeDisabled: 130,
  evccCharging: 140,
  evccWaitingToCharge: 150,
  evccSolarOnly: 160,
  evccDischargeLocked: 170,
  evccSurplusLocked: 180
};
const DEVICE_STATUS_TEXTS = {
  en: {
    tasks: {
      feedIn: "Feeding in",
      standby: "Standby",
      surplusCharging: "Charging from surplus",
      chargeKeepAlive: "Holding the charge keep-alive",
      forceCharging: "Force charging",
      chargeBlocked: "Waiting before charging may start",
      waitingForSurplus: "Waiting for surplus charging",
      full: "Fully charged, idle",
      idle: "Idle",
      atMinSoc: "Idle, battery at minimum SOC",
      noOutputHeadroom: "Idle, no output power available",
      calibrating: "Idle, SOC calibration running",
      dischargeDisabled: "Idle, battery discharge disabled",
      evccCharging: "Charging from the grid, demanded by evcc",
      evccWaitingToCharge: "Waiting before charging from the grid demanded by evcc may start",
      evccSolarOnly: "Feeding in solar power only, discharge locked by evcc",
      evccDischargeLocked: "Idle, discharge locked by evcc",
      evccSurplusLocked: "Idle, charging from surplus locked by evcc"
    },
    leadSuffix: " (lead device)",
    automationDisabled: "Automation disabled globally",
    deviceDisabled: "Automation disabled for this device",
    waitingForTrigger: "Waiting for a change of the automation trigger state",
    gridMeterSilent: "Stopped, the grid meter sends no values"
  },
  de: {
    tasks: {
      feedIn: "Speist ein",
      standby: "Standby",
      surplusCharging: "L\xE4dt aus \xDCberschuss",
      chargeKeepAlive: "H\xE4lt den Lade-Keep-Alive",
      forceCharging: "L\xE4dt erzwungen",
      chargeBlocked: "Wartet, bevor das Laden beginnen darf",
      waitingForSurplus: "Wartet auf \xDCberschussladung",
      full: "Voll geladen, inaktiv",
      idle: "Inaktiv",
      atMinSoc: "Inaktiv, Akku auf minimalem SOC",
      noOutputHeadroom: "Inaktiv, keine Ausgangsleistung verf\xFCgbar",
      calibrating: "Inaktiv, SOC-Kalibrierung l\xE4uft",
      dischargeDisabled: "Inaktiv, Entladen des Akkus deaktiviert",
      evccCharging: "L\xE4dt aus dem Netz, angefordert von evcc",
      evccWaitingToCharge: "Wartet, bevor das von evcc angeforderte Laden aus dem Netz beginnen darf",
      evccSolarOnly: "Speist nur Solarleistung ein, Entladen durch evcc gesperrt",
      evccDischargeLocked: "Inaktiv, Entladen durch evcc gesperrt",
      evccSurplusLocked: "Inaktiv, Laden aus \xDCberschuss durch evcc gesperrt"
    },
    leadSuffix: " (f\xFChrendes Ger\xE4t)",
    automationDisabled: "Automatisierung global deaktiviert",
    deviceDisabled: "Automatisierung f\xFCr dieses Ger\xE4t deaktiviert",
    waitingForTrigger: "Wartet auf eine \xC4nderung des Ausl\xF6ser-Datenpunkts",
    gridMeterSilent: "Gestoppt, der Stromz\xE4hler liefert keine Werte"
  }
};
let statusLanguage;
const getStatusLanguage = async (adapter) => {
  var _a;
  if (!statusLanguage) {
    const systemConfig = await adapter.getForeignObjectAsync("system.config");
    statusLanguage = ((_a = systemConfig == null ? void 0 : systemConfig.common) == null ? void 0 : _a.language) === "de" ? "de" : "en";
  }
  return statusLanguage;
};
const getDeviceTaskCode = (task, isLead) => DEVICE_TASK_CODES[task] + (isLead ? 1 : 0);
const getDeviceStatusStates = async (adapter) => {
  const texts = DEVICE_STATUS_TEXTS[await getStatusLanguage(adapter)];
  const states = {
    [DEVICE_STATUS_AUTOMATION_DISABLED]: texts.automationDisabled,
    [DEVICE_STATUS_DEVICE_DISABLED]: texts.deviceDisabled,
    [DEVICE_STATUS_WAITING_FOR_TRIGGER]: texts.waitingForTrigger,
    [DEVICE_STATUS_GRID_METER_SILENT]: texts.gridMeterSilent
  };
  Object.keys(DEVICE_TASK_CODES).forEach((task) => {
    states[getDeviceTaskCode(task, false)] = texts.tasks[task];
    states[getDeviceTaskCode(task, true)] = `${texts.tasks[task]}${texts.leadSuffix}`;
  });
  return states;
};
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DEVICE_STATUS_AUTOMATION_DISABLED,
  DEVICE_STATUS_DEVICE_DISABLED,
  DEVICE_STATUS_GRID_METER_SILENT,
  DEVICE_STATUS_WAITING_FOR_TRIGGER,
  getDeviceStatusStates,
  getDeviceTaskCode
});
//# sourceMappingURL=deviceStatus.js.map
