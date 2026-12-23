/*
 * Created with @iobroker/create-adapter v2.5.0
 */

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
import * as utils from "@iobroker/adapter-core";

import { zenLogin } from "./services/zenWebService";
import type { Job } from "node-schedule";
import {
  startAdapterAutomationJob,
  startCalculationJob,
  startCheckStatesAndConnectionJob,
  startRefreshAccessTokenTimerJob,
  startResetValuesJob,
  startZenSdkDataRefreshJob,
} from "./services/jobSchedule";
import {
  noteGridMeterMessage,
  resetAdapterAutomationController,
  runZeroFeedInAutomation,
  stopAdapterAutomation,
  stopDeviceAutomation,
} from "./services/adapterAutomation/adapterAutomation";
import { startDeviceSummary, stopDeviceSummary } from "./services/deviceSummary";
import {
  EVCC_BATTERY_MODE_STATE,
  isEvccControlState,
  refreshEvccControl,
  startEvccControl,
} from "./services/adapterAutomation/evccControl";
import { LocalMqttService } from "./services/mqtt/localMqttService";
import type { IZenIobDeviceDetails } from "./models/IZenIobDeviceDetails";
import { CloudMqttService } from "./services/mqtt/cloudMqttService";
import { MdnsDiscoveryService } from "./services/mdnsDiscoveryService";
import { ManualZenSdkDeviceService, getConfiguredDeviceAddresses } from "./services/manualZenSdkDeviceService";
import type { IZenIobMqttData } from "./models/IZenIobMqttData";
import type { ZenIobDevice } from "./models/deviceModels/ZenIobDevice";
import { createDeviceModel } from "./helpers/helpers";
import { FileHelper } from "./helpers/fileHelper";
import { getPowerUnitFactor } from "./helpers/unitHelper";
import {
  calculateGridPower,
  getAutomationTriggerStates,
  type AutomationTriggerRole,
} from "./services/adapterAutomation/automationTrigger";
import { reportErrorToSentry, reportUsageStatistics } from "./helpers/sentryHelper";

// Changes of separate grid import / export trigger states within this time are combined into one control cycle.
const AUTOMATION_TRIGGER_COMBINE_MS = 200;

// Maps each writable '<device>.control.<stateName>' to the device method that sends it to the device.
const CONTROL_STATE_HANDLERS: Record<string, (device: ZenIobDevice, value: ioBroker.StateValue) => unknown> = {
  setOutputLimit: (device, value) => device.setOutputLimit(Number(value)),
  setInputLimit: (device, value) => device.setInputLimit(Number(value)),
  chargeLimit: (device, value) => device.setChargeLimit(Number(value)),
  dischargeLimit: (device, value) => device.setDischargeLimit(Number(value)),
  passMode: (device, value) => device.setPassMode(Number(value)),
  dcSwitch: (device, value) => device.setDcSwitch(Boolean(value)),
  acSwitch: (device, value) => device.setAcSwitch(Boolean(value)),
  acMode: (device, value) => device.setAcMode(Number(value)),
  hubState: (device, value) => device.setHubState(Number(value)),
  gridReverse: (device, value) => device.setGridReverse(Number(value)),
  gridOffMode: (device, value) => device.setGridOffMode(Number(value)),
  autoModel: (device, value) => device.setAutoModel(Number(value)),
  autoRecover: (device, value) => device.setAutoRecover(Boolean(value)),
  inverseMaxPower: (device, value) => device.setInverseMaxPower(Number(value)),
  chargeMaxLimit: (device, value) => device.setChargeMaxLimit(Number(value)),
  buzzerSwitch: (device, value) => device.setBuzzerSwitch(Boolean(value)),
  smartMode: (device, value) => device.setSmartMode(Boolean(value)),
  setDeviceAutomationInOutLimit: (device, value) => device.setDeviceAutomationInOutLimit(Number(value)),
  hemsState: (device, value) => device.setHemsState(Boolean(value)),
};

export class ZendureSolarflow extends utils.Adapter {
  public constructor(options: Partial<utils.AdapterOptions> = {}) {
    super({
      ...options,
      name: "zendure-solarflow",
    });
    this.on("ready", this.onReady.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    this.on("unload", this.onUnload.bind(this));
  }

  public zenIobDeviceList: ZenIobDevice[] = []; // All found devices for this instance will be in this array
  public mqttSettings: IZenIobMqttData | undefined = undefined;
  /**
   * The subscribed automation trigger states by id: what they measure, and the factor that converts their values to
   * W, from their unit (1 for W, 1000 for kW).
   */
  private automationTriggers = new Map<string, { role: AutomationTriggerRole; factor: number }>();
  /** Last values (in W) of separate grid import / export trigger states. */
  private automationTriggerValues: { import?: number; export?: number } = {};
  /** Pending control cycle for separate grid import / export trigger states, see onAutomationTriggerStateChange. */
  private automationTriggerTimeout?: ioBroker.Timeout;

  public lastLogin: Date | undefined = undefined;

  public localMqttService: LocalMqttService | undefined = undefined;
  public cloudMqttService: CloudMqttService | undefined = undefined;
  public mdnsDiscoveryService: MdnsDiscoveryService | undefined = undefined;
  public manualZenSdkDeviceService: ManualZenSdkDeviceService | undefined = undefined;

  public resetValuesJob: Job | undefined = undefined;
  public checkStatesJob: Job | undefined = undefined;
  public calculationJob: Job | undefined = undefined;
  public zenSdkDataRefreshJob: Job | undefined = undefined;
  public adapterAutomationMetricsJob: Job | undefined = undefined;
  public adapterAutomationSortJob: Job | undefined = undefined;

  public refreshAccessTokenInterval: ioBroker.Interval | undefined = undefined;
  public retryTimeout: ioBroker.Timeout | undefined = undefined;
  public deviceStatisticsTimeout: ioBroker.Timeout | undefined = undefined;
  public deviceStatisticsInterval: ioBroker.Interval | undefined = undefined;

  /**
   * Is called when databases are connected and adapter received configuration.
   */
  private async onReady(): Promise<void> {
    // Migration: 'useMdnsDiscovery' now defaults to enabled for new instances (see io-package.json), but
    // existing instances configured before this setting existed have no value saved for it at all. Self-heal
    // those once, so they also get mDNS discovery enabled by default instead of silently staying disabled.
    if (this.config.useMdnsDiscovery === undefined) {
      this.config.useMdnsDiscovery = true;
      await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, { native: { useMdnsDiscovery: true } });
      this.log.info("[onReady] Enabled mDNS discovery by default (was not previously configured)!");
    }

    // 'zenSDK only' mode works exclusively with devices found via mDNS (or configured by IP) and controlled via zenSDK
    if (this.config.connectionMode === "zenSDK") {
      this.config.useZenSDK = true;
      this.config.useMdnsDiscovery = true;
    }

    await this.extendObject("info", {
      type: "channel",
      common: {
        name: "Information",
      },
      native: {},
    });

    await this.extendObject(`info.connection`, {
      type: "state",
      common: {
        name: {
          de: "Mit Zendure Cloud verbunden",
          en: "Connected to Zendure cloud",
        },
        type: "boolean",
        desc: "connection",
        role: "indicator.connected",
        read: true,
        write: false,
      },
      native: {},
    });

    await this.extendObject(`info.errorMessage`, {
      type: "state",
      common: {
        name: {
          de: "Fehlermeldung der Verbindung zur Zendure Cloud",
          en: "Error message from Zendure Cloud",
        },
        type: "string",
        desc: "errorMessage",
        role: "value",
        read: true,
        write: false,
      },
      native: {},
    });

    this.setState("info.errorMessage", "", true);
    this.setState("info.connection", false, true);

    // Sum of all devices in 'adapterAutomation.info', also without the automation
    await startDeviceSummary(this);

    if (this.config.enableAutomation) {
      await this.extendObject("adapterAutomation", {
        type: "channel",
        common: {
          name: {
            de: "Adapter-Automatisierung",
            en: "Adapter automation",
          },
        },
        native: {},
      });

      await this.extendObject("adapterAutomation.automationEnabled", {
        type: "state",
        common: {
          name: {
            de: "Automatisierung aktiv",
            en: "Automation enabled",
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

      await this.extendObject("adapterAutomation.ignoreSuggestedInverseMaxPower", {
        type: "state",
        common: {
          name: {
            de: "Vom Adapter empfohlene maximale Ausgangsleistung ignorieren",
            en: "Ignore suggested maximum inverter output power",
          },
          type: "boolean",
          desc: "ignoreSuggestedInverseMaxPower",
          role: "switch.enable",
          read: true,
          write: true,
          def: false,
        },
        native: {},
      });

      await this.extendObject("adapterAutomation.suggestedInverseMaxPowerPerPack", {
        type: "state",
        common: {
          name: {
            de: "Empfohlene maximale Ausgangsleistung mit Anzahl der Batteriepacks multiplizieren",
            en: "Multiply suggested maximum inverter output power by the number of battery packs",
          },
          type: "boolean",
          desc: "suggestedInverseMaxPowerPerPack",
          role: "switch.enable",
          read: true,
          write: true,
          def: false,
        },
        native: {},
      });

      await this.extendObject("adapterAutomation.setPoint", {
        type: "state",
        common: {
          name: {
            de: "Sollwert Netzeinspeisung",
            en: "Grid feed-in setpoint",
          },
          type: "number",
          desc: "setPoint",
          role: "level.power",
          read: true,
          write: true,
          unit: "W",
          def: 10,
        },
        native: {},
      });

      await this.extendObject("adapterAutomation.setPointNearlyFull", {
        type: "state",
        common: {
          name: {
            de: "Sollwert Netzeinspeisung bei nahezu vollen Batterien",
            en: "Grid feed-in setpoint when batteries are nearly full",
          },
          type: "number",
          desc: "setPointNearlyFull",
          role: "level.power",
          read: true,
          write: true,
          unit: "W",
          def: -100,
        },
        native: {},
      });

      await this.extendObject("adapterAutomation.acOnlyPenalty", {
        type: "state",
        common: {
          name: {
            de: "Bewertungsabschlag für reine AC-Geräte",
            en: "Score penalty for AC-only devices",
          },
          type: "number",
          desc: "acOnlyPenalty",
          role: "level",
          read: true,
          write: true,
          unit: "%",
          min: 0,
          def: 50,
        },
        native: {},
      });

      await this.extendObject("adapterAutomation.surplusChargeTrigger", {
        type: "state",
        common: {
          name: {
            de: "Netzeinspeisung über dem Sollwert, ab der reine AC-Geräte mit Überschuss geladen werden",
            en: "Grid feed-in above setpoint at which AC-only devices start charging from surplus",
          },
          type: "number",
          desc: "surplusChargeTrigger",
          role: "level.power",
          read: true,
          write: true,
          unit: "W",
          min: 30,
          def: 100,
        },
        native: {},
      });

      await this.extendObject("adapterAutomation.minIdleBeforeCharge", {
        type: "state",
        common: {
          name: {
            de: "Mindest-Leerlaufzeit vor dem Laden",
            en: "Minimum idle time before charging",
          },
          type: "number",
          desc: "minIdleBeforeCharge",
          role: "level",
          read: true,
          write: true,
          unit: "s",
          min: 5,
          def: 60,
        },
        native: {},
      });

      await this.extendObject("adapterAutomation.gridMeterTimeout", {
        type: "state",
        common: {
          name: {
            de: "Zeit ohne Werte des Stromzählers, nach der alle Geräte auf 0 W gesetzt werden (0 = aus)",
            en: "Time without values of the grid meter after which all devices are set to 0 W (0 = off)",
          },
          type: "number",
          desc: "gridMeterTimeout",
          role: "level",
          read: true,
          write: true,
          unit: "min",
          min: 0,
          def: 5,
        },
        native: {},
      });

      await this.extendObject("adapterAutomation.deviceOrder", {
        type: "state",
        common: {
          name: {
            de: "Gerätereihenfolge",
            en: "Device order",
          },
          type: "string",
          desc: "deviceOrder",
          role: "text",
          read: true,
          write: false,
        },
        native: {},
      });

      const ensureDefaultValue = async (id: string, def: boolean | number): Promise<void> => {
        const current = await this.getStateAsync(id);
        if (current?.val == null) {
          await this.setState(id, def, true);
        }
      };

      await ensureDefaultValue("adapterAutomation.automationEnabled", false);
      await ensureDefaultValue("adapterAutomation.ignoreSuggestedInverseMaxPower", false);
      await ensureDefaultValue("adapterAutomation.suggestedInverseMaxPowerPerPack", false);
      await ensureDefaultValue("adapterAutomation.setPoint", 10);
      await ensureDefaultValue("adapterAutomation.setPointNearlyFull", -100);
      await ensureDefaultValue("adapterAutomation.acOnlyPenalty", 50);
      await ensureDefaultValue("adapterAutomation.surplusChargeTrigger", 100);
      await ensureDefaultValue("adapterAutomation.minIdleBeforeCharge", 60);
      await ensureDefaultValue("adapterAutomation.gridMeterTimeout", 5);
    }

    switch (this.config.connectionMode) {
      case "authKey": {
        this.log.debug("[onReady] Using Authorization Cloud Key");

        if (!this.config.authorizationCloudKey) {
          this.log.error("[zenWebService.login] authorization cloud key is missing!");
          break;
        }

        const fileHelper = new FileHelper(this);
        let deviceList: IZenIobDeviceDetails[] | undefined;
        const data = await zenLogin(this);

        if (typeof data === "string" || data == undefined) {
          // Error, try to read device list from file, if possible. This allows the adapter to continue working with the last known devices, even if the connection to Zendure Cloud is currently not possible (e.g. due to network issues).
          this.setState("info.connection", false, true);

          // Must be awaited: the device list is processed right below
          try {
            const fileDeviceList = await fileHelper.readDeviceListFromFile();

            if (fileDeviceList) {
              deviceList = fileDeviceList;

              this.log.info(
                "[onReady] No connection to Zendure Cloud possible, but device list found in file. Using device list from file.",
              );
            } else {
              this.log.error("[onReady] No connection to Zendure Cloud possible and no device list found in file!");
            }
          } catch (err: any) {
            this.log.error(
              `[onReady] No connection to Zendure Cloud possible and error reading device list from file: ${err?.message}!`,
            );
          }
        } else {
          // Connection successful, continue as normal
          this.mqttSettings = data.mqtt;

          this.cloudMqttService = new CloudMqttService(this);

          // Connect to cloud MQTT client
          if (!this.cloudMqttService.connect()) {
            this.log.error("[onReady] Could not connect to MQTT cloud server!");
          } else {
            deviceList = data.deviceList;

            if (deviceList.length == 0) {
              this.log.warn("[onReady] device list is empty!");
            }

            // Save device list to file
            void fileHelper.writeDeviceListToFile(deviceList);
          }

          // If enabled, also start local MQTT client
          if (this.config.useAddionalLocalMqtt) {
            this.localMqttService = new LocalMqttService(this);
            if (!this.localMqttService.connect()) {
              this.log.error("[onReady] Could not connect to MQTT local server!");
            }
          }
        }

        // Process device list, if available. If connection to cloud was successful, this is the fresh list from the cloud. If not, this is the last known list from file (if available).
        if (deviceList) {
          this.log.debug(`[onReady] Creating ${deviceList.length} devices...`);
          const existingDeviceTreeIds = await this.getExistingDeviceTreeIds();

          for (const device of deviceList) {
            // Create states
            const treeKeys = this.getStateTreeKeys(device, existingDeviceTreeIds);
            let deviceModel = createDeviceModel(this, treeKeys.productKey, treeKeys.deviceKey, device);

            if (!deviceModel && treeKeys.productKey != device.productKey) {
              // Existing state tree has a productKey which is no longer known, use the cloud keys instead
              deviceModel = createDeviceModel(this, device.productKey, device.deviceKey, device);
            }

            if (deviceModel) {
              this.zenIobDeviceList.push(deviceModel);
            } else {
              const message = `[onReady] Unknown device with productKey '${device.productKey}' / deviceKey '${device.deviceKey}' / productModel '${device.productModel}'`;
              this.log.info(
                `${message}, can't create it from the cloud device list. If it supports zenSDK, it is added via mDNS discovery instead.`,
              );

              reportErrorToSentry(this, message);
            }
          }
        }

        // Started after the device list was processed, so discovered devices are matched against the known devices
        // instead of being created a second time
        this.startMdnsDiscovery();
        this.startManualZenSdkDevices();

        // Devices discovered via mDNS are always zenSDK-only devices (see handleDiscoveredService), and may be
        // created at any time while the adapter is running, so we start the job whenever zenSDK is enabled at all
        // rather than checking zenIobDeviceList for a zenSDK device right now.
        if (this.config.useZenSDK) {
          startZenSdkDataRefreshJob(this);
        }

        break;
      }
      case "local": {
        this.log.debug("[onReady] Using local MQTT server");

        // Connect to local MQTT client, if one is configured. A pure mDNS + zenSDK setup (no legacy devices) doesn't
        // need one - startJobs() below is normally triggered by a successful MQTT connection, so we start those
        // jobs directly in that case instead.
        if (this.config.localMqttUrl) {
          this.localMqttService = new LocalMqttService(this);
          if (!this.localMqttService.connect()) {
            this.log.error("[onReady] Could not connect to MQTT local server!");
          }
        } else {
          startResetValuesJob(this);
          startCheckStatesAndConnectionJob(this);
          if (this.config.useCalculation) {
            startCalculationJob(this);
          }
        }

        // Subscribe to 1. device from local settings
        if (this.config.localDevice1ProductKey && this.config.localDevice1DeviceKey) {
          // States erstellen
          const deviceModel = createDeviceModel(
            this,
            this.config.localDevice1ProductKey,
            this.config.localDevice1DeviceKey,
          );

          if (deviceModel) {
            this.zenIobDeviceList.push(deviceModel);
          }
        }

        // Subscribe to 2. device from local settings
        if (this.config.localDevice2ProductKey && this.config.localDevice2DeviceKey) {
          // States erstellen
          const deviceModel = createDeviceModel(
            this,
            this.config.localDevice2ProductKey,
            this.config.localDevice2DeviceKey,
          );

          if (deviceModel) {
            this.zenIobDeviceList.push(deviceModel);
          }
        }

        // Subscribe to 3. device from local settings
        if (this.config.localDevice3ProductKey && this.config.localDevice3DeviceKey) {
          // States erstellen
          const deviceModel = createDeviceModel(
            this,
            this.config.localDevice3ProductKey,
            this.config.localDevice3DeviceKey,
          );

          if (deviceModel) {
            this.zenIobDeviceList.push(deviceModel);
          }
        }

        // Subscribe to 4. device from local settings
        if (this.config.localDevice4ProductKey && this.config.localDevice4DeviceKey) {
          // States erstellen
          const deviceModel = createDeviceModel(
            this,
            this.config.localDevice4ProductKey,
            this.config.localDevice4DeviceKey,
          );

          if (deviceModel) {
            this.zenIobDeviceList.push(deviceModel);
          }
        }

        if (this.config.useRestart) {
          // Add interval to restart adapter every 3 hours
          startRefreshAccessTokenTimerJob(this);
        }

        this.startMdnsDiscovery();
        this.startManualZenSdkDevices();

        // Devices discovered via mDNS are always zenSDK-only devices (see handleDiscoveredService), and are
        // created asynchronously as they're found, so we can't check zenIobDeviceList for a zenSDK device yet here.
        if (this.config.useZenSDK) {
          startZenSdkDataRefreshJob(this);
        }
        break;
      }
      case "zenSDK": {
        // No cloud and no MQTT server: devices are found via mDNS (or configured by IP) and polled / controlled via zenSDK only
        this.log.info(
          "[onReady] Using zenSDK only (devices found via mDNS or configured by IP, no Zendure Cloud or MQTT server)!",
        );

        // There is no MQTT connection that could be broken - the adapter is "connected" as soon as it listens via mDNS
        this.setState("info.connection", true, true);

        startResetValuesJob(this);
        startCheckStatesAndConnectionJob(this);
        if (this.config.useCalculation) {
          startCalculationJob(this);
        }

        this.startMdnsDiscovery();
        this.startManualZenSdkDevices();
        startZenSdkDataRefreshJob(this);
        break;
      }
      default:
        this.setState("info.connection", false, true);
        this.log.error("[onReady] No connection mode found or mode invalid!");
        break;
    }

    if (this.config.enableAutomation) {
      // Before the trigger states are subscribed, so the first control cycle already knows evcc's battery mode
      await startEvccControl(this);
      await this.setupAutomationTriggers();

      this.subscribeStates("adapterAutomation.automationEnabled");

      startAdapterAutomationJob(this);
    }

    // Report used device classes to Sentry (at most once a week). First check is delayed, as mDNS discovered devices
    // are created asynchronously. Checked every 6 hours, as the adapter may run for longer than a week.
    this.deviceStatisticsTimeout = this.setTimeout(
      () => {
        void reportUsageStatistics(this);
        this.deviceStatisticsInterval = this.setInterval(() => void reportUsageStatistics(this), 6 * 60 * 60 * 1000);
      },
      5 * 60 * 1000,
    );
  }

  /**
   * Returns the ids ('<productKey>.<deviceKey>') of all existing device state trees of this instance.
   */
  private async getExistingDeviceTreeIds(): Promise<string[]> {
    const channels = await this.getObjectViewAsync("system", "channel", {
      startkey: `${this.namespace}.`,
      endkey: `${this.namespace}.香`,
    });

    return channels.rows
      .map((row) => row.id.substring(this.namespace.length + 1))
      .filter((id) => id.split(".").length === 2);
  }

  /**
   * Returns the keys of the state tree for a device from the cloud device list. A device that was created via mDNS
   * before (placeholder productKey and/or serial number as deviceKey) keeps its existing state tree, so scripts,
   * visualizations and history keep working. MQTT still uses the cloud keys (see ZenIobDevice.mqttProductKey).
   * An existing state tree with the cloud keys always has priority.
   *
   * @param device the device from the cloud device list
   * @param existingDeviceTreeIds the existing device state trees (see getExistingDeviceTreeIds)
   */
  private getStateTreeKeys(
    device: IZenIobDeviceDetails,
    existingDeviceTreeIds: string[],
  ): { productKey: string; deviceKey: string } {
    const cloudKeys = { productKey: device.productKey, deviceKey: device.deviceKey };
    const cloudTreeId = `${device.productKey.replace(this.FORBIDDEN_CHARS, "")}.${device.deviceKey.replace(this.FORBIDDEN_CHARS, "")}`;

    if (!device.snNumber || existingDeviceTreeIds.includes(cloudTreeId)) {
      return cloudKeys;
    }

    const snNumber = device.snNumber.toUpperCase();
    const existingTreeId = existingDeviceTreeIds.find((id) => id.split(".")[1].toUpperCase() === snNumber);

    if (!existingTreeId) {
      return cloudKeys;
    }

    const [productKey, deviceKey] = existingTreeId.split(".");

    this.log.info(
      `[onReady] Device '${device.productModel}' (${device.productKey}/${device.deviceKey}) was created via mDNS before, keeping its existing states at '${existingTreeId}'!`,
    );

    return { productKey, deviceKey };
  }

  /**
   * Starts the continuous mDNS discovery of Zendure devices, if enabled.
   */
  private startMdnsDiscovery(): void {
    if (!this.config.useMdnsDiscovery) {
      this.log.info(`[onReady] mDNS discovery of zenSDK devices is disabled!`);
      return;
    }

    this.mdnsDiscoveryService = new MdnsDiscoveryService(this);
    this.mdnsDiscoveryService.start();
  }

  /**
   * Connects the zenSDK devices configured by IP address (setting 'zenSdkDeviceIps'), if zenSDK is enabled. This
   * works without mDNS, e.g. if the devices are in another network segment (VLAN) than ioBroker.
   */
  private startManualZenSdkDevices(): void {
    const addresses = getConfiguredDeviceAddresses(this.config.zenSdkDeviceIps);

    if (addresses.length === 0) {
      return;
    }

    if (!this.config.useZenSDK) {
      this.log.warn(
        `[onReady] ${addresses.length} zenSDK device IP(s) configured, but zenSDK is disabled - please enable zenSDK to use them!`,
      );
      return;
    }

    this.manualZenSdkDeviceService = new ManualZenSdkDeviceService(this, addresses);
    this.manualZenSdkDeviceService.start();
  }

  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   *
   * @param callback
   */
  private async onUnload(callback: () => void): Promise<void> {
    try {
      // Stop jobs and timers first, so nothing new is published while the MQTT clients are shutting down
      if (this.refreshAccessTokenInterval) {
        this.clearInterval(this.refreshAccessTokenInterval);
      }

      stopDeviceSummary(this);

      // Scheduler beenden
      if (this.resetValuesJob) {
        this.resetValuesJob.cancel();
        this.resetValuesJob = undefined;
      }

      if (this.checkStatesJob) {
        this.checkStatesJob?.cancel();
        this.checkStatesJob = undefined;
      }

      if (this.calculationJob) {
        this.calculationJob.cancel();
        this.calculationJob = undefined;
      }

      if (this.zenSdkDataRefreshJob) {
        this.zenSdkDataRefreshJob.cancel();
        this.zenSdkDataRefreshJob = undefined;
      }

      if (this.adapterAutomationMetricsJob) {
        this.adapterAutomationMetricsJob.cancel();
        this.adapterAutomationMetricsJob = undefined;
      }

      if (this.adapterAutomationSortJob) {
        this.adapterAutomationSortJob.cancel();
        this.adapterAutomationSortJob = undefined;
      }

      this.zenIobDeviceList.forEach((device) => device.stopZenSdkPollingSchedule());

      // Stop mDNS discovery and release its socket
      this.mdnsDiscoveryService?.stop();
      this.mdnsDiscoveryService = undefined;

      // Stop the periodic checks of devices configured by IP address
      this.manualZenSdkDeviceService?.stop();
      this.manualZenSdkDeviceService = undefined;

      if (this.retryTimeout) {
        this.clearTimeout(this.retryTimeout);
      }

      if (this.deviceStatisticsTimeout) {
        this.clearTimeout(this.deviceStatisticsTimeout);
      }

      if (this.deviceStatisticsInterval) {
        this.clearInterval(this.deviceStatisticsInterval);
      }

      // Stop MQTT clients (cloud and local in parallel, each with a timeout)
      const cloudMqttService = this.cloudMqttService;
      const localMqttService = this.localMqttService;
      this.cloudMqttService = undefined;
      this.localMqttService = undefined;

      const [cloudResult, localResult] = await Promise.allSettled([
        cloudMqttService?.disconnect(),
        localMqttService?.disconnect(),
      ]);

      if (cloudMqttService) {
        if (cloudResult.status === "rejected") {
          this.log.error(`[onUnload] Error stopping MQTT cloud client: ${cloudResult.reason?.message}`);
        } else {
          this.log.info("[onUnload] MQTT cloud client stopped!");
        }
      }

      if (localMqttService) {
        if (localResult.status === "rejected") {
          this.log.error(`[onUnload] Error stopping MQTT local client: ${localResult.reason?.message}`);
        } else {
          this.log.info("[onUnload] MQTT local client stopped!");
        }
      }

      await this.setState("info.connection", false, true);
    } catch {
      // ignore, adapter is shutting down
    } finally {
      callback();
    }
  }

  /**
   * Is called if a subscribed state changes
   *
   * @param id full state id, e.g. 'zendure-solarflow.0.<productKey>.<deviceKey>.control.setOutputLimit'
   * @param state the new state, or null/undefined if it was deleted
   */
  private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
    if (!state) {
      return;
    }

    const automationTrigger = this.automationTriggers.get(id);
    if (automationTrigger) {
      this.onAutomationTriggerStateChange(id, automationTrigger, state);
      return;
    }

    if (id === `${this.namespace}.adapterAutomation.automationEnabled`) {
      this.onAdapterAutomationEnabledChange(state);
      return;
    }

    if (isEvccControlState(this, id)) {
      // Confirm the battery mode that evcc wrote via the REST API adapter
      if (id === `${this.namespace}.${EVCC_BATTERY_MODE_STATE}` && !state.ack) {
        // The REST API adapter may write the number as text
        const mode = Number(state.val);
        void this.setState(id, Number.isFinite(mode) ? mode : state.val, true);
      }
      void refreshEvccControl(this);
      return;
    }

    // Device state: '<namespace>.<productKey>.<deviceKey>.<folder>.<stateName>'
    const [, , productKey, deviceKey, folder, stateName] = id.split(".");

    const device = this.zenIobDeviceList.find((x) => x.productKey == productKey && x.deviceKey == deviceKey);
    if (!device) {
      this.log.error(`[onStateChange] Device '${deviceKey}' not found in zenHaDeviceList!`);
      return;
    }

    // !!! Only commands (ack == false) are processed - acknowledged updates are the adapter's own writes.
    if (state.val == null || state.ack) {
      return;
    }

    if (folder === "control") {
      this.onControlStateChange(device, stateName, state.val);
    } else if (folder === "adapterAutomation" && stateName === "automationEnabled") {
      this.onDeviceAutomationEnabledChange(device, state);
    }
  }

  /**
   * Is called when a device's control state was written (ack == false): forwards the value to the device.
   *
   * @param device the device the control state belongs to
   * @param stateName name of the control state, like 'setOutputLimit'
   * @param value the new value
   */
  private onControlStateChange(device: ZenIobDevice, stateName: string, value: ioBroker.StateValue): void {
    this.log.debug(`[onStateChange] Control state '${stateName}' changed, new value is ${value}!`);

    const handler = CONTROL_STATE_HANDLERS[stateName];
    if (handler) {
      void handler(device, value);
    }
  }

  /**
   * Is called when a device's 'adapterAutomation.automationEnabled' was written (ack == false): releases the
   * device's automation limit to 0 when automation was switched off for it.
   *
   * @param device the device the state belongs to
   * @param state the new state
   */
  private onDeviceAutomationEnabledChange(device: ZenIobDevice, state: ioBroker.State): void {
    // Only on an actual on -> off change (lc === ts), so re-writing 'false' doesn't override a limit that
    // was set manually while automation is off for this device.
    if (state.val === true || state.lc !== state.ts) {
      return;
    }

    this.log.info(`[onDeviceAutomationEnabledChange] Adapter automation disabled for device '${device.deviceKey}'!`);
    void stopDeviceAutomation(this, device);
  }

  /**
   * Validates and subscribes the configured automation trigger states (see getAutomationTriggerStates): one net grid
   * power state, or one state for grid import and one for grid export. They must be number states, and their unit
   * (W or kW) is used to convert their values to W. If a state is invalid, no trigger state is subscribed, so the
   * automation never runs with only one of separate import / export states.
   */
  private async setupAutomationTriggers(): Promise<void> {
    const triggerStates = getAutomationTriggerStates(this.config);

    if (triggerStates.length === 0) {
      if (this.config.automationTriggerMode === "separate") {
        this.log.error(
          "[onReady] Automation trigger states for grid import and grid export are not both configured, adapter automation will never run! Please select both states in the adapter settings.",
        );
      }
      return;
    }

    const triggers = new Map<string, { role: AutomationTriggerRole; factor: number }>();

    for (const { id, role } of triggerStates) {
      // The automation calculates with the value of the trigger state (smart meter grid power), so it must be a number
      const obj = await this.getForeignObjectAsync(id);

      if (obj?.type !== "state" || obj.common?.type !== "number") {
        this.log.error(
          `[onReady] Automation trigger state '${id}' ${
            obj ? `is not a number state (type: ${obj.common?.type})` : "does not exist"
          }, adapter automation will never run! Please select the number state of your smart meter in the adapter settings.`,
        );
        return;
      }

      // The automation calculates in W, values of a trigger state in kW are converted on every change
      const unit = obj.common.unit;
      const factor = getPowerUnitFactor(unit);

      if (factor === undefined) {
        this.log.warn(
          `[onReady] Automation trigger state '${id}' has the unit '${unit}', which is no supported power unit (W or kW) - its values are used as W!`,
        );
      }

      triggers.set(id, { role, factor: factor ?? 1 });
    }

    for (const [id, trigger] of triggers) {
      if (trigger.role !== "grid") {
        // Start with the current value, so the first change of one state isn't combined with an unknown other one
        const state = await this.getForeignStateAsync(id);
        if (state?.val != null && !Number.isNaN(Number(state.val))) {
          this.automationTriggerValues[trigger.role] = Number(state.val) * trigger.factor;
        }
      }

      this.automationTriggers.set(id, trigger);
      this.subscribeForeignStates(id);
      this.log.debug(
        `[onReady] Subscribed to automation trigger state '${id}' (${trigger.role}, factor to W: ${trigger.factor})!`,
      );
    }
  }

  /**
   * Is called when a user-configured automation trigger state (an external state outside this adapter, typically a
   * grid meter's current power) changes value. Drives the adapterAutomation zero feed-in control loop (see
   * services/adapterAutomation/adapterAutomation.ts) with the net grid power in W.
   *
   * With separate grid import / export states, the net grid power is import minus export. Both usually change
   * together (one rises from 0 while the other drops to 0), so changes arriving within a short time are combined into
   * one control cycle, instead of running one with a mix of an old and a new value.
   *
   * @param id the id of the trigger state
   * @param trigger what the trigger state measures, and the factor to W
   * @param trigger.role what the trigger state measures
   * @param trigger.factor the factor that converts its values to W
   * @param state the new state of the trigger state
   */
  private onAutomationTriggerStateChange(
    id: string,
    trigger: { role: AutomationTriggerRole; factor: number },
    state: ioBroker.State,
  ): void {
    this.log.debug(
      `[onAutomationTriggerStateChange] Automation trigger state '${id}' (${trigger.role}) changed to ${state.val} (ack: ${state.ack})!`,
    );

    if (state.val == null || Number.isNaN(Number(state.val))) {
      this.log.warn(
        `[onAutomationTriggerStateChange] Automation trigger state '${id}' has a non-numeric value (${state.val}), ignoring!`,
      );
      return;
    }

    noteGridMeterMessage(this);

    // The automation calculates in W
    const power = Number(state.val) * trigger.factor;

    if (trigger.role === "grid") {
      void runZeroFeedInAutomation(this, power);
      return;
    }

    this.automationTriggerValues[trigger.role] = power;

    if (!this.automationTriggerTimeout) {
      this.automationTriggerTimeout = this.setTimeout(() => {
        this.automationTriggerTimeout = undefined;
        void runZeroFeedInAutomation(
          this,
          calculateGridPower(this.automationTriggerValues.import ?? 0, this.automationTriggerValues.export ?? 0),
        );
      }, AUTOMATION_TRIGGER_COMBINE_MS);
    }
  }

  /**
   * Is called when 'adapterAutomation.automationEnabled' changes value. Logs the new state, sets all automation
   * device limits to 0 when automation is switched off, and warns if automation was enabled without an
   * automation trigger state configured, since it would then never run.
   *
   * @param state the new state of 'adapterAutomation.automationEnabled'
   */
  private onAdapterAutomationEnabledChange(state: ioBroker.State): void {
    const enabled = state.val === true;

    this.log.info(`[onAdapterAutomationEnabledChange] Adapter automation ${enabled ? "enabled" : "disabled"}!`);

    // Reset the PI controller on every on/off transition, so a windup accumulated before automation was
    // switched off (or before it starts fresh now) doesn't apply a stale correction based on old conditions.
    resetAdapterAutomationController(this);

    // Only on an actual on -> off change (lc === ts), so re-writing 'false' doesn't override limits that
    // were set manually while automation is off.
    if (!enabled && state.lc === state.ts) {
      void stopAdapterAutomation(this);
    }

    if (enabled && this.automationTriggers.size === 0) {
      this.log.error(
        "[onAdapterAutomationEnabledChange] Adapter automation was enabled, but no (valid) automation trigger state is configured in the adapter settings - automation will never run!",
      );
    }
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode
  module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new ZendureSolarflow(options);
} else {
  // otherwise start the instance directly
  (() => new ZendureSolarflow())();
}
