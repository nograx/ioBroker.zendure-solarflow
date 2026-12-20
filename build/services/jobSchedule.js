"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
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
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var jobSchedule_exports = {};
__export(jobSchedule_exports, {
  startAdapterAutomationJob: () => startAdapterAutomationJob,
  startCalculationJob: () => startCalculationJob,
  startCheckStatesAndConnectionJob: () => startCheckStatesAndConnectionJob,
  startRefreshAccessTokenTimerJob: () => startRefreshAccessTokenTimerJob,
  startResetValuesJob: () => startResetValuesJob,
  startZenSdkDataRefreshJob: () => startZenSdkDataRefreshJob
});
module.exports = __toCommonJS(jobSchedule_exports);
var import_node_schedule = require("node-schedule");
var import_adapterAutomation = require("./adapterAutomation/adapterAutomation");
var import_evccControl = require("./adapterAutomation/evccControl");
const startRefreshAccessTokenTimerJob = (adapter) => {
  adapter.refreshAccessTokenInterval = adapter.setInterval(
    async () => {
      adapter.log.info(`Refresh Access Token - Adapter will restart in 20 seconds!`);
      await adapter.delay(20 * 1e3);
      adapter.restart();
    },
    3 * 60 * 60 * 1e3
  );
};
const startZenSdkDataRefreshJob = (adapter) => {
  adapter.zenSdkDataRefreshJob = (0, import_node_schedule.scheduleJob)("*/5 * * * * *", () => {
    adapter.zenIobDeviceList.forEach(async (device) => {
      if (device.isZenSdkSupported && adapter.config.useZenSDK) {
        await device.syncZenSdkPollingSchedule();
      }
    });
  });
};
const startResetValuesJob = (adapter) => {
  adapter.resetValuesJob = (0, import_node_schedule.scheduleJob)("5 0 0 * * *", () => {
    adapter.zenIobDeviceList.forEach((device) => {
      device.resetValuesForDevice();
    });
  });
};
const startCalculationJob = (adapter) => {
  adapter.calculationJob = (0, import_node_schedule.scheduleJob)("*/30 * * * * *", () => {
    adapter.zenIobDeviceList.forEach((device) => {
      if (device.productKey != "s3Xk4x") {
        device.calculateEnergy();
      }
    });
  });
};
const startCheckStatesAndConnectionJob = (adapter) => {
  const statesToReset = [
    "outputHomePower",
    "outputPackPower",
    "gridInputPower",
    "packInputPower",
    "solarInputPower",
    "pvPower1",
    "pvPower2",
    "pvPower3",
    "pvPower4",
    "packPower"
  ];
  let refreshAccessTokenNeeded = false;
  adapter.log.debug(`[checkStatesJob] Starting check of states and connection!`);
  adapter.checkStatesJob = (0, import_node_schedule.scheduleJob)("*/5 * * * *", () => {
    adapter.zenIobDeviceList.forEach(async (device) => {
      if (refreshAccessTokenNeeded) {
        return;
      }
      const lastUpdate = await (adapter == null ? void 0 : adapter.getStateAsync(`${device.productKey}.${device.deviceKey}.lastUpdate`));
      const wifiState = await (adapter == null ? void 0 : adapter.getStateAsync(`${device.productKey}.${device.deviceKey}.wifiState`));
      const fiveMinutesAgo = (Date.now() / 1e3 - 5 * 60) * 1e3;
      const tenMinutesAgo = (Date.now() / 1e3 - 10 * 60) * 1e3;
      if (lastUpdate && lastUpdate.val && Number(lastUpdate.val) < tenMinutesAgo && (wifiState == null ? void 0 : wifiState.val) == 1 && adapter.config.connectionMode == "authKey") {
        adapter.log.debug(
          `[checkStatesJob] Last update for deviceKey ${device.deviceKey} was at ${new Date(
            Number(lastUpdate.val)
          ).toString()}, device seems to be online - so maybe connection is broken!`
        );
        refreshAccessTokenNeeded = true;
      } else if (lastUpdate && lastUpdate.val && Number(lastUpdate.val) < tenMinutesAgo && (wifiState == null ? void 0 : wifiState.val) == 1 && (adapter.config.connectionMode == "local" || adapter.config.connectionMode == "zenSDK")) {
        adapter.log.warn(
          `[checkStatesJob] Last update for deviceKey ${device.deviceKey} was at ${new Date(
            Number(lastUpdate.val)
          ).toString()}, set Wifi state to Disconnected!`
        );
        device == null ? void 0 : device.updateSolarFlowState("wifiState", 0);
      }
      if (lastUpdate && lastUpdate.val && Number(lastUpdate.val) < fiveMinutesAgo && !refreshAccessTokenNeeded) {
        adapter.log.debug(
          `[checkStatesJob] Last update for deviceKey ${device.deviceKey} was at ${new Date(
            Number(lastUpdate.val)
          ).toString()}, checking for pseudo power values!`
        );
        statesToReset.forEach(async (stateName) => {
          const exist = await adapter.getObjectAsync(`${device.productKey}.${device.deviceKey}.${stateName}`);
          if (!exist) {
            adapter.log.debug(`[checkStatesJob] State ${stateName} does not exist for deviceKey ${device.deviceKey}!`);
            return;
          }
          await (adapter == null ? void 0 : adapter.setState(`${device.productKey}.${device.deviceKey}.${stateName}`, 0, true));
        });
      }
    });
  });
};
const startAdapterAutomationJob = (adapter) => {
  void (async () => {
    await (0, import_adapterAutomation.updateAutomationDeviceMetrics)(adapter);
    await (0, import_adapterAutomation.sortAutomationDevices)(adapter);
    await (0, import_adapterAutomation.refreshAutomationStatuses)(adapter);
  })();
  adapter.adapterAutomationMetricsJob = (0, import_node_schedule.scheduleJob)("*/1 * * * *", async () => {
    await (0, import_evccControl.refreshEvccControl)(adapter);
    await (0, import_adapterAutomation.updateAutomationDeviceMetrics)(adapter);
    await (0, import_adapterAutomation.checkAutomationCurrentLimit)(adapter);
    await (0, import_adapterAutomation.checkGridMeter)(adapter);
    await (0, import_adapterAutomation.refreshAutomationStatuses)(adapter);
    for (const device of adapter.zenIobDeviceList) {
      if (device.controlStates.length > 0) {
        await device.updateTimeSinceLastCalibration();
      }
    }
  });
  adapter.adapterAutomationSortJob = (0, import_node_schedule.scheduleJob)("0 * * * *", async () => {
    adapter.log.debug("[adapterAutomation] Full hour reached, re-sorting devices!");
    await (0, import_adapterAutomation.sortAutomationDevices)(adapter);
  });
};
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  startAdapterAutomationJob,
  startCalculationJob,
  startCheckStatesAndConnectionJob,
  startRefreshAccessTokenTimerJob,
  startResetValuesJob,
  startZenSdkDataRefreshJob
});
//# sourceMappingURL=jobSchedule.js.map
