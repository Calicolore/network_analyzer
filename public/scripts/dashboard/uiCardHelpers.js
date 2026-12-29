/**
 * ====================================================================================
 * HELPER DOM PER LE CARD DI SESSIONE LIVE (dashboard/uiCardHelpers.js)
 * ====================================================================================
 * Creazione e aggiornamento del nodo DOM di una card di sessione (titolo, badge
 * provider/paese/flow, sottotitolo DNS), ordinamento per banda consumata, e
 * marcatura visiva di una sessione chiusa o inattiva. Include anche il listener
 * per l'accordion "Comunicazioni Attive" e il click-to-focus su una card.
 * Dipende da: mapCore.js (currentlyHighlightedSessionId), mapHighlight.js
 * (window.focusLastHop).
 * ====================================================================================
 */

let sortThrottleTimeout = null;

/**
 * Stile (colore/icona) del badge di sicurezza per ciascun livello stimato da
 * services/securityService.js.
 */
const SECURITY_BADGE_STYLES = {
    insecure: { bg: '#7f1d1d', color: '#fecaca', icon: '🔓' },
    weak: { bg: '#78350f', color: '#fde68a', icon: '🔐' },
    adequate: { bg: '#1e3a5f', color: '#93c5fd', icon: '🔒' },
    secure: { bg: '#14532d', color: '#86efac', icon: '🛡️' }
};

/**
 * Costruisce l'HTML del badge di sicurezza connessione. Nessun badge visibile se il
 * livello non è ancora noto (es. ClientHello non ancora catturato per questa sessione).
 *
 * @param {string|null} level - Livello di sicurezza stimato ('insecure'|'weak'|
 *   'adequate'|'secure'), o null/non riconosciuto
 * @param {string|null} label - Etichetta leggibile da mostrare nel badge
 * @returns {string} Markup HTML del badge (span nascosto se il livello non è disponibile)
 */
function buildSecurityBadgeHtml(level, label) {
    const style = SECURITY_BADGE_STYLES[level];
    if (!style || !label) {
        return `<span class="badge security-badge" style="display:none;"></span>`;
    }
    return `<span class="badge security-badge" style="background:${style.bg}; color:${style.color};">${style.icon} ${escapeHtml(label)}</span>`;
}

/**
 * Aggiorna testo, colore e visibilità del badge di sicurezza su una card esistente.
 *
 * @param {HTMLElement|null} badgeEl - Elemento badge da aggiornare (può essere assente)
 * @param {string|null} level - Livello di sicurezza stimato, o null/non riconosciuto
 * @param {string|null} label - Etichetta leggibile da mostrare nel badge
 */
function updateSecurityBadge(badgeEl, level, label) {
    if (!badgeEl) return;
    const style = SECURITY_BADGE_STYLES[level];
    if (!style || !label) {
        badgeEl.style.display = 'none';
        return;
    }
    const text = `${style.icon} ${label}`;
    // Gira a ogni flush: se il badge mostra già questo livello non c'è niente da riscrivere
    if (badgeEl.textContent === text && badgeEl.style.display === '') return;
    badgeEl.textContent = text;
    badgeEl.style.background = style.bg;
    badgeEl.style.color = style.color;
    badgeEl.style.display = '';
}

// ================================================================================
// FONTE DEL NOME E SUA SPIEGAZIONE
// ================================================================================
/**
 * Affidabilità di ciascuna fonte del nome (campo `nameSource` dal backend,
 * services/dnsService.js e app.js): più alta = più affidabile. Il titolo della card
 * viene sostituito solo da un nome di fonte migliore, così non regredisce. Reverse DNS
 * e provider nominano entrambi solo il server, non il sito: stesso livello.
 */
const NAME_SOURCE_RANK = { sni: 3, ip: 2, 'system-dns': 2, 'reverse-dns': 1, provider: 1, none: 0 };

const SNI_NOTE = 'SNI (Server Name Indication): il nome del sito che il browser invia in chiaro quando apre una connessione HTTPS.';

/**
 * Affidabilità del nome contenuto in un pacchetto. Senza `nameSource` (pacchetti di
 * versioni precedenti) ripiega sul riconoscimento dei nomi generici.
 *
 * @param {object} data - Pacchetto ricevuto
 * @returns {number} Valore di NAME_SOURCE_RANK
 */
function getNameRank(data) {
    if (data.nameSource in NAME_SOURCE_RANK) return NAME_SOURCE_RANK[data.nameSource];
    const n = (data.resourceName || '').toLowerCase();
    const isGeneric = !n || n.includes('risorsa web') || n.includes('1e100.net') || n === data.remoteIp;
    return isGeneric ? 0 : 2;
}

/**
 * Causa da mostrare sotto il nome quando questo non viene dall'SNI della connessione.
 *
 * @param {object} data - Pacchetto ricevuto (nameSource, transport, remotePort)
 * @returns {string|null} Frase con la causa, o null se il nome viene dall'SNI
 */
function describeNameSource(data) {
    switch (data.nameSource) {
        case 'sni':
            return null;
        case 'ip':
            return "Nome dedotto dall'IP (DNS o altre connessioni): l'SNI di questa connessione non è stato visto.";
        case 'system-dns':
            return "Nome dalla cache DNS di Windows: l'SNI di questa connessione non è stato visto.";
        case 'reverse-dns':
        case 'provider':
        case 'none': {
            const port = Number(data.remotePort);
            const unknownSiteBySource = {
                'reverse-dns': ' Si conosce solo il server (reverse DNS), non il sito.',
                provider: " Senza reverse DNS: il nome è chi gestisce l'IP secondo ip-api.com, non il sito.",
                none: ''
            };
            const unknownSite = unknownSiteBySource[data.nameSource];
            if (data.transport === 'UDP' && port === 443) {
                return `QUIC: l'SNI viaggia cifrato e l'analyzer non lo legge.${unknownSite}`;
            }
            if (data.transport === 'TCP' && (port === 443 || port === 8443)) {
                return `SNI non visto: la connessione era probabilmente già aperta all'avvio dell'analyzer.${unknownSite}`;
            }
            return `Connessione senza TLS: non c'è un SNI da leggere.${unknownSite}`;
        }
        default:
            return null;
    }
}

/**
 * Scrive (o svuota) sotto il titolo della card la causa del nome e la nota sull'SNI.
 *
 * @param {HTMLDivElement} sessionDiv - Card da aggiornare
 * @param {object} data - Pacchetto da cui viene il nome attuale del titolo
 */
function updateNameNote(sessionDiv, data) {
    const noteEl = sessionDiv._nameNoteEl;
    if (!noteEl) return;

    const cause = describeNameSource(data);
    noteEl.hidden = !cause;
    if (!cause) return;

    noteEl.querySelector('.name-note-cause').textContent = `⚠ ${cause}`;
    noteEl.querySelector('.name-note-sni').textContent = SNI_NOTE;
}

// ================================================================================
// CREAZIONE ED AGGIORNAMENTO NODO CARD
// ================================================================================
/**
 * Crea il nodo DOM di una nuova card di sessione: titolo, badge paese/provider/flow,
 * contatore banda, stato (il cui testo lo scrive il CSS in base alla classe della card)
 * e contenitore log pacchetti. Le sotto-parti vengono cachate come
 * proprietà del nodo (`_titleDiv`, `_meterEl`, ecc.) per aggiornamenti successivi
 * rapidi senza dover ri-interrogare il DOM con `querySelector`.
 *
 * @param {object} data - Primo pacchetto della sessione (fornisce i dati iniziali)
 * @returns {HTMLDivElement} Il nodo card creato (non ancora inserito nel DOM)
 */
function createCardNode(data) {
    const sessionDiv = document.createElement('div');
    sessionDiv.id = data.sessionId;
    sessionDiv.className = 'session-card live-card';

    if (typeof currentlyHighlightedSessionId !== 'undefined' && currentlyHighlightedSessionId && currentlyHighlightedSessionId !== data.sessionId) {
        sessionDiv.classList.add('dimmed-card');
    }

    // Colore della rotta sulla mappa: la card lo usa per la striscia laterale (dashboard.css)
    if (data.sessionColor) sessionDiv.style.setProperty('--session-color', data.sessionColor);

    const hidden = (value) => value ? '' : ' style="display:none;"';
    const securityBadge = buildSecurityBadgeHtml(data.securityLevel, data.securityLabel);

    // Nome, IP, provider ecc. arrivano dalla rete: escapeHtml (htmlUtils.js) li inserisce come testo
    sessionDiv.innerHTML = `
        <div class="session-header">
            <div class="card-main">
                <div class="res-title" title="Clicca per evidenziare la rotta e aprire i dettagli">${escapeHtml(data.resourceName || data.remoteIp)}</div>
                <div class="name-note" hidden>
                    <div class="name-note-cause"></div>
                    <div class="name-note-sni"></div>
                </div>
                <div class="subtitle-container"></div>
                <div class="card-meta">
                    <span class="card-ip">IP: ${escapeHtml(data.remoteIp)}</span>
                    <span class="badge badge-country">${escapeHtml(data.country || 'N/A')}</span>
                    <span class="badge badge-provider provider-badge"${hidden(data.provider)}>${escapeHtml(data.provider)}</span>
                    <span class="badge badge-flow flow-badge"${hidden(data.flow)}>${escapeHtml(data.flow)}</span>
                    ${securityBadge}
                </div>
            </div>
            <div class="card-side">
                <div class="bandwidth-meter">${escapeHtml(data.totalKB || 0)} KB Tot.</div>
                <span class="status-pill"></span>
            </div>
        </div>
        <div class="packets-container"></div>
    `;

    // Caching riferimenti
    sessionDiv._titleDiv = sessionDiv.querySelector('.res-title');
    sessionDiv._subContainer = sessionDiv.querySelector('.subtitle-container');
    sessionDiv._meterEl = sessionDiv.querySelector('.bandwidth-meter');
    sessionDiv._containerEl = sessionDiv.querySelector('.packets-container');
    sessionDiv._providerBadgeEl = sessionDiv.querySelector('.provider-badge');
    sessionDiv._flowBadgeEl = sessionDiv.querySelector('.flow-badge');
    sessionDiv._securityBadgeEl = sessionDiv.querySelector('.security-badge');
    sessionDiv._nameNoteEl = sessionDiv.querySelector('.name-note');

    sessionDiv._nameRank = getNameRank(data);
    updateNameNote(sessionDiv, data);

    return sessionDiv;
}

/**
 * Aggiorna testo e visibilità di un badge (provider/flow) sulla card.
 *
 * @param {HTMLElement|null} badgeEl - Elemento badge da aggiornare (può essere assente)
 * @param {string} value - Nuovo valore; se vuoto/falsy il badge viene nascosto
 */
function updateBadge(badgeEl, value) {
    if (!badgeEl) return;
    // Riscrive solo ciò che cambia: la funzione gira a ogni flush per ogni card attiva
    const display = value ? '' : 'none';
    if (value && badgeEl.textContent !== value) badgeEl.textContent = value;
    if (badgeEl.style.display !== display) badgeEl.style.display = display;
}

/**
 * Aggiorna titolo, sottotitolo DNS, contatore banda e badge di una card esistente.
 * Il titolo viene sostituito solo da un nome di fonte più affidabile (getNameRank),
 * per non far "regredire" una card che ha già un buon nome. Tra nomi deboli di pari
 * livello (etichette "Server ...", "Risorsa Web") vince il più recente, che di solito
 * è più preciso (es. arriva il reverse DNS dopo i primi pacchetti).
 *
 * @param {HTMLDivElement} sessionDiv - Nodo card da aggiornare (con i riferimenti
 *   cachati da createCardNode)
 * @param {object} data - Ultimo pacchetto ricevuto per questa sessione
 */
function updateCardHeader(sessionDiv, data) {
    const titleDiv = sessionDiv._titleDiv;
    const subContainer = sessionDiv._subContainer;

    if (titleDiv) {
        const incomingRank = getNameRank(data);
        const currentRank = sessionDiv._nameRank ?? 0;

        if (incomingRank > currentRank || (incomingRank === currentRank && incomingRank <= 1)) {
            titleDiv.textContent = data.resourceName;
            sessionDiv._nameRank = incomingRank;
            updateNameNote(sessionDiv, data);
        }
    }

    if (subContainer) {
        const currentTitle = titleDiv ? titleDiv.textContent.trim() : '';
        const getBaseDomain = (dom) => {
            if (!dom) return '';
            const parts = dom.toLowerCase().split('.');
            return parts.length >= 2 ? parts.slice(-2).join('.') : dom;
        };

        const titleBase = getBaseDomain(currentTitle);
        const subBase = getBaseDomain(data.technicalSubtitle);

        // Con un'etichetta "Server ..." (fonte debole) il sottotitolo è il nome del server: va sempre mostrato
        const titleIsLabel = sessionDiv._nameRank <= 1;

        const showSubtitle = data.technicalSubtitle && data.technicalSubtitle !== currentTitle && (titleBase === subBase || titleBase === '' || titleIsLabel);
        const subtitleText = showSubtitle ? data.technicalSubtitle : '';

        // Ricostruisce il sottotitolo solo quando cambia, non a ogni flush
        if (sessionDiv._subtitleText !== subtitleText) {
            sessionDiv._subtitleText = subtitleText;
            subContainer.innerHTML = subtitleText
                ? `<div class="technical-subtitle">${escapeHtml(subtitleText)}</div>`
                : '';
        }
    }

    const kb = String(data.totalKB || 0);
    if (sessionDiv.getAttribute('data-kb') !== kb) {
        sessionDiv.setAttribute('data-kb', kb);
        if (sessionDiv._meterEl) sessionDiv._meterEl.textContent = `${kb} KB Tot.`;
    }

    updateBadge(sessionDiv._providerBadgeEl, data.provider);
    updateBadge(sessionDiv._flowBadgeEl, data.flow);
    updateSecurityBadge(sessionDiv._securityBadgeEl, data.securityLevel, data.securityLabel);
}

/**
 * Applica un aggiornamento provider arrivato in differita (evento 'provider_resolved')
 * a tutte le card già create per lo stesso IP remoto (più sessioni/porte possono condividerlo).
 *
 * @param {{remoteIp: string, provider: string}} payload - Dati dell'evento 'provider_resolved'
 */
function applyProviderUpdate(payload) {
    if (!payload || !payload.remoteIp) return;
    const targetIp = payload.remoteIp.toLowerCase();

    document.querySelectorAll(`.session-card[data-ip="${targetIp}"]`).forEach(sessionDiv => {
        sessionDiv.dataset.provider = (payload.provider || '').toLowerCase();
        updateBadge(sessionDiv._providerBadgeEl, payload.provider);

        /**
         * Card ancora senza nome ("Risorsa Web"): prende subito l'etichetta dal provider,
         * come farà il server dal pacchetto successivo (app.js). Serve alle connessioni
         * che nel frattempo hanno smesso di mandare pacchetti, che altrimenti resterebbero
         * senza nome. Si aggiorna anche l'ultimo pacchetto in sessionsMap (dashboard.js),
         * da cui leggono filtri e pannello dettagli.
         */
        const lastPacket = typeof sessionsMap !== 'undefined' ? sessionsMap.get(sessionDiv.id) : null;
        if (payload.provider && lastPacket && (sessionDiv._nameRank ?? 0) === 0) {
            const updated = { ...lastPacket, resourceName: `Server ${payload.provider}`, nameSource: 'provider', provider: payload.provider };
            sessionsMap.set(sessionDiv.id, updated);
            updateCardHeader(sessionDiv, updated);
            sessionDiv.dataset.domain = updated.resourceName.toLowerCase();
        }
    });
}

// ================================================================================
// ORDINAMENTO CARD ED ELIMINAZIONE
// ================================================================================
/**
 * Riordina le card per KB totali decrescenti, con throttling (max una volta al
 * secondo): riordinare il DOM ad ogni singolo pacchetto sarebbe troppo costoso col
 * traffico live che arriva in continuazione.
 */
function sortCardsByUsage() {
    if (sortThrottleTimeout) return;

    sortThrottleTimeout = setTimeout(() => {
        const targetDashboard = dashboard || document.getElementById('dashboard');
        if (!targetDashboard) {
            sortThrottleTimeout = null;
            return;
        }

        const cards = Array.from(targetDashboard.querySelectorAll('.session-card'));
        if (cards.length < 2) {
            sortThrottleTimeout = null;
            return;
        }

        let needsReorder = false;
        for (let i = 0; i < cards.length - 1; i++) {
            const kbA = parseFloat(cards[i].getAttribute('data-kb') || 0);
            const kbB = parseFloat(cards[i + 1].getAttribute('data-kb') || 0);
            if (kbA < kbB) {
                needsReorder = true;
                break;
            }
        }

        if (needsReorder) {
            const sorted = cards.slice().sort((a, b) => parseFloat(b.getAttribute('data-kb') || 0) - parseFloat(a.getAttribute('data-kb') || 0));

            /**
             * Sposta solo le card fuori posto: spostare un nodo nel DOM ne azzera lo
             * scroll interno, quindi le card spostate vengono riportate in fondo al log
             * (dove le tiene flushPacketBuffer). Prima tutte le scritture, poi tutti gli
             * scroll, così il layout si ricalcola una volta sola. Quelle fuori schermo le
             * riporta in fondo l'IntersectionObserver di uiPacketBuffer.js quando rientrano.
             */
            const moved = [];
            sorted.forEach((card, i) => {
                const current = targetDashboard.children[i];
                if (current !== card) {
                    targetDashboard.insertBefore(card, current);
                    if (card._onScreen) moved.push(card);
                }
            });
            moved.forEach(card => {
                const container = card._containerEl;
                if (container) container.scrollTop = container.scrollHeight;
            });
        }

        sortThrottleTimeout = null;
    }, 1000);
}

/**
 * Rimuove dal DOM la card di una sessione.
 *
 * @param {string} sessionId - Sessione la cui card va rimossa
 */
function removeSessionCard(sessionId) {
    const sessionDiv = document.getElementById(sessionId);
    if (sessionDiv) sessionDiv.remove();
}

/**
 * Marca visivamente una sessione come chiusa (bordo rosso) o inattiva per timeout
 * (attenuata in grayscale, classe 'idle-card' — distinta da 'dimmed-card', riservata
 * all'evidenziazione mappa in mapHighlight.js: le due feature non devono condividere
 * la stessa classe, altrimenti evidenziare una rotta cancellerebbe questo stato).
 *
 * @param {string} sessionId - Sessione da marcare
 * @param {string} reason - Motivo della chiusura ('Idle Timeout' per inattività,
 *   qualunque altro valore per chiusura normale/reset)
 */
function markSessionClosed(sessionId, reason) {
    const sessionDiv = document.getElementById(sessionId);
    if (sessionDiv) {
        // Letto dal pannello dettagli (connectionDetails.js) per spiegare la chiusura
        sessionDiv.dataset.closeReason = reason || '';
        if (reason === 'Idle Timeout') {
            sessionDiv.classList.add('idle-card');
        } else {
            sessionDiv.classList.add('closed-card');
        }
    }
}

// ================================================================================
// EVENT LISTENERS DOM (accordion + click-to-focus sulla card)
// ================================================================================
document.addEventListener('DOMContentLoaded', () => {
    const toggleDashboardBtn = document.getElementById('toggle-dashboard-btn');
    const dashboardContainer = document.getElementById('dashboard');

    if (toggleDashboardBtn && dashboardContainer) {
        const btnText = toggleDashboardBtn.querySelector('.btn-text');
        const btnIcon = toggleDashboardBtn.querySelector('.btn-icon');

        toggleDashboardBtn.addEventListener('click', () => {
            const isCollapsed = dashboardContainer.classList.toggle('collapsed');
            if (btnText) btnText.textContent = isCollapsed ? 'Mostra' : 'Nascondi';
            if (btnIcon) btnIcon.textContent = isCollapsed ? '▼' : '▲';
        });
    }

    if (dashboardContainer) {
        dashboardContainer.addEventListener('click', (e) => {
            const card = e.target.closest('.session-card');
            if (!card || window.getSelection().toString().length > 0) return;
            if (typeof window.focusLastHop === 'function') {
                window.focusLastHop(card.id);
            }
        });
    }
});
