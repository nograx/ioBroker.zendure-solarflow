"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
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
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var ZenIobDevice_exports = {};
__export(ZenIobDevice_exports, {
  ZenIobDevice: () => ZenIobDevice
});
module.exports = __toCommonJS(ZenIobDevice_exports);
var import_node_crypto = require("node:crypto");
var import_constants = require("../../constants/sensorStates/constants");
var import_createCalculationStates = require("../../helpers/createCalculationStates");
var import_timeHelper = require("../../helpers/timeHelper");
var import_mqttSharedService = require("../../services/mqtt/mqttSharedService");
var import_enums = require("../../helpers/enums");
var import_axios = __toESM(require("axios"));
var import_processDeviceProperties = require("../../helpers/processDeviceProperties");
var import_allStates = require("../../constants/sensorStates/allStates");
var import_node_schedule = require("node-schedule");
var import_deviceStatus = require("../../services/adapterAutomation/deviceStatus");
var import_zenSdkHttp = require("../../services/zenSdkHttp");
var import_zenSdkRequestScheduler = require("../../helpers/zenSdkRequestScheduler");
var import_deviceSummary = require("../../services/deviceSummary");
const zenSdkPollingSettingsStates = [
  {
    title: "zenSDKPollingEnabled",
    nameDe: "zenSDK Abfrage aktiviert",
    nameEn: "zenSDK polling enabled",
    type: "boolean",
    role: "switch.enable",
    read: true,
    write: true,
    def: true
  },
  {
    title: "zenSDKPollingInverval",
    nameDe: "zenSDK Abfrageintervall",
    nameEn: "zenSDK polling interval",
    type: "number",
    role: "level.interval",
    read: true,
    write: true,
    min: 1,
    max: 30,
    unit: "s",
    def: 5
  }
];
class ZenIobDevice {
  zenIobDeviceDetails;
  adapter;
  deviceConnectionMode = void 0;
  /** productKey / deviceKey of the device's state tree ('<productKey>.<deviceKey>.*'). */
  productKey;
  deviceKey;
  /**
   * productKey / deviceKey used for MQTT topics and payloads, as known to the Zendure cloud. Usually identical to
   * productKey / deviceKey, but differs for a device that was first created via mDNS (placeholder productKey,
   * serial number as deviceKey) and appeared in the cloud device list later: it keeps its existing state tree.
   */
  mqttProductKey;
  mqttDeviceKey;
  snNumber = void 0;
  productName;
  deviceName;
  ipAddress = void 0;
  messageId = 0;
  batteries = [];
  iotTopic = void 0;
  functionTopic = void 0;
  password = "";
  isZenSdkSupported;
  // No initializer - let derived classes set this
  maxInputLimit = 0;
  maxOutputLimit = 0;
  // Battery pack low voltage thresholds (sum of cells), for a 48V system. Devices with a different
  // pack voltage (e.g. the 24V Mix 3000/4000) must override these with scaled values.
  lowVoltageThreshold = 46.1;
  lowVoltageRecoveryThreshold = 47.5;
  controlStates = [];
  /** Whether this device reports battery packData (false for read-only devices like the Smart Meter 3CT/D0). */
  hasPackData = true;
  /** Whether this device is an AC-only unit (no solar input), e.g. the Solarflow AC+/AC models. */
  isAcOnly = false;
  /** Whether this device can by charge through AC */
  canChargeByAc = false;
  /** Whether minSoc, socSet and inverseMaxPower are sent again ~10s after HEMS mode was initialized. */
  resendSettingsAfterHemsInit = false;
  /**
   * Whether acMode may be reset to 0 when HEMS control is initialized (see sendHemsEpSetpoint). Via zenSDK, acMode
   * is never reset to 0 (see ZenSdkIobDevice.setDeviceAutomationInOutLimit).
   */
  resetAcModeToZero = true;
  zenSdkErrorCount = 0;
  zenSdkPausedUntil = 0;
  static ZEN_SDK_MAX_ERROR_LOGS = 5;
  /** Lowest value the 'control.chargeMaxLimit' state accepts (W), capped at the device's maxInputLimit. */
  static CHARGE_MAX_LIMIT_MIN_W = 100;
  static ZEN_SDK_PAUSE_DURATION_MS = 10 * 60 * 1e3;
  /** State of the zenSDK connect attempts triggered by mDNS discovery (see connectViaMdns). */
  mdnsConnectInProgress = false;
  mdnsConnectNotBefore = 0;
  mdnsConnectRetryDelayMs = 0;
  static MDNS_CONNECT_MIN_RETRY_DELAY_MS = 30 * 1e3;
  static MDNS_CONNECT_MAX_RETRY_DELAY_MS = 30 * 60 * 1e3;
  /** Per-device zenSDK polling job, scheduled with the interval configured in 'settings.ZenSDKPollingInverval'. */
  zenSdkPollingJob;
  zenSdkPollingIntervalSeconds;
  /** Sends commands and queries of zenSDK one after another, with a quiet time after each command. */
  zenSdkScheduler = new import_zenSdkRequestScheduler.ZenSdkRequestScheduler(
    (signal) => this.fetchZenSdkProperties(signal),
    {
      now: () => Date.now(),
      setTimer: (callback, ms) => this.adapter.setTimeout(callback, ms),
      clearTimer: (handle) => this.adapter.clearTimeout(handle)
    },
    // No query after a command if the polling is disabled for this device
    () => this.zenSdkPollingJob !== void 0
  );
  /** Last value written to 'adapterAutomation.suggestedInverseMaxPower', used as ramp start point. */
  rampedInverseMaxPower;
  rampedInverseMaxPowerTimestamp;
  /** Ramp rates (W/s) for suggestedInverseMaxPower; going down is faster than going up. */
  static SUGGESTED_RAMP_DOWN_W_PER_S = 15;
  static SUGGESTED_RAMP_UP_W_PER_S = 5;
  /** Upper bound for the elapsed time used in one ramp step, so a long gap between packData doesn't cause a jump. */
  static SUGGESTED_RAMP_MAX_STEP_SECONDS = 60;
  /** Hysteresis applied before stepping up a tier, so voltage recovering under reduced load doesn't flap the limit. */
  static SUGGESTED_VOLTAGE_HYSTERESIS = 0.03;
  static SUGGESTED_SOC_HYSTERESIS = 2;
  /** At or below this cell voltage the suggestion drops immediately instead of ramping down. */
  static SUGGESTED_CRITICAL_VOLTAGE = 3.1;
  constructor(_adapter, _productKey, _deviceKey, _productName, _deviceName, isZenSdkSupported, _zenIobDeviceDetails) {
    this.zenIobDeviceDetails = _zenIobDeviceDetails;
    this.adapter = _adapter;
    this.productKey = _productKey;
    this.deviceKey = _deviceKey;
    this.mqttProductKey = (_zenIobDeviceDetails == null ? void 0 : _zenIobDeviceDetails.productKey) || _productKey;
    this.mqttDeviceKey = (_zenIobDeviceDetails == null ? void 0 : _zenIobDeviceDetails.deviceKey) || _deviceKey;
    this.deviceName = _deviceName;
    this.productName = _productName;
    this.isZenSdkSupported = isZenSdkSupported;
    this.iotTopic = `iot/${this.mqttProductKey}/${this.mqttDeviceKey}/properties/write`;
    this.functionTopic = `iot/${this.mqttProductKey}/${this.mqttDeviceKey}/function/invoke`;
    this.createSolarFlowStates();
    if (_zenIobDeviceDetails) {
      this.updateSolarFlowStatesFromDeviceDetails(_zenIobDeviceDetails);
    }
    this.password = (0, import_node_crypto.createHash)("md5").update(this.mqttDeviceKey, "utf8").digest("hex").toUpperCase().substring(8, 24);
    this.adapter.log.debug(
      `[ZenIobDevice] useZenSDK for device ${this.deviceKey}: Supported=${this.isZenSdkSupported} Config=${this.adapter.config.useZenSDK}`
    );
    if (this.adapter.config.useZenSDK && this.isZenSdkSupported) {
      this.getZenSdkProperties().then((success) => {
        if (success) {
          this.deviceConnectionMode = import_enums.DeviceConnectionMode.zenSDK;
          this.updateSolarFlowState("connectionMode", "zenSDK");
          this.updateSolarFlowState("wifiState", 1);
        } else {
          this.updateSolarFlowState("wifiState", 0);
        }
      }).catch(() => {
        this.updateSolarFlowState("wifiState", 0);
        this.setupMqttConnection();
      });
    } else {
      this.setupMqttConnection();
    }
  }
  setupMqttConnection() {
    this.subscribeReportTopic();
    this.subscribeIotTopic();
    this.adapter.setTimeout(() => {
      this.triggerFullTelemetryUpdate();
    }, 5e3);
  }
  async updateSolarFlowStatesFromDeviceDetails(zenIobDeviceDetails) {
    var _a;
    if (zenIobDeviceDetails == null ? void 0 : zenIobDeviceDetails.online) {
      this.updateSolarFlowState("wifiState", 1);
    } else if ((zenIobDeviceDetails == null ? void 0 : zenIobDeviceDetails.online) == false) {
      this.updateSolarFlowState("wifiState", 0);
    }
    if (zenIobDeviceDetails.productModel) {
      this.updateSolarFlowState("productName", zenIobDeviceDetails.productModel);
    }
    if (zenIobDeviceDetails.ip) {
      this.ipAddress = zenIobDeviceDetails.ip;
      this.updateSolarFlowState("ip", zenIobDeviceDetails.ip);
    }
    if (zenIobDeviceDetails.snNumber) {
      this.snNumber = zenIobDeviceDetails.snNumber;
      this.updateSolarFlowState("snNumber", zenIobDeviceDetails.snNumber);
    }
    if (zenIobDeviceDetails.deviceName) {
      this.updateSolarFlowState("name", zenIobDeviceDetails.deviceName);
    }
    if (zenIobDeviceDetails.protocol == "mqtt" && zenIobDeviceDetails.server && zenIobDeviceDetails.port) {
      await ((_a = this.adapter) == null ? void 0 : _a.extendObject(`${this.productKey}.${this.deviceKey}.mqttServer`, {
        type: "state",
        common: {
          name: {
            de: "MQTT Server",
            en: "MQTT Server"
          },
          type: "string",
          desc: "MQTT Server",
          role: "value",
          read: true,
          write: false,
          unit: "",
          states: {}
        },
        native: {}
      }));
      this.updateSolarFlowState("mqttServer", `${zenIobDeviceDetails.server}:${zenIobDeviceDetails.port}`);
    }
  }
  async createSolarFlowStates() {
    var _a, _b, _c, _d, _e, _f, _g, _h, _i, _j, _k, _l, _m, _n, _o, _p, _q, _r, _s, _t, _u, _v, _w, _x, _y, _z, _A, _B, _C, _D, _E, _F;
    const productKey = this.productKey.replace(this.adapter.FORBIDDEN_CHARS, "");
    const deviceKey = this.deviceKey.replace(this.adapter.FORBIDDEN_CHARS, "");
    this.adapter.log.debug(
      `[createSolarFlowStates] Creating or updating SolarFlow states for ${this.productName} (${productKey}/${deviceKey}) and name '${this.deviceName}'.`
    );
    await ((_a = this.adapter) == null ? void 0 : _a.extendObject(productKey, {
      type: "device",
      common: {
        name: {
          de: `${this.productName} (${productKey})`,
          en: `${this.productName} (${productKey})`
        }
      },
      native: {}
    }));
    await ((_b = this.adapter) == null ? void 0 : _b.extendObject(`${productKey}.${deviceKey}`, {
      type: "channel",
      common: {
        name: {
          de: `${this.deviceName} (${deviceKey})`,
          en: `${this.deviceName} (${deviceKey})`
        }
      },
      native: {}
    }));
    const lastUpdateState = import_allStates.allStates.lastUpdate;
    await ((_c = this.adapter) == null ? void 0 : _c.extendObject(`${productKey}.${deviceKey}.lastUpdate`, {
      type: "state",
      common: {
        name: {
          de: lastUpdateState.nameDe,
          en: lastUpdateState.nameEn
        },
        type: lastUpdateState.type,
        desc: lastUpdateState.title,
        role: lastUpdateState.role,
        read: true,
        write: false,
        unit: lastUpdateState.unit
      },
      native: {}
    }));
    if (this.hasPackData) {
      await ((_d = this.adapter) == null ? void 0 : _d.extendObject(`${productKey}.${deviceKey}.packData`, {
        type: "channel",
        common: {
          name: {
            de: "Batterie Packs",
            en: "Battery packs"
          }
        },
        native: {}
      }));
    }
    if (this.controlStates.length > 0) {
      await ((_e = this.adapter) == null ? void 0 : _e.extendObject(`${productKey}.${deviceKey}.control`, {
        type: "channel",
        common: {
          name: {
            de: `Steuerung f\xFCr Ger\xE4t ${deviceKey}`,
            en: `Control for device ${deviceKey}`
          }
        },
        native: {}
      }));
      this.getAllControlStates().forEach(async (state) => {
        var _a2, _b2, _c2, _d2;
        const stateId = `${productKey}.${deviceKey}.control.${state.title}`;
        await ((_a2 = this.adapter) == null ? void 0 : _a2.extendObject(stateId, {
          type: "state",
          common: {
            name: {
              de: state.nameDe,
              en: state.nameEn
            },
            type: state.type,
            desc: state.title,
            role: state.role,
            read: true,
            write: true,
            unit: state.unit,
            states: state.states,
            def: state.def
          },
          native: {}
        }));
        if (state.def !== void 0) {
          const current = await ((_b2 = this.adapter) == null ? void 0 : _b2.getStateAsync(stateId));
          if (!current || current.val === null || current.val === void 0) {
            await ((_c2 = this.adapter) == null ? void 0 : _c2.setState(stateId, state.def, true));
          }
        }
        (_d2 = this.adapter) == null ? void 0 : _d2.subscribeStates(`${productKey}.${deviceKey}.control.${state.title}`);
      });
      if (this.adapter.config.enableAutomation) {
        await ((_f = this.adapter) == null ? void 0 : _f.extendObject(`${productKey}.${deviceKey}.adapterAutomation`, {
          type: "channel",
          common: {
            name: {
              de: `Automatisierung f\xFCr Ger\xE4t ${deviceKey}`,
              en: `Automation for device ${deviceKey}`
            }
          },
          native: {}
        }));
        await ((_g = this.adapter) == null ? void 0 : _g.extendObject(`${productKey}.${deviceKey}.adapterAutomation.suggestedInverseMaxPower`, {
          type: "state",
          common: {
            name: {
              de: "Empfohlene maximale Ausgangsleistung",
              en: "Suggested maximum inverter output power"
            },
            type: "number",
            desc: "suggestedInverseMaxPower",
            role: "value.power",
            read: true,
            write: false,
            unit: "W"
          },
          native: {}
        }));
        await ((_h = this.adapter) == null ? void 0 : _h.extendObject(`${productKey}.${deviceKey}.adapterAutomation.suggestedInverseMaxPowerInfo`, {
          type: "state",
          common: {
            name: {
              de: "Begr\xFCndung f\xFCr empfohlene maximale Ausgangsleistung",
              en: "Reason for the suggested maximum inverter output power"
            },
            type: "string",
            desc: "suggestedInverseMaxPowerInfo",
            role: "text",
            read: true,
            write: false
          },
          native: {}
        }));
        await ((_i = this.adapter) == null ? void 0 : _i.extendObject(`${productKey}.${deviceKey}.adapterAutomation.status`, {
          type: "state",
          common: {
            name: {
              de: "Aktuelle Aufgabe des Ger\xE4ts",
              en: "Current task of the device"
            },
            type: "number",
            desc: "status",
            role: "value",
            states: await (0, import_deviceStatus.getDeviceStatusStates)(this.adapter),
            read: true,
            write: false
          },
          native: {}
        }));
        const automationEnabledStateId = `${productKey}.${deviceKey}.adapterAutomation.automationEnabled`;
        await ((_j = this.adapter) == null ? void 0 : _j.extendObject(automationEnabledStateId, {
          type: "state",
          common: {
            name: {
              de: "Automatisierung f\xFCr dieses Ger\xE4t aktiv",
              en: "Automation enabled for this device"
            },
            type: "boolean",
            desc: "automationEnabled",
            role: "switch.enable",
            read: true,
            write: true,
            def: false
          },
          native: {}
        }));
        const currentAutomationEnabled = await ((_k = this.adapter) == null ? void 0 : _k.getStateAsync(automationEnabledStateId));
        if ((currentAutomationEnabled == null ? void 0 : currentAutomationEnabled.val) == null) {
          await ((_l = this.adapter) == null ? void 0 : _l.setState(automationEnabledStateId, false, true));
        }
        (_m = this.adapter) == null ? void 0 : _m.subscribeStates(automationEnabledStateId);
        const forceAcChargingStateId = `${productKey}.${deviceKey}.adapterAutomation.forceAcCharging`;
        await ((_n = this.adapter) == null ? void 0 : _n.extendObject(forceAcChargingStateId, {
          type: "state",
          common: {
            name: {
              de: "Laden mit maximaler Ladeleistung erzwingen",
              en: "Force charging at maximum charge power"
            },
            type: "boolean",
            desc: "forceAcCharging",
            role: "switch",
            read: true,
            write: true,
            def: false
          },
          native: {}
        }));
        const currentForceAcCharging = await ((_o = this.adapter) == null ? void 0 : _o.getStateAsync(forceAcChargingStateId));
        if ((currentForceAcCharging == null ? void 0 : currentForceAcCharging.val) == null) {
          await ((_p = this.adapter) == null ? void 0 : _p.setState(forceAcChargingStateId, false, true));
        }
        if (!this.isAcOnly) {
          const feedInSolarOnlyStateId = `${productKey}.${deviceKey}.adapterAutomation.feedInSolarOnly`;
          await ((_q = this.adapter) == null ? void 0 : _q.extendObject(feedInSolarOnlyStateId, {
            type: "state",
            common: {
              name: {
                de: "Nur aktuelle Solarleistung einspeisen (Akku nicht entladen)",
                en: "Feed in current solar input only (don't discharge battery)"
              },
              type: "boolean",
              desc: "Only applies while solar input is above 50 W - at or below 50 W (e.g. at night) the battery may be used for feed-in as usual",
              role: "switch",
              read: true,
              write: true,
              def: false
            },
            native: {}
          }));
          const currentFeedInSolarOnly = await ((_r = this.adapter) == null ? void 0 : _r.getStateAsync(feedInSolarOnlyStateId));
          if ((currentFeedInSolarOnly == null ? void 0 : currentFeedInSolarOnly.val) == null) {
            await ((_s = this.adapter) == null ? void 0 : _s.setState(feedInSolarOnlyStateId, false, true));
          }
        }
        const disableDischargeStateId = `${productKey}.${deviceKey}.adapterAutomation.disableDischarge`;
        await ((_t = this.adapter) == null ? void 0 : _t.extendObject(disableDischargeStateId, {
          type: "state",
          common: {
            name: {
              de: "Akku nicht entladen (nur Solarleistung einspeisen, sonst keine Einspeisung)",
              en: "Don't discharge battery (feed in solar input only, otherwise no feed-in)"
            },
            type: "boolean",
            desc: "Feeds in at most the current solar input while it is above 50 W, and nothing at or below 50 W (e.g. at night). Charging is still possible",
            role: "switch",
            read: true,
            write: true,
            def: false
          },
          native: {}
        }));
        const currentDisableDischarge = await ((_u = this.adapter) == null ? void 0 : _u.getStateAsync(disableDischargeStateId));
        if ((currentDisableDischarge == null ? void 0 : currentDisableDischarge.val) == null) {
          await ((_v = this.adapter) == null ? void 0 : _v.setState(disableDischargeStateId, false, true));
        }
        if (this.canChargeByAc && !this.isAcOnly) {
          const acChargingAllowedStateId = `${productKey}.${deviceKey}.adapterAutomation.acChargingAllowed`;
          await ((_w = this.adapter) == null ? void 0 : _w.extendObject(acChargingAllowedStateId, {
            type: "state",
            common: {
              name: {
                de: "Laden mit Netz\xFCberschuss erlauben (wie AC-Ger\xE4te)",
                en: "Allow charging from grid surplus (like AC-only devices)"
              },
              type: "boolean",
              desc: "acChargingAllowed",
              role: "switch",
              read: true,
              write: true,
              def: false
            },
            native: {}
          }));
          const currentAcChargingAllowed = await ((_x = this.adapter) == null ? void 0 : _x.getStateAsync(acChargingAllowedStateId));
          if ((currentAcChargingAllowed == null ? void 0 : currentAcChargingAllowed.val) == null) {
            await ((_y = this.adapter) == null ? void 0 : _y.setState(acChargingAllowedStateId, false, true));
          }
        }
        if (this.isAcOnly) {
          const disableAcChargingStateId = `${productKey}.${deviceKey}.adapterAutomation.disableAcCharging`;
          await ((_z = this.adapter) == null ? void 0 : _z.extendObject(disableAcChargingStateId, {
            type: "state",
            common: {
              name: {
                de: "Laden \xFCber AC deaktivieren",
                en: "Disable AC charging"
              },
              type: "boolean",
              desc: "disableAcCharging",
              role: "switch",
              read: true,
              write: true,
              def: false
            },
            native: {}
          }));
          const currentDisableAcCharging = await ((_A = this.adapter) == null ? void 0 : _A.getStateAsync(disableAcChargingStateId));
          if ((currentDisableAcCharging == null ? void 0 : currentDisableAcCharging.val) == null) {
            await ((_B = this.adapter) == null ? void 0 : _B.setState(disableAcChargingStateId, false, true));
          }
        }
        await ((_C = this.adapter) == null ? void 0 : _C.extendObject(`${productKey}.${deviceKey}.adapterAutomation.lastCalibration`, {
          type: "state",
          common: {
            name: {
              de: "Letzte Kalibrierung (100% SOC erreicht)",
              en: "Last calibration (reached 100% SOC)"
            },
            type: "number",
            desc: "lastCalibration",
            role: "date",
            read: true,
            write: false
          },
          native: {}
        }));
        await ((_D = this.adapter) == null ? void 0 : _D.extendObject(`${productKey}.${deviceKey}.adapterAutomation.timeSinceLastCalibration`, {
          type: "state",
          common: {
            name: {
              de: "Zeit seit der letzten Kalibrierung",
              en: "Time since last calibration"
            },
            type: "string",
            desc: "Days and hours since lastCalibration, e.g. '3d 5h'",
            role: "text",
            read: true,
            write: false
          },
          native: {}
        }));
        await this.updateTimeSinceLastCalibration();
      }
    }
    if (this.isZenSdkSupported) {
      await ((_E = this.adapter) == null ? void 0 : _E.extendObject(`${productKey}.${deviceKey}.settings`, {
        type: "channel",
        common: {
          name: {
            de: `ioBroker Einstellungen f\xFCr Ger\xE4t ${deviceKey}`,
            en: `ioBroker settings for device ${deviceKey}`
          }
        },
        native: {}
      }));
      zenSdkPollingSettingsStates.forEach(async (state) => {
        var _a2, _b2, _c2, _d2;
        const stateId = `${productKey}.${deviceKey}.settings.${state.title}`;
        await ((_a2 = this.adapter) == null ? void 0 : _a2.extendObject(stateId, {
          type: "state",
          common: {
            name: {
              de: state.nameDe,
              en: state.nameEn
            },
            type: state.type,
            desc: state.title,
            role: state.role,
            read: true,
            write: true,
            unit: state.unit,
            min: state.min,
            max: state.max,
            def: state.def
          },
          native: {}
        }));
        if (state.def !== void 0) {
          const current = await ((_b2 = this.adapter) == null ? void 0 : _b2.getStateAsync(stateId));
          if (!current || current.val === null || current.val === void 0) {
            await ((_c2 = this.adapter) == null ? void 0 : _c2.setState(stateId, state.def, true));
          }
        }
        (_d2 = this.adapter) == null ? void 0 : _d2.subscribeStates(stateId);
      });
      await this.syncZenSdkPollingSchedule();
    }
    if (this.adapter.config.useCalculation) {
      await ((_F = this.adapter) == null ? void 0 : _F.extendObject(`${productKey}.${deviceKey}.calculations`, {
        type: "channel",
        common: {
          name: {
            de: `Berechnungen f\xFCr Ger\xE4t ${deviceKey}`,
            en: `Calculations for Device ${deviceKey}`
          }
        },
        native: {}
      }));
      await (0, import_createCalculationStates.createCalculationStates)(this.adapter, productKey, deviceKey);
    }
  }
  /**
   * Queries the current values of the device via zenSDK. Waits for the quiet time after a command, see
   * ZenSdkRequestScheduler.
   *
   * @returns whether the device answered
   */
  getZenSdkProperties() {
    return this.zenSdkScheduler.requestPoll();
  }
  fetchZenSdkProperties(signal) {
    if (Date.now() < this.zenSdkPausedUntil) {
      this.adapter.log.debug(
        `[getZenSdkProperties] Skipping poll for device ${this.deviceKey}, paused until ${new Date(
          this.zenSdkPausedUntil
        ).toString()} after repeated errors!`
      );
      return Promise.resolve(false);
    }
    if (this.ipAddress) {
      const headers = {
        "Content-Type": "application/json"
      };
      const config = {
        headers,
        timeout: 4e3,
        httpAgent: import_zenSdkHttp.zenSdkHttpAgent,
        // Aborted when a command is sent to the device
        signal
      };
      return import_axios.default.get(`http://${this.ipAddress}/properties/report`, config).then(async (response) => {
        var _a;
        const data = await response.data;
        this.zenSdkErrorCount = 0;
        const {
          properties,
          packData,
          timestamp,
          messageId,
          deviceId,
          sn,
          success,
          output,
          isHA,
          ...directProperties
        } = data;
        const propertiesToProcess = { ...properties != null ? properties : {}, ...directProperties };
        if (Object.keys(propertiesToProcess).length > 0) {
          (0, import_processDeviceProperties.processDeviceProperties)(this, propertiesToProcess, true);
          await ((_a = this.adapter) == null ? void 0 : _a.setState(`${this.productKey}.${this.deviceKey}.lastUpdate`, (/* @__PURE__ */ new Date()).getTime(), true));
          this.updateSolarFlowState("wifiState", 1);
        }
        if (packData) {
          this.addOrUpdatePackData(packData, true);
        }
        return true;
      }).catch((error) => {
        if (signal.aborted) {
          return false;
        }
        this.zenSdkErrorCount++;
        if (this.zenSdkErrorCount <= ZenIobDevice.ZEN_SDK_MAX_ERROR_LOGS) {
          this.adapter.log.warn(
            `[getZenSdkProperties] Error getting properties for device ${this.deviceKey} with zenSDK: ${error}`
          );
        }
        if (this.zenSdkErrorCount >= ZenIobDevice.ZEN_SDK_MAX_ERROR_LOGS) {
          this.adapter.log.warn(
            `[getZenSdkProperties] Reached ${ZenIobDevice.ZEN_SDK_MAX_ERROR_LOGS} consecutive errors for device ${this.deviceKey}, pausing zenSDK polling for ${ZenIobDevice.ZEN_SDK_PAUSE_DURATION_MS / 6e4} minutes!`
          );
          this.zenSdkPausedUntil = Date.now() + ZenIobDevice.ZEN_SDK_PAUSE_DURATION_MS;
          this.zenSdkErrorCount = 0;
        }
        this.updateSolarFlowState("wifiState", 0);
        return false;
      });
    }
    this.adapter.log.warn(`[getZenSdkProperties] IP address is not defined for device ${this.deviceKey}!`);
    return Promise.resolve(false);
  }
  /**
   * Starts, stops or reschedules the per-device zenSDK polling job based on the current
   * 'settings.zenSDKPollingEnabled' / 'settings.zenSDKPollingInverval' state values.
   * Called periodically by the zenSDK data refresh job so that changes to those states take effect.
   */
  async syncZenSdkPollingSchedule() {
    var _a;
    if (!this.isZenSdkSupported || !this.adapter.config.useZenSDK) {
      return;
    }
    const productKey = this.productKey.replace(this.adapter.FORBIDDEN_CHARS, "");
    const deviceKey = this.deviceKey.replace(this.adapter.FORBIDDEN_CHARS, "");
    const enabledState = await this.adapter.getStateAsync(`${productKey}.${deviceKey}.settings.zenSDKPollingEnabled`);
    const pollingEnabled = (enabledState == null ? void 0 : enabledState.val) !== false;
    if (!pollingEnabled) {
      if (this.zenSdkPollingJob) {
        this.adapter.log.info(
          `[syncZenSdkPollingSchedule] zenSDK polling disabled for device ${this.deviceKey}, stopping polling job!`
        );
        this.zenSdkPollingJob.cancel();
        this.zenSdkPollingJob = void 0;
        this.zenSdkPollingIntervalSeconds = void 0;
      }
      return;
    }
    const intervalState = await this.adapter.getStateAsync(`${productKey}.${deviceKey}.settings.zenSDKPollingInverval`);
    let intervalSeconds = Number((_a = intervalState == null ? void 0 : intervalState.val) != null ? _a : 5);
    if (!Number.isFinite(intervalSeconds)) {
      intervalSeconds = 5;
    }
    intervalSeconds = Math.min(30, Math.max(1, Math.round(intervalSeconds)));
    if (this.zenSdkPollingJob && this.zenSdkPollingIntervalSeconds === intervalSeconds) {
      return;
    }
    if (this.zenSdkPollingJob) {
      this.adapter.log.info(
        `[syncZenSdkPollingSchedule] zenSDK polling interval changed for device ${this.deviceKey}, restarting polling job with an interval of ${intervalSeconds}s!`
      );
      this.zenSdkPollingJob.cancel();
      this.zenSdkPollingJob = void 0;
    } else {
      this.adapter.log.info(
        `[syncZenSdkPollingSchedule] Starting zenSDK polling job for device ${this.deviceKey} with an interval of ${intervalSeconds}s!`
      );
    }
    this.zenSdkPollingIntervalSeconds = intervalSeconds;
    this.zenSdkPollingJob = (0, import_node_schedule.scheduleJob)(`*/${intervalSeconds} * * * * *`, () => {
      void this.getZenSdkProperties();
    });
  }
  /** Cancels the per-device zenSDK polling job, if one is running. Called on adapter unload. */
  stopZenSdkPollingSchedule() {
    this.zenSdkScheduler.stop();
    if (this.zenSdkPollingJob) {
      this.zenSdkPollingJob.cancel();
      this.zenSdkPollingJob = void 0;
      this.zenSdkPollingIntervalSeconds = void 0;
    }
  }
  /**
   * Called by mdnsHelper when this device was discovered locally via mDNS, and by the ManualZenSdkDeviceService
   * when it answered on a manually configured IP address. Fills in the
   * ipAddress if it is not yet known, or corrects it if it no longer matches the
   * mDNS-discovered address (e.g. a stale/wrong IP from the cloud device list, or a new
   * IP from DHCP), then switches the device to a zenSDK connection (instead of Cloud/MQTT)
   * if zenSDK is supported and enabled.
   *
   * mDNS discovery runs continuously, so this is called again on every mDNS query. A failed
   * zenSDK connect is retried on later calls, with an increasing delay between attempts.
   *
   * @param ipAddress the IP address the device was discovered at
   * @param serviceName the mDNS service name the device was discovered with, or another description of the
   * source of the IP address (for logging)
   * @param serviceHost the mDNS service host the device was discovered with (for logging)
   */
  connectViaMdns(ipAddress, serviceName, serviceHost) {
    if (this.ipAddress !== ipAddress) {
      if (this.ipAddress) {
        this.adapter.log.info(
          `[connectViaMdns] Correcting stale IP for device ${this.deviceKey}: ${this.ipAddress} -> ${ipAddress} (source: ${serviceName})!`
        );
      }
      this.ipAddress = ipAddress;
      this.updateSolarFlowState("ip", ipAddress);
      this.zenSdkErrorCount = 0;
      this.zenSdkPausedUntil = 0;
      this.mdnsConnectRetryDelayMs = 0;
      this.mdnsConnectNotBefore = 0;
    }
    if (Date.now() < this.zenSdkPausedUntil) {
      this.adapter.log.info(
        `[connectViaMdns] Device ${this.deviceKey} was found locally (${serviceName}), resuming paused zenSDK polling!`
      );
      this.zenSdkErrorCount = 0;
      this.zenSdkPausedUntil = 0;
    }
    if (!this.adapter.config.useZenSDK || !this.isZenSdkSupported) {
      this.adapter.log.debug(
        `[connectViaMdns] Skipping zenSDK connect for device ${this.deviceKey} (useZenSDK=${this.adapter.config.useZenSDK}, isZenSdkSupported=${this.isZenSdkSupported})!`
      );
      return;
    }
    if (this.deviceConnectionMode == import_enums.DeviceConnectionMode.zenSDK) {
      return;
    }
    if (this.mdnsConnectInProgress || Date.now() < this.mdnsConnectNotBefore) {
      return;
    }
    this.mdnsConnectInProgress = true;
    this.getZenSdkProperties().then((success) => {
      if (success) {
        this.deviceConnectionMode = import_enums.DeviceConnectionMode.zenSDK;
        this.mdnsConnectRetryDelayMs = 0;
        this.mdnsConnectNotBefore = 0;
        this.updateSolarFlowState("connectionMode", "zenSDK");
        this.updateSolarFlowState("wifiState", 1);
        this.unsubscribeMqttTopics();
        this.adapter.log.info(
          `[connectViaMdns] Switched device ${this.deviceKey} to zenSDK connection via local IP ${ipAddress} (source: ${serviceName}, host: ${serviceHost != null ? serviceHost : "-"})!`
        );
      } else {
        this.scheduleMdnsConnectRetry();
      }
    }).catch(() => {
      this.scheduleMdnsConnectRetry();
    }).finally(() => {
      this.mdnsConnectInProgress = false;
    });
  }
  /** Doubles the delay until the next zenSDK connect attempt from mDNS (30s up to 30 minutes). */
  scheduleMdnsConnectRetry() {
    this.mdnsConnectRetryDelayMs = Math.min(
      Math.max(this.mdnsConnectRetryDelayMs * 2, ZenIobDevice.MDNS_CONNECT_MIN_RETRY_DELAY_MS),
      ZenIobDevice.MDNS_CONNECT_MAX_RETRY_DELAY_MS
    );
    this.mdnsConnectNotBefore = Date.now() + this.mdnsConnectRetryDelayMs;
    this.adapter.log.debug(
      `[connectViaMdns] zenSDK connect for device ${this.deviceKey} failed, retrying in ${this.mdnsConnectRetryDelayMs / 1e3}s at the earliest!`
    );
  }
  unsubscribeMqttTopics() {
    var _a, _b, _c, _d;
    const reportTopic = `/${this.mqttProductKey}/${this.mqttDeviceKey}/#`;
    const iotSubscribeTopic = `iot/${this.mqttProductKey}/${this.mqttDeviceKey}/#`;
    if ((_b = (_a = this.adapter) == null ? void 0 : _a.cloudMqttService) == null ? void 0 : _b.mqttClient) {
      this.adapter.log.debug(
        `[unsubscribeMqttTopics] Unsubscribing from MQTT Topics for device ${this.deviceKey} (Cloud)`
      );
      this.adapter.cloudMqttService.mqttClient.unsubscribe(reportTopic);
      this.adapter.cloudMqttService.mqttClient.unsubscribe(iotSubscribeTopic);
    }
    if ((_d = (_c = this.adapter) == null ? void 0 : _c.localMqttService) == null ? void 0 : _d.mqttClient) {
      this.adapter.log.debug(
        `[unsubscribeMqttTopics] Unsubscribing from MQTT Topics for device ${this.deviceKey} (Local)`
      );
      this.adapter.localMqttService.mqttClient.unsubscribe(reportTopic);
      this.adapter.localMqttService.mqttClient.unsubscribe(iotSubscribeTopic);
    }
  }
  async axiosPostWithRetry(url, data, config, maxRetries = 3) {
    let lastError;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await import_axios.default.post(url, data, config);
      } catch (error) {
        lastError = error;
        if (attempt < maxRetries) {
          this.adapter.log.warn(
            `[retryAxiosPost] Request failed (attempt ${attempt}/${maxRetries}), retrying... Error: ${error instanceof Error ? error.message : String(error)}`
          );
          await new Promise((resolve) => this.adapter.setTimeout(resolve, 500));
        }
      }
    }
    throw lastError;
  }
  writeZenSdkProperties(properties) {
    this.adapter.log.debug(
      `[writeZenSdkProperties] Writing properties with zenSDK for device ${this.deviceKey}: ${properties}`
    );
    if (this.ipAddress) {
      const headers = {
        "Content-Type": "application/json"
      };
      const config = {
        headers,
        timeout: 4e3,
        httpAgent: import_zenSdkHttp.zenSdkHttpAgent
      };
      return this.zenSdkScheduler.write(
        () => this.axiosPostWithRetry(
          `http://${this.ipAddress}/properties/write`,
          {
            sn: this.snNumber,
            // Required
            properties: JSON.parse(properties)
          },
          config
        )
      ).then((response) => {
        this.adapter.log.debug(
          `[writeZenSdkProperties] Successfully wrote properties for device ${this.deviceKey} with zenSDK: ${properties} / status: ${response.status}`
        );
        return true;
      }).catch((error) => {
        this.adapter.log.error(
          `[writeZenSdkProperties] Error writing properties with zenSDK for device ${this.deviceKey}: ${error}`
        );
        return false;
      });
    }
    this.adapter.log.warn(`[writeZenSdkProperties] IP address is not defined for device ${this.deviceKey}!`);
    return Promise.resolve(false);
  }
  writeMqttProperties(properties) {
    var _a, _b, _c, _d, _e, _f, _g, _h, _i, _j;
    if (!this.iotTopic) {
      this.adapter.log.warn(`[writeMqttProperties] IoT topic is not defined for device ${this.deviceKey}!`);
      return false;
    }
    if (this.productKey && this.deviceKey) {
      this.messageId += 1;
      if (((_b = (_a = this.adapter) == null ? void 0 : _a.localMqttService) == null ? void 0 : _b.mqttClient) && (this.deviceConnectionMode == import_enums.DeviceConnectionMode.LocalMqtt || this.deviceConnectionMode == import_enums.DeviceConnectionMode.LocalMqttWithCloudRelay)) {
        (_e = (_d = (_c = this.adapter) == null ? void 0 : _c.localMqttService) == null ? void 0 : _d.mqttClient) == null ? void 0 : _e.publish(this.iotTopic, properties, { qos: 1 });
      } else if ((_g = (_f = this.adapter) == null ? void 0 : _f.cloudMqttService) == null ? void 0 : _g.mqttClient) {
        (_j = (_i = (_h = this.adapter) == null ? void 0 : _h.cloudMqttService) == null ? void 0 : _i.mqttClient) == null ? void 0 : _j.publish(this.iotTopic, properties, { qos: 1 });
      }
    }
    return true;
  }
  invokeMqttFunction(properties) {
    var _a, _b, _c, _d, _e, _f, _g, _h, _i, _j;
    if (!this.functionTopic) {
      this.adapter.log.error(`[invokeMqttFunction] Function topic is not defined for device ${this.deviceKey}!`);
      return;
    }
    if (this.productKey && this.deviceKey) {
      if (((_b = (_a = this.adapter) == null ? void 0 : _a.localMqttService) == null ? void 0 : _b.mqttClient) && (this.deviceConnectionMode == import_enums.DeviceConnectionMode.LocalMqtt || this.deviceConnectionMode == import_enums.DeviceConnectionMode.LocalMqttWithCloudRelay)) {
        (_e = (_d = (_c = this.adapter) == null ? void 0 : _c.localMqttService) == null ? void 0 : _d.mqttClient) == null ? void 0 : _e.publish(this.functionTopic, properties, { qos: 1 });
      } else if ((_g = (_f = this.adapter) == null ? void 0 : _f.cloudMqttService) == null ? void 0 : _g.mqttClient) {
        (_j = (_i = (_h = this.adapter) == null ? void 0 : _h.cloudMqttService) == null ? void 0 : _i.mqttClient) == null ? void 0 : _j.publish(this.functionTopic, properties, { qos: 1 });
      }
    }
  }
  subscribeReportTopic() {
    var _a, _b, _c, _d, _e, _f, _g, _h, _i, _j, _k, _l, _m, _n, _o, _p, _q, _r, _s;
    const reportTopic = `/${this.mqttProductKey}/${this.mqttDeviceKey}/#`;
    if (this.adapter) {
      if ((_b = (_a = this.adapter) == null ? void 0 : _a.cloudMqttService) == null ? void 0 : _b.mqttClient) {
        this.adapter.log.debug(`[subscribeReportTopic] Subscribing to MQTT Topic: ${reportTopic} (Cloud)`);
        (_e = (_d = (_c = this.adapter) == null ? void 0 : _c.cloudMqttService) == null ? void 0 : _d.mqttClient) == null ? void 0 : _e.subscribe(reportTopic, import_mqttSharedService.onSubscribeReportTopic);
      }
      if ((_g = (_f = this.adapter) == null ? void 0 : _f.localMqttService) == null ? void 0 : _g.mqttClient) {
        this.adapter.log.debug(`[subscribeReportTopic] Subscribing to MQTT Topic: ${reportTopic} (Local)`);
        (_j = (_i = (_h = this.adapter) == null ? void 0 : _h.localMqttService) == null ? void 0 : _i.mqttClient) == null ? void 0 : _j.subscribe(reportTopic, import_mqttSharedService.onSubscribeReportTopic);
      }
      this.adapter.log.debug(
        `[subscribeReportTopic] Setting connectionMode for device ${this.deviceKey}, relayMqttToCloud=${this.adapter.config.relayMqttToCloud}!`
      );
      if (this && ((_l = (_k = this.adapter) == null ? void 0 : _k.localMqttService) == null ? void 0 : _l.mqttClient) && this.adapter.config.relayMqttToCloud) {
        this.deviceConnectionMode = import_enums.DeviceConnectionMode.LocalMqttWithCloudRelay;
        this.updateSolarFlowState("connectionMode", "Local MQTT with Cloud Relay");
        (_m = this.adapter) == null ? void 0 : _m.log.debug(
          `[subscribeReportTopic] Set connectionMode to 'Local MQTT with Cloud Relay' for device ${this.deviceKey}`
        );
      } else if (this && ((_o = (_n = this.adapter) == null ? void 0 : _n.localMqttService) == null ? void 0 : _o.mqttClient)) {
        if (this && this.deviceConnectionMode == void 0) {
          this.deviceConnectionMode = import_enums.DeviceConnectionMode.LocalMqtt;
          this.updateSolarFlowState("connectionMode", "Local MQTT");
          (_p = this.adapter) == null ? void 0 : _p.log.debug(
            `[subscribeReportTopic] Set connectionMode to 'Local MQTT' for device ${this.deviceKey}`
          );
        }
      } else if (this && ((_r = (_q = this.adapter) == null ? void 0 : _q.cloudMqttService) == null ? void 0 : _r.mqttClient)) {
        this.deviceConnectionMode = import_enums.DeviceConnectionMode.CloudMqtt;
        this.updateSolarFlowState("connectionMode", "Cloud MQTT");
        (_s = this.adapter) == null ? void 0 : _s.log.debug(
          `[subscribeReportTopic] Set connectionMode to 'Cloud MQTT' for device ${this.deviceKey}`
        );
      }
    }
  }
  subscribeIotTopic() {
    var _a, _b, _c, _d, _e, _f, _g, _h, _i, _j;
    const iotTopic = `iot/${this.mqttProductKey}/${this.mqttDeviceKey}/#`;
    if (this.adapter) {
      if ((_b = (_a = this.adapter) == null ? void 0 : _a.cloudMqttService) == null ? void 0 : _b.mqttClient) {
        (_c = this.adapter) == null ? void 0 : _c.log.debug(`[subscribeIotTopic] Subscribing to MQTT Topic: '${iotTopic}' (Cloud)`);
        (_e = (_d = this.adapter) == null ? void 0 : _d.cloudMqttService) == null ? void 0 : _e.mqttClient.subscribe(iotTopic, (error) => {
          (0, import_mqttSharedService.onSubscribeIotTopic)(error, this.mqttProductKey, this.mqttDeviceKey);
        });
      }
      if ((_g = (_f = this.adapter) == null ? void 0 : _f.localMqttService) == null ? void 0 : _g.mqttClient) {
        (_h = this.adapter) == null ? void 0 : _h.log.debug(`[subscribeIotTopic] Subscribing to MQTT Topic: '${iotTopic}' (Local)`);
        (_j = (_i = this.adapter) == null ? void 0 : _i.localMqttService) == null ? void 0 : _j.mqttClient.subscribe(iotTopic, (error) => {
          (0, import_mqttSharedService.onSubscribeIotTopic)(error, this.mqttProductKey, this.mqttDeviceKey);
        });
      }
    }
  }
  async updateProperty(property, value) {
    if (!Number.isInteger(value)) {
      const rounded = Math.round(value);
      this.adapter.log.debug(
        `[updateProperty] Value ${value} for property ${property} of device ${this.deviceKey} is not an integer, sending ${rounded}!`
      );
      value = rounded;
    }
    if (this.isZenSdkSupported && this.adapter.config.useZenSDK) {
      const setPropertyContent2 = { [property]: value };
      this.adapter.log.debug(
        `[updateProperty] Updating property ${property} with value ${value} for device ${this.deviceKey} using zenSDK!`
      );
      return await this.writeZenSdkProperties(JSON.stringify(setPropertyContent2));
    }
    const setPropertyContent = { properties: { [property]: value } };
    this.adapter.log.debug(
      `[updateProperty] Updating property ${property} with value ${value} for device ${this.deviceKey} using MQTT!`
    );
    return this.writeMqttProperties(JSON.stringify(setPropertyContent));
  }
  setDeviceAutomationInOutLimit(limit) {
    var _a;
    (_a = this.adapter) == null ? void 0 : _a.log.error(
      `[setDeviceAutomationInOutLimit] Method setDeviceAutomationInOutLimit (set to ${limit}) not defined in base class!`
    );
    return;
  }
  /**
   * Hands control of the device to the HEMS via `hemsState` (properties/write).
   *
   * @param hemsState true to hand control to the HEMS, false to release it
   */
  setHemsState(hemsState) {
    if (this.productKey && this.deviceKey) {
      this.adapter.log.debug(`[setHemsState] Setting hemsState to ${hemsState ? 1 : 0} for device ${this.deviceKey}!`);
      this.writeMqttProperties(JSON.stringify({ properties: { hemsState: hemsState ? 1 : 0 } }));
    }
  }
  /**
   * Sending a device limit trought HEMS imitation. This function acts like the HEMS from Zendure cloud.
   *
   * @param limit desired power in W; negative charges, positive (including 0) discharges/idles
   */
  releaseHemsControlTimeout;
  async sendHemsEpSetpoint(limit) {
    var _a, _b;
    limit = Math.round(limit);
    if (this.releaseHemsControlTimeout) {
      this.adapter.clearTimeout(this.releaseHemsControlTimeout);
      this.releaseHemsControlTimeout = void 0;
    }
    const hemsStateActive = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.hemsState`);
    const isFirstPayload = !hemsStateActive || !hemsStateActive.val;
    if (isFirstPayload) {
      const autoModel = (_a = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.autoModel`)) == null ? void 0 : _a.val;
      if (autoModel != 0) {
        this.adapter.log.warn(
          `[sendHemsEpSetpoint] autoModel is not set to '0' (current value: ${autoModel}), setting it to '0' before sending the HEMS setpoint!`
        );
        this.setAutoModel(0);
      }
      const acMode = (_b = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.acMode`)) == null ? void 0 : _b.val;
      if (this.resetAcModeToZero && acMode != 0) {
        this.adapter.log.warn(
          `[sendHemsEpSetpoint] acMode is not set to '0' (current value: ${acMode}), setting it to '0' before sending the HEMS setpoint!`
        );
        this.setAcMode(0);
      }
      this.setHemsState(true);
      await new Promise((resolve) => this.adapter.setTimeout(resolve, 3e3));
    }
    this.messageId += 1;
    const timestamp = /* @__PURE__ */ new Date();
    timestamp.setMilliseconds(0);
    const inverseMaxPowerState = await this.adapter.getStateAsync(
      `${this.productKey}.${this.deviceKey}.inverseMaxPower`
    );
    const inverseMaxPower = (inverseMaxPowerState == null ? void 0 : inverseMaxPowerState.val) ? Math.round(Number(inverseMaxPowerState.val)) : 0;
    if (limit > inverseMaxPower) {
      this.adapter.log.error(
        `[sendHemsEpSetpoint] Requested output limit (${limit}W) exceeds inverseMaxPower (${inverseMaxPower}W) - actual output will be ignored by the device!`
      );
    }
    let minSoc;
    let socSet;
    if (isFirstPayload) {
      const minSocState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.minSoc`);
      minSoc = Math.round(((minSocState == null ? void 0 : minSocState.val) ? Number(minSocState.val) : 1) * 10);
      const socSetState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.socSet`);
      socSet = Math.round(((socSetState == null ? void 0 : socSetState.val) ? Number(socSetState.val) : 100) * 10);
    }
    const _arguments = limit < 0 ? { outputPower: 0, chargePower: -limit, freq: 0, mode: 9, chargeMode: 3 } : {
      outputPower: limit,
      chargePower: 0,
      freq: 0,
      mode: 9,
      ...isFirstPayload ? { minSoc, socSet, inverseMaxPower } : {}
    };
    const hemsEP = {
      arguments: _arguments,
      function: "hemsEP",
      messageId: this.messageId,
      deviceKey: this.mqttDeviceKey,
      timestamp: timestamp.getTime() / 1e3
    };
    this.invokeMqttFunction(JSON.stringify(hemsEP));
    await this.updateSolarFlowControlState("setDeviceAutomationInOutLimit", limit);
    if (isFirstPayload && this.resendSettingsAfterHemsInit) {
      if (this.resendHemsSettingsTimeout) {
        this.adapter.clearTimeout(this.resendHemsSettingsTimeout);
      }
      this.resendHemsSettingsTimeout = this.adapter.setTimeout(() => {
        this.resendHemsSettingsTimeout = void 0;
        void this.resendHemsSettings();
      }, 1e4);
    }
    if (limit === 0) {
      this.releaseHemsControlTimeout = this.adapter.setTimeout(() => {
        this.releaseHemsControlTimeout = void 0;
        this.setHemsState(false);
      }, 3e3);
    }
  }
  resendHemsSettingsTimeout;
  /**
   * Sends minSoc, socSet and inverseMaxPower again from their current states. Called ~10s after HEMS mode was
   * initialized with the first hemsEP payload.
   */
  async resendHemsSettings() {
    const hemsState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.hemsState`);
    if (!(hemsState == null ? void 0 : hemsState.val)) {
      this.adapter.log.debug(`[resendHemsSettings] HEMS is not active anymore on ${this.deviceKey}, nothing to resend`);
      return;
    }
    const properties = {};
    const minSocState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.minSoc`);
    if ((minSocState == null ? void 0 : minSocState.val) != null) {
      properties.minSoc = Math.round(Number(minSocState.val) * 10);
    }
    const socSetState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.socSet`);
    if ((socSetState == null ? void 0 : socSetState.val) != null) {
      properties.socSet = Math.round(Number(socSetState.val) * 10);
    }
    const inverseMaxPowerState = await this.adapter.getStateAsync(
      `${this.productKey}.${this.deviceKey}.inverseMaxPower`
    );
    if ((inverseMaxPowerState == null ? void 0 : inverseMaxPowerState.val) != null) {
      properties.inverseMaxPower = Math.round(Number(inverseMaxPowerState.val));
    }
    if (Object.keys(properties).length === 0) {
      this.adapter.log.warn(`[resendHemsSettings] No minSoc, socSet or inverseMaxPower known for ${this.deviceKey}!`);
      return;
    }
    this.adapter.log.debug(`[resendHemsSettings] Resending ${JSON.stringify(properties)} to ${this.deviceKey}`);
    this.writeMqttProperties(JSON.stringify({ properties }));
  }
  setAcMode(acMode) {
    var _a;
    (_a = this.adapter) == null ? void 0 : _a.log.error(`[setAcMode] Method setAcMode (set to ${acMode}) not defined in base class!`);
    return;
  }
  setDcSwitch(dcSwitch) {
    var _a;
    (_a = this.adapter) == null ? void 0 : _a.log.error(`[setDcSwitch] Method setDcSwitch (set to ${dcSwitch}) not defined in base class!`);
    return;
  }
  setAcSwitch(acSwitch) {
    var _a;
    (_a = this.adapter) == null ? void 0 : _a.log.error(`[setAcSwitch] Method setAcSwitch (set to ${acSwitch}) not defined in base class!`);
    return;
  }
  setHubState(hubState) {
    if (this.productKey && this.deviceKey) {
      if (hubState == 0 || hubState == 1) {
        this.updateProperty("hubState", hubState);
      } else {
        this.adapter.log.debug(`[setHubState] Hub state is not 0 or 1!`);
      }
    }
  }
  setGridReverse(gridReverse) {
    if (this.productKey && this.deviceKey) {
      if (gridReverse >= 0 && gridReverse <= 2) {
        this.updateProperty("gridReverse", gridReverse);
      } else {
        this.adapter.log.debug(`[setGridReverse] Grid reverse value ${gridReverse} is not 0, 1 or 2!`);
      }
    }
  }
  setGridOffMode(gridOffMode) {
    if (this.productKey && this.deviceKey) {
      if (gridOffMode >= 0 && gridOffMode <= 2) {
        this.updateProperty("gridOffMode", gridOffMode);
      } else {
        this.adapter.log.debug(`[setGridOffMode] Grid off mode value ${gridOffMode} is not 0, 1 or 2!`);
      }
    }
  }
  setPassMode(passMode) {
    if (this.productKey && this.deviceKey) {
      this.updateProperty("passMode", passMode);
    }
  }
  setAutoRecover(autoRecover) {
    if (this.productKey && this.deviceKey) {
      this.updateProperty("autoRecover", autoRecover ? 1 : 0);
    }
  }
  /**
   * Control states of this device: its class' controlStates, plus states that depend on device properties
   * (e.g. chargeMaxLimit on zenSDK devices, whose maximum is the class' maxInputLimit).
   */
  getAllControlStates() {
    if (!this.isZenSdkSupported) {
      return this.controlStates;
    }
    return [
      ...this.controlStates,
      {
        nameDe: "Maximal akzeptable Ladeleistung",
        nameEn: "Highest acceptable charge power",
        type: "number",
        title: "chargeMaxLimit",
        role: "value.power",
        read: true,
        write: true,
        min: Math.min(ZenIobDevice.CHARGE_MAX_LIMIT_MIN_W, this.maxInputLimit),
        max: this.maxInputLimit,
        unit: "W"
      }
    ];
  }
  /**
   * Sets the highest acceptable charge power (zenSDK devices only), limited to 100 W ... maxInputLimit.
   *
   * @param chargeMaxLimit the desired charge power limit in W
   */
  setChargeMaxLimit(chargeMaxLimit) {
    if (this.productKey && this.deviceKey) {
      const min = Math.min(ZenIobDevice.CHARGE_MAX_LIMIT_MIN_W, this.maxInputLimit);
      const limit = Math.min(Math.max(Math.round(chargeMaxLimit), min), this.maxInputLimit);
      if (limit !== chargeMaxLimit) {
        this.adapter.log.debug(
          `[setChargeMaxLimit] chargeMaxLimit ${chargeMaxLimit} is outside ${min}-${this.maxInputLimit} W, using ${limit}!`
        );
      }
      this.updateProperty("chargeMaxLimit", limit);
    }
  }
  setInverseMaxPower(inverseMaxPower) {
    if (this.productKey && this.deviceKey) {
      if (inverseMaxPower < 0) {
        this.adapter.log.debug(
          `[setInverseMaxPower] inverseMaxPower ${inverseMaxPower} is negative, converting to positive!`
        );
        inverseMaxPower = Math.abs(inverseMaxPower);
      }
      this.updateProperty("inverseMaxPower", Math.round(inverseMaxPower));
    }
  }
  /**
   * Will set the discharge limit (minSoc)
   *
   * @param socSet the desired minimum soc
   * @param minSoc
   * @returns void
   */
  setDischargeLimit(minSoc) {
    if (this.productKey && this.deviceKey) {
      if (minSoc >= 0 && minSoc <= 50) {
        this.updateProperty("minSoc", minSoc * 10);
      } else {
        this.adapter.log.debug(`[setDischargeLimit] Discharge limit is not in range 0<>50!`);
      }
    }
  }
  /**
   * Will set the maximum charge limit
   *
   * @param socSet the desired max SOC
   * @returns void
   */
  setChargeLimit(socSet) {
    if (this.productKey && this.deviceKey) {
      if (socSet >= 40 && socSet <= 100) {
        this.updateProperty("socSet", socSet * 10);
      } else {
        this.adapter.log.debug(`[setChargeLimit] Charge limit is not in range 40<>100!`);
      }
    }
  }
  /**
   * Will set the 'energy plan'
   *
   * @param autoModel autoModel value, like 8 for smart matching
   * @returns void
   */
  setAutoModel(autoModel) {
    if (this.isZenSdkSupported && this.adapter.config.useZenSDK) {
      if (autoModel != 0) {
        this.adapter.log.warn(`[setAutoModel] Can't set autoModel to a value other than 0 when using zenSDK!`);
      }
      this.updateProperty("autoModel", 0);
      return;
    }
    if (this.productKey && this.deviceKey) {
      let setAutoModelContent = { properties: { autoModel } };
      switch (autoModel) {
        case 8: {
          setAutoModelContent = {
            properties: {
              autoModelProgram: 1,
              autoModelValue: {
                chargingType: 0,
                chargingPower: 0,
                outPower: 0
              },
              msgType: 1,
              autoModel: 8
            }
          };
          break;
        }
        case 9:
          setAutoModelContent = {
            properties: {
              autoModelProgram: 2,
              autoModelValue: {
                chargingType: 3,
                chargingPower: 0,
                outPower: 0
              },
              msgType: 1,
              autoModel: 9
            }
          };
          break;
      }
      this.adapter.log.debug(`[setAutoModel] Setting autoModel for device key ${this.deviceKey} to ${autoModel}!`);
      this.writeMqttProperties(JSON.stringify(setAutoModelContent));
    }
  }
  async setOutputLimit(limit) {
    var _a, _b;
    if (this.productKey && this.deviceKey) {
      const autoModel = (_a = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.autoModel`)) == null ? void 0 : _a.val;
      if (autoModel != null && autoModel != 0) {
        this.adapter.log.warn(
          `[setOutputLimit] Operation mode (autoModel) for device ${this.deviceName} (${this.deviceKey}) is not set to '0', we can't set the output limit!`
        );
        return;
      }
      if (limit) {
        limit = Math.round(limit);
      } else {
        limit = 0;
      }
      if (limit > this.maxOutputLimit) {
        limit = this.maxOutputLimit;
      }
      if (limit < 100 && limit != 90 && limit != 60 && limit != 30 && limit != 0 && (this.productKey.toLowerCase() == "73bktv" || this.productKey.toLowerCase() == "a8yh63")) {
        if (limit < 100 && limit > 90) {
          limit = 90;
        } else if (limit > 60 && limit < 90) {
          limit = 60;
        } else if (limit > 30 && limit < 60) {
          limit = 30;
        } else if (limit < 30) {
          limit = 30;
        }
      }
      if (this.adapter.config.useLowVoltageBlock) {
        const lowVoltageBlockState = await this.adapter.getStateAsync(
          `${this.productKey}.${this.deviceKey}.control.lowVoltageBlock`
        );
        if (lowVoltageBlockState && lowVoltageBlockState.val && lowVoltageBlockState.val == true) {
          limit = 0;
        }
        const fullChargeNeeded = await this.adapter.getStateAsync(
          `${this.productKey}.${this.deviceKey}.control.fullChargeNeeded`
        );
        if (fullChargeNeeded && fullChargeNeeded.val && fullChargeNeeded.val == true) {
          limit = 0;
        }
      }
      const currentLimit = (_b = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.outputLimit`)) == null ? void 0 : _b.val;
      if (currentLimit != null && currentLimit != void 0) {
        if (currentLimit != limit) {
          const timestamp = /* @__PURE__ */ new Date();
          timestamp.setMilliseconds(0);
          this.updateProperty("outputLimit", limit);
        }
      }
    }
  }
  setInputLimit(limit) {
    if (this.productKey && this.deviceKey) {
      if (limit < 0) {
        this.adapter.log.debug(`[setInputLimit] limit ${limit} is negative, converting to positive!`);
        limit = Math.abs(limit);
      }
      if (limit) {
        limit = Math.round(limit);
      } else {
        limit = 0;
      }
      if (limit < 0) {
        limit = 0;
      } else if (limit > 0 && limit <= 30) {
        limit = 30;
      } else if (limit > this.maxInputLimit) {
        limit = this.maxInputLimit;
      }
      if (this.productKey.toLowerCase().includes("8bm93h")) {
        limit = Math.ceil(limit / 100) * 100;
      }
      this.updateProperty("inputLimit", limit);
    }
  }
  setSmartMode(smartModeOn) {
    if (this.productKey && this.deviceKey) {
      this.updateProperty("smartMode", smartModeOn ? 1 : 0);
    }
  }
  setBuzzerSwitch(buzzerOn) {
    if (this.productKey && this.deviceKey) {
      this.updateProperty("buzzerSwitch", buzzerOn ? 1 : 0);
    }
  }
  triggerFullTelemetryUpdate() {
    var _a, _b, _c, _d, _e, _f, _g, _h, _i, _j;
    if (this.isZenSdkSupported && this.adapter.config.useZenSDK) {
      this.getZenSdkProperties();
      return;
    }
    if (this.productKey && this.deviceKey) {
      const getAllContent = { properties: ["getAll"] };
      this.adapter.log.debug(
        `[triggerFullTelemetryUpdate] Triggering full telemetry update for device key ${this.deviceKey}!`
      );
      const topic = `iot/${this.mqttProductKey}/${this.mqttDeviceKey}/properties/read`;
      this.messageId += 1;
      if ((_b = (_a = this.adapter) == null ? void 0 : _a.localMqttService) == null ? void 0 : _b.mqttClient) {
        (_e = (_d = (_c = this.adapter) == null ? void 0 : _c.localMqttService) == null ? void 0 : _d.mqttClient) == null ? void 0 : _e.publish(topic, JSON.stringify(getAllContent), { qos: 1 });
      } else if ((_g = (_f = this.adapter) == null ? void 0 : _f.cloudMqttService) == null ? void 0 : _g.mqttClient) {
        (_j = (_i = (_h = this.adapter) == null ? void 0 : _h.cloudMqttService) == null ? void 0 : _i.mqttClient) == null ? void 0 : _j.publish(topic, JSON.stringify(getAllContent), { qos: 1 });
      }
    }
  }
  async updateSolarFlowState(state, val) {
    var _a, _b;
    const stateId = `${this.productKey}.${this.deviceKey}.${state}`;
    await (0, import_processDeviceProperties.ensureState)(this, state, val);
    const currentValue = await this.adapter.getStateAsync(stateId);
    await ((_a = this.adapter) == null ? void 0 : _a.setState(stateId, val, true));
    if ((currentValue == null ? void 0 : currentValue.val) != val && import_deviceSummary.SUMMARY_SOURCE_STATES.has(state)) {
      (0, import_deviceSummary.scheduleDeviceSummaryUpdate)(this.adapter);
    }
    if ((currentValue == null ? void 0 : currentValue.val) != val && state != "wifiState") {
      await ((_b = this.adapter) == null ? void 0 : _b.setState(`${this.productKey}.${this.deviceKey}.lastUpdate`, (/* @__PURE__ */ new Date()).getTime(), true));
      const currentWifiState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.wifiState`);
      if (currentWifiState && currentWifiState.val == 0) {
        this.updateSolarFlowState("wifiState", 1);
      }
    }
  }
  async updateSolarFlowControlState(state, val) {
    var _a, _b;
    const stateExist = await ((_a = this.adapter) == null ? void 0 : _a.objectExists(`${this.productKey}.${this.deviceKey}.control.${state}`));
    if (stateExist) {
      await ((_b = this.adapter) == null ? void 0 : _b.setState(`${this.productKey}.${this.deviceKey}.control.${state}`, val, true));
    }
  }
  addOrUpdatePackData = async (packData, isSolarFlow) => {
    if (this.adapter && this.productKey && this.deviceKey) {
      packData.forEach(async (x) => {
        var _a, _b, _c;
        if (x.sn && this.adapter) {
          const { type: batType, capacityWh } = this.getBatteryInfo(x.sn, x.packType);
          if (!this.batteries.some((y) => y.packSn == x.sn)) {
            this.batteries.push({ packSn: x.sn, type: batType, capacityWh });
            this.adapter.log.debug(
              `[addOrUpdatePackData] Added battery ${batType} with SN ${x.sn} on deviceKey ${this.deviceKey} to batteries array!`
            );
          }
          const key = `${this.productKey}.${this.deviceKey}.packData.${x.sn}`.replace(this.adapter.FORBIDDEN_CHARS, "");
          await ((_a = this.adapter) == null ? void 0 : _a.extendObject(key, {
            type: "channel",
            common: { name: { de: batType, en: batType } },
            native: {}
          }));
          const createPackState = async (fieldName) => {
            var _a2;
            const def = import_allStates.allStates[fieldName];
            if (!def) {
              return;
            }
            await ((_a2 = this.adapter) == null ? void 0 : _a2.extendObject(`${key}.${fieldName}`, {
              type: "state",
              common: {
                name: { de: def.nameDe, en: def.nameEn },
                type: def.type,
                desc: def.title,
                role: def.role,
                read: true,
                write: false,
                unit: def.unit
              },
              native: {}
            }));
          };
          const touchLastUpdate = async (fieldName, newValue) => {
            var _a2, _b2, _c2;
            const current = await ((_a2 = this.adapter) == null ? void 0 : _a2.getStateAsync(`${key}.${fieldName}`));
            if ((current == null ? void 0 : current.val) && newValue != current.val) {
              await ((_b2 = this.adapter) == null ? void 0 : _b2.setState(
                `${this.productKey}.${this.deviceKey}.lastUpdate`,
                (/* @__PURE__ */ new Date()).getTime(),
                true
              ));
              const wifiState = await ((_c2 = this.adapter) == null ? void 0 : _c2.getStateAsync(`${this.productKey}.${this.deviceKey}.wifiState`));
              if ((wifiState == null ? void 0 : wifiState.val) == 0) {
                this.updateSolarFlowState("wifiState", 1);
              }
            }
          };
          const packStatesToSet = /* @__PURE__ */ new Map();
          packStatesToSet.set("model", batType);
          packStatesToSet.set("sn", x.sn);
          if (x.socLevel != null) {
            packStatesToSet.set("socLevel", x.socLevel);
          }
          if (x.maxTemp != null) {
            const maxTempCelsius = x.maxTemp / 10 - 273.15;
            await touchLastUpdate("maxTemp", maxTempCelsius);
            packStatesToSet.set("maxTemp", maxTempCelsius);
          }
          if (x.minVol != null) {
            const minVol = x.minVol / 100;
            await touchLastUpdate("minVol", minVol);
            packStatesToSet.set("minVol", minVol);
          }
          if (x.batcur != null) {
            await ((_b = this.adapter) == null ? void 0 : _b.extendObject(`${key}.batcur`, {
              type: "state",
              common: {
                name: "batcur",
                type: "number",
                desc: "batcur",
                role: "value",
                read: true,
                write: false,
                unit: "A"
              },
              native: {}
            }));
            let batcur = x.batcur;
            if (batcur > 32767) {
              batcur -= 65536;
            }
            packStatesToSet.set("batcur", batcur / 10);
          }
          if (x.maxVol != null) {
            const maxVol = x.maxVol / 100;
            await touchLastUpdate("maxVol", maxVol);
            packStatesToSet.set("maxVol", maxVol);
          }
          if (x.totalVol != null) {
            const totalVol = x.totalVol / 100;
            await touchLastUpdate("totalVol", totalVol);
            packStatesToSet.set("totalVol", totalVol);
            if (isSolarFlow) {
              this.checkVoltage(totalVol);
            }
          }
          if (x.soh != null) {
            packStatesToSet.set("soh", x.soh / 10);
          }
          if (x.power != null) {
            packStatesToSet.set("power", x.power);
          }
          for (const [fieldName, value] of packStatesToSet) {
            await createPackState(fieldName);
            await ((_c = this.adapter) == null ? void 0 : _c.setState(`${key}.${fieldName}`, value, true));
          }
          let found = false;
          Object.entries(x).forEach(([k, value]) => {
            var _a2;
            import_mqttSharedService.knownPackDataProperties.forEach((property) => {
              if (property == k) {
                found = true;
              }
            });
            if (!found) {
              (_a2 = this.adapter) == null ? void 0 : _a2.log.debug(
                `[addOrUpdatePackData] ${k} with value ${value} is a UNKNOWN PackData Mqtt Property!`
              );
            }
          });
        }
      });
      if (this.adapter.config.enableAutomation) {
        const minVoltages = packData == null ? void 0 : packData.filter((x) => x.minVol != null).map((x) => x.minVol / 100);
        if (minVoltages.length > 0) {
          await this.updateSuggestedInverseMaxPower(Math.min(...minVoltages));
        }
      }
    }
  };
  async checkVoltage(voltage) {
    var _a, _b, _c, _d, _e;
    if (voltage < this.lowVoltageThreshold) {
      if (this.adapter.config.useCalculation) {
        this.setSocToZero();
      }
      if (this.adapter.config.useLowVoltageBlock) {
        await ((_a = this.adapter) == null ? void 0 : _a.setState(`${this.productKey}.${this.deviceKey}.control.lowVoltageBlock`, true, true));
        const outputLimit = (_b = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.outputLimit`)) == null ? void 0 : _b.val;
        const deviceAutomationInOutLimit = (_c = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.control.setDeviceAutomationInOutLimit`)) == null ? void 0 : _c.val;
        if (deviceAutomationInOutLimit != 0) {
          this.setDeviceAutomationInOutLimit(0);
        } else if (outputLimit != 0) {
          this.setOutputLimit(0);
        }
        if (this.adapter.config.forceShutdownOnLowVoltage) {
          const currentSoc = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.electricLevel`);
          if (currentSoc && Number(currentSoc.val) > 50) {
            if (this.adapter.config.fullChargeIfNeeded) {
              await ((_d = this.adapter) == null ? void 0 : _d.setState(`${this.productKey}.${this.deviceKey}.control.fullChargeNeeded`, true, true));
            }
          } else {
            if (currentSoc && currentSoc.val) {
              this.setDischargeLimit(Number(currentSoc.val));
            }
            const hubState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.hubState`);
            if (!hubState || Number(hubState.val) != 1) {
              this.adapter.log.warn(
                `[checkVoltage] hubState is not set to 'Stop output and shut down', device will NOT go offline!`
              );
            }
          }
        }
      }
    } else if (voltage >= this.lowVoltageRecoveryThreshold) {
      const lowVoltageBlock = await this.adapter.getStateAsync(
        `${this.productKey}.${this.deviceKey}.control.lowVoltageBlock`
      );
      if (lowVoltageBlock && lowVoltageBlock.val == true) {
        await ((_e = this.adapter) == null ? void 0 : _e.setState(`${this.productKey}.${this.deviceKey}.control.lowVoltageBlock`, false, true));
        if (this.adapter.config.useLowVoltageBlock && this.adapter.config.forceShutdownOnLowVoltage) {
          this.setDischargeLimit(this.adapter.config.dischargeLimit ? this.adapter.config.dischargeLimit : 5);
        }
      }
    }
  }
  /**
   * Suggests a maximum inverter output power (inverseMaxPower) based on the weakest cell voltage
   * across all battery packs and the device SOC.
   *
   * minVoltage is the lowest single-cell voltage (V) seen across all packs, not the pack's totalVol -
   * a weak individual cell can drop below a safe threshold long before the pack's summed voltage does.
   *
   * @param minVoltage lowest single-cell voltage (V) across all battery packs of this device
   * @param soc device state of charge (%)
   * @param maxLimit the device's currently configured inverseMaxPower (W), used as the upper bound
   * @param minSoc the device's configured discharge limit (%); at or below it the suggestion is 0W
   * @param packNum number of battery packs; the fixed power tiers are per pack, so they are multiplied by it
   */
  getSuggestedInverseMaxPower(minVoltage, soc, maxLimit, minSoc, packNum = 1) {
    const HIGH_VOLTAGE = 3.23;
    const MID_VOLTAGE = 3.2;
    const LOW_VOLTAGE = ZenIobDevice.SUGGESTED_CRITICAL_VOLTAGE;
    const packs = Number.isFinite(packNum) && packNum >= 1 ? Math.floor(packNum) : 1;
    const perPack = (watts) => watts * packs;
    const perPackText = (watts) => packs > 1 ? `${perPack(watts)}W (${watts}W x ${packs} packs)` : `${watts}W`;
    let newLimit = 0;
    let reason = "";
    if (minSoc != null && soc <= minSoc) {
      newLimit = 0;
      reason = `SOC (${soc}%) reached minSoc (${minSoc}%) - no output`;
    } else if (soc > 35) {
      newLimit = maxLimit;
      reason = `SOC (${soc}%) > 35% - full power`;
    } else if (minVoltage > HIGH_VOLTAGE && soc > 15) {
      newLimit = maxLimit;
      reason = `Cell voltage (${minVoltage}V) > ${HIGH_VOLTAGE}V and SOC (${soc}%) > 15% - full power`;
    } else if (minVoltage > HIGH_VOLTAGE && soc <= 15) {
      newLimit = perPack(200);
      reason = `Cell voltage (${minVoltage}V) > ${HIGH_VOLTAGE}V but SOC (${soc}%) <= 15% - limited to ${perPackText(200)}`;
    } else if (minVoltage > MID_VOLTAGE && soc > 15) {
      newLimit = perPack(500);
      reason = `Cell voltage (${minVoltage}V) > ${MID_VOLTAGE}V and SOC (${soc}%) > 15% - limited to ${perPackText(500)}`;
    } else if (minVoltage > MID_VOLTAGE && soc <= 15) {
      newLimit = perPack(150);
      reason = `Cell voltage (${minVoltage}V) > ${MID_VOLTAGE}V but SOC (${soc}%) <= 15% - limited to ${perPackText(150)}`;
    } else if (minVoltage > LOW_VOLTAGE && soc > 10) {
      newLimit = perPack(130);
      reason = `Cell voltage (${minVoltage}V) > ${LOW_VOLTAGE}V and SOC (${soc}%) > 10% - limited to ${perPackText(130)}`;
    } else if (minVoltage > LOW_VOLTAGE && soc <= 10) {
      newLimit = perPack(100);
      reason = `Cell voltage (${minVoltage}V) > ${LOW_VOLTAGE}V but SOC (${soc}%) <= 10% - limited to ${perPackText(100)}`;
    } else {
      newLimit = perPack(60);
      reason = `Cell voltage (${minVoltage}V) <= ${LOW_VOLTAGE}V - critical, limited to ${perPackText(60)}`;
    }
    if (newLimit > maxLimit) {
      reason += ` (capped to configured inverseMaxPower of ${maxLimit}W)`;
    }
    return { limit: Math.min(newLimit, maxLimit), reason };
  }
  /**
   * Smooths getSuggestedInverseMaxPower over time to avoid hard jumps and flapping between tiers.
   *
   * - Stepping up uses a conservative target (voltage and SOC reduced by a hysteresis margin), because the
   *   cell voltage recovers as soon as the limit is lowered - without hysteresis this oscillates (e.g. 130W <-> 500W).
   * - Going down ramps at SUGGESTED_RAMP_DOWN_W_PER_S, going up at SUGGESTED_RAMP_UP_W_PER_S.
   * - Reaching minSoc or a critical cell voltage drops the limit immediately.
   * - Between the conservative and the raw target the current value is held.
   *
   * @param minVoltage lowest single-cell voltage (V) across all battery packs of this device
   * @param soc device state of charge (%)
   * @param maxLimit the device's currently configured inverseMaxPower (W)
   * @param minSoc the device's configured discharge limit (%)
   * @param packNum number of battery packs (multiplier for the fixed power tiers)
   */
  getRampedSuggestedInverseMaxPower(minVoltage, soc, maxLimit, minSoc, packNum = 1) {
    const raw = this.getSuggestedInverseMaxPower(minVoltage, soc, maxLimit, minSoc, packNum);
    const now = Date.now();
    const previous = this.rampedInverseMaxPower;
    const elapsedSeconds = this.rampedInverseMaxPowerTimestamp != null ? Math.min((now - this.rampedInverseMaxPowerTimestamp) / 1e3, ZenIobDevice.SUGGESTED_RAMP_MAX_STEP_SECONDS) : 0;
    let limit;
    let reason = raw.reason;
    if (previous == null) {
      limit = raw.limit;
    } else if (raw.limit < previous && (raw.limit === 0 || minVoltage <= ZenIobDevice.SUGGESTED_CRITICAL_VOLTAGE)) {
      limit = raw.limit;
    } else if (raw.limit < previous) {
      limit = Math.max(raw.limit, previous - elapsedSeconds * ZenIobDevice.SUGGESTED_RAMP_DOWN_W_PER_S);
      if (limit > raw.limit) {
        reason += ` - ramping down to ${raw.limit}W`;
      }
    } else {
      const upTarget = this.getSuggestedInverseMaxPower(
        minVoltage - ZenIobDevice.SUGGESTED_VOLTAGE_HYSTERESIS,
        soc - ZenIobDevice.SUGGESTED_SOC_HYSTERESIS,
        maxLimit,
        minSoc,
        packNum
      ).limit;
      if (upTarget > previous) {
        limit = Math.min(upTarget, previous + elapsedSeconds * ZenIobDevice.SUGGESTED_RAMP_UP_W_PER_S);
        if (limit < upTarget) {
          reason += ` - ramping up to ${upTarget}W`;
        }
      } else {
        limit = previous;
        if (limit < raw.limit) {
          const isMinSocHysteresis = minSoc != null && soc - ZenIobDevice.SUGGESTED_SOC_HYSTERESIS <= minSoc;
          reason += isMinSocHysteresis ? ` - holding ${Math.round(limit)}W until SOC > ${minSoc + ZenIobDevice.SUGGESTED_SOC_HYSTERESIS}% (minSoc hysteresis)` : ` - holding ${Math.round(limit)}W (hysteresis)`;
        }
      }
    }
    limit = Math.min(Math.max(limit, 0), maxLimit);
    this.rampedInverseMaxPower = limit;
    this.rampedInverseMaxPowerTimestamp = now;
    return { limit: Math.round(limit), reason };
  }
  /**
   * Sets 'adapterAutomation.lastCalibration' to now, called when the device reaches 100% SOC.
   */
  async setLastCalibration() {
    var _a;
    await ((_a = this.adapter) == null ? void 0 : _a.setState(
      `${this.productKey}.${this.deviceKey}.adapterAutomation.lastCalibration`,
      Date.now(),
      true
    ));
    await this.updateTimeSinceLastCalibration();
  }
  /**
   * Updates 'adapterAutomation.timeSinceLastCalibration' (days and hours since 'adapterAutomation.lastCalibration').
   * Only written on a change, so the periodic refresh doesn't create a new state value every minute.
   */
  async updateTimeSinceLastCalibration() {
    var _a, _b, _c;
    const lastCalibrationState = await ((_a = this.adapter) == null ? void 0 : _a.getStateAsync(
      `${this.productKey}.${this.deviceKey}.adapterAutomation.lastCalibration`
    ));
    if ((lastCalibrationState == null ? void 0 : lastCalibrationState.val) == null) {
      return;
    }
    const totalHours = Math.max(0, Math.floor((Date.now() - Number(lastCalibrationState.val)) / (60 * 60 * 1e3)));
    const text = `${Math.floor(totalHours / 24)}d ${totalHours % 24}h`;
    const stateId = `${this.productKey}.${this.deviceKey}.adapterAutomation.timeSinceLastCalibration`;
    const current = await ((_b = this.adapter) == null ? void 0 : _b.getStateAsync(stateId));
    if ((current == null ? void 0 : current.val) !== text) {
      await ((_c = this.adapter) == null ? void 0 : _c.setState(stateId, text, true));
    }
  }
  /**
   * Recalculates and persists 'adapterAutomation.suggestedInverseMaxPower' and
   * 'adapterAutomation.suggestedInverseMaxPowerInfo' for this device.
   *
   * @param minVoltage lowest single-cell voltage (V) across all battery packs, as reported in the
   * current packData batch
   */
  async updateSuggestedInverseMaxPower(minVoltage) {
    var _a, _b;
    const electricLevelState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.electricLevel`);
    if ((electricLevelState == null ? void 0 : electricLevelState.val) == null) {
      return;
    }
    const inverseMaxPowerState = await this.adapter.getStateAsync(
      `${this.productKey}.${this.deviceKey}.inverseMaxPower`
    );
    if ((inverseMaxPowerState == null ? void 0 : inverseMaxPowerState.val) == null) {
      return;
    }
    const minSocState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.minSoc`);
    const soc = Number(electricLevelState.val);
    const maxLimit = Number(inverseMaxPowerState.val);
    const minSoc = (minSocState == null ? void 0 : minSocState.val) != null ? Number(minSocState.val) : void 0;
    let packNum = 1;
    const perPackState = await this.adapter.getStateAsync("adapterAutomation.suggestedInverseMaxPowerPerPack");
    if ((perPackState == null ? void 0 : perPackState.val) === true) {
      const packNumState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.packNum`);
      packNum = (packNumState == null ? void 0 : packNumState.val) != null ? Number(packNumState.val) : 1;
    }
    const { limit, reason } = this.getRampedSuggestedInverseMaxPower(minVoltage, soc, maxLimit, minSoc, packNum);
    await ((_a = this.adapter) == null ? void 0 : _a.setState(
      `${this.productKey}.${this.deviceKey}.adapterAutomation.suggestedInverseMaxPower`,
      limit,
      true
    ));
    await ((_b = this.adapter) == null ? void 0 : _b.setState(
      `${this.productKey}.${this.deviceKey}.adapterAutomation.suggestedInverseMaxPowerInfo`,
      reason,
      true
    ));
  }
  /**
   * Calculates the energy for all items in 'calculationStateKeys'.
   *
   * @returns Promise<void>
   * @beta
   */
  calculateEnergy() {
    import_constants.calculationStateKeys.forEach(async (stateKey) => {
      var _a, _b, _c, _d, _e, _f, _g, _h, _i;
      let stateNameEnergyWh = "";
      let stateNameEnergykWh = "";
      let stateNamePower = "";
      switch (stateKey) {
        case "pvPower1":
          stateNameEnergyWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv1EnergyTodayWh`;
          stateNameEnergykWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv1EnergyTodaykWh`;
          stateNamePower = `${this.productKey}.${this.deviceKey}.pvPower1`;
          break;
        case "pvPower2":
          stateNameEnergyWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv2EnergyTodayWh`;
          stateNameEnergykWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv2EnergyTodaykWh`;
          stateNamePower = `${this.productKey}.${this.deviceKey}.pvPower2`;
          break;
        case "pvPower3":
          if (await this.adapter.getObjectAsync(`${this.productKey}.${this.deviceKey}.pvPower3`)) {
            stateNameEnergyWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv3EnergyTodayWh`;
            stateNameEnergykWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv3EnergyTodaykWh`;
            stateNamePower = `${this.productKey}.${this.deviceKey}.pvPower3`;
          }
          break;
        case "pvPower4":
          if (await this.adapter.getObjectAsync(`${this.productKey}.${this.deviceKey}.pvPower4`)) {
            stateNameEnergyWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv4EnergyTodayWh`;
            stateNameEnergykWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv4EnergyTodaykWh`;
            stateNamePower = `${this.productKey}.${this.deviceKey}.pvPower4`;
          }
          break;
        default:
          stateNameEnergyWh = `${this.productKey}.${this.deviceKey}.calculations.${stateKey}EnergyTodayWh`;
          stateNameEnergykWh = `${this.productKey}.${this.deviceKey}.calculations.${stateKey}EnergyTodaykWh`;
          stateNamePower = `${this.productKey}.${this.deviceKey}.${stateKey}Power`;
          break;
      }
      if (stateNamePower != "") {
        this.adapter.log.debug(`[calculateEnergy] No stateNamePower found for ${stateKey}!`);
        const currentPowerState = await ((_a = this.adapter) == null ? void 0 : _a.getStateAsync(stateNamePower));
        const currentEnergyState = await ((_b = this.adapter) == null ? void 0 : _b.getStateAsync(stateNameEnergyWh));
        if (!(currentEnergyState == null ? void 0 : currentEnergyState.val) || (currentEnergyState == null ? void 0 : currentEnergyState.val) == 0) {
          await ((_c = this.adapter) == null ? void 0 : _c.setState(stateNameEnergyWh, 1e-6, true));
        } else if (currentEnergyState && currentEnergyState.lc && currentPowerState && currentPowerState.val != void 0 && currentPowerState.val != null) {
          const timeFrame = 3e4;
          const addEnergyValue = Number(currentPowerState.val) * timeFrame / 36e5;
          let newEnergyValue = Number(currentEnergyState.val) + addEnergyValue;
          if (newEnergyValue < 0) {
            newEnergyValue = 0;
          }
          await ((_d = this.adapter) == null ? void 0 : _d.setState(stateNameEnergyWh, newEnergyValue, true));
          await ((_e = this.adapter) == null ? void 0 : _e.setState(stateNameEnergykWh, Number((newEnergyValue / 1e3).toFixed(2)), true));
          if ((stateKey == "outputPack" || stateKey == "packInput") && addEnergyValue > 0) {
            await this.calculateSocAndEnergy(stateKey, addEnergyValue);
          } else {
            if (stateKey == "outputPack") {
              await ((_f = this.adapter) == null ? void 0 : _f.setState(
                `${this.productKey}.${this.deviceKey}.calculations.remainInputTime`,
                "",
                true
              ));
            } else if (stateKey == "packInput") {
              await ((_g = this.adapter) == null ? void 0 : _g.setState(`${this.productKey}.${this.deviceKey}.calculations.remainOutTime`, "", true));
            }
          }
        } else if (currentPowerState && currentEnergyState) {
          await ((_h = this.adapter) == null ? void 0 : _h.setState(stateNameEnergyWh, 0, true));
          await ((_i = this.adapter) == null ? void 0 : _i.setState(stateNameEnergykWh, 0, true));
        }
      }
    });
  }
  /**
   * Battery type and nominal capacity (Wh) by the pack's serial number, same detection as Zendure-HA
   * (custom_components/zendure_ha/device.py, ZendureBattery.get_battery_type). Unknown types return an empty
   * type and no capacity.
   *
   * @param sn the pack's serial number
   * @param packType the pack type code, if reported by the device
   */
  getBatteryInfo(sn, packType) {
    if (this.productKey.toLowerCase() == "ywf7hv") {
      return { type: "AIO2400", capacityWh: 2400 };
    }
    switch (sn[0]) {
      case "A":
        return sn[3] == "3" ? { type: "AIO2400", capacityWh: 2400 } : { type: "AB1000", capacityWh: 960 };
      case "B":
        return packType == 70 ? { type: "I8000", capacityWh: 8e3 } : { type: "AB1000S", capacityWh: 960 };
      case "C":
        return { type: sn[3] == "F" ? "AB2000S" : sn[3] == "E" ? "AB2000X" : "AB2000", capacityWh: 1920 };
      case "F":
        return { type: "AB3000X", capacityWh: 2880 };
      case "G":
        return { type: "AB3000L", capacityWh: 2880 };
      case "J":
        return { type: "I2400", capacityWh: 2400 };
      default:
        return { type: "" };
    }
  }
  /**
   * Nominal capacity (Wh) of all attached batteries; undefined while no battery is known yet, or if the type of
   * any attached battery is unknown.
   */
  get nominalCapacityWh() {
    if (this.batteries.length === 0 || this.batteries.some((battery) => battery.capacityWh == null)) {
      return void 0;
    }
    return this.batteries.reduce((sum, battery) => {
      var _a;
      return sum + ((_a = battery.capacityWh) != null ? _a : 0);
    }, 0);
  }
  /**
   * Maximum power (W) the batteries can be charged with in total (AC and solar input combined), depending on the
   * attached batteries; undefined if not known for this device class (then only chargeMaxLimit applies).
   */
  getMaxBatteryChargePower() {
    return void 0;
  }
  calculateSocAndEnergy = async (stateKey, value) => {
    var _a, _b, _c, _d, _e, _f, _g, _h, _i, _j, _k, _l, _m, _n, _o, _p, _q;
    this.adapter.log.debug(
      `[calculateSocAndEnergy] Calculating for: ${this.productKey}.${this.deviceKey} and stateKey ${stateKey}!`
    );
    let energyWhMax = void 0;
    const minSoc = (_a = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.minSoc`)) == null ? void 0 : _a.val;
    const currentSoc = (_b = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.electricLevel`)) == null ? void 0 : _b.val;
    if (currentSoc && minSoc && Number(currentSoc) < Number(minSoc)) {
      this.adapter.log.debug(
        `[calculateSocAndEnergy] Don't calculate, currentSoc (${Number(currentSoc)}) is lower than minSoc (${Number(minSoc)})!`
      );
      return;
    }
    const currentEnergyState = await ((_c = this.adapter) == null ? void 0 : _c.getStateAsync(
      `${this.productKey}.${this.deviceKey}.calculations.energyWh`
    ));
    const currentEnergyMaxState = await ((_d = this.adapter) == null ? void 0 : _d.getStateAsync(
      `${this.productKey}.${this.deviceKey}.calculations.energyWhMax`
    ));
    const lowVoltageBlock = await ((_e = this.adapter) == null ? void 0 : _e.getStateAsync(
      `${this.productKey}.${this.deviceKey}.control.lowVoltageBlock`
    ));
    const currentMaxValue = Number(currentEnergyMaxState ? currentEnergyMaxState.val : 0);
    let currentEnergyWh = (currentEnergyState == null ? void 0 : currentEnergyState.val) ? Number(currentEnergyState == null ? void 0 : currentEnergyState.val) : 0;
    if (currentEnergyWh == null || currentEnergyWh == void 0 || currentEnergyWh <= 0) {
      currentEnergyWh = 0;
    }
    if (this.productKey.toLowerCase() == "ywf7hv") {
      energyWhMax = 2400;
    } else {
      for (let i = 0; i < this.batteries.length; i++) {
        const packCapacity = this.batteries[i].capacityWh;
        if (packCapacity !== void 0) {
          energyWhMax = (energyWhMax ? energyWhMax : 0) + packCapacity;
        }
      }
    }
    let newEnergyWh = stateKey == "outputPack" ? currentEnergyWh + value : currentEnergyWh - value;
    if (stateKey == "outputPack" && energyWhMax != void 0 && newEnergyWh > energyWhMax) {
      newEnergyWh = energyWhMax;
      this.adapter.log.debug(
        `[calculateSocAndEnergy] newEnergyWh (${newEnergyWh}) is greater than energyWhMax (${energyWhMax}), don't extend value!`
      );
    }
    if (newEnergyWh > 0) {
      (_f = this.adapter) == null ? void 0 : _f.setState(`${this.productKey}.${this.deviceKey}.calculations.energyWh`, newEnergyWh, true);
      this.adapter.log.debug(
        `[calculateSocAndEnergy] set '${this.productKey}.${this.deviceKey}.calculations.energyWh' to ${newEnergyWh}!`
      );
      if (currentEnergyMaxState) {
        const soc = Number((newEnergyWh / currentMaxValue * 100).toFixed(1));
        await ((_g = this.adapter) == null ? void 0 : _g.setState(
          `${this.productKey}.${this.deviceKey}.calculations.soc`,
          soc > 100 ? 100 : soc,
          true
        ));
        if (newEnergyWh > currentMaxValue && !(lowVoltageBlock == null ? void 0 : lowVoltageBlock.val)) {
          await ((_h = this.adapter) == null ? void 0 : _h.setState(
            `${this.productKey}.${this.deviceKey}.calculations.energyWhMax`,
            newEnergyWh,
            true
          ));
        }
        const currentOutputPackPower = await ((_i = this.adapter) == null ? void 0 : _i.getStateAsync(
          `${this.productKey}.${this.deviceKey}.outputPackPower`
        ));
        const currentPackInputPower = await ((_j = this.adapter) == null ? void 0 : _j.getStateAsync(
          `${this.productKey}.${this.deviceKey}.packInputPower`
        ));
        if (stateKey == "outputPack" && (currentOutputPackPower == null ? void 0 : currentOutputPackPower.val) != null && currentOutputPackPower != void 0) {
          const toCharge = currentMaxValue - newEnergyWh;
          const remainHoursAsDecimal = toCharge / Number(currentOutputPackPower.val);
          if (remainHoursAsDecimal < 48) {
            const remainFormatted = (0, import_timeHelper.toHoursAndMinutes)(Math.round(remainHoursAsDecimal * 60));
            await ((_k = this.adapter) == null ? void 0 : _k.setState(
              `${this.productKey}.${this.deviceKey}.calculations.remainInputTime`,
              remainFormatted,
              true
            ));
          } else {
            await ((_l = this.adapter) == null ? void 0 : _l.setState(`${this.productKey}.${this.deviceKey}.calculations.remainInputTime`, "", true));
          }
        } else if (stateKey == "packInput" && currentPackInputPower != null && currentPackInputPower != void 0) {
          const remainHoursAsDecimal = newEnergyWh / Number(currentPackInputPower.val);
          const remainFormatted = (0, import_timeHelper.toHoursAndMinutes)(Math.round(remainHoursAsDecimal * 60));
          if (remainHoursAsDecimal < 48) {
            await ((_m = this.adapter) == null ? void 0 : _m.setState(
              `${this.productKey}.${this.deviceKey}.calculations.remainOutTime`,
              remainFormatted,
              true
            ));
          } else {
            await ((_n = this.adapter) == null ? void 0 : _n.setState(`${this.productKey}.${this.deviceKey}.calculations.remainOutTime`, "", true));
          }
        }
      }
    } else if (newEnergyWh <= 0 && stateKey == "outputPack") {
      await ((_o = this.adapter) == null ? void 0 : _o.setState(`${this.productKey}.${this.deviceKey}.calculations.remainInputTime`, "", true));
    } else if (newEnergyWh <= 0 && stateKey == "packInput") {
      await ((_p = this.adapter) == null ? void 0 : _p.setState(`${this.productKey}.${this.deviceKey}.calculations.remainOutTime`, "", true));
      const newEnergyWhPositive = Math.abs(newEnergyWh);
      if (energyWhMax && currentMaxValue + newEnergyWhPositive <= energyWhMax) {
        await ((_q = this.adapter) == null ? void 0 : _q.setState(
          `${this.productKey}.${this.deviceKey}.calculations.energyWhMax`,
          currentMaxValue + newEnergyWhPositive,
          true
        ));
      }
    }
  };
  async setSocToZero() {
    var _a, _b, _c;
    await ((_a = this.adapter) == null ? void 0 : _a.setState(`${this.productKey}.${this.deviceKey}.calculations.soc`, 0, true));
    const energyWhState = await this.adapter.getStateAsync(
      `${this.productKey}.${this.deviceKey}.calculations.energyWh`
    );
    const energyWhMaxState = await this.adapter.getStateAsync(
      `${this.productKey}.${this.deviceKey}.calculations.energyWhMax`
    );
    const newMax = Number(energyWhMaxState == null ? void 0 : energyWhMaxState.val) - Number(energyWhState == null ? void 0 : energyWhState.val);
    await ((_b = this.adapter) == null ? void 0 : _b.setState(`${this.productKey}.${this.deviceKey}.calculations.energyWhMax`, newMax, true));
    await ((_c = this.adapter) == null ? void 0 : _c.setState(`${this.productKey}.${this.deviceKey}.calculations.energyWh`, 0, true));
  }
  async setEnergyWhMax() {
    var _a, _b;
    const currentEnergyState = await ((_a = this.adapter) == null ? void 0 : _a.getStateAsync(
      `${this.productKey}.${this.deviceKey}.calculations.energyWh`
    ));
    if (currentEnergyState) {
      await ((_b = this.adapter) == null ? void 0 : _b.setState(
        `${this.productKey}.${this.deviceKey}.calculations.energyWhMax`,
        currentEnergyState == null ? void 0 : currentEnergyState.val,
        true
      ));
    }
  }
  resetValuesForDevice() {
    import_constants.calculationStateKeys.forEach(async (stateKey) => {
      var _a, _b;
      let stateNameEnergyWh = "";
      let stateNameEnergykWh = "";
      switch (stateKey) {
        case "pvPower1":
          stateNameEnergyWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv1EnergyTodayWh`;
          stateNameEnergykWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv1EnergyTodaykWh`;
          break;
        case "pvPower2":
          stateNameEnergyWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv2EnergyTodayWh`;
          stateNameEnergykWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv2EnergyTodaykWh`;
          break;
        case "pvPower3":
          if (await this.adapter.getObjectAsync(`${this.productKey}.${this.deviceKey}.pvPower3`)) {
            stateNameEnergyWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv3EnergyTodayWh`;
            stateNameEnergykWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv3EnergyTodaykWh`;
          } else {
            return;
          }
          break;
        case "pvPower4":
          if (await this.adapter.getObjectAsync(`${this.productKey}.${this.deviceKey}.pvPower4`)) {
            stateNameEnergyWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv4EnergyTodayWh`;
            stateNameEnergykWh = `${this.productKey}.${this.deviceKey}.calculations.solarInputPv4EnergyTodaykWh`;
          } else {
            return;
          }
          break;
        default:
          stateNameEnergyWh = `${this.productKey}.${this.deviceKey}.calculations.${stateKey}EnergyTodayWh`;
          stateNameEnergykWh = `${this.productKey}.${this.deviceKey}.calculations.${stateKey}EnergyTodaykWh`;
          break;
      }
      if (stateNameEnergyWh != "" && stateNameEnergykWh != "") {
        await ((_a = this.adapter) == null ? void 0 : _a.setState(stateNameEnergyWh, 0, true));
        await ((_b = this.adapter) == null ? void 0 : _b.setState(stateNameEnergykWh, 0, true));
      }
    });
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  ZenIobDevice
});
//# sourceMappingURL=ZenIobDevice.js.map
