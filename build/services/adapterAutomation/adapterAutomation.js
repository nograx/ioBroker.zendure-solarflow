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
var adapterAutomation_exports = {};
__export(adapterAutomation_exports, {
  checkAutomationCurrentLimit: () => checkAutomationCurrentLimit,
  checkGridMeter: () => checkGridMeter,
  noteGridMeterMessage: () => noteGridMeterMessage,
  refreshAutomationStatuses: () => refreshAutomationStatuses,
  resetAdapterAutomationController: () => resetAdapterAutomationController,
  runZeroFeedInAutomation: () => runZeroFeedInAutomation,
  sortAutomationDevices: () => sortAutomationDevices,
  stopAdapterAutomation: () => stopAdapterAutomation,
  stopDeviceAutomation: () => stopDeviceAutomation,
  updateAutomationDeviceMetrics: () => updateAutomationDeviceMetrics
});
module.exports = __toCommonJS(adapterAutomation_exports);
var import_deviceStatus = require("./deviceStatus");
var import_evccControl = require("./evccControl");
const LOG = "[adapterAutomation]";
const EXPONENT = 1.8;
const INVERTER_MIN_HOLD_MS = 5 * 60 * 1e3;
const NEARLY_FULL_SOC = 90;
const AUTO_MODEL_SETTLE_MS = 7e3;
const WAKE_UP_MS = 9e3;
const RECENT_CHANGE_SKIP_MS = 2e3;
const MIN_STANDBY_TIME_MS = 3 * 60 * 1e3;
const ZEN_SDK_MIN_LIMIT_W = 30;
const DEFAULT_MIN_LIMIT_W = 10;
const DEFAULT_MIN_IDLE_BEFORE_CHARGE_MS = 60 * 1e3;
const MIN_IDLE_BEFORE_CHARGE_MIN_MS = 5 * 1e3;
const SOLAR_ONLY_THRESHOLD_W = 50;
const SOLAR_CAP_TOLERANCE_W = 30;
const MAX_FEED_IN_STEP_W = 100;
const SHORT_TERM_GRID_ALPHA = 0.3;
const HOME_USAGE_STEP_W = 300;
const SURPLUS_CONFIRM_MS = 30 * 1e3;
const CHARGE_HOLD_MS = 10 * 1e3;
const CHARGE_SETTLED_TOLERANCE_W = 50;
const CHARGE_HOLD_IMPORT_W = 100;
const CHARGE_HOLD_MAX_MS = 30 * 1e3;
const CHARGE_LIMIT_DEADBAND_W = 10;
const CHARGE_LIMIT_DEADBAND_RATIO = 0.05;
const CHARGE_INTEGRAL_BAND_W = 100;
const CHARGE_DEAD_ZONE_MAX_W = 20;
const CHARGE_MIN_PER_DEVICE_W = 100;
const UTILIZATION_THRESHOLD = 0.7;
const LEAD_HYSTERESIS_MARGIN = 5;
const DEFAULT_AC_ONLY_PENALTY = 50;
const DEFAULT_SURPLUS_CHARGE_TRIGGER_W = 100;
const SURPLUS_SETPOINT_BUFFER_W = 30;
const SOLE_DEVICE_FEED_IN_RETURN_W = 50;
const CHARGE_SETTLE_MS = 30 * 1e3;
const DEFAULT_GRID_METER_TIMEOUT_MIN = 5;
const PI_CONTROLLER = {
  KP: 0.15,
  KI: 0.02,
  KD: 0.05,
  INTEGRAL_MIN: -5e3,
  INTEGRAL_MAX: 5e3
};
const CHARGE_PI = {
  KP: 0,
  KI: 0.02,
  KD: 0,
  INTEGRAL_MIN: -2500,
  INTEGRAL_MAX: 2500
};
const MAX_PI_DT_SECONDS = 10;
const FEED_IN_INTEGRAL_BAND_W = 100;
const deviceStates = /* @__PURE__ */ new Map();
let inDeadBand = false;
let lastGridMeterValue;
let lastGridMeterMessageMs;
let isGridMeterSilent = false;
let shortTermGridAvgW;
let surplusSinceMs;
let isSurplusConfirmed = false;
let shortTermGridWithoutChargeW;
let pendingGridWithoutChargeStepSign = 0;
let shortTermHomeUsageW;
let pendingHomeUsageStepSign = 0;
let stabilizedInverterCount = 0;
let stabilizedUntilMs = 0;
let stabilizedChargeDeviceCount = 0;
let stabilizedChargeUntilMs = 0;
let chargeHeldSinceMs;
let isRunning = false;
let automationGeneration = 0;
let deviceOrder = [];
const deviceId = (device) => `${device.productKey}.${device.deviceKey}`;
const getDeviceState = (device) => {
  const id = deviceId(device);
  let state = deviceStates.get(id);
  if (!state) {
    state = {
      enabled: false,
      forceAcCharging: false,
      acChargingAllowed: false,
      disableAcCharging: false,
      feedInSolarOnly: false,
      disableDischarge: false,
      evccCharging: false,
      evccDischargeLocked: false,
      evccSurplusLocked: false,
      name: "",
      soc: 0,
      minSoc: 0,
      isCalibrating: false,
      configuredMaxLimit: 0,
      maxLimit: 0,
      chargeMaxLimit: 0,
      solarInputPower: 0,
      currentLimit: 0,
      newLimit: 0,
      share: 0,
      isAtCapacity: false,
      lastChangeMs: 0,
      wakingUntilMs: 0,
      measuredOutputPower: 0,
      limitCommandsInFlight: 0
    };
    deviceStates.set(id, state);
  }
  return state;
};
const deviceLabel = (device) => getDeviceState(device).name || device.constructor.name;
const sendDeviceLimit = async (device, state, limit) => {
  state.limitCommandsInFlight++;
  try {
    await Promise.resolve(device.setDeviceAutomationInOutLimit(limit));
  } finally {
    state.limitCommandsInFlight--;
  }
};
const isLimitCommandPending = (state) => state.pendingTimeout !== void 0 || state.limitCommandsInFlight > 0;
const isWaking = (state, now) => state.enabled && state.wakingUntilMs > now;
const isAtMinSoc = (state) => state.soc <= state.minSoc;
const isFeedInBlocked = (state) => isAtMinSoc(state) || state.isCalibrating;
const canFeedIn = (state) => state.maxLimit > 0 && !isFeedInBlocked(state);
const getEffectiveChargePower = (state) => {
  const commanded = Math.max(0, -state.currentLimit);
  if (commanded === 0 || state.measuredChargePower == null || state.lastChangeMs < CHARGE_SETTLE_MS || isLimitCommandPending(state)) {
    return commanded;
  }
  return Math.min(commanded, state.measuredChargePower);
};
const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const roundShare = (value) => Math.round(value * 100) / 100;
const getMinLimit = (device) => device.isZenSdkSupported ? ZEN_SDK_MIN_LIMIT_W : DEFAULT_MIN_LIMIT_W;
const createPidController = (config) => {
  let integral = 0;
  let previousError;
  let lastUpdateMs;
  const calculate = (error, now, canIntegrate = true, integralOnly = false) => {
    const elapsedSeconds = lastUpdateMs != null ? (now - lastUpdateMs) / 1e3 : void 0;
    const dtSeconds = elapsedSeconds != null ? Math.min(elapsedSeconds, MAX_PI_DT_SECONDS) : 0;
    lastUpdateMs = now;
    const proportional = config.KP * error;
    if (canIntegrate) {
      integral = clamp(integral + error * dtSeconds, config.INTEGRAL_MIN, config.INTEGRAL_MAX);
    }
    if (integralOnly) {
      previousError = void 0;
      return config.KI * integral;
    }
    const derivative = previousError != null && elapsedSeconds != null && elapsedSeconds <= MAX_PI_DT_SECONDS ? config.KD * (error - previousError) : 0;
    previousError = error;
    return proportional + config.KI * integral + derivative;
  };
  const reset = () => {
    integral = 0;
    previousError = void 0;
    lastUpdateMs = void 0;
  };
  return { calculate, reset };
};
const feedInPid = createPidController(PI_CONTROLLER);
const chargePid = createPidController(CHARGE_PI);
const resetAdapterAutomationController = (adapter) => {
  feedInPid.reset();
  chargePid.reset();
  shortTermHomeUsageW = void 0;
  pendingHomeUsageStepSign = 0;
  shortTermGridWithoutChargeW = void 0;
  pendingGridWithoutChargeStepSign = 0;
  surplusSinceMs = void 0;
  isSurplusConfirmed = false;
  chargeHeldSinceMs = void 0;
  adapter.log.debug(`${LOG} PID controllers reset`);
};
const trackLimitTransition = (state, previousLimit, nextLimit, now) => {
  if (previousLimit < 0 && nextLimit >= 0) {
    state.chargingStoppedMs = now;
  }
  if (previousLimit > 0 && nextLimit <= 0) {
    state.dischargingStoppedMs = now;
  }
};
const releaseStaleKeepAlive = (device, state, keepAliveLimit, now, minStandbyMs) => {
  if (state.lastChangeMs < minStandbyMs || state.currentLimit !== keepAliveLimit || state.soc >= 99 && state.solarInputPower > 0) {
    return;
  }
  trackLimitTransition(state, state.currentLimit, 0, now);
  if (keepAliveLimit > 0) {
    state.dischargingStoppedMs = void 0;
  }
  state.currentLimit = 0;
  state.newLimit = 0;
  void sendDeviceLimit(device, state, 0);
};
const chargeKeepAliveOrZero = (device, state) => state.currentLimit < 0 && !state.disableAcCharging ? -getMinLimit(device) : 0;
let lastDeviceOrderText;
const lastDeviceStatusCodes = /* @__PURE__ */ new Map();
const forceAcChargingConflicts = /* @__PURE__ */ new Set();
const publishDeviceOrder = async (adapter, devices) => {
  const text = devices.map((device) => `${deviceLabel(device)} (${device.deviceKey})`).join(" -> ");
  if (text !== lastDeviceOrderText) {
    lastDeviceOrderText = text;
    await adapter.setState("adapterAutomation.deviceOrder", text, true);
  }
};
const publishDeviceStatus = async (adapter, device, code) => {
  const id = deviceId(device);
  if (code !== lastDeviceStatusCodes.get(id)) {
    lastDeviceStatusCodes.set(id, code);
    await adapter.setState(`${id}.adapterAutomation.status`, code, true);
  }
};
const publishDeviceTask = async (adapter, device, task, isLead) => {
  await publishDeviceStatus(adapter, device, (0, import_deviceStatus.getDeviceTaskCode)(task, isLead));
};
const getAutomationDevices = (adapter) => adapter.zenIobDeviceList.filter((device) => device.hasPackData && device.controlStates.length > 0);
const getOrderedAutomationDevices = (adapter) => {
  const devices = getAutomationDevices(adapter);
  const byId = new Map(devices.map((device) => [deviceId(device), device]));
  const ordered = deviceOrder.map((id) => byId.get(id)).filter((device) => device != null);
  devices.forEach((device) => {
    if (!ordered.includes(device)) {
      ordered.push(device);
    }
  });
  return ordered;
};
const isDeviceEnabled = async (adapter, device) => {
  const state = await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.automationEnabled`);
  return (state == null ? void 0 : state.val) === true;
};
const isForceAcCharging = async (adapter, device) => {
  const state = await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.forceAcCharging`);
  return (state == null ? void 0 : state.val) === true;
};
const isAcChargingAllowed = async (adapter, device) => {
  if (!device.canChargeByAc || device.isAcOnly) {
    return false;
  }
  const state = await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.acChargingAllowed`);
  return (state == null ? void 0 : state.val) === true;
};
const isAcChargingDisabled = async (adapter, device) => {
  if (!device.isAcOnly) {
    return false;
  }
  const state = await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.disableAcCharging`);
  return (state == null ? void 0 : state.val) === true;
};
const isFeedInSolarOnly = async (adapter, device) => {
  if (device.isAcOnly) {
    return false;
  }
  const state = await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.feedInSolarOnly`);
  return (state == null ? void 0 : state.val) === true;
};
const refreshDischargeSwitch = async (adapter, device) => {
  var _a;
  const state = getDeviceState(device);
  const isSwitchOn = ((_a = await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.disableDischarge`)) == null ? void 0 : _a.val) === true;
  const isDemandedByEvcc = (0, import_evccControl.getEvccOverride)().disableDischarge;
  state.disableDischarge = isSwitchOn || isDemandedByEvcc;
  state.evccDischargeLocked = isDemandedByEvcc && !isSwitchOn;
};
const applyMaxLimit = (state) => {
  if (state.disableDischarge && state.solarInputPower <= SOLAR_ONLY_THRESHOLD_W) {
    state.maxLimit = 0;
    return;
  }
  if (!state.feedInSolarOnly && !state.disableDischarge || state.solarInputPower <= SOLAR_ONLY_THRESHOLD_W) {
    state.maxLimit = state.configuredMaxLimit;
    return;
  }
  state.maxLimit = Math.min(state.configuredMaxLimit, Math.floor(state.solarInputPower));
};
const canSurplusCharge = (device) => {
  const state = getDeviceState(device);
  return !state.disableAcCharging && (device.isAcOnly || state.acChargingAllowed);
};
const refreshAutomationStatuses = async (adapter) => {
  var _a;
  const automationEnabled = ((_a = await adapter.getStateAsync("adapterAutomation.automationEnabled")) == null ? void 0 : _a.val) === true;
  for (const device of getAutomationDevices(adapter)) {
    const lastCode = lastDeviceStatusCodes.get(deviceId(device));
    if (!automationEnabled) {
      await publishDeviceStatus(adapter, device, import_deviceStatus.DEVICE_STATUS_AUTOMATION_DISABLED);
    } else if (!await isDeviceEnabled(adapter, device)) {
      await publishDeviceStatus(adapter, device, import_deviceStatus.DEVICE_STATUS_DEVICE_DISABLED);
    } else if (lastCode === void 0 || lastCode === import_deviceStatus.DEVICE_STATUS_AUTOMATION_DISABLED || lastCode === import_deviceStatus.DEVICE_STATUS_DEVICE_DISABLED || lastCode === import_deviceStatus.DEVICE_STATUS_GRID_METER_SILENT && !isGridMeterSilent) {
      await publishDeviceStatus(adapter, device, import_deviceStatus.DEVICE_STATUS_WAITING_FOR_TRIGGER);
    }
  }
};
const releaseDeviceToZero = async (adapter, device, reason) => {
  const state = getDeviceState(device);
  if (state.pendingTimeout) {
    adapter.clearTimeout(state.pendingTimeout);
    state.pendingTimeout = void 0;
  }
  const currentLimitState = await adapter.getStateAsync(`${deviceId(device)}.control.setDeviceAutomationInOutLimit`);
  const currentLimit = (currentLimitState == null ? void 0 : currentLimitState.val) != null ? Number(currentLimitState.val) : 0;
  trackLimitTransition(state, currentLimit, 0, Date.now());
  state.currentLimit = 0;
  state.newLimit = 0;
  if (currentLimit !== 0) {
    adapter.log.info(`${LOG} ${reason}, setting limit of '${deviceLabel(device)}' to 0W`);
    void sendDeviceLimit(device, state, 0);
  }
};
const stopAdapterAutomation = async (adapter) => {
  automationGeneration++;
  lastGridMeterValue = void 0;
  for (const device of getAutomationDevices(adapter)) {
    if (!await isDeviceEnabled(adapter, device)) {
      continue;
    }
    await releaseDeviceToZero(adapter, device, "Automation disabled globally");
  }
};
const refreshChargeSwitches = async (adapter, device) => {
  const id = deviceId(device);
  const state = getDeviceState(device);
  const isAcChargingDisabledSet = await isAcChargingDisabled(adapter, device);
  const isForceAcChargingSet = await isForceAcCharging(adapter, device);
  const evcc = (0, import_evccControl.getEvccOverride)();
  state.forceAcCharging = (isForceAcChargingSet || evcc.forceAcCharging && device.canChargeByAc) && !isAcChargingDisabledSet;
  state.disableAcCharging = isAcChargingDisabledSet || evcc.disableAcCharging && !state.forceAcCharging;
  state.evccCharging = state.forceAcCharging && !isForceAcChargingSet;
  state.evccSurplusLocked = state.disableAcCharging && !isAcChargingDisabledSet;
  if (isForceAcChargingSet && isAcChargingDisabledSet) {
    if (!forceAcChargingConflicts.has(id)) {
      forceAcChargingConflicts.add(id);
      adapter.log.error(
        `${LOG} 'forceAcCharging' is set for '${device.deviceKey}', but 'disableAcCharging' is on - not charging!`
      );
    }
  } else {
    forceAcChargingConflicts.delete(id);
  }
};
const isLimitDisallowed = (device) => {
  const state = getDeviceState(device);
  if (state.forceAcCharging && state.soc < 100) {
    return state.currentLimit !== -Math.round(state.chargeMaxLimit);
  }
  if (state.currentLimit < 0) {
    return !canSurplusCharge(device);
  }
  if (state.currentLimit > 0 && (state.disableDischarge || state.feedInSolarOnly)) {
    return state.currentLimit > (state.maxLimit > 0 ? state.maxLimit + SOLAR_CAP_TOLERANCE_W : 0);
  }
  return false;
};
const getMinIdleBeforeChargeMs = async (adapter) => {
  const state = await adapter.getStateAsync("adapterAutomation.minIdleBeforeCharge");
  return typeof (state == null ? void 0 : state.val) === "number" ? Math.max(state.val * 1e3, MIN_IDLE_BEFORE_CHARGE_MIN_MS) : DEFAULT_MIN_IDLE_BEFORE_CHARGE_MS;
};
const noteGridMeterMessage = (adapter) => {
  lastGridMeterMessageMs = Date.now();
  if (isGridMeterSilent) {
    isGridMeterSilent = false;
    resetAdapterAutomationController(adapter);
    shortTermGridAvgW = void 0;
    adapter.log.info(`${LOG} The grid meter sends values again, resuming the control`);
  }
};
const forceChargeWithoutGridMeter = async (adapter, device, generation) => {
  var _a, _b, _c, _d;
  const id = deviceId(device);
  const state = getDeviceState(device);
  const now = Date.now();
  const limit = -Math.round(state.chargeMaxLimit);
  const minIdleMs = await getMinIdleBeforeChargeMs(adapter);
  const autoModelState = await adapter.getStateAsync(`${id}.autoModel`);
  const currentLimit = Number((_b = (_a = await adapter.getStateAsync(`${id}.control.setDeviceAutomationInOutLimit`)) == null ? void 0 : _a.val) != null ? _b : 0);
  if (currentLimit > 0) {
    await releaseDeviceToZero(adapter, device, "Grid meter sends no values");
    return false;
  }
  if (currentLimit === limit) {
    return true;
  }
  const idleSince = Math.max((_c = state.chargingStoppedMs) != null ? _c : 0, (_d = state.dischargingStoppedMs) != null ? _d : 0);
  if (currentLimit === 0 && now - idleSince < minIdleMs || (autoModelState == null ? void 0 : autoModelState.lc) && now - autoModelState.lc < AUTO_MODEL_SETTLE_MS) {
    return false;
  }
  if (generation !== automationGeneration || !state.enabled || !isGridMeterSilent) {
    return false;
  }
  if (state.pendingTimeout) {
    adapter.clearTimeout(state.pendingTimeout);
    state.pendingTimeout = void 0;
  }
  state.currentLimit = limit;
  state.newLimit = limit;
  void sendDeviceLimit(device, state, limit);
  return true;
};
const checkGridMeter = async (adapter) => {
  var _a;
  lastGridMeterMessageMs != null ? lastGridMeterMessageMs : lastGridMeterMessageMs = Date.now();
  const automationEnabled = ((_a = await adapter.getStateAsync("adapterAutomation.automationEnabled")) == null ? void 0 : _a.val) === true;
  const timeoutState = await adapter.getStateAsync("adapterAutomation.gridMeterTimeout");
  const timeoutMin = typeof (timeoutState == null ? void 0 : timeoutState.val) === "number" ? timeoutState.val : DEFAULT_GRID_METER_TIMEOUT_MIN;
  if (!automationEnabled || timeoutMin <= 0 || Date.now() - lastGridMeterMessageMs < timeoutMin * 60 * 1e3) {
    isGridMeterSilent = false;
    return;
  }
  if (isRunning) {
    return;
  }
  isRunning = true;
  const generation = automationGeneration;
  try {
    if (!isGridMeterSilent) {
      isGridMeterSilent = true;
      lastGridMeterValue = void 0;
      adapter.log.warn(
        `${LOG} The grid meter (automation trigger state) has sent no value for ${timeoutMin} minutes, setting all devices to 0W until it's back (except for grid charging)!`
      );
    }
    for (const device of getAutomationDevices(adapter)) {
      const state = getDeviceState(device);
      state.enabled = await isDeviceEnabled(adapter, device);
      if (!state.enabled) {
        continue;
      }
      await refreshChargeSwitches(adapter, device);
      if (generation !== automationGeneration || !isGridMeterSilent) {
        return;
      }
      if (state.forceAcCharging && state.soc < 100) {
        const isCharging = await forceChargeWithoutGridMeter(adapter, device, generation);
        const task = state.evccCharging ? isCharging ? "evccCharging" : "evccWaitingToCharge" : isCharging ? "forceCharging" : "chargeBlocked";
        await publishDeviceTask(adapter, device, task, false);
      } else {
        await releaseDeviceToZero(adapter, device, "Grid meter sends no values");
        await publishDeviceStatus(adapter, device, import_deviceStatus.DEVICE_STATUS_GRID_METER_SILENT);
      }
    }
  } finally {
    isRunning = false;
  }
};
const stopDeviceAutomation = async (adapter, device) => {
  if (!getAutomationDevices(adapter).includes(device)) {
    return;
  }
  getDeviceState(device).enabled = false;
  await releaseDeviceToZero(adapter, device, "Automation disabled for this device");
};
const sortAutomationDevices = async (adapter) => {
  const devices = getAutomationDevices(adapter);
  const acOnlyPenaltyState = await adapter.getStateAsync("adapterAutomation.acOnlyPenalty");
  const acOnlyPenalty = typeof (acOnlyPenaltyState == null ? void 0 : acOnlyPenaltyState.val) === "number" && acOnlyPenaltyState.val >= 0 ? acOnlyPenaltyState.val : DEFAULT_AC_ONLY_PENALTY;
  const acOnlyPenaltyFactor = 1 + acOnlyPenalty / 100;
  const getScore = (device) => {
    const state = getDeviceState(device);
    return state.solarInputPower * 0.1 + state.soc * 0.6;
  };
  for (const device of devices) {
    getDeviceState(device).acChargingAllowed = await isAcChargingAllowed(adapter, device);
    getDeviceState(device).disableAcCharging = await isAcChargingDisabled(adapter, device) || (0, import_evccControl.getEvccOverride)().disableAcCharging;
  }
  const isPenalized = (device) => canSurplusCharge(device);
  const nonPenalized = devices.filter((device) => !isPenalized(device));
  const avgSocNonPenalized = nonPenalized.length > 0 ? nonPenalized.reduce((sum, device) => sum + getDeviceState(device).soc, 0) / nonPenalized.length : 0;
  const applyAcOnlyPenalty = avgSocNonPenalized > 35;
  const getEffectiveScore = (device) => {
    const score = getScore(device);
    return applyAcOnlyPenalty && isPenalized(device) ? score / acOnlyPenaltyFactor : score;
  };
  const sorted = [...devices].sort(
    (a, b) => Number(canFeedIn(getDeviceState(b))) - Number(canFeedIn(getDeviceState(a))) || getEffectiveScore(b) - getEffectiveScore(a)
  );
  const currentLead = devices.find((device) => deviceId(device) === deviceOrder[0]);
  if (currentLead && sorted[0] !== currentLead && canFeedIn(getDeviceState(currentLead))) {
    const challengerLead = sorted[0];
    if (getEffectiveScore(challengerLead) - getEffectiveScore(currentLead) < LEAD_HYSTERESIS_MARGIN) {
      sorted.splice(sorted.indexOf(currentLead), 1);
      sorted.unshift(currentLead);
    }
  }
  deviceOrder = sorted.map((device) => deviceId(device));
  await publishDeviceOrder(adapter, sorted);
  adapter.log.debug(
    `${LOG} New device order: ${sorted.map((device) => `${deviceLabel(device)} ${device.deviceKey} (${getScore(device).toFixed(2)})`).join(" -> ")}`
  );
};
const updateAutomationDeviceMetrics = async (adapter) => {
  var _a;
  const devices = getAutomationDevices(adapter);
  const ignoreSuggested = ((_a = await adapter.getStateAsync("adapterAutomation.ignoreSuggestedInverseMaxPower")) == null ? void 0 : _a.val) === true;
  let needsResort = false;
  for (const device of devices) {
    const id = deviceId(device);
    const state = getDeviceState(device);
    const couldFeedIn = canFeedIn(state);
    const maxLimitState = ignoreSuggested ? await adapter.getStateAsync(`${id}.inverseMaxPower`) : await adapter.getStateAsync(`${id}.adapterAutomation.suggestedInverseMaxPower`);
    const newMaxLimit = (maxLimitState == null ? void 0 : maxLimitState.val) != null ? Number(maxLimitState.val) : 0;
    if (newMaxLimit != state.configuredMaxLimit) {
      adapter.log.debug(
        `${LOG} maxLimit for '${device.deviceKey}' changed: ${state.configuredMaxLimit} -> ${newMaxLimit}`
      );
      state.configuredMaxLimit = newMaxLimit;
      if (newMaxLimit < 500) {
        needsResort = true;
      }
    }
    const nameState = await adapter.getStateAsync(`${id}.name`);
    state.name = (nameState == null ? void 0 : nameState.val) != null ? String(nameState.val) : "";
    const solarInputPowerState = await adapter.getStateAsync(`${id}.solarInputPower`);
    state.solarInputPower = (solarInputPowerState == null ? void 0 : solarInputPowerState.val) != null ? Number(solarInputPowerState.val) : 0;
    const socState = await adapter.getStateAsync(`${id}.electricLevel`);
    state.soc = (socState == null ? void 0 : socState.val) != null ? Number(socState.val) : 0;
    const minSocState = await adapter.getStateAsync(`${id}.minSoc`);
    state.minSoc = (minSocState == null ? void 0 : minSocState.val) != null ? Number(minSocState.val) : 0;
    const socStatusState = await adapter.getStateAsync(`${id}.socStatus`);
    state.isCalibrating = (socStatusState == null ? void 0 : socStatusState.val) != null && Number(socStatusState.val) === 1;
    const chargeMaxLimitState = await adapter.getStateAsync(`${id}.chargeMaxLimit`);
    state.chargeMaxLimit = (chargeMaxLimitState == null ? void 0 : chargeMaxLimitState.val) != null ? Number(chargeMaxLimitState.val) : device.maxInputLimit;
    state.feedInSolarOnly = await isFeedInSolarOnly(adapter, device);
    await refreshDischargeSwitch(adapter, device);
    applyMaxLimit(state);
    if (canFeedIn(state) !== couldFeedIn) {
      adapter.log.debug(
        `${LOG} '${deviceLabel(device)}' ${canFeedIn(state) ? "can feed in again" : "can't feed in anymore"} (soc=${state.soc} minSoc=${state.minSoc} calibrating=${state.isCalibrating} maxLimit=${state.maxLimit})`
      );
      needsResort = true;
    }
  }
  if (needsResort) {
    adapter.log.debug(`${LOG} maxLimit or feed-in ability changed, re-sorting devices!`);
    await sortAutomationDevices(adapter);
  }
};
const checkAutomationCurrentLimit = async (adapter) => {
  for (const device of getAutomationDevices(adapter)) {
    const state = getDeviceState(device);
    if (isLimitCommandPending(state)) {
      continue;
    }
    const currentLimitState = await adapter.getStateAsync(`${deviceId(device)}.control.setDeviceAutomationInOutLimit`);
    const currentLimit = (currentLimitState == null ? void 0 : currentLimitState.val) != null ? Number(currentLimitState.val) : 0;
    if (!isLimitCommandPending(state) && state.currentLimit != currentLimit) {
      adapter.log.warn(
        `${LOG} currentLimit (${state.currentLimit}) for '${device.deviceKey}' differs from state (${currentLimit}), re-syncing!`
      );
      state.currentLimit = currentLimit;
    }
  }
};
const setDeviceShares = (devices) => {
  const weightedSum = devices.reduce((sum, device) => {
    const state = getDeviceState(device);
    return canFeedIn(state) ? sum + Math.pow(state.soc, EXPONENT) : sum;
  }, 0);
  devices.forEach((device) => {
    const state = getDeviceState(device);
    state.share = canFeedIn(state) && weightedSum > 0 ? roundShare(Math.pow(state.soc, EXPONENT) / weightedSum) : 0;
  });
};
const getAcChargeCap = (device) => {
  const state = getDeviceState(device);
  const batteryLimit = device.getMaxBatteryChargePower();
  const cap = batteryLimit != null ? Math.min(state.chargeMaxLimit, batteryLimit - Math.max(state.solarInputPower, 0)) : state.chargeMaxLimit;
  return Math.max(cap, 0);
};
const getChargeBudgets = (devices, acBudget) => {
  const budgets = new Map(devices.map((device) => [deviceId(device), 0]));
  const capacities = devices.map((device) => device.nominalCapacityWh);
  const useCapacity = capacities.every((capacity) => capacity != null && capacity > 0);
  const entries = devices.map((device, index) => {
    const state = getDeviceState(device);
    return {
      id: deviceId(device),
      solar: Math.max(state.solarInputPower, 0),
      cap: getAcChargeCap(device),
      weight: Math.pow(100 - state.soc, EXPONENT) * (useCapacity ? capacities[index] : 1)
    };
  });
  let open = entries.filter((entry) => entry.cap > 0);
  let remaining = Math.max(acBudget, 0);
  while (open.length > 0 && remaining > 0) {
    const totalWeight = open.reduce((sum, entry) => sum + entry.weight, 0);
    const pie = remaining + open.reduce((sum, entry) => sum + entry.solar, 0);
    const acOf = (entry) => pie * (totalWeight > 0 ? entry.weight / totalWeight : 1 / open.length) - entry.solar;
    const covered = open.filter((entry) => acOf(entry) <= 0);
    if (covered.length > 0) {
      open = open.filter((entry) => !covered.includes(entry));
      continue;
    }
    const capped = open.filter((entry) => acOf(entry) > entry.cap);
    if (capped.length > 0) {
      capped.forEach((entry) => {
        budgets.set(entry.id, entry.cap);
        remaining -= entry.cap;
      });
      open = open.filter((entry) => !capped.includes(entry));
      continue;
    }
    open.forEach((entry) => budgets.set(entry.id, acOf(entry)));
    break;
  }
  return budgets;
};
const runZeroFeedInAutomation = async (adapter, currentGridMeterValue) => {
  var _a, _b;
  if (isRunning) {
    return;
  }
  isRunning = true;
  const generation = automationGeneration;
  try {
    const automationEnabled = ((_a = await adapter.getStateAsync("adapterAutomation.automationEnabled")) == null ? void 0 : _a.val) === true;
    if (!automationEnabled) {
      for (const device of getAutomationDevices(adapter)) {
        await publishDeviceStatus(adapter, device, import_deviceStatus.DEVICE_STATUS_AUTOMATION_DISABLED);
      }
      return;
    }
    const isSameGridMeterValue = lastGridMeterValue === currentGridMeterValue;
    lastGridMeterValue = currentGridMeterValue;
    const devices = getOrderedAutomationDevices(adapter);
    await publishDeviceOrder(adapter, devices);
    if (devices.length === 0) {
      return;
    }
    const now = Date.now();
    const minIdleBeforeChargeMs = await getMinIdleBeforeChargeMs(adapter);
    const isOtherDeviceSurplusCharging = devices.some((device, index) => {
      const state = getDeviceState(device);
      return index !== 0 && state.enabled && !state.forceAcCharging && canSurplusCharge(device) && state.currentLimit < -getMinLimit(device);
    });
    for (const [index, device] of devices.entries()) {
      const id = deviceId(device);
      const state = getDeviceState(device);
      state.enabled = await isDeviceEnabled(adapter, device);
      await refreshChargeSwitches(adapter, device);
      state.acChargingAllowed = await isAcChargingAllowed(adapter, device);
      state.feedInSolarOnly = await isFeedInSolarOnly(adapter, device);
      await refreshDischargeSwitch(adapter, device);
      const solarInputPowerState = await adapter.getStateAsync(`${id}.solarInputPower`);
      state.solarInputPower = (solarInputPowerState == null ? void 0 : solarInputPowerState.val) != null ? Number(solarInputPowerState.val) : 0;
      applyMaxLimit(state);
      const currentLimitState = await adapter.getStateAsync(`${id}.control.setDeviceAutomationInOutLimit`);
      state.lastChangeMs = (currentLimitState == null ? void 0 : currentLimitState.lc) ? now - currentLimitState.lc : Number.MAX_SAFE_INTEGER;
      if (state.limitCommandsInFlight === 0) {
        const freshLimit = (currentLimitState == null ? void 0 : currentLimitState.val) != null ? Number(currentLimitState.val) : 0;
        trackLimitTransition(state, state.currentLimit, freshLimit, now);
        state.currentLimit = freshLimit;
      }
      if (isWaking(state, now)) {
        const outputHomePowerState = await adapter.getStateAsync(`${id}.outputHomePower`);
        state.measuredOutputPower = (outputHomePowerState == null ? void 0 : outputHomePowerState.val) != null ? Number(outputHomePowerState.val) : 0;
      }
      if (state.currentLimit < 0) {
        const gridInputPowerState = await adapter.getStateAsync(`${id}.gridInputPower`);
        state.measuredChargePower = (gridInputPowerState == null ? void 0 : gridInputPowerState.val) != null ? Math.max(0, Number(gridInputPowerState.val)) : void 0;
      }
      if (state.enabled) {
        const isWaitingForSurplusCharge = isSurplusConfirmed && canSurplusCharge(device) && !state.forceAcCharging && state.soc < 100;
        const feedInStandbyMs = isWaitingForSurplusCharge ? Math.min(minIdleBeforeChargeMs, MIN_STANDBY_TIME_MS) : MIN_STANDBY_TIME_MS;
        if (index !== 0 || canSurplusCharge(device) || isOtherDeviceSurplusCharging) {
          releaseStaleKeepAlive(device, state, getMinLimit(device), now, feedInStandbyMs);
        }
        releaseStaleKeepAlive(device, state, -getMinLimit(device), now, MIN_STANDBY_TIME_MS);
      }
    }
    if (devices.some((device) => {
      const state = getDeviceState(device);
      return state.enabled && state.lastChangeMs < RECENT_CHANGE_SKIP_MS;
    })) {
      return;
    }
    const wakingDevices = devices.filter((device) => isWaking(getDeviceState(device), now));
    wakingDevices.forEach((device) => {
      const state = getDeviceState(device);
      adapter.log.debug(
        `${LOG} Device '${device.deviceKey}' is still waking up (${Math.round((state.wakingUntilMs - now) / 1e3)}s left, limit=${state.currentLimit} measured=${state.measuredOutputPower}), keeping its limit`
      );
    });
    const enabledDevices = devices.filter((device) => getDeviceState(device).enabled);
    const hasDisallowedLimit = enabledDevices.some(isLimitDisallowed);
    if (isSameGridMeterValue && !hasDisallowedLimit) {
      return;
    }
    const currentFeedIn = enabledDevices.reduce(
      (sum, device) => sum + Math.max(getDeviceState(device).currentLimit, 0),
      0
    );
    const getActualFeedIn = (state) => Math.max(isWaking(state, now) ? Math.min(state.measuredOutputPower, state.currentLimit) : state.currentLimit, 0);
    const actualFeedIn = enabledDevices.reduce((sum, device) => sum + getActualFeedIn(getDeviceState(device)), 0);
    const batteryFeedIn = enabledDevices.reduce((sum, device) => {
      const state = getDeviceState(device);
      return sum + Math.max(getActualFeedIn(state) - state.solarInputPower, 0);
    }, 0);
    const currentTotalChargePowerAll = enabledDevices.reduce(
      (sum, device) => sum + getEffectiveChargePower(getDeviceState(device)),
      0
    );
    const maxFeedIn = enabledDevices.reduce((sum, device) => sum + getDeviceState(device).maxLimit, 0);
    const solarInput = devices.reduce((sum, device) => sum + getDeviceState(device).solarInputPower, 0);
    const fleetMinSoc = Math.min(...devices.map((device) => getDeviceState(device).soc));
    const setPointState = await adapter.getStateAsync("adapterAutomation.setPoint");
    const setPointNearlyFullState = await adapter.getStateAsync("adapterAutomation.setPointNearlyFull");
    const baseSetPoint = (setPointState == null ? void 0 : setPointState.val) != null ? Number(setPointState.val) : 10;
    const setPointNearlyFull = (setPointNearlyFullState == null ? void 0 : setPointNearlyFullState.val) != null ? Number(setPointNearlyFullState.val) : -100;
    const setPoint = fleetMinSoc >= NEARLY_FULL_SOC && solarInput > 50 ? setPointNearlyFull : baseSetPoint;
    shortTermGridAvgW = shortTermGridAvgW == null ? currentGridMeterValue : shortTermGridAvgW + SHORT_TERM_GRID_ALPHA * (currentGridMeterValue - shortTermGridAvgW);
    const surplusChargeTriggerState = await adapter.getStateAsync("adapterAutomation.surplusChargeTrigger");
    const surplusChargeTrigger = typeof (surplusChargeTriggerState == null ? void 0 : surplusChargeTriggerState.val) === "number" ? Math.max(surplusChargeTriggerState.val, SURPLUS_SETPOINT_BUFFER_W) : DEFAULT_SURPLUS_CHARGE_TRIGGER_W;
    if (shortTermGridAvgW <= setPoint - surplusChargeTrigger) {
      surplusSinceMs != null ? surplusSinceMs : surplusSinceMs = now;
    } else {
      surplusSinceMs = void 0;
    }
    const surplusDurationMs = surplusSinceMs != null ? now - surplusSinceMs : 0;
    const hasGridSurplus = surplusSinceMs != null && surplusDurationMs >= SURPLUS_CONFIRM_MS;
    isSurplusConfirmed = hasGridSurplus;
    const surplusSetPoint = setPoint - SURPLUS_SETPOINT_BUFFER_W;
    const deadBandUpper = setPoint < 0 ? 0 : setPoint + 10;
    const deadBandTarget = (setPoint + deadBandUpper) / 2;
    if (currentGridMeterValue > setPoint && currentGridMeterValue < deadBandUpper && !hasDisallowedLimit) {
      if (!inDeadBand) {
        adapter.log.debug(
          `${LOG} currentGridMeterValue=${currentGridMeterValue} is within the acceptable range of setPoint=${setPoint} and deadBandUpper=${deadBandUpper}`
        );
        inDeadBand = true;
      }
      return;
    }
    if (inDeadBand) {
      adapter.log.debug(`${LOG} currentGridMeterValue=${currentGridMeterValue}, leaving dead band!`);
      inDeadBand = false;
    }
    const rawHomeUsage = currentGridMeterValue + actualFeedIn - currentTotalChargePowerAll;
    let isHomeUsageStep = false;
    if (shortTermHomeUsageW == null) {
      shortTermHomeUsageW = rawHomeUsage;
      pendingHomeUsageStepSign = 0;
    } else {
      const deviation = rawHomeUsage - shortTermHomeUsageW;
      const deviationSign = Math.abs(deviation) > HOME_USAGE_STEP_W ? Math.sign(deviation) : 0;
      isHomeUsageStep = deviationSign !== 0 && deviationSign === pendingHomeUsageStepSign;
      if (isHomeUsageStep) {
        shortTermHomeUsageW = rawHomeUsage;
        pendingHomeUsageStepSign = 0;
      } else {
        shortTermHomeUsageW += SHORT_TERM_GRID_ALPHA * deviation;
        pendingHomeUsageStepSign = deviationSign;
      }
    }
    const currentHomeUsage = shortTermHomeUsageW;
    const expectedGridW = currentHomeUsage - currentFeedIn + currentTotalChargePowerAll;
    const setPointDiff = expectedGridW - deadBandTarget;
    const isFeedInSaturated = setPointDiff > 0 && currentFeedIn >= maxFeedIn || setPointDiff < 0 && currentFeedIn <= 0;
    const piCorrection = feedInPid.calculate(
      setPointDiff,
      now,
      !isFeedInSaturated && Math.abs(setPointDiff) <= FEED_IN_INTEGRAL_BAND_W,
      // After a step jump the feed-forward already covers the whole new load - P/D on top would count it twice.
      isHomeUsageStep
    );
    adapter.log.debug(
      `${LOG} Feed-in: grid=${currentGridMeterValue} rawHomeUsage=${rawHomeUsage.toFixed(1)} homeUsageAvg=${currentHomeUsage.toFixed(1)} step=${isHomeUsageStep} currentFeedIn=${currentFeedIn} actualFeedIn=${actualFeedIn} expectedGrid=${expectedGridW.toFixed(1)} piCorrection=${piCorrection.toFixed(1)}`
    );
    let piAdjustedHomeUsage = currentHomeUsage + piCorrection;
    const isSoleEnabledDevice = enabledDevices.length === 1;
    const hasHomeDemand = currentHomeUsage > setPoint + SOLE_DEVICE_FEED_IN_RETURN_W;
    const isReleasedForSurplusCharging = (device) => {
      const state = getDeviceState(device);
      return state.enabled && !state.forceAcCharging && canSurplusCharge(device) && state.soc < 100 && state.currentLimit <= 0 && !(isSoleEnabledDevice && hasHomeDemand) && (hasGridSurplus || state.currentLimit < -getMinLimit(device));
    };
    const inputDevices = [];
    const otherDevices = [];
    let currentAllocatedMaxPower = 0;
    for (const [index, device] of devices.entries()) {
      const state = getDeviceState(device);
      if (isReleasedForSurplusCharging(device)) {
        otherDevices.push(device);
        continue;
      }
      const utilization = currentAllocatedMaxPower > 0 ? piAdjustedHomeUsage / currentAllocatedMaxPower : 1;
      const isLead = index === 0 && canFeedIn(state);
      const isFullAndCapable = state.soc >= 95 && !device.isAcOnly && canFeedIn(state);
      if (state.enabled && (isLead || isFullAndCapable)) {
        inputDevices.push(device);
        currentAllocatedMaxPower += state.maxLimit;
      } else if (state.enabled && canFeedIn(state) && // AC-only devices may step in too, as a last resort once the active feed-in devices are well utilized.
      (piAdjustedHomeUsage > maxFeedIn || utilization >= UTILIZATION_THRESHOLD)) {
        inputDevices.push(device);
        currentAllocatedMaxPower += state.maxLimit;
      } else {
        otherDevices.push(device);
      }
    }
    if (inputDevices.length > stabilizedInverterCount) {
      stabilizedInverterCount = inputDevices.length;
      stabilizedUntilMs = now + INVERTER_MIN_HOLD_MS;
    } else if (inputDevices.length < stabilizedInverterCount && now < stabilizedUntilMs) {
      const needed = stabilizedInverterCount - inputDevices.length;
      const candidates = otherDevices.filter(
        (device) => getDeviceState(device).enabled && !getDeviceState(device).forceAcCharging && canFeedIn(getDeviceState(device)) && !isReleasedForSurplusCharging(device)
      ).slice(0, needed);
      candidates.forEach((device) => {
        otherDevices.splice(otherDevices.indexOf(device), 1);
        inputDevices.push(device);
        currentAllocatedMaxPower += getDeviceState(device).maxLimit;
      });
    } else {
      stabilizedInverterCount = inputDevices.length;
    }
    inputDevices.filter((device) => getDeviceState(device).forceAcCharging).forEach((device) => {
      inputDevices.splice(inputDevices.indexOf(device), 1);
      otherDevices.push(device);
    });
    const wakingInputDevices = inputDevices.filter((device) => wakingDevices.includes(device));
    const adjustableInputDevices = inputDevices.filter((device) => !wakingDevices.includes(device));
    wakingInputDevices.forEach((device) => {
      const state = getDeviceState(device);
      state.newLimit = state.currentLimit;
      state.isAtCapacity = false;
      piAdjustedHomeUsage -= Math.max(state.currentLimit, 0);
    });
    setDeviceShares(adjustableInputDevices);
    let unmetDemand = 0;
    const isSurplusChargeCandidate = (device) => {
      const state = getDeviceState(device);
      return state.enabled && !state.forceAcCharging && canSurplusCharge(device);
    };
    const chargeEligibleDevices = otherDevices.filter(
      (device) => isSurplusChargeCandidate(device) && getDeviceState(device).soc < 100 && getDeviceState(device).currentLimit <= 0
    );
    const surplusChargeCandidates = otherDevices.filter(isSurplusChargeCandidate);
    const commandedChargePower = surplusChargeCandidates.reduce(
      (sum, device) => sum + Math.max(0, -getDeviceState(device).currentLimit),
      0
    );
    const getReportedChargePower = (state) => {
      var _a2;
      return state.currentLimit < 0 ? (_a2 = state.measuredChargePower) != null ? _a2 : -state.currentLimit : 0;
    };
    const measuredTotalChargePower = surplusChargeCandidates.reduce(
      (sum, device) => sum + getReportedChargePower(getDeviceState(device)),
      0
    );
    const isChargeHeldRaw = surplusChargeCandidates.some((device) => {
      const state = getDeviceState(device);
      if (isLimitCommandPending(state)) {
        return true;
      }
      if (state.currentLimit >= 0) {
        return false;
      }
      if (state.lastChangeMs < CHARGE_HOLD_MS) {
        return true;
      }
      const commanded = -state.currentLimit;
      return state.lastChangeMs < CHARGE_SETTLE_MS && state.measuredChargePower != null && Math.abs(state.measuredChargePower - commanded) > Math.max(CHARGE_SETTLED_TOLERANCE_W, commanded * 0.1);
    });
    let isChargeHeld = isChargeHeldRaw;
    if (!isChargeHeldRaw) {
      chargeHeldSinceMs = void 0;
    } else if (chargeHeldSinceMs == null) {
      chargeHeldSinceMs = now;
    } else if (now - chargeHeldSinceMs >= CHARGE_HOLD_MAX_MS) {
      adapter.log.debug(
        `${LOG} AC charge: budget held for ${Math.round((now - chargeHeldSinceMs) / 1e3)}s - releasing the hold for one cycle`
      );
      isChargeHeld = false;
      chargeHeldSinceMs = void 0;
    }
    const chargeLagW = surplusChargeCandidates.reduce((sum, device) => {
      const state = getDeviceState(device);
      return sum + Math.max(0, getReportedChargePower(state) - Math.max(0, -state.currentLimit));
    }, 0);
    const heldGridW = currentGridMeterValue - chargeLagW;
    const isChargeImport = commandedChargePower > 0 && heldGridW > setPoint + CHARGE_HOLD_IMPORT_W;
    const rawGridWithoutCharge = currentGridMeterValue - measuredTotalChargePower + batteryFeedIn;
    let isGridWithoutChargeStep = false;
    if (!isChargeHeld || shortTermGridWithoutChargeW == null) {
      if (shortTermGridWithoutChargeW == null) {
        shortTermGridWithoutChargeW = rawGridWithoutCharge;
        pendingGridWithoutChargeStepSign = 0;
      } else {
        const deviation = rawGridWithoutCharge - shortTermGridWithoutChargeW;
        const deviationSign = Math.abs(deviation) > HOME_USAGE_STEP_W ? Math.sign(deviation) : 0;
        isGridWithoutChargeStep = deviationSign !== 0 && deviationSign === pendingGridWithoutChargeStepSign;
        if (isGridWithoutChargeStep) {
          shortTermGridWithoutChargeW = rawGridWithoutCharge;
          pendingGridWithoutChargeStepSign = 0;
        } else {
          shortTermGridWithoutChargeW += SHORT_TERM_GRID_ALPHA * deviation;
          pendingGridWithoutChargeStepSign = deviationSign;
        }
      }
    }
    if (isChargeImport) {
      const importGridWithoutCharge = isChargeHeld ? heldGridW - commandedChargePower + batteryFeedIn : rawGridWithoutCharge;
      if (importGridWithoutCharge > shortTermGridWithoutChargeW) {
        shortTermGridWithoutChargeW = importGridWithoutCharge;
        pendingGridWithoutChargeStepSign = 0;
      }
    }
    const chargeFeedForward = surplusSetPoint - shortTermGridWithoutChargeW;
    const chargeError = surplusSetPoint - (shortTermGridAvgW + batteryFeedIn);
    const isChargeOngoing = surplusChargeCandidates.some(
      (device) => getDeviceState(device).currentLimit < -getMinLimit(device)
    );
    let chargeBudgetTotal = 0;
    let isChargeBudgetFrozen = false;
    if (hasGridSurplus || isChargeOngoing) {
      const chargePiCorrection = chargePid.calculate(
        chargeError,
        now,
        !isChargeHeld && Math.abs(chargeError) <= CHARGE_INTEGRAL_BAND_W
      );
      if (!isChargeHeld) {
        chargeBudgetTotal = Math.max(0, chargeFeedForward + chargePiCorrection);
      } else if (isChargeImport) {
        chargeBudgetTotal = Math.max(0, commandedChargePower - (heldGridW - surplusSetPoint));
      } else {
        chargeBudgetTotal = commandedChargePower;
        isChargeBudgetFrozen = true;
      }
    }
    const orderedChargeEligible = [...chargeEligibleDevices].sort((a, b) => devices.indexOf(b) - devices.indexOf(a));
    const rawChargeDeviceCount = chargeBudgetTotal > 0 ? Math.min(orderedChargeEligible.length, Math.max(1, Math.floor(chargeBudgetTotal / CHARGE_MIN_PER_DEVICE_W))) : 0;
    let activeChargeDeviceCount;
    if (rawChargeDeviceCount === 0) {
      stabilizedChargeDeviceCount = 0;
      activeChargeDeviceCount = 0;
    } else if (rawChargeDeviceCount > stabilizedChargeDeviceCount) {
      stabilizedChargeDeviceCount = rawChargeDeviceCount;
      stabilizedChargeUntilMs = now + INVERTER_MIN_HOLD_MS;
      activeChargeDeviceCount = rawChargeDeviceCount;
    } else if (rawChargeDeviceCount < stabilizedChargeDeviceCount && now < stabilizedChargeUntilMs) {
      activeChargeDeviceCount = Math.min(orderedChargeEligible.length, stabilizedChargeDeviceCount);
    } else {
      stabilizedChargeDeviceCount = rawChargeDeviceCount;
      activeChargeDeviceCount = rawChargeDeviceCount;
    }
    const activeChargeDevices = orderedChargeEligible.slice(0, activeChargeDeviceCount);
    const chargeBudgets = getChargeBudgets(activeChargeDevices, chargeBudgetTotal);
    if (chargeEligibleDevices.length > 0) {
      adapter.log.debug(
        `${LOG} AC charge: shortTermGridAvgW=${shortTermGridAvgW.toFixed(1)} surplusFor=${Math.round(surplusDurationMs / 1e3)}s hasGridSurplus=${hasGridSurplus} chargeOngoing=${isChargeOngoing} batteryFeedIn=${batteryFeedIn} measuredChargePower=${measuredTotalChargePower} commandedChargePower=${commandedChargePower} gridWithoutChargeAvg=${shortTermGridWithoutChargeW.toFixed(1)} step=${isGridWithoutChargeStep} held=${isChargeHeld} feedForward=${chargeFeedForward.toFixed(1)} chargeError=${chargeError.toFixed(1)} chargeBudgetTotal=${chargeBudgetTotal.toFixed(1)} frozen=${isChargeBudgetFrozen} activeChargeDevices=${activeChargeDevices.map((device) => {
          var _a2;
          return `${deviceLabel(device)}:${Math.round((_a2 = chargeBudgets.get(deviceId(device))) != null ? _a2 : 0)}W`;
        }).join(",") || "-"}`
      );
    }
    for (const device of otherDevices) {
      const state = getDeviceState(device);
      if (!state.enabled) {
        continue;
      }
      if (state.forceAcCharging && state.soc < 100) {
        state.newLimit = -state.chargeMaxLimit;
      } else if (canSurplusCharge(device) && state.soc < 100) {
        let perDeviceBudget = isChargeBudgetFrozen ? Math.max(0, -state.currentLimit) : Math.round((_b = chargeBudgets.get(deviceId(device))) != null ? _b : 0);
        if (perDeviceBudget <= CHARGE_DEAD_ZONE_MAX_W || perDeviceBudget < getMinLimit(device)) {
          perDeviceBudget = 0;
        }
        if (perDeviceBudget > 0) {
          state.newLimit = -perDeviceBudget;
        } else if (state.currentLimit >= getMinLimit(device) && canFeedIn(state)) {
          state.newLimit = getMinLimit(device);
          piAdjustedHomeUsage -= getMinLimit(device);
        } else {
          state.newLimit = chargeKeepAliveOrZero(device, state);
          if (state.newLimit < 0) {
            piAdjustedHomeUsage += Math.min(-state.newLimit, getEffectiveChargePower(state));
          }
        }
      } else if (state.currentLimit >= getMinLimit(device) && canFeedIn(state)) {
        state.newLimit = getMinLimit(device);
        piAdjustedHomeUsage -= getMinLimit(device);
      } else {
        state.newLimit = 0;
      }
    }
    adjustableInputDevices.forEach((device) => {
      const state = getDeviceState(device);
      state.isAtCapacity = false;
      const minLimit = getMinLimit(device);
      let baseLimit = minLimit;
      if ((device.isAcOnly || state.acChargingAllowed) && state.currentLimit < 0) {
        baseLimit = chargeKeepAliveOrZero(device, state);
      } else if ((device.isAcOnly || device !== devices[0] || isChargeOngoing) && state.currentLimit < minLimit) {
        baseLimit = 0;
      }
      if (state.maxLimit <= 0 || !state.share) {
        state.newLimit = isFeedInBlocked(state) ? Math.min(baseLimit, 0) : baseLimit;
        return;
      }
      const solar = state.solarInputPower;
      const calculatedLimit = Math.floor(piAdjustedHomeUsage * state.share);
      state.newLimit = state.soc >= 99 && solar > 0 && !device.isAcOnly ? Math.max(calculatedLimit, solar) : calculatedLimit;
      if (!device.isAcOnly && state.soc === 99 && solar > 40) {
        state.newLimit = Math.max(100, state.newLimit);
      }
      state.newLimit = state.newLimit < minLimit ? baseLimit : state.newLimit;
      if (state.newLimit > state.maxLimit) {
        unmetDemand += state.newLimit - state.maxLimit;
        state.isAtCapacity = true;
      }
    });
    const fullSocDevices = adjustableInputDevices.filter(
      (device) => getDeviceState(device).soc >= 99 && !device.isAcOnly
    );
    if (fullSocDevices.length > 0) {
      let totalExtraPower = 0;
      fullSocDevices.forEach((device) => {
        const state = getDeviceState(device);
        const calculatedShare = Math.floor(piAdjustedHomeUsage * state.share);
        const extra = state.newLimit - Math.max(calculatedShare, 0);
        if (extra > 0) {
          totalExtraPower += extra;
        }
      });
      if (totalExtraPower > 0) {
        const reducibleDevices = adjustableInputDevices.filter(
          (device) => device.isAcOnly && getDeviceState(device).share > 0
        );
        const totalReducibleShare = reducibleDevices.reduce((sum, device) => sum + getDeviceState(device).share, 0);
        if (totalReducibleShare > 0) {
          reducibleDevices.forEach((device) => {
            const state = getDeviceState(device);
            const reduction = Math.round(totalExtraPower * (state.share / totalReducibleShare));
            const minNewLimit = state.soc === 99 && solarInput > 40 ? 100 : getMinLimit(device);
            state.newLimit = Math.max(minNewLimit, state.newLimit - reduction);
          });
        }
      }
    }
    const availableDevices = adjustableInputDevices.filter((device) => {
      const state = getDeviceState(device);
      return !state.isAtCapacity && !isFeedInBlocked(state) && state.newLimit < state.maxLimit;
    });
    if (availableDevices.length > 0 && unmetDemand > 0) {
      availableDevices.forEach((device) => {
        getDeviceState(device).newLimit += unmetDemand / availableDevices.length;
      });
    }
    adjustableInputDevices.forEach((device) => {
      const state = getDeviceState(device);
      state.newLimit = Math.min(state.newLimit, state.maxLimit);
    });
    const assignedFeedIn = adjustableInputDevices.reduce(
      (sum, device) => sum + Math.max(getDeviceState(device).newLimit, 0),
      0
    );
    const excessFeedIn = assignedFeedIn - Math.max(piAdjustedHomeUsage, 0);
    if (excessFeedIn > 0) {
      const reducibleDevices = adjustableInputDevices.filter((device) => {
        const state = getDeviceState(device);
        return !fullSocDevices.includes(device) && state.newLimit > getMinLimit(device);
      });
      const totalHeadroom = reducibleDevices.reduce(
        (sum, device) => sum + getDeviceState(device).newLimit - getMinLimit(device),
        0
      );
      if (totalHeadroom > 0) {
        const reductionFactor = Math.min(1, excessFeedIn / totalHeadroom);
        reducibleDevices.forEach((device) => {
          const state = getDeviceState(device);
          state.newLimit -= (state.newLimit - getMinLimit(device)) * reductionFactor;
        });
      }
    }
    adapter.log.debug(
      `${LOG} Allocation: piAdjustedHomeUsage=${piAdjustedHomeUsage.toFixed(1)} excessFeedIn=${excessFeedIn.toFixed(1)} inputDevices=${inputDevices.map((device) => `${deviceLabel(device)}:${Math.round(getDeviceState(device).newLimit)}`).join(",") || "-"}`
    );
    const globalWakingDelayMs = devices.reduce((max, device) => {
      const state = getDeviceState(device);
      if (state.wakingUntilMs > now) {
        return Math.max(max, state.wakingUntilMs - now);
      }
      if (state.currentLimit === 0 && state.newLimit > 0) {
        return Math.max(max, WAKE_UP_MS);
      }
      return max;
    }, 0);
    const leadDevice = inputDevices.includes(devices[0]) ? devices[0] : void 0;
    const getDeviceTask = (device, state, isChargeBlocked) => {
      const minLimit = getMinLimit(device);
      if (isChargeBlocked) {
        return state.evccCharging ? "evccWaitingToCharge" : "chargeBlocked";
      }
      if (state.newLimit > 0) {
        if (state.newLimit === minLimit) {
          return "standby";
        }
        return state.evccDischargeLocked ? "evccSolarOnly" : "feedIn";
      }
      if (state.newLimit < 0) {
        if (state.forceAcCharging) {
          return state.evccCharging ? "evccCharging" : "forceCharging";
        }
        return state.newLimit === -minLimit ? "chargeKeepAlive" : "surplusCharging";
      }
      if (state.isCalibrating) {
        return "calibrating";
      }
      if (state.soc >= 100) {
        return "full";
      }
      if (canSurplusCharge(device) && !state.forceAcCharging && otherDevices.includes(device)) {
        return "waitingForSurplus";
      }
      if (state.evccSurplusLocked && (device.isAcOnly || state.acChargingAllowed)) {
        return "evccSurplusLocked";
      }
      if (isAtMinSoc(state)) {
        return "atMinSoc";
      }
      if (state.maxLimit <= 0 && state.disableDischarge) {
        return state.evccDischargeLocked ? "evccDischargeLocked" : "dischargeDisabled";
      }
      if (state.maxLimit <= 0) {
        return "noOutputHeadroom";
      }
      return "idle";
    };
    for (const device of devices) {
      const id = deviceId(device);
      const state = getDeviceState(device);
      if (!state.enabled) {
        await publishDeviceStatus(adapter, device, import_deviceStatus.DEVICE_STATUS_DEVICE_DISABLED);
        continue;
      }
      if (wakingInputDevices.includes(device)) {
        await publishDeviceTask(adapter, device, getDeviceTask(device, state, false), device === leadDevice);
        continue;
      }
      let isChargeBlocked = false;
      state.newLimit = Math.round(clamp(state.newLimit, -state.chargeMaxLimit, state.maxLimit));
      const minLimit = getMinLimit(device);
      if (state.newLimit > 0 && state.currentLimit > minLimit && state.newLimit !== minLimit) {
        const previousLimit = state.currentLimit;
        const proposedSign = Math.sign(state.newLimit - previousLimit);
        const isReversal = state.lastFeedInDeltaSign != null && state.lastFeedInDeltaSign !== 0 && proposedSign !== 0 && proposedSign !== state.lastFeedInDeltaSign;
        if (isReversal) {
          state.newLimit = clamp(
            state.newLimit,
            previousLimit - MAX_FEED_IN_STEP_W,
            previousLimit + MAX_FEED_IN_STEP_W
          );
        }
        state.lastFeedInDeltaSign = Math.sign(state.newLimit - previousLimit);
      }
      if (state.newLimit < 0 && state.currentLimit >= 0) {
        const msSinceChargingStopped = state.chargingStoppedMs != null ? now - state.chargingStoppedMs : Number.MAX_SAFE_INTEGER;
        const msSinceDischargingStopped = state.dischargingStoppedMs != null ? now - state.dischargingStoppedMs : Number.MAX_SAFE_INTEGER;
        const msSinceIdle = Math.min(msSinceChargingStopped, msSinceDischargingStopped);
        if (state.currentLimit > 0 || msSinceIdle < minIdleBeforeChargeMs) {
          adapter.log.debug(
            `${LOG} '${deviceLabel(device)}' charge requested (${state.newLimit}W) but blocked: currentLimit=${state.currentLimit} msSinceChargingStopped=${msSinceChargingStopped} msSinceDischargingStopped=${msSinceDischargingStopped}`
          );
          state.newLimit = 0;
          isChargeBlocked = true;
        }
      }
      if (state.currentLimit < 0 && state.newLimit < 0 && state.newLimit !== -minLimit && state.currentLimit !== -minLimit && !state.forceAcCharging && Math.abs(state.newLimit - state.currentLimit) < Math.max(CHARGE_LIMIT_DEADBAND_W, -state.currentLimit * CHARGE_LIMIT_DEADBAND_RATIO)) {
        state.newLimit = state.currentLimit;
      }
      await publishDeviceTask(adapter, device, getDeviceTask(device, state, isChargeBlocked), device === leadDevice);
      if (state.newLimit === state.currentLimit) {
        continue;
      }
      const autoModelState = await adapter.getStateAsync(`${id}.autoModel`);
      const autoModelLastChangeMs = (autoModelState == null ? void 0 : autoModelState.lc) ? now - autoModelState.lc : Number.MAX_SAFE_INTEGER;
      const settleDelayMs = Math.max(0, AUTO_MODEL_SETTLE_MS - autoModelLastChangeMs);
      if (settleDelayMs > 0) {
        state.wakingUntilMs = now + settleDelayMs;
        adapter.log.debug(`${LOG} autoModel change detected for '${device.deviceKey}', waiting ${settleDelayMs}ms`);
      }
      const standbyDelayMs = state.newLimit === minLimit ? Math.max(settleDelayMs, globalWakingDelayMs) : settleDelayMs;
      if (generation !== automationGeneration) {
        return;
      }
      if (!state.enabled) {
        continue;
      }
      if (state.pendingTimeout) {
        adapter.clearTimeout(state.pendingTimeout);
      }
      const newLimit = state.newLimit;
      state.pendingTimeout = adapter.setTimeout(() => {
        state.pendingTimeout = void 0;
        if (generation !== automationGeneration || !state.enabled) {
          return;
        }
        const wasZero = state.currentLimit === 0;
        trackLimitTransition(state, state.currentLimit, newLimit, Date.now());
        state.currentLimit = newLimit;
        void sendDeviceLimit(device, state, newLimit);
        if (wasZero && state.currentLimit > 0) {
          state.wakingUntilMs = Date.now() + WAKE_UP_MS;
          adapter.log.debug(
            `${LOG} Device '${device.deviceKey}' starting up from standby, waiting ${WAKE_UP_MS / 1e3}s`
          );
        }
      }, standbyDelayMs);
    }
  } finally {
    isRunning = false;
  }
};
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  checkAutomationCurrentLimit,
  checkGridMeter,
  noteGridMeterMessage,
  refreshAutomationStatuses,
  resetAdapterAutomationController,
  runZeroFeedInAutomation,
  sortAutomationDevices,
  stopAdapterAutomation,
  stopDeviceAutomation,
  updateAutomationDeviceMetrics
});
//# sourceMappingURL=adapterAutomation.js.map
