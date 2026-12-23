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
import type { GenericApp } from "@iobroker/adapter-react-v5";
import { I18n, Utils } from "@iobroker/adapter-react-v5";

interface EvccSetupProps {
  app: GenericApp;
}

interface RestApiInfo {
  /** e.g. 'rest-api.0' */
  instance: string;
  baseUrl: string;
  enabled: boolean;
  alive: boolean;
  auth: boolean;
}

/** The part of the instance object of the REST API adapter that is used here. */
interface RestApiInstanceObject {
  _id: string;
  common?: { enabled?: boolean };
  native?: { bind?: string; port?: number; secure?: boolean; auth?: boolean };
}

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
 * @param capacityKWh capacity of all batteries, undefined if not known yet
 * @param auth whether the REST API adapter requires authentication
 */
const buildEvccYaml = (
  format: EvccConfigFormat,
  baseUrl: string,
  namespace: string,
  capacityKWh: number | undefined,
  auth: boolean,
): string => {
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

  const meter = [
    `capacity: ${capacityKWh ?? 0} # kWh${capacityKWh == null ? ", please enter the capacity of your batteries" : ""}`,
    "power: # evcc: positive = discharging, the adapter: positive = charging",
    "  source: http",
    `  uri: ${state("adapterAutomation.info.packPower")}/plain`,
    "  scale: -1",
    ...authLines("  "),
    "soc:",
    "  source: http",
    `  uri: ${state("adapterAutomation.info.electricLevel")}/plain`,
    ...authLines("  "),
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
  const [capacityKWh, setCapacityKWh] = useState<number | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  const [format, setFormat] = useState<EvccConfigFormat>("ui");

  const instance = (props.app as unknown as { instance?: number }).instance ?? 0;
  const namespace = `${ADAPTER_NAME}.${instance}`;

  useEffect(() => {
    const socket = (props.app as unknown as { socket: any }).socket;
    let isCancelled = false;

    const load = async (): Promise<void> => {
      try {
        const capacity = await socket.getState(`${namespace}.adapterAutomation.info.capacityWh`);
        if (!isCancelled && Number(capacity?.val) > 0) {
          setCapacityKWh(Math.round(Number(capacity.val) / 10) / 100);
        }
      } catch {
        // not created yet, e.g. the adapter has not run since the update
      }

      try {
        const instances: RestApiInstanceObject[] = await socket.getAdapterInstances("rest-api");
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
        const bind = native.bind && native.bind !== "0.0.0.0" && native.bind !== "::" ? native.bind : undefined;
        const host = bind ?? window.location.hostname;
        const alive = await socket.getState(`${obj._id}.alive`);
        if (!isCancelled) {
          setRestApi({
            instance: id,
            baseUrl: `${native.secure ? "https" : "http"}://${host}:${native.port ?? 8093}`,
            enabled: !!obj.common?.enabled,
            alive: !!alive?.val,
            auth: !!native.auth,
          });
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
  }, [props.app, namespace]);

  const baseUrl = restApi?.baseUrl ?? `http://${window.location.hostname}:8093`;
  const yaml = buildEvccYaml(format, baseUrl, namespace, capacityKWh, !!restApi?.auth);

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
        <Typography variant="body1">{I18n.t("evccSetupTitle")}</Typography>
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
            {I18n.t("evccRestApiFound", restApi.instance, restApi.baseUrl)}
          </Alert>
        ) : (
          <Alert severity="warning" sx={{ mb: 1.5 }}>
            {I18n.t("evccRestApiNotRunning", restApi.instance)}
          </Alert>
        )}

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
