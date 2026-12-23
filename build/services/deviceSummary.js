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
var deviceSummary_exports = {};
__export(deviceSummary_exports, {
  SUMMARY_CHANNEL: () => SUMMARY_CHANNEL,
  SUMMARY_SOURCE_STATES: () => SUMMARY_SOURCE_STATES,
  createDeviceSummaryStates: () => createDeviceSummaryStates,
  scheduleDeviceSummaryUpdate: () => scheduleDeviceSummaryUpdate,
  startDeviceSummary: () => startDeviceSummary,
  stopDeviceSummary: () => stopDeviceSummary,
  updateDeviceSummary: () => updateDeviceSummary
});
module.exports = __toCommonJS(deviceSummary_exports);
var import_timeHelper = require("../helpers/timeHelper");
const LOG = "[deviceSummary]";
const SUMMARY_CHANNEL = "adapterAutomation.info";
const SUMMARY_THROTTLE_MS = 2e3;
const MAX_REMAINING_HOURS = 48;
const SUMMARY_SOURCE_STATES = /* @__PURE__ */ new Set([
  "electricLevel",
  "minSoc",
  "socSet",
  "outputPackPower",
  "packInputPower",
  "outputHomePower",
  "gridInputPower",
  "solarInputPower",
  "chargeMaxLimit",
  "inverseMaxPower",
  "wifiState"
]);
const SUMMARY_STATES = {
  electricLevel: {
    nameDe: "SOC aller Ger\xE4te (nach Kapazit\xE4t gewichtet)",
    nameEn: "SOC of all devices (weighted by capacity)",
    type: "number",
    role: "value.battery",
    unit: "%"
  },
  minSoc: {
    nameDe: "Min. SOC aller Ger\xE4te (nach Kapazit\xE4t gewichtet)",
    nameEn: "Min. SOC of all devices (weighted by capacity)",
    type: "number",
    role: "value.battery",
    unit: "%"
  },
  maxSoc: {
    nameDe: "Max. SOC aller Ger\xE4te (nach Kapazit\xE4t gewichtet)",
    nameEn: "Max. SOC of all devices (weighted by capacity)",
    type: "number",
    role: "value.battery",
    unit: "%"
  },
  capacityWh: {
    nameDe: "Kapazit\xE4t aller Batterien",
    nameEn: "Capacity of all batteries",
    type: "number",
    role: "value.energy",
    unit: "Wh"
  },
  energyWh: {
    nameDe: "Energie in allen Batterien",
    nameEn: "Energy in all batteries",
    type: "number",
    role: "value.energy",
    unit: "Wh"
  },
  packPower: {
    nameDe: "Lade/Entladeleistung aller Batterien (positiv = laden)",
    nameEn: "Charge/discharge power of all batteries (positive = charging)",
    type: "number",
    role: "value.power",
    unit: "W"
  },
  outputPackPower: {
    nameDe: "Ladeleistung aller Batterien",
    nameEn: "Charge power of all batteries",
    type: "number",
    role: "value.power",
    unit: "W"
  },
  packInputPower: {
    nameDe: "Entladeleistung aller Batterien",
    nameEn: "Discharge power of all batteries",
    type: "number",
    role: "value.power",
    unit: "W"
  },
  outputHomePower: {
    nameDe: "Ausgangsleistung ins Haus aller Ger\xE4te",
    nameEn: "Output power to home of all devices",
    type: "number",
    role: "value.power",
    unit: "W"
  },
  gridInputPower: {
    nameDe: "Netzeingangsleistung aller Ger\xE4te",
    nameEn: "Grid input power of all devices",
    type: "number",
    role: "value.power",
    unit: "W"
  },
  solarInputPower: {
    nameDe: "Solarleistung aller Ger\xE4te",
    nameEn: "Solar input power of all devices",
    type: "number",
    role: "value.power",
    unit: "W"
  },
  chargeMaxLimit: {
    nameDe: "Maximal akzeptable Ladeleistung aller Ger\xE4te",
    nameEn: "Highest acceptable charge power of all devices",
    type: "number",
    role: "value.power",
    unit: "W"
  },
  inverseMaxPower: {
    nameDe: "Maximale Ausgangsleistung aller Ger\xE4te",
    nameEn: "Maximum output power of all devices",
    type: "number",
    role: "value.power",
    unit: "W"
  },
  remainOutTime: {
    nameDe: "Erwartete Entladedauer aller Batterien (bis min. SOC)",
    nameEn: "Remaining discharge time of all batteries (until min. SOC)",
    type: "string",
    role: "value"
  },
  remainInputTime: {
    nameDe: "Erwartete Ladedauer aller Batterien (bis max. SOC)",
    nameEn: "Remaining charge time of all batteries (until max. SOC)",
    type: "string",
    role: "value"
  },
  devicesOnline: {
    nameDe: "Ger\xE4te in der Summe (online)",
    nameEn: "Devices in the sum (online)",
    type: "number",
    role: "value"
  },
  devicesTotal: {
    nameDe: "Ger\xE4te gesamt",
    nameEn: "Devices total",
    type: "number",
    role: "value"
  }
};
const SUMMARY_REFRESH_INTERVAL_MS = 60 * 1e3;
let summaryTimer;
let summaryInterval;
let isSummaryRunning = false;
let isSummaryPending = false;
const isSmartMeter = (device) => device.productKey.toLowerCase().startsWith("smartmeter");
const readNumber = async (adapter, id) => {
  const state = await adapter.getStateAsync(id);
  if ((state == null ? void 0 : state.val) == null || state.val === "") {
    return void 0;
  }
  const value = Number(state.val);
  return Number.isFinite(value) ? value : void 0;
};
const createDeviceSummaryStates = async (adapter) => {
  await adapter.extendObject("adapterAutomation", {
    type: "channel",
    common: { name: { de: "Adapter-Automatisierung", en: "Adapter automation" } },
    native: {}
  });
  await adapter.extendObject(SUMMARY_CHANNEL, {
    type: "channel",
    common: { name: { de: "Summe aller Ger\xE4te", en: "Sum of all devices" } },
    native: {}
  });
  for (const [key, definition] of Object.entries(SUMMARY_STATES)) {
    await adapter.extendObject(`${SUMMARY_CHANNEL}.${key}`, {
      type: "state",
      common: {
        name: { de: definition.nameDe, en: definition.nameEn },
        type: definition.type,
        role: definition.role,
        read: true,
        write: false,
        ...definition.unit ? { unit: definition.unit } : {}
      },
      native: {}
    });
  }
};
const calculateDeviceSummary = async (adapter) => {
  var _a, _b, _c, _d, _e, _f, _g, _h, _i, _j, _k, _l;
  try {
    const devices = adapter.zenIobDeviceList.filter((device) => !isSmartMeter(device));
    let devicesOnline = 0;
    let outputPackPower = 0;
    let packInputPower = 0;
    let outputHomePower = 0;
    let gridInputPower = 0;
    let solarInputPower = 0;
    let chargeMaxLimit = 0;
    let inverseMaxPower = 0;
    const levels = [];
    for (const device of devices) {
      const id = `${device.productKey}.${device.deviceKey}`;
      if (await readNumber(adapter, `${id}.wifiState`) === 0) {
        continue;
      }
      devicesOnline++;
      outputPackPower += Math.max(0, (_a = await readNumber(adapter, `${id}.outputPackPower`)) != null ? _a : 0);
      packInputPower += Math.max(0, (_b = await readNumber(adapter, `${id}.packInputPower`)) != null ? _b : 0);
      outputHomePower += (_c = await readNumber(adapter, `${id}.outputHomePower`)) != null ? _c : 0;
      gridInputPower += (_d = await readNumber(adapter, `${id}.gridInputPower`)) != null ? _d : 0;
      solarInputPower += (_e = await readNumber(adapter, `${id}.solarInputPower`)) != null ? _e : 0;
      chargeMaxLimit += Math.max(0, (_g = (_f = await readNumber(adapter, `${id}.chargeMaxLimit`)) != null ? _f : device.maxInputLimit) != null ? _g : 0);
      inverseMaxPower += Math.max(0, (_h = await readNumber(adapter, `${id}.inverseMaxPower`)) != null ? _h : 0);
      const level = await readNumber(adapter, `${id}.electricLevel`);
      if (level != null) {
        const countedWh = await readNumber(adapter, `${id}.calculations.energyWhMax`);
        const capacityWh2 = (_i = device.nominalCapacityWh) != null ? _i : countedWh != null && countedWh > 0 ? countedWh : void 0;
        levels.push({
          level: Math.min(100, Math.max(0, level)),
          minSoc: (_j = await readNumber(adapter, `${id}.minSoc`)) != null ? _j : 0,
          socSet: (_k = await readNumber(adapter, `${id}.socSet`)) != null ? _k : 100,
          capacityWh: capacityWh2
        });
      }
    }
    const knownCapacities = levels.filter((x) => x.capacityWh != null).map((x) => x.capacityWh);
    const capacityWh = knownCapacities.reduce((sum, x) => sum + x, 0);
    const fallbackWeight = knownCapacities.length > 0 ? capacityWh / knownCapacities.length : 1;
    let weightedLevel = 0;
    let weightedMinSoc = 0;
    let weightedMaxSoc = 0;
    let totalWeight = 0;
    let energyWh = 0;
    let dischargeableWh = 0;
    let chargeableWh = 0;
    for (const x of levels) {
      const weight = (_l = x.capacityWh) != null ? _l : fallbackWeight;
      weightedLevel += x.level * weight;
      weightedMinSoc += x.minSoc * weight;
      weightedMaxSoc += x.socSet * weight;
      totalWeight += weight;
      if (x.capacityWh != null) {
        energyWh += x.level / 100 * x.capacityWh;
        dischargeableWh += Math.max(0, x.level - x.minSoc) / 100 * x.capacityWh;
        chargeableWh += Math.max(0, x.socSet - x.level) / 100 * x.capacityWh;
      }
    }
    const formatRemaining = (energy, power) => {
      if (power <= 0 || capacityWh <= 0) {
        return "";
      }
      const hours = energy / power;
      return hours < MAX_REMAINING_HOURS ? (0, import_timeHelper.toHoursAndMinutes)(Math.round(hours * 60)) : "";
    };
    const values = {
      capacityWh: Math.round(capacityWh),
      energyWh: Math.round(energyWh),
      packPower: Math.round(outputPackPower - packInputPower),
      outputPackPower: Math.round(outputPackPower),
      packInputPower: Math.round(packInputPower),
      outputHomePower: Math.round(outputHomePower),
      gridInputPower: Math.round(gridInputPower),
      solarInputPower: Math.round(solarInputPower),
      chargeMaxLimit: Math.round(chargeMaxLimit),
      inverseMaxPower: Math.round(inverseMaxPower),
      remainOutTime: formatRemaining(dischargeableWh, packInputPower),
      remainInputTime: formatRemaining(chargeableWh, outputPackPower),
      devicesOnline,
      devicesTotal: devices.length
    };
    if (totalWeight > 0) {
      values.electricLevel = Math.round(weightedLevel / totalWeight * 10) / 10;
      values.minSoc = Math.round(weightedMinSoc / totalWeight * 10) / 10;
      values.maxSoc = Math.round(weightedMaxSoc / totalWeight * 10) / 10;
    }
    for (const [key, value] of Object.entries(values)) {
      await adapter.setStateChangedAsync(`${SUMMARY_CHANNEL}.${key}`, value, true);
    }
  } catch (error) {
    adapter.log.warn(`${LOG} Calculating the sum of all devices failed: ${error.message}`);
  }
};
const updateDeviceSummary = async (adapter) => {
  if (isSummaryRunning) {
    isSummaryPending = true;
    return;
  }
  isSummaryRunning = true;
  try {
    do {
      isSummaryPending = false;
      await calculateDeviceSummary(adapter);
    } while (isSummaryPending);
  } finally {
    isSummaryRunning = false;
  }
};
const scheduleDeviceSummaryUpdate = (adapter) => {
  if (summaryTimer) {
    return;
  }
  summaryTimer = adapter.setTimeout(() => {
    summaryTimer = void 0;
    void updateDeviceSummary(adapter);
  }, SUMMARY_THROTTLE_MS);
};
const startDeviceSummary = async (adapter) => {
  await createDeviceSummaryStates(adapter);
  scheduleDeviceSummaryUpdate(adapter);
  summaryInterval = adapter.setInterval(() => void updateDeviceSummary(adapter), SUMMARY_REFRESH_INTERVAL_MS);
};
const stopDeviceSummary = (adapter) => {
  if (summaryInterval) {
    adapter.clearInterval(summaryInterval);
    summaryInterval = void 0;
  }
  if (summaryTimer) {
    adapter.clearTimeout(summaryTimer);
    summaryTimer = void 0;
  }
  isSummaryPending = false;
};
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  SUMMARY_CHANNEL,
  SUMMARY_SOURCE_STATES,
  createDeviceSummaryStates,
  scheduleDeviceSummaryUpdate,
  startDeviceSummary,
  stopDeviceSummary,
  updateDeviceSummary
});
//# sourceMappingURL=deviceSummary.js.map
