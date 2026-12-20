import type { ZendureSolarflow } from "../../main";

const LOG = "[evccControl]";

// Without a sign of life from evcc for this long, its last battery mode isn't trusted anymore and the automation
// runs as usual ('normal'), so the batteries don't stay locked or keep charging from the grid.
export const EVCC_TIMEOUT_MS = 15 * 60 * 1000;

/** Battery modes of evcc that the automation implements. */
export type EvccBatteryMode = "normal" | "holddischarge" | "charge" | "holdcharge";

/** Value of 'adapterAutomation.evccStatus'. */
export type EvccStatus = EvccBatteryMode | "chargeBlocked" | "paused" | "unavailable";

/** What evcc currently demands, applied on top of the switches of each device (which are never written). */
export interface IEvccOverride {
  /** Charge from the grid at full power. */
  forceAcCharging: boolean;
  /** Don't discharge the battery for feed-in. */
  disableDischarge: boolean;
  /** Don't charge from surplus. */
  disableAcCharging: boolean;
}

/** Tells how to detect that evcc isn't running anymore. */
export type EvccHeartbeat =
  // The state is written continuously while evcc is running
  | { type: "timestamp"; stateId: string }
  // The states are true while evcc is connected
  | { type: "connection"; stateIds: string[] };

// evcc's numeric BatteryMode enum (api/batterymode.go), used by scripts that get the mode from evcc as number.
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
  unavailable: { forceAcCharging: false, disableDischarge: false, disableAcCharging: false },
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

/**
 * Derives from the id of the battery mode state how to detect that evcc isn't running anymore.
 *
 * @param stateId id of the battery mode state
 * @returns the heartbeat, or undefined for own states, which can't be monitored
 */
export const getEvccHeartbeat = (stateId: string): EvccHeartbeat | undefined => {
  // evcc adapter: 'evcc.0.status.batteryMode'
  const adapterInstance = /^(evcc\.\d+)\./.exec(stateId)?.[1];
  if (adapterInstance) {
    return {
      type: "connection",
      stateIds: [`${adapterInstance}.info.connection`, `system.adapter.${adapterInstance}.alive`],
    };
  }

  // MQTT: '<topic>/site/batteryMode'. evcc publishes '<topic>/updated' continuously, but the mode only on a change.
  const mqttRoot = /^(.+)\.site\.batteryMode$/.exec(stateId)?.[1];
  if (mqttRoot) {
    return { type: "timestamp", stateId: `${mqttRoot}.updated` };
  }

  return undefined;
};

/**
 * Whether the state can't be the current battery mode: 'control.batteryMode' of the evcc adapter is the mode
 * requested from evcc by ioBroker, not the mode evcc currently demands.
 *
 * @param stateId id of the battery mode state
 */
export const isEvccModeRequestState = (stateId: string): boolean => /^evcc\.\d+\.control\./.test(stateId);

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
  !!adapter.config.enableAutomation &&
  !!adapter.config.evccBatteryModeStateId &&
  !isEvccModeRequestState(adapter.config.evccBatteryModeStateId);

/** Returns what evcc currently demands from the automation. */
export const getEvccOverride = (): IEvccOverride => OVERRIDES[status];

const isEvccAvailable = async (adapter: ZendureSolarflow, now: number): Promise<boolean> => {
  const heartbeat = getEvccHeartbeat(adapter.config.evccBatteryModeStateId);

  if (heartbeat?.type === "timestamp") {
    const state = await adapter.getForeignStateAsync(heartbeat.stateId);
    return state?.ts != null && now - state.ts <= EVCC_TIMEOUT_MS;
  }

  if (heartbeat?.type === "connection") {
    for (const stateId of heartbeat.stateIds) {
      const state = await adapter.getForeignStateAsync(stateId);
      // A short interruption (e.g. an update of evcc) is tolerated
      if (state && state.val !== true && now - state.lc > EVCC_TIMEOUT_MS) {
        return false;
      }
    }
  }

  return true;
};

const determineStatus = async (adapter: ZendureSolarflow): Promise<EvccStatus> => {
  if ((await adapter.getStateAsync("adapterAutomation.evccControlEnabled"))?.val === false) {
    return "paused";
  }

  if (!(await isEvccAvailable(adapter, Date.now()))) {
    return "unavailable";
  }

  const value = (await adapter.getForeignStateAsync(adapter.config.evccBatteryModeStateId))?.val;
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
 * every change of these states, and every minute to check the heartbeat of evcc.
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
    const message = `${LOG} Status changed: ${status} -> ${newStatus}`;
    if (newStatus === "unavailable") {
      adapter.log.warn(`${message} (no sign of life from evcc for more than ${EVCC_TIMEOUT_MS / 60000} minutes)`);
    } else {
      adapter.log.info(message);
    }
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
  const { evccBatteryModeStateId, evccChargeBlockStateId } = adapter.config;

  if (!evccBatteryModeStateId) {
    return;
  }

  if (isEvccModeRequestState(evccBatteryModeStateId)) {
    adapter.log.error(
      `${LOG} '${evccBatteryModeStateId}' is the mode requested from evcc, not its current battery mode - control by evcc is off! Please select 'status.batteryMode' of the evcc adapter instead.`,
    );
    return;
  }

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
        unavailable: "unavailable",
      },
    },
    native: {},
  });

  if ((await adapter.getStateAsync("adapterAutomation.evccControlEnabled"))?.val == null) {
    await adapter.setState("adapterAutomation.evccControlEnabled", true, true);
  }

  for (const stateId of [evccBatteryModeStateId, evccChargeBlockStateId]) {
    if (!stateId) {
      continue;
    }
    if ((await adapter.getForeignObjectAsync(stateId))?.type !== "state") {
      adapter.log.error(`${LOG} State '${stateId}' does not exist! Please check the adapter settings.`);
    }
    // Also subscribed if it doesn't exist yet, e.g. because evcc hasn't published it so far
    adapter.subscribeForeignStates(stateId);
  }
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
  (id === adapter.config.evccBatteryModeStateId ||
    id === adapter.config.evccChargeBlockStateId ||
    id === `${adapter.namespace}.adapterAutomation.evccControlEnabled`);
