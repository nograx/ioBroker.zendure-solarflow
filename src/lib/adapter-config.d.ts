// This file extends the AdapterConfig type from "@types/iobroker"

// Augment the globally declared type ioBroker.AdapterConfig
declare global {
  namespace ioBroker {
    interface AdapterConfig {
      connectionMode; // "authKey" (Cloud), "local" (local MQTT) or "zenSDK" (zenSDK / mDNS only, no Cloud or MQTT)
      useZenSDK: boolean;
      useMdnsDiscovery: boolean;
      zenSdkDeviceIps: string[]; // IP addresses / host names of zenSDK devices, connected without mDNS
      useAddionalLocalMqtt: boolean;
      relayMqttToCloud: boolean;
      authorizationCloudKey: string;
      localMqttUrl: string;
      localMqttSSL: boolean;
      localMqttAcceptSelfSignedSSL: boolean;
      localDevice1ProductKey: string;
      localDevice1DeviceKey: string;
      localDevice2ProductKey: string;
      localDevice2DeviceKey: string;
      localDevice3ProductKey: string;
      localDevice3DeviceKey: string;
      localDevice4ProductKey: string;
      localDevice4DeviceKey: string;
      useCalculation: boolean;
      useLowVoltageBlock: boolean;
      forceShutdownOnLowVoltage: boolean;
      fullChargeIfNeeded: boolean;
      dischargeLimit: number;
      useRestart: boolean;
      /** Turn smartMode of zenSDK devices off after 10 minutes in standby (written to flash memory). */
      resetSmartModeInStandby: boolean;
      enableAutomation: boolean;
      /** Net grid power state (positive = import, negative = export), used in automationTriggerMode 'single'. */
      automationTriggerStateId: string;
      /** 'single': one net grid power state; 'separate': one state for grid import and one for grid export. */
      automationTriggerMode: "single" | "separate";
      /** Grid import power state (0 or positive), used in automationTriggerMode 'separate'. */
      automationTriggerImportStateId: string;
      /** Grid export power state (0 or positive), used in automationTriggerMode 'separate'. */
      automationTriggerExportStateId: string;
      /** Control by evcc: evcc writes its battery mode to 'adapterAutomation.evccBatteryMode'. */
      useEvccControl: boolean;
      /** Optional: evcc doesn't charge from the grid while this state is on. */
      evccChargeBlockStateId: string;
    }
  }
}

// this is required so the above AdapterConfig is found by TypeScript / type checking
export {};
