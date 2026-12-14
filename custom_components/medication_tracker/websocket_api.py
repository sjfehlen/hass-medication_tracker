"""Websocket API that feeds the Medication Tracker panel.

The panel subscribes once and receives a full snapshot (medications, today's
doses, adherence, as-needed limits, history) every time the coordinator
updates, instead of reverse-engineering entity IDs from entity states.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.util import dt as dt_util

from .const import DOMAIN, FREQUENCY_AS_NEEDED
from .coordinator import MedicationCoordinator
from .models import MedicationEntry
from .reminders import available_targets
from .schedule import (
    adherence_stats,
    prn_people,
    prn_status,
    recent_slots,
    todays_slots,
)

SIGNAL_UPDATED = f"{DOMAIN}_updated"
HISTORY_DAYS = 90


def _iso(value: date | datetime | None) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return dt_util.as_local(value).isoformat()
    return value.isoformat()


def _local_date(value: date | datetime | None) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return dt_util.as_local(value).date().isoformat()
    return value.isoformat()


def medication_payload(
    medication: MedicationEntry, now: datetime, people: list[str] | None = None
) -> dict[str, Any]:
    """Everything the panel shows for one medication.

    ``people`` are the person entity IDs to summarise as-needed use for.
    """
    data = medication.data
    stats_30 = adherence_stats(medication, now, days=30)
    stats_7 = adherence_stats(medication, now, days=7)
    history_cutoff = now - timedelta(days=HISTORY_DAYS)

    prn: dict[str, Any] | None = None
    if data.frequency == FREQUENCY_AS_NEEDED:
        prn = prn_status(medication, now)
        prn["next_allowed"] = _iso(prn["next_allowed"])
        prn["people"] = [
            {
                **person,
                "last_taken": _iso(person["last_taken"]),
                "next_allowed": _iso(person["next_allowed"]),
            }
            for person in prn_people(medication, now, people or [])
        ]

    days_remaining = medication.days_of_supply_remaining
    return {
        "id": medication.id,
        "name": data.name,
        "dosage": data.dosage,
        "frequency": data.frequency,
        "times": data.times,
        "interval_hours": data.interval_hours,
        "interval_days": data.interval_days,
        "start_date": _local_date(data.start_date),
        "end_date": _local_date(data.end_date),
        "notes": data.notes,
        "reminders_enabled": data.reminders_enabled,
        "person": data.person,
        "reminder_targets": data.reminder_targets,
        "low_supply_alerts": data.low_supply_alerts,
        "low_supply_targets": data.low_supply_targets,
        "max_doses_per_day": data.max_doses_per_day,
        "min_hours_between": data.min_hours_between,
        "status": medication.current_status,
        "next_due": _iso(medication.next_due),
        "last_taken": _iso(medication.last_taken),
        "supply": {
            "enabled": data.supply_tracking_enabled,
            "current": data.current_supply,
            "pills_per_dose": data.pills_per_dose,
            "threshold_days": data.refill_reminder_threshold,
            "days_remaining": (
                round(days_remaining, 1) if days_remaining is not None else None
            ),
            "estimated_refill_date": _iso(medication.estimated_refill_date),
            "last_refill_date": _local_date(data.last_refill_date),
            "low": medication.is_low_supply,
            "show_on_calendar": data.show_refill_on_calendar,
        },
        "prn": prn,
        "today": [slot.as_dict() for slot in todays_slots(medication, now)],
        # Every slot of the 30-day grid, so missed doses can be logged afterwards
        "slots": recent_slots(medication, now, days=30),
        "stats": {
            "rate_7d": stats_7["rate"],
            "rate_30d": stats_30["rate"],
            "streak": stats_30["streak"],
            "taken_30d": stats_30["taken"],
            "skipped_30d": stats_30["skipped"],
            "missed_30d": stats_30["missed"],
            "daily": stats_30["daily"],
        },
        "history": [
            {
                "timestamp": record.timestamp.isoformat(),
                "taken": record.taken,
                "notes": record.notes,
                "taken_by": record.taken_by,
            }
            for record in reversed(medication.dose_history)
            if record.timestamp >= history_cutoff
        ],
    }


def _coordinator(hass: HomeAssistant) -> MedicationCoordinator | None:
    for value in hass.data.get(DOMAIN, {}).values():
        if isinstance(value, MedicationCoordinator):
            return value
    return None


def _people(hass: HomeAssistant) -> list[dict[str, Any]]:
    """Home Assistant's person entities, by name."""
    return sorted(
        (
            {
                "entity_id": state.entity_id,
                "name": state.attributes.get("friendly_name") or state.entity_id,
                "user_id": state.attributes.get("user_id"),
                "picture": state.attributes.get("entity_picture"),
            }
            for state in hass.states.async_all("person")
        ),
        key=lambda person: person["name"].lower(),
    )


def build_snapshot(hass: HomeAssistant, user_id: str | None = None) -> dict[str, Any]:
    """The full panel state; ``me`` is the person linked to ``user_id``."""
    coordinator = _coordinator(hass)
    now = dt_util.now()
    if coordinator is None or not coordinator.data:
        return {"loaded": False, "now": now.isoformat(), "medications": []}

    medications = sorted(
        coordinator.data.get("medications", {}).values(),
        key=lambda medication: medication.data.name.lower(),
    )
    reminders = getattr(coordinator, "reminders", None)
    people = _people(hass)
    person_ids = [person["entity_id"] for person in people]
    me = next(
        (p["entity_id"] for p in people if user_id and p["user_id"] == user_id), None
    )
    return {
        "loaded": True,
        "now": now.isoformat(),
        "people": [
            {key: p[key] for key in ("entity_id", "name", "picture")} for p in people
        ],
        "me": me,
        "reminders": {
            "enabled": bool(reminders and reminders.enabled),
            "targets": list(reminders.targets) if reminders else [],
            # Notify services a medication can pick for its own reminders/alerts
            "available": available_targets(hass),
            "low_supply_default": bool(reminders.notify_low_supply) if reminders else True,
            "config_entry_id": coordinator.config_entry.entry_id,
        },
        "medications": [medication_payload(m, now, person_ids) for m in medications],
    }


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/subscribe"})
@callback
def ws_subscribe(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Send a snapshot now and after every update."""

    @callback
    def forward() -> None:
        connection.send_message(
            websocket_api.event_message(
                msg["id"],
                build_snapshot(hass, connection.user.id if connection.user else None),
            )
        )

    connection.subscriptions[msg["id"]] = async_dispatcher_connect(
        hass, SIGNAL_UPDATED, forward
    )
    connection.send_result(msg["id"])
    forward()


@callback
def async_register_websocket(hass: HomeAssistant) -> None:
    """Register the panel's websocket commands."""
    websocket_api.async_register_command(hass, ws_subscribe)
