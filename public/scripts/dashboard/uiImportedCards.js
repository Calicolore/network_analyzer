/**
 * ====================================================================================
 * CARD DA DB IMPORTATO E PAUSA/RIPRESA CARD LIVE (dashboard/uiImportedCards.js)
 * ====================================================================================
 * Le card live NON vengono mai distrutte durante la pausa: si applica una classe CSS
 * (vedi dashboard.css, .paused-hidden) che le nasconde con !important, indipendentemente
 * dallo stato del display inline già gestito dai filtri. In questo modo, al ritorno da
 * un DB importato, le card riappaiono esattamente come erano prima della pausa —
 * compreso lo stato dei filtri attivi — senza bisogno di ricostruire nulla.
 * Dipende da: mapCore.js (window.map, per il click-to-center sulla card importata),
 * uiCardHelpers.js (applyProviderUpdate, aggregata qui nell'export finale).
 * ====================================================================================
 */

/**
 * Nasconde tutte le card del traffico live (senza rimuoverle dal DOM)
 */
function pauseLiveCards() {
    document.querySelectorAll('.session-card.live-card').forEach(card => {
        card.classList.add('paused-hidden');
    });
}

/**
 * Rimuove la pausa dalle card live: tornano visibili con lo stato (filtri, bordi) di prima
 */
function resumeLiveCards() {
    document.querySelectorAll('.session-card.live-card').forEach(card => {
        card.classList.remove('paused-hidden');
    });
}

/**
 * Costruisce una card "compatta" per una sessione proveniente da un DB importato
 * (niente log pacchetti in tempo reale: quel dato semplicemente non esiste per una
 * sessione storica).
 *
 * @param {object} session - Riga sessione dal DB importato (schema snake_case)
 * @returns {HTMLDivElement} Il nodo card creato (non ancora inserito nel DOM)
 */
function createImportedCardNode(session) {
    const sessionDiv = document.createElement('div');
    sessionDiv.id = `imported-${session.session_id || session.remote_ip}`;
    sessionDiv.className = 'session-card imported-card';

    const securityBadge = buildSecurityBadgeHtml(session.security_level, session.security_label);

    const totalBytes = Number(session.total_bytes) || 0;
    const totalKB = (totalBytes / 1024).toFixed(2);
    const hopsCount = Array.isArray(session.hops) ? session.hops.length : 0;
    const statusLabel = session.status === 'active' ? 'Attiva' : (session.status === 'idle' ? 'Inattiva' : 'Chiusa');

    // I dati vengono da un file JSON modificabile da chiunque: escapeHtml (htmlUtils.js) li inserisce come testo
    sessionDiv.innerHTML = `
        <div class="session-header">
            <div class="card-main">
                <div class="res-title" title="Clicca per centrare la mappa e aprire i dettagli">${escapeHtml(session.resource_name || session.host_name || session.remote_ip)}</div>
                <div class="card-meta">
                    <span class="card-ip">IP: ${escapeHtml(session.remote_ip)}</span>
                    <span class="badge badge-country">${escapeHtml(session.country || 'N/A')}</span>
                    <span class="badge badge-imported">📁 IMPORTATA</span>
                    ${securityBadge}
                </div>
            </div>
            <div class="card-side">
                <div class="bandwidth-meter">${totalKB} KB Tot.</div>
            </div>
        </div>
        <div class="imported-info">
            <span>🔌 Servizio: <b>${escapeHtml(session.service || 'N/A')}</b></span>
            <span>🏢 Provider: <b>${escapeHtml(session.provider || 'N/A')}</b></span>
            <span>🛰️ Nodi traceroute salvati: <b>${hopsCount}</b></span>
            <span>📶 Stato: <b>${statusLabel}</b></span>
            <span>🕒 Ultima attività: <b>${escapeHtml(session.last_seen || 'N/A')}</b></span>
        </div>
    `;

    // Il pannello dettagli (connectionDetails.js) legge da qui i dati della sessione importata
    sessionDiv._importedSession = session;

    // Click sulla card: centra la mappa sulla destinazione (se ha coordinate)
    if (session.lat !== null && session.lat !== undefined && session.lon !== null && session.lon !== undefined) {
        sessionDiv.style.cursor = 'pointer';
        sessionDiv.addEventListener('click', () => {
            if (window.map && typeof window.map.setView === 'function') {
                window.map.setView([session.lat, session.lon], 6, { animate: true, duration: 0.8 });
            }
        });
    }

    return sessionDiv;
}

/**
 * Svuota tutte le card precedentemente renderizzate da un DB importato
 */
function clearImportedCards() {
    document.querySelectorAll('.session-card.imported-card').forEach(card => card.remove());
}

/**
 * Ricostruisce nell'area "Comunicazioni Attive" le card di tutte le sessioni del DB importato.
 *
 * @param {object[]} sessions - Sessioni del DB importato (schema snake_case)
 */
function renderImportedCards(sessions) {
    const targetDashboard = dashboard || document.getElementById('dashboard');
    if (!targetDashboard) return;

    clearImportedCards();

    if (!Array.isArray(sessions) || sessions.length === 0) return;

    // Stesso criterio delle card live (sortCardsByUsage): connessione "più pesante" prima
    const sortedSessions = [...sessions].sort((a, b) => (Number(b.total_bytes) || 0) - (Number(a.total_bytes) || 0));

    const fragment = document.createDocumentFragment();
    sortedSessions.forEach(session => {
        fragment.appendChild(createImportedCardNode(session));
    });
    targetDashboard.appendChild(fragment);
}

window.UIManager = window.UIManager || {};
window.UIManager.pauseLiveCards = pauseLiveCards;
window.UIManager.resumeLiveCards = resumeLiveCards;
window.UIManager.renderImportedCards = renderImportedCards;
window.UIManager.clearImportedCards = clearImportedCards;
window.UIManager.applyProviderUpdate = applyProviderUpdate;
