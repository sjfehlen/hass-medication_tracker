"""Tests for slot-based scheduling, adherence stats and as-needed limits."""

from __future__ import annotations

from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from homeassistant.util import dt as dt_util

from medication_tracker.const import (
    FREQUENCY_AS_NEEDED,
    FREQUENCY_DAILY,
    FREQUENCY_EVERY_N_DAYS,
    FREQUENCY_EVERY_N_HOURS,
    FREQUENCY_MONTHLY,
    FREQUENCY_WEEKLY,
    STATE_DUE,
    STATE_NOT_DUE,
    STATE_OVERDUE,
    STATE_TAKEN,
)
from medication_tracker.models import DoseRecord, MedicationData, MedicationEntry
from medication_tracker.schedule import (
    SLOT_DUE,
    SLOT_MISSED,
    SLOT_OVERDUE,
    SLOT_SKIPPED,
    SLOT_TAKEN,
    SLOT_UPCOMING,
    adherence_stats,
    prn_people,
    prn_status,
    recent_slots,
    slot_outcomes,
    todays_slots,
)

TZ = ZoneInfo("America/Chicago")


@pytest.fixture(autouse=True)
def local_timezone():
    """Run every test in a non-UTC time zone."""
    original = dt_util.get_default_time_zone()
    dt_util.set_default_time_zone(TZ)
    yield
    dt_util.set_default_time_zone(original)


def at(y: int, m: int, d: int, h: int = 0, mi: int = 0) -> datetime:
    """Local datetime."""
    return datetime(y, m, d, h, mi, tzinfo=TZ)


def make(
    frequency: str = FREQUENCY_DAILY,
    times: list[str] | None = None,
    start: date | None = date(2026, 3, 2),
    **kwargs,
) -> MedicationEntry:
    """Build a medication starting on Monday 2026-03-02."""
    data = MedicationData(
        name="Test",
        dosage="1 pill",
        frequency=frequency,
        times=times if times is not None else ["09:00"],
        start_date=dt_util.start_of_local_day(start) if start else None,
        **kwargs,
    )
    return MedicationEntry("med", data)


def add(
    med: MedicationEntry, when: datetime, taken: bool = True, by: str | None = None
) -> None:
    """Append a dose record without running the legacy status logic."""
    med.dose_history.append(DoseRecord(timestamp=when, taken=taken, taken_by=by))
    med.dose_history.sort(key=lambda r: r.timestamp)


def statuses(slots) -> list[tuple[str, str]]:
    """(HH:MM, status) pairs for compact assertions."""
    return [(s.scheduled.strftime("%H:%M"), s.status) for s in slots]


class TestDailySlots:
    """Daily medications with one or more times."""

    def test_taken_and_upcoming(self) -> None:
        med = make(times=["08:00", "20:00"])
        add(med, at(2026, 3, 3, 8, 5))
        slots = todays_slots(med, at(2026, 3, 3, 10))
        assert statuses(slots) == [("08:00", SLOT_TAKEN), ("20:00", SLOT_UPCOMING)]
        assert slots[0].record.timestamp == at(2026, 3, 3, 8, 5)

    def test_dose_matches_nearest_slot(self) -> None:
        """A late evening dose fills the evening slot, not the missed morning."""
        med = make(times=["08:00", "20:00"])
        add(med, at(2026, 3, 3, 20, 5))
        slots = todays_slots(med, at(2026, 3, 3, 20, 30))
        assert statuses(slots) == [("08:00", SLOT_OVERDUE), ("20:00", SLOT_TAKEN)]

    def test_due_within_grace_then_overdue(self) -> None:
        med = make(times=["08:00"])
        assert statuses(todays_slots(med, at(2026, 3, 3, 9))) == [("08:00", SLOT_DUE)]
        assert statuses(todays_slots(med, at(2026, 3, 3, 10, 30))) == [
            ("08:00", SLOT_OVERDUE)
        ]

    def test_skipped(self) -> None:
        med = make(times=["08:00"])
        add(med, at(2026, 3, 3, 8, 1), taken=False)
        assert statuses(todays_slots(med, at(2026, 3, 3, 9))) == [
            ("08:00", SLOT_SKIPPED)
        ]

    def test_previous_day_unhandled_is_missed(self) -> None:
        med = make(times=["08:00"])
        slots = slot_outcomes(med, at(2026, 3, 2), at(2026, 3, 4), at(2026, 3, 3, 12))
        assert [s.status for s in slots] == [SLOT_MISSED, SLOT_OVERDUE]

    def test_no_slots_before_start_or_after_end(self) -> None:
        med = make(times=["08:00"], start=date(2026, 3, 3))
        med.data.end_date = dt_util.start_of_local_day(date(2026, 3, 4)) + timedelta(
            days=1, microseconds=-1
        )
        slots = slot_outcomes(med, at(2026, 3, 1), at(2026, 3, 8), at(2026, 3, 8))
        assert [s.scheduled.date() for s in slots] == [date(2026, 3, 3), date(2026, 3, 4)]


class TestIntervalSlots:
    """Every N hours and every N days."""

    def test_every_6_hours_crosses_midnight(self) -> None:
        med = make(FREQUENCY_EVERY_N_HOURS, ["08:00"], interval_hours=6)
        slots = todays_slots(med, at(2026, 3, 3, 1))
        assert [s.scheduled.strftime("%H:%M") for s in slots] == [
            "02:00",
            "08:00",
            "14:00",
            "20:00",
        ]

    def test_every_n_hours_older_slot_becomes_missed(self) -> None:
        med = make(FREQUENCY_EVERY_N_HOURS, ["08:00"], interval_hours=6)
        slots = todays_slots(med, at(2026, 3, 2, 15))
        assert statuses(slots) == [
            ("08:00", SLOT_MISSED),
            ("14:00", SLOT_DUE),
            ("20:00", SLOT_UPCOMING),
        ]

    def test_every_2_days(self) -> None:
        med = make(FREQUENCY_EVERY_N_DAYS, ["09:00"], interval_days=2)
        assert todays_slots(med, at(2026, 3, 3, 12)) == []
        assert statuses(todays_slots(med, at(2026, 3, 4, 8))) == [
            ("09:00", SLOT_UPCOMING)
        ]


class TestWeeklyMonthlySlots:
    """Weekly and monthly slots are anchored to the start date."""

    def test_weekly_late_dose_still_counts(self) -> None:
        med = make(FREQUENCY_WEEKLY, ["09:00"])
        add(med, at(2026, 3, 3, 18))  # a day late
        slots = slot_outcomes(med, at(2026, 3, 1), at(2026, 3, 15), at(2026, 3, 14))
        assert [(s.scheduled.date(), s.status) for s in slots] == [
            (date(2026, 3, 2), SLOT_TAKEN),
            (date(2026, 3, 9), SLOT_MISSED),
        ]

    def test_weekly_today_follows_status_sensor(self) -> None:
        """Today's view uses the same next_due the status sensor reports."""
        med = make(FREQUENCY_WEEKLY, ["09:00"])
        med.record_dose_taken(at(2026, 3, 3, 18))  # late; next due is Tue 3/10
        med.update_status(at(2026, 3, 9, 10))
        assert todays_slots(med, at(2026, 3, 9, 10)) == []
        med.update_status(at(2026, 3, 10, 9, 30))
        assert statuses(todays_slots(med, at(2026, 3, 10, 9, 30))) == [
            ("09:00", SLOT_DUE)
        ]

    def test_monthly_clamps_to_month_end(self) -> None:
        med = make(FREQUENCY_MONTHLY, ["09:00"], start=date(2026, 1, 31))
        slots = slot_outcomes(med, at(2026, 1, 1), at(2026, 4, 1), at(2026, 4, 1))
        assert [s.scheduled.date() for s in slots] == [
            date(2026, 1, 31),
            date(2026, 2, 28),
            date(2026, 3, 31),
        ]


class TestAdherenceStats:
    """Schedule-based adherence."""

    def test_rate_counts_and_streak(self) -> None:
        med = make(times=["09:00"])
        add(med, at(2026, 3, 2, 9))
        add(med, at(2026, 3, 3, 9))
        add(med, at(2026, 3, 4, 9), taken=False)
        add(med, at(2026, 3, 6, 9, 10))
        stats = adherence_stats(med, at(2026, 3, 6, 10), days=7)
        assert (stats["taken"], stats["skipped"], stats["missed"]) == (3, 1, 1)
        assert stats["rate"] == 60.0
        assert stats["streak"] == 1
        assert len(stats["daily"]) == 7
        assert stats["daily"][-1] == {
            "date": "2026-03-06",
            "expected": 1,
            "taken": 1,
            "skipped": 0,
            "missed": 0,
        }

    def test_pending_dose_not_counted(self) -> None:
        med = make(times=["09:00"])
        stats = adherence_stats(med, at(2026, 3, 2, 8, 30), days=7)
        assert stats["rate"] is None
        assert stats["missed"] == 0

    def test_as_needed_has_no_rate(self) -> None:
        med = make(FREQUENCY_AS_NEEDED, [])
        add(med, at(2026, 3, 3, 9))
        add(med, at(2026, 3, 3, 15))
        stats = adherence_stats(med, at(2026, 3, 4, 10), days=7)
        assert stats["rate"] is None
        assert stats["taken"] == 2


class TestAsNeededLimits:
    """Max doses per 24 h and minimum gap."""

    def test_min_gap_blocks(self) -> None:
        med = make(FREQUENCY_AS_NEEDED, [], max_doses_per_day=3, min_hours_between=4)
        now = at(2026, 3, 3, 12)
        add(med, now - timedelta(hours=5))
        add(med, now - timedelta(hours=2))
        status = prn_status(med, now)
        assert status["taken_24h"] == 2
        assert status["remaining"] == 1
        assert status["can_take"] is False
        assert status["next_allowed"] == now + timedelta(hours=2)

    def test_daily_max_blocks_until_oldest_expires(self) -> None:
        med = make(FREQUENCY_AS_NEEDED, [], max_doses_per_day=3)
        now = at(2026, 3, 3, 12)
        for hours in (20, 15, 10):
            add(med, now - timedelta(hours=hours))
        status = prn_status(med, now)
        assert status["remaining"] == 0
        assert status["can_take"] is False
        assert status["next_allowed"] == now + timedelta(hours=4)

    def test_no_limits(self) -> None:
        med = make(FREQUENCY_AS_NEEDED, [])
        status = prn_status(med, at(2026, 3, 3, 12))
        assert status["can_take"] is True
        assert status["remaining"] is None
        assert status["next_allowed"] is None


class TestPerPersonLimits:
    """As-needed limits apply to each person separately."""

    JORDAN = "person.jordan"
    ALEX = "person.alex"

    def test_one_persons_doses_do_not_block_another(self) -> None:
        med = make(FREQUENCY_AS_NEEDED, [], max_doses_per_day=2, min_hours_between=4)
        now = at(2026, 3, 3, 12)
        add(med, now - timedelta(hours=6), by=self.JORDAN)
        add(med, now - timedelta(hours=1), by=self.JORDAN)
        jordan = prn_status(med, now, self.JORDAN)
        assert jordan["taken_24h"] == 2
        assert jordan["can_take"] is False
        assert jordan["next_allowed"] == now + timedelta(hours=18)
        alex = prn_status(med, now, self.ALEX)
        assert alex["taken_24h"] == 0
        assert alex["remaining"] == 2
        assert alex["can_take"] is True

    def test_unattributed_doses_count_for_everyone(self) -> None:
        """A dose with no person (button, old records) could be anyone's: stay safe."""
        med = make(FREQUENCY_AS_NEEDED, [], min_hours_between=4)
        now = at(2026, 3, 3, 12)
        add(med, now - timedelta(hours=1))
        assert prn_status(med, now, self.ALEX)["next_allowed"] == now + timedelta(hours=3)

    def test_without_person_counts_everything(self) -> None:
        med = make(FREQUENCY_AS_NEEDED, [], max_doses_per_day=2)
        now = at(2026, 3, 3, 12)
        add(med, now - timedelta(hours=2), by=self.JORDAN)
        add(med, now - timedelta(hours=1), by=self.ALEX)
        assert prn_status(med, now)["taken_24h"] == 2

    def test_people_summary(self) -> None:
        med = make(FREQUENCY_AS_NEEDED, [], min_hours_between=4)
        now = at(2026, 3, 20, 12)
        add(med, now - timedelta(days=20), by=self.JORDAN)
        add(med, now - timedelta(days=3), by=self.JORDAN)
        add(med, now - timedelta(hours=2), by=self.JORDAN)
        add(med, now - timedelta(hours=1), by=self.JORDAN, taken=False)
        add(med, now - timedelta(days=40), by="person.guest")
        people = prn_people(med, now, [self.ALEX, self.JORDAN])
        assert [p["person"] for p in people] == [self.ALEX, self.JORDAN]
        alex, jordan = people
        assert (alex["taken_24h"], alex["taken_7d"], alex["taken_30d"]) == (0, 0, 0)
        assert alex["last_taken"] is None
        assert alex["can_take"] is True
        assert (jordan["taken_24h"], jordan["taken_7d"], jordan["taken_30d"]) == (1, 2, 3)
        assert jordan["last_taken"] == now - timedelta(hours=2)
        assert jordan["can_take"] is False

    def test_people_summary_includes_people_only_in_history(self) -> None:
        med = make(FREQUENCY_AS_NEEDED, [])
        now = at(2026, 3, 20, 12)
        add(med, now - timedelta(days=2), by="person.guest")
        people = prn_people(med, now, [self.JORDAN])
        assert [p["person"] for p in people] == [self.JORDAN, "person.guest"]


class TestRecentSlots:
    """Every slot of the last N days, for logging missed doses afterwards."""

    def test_lists_each_days_slots_with_outcome(self) -> None:
        med = make(times=["08:00", "20:00"])
        add(med, at(2026, 3, 2, 8, 5))
        slots = recent_slots(med, at(2026, 3, 3, 12), days=2)
        assert [(s["scheduled"], s["status"]) for s in slots] == [
            (at(2026, 3, 2, 8).isoformat(), SLOT_TAKEN),
            (at(2026, 3, 2, 20).isoformat(), SLOT_MISSED),
            (at(2026, 3, 3, 8).isoformat(), SLOT_OVERDUE),
            (at(2026, 3, 3, 20).isoformat(), SLOT_UPCOMING),
        ]
        assert slots[0]["record_timestamp"] == at(2026, 3, 2, 8, 5).isoformat()

    def test_logging_at_scheduled_time_fills_that_slot(self) -> None:
        med = make(times=["08:00", "20:00"])
        add(med, at(2026, 3, 2, 20))
        slots = recent_slots(med, at(2026, 3, 3, 12), days=2)
        assert [s["status"] for s in slots[:2]] == [SLOT_MISSED, SLOT_TAKEN]

    def test_as_needed_has_no_slots(self) -> None:
        med = make(FREQUENCY_AS_NEEDED, [])
        assert recent_slots(med, at(2026, 3, 3, 12), days=30) == []


class TestIntervalStatus:
    """update_status for the new interval frequencies."""

    def test_every_n_hours_due_then_taken(self) -> None:
        med = make(FREQUENCY_EVERY_N_HOURS, ["08:00"], interval_hours=6)
        med.update_status(at(2026, 3, 2, 14, 30))
        assert med.current_status == STATE_DUE
        assert med.next_due == at(2026, 3, 2, 14)

        med.record_dose_taken(at(2026, 3, 2, 14, 35))
        assert med.current_status == STATE_TAKEN
        assert med.next_due == at(2026, 3, 2, 20)

    def test_every_n_hours_overdue(self) -> None:
        med = make(FREQUENCY_EVERY_N_HOURS, ["08:00"], interval_hours=8)
        med.update_status(at(2026, 3, 2, 11))
        assert med.current_status == STATE_OVERDUE

    def test_every_n_days_off_day(self) -> None:
        med = make(FREQUENCY_EVERY_N_DAYS, ["09:00"], interval_days=3)
        med.record_dose_taken(at(2026, 3, 2, 9, 5))
        med.update_status(at(2026, 3, 3, 12))
        assert med.current_status == STATE_NOT_DUE
        assert med.next_due == at(2026, 3, 5, 9)

    def test_doses_per_day(self) -> None:
        assert make(
            FREQUENCY_EVERY_N_HOURS, ["08:00"], interval_hours=6
        ).doses_per_day == pytest.approx(4)
        assert make(
            FREQUENCY_EVERY_N_DAYS, ["08:00", "20:00"], interval_days=2
        ).doses_per_day == pytest.approx(1)


class TestNewFieldSerialization:
    """New fields survive storage and default sensibly for old data."""

    def test_round_trip(self) -> None:
        data = MedicationData(
            name="X",
            dosage="1",
            frequency=FREQUENCY_EVERY_N_HOURS,
            times=["08:00"],
            interval_hours=6,
            interval_days=2,
            max_doses_per_day=4,
            min_hours_between=3.5,
            reminders_enabled=False,
        )
        restored = MedicationData.from_dict(data.to_dict())
        assert restored.interval_hours == 6
        assert restored.interval_days == 2
        assert restored.max_doses_per_day == 4
        assert restored.min_hours_between == 3.5
        assert restored.reminders_enabled is False

    def test_legacy_defaults(self) -> None:
        restored = MedicationData.from_dict(
            {"name": "X", "dosage": "1", "frequency": FREQUENCY_DAILY}
        )
        assert restored.interval_hours is None
        assert restored.interval_days is None
        assert restored.max_doses_per_day is None
        assert restored.min_hours_between is None
        assert restored.reminders_enabled is True


class TestBackfillOrdering:
    """Recording a dose in the past keeps history in time order."""

    def test_backfill_does_not_become_last_taken(self) -> None:
        med = make(times=["09:00"])
        med.record_dose_taken(at(2026, 3, 5, 9))
        med.record_dose_taken(at(2026, 3, 3, 9))  # backfilled
        assert med.last_taken == at(2026, 3, 5, 9)
        assert [r.timestamp for r in med.dose_history] == [
            at(2026, 3, 3, 9),
            at(2026, 3, 5, 9),
        ]
