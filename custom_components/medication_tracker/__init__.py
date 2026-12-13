"""Medication Tracker integration for Home Assistant."""

from __future__ import annotations

import logging

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.typing import ConfigType

from .const import DOMAIN
from .coordinator import MedicationCoordinator
from .panel import async_register_panel, async_unregister_panel
from .reminders import ReminderManager
from .services import async_setup_services, async_unload_services
from .websocket_api import SIGNAL_UPDATED, async_register_websocket

_LOGGER = logging.getLogger(__name__)

PLATFORMS: list[Platform] = [
    Platform.BINARY_SENSOR,
    Platform.BUTTON,
    Platform.CALENDAR,
    Platform.SENSOR,
]


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Set up the Medication Tracker component."""
    hass.data.setdefault(DOMAIN, {})

    # Set up services
    await async_setup_services(hass)

    # Websocket feed for the panel
    async_register_websocket(hass)

    # Register the panel
    await async_register_panel(hass)

    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up Medication Tracker from a config entry."""
    coordinator = MedicationCoordinator(hass, entry)

    await coordinator.async_config_entry_first_refresh()

    hass.data.setdefault(DOMAIN, {})[entry.entry_id] = coordinator

    # Push every coordinator update to open panels
    @callback
    def _notify_panels() -> None:
        async_dispatcher_send(hass, SIGNAL_UPDATED)

    entry.async_on_unload(coordinator.async_add_listener(_notify_panels))

    # Phone reminders (no-op until notify targets are configured)
    reminders = ReminderManager(hass, coordinator, dict(entry.options))
    coordinator.reminders = reminders
    reminders.start()
    entry.async_on_unload(reminders.stop)
    entry.async_on_unload(entry.add_update_listener(_async_options_updated))

    # Ensure services are set up (will be no-op if already registered)
    await async_setup_services(hass)

    # Ensure panel is registered (will be no-op if already registered)
    await async_register_panel(hass)

    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)

    _notify_panels()
    return True


async def _async_options_updated(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Reload so new reminder options take effect."""
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a config entry."""
    if unload_ok := await hass.config_entries.async_unload_platforms(entry, PLATFORMS):
        hass.data[DOMAIN].pop(entry.entry_id)

        # Since only one config entry is allowed, always unload services when unloading
        # Panel is NOT unregistered here - only in async_remove_entry
        await async_unload_services(hass)

    return unload_ok


async def async_reload_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Reload config entry."""
    await async_unload_entry(hass, entry)
    await async_setup_entry(hass, entry)


async def async_remove_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Remove a config entry."""
    # Since only one config entry is allowed, always clean up services and panel when removing
    await async_unload_services(hass)
    await async_unregister_panel(hass)
