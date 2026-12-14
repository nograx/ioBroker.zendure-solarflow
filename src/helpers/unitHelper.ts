/**
 * Returns the factor that converts a power value in the given unit to W: 1 for "W" (also if no unit is set) and
 * 1000 for "kW". Case and surrounding whitespace are ignored.
 *
 * @param unit the unit of the state (common.unit)
 * @returns the factor to W, or undefined if the unit is not a supported power unit
 */
export const getPowerUnitFactor = (unit: string | undefined): number | undefined => {
  const normalized = (unit ?? "").trim().toLowerCase();

  if (normalized === "" || normalized === "w") {
    return 1;
  }

  if (normalized === "kw") {
    return 1000;
  }

  return undefined;
};
