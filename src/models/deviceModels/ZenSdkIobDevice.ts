import { DeviceConnectionMode } from "../../helpers/enums";
import type { ZendureSolarflow } from "../../main";
import type { IZenIobDeviceDetails } from "../IZenIobDeviceDetails";
import { ZenIobDevice } from "./ZenIobDevice";

// How long the automation limit must be 0 before smartMode is turned off (setting 'resetSmartModeInStandby')
const SMART_MODE_RESET_DELAY_MS = 10 * 60 * 1000;
const SMART_MODE_RESET_CHECK_INTERVAL_MS = 60 * 1000;

/**
 * Intermediate class for devices that support zenSDK automation.
 * Contains the common zenSDK automation logic to avoid code duplication.
 */
export abstract class ZenSdkIobDevice extends ZenIobDevice {
  public constructor(
    _adapter: ZendureSolarflow,
    _productKey: string,
    _deviceKey: string,
    _productName: string,
    _deviceName: string,
    _zenHaDeviceDetails?: IZenIobDeviceDetails,
  ) {
    super(
      _adapter,
      _productKey,
      _deviceKey,
      _productName,
      _deviceName,
      true, // use zenSDK for this device
      _zenHaDeviceDetails,
    );
  }

  private resetSmartModeInterval?: ioBroker.Interval;
  /** Since when the automation limit is 0, undefined while charging or feeding in. */
  private standbySince?: number;
  /** The last write that turned smartMode off in standby, until smartMode is turned on again. */
  private smartModeReset?: Promise<boolean>;

  /**
   * Turns smartMode off once the automation limit has been 0 for 10 minutes, so a brief standby doesn't cause writes to
   * flash memory. Setting the limit to 0 again doesn't restart the delay.
   */
  private startSmartModeReset(): void {
    if (this.standbySince !== undefined) {
      return;
    }

    const standbySince = Date.now();
    this.standbySince = standbySince;

    const interval = this.adapter.setInterval(async () => {
      if (Date.now() - standbySince < SMART_MODE_RESET_DELAY_MS) {
        return;
      }

      const smartMode = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.smartMode`);
      // Already off (or unknown), or the standby ended while the state was read
      if (!smartMode || smartMode.val == 0 || this.resetSmartModeInterval !== interval) {
        return;
      }

      this.adapter.log.debug(
        `[startSmartModeReset] Automation limit of device ${this.deviceKey} is 0 for at least 10 minutes, turning smartMode off!`,
      );
      this.smartModeReset = this.updateProperty("smartMode", 0);

      // If the write failed, it's repeated with the next check
      if ((await this.smartModeReset) && this.resetSmartModeInterval === interval) {
        this.adapter.clearInterval(interval);
        this.resetSmartModeInterval = undefined;
      }
    }, SMART_MODE_RESET_CHECK_INTERVAL_MS);
    this.resetSmartModeInterval = interval;
  }

  private stopSmartModeReset(): void {
    this.standbySince = undefined;
    if (this.resetSmartModeInterval) {
      this.adapter.clearInterval(this.resetSmartModeInterval);
      this.resetSmartModeInterval = undefined;
    }
  }

  /**
   * Turns smartMode on if necessary, so the following writes go to RAM instead of flash.
   *
   * @param currentSmartMode the last reported smartMode
   * @returns false if the write failed
   */
  private async ensureSmartMode(currentSmartMode: ioBroker.State | null | undefined): Promise<boolean> {
    // After smartMode was turned off in standby, the reported state may still be the old one
    const wasReset = this.smartModeReset !== undefined;
    await this.smartModeReset;

    if (!wasReset && (!currentSmartMode || currentSmartMode.val == 1)) {
      return true;
    }

    const success = await this.updateProperty("smartMode", 1);
    if (success) {
      this.smartModeReset = undefined;
    }
    return success;
  }

  public async setDeviceAutomationInOutLimit(
    limit: number, // can be negative, negative will trigger charging mode
  ): Promise<void> {
    if (this.productKey && this.deviceKey) {
      this.adapter.log.debug(`[setDeviceAutomationInOutLimit] Set device Automation limit to ${limit}!`);

      if (limit) {
        limit = Math.round(limit);
      } else {
        limit = 0;
      }

      if (this.adapter.config.useLowVoltageBlock) {
        const lowVoltageBlockState = await this.adapter.getStateAsync(
          `${this.productKey}.${this.deviceKey}.control.lowVoltageBlock`,
        );
        if (lowVoltageBlockState && lowVoltageBlockState.val && lowVoltageBlockState.val == true && limit > 0) {
          limit = 0;
        }

        const fullChargeNeeded = await this.adapter.getStateAsync(
          `${this.productKey}.${this.deviceKey}.control.fullChargeNeeded`,
        );

        if (fullChargeNeeded && fullChargeNeeded.val && fullChargeNeeded.val == true && limit > 0) {
          limit = 0;
        }
      }

      // Convert maxInputLimit to negative value and compare to limit
      if (limit < 0 && limit < -this.maxInputLimit) {
        this.adapter.log.debug(
          `[setDeviceAutomationInOutLimit] limit ${limit} is below the maximum input limit of ${this.maxInputLimit}, setting to ${-this.maxInputLimit}!`,
        );
        limit = -this.maxInputLimit;
      } else if (limit > this.maxOutputLimit) {
        this.adapter.log.debug(
          `[setDeviceAutomationInOutLimit] limit ${limit} is higher the maximum output limit of ${this.maxOutputLimit}, setting to ${this.maxOutputLimit}!`,
        );
        limit = this.maxOutputLimit;
      }

      if (limit !== 0) {
        this.stopSmartModeReset();
      }

      if (this.deviceConnectionMode == DeviceConnectionMode.zenSDK) {
        this.adapter.log.debug(
          `[setDeviceAutomationInOutLimit] Using zenSDK to set input/outputlimit in combination with acMode and smartMode!`,
        );

        const currentSmartMode = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.smartMode`);
        const currentAcMode = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.acMode`);
        const currentInputLimit = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.inputLimit`);
        const currentOutputLimit = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.outputLimit`);

        const results: boolean[] = [];

        if (limit < 0) {
          // Charging mode
          // Enable smartMode first, so the following writes go to RAM instead of flash
          results.push(await this.ensureSmartMode(currentSmartMode));

          if (currentAcMode && currentAcMode.val != 1) {
            results.push(await this.updateProperty("acMode", 1));
          }

          if (currentOutputLimit && currentOutputLimit.val != 0) {
            results.push(await this.updateProperty("outputLimit", 0));
          }

          if (currentInputLimit && currentInputLimit.val != Math.abs(limit)) {
            results.push(await this.updateProperty("inputLimit", Math.abs(limit)));
          }
        } else if (limit > 0) {
          // Discharging mode
          // Enable smartMode first, so the following writes go to RAM instead of flash
          results.push(await this.ensureSmartMode(currentSmartMode));

          if (currentAcMode && currentAcMode.val != 2) {
            results.push(await this.updateProperty("acMode", 2));
          }

          if (currentOutputLimit && currentOutputLimit.val != limit) {
            results.push(await this.updateProperty("outputLimit", limit));
          }

          if (currentInputLimit && currentInputLimit.val != 0) {
            results.push(await this.updateProperty("inputLimit", 0));
          }
        } else {
          // no limit -> Standby
          if (currentOutputLimit && currentOutputLimit.val != 0) {
            results.push(await this.updateProperty("outputLimit", 0));
          }

          if (currentInputLimit && currentInputLimit.val != 0) {
            results.push(await this.updateProperty("inputLimit", 0));
          }

          // acMode is deliberately kept as it is in standby: zenSDK only accepts acMode 1 and 2, and with acMode 0
          // some devices (e.g. Solarflow 2400 AC+) charge from the grid at chargeMaxLimit despite inputLimit 0.

          // smartMode is left on in standby, unless the user wants it to be turned off (written to flash memory)
          if (this.adapter.config.resetSmartModeInStandby) {
            this.startSmartModeReset();
          }
        }

        // Check if all updates were successful
        const success = results.every((result) => result === true);

        if (success) {
          await this?.updateSolarFlowControlState("setDeviceAutomationInOutLimit", limit);
        }
      } else {
        // Device Automation for HEMS devices
        this.adapter.log.debug(
          `[setDeviceAutomationInOutLimit] Using HEMS Variant of device automation, as deviceKey '${this.deviceKey}' detected!`,
        );
        await this.sendHemsEpSetpoint(limit);
      }
    }
  }
}
