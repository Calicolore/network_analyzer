/**
 * ====================================================================================
 * BUFFERING E FLUSH DEI PACCHETTI IN INGRESSO (dashboard/uiPacketBuffer.js)
 * ====================================================================================
 * Accumula i pacchetti ricevuti via WebSocket, già raggruppati per sessione, e ogni
 * 100ms li riversa nel DOM in un solo giro: crea le card mancanti, aggiorna
 * intestazione/banda, filtri e rotta sulla mappa, e appende le righe di log.
 * Dipende da: uiCardHelpers.js (createCardNode, updateCardHeader, sortCardsByUsage),
 * mapRoutes.js (updateMapPacket).
 * ====================================================================================
 */

const dashboard = document.getElementById('dashboard');

// ================================================================================
// PASSO 1: BUFFERING DEI PACCHETTI IN INGRESSO
// ================================================================================
const FLUSH_INTERVAL_MS = 100;

// Righe di log visibili in ogni card: i pacchetti più vecchi non vengono nemmeno disegnati
const MAX_LINES_PER_CARD = 100;

/**
 * Pacchetti in attesa del prossimo flush, per sessione (sessionId -> pacchetti in ordine
 * di arrivo). Ogni lista tiene al massimo gli ultimi MAX_LINES_PER_CARD pacchetti: con
 * la scheda del browser in background i timer rallentano, e senza questo limite il
 * buffer crescerebbe senza fine.
 */
const pendingBySession = new Map();

/**
 * Mette in coda per il prossimo flush i pacchetti di un batch ricevuto dal server.
 *
 * @param {object[]} packets - Pacchetti dell'evento 'packet_batch'
 */
function queuePackets(packets) {
    for (const packet of packets) {
        if (!packet || !packet.sessionId) continue;

        let list = pendingBySession.get(packet.sessionId);
        if (!list) {
            list = [];
            pendingBySession.set(packet.sessionId, list);
        }
        list.push(packet);

        // Taglio a blocchi (non a ogni push) per non spostare l'array a ogni pacchetto
        if (list.length > MAX_LINES_PER_CARD * 2) {
            list.splice(0, list.length - MAX_LINES_PER_CARD);
        }
    }
}

setInterval(flushPacketBuffer, FLUSH_INTERVAL_MS);

/**
 * Tiene in `card._onScreen` se la card è (quasi) visibile. Le card fuori schermo non
 * vengono disegnate (content-visibility in dashboard.css) e portare in fondo il loro
 * log costringerebbe il browser a impaginarle lo stesso: lo si fa quando rientrano.
 */
const cardVisibilityObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
        const card = entry.target;
        card._onScreen = entry.isIntersecting;
        if (entry.isIntersecting && card._containerEl) {
            card._containerEl.scrollTop = card._containerEl.scrollHeight;
        }
    }
}, { rootMargin: '200px 0px' });

// ================================================================================
// PASSO 2: COSTRUZIONE DELLE RIGHE DI LOG
// ================================================================================
/**
 * HTML di una riga di log pacchetto (ora, direzione, flag, porta e servizio).
 *
 * @param {object} p - Pacchetto da mostrare
 * @returns {string} Markup della riga
 */
function buildPacketLineHtml(p) {
    const directionClass = p.direction === '-->' ? 'pl-out' : 'pl-in';
    const serviceDisplay = (p.service || '').startsWith('Port:')
        ? p.service
        : `Port: ${p.remotePort} - ${p.service || 'Unknown'}`;

    return `<div class="packet-line">`
        + `<span class="pl-time">${escapeHtml(p.time)}</span>`
        + `<span class="pl-dir ${directionClass}">${escapeHtml(p.direction || '-->')}</span>`
        + `<span class="flags">[${escapeHtml(p.flags)}]</span>`
        + `<span class="pl-service">${escapeHtml(serviceDisplay)}</span>`
        + `</div>`;
}

/**
 * Scrive un attributo data-* solo se il valore è cambiato: riscriverlo uguale a ogni
 * flush costringerebbe il browser a ricontrollare gli stili della card per niente.
 *
 * @param {HTMLElement} el - Card da aggiornare
 * @param {string} key - Nome della chiave in dataset
 * @param {string} value - Nuovo valore
 */
function setDatasetIfChanged(el, key, value) {
    if (el.dataset[key] !== value) el.dataset[key] = value;
}

/**
 * ================================================================================
 * FLUSH DEL BUFFER PACCHETTI VERSO IL DOM
 * ================================================================================
 * Un solo giro di operazioni DOM per sessione, anche se nell'intervallo sono
 * arrivati molti pacchetti. Avviene in due fasi:
 * 1. solo scritture: card, intestazione, filtri, mappa e righe di log;
 * 2. solo scroll in fondo delle card visibili.
 * Leggere scrollHeight costringe il browser a ricalcolare il layout: se lo si fa card
 * per card in mezzo alle scritture, il layout viene ricalcolato una volta per card
 * (centinaia di volte al secondo); raccogliendo tutte le letture alla fine, una
 * volta per flush.
 */
function flushPacketBuffer() {
    if (pendingBySession.size === 0) return;

    // Con un DB importato il traffico live è in pausa (dashboard.js): i pacchetti in coda si scartano
    if (window.analyticsExport && window.analyticsExport.isImportedMode) {
        pendingBySession.clear();
        return;
    }

    const targetDashboard = dashboard || document.getElementById('dashboard');
    if (!targetDashboard) return;

    const newCardsFragment = document.createDocumentFragment();
    const containersToScroll = [];
    const now = String(Date.now());

    // --- FASE 1: SCRITTURE ---
    pendingBySession.forEach((packets, sessionId) => {
        const lastPacket = packets[packets.length - 1];
        let sessionDiv = document.getElementById(sessionId);

        if (!sessionDiv) {
            sessionDiv = createCardNode(lastPacket);
            newCardsFragment.appendChild(sessionDiv);
            cardVisibilityObserver.observe(sessionDiv);
        } else {
            sessionDiv.classList.remove('closed-card', 'idle-card');
        }

        updateCardHeader(sessionDiv, lastPacket);

        /**
         * Filtri e ultima attività vanno applicati qui e non all'arrivo del batch in
         * dashboard.js: una card nuova nasce solo in questo flush, quindi prima non
         * esiste ancora e resterebbe visibile anche se non corrisponde ai filtri attivi.
         */
        const matchesFilter = !window.filterManager || window.filterManager.isPacketMatchingFilters(lastPacket);
        const display = matchesFilter ? '' : 'none';
        if (sessionDiv.style.display !== display) sessionDiv.style.display = display;
        sessionDiv.setAttribute('data-last-active', now);

        // La rotta sulla mappa si aggiorna con l'ultimo pacchetto: i precedenti porterebbero dati già superati
        if (typeof updateMapPacket === 'function') {
            updateMapPacket(lastPacket);
        }

        // --- Righe di log: solo le ultime MAX_LINES_PER_CARD, in un'unica inserzione ---
        const container = sessionDiv._containerEl;
        const visiblePackets = packets.length > MAX_LINES_PER_CARD
            ? packets.slice(-MAX_LINES_PER_CARD)
            : packets;

        let html = '';
        for (const p of visiblePackets) html += buildPacketLineHtml(p);
        container.insertAdjacentHTML('beforeend', html);

        let excess = container.childElementCount - MAX_LINES_PER_CARD;
        while (excess-- > 0) container.firstElementChild.remove();

        // Card nuove: _onScreen non è ancora noto, ci pensa l'observer appena la vede
        if (matchesFilter && sessionDiv._onScreen) containersToScroll.push(container);

        // --- Dataset usati dai filtri e da applyProviderUpdate() ---
        setDatasetIfChanged(sessionDiv, 'domain', (lastPacket.resourceName || '').toLowerCase());
        setDatasetIfChanged(sessionDiv, 'ip', (lastPacket.remoteIp || '').toLowerCase());
        setDatasetIfChanged(sessionDiv, 'country', (lastPacket.country || '').toLowerCase());
        setDatasetIfChanged(sessionDiv, 'provider', (lastPacket.provider || '').toLowerCase());
        setDatasetIfChanged(sessionDiv, 'service', (lastPacket.service || '').toUpperCase());
        setDatasetIfChanged(sessionDiv, 'flow', (lastPacket.flow || '').toLowerCase());
    });

    pendingBySession.clear();

    if (newCardsFragment.childElementCount > 0) {
        targetDashboard.appendChild(newCardsFragment);
    }

    // --- FASE 2: SCROLL IN FONDO DELLE CARD VISIBILI (un solo ricalcolo del layout) ---
    for (const container of containersToScroll) {
        container.scrollTop = container.scrollHeight;
    }

    sortCardsByUsage();
}
