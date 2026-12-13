"""Tests for reminder planning (when to notify, repeat, snooze and clear)."""

from __future__ import annotations

from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from homeassistant.util import dt as dt_util

from medication_tracker.const import FREQUENCY_AS_NEEDED, FREQUENCY_DAILY
from medication_tracker.models import MedicationData, MedicationEntry
from medication_tracker.reminders import MAX_REPEATS, ReminderPlanner

TZ = ZoneInfo("America/Chicago")
REPEAT = timedelta(minutes=30)


@pytest.fixture(autouse=True)
def local_timezone():
    original = dt_util.get_default_time_zone()
    dt_util.set_default_time_zone(TZ)
    yield
    dt_util.set_default_time_zone(original)


def at(h: int, mi: int = 0, d: int = 3) -> datetime:
    return datetime(2026, 3, d, h, mi, tzinfo=TZ)


def med(
    med_id: str = "a", frequency: str = FREQUENCY_DAILY, **kwargs
) -> MedicationEntry:
    data = MedicationData(
        name=med_id.upper(),
        dosage="1",
        frequency=frequency,
        times=["08:00"],
        start_date=dt_util.start_of_local_day(date(2026, 3, 1)),
        **kwargs,
    )
    return MedicationEntry(med_id, data)


def sent_ids(plan) -> list[str]:
    return [entry.id for entry, _slot in plan.send]


def test_nothing_before_due() -> None:
    planner = ReminderPlanner()
    plan = planner.plan([med()], at(7, 59), REPEAT)
    assert plan.send == [] and plan.clear == []


def test_sends_once_then_repeats() -> None:
    planner = ReminderPlanner()
    medication = med()
    assert sent_ids(planner.plan([medication], at(8, 0), REPEAT)) == ["a"]
    assert sent_ids(planner.plan([medication], at(8, 20), REPEAT)) == []
    assert sent_ids(planner.plan([medication], at(8, 31), REPEAT)) == ["a"]


def test_no_repeat_when_disabled() -> None:
    planner = ReminderPlanner()
    medication = med()
    planner.plan([medication], at(8, 0), None)
    assert sent_ids(planner.plan([medication], at(10, 0), None)) == []


def test_repeats_are_capped() -> None:
    planner = ReminderPlanner()
    medication = med()
    sends = 0
    for minute in range(0, 600, 31):
        sends += len(planner.plan([medication], at(8) + timedelta(minutes=minute), REPEAT).send)
    assert sends == 1 + MAX_REPEATS


def test_clears_after_taken() -> None:
    planner = ReminderPlanner()
    medication = med()
    planner.plan([medication], at(8, 0), REPEAT)
    medication.record_dose_taken(at(8, 5))
    plan = planner.plan([medication], at(8, 6), REPEAT)
    assert plan.send == []
    assert plan.clear == ["a"]
    # Only cleared once
    assert planner.plan([medication], at(8, 7), REPEAT).clear == []


def test_snooze_delays_then_resends() -> None:
    planner = ReminderPlanner()
    medication = med()
    planner.plan([medication], at(8, 0), REPEAT)
    planner.snooze("a", at(8, 1) + timedelta(minutes=15))
    assert sent_ids(planner.plan([medication], at(8, 10), REPEAT)) == []
    assert sent_ids(planner.plan([medication], at(8, 16), REPEAT)) == ["a"]


def test_per_medication_opt_out_and_as_needed() -> None:
    planner = ReminderPlanner()
    plan = planner.plan(
        [med("a", reminders_enabled=False), med("b", FREQUENCY_AS_NEEDED)],
        at(9, 0),
        REPEAT,
    )
    assert plan.send == []


def test_next_slot_is_a_new_reminder() -> None:
    planner = ReminderPlanner()
    medication = med()
    medication.data.times = ["08:00", "12:00"]
    planner.plan([medication], at(8, 0), None)
    medication.record_dose_taken(at(8, 2))
    planner.plan([medication], at(8, 3), None)
    plan = planner.plan([medication], at(12, 0), None)
    assert [slot.scheduled for _m, slot in plan.send] == [at(12, 0)]
