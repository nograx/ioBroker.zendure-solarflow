import type { ZendureSolarflow } from "../main";

/** The usage statistics are sent at most once in this period, also across adapter restarts */
export const STATISTICS_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

/** Time of the last sent usage statistics, to send them at most once a week also across adapter restarts */
export const STATISTICS_STATE = "info.lastStatisticsReport";

/**
 * Returns the Sentry object of the sentry plugin, or undefined if plugins aren't supported or Sentry is
 * disabled (e.g. by the user via 'iobroker plugin disable sentry').
 *
 * @param adapter the adapter instance
 */
const getSentry = (adapter: ZendureSolarflow): any => {
  if (!adapter.supportsFeature?.("PLUGINS")) {
    return undefined;
  }
  return adapter.getPluginInstance("sentry")?.getSentryObject();
};

/**
 * Reports an error message to Sentry.
 *
 * @param adapter the adapter instance
 * @param message the message to report
 */
export const reportErrorToSentry = (adapter: ZendureSolarflow, message: string): void => {
  getSentry(adapter)?.captureMessage(message, "error");
};

/**
 * Reports whether the adapter automation is used (once per instance), grouped into one Sentry issue per
 * status: 'disabled' (off in the adapter settings), 'inactive' (enabled in the settings, but switched off via
 * 'adapterAutomation.automationEnabled') or 'active'. The tag 'evccControl' tells whether the control by evcc
 * is used: 'disabled' (off in the adapter settings), 'paused' (switched off via
 * 'adapterAutomation.evccControlEnabled') or 'active'.
 *
 * @param adapter the adapter instance
 * @param sentry the Sentry object of the sentry plugin
 */
const reportAutomationStatistics = async (adapter: ZendureSolarflow, sentry: any): Promise<void> => {
  const globalEnabled = (await adapter.getStateAsync("adapterAutomation.automationEnabled"))?.val === true;

  let enabledDeviceCount = 0;
  for (const device of adapter.zenIobDeviceList) {
    const deviceEnabled = await adapter.getStateAsync(
      `${device.productKey}.${device.deviceKey}.adapterAutomation.automationEnabled`,
    );
    if (deviceEnabled?.val === true) {
      enabledDeviceCount++;
    }
  }

  const status = !adapter.config.enableAutomation ? "disabled" : globalEnabled ? "active" : "inactive";

  let evccStatus = "disabled";
  if (adapter.config.enableAutomation && adapter.config.useEvccControl) {
    const evccEnabled = await adapter.getStateAsync("adapterAutomation.evccControlEnabled");
    evccStatus = evccEnabled?.val === false ? "paused" : "active";
  }

  sentry.withScope((scope: any) => {
    scope.setLevel("info");
    scope.setTag("automationStatus", status);
    scope.setTag("automationEnabledDevices", String(enabledDeviceCount));
    scope.setTag("deviceCount", String(adapter.zenIobDeviceList.length));
    scope.setTag("evccControl", evccStatus);
    scope.setTag("connectionMode", adapter.config.connectionMode);
    scope.setFingerprint(["automation-statistics", status]);
    sentry.captureMessage(`Automation statistics: ${status}`);
  });
};

/**
 * Reports each used device class (once per instance) and the automation usage to Sentry, to get statistics
 * about the used devices and features. Sent at most once a week: the time of the last report is kept in
 * 'info.lastStatisticsReport', so restarts of the adapter don't send the statistics again.
 *
 * @param adapter the adapter instance
 * @param now the current time (for tests)
 */
export const reportUsageStatistics = async (adapter: ZendureSolarflow, now = Date.now()): Promise<void> => {
  const sentry = getSentry(adapter);
  if (!sentry) {
    return;
  }

  const lastReport = Number((await adapter.getStateAsync(STATISTICS_STATE))?.val);
  // A time in the future (e.g. after the system clock was wrong) doesn't block the statistics for ever
  if (lastReport > 0 && lastReport <= now && now - lastReport < STATISTICS_INTERVAL_MS) {
    return;
  }

  // Saved before sending, so an error while sending doesn't lead to a report on every check
  await adapter.extendObject(STATISTICS_STATE, {
    type: "state",
    common: {
      name: {
        de: "Zeitpunkt der letzten Nutzungsstatistik an Sentry",
        en: "Time of the last usage statistics sent to Sentry",
      },
      type: "number",
      role: "date",
      read: true,
      write: false,
    },
    native: {},
  });
  await adapter.setState(STATISTICS_STATE, now, true);

  const reported = new Set<string>();
  adapter.zenIobDeviceList.forEach((device) => {
    const deviceClass = device.constructor.name;
    if (reported.has(deviceClass)) {
      return;
    }
    reported.add(deviceClass);

    sentry.withScope((scope: any) => {
      scope.setLevel("info");
      scope.setTag("deviceClass", deviceClass);
      scope.setTag("productKey", device.productKey);
      scope.setTag("productName", device.productName);
      scope.setTag("connectionMode", adapter.config.connectionMode);
      scope.setFingerprint(["device-statistics", deviceClass]);
      sentry.captureMessage(`Device statistics: ${deviceClass}`);
    });
  });

  await reportAutomationStatistics(adapter, sentry);
};
