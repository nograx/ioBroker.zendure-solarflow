import { expect } from "chai";
import type { ZendureSolarflow } from "../main";
import { reportUsageStatistics, STATISTICS_INTERVAL_MS, STATISTICS_STATE } from "./sentryHelper";

describe("sentryHelper => usage statistics", () => {
  const states = new Map<string, unknown>();
  let messages: { message: string; tags: Record<string, string> }[] = [];
  const config = { enableAutomation: true, useEvccControl: true, connectionMode: "local" };

  class SolarflowHub {
    productKey = "pk";
    deviceKey = "dk";
    productName = "Hub";
  }

  const sentry = {
    withScope: (callback: (scope: unknown) => void) => {
      const tags: Record<string, string> = {};
      let message = "";
      sentry.captureMessage = (m: string) => {
        message = m;
      };
      callback({
        setLevel: () => {},
        setFingerprint: () => {},
        setTag: (key: string, value: string) => {
          tags[key] = value;
        },
      });
      messages.push({ message, tags });
    },
    captureMessage: (_m: string) => {},
  };

  const adapter = {
    config,
    zenIobDeviceList: [new SolarflowHub()],
    supportsFeature: () => true,
    getPluginInstance: () => ({ getSentryObject: () => sentry }),
    getStateAsync: (id: string) => Promise.resolve(states.has(id) ? { val: states.get(id) } : null),
    setState: (id: string, val: unknown) => Promise.resolve(void states.set(id, val)),
    extendObject: () => Promise.resolve(),
  } as unknown as ZendureSolarflow;

  beforeEach(() => {
    states.clear();
    messages = [];
    config.enableAutomation = true;
    config.useEvccControl = true;
  });

  it("sends the statistics at most once a week", async () => {
    const start = 1_000_000_000_000;
    await reportUsageStatistics(adapter, start);
    expect(messages.map((m) => m.message)).to.deep.equal([
      "Device statistics: SolarflowHub",
      "Automation statistics: inactive",
    ]);
    expect(states.get(STATISTICS_STATE)).to.equal(start);

    messages = [];
    await reportUsageStatistics(adapter, start + STATISTICS_INTERVAL_MS - 1);
    expect(messages).to.have.length(0);

    await reportUsageStatistics(adapter, start + STATISTICS_INTERVAL_MS);
    expect(messages).to.have.length(2);
    expect(states.get(STATISTICS_STATE)).to.equal(start + STATISTICS_INTERVAL_MS);
  });

  it("is not blocked by a time of the last report in the future", async () => {
    states.set(STATISTICS_STATE, 2_000_000_000_000);
    await reportUsageStatistics(adapter, 1_000_000_000_000);
    expect(messages).to.have.length(2);
  });

  it("reports whether the control by evcc is used", async () => {
    const evccTag = async (): Promise<string> => {
      messages = [];
      states.delete(STATISTICS_STATE);
      await reportUsageStatistics(adapter, 1_000_000_000_000);
      return messages[1].tags.evccControl;
    };

    expect(await evccTag()).to.equal("active");
    states.set("adapterAutomation.evccControlEnabled", false);
    expect(await evccTag()).to.equal("paused");
    config.useEvccControl = false;
    expect(await evccTag()).to.equal("disabled");
    config.useEvccControl = true;
    config.enableAutomation = false;
    expect(await evccTag()).to.equal("disabled");
  });
});
