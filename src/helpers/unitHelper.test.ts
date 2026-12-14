import { expect } from "chai";
import { getPowerUnitFactor } from "./unitHelper";

describe("unitHelper => getPowerUnitFactor", () => {
  it("returns 1 for W and for no unit", () => {
    expect(getPowerUnitFactor("W")).to.equal(1);
    expect(getPowerUnitFactor(" w ")).to.equal(1);
    expect(getPowerUnitFactor("")).to.equal(1);
    expect(getPowerUnitFactor(undefined)).to.equal(1);
  });

  it("returns 1000 for kW", () => {
    expect(getPowerUnitFactor("kW")).to.equal(1000);
    expect(getPowerUnitFactor("KW")).to.equal(1000);
  });

  it("returns undefined for other units", () => {
    expect(getPowerUnitFactor("kWh")).to.equal(undefined);
    expect(getPowerUnitFactor("A")).to.equal(undefined);
  });
});
