/**
 * What an automation trigger state measures:
 * - grid: net grid power (positive = import from grid, negative = export to grid)
 * - import: power drawn from the grid (0 or positive)
 * - export: power fed into the grid (0 or positive)
 */
export type AutomationTriggerRole = "grid" | "import" | "export";

/** The automation trigger settings of the adapter config. */
export interface IAutomationTriggerConfig {
  automationTriggerMode?: string;
  automationTriggerStateId?: string;
  automationTriggerImportStateId?: string;
  automationTriggerExportStateId?: string;
}

/**
 * Returns the configured automation trigger states. Mode 'separate' uses one state for grid import and one for grid
 * export, every other mode (also no mode, for instances configured before this setting existed) one net grid power
 * state.
 *
 * @param config the adapter config
 * @returns the trigger states, or an empty list if they are not (completely) configured
 */
export const getAutomationTriggerStates = (
  config: IAutomationTriggerConfig,
): { id: string; role: AutomationTriggerRole }[] => {
  if (config.automationTriggerMode === "separate") {
    if (!config.automationTriggerImportStateId || !config.automationTriggerExportStateId) {
      return [];
    }

    return [
      { id: config.automationTriggerImportStateId, role: "import" },
      { id: config.automationTriggerExportStateId, role: "export" },
    ];
  }

  return config.automationTriggerStateId ? [{ id: config.automationTriggerStateId, role: "grid" }] : [];
};

/**
 * Calculates the net grid power (positive = import, negative = export) from separate import and export values.
 * Both are taken as amounts, as some meters report the export as a negative value.
 *
 * @param importPower power drawn from the grid, in W
 * @param exportPower power fed into the grid, in W
 */
export const calculateGridPower = (importPower: number, exportPower: number): number =>
  Math.abs(importPower) - Math.abs(exportPower);
