"""End-to-end tests in a running Home Assistant (services, panel feed, reminders)."""

from __future__ import annotations

from datetime import datetime
from unittest.mock import patch

import pytest
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_mock_service,
)

from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.util import dt as dt_util

DOMAIN = "medication_tracker"


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(enable_custom_integrations):
    """Load integrations from custom_components/."""
    yield


@pytest.fixture(autouse=True)
def no_panel():
    """The sidebar panel needs the frontend, which these tests don't load."""
    import custom_components.medication_tracker  # noqa: F401

    with patch(
        "custom_components.medication_tracker.async_register_panel"
    ), patch("custom_components.medication_tracker.async_unregister_panel"):
        yield


async def _setup(hass: HomeAssistant, options: dict | None = None) -> MockConfigEntry:
    entry = MockConfigEntry(domain=DOMAIN, title="Medication Tracker", options=options or {})
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


def _coordinator(hass: HomeAssistant):
    return next(iter(hass.data[DOMAIN].values()))


async def _add(hass: HomeAssistant, **fields) -> str:
    data = {"name": "Aspirin", "dosage": "100 mg", "frequency": "daily", "times": ["08:00"]}
    data.update(fields)
    await hass.services.async_call(DOMAIN, "add_medication", data, blocking=True)
    await hass.async_block_till_done()
    meds = _coordinator(hass).get_all_medications()
    return next(m.id for m in meds.values() if m.data.name == data["name"])


async def test_panel_feed_and_services(hass: HomeAssistant, hass_ws_client, freezer) -> None:
    client = await hass_ws_client(hass)  # authenticate before freezing time
    freezer.move_to(dt_util.as_utc(datetime(2026, 3, 3, 9, 0, tzinfo=dt_util.get_default_time_zone())))
    await _setup(hass)
    med_id = await _add(hass)

    await client.send_json({"id": 1, "type": f"{DOMAIN}/subscribe"})
    assert (await client.receive_json())["success"]
    snapshot = (await client.receive_json())["event"]
    assert snapshot["loaded"] is True
    med = snapshot["medications"][0]
    assert med["id"] == med_id
    assert [s["status"] for s in med["today"]] == ["due"]

    await hass.services.async_call(
        DOMAIN, "take_medication", {"medication_id": med_id}, blocking=True
    )
    await hass.async_block_till_done()
    event = (await client.receive_json())["event"]
    while event["medications"][0]["today"][0]["status"] != "taken":
        event = (await client.receive_json())["event"]
    assert event["medications"][0]["history"][0]["taken"] is True


async def test_new_fields_and_clearing_end_date(hass: HomeAssistant) -> None:
    await _setup(hass)
    med_id = await _add(
        hass,
        name="Ibuprofen",
        frequency="as_needed",
        times=[],
        max_doses_per_day=4,
        min_hours_between=6,
        end_date="2026-12-31",
    )
    med = _coordinator(hass).get_medication(med_id)
    assert med.data.max_doses_per_day == 4
    assert med.data.end_date is not None

    await hass.services.async_call(
        DOMAIN,
        "update_medication",
        {"medication_id": med_id, "end_date": "", "max_doses_per_day": 0},
        blocking=True,
    )
    assert med.data.end_date is None
    assert med.data.max_doses_per_day is None
    assert med.data.min_hours_between == 6


async def test_interval_needs_interval(hass: HomeAssistant) -> None:
    from homeassistant.exceptions import ServiceValidationError

    await _setup(hass)
    with pytest.raises(ServiceValidationError):
        await hass.services.async_call(
            DOMAIN,
            "add_medication",
            {"name": "X", "dosage": "1", "frequency": "every_n_hours", "times": ["08:00"]},
            blocking=True,
        )


async def test_reminder_take_button_and_clear(hass: HomeAssistant, freezer) -> None:
    tz = dt_util.get_default_time_zone()
    freezer.move_to(dt_util.as_utc(datetime(2026, 3, 3, 7, 0, tzinfo=tz)))
    calls = async_mock_service(hass, "notify", "mobile_app_phone")
    await _setup(hass, {"notify_targets": ["mobile_app_phone"], "repeat_minutes": 30})
    med_id = await _add(hass)
    assert calls == []

    freezer.move_to(dt_util.as_utc(datetime(2026, 3, 3, 8, 1, tzinfo=tz)))
    await _coordinator(hass).async_refresh()
    await hass.async_block_till_done()
    assert len(calls) == 1
    actions = [a["action"] for a in calls[0].data["data"]["actions"]]
    assert actions == [f"MEDTRACK_TAKE_{med_id}", f"MEDTRACK_SKIP_{med_id}", f"MEDTRACK_SNOOZE_{med_id}"]

    hass.bus.async_fire("mobile_app_notification_action", {"action": f"MEDTRACK_TAKE_{med_id}"})
    await hass.async_block_till_done()
    assert _coordinator(hass).get_medication(med_id).last_taken is not None
    assert calls[-1].data["message"] == "clear_notification"


async def test_options_flow(hass: HomeAssistant) -> None:
    entry = await _setup(hass)
    async_mock_service(hass, "notify", "mobile_app_phone")
    result = await hass.config_entries.options.async_init(entry.entry_id)
    assert result["type"] is FlowResultType.FORM
    result = await hass.config_entries.options.async_configure(
        result["flow_id"],
        {"notify_targets": ["mobile_app_phone"], "repeat_minutes": 15, "snooze_minutes": 10, "notify_low_supply": False},
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    await hass.async_block_till_done()
    assert entry.options["notify_targets"] == ["mobile_app_phone"]
    assert _coordinator(hass).reminders.enabled


async def test_taken_by_and_people_in_panel_feed(
    hass: HomeAssistant, hass_ws_client, hass_admin_user, freezer
) -> None:
    """As-needed doses record who took them; the panel gets people and per-person limits."""
    hass.states.async_set(
        "person.sam", "home", {"friendly_name": "Sam", "user_id": hass_admin_user.id}
    )
    hass.states.async_set("person.kenzi", "home", {"friendly_name": "Kenzi"})
    client = await hass_ws_client(hass)
    freezer.move_to(dt_util.as_utc(datetime(2026, 3, 3, 9, 0, tzinfo=dt_util.get_default_time_zone())))
    await _setup(hass)
    med_id = await _add(
        hass, name="Cold", frequency="as_needed", times=[], min_hours_between=4
    )

    await hass.services.async_call(
        DOMAIN,
        "take_medication",
        {"medication_id": med_id, "taken_by": "person.kenzi"},
        blocking=True,
    )
    await hass.async_block_till_done()
    assert _coordinator(hass).get_medication(med_id).dose_history[-1].taken_by == "person.kenzi"

    await client.send_json({"id": 1, "type": f"{DOMAIN}/subscribe"})
    assert (await client.receive_json())["success"]
    snapshot = (await client.receive_json())["event"]
    assert snapshot["me"] == "person.sam"
    assert {p["entity_id"]: p["name"] for p in snapshot["people"]} == {
        "person.sam": "Sam",
        "person.kenzi": "Kenzi",
    }
    med = snapshot["medications"][0]
    assert med["history"][0]["taken_by"] == "person.kenzi"
    people = {p["person"]: p for p in med["prn"]["people"]}
    assert people["person.kenzi"]["can_take"] is False
    assert people["person.kenzi"]["taken_24h"] == 1
    assert people["person.sam"]["can_take"] is True


async def test_taken_by_must_be_a_person(hass: HomeAssistant) -> None:
    import voluptuous as vol

    await _setup(hass)
    med_id = await _add(hass, name="Cold", frequency="as_needed", times=[])
    with pytest.raises(vol.Invalid):
        await hass.services.async_call(
            DOMAIN,
            "take_medication",
            {"medication_id": med_id, "taken_by": "light.kitchen"},
            blocking=True,
        )


async def test_panel_feed_lists_recent_slots(hass: HomeAssistant, hass_ws_client, freezer) -> None:
    """The 30-day grid can open any day and log its missed doses at their scheduled time."""
    client = await hass_ws_client(hass)
    tz = dt_util.get_default_time_zone()
    freezer.move_to(dt_util.as_utc(datetime(2026, 3, 1, 7, 0, tzinfo=tz)))
    await _setup(hass)
    med_id = await _add(hass, start_date="2026-03-01")
    freezer.move_to(dt_util.as_utc(datetime(2026, 3, 3, 12, 0, tzinfo=tz)))

    missed = datetime(2026, 3, 2, 8, 0, tzinfo=tz)
    await hass.services.async_call(
        DOMAIN,
        "take_medication",
        {"medication_id": med_id, "datetime": missed.isoformat()},
        blocking=True,
    )
    await hass.async_block_till_done()

    await client.send_json({"id": 1, "type": f"{DOMAIN}/subscribe"})
    assert (await client.receive_json())["success"]
    med = (await client.receive_json())["event"]["medications"][0]
    by_time = {s["scheduled"]: s["status"] for s in med["slots"]}
    assert by_time[datetime(2026, 3, 1, 8, 0, tzinfo=tz).isoformat()] == "missed"
    assert by_time[missed.isoformat()] == "taken"
    assert by_time[datetime(2026, 3, 3, 8, 0, tzinfo=tz).isoformat()] == "overdue"
