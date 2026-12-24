# Older changes
## 6.3.2 (2026-11-09)

- Adapter automation: Fixed energy being moved from one battery into another - battery feed-in of a device was counted as surplus, so AC-only devices charged from it
- Adapter automation: A charge keep-alive alone no longer keeps surplus charging running without a confirmed surplus, so it is released after 3 minutes as intended

## 6.3.1 (2026-11-09)

- Smart Meter 3CT announced via mDNS as `smartMeter3CT-S` is now auto-created
- Solarflow 3000 Mix AC+, 4000 Mix AC+ and 4000 Mix Pro: `acMode` is no longer reset to 0 by the device automation (standby via zenSDK, and HEMS initialization)
- zenSDK devices: New control state `control.chargeMaxLimit` to set the highest acceptable charge power (100 W up to the device's maximum input power)

## 6.3.0 (2026-11-05)

- Adapter automation: A device running its SOC calibration (`socStatus` is 1) is removed from feed-in (new status code `120`)
- Adapter automation: New per-device states `lastCalibration` (set when the device reaches 100% SOC) and `timeSinceLastCalibration` (days and hours since then)

## 6.2.1 (2026-11-03)

- `disableAcCharging` should only be created on AC only devices (like SF 2400AC)

## 6.2.0 (2026-11-03)

- Adapter automation: New per-device state `disableAcCharging` to disable AC charging (surplus and forced) for AC-only devices
- Added Smart Meter 1CT (`smartMeter1CT-S`), auto-created via mDNS discovery

## 6.1.5 (2026-10-27)

- Adapter automation: A lead device that reached its minSoc or has no output power available (e.g. `suggestedInverseMaxPower` is 0) is now released from feed-in and another device takes over as lead device

## 6.1.4 (2026-10-27)

- Adapter automation: Fixed feed-in being too low when a device in the feed-in group is at its minSoc or has no output power available (its share was not given to the other devices)
- Adapter automation: New status codes `100` (idle, battery at minimum SOC) and `110` (idle, no output power available) instead of the generic `90` (idle)
- Add productKey 'g0wyvD' for Solarflow 3000 Mix AC+ (now also created from the cloud device list, not only via mDNS discovery)
- Devices found via mDNS or a configured IP now keep their existing states (matched by serial number), e.g. after switching from the cloud key to 'zenSDK only' mode

## 6.1.3 (2026-10-16)

- Adapter automation: `feedInSolarOnly` now only limits feed-in to the solar input while it is above 50 W; at or below 50 W the battery may be used for feed-in (replaces the previous low solar input warning)
- Fixed adapter crash (`Converting circular structure to JSON`) when the Zendure cloud API does not respond

## 6.1.2 (2026-10-16)

- Adapter automation: `suggestedInverseMaxPower` changes are now ramped instead of a fixed value (should avoid rapid jumps between values)
- Adapter automation: Improvements on handling charge keep alive which could lead to small grid import
- Hyper 2000: `setDeviceAutomationInOutLimit` will now resend current minSoc, socSet and inverseMaxPower again after 10 seconds to ensure it is set correctly in this mode

## 6.1.1 (2026-10-14)

- SF 800 Pro 2 is now detected via mDNS / zenSDK (was reported as unknown model `solarFlow800Pro2`)
- Adapter automation: New per-device state `feedInSolarOnly` to feed in only the current solar input; has to be switched by your own script, e.g. during a low-price window (Thanks to feedback from lesiflo)
- Adapter automation: New state `minIdleBeforeCharge` (default 60 s, previously fixed 5 min) (Thanks to feedback from lesiflo)
- Adapter automation: Faster and fairer surplus charging (Thanks to feedback from lesiflo)
  - A surplus counts as confirmed once it has lasted 30 s without interruption (previously a slow average that took longer the smaller the surplus was). Charging then starts as soon as a device is ready, see `minIdleBeforeCharge`
  - Devices in feed-in standby are released for charging after `minIdleBeforeCharge` instead of 3 minutes
  - The charge power is calculated from the grid value and the devices' reported charge power, so it reaches the surplus in one or two steps
  - The surplus is split so that each device's total charge power (AC + own solar input) follows its missing SOC and battery capacity
- Adapter automation: `acOnlyPenalty` now also applies to devices with `acChargingAllowed` (e.g. devices without solar panels)
- Adapter automation (breaking): `<device>.adapterAutomation.status` is now a number with a states list instead of a text, so it can be used in scripts independent of the system language. The lead device has its own codes (task code + 1), see the status code table.
- Improved battery type detection

## 6.0.0 (2026-10-07)

- Add adapter automation (zero feed-in control), see section "Adapter Automation" above.
- Add connection mode "zenSDK only (mDNS)": no Zendure cloud and no MQTT server, devices are found via mDNS and controlled via zenSDK. Discovery with mDNS now runs as long as the adapter is running. New devices are added automatically.
- (Schattenwelt) Add setting "zenSDK devices by IP address": zenSDK devices can be configured by IP address, so they also work if mDNS doesn't reach them (e.g. devices in another network segment / VLAN). Known devices are matched by serial number and keep their states, unknown devices are created with their serial number as key.
- zenSDK devices: smartMode is no longer turned off in standby (automation limit 0), Note: Currently it's uncertain whether a permanently enabled smartMode increases the device's standby consumption. Thanks to surfer1264 and cliffsolar for input and discussion.
- Output limit can now be set on devices without an autoModel state (previously rejected because autoModel was not '0').
- Disconnect MQTT clients cleanly when the adapter is stopped or restarted.
- Added Sentry (default ioBroker plugin) for error reporting and device statistics.

## 5.3.2 (2026-09-28)

- Fix to ignore MQTT messages from unknown devices

## 5.3.1 (2026-09-21)

- Fixed an issue to ignore empty properties

## 5.3.0 (2026-09-02)

- Add folder "settings" for zenSDK devices. Here you can turn device polling on/off and control the polling interval for individual devices.
- Round hyperTmp to nearest int.
- Adjust checkVoltage function to take account of the 24V architecture of the new Mix series.
- Start mDNS discovery start after fetching deviceList from Zendure cloud.
- Fix lower case bug in comparing product keys for new mDNS device creation

## 5.2.1 (2026-08-30)

- BREAKING: `setDeviceAutomationInOutLimit` on Hyper 2000 uses simulated HEMS now and requires `hemsState = 1` and `autoModel = 0` to control the device (automatically set by the adapter). Please check your control parameters (e.g. inverseMaxPower) after updating if you use setDeviceAutomationInOutLimit.
- Add support for Solarflow 3000/4000 Mix AC+ and 4000 Mix Pro via mDNS auto-discovery
- Add support for Smart Meter 3CT and Smart Meter D0 (read-only zenSDK accessories, with proper power state names/units and no control or packData states)
- Correct a device's IP via mDNS if it no longer matches the (stale or wrong) IP from the cloud device list
- Process zenSDK measurements reported directly on the response instead of nested under "properties" (affects Smart Meter 3CT/D0)
- Enable "mDNS discovery" by default, including for existing instances that never had this setting saved - you must disable this option in settings if not desired

## 5.1.0 (2026-08-20)

- Fix batCur Reading
- Add control state for inverseMaxPower and gridOffMode (Control AC outlet on 'Plus' Devices)

## 5.0.4 (2026-08-19)

- Fix flickering Save button in Settings.
- Add function to detect zenSDK devices with mDNS and fill missing IP-address if found.

## 5.0.3 (2026-08-18)

- Fix `wifiState` not being created/updated correctly for devices using local zenSDK polling (Solarflow 2400 AC/AC Plus/Pro, 1600 AC Plus), as their local status payload does not report a `wifiState` property

## 5.0.2 (2026-08-18)

- Fix Wifistate type/value mismatch

## 5.0.1 (2026-08-18)

- Fix state type/value mismatch

## 5.0.0 (2026-08-18)

- The adapter will now expose ALL properties from the device, not only the ones we know. If you know how to map a value to a readable state feel free to contact me so I can add a definition for that state!
- Add control state 'gridReverse' (export excess energy)
- Update dependencies

## 4.1.2 (2026-07-15)

- Fixed batcur reading
- Add missing translations
- Add dependencies

## 4.1.1 (2026-07-14)

- Send MQTT commands with QOS=1
- If zenSDK device is not reachable, stop polling device after 5 retries. Try again after 10 minutes.

## 4.1.0 (2026-06-19)

- Allow local TLS MQTT Server connection on port 8883 (due to new device firmware) in settings
- Fix batcur calculation

## 4.0.6 (2026-06-06)

- Add productKey 'nVyeqM' for Solarflow 800 Pro 2

## 4.0.5 (2026-06-03)

- Add state 'socStatus' (Auto-calibration) for modern devices (SF 800 upwards)
- Fix adapter start if deviceList is empty
- Improve logging of errors
- Adapter requires node.js >= 22 now

## 4.0.4 (2026-04-14)

- Update dependencies

## 4.0.3 (2026-03-31)

- Fix missing ip address field in settings for local mode
- Add retry loop for zenSDK requests (retry 3 times if connection failed)
- Update battery detection

## 4.0.2 (2026-03-24)

- Re-add new SF devices to local mode settings
- Add product key '64174u' for Solarflow 1600 AC+

## 4.0.1 (2026-03-20)

- Fix missing smartMode state for Solarflow AC 2400 and Solarflow 800

## 4.0.1 (2026-03-20)

- Fix missing smartMode state for Solarflow AC 2400 and Solarflow 800

## 4.0.0 (2026-03-17)

- Add support for zenSDK! All devices can now communicate in the local network (with full cloud support for backup and maintenance)
- Add possibility to relay local MQTT messages to Zendure cloud!
- Save device list from Zendure Cloud as a local backup if cloud is unavailable
- Major refactor and improvements
- Fix 'packPower' not correctly set (resetting to 0 every new data package)

## 3.6.0 (2026-03-06)

- Fix packInputPower & outputPackPower on new Solarflow devices
- Fix device constructor in local mode
- Fix setDeviceAutomationInOutLimit for Solarflow 1600 AC+
- Read more data from Zendure WebService
- Set ACK flag correctly for hemsEP function
- Refactor some files

## 3.5.4 (2026-03-05)

- Add device key '65174u' for Solarflow 1600 AC+

## 3.5.3 (2026-03-01)

- Fix setDeviceAutomationInOutLimit on certain HEMS devices like 2400 AC(+)

## 3.5.2 (2026-02-28)

- Add productKey '5fG27j' for Solarflow 2400 AC+

## 3.5.1 (2026-02-19)

- Try to update state only if state exist for this device
- Improved error handling

## 3.5.0 (2026-02-18)

- Add productKey '2Qe7C9' for Solarflow 2400 Pro
- Add event handler (log message) for MQTT disconnect

## 3.4.0 (2026-02-16)

- Add productKey '8n77V3' for Solarflow 800 Plus
- Remove passMode, pass and buzzerSwitch from Hyper 2000

## 3.3.2 (2026-02-02)

- Fix another 'has no existing object' message bug on pvPower3 + 4
- Fix Battery identification of AB2000X and calculation of 'energyWhMax'
- Fix Battery identification of AB3000 and calculation of 'energyWhMax'

## 3.3.1 (2026-01-30)

- Fix calculation issue

## 3.3.0 (2026-01-30)

- Fix 'has no existing object' messages on pvPower3 + 4
- Fix AC input limit of SF 800 Pro

## 3.2.2 (2025-12-21)

- Fix reset of calculation states if PV3+4 (SF 800 Pro)

## 3.2.1 (2025-12-17)

- Fix setDeviceAutomation charging mode

## 3.2.0 (2025-12-17)

- Fix inputLimit on certain devices
- Fix calculation of PV3 & 4 again (hopefully now 100%)
- Add some more specific debug messages
- Remove misleading error message on adapter start
- Replace restart on checkStatesJob with a debug message (I think Zendure cloud is stable now)
- Update adapter to adapter-react-v5 (MUI v5)
- Fix commandbar in settings

## 3.1.1 (2025-12-01)

- Fix Uppercase 'a4ss5p' in helpers.ts

## 3.1.0 (2025-12-01)

- Fix setInputLimit (always use positive value!)
- Add calculation states for PV3 & PV4 (used by SF 800 Pro)

## 3.0.8 (2025-10-22)

- Fix missing smartMode state for SF 800 Pro

## 3.0.7 (2025-10-20)

- Fix creation of SF 800 Pro device

## 3.0.5 (2025-10-20)

- Add some more log information on device creation

## 3.0.4 (2025-10-09)

- Fix inputLimit issue
- Fix Wifi status not updating when packData changes

## 3.0.3 (2025-10-07)

- Optimize setting of wifiMode in local mode
- Optimize Debug option

## 3.0.2 (2025-10-06)

- Ignore 'wifiState' for last update value

## 3.0.1 (2025-10-02)

- Update 'lastUpdate' when a battery value changes
- Add deviceKey 'R3mn8U' for Solarflow 800 Pro

## 3.0.0 (2025-09-30)

- Breaking Change: Change authentication to "authentication cloud key". You can generate a key in the official zendure app
- Removed fallback server
- Add deviceKey 'a4ss5P' for Solarflow 800
- Refactor a lot of code

## 2.0.4 (2025-09-12)

- Fix creation of control states on new Hyper 2000 v3
- Updates dependencies

## 2.0.3 (2025-09-09)

- Added 'B3Dxda' as new Hyper 2000 productKey
- Removed parameter 'upTime' and 'pullTime' from 'setDeviceAutomationInOutLimit'
- TEST: Use 'setDeviceAutomationInOutLimit' to let HUB1200/HUB2000 charge with connected ACE 1500

## 2.0.1 (2025-07-22)

- Small fix MQTT service

## 2.0.0 (2025-07-21)

- Breaking Change: Add control parameter 'setDeviceAutomationInOutLimit' which emulates Zendure's Smart Matching mode. I recommend using this device automation instead of 'setInputLimit'/'setOutputLimit' from now on, as there were concerns that setting limits/modes would be stored in the flash memory. You can use negative values for charging and positive for feed in. On HUB 1200/2000 with ACE 1500 you can use "smartMode" to prevent switching AC mode trigger writing to the flash memory. Check you the readme for more details or participate in the ioBroker forum.

## 1.15.4 (2025-07-17)

- Add smart mode control parameter for more devices

## 1.15.3 (2025-07-17)

- Match case sensitive product key for SF 2400 AC and SF 800 in settings if local mode is used
- Add sensor and control of "SmartMode"

## 1.15.2 (2025-07-14)

- Fix missing SF 800 & 2400 AC in local mode settings

## 1.15.1 (2025-07-11)

- Fix missing Solar Input 3 & 4 on Solarflow 800 Pro
- Fix 'packPower' state did not set to 0 if no input/output

## 1.15.0 (2025-06-27)

- Add 'packPower' state, which shows combined power from (packInputPower and outputPackPower). Discharging will be shown with a negative value.
- Add 'hyperTmp' to Solarflow 800 devices in hope this will show the temperature of the Solarflow 800 (can not test it due to lack of test device).

[Older changelogs can be found there](CHANGELOG_OLD.md)
