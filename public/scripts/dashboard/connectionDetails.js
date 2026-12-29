/**
 * ====================================================================================
 * PANNELLO DETTAGLI DELLA CONNESSIONE SELEZIONATA (dashboard/connectionDetails.js)
 * ====================================================================================
 * Quando una connessione viene selezionata (click sulla card o sulla sua rotta),
 * mapHighlight.js apre questo pannello fisso a destra. Mostra tutti i parametri della
 * connessione, ognuno con una breve spiegazione apribile, e si aggiorna ogni secondo
 * finché resta aperto. Funziona sia per le connessioni live sia per le card di un DB
 * importato (con i soli dati salvati nel database).
 *
 * Tiene anche le statistiche per sessione (pacchetti e byte in/out, flag TCP, prima e
 * ultima attività) che il server non invia: dashboard.js gliele passa a ogni batch.
 *
 * Dipende da: dashboard.js (sessionsMap, ultimo pacchetto per sessione), mapCore.js
 * (sessionRoutes, per gli hop del traceroute), uiCardHelpers.js (describeNameSource,
 * SNI_NOTE), mapHighlight.js (window.clearHighlight, per la chiusura).
 * ====================================================================================
 */

// ================================================================================
// PASSO 1: STATISTICHE PER SESSIONE
// ================================================================================
/**
 * sessionId -> { firstSeen, lastSeen, pktIn, pktOut, bytesIn, bytesOut, flags }.
 * `flags` conta quante volte è comparso ogni flag TCP (SYN, ACK, PSH, FIN, RST).
 * I conteggi partono da quando la pagina è aperta, non dall'avvio della cattura.
 */
const sessionStats = new Map();

/**
 * Aggiorna le statistiche delle sessioni con i pacchetti di un batch.
 *
 * @param {object[]} packets - Pacchetti dell'evento 'packet_batch'
 */
function trackSessionPackets(packets) {
    const now = Date.now();
    for (const p of packets) {
        if (!p || !p.sessionId) continue;

        let stats = sessionStats.get(p.sessionId);
        if (!stats) {
            stats = { firstSeen: now, lastSeen: now, pktIn: 0, pktOut: 0, bytesIn: 0, bytesOut: 0, flags: {} };
            sessionStats.set(p.sessionId, stats);
        }

        stats.lastSeen = now;
        const size = p.size || 0;
        if (p.isOutbound) {
            stats.pktOut++;
            stats.bytesOut += size;
        } else {
            stats.pktIn++;
            stats.bytesIn += size;
        }

        // I flag arrivano come "ACK+PSH"; per UDP il campo vale "UDP" e non è un flag
        if (p.transport !== 'UDP' && p.flags) {
            for (const flag of p.flags.split('+')) {
                stats.flags[flag] = (stats.flags[flag] || 0) + 1;
            }
        }
    }
}

// ================================================================================
// PASSO 2: TESTI DI SPIEGAZIONE
// ================================================================================
const NAME_SOURCE_LABELS = {
    sni: 'SNI della connessione',
    ip: "DNS o altre connessioni verso lo stesso IP",
    'system-dns': 'Cache DNS di Windows',
    'reverse-dns': "Reverse DNS (PTR) dell'IP",
    provider: "Proprietario dell'IP (ip-api.com)",
    none: 'Nessuna'
};

const FLAG_MEANINGS = {
    SYN: 'apertura della connessione (primo passo dell\'handshake)',
    ACK: 'conferma dei dati ricevuti',
    PSH: "dati da consegnare subito all'applicazione",
    FIN: 'chiusura regolare',
    RST: 'interruzione immediata (reset)'
};

const SECURITY_HELP = {
    secure: 'TLS 1.3: la versione più recente del protocollo di cifratura.',
    adequate: 'TLS 1.2: ancora considerata sicura, ma meno moderna della 1.3.',
    weak: 'Versione di TLS precedente alla 1.2: cifratura ormai considerata debole.',
    insecure: 'HTTP in chiaro: chiunque sia sulla rete può leggere il contenuto.'
};

const WELL_KNOWN_PORTS = { 80: 'HTTP', 443: 'HTTPS', 53: 'DNS', 8443: 'HTTPS alternativo', 22: 'SSH', 21: 'FTP', 25: 'SMTP' };

/**
 * Spiegazione della fonte del nome: la causa (se il nome non viene dall'SNI) oppure
 * cosa significa averlo letto dall'SNI.
 *
 * @param {object} model - Modello della connessione (getDetailsModel)
 * @returns {string} Testo della spiegazione
 */
function explainName(model) {
    if (model.imported) return 'Per le sessioni importate la fonte del nome non è salvata nel database.';
    const cause = typeof describeNameSource === 'function' ? describeNameSource(model.packet) : null;
    const sniNote = typeof SNI_NOTE === 'string' ? ` ${SNI_NOTE}` : '';
    return cause
        ? `${cause}${sniNote}`
        : `Il nome è quello che il browser ha dichiarato aprendo questa connessione (SNI), quindi è affidabile.${sniNote}`;
}

/**
 * Spiegazione del protocollo di trasporto.
 *
 * @param {object} model - Modello della connessione
 * @returns {string} Testo della spiegazione
 */
function explainTransport(model) {
    if (model.transport === 'UDP' && Number(model.remotePort) === 443) {
        return 'UDP sulla porta 443 è QUIC (HTTP/3): un trasporto cifrato fin dal primo pacchetto, senza handshake né flag TCP.';
    }
    if (model.transport === 'UDP') {
        return 'UDP: pacchetti indipendenti, senza connessione, conferme o flag.';
    }
    if (model.transport === 'TCP') {
        return 'TCP: connessione affidabile con conferme (ACK). Si apre con SYN e si chiude con FIN, o viene interrotta con RST.';
    }
    return 'Protocollo non salvato per le sessioni importate.';
}

/**
 * Valore e spiegazione dello stato della connessione.
 *
 * @param {object} model - Modello della connessione
 * @returns {{label: string, help: string}} Stato leggibile e spiegazione
 */
function explainStatus(model) {
    switch (model.status) {
        case 'active':
            return { label: '● Attiva', help: 'Sono arrivati pacchetti di recente.' };
        case 'idle':
            return {
                label: '● Inattiva',
                help: 'Nessun pacchetto da almeno 20 secondi. Il server lo segnala solo per le connessioni senza un nome certo (né SNI né DNS).'
            };
        case 'closed': {
            const reasons = {
                Finished: 'chiusa regolarmente: è passato un pacchetto con il flag FIN.',
                Reset: 'interrotta: è passato un pacchetto con il flag RST.',
                '': 'segnata come chiusa dalla pulizia automatica (Impostazioni) dopo un periodo senza traffico.'
            };
            return { label: '● Chiusa', help: `Connessione ${reasons[model.closeReason] ?? reasons['']}` };
        }
        case 'removed':
            return { label: '● Rimossa', help: 'La card non è più presente: i dati mostrati sono gli ultimi ricevuti.' };
        default:
            return { label: model.statusLabel || '—', help: 'Stato salvato nel database al momento dell\'esportazione.' };
    }
}

// ================================================================================
// PASSO 3: MODELLO DEI DATI DA MOSTRARE
// ================================================================================
/**
 * Formatta un numero di byte in B, KB o MB.
 *
 * @param {number} bytes - Byte da formattare
 * @returns {string} Valore leggibile
 */
function formatBytes(bytes) {
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
}

/**
 * Formatta una durata in millisecondi come "1h 02m", "3m 05s" o "12s".
 *
 * @param {number} ms - Durata in millisecondi
 * @returns {string} Durata leggibile
 */
function formatDuration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const pad = (n) => String(n).padStart(2, '0');
    if (h > 0) return `${h}h ${pad(m)}m`;
    if (m > 0) return `${m}m ${pad(s % 60)}s`;
    return `${s}s`;
}

/**
 * ================================================================================
 * COSTRUZIONE DEL MODELLO DI UNA CONNESSIONE
 * ================================================================================
 * Raccoglie in un unico oggetto tutto ciò che il pannello mostra, da una sessione
 * live (ultimo pacchetto + statistiche + rotta sulla mappa) o da una card importata
 * (riga del database salvata sulla card da uiImportedCards.js).
 *
 * @param {string} sessionId - Id della card selezionata
 * @returns {object|null} Modello della connessione, o null se non ci sono dati
 */
function getDetailsModel(sessionId) {
    const card = document.getElementById(sessionId);

    if (card && card._importedSession) {
        const s = card._importedSession;
        return {
            imported: true,
            name: s.resource_name || s.host_name || s.remote_ip,
            server: s.technical_subtitle || s.host_name || '',
            remoteIp: s.remote_ip,
            remotePort: s.remote_port,
            localPort: (s.session_id || '').split(':')[2] || '',
            transport: null,
            service: s.service,
            country: s.country,
            provider: s.provider,
            flow: s.flow,
            securityLevel: s.security_level,
            securityLabel: s.security_label,
            status: null,
            statusLabel: s.status === 'active' ? 'Attiva' : (s.status === 'idle' ? 'Inattiva' : 'Chiusa'),
            totalBytes: Number(s.total_bytes) || 0,
            firstSeenText: s.first_seen || '—',
            lastSeenText: s.last_seen || '—',
            hops: (s.hops || []).map(h => ({ ip: h.ip, provider: h.provider, place: [h.city, h.country].filter(Boolean).join(', ') }))
        };
    }

    const packet = typeof sessionsMap !== 'undefined' ? sessionsMap.get(sessionId) : null;
    if (!packet) return null;

    let status = 'removed';
    if (card) {
        status = card.classList.contains('closed-card') ? 'closed'
            : card.classList.contains('idle-card') ? 'idle'
            : 'active';
    }

    const route = typeof sessionRoutes !== 'undefined' ? sessionRoutes.get(sessionId) : null;
    // ips della rotta: ['Localhost', ...hop intermedi..., IP destinazione]
    const hops = route
        ? route.ips.slice(1, -1).map((ip, i) => ({ ip, provider: route.providers ? route.providers[i + 1] : null, place: '' }))
        : [];

    return {
        imported: false,
        packet,
        stats: sessionStats.get(sessionId) || null,
        name: packet.resourceName || packet.remoteIp,
        nameSource: packet.nameSource,
        server: packet.technicalSubtitle || packet.hostName || '',
        remoteIp: packet.remoteIp,
        remotePort: packet.remotePort,
        localPort: sessionId.split(':')[2] || '',
        transport: packet.transport,
        service: packet.service,
        country: packet.country,
        provider: packet.provider,
        flow: packet.flow,
        securityLevel: packet.securityLevel,
        securityLabel: packet.securityLabel,
        status,
        closeReason: card ? (card.dataset.closeReason || '') : '',
        totalBytes: Math.round(parseFloat(packet.totalKB || 0) * 1024),
        hasRoute: !!route,
        hops
    };
}

// ================================================================================
// PASSO 4: RIGHE DEL PANNELLO
// ================================================================================
/**
 * ================================================================================
 * DEFINIZIONE DELLE RIGHE DEL PANNELLO
 * ================================================================================
 * Ogni riga ha un'etichetta, un valore e una spiegazione (apribile cliccando la riga),
 * calcolati dal modello. Le righe con `liveOnly` non hanno senso per una sessione
 * importata e vengono nascoste.
 */
const DETAIL_SECTIONS = [
    {
        title: 'Identità',
        rows: [
            {
                label: 'Fonte del nome',
                value: m => m.imported ? '—' : (NAME_SOURCE_LABELS[m.nameSource] || '—'),
                help: explainName
            },
            {
                label: 'Server',
                value: m => m.server || '—',
                help: () => 'Nome tecnico del server che risponde (dall\'SNI o dal reverse DNS). Spesso è un nodo di una CDN, quindi è diverso dal nome del sito.'
            },
            {
                label: 'IP remoto',
                value: m => m.remoteIp || '—',
                help: () => 'Indirizzo IPv4 del server. Più connessioni, e con le CDN anche più siti, possono usare lo stesso IP.'
            },
            {
                label: 'Provider',
                value: m => m.provider || '—',
                help: () => 'Chi gestisce la rete a cui appartiene l\'IP (ISP o sistema autonomo, da ip-api.com). Per i siti grandi è spesso il sito stesso o una CDN.'
            },
            {
                label: 'Famiglia',
                value: m => m.flow || '—',
                help: () => 'Gruppo di domini dello stesso servizio (es. youtube.com e googlevideo.com sono entrambi YouTube): serve a raggruppare il traffico.'
            },
            {
                label: 'Paese',
                value: m => m.country || '—',
                help: () => 'Ricavato dall\'IP con un database di geolocalizzazione (geoip-lite): è la posizione approssimativa del server, non la sede del sito.'
            }
        ]
    },
    {
        title: 'Trasporto e sicurezza',
        rows: [
            {
                label: 'Protocollo',
                value: m => [m.transport, m.service].filter(Boolean).join(' · ') || '—',
                help: explainTransport
            },
            {
                label: 'Porta remota',
                value: m => m.remotePort ? `${m.remotePort}${WELL_KNOWN_PORTS[m.remotePort] ? ` (${WELL_KNOWN_PORTS[m.remotePort]})` : ''}` : '—',
                help: () => 'Porta del servizio sul server: indica che tipo di servizio è (443 = HTTPS, 80 = HTTP, 53 = DNS).'
            },
            {
                label: 'Porta locale',
                value: m => m.localPort || '—',
                help: () => 'Porta scelta dal sistema operativo per questa connessione: è ciò che distingue due connessioni verso lo stesso server e la stessa porta.'
            },
            {
                label: 'Sicurezza',
                value: m => m.securityLabel || 'Non stimata',
                help: m => SECURITY_HELP[m.securityLevel]
                    || 'Non ancora stimata: serve il primo messaggio TLS (ClientHello), che manca se la connessione era già aperta all\'avvio dell\'analyzer.'
            }
        ]
    },
    {
        title: 'Traffico',
        rows: [
            {
                label: 'Stato',
                value: m => explainStatus(m).label,
                help: m => explainStatus(m).help
            },
            {
                label: 'Totale',
                value: m => formatBytes(m.totalBytes),
                help: m => m.imported
                    ? 'Byte totali della sessione salvati nel database.'
                    : 'Byte totali, nei due sensi, contati dal server dall\'avvio della cattura: possono essere più di ricevuti + inviati se questa pagina è stata aperta dopo.'
            },
            {
                label: 'Ricevuti ↓',
                liveOnly: true,
                value: m => m.stats ? `${formatBytes(m.stats.bytesIn)} · ${m.stats.pktIn} pacchetti` : '—',
                help: () => 'Dati arrivati dal server, contati da quando questa pagina è aperta.'
            },
            {
                label: 'Inviati ↑',
                liveOnly: true,
                value: m => m.stats ? `${formatBytes(m.stats.bytesOut)} · ${m.stats.pktOut} pacchetti` : '—',
                help: () => 'Dati inviati dal tuo PC al server (richieste, conferme), contati da quando questa pagina è aperta.'
            },
            {
                label: 'Durata',
                value: m => m.imported ? `${m.firstSeenText} → ${m.lastSeenText}` : (m.stats ? formatDuration(m.stats.lastSeen - m.stats.firstSeen) : '—'),
                help: m => m.imported
                    ? 'Prima e ultima attività salvate nel database.'
                    : 'Tempo tra il primo e l\'ultimo pacchetto visti da questa pagina.'
            },
            {
                label: 'Ultimo pacchetto',
                liveOnly: true,
                value: m => m.stats ? `${formatDuration(Date.now() - m.stats.lastSeen)} fa` : '—',
                help: () => 'Quanto tempo è passato dall\'ultimo pacchetto di questa connessione.'
            },
            {
                label: 'Flag TCP visti',
                liveOnly: true,
                value: m => {
                    if (m.transport === 'UDP') return 'Nessuno (UDP)';
                    const flags = m.stats ? Object.entries(m.stats.flags) : [];
                    return flags.length ? flags.map(([f, n]) => `${f} ${n}`).join(' · ') : '—';
                },
                help: m => {
                    if (m.transport === 'UDP') return 'UDP non ha flag: non apre e non chiude connessioni.';
                    const seen = m.stats ? Object.keys(m.stats.flags) : [];
                    const list = (seen.length ? seen : Object.keys(FLAG_MEANINGS))
                        .map(f => `${f} = ${FLAG_MEANINGS[f] || 'flag TCP'}`)
                        .join('; ');
                    return `Quante volte ogni flag TCP è comparso. ${list}.`;
                }
            }
        ]
    }
];

// ================================================================================
// PASSO 5: APERTURA, AGGIORNAMENTO E CHIUSURA DEL PANNELLO
// ================================================================================
const DETAILS_REFRESH_MS = 1000;
let detailsSessionId = null;
let detailsRefreshTimer = null;

/**
 * Scrive un testo in un elemento solo se è cambiato: con l'aggiornamento ogni secondo
 * eviterebbe di ridisegnare righe identiche.
 *
 * @param {HTMLElement|null} el - Elemento da aggiornare
 * @param {string} text - Nuovo testo
 */
function setTextIfChanged(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
}

/**
 * Costruisce la struttura del pannello (sezioni e righe vuote) per il modello dato.
 * Le righe sono <details>: cliccandole si apre la spiegazione.
 *
 * @param {object} model - Modello della connessione
 */
function buildDetailsBody(model) {
    const body = document.getElementById('details-body');
    if (!body) return;

    let html = '';
    DETAIL_SECTIONS.forEach((section, s) => {
        html += `<section class="details-section"><h4>${section.title}</h4>`;
        section.rows.forEach((row, r) => {
            if (row.liveOnly && model.imported) return;
            html += `
                <details class="detail-row">
                    <summary>
                        <span class="detail-label">${row.label}</span>
                        <span class="detail-value" data-row="${s}-${r}"></span>
                    </summary>
                    <p class="detail-help" data-help="${s}-${r}"></p>
                </details>`;
        });
        html += '</section>';
    });

    html += `
        <section class="details-section">
            <h4>Percorso (traceroute)</h4>
            <p class="details-hops-note"></p>
            <ol class="details-hops"></ol>
        </section>`;

    body.innerHTML = html;
    body._hopsKey = null;
}

/**
 * Aggiorna titolo, valori, spiegazioni e percorso del pannello con i dati correnti.
 */
function refreshDetails() {
    if (!detailsSessionId) return;
    const model = getDetailsModel(detailsSessionId);
    if (!model) return;

    setTextIfChanged(document.getElementById('details-title'), model.name);
    setTextIfChanged(document.getElementById('details-subtitle'),
        model.imported ? 'Sessione da DB importato' : `${model.remoteIp}:${model.remotePort} · porta locale ${model.localPort}`);

    const panel = document.getElementById('connection-details');
    DETAIL_SECTIONS.forEach((section, s) => {
        section.rows.forEach((row, r) => {
            setTextIfChanged(panel.querySelector(`[data-row="${s}-${r}"]`), String(row.value(model)));
            setTextIfChanged(panel.querySelector(`[data-help="${s}-${r}"]`), row.help(model));
        });
    });

    // Il percorso si ridisegna solo quando cambiano gli hop
    const body = document.getElementById('details-body');
    const hopsKey = model.hops.map(h => h.ip).join(',');
    if (body._hopsKey !== hopsKey) {
        body._hopsKey = hopsKey;
        const list = panel.querySelector('.details-hops');
        const note = panel.querySelector('.details-hops-note');

        // Elementi creati a mano e non con innerHTML: provider e luoghi arrivano da servizi esterni
        list.replaceChildren(...model.hops.map(h => {
            const li = document.createElement('li');
            [[h.ip, 'hop-ip'], [h.provider, 'hop-provider'], [h.place, 'hop-provider']].forEach(([text, cls]) => {
                if (!text) return;
                const span = document.createElement('span');
                span.className = cls;
                span.textContent = text;
                li.appendChild(span);
            });
            return li;
        }));

        note.textContent = model.hops.length
            ? `${model.hops.length} router intermedi tra il tuo PC e il server (solo quelli localizzati, che compaiono anche sulla mappa).`
            : (model.imported || model.hasRoute
                ? 'Nessun router intermedio localizzato: il traceroute è in corso, non è riuscito, oppure i router non rispondono.'
                : 'Nessuna rotta sulla mappa: l\'IP non ha una posizione geografica nota.');
    }
}

/**
 * Riallinea la mappa dopo che l'apertura o la chiusura del pannello ne ha cambiato la
 * larghezza: Leaflet non se ne accorge da solo. Attende la fine della transizione CSS.
 */
function resizeMapAfterPanelToggle() {
    setTimeout(() => {
        if (window.map && typeof window.map.invalidateSize === 'function') window.map.invalidateSize();
    }, 300);
}

/**
 * Apre (o aggiorna, se già aperto) il pannello sulla connessione indicata.
 *
 * @param {string} sessionId - Id della card selezionata
 */
function openConnectionDetails(sessionId) {
    const panel = document.getElementById('connection-details');
    const model = getDetailsModel(sessionId);
    if (!panel || !model) return;

    const wasOpen = !!detailsSessionId;
    detailsSessionId = sessionId;

    buildDetailsBody(model);
    refreshDetails();

    panel.classList.add('open');
    panel.setAttribute('aria-hidden', 'false');
    document.body.classList.add('details-open');
    if (!wasOpen) resizeMapAfterPanelToggle();

    if (!detailsRefreshTimer) detailsRefreshTimer = setInterval(refreshDetails, DETAILS_REFRESH_MS);
}

/**
 * Chiude il pannello. Non tocca la selezione: per chiudere tutto si usa
 * window.clearHighlight(), che a sua volta chiama questa funzione.
 */
function closeConnectionDetails() {
    if (!detailsSessionId) return;
    detailsSessionId = null;

    clearInterval(detailsRefreshTimer);
    detailsRefreshTimer = null;

    const panel = document.getElementById('connection-details');
    if (panel) {
        panel.classList.remove('open');
        panel.setAttribute('aria-hidden', 'true');
    }
    document.body.classList.remove('details-open');
    resizeMapAfterPanelToggle();
}

/**
 * Dimentica le statistiche di una sessione rimossa.
 *
 * @param {string} sessionId - Sessione rimossa
 */
function forgetSessionStats(sessionId) {
    sessionStats.delete(sessionId);
}

// La X e il tasto Esc deselezionano la connessione: così si chiudono insieme pannello ed evidenziazione
document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('close-details-btn')?.addEventListener('click', () => {
        if (typeof window.clearHighlight === 'function') window.clearHighlight();
    });
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && detailsSessionId && typeof window.clearHighlight === 'function') {
        window.clearHighlight();
    }
});

window.ConnectionDetails = {
    open: openConnectionDetails,
    close: closeConnectionDetails,
    track: trackSessionPackets,
    forget: forgetSessionStats
};
