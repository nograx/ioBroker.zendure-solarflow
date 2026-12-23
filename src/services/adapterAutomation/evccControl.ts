import type { ZendureSolarflow } from "../../main";

const LOG = "[evccControl]";

/**
 * State that evcc writes its battery mode to, as 'batterymode' of its custom battery meter (via the REST API adapter
 * or MQTT, see the evcc setup in the adapter settings).
 */
export const EVCC_BATTERY_MODE_STATE = "adapterAutomation.evccBatteryMode";

/** Battery modes of evcc that the automation implements. */
export type EvccBatteryMode = "normal" | "holddischarge" | "charge" | "holdcharge";

/** Value of 'adapterAutomation.evccStatus'. */
export type EvccStatus = EvccBatteryMode | "chargeBlocked" | "paused";

/** What evcc currently demands, applied on top of the switches of each device (which are never written). */
export interface IEvccOverride {
  /** Charge from the grid at full power. */
  forceAcCharging: boolean;
  /** Don't discharge the battery for feed-in. */
  disableDischarge: boolean;
  /** Don't charge from surplus. */
  disableAcCharging: boolean;
}

// evcc's numeric BatteryMode enum (api/batterymode.go), which evcc writes via the REST API adapter.
const EVCC_MODE_NUMBERS = ["unknown", "normal", "holddischarge", "charge", "holdcharge", "discharge"];

const SUPPORTED_MODES: readonly string[] = ["normal", "holddischarge", "charge", "holdcharge"];

const OVERRIDES: Record<EvccStatus, IEvccOverride> = {
  normal: { forceAcCharging: false, disableDischarge: false, disableAcCharging: false },
  holddischarge: { forceAcCharging: false, disableDischarge: true, disableAcCharging: false },
  charge: { forceAcCharging: true, disableDischarge: true, disableAcCharging: false },
  holdcharge: { forceAcCharging: false, disableDischarge: false, disableAcCharging: true },
  // evcc wants to charge, but grid charging is blocked: still save the battery
  chargeBlocked: { forceAcCharging: false, disableDischarge: true, disableAcCharging: false },
  paused: { forceAcCharging: false, disableDischarge: false, disableAcCharging: false },
};

/**
 * Converts the value of the battery mode state to a mode. Accepts evcc's names (also the old name 'hold', used
 * before evcc 0.320) and its numeric values.
 *
 * @param value the value of the battery mode state
 * @returns the mode, or undefined if the value is unknown or not supported
 */
export const parseEvccBatteryMode = (value: ioBroker.StateValue | undefined): EvccBatteryMode | undefined => {
  let mode = String(value ?? "")
    .trim()
    .toLowerCase();

  if (/^\d+$/.test(mode)) {
    mode = EVCC_MODE_NUMBERS[Number(mode)] ?? "";
  }
  if (mode === "hold") {
    mode = "holddischarge";
  }

  return SUPPORTED_MODES.includes(mode) ? (mode as EvccBatteryMode) : undefined;
};

const isOn = (value: unknown): boolean =>
  value === true || (typeof value === "number" && value !== 0) || ["true", "1", "on"].includes(String(value));

let status: EvccStatus = "normal";
let lastUnsupportedValue: string | undefined;
let refreshCounter = 0;

/**
 * Whether control by evcc is configured in the adapter settings.
 *
 * @param adapter the adapter instance
 */
export const isEvccControlConfigured = (adapter: ZendureSolarflow): boolean =>
  !!adapter.config.enableAutomation && !!adapter.config.useEvccControl;

/** Returns what evcc currently demands from the automation. */
export const getEvccOverride = (): IEvccOverride => OVERRIDES[status];

const determineStatus = async (adapter: ZendureSolarflow): Promise<EvccStatus> => {
  if ((await adapter.getStateAsync("adapterAutomation.evccControlEnabled"))?.val === false) {
    return "paused";
  }

  const value = (await adapter.getStateAsync(EVCC_BATTERY_MODE_STATE))?.val;
  const mode = parseEvccBatteryMode(value);

  if (!mode) {
    if (lastUnsupportedValue !== String(value)) {
      lastUnsupportedValue = String(value);
      adapter.log.warn(`${LOG} Battery mode '${value}' of evcc is unknown or not supported, using 'normal'!`);
    }
    return "normal";
  }
  lastUnsupportedValue = undefined;

  if (mode === "charge" && adapter.config.evccChargeBlockStateId) {
    const blockState = await adapter.getForeignStateAsync(adapter.config.evccChargeBlockStateId);
    if (isOn(blockState?.val)) {
      return "chargeBlocked";
    }
  }

  return mode;
};

/**
 * Reads the battery mode of evcc and the related states. The next control cycle applies the result. Called on
 * every change of these states, and every minute.
 *
 * @param adapter the adapter instance
 */
export const refreshEvccControl = async (adapter: ZendureSolarflow): Promise<void> => {
  if (!isEvccControlConfigured(adapter)) {
    status = "normal";
    return;
  }

  const refreshId = ++refreshCounter;
  const newStatus = await determineStatus(adapter);

  // A newer refresh was started in the meantime, its values are more recent
  if (refreshId !== refreshCounter) {
    return;
  }

  if (newStatus !== status) {
    adapter.log.info(`${LOG} Status changed: ${status} -> ${newStatus}`);
    status = newStatus;
  }

  await adapter.setStateChangedAsync("adapterAutomation.evccStatus", newStatus, true);
};

/**
 * Creates the states for the control by evcc, subscribes to the configured states and reads them once.
 *
 * @param adapter the adapter instance
 */
export const startEvccControl = async (adapter: ZendureSolarflow): Promise<void> => {
  if (!isEvccControlConfigured(adapter)) {
    return;
  }

  await adapter.extendObject(EVCC_BATTERY_MODE_STATE, {
    type: "state",
    common: {
      name: {
        de: "Batteriemodus von evcc (von evcc geschrieben)",
        en: "Battery mode of evcc (written by evcc)",
      },
      type: "number",
      desc: "evccBatteryMode",
      role: "level.mode",
      read: true,
      write: true,
      states: { 1: "normal", 2: "holddischarge", 3: "charge", 4: "holdcharge" },
    },
    native: {},
  });

  await adapter.extendObject("adapterAutomation.evccControlEnabled", {
    type: "state",
    common: {
      name: {
        de: "Steuerung durch evcc aktiv",
        en: "Control by evcc enabled",
      },
      type: "boolean",
      desc: "evccControlEnabled",
      role: "switch.enable",
      read: true,
      write: true,
      def: true,
    },
    native: {},
  });

  await adapter.extendObject("adapterAutomation.evccStatus", {
    type: "state",
    common: {
      name: {
        de: "Aktuelle Vorgabe von evcc",
        en: "Current demand of evcc",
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
      },
    },
    native: {},
  });

  if ((await adapter.getStateAsync("adapterAutomation.evccControlEnabled"))?.val == null) {
    await adapter.setState("adapterAutomation.evccControlEnabled", true, true);
  }

  const { evccChargeBlockStateId } = adapter.config;
  if (evccChargeBlockStateId) {
    if ((await adapter.getForeignObjectAsync(evccChargeBlockStateId))?.type !== "state") {
      adapter.log.error(`${LOG} State '${evccChargeBlockStateId}' does not exist! Please check the adapter settings.`);
    }
    adapter.subscribeForeignStates(evccChargeBlockStateId);
  }
  adapter.subscribeStates(EVCC_BATTERY_MODE_STATE);
  adapter.subscribeStates("adapterAutomation.evccControlEnabled");

  await refreshEvccControl(adapter);
};

/**
 * Whether a changed state influences the control by evcc (see startEvccControl).
 *
 * @param adapter the adapter instance
 * @param id id of the changed state
 */
export const isEvccControlState = (adapter: ZendureSolarflow, id: string): boolean =>
  isEvccControlConfigured(adapter) &&
  (id === `${adapter.namespace}.${EVCC_BATTERY_MODE_STATE}` ||
    (!!adapter.config.evccChargeBlockStateId && id === adapter.config.evccChargeBlockStateId) ||
    id === `${adapter.namespace}.adapterAutomation.evccControlEnabled`);
