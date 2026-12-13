"""Config flow for Medication Tracker integration."""

from __future__ import annotations

import logging
from typing import Any

import voluptuous as vol

from homeassistant.config_entries import (
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlow,
)
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.selector import (
    BooleanSelector,
    NumberSelector,
    NumberSelectorConfig,
    NumberSelectorMode,
    SelectSelector,
    SelectSelectorConfig,
    SelectSelectorMode,
)

from .const import (
    DEFAULT_REPEAT_MINUTES,
    DEFAULT_SNOOZE_MINUTES,
    DOMAIN,
    OPT_NOTIFY_LOW_SUPPLY,
    OPT_NOTIFY_TARGETS,
    OPT_REPEAT_MINUTES,
    OPT_SNOOZE_MINUTES,
)

_LOGGER = logging.getLogger(__name__)

STEP_USER_DATA_SCHEMA = vol.Schema({})


async def validate_input(hass: HomeAssistant, data: dict[str, Any]) -> dict[str, Any]:
    """Validate the user input allows us to connect.

    Data has the keys from STEP_USER_DATA_SCHEMA with values provided by the user.
    """
    # No validation needed for this integration
    return {"title": "Medication Tracker"}


class MedicationTrackerConfigFlow(ConfigFlow, domain=DOMAIN):
    """Handle a config flow for Medication Tracker."""

    VERSION = 1

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        """Return the options flow (phone reminders)."""
        return MedicationTrackerOptionsFlow()

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Handle the initial step."""
        # Check if there's already an existing config entry
        existing_entries = self._async_current_entries()
        if existing_entries:
            return self.async_abort(reason="single_instance_allowed")

        errors: dict[str, str] = {}

        if user_input is not None:
            try:
                info = await validate_input(self.hass, user_input)
            except Exception:
                _LOGGER.exception("Unexpected exception")
                errors["base"] = "unknown"
            else:
                return self.async_create_entry(title=info["title"], data=user_input)

        return self.async_show_form(
            step_id="user", data_schema=STEP_USER_DATA_SCHEMA, errors=errors
        )


class MedicationTrackerOptionsFlow(OptionsFlow):
    """Configure phone reminders."""

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Pick notify targets and reminder timing."""
        if user_input is not None:
            return self.async_create_entry(data=user_input)

        options = self.config_entry.options
        services = self.hass.services.async_services_for_domain("notify")
        # Phones first: only mobile_app targets support the Taken/Skip/Snooze buttons
        targets = sorted(
            (name for name in services if name not in ("notify", "send_message")),
            key=lambda name: (not name.startswith("mobile_app_"), name),
        )
        current = list(options.get(OPT_NOTIFY_TARGETS, []))
        schema = vol.Schema(
            {
                vol.Optional(OPT_NOTIFY_TARGETS, default=current): SelectSelector(
                    SelectSelectorConfig(
                        options=sorted(set(targets) | set(current)),
                        multiple=True,
                        custom_value=True,
                        mode=SelectSelectorMode.DROPDOWN,
                    )
                ),
                vol.Optional(
                    OPT_REPEAT_MINUTES,
                    default=options.get(OPT_REPEAT_MINUTES, DEFAULT_REPEAT_MINUTES),
                ): NumberSelector(
                    NumberSelectorConfig(
                        min=0,
                        max=240,
                        step=5,
                        unit_of_measurement="min",
                        mode=NumberSelectorMode.BOX,
                    )
                ),
                vol.Optional(
                    OPT_SNOOZE_MINUTES,
                    default=options.get(OPT_SNOOZE_MINUTES, DEFAULT_SNOOZE_MINUTES),
                ): NumberSelector(
                    NumberSelectorConfig(
                        min=5,
                        max=240,
                        step=5,
                        unit_of_measurement="min",
                        mode=NumberSelectorMode.BOX,
                    )
                ),
                vol.Optional(
                    OPT_NOTIFY_LOW_SUPPLY,
                    default=options.get(OPT_NOTIFY_LOW_SUPPLY, True),
                ): BooleanSelector(),
            }
        )
        return self.async_show_form(step_id="init", data_schema=schema)
