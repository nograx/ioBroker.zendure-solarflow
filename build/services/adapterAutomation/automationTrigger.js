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
var automationTrigger_exports = {};
__export(automationTrigger_exports, {
  calculateGridPower: () => calculateGridPower,
  getAutomationTriggerStates: () => getAutomationTriggerStates
});
module.exports = __toCommonJS(automationTrigger_exports);
const getAutomationTriggerStates = (config) => {
  if (config.automationTriggerMode === "separate") {
    if (!config.automationTriggerImportStateId || !config.automationTriggerExportStateId) {
      return [];
    }
    return [
      { id: config.automationTriggerImportStateId, role: "import" },
      { id: config.automationTriggerExportStateId, role: "export" }
    ];
  }
  return config.automationTriggerStateId ? [{ id: config.automationTriggerStateId, role: "grid" }] : [];
};
const calculateGridPower = (importPower, exportPower) => Math.abs(importPower) - Math.abs(exportPower);
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  calculateGridPower,
  getAutomationTriggerStates
});
//# sourceMappingURL=automationTrigger.js.map
