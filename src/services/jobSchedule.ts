import { scheduleJob } from "node-schedule";
import type { ZendureSolarflow } from "../main";
import {
  checkAutomationCurrentLimit,
  checkGridMeter,
  refreshAutomationStatuses,
  sortAutomationDevices,
  updateAutomationDeviceMetrics,
} from "./adapterAutomation/adapterAutomation";
import { refreshEvccControl } from "./adapterAutomation/evccControl";

export const startRefreshAccessTokenTimerJob = (adapter: ZendureSolarflow): void => {
  // Restart adapter every 3 hours
  adapter.refreshAccessTokenInterval = adapter.setInterval(
    async () => {
      adapter.log.info(`Refresh Access Token - Adapter will restart in 20 seconds!`);

      await adapter.delay(20 * 1000);
      adapter.restart();
    },
    3 * 60 * 60 * 1000,
  );
};

/**
 * Supervises the per-device zenSDK polling jobs: each zenSDK-supported device polls on its own
 * schedule (see ZenIobDevice.syncZenSdkPollingSchedule), based on its 'settings.zenSDKPollingEnabled'
 * and 'settings.zenSDKPollingInverval' states. This job periodically re-checks those states so that
 * disabling/re-enabling polling, or changing the interval, takes effect without an adapter restart.
 *
 * @param adapter the adapter instance
 */
export const startZenSdkDataRefreshJob = (adapter: ZendureSolarflow): void => {
  adapter.zenSdkDataRefreshJob = scheduleJob("*/5 * * * * *", () => {
    adapter.zenIobDeviceList.forEach(async (device) => {
      if (device.isZenSdkSupported && adapter.config.useZenSDK) {
        await device.syncZenSdkPollingSchedule();
      }
    });
  });
};

export const startResetValuesJob = (adapter: ZendureSolarflow): void => {
  adapter.resetValuesJob = scheduleJob("5 0 0 * * *", () => {
    // Reset Values on midnight
    adapter.zenIobDeviceList.forEach((device) => {
      device.resetValuesForDevice();
    });
  });
};

export const startCalculationJob = (adapter: ZendureSolarflow): void => {
  adapter.calculationJob = scheduleJob("*/30 * * * * *", () => {
    adapter.zenIobDeviceList.forEach((device) => {
      if (device.productKey != "s3Xk4x") {
        device.calculateEnergy();
      }
    });
  });
};

export const startCheckStatesAndConnectionJob = (adapter: ZendureSolarflow): void => {
  // Check for states that has no updates in the last 5 minutes and set them to 0
  const statesToReset: string[] = [
    "outputHomePower",
    "outputPackPower",
    "gridInputPower",
    "packInputPower",
    "solarInputPower",
    "pvPower1",
    "pvPower2",
    "pvPower3",
    "pvPower4",
    "packPower",
  ];

  let refreshAccessTokenNeeded = false;

  adapter.log.debug(`[checkStatesJob] Starting check of states and connection!`);

  adapter.checkStatesJob = scheduleJob("*/5 * * * *", () => {
    adapter.zenIobDeviceList.forEach(async (device) => {
      if (refreshAccessTokenNeeded) {
        return;
      }

      const lastUpdate = await adapter?.getStateAsync(`${device.productKey}.${device.deviceKey}.lastUpdate`);

      const wifiState = await adapter?.getStateAsync(`${device.productKey}.${device.deviceKey}.wifiState`);

      const fiveMinutesAgo = (Date.now() / 1000 - 5 * 60) * 1000; // Five minutes ago
      const tenMinutesAgo = (Date.now() / 1000 - 10 * 60) * 1000; // Thirty minutes ago

      if (
        lastUpdate &&
        lastUpdate.val &&
        Number(lastUpdate.val) < tenMinutesAgo &&
        wifiState?.val == 1 &&
        adapter.config.connectionMode == "authKey"
      ) {
        adapter.log.debug(
          `[checkStatesJob] Last update for deviceKey ${device.deviceKey} was at ${new Date(
            Number(lastUpdate.val),
          ).toString()}, device seems to be online - so maybe connection is broken!`,
        );

        //await adapter.delay(20 * 1000);
        //adapter.restart();

        // set marker, so we discontinue the forEach Loop because of reconnect!
        refreshAccessTokenNeeded = true;
      } else if (
        lastUpdate &&
        lastUpdate.val &&
        Number(lastUpdate.val) < tenMinutesAgo &&
        wifiState?.val == 1 &&
        (adapter.config.connectionMode == "local" || adapter.config.connectionMode == "zenSDK")
      ) {
        adapter.log.warn(
          `[checkStatesJob] Last update for deviceKey ${device.deviceKey} was at ${new Date(
            Number(lastUpdate.val),
          ).toString()}, set Wifi state to Disconnected!`,
        );

        device?.updateSolarFlowState("wifiState", 0);
      }

      if (lastUpdate && lastUpdate.val && Number(lastUpdate.val) < fiveMinutesAgo && !refreshAccessTokenNeeded) {
        adapter.log.debug(
          `[checkStatesJob] Last update for deviceKey ${device.deviceKey} was at ${new Date(
            Number(lastUpdate.val),
          ).toString()}, checking for pseudo power values!`,
        );
        // State was not updated in the last 5 minutes... set states to 0
        statesToReset.forEach(async (stateName: string) => {
          const exist = await adapter.getObjectAsync(`${device.productKey}.${device.deviceKey}.${stateName}`);

          if (!exist) {
            adapter.log.debug(`[checkStatesJob] State ${stateName} does not exist for deviceKey ${device.deviceKey}!`);
            return;
          }

          await adapter?.setState(`${device.productKey}.${device.deviceKey}.${stateName}`, 0, true);
        });
      }
    });
  });
};

/**
 * Starts the periodic jobs backing the adapterAutomation feature: device metrics (SOC, minSoc, solar
 * input, max limit) are refreshed every minute, and the device order is re-evaluated every hour. Also
 * runs both once immediately so automation has current data right away, without waiting for the first
 * schedule tick.
 *
 * @param adapter the adapter instance
 */
export const startAdapterAutomationJob = (adapter: ZendureSolarflow): void => {
  void (async () => {
    await updateAutomationDeviceMetrics(adapter);
    await sortAutomationDevices(adapter);
    await refreshAutomationStatuses(adapter);
  })();

  adapter.adapterAutomationMetricsJob = scheduleJob("*/1 * * * *", async () => {
    await refreshEvccControl(adapter);
    await updateAutomationDeviceMetrics(adapter);
    await checkAutomationCurrentLimit(adapter);
    await checkGridMeter(adapter);
    await refreshAutomationStatuses(adapter);

    for (const device of adapter.zenIobDeviceList) {
      if (device.controlStates.length > 0) {
        await device.updateTimeSinceLastCalibration();
      }
    }
  });

  adapter.adapterAutomationSortJob = scheduleJob("0 * * * *", async () => {
    adapter.log.debug("[adapterAutomation] Full hour reached, re-sorting devices!");
    await sortAutomationDevices(adapter);
  });
};
