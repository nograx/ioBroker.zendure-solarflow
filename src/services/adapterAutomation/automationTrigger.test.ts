import { expect } from "chai";
import { calculateGridPower, getAutomationTriggerStates } from "./automationTrigger";

describe("automationTrigger => getAutomationTriggerStates", () => {
  it("uses the single grid power state by default (also without a mode, for existing instances)", () => {
    expect(getAutomationTriggerStates({ automationTriggerStateId: "a.0.grid" })).to.deep.equal([
      { id: "a.0.grid", role: "grid" },
    ]);
    expect(
      getAutomationTriggerStates({ automationTriggerMode: "single", automationTriggerStateId: "a.0.grid" }),
    ).to.deep.equal([{ id: "a.0.grid", role: "grid" }]);
  });

  it("uses the import and export states in mode 'separate'", () => {
    expect(
      getAutomationTriggerStates({
        automationTriggerMode: "separate",
        automationTriggerStateId: "a.0.grid",
        automationTriggerImportStateId: "a.0.import",
        automationTriggerExportStateId: "a.0.export",
      }),
    ).to.deep.equal([
      { id: "a.0.import", role: "import" },
      { id: "a.0.export", role: "export" },
    ]);
  });

  it("returns no states if they are not (completely) configured", () => {
    expect(getAutomationTriggerStates({})).to.deep.equal([]);
    expect(
      getAutomationTriggerStates({ automationTriggerMode: "separate", automationTriggerImportStateId: "a.0.import" }),
    ).to.deep.equal([]);
  });
});

describe("automationTrigger => calculateGridPower", () => {
  it("is import minus export", () => {
    expect(calculateGridPower(300, 0)).to.equal(300);
    expect(calculateGridPower(0, 200)).to.equal(-200);
  });

  it("takes a negative export (or import) as amount", () => {
    expect(calculateGridPower(0, -200)).to.equal(-200);
    expect(calculateGridPower(-300, 0)).to.equal(300);
  });
});
