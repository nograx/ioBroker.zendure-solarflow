import React, { useEffect, useState } from "react";
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import type { GenericApp } from "@iobroker/adapter-react-v5";
import { I18n, Utils } from "@iobroker/adapter-react-v5";

interface EvccSetupProps {
  app: GenericApp;
}

interface RestApiInfo {
  /** e.g. 'rest-api.0' */
  instance: string;
  /** The web instance the REST API runs in as extension, e.g. 'web.0' */
  webInstance?: string;
  baseUrl: string;
  enabled: boolean;
  alive: boolean;
  auth: boolean;
}

/** The part of the instance object of the REST API adapter (or the web adapter) that is used here. */
interface InstanceObject {
  _id: string;
  common?: { enabled?: boolean };
  native?: { bind?: string; port?: number; secure?: boolean; auth?: boolean; webInstance?: string };
}

/**
 * URL of a web server instance (REST API adapter or web adapter).
 *
 * @param native settings of the instance
 * @param defaultPort port if none is set
 */
const getServerUrl = (native: NonNullable<InstanceObject["native"]>, defaultPort: number): string => {
  const bind = native.bind && native.bind !== "0.0.0.0" && native.bind !== "::" ? native.bind : undefined;
  return `${native.secure ? "https" : "http"}://${bind ?? window.location.hostname}:${native.port ?? defaultPort}`;
};

/** Modes the adapter implements, with evcc's number for each (see services/adapterAutomation/evccControl.ts). */
const EVCC_MODES: [number, string][] = [
  [1, "normal"],
  [2, "holddischarge"],
  [3, "charge"],
  [4, "holdcharge"],
];

const ADAPTER_NAME = "zendure-solarflow";

/**
 * Where the configuration is entered in evcc: 'ui' = settings page of evcc (battery, user-defined device), which
 * only takes the attributes of the meter; 'file' = evcc.yaml, which needs the meter and the site.
 */
type EvccConfigFormat = "ui" | "file";

/**
 * Builds the evcc configuration for a custom battery meter, which reads the sum of all devices and writes evcc's
 * battery mode via the REST API adapter.
 *
 * @param format where the configuration is entered in evcc
 * @param baseUrl URL of the REST API adapter, e.g. 'http://192.168.1.10:8093'
 * @param namespace namespace of this adapter instance, e.g. 'zendure-solarflow.0'
 * @param auth whether the REST API adapter requires authentication
 */
const buildEvccYaml = (format: EvccConfigFormat, baseUrl: string, namespace: string, auth: boolean): string => {
  const state = (id: string): string => `${baseUrl}/v1/state/${namespace}.${id}`;
  const authLines = (indent: string): string[] =>
    auth
      ? [
          `${indent}auth:`,
          `${indent}  type: basic`,
          `${indent}  user: admin # ioBroker user`,
          `${indent}  password: secret`,
        ]
      : [];

  // An attribute that evcc reads from a state of 'adapterAutomation.info'
  const read = (attribute: string, id: string, extra: string[] = []): string[] => [
    attribute,
    "  source: http",
    `  uri: ${state(`adapterAutomation.info.${id}`)}/plain`,
    ...extra,
    ...authLines("  "),
  ];

  const meter = [
    ...read("power: # W, evcc: positive = discharging, the adapter: positive = charging", "packPower", ["  scale: -1"]),
    ...read("soc: # %", "electricLevel"),
    ...read("capacity: # kWh, read once when evcc starts", "capacityWh", ["  scale: 0.001"]),
    ...read("minsoc: # %", "minSoc"),
    ...read("maxsoc: # %", "maxSoc"),
    ...read("maxchargepower: # W", "chargeMaxLimit"),
    ...read("maxdischargepower: # W", "inverseMaxPower"),
    "batterymode:",
    "  source: switch",
    "  switch:",
    ...EVCC_MODES.flatMap(([value, name]) => [
      `    - case: ${value} # ${name}`,
      "      set:",
      "        source: http",
      `        uri: ${state("adapterAutomation.evccBatteryMode")}?value=${value}`,
      ...authLines("        "),
    ]),
  ];

  if (format === "ui") {
    return `${meter.join("\n")}\n`;
  }

  return [
    "meters:",
    "  - name: zendure",
    "    type: custom",
    ...meter.map((line) => `    ${line}`),
    "",
    "site:",
    "  meters:",
    "    battery: zendure",
    "",
  ].join("\n");
};

/**
 * Info in the adapter settings how evcc gets the values of the adapter (via the REST API adapter) and controls the
 * batteries, with a ready-made evcc.yaml.
 *
 * @param props the props
 */
function EvccSetup(props: EvccSetupProps): React.JSX.Element {
  const [restApi, setRestApi] = useState<RestApiInfo | null | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  const [format, setFormat] = useState<EvccConfigFormat>("ui");

  const instance = (props.app as unknown as { instance?: number }).instance ?? 0;
  const namespace = `${ADAPTER_NAME}.${instance}`;

  useEffect(() => {
    const socket = (props.app as unknown as { socket: any }).socket;
    let isCancelled = false;

    const load = async (): Promise<void> => {
      try {
        const instances: InstanceObject[] = await socket.getAdapterInstances("rest-api");
        // Prefer an enabled instance
        const obj = instances.find((x) => x.common?.enabled) ?? instances[0];
        if (!obj) {
          if (!isCancelled) {
            setRestApi(null);
          }
          return;
        }
        const id = obj._id.replace("system.adapter.", "");
        const native = obj.native ?? {};
        let info: RestApiInfo;

        if (native.webInstance) {
          // Runs as extension of a web instance ('web.0', or '*' for all): its own instance is not alive, the API is
          // served by the web instance under '/rest-api'
          const webInstances: InstanceObject[] = await socket.getAdapterInstances("web");
          const web =
            native.webInstance === "*"
              ? (webInstances.find((x) => x.common?.enabled) ?? webInstances[0])
              : webInstances.find((x) => x._id === `system.adapter.${native.webInstance}`);
          const webAlive = web ? await socket.getState(`${web._id}.alive`) : undefined;
          info = {
            instance: id,
            webInstance: web?._id.replace("system.adapter.", "") ?? native.webInstance,
            baseUrl: `${getServerUrl(web?.native ?? {}, 8082)}/rest-api`,
            enabled: !!obj.common?.enabled && !!web?.common?.enabled,
            alive: !!webAlive?.val,
            // Authentication is done by the web instance
            auth: !!web?.native?.auth,
          };
        } else {
          const alive = await socket.getState(`${obj._id}.alive`);
          info = {
            instance: id,
            baseUrl: getServerUrl(native, 8093),
            enabled: !!obj.common?.enabled,
            alive: !!alive?.val,
            auth: !!native.auth,
          };
        }

        if (!isCancelled) {
          setRestApi(info);
        }
      } catch {
        if (!isCancelled) {
          setRestApi(null);
        }
      }
    };
    void load();

    return () => {
      isCancelled = true;
    };
  }, [props.app]);

  const baseUrl = restApi?.baseUrl ?? `http://${window.location.hostname}:8093`;
  const yaml = buildEvccYaml(format, baseUrl, namespace, !!restApi?.auth);

  const copyYaml = (): void => {
    // navigator.clipboard is not available in the admin's iframe without https, Utils falls back to execCommand
    if (Utils.copyToClipboard(yaml)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <Accordion variant="outlined" disableGutters sx={{ mt: 1 }}>
      <AccordionSummary expandIcon={<ExpandMoreIcon />}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          <InfoOutlinedIcon color="info" fontSize="small" />
          <Typography variant="body1">{I18n.t("evccSetupTitle")}</Typography>
        </Box>
      </AccordionSummary>
      <AccordionDetails>
        <Typography variant="body2" sx={{ mb: 1.5 }}>
          {I18n.t("evccSetupDesc")}
        </Typography>

        {restApi === undefined ? null : restApi === null ? (
          <Alert severity="warning" sx={{ mb: 1.5 }}>
            {I18n.t("evccRestApiMissing")}
          </Alert>
        ) : restApi.enabled && restApi.alive ? (
          <Alert severity="success" sx={{ mb: 1.5 }}>
            {restApi.webInstance
              ? I18n.t("evccRestApiFoundExtension", restApi.instance, restApi.webInstance, restApi.baseUrl)
              : I18n.t("evccRestApiFound", restApi.instance, restApi.baseUrl)}
          </Alert>
        ) : (
          <Alert severity="warning" sx={{ mb: 1.5 }}>
            {restApi.webInstance
              ? I18n.t("evccRestApiWebNotRunning", restApi.instance, restApi.webInstance)
              : I18n.t("evccRestApiNotRunning", restApi.instance)}
          </Alert>
        )}

        <Alert severity="info" sx={{ mb: 1.5 }}>
          {I18n.t("evccRestApiNotSimpleApi")}
        </Alert>

        {restApi?.auth && (
          <Alert severity="info" sx={{ mb: 1.5 }}>
            {I18n.t("evccRestApiAuth")}
          </Alert>
        )}

        <ToggleButtonGroup
          size="small"
          exclusive
          value={format}
          onChange={(_event, value: EvccConfigFormat | null) => value && setFormat(value)}
          sx={{ mb: 1 }}
        >
          <ToggleButton value="ui">{I18n.t("evccFormatUi")}</ToggleButton>
          <ToggleButton value="file">{I18n.t("evccFormatFile")}</ToggleButton>
        </ToggleButtonGroup>
        <Typography variant="body2" sx={{ mb: 1 }}>
          {I18n.t(format === "ui" ? "evccYamlHintUi" : "evccYamlHint")}
        </Typography>
        <Box
          component="pre"
          sx={{
            p: 1.5,
            m: 0,
            mb: 1,
            fontSize: 12,
            overflowX: "auto",
            borderRadius: 1,
            bgcolor: "action.hover",
            userSelect: "all",
          }}
        >
          {yaml}
        </Box>
        <Button size="small" variant="outlined" startIcon={<ContentCopyIcon />} onClick={copyYaml}>
          {I18n.t(copied ? "evccYamlCopied" : "evccYamlCopy")}
        </Button>
      </AccordionDetails>
    </Accordion>
  );
}

export default EvccSetup;
