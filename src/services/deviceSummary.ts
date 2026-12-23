import type { ZendureSolarflow } from "../main";
import type { ZenIobDevice } from "../models/deviceModels/ZenIobDevice";
import { toHoursAndMinutes } from "../helpers/timeHelper";

const LOG = "[deviceSummary]";

/** Channel with the values summed up over all devices. */
export const SUMMARY_CHANNEL = "adapterAutomation.info";

/** Recalculate at most this often, even if the devices send their values faster. */
const SUMMARY_THROTTLE_MS = 2000;

/** Remaining times above this are not shown, same as the per-device calculation. */
const MAX_REMAINING_HOURS = 48;

/** Device states the summary is calculated from: a change of one of them recalculates the summary. */
export const SUMMARY_SOURCE_STATES = new Set([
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
  "wifiState",
]);

interface ISummaryStateDefinition {
  nameDe: string;
  nameEn: string;
  type: "number" | "string";
  role: string;
  unit?: string;
}

const SUMMARY_STATES: Record<string, ISummaryStateDefinition> = {
  electricLevel: {
    nameDe: "SOC aller Geräte (nach Kapazität gewichtet)",
    nameEn: "SOC of all devices (weighted by capacity)",
    type: "number",
    role: "value.battery",
    unit: "%",
  },
  minSoc: {
    nameDe: "Min. SOC aller Geräte (nach Kapazität gewichtet)",
    nameEn: "Min. SOC of all devices (weighted by capacity)",
    type: "number",
    role: "value.battery",
    unit: "%",
  },
  maxSoc: {
    nameDe: "Max. SOC aller Geräte (nach Kapazität gewichtet)",
    nameEn: "Max. SOC of all devices (weighted by capacity)",
    type: "number",
    role: "value.battery",
    unit: "%",
  },
  capacityWh: {
    nameDe: "Kapazität aller Batterien",
    nameEn: "Capacity of all batteries",
    type: "number",
    role: "value.energy",
    unit: "Wh",
  },
  energyWh: {
    nameDe: "Energie in allen Batterien",
    nameEn: "Energy in all batteries",
    type: "number",
    role: "value.energy",
    unit: "Wh",
  },
  packPower: {
    nameDe: "Lade/Entladeleistung aller Batterien (positiv = laden)",
    nameEn: "Charge/discharge power of all batteries (positive = charging)",
    type: "number",
    role: "value.power",
    unit: "W",
  },
  outputPackPower: {
    nameDe: "Ladeleistung aller Batterien",
    nameEn: "Charge power of all batteries",
    type: "number",
    role: "value.power",
    unit: "W",
  },
  packInputPower: {
    nameDe: "Entladeleistung aller Batterien",
    nameEn: "Discharge power of all batteries",
    type: "number",
    role: "value.power",
    unit: "W",
  },
  outputHomePower: {
    nameDe: "Ausgangsleistung ins Haus aller Geräte",
    nameEn: "Output power to home of all devices",
    type: "number",
    role: "value.power",
    unit: "W",
  },
  gridInputPower: {
    nameDe: "Netzeingangsleistung aller Geräte",
    nameEn: "Grid input power of all devices",
    type: "number",
    role: "value.power",
    unit: "W",
  },
  solarInputPower: {
    nameDe: "Solarleistung aller Geräte",
    nameEn: "Solar input power of all devices",
    type: "number",
    role: "value.power",
    unit: "W",
  },
  chargeMaxLimit: {
    nameDe: "Maximal akzeptable Ladeleistung aller Geräte",
    nameEn: "Highest acceptable charge power of all devices",
    type: "number",
    role: "value.power",
    unit: "W",
  },
  inverseMaxPower: {
    nameDe: "Maximale Ausgangsleistung aller Geräte",
    nameEn: "Maximum output power of all devices",
    type: "number",
    role: "value.power",
    unit: "W",
  },
  remainOutTime: {
    nameDe: "Erwartete Entladedauer aller Batterien (bis min. SOC)",
    nameEn: "Remaining discharge time of all batteries (until min. SOC)",
    type: "string",
    role: "value",
  },
  remainInputTime: {
    nameDe: "Erwartete Ladedauer aller Batterien (bis max. SOC)",
    nameEn: "Remaining charge time of all batteries (until max. SOC)",
    type: "string",
    role: "value",
  },
  devicesOnline: {
    nameDe: "Geräte in der Summe (online)",
    nameEn: "Devices in the sum (online)",
    type: "number",
    role: "value",
  },
  devicesTotal: {
    nameDe: "Geräte gesamt",
    nameEn: "Devices total",
    type: "number",
    role: "value",
  },
};

/** Recalculates regularly, so the sum also follows changes that do not come from a device state (e.g. a new battery). */
const SUMMARY_REFRESH_INTERVAL_MS = 60 * 1000;

let summaryTimer: ioBroker.Timeout | undefined;
let summaryInterval: ioBroker.Interval | undefined;
let isSummaryRunning = false;
let isSummaryPending = false;

/**
 * Smart meters have no battery and no inverter, they are not part of the summary.
 *
 * @param device the device to check
 */
const isSmartMeter = (device: ZenIobDevice): boolean => device.productKey.toLowerCase().startsWith("smartmeter");

const readNumber = async (adapter: ZendureSolarflow, id: string): Promise<number | undefined> => {
  const state = await adapter.getStateAsync(id);
  if (state?.val == null || state.val === "") {
    return undefined;
  }
  const value = Number(state.val);
  return Number.isFinite(value) ? value : undefined;
};

/**
 * Creates the channel 'adapterAutomation.info' and its states. Independent of the automation setting, as the
 * summary is useful without the automation, too.
 *
 * @param adapter the adapter instance
 */
export const createDeviceSummaryStates = async (adapter: ZendureSolarflow): Promise<void> => {
  await adapter.extendObject("adapterAutomation", {
    type: "channel",
    common: { name: { de: "Adapter-Automatisierung", en: "Adapter automation" } },
    native: {},
  });

  await adapter.extendObject(SUMMARY_CHANNEL, {
    type: "channel",
    common: { name: { de: "Summe aller Geräte", en: "Sum of all devices" } },
    native: {},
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
        ...(definition.unit ? { unit: definition.unit } : {}),
      },
      native: {},
    });
  }
};

/**
 * Sums the values of all devices (without smart meters and devices that are offline) and writes them to
 * 'adapterAutomation.info'.
 *
 * @param adapter the adapter instance
 */
const calculateDeviceSummary = async (adapter: ZendureSolarflow): Promise<void> => {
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
    const levels: { level: number; minSoc: number; socSet: number; capacityWh?: number }[] = [];

    for (const device of devices) {
      const id = `${device.productKey}.${device.deviceKey}`;

      // Only a device that is known to be disconnected is left out, its last values are outdated
      if ((await readNumber(adapter, `${id}.wifiState`)) === 0) {
        continue;
      }
      devicesOnline++;

      outputPackPower += Math.max(0, (await readNumber(adapter, `${id}.outputPackPower`)) ?? 0);
      packInputPower += Math.max(0, (await readNumber(adapter, `${id}.packInputPower`)) ?? 0);
      outputHomePower += (await readNumber(adapter, `${id}.outputHomePower`)) ?? 0;
      gridInputPower += (await readNumber(adapter, `${id}.gridInputPower`)) ?? 0;
      solarInputPower += (await readNumber(adapter, `${id}.solarInputPower`)) ?? 0;
      // Like the automation: devices that don't report it are charged up to their maximum input
      chargeMaxLimit += Math.max(0, (await readNumber(adapter, `${id}.chargeMaxLimit`)) ?? device.maxInputLimit ?? 0);
      inverseMaxPower += Math.max(0, (await readNumber(adapter, `${id}.inverseMaxPower`)) ?? 0);

      const level = await readNumber(adapter, `${id}.electricLevel`);
      if (level != null) {
        // Nominal capacity of the detected batteries, otherwise the capacity counted by the energy calculation
        const countedWh = await readNumber(adapter, `${id}.calculations.energyWhMax`);
        const capacityWh = device.nominalCapacityWh ?? (countedWh != null && countedWh > 0 ? countedWh : undefined);
        levels.push({
          level: Math.min(100, Math.max(0, level)),
          minSoc: (await readNumber(adapter, `${id}.minSoc`)) ?? 0,
          socSet: (await readNumber(adapter, `${id}.socSet`)) ?? 100,
          capacityWh,
        });
      }
    }

    const knownCapacities = levels.filter((x) => x.capacityWh != null).map((x) => x.capacityWh as number);
    const capacityWh = knownCapacities.reduce((sum, x) => sum + x, 0);
    // A device with unknown capacity counts like an average device; if no capacity is known at all, all count equal
    const fallbackWeight = knownCapacities.length > 0 ? capacityWh / knownCapacities.length : 1;

    let weightedLevel = 0;
    let weightedMinSoc = 0;
    let weightedMaxSoc = 0;
    let totalWeight = 0;
    let energyWh = 0;
    let dischargeableWh = 0;
    let chargeableWh = 0;
    for (const x of levels) {
      const weight = x.capacityWh ?? fallbackWeight;
      weightedLevel += x.level * weight;
      weightedMinSoc += x.minSoc * weight;
      weightedMaxSoc += x.socSet * weight;
      totalWeight += weight;

      if (x.capacityWh != null) {
        energyWh += (x.level / 100) * x.capacityWh;
        dischargeableWh += (Math.max(0, x.level - x.minSoc) / 100) * x.capacityWh;
        chargeableWh += (Math.max(0, x.socSet - x.level) / 100) * x.capacityWh;
      }
    }

    const formatRemaining = (energy: number, power: number): string => {
      if (power <= 0 || capacityWh <= 0) {
        return "";
      }
      const hours = energy / power;
      return hours < MAX_REMAINING_HOURS ? toHoursAndMinutes(Math.round(hours * 60)) : "";
    };

    const values: Record<string, number | string> = {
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
      devicesTotal: devices.length,
    };
    if (totalWeight > 0) {
      values.electricLevel = Math.round((weightedLevel / totalWeight) * 10) / 10;
      values.minSoc = Math.round((weightedMinSoc / totalWeight) * 10) / 10;
      values.maxSoc = Math.round((weightedMaxSoc / totalWeight) * 10) / 10;
    }

    for (const [key, value] of Object.entries(values)) {
      await adapter.setStateChangedAsync(`${SUMMARY_CHANNEL}.${key}`, value, true);
    }
  } catch (error) {
    adapter.log.warn(`${LOG} Calculating the sum of all devices failed: ${(error as Error).message}`);
  }
};

/**
 * Calculates the summary now. If it's already being calculated, it's calculated once more afterwards, so the
 * last change is not lost.
 *
 * @param adapter the adapter instance
 */
export const updateDeviceSummary = async (adapter: ZendureSolarflow): Promise<void> => {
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

/**
 * Recalculates the summary soon. Several changes within a short time lead to one calculation.
 *
 * @param adapter the adapter instance
 */
export const scheduleDeviceSummaryUpdate = (adapter: ZendureSolarflow): void => {
  if (summaryTimer) {
    return;
  }
  summaryTimer = adapter.setTimeout(() => {
    summaryTimer = undefined;
    void updateDeviceSummary(adapter);
  }, SUMMARY_THROTTLE_MS);
};

/**
 * Creates the summary states, calculates the summary and recalculates it every minute.
 *
 * @param adapter the adapter instance
 */
export const startDeviceSummary = async (adapter: ZendureSolarflow): Promise<void> => {
  await createDeviceSummaryStates(adapter);
  scheduleDeviceSummaryUpdate(adapter);
  summaryInterval = adapter.setInterval(() => void updateDeviceSummary(adapter), SUMMARY_REFRESH_INTERVAL_MS);
};

/**
 * Stops the recalculation (adapter stop).
 *
 * @param adapter the adapter instance
 */
export const stopDeviceSummary = (adapter: ZendureSolarflow): void => {
  if (summaryInterval) {
    adapter.clearInterval(summaryInterval);
    summaryInterval = undefined;
  }
  if (summaryTimer) {
    adapter.clearTimeout(summaryTimer);
    summaryTimer = undefined;
  }
  isSummaryPending = false;
};
