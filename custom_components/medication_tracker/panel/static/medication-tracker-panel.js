// Medication Tracker panel for Home Assistant.
// Data comes from the integration's websocket feed (medication_tracker/subscribe);
// every change goes through the integration's services.
import {
  LitElement,
  html,
  css,
  nothing,
} from "https://unpkg.com/lit@2.0.0/index.js?module";

const DOMAIN = "medication_tracker";

const FREQUENCIES = [
  ["daily", "Daily"],
  ["every_n_hours", "Every N hours"],
  ["every_n_days", "Every N days"],
  ["weekly", "Weekly"],
  ["monthly", "Monthly"],
  ["as_needed", "As needed"],
];

const PERIODS = [
  ["morning", "Morning", "mdi:weather-sunset-up", 5, 12],
  ["afternoon", "Afternoon", "mdi:white-balance-sunny", 12, 17],
  ["evening", "Evening", "mdi:weather-sunset-down", 17, 21],
  ["night", "Night", "mdi:weather-night", 21, 29],
];

const SLOT_LABELS = {
  taken: "Taken",
  skipped: "Skipped",
  missed: "Missed",
  due: "Due now",
  overdue: "Overdue",
  upcoming: "Upcoming",
};

const STATUS_LABELS = {
  due: "Due",
  overdue: "Overdue",
  taken: "Taken",
  skipped: "Skipped",
  not_due: "Not due",
};

const FILTER_KEY = "medication_tracker.person_filter";
const TAB_KEY = "medication_tracker.last_tab";
const ACTIVE_KEY = "medication_tracker.last_active";
// After this long without a tap, key or scroll the panel goes back to Today
const IDLE_MS = 5 * 60 * 1000;
const HOME_TAB = "today";
const TABS = [
  ["today", "Today", "mdi:calendar-today"],
  ["medications", "Medications", "mdi:pill-multiple"],
  ["insights", "Insights", "mdi:chart-box-outline"],
];
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart", "scroll", "input"];

const stored = (key) => {
  try {
    return localStorage.getItem(key);
  } catch (_err) {
    return null;
  }
};
const store = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch (_err) {
    // Private mode or storage disabled: lasts until reload
  }
};

const EMPTY_FORM = () => ({
  name: "",
  dosage: "",
  notes: "",
  frequency: "daily",
  times: ["08:00"],
  interval_hours: 8,
  interval_days: 2,
  start_date: "",
  end_date: "",
  max_doses_per_day: "",
  min_hours_between: "",
  reminders_enabled: true,
  person: "",
  reminder_targets: [],
  low_supply_alerts: true,
  low_supply_targets: [],
  supply_tracking_enabled: false,
  current_supply: "",
  pills_per_dose: 1,
  refill_reminder_threshold: 7,
  show_refill_on_calendar: false,
});

class MedicationTrackerPanel extends LitElement {
  static get properties() {
    return {
      hass: { attribute: false },
      narrow: { type: Boolean },
      panel: { attribute: false },
      _data: { state: true },
      _error: { state: true },
      _tab: { state: true },
      _stack: { state: true },
      _form: { state: true },
      _formErrors: { state: true },
      _toast: { state: true },
      _busy: { state: true },
      _prnPerson: { state: true },
      _filter: { state: true },
    };
  }

  constructor() {
    super();
    this._data = null;
    this._error = "";
    this._tab = HOME_TAB;
    // Open dialogs, top last. Each one is also a browser history step
    this._stack = [];
    this._entered = false;
    this._lastActive = Number(stored(ACTIVE_KEY)) || Date.now();
    this._saved = 0;
    this._onActivity = () => this._touch();
    this._onPopState = () => this._popState();
    this._onLocationChanged = () => this._locationChanged();
    this._onVisibility = () => this._visibilityChanged();
    this._form = EMPTY_FORM();
    this._formErrors = {};
    this._toast = null;
    this._busy = false;
    this._prnPerson = {};
    try {
      this._filter = localStorage.getItem(FILTER_KEY);
    } catch (_err) {
      this._filter = null;
    }
    this._unsub = null;
    this._connection = null;
    this._clock = null;
  }

  // ---------------------------------------------------------------- lifecycle

  connectedCallback() {
    super.connectedCallback();
    this._subscribe();
    // Re-render every minute so "due"/"overdue" labels and times stay fresh
    this._clock = setInterval(() => this.requestUpdate(), 60000);
    this._path = window.location.pathname.split("/")[1];
    window.addEventListener("popstate", this._onPopState);
    window.addEventListener("location-changed", this._onLocationChanged);
    document.addEventListener("visibilitychange", this._onVisibility);
    for (const type of ACTIVITY_EVENTS) window.addEventListener(type, this._onActivity, { capture: true, passive: true });
    this._idleTimer = setInterval(() => this._idle && this._returnHome(), 15000);
    this._resume();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._unsubscribe();
    clearInterval(this._clock);
    clearInterval(this._idleTimer);
    clearTimeout(this._toastTimer);
    window.removeEventListener("popstate", this._onPopState);
    window.removeEventListener("location-changed", this._onLocationChanged);
    document.removeEventListener("visibilitychange", this._onVisibility);
    for (const type of ACTIVITY_EVENTS) window.removeEventListener(type, this._onActivity, { capture: true });
    store(ACTIVE_KEY, String(this._lastActive));
  }

  updated(changed) {
    if (changed.has("hass") && this.hass && this.hass.connection !== this._connection) {
      this._subscribe();
    }
  }

  async _subscribe() {
    if (!this.hass || !this.isConnected) return;
    if (this._connection === this.hass.connection && this._unsub) return;
    this._unsubscribe();
    this._connection = this.hass.connection;
    try {
      this._unsub = await this.hass.connection.subscribeMessage(
        (snapshot) => {
          this._data = snapshot;
          this._error = "";
        },
        { type: `${DOMAIN}/subscribe` }
      );
    } catch (err) {
      this._error =
        "Couldn't load medications. Make sure the Medication Tracker integration is set up and Home Assistant has been restarted after updating.";
      console.error("medication_tracker subscribe failed", err);
    }
  }

  _unsubscribe() {
    if (this._unsub) {
      const unsub = this._unsub;
      this._unsub = null;
      Promise.resolve(unsub()).catch(() => {});
    }
  }

  // -------------------------------------------------------------- navigation
  // Tabs and dialogs are history steps that keep the URL, so the browser or
  // Android back gesture moves inside the panel. Each entry records its tab,
  // the number of open dialogs and how many panel entries lie beneath it.

  get _dialog() {
    return this._stack[this._stack.length - 1] || null;
  }

  get _isHome() {
    return this._tab === HOME_TAB && !this._stack.length;
  }

  get _idle() {
    return Date.now() - this._lastActive > IDLE_MS;
  }

  get _depth() {
    return window.history.state?.mt?.depth || 0;
  }

  _touch() {
    this._lastActive = Date.now();
    if (this._lastActive - this._saved > 5000) {
      this._saved = this._lastActive;
      store(ACTIVE_KEY, String(this._lastActive));
    }
  }

  _stamp(push) {
    const mt = { tab: this._tab, dialogs: this._stack.length, depth: this._depth + (push ? 1 : 0) };
    window.history[push ? "pushState" : "replaceState"]({ ...window.history.state, mt }, "");
    store(TAB_KEY, this._tab);
  }

  // Panel (re)opened: keep the last view, unless it has been left idle
  _resume() {
    const entry = window.history.state?.mt;
    if (this._idle) {
      // Also unwinds a history entry left over from before the break
      if (!this._dirty) this._goHome();
    } else if (entry) {
      this._popState();
    } else {
      const last = this._entered ? this._tab : stored(TAB_KEY);
      const tab = TABS.some(([id]) => id === last) ? last : HOME_TAB;
      // Put Today underneath, so back from a restored view lands there
      this._stack = [];
      this._tab = HOME_TAB;
      this._stamp(false);
      if (tab !== HOME_TAB) {
        this._tab = tab;
        this._stamp(true);
      }
    }
    this._entered = true;
    this._touch();
  }

  _popState() {
    const entry = window.history.state?.mt;
    // Ignore history changes that leave the panel
    if (!entry || window.location.pathname.split("/")[1] !== this._path) return;
    this._tab = entry.tab;
    if (entry.dialogs < this._stack.length) this._stack = this._stack.slice(0, entry.dialogs);
    // "Forward" onto a closed dialog: there is nothing to reopen
    else if (entry.dialogs > this._stack.length) this._stamp(false);
    store(TAB_KEY, this._tab);
  }

  // Home Assistant navigated to the panel again (sidebar tapped while open)
  _locationChanged() {
    if (window.location.pathname.split("/")[1] !== this._path || window.history.state?.mt) return;
    if (!this._dirty) {
      this._stack = [];
      this._tab = HOME_TAB;
    }
    this._stamp(false);
  }

  _visibilityChanged() {
    if (document.hidden) {
      store(ACTIVE_KEY, String(this._lastActive));
      return;
    }
    if (this._idle) this._returnHome();
    this._touch();
  }

  _setTab(tab) {
    if (tab === this._tab) return;
    if (tab === HOME_TAB) return this._goHome();
    this._tab = tab;
    this._stamp(true);
    this.scrollIntoView();
  }

  _goHome() {
    const depth = this._depth;
    this._stack = [];
    this._tab = HOME_TAB;
    store(TAB_KEY, HOME_TAB);
    if (depth) window.history.go(-depth);
    else this._stamp(false);
    this.scrollIntoView();
  }

  // Idle return: never throws away something the user has typed
  _returnHome() {
    if (this._isHome || this._dirty) return;
    this._goHome();
  }

  // Header back arrow: one level up, never out of the panel
  _back() {
    if (this._depth) window.history.back();
    else this._goHome();
  }

  _openDialog(dialog) {
    const opened = { ...dialog };
    if (this._formValues(opened)) opened.pristine = this._formValues(opened);
    this._stack = [...this._stack, opened];
    this._stamp(true);
  }

  _patchDialog(changes) {
    this._stack = [...this._stack.slice(0, -1), { ...this._dialog, ...changes }];
  }

  _popDialogs(count = 1) {
    const n = Math.min(count, this._stack.length);
    if (!n) return;
    this._stack = this._stack.slice(0, -n);
    window.history.go(-n);
  }

  // What the user can type or pick in a dialog, to spot unsaved changes
  _formValues(dialog) {
    if (dialog.type === "editor") return JSON.stringify(this._form);
    if (dialog.type === "refill") return JSON.stringify([dialog.mode, String(dialog.amount)]);
    if (dialog.type === "history") return JSON.stringify([dialog.when, dialog.taken, dialog.person]);
    return "";
  }

  get _dirty() {
    return this._stack.some((d) => d.pristine && d.pristine !== this._formValues(d));
  }

  // ----------------------------------------------------------------- helpers

  get _meds() {
    return this._data?.medications || [];
  }

  _med(id) {
    return this._meds.find((m) => m.id === id);
  }

  get _people() {
    return this._data?.people || [];
  }

  _personName(entityId) {
    if (!entityId) return "";
    const person = this._people.find((p) => p.entity_id === entityId);
    if (person) return person.name;
    const slug = entityId.split(".").pop().replace(/_/g, " ");
    return slug.charAt(0).toUpperCase() + slug.slice(1);
  }

  // Who an as-needed dose is being logged for: the last pick, else the
  // person the medication belongs to, else the person the panel is filtered
  // to, else the person linked to this Home Assistant user, else the first.
  _selectedPerson(med) {
    const picked = this._prnPerson[med.id];
    if (picked) return picked;
    if (med.person) return med.person;
    const filter = this._activeFilter;
    if (filter !== "all") return filter;
    return this._data?.me || this._people[0]?.entity_id || null;
  }

  // The person filter only appears once a medication belongs to someone.
  get _filterAvailable() {
    return this._people.length > 0 && this._meds.some((m) => m.person);
  }

  // "all", or the person entity whose medications (plus shared ones) show.
  // Defaults to the person linked to this Home Assistant user.
  get _activeFilter() {
    if (!this._filterAvailable) return "all";
    const wanted = this._filter || this._data?.me || "all";
    if (wanted === "all") return "all";
    return this._people.some((p) => p.entity_id === wanted) ? wanted : "all";
  }

  _setFilter(value) {
    this._filter = value;
    try {
      localStorage.setItem(FILTER_KEY, value);
    } catch (_err) {
      // Private mode or storage disabled: the choice lasts until reload
    }
  }

  // Medications shown under the current person filter (shared ones always show)
  get _shown() {
    const filter = this._activeFilter;
    if (filter === "all") return this._meds;
    return this._meds.filter((m) => !m.person || m.person === filter);
  }

  // A small "for whom" tag, only needed when everyone's medications show
  _renderOwner(med) {
    if (!med.person || this._activeFilter !== "all") return nothing;
    return html`<span class="owner"><ha-icon icon="mdi:account-outline"></ha-icon>${this._personName(med.person)}</span>`;
  }

  _renderFilter() {
    if (!this._filterAvailable) return nothing;
    const active = this._activeFilter;
    const options = [["all", "Everyone"], ...this._people.map((p) => [p.entity_id, p.name])];
    return html`<div class="person-filter segmented small" role="radiogroup" aria-label="Show medications for">
      ${options.map(
        ([id, label]) => html`<button
          role="radio"
          aria-checked=${active === id ? "true" : "false"}
          class=${active === id ? "selected" : ""}
          @click=${() => this._setFilter(id)}
        >${label}</button>`
      )}
    </div>`;
  }

  _pickPerson(med, entityId) {
    this._prnPerson = { ...this._prnPerson, [med.id]: entityId };
  }

  _personStatus(med, entityId) {
    return med.prn?.people?.find((p) => p.person === entityId) || null;
  }

  _sameMoment(a, b) {
    return new Date(a).getTime() === new Date(b).getTime();
  }

  get _tz() {
    const locale = this.hass?.locale;
    if (locale && locale.time_zone === "local") return undefined;
    return this.hass?.config?.time_zone || undefined;
  }

  get _lang() {
    return this.hass?.locale?.language || this.hass?.language || undefined;
  }

  _fmt(iso, options) {
    if (!iso) return "—";
    const value = typeof iso === "string" ? new Date(iso) : iso;
    if (isNaN(value)) return "—";
    try {
      return new Intl.DateTimeFormat(this._lang, { timeZone: this._tz, ...options }).format(value);
    } catch (_e) {
      return value.toLocaleString();
    }
  }

  _time(iso) {
    return this._fmt(iso, { hour: "numeric", minute: "2-digit" });
  }

  _dateTime(iso) {
    return this._fmt(iso, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  _date(isoDate) {
    if (!isoDate) return "—";
    // Plain YYYY-MM-DD: show as a calendar date without time zone shifts
    const [y, m, d] = isoDate.split("T")[0].split("-").map(Number);
    return new Intl.DateTimeFormat(this._lang, { month: "short", day: "numeric", year: "numeric" }).format(
      new Date(y, m - 1, d)
    );
  }

  _hourOf(iso) {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: this._tz, hour: "numeric", hourCycle: "h23" }).formatToParts(new Date(iso));
    return Number(parts.find((p) => p.type === "hour")?.value || 0);
  }

  _dayKey(iso) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: this._tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
  }

  _clockTime(hhmm) {
    if (!hhmm) return "";
    const [h, m] = hhmm.split(":").map(Number);
    const d = new Date(2000, 0, 1, h, m);
    return new Intl.DateTimeFormat(this._lang, { hour: "numeric", minute: "2-digit" }).format(d);
  }

  _num(value) {
    if (value === null || value === undefined || value === "") return "—";
    const n = Number(value);
    return Number.isInteger(n) ? String(n) : n.toFixed(1);
  }

  _plural(n, word) {
    return `${this._num(n)} ${word}${Number(n) === 1 ? "" : "s"}`;
  }

  _scheduleText(med) {
    const times = (med.times || []).map((t) => this._clockTime(t)).join(", ");
    switch (med.frequency) {
      case "daily":
        return `Daily at ${times || "—"}`;
      case "every_n_hours":
        return `Every ${this._plural(med.interval_hours, "hour")} from ${this._clockTime(med.times?.[0]) || "—"}`;
      case "every_n_days":
        return `Every ${this._plural(med.interval_days, "day")} at ${times || "—"}`;
      case "weekly": {
        const day = med.start_date ? this._weekday(med.start_date) : "";
        return `Weekly${day ? ` on ${day}` : ""} at ${this._clockTime(med.times?.[0])}`;
      }
      case "monthly": {
        const dom = med.start_date ? Number(med.start_date.slice(8, 10)) : null;
        return `Monthly${dom ? ` on day ${dom}` : ""} at ${this._clockTime(med.times?.[0])}`;
      }
      case "as_needed": {
        const limits = [];
        if (med.max_doses_per_day) limits.push(`max ${med.max_doses_per_day} per 24 h`);
        if (med.min_hours_between) limits.push(`${this._num(med.min_hours_between)} h apart`);
        return `As needed${limits.length ? ` · ${limits.join(", ")}` : ""}`;
      }
      default:
        return med.frequency;
    }
  }

  _weekday(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    return new Intl.DateTimeFormat(this._lang, { weekday: "long" }).format(new Date(y, m - 1, d));
  }

  _isActive(med) {
    const today = this._dayKey(new Date().toISOString());
    if (med.start_date && med.start_date > today) return false;
    if (med.end_date && med.end_date < today) return false;
    return true;
  }

  // ----------------------------------------------------------------- actions

  async _call(service, data, success) {
    this._busy = true;
    try {
      await this.hass.callService(DOMAIN, service, data);
      if (success) this._showToast(success.message, success.undo);
      return true;
    } catch (err) {
      this._showToast(`Something went wrong: ${err?.message || err}`);
      return false;
    } finally {
      this._busy = false;
    }
  }

  _showToast(message, undo) {
    clearTimeout(this._toastTimer);
    this._toast = { message, undo };
    this._toastTimer = setTimeout(() => (this._toast = null), undo ? 7000 : 4000);
  }

  async _take(med, when, takenBy) {
    const data = { medication_id: med.id };
    if (when) data.datetime = when;
    if (takenBy) data.taken_by = takenBy;
    const who = takenBy ? ` for ${this._personName(takenBy)}` : "";
    const ok = await this._call("take_medication", data, {
      message: when
        ? `${med.name} logged as taken at ${this._dateTime(when)}${who}`
        : `${med.name} marked as taken${who}`,
      undo: () => (when ? this._undoAt(med.id, when) : this._undoLatest(med.id)),
    });
    return ok;
  }

  async _skip(med, when) {
    const data = { medication_id: med.id };
    if (when) data.datetime = when;
    await this._call("skip_medication", data, {
      message: when ? `${med.name} logged as skipped at ${this._dateTime(when)}` : `${med.name} skipped`,
      undo: () => (when ? this._undoAt(med.id, when) : this._undoLatest(med.id)),
    });
  }

  // Undo a dose logged for an earlier time: it isn't necessarily the newest record
  async _undoAt(medId, when) {
    this._toast = null;
    const rec = this._med(medId)?.history?.find((r) => this._sameMoment(r.timestamp, when));
    if (!rec) return;
    await this._call("delete_dose", { medication_id: medId, timestamp: rec.timestamp }, { message: "Undone" });
  }

  async _undoLatest(medId) {
    this._toast = null;
    const med = this._med(medId);
    const latest = med?.history?.[0];
    if (!latest) return;
    await this._call("delete_dose", { medication_id: medId, timestamp: latest.timestamp }, { message: "Undone" });
  }

  async _undoRecord(med, timestamp) {
    await this._call("delete_dose", { medication_id: med.id, timestamp }, { message: `${med.name} undone` });
  }

  async _takePrn(med) {
    const person = this._selectedPerson(med);
    const limits = (person && this._personStatus(med, person)) || med.prn;
    if (limits && !limits.can_take) {
      const until = limits.next_allowed ? ` until ${this._time(limits.next_allowed)}` : "";
      const who = person ? `${this._personName(person)}'s` : "Your";
      this._confirm({
        title: `Take ${med.name} anyway?`,
        text: `${who} limit says to wait${until}. Only take it if you're sure.`,
        action: "Take anyway",
        danger: true,
        run: () => this._take(med, undefined, person),
      });
      return;
    }
    await this._take(med, undefined, person);
  }

  _confirm(options) {
    this._openDialog({ type: "confirm", ...options });
  }

  async _runConfirm() {
    const dialog = this._dialog;
    this._popDialogs(dialog.closes || 1);
    await dialog.run();
  }

  // ------------------------------------------------------------------ render

  render() {
    return html`
      <div class="app ${this.narrow ? "narrow" : ""}">
        ${this._renderHeader()}
        <main>
          ${this._error
            ? html`<div class="card notice error"><ha-icon icon="mdi:alert-circle-outline"></ha-icon>${this._error}</div>`
            : !this._data
            ? html`<div class="loading">Loading medications…</div>`
            : !this._data.loaded
            ? this._renderNotLoaded()
            : this._meds.length && this._filterAvailable && !this._shown.length
            ? html`${this._renderFilter()}<div class="card empty small">
                <ha-icon icon="mdi:account-outline"></ha-icon>
                <p>No medications for ${this._personName(this._activeFilter)}.</p>
              </div>`
            : this._tab === "today"
            ? this._renderToday()
            : this._tab === "medications"
            ? this._renderMedications()
            : this._renderInsights()}
        </main>
        ${this._renderDialog()} ${this._renderToast()}
      </div>
    `;
  }

  _renderHeader() {
    return html`
      <header>
        <div class="toolbar">
          ${this._tab === HOME_TAB
            ? html`<ha-menu-button .hass=${this.hass} .narrow=${this.narrow}></ha-menu-button>`
            : html`<button class="icon-btn back" title="Back" aria-label="Back" @click=${() => this._back()}>
                <ha-icon icon="mdi:arrow-left"></ha-icon>
              </button>`}
          <div class="title">Medications</div>
          <button class="btn primary add" @click=${() => this._openEditor()}>
            <ha-icon icon="mdi:plus"></ha-icon><span>Add</span>
          </button>
        </div>
        <nav class="tabs" role="tablist">
          ${TABS.map(
            ([id, label, icon]) => html`<button
              role="tab"
              aria-selected=${this._tab === id}
              class=${this._tab === id ? "active" : ""}
              @click=${() => this._setTab(id)}
            >
              <ha-icon icon=${icon}></ha-icon><span>${label}</span>
            </button>`
          )}
        </nav>
      </header>
    `;
  }

  _renderNotLoaded() {
    return html`<div class="empty card">
      <ha-icon icon="mdi:puzzle-outline"></ha-icon>
      <h2>Medication Tracker isn't set up</h2>
      <p>Add the integration under Settings → Devices & services, then come back here.</p>
    </div>`;
  }

  // ------------------------------------------------------------------- today

  _todayEntries() {
    const entries = [];
    for (const med of this._shown) {
      for (const slot of med.today || []) entries.push({ med, slot });
    }
    entries.sort((a, b) => new Date(a.slot.scheduled) - new Date(b.slot.scheduled));
    return entries;
  }

  _renderToday() {
    const entries = this._todayEntries();
    const prn = this._shown.filter((m) => m.frequency === "as_needed" && this._isActive(m));
    const low = this._shown.filter((m) => m.supply?.enabled && m.supply.low);

    if (!this._meds.length) return this._renderFirstRun();

    const groups = PERIODS.map(([id, label, icon, from, to]) => ({
      id,
      label,
      icon,
      items: entries.filter(({ slot }) => {
        let h = this._hourOf(slot.scheduled);
        if (h < 5) h += 24;
        return h >= from && h < to;
      }),
    })).filter((g) => g.items.length);

    return html`
      ${this._renderFilter()}
      ${this._renderSummary(entries)}
      ${low.length ? this._renderRefillAlerts(low) : nothing}
      ${groups.length
        ? groups.map(
            (g) => html`<section class="period">
              <h3><ha-icon icon=${g.icon}></ha-icon>${g.label}</h3>
              <div class="dose-list">${g.items.map(({ med, slot }) => this._renderDose(med, slot))}</div>
            </section>`
          )
        : html`<div class="card empty small">
            <ha-icon icon="mdi:check-circle-outline"></ha-icon>
            <p>No scheduled doses today.</p>
          </div>`}
      ${prn.length
        ? html`<section class="period">
            <h3><ha-icon icon="mdi:hand-heart-outline"></ha-icon>As needed</h3>
            <div class="dose-list">${prn.map((m) => this._renderPrn(m))}</div>
          </section>`
        : nothing}
    `;
  }

  _renderFirstRun() {
    return html`<div class="empty card">
      <ha-icon icon="mdi:pill"></ha-icon>
      <h2>No medications yet</h2>
      <p>Add your first medication to start tracking doses, reminders and refills.</p>
      <button class="btn primary" @click=${() => this._openEditor()}>
        <ha-icon icon="mdi:plus"></ha-icon><span>Add medication</span>
      </button>
    </div>`;
  }

  _renderSummary(entries) {
    const total = entries.length;
    const taken = entries.filter((e) => e.slot.status === "taken").length;
    const handled = entries.filter((e) => ["taken", "skipped"].includes(e.slot.status)).length;
    const pct = total ? Math.round((taken / total) * 100) : 0;
    const now = Date.now();
    const next = entries.find((e) => ["due", "overdue", "upcoming"].includes(e.slot.status));
    const attention = entries.filter((e) => ["due", "overdue"].includes(e.slot.status)).length;
    const r = 34;
    const circumference = 2 * Math.PI * r;
    const reminders = this._data.reminders || {};

    let headline;
    if (!total) headline = "Nothing scheduled today";
    else if (handled === total) headline = taken === total ? "All done for today" : "All doses handled";
    else if (attention) headline = `${attention} dose${attention === 1 ? "" : "s"} need${attention === 1 ? "s" : ""} attention`;
    else headline = "You're on track";

    return html`<div class="card summary">
      <div class="ring" role="img" aria-label="${taken} of ${total} doses taken">
        <svg viewBox="0 0 80 80">
          <circle class="track" cx="40" cy="40" r=${r}></circle>
          <circle
            class="value"
            cx="40"
            cy="40"
            r=${r}
            stroke-dasharray=${circumference}
            stroke-dashoffset=${circumference * (1 - (total ? taken / total : 0))}
          ></circle>
        </svg>
        <div class="ring-label"><strong>${taken}</strong><span>of ${total}</span></div>
      </div>
      <div class="summary-text">
        <div class="headline">${headline}</div>
        <div class="sub">
          ${next
            ? html`Next: <strong>${next.med.name}</strong> ${new Date(next.slot.scheduled) <= now ? "now" : `at ${this._time(next.slot.scheduled)}`}`
            : total
            ? html`${pct}% of today's doses taken`
            : html`Enjoy your day`}
        </div>
        <a class="reminder-chip ${reminders.enabled ? "on" : ""}" href="/config/integrations/integration/${DOMAIN}">
          <ha-icon icon=${reminders.enabled ? "mdi:bell-ring-outline" : "mdi:bell-off-outline"}></ha-icon>
          ${reminders.enabled ? "Phone reminders on" : "Set up phone reminders"}
        </a>
      </div>
    </div>`;
  }

  _renderRefillAlerts(meds) {
    return html`<div class="alerts">
      ${meds.map(
        (m) => html`<div class="card alert">
          <ha-icon icon="mdi:package-variant"></ha-icon>
          <div class="alert-text">
            <strong>Refill ${m.name}</strong>
            <span>${this._num(m.supply.current)} left${m.supply.days_remaining != null ? ` · about ${this._plural(m.supply.days_remaining, "day")}` : ""}</span>
          </div>
          <button class="btn" @click=${() => this._openRefill(m)}>Refill</button>
        </div>`
      )}
    </div>`;
  }

  _renderDose(med, slot) {
    const status = slot.status;
    const done = status === "taken" || status === "skipped";
    const detail =
      status === "taken"
        ? `Taken at ${this._time(slot.record_timestamp)}`
        : status === "skipped"
        ? `Skipped at ${this._time(slot.record_timestamp)}`
        : med.dosage;
    return html`<div class="card dose status-${status}">
      <div class="dose-time">
        <span>${this._time(slot.scheduled)}</span>
        <span class="chip ${status}">${SLOT_LABELS[status] || status}</span>
      </div>
      <div class="dose-body">
        <div class="dose-name">${med.name}${this._renderOwner(med)}</div>
        <div class="dose-detail">${done ? html`${med.dosage} · ${detail}` : detail}</div>
        ${med.notes && !done ? html`<div class="dose-notes">${med.notes}</div>` : nothing}
      </div>
      <div class="dose-actions">
        ${done
          ? html`<button class="btn text" ?disabled=${this._busy} @click=${() => this._undoRecord(med, slot.record_timestamp)}>
              <ha-icon icon="mdi:undo"></ha-icon><span>Undo</span>
            </button>`
          : status === "missed"
          ? html`<button class="btn" ?disabled=${this._busy} @click=${() => this._take(med, slot.scheduled)}>Log dose</button>`
          : html`
              <button class="btn text" ?disabled=${this._busy} @click=${() => this._skip(med)}>Skip</button>
              <button class="btn primary" ?disabled=${this._busy} @click=${() => this._take(med)}>
                <ha-icon icon="mdi:check"></ha-icon><span>Take</span>
              </button>
            `}
      </div>
    </div>`;
  }

  _renderPrn(med) {
    const prn = med.prn || {};
    const person = this._selectedPerson(med);
    const own = person ? this._personStatus(med, person) : null;
    const limits = own || prn;
    const taken24 = own ? own.taken_24h : prn.taken_24h;
    const last = own ? own.last_taken : med.last_taken;
    const parts = [];
    if (prn.max_doses_per_day) parts.push(`${taken24} of ${prn.max_doses_per_day} in 24 h`);
    else if (taken24) parts.push(`${taken24} in the last 24 h`);
    if (last) parts.push(`last ${this._dateTime(last)}`);
    const blocked = limits.can_take === false;
    return html`<div class="card dose prn ${blocked ? "blocked" : ""}">
      <div class="dose-time">
        <ha-icon icon="mdi:pill"></ha-icon>
      </div>
      <div class="dose-body">
        <div class="dose-name">${med.name}${this._renderOwner(med)}</div>
        <div class="dose-detail">${med.dosage}${parts.length ? ` · ${parts.join(" · ")}` : ""}</div>
        ${blocked && limits.next_allowed
          ? html`<div class="dose-notes warn">${person ? `${this._personName(person)}'s next` : "Next"} dose allowed at ${this._time(limits.next_allowed)}</div>`
          : nothing}
        ${med.person ? nothing : this._renderPersonPicker(med, person)}
      </div>
      <div class="dose-actions">
        <button class="btn ${blocked ? "" : "primary"}" ?disabled=${this._busy} @click=${() => this._takePrn(med)}>
          <ha-icon icon="mdi:check"></ha-icon><span>Take</span>
        </button>
      </div>
    </div>`;
  }

  _renderPersonPicker(med, selected) {
    if (!this._people.length) return nothing;
    return html`<div class="segmented small people" role="group" aria-label="Who is taking it">
      ${this._people.map(
        (p) => html`<button
          class=${p.entity_id === selected ? "selected" : ""}
          aria-pressed=${p.entity_id === selected ? "true" : "false"}
          @click=${() => this._pickPerson(med, p.entity_id)}
        >${p.name}</button>`
      )}
    </div>`;
  }

  // ------------------------------------------------------------- medications

  _renderMedications() {
    if (!this._meds.length) return this._renderFirstRun();
    const active = this._shown.filter((m) => this._isActive(m));
    const inactive = this._shown.filter((m) => !this._isActive(m));
    return html`
      ${this._renderFilter()}
      <div class="grid">${active.map((m) => this._renderMedCard(m))}</div>
      ${inactive.length
        ? html`<h3 class="section-title">Not active</h3>
            <div class="grid">${inactive.map((m) => this._renderMedCard(m))}</div>`
        : nothing}
    `;
  }

  _renderMedCard(med) {
    const supply = med.supply || {};
    const active = this._isActive(med);
    const fill =
      supply.enabled && supply.days_remaining != null
        ? Math.max(4, Math.min(100, (supply.days_remaining / Math.max(supply.threshold_days * 3, 1)) * 100))
        : 0;
    return html`<div class="card med ${active ? "" : "inactive"}">
      <div class="med-head">
        <div class="med-icon"><ha-icon icon=${med.frequency === "as_needed" ? "mdi:hand-heart-outline" : "mdi:pill"}></ha-icon></div>
        <div class="med-title">
          <div class="med-name">${med.name}${this._renderOwner(med)}</div>
          <div class="med-dosage">${med.dosage}</div>
        </div>
        ${active && med.frequency !== "as_needed"
          ? html`<span class="chip ${med.status}">${STATUS_LABELS[med.status] || med.status}</span>`
          : !active
          ? html`<span class="chip">${med.end_date && med.end_date < this._dayKey(new Date().toISOString()) ? "Ended" : "Starts " + this._date(med.start_date)}</span>`
          : nothing}
      </div>
      <div class="med-schedule"><ha-icon icon="mdi:clock-outline"></ha-icon>${this._scheduleText(med)}</div>
      ${med.next_due && med.frequency !== "as_needed" && active
        ? html`<div class="med-line"><ha-icon icon="mdi:calendar-arrow-right"></ha-icon>Next ${this._dateTime(med.next_due)}</div>`
        : nothing}
      ${med.last_taken
        ? html`<div class="med-line"><ha-icon icon="mdi:history"></ha-icon>Last taken ${this._dateTime(med.last_taken)}</div>`
        : nothing}
      ${!med.reminders_enabled && med.frequency !== "as_needed"
        ? html`<div class="med-line muted"><ha-icon icon="mdi:bell-off-outline"></ha-icon>Reminders off</div>`
        : nothing}
      ${med.notes ? html`<div class="med-notes">${med.notes}</div>` : nothing}
      ${supply.enabled
        ? html`<div class="supply ${supply.low ? "low" : ""}">
            <div class="supply-row">
              <span><strong>${this._num(supply.current)}</strong> left</span>
              <span>${supply.days_remaining != null ? `~${this._plural(supply.days_remaining, "day")}` : ""}</span>
            </div>
            <div class="bar"><div style="width:${fill}%"></div></div>
            ${supply.estimated_refill_date ? html`<div class="supply-row muted"><span>Refill by ${this._date(supply.estimated_refill_date)}</span></div>` : nothing}
          </div>`
        : nothing}
      ${med.frequency !== "as_needed" && med.stats
        ? html`<div class="med-stats">
            <div><strong>${med.stats.rate_7d == null ? "—" : `${Math.round(med.stats.rate_7d)}%`}</strong><span>7 days</span></div>
            <div><strong>${med.stats.rate_30d == null ? "—" : `${Math.round(med.stats.rate_30d)}%`}</strong><span>30 days</span></div>
            <div><strong>${med.stats.streak ?? 0}</strong><span>day streak</span></div>
          </div>`
        : nothing}
      <div class="med-actions">
        <button class="btn text" @click=${() => this._openEditor(med)}><ha-icon icon="mdi:pencil-outline"></ha-icon><span>Edit</span></button>
        <button class="btn text" @click=${() => this._openHistory(med)}><ha-icon icon="mdi:history"></ha-icon><span>History</span></button>
        ${supply.enabled
          ? html`<button class="btn text" @click=${() => this._openRefill(med)}><ha-icon icon="mdi:package-variant-plus"></ha-icon><span>Refill</span></button>`
          : nothing}
      </div>
    </div>`;
  }

  // ---------------------------------------------------------------- insights

  _renderInsights() {
    const scheduled = this._shown.filter((m) => m.frequency !== "as_needed");
    const prn = this._shown.filter((m) => m.frequency === "as_needed");
    if (!this._meds.length) return this._renderFirstRun();

    let taken = 0;
    let resolved = 0;
    let missed = 0;
    for (const m of scheduled) {
      taken += m.stats.taken_30d;
      missed += m.stats.missed_30d;
      resolved += m.stats.taken_30d + m.stats.skipped_30d + m.stats.missed_30d;
    }
    const overall = resolved ? Math.round((taken / resolved) * 100) : null;

    return html`
      ${this._renderFilter()}
      ${scheduled.length
        ? html`<div class="card overview">
            <div class="big">${overall == null ? "—" : `${overall}%`}</div>
            <div>
              <div class="headline">30-day adherence</div>
              <div class="sub">${taken} doses taken · ${missed} missed across ${this._plural(scheduled.length, "medication")}</div>
            </div>
          </div>`
        : nothing}
      ${scheduled.map((m) => this._renderInsightRow(m))}
      ${prn.length
        ? html`<h3 class="section-title">As needed · last 30 days</h3>
            ${prn.map((m) => this._renderPrnInsight(m))}`
        : nothing}
      <div class="legend">
        <span><i class="cell full"></i>All taken</span>
        <span><i class="cell partial"></i>Some taken</span>
        <span><i class="cell skipped"></i>Skipped</span>
        <span><i class="cell missed"></i>Missed</span>
        <span><i class="cell none"></i>Nothing due</span>
      </div>
    `;
  }

  _cellClass(day) {
    if (!day.expected) return "none";
    const resolved = day.taken + day.skipped + day.missed;
    if (day.taken === day.expected) return "full";
    if (day.missed && !day.taken) return "missed";
    if (day.taken) return "partial";
    if (day.skipped && !day.missed) return "skipped";
    if (!resolved) return "pending";
    return "missed";
  }

  _renderInsightRow(med) {
    const s = med.stats;
    return html`<div class="card insight">
      <div class="insight-head">
        <div>
          <div class="med-name">${med.name}</div>
          <div class="med-dosage">${this._scheduleText(med)}</div>
        </div>
        <div class="insight-rate">${s.rate_30d == null ? "—" : `${Math.round(s.rate_30d)}%`}</div>
      </div>
      <div class="strip">
        ${s.daily.map((day) => {
          const label = `${this._date(day.date)}: ${day.expected ? `${day.taken}/${day.expected} taken${day.missed ? `, ${day.missed} missed` : ""}${day.skipped ? `, ${day.skipped} skipped` : ""}` : "nothing due"}`;
          return day.expected
            ? html`<i
                class="cell clickable ${this._cellClass(day)}"
                role="button"
                tabindex="0"
                title=${label}
                aria-label=${label}
                @click=${() => this._openDay(med, day.date)}
                @keydown=${(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), this._openDay(med, day.date))}
              ></i>`
            : html`<i class="cell none" title=${label}></i>`;
        })}
      </div>
      <div class="insight-foot">
        <span>7 days: <strong>${s.rate_7d == null ? "—" : `${Math.round(s.rate_7d)}%`}</strong></span>
        <span>🔥 <strong>${s.streak ?? 0}</strong> day streak</span>
        <span>${s.taken_30d} taken · ${s.skipped_30d} skipped · ${s.missed_30d} missed</span>
      </div>
      ${s.missed_30d ? html`<div class="insight-hint">Tap a day to log doses you missed.</div>` : nothing}
    </div>`;
  }

  _renderPrnInsight(med) {
    const max = Math.max(1, ...med.stats.daily.map((d) => d.taken));
    const total = med.stats.daily.reduce((sum, d) => sum + d.taken, 0);
    return html`<div class="card insight">
      <div class="insight-head">
        <div>
          <div class="med-name">${med.name}</div>
          <div class="med-dosage">${this._plural(total, "dose")} in 30 days</div>
        </div>
      </div>
      ${this._renderPrnPeople(med)}
      <div class="bars">
        ${med.stats.daily.map(
          (d) => html`<i style="height:${d.taken ? Math.max(12, (d.taken / max) * 100) : 4}%" class=${d.taken ? "" : "zero"} title="${this._date(d.date)}: ${d.taken}"></i>`
        )}
      </div>
    </div>`;
  }

  _renderPrnPeople(med) {
    const people = (med.prn?.people || []).filter((p) => p.taken_30d);
    if (!people.length) return nothing;
    return html`<div class="people-table">
      ${people.map(
        (p) => html`<div class="people-row">
          <span class="people-name">${this._personName(p.person)}</span>
          <span>${p.taken_24h} <small>24 h</small></span>
          <span>${p.taken_7d} <small>7 d</small></span>
          <span>${p.taken_30d} <small>30 d</small></span>
          <span class="muted">${p.last_taken ? `last ${this._dateTime(p.last_taken)}` : ""}</span>
        </div>`
      )}
    </div>`;
  }

  // ----------------------------------------------------------------- dialogs

  _renderDialog() {
    const d = this._dialog;
    if (!d) return nothing;
    let body;
    if (d.type === "editor") body = this._renderEditor();
    else if (d.type === "history") body = this._renderHistory();
    else if (d.type === "refill") body = this._renderRefill();
    else if (d.type === "confirm") body = this._renderConfirm();
    else if (d.type === "day") body = this._renderDay();
    return html`<div class="scrim" @click=${(e) => e.target === e.currentTarget && this._closeDialog()}>
      <div class="dialog ${d.type}" role="dialog" aria-modal="true">${body}</div>
    </div>`;
  }

  _closeDialog() {
    if (!this._busy) this._popDialogs();
  }

  _dialogHeader(title) {
    return html`<div class="dialog-head">
      <h2>${title}</h2>
      <button class="icon-btn" title="Close" @click=${() => this._closeDialog()}><ha-icon icon="mdi:close"></ha-icon></button>
    </div>`;
  }

  _renderConfirm() {
    const d = this._dialog;
    return html`${this._dialogHeader(d.title)}
      <div class="dialog-body"><p>${d.text}</p></div>
      <div class="dialog-foot">
        <button class="btn text" @click=${() => this._closeDialog()}>Cancel</button>
        <button class="btn ${d.danger ? "danger" : "primary"}" @click=${() => this._runConfirm()}>${d.action}</button>
      </div>`;
  }

  // Editor -------------------------------------------------------------------

  _openEditor(med) {
    if (med) {
      this._form = {
        name: med.name,
        dosage: med.dosage,
        notes: med.notes || "",
        frequency: med.frequency,
        times: med.times?.length ? [...med.times] : ["08:00"],
        interval_hours: med.interval_hours ?? 8,
        interval_days: med.interval_days ?? 2,
        start_date: med.start_date || "",
        end_date: med.end_date || "",
        max_doses_per_day: med.max_doses_per_day ?? "",
        min_hours_between: med.min_hours_between ?? "",
        reminders_enabled: med.reminders_enabled !== false,
        person: med.person || "",
        reminder_targets: [...(med.reminder_targets || [])],
        low_supply_alerts: med.low_supply_alerts ?? this._data?.reminders?.low_supply_default ?? true,
        low_supply_targets: [...(med.low_supply_targets || [])],
        supply_tracking_enabled: !!med.supply?.enabled,
        current_supply: med.supply?.current ?? "",
        pills_per_dose: med.supply?.pills_per_dose ?? 1,
        refill_reminder_threshold: med.supply?.threshold_days ?? 7,
        show_refill_on_calendar: !!med.supply?.show_on_calendar,
      };
    } else {
      // A new medication starts out belonging to whoever the panel is filtered to
      const filter = this._activeFilter;
      this._form = {
        ...EMPTY_FORM(),
        person: filter === "all" ? "" : filter,
        low_supply_alerts: this._data?.reminders?.low_supply_default ?? true,
      };
    }
    this._formErrors = {};
    this._openDialog({ type: "editor", id: med?.id || null });
  }

  _set(field, value) {
    this._form = { ...this._form, [field]: value };
    if (this._formErrors[field]) this._formErrors = { ...this._formErrors, [field]: undefined };
  }

  _setFrequency(freq) {
    const form = { ...this._form, frequency: freq };
    if (["every_n_hours", "weekly", "monthly"].includes(freq)) form.times = [form.times[0] || "08:00"];
    if (!form.times.length) form.times = ["08:00"];
    this._form = form;
  }

  _setTime(i, value) {
    const times = [...this._form.times];
    times[i] = value;
    this._set("times", times);
  }

  _addTime() {
    const last = this._form.times[this._form.times.length - 1] || "08:00";
    const [h, m] = last.split(":").map(Number);
    const next = `${String((h + 12) % 24).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    this._set("times", [...this._form.times, next]);
  }

  _removeTime(i) {
    this._set("times", this._form.times.filter((_t, idx) => idx !== i));
  }

  _validate() {
    const f = this._form;
    const errors = {};
    if (!f.name.trim()) errors.name = "Enter a name";
    if (!f.dosage.trim()) errors.dosage = "Enter a dosage, e.g. 10 mg or 2 tablets";
    if (f.frequency !== "as_needed") {
      if (!f.times.length || f.times.some((t) => !t)) errors.times = "Add at least one time";
      else if (new Set(f.times).size !== f.times.length) errors.times = "Times must be different";
    }
    if (f.frequency === "every_n_hours" && !(Number(f.interval_hours) >= 0.25)) errors.interval_hours = "Enter hours between doses";
    if (f.frequency === "every_n_days" && !(Number(f.interval_days) >= 1)) errors.interval_days = "Enter days between doses";
    if (["weekly", "monthly", "every_n_days"].includes(f.frequency) && !f.start_date && !this._dialog.id)
      errors.start_date = "Pick the first day so the schedule knows where to start";
    if (f.start_date && f.end_date && f.end_date < f.start_date) errors.end_date = "End date is before the start date";
    if (f.supply_tracking_enabled && (f.current_supply === "" || Number(f.current_supply) < 0)) errors.current_supply = "Enter how many you have";
    this._formErrors = errors;
    return !Object.keys(errors).length;
  }

  async _saveEditor() {
    if (!this._validate()) return;
    const f = this._form;
    const dialog = this._dialog;
    const editing = dialog.id;
    const scheduled = f.frequency !== "as_needed";
    const times = scheduled ? [...f.times].sort() : [];
    const payload = {
      name: f.name.trim(),
      dosage: f.dosage.trim(),
      notes: f.notes.trim(),
      frequency: f.frequency,
      times,
      interval_hours: f.frequency === "every_n_hours" ? Number(f.interval_hours) : null,
      interval_days: f.frequency === "every_n_days" ? Number(f.interval_days) : null,
      max_doses_per_day: f.frequency === "as_needed" && f.max_doses_per_day !== "" ? Number(f.max_doses_per_day) : 0,
      min_hours_between: f.frequency === "as_needed" && f.min_hours_between !== "" ? Number(f.min_hours_between) : 0,
      reminders_enabled: !!f.reminders_enabled,
      person: f.person || "",
      reminder_targets: f.reminder_targets,
      low_supply_alerts: !!f.low_supply_alerts,
      low_supply_targets: f.low_supply_targets,
      supply_tracking_enabled: !!f.supply_tracking_enabled,
      pills_per_dose: Number(f.pills_per_dose) || 1,
      refill_reminder_threshold: Math.max(1, Math.round(Number(f.refill_reminder_threshold) || 7)),
      show_refill_on_calendar: !!f.show_refill_on_calendar,
    };
    if (f.supply_tracking_enabled && f.current_supply !== "") payload.current_supply = Number(f.current_supply);
    if (f.start_date) payload.start_date = f.start_date;
    if (editing) {
      payload.medication_id = editing;
      payload.end_date = f.end_date || "";
    } else if (f.end_date) {
      payload.end_date = f.end_date;
    }
    const ok = await this._call(editing ? "update_medication" : "add_medication", payload, {
      message: editing ? `${payload.name} updated` : `${payload.name} added`,
    });
    // It may already be closed (back was pressed while saving)
    if (ok && this._dialog === dialog) this._popDialogs();
  }

  _field(label, field, options = {}) {
    const f = this._form;
    const error = this._formErrors[field];
    return html`<label class="field ${error ? "invalid" : ""} ${options.class || ""}">
      <span class="label">${label}</span>
      ${options.textarea
        ? html`<textarea rows="2" .value=${f[field] ?? ""} placeholder=${options.placeholder || ""} @input=${(e) => this._set(field, e.target.value)}></textarea>`
        : html`<input
            type=${options.type || "text"}
            .value=${f[field] ?? ""}
            min=${options.min ?? nothing}
            step=${options.step ?? nothing}
            placeholder=${options.placeholder || ""}
            @input=${(e) => this._set(field, e.target.value)}
          />`}
      ${options.hint && !error ? html`<span class="hint">${options.hint}</span>` : nothing}
      ${error ? html`<span class="error-text">${error}</span>` : nothing}
    </label>`;
  }

  _renderOwnerField() {
    if (!this._people.length) return nothing;
    const f = this._form;
    const options = [["", "Shared"], ...this._people.map((p) => [p.entity_id, p.name])];
    return html`<div class="field">
      <span class="label">For</span>
      <div class="segmented small people" role="radiogroup" aria-label="Who this medication is for">
        ${options.map(
          ([id, label]) => html`<button
            role="radio"
            aria-checked=${f.person === id ? "true" : "false"}
            class=${f.person === id ? "selected" : ""}
            @click=${() => this._set("person", id)}
          >${label}</button>`
        )}
      </div>
      <span class="hint">${f.person
        ? "Shows under this person's filter"
        : f.frequency === "as_needed"
        ? "Anyone can take it; pick who each time"
        : "Shows for everyone"}</span>
    </div>`;
  }

  // "mobile_app_alexs_pixel" -> "Alexs pixel"
  _phoneName(target) {
    const name = target.replace(/^notify\./, "").replace(/^mobile_app_/, "").replace(/_/g, " ");
    return name.charAt(0).toUpperCase() + name.slice(1);
  }

  _togglePhone(field, target) {
    const current = this._form[field] || [];
    this._set(
      field,
      current.includes(target) ? current.filter((t) => t !== target) : [...current, target]
    );
  }

  // Pick the phones for one kind of notification; none picked = the defaults
  _renderPhones(field) {
    const picked = this._form[field] || [];
    const reminders = this._data?.reminders || {};
    const defaults = reminders.targets || [];
    const options = [...new Set([...(reminders.available || []), ...picked])];
    if (!options.length) {
      return html`<div class="hint phones-hint">No phones found. Install the Home Assistant app on a phone to get notifications.</div>`;
    }
    const hint = picked.length
      ? "Only the phones picked here"
      : defaults.length
      ? `None picked: uses the default phones (${defaults.map((t) => this._phoneName(t)).join(", ")})`
      : "Pick at least one phone; no default phones are set under Configure";
    return html`<div class="phones">
      <div class="segmented small" role="group" aria-label="Send to">
        ${options.map(
          (t) => html`<button
            class=${picked.includes(t) ? "selected" : ""}
            aria-pressed=${picked.includes(t) ? "true" : "false"}
            title=${`notify.${t}`}
            @click=${() => this._togglePhone(field, t)}
          >${this._phoneName(t)}</button>`
        )}
      </div>
      <span class="hint ${!picked.length && !defaults.length ? "warn" : ""}">${hint}</span>
    </div>`;
  }

  _toggle(label, field, hint) {
    return html`<label class="switch-row">
      <span>
        <span class="label">${label}</span>
        ${hint ? html`<span class="hint">${hint}</span>` : nothing}
      </span>
      <input type="checkbox" class="switch" .checked=${!!this._form[field]} @change=${(e) => this._set(field, e.target.checked)} />
    </label>`;
  }

  _renderEditor() {
    const f = this._form;
    const editing = this._dialog.id;
    const multi = ["daily", "every_n_days"].includes(f.frequency);
    const timesLabel =
      f.frequency === "every_n_hours" ? "First dose at" : multi ? "Times" : "Time";
    const startHint = {
      weekly: f.start_date ? `Repeats every ${this._weekday(f.start_date)}` : "The weekday of this date sets the schedule",
      monthly: f.start_date ? `Repeats on day ${Number(f.start_date.slice(8, 10))} of each month` : "The day of the month sets the schedule",
      every_n_days: "Doses fall on this date and every N days after",
    }[f.frequency];

    return html`${this._dialogHeader(editing ? `Edit ${f.name || "medication"}` : "Add medication")}
      <div class="dialog-body form">
        <div class="row">
          ${this._field("Name", "name", { placeholder: "e.g. Metformin" })}
          ${this._field("Dosage", "dosage", { placeholder: "e.g. 500 mg" })}
        </div>
        ${this._renderOwnerField()}

        <div class="form-section">
          <div class="section-label">Schedule</div>
          <div class="segmented" role="radiogroup">
            ${FREQUENCIES.map(
              ([id, label]) => html`<button
                role="radio"
                aria-checked=${f.frequency === id}
                class=${f.frequency === id ? "selected" : ""}
                @click=${() => this._setFrequency(id)}
              >
                ${label}
              </button>`
            )}
          </div>

          ${f.frequency === "every_n_hours"
            ? this._field("Hours between doses", "interval_hours", { type: "number", min: 0.25, step: 0.5 })
            : nothing}
          ${f.frequency === "every_n_days"
            ? this._field("Days between doses", "interval_days", { type: "number", min: 1, step: 1 })
            : nothing}

          ${f.frequency !== "as_needed"
            ? html`<div class="field ${this._formErrors.times ? "invalid" : ""}">
                <span class="label">${timesLabel}</span>
                <div class="times">
                  ${f.times.map(
                    (t, i) => html`<span class="time-chip">
                      <input type="time" .value=${t} @input=${(e) => this._setTime(i, e.target.value)} />
                      ${multi && f.times.length > 1
                        ? html`<button class="icon-btn small" title="Remove time" @click=${() => this._removeTime(i)}><ha-icon icon="mdi:close"></ha-icon></button>`
                        : nothing}
                    </span>`
                  )}
                  ${multi
                    ? html`<button class="btn text" @click=${() => this._addTime()}><ha-icon icon="mdi:plus"></ha-icon><span>Add time</span></button>`
                    : nothing}
                </div>
                ${this._formErrors.times ? html`<span class="error-text">${this._formErrors.times}</span>` : nothing}
              </div>`
            : html`<div class="row">
                ${this._field("Max doses per 24 h", "max_doses_per_day", { type: "number", min: 0, step: 1, hint: "Leave empty for no limit" })}
                ${this._field("Min hours between", "min_hours_between", { type: "number", min: 0, step: 0.5, hint: "Leave empty for no limit" })}
              </div>`}

          <div class="row">
            ${this._field(f.frequency === "weekly" || f.frequency === "monthly" ? "First dose on" : "Start date", "start_date", {
              type: "date",
              hint: startHint || (editing ? "" : "Defaults to today"),
            })}
            ${this._field("End date", "end_date", { type: "date", hint: "Optional" })}
          </div>
        </div>

        ${f.frequency !== "as_needed"
          ? html`<div class="form-section">
              ${this._toggle("Phone reminders", "reminders_enabled", "Notify when a dose is due")}
              ${f.reminders_enabled ? this._renderPhones("reminder_targets") : nothing}
            </div>`
          : nothing}

        <div class="form-section">
          ${this._toggle("Track supply", "supply_tracking_enabled", "Count down with each dose and warn before you run out")}
          ${f.supply_tracking_enabled
            ? html`<div class="row three">
                ${this._field("On hand", "current_supply", { type: "number", min: 0, step: 0.5 })}
                ${this._field("Per dose", "pills_per_dose", { type: "number", min: 0.5, step: 0.5 })}
                ${this._field("Warn at (days)", "refill_reminder_threshold", { type: "number", min: 1, step: 1 })}
              </div>
              ${this._toggle("Low-stock alert", "low_supply_alerts", "Notify when supply drops to the warn-at level")}
              ${f.low_supply_alerts ? this._renderPhones("low_supply_targets") : nothing}
              ${this._toggle("Show refill date on calendar", "show_refill_on_calendar")}`
            : nothing}
        </div>

        ${this._field("Notes", "notes", { textarea: true, placeholder: "e.g. Take with food" })}
      </div>
      <div class="dialog-foot">
        ${editing
          ? html`<button class="btn danger text" @click=${() => this._confirmDelete(editing)}>
              <ha-icon icon="mdi:delete-outline"></ha-icon><span>Delete</span>
            </button>`
          : nothing}
        <span class="spacer"></span>
        <button class="btn text" @click=${() => this._closeDialog()}>Cancel</button>
        <button class="btn primary" ?disabled=${this._busy} @click=${() => this._saveEditor()}>${editing ? "Save" : "Add"}</button>
      </div>`;
  }

  _confirmDelete(id) {
    const med = this._med(id);
    this._confirm({
      title: `Delete ${med?.name || "medication"}?`,
      text: "This removes the medication, its entities and its dose history. It can't be undone.",
      action: "Delete",
      danger: true,
      closes: 2, // the confirmation and the editor under it
      run: () => this._call("remove_medication", { medication_id: id }, { message: `${med?.name || "Medication"} deleted` }),
    });
  }

  // History ------------------------------------------------------------------

  _openHistory(med) {
    const now = new Date();
    now.setSeconds(0, 0);
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    this._openDialog({
      type: "history",
      id: med.id,
      when: local,
      taken: true,
      person: med.frequency === "as_needed" ? this._selectedPerson(med) : null,
    });
  }

  async _logPast() {
    const d = this._dialog;
    const med = this._med(d.id);
    if (!med || !d.when) return;
    const data = { medication_id: med.id, datetime: new Date(d.when).toISOString() };
    if (d.taken && d.person) data.taken_by = d.person;
    const who = d.taken && d.person ? ` (${this._personName(d.person)})` : "";
    const ok = await this._call(d.taken ? "take_medication" : "skip_medication", data, {
      message: `Logged ${d.taken ? "dose" : "skip"} for ${this._dateTime(new Date(d.when))}${who}`,
    });
    // Saved, so there's nothing unsaved left in this form
    if (ok && this._dialog?.type === "history") this._patchDialog({ pristine: this._formValues(this._dialog) });
  }

  _renderHistory() {
    const d = this._dialog;
    const med = this._med(d.id);
    if (!med) return html`${this._dialogHeader("History")}<div class="dialog-body"><p>This medication no longer exists.</p></div>`;
    const days = new Map();
    for (const rec of med.history || []) {
      const key = this._dayKey(rec.timestamp);
      if (!days.has(key)) days.set(key, []);
      days.get(key).push(rec);
    }
    return html`${this._dialogHeader(`${med.name} history`)}
      <div class="dialog-body">
        <div class="log-past">
          <div class="section-label">Log a past dose</div>
          <div class="log-row">
            <input type="datetime-local" .value=${d.when} @input=${(e) => this._patchDialog({ when: e.target.value })} />
            <div class="segmented small">
              <button class=${d.taken ? "selected" : ""} @click=${() => this._patchDialog({ taken: true })}>Taken</button>
              <button class=${!d.taken ? "selected" : ""} @click=${() => this._patchDialog({ taken: false })}>Skipped</button>
            </div>
            <button class="btn primary" ?disabled=${this._busy || !d.when} @click=${() => this._logPast()}>Log</button>
          </div>
          ${med.frequency === "as_needed" && d.taken && this._people.length
            ? html`<div class="log-row">
                <span class="muted">Taken by</span>
                <div class="segmented small people">
                  ${this._people.map(
                    (p) => html`<button class=${d.person === p.entity_id ? "selected" : ""} @click=${() => this._patchDialog({ person: p.entity_id })}>${p.name}</button>`
                  )}
                </div>
              </div>`
            : nothing}
        </div>
        ${days.size
          ? [...days.entries()].map(
              ([day, records]) => html`<div class="history-day">
                <div class="history-date">${this._date(day)}</div>
                ${records.map(
                  (rec) => html`<div class="history-row">
                    <ha-icon class=${rec.taken ? "ok" : "skip"} icon=${rec.taken ? "mdi:check-circle" : "mdi:debug-step-over"}></ha-icon>
                    <span class="history-time">${this._time(rec.timestamp)}</span>
                    <span class="history-kind">${rec.taken ? "Taken" : "Skipped"}${rec.taken_by ? ` · ${this._personName(rec.taken_by)}` : ""}${rec.notes ? ` · ${rec.notes}` : ""}</span>
                    <button class="icon-btn small" title="Delete record" ?disabled=${this._busy} @click=${() => this._confirmDeleteRecord(med, rec)}>
                      <ha-icon icon="mdi:delete-outline"></ha-icon>
                    </button>
                  </div>`
                )}
              </div>`
            )
          : html`<p class="muted">No doses in the last 90 days.</p>`}
      </div>`;
  }

  // Day (from the 30-day grid) ------------------------------------------------

  _openDay(med, date) {
    this._openDialog({ type: "day", id: med.id, date });
  }

  _renderDay() {
    const d = this._dialog;
    const med = this._med(d.id);
    if (!med) return html`${this._dialogHeader("Day")}<div class="dialog-body"><p>This medication no longer exists.</p></div>`;
    const slots = (med.slots || []).filter((slot) => this._dayKey(slot.scheduled) === d.date);
    return html`${this._dialogHeader(`${med.name} · ${this._date(d.date)}`)}
      <div class="dialog-body">
        ${slots.length
          ? slots.map((slot) => {
              const done = slot.status === "taken" || slot.status === "skipped";
              const open = slot.status === "missed" || slot.status === "overdue" || slot.status === "due";
              return html`<div class="day-row status-${slot.status}">
                <span class="history-time">${this._time(slot.scheduled)}</span>
                <span class="chip ${slot.status}">${SLOT_LABELS[slot.status] || slot.status}</span>
                <span class="day-detail muted">
                  ${done && !this._sameMoment(slot.record_timestamp, slot.scheduled)
                    ? `at ${this._time(slot.record_timestamp)}`
                    : ""}
                </span>
                <span class="day-actions">
                  ${open
                    ? html`<button class="btn text" ?disabled=${this._busy} @click=${() => this._skip(med, slot.scheduled)}>Skipped</button>
                        <button class="btn primary" ?disabled=${this._busy} @click=${() => this._take(med, slot.scheduled)}>
                          <ha-icon icon="mdi:check"></ha-icon><span>Taken</span>
                        </button>`
                    : done
                    ? html`<button class="btn text" ?disabled=${this._busy} @click=${() => this._undoRecord(med, slot.record_timestamp)}>
                        <ha-icon icon="mdi:undo"></ha-icon><span>Undo</span>
                      </button>`
                    : nothing}
                </span>
              </div>`;
            })
          : html`<p class="muted">Nothing was scheduled this day.</p>`}
        <p class="muted small-print">Doses are logged at their scheduled time. Took one at a different time? Use History.</p>
      </div>`;
  }

  _confirmDeleteRecord(med, rec) {
    this._confirm({
      title: "Delete this record?",
      text: `${rec.taken ? "Taken" : "Skipped"} · ${this._dateTime(rec.timestamp)}.${rec.taken && med.supply?.enabled ? " The dose goes back into your supply." : ""}`,
      action: "Delete",
      danger: true,
      run: () => this._call("delete_dose", { medication_id: med.id, timestamp: rec.timestamp }, { message: "Record deleted" }),
    });
  }

  // Refill -------------------------------------------------------------------

  _openRefill(med) {
    this._openDialog({ type: "refill", id: med.id, mode: "add", amount: 30 });
  }

  async _saveRefill() {
    const d = this._dialog;
    const med = this._med(d.id);
    const amount = Number(d.amount);
    if (!med || !(amount >= 0)) return;
    const ok =
      d.mode === "add"
        ? await this._call("refill_medication", { medication_id: med.id, refill_amount: amount }, { message: `Added ${this._num(amount)} to ${med.name}` })
        : await this._call("update_supply", { medication_id: med.id, current_supply: amount }, { message: `${med.name} supply set to ${this._num(amount)}` });
    if (ok && this._dialog === d) this._popDialogs();
  }

  _renderRefill() {
    const d = this._dialog;
    const med = this._med(d.id);
    if (!med) return nothing;
    const preview = d.mode === "add" ? Number(med.supply.current || 0) + Number(d.amount || 0) : Number(d.amount || 0);
    return html`${this._dialogHeader(`Supply · ${med.name}`)}
      <div class="dialog-body form">
        <div class="segmented">
          <button class=${d.mode === "add" ? "selected" : ""} @click=${() => this._patchDialog({ mode: "add", amount: 30 })}>Add a refill</button>
          <button class=${d.mode === "set" ? "selected" : ""} @click=${() => this._patchDialog({ mode: "set", amount: med.supply.current ?? 0 })}>Set count</button>
        </div>
        <label class="field">
          <span class="label">${d.mode === "add" ? "Units added" : "Units on hand"}</span>
          <input type="number" min="0" step="0.5" .value=${String(d.amount)} @input=${(e) => this._patchDialog({ amount: e.target.value })} />
          <span class="hint">You'll have ${this._num(preview)} after this (now ${this._num(med.supply.current)}).</span>
        </label>
      </div>
      <div class="dialog-foot">
        <span class="spacer"></span>
        <button class="btn text" @click=${() => this._closeDialog()}>Cancel</button>
        <button class="btn primary" ?disabled=${this._busy} @click=${() => this._saveRefill()}>Save</button>
      </div>`;
  }

  _renderToast() {
    if (!this._toast) return nothing;
    return html`<div class="toast" role="status">
      <span>${this._toast.message}</span>
      ${this._toast.undo ? html`<button class="btn text inverse" @click=${() => this._toast.undo()}>Undo</button>` : nothing}
    </div>`;
  }

  // ------------------------------------------------------------------ styles

  static get styles() {
    return css`
      :host {
        display: block;
        min-height: 100vh;
        background: var(--primary-background-color);
        color: var(--primary-text-color);
        font-family: var(--paper-font-body1_-_font-family, var(--ha-font-family-body, Roboto, sans-serif));
        --mt-radius: var(--ha-card-border-radius, 12px);
        --mt-taken: var(--success-color, #43a047);
        --mt-due: var(--primary-color, #03a9f4);
        --mt-overdue: var(--warning-color, #ffa600);
        --mt-missed: var(--error-color, #db4437);
        --mt-skipped: var(--disabled-text-color, #9e9e9e);
        --mt-muted: var(--secondary-text-color, #727272);
        --mt-surface: var(--card-background-color, var(--ha-card-background, #fff));
        --mt-border: var(--divider-color, rgba(0, 0, 0, 0.12));
      }
      * {
        box-sizing: border-box;
      }
      ha-icon {
        --mdc-icon-size: 20px;
        flex: none;
      }

      header {
        position: sticky;
        top: 0;
        z-index: 2;
        background: var(--app-header-background-color, var(--primary-color));
        color: var(--app-header-text-color, var(--text-primary-color, #fff));
        box-shadow: var(--ha-card-box-shadow, 0 1px 3px rgba(0, 0, 0, 0.2));
      }
      .toolbar {
        display: flex;
        align-items: center;
        gap: 8px;
        height: 56px;
        padding: 0 16px;
        max-width: 1100px;
        margin: 0 auto;
      }
      .title {
        flex: 1;
        font-size: 20px;
        font-weight: 400;
      }
      header .btn.primary {
        background: rgba(255, 255, 255, 0.18);
        color: inherit;
      }
      header .icon-btn {
        color: inherit;
      }
      .tabs {
        display: flex;
        gap: 4px;
        padding: 0 8px;
        max-width: 1100px;
        margin: 0 auto;
        overflow-x: auto;
      }
      .tabs button {
        all: unset;
        cursor: pointer;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 10px 14px 12px;
        opacity: 0.72;
        border-bottom: 3px solid transparent;
        font-size: 14px;
        font-weight: 500;
        letter-spacing: 0.02em;
        white-space: nowrap;
      }
      .tabs button.active {
        opacity: 1;
        border-bottom-color: currentColor;
      }
      .tabs button:focus-visible {
        outline: 2px solid currentColor;
        outline-offset: -4px;
      }

      main {
        max-width: 1100px;
        margin: 0 auto;
        padding: 16px 16px 96px;
      }
      .narrow main {
        padding: 12px 8px 96px;
      }

      .card {
        background: var(--mt-surface);
        border-radius: var(--mt-radius);
        border: 1px solid var(--ha-card-border-color, var(--mt-border));
        box-shadow: var(--ha-card-box-shadow, none);
      }
      .loading,
      .muted {
        color: var(--mt-muted);
      }
      .loading {
        padding: 48px;
        text-align: center;
      }
      .notice {
        display: flex;
        gap: 12px;
        align-items: center;
        padding: 16px;
      }
      .notice.error {
        color: var(--mt-missed);
      }
      .empty {
        text-align: center;
        padding: 40px 24px;
      }
      .empty ha-icon {
        --mdc-icon-size: 48px;
        color: var(--mt-muted);
      }
      .empty h2 {
        margin: 12px 0 4px;
        font-weight: 500;
      }
      .empty p {
        color: var(--mt-muted);
        margin: 4px 0 16px;
      }
      .empty.small {
        padding: 24px;
      }
      .empty.small p {
        margin: 8px 0 0;
      }

      /* Buttons */
      .btn {
        all: unset;
        box-sizing: border-box;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-height: 36px;
        padding: 0 14px;
        border-radius: 18px;
        font-size: 14px;
        font-weight: 500;
        color: var(--primary-color);
        border: 1px solid var(--mt-border);
        white-space: nowrap;
        transition: background 0.15s;
      }
      .btn:hover {
        background: rgba(var(--rgb-primary-color, 3, 169, 244), 0.08);
      }
      .btn:focus-visible,
      .icon-btn:focus-visible {
        outline: 2px solid var(--primary-color);
        outline-offset: 2px;
      }
      .btn.primary {
        background: var(--primary-color);
        color: var(--text-primary-color, #fff);
        border-color: transparent;
      }
      .btn.primary:hover {
        filter: brightness(1.08);
      }
      .btn.text {
        border-color: transparent;
      }
      .btn.danger {
        color: var(--mt-missed);
      }
      .btn.danger:not(.text) {
        background: var(--mt-missed);
        color: #fff;
        border-color: transparent;
      }
      .btn.inverse {
        color: var(--primary-color);
        filter: brightness(1.4);
      }
      .btn[disabled] {
        opacity: 0.5;
        pointer-events: none;
      }
      .icon-btn {
        all: unset;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 40px;
        height: 40px;
        border-radius: 50%;
        color: var(--mt-muted);
      }
      .icon-btn:hover {
        background: rgba(127, 127, 127, 0.12);
      }
      .icon-btn.small {
        width: 30px;
        height: 30px;
      }
      .icon-btn.small ha-icon {
        --mdc-icon-size: 18px;
      }

      /* Chips */
      .chip {
        display: inline-flex;
        align-items: center;
        padding: 2px 8px;
        border-radius: 10px;
        font-size: 12px;
        font-weight: 500;
        background: rgba(127, 127, 127, 0.14);
        color: var(--mt-muted);
        white-space: nowrap;
      }
      .chip.taken {
        background: color-mix(in srgb, var(--mt-taken) 16%, transparent);
        color: color-mix(in srgb, var(--mt-taken) 65%, var(--primary-text-color));
      }
      .chip.due {
        background: color-mix(in srgb, var(--mt-due) 16%, transparent);
        color: color-mix(in srgb, var(--mt-due) 65%, var(--primary-text-color));
      }
      .chip.overdue {
        background: color-mix(in srgb, var(--mt-overdue) 20%, transparent);
        color: color-mix(in srgb, var(--mt-overdue) 55%, var(--primary-text-color));
      }
      .chip.missed {
        background: color-mix(in srgb, var(--mt-missed) 14%, transparent);
        color: color-mix(in srgb, var(--mt-missed) 65%, var(--primary-text-color));
      }

      /* Summary */
      .summary {
        display: flex;
        align-items: center;
        gap: 20px;
        padding: 20px;
        margin-bottom: 16px;
      }
      .ring {
        position: relative;
        width: 88px;
        height: 88px;
        flex: none;
      }
      .ring svg {
        width: 100%;
        height: 100%;
        transform: rotate(-90deg);
      }
      .ring circle {
        fill: none;
        stroke-width: 8;
      }
      .ring .track {
        stroke: rgba(127, 127, 127, 0.18);
      }
      .ring .value {
        stroke: var(--mt-taken);
        stroke-linecap: round;
        transition: stroke-dashoffset 0.6s ease;
      }
      .ring-label {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        line-height: 1.1;
      }
      .ring-label strong {
        font-size: 24px;
      }
      .ring-label span {
        font-size: 12px;
        color: var(--mt-muted);
      }
      .summary-text {
        min-width: 0;
      }
      .headline {
        font-size: 18px;
        font-weight: 500;
      }
      .sub {
        color: var(--mt-muted);
        margin-top: 4px;
      }
      .reminder-chip {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin-top: 10px;
        font-size: 13px;
        color: var(--mt-muted);
        text-decoration: none;
      }
      .reminder-chip ha-icon {
        --mdc-icon-size: 16px;
      }
      .reminder-chip.on {
        color: color-mix(in srgb, var(--mt-taken) 75%, var(--primary-text-color));
      }
      .reminder-chip:not(.on) {
        color: var(--primary-color);
      }

      .alerts {
        display: grid;
        gap: 8px;
        margin-bottom: 16px;
      }
      .alert {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 12px 16px;
        border-left: 4px solid var(--mt-overdue);
      }
      .alert > ha-icon {
        color: var(--mt-overdue);
      }
      .alert-text {
        flex: 1;
        display: flex;
        flex-direction: column;
        min-width: 0;
      }
      .alert-text span {
        color: var(--mt-muted);
        font-size: 13px;
      }

      /* Today timeline */
      .period h3,
      .section-title {
        display: flex;
        align-items: center;
        gap: 8px;
        margin: 20px 4px 8px;
        font-size: 13px;
        font-weight: 500;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: var(--mt-muted);
      }
      .period h3 ha-icon {
        --mdc-icon-size: 18px;
      }
      .dose-list {
        display: grid;
        gap: 8px;
      }
      .dose {
        display: grid;
        grid-template-columns: 88px 1fr auto;
        align-items: center;
        gap: 12px;
        padding: 12px 12px 12px 16px;
        border-left: 4px solid transparent;
      }
      .dose.status-due {
        border-left-color: var(--mt-due);
      }
      .dose.status-overdue {
        border-left-color: var(--mt-overdue);
      }
      .dose.status-missed {
        border-left-color: var(--mt-missed);
      }
      .dose.status-taken,
      .dose.status-skipped {
        opacity: 0.78;
      }
      .dose.status-taken .dose-name,
      .dose.status-skipped .dose-name {
        text-decoration: none;
      }
      .dose-time {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 4px;
        font-size: 15px;
        font-weight: 500;
      }
      .dose.prn .dose-time {
        align-items: center;
        color: var(--mt-muted);
      }
      .dose-body {
        min-width: 0;
      }
      .dose-name {
        font-size: 16px;
        font-weight: 500;
        overflow-wrap: anywhere;
      }
      .dose-detail,
      .dose-notes {
        color: var(--mt-muted);
        font-size: 14px;
        margin-top: 2px;
      }
      .dose-notes {
        font-style: italic;
      }
      .dose-notes.warn {
        color: color-mix(in srgb, var(--mt-overdue) 60%, var(--primary-text-color));
        font-style: normal;
      }
      .dose-actions {
        display: flex;
        gap: 6px;
        justify-content: flex-end;
        flex-wrap: wrap;
      }
      .narrow .dose {
        grid-template-columns: 1fr auto;
        grid-template-areas: "time actions" "body body";
      }
      .narrow .dose-time {
        grid-area: time;
        flex-direction: row;
        align-items: center;
        gap: 8px;
      }
      .narrow .dose-body {
        grid-area: body;
      }
      .narrow .dose-actions {
        grid-area: actions;
      }
      /* As-needed has no time to show, so the name sits beside the button */
      .narrow .dose.prn {
        grid-template-areas: "body actions";
      }
      .narrow .dose.prn .dose-time {
        display: none;
      }

      /* Medication cards */
      .grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(min(300px, 100%), 1fr));
        gap: 12px;
      }
      .med {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 16px;
      }
      .med.inactive {
        opacity: 0.7;
      }
      .med-head {
        display: flex;
        align-items: center;
        gap: 12px;
      }
      .med-icon {
        width: 40px;
        height: 40px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        background: color-mix(in srgb, var(--primary-color) 14%, transparent);
        color: var(--primary-color);
        flex: none;
      }
      .med-title {
        flex: 1;
        min-width: 0;
      }
      .med-name {
        font-size: 17px;
        font-weight: 500;
        overflow-wrap: anywhere;
      }
      .med-dosage {
        color: var(--mt-muted);
        font-size: 14px;
      }
      .med-schedule,
      .med-line {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 14px;
      }
      .med-schedule ha-icon,
      .med-line ha-icon {
        --mdc-icon-size: 18px;
        color: var(--mt-muted);
      }
      .med-line {
        color: var(--mt-muted);
      }
      .med-notes {
        font-size: 14px;
        font-style: italic;
        color: var(--mt-muted);
      }
      .supply {
        padding: 10px 12px;
        border-radius: 8px;
        background: rgba(127, 127, 127, 0.07);
        display: grid;
        gap: 6px;
      }
      .supply-row {
        display: flex;
        justify-content: space-between;
        font-size: 14px;
      }
      .supply-row.muted {
        font-size: 13px;
      }
      .bar {
        height: 6px;
        border-radius: 3px;
        background: rgba(127, 127, 127, 0.18);
        overflow: hidden;
      }
      .bar div {
        height: 100%;
        border-radius: 3px;
        background: var(--mt-taken);
      }
      .supply.low .bar div {
        background: var(--mt-overdue);
      }
      .supply.low strong {
        color: color-mix(in srgb, var(--mt-overdue) 80%, var(--primary-text-color));
      }
      .med-stats {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        text-align: center;
        border-top: 1px solid var(--mt-border);
        padding-top: 10px;
      }
      .med-stats div {
        display: flex;
        flex-direction: column;
      }
      .med-stats strong {
        font-size: 18px;
        font-weight: 500;
      }
      .med-stats span {
        font-size: 12px;
        color: var(--mt-muted);
      }
      .med-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        margin: 0 -8px -8px;
      }

      /* Insights */
      .overview {
        display: flex;
        align-items: center;
        gap: 20px;
        padding: 20px;
        margin-bottom: 12px;
      }
      .overview .big {
        font-size: 40px;
        font-weight: 500;
        color: var(--mt-taken);
      }
      .insight {
        padding: 16px;
        margin-bottom: 10px;
      }
      .insight-head {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 12px;
        margin-bottom: 12px;
      }
      .insight-rate {
        font-size: 24px;
        font-weight: 500;
      }
      .strip {
        display: grid;
        grid-template-columns: repeat(30, 1fr);
        gap: 3px;
      }
      .cell {
        display: inline-block;
        aspect-ratio: 1;
        min-width: 8px;
        border-radius: 3px;
        background: rgba(127, 127, 127, 0.12);
      }
      .cell.full {
        background: var(--mt-taken);
      }
      .cell.partial {
        background: color-mix(in srgb, var(--mt-taken) 45%, var(--mt-overdue));
      }
      .cell.missed {
        background: var(--mt-missed);
      }
      .cell.skipped {
        background: var(--mt-skipped);
      }
      .cell.pending {
        background: transparent;
        outline: 1px dashed var(--mt-skipped);
        outline-offset: -1px;
      }
      .insight-foot {
        display: flex;
        flex-wrap: wrap;
        gap: 6px 18px;
        margin-top: 12px;
        font-size: 13px;
        color: var(--mt-muted);
      }
      .insight-foot strong {
        color: var(--primary-text-color);
      }
      .bars {
        display: grid;
        grid-template-columns: repeat(30, 1fr);
        align-items: end;
        gap: 3px;
        height: 56px;
      }
      .bars i {
        background: var(--primary-color);
        border-radius: 2px 2px 0 0;
      }
      .bars i.zero {
        background: rgba(127, 127, 127, 0.15);
      }
      .legend {
        display: flex;
        flex-wrap: wrap;
        gap: 6px 16px;
        margin: 12px 4px;
        font-size: 12px;
        color: var(--mt-muted);
      }
      .legend span {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .legend .cell {
        width: 12px;
        min-width: 12px;
      }

      /* Dialogs */
      .scrim {
        position: fixed;
        inset: 0;
        z-index: 10;
        background: rgba(0, 0, 0, 0.45);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
      }
      .dialog {
        background: var(--mt-surface);
        color: var(--primary-text-color);
        border-radius: 16px;
        width: min(560px, 100%);
        max-height: calc(100vh - 32px);
        display: flex;
        flex-direction: column;
        box-shadow: 0 12px 40px rgba(0, 0, 0, 0.35);
      }
      .dialog.confirm {
        width: min(420px, 100%);
      }
      .narrow .scrim {
        padding: 0;
        align-items: flex-end;
      }
      .narrow .dialog {
        max-height: 92vh;
        border-radius: 16px 16px 0 0;
      }
      .dialog-head {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 16px 12px 8px 24px;
      }
      .dialog-head h2 {
        flex: 1;
        margin: 0;
        font-size: 20px;
        font-weight: 500;
        overflow-wrap: anywhere;
      }
      .dialog-body {
        padding: 8px 24px 16px;
        overflow-y: auto;
      }
      .dialog-body p {
        margin: 0 0 8px;
        line-height: 1.5;
      }
      .dialog-foot {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 12px 16px 16px;
        border-top: 1px solid var(--mt-border);
      }
      .spacer {
        flex: 1;
      }
      .dialog-foot .btn:last-child:not(.primary):not(.danger) {
        margin-left: auto;
      }

      .form {
        display: grid;
        gap: 16px;
      }
      .form-section {
        display: grid;
        gap: 12px;
        padding-top: 16px;
        border-top: 1px solid var(--mt-border);
      }
      .section-label {
        font-size: 13px;
        font-weight: 500;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: var(--mt-muted);
      }
      .row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 12px;
      }
      .row.three {
        grid-template-columns: repeat(3, 1fr);
      }
      .narrow .row,
      .narrow .row.three {
        grid-template-columns: 1fr;
      }
      .field {
        display: grid;
        gap: 4px;
        align-content: start;
      }
      .label {
        font-size: 13px;
        color: var(--mt-muted);
      }
      .hint {
        display: block;
        font-size: 12px;
        color: var(--mt-muted);
      }
      .error-text {
        font-size: 12px;
        color: var(--mt-missed);
      }
      input[type="text"],
      input[type="number"],
      input[type="date"],
      input[type="time"],
      input[type="datetime-local"],
      textarea {
        font: inherit;
        color: var(--primary-text-color);
        background: var(--input-fill-color, rgba(127, 127, 127, 0.08));
        border: 1px solid var(--mt-border);
        border-bottom: 2px solid var(--mt-border);
        border-radius: 6px 6px 0 0;
        padding: 10px 12px;
        width: 100%;
        min-height: 42px;
        color-scheme: light dark;
      }
      textarea {
        resize: vertical;
      }
      input:focus,
      textarea:focus {
        outline: none;
        border-bottom-color: var(--primary-color);
      }
      .field.invalid input,
      .field.invalid textarea {
        border-bottom-color: var(--mt-missed);
      }
      .segmented {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .segmented button {
        all: unset;
        cursor: pointer;
        padding: 7px 12px;
        border-radius: 16px;
        border: 1px solid var(--mt-border);
        font-size: 13px;
        font-weight: 500;
      }
      .segmented button.selected {
        background: color-mix(in srgb, var(--primary-color) 16%, transparent);
        border-color: var(--primary-color);
        color: var(--primary-color);
      }
      .segmented button:focus-visible {
        outline: 2px solid var(--primary-color);
        outline-offset: 1px;
      }
      .times {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        align-items: center;
      }
      .time-chip {
        display: inline-flex;
        align-items: center;
        gap: 2px;
      }
      .time-chip input {
        width: 132px;
      }
      .switch-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        cursor: pointer;
      }
      .switch-row .label {
        color: var(--primary-text-color);
        font-size: 15px;
      }
      .switch {
        appearance: none;
        flex: none;
        width: 40px;
        height: 22px;
        border-radius: 11px;
        background: rgba(127, 127, 127, 0.35);
        position: relative;
        cursor: pointer;
        transition: background 0.15s;
      }
      .switch::after {
        content: "";
        position: absolute;
        top: 3px;
        left: 3px;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        background: #fff;
        transition: transform 0.15s;
      }
      .switch:checked {
        background: var(--primary-color);
      }
      .switch:checked::after {
        transform: translateX(18px);
      }
      .switch:focus-visible {
        outline: 2px solid var(--primary-color);
        outline-offset: 2px;
      }

      .log-past {
        display: grid;
        gap: 8px;
        padding-bottom: 16px;
        margin-bottom: 8px;
        border-bottom: 1px solid var(--mt-border);
      }
      .log-row {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        align-items: center;
      }
      .log-row input {
        flex: 1 1 200px;
        width: auto;
      }
      .segmented.small button {
        padding: 6px 10px;
      }
      .history-day {
        padding: 8px 0;
      }
      .history-date {
        font-size: 13px;
        font-weight: 500;
        color: var(--mt-muted);
        margin-bottom: 4px;
      }
      .cell.clickable {
        cursor: pointer;
      }
      .cell.clickable:hover,
      .cell.clickable:focus-visible {
        outline: 2px solid var(--primary-color);
        outline-offset: 1px;
      }
      .insight-hint {
        margin-top: 8px;
        font-size: 0.85em;
        color: var(--secondary-text-color);
      }
      .segmented.people {
        margin-top: 8px;
        flex-wrap: wrap;
      }
      .field .segmented.people {
        margin-top: 0;
      }
      .phones {
        display: grid;
        gap: 6px;
        margin: -4px 0 8px;
      }
      .phones .hint.warn {
        color: var(--warning-color, #e65100);
      }
      .person-filter {
        margin-bottom: 12px;
        flex-wrap: wrap;
      }
      .owner {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        margin-left: 8px;
        padding: 0 8px 0 4px;
        border-radius: 999px;
        background: var(--secondary-background-color, rgba(127, 127, 127, 0.12));
        color: var(--mt-muted);
        font-size: 12px;
        font-weight: 400;
        line-height: 20px;
        vertical-align: middle;
        white-space: nowrap;
      }
      .owner ha-icon {
        --mdc-icon-size: 14px;
      }
      .people-table {
        display: grid;
        gap: 4px;
        margin: 4px 0 10px;
        font-size: 0.9em;
      }
      .people-row {
        display: grid;
        grid-template-columns: minmax(80px, max-content) repeat(3, 3.6em) 1fr;
        gap: 12px;
        align-items: baseline;
      }
      .log-row .segmented.people {
        margin-top: 0;
      }
      .log-row > .muted {
        align-self: center;
      }
      .people-name {
        font-weight: 500;
      }
      .people-row small {
        color: var(--secondary-text-color);
      }
      .day-row {
        display: grid;
        grid-template-columns: 70px auto 1fr auto;
        gap: 10px;
        align-items: center;
        padding: 8px 0;
        border-bottom: 1px solid var(--divider-color, rgba(127, 127, 127, 0.2));
      }
      .day-actions {
        display: flex;
        gap: 6px;
      }
      .small-print {
        margin-top: 12px;
        font-size: 0.85em;
      }
      .history-row {
        display: flex;
        align-items: center;
        gap: 10px;
        min-height: 36px;
      }
      .history-row ha-icon.ok {
        color: var(--mt-taken);
      }
      .history-row ha-icon.skip {
        color: var(--mt-skipped);
      }
      .history-time {
        width: 76px;
        font-variant-numeric: tabular-nums;
      }
      .history-kind {
        flex: 1;
        color: var(--mt-muted);
        min-width: 0;
      }

      .toast {
        position: fixed;
        left: 16px;
        right: 16px;
        width: fit-content;
        margin: 0 auto;
        bottom: calc(24px + env(safe-area-inset-bottom));
        z-index: 20;
        display: flex;
        align-items: center;
        gap: 12px;
        max-width: calc(100vw - 32px);
        padding: 8px 8px 8px 16px;
        min-height: 48px;
        border-radius: 8px;
        background: #323232;
        color: #fff;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.3);
        animation: rise 0.2s ease-out;
      }
      @keyframes rise {
        from {
          opacity: 0;
          transform: translateY(12px);
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .toast,
        .ring .value {
          animation: none;
          transition: none;
        }
      }

      /* Phones: tabs move to the bottom, with larger touch targets */
      @media (max-width: 700px) {
        .tabs {
          position: fixed;
          left: 0;
          right: 0;
          bottom: 0;
          gap: 0;
          padding: 0 0 env(safe-area-inset-bottom);
          background: var(--app-header-background-color, var(--primary-color));
          box-shadow: 0 -1px 3px rgba(0, 0, 0, 0.2);
        }
        .tabs button {
          box-sizing: border-box;
          flex: 1 1 0;
          min-width: 0;
          min-height: 56px;
          flex-direction: column;
          justify-content: center;
          gap: 2px;
          padding: 6px 2px;
          font-size: 12px;
          border-bottom: 0;
          border-top: 3px solid transparent;
        }
        .tabs button.active {
          border-top-color: currentColor;
        }
        main,
        .narrow main {
          padding-bottom: calc(88px + env(safe-area-inset-bottom));
        }
        .toast {
          bottom: calc(68px + env(safe-area-inset-bottom));
        }
        .btn,
        .segmented button,
        .segmented.small button {
          min-height: 40px;
        }
        .segmented button {
          box-sizing: border-box;
          display: inline-flex;
          align-items: center;
        }
        .icon-btn.small {
          width: 40px;
          height: 40px;
        }
        .reminder-chip {
          min-height: 32px;
          margin-top: 4px;
        }
        /* 30 days in two rows of 15, big enough to tap */
        .strip {
          grid-template-columns: repeat(15, 1fr);
        }
        .dialog-foot {
          padding-bottom: calc(16px + env(safe-area-inset-bottom));
        }
        .people-row {
          grid-template-columns: 1fr repeat(3, max-content);
        }
        .people-row > .muted {
          grid-column: 1 / -1;
        }
        .day-row {
          grid-template-columns: max-content 1fr auto;
        }
        .day-detail {
          grid-row: 2;
          grid-column: 1 / -1;
        }
        .day-detail:empty {
          display: none;
        }
        .day-actions {
          grid-column: 3;
          grid-row: 1;
        }
      }
    `;
  }
}

if (!customElements.get("medication-tracker-panel")) {
  customElements.define("medication-tracker-panel", MedicationTrackerPanel);
}
