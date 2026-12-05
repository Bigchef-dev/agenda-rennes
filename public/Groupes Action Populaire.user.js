// ==UserScript==
// @name         Action Populaire - Ajout de groupes via Calendar API
// @namespace    http://tampermonkey.net/
// @version      4.1.0
// @description  Recherche territoriale via ActionPop Calendar API, filtre certifiés, historique et ajout en masse
// @match        https://actionpopulaire.fr/*
// @connect      actionpop.lfirennes.fun
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        window.onurlchange
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';

    // =========================================================================
    // CONFIGURATION
    // =========================================================================
    const CONFIG = Object.freeze({
        calendarApiBase: 'https://actionpop.lfirennes.fun',
        actionPopApiBase: 'https://actionpopulaire.fr/api/evenements',
        searchMinChars: 2,
        searchMaxChars: 64,
        searchLimit: 12,
        searchDebounceMs: 250,
        pageSize: 200,
        requestDelayMs: 500,
        requestTimeoutMs: 15000,
        routePollMs: 500,
        maxHistoryItems: 8,
        historyStorageKey: 'ap_calendar_filter_history_v1',
    });

    const EVENT_PATH_RE = /^\/evenements\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;
    const GROUP_QUERY_PARAMS = ['insee_commune', 'epci', 'department', 'commune_name', 'country'];

    const KIND_META = Object.freeze({
        commune: { badge: 'Commune', fallbackParam: 'insee_commune' },
        department: { badge: 'Dép.', fallbackParam: 'department' },
        epci: { badge: 'EPCI', fallbackParam: 'epci' },
        group: { badge: 'Groupe', fallbackParam: 'group' },
    });

    // =========================================================================
    // UTILITAIRES & ROUTAGE SPA
    // =========================================================================
    const Utils = {
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),

        getCsrfToken: () => {
            const match = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
            return match ? decodeURIComponent(match[1]) : '';
        },

        extractEventId: (pathname = window.location.pathname) => {
            const match = pathname.match(EVENT_PATH_RE);
            return match ? match[1] : null;
        },

        debounce: (fn, waitMs) => {
            let timerId = null;
            return (...args) => {
                clearTimeout(timerId);
                timerId = setTimeout(() => fn(...args), waitMs);
            };
        },
    };

    class RouteWatcher {
        constructor(onEventChange) {
            this.onEventChange = onEventChange;
            this.currentEventId = undefined;
        }

        start() {
            const notify = () => {
                const nextEventId = Utils.extractEventId();
                if (nextEventId === this.currentEventId) return;
                this.currentEventId = nextEventId;
                this.onEventChange(nextEventId);
            };

            notify();

            if (window.onurlchange === null) {
                window.addEventListener('urlchange', notify);
            } else {
                window.addEventListener('popstate', notify);
                window.setInterval(notify, CONFIG.routePollMs);
            }
        }
    }

    // =========================================================================
    // MODÈLE DE FILTRES & HISTORIQUE
    // =========================================================================
    const FilterModel = {
        fromSubject(subject) {
            const kind = subject.kind;
            const resolved = this.resolveParam(subject);
            return {
                key: `${kind}:${subject.id}`,
                kind,
                id: String(subject.id),
                label: String(subject.label ?? subject.id),
                qualifier: subject.qualifier ?? subject.parent ?? '',
                param: resolved.param,
                value: String(resolved.value),
            };
        },

        resolveParam(subject) {
            if (subject.kind === 'group') {
                return { param: 'group', value: subject.id };
            }

            const params = subject.calendar?.params;
            if (params && typeof params === 'object') {
                for (const key of GROUP_QUERY_PARAMS) {
                    if (params[key]) {
                        return { param: key, value: params[key] };
                    }
                }
            }

            const fallbackParam = KIND_META[subject.kind]?.fallbackParam ?? 'department';
            return { param: fallbackParam, value: subject.id };
        },

        signature(filters, certifiedOnly = false) {
            const base = filters
                .map((f) => f.key)
                .sort()
                .join('|');
            return certifiedOnly ? `${base}#certified` : base;
        },

        formatSummary(filters, certifiedOnly = false) {
            const base = filters.map((f) => f.label).join(' + ');
            return certifiedOnly ? `${base} (certifiés)` : base;
        },
    };

    const HistoryStore = {
        getAll() {
            try {
                const raw = GM_getValue(CONFIG.historyStorageKey, '[]');
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                return Array.isArray(parsed) ? parsed : [];
            } catch {
                return [];
            }
        },

        save(filters, certifiedOnly = false) {
            if (!Array.isArray(filters) || filters.length === 0) return this.getAll();

            const signature = FilterModel.signature(filters, certifiedOnly);
            const entry = {
                id: signature,
                label: FilterModel.formatSummary(filters, certifiedOnly),
                filters: filters.map((f) => ({ ...f })),
                certifiedOnly: Boolean(certifiedOnly),
                usedAt: Date.now(),
            };

            const next = [entry, ...this.getAll().filter((item) => item.id !== signature)]
                .slice(0, CONFIG.maxHistoryItems);

            GM_setValue(CONFIG.historyStorageKey, JSON.stringify(next));
            return next;
        },

        remove(entryId) {
            const next = this.getAll().filter((item) => item.id !== entryId);
            GM_setValue(CONFIG.historyStorageKey, JSON.stringify(next));
            return next;
        },
    };

    // =========================================================================
    // CLIENT API : ACTIONPOP CALENDAR (CROSS-ORIGIN)
    // =========================================================================
    const CalendarApi = {
        getJson(url) {
            return new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url,
                    headers: { Accept: 'application/json' },
                    timeout: CONFIG.requestTimeoutMs,
                    onload: (res) => {
                        if (res.status < 200 || res.status >= 300) {
                            reject(new Error(`HTTP ${res.status} (${url})`));
                            return;
                        }
                        try {
                            resolve(JSON.parse(res.responseText));
                        } catch {
                            reject(new Error('Réponse JSON invalide depuis Calendar API'));
                        }
                    },
                    onerror: () => reject(new Error('Erreur réseau vers Calendar API')),
                    ontimeout: () => reject(new Error('Timeout lors de l’appel à Calendar API')),
                });
            });
        },

        async searchSubjects(rawQuery) {
            const query = rawQuery.trim().slice(0, CONFIG.searchMaxChars);
            if (query.length < CONFIG.searchMinChars) return [];

            const params = new URLSearchParams({
                q: query,
                limit: String(CONFIG.searchLimit),
            });

            const data = await this.getJson(`${CONFIG.calendarApiBase}/search/subjects?${params.toString()}`);
            return Array.isArray(data.subjects) ? data.subjects : [];
        },

        async listGroupsForParam(paramName, csvValues, certifiedOnly = false) {
            const collected = [];
            let offset = 0;
            let total = Infinity;

            while (offset < total) {
                const params = new URLSearchParams({
                    [paramName]: csvValues,
                    limit: String(CONFIG.pageSize),
                    offset: String(offset),
                });
                if (certifiedOnly) {
                    params.set('certified', 'true');
                }

                const data = await this.getJson(`${CONFIG.calendarApiBase}/groups?${params.toString()}`);
                const items = Array.isArray(data.items) ? data.items : [];
                total = typeof data.total === 'number' ? data.total : items.length;

                collected.push(...items);
                if (items.length === 0) break;
                offset += items.length;
            }

            return collected;
        },

        /**
         * Résout les groupes pour un ensemble de filtres en réalisant l'union
         * entre territoires distincts et la déduplication par UUID.
         */
        async resolveGroups(filters, certifiedOnly = false) {
            if (!filters.length) {
                throw new Error('Sélectionne au moins un territoire ou un groupe.');
            }

            const buckets = new Map();
            const directGroups = [];

            for (const filter of filters) {
                if (filter.param === 'group') {
                    directGroups.push({
                        id: filter.id,
                        name: filter.label,
                        communeName: filter.qualifier || null,
                        departmentCode: null,
                    });
                    continue;
                }

                if (!buckets.has(filter.param)) {
                    buckets.set(filter.param, new Set());
                }
                buckets.get(filter.param).add(filter.value);
            }

            const requests = Array.from(buckets.entries()).map(([param, values]) =>
                this.listGroupsForParam(param, Array.from(values).join(','), certifiedOnly)
            );

            const batches = await Promise.all(requests);
            const groupsById = new Map();

            for (const group of [...directGroups, ...batches.flat()]) {
                if (group?.id) groupsById.set(group.id, group);
            }

            return Array.from(groupsById.values()).sort((a, b) =>
                (a.name ?? '').localeCompare(b.name ?? '', 'fr')
            );
        },
    };

    // =========================================================================
    // CLIENT API : ACTION POPULAIRE (SAME-ORIGIN)
    // =========================================================================
    const ActionPopApi = {
        async addOrganizerGroup(eventId, groupPk) {
            const endpoint = `${CONFIG.actionPopApiBase}/${encodeURIComponent(eventId)}/groupes-organisateurs/`;
            const response = await fetch(endpoint, {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRFToken': Utils.getCsrfToken(),
                    Accept: 'application/json',
                },
                body: JSON.stringify({ groupPk }),
            });

            if (!response.ok) {
                const body = await response.text().catch(() => '');
                throw new Error(`HTTP ${response.status}${body ? ` - ${body.slice(0, 120)}` : ''}`);
            }

            const text = await response.text();
            return text ? JSON.parse(text) : null;
        },
    };

    // =========================================================================
    // SERVICE D'EXÉCUTION EN MASSE
    // =========================================================================
    class BulkOrganizerRunner {
        constructor() {
            this.cancelled = false;
            this.running = false;
        }

        cancel() {
            this.cancelled = true;
        }

        async run(eventId, groups, onProgress) {
            this.running = true;
            this.cancelled = false;

            const summary = { succeeded: [], failed: [], cancelled: false };

            try {
                for (let i = 0; i < groups.length; i++) {
                    if (this.cancelled) {
                        summary.cancelled = true;
                        break;
                    }

                    const group = groups[i];
                    try {
                        await ActionPopApi.addOrganizerGroup(eventId, group.id);
                        summary.succeeded.push(group);
                        console.log(`[AP-Bulk] OK (${eventId}) : ${group.name} (${group.id})`);
                    } catch (err) {
                        summary.failed.push({ group, error: err.message });
                        console.error(`[AP-Bulk] KO (${eventId}) : ${group.name} (${group.id}) ->`, err.message);
                    }

                    onProgress({
                        done: i + 1,
                        total: groups.length,
                        succeeded: summary.succeeded.length,
                        failed: summary.failed.length,
                    });

                    if (i < groups.length - 1 && !this.cancelled) {
                        await Utils.sleep(CONFIG.requestDelayMs);
                    }
                }
            } finally {
                this.running = false;
            }

            return summary;
        }
    }

    // =========================================================================
    // STYLES — CHARTE ACTION POPULAIRE
    // =========================================================================
    const STYLES = `
        #ap-ga-toggle, #ap-ga-panel, #ap-ga-panel * {
            box-sizing: border-box;
            font-family: 'Inter', 'Montserrat', system-ui, -apple-system, sans-serif;
        }
        #ap-ga-toggle {
            --ap-purple: #5b2d8b;
            --ap-purple-hover: #492272;
            position: fixed;
            bottom: 20px;
            right: 20px;
            z-index: 99999;
            padding: 12px 20px;
            background: var(--ap-purple);
            color: #ffffff;
            border: none;
            border-radius: 999px;
            font-size: 13px;
            font-weight: 700;
            letter-spacing: 0.01em;
            cursor: pointer;
            box-shadow: 0 6px 18px rgba(91, 45, 139, 0.32);
            transition: background 0.15s ease, transform 0.15s ease;
        }
        #ap-ga-toggle:hover { background: var(--ap-purple-hover); transform: translateY(-1px); }
        #ap-ga-toggle[hidden] { display: none; }

        #ap-ga-panel {
            --ap-purple: #5b2d8b;
            --ap-purple-dark: #451f6d;
            --ap-purple-soft: #f3eef9;
            --ap-purple-border: #dcd0eb;
            --ap-red: #e63946;
            --ap-red-hover: #cc2936;
            --ap-teal: #009b8d;
            --ap-text: #1f192e;
            --ap-muted: #675e7a;
            --ap-border: #e5e1ee;
            --ap-bg: #ffffff;
            --ap-surface: #f8f7fb;

            position: fixed;
            bottom: 72px;
            right: 20px;
            z-index: 99999;
            width: 380px;
            max-width: calc(100vw - 32px);
            max-height: 82vh;
            display: none;
            flex-direction: column;
            background: var(--ap-bg);
            color: var(--ap-text);
            border: 1px solid var(--ap-border);
            border-radius: 14px;
            box-shadow: 0 14px 36px rgba(31, 25, 46, 0.18);
            overflow: hidden;
            font-size: 13px;
            line-height: 1.4;
        }
        #ap-ga-panel.is-open { display: flex; }

        .ap-ga-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            padding: 13px 16px;
            background: linear-gradient(135deg, var(--ap-purple) 0%, var(--ap-purple-dark) 100%);
            color: #ffffff;
        }
        .ap-ga-header-text { display: flex; flex-direction: column; min-width: 0; }
        .ap-ga-title { font-size: 14px; font-weight: 700; }
        .ap-ga-event-id {
            font: 400 11px/1.2 ui-monospace, monospace;
            color: rgba(255, 255, 255, 0.78);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .ap-ga-close {
            background: rgba(255, 255, 255, 0.16);
            color: #ffffff;
            border: none;
            width: 26px;
            height: 26px;
            border-radius: 999px;
            font-size: 16px;
            line-height: 1;
            cursor: pointer;
            flex-shrink: 0;
        }
        .ap-ga-close:hover { background: rgba(255, 255, 255, 0.28); }

        .ap-ga-body {
            display: flex;
            flex-direction: column;
            gap: 12px;
            padding: 14px 16px 16px;
            overflow-y: auto;
        }

        .ap-ga-search-wrap { position: relative; }
        .ap-ga-search-input {
            width: 100%;
            padding: 9px 12px;
            border: 1.5px solid var(--ap-border);
            border-radius: 10px;
            background: var(--ap-surface);
            color: var(--ap-text);
            font-size: 13px;
            outline: none;
            transition: border-color 0.15s ease, background 0.15s ease;
        }
        .ap-ga-search-input:focus {
            border-color: var(--ap-purple);
            background: #ffffff;
        }

        .ap-ga-dropdown {
            position: absolute;
            top: calc(100% + 4px);
            left: 0;
            right: 0;
            z-index: 10;
            max-height: 220px;
            overflow-y: auto;
            background: #ffffff;
            border: 1px solid var(--ap-purple-border);
            border-radius: 10px;
            box-shadow: 0 10px 24px rgba(31, 25, 46, 0.15);
            display: none;
            flex-direction: column;
        }
        .ap-ga-dropdown.is-open { display: flex; }
        .ap-ga-option {
            display: flex;
            align-items: center;
            gap: 8px;
            width: 100%;
            padding: 8px 10px;
            border: none;
            border-bottom: 1px solid #f2eff7;
            background: transparent;
            text-align: left;
            cursor: pointer;
            color: var(--ap-text);
            font-size: 12.5px;
        }
        .ap-ga-option:last-child { border-bottom: none; }
        .ap-ga-option:hover { background: var(--ap-purple-soft); }
        .ap-ga-option-empty { padding: 10px 12px; font-size: 12px; color: var(--ap-muted); }

        .ap-ga-badge {
            padding: 2px 6px;
            border-radius: 6px;
            font-size: 10px;
            font-weight: 700;
            text-transform: uppercase;
            background: var(--ap-purple-soft);
            color: var(--ap-purple);
            flex-shrink: 0;
        }
        .ap-ga-badge[data-kind="group"] { background: #fdecef; color: var(--ap-red); }
        .ap-ga-badge[data-kind="epci"] { background: #e6f7f5; color: var(--ap-teal); }

        .ap-ga-option-label { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .ap-ga-option-qual { font-size: 11px; color: var(--ap-muted); margin-left: auto; flex-shrink: 0; }

        .ap-ga-section-label {
            font-size: 11px;
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.04em;
            color: var(--ap-muted);
            margin-bottom: 5px;
        }

        .ap-ga-chips { display: flex; flex-wrap: wrap; gap: 6px; min-height: 26px; align-items: center; }
        .ap-ga-empty-hint { font-size: 12px; color: var(--ap-muted); font-style: italic; }

        .ap-ga-chip {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            padding: 4px 8px 4px 10px;
            border-radius: 999px;
            background: var(--ap-purple-soft);
            border: 1px solid var(--ap-purple-border);
            color: var(--ap-purple-dark);
            font-size: 12px;
            font-weight: 600;
        }
        .ap-ga-chip-remove {
            border: none;
            background: none;
            color: var(--ap-purple);
            font-size: 14px;
            line-height: 1;
            cursor: pointer;
            padding: 0 2px;
        }
        .ap-ga-chip-remove:hover { color: var(--ap-red); }

        .ap-ga-toggle-option {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            font-size: 12.5px;
            font-weight: 600;
            color: var(--ap-text);
            cursor: pointer;
            user-select: none;
        }
        .ap-ga-toggle-option input[type="checkbox"] {
            accent-color: var(--ap-purple);
            width: 15px;
            height: 15px;
            cursor: pointer;
        }

        .ap-ga-history-list { display: flex; flex-wrap: wrap; gap: 6px; }
        .ap-ga-history-item {
            display: inline-flex;
            align-items: center;
            max-width: 100%;
            border: 1px solid var(--ap-border);
            border-radius: 999px;
            background: var(--ap-surface);
            overflow: hidden;
        }
        .ap-ga-history-apply {
            border: none;
            background: none;
            padding: 4px 9px;
            font-size: 11.5px;
            color: var(--ap-text);
            cursor: pointer;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            max-width: 280px;
        }
        .ap-ga-history-apply:hover { background: var(--ap-purple-soft); color: var(--ap-purple); }
        .ap-ga-history-del {
            border: none;
            border-left: 1px solid var(--ap-border);
            background: none;
            padding: 4px 7px;
            font-size: 12px;
            color: var(--ap-muted);
            cursor: pointer;
        }
        .ap-ga-history-del:hover { background: #fdecef; color: var(--ap-red); }

        .ap-ga-actions { display: flex; gap: 8px; }
        .ap-ga-btn {
            flex: 1;
            padding: 9px 12px;
            border-radius: 10px;
            border: 1.5px solid transparent;
            font-size: 12.5px;
            font-weight: 700;
            cursor: pointer;
            transition: background 0.15s ease, opacity 0.15s ease;
        }
        .ap-ga-btn:disabled { opacity: 0.45; cursor: not-allowed; }
        .ap-ga-btn.is-secondary {
            background: var(--ap-purple);
            color: #ffffff;
        }
        .ap-ga-btn.is-secondary:hover:not(:disabled) { background: var(--ap-purple-dark); }
        .ap-ga-btn.is-primary {
            background: var(--ap-red);
            color: #ffffff;
        }
        .ap-ga-btn.is-primary:hover:not(:disabled) { background: var(--ap-red-hover); }
        .ap-ga-btn.is-outline {
            background: #ffffff;
            color: var(--ap-red);
            border-color: var(--ap-red);
        }

        .ap-ga-list-bar {
            display: flex;
            justify-content: space-between;
            align-items: center;
            font-size: 11.5px;
            color: var(--ap-muted);
            margin-bottom: 4px;
        }
        .ap-ga-link {
            background: none;
            border: none;
            color: var(--ap-purple);
            font-weight: 600;
            font-size: 11.5px;
            cursor: pointer;
            padding: 0;
        }
        .ap-ga-link:hover { text-decoration: underline; }

        .ap-ga-list {
            max-height: 190px;
            overflow-y: auto;
            border: 1px solid var(--ap-border);
            border-radius: 10px;
            padding: 6px;
            background: var(--ap-surface);
            display: flex;
            flex-direction: column;
            gap: 2px;
        }
        .ap-ga-group-row {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 5px 6px;
            border-radius: 6px;
            font-size: 12.5px;
            cursor: pointer;
        }
        .ap-ga-group-row:hover { background: #ffffff; }
        .ap-ga-group-row input[type="checkbox"] { accent-color: var(--ap-purple); cursor: pointer; }
        .ap-ga-group-meta { font-size: 11px; color: var(--ap-muted); margin-left: auto; }

        .ap-ga-progress-track {
            width: 100%;
            height: 5px;
            border-radius: 999px;
            background: var(--ap-purple-soft);
            overflow: hidden;
            display: none;
        }
        .ap-ga-progress-track.is-visible { display: block; }
        .ap-ga-progress-bar {
            height: 100%;
            width: 0%;
            background: var(--ap-red);
            transition: width 0.2s ease;
        }

        .ap-ga-status { font-size: 12px; color: var(--ap-muted); min-height: 17px; }
        .ap-ga-status.is-error { color: var(--ap-red); font-weight: 600; }
        .ap-ga-status.is-ok { color: var(--ap-teal); font-weight: 600; }
    `;

    // =========================================================================
    // INTERFACE UTILISATEUR
    // =========================================================================
    class PanelUI {
        constructor(runner) {
            this.runner = runner;
            this.eventId = null;
            this.activeFilters = [];
            this.certifiedOnly = false;
            this.groups = [];
            this.selectedIds = new Set();
            this.searchSeq = 0;

            this.injectStyles();
            this.mount();
            this.bindEvents();
            this.renderFilters();
            this.renderHistory();
        }

        injectStyles() {
            const style = document.createElement('style');
            style.textContent = STYLES;
            document.head.appendChild(style);
        }

        mount() {
            this.toggleBtn = document.createElement('button');
            this.toggleBtn.id = 'ap-ga-toggle';
            this.toggleBtn.type = 'button';
            this.toggleBtn.textContent = 'Groupes organisateurs';
            this.toggleBtn.hidden = true;

            this.panel = document.createElement('section');
            this.panel.id = 'ap-ga-panel';

            // Header
            const header = document.createElement('header');
            header.className = 'ap-ga-header';

            const headerText = document.createElement('div');
            headerText.className = 'ap-ga-header-text';
            const title = document.createElement('span');
            title.className = 'ap-ga-title';
            title.textContent = 'Groupes organisateurs';
            this.eventIdBadge = document.createElement('span');
            this.eventIdBadge.className = 'ap-ga-event-id';
            headerText.append(title, this.eventIdBadge);

            this.closeBtn = document.createElement('button');
            this.closeBtn.type = 'button';
            this.closeBtn.className = 'ap-ga-close';
            this.closeBtn.setAttribute('aria-label', 'Fermer');
            this.closeBtn.textContent = '×';

            header.append(headerText, this.closeBtn);

            // Body
            const body = document.createElement('div');
            body.className = 'ap-ga-body';

            // 1. Barre de recherche
            this.searchWrap = document.createElement('div');
            this.searchWrap.className = 'ap-ga-search-wrap';

            this.searchInput = document.createElement('input');
            this.searchInput.type = 'search';
            this.searchInput.className = 'ap-ga-search-input';
            this.searchInput.placeholder = 'Rechercher commune, dép., EPCI ou groupe…';

            this.dropdownEl = document.createElement('div');
            this.dropdownEl.className = 'ap-ga-dropdown';
            this.searchWrap.append(this.searchInput, this.dropdownEl);

            // 2. Filtres sélectionnés + option certifiés + bouton Appliquer
            const filtersBlock = document.createElement('div');
            const filtersLabel = document.createElement('div');
            filtersLabel.className = 'ap-ga-section-label';
            filtersLabel.textContent = 'Filtres sélectionnés';
            this.chipsEl = document.createElement('div');
            this.chipsEl.className = 'ap-ga-chips';
            filtersBlock.append(filtersLabel, this.chipsEl);

            const certifiedLabel = document.createElement('label');
            certifiedLabel.className = 'ap-ga-toggle-option';
            this.certifiedCheckbox = document.createElement('input');
            this.certifiedCheckbox.type = 'checkbox';
            const certifiedText = document.createElement('span');
            certifiedText.textContent = 'Groupes certifiés uniquement';
            certifiedLabel.append(this.certifiedCheckbox, certifiedText);

            const applyRow = document.createElement('div');
            applyRow.className = 'ap-ga-actions';
            this.applyBtn = this.createButton('Appliquer les filtres', 'ap-ga-btn is-secondary');
            this.applyBtn.disabled = true;
            applyRow.append(this.applyBtn);

            // 3. Historique des filtres
            this.historyBlock = document.createElement('div');
            const historyLabel = document.createElement('div');
            historyLabel.className = 'ap-ga-section-label';
            historyLabel.textContent = 'Derniers filtres appliqués';
            this.historyListEl = document.createElement('div');
            this.historyListEl.className = 'ap-ga-history-list';
            this.historyBlock.append(historyLabel, this.historyListEl);

            // 4. Liste des groupes chargés
            const groupsBlock = document.createElement('div');
            const listBar = document.createElement('div');
            listBar.className = 'ap-ga-list-bar';
            this.countLabel = document.createElement('span');
            this.countLabel.textContent = 'Aucun groupe chargé';
            this.toggleAllBtn = document.createElement('button');
            this.toggleAllBtn.type = 'button';
            this.toggleAllBtn.className = 'ap-ga-link';
            this.toggleAllBtn.textContent = 'Tout / Rien';
            listBar.append(this.countLabel, this.toggleAllBtn);

            this.listEl = document.createElement('div');
            this.listEl.className = 'ap-ga-list';
            groupsBlock.append(listBar, this.listEl);

            // 5. Actions d'envoi & progression
            const runRow = document.createElement('div');
            runRow.className = 'ap-ga-actions';
            this.runBtn = this.createButton('Ajouter (0)', 'ap-ga-btn is-primary');
            this.runBtn.disabled = true;
            this.stopBtn = this.createButton('Arrêter', 'ap-ga-btn is-outline');
            this.stopBtn.style.display = 'none';
            runRow.append(this.runBtn, this.stopBtn);

            this.progressTrack = document.createElement('div');
            this.progressTrack.className = 'ap-ga-progress-track';
            this.progressBar = document.createElement('div');
            this.progressBar.className = 'ap-ga-progress-bar';
            this.progressTrack.appendChild(this.progressBar);

            this.statusEl = document.createElement('div');
            this.statusEl.className = 'ap-ga-status';

            body.append(
                this.searchWrap,
                filtersBlock,
                certifiedLabel,
                applyRow,
                this.historyBlock,
                groupsBlock,
                runRow,
                this.progressTrack,
                this.statusEl
            );

            this.panel.append(header, body);
            document.body.append(this.toggleBtn, this.panel);
        }

        createButton(label, className) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = className;
            btn.textContent = label;
            return btn;
        }

        bindEvents() {
            this.toggleBtn.addEventListener('click', () => this.panel.classList.toggle('is-open'));
            this.closeBtn.addEventListener('click', () => this.panel.classList.remove('is-open'));

            const debouncedSearch = Utils.debounce(
                (q) => this.handleSearch(q),
                CONFIG.searchDebounceMs
            );

            this.searchInput.addEventListener('input', (e) => debouncedSearch(e.target.value));
            this.searchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') this.closeDropdown();
            });

            document.addEventListener('click', (e) => {
                if (!this.searchWrap.contains(e.target)) {
                    this.closeDropdown();
                }
            });

            this.certifiedCheckbox.addEventListener('change', () => {
                this.certifiedOnly = this.certifiedCheckbox.checked;
            });

            this.applyBtn.addEventListener('click', () => this.applyActiveFilters());
            this.runBtn.addEventListener('click', () => this.handleRun());
            this.stopBtn.addEventListener('click', () => this.runner.cancel());

            this.toggleAllBtn.addEventListener('click', () => {
                if (this.groups.length === 0) return;
                const selectAll = this.selectedIds.size < this.groups.length;
                this.selectedIds = selectAll ? new Set(this.groups.map((g) => g.id)) : new Set();
                this.renderGroupList();
            });
        }

        setEventId(eventId) {
            this.eventId = eventId;
            const visible = Boolean(eventId);
            this.toggleBtn.hidden = !visible;
            this.eventIdBadge.textContent = eventId ? `Événement : ${eventId}` : '';

            if (!visible) {
                this.panel.classList.remove('is-open');
            }
            this.updateSelectionState();
        }

        setStatus(message, tone = '') {
            this.statusEl.textContent = message;
            this.statusEl.className = `ap-ga-status${tone ? ` is-${tone}` : ''}`;
        }

        closeDropdown() {
            this.dropdownEl.classList.remove('is-open');
        }

        // --- Recherche (/search/subjects) ---
        async handleSearch(rawQuery) {
            const query = rawQuery.trim();
            if (query.length < CONFIG.searchMinChars) {
                this.closeDropdown();
                return;
            }

            const seq = ++this.searchSeq;
            this.dropdownEl.replaceChildren();
            const loading = document.createElement('div');
            loading.className = 'ap-ga-option-empty';
            loading.textContent = 'Recherche…';
            this.dropdownEl.appendChild(loading);
            this.dropdownEl.classList.add('is-open');

            try {
                const subjects = await CalendarApi.searchSubjects(query);
                if (seq !== this.searchSeq) return;
                this.renderSearchResults(subjects);
            } catch (err) {
                if (seq !== this.searchSeq) return;
                this.dropdownEl.replaceChildren();
                const errorRow = document.createElement('div');
                errorRow.className = 'ap-ga-option-empty';
                errorRow.textContent = err.message;
                this.dropdownEl.appendChild(errorRow);
            }
        }

        renderSearchResults(subjects) {
            this.dropdownEl.replaceChildren();

            if (subjects.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'ap-ga-option-empty';
                empty.textContent = 'Aucun résultat';
                this.dropdownEl.appendChild(empty);
                return;
            }

            for (const subject of subjects) {
                const option = document.createElement('button');
                option.type = 'button';
                option.className = 'ap-ga-option';

                const badge = document.createElement('span');
                badge.className = 'ap-ga-badge';
                badge.dataset.kind = subject.kind;
                badge.textContent = KIND_META[subject.kind]?.badge ?? subject.kind;

                const label = document.createElement('span');
                label.className = 'ap-ga-option-label';
                label.textContent = subject.label;

                const qualifier = document.createElement('span');
                qualifier.className = 'ap-ga-option-qual';
                qualifier.textContent = subject.qualifier ?? subject.parent ?? '';

                option.append(badge, label, qualifier);
                option.addEventListener('click', () => {
                    this.addFilter(FilterModel.fromSubject(subject));
                    this.searchInput.value = '';
                    this.closeDropdown();
                });

                this.dropdownEl.appendChild(option);
            }
        }

        // --- Gestion des filtres & historique ---
        addFilter(filter) {
            if (this.activeFilters.some((f) => f.key === filter.key)) return;
            this.activeFilters.push(filter);
            this.renderFilters();
        }

        removeFilter(filterKey) {
            this.activeFilters = this.activeFilters.filter((f) => f.key !== filterKey);
            this.renderFilters();
        }

        renderFilters() {
            this.chipsEl.replaceChildren();

            if (this.activeFilters.length === 0) {
                const hint = document.createElement('span');
                hint.className = 'ap-ga-empty-hint';
                hint.textContent = 'Recherche un territoire ci-dessus pour l’ajouter.';
                this.chipsEl.appendChild(hint);
            } else {
                for (const filter of this.activeFilters) {
                    const chip = document.createElement('span');
                    chip.className = 'ap-ga-chip';

                    const text = document.createElement('span');
                    text.textContent = filter.label;

                    const removeBtn = document.createElement('button');
                    removeBtn.type = 'button';
                    removeBtn.className = 'ap-ga-chip-remove';
                    removeBtn.setAttribute('aria-label', `Retirer ${filter.label}`);
                    removeBtn.textContent = '×';
                    removeBtn.addEventListener('click', () => this.removeFilter(filter.key));

                    chip.append(text, removeBtn);
                    this.chipsEl.appendChild(chip);
                }
            }

            this.applyBtn.disabled = this.activeFilters.length === 0 || this.runner.running;
        }

        renderHistory() {
            const history = HistoryStore.getAll();
            this.historyBlock.style.display = history.length > 0 ? 'block' : 'none';
            this.historyListEl.replaceChildren();

            for (const entry of history) {
                const pill = document.createElement('div');
                pill.className = 'ap-ga-history-item';

                const applyBtn = document.createElement('button');
                applyBtn.type = 'button';
                applyBtn.className = 'ap-ga-history-apply';
                applyBtn.title = `Réappliquer : ${entry.label}`;
                applyBtn.textContent = entry.label;
                applyBtn.addEventListener('click', () => {
                    if (this.runner.running) return;
                    this.activeFilters = entry.filters.map((f) => ({ ...f }));
                    this.certifiedOnly = Boolean(entry.certifiedOnly);
                    this.certifiedCheckbox.checked = this.certifiedOnly;
                    this.renderFilters();
                    this.applyActiveFilters();
                });

                const delBtn = document.createElement('button');
                delBtn.type = 'button';
                delBtn.className = 'ap-ga-history-del';
                delBtn.setAttribute('aria-label', 'Supprimer de l’historique');
                delBtn.textContent = '×';
                delBtn.addEventListener('click', () => {
                    HistoryStore.remove(entry.id);
                    this.renderHistory();
                });

                pill.append(applyBtn, delBtn);
                this.historyListEl.appendChild(pill);
            }
        }

        async applyActiveFilters() {
            if (this.activeFilters.length === 0 || this.runner.running) return;

            this.applyBtn.disabled = true;
            this.setStatus('Chargement des groupes…');

            try {
                const snapshot = this.activeFilters.map((f) => ({ ...f }));
                const certifiedOnly = this.certifiedOnly;
                this.groups = await CalendarApi.resolveGroups(snapshot, certifiedOnly);
                this.selectedIds = new Set(this.groups.map((g) => g.id));

                HistoryStore.save(snapshot, certifiedOnly);
                this.renderHistory();
                this.renderGroupList();
                this.setStatus(`${this.groups.length} groupe(s) trouvé(s).`, 'ok');
            } catch (err) {
                this.setStatus(err.message, 'error');
            } finally {
                this.applyBtn.disabled = this.activeFilters.length === 0 || this.runner.running;
            }
        }

        // --- Liste & envoi ---
        renderGroupList() {
            this.listEl.replaceChildren();

            for (const group of this.groups) {
                const row = document.createElement('label');
                row.className = 'ap-ga-group-row';

                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.checked = this.selectedIds.has(group.id);
                checkbox.addEventListener('change', () => {
                    if (checkbox.checked) this.selectedIds.add(group.id);
                    else this.selectedIds.delete(group.id);
                    this.updateSelectionState();
                });

                const name = document.createElement('span');
                name.textContent = group.name;

                const meta = document.createElement('span');
                meta.className = 'ap-ga-group-meta';
                meta.textContent = group.communeName ?? group.departmentCode ?? '';

                row.append(checkbox, name, meta);
                this.listEl.appendChild(row);
            }

            this.updateSelectionState();
        }

        updateSelectionState() {
            const count = this.selectedIds.size;
            this.countLabel.textContent = `${count} / ${this.groups.length} sélectionné(s)`;
            this.runBtn.textContent = `Ajouter (${count})`;
            this.runBtn.disabled = !this.eventId || count === 0 || this.runner.running;
        }

        async handleRun() {
            const targetEventId = this.eventId;
            if (!targetEventId) return;

            const selectedGroups = this.groups.filter((g) => this.selectedIds.has(g.id));
            if (selectedGroups.length === 0) return;

            this.applyBtn.disabled = true;
            this.runBtn.disabled = true;
            this.stopBtn.style.display = 'block';
            this.progressTrack.classList.add('is-visible');
            this.progressBar.style.width = '0%';
            this.setStatus(`Envoi en cours : 0 / ${selectedGroups.length}`);

            const summary = await this.runner.run(targetEventId, selectedGroups, ({ done, total, failed }) => {
                this.progressBar.style.width = `${Math.round((done / total) * 100)}%`;
                const suffix = failed > 0 ? ` (${failed} err.)` : '';
                this.setStatus(`Envoi en cours : ${done} / ${total}${suffix}`);
            });

            this.stopBtn.style.display = 'none';
            this.applyBtn.disabled = this.activeFilters.length === 0;
            this.updateSelectionState();

            if (summary.cancelled) {
                this.setStatus(`Interrompu : ${summary.succeeded.length} OK, ${summary.failed.length} échec(s).`, 'error');
            } else if (summary.failed.length > 0) {
                this.setStatus(`Terminé : ${summary.succeeded.length} OK, ${summary.failed.length} échec(s) (voir console).`, 'error');
            } else {
                this.setStatus(`Terminé : ${summary.succeeded.length} groupe(s) ajouté(s).`, 'ok');
            }
        }
    }

    // =========================================================================
    // BOOTSTRAP
    // =========================================================================
    function init() {
        const runner = new BulkOrganizerRunner();
        const ui = new PanelUI(runner);
        const watcher = new RouteWatcher((eventId) => ui.setEventId(eventId));
        watcher.start();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();