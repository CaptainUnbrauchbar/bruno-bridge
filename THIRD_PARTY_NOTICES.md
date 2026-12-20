# Third-party notices

What this repository took from other projects, from where, and under which licence. Dependencies installed by npm
bring their own licences in `node_modules/` and are not listed here; files vendored unchanged into `public/` have
their notice beside them (`public/device/vendor/NOTICE`). The licence rule is in `docs/OPEN_SOURCE.md` of the main
repository: no code from AGPL or GPL projects (Bambu Studio and OrcaSlicer among them) or from projects without a
licence.

## ha-bambulab (MIT)

- **Source:** https://github.com/greghesp/ha-bambulab, read at commit `044599cd04278756540d2628e8681ee36af9d29a`
  (`main` on 2026-12-18).
- **Used in:** `src/services/printer/commands.ts`, the payloads of the extended control (AP-42).
- **What was taken:** the printer's commands and payload fields as ha-bambulab sends them. These are facts about the
  printer's protocol; no function, structure or comment of ha-bambulab was copied, and the code around them is our
  own:
  - The air duct command (`AIRDUCT_SET_MODE_TEMPLATE` in `commands.py`, `AIRDUCT_MODES` in `const.py`): the command
    name `set_airduct`, the fields `modeId` and `submode` with `submode` -1, and the names of the mode ids (0
    cooling, 1 heating; not confirmed on the P2S, which the bridge says wherever it uses them).
  - The fan index of `M106` for the part cooling fan (`fan_percentage_to_gcode` in `utils.py`): `P1`, the speed as
    0–255. The bridge builds no other index.
  - The nozzle and bed temperatures as `M104 S<t>` and `M140 S<t>` (`set_temperature_to_gcode` in `utils.py`), plain
    G-code.
  - The fields `ams_id` and `slot_id` of `ams_change_filament` (`SWITCH_AMS_TEMPLATE` in `commands.py`).

```
MIT License

Copyright (c) 2023 ha-bambulab contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Consulted, nothing taken but facts

- **OpenBambuAPI** (https://github.com/Doridian/OpenBambuAPI, `mqtt.md`, GFDL-1.3): the printer's MQTT commands and
  report fields (`gcode_line`, the fields `target`, `curr_temp` and `tar_temp` of `ams_change_filament`, the fan
  report fields, and the empty external tray – `tray_type` and `tray_info_idx` "", temperatures "0" – behind the
  reset of the external holder). Facts only; no text of it is reproduced.
- **Bambu Studio** (https://github.com/bambulab/BambuStudio, AGPL-3.0; `src/slic3r/GUI/AMSMaterialsSetting.cpp` and
  `DeviceManager.cpp` on `master`, read on 2026-12-20): the values its "Reset" of a filament position sends in
  `ams_filament_setting` (`tray_info_idx`, `setting_id` and `tray_type` empty, `tray_color` `FFFFFF00`, both nozzle
  temperatures 0), used by the reset of the external holder (`EXTERNAL_RESET_SETTING` in
  `src/services/printer/commands.ts`). Protocol facts only: no code, structure or comment was copied.
- **ha-bambulab** (above): its `set_filament` service writes the external spool with `slot_id` 0, as the bridge does;
  it has no reset of its own. Nothing more taken.
