import { solarflow4000MixAcPlusControlStates } from "../../constants/controlStates/solarflow4000MixAcPlusControlStates";
import { sharedControlStates } from "../../constants/controlStates/sharedControlStates";
import type { ZendureSolarflow } from "../../main";
import type { IZenIobDeviceDetails } from "../IZenIobDeviceDetails";
import { ZenSdkIobDevice } from "./ZenSdkIobDevice";

export class Sf4000MixAcPlus extends ZenSdkIobDevice {
  maxInputLimit = 4000;
  maxOutputLimit = 4000;
  isZenSdkSupported = true;
  canChargeByAc = true;
  isAcOnly = true;

  // This device uses a 24V battery pack, half the 48V systems the base thresholds are tuned for.
  lowVoltageThreshold = 23.05;
  lowVoltageRecoveryThreshold = 23.75;

  // acMode must not be reset to 0 on this device on HEMS init (via zenSDK, acMode is never reset to 0).
  protected readonly resetAcModeToZero = false;

  controlStates = [...sharedControlStates, ...solarflow4000MixAcPlusControlStates];

  public constructor(
    _adapter: ZendureSolarflow,
    _productKey: string,
    _deviceKey: string,
    _productName: string,
    _deviceName: string,
    _zenHaDeviceDetails?: IZenIobDeviceDetails,
  ) {
    super(_adapter, _productKey, _deviceKey, _productName, _deviceName, _zenHaDeviceDetails);
  }

  public async setAcMode(acMode: number): Promise<void> {
    if (this.productKey && this.deviceKey) {
      if (acMode == 1 || acMode == 2) {
        this.updateProperty("acMode", acMode);

        // Check if device is HUB, then check if smartMode is false - if so send a warning to log!
        const smartMode = await this.adapter.getStateAsync(`${this.productKey}.${this.deviceKey}.control.smartMode`);

        if (smartMode && !smartMode.val) {
          this.adapter.log.warn(
            `[setAcMode] AC mode was switched and smartMode is false - changes will be written to flash memory. In the worst case, the device may break or changes may no longer be saved!`,
          );
        }
      } else {
        this.adapter.log.error(
          `[setAcMode] AC mode must be 1 (AC input mode) or 2 (AC output mode), zenSDK doesn't accept ${acMode}!`,
        );
      }
    }
  }

  public setAcSwitch(acSwitch: boolean): void {
    if (this.productKey && this.deviceKey) {
      this.updateProperty("acSwitch", acSwitch ? 1 : 0);
    }
  }
}
