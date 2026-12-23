import type { ZendureSolarflow } from "../../main";
import type { ZenIobDevice } from "../../models/deviceModels/ZenIobDevice";
import {
  DEVICE_STATUS_AUTOMATION_DISABLED,
  DEVICE_STATUS_DEVICE_DISABLED,
  DEVICE_STATUS_GRID_METER_SILENT,
  DEVICE_STATUS_WAITING_FOR_TRIGGER,
  type DeviceTask,
  getDeviceTaskCode,
} from "./deviceStatus";
import { getEvccOverride } from "./evccControl";

const LOG = "[adapterAutomation]";

// SOC-weighting exponent for distributing the required home usage across devices by their share of total SOC.
const EXPONENT = 1.8;

// Once the number of active devices grows, keep it from shrinking again for a while, to avoid rapid on/off flapping.
const INVERTER_MIN_HOLD_MS = 5 * 60 * 1000;

// Above this fleet-wide minimum SOC (%), 'adapterAutomation.setPointNearlyFull' is used instead of
// 'adapterAutomation.setPoint', since the batteries can no longer usefully absorb more power.
const NEARLY_FULL_SOC = 90;

// A device that just had its autoModel changed needs this long before it reliably accepts a new setpoint.
const AUTO_MODEL_SETTLE_MS = 7000;

// An inverter ramping up from 0W (standby) needs about this long before it actually starts delivering power.
const WAKE_UP_MS = 9000;

// Skip a control cycle if any device's output limit state changed more recently than this (still settling).
const RECENT_CHANGE_SKIP_MS = 2000;

// A device is kept at a keep-alive limit (feed-in standby at +minLimit, or charge keep-alive at -minLimit, see
// getMinLimit) instead of a full stop to 0W once idle, so it reacts faster once needed again; after this long
// unchanged it's released to 0W. The charge keep-alive keeps an AC-only device in charge mode instead of
// dropping straight to 0W, which would switch it internally from charge to discharge/off mode and trip a relay.
const MIN_STANDBY_TIME_MS = 3 * 60 * 1000;

// Smallest non-zero limit magnitude (W) a device accepts: zenSDK devices can't go below 30W (or -30W), others 10W.
const ZEN_SDK_MIN_LIMIT_W = 30;
const DEFAULT_MIN_LIMIT_W = 10;

// A device may only start a new charge (negative limit) once it has stopped both charging and feeding in
// for at least 'adapterAutomation.minIdleBeforeCharge' seconds (this is its fallback, in ms), so it doesn't flip
// directly from discharging to charging (or back) too often. The state can't go below MIN_IDLE_BEFORE_CHARGE_MIN_MS.
const DEFAULT_MIN_IDLE_BEFORE_CHARGE_MS = 60 * 1000;
const MIN_IDLE_BEFORE_CHARGE_MIN_MS = 5 * 1000;

// A device with '<device>.adapterAutomation.feedInSolarOnly' set feeds in at most its current solar input, so it
// doesn't discharge its battery - but only while its solar input is above this threshold (W). At or below it
// (e.g. at night) the cap doesn't apply and the device may feed in from its battery as usual.
// '<device>.adapterAutomation.disableDischarge' applies the same cap above this threshold, but blocks feed-in
// entirely at or below it, so the battery is never discharged for feed-in.
const SOLAR_ONLY_THRESHOLD_W = 50;
// How far (W) a limit may exceed that cap before it's corrected although the grid power is within the target range.
const SOLAR_CAP_TOLERANCE_W = 30;

// Rate limit for feed-in adjustments: only applied when the adjustment reverses direction compared to the
// last one. A fluctuating load (e.g. a washing machine) reverses direction nearly every cycle and should be
// damped; a genuine sustained change in demand keeps moving in the same direction and passes unthrottled.
// Starting (0/standby -> X) and stopping (X -> 0) are exempt, so they still react immediately.
const MAX_FEED_IN_STEP_W = 100;

// Smoothing factor for the fast, internally calculated moving average of the grid meter value, used as the
// feedback signal for feed-in and charge control - reacts to a genuine trend within a few cycles, but smooths
// out single noisy readings (e.g. a washing machine flipping between -250W and +280W every few seconds).
const SHORT_TERM_GRID_ALPHA = 0.3;

// A genuine load step (e.g. a 2000W heater switching on/off) would take the smoothed home usage many cycles to
// follow. If the current home usage deviates from the smoothed one by more than this (W) in two control cycles
// in a row, in the same direction, the average jumps straight to the current value instead. A load flipping
// back and forth (e.g. a washing machine) never deviates the same way twice in a row, so it stays smoothed.
const HOME_USAGE_STEP_W = 300;

// A grid surplus (fast grid average at least 'adapterAutomation.surplusChargeTrigger' W below setPoint) only
// counts as confirmed once it has lasted this long without interruption - a brief excursion must not start a
// new charge, otherwise the device keeps flickering between charging and not charging. Time based, so it's
// independent of how often the grid meter updates and of the size of the surplus.
const SURPLUS_CONFIRM_MS = 30 * 1000;

// After a charge limit change, the charge budget is held for at least this long - and up to CHARGE_SETTLE_MS
// while the device's reported charge power ('gridInputPower') is still more than CHARGE_SETTLED_TOLERANCE_W
// (or 10%) away from its limit - so the device has time to ramp up and report its new charge power. Until
// then the grid value and the reported charge power don't match (the meter usually sees the new power first),
// and the budget would be miscalculated. Only a clear grid import (see CHARGE_HOLD_IMPORT_W) cuts it earlier.
const CHARGE_HOLD_MS = 10 * 1000;
const CHARGE_SETTLED_TOLERANCE_W = 50;
// Grid import (W) beyond setPoint - not explained by a device still drawing more than its new, lower limit -
// that cuts the charge budget right away, held or not (e.g. a cloud ends the surplus, or a load switches on):
// the smoothed feed-forward would otherwise take several cycles to follow, charging from the grid meanwhile.
// Kept well below typical charge powers - a few hundred watts of import would be most of the charge power.
const CHARGE_HOLD_IMPORT_W = 100;

// Safety net: the charge budget is never held longer than this in one go. Should a device's limit keep changing
// for whatever reason (each change restarts CHARGE_HOLD_MS), the budget would otherwise stay frozen forever and
// a surplus could never be absorbed. After this time the hold is skipped for one cycle.
const CHARGE_HOLD_MAX_MS = 30 * 1000;

// A charge limit change smaller than this (W) - or CHARGE_LIMIT_DEADBAND_RATIO of the current charge limit,
// whichever is larger - is not sent: it hardly changes the charge power, but each change restarts the charge
// hold (see CHARGE_HOLD_MS) and costs a device write. Starting/stopping a charge and the keep-alive always apply.
const CHARGE_LIMIT_DEADBAND_W = 10;
const CHARGE_LIMIT_DEADBAND_RATIO = 0.05;

// The charge integral only builds up while the error is at most this large (W), see FEED_IN_INTEGRAL_BAND_W.
const CHARGE_INTEGRAL_BAND_W = 100;

// Charge limits with a magnitude between 1W and this value can't be driven cleanly by the device (charge
// current too low) - rounded down to 0 instead of sending an ineffective tiny limit.
const CHARGE_DEAD_ZONE_MAX_W = 20;

// Another AC-only device only joins charging once the total charge budget divided by the number of devices
// gives at least this much per device - e.g. at 100W: budget <= 199W -> 1 device, >= 200W -> 2 devices.
const CHARGE_MIN_PER_DEVICE_W = 100;

// Fraction of the currently allocated max power that must be requested before another device is activated.
const UTILIZATION_THRESHOLD = 0.7;

// A challenger device must beat the current lead device's score (see sortAutomationDevices) by more than
// this margin to take over as lead; otherwise the current lead stays in place. Keeps the lead device from
// swapping every hour over a marginal SOC difference (roughly 8 percentage points of SOC, given the 0.6
// SOC weight in getScore()).
const LEAD_HYSTERESIS_MARGIN = 5;

// Fallback for 'adapterAutomation.acOnlyPenalty' (%): the score lead an AC-only device needs over the
// other devices (see sortAutomationDevices) once they average above 35% SOC.
const DEFAULT_AC_ONLY_PENALTY = 50;

// Grid meter surplus charging: once the meter is exporting 'adapterAutomation.surplusChargeTrigger' W
// (this is its fallback) beyond setPoint, there's clearly spare power to charge AC-only devices with.
// SURPLUS_SETPOINT_BUFFER_W keeps a margin below setPoint while that's active, so the meter doesn't
// hover right at the trigger edge and flicker in/out - so the trigger must not be below that buffer.
const DEFAULT_SURPLUS_CHARGE_TRIGGER_W = 100;
const SURPLUS_SETPOINT_BUFFER_W = 30;

// A sole AC-only device that's surplus charging switches straight back to feed-in once the home usage
// (excluding its own charge power) exceeds setPoint by this margin - the margin keeps small fluctuations
// around setPoint from flipping it between charging and feeding in.
const SOLE_DEVICE_FEED_IN_RETURN_W = 50;

// A charging device doesn't necessarily draw its commanded charge limit: e.g. a nearly full battery tapers its
// charge power down (BMS), so a device set to -600W may only draw 80W. Once its limit has been unchanged this
// long (ramp-up done), its measured AC input ('gridInputPower') is used as its charge power instead of the
// commanded limit - otherwise the home usage is underestimated by the difference (causing grid import), and
// the charge budget keeps assigning power the device can't absorb.
const CHARGE_SETTLE_MS = 30 * 1000;

// Fallback for 'adapterAutomation.gridMeterTimeout' (minutes): without any value of the grid meter for this long, the
// devices are set to 0W (see checkGridMeter), instead of keeping their last limit forever.
const DEFAULT_GRID_METER_TIMEOUT_MIN = 5;

interface IPidConfig {
  KP: number;
  KI: number;
  KD: number;
  INTEGRAL_MIN: number;
  INTEGRAL_MAX: number;
}

// Feed-in controller. KD damps fast changes (brakes the controller before it overshoots); kept small since
// even the smoothed grid average still partly follows short load jumps. The integral limits allow a
// correction of up to +-100W (KI * limit), enough to remove a lasting offset of the feed-forward estimate
// (e.g. a device not delivering exactly its limit); windup is prevented by freezing it while the feed-in
// can't move further in the error's direction, and while the error is outside FEED_IN_INTEGRAL_BAND_W (see
// runZeroFeedInAutomation).
const PI_CONTROLLER: IPidConfig = {
  KP: 0.15,
  KI: 0.02,
  KD: 0.05,
  INTEGRAL_MIN: -5000,
  INTEGRAL_MAX: 5000,
};

// Charge controller for the surplus charge budget. Only a correction on top of the feed-forward (the smoothed
// grid value without the devices' own charge power, see runZeroFeedInAutomation), which already covers the
// whole surplus - a P term would count each change twice and overshoot, so only the integral (up to +-50W)
// removes a lasting offset, e.g. a device drawing slightly more or less than reported.
const CHARGE_PI: IPidConfig = {
  KP: 0,
  KI: 0.02,
  KD: 0,
  INTEGRAL_MIN: -2500,
  INTEGRAL_MAX: 2500,
};

// Caps how much wall-clock time a single PID calculate() call can inject into the integral term, so a
// first call, or one arriving after a long gap (e.g. automation was sitting in the dead band, or was just
// re-enabled), doesn't apply a large instantaneous windup as if that whole gap had been a sustained error.
// A gap longer than this also drops the derivative term for that call, since the previous error is stale.
const MAX_PI_DT_SECONDS = 10;

// The feed-in integral only builds up while the error is at most this large (W). Large errors (e.g. a load
// step) are covered by the feed-forward of the home usage within a few cycles anyway; integrating them too
// would fill the integral up to its limit during the ramp, and make the feed-in overshoot afterwards.
const FEED_IN_INTEGRAL_BAND_W = 100;

interface IAutomationDeviceState {
  /** Whether this device's own 'adapterAutomation.automationEnabled' switch is on, refreshed once per cycle. */
  enabled: boolean;
  /** Whether this device is charged by 'adapterAutomation.forceAcCharging' or by evcc, refreshed once per cycle. */
  forceAcCharging: boolean;
  /**
   * Whether this (non AC-only) device's 'adapterAutomation.acChargingAllowed' switch is on, refreshed once per
   * cycle: it then charges from surplus like an AC-only device (see canSurplusCharge).
   */
  acChargingAllowed: boolean;
  /**
   * Whether this (AC-only) device's 'adapterAutomation.disableAcCharging' switch is on, refreshed once per cycle: it then
   * neither charges from surplus nor by forceAcCharging (see canSurplusCharge).
   */
  disableAcCharging: boolean;
  /**
   * Whether this (non AC-only) device's 'adapterAutomation.feedInSolarOnly' switch is on, refreshed once per
   * cycle: its maxLimit is then capped at its current solar input if that's above SOLAR_ONLY_THRESHOLD_W
   * (see applyMaxLimit).
   */
  feedInSolarOnly: boolean;
  /**
   * Whether this device's 'adapterAutomation.disableDischarge' switch is on, refreshed once per cycle: like
   * feedInSolarOnly, but its maxLimit is 0 at or below SOLAR_ONLY_THRESHOLD_W (see applyMaxLimit).
   */
  disableDischarge: boolean;
  /** Whether evcc (and not the device's own switches) currently makes it charge from the grid. */
  evccCharging: boolean;
  /** Whether evcc (and not the device's own switch) currently blocks discharging. */
  evccDischargeLocked: boolean;
  /** Whether evcc (and not the device's own switch) currently blocks charging from surplus. */
  evccSurplusLocked: boolean;
  /** Device's 'name' state, refreshed by updateAutomationDeviceMetrics; empty until first read. */
  name: string;
  soc: number;
  minSoc: number;
  /** Whether the device runs its SOC calibration ('socStatus' == 1), refreshed by updateAutomationDeviceMetrics. */
  isCalibrating: boolean;
  /** Max output limit from (suggested) inverseMaxPower, refreshed by updateAutomationDeviceMetrics. */
  configuredMaxLimit: number;
  /**
   * Effective max output limit: configuredMaxLimit, capped at the solar input if feedInSolarOnly or
   * disableDischarge is set and the solar input is above SOLAR_ONLY_THRESHOLD_W; 0 with disableDischarge at or
   * below it.
   */
  maxLimit: number;
  /** Highest acceptable charge power (W); from the device's reported 'chargeMaxLimit', or maxInputLimit if not (yet) reported. */
  chargeMaxLimit: number;
  solarInputPower: number;
  currentLimit: number;
  newLimit: number;
  share: number;
  /** Whether this device was asked for more power than its maxLimit allows (no headroom left). */
  isAtCapacity: boolean;
  lastChangeMs: number;
  /**
   * Until when the device is still waking up (ramping up from standby, or settling after an autoModel change):
   * it keeps its current limit and gets no new one until then, while the other devices are still controlled.
   */
  wakingUntilMs: number;
  /**
   * Measured AC output to the home (W, from 'outputHomePower'), only refreshed while the device is waking up:
   * replaces its commanded limit in the home usage estimate, since it doesn't deliver that limit yet.
   */
  measuredOutputPower: number;
  /**
   * Measured AC charge power (W, from 'gridInputPower'), only refreshed while the device is charging; undefined
   * if the device doesn't report it. See getEffectiveChargePower.
   */
  measuredChargePower?: number;
  /** Last transition from charging (negative) to not charging (>= 0); undefined = never charged. */
  chargingStoppedMs?: number;
  /** Last transition from feeding in (positive) to not feeding in (<= 0); undefined = never fed in. */
  dischargingStoppedMs?: number;
  /** Direction (-1/0/1) of the last feed-in adjustment, see MAX_FEED_IN_STEP_W. */
  lastFeedInDeltaSign?: number;
  pendingTimeout?: ioBroker.Timeout;
  /**
   * Number of limit commands sent but not yet completed (see sendDeviceLimit). zenSDK devices need several
   * HTTP requests per limit and only update 'control.setDeviceAutomationInOutLimit' once all succeeded, so
   * that state lags behind currentLimit until then.
   */
  limitCommandsInFlight: number;
}

// Runtime automation state per device (keyed by '<productKey>.<deviceKey>'), kept outside ZenIobDevice
// since it's specific to this control loop, not part of the device's own model.
const deviceStates = new Map<string, IAutomationDeviceState>();

let inDeadBand = false;
let lastGridMeterValue: number | undefined;
// When the grid meter last sent a value, also an unchanged one (see checkGridMeter); until the first value the time
// of the first check, so old limits aren't kept forever if the meter is already silent at adapter start.
let lastGridMeterMessageMs: number | undefined;
let isGridMeterSilent = false;
// Fast moving average of the grid meter value, see SHORT_TERM_GRID_ALPHA.
let shortTermGridAvgW: number | undefined;
// Since when the fast grid average has been showing a surplus without interruption (see SURPLUS_CONFIRM_MS);
// undefined = no surplus right now. isSurplusConfirmed is the result of the last cycle.
let surplusSinceMs: number | undefined;
let isSurplusConfirmed = false;
// Fast moving average (SHORT_TERM_GRID_ALPHA) of the grid value without the surplus charging devices' own
// charge power - the feed-forward base for the charge budget, like shortTermHomeUsageW for feed-in. While the
// devices ramp up, the grid value and their measured charge power change together, so this stays steady and
// doesn't lag behind the ramp like a plain grid average would.
let shortTermGridWithoutChargeW: number | undefined;
// Direction (-1/1) of a deviation beyond HOME_USAGE_STEP_W of the value above, see pendingHomeUsageStepSign.
let pendingGridWithoutChargeStepSign = 0;
// Fast moving average (SHORT_TERM_GRID_ALPHA) of the home usage (grid + own feed-in - own charge power), the
// feed-forward base for feed-in control. Smoothing the home usage rather than the grid value matters: a new
// limit shifts the grid value by the same amount at once, which a lagging grid average would only partly
// reflect - adding the full new feed-in to it overestimates the home usage and makes the limit overshoot.
let shortTermHomeUsageW: number | undefined;
// Direction (-1/1) of a home usage deviation beyond HOME_USAGE_STEP_W in the last control cycle, waiting for
// confirmation by the next one; 0 = none.
let pendingHomeUsageStepSign = 0;
let stabilizedInverterCount = 0;
let stabilizedUntilMs = 0;
// Same as stabilizedInverterCount, but for the number of AC-only devices charging at once - keeps it from
// jumping between 1 and 2 devices when the charge budget hovers around CHARGE_MIN_PER_DEVICE_W.
let stabilizedChargeDeviceCount = 0;
let stabilizedChargeUntilMs = 0;
// Since when the charge budget has been held without interruption (see CHARGE_HOLD_MAX_MS).
let chargeHeldSinceMs: number | undefined;
// Guards against overlapping cycles: runZeroFeedInAutomation does many sequential awaits, so a fast
// series of trigger updates could otherwise start a second cycle before the first one finishes.
let isRunning = false;
// Incremented by stopAdapterAutomation(); a cycle (and the delayed limit commands it schedules) only
// applies its limits while this still matches the value captured at its start, so a cycle that was already
// running when automation got switched off can't override the stop's 0W afterwards.
let automationGeneration = 0;
// Device order established by the last sortAutomationDevices() call; new/unsorted devices are appended.
let deviceOrder: string[] = [];

const deviceId = (device: ZenIobDevice): string => `${device.productKey}.${device.deviceKey}`;

const getDeviceState = (device: ZenIobDevice): IAutomationDeviceState => {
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
      limitCommandsInFlight: 0,
    };
    deviceStates.set(id, state);
  }
  return state;
};

// Device name for logging (from its 'name' state), falling back to the device model's class name (e.g. 'Sf800').
const deviceLabel = (device: ZenIobDevice): string => getDeviceState(device).name || device.constructor.name;

/**
 * Sends a limit to the device and tracks it as in flight until the device model has finished processing it
 * (see limitCommandsInFlight), so a lagging 'control.setDeviceAutomationInOutLimit' isn't mistaken for drift.
 *
 * @param device the device
 * @param state the device's automation state
 * @param limit the limit to send
 */
const sendDeviceLimit = async (device: ZenIobDevice, state: IAutomationDeviceState, limit: number): Promise<void> => {
  state.limitCommandsInFlight++;
  try {
    // Some device models implement this synchronously, others return a promise.
    await Promise.resolve(device.setDeviceAutomationInOutLimit(limit));
  } finally {
    state.limitCommandsInFlight--;
  }
};

// Whether a limit command for this device is scheduled or still being processed, i.e. its
// 'control.setDeviceAutomationInOutLimit' may not reflect currentLimit yet.
const isLimitCommandPending = (state: IAutomationDeviceState): boolean =>
  state.pendingTimeout !== undefined || state.limitCommandsInFlight > 0;

// Whether the device is still waking up (see wakingUntilMs) - it keeps its current limit until then.
const isWaking = (state: IAutomationDeviceState, now: number): boolean => state.enabled && state.wakingUntilMs > now;

/**
 * Whether the device has reached its configured minSoc: it may still be charged, but must not feed in.
 *
 * @param state the device's automation state
 */
const isAtMinSoc = (state: IAutomationDeviceState): boolean => state.soc <= state.minSoc;

// Whether the device must not feed in at all (not even its feed-in standby): at its minSoc, or while its SOC
// calibration runs. It may still be charged.
const isFeedInBlocked = (state: IAutomationDeviceState): boolean => isAtMinSoc(state) || state.isCalibrating;

// Whether the device can feed in at all: it has output headroom (maxLimit, e.g. 0 from suggestedInverseMaxPower),
// its battery is above its minSoc and no SOC calibration runs. A device that can't must not get a share, nor
// stay lead device.
const canFeedIn = (state: IAutomationDeviceState): boolean => state.maxLimit > 0 && !isFeedInBlocked(state);

// Charge power (W, >= 0) the device actually draws: its commanded charge limit, or less once settled if its
// measured AC input is lower (see CHARGE_SETTLE_MS).
const getEffectiveChargePower = (state: IAutomationDeviceState): number => {
  const commanded = Math.max(0, -state.currentLimit);
  if (
    commanded === 0 ||
    state.measuredChargePower == null ||
    state.lastChangeMs < CHARGE_SETTLE_MS ||
    isLimitCommandPending(state)
  ) {
    return commanded;
  }
  return Math.min(commanded, state.measuredChargePower);
};

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);
const roundShare = (value: number): number => Math.round(value * 100) / 100;

// Smallest non-zero limit magnitude (W) the device accepts, also used as its feed-in standby / charge keep-alive.
const getMinLimit = (device: ZenIobDevice): number =>
  device.isZenSdkSupported ? ZEN_SDK_MIN_LIMIT_W : DEFAULT_MIN_LIMIT_W;

/**
 * Creates a PID controller (P + anti-windup I + D). The integral is scaled by actual elapsed wall-clock
 * time rather than by call count (the trigger fires on external state changes, not a fixed interval); the
 * derivative reacts to the change of the error between two calls, not per time unit.
 *
 * @param config gains and integral limits
 */
const createPidController = (
  config: IPidConfig,
): {
  calculate: (error: number, now: number, canIntegrate?: boolean, integralOnly?: boolean) => number;
  reset: () => void;
} => {
  let integral = 0;
  let previousError: number | undefined;
  let lastUpdateMs: number | undefined;

  // canIntegrate = false freezes the integral (anti-windup), e.g. while the output is already saturated.
  // integralOnly = true returns only the integral term (no P/D) and drops the previous error, e.g. when the
  // feed-forward already jumped to a new load level, so P/D don't correct the same step a second time.
  const calculate = (error: number, now: number, canIntegrate = true, integralOnly = false): number => {
    const elapsedSeconds = lastUpdateMs != null ? (now - lastUpdateMs) / 1000 : undefined;
    const dtSeconds = elapsedSeconds != null ? Math.min(elapsedSeconds, MAX_PI_DT_SECONDS) : 0;
    lastUpdateMs = now;

    const proportional = config.KP * error;

    if (canIntegrate) {
      integral = clamp(integral + error * dtSeconds, config.INTEGRAL_MIN, config.INTEGRAL_MAX);
    }

    if (integralOnly) {
      previousError = undefined;
      return config.KI * integral;
    }

    const derivative =
      previousError != null && elapsedSeconds != null && elapsedSeconds <= MAX_PI_DT_SECONDS
        ? config.KD * (error - previousError)
        : 0;
    previousError = error;

    return proportional + config.KI * integral + derivative;
  };

  const reset = (): void => {
    integral = 0;
    previousError = undefined;
    lastUpdateMs = undefined;
  };

  return { calculate, reset };
};

const feedInPid = createPidController(PI_CONTROLLER);
const chargePid = createPidController(CHARGE_PI);

/**
 * Resets the feed-in and charge PID controllers, e.g. when automation is (re-)enabled or disabled.
 *
 * @param adapter the adapter instance
 */
export const resetAdapterAutomationController = (adapter: ZendureSolarflow): void => {
  feedInPid.reset();
  chargePid.reset();
  // Not updated while automation is off, so it may be long stale - re-seed from the next measurement.
  shortTermHomeUsageW = undefined;
  pendingHomeUsageStepSign = 0;
  shortTermGridWithoutChargeW = undefined;
  pendingGridWithoutChargeStepSign = 0;
  surplusSinceMs = undefined;
  isSurplusConfirmed = false;
  chargeHeldSinceMs = undefined;
  adapter.log.debug(`${LOG} PID controllers reset`);
};

// Remembers charge/feed-in stop transitions, used to gate a new charge start (see 'adapterAutomation.minIdleBeforeCharge').
const trackLimitTransition = (
  state: IAutomationDeviceState,
  previousLimit: number,
  nextLimit: number,
  now: number,
): void => {
  if (previousLimit < 0 && nextLimit >= 0) {
    state.chargingStoppedMs = now;
  }
  if (previousLimit > 0 && nextLimit <= 0) {
    state.dischargingStoppedMs = now;
  }
};

/**
 * Releases a device that has been sitting unchanged at the given keep-alive limit for minStandbyMs
 * back to a real 0W, directly (not via the regular delayed pipeline, since this check runs independently
 * of the rest of the cycle). Devices at >= 99% SOC with solar input are kept at their keep-alive limit, so
 * they don't curtail their own solar; without solar input there's nothing to export, so they're released too.
 *
 * @param device the device
 * @param state the device's automation state
 * @param keepAliveLimit the keep-alive limit to check for
 * @param now current timestamp
 * @param minStandbyMs how long the device has to sit at the keep-alive limit (normally MIN_STANDBY_TIME_MS)
 */
const releaseStaleKeepAlive = (
  device: ZenIobDevice,
  state: IAutomationDeviceState,
  keepAliveLimit: number,
  now: number,
  minStandbyMs: number,
): void => {
  if (
    state.lastChangeMs < minStandbyMs ||
    state.currentLimit !== keepAliveLimit ||
    (state.soc >= 99 && state.solarInputPower > 0)
  ) {
    return;
  }

  trackLimitTransition(state, state.currentLimit, 0, now);
  if (keepAliveLimit > 0) {
    // It has been sitting at its feed-in standby (practically idle) for minStandbyMs already - that
    // counts as the idle time before a new charge, so it may start charging right away instead of waiting
    // another minIdleBeforeCharge (see the charge gate in runZeroFeedInAutomation).
    state.dischargingStoppedMs = undefined;
  }
  state.currentLimit = 0;
  state.newLimit = 0;
  void sendDeviceLimit(device, state, 0);
};

// For an AC-only device without (further) charge budget: if it was just charging, don't drop straight to
// 0W (see MIN_STANDBY_TIME_MS) - back off to the charge keep-alive instead.
// With 'adapterAutomation.disableAcCharging' it stops at 0W right away.
const chargeKeepAliveOrZero = (device: ZenIobDevice, state: IAutomationDeviceState): number =>
  state.currentLimit < 0 && !state.disableAcCharging ? -getMinLimit(device) : 0;

// Last written values, so the states are only written on an actual change (the cycle runs very often).
let lastDeviceOrderText: string | undefined;
const lastDeviceStatusCodes = new Map<string, number>();
// Devices with both forceAcCharging and disableAcCharging set, so the error is only logged once per conflict.
const forceAcChargingConflicts = new Set<string>();

const publishDeviceOrder = async (adapter: ZendureSolarflow, devices: ZenIobDevice[]): Promise<void> => {
  const text = devices.map((device) => `${deviceLabel(device)} (${device.deviceKey})`).join(" -> ");
  if (text !== lastDeviceOrderText) {
    lastDeviceOrderText = text;
    await adapter.setState("adapterAutomation.deviceOrder", text, true);
  }
};

// Writes '<device>.adapterAutomation.status' (see deviceStatus.ts for the codes).
const publishDeviceStatus = async (adapter: ZendureSolarflow, device: ZenIobDevice, code: number): Promise<void> => {
  const id = deviceId(device);
  if (code !== lastDeviceStatusCodes.get(id)) {
    lastDeviceStatusCodes.set(id, code);
    await adapter.setState(`${id}.adapterAutomation.status`, code, true);
  }
};

const publishDeviceTask = async (
  adapter: ZendureSolarflow,
  device: ZenIobDevice,
  task: DeviceTask,
  isLead: boolean,
): Promise<void> => {
  await publishDeviceStatus(adapter, device, getDeviceTaskCode(task, isLead));
};

// Devices that can participate in the zero feed-in automation: battery devices with output control.
const getAutomationDevices = (adapter: ZendureSolarflow): ZenIobDevice[] =>
  adapter.zenIobDeviceList.filter((device) => device.hasPackData && device.controlStates.length > 0);

// Automation devices in the order established by the last sort, appending any not sorted yet.
const getOrderedAutomationDevices = (adapter: ZendureSolarflow): ZenIobDevice[] => {
  const devices = getAutomationDevices(adapter);
  const byId = new Map(devices.map((device) => [deviceId(device), device]));

  const ordered = deviceOrder.map((id) => byId.get(id)).filter((device): device is ZenIobDevice => device != null);

  devices.forEach((device) => {
    if (!ordered.includes(device)) {
      ordered.push(device);
    }
  });

  return ordered;
};

const isDeviceEnabled = async (adapter: ZendureSolarflow, device: ZenIobDevice): Promise<boolean> => {
  const state = await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.automationEnabled`);
  return state?.val === true;
};

const isForceAcCharging = async (adapter: ZendureSolarflow, device: ZenIobDevice): Promise<boolean> => {
  const state = await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.forceAcCharging`);
  return state?.val === true;
};

// The state only exists for devices that can charge by AC but aren't AC-only (see ZenIobDevice).
const isAcChargingAllowed = async (adapter: ZendureSolarflow, device: ZenIobDevice): Promise<boolean> => {
  if (!device.canChargeByAc || device.isAcOnly) {
    return false;
  }
  const state = await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.acChargingAllowed`);
  return state?.val === true;
};

// The state only exists for AC-only devices (see ZenIobDevice).
const isAcChargingDisabled = async (adapter: ZendureSolarflow, device: ZenIobDevice): Promise<boolean> => {
  if (!device.isAcOnly) {
    return false;
  }
  const state = await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.disableAcCharging`);
  return state?.val === true;
};

// The state only exists for devices that aren't AC-only (see ZenIobDevice).
const isFeedInSolarOnly = async (adapter: ZendureSolarflow, device: ZenIobDevice): Promise<boolean> => {
  if (device.isAcOnly) {
    return false;
  }
  const state = await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.feedInSolarOnly`);
  return state?.val === true;
};

// Refreshes whether discharging is disabled: by the device's switch or demanded by evcc (see evccControl).
const refreshDischargeSwitch = async (adapter: ZendureSolarflow, device: ZenIobDevice): Promise<void> => {
  const state = getDeviceState(device);
  const isSwitchOn =
    (await adapter.getStateAsync(`${deviceId(device)}.adapterAutomation.disableDischarge`))?.val === true;
  const isDemandedByEvcc = getEvccOverride().disableDischarge;
  state.disableDischarge = isSwitchOn || isDemandedByEvcc;
  state.evccDischargeLocked = isDemandedByEvcc && !isSwitchOn;
};

// Sets the effective maxLimit from configuredMaxLimit: with feedInSolarOnly or disableDischarge and a solar input
// above SOLAR_ONLY_THRESHOLD_W, capped at the current solar input. At or below the threshold the battery may be
// used with feedInSolarOnly, while disableDischarge blocks feed-in entirely (maxLimit 0, charging still possible).
const applyMaxLimit = (state: IAutomationDeviceState): void => {
  if (state.disableDischarge && state.solarInputPower <= SOLAR_ONLY_THRESHOLD_W) {
    state.maxLimit = 0;
    return;
  }
  if ((!state.feedInSolarOnly && !state.disableDischarge) || state.solarInputPower <= SOLAR_ONLY_THRESHOLD_W) {
    state.maxLimit = state.configuredMaxLimit;
    return;
  }
  state.maxLimit = Math.min(state.configuredMaxLimit, Math.floor(state.solarInputPower));
};

// Whether the device may charge from grid surplus: always for AC-only devices, for others only if allowed -
// never with 'adapterAutomation.disableAcCharging'.
const canSurplusCharge = (device: ZenIobDevice): boolean => {
  const state = getDeviceState(device);
  return !state.disableAcCharging && (device.isAcOnly || state.acChargingAllowed);
};

/**
 * Publishes '<device>.adapterAutomation.status' for states the control cycle can't report itself: the cycle
 * only runs when the automation trigger state changes, so without this the status stays empty (or stale
 * after an on/off switch) until the grid meter value changes. Tasks already published by the cycle are kept.
 *
 * @param adapter the adapter instance
 */
export const refreshAutomationStatuses = async (adapter: ZendureSolarflow): Promise<void> => {
  const automationEnabled = (await adapter.getStateAsync("adapterAutomation.automationEnabled"))?.val === true;

  for (const device of getAutomationDevices(adapter)) {
    const lastCode = lastDeviceStatusCodes.get(deviceId(device));

    if (!automationEnabled) {
      await publishDeviceStatus(adapter, device, DEVICE_STATUS_AUTOMATION_DISABLED);
    } else if (!(await isDeviceEnabled(adapter, device))) {
      await publishDeviceStatus(adapter, device, DEVICE_STATUS_DEVICE_DISABLED);
    } else if (
      lastCode === undefined ||
      lastCode === DEVICE_STATUS_AUTOMATION_DISABLED ||
      lastCode === DEVICE_STATUS_DEVICE_DISABLED ||
      (lastCode === DEVICE_STATUS_GRID_METER_SILENT && !isGridMeterSilent)
    ) {
      await publishDeviceStatus(adapter, device, DEVICE_STATUS_WAITING_FOR_TRIGGER);
    }
  }
};

// Cancels a device's pending (delayed) limit command and sets its 'control.setDeviceAutomationInOutLimit'
// to 0 (if it isn't already), so it doesn't keep feeding in or charging at the last automation limit.
const releaseDeviceToZero = async (adapter: ZendureSolarflow, device: ZenIobDevice, reason: string): Promise<void> => {
  const state = getDeviceState(device);

  if (state.pendingTimeout) {
    adapter.clearTimeout(state.pendingTimeout);
    state.pendingTimeout = undefined;
  }

  const currentLimitState = await adapter.getStateAsync(`${deviceId(device)}.control.setDeviceAutomationInOutLimit`);
  const currentLimit = currentLimitState?.val != null ? Number(currentLimitState.val) : 0;

  trackLimitTransition(state, currentLimit, 0, Date.now());
  state.currentLimit = 0;
  state.newLimit = 0;

  if (currentLimit !== 0) {
    adapter.log.info(`${LOG} ${reason}, setting limit of '${deviceLabel(device)}' to 0W`);
    void sendDeviceLimit(device, state, 0);
  }
};

/**
 * Called when the global automation is switched off: releases every automation-enabled device to 0W (see
 * releaseDeviceToZero). Devices with automation disabled are left alone, like in the regular cycle.
 *
 * @param adapter the adapter instance
 */
export const stopAdapterAutomation = async (adapter: ZendureSolarflow): Promise<void> => {
  automationGeneration++;
  // Forget the last trigger value, so the first trigger after re-enabling isn't skipped as a duplicate.
  lastGridMeterValue = undefined;

  for (const device of getAutomationDevices(adapter)) {
    if (!(await isDeviceEnabled(adapter, device))) {
      continue;
    }

    await releaseDeviceToZero(adapter, device, "Automation disabled globally");
  }
};

/**
 * Refreshes whether a device is charged from the grid (by its switch or by evcc), and whether AC charging is disabled.
 *
 * @param adapter the adapter instance
 * @param device the device
 */
const refreshChargeSwitches = async (adapter: ZendureSolarflow, device: ZenIobDevice): Promise<void> => {
  const id = deviceId(device);
  const state = getDeviceState(device);

  const isAcChargingDisabledSet = await isAcChargingDisabled(adapter, device);
  const isForceAcChargingSet = await isForceAcCharging(adapter, device);
  // evcc's demands apply on top of the device's switches. The switches have priority: 'disableAcCharging'
  // excludes a device from grid charging by evcc, 'forceAcCharging' also charges while evcc blocks charging.
  const evcc = getEvccOverride();
  state.forceAcCharging =
    (isForceAcChargingSet || (evcc.forceAcCharging && device.canChargeByAc)) && !isAcChargingDisabledSet;
  state.disableAcCharging = isAcChargingDisabledSet || (evcc.disableAcCharging && !state.forceAcCharging);
  // For the device status: what the device does (or doesn't do) only because of evcc
  state.evccCharging = state.forceAcCharging && !isForceAcChargingSet;
  state.evccSurplusLocked = state.disableAcCharging && !isAcChargingDisabledSet;
  if (isForceAcChargingSet && isAcChargingDisabledSet) {
    if (!forceAcChargingConflicts.has(id)) {
      forceAcChargingConflicts.add(id);
      adapter.log.error(
        `${LOG} 'forceAcCharging' is set for '${device.deviceKey}', but 'disableAcCharging' is on - not charging!`,
      );
    }
  } else {
    forceAcChargingConflicts.delete(id);
  }
};

/**
 * Whether the device's current limit contradicts its switches or evcc's demand, e.g. it's still feeding in although
 * discharging was disabled in the meantime. Such a limit has to be changed even if the grid power is within the target
 * range, where the control otherwise leaves all limits as they are.
 *
 * @param device the device
 */
const isLimitDisallowed = (device: ZenIobDevice): boolean => {
  const state = getDeviceState(device);

  if (state.forceAcCharging && state.soc < 100) {
    return state.currentLimit !== -Math.round(state.chargeMaxLimit);
  }
  if (state.currentLimit < 0) {
    return !canSurplusCharge(device);
  }
  if (state.currentLimit > 0 && (state.disableDischarge || state.feedInSolarOnly)) {
    // The cap follows the solar input (see applyMaxLimit), small fluctuations are ignored
    return state.currentLimit > (state.maxLimit > 0 ? state.maxLimit + SOLAR_CAP_TOLERANCE_W : 0);
  }
  return false;
};

const getMinIdleBeforeChargeMs = async (adapter: ZendureSolarflow): Promise<number> => {
  const state = await adapter.getStateAsync("adapterAutomation.minIdleBeforeCharge");
  return typeof state?.val === "number"
    ? Math.max(state.val * 1000, MIN_IDLE_BEFORE_CHARGE_MIN_MS)
    : DEFAULT_MIN_IDLE_BEFORE_CHARGE_MS;
};

/**
 * Called for every valid value of the grid meter, also an unchanged one. After an outage the control starts over, as
 * its averages are outdated.
 *
 * @param adapter the adapter instance
 */
export const noteGridMeterMessage = (adapter: ZendureSolarflow): void => {
  lastGridMeterMessageMs = Date.now();

  if (isGridMeterSilent) {
    isGridMeterSilent = false;
    resetAdapterAutomationController(adapter);
    shortTermGridAvgW = undefined;
    adapter.log.info(`${LOG} The grid meter sends values again, resuming the control`);
  }
};

// Charges a device from the grid without the control cycle. Returns false if it has to wait before it may charge.
const forceChargeWithoutGridMeter = async (
  adapter: ZendureSolarflow,
  device: ZenIobDevice,
  generation: number,
): Promise<boolean> => {
  const id = deviceId(device);
  const state = getDeviceState(device);
  const now = Date.now();
  const limit = -Math.round(state.chargeMaxLimit);
  const minIdleMs = await getMinIdleBeforeChargeMs(adapter);
  const autoModelState = await adapter.getStateAsync(`${id}.autoModel`);
  const currentLimit = Number((await adapter.getStateAsync(`${id}.control.setDeviceAutomationInOutLimit`))?.val ?? 0);

  if (currentLimit > 0) {
    await releaseDeviceToZero(adapter, device, "Grid meter sends no values");
    return false;
  }
  if (currentLimit === limit) {
    return true;
  }

  const idleSince = Math.max(state.chargingStoppedMs ?? 0, state.dischargingStoppedMs ?? 0);
  if (
    (currentLimit === 0 && now - idleSince < minIdleMs) ||
    (autoModelState?.lc && now - autoModelState.lc < AUTO_MODEL_SETTLE_MS)
  ) {
    return false;
  }

  // The automation was switched off, or the grid meter is back
  if (generation !== automationGeneration || !state.enabled || !isGridMeterSilent) {
    return false;
  }

  if (state.pendingTimeout) {
    adapter.clearTimeout(state.pendingTimeout);
    state.pendingTimeout = undefined;
  }
  state.currentLimit = limit;
  state.newLimit = limit;
  void sendDeviceLimit(device, state, limit);
  return true;
};

/**
 * Called every minute, as the control cycle only runs when the grid meter sends values: without any value for
 * 'adapterAutomation.gridMeterTimeout' minutes (0 = off), all automation devices are set to 0W, so they don't keep
 * feeding in or charging at their last limit. Grid charging by 'forceAcCharging' or evcc doesn't need the grid meter
 * and is still started and stopped. The control resumes with the next value (see noteGridMeterMessage).
 *
 * @param adapter the adapter instance
 */
export const checkGridMeter = async (adapter: ZendureSolarflow): Promise<void> => {
  lastGridMeterMessageMs ??= Date.now();

  const automationEnabled = (await adapter.getStateAsync("adapterAutomation.automationEnabled"))?.val === true;
  const timeoutState = await adapter.getStateAsync("adapterAutomation.gridMeterTimeout");
  const timeoutMin = typeof timeoutState?.val === "number" ? timeoutState.val : DEFAULT_GRID_METER_TIMEOUT_MIN;

  if (!automationEnabled || timeoutMin <= 0 || Date.now() - lastGridMeterMessageMs < timeoutMin * 60 * 1000) {
    isGridMeterSilent = false;
    return;
  }

  // Not while a control cycle is running, and no control cycle meanwhile
  if (isRunning) {
    return;
  }
  isRunning = true;
  const generation = automationGeneration;

  try {
    if (!isGridMeterSilent) {
      isGridMeterSilent = true;
      // The first value after the outage must not be skipped as a duplicate
      lastGridMeterValue = undefined;
      adapter.log.warn(
        `${LOG} The grid meter (automation trigger state) has sent no value for ${timeoutMin} minutes, setting all devices to 0W until it's back (except for grid charging)!`,
      );
    }

    for (const device of getAutomationDevices(adapter)) {
      const state = getDeviceState(device);
      state.enabled = await isDeviceEnabled(adapter, device);
      if (!state.enabled) {
        continue;
      }
      await refreshChargeSwitches(adapter, device);

      // The automation was switched off, or the grid meter is back
      if (generation !== automationGeneration || !isGridMeterSilent) {
        return;
      }

      if (state.forceAcCharging && state.soc < 100) {
        const isCharging = await forceChargeWithoutGridMeter(adapter, device, generation);
        const task = state.evccCharging
          ? isCharging
            ? "evccCharging"
            : "evccWaitingToCharge"
          : isCharging
            ? "forceCharging"
            : "chargeBlocked";
        await publishDeviceTask(adapter, device, task, false);
      } else {
        await releaseDeviceToZero(adapter, device, "Grid meter sends no values");
        await publishDeviceStatus(adapter, device, DEVICE_STATUS_GRID_METER_SILENT);
      }
    }
  } finally {
    isRunning = false;
  }
};

/**
 * Called when a single device's '<device>.adapterAutomation.automationEnabled' is switched off: releases
 * that device to 0W (see releaseDeviceToZero). The regular cycle leaves it alone from then on.
 *
 * @param adapter the adapter instance
 * @param device the device automation was disabled for
 */
export const stopDeviceAutomation = async (adapter: ZendureSolarflow, device: ZenIobDevice): Promise<void> => {
  if (!getAutomationDevices(adapter).includes(device)) {
    return;
  }

  // Mark it disabled right away, so a cycle that's already running doesn't send it a new limit.
  getDeviceState(device).enabled = false;

  await releaseDeviceToZero(adapter, device, "Automation disabled for this device");
};

/**
 * Sorts the automation devices by a weighted score (mostly SOC, a little solar input), so the fullest /
 * most productive device is preferred as the lead device. AC-only devices (no solar input of their own) and
 * devices with 'adapterAutomation.acChargingAllowed' (charge from surplus like AC-only devices, often without
 * solar panels) need a score lead of 'adapterAutomation.acOnlyPenalty' percent (default 50%) once the other
 * devices average above 35% SOC, so they aren't preferred just because they happened to be charged fully from
 * the grid, and stay free to absorb surplus instead.
 *
 * The current lead device keeps that position unless a challenger beats its score by more than
 * LEAD_HYSTERESIS_MARGIN, so the lead doesn't swap on every re-sort over a marginal SOC difference.
 *
 * @param adapter the adapter instance
 */
export const sortAutomationDevices = async (adapter: ZendureSolarflow): Promise<void> => {
  const devices = getAutomationDevices(adapter);

  const acOnlyPenaltyState = await adapter.getStateAsync("adapterAutomation.acOnlyPenalty");
  const acOnlyPenalty =
    typeof acOnlyPenaltyState?.val === "number" && acOnlyPenaltyState.val >= 0
      ? acOnlyPenaltyState.val
      : DEFAULT_AC_ONLY_PENALTY;
  const acOnlyPenaltyFactor = 1 + acOnlyPenalty / 100;

  const getScore = (device: ZenIobDevice): number => {
    const state = getDeviceState(device);
    return state.solarInputPower * 0.1 + state.soc * 0.6;
  };

  // Refreshed here too, since the sort may run before the first control cycle (e.g. at adapter start).
  for (const device of devices) {
    getDeviceState(device).acChargingAllowed = await isAcChargingAllowed(adapter, device);
    getDeviceState(device).disableAcCharging =
      (await isAcChargingDisabled(adapter, device)) || getEvccOverride().disableAcCharging;
  }

  // Same devices as canSurplusCharge: AC-only, or allowed to charge from surplus.
  const isPenalized = (device: ZenIobDevice): boolean => canSurplusCharge(device);

  const nonPenalized = devices.filter((device) => !isPenalized(device));
  const avgSocNonPenalized =
    nonPenalized.length > 0
      ? nonPenalized.reduce((sum, device) => sum + getDeviceState(device).soc, 0) / nonPenalized.length
      : 0;
  const applyAcOnlyPenalty = avgSocNonPenalized > 35;

  const getEffectiveScore = (device: ZenIobDevice): number => {
    const score = getScore(device);
    return applyAcOnlyPenalty && isPenalized(device) ? score / acOnlyPenaltyFactor : score;
  };

  // Devices that can't feed in (at their minSoc, or no output headroom) go to the back, so another device takes
  // over as lead - otherwise a lead device at its minSoc would stay lead without feeding in anything.
  const sorted = [...devices].sort(
    (a, b) =>
      Number(canFeedIn(getDeviceState(b))) - Number(canFeedIn(getDeviceState(a))) ||
      getEffectiveScore(b) - getEffectiveScore(a),
  );

  const currentLead = devices.find((device) => deviceId(device) === deviceOrder[0]);

  // The hysteresis only protects a current lead that can still feed in.
  if (currentLead && sorted[0] !== currentLead && canFeedIn(getDeviceState(currentLead))) {
    const challengerLead = sorted[0];

    if (getEffectiveScore(challengerLead) - getEffectiveScore(currentLead) < LEAD_HYSTERESIS_MARGIN) {
      // Challenger isn't clearly ahead - keep the current lead in place to avoid flapping.
      sorted.splice(sorted.indexOf(currentLead), 1);
      sorted.unshift(currentLead);
    }
  }

  deviceOrder = sorted.map((device) => deviceId(device));
  await publishDeviceOrder(adapter, sorted);

  adapter.log.debug(
    `${LOG} New device order: ${sorted.map((device) => `${deviceLabel(device)} ${device.deviceKey} (${getScore(device).toFixed(2)})`).join(" -> ")}`,
  );
};

/**
 * Refreshes each device's cached name, SOC, minSoc, solar input and max output limit. Intended to be called
 * on a schedule (e.g. every minute). If a device's max limit drops below 500W, the device order is
 * re-evaluated, since a device that can barely output anything shouldn't stay lead device.
 *
 * @param adapter the adapter instance
 */
export const updateAutomationDeviceMetrics = async (adapter: ZendureSolarflow): Promise<void> => {
  const devices = getAutomationDevices(adapter);
  const ignoreSuggested =
    (await adapter.getStateAsync("adapterAutomation.ignoreSuggestedInverseMaxPower"))?.val === true;

  let needsResort = false;

  for (const device of devices) {
    const id = deviceId(device);
    const state = getDeviceState(device);
    const couldFeedIn = canFeedIn(state);

    const maxLimitState = ignoreSuggested
      ? await adapter.getStateAsync(`${id}.inverseMaxPower`)
      : await adapter.getStateAsync(`${id}.adapterAutomation.suggestedInverseMaxPower`);
    const newMaxLimit = maxLimitState?.val != null ? Number(maxLimitState.val) : 0;

    if (newMaxLimit != state.configuredMaxLimit) {
      adapter.log.debug(
        `${LOG} maxLimit for '${device.deviceKey}' changed: ${state.configuredMaxLimit} -> ${newMaxLimit}`,
      );
      state.configuredMaxLimit = newMaxLimit;

      if (newMaxLimit < 500) {
        needsResort = true;
      }
    }

    const nameState = await adapter.getStateAsync(`${id}.name`);
    state.name = nameState?.val != null ? String(nameState.val) : "";

    const solarInputPowerState = await adapter.getStateAsync(`${id}.solarInputPower`);
    state.solarInputPower = solarInputPowerState?.val != null ? Number(solarInputPowerState.val) : 0;

    const socState = await adapter.getStateAsync(`${id}.electricLevel`);
    state.soc = socState?.val != null ? Number(socState.val) : 0;

    const minSocState = await adapter.getStateAsync(`${id}.minSoc`);
    state.minSoc = minSocState?.val != null ? Number(minSocState.val) : 0;

    const socStatusState = await adapter.getStateAsync(`${id}.socStatus`);
    state.isCalibrating = socStatusState?.val != null && Number(socStatusState.val) === 1;

    // chargeMaxLimit is reported by the device itself via MQTT/zenSDK when available; fall back to the
    // device class's hardware maxInputLimit otherwise.
    const chargeMaxLimitState = await adapter.getStateAsync(`${id}.chargeMaxLimit`);
    state.chargeMaxLimit = chargeMaxLimitState?.val != null ? Number(chargeMaxLimitState.val) : device.maxInputLimit;

    state.feedInSolarOnly = await isFeedInSolarOnly(adapter, device);
    await refreshDischargeSwitch(adapter, device);
    applyMaxLimit(state);

    if (canFeedIn(state) !== couldFeedIn) {
      // Reached (or left) its minSoc, started (or finished) its SOC calibration, or its maxLimit dropped to 0
      // (or recovered) - another device may have to take over as lead device (see sortAutomationDevices).
      adapter.log.debug(
        `${LOG} '${deviceLabel(device)}' ${canFeedIn(state) ? "can feed in again" : "can't feed in anymore"} ` +
          `(soc=${state.soc} minSoc=${state.minSoc} calibrating=${state.isCalibrating} maxLimit=${state.maxLimit})`,
      );
      needsResort = true;
    }
  }

  if (needsResort) {
    adapter.log.debug(`${LOG} maxLimit or feed-in ability changed, re-sorting devices!`);
    await sortAutomationDevices(adapter);
  }
};

/**
 * Detects if a device's actual output limit state has drifted from what automation last set (e.g.
 * changed externally), and re-syncs the cached value so the control loop doesn't act on stale data.
 *
 * @param adapter the adapter instance
 */
export const checkAutomationCurrentLimit = async (adapter: ZendureSolarflow): Promise<void> => {
  for (const device of getAutomationDevices(adapter)) {
    const state = getDeviceState(device);
    if (isLimitCommandPending(state)) {
      // The control state is only updated once the device has processed the command - not drifted, just lagging.
      continue;
    }

    const currentLimitState = await adapter.getStateAsync(`${deviceId(device)}.control.setDeviceAutomationInOutLimit`);
    const currentLimit = currentLimitState?.val != null ? Number(currentLimitState.val) : 0;

    // Re-check: a command may have been sent while awaiting the state above.
    if (!isLimitCommandPending(state) && state.currentLimit != currentLimit) {
      adapter.log.warn(
        `${LOG} currentLimit (${state.currentLimit}) for '${device.deviceKey}' differs from state (${currentLimit}), re-syncing!`,
      );
      state.currentLimit = currentLimit;
    }
  }
};

/**
 * Distributes required power across the given devices proportional to soc^EXPONENT, so fuller devices
 * carry a bigger share. A device at or below its own configured minSoc, or without output headroom, gets none.
 *
 * @param devices candidate devices to assign a share to
 */
const setDeviceShares = (devices: ZenIobDevice[]): void => {
  // Only devices that get a share count here - otherwise the share of a device at its minSoc (or without headroom)
  // would be assigned to nobody, and the other devices would together cover less than the required power.
  const weightedSum = devices.reduce((sum, device) => {
    const state = getDeviceState(device);
    return canFeedIn(state) ? sum + Math.pow(state.soc, EXPONENT) : sum;
  }, 0);

  devices.forEach((device) => {
    const state = getDeviceState(device);
    state.share = canFeedIn(state) && weightedSum > 0 ? roundShare(Math.pow(state.soc, EXPONENT) / weightedSum) : 0;
  });
};

/**
 * Highest AC charge power (W) the device can take right now: its chargeMaxLimit, and - if its device class knows
 * the batteries' total charge limit (AC + solar combined, see getMaxBatteryChargePower) - that limit minus its own
 * solar input.
 *
 * @param device the device
 */
const getAcChargeCap = (device: ZenIobDevice): number => {
  const state = getDeviceState(device);
  const batteryLimit = device.getMaxBatteryChargePower();
  const cap =
    batteryLimit != null
      ? Math.min(state.chargeMaxLimit, batteryLimit - Math.max(state.solarInputPower, 0))
      : state.chargeMaxLimit;
  return Math.max(cap, 0);
};

/**
 * Splits an AC charge budget across the given devices so that each device's TOTAL charge power (AC plus its own
 * solar input) is proportional to (100 - soc)^EXPONENT - the inverse of setDeviceShares: the device with the
 * LOWEST SOC gets the biggest part, so it catches up faster. If the nominal battery capacity of all devices is
 * known, the weight is also multiplied by it, so devices with more capacity get proportionally more power.
 *
 * Example (all at 50% SOC and the same capacity, 1000W AC budget, two devices with 400W solar input each, one
 * without): total 1800W, 600W each -> 200W / 200W / 600W AC.
 *
 * A device whose solar input already covers its part gets no AC, and a device can't take more than its AC cap
 * (see getAcChargeCap); in both cases the rest is split again across the remaining devices, so the whole
 * budget is handed out as long as any device can still take it.
 *
 * @param devices devices sharing the charge budget
 * @param acBudget the AC charge budget (W) of the whole group
 * @returns AC charge power (W, >= 0) per device id
 */
const getChargeBudgets = (devices: ZenIobDevice[], acBudget: number): Map<string, number> => {
  const budgets = new Map<string, number>(devices.map((device) => [deviceId(device), 0]));
  const capacities = devices.map((device) => device.nominalCapacityWh);
  const useCapacity = capacities.every((capacity) => capacity != null && capacity > 0);

  const entries = devices.map((device, index) => {
    const state = getDeviceState(device);
    return {
      id: deviceId(device),
      solar: Math.max(state.solarInputPower, 0),
      cap: getAcChargeCap(device),
      weight: Math.pow(100 - state.soc, EXPONENT) * (useCapacity ? (capacities[index] as number) : 1),
    };
  });

  let open = entries.filter((entry) => entry.cap > 0);
  let remaining = Math.max(acBudget, 0);

  // Each pass fixes at least one device (at 0W or at its cap), so this ends after at most devices.length passes.
  while (open.length > 0 && remaining > 0) {
    const totalWeight = open.reduce((sum, entry) => sum + entry.weight, 0);
    const pie = remaining + open.reduce((sum, entry) => sum + entry.solar, 0);
    const acOf = (entry: (typeof entries)[number]): number =>
      pie * (totalWeight > 0 ? entry.weight / totalWeight : 1 / open.length) - entry.solar;

    // Solar input already covers its part: no AC for this device, split the budget again without it.
    const covered = open.filter((entry) => acOf(entry) <= 0);
    if (covered.length > 0) {
      open = open.filter((entry) => !covered.includes(entry));
      continue;
    }

    // Can't take its full part: fix it at its cap, split the rest again across the others.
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

/**
 * Runs one cycle of the zero grid feed-in automation: given the current grid meter power (W, positive =
 * importing from the grid, negative = exporting to it), (re-)distributes output across all
 * automation-enabled devices so the grid meter tracks 'adapterAutomation.setPoint'.
 *
 * This is a port of a working standalone ioBroker script (PI-controlled, SOC-weighted power sharing
 * across multiple Zendure inverters), adapted to adapter-internal states:
 *  - 'adapterAutomation.automationEnabled' (global on/off) replaces the script's system-wide switch.
 *  - '<device>.adapterAutomation.automationEnabled' replaces the script's per-inverter "Aktiv" switch.
 *  - '<device>.adapterAutomation.suggestedInverseMaxPower' (or the plain 'inverseMaxPower' control state,
 *    if 'adapterAutomation.ignoreSuggestedInverseMaxPower' is set) replaces the script's externally
 *    maintained per-inverter MaxLimit.
 *  - '<device>.minSoc' replaces the script's single, global MIN_SOC constant.
 * Forecast-based setpoint adjustments and the externally maintained rolling averages (solar/grid) from the
 * original script have no equivalent here (yet) and were dropped; the current instantaneous solar input is
 * used instead, and the grid meter value is smoothed by internal moving averages (see SHORT_TERM_GRID_ALPHA
 * and SURPLUS_CONFIRM_MS).
 *
 * @param adapter the adapter instance
 * @param currentGridMeterValue current grid meter power in W (positive = import, negative = export)
 */
export const runZeroFeedInAutomation = async (
  adapter: ZendureSolarflow,
  currentGridMeterValue: number,
): Promise<void> => {
  if (isRunning) {
    return;
  }

  // Set the guard synchronously (before the first await below), so a trigger arriving while we're still
  // awaiting the automationEnabled check can't slip through and start a second, overlapping cycle.
  isRunning = true;
  const generation = automationGeneration;

  try {
    const automationEnabled = (await adapter.getStateAsync("adapterAutomation.automationEnabled"))?.val === true;
    if (!automationEnabled) {
      for (const device of getAutomationDevices(adapter)) {
        await publishDeviceStatus(adapter, device, DEVICE_STATUS_AUTOMATION_DISABLED);
      }
      return;
    }

    const isSameGridMeterValue = lastGridMeterValue === currentGridMeterValue;
    lastGridMeterValue = currentGridMeterValue;

    const devices = getOrderedAutomationDevices(adapter);
    // Devices discovered after the last sort (e.g. via mDNS) are appended here, so keep the order state in sync.
    await publishDeviceOrder(adapter, devices);
    if (devices.length === 0) {
      return;
    }

    const now = Date.now();

    const minIdleBeforeChargeMs = await getMinIdleBeforeChargeMs(adapter);

    // Whether another device is charging from surplus (beyond its keep-alive, as of the last cycle). The lead
    // device's feed-in standby is then pointless: it feeds battery power into a grid that has a surplus anyway,
    // and the charge budget leaves that power out on purpose (see batteryFeedIn), so it's simply exported.
    const isOtherDeviceSurplusCharging = devices.some((device, index) => {
      const state = getDeviceState(device);
      return (
        index !== 0 &&
        state.enabled &&
        !state.forceAcCharging &&
        canSurplusCharge(device) &&
        state.currentLimit < -getMinLimit(device)
      );
    });

    // Refresh enabled status, solar input and current limit for every device; release stale keep-alive
    // limits of enabled devices to 0 (the lead device only from feed-in standby to 0 if it may charge from
    // surplus, or while another device charges from surplus).
    for (const [index, device] of devices.entries()) {
      const id = deviceId(device);
      const state = getDeviceState(device);

      state.enabled = await isDeviceEnabled(adapter, device);
      await refreshChargeSwitches(adapter, device);
      state.acChargingAllowed = await isAcChargingAllowed(adapter, device);
      state.feedInSolarOnly = await isFeedInSolarOnly(adapter, device);
      await refreshDischargeSwitch(adapter, device);

      const solarInputPowerState = await adapter.getStateAsync(`${id}.solarInputPower`);
      state.solarInputPower = solarInputPowerState?.val != null ? Number(solarInputPowerState.val) : 0;
      applyMaxLimit(state);

      const currentLimitState = await adapter.getStateAsync(`${id}.control.setDeviceAutomationInOutLimit`);
      state.lastChangeMs = currentLimitState?.lc ? now - currentLimitState.lc : Number.MAX_SAFE_INTEGER;

      // While a limit command is still being processed, the control state lags behind - keep the cached limit.
      if (state.limitCommandsInFlight === 0) {
        const freshLimit = currentLimitState?.val != null ? Number(currentLimitState.val) : 0;
        trackLimitTransition(state, state.currentLimit, freshLimit, now);
        state.currentLimit = freshLimit;
      }

      if (isWaking(state, now)) {
        const outputHomePowerState = await adapter.getStateAsync(`${id}.outputHomePower`);
        state.measuredOutputPower = outputHomePowerState?.val != null ? Number(outputHomePowerState.val) : 0;
      }

      if (state.currentLimit < 0) {
        const gridInputPowerState = await adapter.getStateAsync(`${id}.gridInputPower`);
        state.measuredChargePower =
          gridInputPowerState?.val != null ? Math.max(0, Number(gridInputPowerState.val)) : undefined;
      }

      if (state.enabled) {
        // The lead device is normally kept at its feed-in standby - except devices that may charge from surplus
        // (AC-only, or 'adapterAutomation.acChargingAllowed'): they have to get down to 0W eventually,
        // otherwise they could never be released for surplus charging.
        // While a surplus is confirmed (see SURPLUS_CONFIRM_MS, result of the last cycle), a device that may
        // charge from it only has to wait minIdleBeforeCharge in its feed-in standby, not MIN_STANDBY_TIME_MS -
        // it can't get any charge budget before it's released to 0W.
        const isWaitingForSurplusCharge =
          isSurplusConfirmed && canSurplusCharge(device) && !state.forceAcCharging && state.soc < 100;
        const feedInStandbyMs = isWaitingForSurplusCharge
          ? Math.min(minIdleBeforeChargeMs, MIN_STANDBY_TIME_MS)
          : MIN_STANDBY_TIME_MS;
        if (index !== 0 || canSurplusCharge(device) || isOtherDeviceSurplusCharging) {
          releaseStaleKeepAlive(device, state, getMinLimit(device), now, feedInStandbyMs);
        }
        releaseStaleKeepAlive(device, state, -getMinLimit(device), now, MIN_STANDBY_TIME_MS);
      }
    }

    if (
      devices.some((device) => {
        const state = getDeviceState(device);
        return state.enabled && state.lastChangeMs < RECENT_CHANGE_SKIP_MS;
      })
    ) {
      // An enabled device's limit was changed too recently - let it settle before acting again.
      return;
    }

    // Devices still waking up keep their current limit (see wakingUntilMs) - the others are controlled as usual.
    const wakingDevices = devices.filter((device) => isWaking(getDeviceState(device), now));
    wakingDevices.forEach((device) => {
      const state = getDeviceState(device);
      adapter.log.debug(
        `${LOG} Device '${device.deviceKey}' is still waking up (${Math.round((state.wakingUntilMs - now) / 1000)}s left, ` +
          `limit=${state.currentLimit} measured=${state.measuredOutputPower}), keeping its limit`,
      );
    });

    // Only devices under automation control count here: a device with automation disabled may be controlled
    // manually, and its power is already part of the grid meter value - counting its limit as own feed-in
    // would add it to the home usage, so the automated devices would cover that power a second time.
    const enabledDevices = devices.filter((device) => getDeviceState(device).enabled);
    // E.g. after a change of evcc's battery mode or a device's switch: has to be applied even if the grid power is fine.
    const hasDisallowedLimit = enabledDevices.some(isLimitDisallowed);

    // The same value again gives the control nothing new to react to.
    if (isSameGridMeterValue && !hasDisallowedLimit) {
      return;
    }

    const currentFeedIn = enabledDevices.reduce(
      (sum, device) => sum + Math.max(getDeviceState(device).currentLimit, 0),
      0,
    );
    // Feed-in actually delivered right now: a device still waking up doesn't deliver its limit yet, so its
    // measured output counts instead - otherwise the missing power would be mistaken for extra home usage, and
    // the other devices would cover it as well (overshooting once the waking device delivers).
    const getActualFeedIn = (state: IAutomationDeviceState): number =>
      Math.max(isWaking(state, now) ? Math.min(state.measuredOutputPower, state.currentLimit) : state.currentLimit, 0);
    const actualFeedIn = enabledDevices.reduce((sum, device) => sum + getActualFeedIn(getDeviceState(device)), 0);
    // Part of the feed-in that comes from the devices' batteries rather than their own solar input. It lowers the
    // grid value just like a real surplus, but must never be charged into another device (see the charge budget).
    const batteryFeedIn = enabledDevices.reduce((sum, device) => {
      const state = getDeviceState(device);
      return sum + Math.max(getActualFeedIn(state) - state.solarInputPower, 0);
    }, 0);
    // Power currently being charged from AC (all enabled devices) - subtracted from the home usage below, so
    // the feed-in controller doesn't mistake the devices' own charging for home consumption and feed in even
    // more to cover it (which would then let the charge power rise further, without any real limit). Uses the
    // power actually drawn (see CHARGE_SETTLE_MS), not the commanded limit.
    const currentTotalChargePowerAll = enabledDevices.reduce(
      (sum, device) => sum + getEffectiveChargePower(getDeviceState(device)),
      0,
    );
    const maxFeedIn = enabledDevices.reduce((sum, device) => sum + getDeviceState(device).maxLimit, 0);
    const solarInput = devices.reduce((sum, device) => sum + getDeviceState(device).solarInputPower, 0);
    const fleetMinSoc = Math.min(...devices.map((device) => getDeviceState(device).soc));

    const setPointState = await adapter.getStateAsync("adapterAutomation.setPoint");
    const setPointNearlyFullState = await adapter.getStateAsync("adapterAutomation.setPointNearlyFull");
    const baseSetPoint = setPointState?.val != null ? Number(setPointState.val) : 10;
    const setPointNearlyFull = setPointNearlyFullState?.val != null ? Number(setPointNearlyFullState.val) : -100;

    const setPoint = fleetMinSoc >= NEARLY_FULL_SOC && solarInput > 50 ? setPointNearlyFull : baseSetPoint;

    shortTermGridAvgW =
      shortTermGridAvgW == null
        ? currentGridMeterValue
        : shortTermGridAvgW + SHORT_TERM_GRID_ALPHA * (currentGridMeterValue - shortTermGridAvgW);

    // Sustained grid export beyond setPoint: clear surplus power that AC-only devices could charge with.
    // Only confirmed once it lasted SURPLUS_CONFIRM_MS without interruption, so a brief dip doesn't start a charge.
    const surplusChargeTriggerState = await adapter.getStateAsync("adapterAutomation.surplusChargeTrigger");
    const surplusChargeTrigger =
      typeof surplusChargeTriggerState?.val === "number"
        ? Math.max(surplusChargeTriggerState.val, SURPLUS_SETPOINT_BUFFER_W)
        : DEFAULT_SURPLUS_CHARGE_TRIGGER_W;
    if (shortTermGridAvgW <= setPoint - surplusChargeTrigger) {
      surplusSinceMs ??= now;
    } else {
      surplusSinceMs = undefined;
    }
    const surplusDurationMs = surplusSinceMs != null ? now - surplusSinceMs : 0;
    const hasGridSurplus = surplusSinceMs != null && surplusDurationMs >= SURPLUS_CONFIRM_MS;
    isSurplusConfirmed = hasGridSurplus;
    const surplusSetPoint = setPoint - SURPLUS_SETPOINT_BUFFER_W;

    // Bei negativem Setpoint: obere Dead-Band-Grenze auf 0W begrenzen, damit der Regler nicht dauerhaft
    // aktiv bleibt, wenn der Zielwert physikalisch nicht erreichbar ist.
    const deadBandUpper = setPoint < 0 ? 0 : setPoint + 10;
    const deadBandTarget = (setPoint + deadBandUpper) / 2;

    if (currentGridMeterValue > setPoint && currentGridMeterValue < deadBandUpper && !hasDisallowedLimit) {
      if (!inDeadBand) {
        adapter.log.debug(
          `${LOG} currentGridMeterValue=${currentGridMeterValue} is within the acceptable range of setPoint=${setPoint} and deadBandUpper=${deadBandUpper}`,
        );
        inDeadBand = true;
      }
      return;
    }

    if (inDeadBand) {
      adapter.log.debug(`${LOG} currentGridMeterValue=${currentGridMeterValue}, leaving dead band!`);
      inDeadBand = false;
    }

    // Based on the short-term home usage average rather than the raw meter value, so strongly fluctuating loads
    // don't produce a new, strongly fluctuating limit on every trigger while the actual trend barely changes.
    // Not updated while a device's limit is settling (see RECENT_CHANGE_SKIP_MS): the grid value doesn't reflect
    // the commanded limit yet then. Devices still waking up count with their measured output (see actualFeedIn).
    const rawHomeUsage = currentGridMeterValue + actualFeedIn - currentTotalChargePowerAll;
    // Confirmed load step (see HOME_USAGE_STEP_W): jump to the current home usage instead of smoothing.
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

    // Grid value expected from the smoothed home usage and the current limits - unlike shortTermGridAvgW,
    // it follows a limit change immediately, so the PI controller doesn't keep pushing in the same direction.
    const expectedGridW = currentHomeUsage - currentFeedIn + currentTotalChargePowerAll;
    const setPointDiff = expectedGridW - deadBandTarget;
    // Anti-windup: don't build up the integral while the feed-in can't follow anyway - importing with all
    // devices already at their maximum, or exporting with nothing feeding in (e.g. solar surplus) - or while
    // the error is large (see FEED_IN_INTEGRAL_BAND_W).
    const isFeedInSaturated =
      (setPointDiff > 0 && currentFeedIn >= maxFeedIn) || (setPointDiff < 0 && currentFeedIn <= 0);
    const piCorrection = feedInPid.calculate(
      setPointDiff,
      now,
      !isFeedInSaturated && Math.abs(setPointDiff) <= FEED_IN_INTEGRAL_BAND_W,
      // After a step jump the feed-forward already covers the whole new load - P/D on top would count it twice.
      isHomeUsageStep,
    );

    adapter.log.debug(
      `${LOG} Feed-in: grid=${currentGridMeterValue} rawHomeUsage=${rawHomeUsage.toFixed(1)} homeUsageAvg=${currentHomeUsage.toFixed(1)} ` +
        `step=${isHomeUsageStep} currentFeedIn=${currentFeedIn} actualFeedIn=${actualFeedIn} expectedGrid=${expectedGridW.toFixed(1)} piCorrection=${piCorrection.toFixed(1)}`,
    );

    let piAdjustedHomeUsage = currentHomeUsage + piCorrection;

    // An AC-only device that isn't feeding in is released from feed-in duty (even as lead device) while
    // there's a confirmed surplus, or while it's actively charging (beyond its charge keep-alive) - otherwise
    // e.g. a single AC-only device would always be the lead feed-in device and never charge from surplus.
    // Once its charge has wound down to the keep-alive and no surplus is left, it rejoins feed-in selection.
    // If it's the only enabled device, nothing else can cover the home while it charges - so it rejoins
    // immediately once there's real home demand (excluding its own charge power), taking precedence over the
    // surplus confirmation.
    const isSoleEnabledDevice = enabledDevices.length === 1;
    const hasHomeDemand = currentHomeUsage > setPoint + SOLE_DEVICE_FEED_IN_RETURN_W;

    const isReleasedForSurplusCharging = (device: ZenIobDevice): boolean => {
      const state = getDeviceState(device);
      return (
        state.enabled &&
        !state.forceAcCharging &&
        canSurplusCharge(device) &&
        state.soc < 100 &&
        state.currentLimit <= 0 &&
        !(isSoleEnabledDevice && hasHomeDemand) &&
        (hasGridSurplus || state.currentLimit < -getMinLimit(device))
      );
    };

    const inputDevices: ZenIobDevice[] = [];
    const otherDevices: ZenIobDevice[] = [];
    let currentAllocatedMaxPower = 0;

    for (const [index, device] of devices.entries()) {
      const state = getDeviceState(device);

      if (isReleasedForSurplusCharging(device)) {
        otherDevices.push(device);
        continue;
      }

      const utilization = currentAllocatedMaxPower > 0 ? piAdjustedHomeUsage / currentAllocatedMaxPower : 1;

      // A first device that can't feed in (at its minSoc, or no output headroom) isn't lead - until the next re-sort
      // (see updateAutomationDeviceMetrics) the others step in via the utilization check below.
      const isLead = index === 0 && canFeedIn(state);
      const isFullAndCapable = state.soc >= 95 && !device.isAcOnly && canFeedIn(state);

      if (state.enabled && (isLead || isFullAndCapable)) {
        inputDevices.push(device);
        currentAllocatedMaxPower += state.maxLimit;
      } else if (
        state.enabled &&
        canFeedIn(state) &&
        // AC-only devices may step in too, as a last resort once the active feed-in devices are well utilized.
        (piAdjustedHomeUsage > maxFeedIn || utilization >= UTILIZATION_THRESHOLD)
      ) {
        inputDevices.push(device);
        currentAllocatedMaxPower += state.maxLimit;
      } else {
        otherDevices.push(device);
      }
    }

    // Hold the number of active devices for a while once it grows, to avoid rapid on/off flapping when the
    // required power hovers around the activation threshold.
    if (inputDevices.length > stabilizedInverterCount) {
      stabilizedInverterCount = inputDevices.length;
      stabilizedUntilMs = now + INVERTER_MIN_HOLD_MS;
    } else if (inputDevices.length < stabilizedInverterCount && now < stabilizedUntilMs) {
      const needed = stabilizedInverterCount - inputDevices.length;
      const candidates = otherDevices
        .filter(
          (device) =>
            getDeviceState(device).enabled &&
            !getDeviceState(device).forceAcCharging &&
            canFeedIn(getDeviceState(device)) &&
            !isReleasedForSurplusCharging(device),
        )
        .slice(0, needed);

      candidates.forEach((device) => {
        otherDevices.splice(otherDevices.indexOf(device), 1);
        inputDevices.push(device);
        currentAllocatedMaxPower += getDeviceState(device).maxLimit;
      });
    } else {
      stabilizedInverterCount = inputDevices.length;
    }

    // Devices with 'adapterAutomation.forceAcCharging' set should charge at their full chargeMaxLimit
    // regardless of the fleet's feed-in needs - pull them out of the feed-in group entirely, they're
    // handled together with the other non-feed-in devices below.
    inputDevices
      .filter((device) => getDeviceState(device).forceAcCharging)
      .forEach((device) => {
        inputDevices.splice(inputDevices.indexOf(device), 1);
        otherDevices.push(device);
      });

    // Input devices still waking up keep their current limit: take it off the power to distribute, so the other
    // input devices only share the rest.
    const wakingInputDevices = inputDevices.filter((device) => wakingDevices.includes(device));
    const adjustableInputDevices = inputDevices.filter((device) => !wakingDevices.includes(device));
    wakingInputDevices.forEach((device) => {
      const state = getDeviceState(device);
      state.newLimit = state.currentLimit;
      state.isAtCapacity = false;
      piAdjustedHomeUsage -= Math.max(state.currentLimit, 0);
    });

    setDeviceShares(adjustableInputDevices);

    // Total power that couldn't be assigned to a device because it exceeded that device's maxLimit; needs
    // to be redistributed to devices that still have headroom.
    let unmetDemand = 0;

    // AC-only devices that may opportunistically charge from surplus this cycle (forced chargers are
    // handled separately below).
    const isSurplusChargeCandidate = (device: ZenIobDevice): boolean => {
      const state = getDeviceState(device);
      return state.enabled && !state.forceAcCharging && canSurplusCharge(device);
    };
    // A device still feeding in (e.g. at its feed-in standby) can't start charging right away anyway (see the
    // charge gate below), so it gets no share of the charge budget - that goes to devices that can use it.
    const chargeEligibleDevices = otherDevices.filter(
      (device) =>
        isSurplusChargeCandidate(device) &&
        getDeviceState(device).soc < 100 &&
        getDeviceState(device).currentLimit <= 0,
    );

    const surplusChargeCandidates = otherDevices.filter(isSurplusChargeCandidate);

    // Commanded charge power of the surplus charging devices - the budget is held there while a device is still
    // ramping up (see CHARGE_HOLD_MS).
    const commandedChargePower = surplusChargeCandidates.reduce(
      (sum, device) => sum + Math.max(0, -getDeviceState(device).currentLimit),
      0,
    );
    // Charge power as reported by the devices right now ('gridInputPower'), the commanded limit for devices that
    // don't report it - this is what the current grid value contains.
    const getReportedChargePower = (state: IAutomationDeviceState): number =>
      state.currentLimit < 0 ? (state.measuredChargePower ?? -state.currentLimit) : 0;
    const measuredTotalChargePower = surplusChargeCandidates.reduce(
      (sum, device) => sum + getReportedChargePower(getDeviceState(device)),
      0,
    );

    // Whether a charging device may not draw (or report) its new limit yet, see CHARGE_HOLD_MS.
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
      return (
        state.lastChangeMs < CHARGE_SETTLE_MS &&
        state.measuredChargePower != null &&
        Math.abs(state.measuredChargePower - commanded) > Math.max(CHARGE_SETTLED_TOLERANCE_W, commanded * 0.1)
      );
    });

    // Never hold longer than CHARGE_HOLD_MAX_MS in one go: then skip the hold for one cycle and start over.
    let isChargeHeld = isChargeHeldRaw;
    if (!isChargeHeldRaw) {
      chargeHeldSinceMs = undefined;
    } else if (chargeHeldSinceMs == null) {
      chargeHeldSinceMs = now;
    } else if (now - chargeHeldSinceMs >= CHARGE_HOLD_MAX_MS) {
      adapter.log.debug(
        `${LOG} AC charge: budget held for ${Math.round((now - chargeHeldSinceMs) / 1000)}s - releasing the hold for one cycle`,
      );
      isChargeHeld = false;
      chargeHeldSinceMs = undefined;
    }

    // Feed-forward: grid value without the devices' own charge power, smoothed like the home usage (incl. the
    // load step detection, see HOME_USAGE_STEP_W). The charge power that brings the grid to surplusSetPoint
    // follows directly from it, so the budget can jump close to its target instead of creeping up. Not updated
    // while the budget is held, since the grid value and the reported charge power don't match then.
    // The battery feed-in of the other devices is added back: otherwise it would count as surplus, and energy
    // would be moved from one battery into another - the feed-in device then covers that charge power, which
    // raises the "surplus" further (a loop only limited by the integrals).
    // Grid import while held, minus the part caused by devices still drawing more than their new, lower limit.
    const chargeLagW = surplusChargeCandidates.reduce((sum, device) => {
      const state = getDeviceState(device);
      return sum + Math.max(0, getReportedChargePower(state) - Math.max(0, -state.currentLimit));
    }, 0);
    const heldGridW = currentGridMeterValue - chargeLagW;
    // Clear grid import while charging (see CHARGE_HOLD_IMPORT_W): react to it right away, not smoothed.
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
    // Fast down, slow up: on a clear import, move the average straight up to the current value (even while held),
    // so the feed-forward cuts the charge now and doesn't raise it back to the old level once the hold ends.
    // While held, the reported charge power may lag - the commanded one is what the devices are heading to.
    if (isChargeImport) {
      const importGridWithoutCharge = isChargeHeld
        ? heldGridW - commandedChargePower + batteryFeedIn
        : rawGridWithoutCharge;
      if (importGridWithoutCharge > shortTermGridWithoutChargeW) {
        shortTermGridWithoutChargeW = importGridWithoutCharge;
        pendingGridWithoutChargeStepSign = 0;
      }
    }
    const chargeFeedForward = surplusSetPoint - shortTermGridWithoutChargeW;

    // Error of the actual (smoothed) grid value, the battery feed-in added back like in the feed-forward. The
    // integral removes what the feed-forward misses, e.g. its lag behind a steadily changing solar surplus, or
    // devices drawing less than their limit. It must not be based on the commanded charge power: that is the
    // last budget (feed-forward + integral) itself, so the integral would only ever decay back to 0.
    const chargeError = surplusSetPoint - (shortTermGridAvgW + batteryFeedIn);

    // A charge counts as ongoing only while a device charges beyond its charge keep-alive: the keep-alive alone
    // must not keep the budget calculation running without a confirmed surplus, otherwise a small apparent
    // surplus restarts the charge again and again, and the keep-alive is never released (see MIN_STANDBY_TIME_MS).
    const isChargeOngoing = surplusChargeCandidates.some(
      (device) => getDeviceState(device).currentLimit < -getMinLimit(device),
    );

    // Total charge budget for the whole GROUP (not per device): feed-forward plus integral correction.
    // hasGridSurplus uses a stricter threshold than surplusSetPoint (see SURPLUS_CONFIRM_MS), so a new charge only
    // starts on a clear surplus, while an ongoing charge is regulated towards surplusSetPoint.
    let chargeBudgetTotal = 0;
    // While the budget is held unchanged, every device keeps its current charge limit (see below).
    let isChargeBudgetFrozen = false;
    if (hasGridSurplus || isChargeOngoing) {
      const chargePiCorrection = chargePid.calculate(
        chargeError,
        now,
        !isChargeHeld && Math.abs(chargeError) <= CHARGE_INTEGRAL_BAND_W,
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

    // The LAST device in the device order is picked for charging first - stable, since the order only
    // changes on re-sort.
    const orderedChargeEligible = [...chargeEligibleDevices].sort((a, b) => devices.indexOf(b) - devices.indexOf(a));

    const rawChargeDeviceCount =
      chargeBudgetTotal > 0
        ? Math.min(orderedChargeEligible.length, Math.max(1, Math.floor(chargeBudgetTotal / CHARGE_MIN_PER_DEVICE_W)))
        : 0;

    // Hold the number of charging devices for a while once it grows (like stabilizedInverterCount). A budget
    // of 0 (no charging wanted anymore) always applies immediately, bypassing the hold.
    let activeChargeDeviceCount: number;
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
        `${LOG} AC charge: shortTermGridAvgW=${shortTermGridAvgW.toFixed(1)} surplusFor=${Math.round(surplusDurationMs / 1000)}s ` +
          `hasGridSurplus=${hasGridSurplus} chargeOngoing=${isChargeOngoing} batteryFeedIn=${batteryFeedIn} ` +
          `measuredChargePower=${measuredTotalChargePower} commandedChargePower=${commandedChargePower} ` +
          `gridWithoutChargeAvg=${shortTermGridWithoutChargeW.toFixed(1)} step=${isGridWithoutChargeStep} held=${isChargeHeld} ` +
          `feedForward=${chargeFeedForward.toFixed(1)} chargeError=${chargeError.toFixed(1)} ` +
          `chargeBudgetTotal=${chargeBudgetTotal.toFixed(1)} frozen=${isChargeBudgetFrozen} activeChargeDevices=${
            activeChargeDevices
              .map((device) => `${deviceLabel(device)}:${Math.round(chargeBudgets.get(deviceId(device)) ?? 0)}W`)
              .join(",") || "-"
          }`,
      );
    }

    // Devices not currently needed for the main feed-in target: idle at 0W (or feed-in standby), or, for
    // AC-only devices, charge their share of the surplus charge budget.
    // Devices with automation disabled are left alone entirely (no command sent at all).
    for (const device of otherDevices) {
      const state = getDeviceState(device);

      if (!state.enabled) {
        continue;
      }

      if (state.forceAcCharging && state.soc < 100) {
        // Manual override: charge at the device's full chargeMaxLimit, ignoring solar surplus/SOC heuristics.
        state.newLimit = -state.chargeMaxLimit;
      } else if (canSurplusCharge(device) && state.soc < 100) {
        // A held (frozen) budget must not be split again: the split depends on each device's solar input and
        // SOC, so it shifts by a few watts every cycle - each such change restarts the hold (CHARGE_HOLD_MS),
        // and with several charging devices the budget would stay frozen forever. Keep the current limits.
        let perDeviceBudget = isChargeBudgetFrozen
          ? Math.max(0, -state.currentLimit)
          : Math.round(chargeBudgets.get(deviceId(device)) ?? 0);

        // Also below the device's own minimum limit, which it can't be set to anyway.
        if (perDeviceBudget <= CHARGE_DEAD_ZONE_MAX_W || perDeviceBudget < getMinLimit(device)) {
          perDeviceBudget = 0;
        }

        if (perDeviceBudget > 0) {
          state.newLimit = -perDeviceBudget;
        } else if (state.currentLimit >= getMinLimit(device) && canFeedIn(state)) {
          // Was feeding in: back off to its feed-in standby like any other device, not straight to 0W - it
          // reacts faster once needed again, and is released to 0W later (see releaseStaleKeepAlive).
          state.newLimit = getMinLimit(device);
          piAdjustedHomeUsage -= getMinLimit(device);
        } else {
          // No (further) budget for this device: end charging explicitly (via the charge keep-alive)
          // rather than leaving a possibly still running old limit in place.
          state.newLimit = chargeKeepAliveOrZero(device, state);
          if (state.newLimit < 0) {
            // The charge power is excluded from the home usage (see currentTotalChargePowerAll), so the feed-in
            // devices wouldn't cover the keep-alive draw - it would come from the grid until the integral catches
            // up. Cover it directly instead (at most what the device actually draws).
            piAdjustedHomeUsage += Math.min(-state.newLimit, getEffectiveChargePower(state));
          }
        }
      } else if (state.currentLimit >= getMinLimit(device) && canFeedIn(state)) {
        // Keep the device at its feed-in standby rather than a full stop - it reacts faster once needed again.
        // Not a device that can't feed in anymore (e.g. at its minSoc): that one is stopped at 0W right away.
        state.newLimit = getMinLimit(device);
        piAdjustedHomeUsage -= getMinLimit(device);
      } else {
        state.newLimit = 0;
      }
    }

    // Assign each input device its share of the required power, prioritizing fully charged devices so
    // they at least export their own solar input instead of curtailing it.
    adjustableInputDevices.forEach((device) => {
      const state = getDeviceState(device);
      state.isAtCapacity = false;

      // Anything below the device's minimum limit can't be set: floor it to that minimum (feed-in standby).
      // A device that just rejoined feed-in from charging gets its charge keep-alive instead (AC-only devices,
      // and other devices that charge from surplus via 'adapterAutomation.acChargingAllowed'). An AC-only or
      // non-lead device that isn't feeding in yet stays at 0W, so a tiny share doesn't pull it out of idle -
      // only the lead device is kept at its feed-in standby - and not even that while other devices charge from
      // surplus (see isOtherDeviceSurplusCharging).
      const minLimit = getMinLimit(device);
      let baseLimit = minLimit;
      if ((device.isAcOnly || state.acChargingAllowed) && state.currentLimit < 0) {
        baseLimit = chargeKeepAliveOrZero(device, state);
      } else if ((device.isAcOnly || device !== devices[0] || isChargeOngoing) && state.currentLimit < minLimit) {
        baseLimit = 0;
      }

      if (state.maxLimit <= 0 || !state.share) {
        // No share (e.g. below minSoc, or no output headroom): without this, newLimit would still hold the value
        // from the previous cycle and be sent again unchanged, although this cycle never assigned it. Park the
        // device at its base limit instead, so its limit is always the result of the current calculation.
        // A device at its minSoc or calibrating must not feed in at all - not even its feed-in standby - but
        // may keep its charge keep-alive.
        state.newLimit = isFeedInBlocked(state) ? Math.min(baseLimit, 0) : baseLimit;
        return;
      }

      const solar = state.solarInputPower;
      const calculatedLimit = Math.floor(piAdjustedHomeUsage * state.share);

      state.newLimit =
        state.soc >= 99 && solar > 0 && !device.isAcOnly ? Math.max(calculatedLimit, solar) : calculatedLimit;

      if (!device.isAcOnly && state.soc === 99 && solar > 40) {
        // soc == 99: at least 100W once solar input exceeds 40W.
        state.newLimit = Math.max(100, state.newLimit);
      }

      state.newLimit = state.newLimit < minLimit ? baseLimit : state.newLimit;

      if (state.newLimit > state.maxLimit) {
        unmetDemand += state.newLimit - state.maxLimit;
        state.isAtCapacity = true;
      }
    });

    // A fully charged device that's capped below its calculated share frees up power for AC-only devices
    // to absorb instead (they'd otherwise just curtail solar or sit idle).
    const fullSocDevices = adjustableInputDevices.filter(
      (device) => getDeviceState(device).soc >= 99 && !device.isAcOnly,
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
        // Only devices with a share: one without (e.g. at its minSoc) would otherwise be lifted to its minimum limit.
        const reducibleDevices = adjustableInputDevices.filter(
          (device) => device.isAcOnly && getDeviceState(device).share > 0,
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

    // Redistribute unmet demand (devices that were asked for more than their own maxLimit allows) across
    // devices that still have headroom.
    // Devices at their minSoc, calibrating or without headroom can't take any of it - they must not count when
    // splitting it either, otherwise their part of the unmet demand would be lost.
    const availableDevices = adjustableInputDevices.filter((device) => {
      const state = getDeviceState(device);
      return !state.isAtCapacity && !isFeedInBlocked(state) && state.newLimit < state.maxLimit;
    });

    if (availableDevices.length > 0 && unmetDemand > 0) {
      availableDevices.forEach((device) => {
        getDeviceState(device).newLimit += unmetDemand / availableDevices.length;
      });
    }

    // The shares above split piAdjustedHomeUsage, but flooring a small share up to the device's minimum limit
    // (or parking a device without share at its feed-in standby) adds power nobody accounted for: e.g. a
    // required 243W with shares 0.9/0.1 gives 218W + 24W, the 24W is floored to 30W, so the group feeds in
    // 248W. With one device always at standby this is a constant offset of up to its minimum limit, which the
    // PI controller would have to remove first. Take that excess off the devices above their minimum instead,
    // proportional to their headroom above it, so the sum of all limits matches the required power.
    // Fully charged devices exporting their own solar are left alone - that surplus is intended (see above).
    adjustableInputDevices.forEach((device) => {
      // Cap at maxLimit first (the final clamp below does the same anyway), so a device asked for more than it
      // can deliver doesn't inflate the excess with power it will never feed in.
      const state = getDeviceState(device);
      state.newLimit = Math.min(state.newLimit, state.maxLimit);
    });
    const assignedFeedIn = adjustableInputDevices.reduce(
      (sum, device) => sum + Math.max(getDeviceState(device).newLimit, 0),
      0,
    );
    const excessFeedIn = assignedFeedIn - Math.max(piAdjustedHomeUsage, 0);

    if (excessFeedIn > 0) {
      const reducibleDevices = adjustableInputDevices.filter((device) => {
        const state = getDeviceState(device);
        return !fullSocDevices.includes(device) && state.newLimit > getMinLimit(device);
      });
      const totalHeadroom = reducibleDevices.reduce(
        (sum, device) => sum + getDeviceState(device).newLimit - getMinLimit(device),
        0,
      );

      if (totalHeadroom > 0) {
        // Never below a device's minimum limit: if the headroom isn't enough, the remaining excess stays.
        const reductionFactor = Math.min(1, excessFeedIn / totalHeadroom);
        reducibleDevices.forEach((device) => {
          const state = getDeviceState(device);
          state.newLimit -= (state.newLimit - getMinLimit(device)) * reductionFactor;
        });
      }
    }

    // Final per-device limits of the feed-in group, to check the allocation against the 'Feed-in:' line above.
    adapter.log.debug(
      `${LOG} Allocation: piAdjustedHomeUsage=${piAdjustedHomeUsage.toFixed(1)} excessFeedIn=${excessFeedIn.toFixed(1)} ` +
        `inputDevices=${
          inputDevices
            .map((device) => `${deviceLabel(device)}:${Math.round(getDeviceState(device).newLimit)}`)
            .join(",") || "-"
        }`,
    );

    // If a device is (or is about to start) ramping up from standby, keep other feed-in standby limits in sync
    // with the same delay so they don't apply before the ramping device has settled.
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

    // Task per device for '<device>.adapterAutomation.status'. The lead device is only flagged
    // as such while it's actually part of the feed-in group (not while released for surplus charging).
    const leadDevice = inputDevices.includes(devices[0]) ? devices[0] : undefined;

    const getDeviceTask = (
      device: ZenIobDevice,
      state: IAutomationDeviceState,
      isChargeBlocked: boolean,
    ): DeviceTask => {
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
      // Would wait for surplus, but evcc blocks charging from surplus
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
        // Automation is disabled for this device - leave it alone entirely (no command sent), rather
        // than forcing it to a specific limit.
        await publishDeviceStatus(adapter, device, DEVICE_STATUS_DEVICE_DISABLED);
        continue;
      }

      if (wakingInputDevices.includes(device)) {
        // Still waking up - keeps its current limit (set above), no new command until it delivers.
        await publishDeviceTask(adapter, device, getDeviceTask(device, state, false), device === leadDevice);
        continue;
      }

      let isChargeBlocked = false;

      state.newLimit = Math.round(clamp(state.newLimit, -state.chargeMaxLimit, state.maxLimit));

      // Feed-in rate limit (see MAX_FEED_IN_STEP_W) - only for ongoing adjustment of a device that's already
      // feeding in (above its standby), and only when reversing direction; start/stop/standby are left untouched.
      const minLimit = getMinLimit(device);
      if (state.newLimit > 0 && state.currentLimit > minLimit && state.newLimit !== minLimit) {
        const previousLimit = state.currentLimit;
        const proposedSign = Math.sign(state.newLimit - previousLimit);
        const isReversal =
          state.lastFeedInDeltaSign != null &&
          state.lastFeedInDeltaSign !== 0 &&
          proposedSign !== 0 &&
          proposedSign !== state.lastFeedInDeltaSign;

        if (isReversal) {
          state.newLimit = clamp(
            state.newLimit,
            previousLimit - MAX_FEED_IN_STEP_W,
            previousLimit + MAX_FEED_IN_STEP_W,
          );
        }

        state.lastFeedInDeltaSign = Math.sign(state.newLimit - previousLimit);
      }

      // Gate only a NEW charge start (device isn't charging yet); an ongoing charge may adjust its power
      // without waiting again. Covers both charging -> charging and feeding in -> charging, so a device
      // can't jump from feeding in via 0 into charging within seconds (e.g. after a sudden load drop).
      if (state.newLimit < 0 && state.currentLimit >= 0) {
        const msSinceChargingStopped =
          state.chargingStoppedMs != null ? now - state.chargingStoppedMs : Number.MAX_SAFE_INTEGER;
        const msSinceDischargingStopped =
          state.dischargingStoppedMs != null ? now - state.dischargingStoppedMs : Number.MAX_SAFE_INTEGER;
        const msSinceIdle = Math.min(msSinceChargingStopped, msSinceDischargingStopped);

        if (state.currentLimit > 0 || msSinceIdle < minIdleBeforeChargeMs) {
          // Still feeding in, or only just stopped charging/feeding in - hold at 0W instead of flipping
          // straight into charging.
          adapter.log.debug(
            `${LOG} '${deviceLabel(device)}' charge requested (${state.newLimit}W) but blocked: currentLimit=${state.currentLimit} ` +
              `msSinceChargingStopped=${msSinceChargingStopped} msSinceDischargingStopped=${msSinceDischargingStopped}`,
          );
          state.newLimit = 0;
          isChargeBlocked = true;
        }
      }

      // Don't send tiny changes of an ongoing charge (see CHARGE_LIMIT_DEADBAND_W). Not for the charge keep-alive
      // (its release depends on reaching it exactly) and not for forceAcCharging (charges at exactly chargeMaxLimit).
      if (
        state.currentLimit < 0 &&
        state.newLimit < 0 &&
        state.newLimit !== -minLimit &&
        state.currentLimit !== -minLimit &&
        !state.forceAcCharging &&
        Math.abs(state.newLimit - state.currentLimit) <
          Math.max(CHARGE_LIMIT_DEADBAND_W, -state.currentLimit * CHARGE_LIMIT_DEADBAND_RATIO)
      ) {
        state.newLimit = state.currentLimit;
      }

      await publishDeviceTask(adapter, device, getDeviceTask(device, state, isChargeBlocked), device === leadDevice);

      if (state.newLimit === state.currentLimit) {
        continue;
      }

      const autoModelState = await adapter.getStateAsync(`${id}.autoModel`);
      const autoModelLastChangeMs = autoModelState?.lc ? now - autoModelState.lc : Number.MAX_SAFE_INTEGER;
      const settleDelayMs = Math.max(0, AUTO_MODEL_SETTLE_MS - autoModelLastChangeMs);

      if (settleDelayMs > 0) {
        state.wakingUntilMs = now + settleDelayMs;
        adapter.log.debug(`${LOG} autoModel change detected for '${device.deviceKey}', waiting ${settleDelayMs}ms`);
      }

      const standbyDelayMs = state.newLimit === minLimit ? Math.max(settleDelayMs, globalWakingDelayMs) : settleDelayMs;

      if (generation !== automationGeneration) {
        // Automation was switched off while this cycle was running - don't override the stop's 0W.
        return;
      }
      if (!state.enabled) {
        // Automation was disabled for this device while this cycle was running.
        continue;
      }

      if (state.pendingTimeout) {
        adapter.clearTimeout(state.pendingTimeout);
      }

      const newLimit = state.newLimit;
      state.pendingTimeout = adapter.setTimeout(() => {
        state.pendingTimeout = undefined;

        // Automation was switched off (globally or for this device) since this command was scheduled.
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
            `${LOG} Device '${device.deviceKey}' starting up from standby, waiting ${WAKE_UP_MS / 1000}s`,
          );
        }
      }, standbyDelayMs);
    }
  } finally {
    isRunning = false;
  }
};
