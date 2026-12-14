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


async def test_assign_medication_to_person(hass: HomeAssistant, hass_ws_client) -> None:
    """A medication can belong to one person; clearing it makes it shared again."""
    import voluptuous as vol

    hass.states.async_set("person.kenzi", "home", {"friendly_name": "Kenzi"})
    client = await hass_ws_client(hass)
    await _setup(hass)
    med_id = await _add(hass, name="Allergy", person="person.kenzi")
    shared_id = await _add(hass, name="Vitamin D")
    coordinator = _coordinator(hass)
    assert coordinator.get_medication(med_id).data.person == "person.kenzi"
    assert coordinator.get_medication(shared_id).data.person is None

    status = next(
        state
        for state in hass.states.async_all("sensor")
        if state.attributes.get("medication_id") == med_id
    )
    assert status.attributes["person"] == "person.kenzi"

    await client.send_json({"id": 1, "type": f"{DOMAIN}/subscribe"})
    assert (await client.receive_json())["success"]
    snapshot = (await client.receive_json())["event"]
    owners = {m["name"]: m["person"] for m in snapshot["medications"]}
    assert owners == {"Allergy": "person.kenzi", "Vitamin D": None}

    # Updating other fields keeps the owner
    await hass.services.async_call(
        DOMAIN, "update_medication", {"medication_id": med_id, "dosage": "5 mg"}, blocking=True
    )
    assert coordinator.get_medication(med_id).data.person == "person.kenzi"

    await hass.services.async_call(
        DOMAIN, "update_medication", {"medication_id": med_id, "person": ""}, blocking=True
    )
    assert coordinator.get_medication(med_id).data.person is None

    with pytest.raises(vol.Invalid):
        await hass.services.async_call(
            DOMAIN,
            "update_medication",
            {"medication_id": med_id, "person": "light.kitchen"},
            blocking=True,
        )


async def test_reminder_phones_per_medication(hass: HomeAssistant, freezer) -> None:
    """A medication with its own phones reminds only those; others use the defaults."""
    tz = dt_util.get_default_time_zone()
    freezer.move_to(dt_util.as_utc(datetime(2026, 3, 3, 7, 0, tzinfo=tz)))
    mine = async_mock_service(hass, "notify", "mobile_app_sam")
    kenzi = async_mock_service(hass, "notify", "mobile_app_kenzi")
    await _setup(hass, {"notify_targets": ["mobile_app_sam"]})
    own_id = await _add(hass, name="Allergy", reminder_targets=["notify.mobile_app_kenzi"])
    await _add(hass, name="Vitamin D")
    assert _coordinator(hass).get_medication(own_id).data.reminder_targets == ["mobile_app_kenzi"]

    freezer.move_to(dt_util.as_utc(datetime(2026, 3, 3, 8, 1, tzinfo=tz)))
    await _coordinator(hass).async_refresh()
    await hass.async_block_till_done()
    assert [c.data["title"] for c in kenzi] == ["💊 Time for Allergy"]
    assert [c.data["title"] for c in mine] == ["💊 Time for Vitamin D"]

    # Taking it clears the notification on the phone it went to
    await hass.services.async_call(DOMAIN, "take_medication", {"medication_id": own_id}, blocking=True)
    await hass.async_block_till_done()
    assert kenzi[-1].data["message"] == "clear_notification"
    assert all(c.data.get("message") != "clear_notification" for c in mine)


async def test_own_phones_work_without_defaults(hass: HomeAssistant, freezer) -> None:
    tz = dt_util.get_default_time_zone()
    freezer.move_to(dt_util.as_utc(datetime(2026, 3, 3, 7, 0, tzinfo=tz)))
    kenzi = async_mock_service(hass, "notify", "mobile_app_kenzi")
    await _setup(hass)
    await _add(hass, name="Allergy", reminder_targets=["mobile_app_kenzi"])
    await _add(hass, name="Vitamin D")
    assert _coordinator(hass).reminders.enabled

    freezer.move_to(dt_util.as_utc(datetime(2026, 3, 3, 8, 1, tzinfo=tz)))
    await _coordinator(hass).async_refresh()
    await hass.async_block_till_done()
    assert [c.data["title"] for c in kenzi] == ["💊 Time for Allergy"]


async def test_low_stock_alerts_per_medication(hass: HomeAssistant, freezer) -> None:
    """Low-stock alerts follow each medication's own switch and phones."""
    tz = dt_util.get_default_time_zone()
    freezer.move_to(dt_util.as_utc(datetime(2026, 3, 3, 9, 0, tzinfo=tz)))
    mine = async_mock_service(hass, "notify", "mobile_app_sam")
    kenzi = async_mock_service(hass, "notify", "mobile_app_kenzi")
    # Alerts off by default: only medications that turn them on alert
    await _setup(hass, {"notify_targets": ["mobile_app_sam"], "notify_low_supply": False})
    supply = {
        "supply_tracking_enabled": True,
        "current_supply": 8,
        "pills_per_dose": 1,
        "refill_reminder_threshold": 7,
    }
    on_id = await _add(
        hass, name="Allergy", low_supply_alerts=True, low_supply_targets=["mobile_app_kenzi"], **supply
    )
    default_id = await _add(hass, name="Vitamin D", **supply)
    off_id = await _add(hass, name="Iron", low_supply_alerts=False, **supply)

    for med_id in (on_id, default_id, off_id):
        await hass.services.async_call(DOMAIN, "take_medication", {"medication_id": med_id}, blocking=True)
    await hass.async_block_till_done()
    coordinator = _coordinator(hass)
    assert all(coordinator.get_medication(m).is_low_supply for m in (on_id, default_id, off_id))

    assert [c.data["title"] for c in kenzi] == ["💊 Refill Allergy"]
    assert not [c for c in mine if c.data.get("title", "").startswith("💊 Refill")]

    # Turning a medication's alerts off later sticks; leaving fields out keeps them
    await hass.services.async_call(
        DOMAIN, "update_medication", {"medication_id": on_id, "dosage": "2 mg"}, blocking=True
    )
    data = coordinator.get_medication(on_id).data
    assert data.low_supply_alerts is True and data.low_supply_targets == ["mobile_app_kenzi"]
