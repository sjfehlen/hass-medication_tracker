"""Phone reminders for Medication Tracker.

``ReminderPlanner`` decides, from today's slots, which medications need a
notification now and which notifications should be cleared. ``ReminderManager``
wires the planner to Home Assistant: it runs on every coordinator update, sends
actionable notifications through the configured notify services, and handles
the Taken / Skip / Snooze buttons from the companion app.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import datetime, timedelta
import logging
from typing import TYPE_CHECKING, Any

from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.util import dt as dt_util

from .const import (
    DEFAULT_REPEAT_MINUTES,
    DEFAULT_SNOOZE_MINUTES,
    DOMAIN,
    EVENT_MEDICATION_LOW_SUPPLY,
    FREQUENCY_AS_NEEDED,
    OPT_NOTIFY_LOW_SUPPLY,
    OPT_NOTIFY_TARGETS,
    OPT_REPEAT_MINUTES,
    OPT_SNOOZE_MINUTES,
)
from .schedule import SLOT_DUE, SLOT_OVERDUE, Slot, todays_slots

if TYPE_CHECKING:
    from .coordinator import MedicationCoordinator
    from .models import MedicationEntry

_LOGGER = logging.getLogger(__name__)

# Follow-up reminders per dose after the first one
MAX_REPEATS = 4
ACTION_PREFIX = "MEDTRACK"
ACTION_TAKE = "TAKE"
ACTION_SKIP = "SKIP"
ACTION_SNOOZE = "SNOOZE"
EVENT_NOTIFICATION_ACTION = "mobile_app_notification_action"


@dataclass
class _State:
    slot: datetime | None = None
    last_sent: datetime | None = None
    repeats: int = 0
    snoozed_until: datetime | None = None
    showing: bool = False


@dataclass
class ReminderPlan:
    """What to do right now."""

    send: list[tuple[MedicationEntry, Slot]] = field(default_factory=list)
    clear: list[str] = field(default_factory=list)


class ReminderPlanner:
    """Decide when to notify, repeat, honor a snooze, or clear."""

    def __init__(self) -> None:
        """Start with no reminders sent."""
        self._states: dict[str, _State] = {}

    def snooze(self, medication_id: str, until: datetime) -> None:
        """Hold reminders for a medication until ``until``."""
        state = self._states.setdefault(medication_id, _State())
        state.snoozed_until = until
        state.showing = False

    def plan(
        self,
        medications: Iterable[MedicationEntry],
        now: datetime,
        repeat: timedelta | None,
    ) -> ReminderPlan:
        """Return the notifications to send and clear at ``now``."""
        plan = ReminderPlan()
        seen: set[str] = set()

        for medication in medications:
            seen.add(medication.id)
            state = self._states.setdefault(medication.id, _State())
            pending = self._pending_slot(medication, now)

            if pending is None:
                if state.showing:
                    plan.clear.append(medication.id)
                self._states[medication.id] = _State()
                continue

            if state.snoozed_until is not None:
                if now < state.snoozed_until:
                    continue
                state.snoozed_until = None
                self._mark_sent(state, pending, now, repeat_count=state.repeats)
                plan.send.append((medication, pending))
                continue

            if state.slot != pending.scheduled:
                self._mark_sent(state, pending, now, repeat_count=0)
                plan.send.append((medication, pending))
            elif (
                repeat is not None
                and repeat > timedelta(0)
                and state.repeats < MAX_REPEATS
                and state.last_sent is not None
                and now - state.last_sent >= repeat
            ):
                self._mark_sent(state, pending, now, repeat_count=state.repeats + 1)
                plan.send.append((medication, pending))

        for medication_id in set(self._states) - seen:
            if self._states.pop(medication_id).showing:
                plan.clear.append(medication_id)
        return plan

    @staticmethod
    def _pending_slot(medication: MedicationEntry, now: datetime) -> Slot | None:
        if (
            not medication.data.reminders_enabled
            or medication.data.frequency == FREQUENCY_AS_NEEDED
        ):
            return None
        pending = [
            slot
            for slot in todays_slots(medication, now)
            if slot.status in (SLOT_DUE, SLOT_OVERDUE)
        ]
        return pending[-1] if pending else None

    @staticmethod
    def _mark_sent(
        state: _State, slot: Slot, now: datetime, repeat_count: int
    ) -> None:
        state.slot = slot.scheduled
        state.last_sent = now
        state.repeats = repeat_count
        state.showing = True


def available_targets(hass: HomeAssistant) -> list[str]:
    """Notify services a reminder can go to, phones first.

    Only mobile_app targets support the Taken / Skip / Snooze buttons.
    """
    services = hass.services.async_services_for_domain("notify")
    return sorted(
        (name for name in services if name not in ("notify", "send_message")),
        key=lambda name: (not name.startswith("mobile_app_"), name),
    )


def _tag(medication_id: str) -> str:
    return f"{DOMAIN}_{medication_id}"


def _format_time(value: datetime) -> str:
    return dt_util.as_local(value).strftime("%-I:%M %p")


class ReminderManager:
    """Send reminders through notify services and react to their buttons."""

    def __init__(
        self,
        hass: HomeAssistant,
        coordinator: MedicationCoordinator,
        options: dict[str, Any],
    ) -> None:
        """Set up from the integration options."""
        self.hass = hass
        self.coordinator = coordinator
        self.targets: list[str] = list(options.get(OPT_NOTIFY_TARGETS, []))
        repeat = options.get(OPT_REPEAT_MINUTES, DEFAULT_REPEAT_MINUTES)
        self.repeat = timedelta(minutes=repeat) if repeat else None
        self.snooze_minutes = int(
            options.get(OPT_SNOOZE_MINUTES, DEFAULT_SNOOZE_MINUTES)
        )
        self.notify_low_supply: bool = options.get(OPT_NOTIFY_LOW_SUPPLY, True)
        self.planner = ReminderPlanner()
        self._unsubs: list[Callable[[], None]] = []
        # Where each medication's showing reminder went, so it is cleared there
        self._sent_to: dict[str, list[str]] = {}

    def _medications(self) -> list[MedicationEntry]:
        if not self.coordinator.data:
            return []
        return list(self.coordinator.data.get("medications", {}).values())

    @property
    def enabled(self) -> bool:
        """Whether any reminder can be sent: default phones, or a medication's own."""
        return bool(self.targets) or any(
            medication.data.reminder_targets for medication in self._medications()
        )

    def reminder_targets(self, medication: MedicationEntry) -> list[str]:
        """Phones for a medication's dose reminders (its own, else the defaults)."""
        return list(medication.data.reminder_targets or self.targets)

    def low_supply_enabled(self, medication: MedicationEntry) -> bool:
        """Whether a medication sends low-stock alerts (its own choice, else the default)."""
        if medication.data.low_supply_alerts is None:
            return self.notify_low_supply
        return medication.data.low_supply_alerts

    def low_supply_targets(self, medication: MedicationEntry) -> list[str]:
        """Phones for a medication's low-stock alerts (its own, else the defaults)."""
        return list(medication.data.low_supply_targets or self.targets)

    def start(self) -> None:
        """Start listening; medications without any phone are skipped as they come."""
        self._unsubs.append(self.coordinator.async_add_listener(self._handle_update))
        self._unsubs.append(
            self.hass.bus.async_listen(EVENT_NOTIFICATION_ACTION, self._handle_action)
        )
        self._unsubs.append(
            self.hass.bus.async_listen(
                EVENT_MEDICATION_LOW_SUPPLY, self._handle_low_supply
            )
        )
        self._handle_update()

    def stop(self) -> None:
        """Stop listening."""
        while self._unsubs:
            self._unsubs.pop()()

    @callback
    def _handle_update(self) -> None:
        if not self.coordinator.data:
            return
        # A medication with no phone to remind is left out (and so cleared)
        medications = [m for m in self._medications() if self.reminder_targets(m)]
        plan = self.planner.plan(medications, dt_util.now(), self.repeat)
        for medication, slot in plan.send:
            self.hass.async_create_task(self._async_send_reminder(medication, slot))
        for medication_id in plan.clear:
            self.hass.async_create_task(self._async_clear(medication_id))

    async def _async_notify(self, targets: list[str], payload: dict[str, Any]) -> None:
        for target in targets:
            try:
                await self.hass.services.async_call(
                    "notify", target, payload, blocking=False
                )
            except Exception:  # noqa: BLE001 - one bad target must not stop others
                _LOGGER.exception("Could not send reminder to notify.%s", target)

    async def _async_send_reminder(
        self, medication: MedicationEntry, slot: Slot
    ) -> None:
        if slot.status == SLOT_OVERDUE:
            when = f"overdue since {_format_time(slot.scheduled)}"
        else:
            when = f"due {_format_time(slot.scheduled)}"
        message = f"{medication.data.dosage} · {when}"
        if medication.data.notes:
            message += f"\n{medication.data.notes}"
        targets = self.reminder_targets(medication)
        self._sent_to[medication.id] = targets
        await self._async_notify(
            targets,
            {
                "title": f"💊 Time for {medication.data.name}",
                "message": message,
                "data": {
                    "tag": _tag(medication.id),
                    "group": DOMAIN,
                    "channel": "Medication reminders",
                    "importance": "high",
                    "priority": "high",
                    "ttl": 0,
                    "push": {"interruption-level": "time-sensitive"},
                    "url": f"/{DOMAIN}",
                    "clickAction": f"/{DOMAIN}",
                    "actions": [
                        {
                            "action": f"{ACTION_PREFIX}_{ACTION_TAKE}_{medication.id}",
                            "title": "Taken",
                        },
                        {
                            "action": f"{ACTION_PREFIX}_{ACTION_SKIP}_{medication.id}",
                            "title": "Skip",
                        },
                        {
                            "action": f"{ACTION_PREFIX}_{ACTION_SNOOZE}_{medication.id}",
                            "title": f"Snooze {self.snooze_minutes} min",
                        },
                    ],
                },
            }
        )

    async def _async_clear(self, medication_id: str) -> None:
        targets = self._sent_to.pop(medication_id, None)
        if targets is None:
            medication = self.coordinator.get_medication(medication_id)
            targets = self.reminder_targets(medication) if medication else self.targets
        await self._async_notify(
            targets,
            {"message": "clear_notification", "data": {"tag": _tag(medication_id)}},
        )

    async def _handle_action(self, event: Event) -> None:
        action: str = event.data.get("action", "")
        prefix = f"{ACTION_PREFIX}_"
        if not action.startswith(prefix):
            return
        kind, _, medication_id = action[len(prefix) :].partition("_")
        if self.coordinator.get_medication(medication_id) is None:
            _LOGGER.warning("Reminder action for unknown medication %s", medication_id)
            return

        if kind == ACTION_TAKE:
            await self.coordinator.async_take_medication(medication_id)
        elif kind == ACTION_SKIP:
            await self.coordinator.async_skip_medication(medication_id)
        elif kind == ACTION_SNOOZE:
            self.planner.snooze(
                medication_id,
                dt_util.now() + timedelta(minutes=self.snooze_minutes),
            )

    async def _handle_low_supply(self, event: Event) -> None:
        medication = self.coordinator.get_medication(event.data.get("medication_id", ""))
        if medication is None or not self.low_supply_enabled(medication):
            return
        targets = self.low_supply_targets(medication)
        if not targets:
            return
        days = event.data.get("days_remaining")
        left = f"about {days:g} days left" if days is not None else "running low"
        await self._async_notify(
            targets,
            {
                "title": f"💊 Refill {event.data.get('medication_name', 'medication')}",
                "message": f"{event.data.get('current_supply')} left, {left}.",
                "data": {
                    "tag": f"{DOMAIN}_supply_{event.data.get('medication_id')}",
                    "group": DOMAIN,
                    "url": f"/{DOMAIN}",
                    "clickAction": f"/{DOMAIN}",
                },
            }
        )
