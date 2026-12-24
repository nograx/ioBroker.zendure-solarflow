import { createHash } from "node:crypto";
import { calculationStateKeys } from "../../constants/sensorStates/constants";
import { createCalculationStates } from "../../helpers/createCalculationStates";
import { toHoursAndMinutes } from "../../helpers/timeHelper";
import type { ZendureSolarflow } from "../../main";
import {
  knownPackDataProperties,
  onSubscribeIotTopic,
  onSubscribeReportTopic,
} from "../../services/mqtt/mqttSharedService";
import type { IDevicePack } from "../IDevicePack";
import type { IHemsEpPayload } from "../IDeviceAutomationPayload";
import type { IPackData } from "../IPackData";
import type { ISolarflowState } from "../ISolarflowState";
import type { IZenIobDeviceDetails } from "../IZenIobDeviceDetails";
import { DeviceConnectionMode } from "../../helpers/enums";
import axios from "axios";
import { ensureState, processDeviceProperties } from "../../helpers/processDeviceProperties";
import { allStates } from "../../constants/sensorStates/allStates";
import { scheduleJob, type Job } from "node-schedule";
import { getDeviceStatusStates } from "../../services/adapterAutomation/deviceStatus";
import { zenSdkHttpAgent } from "../../services/zenSdkHttp";
import { ZenSdkRequestScheduler } from "../../helpers/zenSdkRequestScheduler";
import { SUMMARY_SOURCE_STATES, scheduleDeviceSummaryUpdate } from "../../services/deviceSummary";

// Settings that control the per-device zenSDK polling schedule, exposed as writable states
// in the '<productKey>.<deviceKey>.settings' folder.
const zenSdkPollingSettingsStates: ISolarflowState[] = [
  {
    title: "zenSDKPollingEnabled",
    nameDe: "zenSDK Abfrage aktiviert",
    nameEn: "zenSDK polling enabled",
    type: "boolean",
    role: "switch.enable",
    read: true,
    write: true,
    def: true,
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
    def: 5,
  },
];

export class ZenIobDevice {
  public zenIobDeviceDetails?: IZenIobDeviceDetails;
  public adapter: ZendureSolarflow;
  public deviceConnectionMode: DeviceConnectionMode | undefined = undefined;

  /** productKey / deviceKey of the device's state tree ('<productKey>.<deviceKey>.*'). */
  public productKey: string;
  public deviceKey: string;
  /**
   * productKey / deviceKey used for MQTT topics and payloads, as known to the Zendure cloud. Usually identical to
   * productKey / deviceKey, but differs for a device that was first created via mDNS (placeholder productKey,
   * serial number as deviceKey) and appeared in the cloud device list later: it keeps its existing state tree.
   */
  public mqttProductKey: string;
  public mqttDeviceKey: string;
  public snNumber: string | undefined = undefined;
  public productName: string;
  public deviceName: string;
  public ipAddress: string | undefined = undefined;
  public messageId: number = 0;
  public batteries: IDevicePack[] = [];

  public iotTopic: string | undefined = undefined;
  public functionTopic: string | undefined = undefined;
  public password: string = "";

  public isZenSdkSupported!: boolean; // No initializer - let derived classes set this
  public maxInputLimit: number = 0;
  public maxOutputLimit: number = 0;

  // Battery pack low voltage thresholds (sum of cells), for a 48V system. Devices with a different
  // pack voltage (e.g. the 24V Mix 3000/4000) must override these with scaled values.
  public lowVoltageThreshold: number = 46.1;
  public lowVoltageRecoveryThreshold: number = 47.5;

  public controlStates: ISolarflowState[] = [];
  /** Whether this device reports battery packData (false for read-only devices like the Smart Meter 3CT/D0). */
  public hasPackData: boolean = true;
  /** Whether this device is an AC-only unit (no solar input), e.g. the Solarflow AC+/AC models. */
  public isAcOnly: boolean = false;
  /** Whether this device can by charge through AC */
  public canChargeByAc: boolean = false;
  /** Whether minSoc, socSet and inverseMaxPower are sent again ~10s after HEMS mode was initialized. */
  protected resendSettingsAfterHemsInit: boolean = false;
  /**
   * Whether acMode may be reset to 0 when HEMS control is initialized (see sendHemsEpSetpoint). Via zenSDK, acMode
   * is never reset to 0 (see ZenSdkIobDevice.setDeviceAutomationInOutLimit).
   */
  protected readonly resetAcModeToZero: boolean = true;

  private zenSdkErrorCount: number = 0;
  private zenSdkPausedUntil: number = 0;
  private static readonly ZEN_SDK_MAX_ERROR_LOGS = 5;
  /** Lowest value the 'control.chargeMaxLimit' state accepts (W), capped at the device's maxInputLimit. */
  private static readonly CHARGE_MAX_LIMIT_MIN_W = 100;
  private static readonly ZEN_SDK_PAUSE_DURATION_MS = 10 * 60 * 1000;

  /** State of the zenSDK connect attempts triggered by mDNS discovery (see connectViaMdns). */
  private mdnsConnectInProgress: boolean = false;
  private mdnsConnectNotBefore: number = 0;
  private mdnsConnectRetryDelayMs: number = 0;
  private static readonly MDNS_CONNECT_MIN_RETRY_DELAY_MS = 30 * 1000;
  private static readonly MDNS_CONNECT_MAX_RETRY_DELAY_MS = 30 * 60 * 1000;

  /** Per-device zenSDK polling job, scheduled with the interval configured in 'settings.ZenSDKPollingInverval'. */
  private zenSdkPollingJob?: Job;
  private zenSdkPollingIntervalSeconds?: number;

  /** Sends commands and queries of zenSDK one after another, with a quiet time after each command. */
  private readonly zenSdkScheduler = new ZenSdkRequestScheduler(
    (signal) => this.fetchZenSdkProperties(signal),
    {
      now: () => Date.now(),
      setTimer: (callback, ms) => this.adapter.setTimeout(callback, ms),
      clearTimer: (handle) => this.adapter.clearTimeout(handle as ioBroker.Timeout),
    },
    // No query after a command if the polling is disabled for this device
    () => this.zenSdkPollingJob !== undefined,
  );

  /** Last value written to 'adapterAutomation.suggestedInverseMaxPower', used as ramp start point. */
  private rampedInverseMaxPower?: number;
  private rampedInverseMaxPowerTimestamp?: number;
  /** Ramp rates (W/s) for suggestedInverseMaxPower; going down is faster than going up. */
  private static readonly SUGGESTED_RAMP_DOWN_W_PER_S = 15;
  private static readonly SUGGESTED_RAMP_UP_W_PER_S = 5;
  /** Upper bound for the elapsed time used in one ramp step, so a long gap between packData doesn't cause a jump. */
  private static readonly SUGGESTED_RAMP_MAX_STEP_SECONDS = 60;
  /** Hysteresis applied before stepping up a tier, so voltage recovering under reduced load doesn't flap the limit. */
  private static readonly SUGGESTED_VOLTAGE_HYSTERESIS = 0.03;
  private static readonly SUGGESTED_SOC_HYSTERESIS = 2;
  /** At or below this cell voltage the suggestion drops immediately instead of ramping down. */
  private static readonly SUGGESTED_CRITICAL_VOLTAGE = 3.1;

  public constructor(
    _adapter: ZendureSolarflow,
    _productKey: string,
    _deviceKey: string,
    _productName: string,
    _deviceName: string,
    isZenSdkSupported: boolean,
    _zenIobDeviceDetails?: IZenIobDeviceDetails,
  ) {
    this.zenIobDeviceDetails = _zenIobDeviceDetails;

    this.adapter = _adapter;
    this.productKey = _productKey;
    this.deviceKey = _deviceKey;
    this.mqttProductKey = _zenIobDeviceDetails?.productKey || _productKey;
    this.mqttDeviceKey = _zenIobDeviceDetails?.deviceKey || _deviceKey;

    this.deviceName = _deviceName;
    this.productName = _productName;

    this.isZenSdkSupported = isZenSdkSupported;

    this.iotTopic = `iot/${this.mqttProductKey}/${this.mqttDeviceKey}/properties/write`;
    this.functionTopic = `iot/${this.mqttProductKey}/${this.mqttDeviceKey}/function/invoke`;

    // Create or update states
    this.createSolarFlowStates();

    // Update states from device details
    if (_zenIobDeviceDetails) {
      this.updateSolarFlowStatesFromDeviceDetails(_zenIobDeviceDetails);
    }

    // Calculate device password
    this.password = createHash("md5").update(this.mqttDeviceKey, "utf8").digest("hex").toUpperCase().substring(8, 24);

    this.adapter.log.debug(
      `[ZenIobDevice] useZenSDK for device ${this.deviceKey}: Supported=${this.isZenSdkSupported} Config=${this.adapter.config.useZenSDK}`,
    );

    if (this.adapter.config.useZenSDK && this.isZenSdkSupported) {
      // Try to get data from device via zenSDK
      this.getZenSdkProperties()
        .then((success) => {
          if (success) {
            // Device is reachable, so set connection mode to zenSDK
            this.deviceConnectionMode = DeviceConnectionMode.zenSDK;

            this.updateSolarFlowState("connectionMode", "zenSDK");
            this.updateSolarFlowState("wifiState", 1);
          } else {
            this.updateSolarFlowState("wifiState", 0);
          }
        })
        .catch(() => {
          this.updateSolarFlowState("wifiState", 0);
          // After zenSDK failure, setup MQTT fallback
          this.setupMqttConnection();
        });
    } else {
      // zenSDK not enabled/supported, use MQTT directly
      this.setupMqttConnection();
    }
  }

  private setupMqttConnection(): void {
    // Subscribe to report topic (get telemetry)
    this.subscribeReportTopic();

    // Subscribe to Iot topic (push control values)
    this.subscribeIotTopic();

    // Get complete data from device after a timeout
    this.adapter.setTimeout(() => {
      this.triggerFullTelemetryUpdate();
    }, 5000);
  }

  private async updateSolarFlowStatesFromDeviceDetails(zenIobDeviceDetails: IZenIobDeviceDetails): Promise<void> {
    if (zenIobDeviceDetails?.online) {
      this.updateSolarFlowState("wifiState", 1);
    } else if (zenIobDeviceDetails?.online == false) {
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
      await this.adapter?.extendObject(`${this.productKey}.${this.deviceKey}.mqttServer`, {
        type: "state",
        common: {
          name: {
            de: "MQTT Server",
            en: "MQTT Server",
          },
          type: "string",
          desc: "MQTT Server",
          role: "value",
          read: true,
          write: false,
          unit: "",
          states: {},
        },
        native: {},
      });
      this.updateSolarFlowState("mqttServer", `${zenIobDeviceDetails.server}:${zenIobDeviceDetails.port}`);
    }
  }

  private async createSolarFlowStates(): Promise<void> {
    const productKey = this.productKey.replace(this.adapter.FORBIDDEN_CHARS, "");
    const deviceKey = this.deviceKey.replace(this.adapter.FORBIDDEN_CHARS, "");

    this.adapter.log.debug(
      `[createSolarFlowStates] Creating or updating SolarFlow states for ${this.productName} (${productKey}/${deviceKey}) and name '${this.deviceName}'.`,
    );

    // Create device (e.g. the product type -> SolarFlow)
    await this.adapter?.extendObject(productKey, {
      type: "device",
      common: {
        name: {
          de: `${this.productName} (${productKey})`,
          en: `${this.productName} (${productKey})`,
        },
      },
      native: {},
    });

    // Create channel (e.g. the device specific key)
    await this.adapter?.extendObject(`${productKey}.${deviceKey}`, {
      type: "channel",
      common: {
        name: {
          de: `${this.deviceName} (${deviceKey})`,
          en: `${this.deviceName} (${deviceKey})`,
        },
      },
      native: {},
    });

    // Create lastUpdate state manually, as it is never published via
    // /properties/report or MQTT and would otherwise never be created
    const lastUpdateState = allStates.lastUpdate;
    await this.adapter?.extendObject(`${productKey}.${deviceKey}.lastUpdate`, {
      type: "state",
      common: {
        name: {
          de: lastUpdateState.nameDe,
          en: lastUpdateState.nameEn,
        },
        type: lastUpdateState.type,
        desc: lastUpdateState.title,
        role: lastUpdateState.role,
        read: true,
        write: false,
        unit: lastUpdateState.unit,
      },
      native: {},
    });

    if (this.hasPackData) {
      // Create pack data folder
      await this.adapter?.extendObject(`${productKey}.${deviceKey}.packData`, {
        type: "channel",
        common: {
          name: {
            de: "Batterie Packs",
            en: "Battery packs",
          },
        },
        native: {},
      });
    }

    if (this.controlStates.length > 0) {
      // Create control folder
      await this.adapter?.extendObject(`${productKey}.${deviceKey}.control`, {
        type: "channel",
        common: {
          name: {
            de: `Steuerung für Gerät ${deviceKey}`,
            en: `Control for device ${deviceKey}`,
          },
        },
        native: {},
      });

      this.getAllControlStates().forEach(async (state: ISolarflowState) => {
        const stateId = `${productKey}.${deviceKey}.control.${state.title}`;

        await this.adapter?.extendObject(stateId, {
          type: "state",
          common: {
            name: {
              de: state.nameDe,
              en: state.nameEn,
            },
            type: state.type,
            desc: state.title,
            role: state.role,
            read: true,
            write: true,
            unit: state.unit,
            states: state.states,
            def: state.def,
          },
          native: {},
        });

        if (state.def !== undefined) {
          const current = await this.adapter?.getStateAsync(stateId);
          if (!current || current.val === null || current.val === undefined) {
            await this.adapter?.setState(stateId, state.def, true);
          }
        }

        // Subscribe to states to respond to changes
        this.adapter?.subscribeStates(`${productKey}.${deviceKey}.control.${state.title}`);
      });

      if (this.adapter.config.enableAutomation) {
        // Create automation folder
        await this.adapter?.extendObject(`${productKey}.${deviceKey}.adapterAutomation`, {
          type: "channel",
          common: {
            name: {
              de: `Automatisierung für Gerät ${deviceKey}`,
              en: `Automation for device ${deviceKey}`,
            },
          },
          native: {},
        });

        await this.adapter?.extendObject(`${productKey}.${deviceKey}.adapterAutomation.suggestedInverseMaxPower`, {
          type: "state",
          common: {
            name: {
              de: "Empfohlene maximale Ausgangsleistung",
              en: "Suggested maximum inverter output power",
            },
            type: "number",
            desc: "suggestedInverseMaxPower",
            role: "value.power",
            read: true,
            write: false,
            unit: "W",
          },
          native: {},
        });

        await this.adapter?.extendObject(`${productKey}.${deviceKey}.adapterAutomation.suggestedInverseMaxPowerInfo`, {
          type: "state",
          common: {
            name: {
              de: "Begründung für empfohlene maximale Ausgangsleistung",
              en: "Reason for the suggested maximum inverter output power",
            },
            type: "string",
            desc: "suggestedInverseMaxPowerInfo",
            role: "text",
            read: true,
            write: false,
          },
          native: {},
        });

        await this.adapter?.extendObject(`${productKey}.${deviceKey}.adapterAutomation.status`, {
          type: "state",
          common: {
            name: {
              de: "Aktuelle Aufgabe des Geräts",
              en: "Current task of the device",
            },
            type: "number",
            desc: "status",
            role: "value",
            states: await getDeviceStatusStates(this.adapter),
            read: true,
            write: false,
          },
          native: {},
        });

        const automationEnabledStateId = `${productKey}.${deviceKey}.adapterAutomation.automationEnabled`;
        await this.adapter?.extendObject(automationEnabledStateId, {
          type: "state",
          common: {
            name: {
              de: "Automatisierung für dieses Gerät aktiv",
              en: "Automation enabled for this device",
            },
            type: "boolean",
            desc: "automationEnabled",
            role: "switch.enable",
            read: true,
            write: true,
            def: false,
          },
          native: {},
        });

        const currentAutomationEnabled = await this.adapter?.getStateAsync(automationEnabledStateId);
        if (currentAutomationEnabled?.val == null) {
          await this.adapter?.setState(automationEnabledStateId, false, true);
        }

        // Subscribe, so the device's automation limit can be released to 0 when automation is disabled for it
        this.adapter?.subscribeStates(automationEnabledStateId);

        const forceAcChargingStateId = `${productKey}.${deviceKey}.adapterAutomation.forceAcCharging`;
        await this.adapter?.extendObject(forceAcChargingStateId, {
          type: "state",
          common: {
            name: {
              de: "Laden mit maximaler Ladeleistung erzwingen",
              en: "Force charging at maximum charge power",
            },
            type: "boolean",
            desc: "forceAcCharging",
            role: "switch",
            read: true,
            write: true,
            def: false,
          },
          native: {},
        });

        const currentForceAcCharging = await this.adapter?.getStateAsync(forceAcChargingStateId);
        if (currentForceAcCharging?.val == null) {
          await this.adapter?.setState(forceAcChargingStateId, false, true);
        }

        // Devices with their own solar input may be limited to feeding in only that solar input.
        if (!this.isAcOnly) {
          const feedInSolarOnlyStateId = `${productKey}.${deviceKey}.adapterAutomation.feedInSolarOnly`;
          await this.adapter?.extendObject(feedInSolarOnlyStateId, {
            type: "state",
            common: {
              name: {
                de: "Nur aktuelle Solarleistung einspeisen (Akku nicht entladen)",
                en: "Feed in current solar input only (don't discharge battery)",
              },
              type: "boolean",
              desc: "Only applies while solar input is above 50 W - at or below 50 W (e.g. at night) the battery may be used for feed-in as usual",
              role: "switch",
              read: true,
              write: true,
              def: false,
            },
            native: {},
          });

          const currentFeedInSolarOnly = await this.adapter?.getStateAsync(feedInSolarOnlyStateId);
          if (currentFeedInSolarOnly?.val == null) {
            await this.adapter?.setState(feedInSolarOnlyStateId, false, true);
          }
        }

        // Never discharges the battery for feed-in: like feedInSolarOnly, but also at or below 50 W solar input
        // (no feed-in at all then). AC-only devices (no solar input) only charge then.
        const disableDischargeStateId = `${productKey}.${deviceKey}.adapterAutomation.disableDischarge`;
        await this.adapter?.extendObject(disableDischargeStateId, {
          type: "state",
          common: {
            name: {
              de: "Akku nicht entladen (nur Solarleistung einspeisen, sonst keine Einspeisung)",
              en: "Don't discharge battery (feed in solar input only, otherwise no feed-in)",
            },
            type: "boolean",
            desc: "Feeds in at most the current solar input while it is above 50 W, and nothing at or below 50 W (e.g. at night). Charging is still possible",
            role: "switch",
            read: true,
            write: true,
            def: false,
          },
          native: {},
        });

        const currentDisableDischarge = await this.adapter?.getStateAsync(disableDischargeStateId);
        if (currentDisableDischarge?.val == null) {
          await this.adapter?.setState(disableDischargeStateId, false, true);
        }

        // AC-only devices always charge from surplus; devices with their own solar input only if allowed here.
        if (this.canChargeByAc && !this.isAcOnly) {
          const acChargingAllowedStateId = `${productKey}.${deviceKey}.adapterAutomation.acChargingAllowed`;
          await this.adapter?.extendObject(acChargingAllowedStateId, {
            type: "state",
            common: {
              name: {
                de: "Laden mit Netzüberschuss erlauben (wie AC-Geräte)",
                en: "Allow charging from grid surplus (like AC-only devices)",
              },
              type: "boolean",
              desc: "acChargingAllowed",
              role: "switch",
              read: true,
              write: true,
              def: false,
            },
            native: {},
          });

          const currentAcChargingAllowed = await this.adapter?.getStateAsync(acChargingAllowedStateId);
          if (currentAcChargingAllowed?.val == null) {
            await this.adapter?.setState(acChargingAllowedStateId, false, true);
          }
        }

        // AC-only devices always charge from surplus; this blocks any AC charging by the automation (surplus and forced).
        if (this.isAcOnly) {
          const disableAcChargingStateId = `${productKey}.${deviceKey}.adapterAutomation.disableAcCharging`;
          await this.adapter?.extendObject(disableAcChargingStateId, {
            type: "state",
            common: {
              name: {
                de: "Laden über AC deaktivieren",
                en: "Disable AC charging",
              },
              type: "boolean",
              desc: "disableAcCharging",
              role: "switch",
              read: true,
              write: true,
              def: false,
            },
            native: {},
          });

          const currentDisableAcCharging = await this.adapter?.getStateAsync(disableAcChargingStateId);
          if (currentDisableAcCharging?.val == null) {
            await this.adapter?.setState(disableAcChargingStateId, false, true);
          }
        }

        // Set when the device reaches 100% SOC (see processDeviceProperties), its SOC is calibrated then.
        await this.adapter?.extendObject(`${productKey}.${deviceKey}.adapterAutomation.lastCalibration`, {
          type: "state",
          common: {
            name: {
              de: "Letzte Kalibrierung (100% SOC erreicht)",
              en: "Last calibration (reached 100% SOC)",
            },
            type: "number",
            desc: "lastCalibration",
            role: "date",
            read: true,
            write: false,
          },
          native: {},
        });

        await this.adapter?.extendObject(`${productKey}.${deviceKey}.adapterAutomation.timeSinceLastCalibration`, {
          type: "state",
          common: {
            name: {
              de: "Zeit seit der letzten Kalibrierung",
              en: "Time since last calibration",
            },
            type: "string",
            desc: "Days and hours since lastCalibration, e.g. '3d 5h'",
            role: "text",
            read: true,
            write: false,
          },
          native: {},
        });

        await this.updateTimeSinceLastCalibration();
      }
    }

    if (this.isZenSdkSupported) {
      // Create settings folder
      await this.adapter?.extendObject(`${productKey}.${deviceKey}.settings`, {
        type: "channel",
        common: {
          name: {
            de: `ioBroker Einstellungen für Gerät ${deviceKey}`,
            en: `ioBroker settings for device ${deviceKey}`,
          },
        },
        native: {},
      });

      zenSdkPollingSettingsStates.forEach(async (state: ISolarflowState) => {
        const stateId = `${productKey}.${deviceKey}.settings.${state.title}`;

        await this.adapter?.extendObject(stateId, {
          type: "state",
          common: {
            name: {
              de: state.nameDe,
              en: state.nameEn,
            },
            type: state.type,
            desc: state.title,
            role: state.role,
            read: true,
            write: true,
            unit: state.unit,
            min: state.min,
            max: state.max,
            def: state.def,
          },
          native: {},
        });

        if (state.def !== undefined) {
          const current = await this.adapter?.getStateAsync(stateId);
          if (!current || current.val === null || current.val === undefined) {
            await this.adapter?.setState(stateId, state.def, true);
          }
        }

        // Subscribe to states to respond to changes
        this.adapter?.subscribeStates(stateId);
      });

      // Start (or update) the per-device zenSDK polling schedule based on the current settings
      await this.syncZenSdkPollingSchedule();
    }

    if (this.adapter.config.useCalculation) {
      // Create calculations folder
      await this.adapter?.extendObject(`${productKey}.${deviceKey}.calculations`, {
        type: "channel",
        common: {
          name: {
            de: `Berechnungen für Gerät ${deviceKey}`,
            en: `Calculations for Device ${deviceKey}`,
          },
        },
        native: {},
      });

      await createCalculationStates(this.adapter, productKey, deviceKey);
    }
  }

  /**
   * Queries the current values of the device via zenSDK. Waits for the quiet time after a command, see
   * ZenSdkRequestScheduler.
   *
   * @returns whether the device answered
   */
  public getZenSdkProperties(): Promise<boolean> {
    return this.zenSdkScheduler.requestPoll();
  }

  private fetchZenSdkProperties(signal: AbortSignal): Promise<boolean> {
    if (Date.now() < this.zenSdkPausedUntil) {
      this.adapter.log.debug(
        `[getZenSdkProperties] Skipping poll for device ${this.deviceKey}, paused until ${new Date(
          this.zenSdkPausedUntil,
        ).toString()} after repeated errors!`,
      );

      return Promise.resolve(false);
    }

    if (this.ipAddress) {
      const headers = {
        "Content-Type": "application/json",
      };

      const config = {
        headers: headers,
        timeout: 4000,
        httpAgent: zenSdkHttpAgent,
        // Aborted when a command is sent to the device
        signal,
      };

      return axios
        .get(`http://${this.ipAddress}/properties/report`, config)
        .then(async (response) => {
          const data = await response.data;

          // Device is online, so set error count to 0!
          this.zenSdkErrorCount = 0;

          // Some devices (e.g. Smart Meter 3CT/D0) report their measurements directly on the
          // top-level response instead of nesting them under 'properties'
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

          const propertiesToProcess = { ...(properties ?? {}), ...directProperties };

          if (Object.keys(propertiesToProcess).length > 0) {
            processDeviceProperties(this, propertiesToProcess, true);

            await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.lastUpdate`, new Date().getTime(), true);

            this.updateSolarFlowState("wifiState", 1);
          }

          // Process packData if it exists in the message
          if (packData) {
            this.addOrUpdatePackData(packData, true);
          }

          return true;
        })
        .catch((error) => {
          if (signal.aborted) {
            // Aborted for a command, not an error of the device
            return false;
          }

          this.zenSdkErrorCount++;

          if (this.zenSdkErrorCount <= ZenIobDevice.ZEN_SDK_MAX_ERROR_LOGS) {
            this.adapter.log.warn(
              `[getZenSdkProperties] Error getting properties for device ${this.deviceKey} with zenSDK: ${error}`,
            );
          }

          if (this.zenSdkErrorCount >= ZenIobDevice.ZEN_SDK_MAX_ERROR_LOGS) {
            this.adapter.log.warn(
              `[getZenSdkProperties] Reached ${ZenIobDevice.ZEN_SDK_MAX_ERROR_LOGS} consecutive errors for device ${this.deviceKey}, pausing zenSDK polling for ${
                ZenIobDevice.ZEN_SDK_PAUSE_DURATION_MS / 60000
              } minutes!`,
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
  public async syncZenSdkPollingSchedule(): Promise<void> {
    if (!this.isZenSdkSupported || !this.adapter.config.useZenSDK) {
      return;
    }

    const productKey = this.productKey.replace(this.adapter.FORBIDDEN_CHARS, "");
    const deviceKey = this.deviceKey.replace(this.adapter.FORBIDDEN_CHARS, "");

    const enabledState = await this.adapter.getStateAsync(`${productKey}.${deviceKey}.settings.zenSDKPollingEnabled`);
    const pollingEnabled = enabledState?.val !== false;

    if (!pollingEnabled) {
      if (this.zenSdkPollingJob) {
        this.adapter.log.info(
          `[syncZenSdkPollingSchedule] zenSDK polling disabled for device ${this.deviceKey}, stopping polling job!`,
        );
        this.zenSdkPollingJob.cancel();
        this.zenSdkPollingJob = undefined;
        this.zenSdkPollingIntervalSeconds = undefined;
      }
      return;
    }

    const intervalState = await this.adapter.getStateAsync(`${productKey}.${deviceKey}.settings.zenSDKPollingInverval`);
    let intervalSeconds = Number(intervalState?.val ?? 5);
    if (!Number.isFinite(intervalSeconds)) {
      intervalSeconds = 5;
    }
    intervalSeconds = Math.min(30, Math.max(1, Math.round(intervalSeconds)));

    if (this.zenSdkPollingJob && this.zenSdkPollingIntervalSeconds === intervalSeconds) {
      // Already running with the correct interval
      return;
    }

    if (this.zenSdkPollingJob) {
      this.adapter.log.info(
        `[syncZenSdkPollingSchedule] zenSDK polling interval changed for device ${this.deviceKey}, restarting polling job with an interval of ${intervalSeconds}s!`,
      );
      this.zenSdkPollingJob.cancel();
      this.zenSdkPollingJob = undefined;
    } else {
      this.adapter.log.info(
        `[syncZenSdkPollingSchedule] Starting zenSDK polling job for device ${this.deviceKey} with an interval of ${intervalSeconds}s!`,
      );
    }

    this.zenSdkPollingIntervalSeconds = intervalSeconds;
    this.zenSdkPollingJob = scheduleJob(`*/${intervalSeconds} * * * * *`, () => {
      void this.getZenSdkProperties();
    });
  }

  /** Cancels the per-device zenSDK polling job, if one is running. Called on adapter unload. */
  public stopZenSdkPollingSchedule(): void {
    this.zenSdkScheduler.stop();
    if (this.zenSdkPollingJob) {
      this.zenSdkPollingJob.cancel();
      this.zenSdkPollingJob = undefined;
      this.zenSdkPollingIntervalSeconds = undefined;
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
  public connectViaMdns(ipAddress: string, serviceName?: string, serviceHost?: string): void {
    if (this.ipAddress !== ipAddress) {
      if (this.ipAddress) {
        this.adapter.log.info(
          `[connectViaMdns] Correcting stale IP for device ${this.deviceKey}: ${this.ipAddress} -> ${ipAddress} (source: ${serviceName})!`,
        );
      }
      this.ipAddress = ipAddress;
      this.updateSolarFlowState("ip", ipAddress);

      // Previous zenSDK errors (and a polling pause) were caused by the old IP, so use the new one right away
      this.zenSdkErrorCount = 0;
      this.zenSdkPausedUntil = 0;
      this.mdnsConnectRetryDelayMs = 0;
      this.mdnsConnectNotBefore = 0;
    }

    // The device just answered via mDNS, so it's reachable again: end a zenSDK polling pause caused by earlier errors
    if (Date.now() < this.zenSdkPausedUntil) {
      this.adapter.log.info(
        `[connectViaMdns] Device ${this.deviceKey} was found locally (${serviceName}), resuming paused zenSDK polling!`,
      );
      this.zenSdkErrorCount = 0;
      this.zenSdkPausedUntil = 0;
    }

    if (!this.adapter.config.useZenSDK || !this.isZenSdkSupported) {
      this.adapter.log.debug(
        `[connectViaMdns] Skipping zenSDK connect for device ${this.deviceKey} (useZenSDK=${this.adapter.config.useZenSDK}, isZenSdkSupported=${this.isZenSdkSupported})!`,
      );
      return;
    }

    // Already connected - zenSDK polling uses the (possibly corrected) ipAddress
    if (this.deviceConnectionMode == DeviceConnectionMode.zenSDK) {
      return;
    }

    if (this.mdnsConnectInProgress || Date.now() < this.mdnsConnectNotBefore) {
      return;
    }

    this.mdnsConnectInProgress = true;

    this.getZenSdkProperties()
      .then((success) => {
        if (success) {
          this.deviceConnectionMode = DeviceConnectionMode.zenSDK;
          this.mdnsConnectRetryDelayMs = 0;
          this.mdnsConnectNotBefore = 0;

          this.updateSolarFlowState("connectionMode", "zenSDK");
          this.updateSolarFlowState("wifiState", 1);

          // zenSDK and MQTT are mutually exclusive - if we previously fell back to MQTT, drop that subscription now
          this.unsubscribeMqttTopics();

          this.adapter.log.info(
            `[connectViaMdns] Switched device ${this.deviceKey} to zenSDK connection via local IP ${ipAddress} (source: ${serviceName}, host: ${serviceHost ?? "-"})!`,
          );
        } else {
          this.scheduleMdnsConnectRetry();
        }
      })
      .catch(() => {
        // zenSDK not reachable yet via the discovered IP, keep existing connection mode
        this.scheduleMdnsConnectRetry();
      })
      .finally(() => {
        this.mdnsConnectInProgress = false;
      });
  }

  /** Doubles the delay until the next zenSDK connect attempt from mDNS (30s up to 30 minutes). */
  private scheduleMdnsConnectRetry(): void {
    this.mdnsConnectRetryDelayMs = Math.min(
      Math.max(this.mdnsConnectRetryDelayMs * 2, ZenIobDevice.MDNS_CONNECT_MIN_RETRY_DELAY_MS),
      ZenIobDevice.MDNS_CONNECT_MAX_RETRY_DELAY_MS,
    );
    this.mdnsConnectNotBefore = Date.now() + this.mdnsConnectRetryDelayMs;

    this.adapter.log.debug(
      `[connectViaMdns] zenSDK connect for device ${this.deviceKey} failed, retrying in ${this.mdnsConnectRetryDelayMs / 1000}s at the earliest!`,
    );
  }

  private unsubscribeMqttTopics(): void {
    const reportTopic = `/${this.mqttProductKey}/${this.mqttDeviceKey}/#`;
    const iotSubscribeTopic = `iot/${this.mqttProductKey}/${this.mqttDeviceKey}/#`;

    if (this.adapter?.cloudMqttService?.mqttClient) {
      this.adapter.log.debug(
        `[unsubscribeMqttTopics] Unsubscribing from MQTT Topics for device ${this.deviceKey} (Cloud)`,
      );
      this.adapter.cloudMqttService.mqttClient.unsubscribe(reportTopic);
      this.adapter.cloudMqttService.mqttClient.unsubscribe(iotSubscribeTopic);
    }

    if (this.adapter?.localMqttService?.mqttClient) {
      this.adapter.log.debug(
        `[unsubscribeMqttTopics] Unsubscribing from MQTT Topics for device ${this.deviceKey} (Local)`,
      );
      this.adapter.localMqttService.mqttClient.unsubscribe(reportTopic);
      this.adapter.localMqttService.mqttClient.unsubscribe(iotSubscribeTopic);
    }
  }

  private async axiosPostWithRetry(url: string, data: any, config: any, maxRetries: number = 3): Promise<any> {
    let lastError: any;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await axios.post(url, data, config);
      } catch (error) {
        lastError = error;

        if (attempt < maxRetries) {
          this.adapter.log.warn(
            `[retryAxiosPost] Request failed (attempt ${attempt}/${maxRetries}), retrying... Error: ${error instanceof Error ? error.message : String(error)}`,
          );
          // Short pause, an immediate retry rarely helps a busy device
          await new Promise<void>((resolve) => this.adapter.setTimeout(resolve, 500));
        }
      }
    }

    throw lastError;
  }

  public writeZenSdkProperties(properties: string): Promise<boolean> {
    this.adapter.log.debug(
      `[writeZenSdkProperties] Writing properties with zenSDK for device ${this.deviceKey}: ${properties}`,
    );

    if (this.ipAddress) {
      const headers = {
        "Content-Type": "application/json",
      };

      const config = {
        headers: headers,
        timeout: 4000,
        httpAgent: zenSdkHttpAgent,
      };

      // Sent via the scheduler, so it doesn't overlap with a query of the current values
      return this.zenSdkScheduler
        .write(() =>
          this.axiosPostWithRetry(
            `http://${this.ipAddress}/properties/write`,
            {
              sn: this.snNumber, // Required
              properties: JSON.parse(properties),
            },
            config,
          ),
        )
        .then((response) => {
          this.adapter.log.debug(
            `[writeZenSdkProperties] Successfully wrote properties for device ${this.deviceKey} with zenSDK: ${properties} / status: ${response.status}`,
          );
          return true;
        })
        .catch((error) => {
          this.adapter.log.error(
            `[writeZenSdkProperties] Error writing properties with zenSDK for device ${this.deviceKey}: ${error}`,
          );
          return false;
        });
    }
    this.adapter.log.warn(`[writeZenSdkProperties] IP address is not defined for device ${this.deviceKey}!`);
    return Promise.resolve(false);
  }

  public writeMqttProperties(properties: string): boolean {
    if (!this.iotTopic) {
      this.adapter.log.warn(`[writeMqttProperties] IoT topic is not defined for device ${this.deviceKey}!`);
      return false;
    }
    if (this.productKey && this.deviceKey) {
      this.messageId += 1;
      // if local MQTT is enabled, prefer local MQTT client for setting properties, otherwise use cloud MQTT client
      if (
        this.adapter?.localMqttService?.mqttClient &&
        (this.deviceConnectionMode == DeviceConnectionMode.LocalMqtt ||
          this.deviceConnectionMode == DeviceConnectionMode.LocalMqttWithCloudRelay)
      ) {
        this.adapter?.localMqttService?.mqttClient?.publish(this.iotTopic, properties, { qos: 1 });
      } else if (this.adapter?.cloudMqttService?.mqttClient) {
        this.adapter?.cloudMqttService?.mqttClient?.publish(this.iotTopic, properties, { qos: 1 });
      }
    }
    return true;
  }

  public invokeMqttFunction(properties: string): void {
    if (!this.functionTopic) {
      this.adapter.log.error(`[invokeMqttFunction] Function topic is not defined for device ${this.deviceKey}!`);
      return;
    }

    if (this.productKey && this.deviceKey) {
      // if local MQTT is enabled, prefer local MQTT client for invoking functions, otherwise use cloud MQTT client
      if (
        this.adapter?.localMqttService?.mqttClient &&
        (this.deviceConnectionMode == DeviceConnectionMode.LocalMqtt ||
          this.deviceConnectionMode == DeviceConnectionMode.LocalMqttWithCloudRelay)
      ) {
        this.adapter?.localMqttService?.mqttClient?.publish(this.functionTopic, properties, { qos: 1 });
      } else if (this.adapter?.cloudMqttService?.mqttClient) {
        this.adapter?.cloudMqttService?.mqttClient?.publish(this.functionTopic, properties, { qos: 1 });
      }
    }
  }

  public subscribeReportTopic(): void {
    const reportTopic = `/${this.mqttProductKey}/${this.mqttDeviceKey}/#`; // Use wildcard topic to get ALL messages from device

    if (this.adapter) {
      // Subscribe to report topic with both MQTT clients, if available. This is necessary because we don't know which MQTT client the device will report to (cloud or local), so we have to subscribe with both to make sure we receive the reports.
      if (this.adapter?.cloudMqttService?.mqttClient) {
        this.adapter.log.debug(`[subscribeReportTopic] Subscribing to MQTT Topic: ${reportTopic} (Cloud)`);
        this.adapter?.cloudMqttService?.mqttClient?.subscribe(reportTopic, onSubscribeReportTopic);
      }

      if (this.adapter?.localMqttService?.mqttClient) {
        this.adapter.log.debug(`[subscribeReportTopic] Subscribing to MQTT Topic: ${reportTopic} (Local)`);
        this.adapter?.localMqttService?.mqttClient?.subscribe(reportTopic, onSubscribeReportTopic);
      }

      this.adapter.log.debug(
        `[subscribeReportTopic] Setting connectionMode for device ${this.deviceKey}, relayMqttToCloud=${this.adapter.config.relayMqttToCloud}!`,
      );

      if (this && this.adapter?.localMqttService?.mqttClient && this.adapter.config.relayMqttToCloud) {
        this.deviceConnectionMode = DeviceConnectionMode.LocalMqttWithCloudRelay;

        this.updateSolarFlowState("connectionMode", "Local MQTT with Cloud Relay");

        this.adapter?.log.debug(
          `[subscribeReportTopic] Set connectionMode to 'Local MQTT with Cloud Relay' for device ${this.deviceKey}`,
        );
      } else if (this && this.adapter?.localMqttService?.mqttClient) {
        if (this && this.deviceConnectionMode == undefined) {
          this.deviceConnectionMode = DeviceConnectionMode.LocalMqtt;

          this.updateSolarFlowState("connectionMode", "Local MQTT");

          this.adapter?.log.debug(
            `[subscribeReportTopic] Set connectionMode to 'Local MQTT' for device ${this.deviceKey}`,
          );
        }
      } else if (this && this.adapter?.cloudMqttService?.mqttClient) {
        this.deviceConnectionMode = DeviceConnectionMode.CloudMqtt;

        this.updateSolarFlowState("connectionMode", "Cloud MQTT");

        this.adapter?.log.debug(
          `[subscribeReportTopic] Set connectionMode to 'Cloud MQTT' for device ${this.deviceKey}`,
        );
      }
    }
  }

  private subscribeIotTopic(): void {
    const iotTopic = `iot/${this.mqttProductKey}/${this.mqttDeviceKey}/#`; // Use wildcard topic to get all messages from device

    if (this.adapter) {
      if (this.adapter?.cloudMqttService?.mqttClient) {
        this.adapter?.log.debug(`[subscribeIotTopic] Subscribing to MQTT Topic: '${iotTopic}' (Cloud)`);
        this.adapter?.cloudMqttService?.mqttClient.subscribe(iotTopic, (error) => {
          onSubscribeIotTopic(error, this.mqttProductKey, this.mqttDeviceKey);
        });
      }

      if (this.adapter?.localMqttService?.mqttClient) {
        this.adapter?.log.debug(`[subscribeIotTopic] Subscribing to MQTT Topic: '${iotTopic}' (Local)`);
        this.adapter?.localMqttService?.mqttClient.subscribe(iotTopic, (error) => {
          onSubscribeIotTopic(error, this.mqttProductKey, this.mqttDeviceKey);
        });
      }
    }
  }

  public async updateProperty(property: string, value: number): Promise<boolean> {
    // The device APIs (zenSDK and MQTT) only accept integers - never send decimals (e.g. 1.1 * 10 = 11.000000000000002)
    if (!Number.isInteger(value)) {
      const rounded = Math.round(value);
      this.adapter.log.debug(
        `[updateProperty] Value ${value} for property ${property} of device ${this.deviceKey} is not an integer, sending ${rounded}!`,
      );
      value = rounded;
    }

    if (this.isZenSdkSupported && this.adapter.config.useZenSDK) {
      const setPropertyContent = { [property]: value };
      this.adapter.log.debug(
        `[updateProperty] Updating property ${property} with value ${value} for device ${this.deviceKey} using zenSDK!`,
      );
      return await this.writeZenSdkProperties(JSON.stringify(setPropertyContent));
    }
    const setPropertyContent = { properties: { [property]: value } };
    this.adapter.log.debug(
      `[updateProperty] Updating property ${property} with value ${value} for device ${this.deviceKey} using MQTT!`,
    );
    return this.writeMqttProperties(JSON.stringify(setPropertyContent));
  }

  public setDeviceAutomationInOutLimit(limit: number): void {
    this.adapter?.log.error(
      `[setDeviceAutomationInOutLimit] Method setDeviceAutomationInOutLimit (set to ${limit}) not defined in base class!`,
    );
    return;
  }

  /**
   * Hands control of the device to the HEMS via `hemsState` (properties/write).
   *
   * @param hemsState true to hand control to the HEMS, false to release it
   */
  public setHemsState(hemsState: boolean): void {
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
  private releaseHemsControlTimeout?: ioBroker.Timeout;

  protected async sendHemsEpSetpoint(limit: number): Promise<void> {
    // The device only accepts integers
    limit = Math.round(limit);

    if (this.releaseHemsControlTimeout) {
      this.adapter.clearTimeout(this.releaseHemsControlTimeout);
      this.releaseHemsControlTimeout = undefined;
    }

    const hemsStateActive = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.hemsState`);
    const isFirstPayload = !hemsStateActive || !hemsStateActive.val;
    if (isFirstPayload) {
      const autoModel = (await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.autoModel`))?.val;
      if (autoModel != 0) {
        this.adapter.log.warn(
          `[sendHemsEpSetpoint] autoModel is not set to '0' (current value: ${autoModel}), setting it to '0' before sending the HEMS setpoint!`,
        );
        this.setAutoModel(0);
      }

      const acMode = (await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.acMode`))?.val;
      if (this.resetAcModeToZero && acMode != 0) {
        this.adapter.log.warn(
          `[sendHemsEpSetpoint] acMode is not set to '0' (current value: ${acMode}), setting it to '0' before sending the HEMS setpoint!`,
        );
        this.setAcMode(0);
      }

      this.setHemsState(true);
      // Device needs ~3s to process the hemsState handshake before it accepts hemsEP setpoints
      await new Promise<void>((resolve) => this.adapter.setTimeout(resolve, 3000));
    }

    this.messageId += 1;

    const timestamp = new Date();
    timestamp.setMilliseconds(0);

    const inverseMaxPowerState = await this.adapter.getStateAsync(
      `${this.productKey}.${this.deviceKey}.inverseMaxPower`,
    );
    const inverseMaxPower = inverseMaxPowerState?.val ? Math.round(Number(inverseMaxPowerState.val)) : 0;

    if (limit > inverseMaxPower) {
      this.adapter.log.error(
        `[sendHemsEpSetpoint] Requested output limit (${limit}W) exceeds inverseMaxPower (${inverseMaxPower}W) - actual output will be ignored by the device!`,
      );
    }

    let minSoc: number | undefined;
    let socSet: number | undefined;
    if (isFirstPayload) {
      const minSocState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.minSoc`);
      minSoc = Math.round((minSocState?.val ? Number(minSocState.val) : 1) * 10);

      const socSetState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.socSet`);
      socSet = Math.round((socSetState?.val ? Number(socSetState.val) : 100) * 10);
    }

    const _arguments: IHemsEpPayload =
      limit < 0
        ? { outputPower: 0, chargePower: -limit, freq: 0, mode: 9, chargeMode: 3 }
        : {
            outputPower: limit,
            chargePower: 0,
            freq: 0,
            mode: 9,
            ...(isFirstPayload ? { minSoc, socSet, inverseMaxPower } : {}),
          };

    const hemsEP = {
      arguments: _arguments,
      function: "hemsEP",
      messageId: this.messageId,
      deviceKey: this.mqttDeviceKey,
      timestamp: timestamp.getTime() / 1000,
    };
    this.invokeMqttFunction(JSON.stringify(hemsEP));
    // Keep the control state in sync with the limit actually sent (also when set by the automation, not via the state).
    await this.updateSolarFlowControlState("setDeviceAutomationInOutLimit", limit);

    if (isFirstPayload && this.resendSettingsAfterHemsInit) {
      // The device doesn't always apply the settings sent with the first hemsEP payload, so send them again
      if (this.resendHemsSettingsTimeout) {
        this.adapter.clearTimeout(this.resendHemsSettingsTimeout);
      }
      this.resendHemsSettingsTimeout = this.adapter.setTimeout(() => {
        this.resendHemsSettingsTimeout = undefined;
        void this.resendHemsSettings();
      }, 10000);
    }

    if (limit === 0) {
      // Release HEMS control 3s after idling at 0, unless a new setpoint arrives first (see cancellation above)
      this.releaseHemsControlTimeout = this.adapter.setTimeout(() => {
        this.releaseHemsControlTimeout = undefined;
        this.setHemsState(false);
      }, 3000);
    }
  }

  private resendHemsSettingsTimeout?: ioBroker.Timeout;

  /**
   * Sends minSoc, socSet and inverseMaxPower again from their current states. Called ~10s after HEMS mode was
   * initialized with the first hemsEP payload.
   */
  private async resendHemsSettings(): Promise<void> {
    const hemsState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.hemsState`);
    if (!hemsState?.val) {
      this.adapter.log.debug(`[resendHemsSettings] HEMS is not active anymore on ${this.deviceKey}, nothing to resend`);
      return;
    }

    const properties: Record<string, number> = {};

    const minSocState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.minSoc`);
    if (minSocState?.val != null) {
      properties.minSoc = Math.round(Number(minSocState.val) * 10);
    }

    const socSetState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.socSet`);
    if (socSetState?.val != null) {
      properties.socSet = Math.round(Number(socSetState.val) * 10);
    }

    const inverseMaxPowerState = await this.adapter.getStateAsync(
      `${this.productKey}.${this.deviceKey}.inverseMaxPower`,
    );
    if (inverseMaxPowerState?.val != null) {
      properties.inverseMaxPower = Math.round(Number(inverseMaxPowerState.val));
    }

    if (Object.keys(properties).length === 0) {
      this.adapter.log.warn(`[resendHemsSettings] No minSoc, socSet or inverseMaxPower known for ${this.deviceKey}!`);
      return;
    }

    this.adapter.log.debug(`[resendHemsSettings] Resending ${JSON.stringify(properties)} to ${this.deviceKey}`);

    this.writeMqttProperties(JSON.stringify({ properties }));
  }

  public setAcMode(acMode: number): void {
    this.adapter?.log.error(`[setAcMode] Method setAcMode (set to ${acMode}) not defined in base class!`);
    return;
  }

  public setDcSwitch(dcSwitch: boolean): void {
    this.adapter?.log.error(`[setDcSwitch] Method setDcSwitch (set to ${dcSwitch}) not defined in base class!`);
    return;
  }

  public setAcSwitch(acSwitch: boolean): void {
    this.adapter?.log.error(`[setAcSwitch] Method setAcSwitch (set to ${acSwitch}) not defined in base class!`);
    return;
  }

  public setHubState(hubState: number): void {
    if (this.productKey && this.deviceKey) {
      if (hubState == 0 || hubState == 1) {
        this.updateProperty("hubState", hubState);
      } else {
        this.adapter.log.debug(`[setHubState] Hub state is not 0 or 1!`);
      }
    }
  }

  public setGridReverse(gridReverse: number): void {
    if (this.productKey && this.deviceKey) {
      if (gridReverse >= 0 && gridReverse <= 2) {
        this.updateProperty("gridReverse", gridReverse);
      } else {
        this.adapter.log.debug(`[setGridReverse] Grid reverse value ${gridReverse} is not 0, 1 or 2!`);
      }
    }
  }

  public setGridOffMode(gridOffMode: number): void {
    if (this.productKey && this.deviceKey) {
      if (gridOffMode >= 0 && gridOffMode <= 2) {
        this.updateProperty("gridOffMode", gridOffMode);
      } else {
        this.adapter.log.debug(`[setGridOffMode] Grid off mode value ${gridOffMode} is not 0, 1 or 2!`);
      }
    }
  }

  public setPassMode(passMode: number): void {
    if (this.productKey && this.deviceKey) {
      this.updateProperty("passMode", passMode);
    }
  }

  public setAutoRecover(autoRecover: boolean): void {
    if (this.productKey && this.deviceKey) {
      this.updateProperty("autoRecover", autoRecover ? 1 : 0);
    }
  }

  /**
   * Control states of this device: its class' controlStates, plus states that depend on device properties
   * (e.g. chargeMaxLimit on zenSDK devices, whose maximum is the class' maxInputLimit).
   */
  private getAllControlStates(): ISolarflowState[] {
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
        unit: "W",
      },
    ];
  }

  /**
   * Sets the highest acceptable charge power (zenSDK devices only), limited to 100 W ... maxInputLimit.
   *
   * @param chargeMaxLimit the desired charge power limit in W
   */
  public setChargeMaxLimit(chargeMaxLimit: number): void {
    if (this.productKey && this.deviceKey) {
      const min = Math.min(ZenIobDevice.CHARGE_MAX_LIMIT_MIN_W, this.maxInputLimit);
      const limit = Math.min(Math.max(Math.round(chargeMaxLimit), min), this.maxInputLimit);
      if (limit !== chargeMaxLimit) {
        this.adapter.log.debug(
          `[setChargeMaxLimit] chargeMaxLimit ${chargeMaxLimit} is outside ${min}-${this.maxInputLimit} W, using ${limit}!`,
        );
      }
      this.updateProperty("chargeMaxLimit", limit);
    }
  }

  public setInverseMaxPower(inverseMaxPower: number): void {
    if (this.productKey && this.deviceKey) {
      if (inverseMaxPower < 0) {
        this.adapter.log.debug(
          `[setInverseMaxPower] inverseMaxPower ${inverseMaxPower} is negative, converting to positive!`,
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
  public setDischargeLimit(minSoc: number): void {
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
  public setChargeLimit(socSet: number): void {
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
  public setAutoModel(autoModel: number): void {
    if (this.isZenSdkSupported && this.adapter.config.useZenSDK) {
      if (autoModel != 0) {
        this.adapter.log.warn(`[setAutoModel] Can't set autoModel to a value other than 0 when using zenSDK!`);
      }

      this.updateProperty("autoModel", 0);
      return;
    }

    if (this.productKey && this.deviceKey) {
      let setAutoModelContent: any = { properties: { autoModel: autoModel } };

      switch (autoModel) {
        case 8: {
          // Smart Matching Modus
          setAutoModelContent = {
            properties: {
              autoModelProgram: 1,
              autoModelValue: {
                chargingType: 0,
                chargingPower: 0,
                outPower: 0,
              },
              msgType: 1,
              autoModel: 8,
            },
          };
          break;
        }
        case 9: // Smart CT Modus
          setAutoModelContent = {
            properties: {
              autoModelProgram: 2,
              autoModelValue: {
                chargingType: 3,
                chargingPower: 0,
                outPower: 0,
              },
              msgType: 1,
              autoModel: 9,
            },
          };
          break;
      }

      this.adapter.log.debug(`[setAutoModel] Setting autoModel for device key ${this.deviceKey} to ${autoModel}!`);
      this.writeMqttProperties(JSON.stringify(setAutoModelContent));
    }
  }

  public async setOutputLimit(limit: number): Promise<void> {
    if (this.productKey && this.deviceKey) {
      // Check if autoModel is set to 0 (Nothing) - devices without an autoModel state are not restricted
      const autoModel = (await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.autoModel`))?.val;

      if (autoModel != null && autoModel != 0) {
        this.adapter.log.warn(
          `[setOutputLimit] Operation mode (autoModel) for device ${this.deviceName} (${this.deviceKey}) is not set to '0', we can't set the output limit!`,
        );
        return;
      }

      if (limit) {
        limit = Math.round(limit);
      } else {
        limit = 0;
      }

      // Limit to the device max limit
      if (limit > this.maxOutputLimit) {
        limit = this.maxOutputLimit;
      }

      if (
        limit < 100 &&
        limit != 90 &&
        limit != 60 &&
        limit != 30 &&
        limit != 0 &&
        (this.productKey.toLowerCase() == "73bktv" || this.productKey.toLowerCase() == "a8yh63")
      ) {
        // NUR Solarflow HUB: Das Limit kann unter 100 nur in 30er Schritten gesetzt werden, dH. 30/60/90/100, wir rechnen das also um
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
          `${this.productKey}.${this.deviceKey}.control.lowVoltageBlock`,
        );
        if (lowVoltageBlockState && lowVoltageBlockState.val && lowVoltageBlockState.val == true) {
          limit = 0;
        }

        const fullChargeNeeded = await this.adapter.getStateAsync(
          `${this.productKey}.${this.deviceKey}.control.fullChargeNeeded`,
        );

        if (fullChargeNeeded && fullChargeNeeded.val && fullChargeNeeded.val == true) {
          limit = 0;
        }
      }

      const currentLimit = (await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.outputLimit`))?.val;

      if (currentLimit != null && currentLimit != undefined) {
        if (currentLimit != limit) {
          const timestamp = new Date();
          timestamp.setMilliseconds(0);

          this.updateProperty("outputLimit", limit);
        }
      }
    }
  }

  public setInputLimit(limit: number): void {
    if (this.productKey && this.deviceKey) {
      // Limit has always to be positive!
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
        // Das Limit kann beim ACE nur in 100er Schritten gesetzt werden
        limit = Math.ceil(limit / 100) * 100;
      }

      this.updateProperty("inputLimit", limit);
    }
  }

  public setSmartMode(smartModeOn: boolean): void {
    if (this.productKey && this.deviceKey) {
      this.updateProperty("smartMode", smartModeOn ? 1 : 0);
    }
  }

  public setBuzzerSwitch(buzzerOn: boolean): void {
    if (this.productKey && this.deviceKey) {
      this.updateProperty("buzzerSwitch", buzzerOn ? 1 : 0);
    }
  }

  public triggerFullTelemetryUpdate(): void {
    if (this.isZenSdkSupported && this.adapter.config.useZenSDK) {
      this.getZenSdkProperties();
      return;
    }

    if (this.productKey && this.deviceKey) {
      const getAllContent = { properties: ["getAll"] };
      this.adapter.log.debug(
        `[triggerFullTelemetryUpdate] Triggering full telemetry update for device key ${this.deviceKey}!`,
      );
      const topic = `iot/${this.mqttProductKey}/${this.mqttDeviceKey}/properties/read`;

      this.messageId += 1;
      // if local MQTT is enabled, prefer local MQTT client for setting properties, otherwise use cloud MQTT client
      if (this.adapter?.localMqttService?.mqttClient) {
        this.adapter?.localMqttService?.mqttClient?.publish(topic, JSON.stringify(getAllContent), { qos: 1 });
      } else if (this.adapter?.cloudMqttService?.mqttClient) {
        this.adapter?.cloudMqttService?.mqttClient?.publish(topic, JSON.stringify(getAllContent), { qos: 1 });
      }
    }
  }

  public async updateSolarFlowState(state: string, val: number | string | boolean): Promise<void> {
    const stateId = `${this.productKey}.${this.deviceKey}.${state}`;

    // Create the state if it does not exist yet, or self-heal it if its persisted type
    // no longer matches allStates (e.g. left over from an older adapter version).
    await ensureState(this, state, val);

    const currentValue = await this.adapter.getStateAsync(stateId);

    await this.adapter?.setState(stateId, val, true);

    if (currentValue?.val != val && SUMMARY_SOURCE_STATES.has(state)) {
      scheduleDeviceSummaryUpdate(this.adapter);
    }

    if (currentValue?.val != val && state != "wifiState") {
      // Set lastUpdate for deviceKey if a value was changed!
      await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.lastUpdate`, new Date().getTime(), true);

      // Check current wifiState, if Disconnected set it to Connected!
      const currentWifiState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.wifiState`);

      if (currentWifiState && currentWifiState.val == 0) {
        this.updateSolarFlowState("wifiState", 1);
      }
    }
  }

  public async updateSolarFlowControlState(state: string, val: number | string | boolean): Promise<void> {
    // First check if state exist
    const stateExist = await this.adapter?.objectExists(`${this.productKey}.${this.deviceKey}.control.${state}`);

    // Update the control state
    if (stateExist) {
      await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.control.${state}`, val, true);
    }
  }

  addOrUpdatePackData = async (packData: IPackData[], isSolarFlow: boolean): Promise<void> => {
    if (this.adapter && this.productKey && this.deviceKey) {
      packData.forEach(async (x) => {
        if (x.sn && this.adapter) {
          const { type: batType, capacityWh } = this.getBatteryInfo(x.sn, x.packType);

          if (!this.batteries.some((y) => y.packSn == x.sn)) {
            this.batteries.push({ packSn: x.sn, type: batType, capacityWh });
            this.adapter.log.debug(
              `[addOrUpdatePackData] Added battery ${batType} with SN ${x.sn} on deviceKey ${this.deviceKey} to batteries array!`,
            );
          }

          const key = `${this.productKey}.${this.deviceKey}.packData.${x.sn}`.replace(this.adapter.FORBIDDEN_CHARS, "");

          await this.adapter?.extendObject(key, {
            type: "channel",
            common: { name: { de: batType, en: batType } },
            native: {},
          });

          const createPackState = async (fieldName: string): Promise<void> => {
            const def = allStates[fieldName];
            if (!def) {
              return;
            }
            await this.adapter?.extendObject(`${key}.${fieldName}`, {
              type: "state",
              common: {
                name: { de: def.nameDe, en: def.nameEn },
                type: def.type,
                desc: def.title,
                role: def.role,
                read: true,
                write: false,
                unit: def.unit,
              },
              native: {},
            });
          };

          const touchLastUpdate = async (fieldName: string, newValue: number): Promise<void> => {
            const current = await this.adapter?.getStateAsync(`${key}.${fieldName}`);
            if (current?.val && newValue != current.val) {
              await this.adapter?.setState(
                `${this.productKey}.${this.deviceKey}.lastUpdate`,
                new Date().getTime(),
                true,
              );
              const wifiState = await this.adapter?.getStateAsync(`${this.productKey}.${this.deviceKey}.wifiState`);
              if (wifiState?.val == 0) {
                this.updateSolarFlowState("wifiState", 1);
              }
            }
          };

          // Phase 1: collect transformed values; side effects happen here
          const packStatesToSet = new Map<string, number | string>();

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
            await this.adapter?.extendObject(`${key}.batcur`, {
              type: "state",
              common: {
                name: "batcur",
                type: "number",
                desc: "batcur",
                role: "value",
                read: true,
                write: false,
                unit: "A",
              },
              native: {},
            });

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

          // Phase 2: create states and set all collected values
          for (const [fieldName, value] of packStatesToSet) {
            await createPackState(fieldName);
            await this.adapter?.setState(`${key}.${fieldName}`, value, true);
          }

          // Debug unknown properties
          let found = false;
          Object.entries(x).forEach(([k, value]) => {
            knownPackDataProperties.forEach((property: string) => {
              if (property == k) {
                found = true;
              }
            });
            if (!found) {
              this.adapter?.log.debug(
                `[addOrUpdatePackData] ${k} with value ${value} is a UNKNOWN PackData Mqtt Property!`,
              );
            }
          });
        }
      });

      if (this.adapter.config.enableAutomation) {
        const minVoltages = packData?.filter((x) => x.minVol != null).map((x) => x.minVol / 100);
        if (minVoltages.length > 0) {
          await this.updateSuggestedInverseMaxPower(Math.min(...minVoltages));
        }
      }
    }
  };

  public async checkVoltage(voltage: number): Promise<void> {
    if (voltage < this.lowVoltageThreshold) {
      if (this.adapter.config.useCalculation) {
        this.setSocToZero();
      }

      if (this.adapter.config.useLowVoltageBlock) {
        // Activate Low Voltage Block
        await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.control.lowVoltageBlock`, true, true);

        // Low Voltage Block activated, stop power input immediately
        const outputLimit = (await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.outputLimit`))?.val;
        const deviceAutomationInOutLimit = (
          await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.control.setDeviceAutomationInOutLimit`)
        )?.val;

        if (deviceAutomationInOutLimit != 0) {
          this.setDeviceAutomationInOutLimit(0);
        } else if (outputLimit != 0) {
          this.setOutputLimit(0);
        }

        if (this.adapter.config.forceShutdownOnLowVoltage) {
          const currentSoc = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.electricLevel`);

          if (currentSoc && Number(currentSoc.val) > 50) {
            // We can't shut down the device. Full charge needed!
            if (this.adapter.config.fullChargeIfNeeded) {
              await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.control.fullChargeNeeded`, true, true);
            }
          } else {
            if (currentSoc && currentSoc.val) {
              this.setDischargeLimit(Number(currentSoc.val));
            }

            // Check if device setting is correct
            const hubState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.hubState`);

            if (!hubState || Number(hubState.val) != 1) {
              this.adapter.log.warn(
                `[checkVoltage] hubState is not set to 'Stop output and shut down', device will NOT go offline!`,
              );
            }
          }
        }
      }
    } else if (voltage >= this.lowVoltageRecoveryThreshold) {
      // Deactivate Low Voltage Block
      const lowVoltageBlock = await this.adapter.getStateAsync(
        `${this.productKey}.${this.deviceKey}.control.lowVoltageBlock`,
      );

      if (lowVoltageBlock && lowVoltageBlock.val == true) {
        await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.control.lowVoltageBlock`, false, true);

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
  public getSuggestedInverseMaxPower(
    minVoltage: number,
    soc: number,
    maxLimit: number,
    minSoc?: number,
    packNum = 1,
  ): { limit: number; reason: string } {
    const HIGH_VOLTAGE = 3.23;
    const MID_VOLTAGE = 3.2;
    const LOW_VOLTAGE = ZenIobDevice.SUGGESTED_CRITICAL_VOLTAGE;

    const packs = Number.isFinite(packNum) && packNum >= 1 ? Math.floor(packNum) : 1;
    // Fixed tiers are per pack: e.g. 100W with 3 packs is 300W
    const perPack = (watts: number): number => watts * packs;
    const perPackText = (watts: number): string =>
      packs > 1 ? `${perPack(watts)}W (${watts}W x ${packs} packs)` : `${watts}W`;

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
  private getRampedSuggestedInverseMaxPower(
    minVoltage: number,
    soc: number,
    maxLimit: number,
    minSoc?: number,
    packNum = 1,
  ): { limit: number; reason: string } {
    const raw = this.getSuggestedInverseMaxPower(minVoltage, soc, maxLimit, minSoc, packNum);
    const now = Date.now();
    const previous = this.rampedInverseMaxPower;
    const elapsedSeconds =
      this.rampedInverseMaxPowerTimestamp != null
        ? Math.min((now - this.rampedInverseMaxPowerTimestamp) / 1000, ZenIobDevice.SUGGESTED_RAMP_MAX_STEP_SECONDS)
        : 0;

    let limit: number;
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
        packNum,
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
          reason += isMinSocHysteresis
            ? ` - holding ${Math.round(limit)}W until SOC > ${minSoc + ZenIobDevice.SUGGESTED_SOC_HYSTERESIS}% (minSoc hysteresis)`
            : ` - holding ${Math.round(limit)}W (hysteresis)`;
        }
      }
    }

    // A lowered inverseMaxPower always applies immediately
    limit = Math.min(Math.max(limit, 0), maxLimit);

    // Keep the unrounded value, otherwise small steps from frequent updates would be rounded away
    this.rampedInverseMaxPower = limit;
    this.rampedInverseMaxPowerTimestamp = now;

    return { limit: Math.round(limit), reason };
  }

  /**
   * Sets 'adapterAutomation.lastCalibration' to now, called when the device reaches 100% SOC.
   */
  public async setLastCalibration(): Promise<void> {
    await this.adapter?.setState(
      `${this.productKey}.${this.deviceKey}.adapterAutomation.lastCalibration`,
      Date.now(),
      true,
    );
    await this.updateTimeSinceLastCalibration();
  }

  /**
   * Updates 'adapterAutomation.timeSinceLastCalibration' (days and hours since 'adapterAutomation.lastCalibration').
   * Only written on a change, so the periodic refresh doesn't create a new state value every minute.
   */
  public async updateTimeSinceLastCalibration(): Promise<void> {
    const lastCalibrationState = await this.adapter?.getStateAsync(
      `${this.productKey}.${this.deviceKey}.adapterAutomation.lastCalibration`,
    );
    if (lastCalibrationState?.val == null) {
      return;
    }

    const totalHours = Math.max(0, Math.floor((Date.now() - Number(lastCalibrationState.val)) / (60 * 60 * 1000)));
    const text = `${Math.floor(totalHours / 24)}d ${totalHours % 24}h`;

    const stateId = `${this.productKey}.${this.deviceKey}.adapterAutomation.timeSinceLastCalibration`;
    const current = await this.adapter?.getStateAsync(stateId);
    if (current?.val !== text) {
      await this.adapter?.setState(stateId, text, true);
    }
  }

  /**
   * Recalculates and persists 'adapterAutomation.suggestedInverseMaxPower' and
   * 'adapterAutomation.suggestedInverseMaxPowerInfo' for this device.
   *
   * @param minVoltage lowest single-cell voltage (V) across all battery packs, as reported in the
   * current packData batch
   */
  public async updateSuggestedInverseMaxPower(minVoltage: number): Promise<void> {
    const electricLevelState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.electricLevel`);
    if (electricLevelState?.val == null) {
      return;
    }

    const inverseMaxPowerState = await this.adapter.getStateAsync(
      `${this.productKey}.${this.deviceKey}.inverseMaxPower`,
    );
    if (inverseMaxPowerState?.val == null) {
      return;
    }

    const minSocState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.minSoc`);
    const soc = Number(electricLevelState.val);
    const maxLimit = Number(inverseMaxPowerState.val);
    const minSoc = minSocState?.val != null ? Number(minSocState.val) : undefined;

    // Only multiply the tiers by packNum if enabled globally; unknown packNum falls back to 1 (unmultiplied tiers)
    let packNum = 1;
    const perPackState = await this.adapter.getStateAsync("adapterAutomation.suggestedInverseMaxPowerPerPack");
    if (perPackState?.val === true) {
      const packNumState = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.packNum`);
      packNum = packNumState?.val != null ? Number(packNumState.val) : 1;
    }

    const { limit, reason } = this.getRampedSuggestedInverseMaxPower(minVoltage, soc, maxLimit, minSoc, packNum);

    await this.adapter?.setState(
      `${this.productKey}.${this.deviceKey}.adapterAutomation.suggestedInverseMaxPower`,
      limit,
      true,
    );

    await this.adapter?.setState(
      `${this.productKey}.${this.deviceKey}.adapterAutomation.suggestedInverseMaxPowerInfo`,
      reason,
      true,
    );
  }

  /**
   * Calculates the energy for all items in 'calculationStateKeys'.
   *
   * @returns Promise<void>
   * @beta
   */
  public calculateEnergy(): void {
    calculationStateKeys.forEach(async (stateKey) => {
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
        // If stateNamePower found, proceed with calculation, otherwise skip this stateKey
        this.adapter.log.debug(`[calculateEnergy] No stateNamePower found for ${stateKey}!`);
        const currentPowerState = await this.adapter?.getStateAsync(stateNamePower);

        const currentEnergyState = await this.adapter?.getStateAsync(stateNameEnergyWh);

        if (!currentEnergyState?.val || currentEnergyState?.val == 0) {
          // Workaround, set Val to very low value to avoid Jump in data...
          await this.adapter?.setState(stateNameEnergyWh, 0.000001, true);
        } else if (
          currentEnergyState &&
          currentEnergyState.lc &&
          currentPowerState &&
          currentPowerState.val != undefined &&
          currentPowerState.val != null
        ) {
          // Timeframe = 30000ms, Job runs every 30 seconds...
          const timeFrame = 30000;

          // Calculate Energy value (Wh) from current power in the timeframe from last run...
          const addEnergyValue = (Number(currentPowerState.val) * timeFrame) / 3600000; // Wh

          /*       // Use efficiency factor (used the one from Youtube Channel VoltAmpereLux - thanks!)
        const chargingFactor = 0.96; // Efficiency 96%
        const dischargingFactor = 1.08 - addEnergyValue / 10000; // Efficiency 92% - 98% (92% + Energy / 10000 = 600W -> +6%)

        // Calculate energy from efficiency factor if value for charging or discharging
        addEnergyValue =
          stateKey == "outputPack" && addEnergyValue > 0
            ? addEnergyValue * chargingFactor
            : addEnergyValue;
        addEnergyValue =
          stateKey == "packInput" && addEnergyValue > 0
            ? addEnergyValue * dischargingFactor
            : addEnergyValue; */

          let newEnergyValue = Number(currentEnergyState.val) + addEnergyValue;

          // Fix negative value
          if (newEnergyValue < 0) {
            newEnergyValue = 0;
          }

          await this.adapter?.setState(stateNameEnergyWh, newEnergyValue, true);
          await this.adapter?.setState(stateNameEnergykWh, Number((newEnergyValue / 1000).toFixed(2)), true);

          // SOC and energy in batteries
          if ((stateKey == "outputPack" || stateKey == "packInput") && addEnergyValue > 0) {
            await this.calculateSocAndEnergy(stateKey, addEnergyValue);
          } else {
            if (stateKey == "outputPack") {
              await this.adapter?.setState(
                `${this.productKey}.${this.deviceKey}.calculations.remainInputTime`,
                "",
                true,
              );
            } else if (stateKey == "packInput") {
              await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.calculations.remainOutTime`, "", true);
            }
          }
        } else if (currentPowerState && currentEnergyState) {
          await this.adapter?.setState(stateNameEnergyWh, 0, true);
          await this.adapter?.setState(stateNameEnergykWh, 0, true);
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
  private getBatteryInfo(sn: string, packType?: number): { type: string; capacityWh?: number } {
    if (this.productKey.toLowerCase() == "ywf7hv") {
      return { type: "AIO2400", capacityWh: 2400 };
    }
    switch (sn[0]) {
      case "A":
        return sn[3] == "3" ? { type: "AIO2400", capacityWh: 2400 } : { type: "AB1000", capacityWh: 960 };
      case "B":
        return packType == 70 ? { type: "I8000", capacityWh: 8000 } : { type: "AB1000S", capacityWh: 960 };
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
  public get nominalCapacityWh(): number | undefined {
    if (this.batteries.length === 0 || this.batteries.some((battery) => battery.capacityWh == null)) {
      return undefined;
    }
    return this.batteries.reduce((sum, battery) => sum + (battery.capacityWh ?? 0), 0);
  }

  /**
   * Maximum power (W) the batteries can be charged with in total (AC and solar input combined), depending on the
   * attached batteries; undefined if not known for this device class (then only chargeMaxLimit applies).
   */
  public getMaxBatteryChargePower(): number | undefined {
    return undefined;
  }

  public calculateSocAndEnergy = async (stateKey: string, value: number): Promise<void> => {
    this.adapter.log.debug(
      `[calculateSocAndEnergy] Calculating for: ${this.productKey}.${this.deviceKey} and stateKey ${stateKey}!`,
    );

    let energyWhMax: number | undefined = undefined;

    const minSoc = (await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.minSoc`))?.val;
    const currentSoc = (await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.electricLevel`))?.val;

    if (currentSoc && minSoc && Number(currentSoc) < Number(minSoc)) {
      // Don't calculate if current SOC is lower then minimum
      this.adapter.log.debug(
        `[calculateSocAndEnergy] Don't calculate, currentSoc (${Number(currentSoc)}) is lower than minSoc (${Number(minSoc)})!`,
      );

      return;
    }

    const currentEnergyState = await this.adapter?.getStateAsync(
      `${this.productKey}.${this.deviceKey}.calculations.energyWh`,
    );

    const currentEnergyMaxState = await this.adapter?.getStateAsync(
      `${this.productKey}.${this.deviceKey}.calculations.energyWhMax`,
    );

    const lowVoltageBlock = await this.adapter?.getStateAsync(
      `${this.productKey}.${this.deviceKey}.control.lowVoltageBlock`,
    );

    const currentMaxValue = Number(currentEnergyMaxState ? currentEnergyMaxState.val : 0);

    let currentEnergyWh = currentEnergyState?.val ? Number(currentEnergyState?.val) : 0;

    if (currentEnergyWh == null || currentEnergyWh == undefined || currentEnergyWh <= 0) {
      currentEnergyWh = 0;
    }

    if (this.productKey.toLowerCase() == "ywf7hv") {
      // The device is an AIO 2400, so set maximum Wh to 2400!
      energyWhMax = 2400;
    } else {
      // Iterate over all batteries (unknown types are skipped)!
      for (let i = 0; i < this.batteries.length; i++) {
        const packCapacity = this.batteries[i].capacityWh;
        if (packCapacity !== undefined) {
          energyWhMax = (energyWhMax ? energyWhMax : 0) + packCapacity;
        }
      }
    }

    // newValue is the current available energy in the batteries. If outputPack (charging) add value, if packInput (discharging) subtract value.
    let newEnergyWh = stateKey == "outputPack" ? currentEnergyWh + value : currentEnergyWh - value;

    // If greater than Max of batteries, set it to this value.
    if (stateKey == "outputPack" && energyWhMax != undefined && newEnergyWh > energyWhMax) {
      newEnergyWh = energyWhMax;

      this.adapter.log.debug(
        `[calculateSocAndEnergy] newEnergyWh (${newEnergyWh}) is greater than energyWhMax (${energyWhMax}), don't extend value!`,
      );
    }

    if (newEnergyWh > 0) {
      this.adapter?.setState(`${this.productKey}.${this.deviceKey}.calculations.energyWh`, newEnergyWh, true);

      this.adapter.log.debug(
        `[calculateSocAndEnergy] set '${this.productKey}.${this.deviceKey}.calculations.energyWh' to ${newEnergyWh}!`,
      );

      if (currentEnergyMaxState) {
        const soc = Number(((newEnergyWh / currentMaxValue) * 100).toFixed(1));

        await this.adapter?.setState(
          `${this.productKey}.${this.deviceKey}.calculations.soc`,
          soc > 100.0 ? 100 : soc,
          true,
        );

        if (newEnergyWh > currentMaxValue && !lowVoltageBlock?.val) {
          // Extend maxVal
          await this.adapter?.setState(
            `${this.productKey}.${this.deviceKey}.calculations.energyWhMax`,
            newEnergyWh,
            true,
          );
        }

        const currentOutputPackPower = await this.adapter?.getStateAsync(
          `${this.productKey}.${this.deviceKey}.outputPackPower`,
        );

        const currentPackInputPower = await this.adapter?.getStateAsync(
          `${this.productKey}.${this.deviceKey}.packInputPower`,
        );

        if (stateKey == "outputPack" && currentOutputPackPower?.val != null && currentOutputPackPower != undefined) {
          // Charging, calculate remaining charging time
          const toCharge = currentMaxValue - newEnergyWh;

          const remainHoursAsDecimal = toCharge / Number(currentOutputPackPower.val);

          if (remainHoursAsDecimal < 48.0) {
            const remainFormatted = toHoursAndMinutes(Math.round(remainHoursAsDecimal * 60));

            await this.adapter?.setState(
              `${this.productKey}.${this.deviceKey}.calculations.remainInputTime`,
              remainFormatted,
              true,
            );
          } else {
            await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.calculations.remainInputTime`, "", true);
          }
        } else if (stateKey == "packInput" && currentPackInputPower != null && currentPackInputPower != undefined) {
          // Discharging, calculate remaining discharge time
          const remainHoursAsDecimal = newEnergyWh / Number(currentPackInputPower.val);
          const remainFormatted = toHoursAndMinutes(Math.round(remainHoursAsDecimal * 60));

          if (remainHoursAsDecimal < 48.0) {
            await this.adapter?.setState(
              `${this.productKey}.${this.deviceKey}.calculations.remainOutTime`,
              remainFormatted,
              true,
            );
          } else {
            await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.calculations.remainOutTime`, "", true);
          }
        }
      }
    } else if (newEnergyWh <= 0 && stateKey == "outputPack") {
      await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.calculations.remainInputTime`, "", true);
    } else if (newEnergyWh <= 0 && stateKey == "packInput") {
      await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.calculations.remainOutTime`, "", true);

      // TEST: if SOC == 0, add newValue as positive to energyWhMax
      const newEnergyWhPositive = Math.abs(newEnergyWh);

      if (energyWhMax && currentMaxValue + newEnergyWhPositive <= energyWhMax) {
        await this.adapter?.setState(
          `${this.productKey}.${this.deviceKey}.calculations.energyWhMax`,
          currentMaxValue + newEnergyWhPositive,
          true,
        );
      }
    }
  };

  public async setSocToZero(): Promise<void> {
    // Set SOC to 0
    await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.calculations.soc`, 0, true);

    // Calculate new Wh Max Value
    const energyWhState = await this.adapter.getStateAsync(
      `${this.productKey}.${this.deviceKey}.calculations.energyWh`,
    );
    const energyWhMaxState = await this.adapter.getStateAsync(
      `${this.productKey}.${this.deviceKey}.calculations.energyWhMax`,
    );

    const newMax = Number(energyWhMaxState?.val) - Number(energyWhState?.val);

    // Set Max Energy to value minus current energy
    await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.calculations.energyWhMax`, newMax, true);

    // Set Energy in Battery to 0
    await this.adapter?.setState(`${this.productKey}.${this.deviceKey}.calculations.energyWh`, 0, true);
  }

  public async setEnergyWhMax(): Promise<void> {
    const currentEnergyState = await this.adapter?.getStateAsync(
      `${this.productKey}.${this.deviceKey}.calculations.energyWh`,
    );

    if (currentEnergyState) {
      await this.adapter?.setState(
        `${this.productKey}.${this.deviceKey}.calculations.energyWhMax`,
        currentEnergyState?.val,
        true,
      );
    }
  }

  public resetValuesForDevice(): void {
    calculationStateKeys.forEach(async (stateKey: string) => {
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
        await this.adapter?.setState(stateNameEnergyWh, 0, true);
        await this.adapter?.setState(stateNameEnergykWh, 0, true);
      }
    });
  }
}
