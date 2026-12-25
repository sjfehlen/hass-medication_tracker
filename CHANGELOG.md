v1.8.0
- BUGFIX: The browser or Android back gesture now moves back inside the panel (closing a dialog first) instead of jumping to another Home Assistant page. A back arrow shows in the header away from Today
- The panel returns to Today after 5 minutes without use, unless a form has unsaved changes. Within 5 minutes it reopens on the last view
- On phones the Today / Medications / Insights tabs sit at the bottom
- BUGFIX: The toast message was squeezed into half the screen width on phones
- Larger touch targets on phones; the 30-day strip wraps into two rows; the header uses Home Assistant's menu button

v1.7.0
- FEATURE: Assign a medication to a person (or leave it shared) from the editor's new "For" field, or with the person field on add_medication / update_medication
- FEATURE: Person filter in the panel (Everyone or one person), defaulting to the person linked to the logged-in user. Shared medications always show
- FEATURE: An assigned medication shows its person's name when viewing everyone; an assigned as-needed medication is logged for its person without asking
- The status sensor gains a person attribute for assigned medications
- FEATURE: Each medication can pick its own phones for dose reminders, e.g. Alex's medications remind only Alex's phone. No phones picked uses the default phones from Configure
- FEATURE: Low-stock alerts can be turned on or off per medication, with their own phones. The Configure option is now the default for medications that haven't chosen
- Reminders now work for medications with their own phones even when no default phones are set

v1.6.0
- FEATURE: Log missed doses afterwards: tap any day in the Insights 30-day strip to mark its missed doses as taken or skipped at their scheduled time
- FEATURE: Track who took an as-needed medication. The panel picks from your Home Assistant people (defaulting to whoever is logged in), and take_medication accepts an optional taken_by person
- FEATURE: As-needed limits now apply per person, so one person's dose doesn't block someone else. Doses with no person recorded still count for everyone
- FEATURE: Insights show each person's as-needed use over 24 hours, 7 days and 30 days, and their last dose
- BUGFIX: Undo after logging a dose for an earlier time now removes that dose, not the newest one

v1.5.0
- FEATURE: Redesigned panel with Today, Medications and Insights tabs, live updates, dark mode and a phone layout
- FEATURE: Phone reminders with Take / Skip / Snooze buttons, repeats, and automatic clearing (set up under Configure)
- FEATURE: New schedules: every N hours and every N days
- FEATURE: As-needed limits: max doses per 24 hours and minimum hours between doses
- FEATURE: Adherence stats: 7/30-day adherence, missed doses and streaks (also added as adherence sensor attributes)
- FEATURE: Missed doses now appear on the calendar
- FEATURE: Per-medication reminder toggle; end dates can now be cleared
- BUGFIX: Backfilled doses were stored out of order, which could give the wrong "last taken" time and status
- BUGFIX: The delete_dose service is now removed when the integration unloads
- Panel script URL now includes the version, so browsers load the new panel after updating

v1.4.2
- BUGFIX: Fixed incorrect "taken" status for not_due medications (regression of bug fixed in 1.3.0)
- BUGFIX: Implemented correct logic for weekly and monthly medications. Before they were basically unusable as I battled bugs with daily meds like crazy.
- NOTE: Unit tests on model.py are now being used to validate changes to the codebase before pushing a release so we should see less regressions.

v1.4.1
- BUGFIX: Fixed bug introduced in v1.3.1 where dose taken in overdue state was not triggering status sensor to change to "taken" status

v1.4.0
- FEATURE: Added dose history calendar to track taken and skipped doses (does not record "missed" doses)

v1.3.1
- BUGFIX: Fixed incorrect next_due calculation for missed medications (due/overdue) when reloading integration or modifying medication

v1.3.0
- FEATURE: Now emits events. See EVENTS.md
- BUGFIX: Resolved medications showing as "Taken" even though they aren't yet due for the day.
- BUGFIX: Resolved an issue where modifying the dose time of a medication would not trigger a recalculation of next_due which resulted in inconsistent sensor states.
- BUGFIX: Weekly/Monthly Next Due Calculation: Updated the _calculate_weekly_next_due and _calculate_monthly_next_due methods in models.py to use the dynamic self.last_taken property instead of the cached self._last_taken value, ensuring correct calculations after Home Assistant reloads.
- BUGFIX: Panel Date Field Population: Added the _formatDateForInput helper method in the JavaScript panel to properly convert date/datetime values from the backend into the YYYY-MM-DD format expected by HTML date input fields.
- Coordinator.py Lint Fixes
  - Import compliance: Changed device registry import from direct function import to namespace import
    - from homeassistant.helpers.device_registry import async_get as async_get_device_registry → from homeassistant.helpers import device_registry as dr
    - Updated function calls from async_get_device_registry(self.hass) to dr.async_get(self.hass)
    - Resolves Pylint W7425 (hass-helper-namespace-import)
  - Type annotations: Added proper type specifications to Callable types
  - Callable → Callable[..., Any] for _entity_creation_callbacks and register_entity_creation_callback
  - Code structure: Removed unnecessary else clause after raise statement in _async_update_data

  - Eliminates unreachable code after exception handling
  - Performance optimization: Changed list to set for membership testing
    - ["sensor", "binary_sensor", "button"] → {"sensor", "binary_sensor", "button"}
    - Improves lookup performance from O(n) to O(1)
  - Code formatting: Removed trailing whitespace from blank lines
    - Complies with PEP 8 formatting standards

v1.2.4
- Fixed bug introduced with v1.2.3 which marked all taken medication as overdue.

v1.2.3
- Fixed "skipped" state not properly taking effect immediately
- Fixed UI panel delays. Now responds to HASS Websocket updates instead of polling.

v1.2.2
- Fixed timezone handling with `Start Date` and `End Date`

v1.2.1
- Added optional datetime parameter to take/skip service calls to accurately record dose time if recording happens in the future after taking a medication.

- Known Bugs:
    - "Taking" or "Skipping" a medication in the past - prior to your most recent dose - will set your most recent dose to that past time due to the ordering in local storage. This will be addressed in a future release by sorting JSON objects first before processing.

v1.2.0
- Use UUID's as medication ID's to avoid sensor re-use on delete/add of new medications

v1.1.0
- Fixed a bug where reloading the integration would not reregister services effectively breaking it until a HASS restart
- Fixed a bug where removing and re-adding the integration would not reregister the UI panel
- Fixed a bug which would allow multiple instances of this integration to be configured
- Some UI changes in the panel to fix hover colors

v1.0.0
- Initial release