"""Slot-based schedule calculations for Medication Tracker.

A *slot* is one scheduled dose (e.g. "Tuesday 08:00"). Dose records are matched
to slots so the panel can show today's doses one by one, count missed doses for
adherence, and drive reminders. Everything here is pure computation over a
MedicationEntry; nothing touches Home Assistant state.
"""

from __future__ import annotations

import calendar
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
import math
from typing import TYPE_CHECKING, Any

from homeassistant.util import dt as dt_util

from .const import (
    DUE_GRACE_HOURS,
    FREQUENCY_DAILY,
    FREQUENCY_EVERY_N_DAYS,
    FREQUENCY_EVERY_N_HOURS,
    FREQUENCY_MONTHLY,
    FREQUENCY_WEEKLY,
    STATE_DUE,
    STATE_NOT_DUE,
    STATE_OVERDUE,
    STATE_SKIPPED,
    STATE_TAKEN,
)

if TYPE_CHECKING:
    from .models import DoseRecord, MedicationEntry

SLOT_TAKEN = "taken"
SLOT_SKIPPED = "skipped"
SLOT_MISSED = "missed"
SLOT_DUE = "due"
SLOT_OVERDUE = "overdue"
SLOT_UPCOMING = "upcoming"

RESOLVED = (SLOT_TAKEN, SLOT_SKIPPED, SLOT_MISSED)
GRACE = timedelta(hours=DUE_GRACE_HOURS)
SCHEDULED_FREQUENCIES = {
    FREQUENCY_DAILY,
    FREQUENCY_EVERY_N_DAYS,
    FREQUENCY_EVERY_N_HOURS,
    FREQUENCY_WEEKLY,
    FREQUENCY_MONTHLY,
}
# Fallback anchor (a Monday) for medications saved without a start date
_EPOCH = date(2000, 1, 3)


@dataclass
class Slot:
    """One scheduled dose and what happened to it."""

    scheduled: datetime
    status: str
    record: DoseRecord | None = None

    def as_dict(self) -> dict[str, Any]:
        """Serialize for the panel."""
        return {
            "scheduled": self.scheduled.isoformat(),
            "status": self.status,
            "record_timestamp": (
                self.record.timestamp.isoformat() if self.record else None
            ),
            "record_notes": self.record.notes if self.record else "",
        }


@dataclass
class _Group:
    """Slots that compete for the dose records inside one window."""

    window_start: datetime
    window_end: datetime
    slots: list[datetime] = field(default_factory=list)


def _parse_time(value: str) -> time:
    hour, minute = (int(part) for part in value.split(":")[:2])
    return time(hour, minute)


def _times(med: MedicationEntry) -> list[time]:
    times = [_parse_time(t) for t in med.data.times] if med.data.times else []
    return sorted(times) or [time(9, 0)]


def _at(day: date, at_time: time) -> datetime:
    return datetime.combine(day, at_time, tzinfo=dt_util.get_default_time_zone())


def _day_start(day: date) -> datetime:
    return dt_util.start_of_local_day(day)


def _local_date(value: datetime) -> date:
    return dt_util.as_local(value).date()


def _seconds_between(a: datetime, b: datetime) -> float:
    return (dt_util.as_utc(a) - dt_util.as_utc(b)).total_seconds()


def _active_range(med: MedicationEntry) -> tuple[datetime | None, datetime | None]:
    """Return when the medication starts and ends, as local datetimes."""
    start = med.data.start_date
    end = med.data.end_date
    start_dt: datetime | None
    if isinstance(start, datetime):
        start_dt = dt_util.as_local(start)
    elif isinstance(start, date):
        start_dt = _day_start(start)
    elif med.dose_history:
        first = min(record.timestamp for record in med.dose_history)
        start_dt = _day_start(_local_date(first))
    else:
        start_dt = None

    end_dt: datetime | None
    if isinstance(end, datetime):
        end_dt = dt_util.as_local(end)
    elif isinstance(end, date):
        end_dt = _day_start(end + timedelta(days=1)) - timedelta(microseconds=1)
    else:
        end_dt = None
    return start_dt, end_dt


def _interval_hours(med: MedicationEntry) -> timedelta:
    hours = med.data.interval_hours or 24
    return timedelta(hours=max(float(hours), 0.25))


def _interval_days(med: MedicationEntry) -> int:
    if med.data.frequency != FREQUENCY_EVERY_N_DAYS:
        return 1
    return max(int(med.data.interval_days or 1), 1)


def _groups(med: MedicationEntry, start: datetime, end: datetime) -> list[_Group]:
    """Slots scheduled in [start, end), grouped by the window they match in."""
    active_start, active_end = _active_range(med)
    low = max(start, active_start) if active_start else start
    high = min(end, active_end + timedelta(microseconds=1)) if active_end else end
    if low >= high:
        return []

    anchor_date = active_start.date() if active_start else _EPOCH
    times = _times(med)
    frequency = med.data.frequency
    groups: list[_Group] = []

    def in_range(slot: datetime) -> bool:
        return low <= slot < high

    if frequency in (FREQUENCY_DAILY, FREQUENCY_EVERY_N_DAYS):
        every = _interval_days(med)
        day = _local_date(low)
        while day <= _local_date(high):
            if (day - anchor_date).days % every == 0:
                slots = [s for s in (_at(day, t) for t in times) if in_range(s)]
                if slots:
                    groups.append(
                        _Group(_day_start(day), _day_start(day + timedelta(days=1)), slots)
                    )
            day += timedelta(days=1)

    elif frequency == FREQUENCY_EVERY_N_HOURS:
        step = _interval_hours(med)
        anchor = dt_util.as_utc(_at(anchor_date, times[0]))
        first = max(0, math.ceil(_seconds_between(low, anchor) / step.total_seconds()))
        slot_utc = anchor + first * step
        while slot_utc < dt_util.as_utc(high):
            slot = dt_util.as_local(slot_utc)
            if in_range(slot):
                groups.append(_Group(slot - step / 2, slot + step / 2, [slot]))
            slot_utc += step

    elif frequency == FREQUENCY_WEEKLY:
        weeks = max(0, (_local_date(low) - anchor_date).days // 7 - 1)
        day = anchor_date + timedelta(weeks=weeks)
        half = timedelta(days=3, hours=12)
        while day <= _local_date(high):
            slot = _at(day, times[0])
            if in_range(slot):
                groups.append(_Group(slot - half, slot + half, [slot]))
            day += timedelta(weeks=1)

    elif frequency == FREQUENCY_MONTHLY:
        half = timedelta(days=14)
        year, month = _local_date(low).year, _local_date(low).month
        month -= 1
        if month == 0:
            year, month = year - 1, 12
        while date(year, month, 1) <= _local_date(high):
            day = date(
                year, month, min(anchor_date.day, calendar.monthrange(year, month)[1])
            )
            if day >= anchor_date:
                slot = _at(day, times[0])
                if in_range(slot):
                    groups.append(_Group(slot - half, slot + half, [slot]))
            year, month = (year + 1, 1) if month == 12 else (year, month + 1)

    return groups


def _pending_status(
    med: MedicationEntry, group: _Group, slot: datetime, now: datetime
) -> str:
    """Status of a slot with no dose recorded against it."""
    if slot > now:
        return SLOT_UPCOMING
    if _seconds_between(now, slot) <= GRACE.total_seconds():
        return SLOT_DUE
    frequency = med.data.frequency
    if frequency == FREQUENCY_EVERY_N_HOURS:
        superseded = _seconds_between(now, slot) >= _interval_hours(med).total_seconds()
        return SLOT_MISSED if superseded else SLOT_OVERDUE
    if frequency in (FREQUENCY_DAILY, FREQUENCY_EVERY_N_DAYS):
        return SLOT_OVERDUE if _local_date(slot) == _local_date(now) else SLOT_MISSED
    return SLOT_OVERDUE if now < group.window_end else SLOT_MISSED


def slot_outcomes(
    med: MedicationEntry, start: datetime, end: datetime, now: datetime
) -> list[Slot]:
    """Every slot scheduled in [start, end), with its outcome as of ``now``.

    Within a window each dose record (in time order) is matched to the nearest
    slot that has no record yet, so a late evening dose fills the evening slot
    rather than an earlier missed one.
    """
    if med.data.frequency not in SCHEDULED_FREQUENCIES:
        return []

    records = sorted(med.dose_history, key=lambda record: record.timestamp)
    used: set[int] = set()
    outcomes: list[Slot] = []

    for group in _groups(med, start, end):
        assigned: dict[datetime, DoseRecord] = {}
        for index, record in enumerate(records):
            if index in used or not (
                group.window_start <= record.timestamp < group.window_end
            ):
                continue
            free = [slot for slot in group.slots if slot not in assigned]
            if not free:
                break
            nearest = min(
                free, key=lambda slot: abs(_seconds_between(record.timestamp, slot))
            )
            assigned[nearest] = record
            used.add(index)

        for slot in group.slots:
            record = assigned.get(slot)
            if record is not None:
                status = SLOT_TAKEN if record.taken else SLOT_SKIPPED
            else:
                status = _pending_status(med, group, slot, now)
            outcomes.append(Slot(slot, status, record))

    return outcomes


def todays_slots(med: MedicationEntry, now: datetime) -> list[Slot]:
    """The doses scheduled for the local day containing ``now``.

    Weekly and monthly medications follow the status sensor's own next_due, so
    the Today view and reminders always agree with the entity states.
    """
    today = _local_date(now)
    frequency = med.data.frequency

    if frequency in (FREQUENCY_WEEKLY, FREQUENCY_MONTHLY):
        slots = [
            Slot(
                dt_util.as_local(record.timestamp),
                SLOT_TAKEN if record.taken else SLOT_SKIPPED,
                record,
            )
            for record in med.dose_history
            if _local_date(record.timestamp) == today
        ]
        next_due = med.next_due
        if next_due is not None and not slots:
            next_due = dt_util.as_local(next_due)
            if med.current_status == STATE_DUE:
                slots.append(Slot(next_due, SLOT_DUE))
            elif med.current_status == STATE_OVERDUE:
                slots.append(Slot(next_due, SLOT_OVERDUE))
            elif next_due.date() == today and next_due > now:
                slots.append(Slot(next_due, SLOT_UPCOMING))
        return sorted(slots, key=lambda slot: slot.scheduled)

    if frequency not in SCHEDULED_FREQUENCIES:
        return []
    return slot_outcomes(
        med, _day_start(today), _day_start(today + timedelta(days=1)), now
    )


def interval_status(
    med: MedicationEntry, now: datetime
) -> tuple[str, datetime | None]:
    """Status and next_due for every-N-hours and every-N-days medications."""
    if med.data.frequency == FREQUENCY_EVERY_N_HOURS:
        step = _interval_hours(med)
    else:
        step = timedelta(days=_interval_days(med))
    slots = slot_outcomes(med, now - step - timedelta(days=1), now + step + timedelta(days=2), now)
    past = [slot for slot in slots if slot.scheduled <= now]
    upcoming = [slot for slot in slots if slot.scheduled > now]
    next_slot = upcoming[0].scheduled if upcoming else None

    if not past:
        return STATE_NOT_DUE, next_slot

    latest = past[-1]
    if latest.status in (SLOT_TAKEN, SLOT_SKIPPED):
        state = STATE_TAKEN if latest.status == SLOT_TAKEN else STATE_SKIPPED
        if med.data.frequency == FREQUENCY_EVERY_N_HOURS:
            return state, next_slot
        if _local_date(latest.scheduled) == _local_date(now):
            return state, next_slot
        return STATE_NOT_DUE, next_slot
    if latest.status == SLOT_DUE:
        return STATE_DUE, latest.scheduled
    if latest.status == SLOT_OVERDUE:
        return STATE_OVERDUE, latest.scheduled
    return STATE_NOT_DUE, next_slot


def adherence_stats(
    med: MedicationEntry, now: datetime, days: int = 30
) -> dict[str, Any]:
    """Adherence over the last ``days`` local days, including today.

    Doses still pending (upcoming, or due but not yet missed) are left out of
    the rate. ``streak`` counts consecutive days, newest first, on which every
    scheduled dose was taken.
    """
    today = _local_date(now)
    first_day = today - timedelta(days=days - 1)
    per_day: dict[date, dict[str, Any]] = {
        first_day + timedelta(days=offset): {
            "date": (first_day + timedelta(days=offset)).isoformat(),
            "expected": 0,
            "taken": 0,
            "skipped": 0,
            "missed": 0,
        }
        for offset in range(days)
    }

    if med.data.frequency not in SCHEDULED_FREQUENCIES:
        for record in med.dose_history:
            bucket = per_day.get(_local_date(record.timestamp))
            if bucket is not None and record.timestamp <= now:
                bucket["taken" if record.taken else "skipped"] += 1
        daily = list(per_day.values())
        return {
            "rate": None,
            "expected": 0,
            "taken": sum(day["taken"] for day in daily),
            "skipped": sum(day["skipped"] for day in daily),
            "missed": 0,
            "streak": None,
            "daily": daily,
        }

    slots = slot_outcomes(
        med, _day_start(first_day), _day_start(today + timedelta(days=1)), now
    )
    for slot in slots:
        bucket = per_day[_local_date(slot.scheduled)]
        bucket["expected"] += 1
        if slot.status in RESOLVED:
            bucket[slot.status] += 1

    daily = list(per_day.values())
    taken = sum(day["taken"] for day in daily)
    skipped = sum(day["skipped"] for day in daily)
    missed = sum(day["missed"] for day in daily)
    resolved = taken + skipped + missed

    streak = 0
    for day in reversed(daily):
        if day["expected"] == 0:
            continue
        if day["missed"] or day["skipped"]:
            break
        if day["taken"] < day["expected"]:
            continue  # today, with doses still to come
        streak += 1

    return {
        "rate": round(taken / resolved * 100, 1) if resolved else None,
        "expected": sum(day["expected"] for day in daily),
        "taken": taken,
        "skipped": skipped,
        "missed": missed,
        "streak": streak,
        "daily": daily,
    }


def recent_slots(
    med: MedicationEntry, now: datetime, days: int = 30
) -> list[dict[str, Any]]:
    """Every scheduled slot of the last ``days`` local days (today included).

    Lets the panel open any day of the adherence grid and log its missed doses
    afterwards at their scheduled times.
    """
    today = _local_date(now)
    first_day = today - timedelta(days=days - 1)
    return [
        slot.as_dict()
        for slot in slot_outcomes(
            med, _day_start(first_day), _day_start(today + timedelta(days=1)), now
        )
    ]


def _counts_for(record: DoseRecord, person: str | None) -> bool:
    """Whether a dose counts toward ``person``'s as-needed limits.

    Doses without a person (the button entity, records from before people were
    tracked) could be anyone's, so they count for everybody.
    """
    return person is None or record.taken_by in (None, person)


def prn_status(
    med: MedicationEntry, now: datetime, person: str | None = None
) -> dict[str, Any]:
    """Limits for as-needed medications: doses in the last 24 h and when the next is allowed.

    With ``person`` the limits only count that person's doses (plus unattributed ones).
    """
    window_start = now - timedelta(hours=24)
    doses = [
        record
        for record in med.dose_history
        if record.taken and record.timestamp <= now and _counts_for(record, person)
    ]
    taken = sorted(
        record.timestamp for record in doses if window_start < record.timestamp
    )
    max_doses = med.data.max_doses_per_day
    min_gap = med.data.min_hours_between
    candidates: list[datetime] = []

    remaining: int | None = None
    if max_doses:
        remaining = max(0, int(max_doses) - len(taken))
        if remaining == 0 and taken:
            candidates.append(taken[len(taken) - int(max_doses)] + timedelta(hours=24))

    last = max((record.timestamp for record in doses), default=None)
    if min_gap and last is not None:
        allowed_after_gap = last + timedelta(hours=float(min_gap))
        if allowed_after_gap > now:
            candidates.append(allowed_after_gap)

    next_allowed = max(candidates) if candidates else None
    return {
        "taken_24h": len(taken),
        "remaining": remaining,
        "max_doses_per_day": max_doses,
        "min_hours_between": min_gap,
        "next_allowed": next_allowed,
        "can_take": next_allowed is None,
    }


def prn_people(
    med: MedicationEntry, now: datetime, people: list[str]
) -> list[dict[str, Any]]:
    """Per-person use of an as-needed medication and each person's own limits.

    ``people`` come first in the given order, followed by anyone else who took
    a dose in the last 30 days (a guest, a person since removed).
    """
    order = list(people)
    month_ago = now - timedelta(days=30)
    for record in med.dose_history:
        if (
            record.taken_by
            and record.taken_by not in order
            and month_ago < record.timestamp <= now
        ):
            order.append(record.taken_by)

    summary = []
    for person in order:
        own = [
            record.timestamp
            for record in med.dose_history
            if record.taken and record.taken_by == person and record.timestamp <= now
        ]
        status = prn_status(med, now, person)
        summary.append(
            {
                "person": person,
                "taken_24h": sum(1 for t in own if t > now - timedelta(hours=24)),
                "taken_7d": sum(1 for t in own if t > now - timedelta(days=7)),
                "taken_30d": sum(1 for t in own if t > now - timedelta(days=30)),
                "last_taken": max(own, default=None),
                "remaining": status["remaining"],
                "next_allowed": status["next_allowed"],
                "can_take": status["can_take"],
            }
        )
    return summary
