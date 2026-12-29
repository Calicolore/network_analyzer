/**
 * ====================================================================================
 * GESTORE MAPPA PER DB IMPORTATI (dbview/mapImportManager.js)
 * ====================================================================================
 *
 * SCOPO DEL MODULO:
 * Ricostruire graficamente sulla mappa Leaflet (la stessa mappa globale usata dalla
 * dashboard real-time, esposta come `window.map` da dashboard/mapCore.js) le sessioni
 * provenienti da un file JSON importato, sfruttando i campi `lat`/`lon` della
 * destinazione e l'array `hops` (nodi intermedi di traceroute) salvati su SQLite.
 *
 * Questo modulo è volutamente INDIPENDENTE dai file dashboard/map*.js:
 * - Non tocca né legge le strutture dati interne della mappa real-time (`sessionRoutes`,
 *   `activeMarkers`, evidenziazione, ecc.).
 * - Disegna tutto su un proprio Leaflet LayerGroup dedicato, che può essere svuotato
 *   con `clear()` in qualsiasi momento senza interferire col traffico live.
 *
 * NOTA SULL'ASSENZA DEL NODO "SORGENTE":
 * A differenza della mappa real-time (che conosce la posizione della macchina che sta
 * catturando il traffico), un DB importato può provenire da qualsiasi altro computer:
 * non abbiamo modo di conoscerne la posizione geografica reale. Per questo motivo le
 * rotte ricostruite qui NON includono un punto di partenza "Casa/Sorgente" fittizio,
 * ma solo la catena reale: [hop 1, hop 2, ..., destinazione finale].
 *
 * NOTA SULLA CARTELLA: risiede in dbview/ (non in dashboard/) perché è chiamato
 * solo da dbview/analyticsImport.js e gestisce dati di DB importati — pur
 * disegnando sulla stessa mappa Leaflet della vista live.
 * ====================================================================================
 */

window.MapImportManager = (function () {

    let importLayerGroup = null;

    /**
     * Colore per livello di sicurezza stimato (services/securityService.js), duplicato
     * qui volutamente per mantenere il modulo indipendente (stessa logica di dashboard/
     * mapPopup.js e dashboard/uiCardHelpers.js, ciascuno col proprio markup di badge).
     */
    const SECURITY_LEVEL_COLORS = {
        insecure: '#f87171',
        weak: '#fbbf24',
        adequate: '#60a5fa',
        secure: '#4ade80'
    };

    /**
     * Colore deterministico per una sessione importata. `session.sessionColor` non è
     * MAI presente nei dati reali (non è una colonna persistita su SQLite, né un campo
     * che l'oggetto sessione live in dbview/analytics.js include): usare solo quello con
     * un fallback fisso avrebbe fatto disegnare OGNI rotta importata con lo stesso
     * identico colore. Un hash del session_id/IP dà invece un colore diverso e stabile
     * per ciascuna sessione, riproducibile identico ad ogni nuovo render.
     *
     * @param {object} session - Sessione importata
     * @returns {string} Colore CSS (hsl) per questa sessione
     */
    function colorForSession(session) {
        if (session.sessionColor) return session.sessionColor;

        const key = session.session_id || session.remote_ip || '';
        let hash = 0;
        for (let i = 0; i < key.length; i++) {
            hash = (hash * 31 + key.charCodeAt(i)) & 0xffffffff;
        }
        const hue = Math.abs(hash) % 360;
        return `hsl(${hue}, 70%, 60%)`;
    }

    /**
     * Restituisce (creandolo se necessario) il layer group dedicato ai dati importati.
     *
     * Crea anche un pane dedicato ('importedPane') con z-index SOPRA 'hitboxPane' (650,
     * definito in dashboard/mapCore.js): quel pane esiste sempre, anche vuoto, con un
     * proprio canvas a `pointer-events:auto` che copre l'intera mappa — senza un pane
     * ancora più in alto, quel canvas (vuoto ma comunque il più in superficie) intercetta
     * ogni click prima che raggiunga i marker importati, che altrimenti risiedono nel
     * pane di default (più in basso), impedendo ai loro popup di aprirsi.
     *
     * @returns {L.LayerGroup|null} Il layer group, o null se `window.map` non è ancora pronta
     */
    function getLayerGroup() {
        if (!window.map) return null;
        if (!importLayerGroup) {
            if (!window.map.getPane('importedPane')) {
                window.map.createPane('importedPane');
                window.map.getPane('importedPane').style.zIndex = 660;
            }
            importLayerGroup = L.layerGroup().addTo(window.map);
        }
        return importLayerGroup;
    }

    /**
     * Disegna un marker circolare per un nodo (hop o destinazione).
     *
     * @param {L.LayerGroup} layerGroup - Layer a cui aggiungere il marker
     * @param {[number, number]} latLng - Coordinate [lat, lon] del marker
     * @param {string} color - Colore di riempimento (colore della sessione)
     * @param {boolean} isFinal - true se è il marker di destinazione (più grande, bordo bianco)
     * @param {boolean} isIsolated - true se il marker non è collegato da nessuna linea (nessun
     *   hop di traceroute disponibile per questa sessione): il bordo viene tratteggiato per
     *   distinguerlo a colpo d'occhio da un normale punto di destinazione con rotta nota
     * @param {string} [popupHtml] - HTML del popup da associare, se presente
     * @returns {L.CircleMarker} Il marker creato
     */
    function createImportedMarker(layerGroup, latLng, color, isFinal, isIsolated, popupHtml) {
        const marker = L.circleMarker(latLng, {
            pane: 'importedPane',
            radius: isFinal ? 8 : 4,
            color: isFinal ? '#ffffff' : color,
            weight: isFinal ? 3 : 1.5,
            dashArray: isIsolated ? '3, 3' : null,
            fillColor: color,
            fillOpacity: isFinal ? 1 : 0.75,
            interactive: true
        });

        if (popupHtml) marker.bindPopup(popupHtml);
        marker.addTo(layerGroup);
        return marker;
    }

    /**
     * Disegna una linea curva tratteggiata (stessa formula quadratica di Bézier usata in
     * dashboard/mapRoutes.js, duplicata qui volutamente per mantenere il modulo indipendente).
     *
     * @param {L.LayerGroup} layerGroup - Layer a cui aggiungere la linea
     * @param {[number, number]} start - Coordinate [lat, lon] di partenza
     * @param {[number, number]} end - Coordinate [lat, lon] di arrivo
     * @param {string} color - Colore della linea
     * @returns {L.Polyline} La linea creata
     */
    function drawImportedCurveLine(layerGroup, start, end, color) {
        const latlngs = [];
        const offsetX = (start[0] + end[0]) / 2;
        const offsetY = (start[1] + end[1]) / 2;
        const curvature = 0.15;

        const controlPoint = [
            offsetX + (end[1] - start[1]) * curvature,
            offsetY - (end[0] - start[0]) * curvature
        ];

        for (let i = 0; i <= 20; i++) {
            const t = i / 20;
            const lat = (1 - t) * (1 - t) * start[0] + 2 * (1 - t) * t * controlPoint[0] + t * t * end[0];
            const lng = (1 - t) * (1 - t) * start[1] + 2 * (1 - t) * t * controlPoint[1] + t * t * end[1];
            latlngs.push([lat, lng]);
        }

        const line = L.polyline(latlngs, {
            color: color,
            weight: 2.5,
            opacity: 0.65,
            dashArray: '4, 5', // Tratteggiata: distingue visivamente un percorso "storico/importato" da uno live
            smoothFactor: 1,
            interactive: false
        });

        line.addTo(layerGroup);
        return line;
    }

    /**
     * Costruisce il contenuto HTML del popup per un nodo importato.
     *
     * @param {string} title - Titolo del popup (es. "Destinazione (dati importati)")
     * @param {string} ip - IP del nodo
     * @param {string} cityOrName - Nome/città del nodo, o l'IP stesso se assente
     * @param {string} [extra] - Righe HTML aggiuntive (servizio/byte per la destinazione,
     *   numero hop per i nodi intermedi), con i dati del file già passati da escapeHtml
     * @returns {string} Markup HTML del popup
     */
    function buildPopupHtml(title, ip, cityOrName, extra) {
        // Nome e IP vengono dal file importato: escapeHtml (htmlUtils.js) li inserisce come testo
        return `
            <div style="font-family: monospace; min-width: 200px; color: #f1f5f9; padding: 4px;">
                <b style="color: #facc15; display: block; margin-bottom: 6px; font-size: 1.05em; border-bottom: 1px solid #334155; padding-bottom: 4px;">
                    📁 ${title}
                </b>
                <span style="color: #cbd5e1;">Nome: ${escapeHtml(cityOrName || ip)}</span><br>
                <span style="color: #94a3b8; font-size: 0.9em;">IP: ${escapeHtml(ip)}</span>
                ${extra || ''}
            </div>
        `;
    }

    /**
     * Disegna la rotta completa di una singola sessione importata (hop intermedi + destinazione).
     * Non disegna un punto "sorgente": la catena parte dal primo hop noto (se presente).
     *
     * @param {L.LayerGroup} layerGroup - Layer a cui aggiungere linee e marker
     * @param {object} session - Sessione importata (schema snake_case, con eventuale
     *   array `hops`)
     */
    function renderSessionRoute(layerGroup, session) {
        if (!session || session.lat === null || session.lat === undefined || session.lon === null || session.lon === undefined) {
            return; // Sessione priva di coordinate: non rappresentabile sulla mappa
        }

        const color = colorForSession(session);
        const hops = Array.isArray(session.hops) ? [...session.hops].sort((a, b) => a.hop_number - b.hop_number) : [];

        // Catena di punti: hop intermedi (se presenti) + destinazione finale
        const points = hops
            .filter(h => h.lat !== null && h.lat !== undefined && h.lon !== null && h.lon !== undefined)
            .map(h => ({ latLng: [h.lat, h.lon], ip: h.ip, city: h.city, isFinal: false }));

        points.push({
            latLng: [session.lat, session.lon],
            ip: session.remote_ip,
            city: session.resource_name || session.host_name,
            isFinal: true
        });

        /**
         * Nessun hop noto: la destinazione resta un punto isolato, senza alcuna linea che la
         * raggiunga. Non è un errore di rendering: significa solo che il traceroute per questa
         * sessione non ha completato in tempo (molto comune: router intermedi che non
         * rispondono ai probe ICMP/UDP) — la destinazione stessa resta comunque affidabile,
         * perché geolocalizzata direttamente dall'IP realmente osservato nel traffico.
         */
        const isIsolated = points.length === 1;

        // Disegna le linee tra i punti consecutivi
        for (let i = 0; i < points.length - 1; i++) {
            drawImportedCurveLine(layerGroup, points[i].latLng, points[i + 1].latLng, color);
        }

        // Disegna i marker
        points.forEach((p, idx) => {
            const securityHtml = (p.isFinal && session.security_label)
                ? `<br><span style="color: ${escapeHtml(SECURITY_LEVEL_COLORS[session.security_level] || '#94a3b8')}; font-size: 0.85em; font-weight: bold;">🔐 ${escapeHtml(session.security_label)}</span>`
                : '';

            const extra = p.isFinal
                ? `<br><span style="color: #10b981; font-size: 0.85em;">Servizio: ${escapeHtml(session.service || 'N/A')}</span>
                   <br><span style="color: #94a3b8; font-size: 0.85em;">Byte totali: ${escapeHtml(session.total_bytes || 0)}</span>
                   ${securityHtml}
                   ${isIsolated ? '<br><span style="color: #f59e0b; font-size: 0.8em;">⚠ Nessun dato traceroute disponibile</span>' : ''}`
                : `<br><span style="color: #64748b; font-size: 0.8em;">Hop #${idx + 1} (transito)</span>`;

            const popup = buildPopupHtml(
                p.isFinal ? 'Destinazione (dati importati)' : 'Nodo intermedio (dati importati)',
                p.ip,
                p.city,
                extra
            );

            createImportedMarker(layerGroup, p.latLng, color, p.isFinal, p.isFinal && isIsolated, popup);
        });
    }

    /**
     * Punto di ingresso pubblico: ricostruisce sulla mappa l'intero dataset importato.
     *
     * @param {object[]} sessions - Sessioni del DB importato (schema snake_case)
     */
    function renderDataset(sessions) {
        const layerGroup = getLayerGroup();
        if (!layerGroup) {
            console.warn('[MAP IMPORT] Mappa non ancora pronta (window.map non disponibile): rendering rimandato.');
            return;
        }

        clear();

        if (!Array.isArray(sessions) || sessions.length === 0) return;

        let drawnCount = 0;
        sessions.forEach(session => {
            renderSessionRoute(layerGroup, session);
            if (session.lat !== null && session.lat !== undefined) {
                drawnCount++;
            }
        });

        console.log(`[MAP IMPORT] Ricostruite ${drawnCount}/${sessions.length} sessioni sulla mappa (dataset importato).`);
    }

    /**
     * Svuota il layer dedicato ai dati importati, senza toccare la mappa real-time
     */
    function clear() {
        if (importLayerGroup) {
            importLayerGroup.clearLayers();
        }
    }

    return {
        renderDataset,
        clear
    };
})();
