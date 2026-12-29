/**
 * ================================================================================
 * ENTRY POINT PRINCIPALE E ORCHESTRATORE APPLICATIVO (app.js)
 * ================================================================================
 * Questo modulo costituisce il core dell'applicazione backend. Gestisce l'inizializzazione
 * delle variabili d'ambiente, avvia il server Web e Socket.IO, configura lo sniffer di rete,
 * elabora i pacchetti catturati, li accumula in un buffer e distribuisce i dati al client
 * via WebSocket a intervalli regolari (batch).
 * ================================================================================
 */

// ================================================================================
// PASSO 1: IMPORTAZIONE DIPENDENZE E MODULI INTERNI
// ================================================================================
require('dotenv').config();
const geoip = require('geoip-lite');

const { initSniffer } = require('./network/sniffer');
const { startServer } = require('./server/webServer');
const { generateRandomColor, getNetworkDeviceIP, translateFlags, isPrivateIp } = require('./utils/networkUtils');
const { resolveResourceDetails, recordDnsQuery, forgetConnection } = require('./services/dnsService');
const { getServiceName } = require('./services/portService');
const { runNativeTraceroute } = require('./services/traceroute');
const { enqueueProviderLookup, getCachedProvider } = require('./services/providerService');
const { assessConnectionSecurity, forgetSessionSecurity } = require('./services/securityService');
const { upsertSession, updateSessionStatus, closeAllActiveSessions, updateSessionProvider } = require('./database/dbService');

// ================================================================================
// PASSO 2: CONFIGURAZIONE INIZIALE ED AVVIO SERVER WEB / SOCKET.IO
// ================================================================================
const myIp = getNetworkDeviceIP();
const webPort = 3000; 

const io = startServer(webPort);

console.log(`[SISTEMA] IP Monitorato: ${myIp}`);

/**
 * Formatta una data/ora completa in italiano (GG/MM/AAAA, HH:mm:ss).
 *
 * @param {string|number|Date} [rawTime] - Timestamp/data grezza da formattare
 * @returns {string} Data/ora formattata; se `rawTime` è assente o non valido, usa
 *   l'istante corrente come fallback
 */
function getFullFormattedDateTime(rawTime) {
    const dateObj = rawTime ? new Date(rawTime) : new Date();
    const validDate = isNaN(dateObj.getTime()) ? new Date() : dateObj;
    
    return validDate.toLocaleString('it-IT', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
    });
}

// ================================================================================
// PASSO 3: INIZIALIZZAZIONE MAPPE DI STATO, SESSIONI E BUFFER WEBSOCKET
// ================================================================================
const sessionColors = new Map();        // Traccia il colore univoco associato a ciascuna sessione (IP:Porta)
const sessionTotalBytes = new Map();    // Traccia il volume di traffico accumulato in byte per ciascuna sessione
const sessionLastSeen = new Map();      // Traccia l'ultimo timestamp (ms) di attività della sessione
const sessionResourceNames = new Map(); // Traccia nome della risorsa e sua fonte: { resourceName, nameSource }
const idleNotifiedSessions = new Set(); // Sessioni già segnalate come inattive al frontend
const closedSessions = new Map();       // Sessioni chiuse da FIN/RST -> istante (ms) della chiusura

/**
 * Libera la memoria di una sessione in tutti i servizi che tengono stato per sessionId.
 * Non tocca closedSessions, che va gestita a parte.
 *
 * @param {string} sessionId - Sessione da dimenticare
 */
function forgetSession(sessionId) {
    sessionColors.delete(sessionId);
    sessionTotalBytes.delete(sessionId);
    sessionLastSeen.delete(sessionId);
    sessionResourceNames.delete(sessionId);
    idleNotifiedSessions.delete(sessionId);
    forgetConnection(sessionId);
    forgetSessionSecurity(sessionId);
}

/**
 * Buffer backend per l'emissione in batch verso il client: ogni 100ms un solo
 * messaggio 'packet_batch' con tutti i pacchetti accumulati, invece di un messaggio
 * WebSocket per pacchetto. Tutti i listener client (dashboard.js, bandwidthFeed.js,
 * dbview/analytics.js) ascoltano questo evento.
 */
let packetBuffer = [];
const FLUSH_INTERVAL_MS = 100;

setInterval(() => {
    if (packetBuffer.length === 0) return;
    const batch = packetBuffer;
    packetBuffer = [];
    io.emit('packet_batch', batch);
}, FLUSH_INTERVAL_MS);

// ================================================================================
// PASSO 4: INIZIALIZZAZIONE DELLO SNIFFER DI RETE ED ELABORAZIONE PACCHETTI
// ================================================================================
/**
 * ================================================================================
 * PIPELINE DI ELABORAZIONE DI UN SINGOLO PACCHETTO CATTURATO
 * ================================================================================
 * Invocata da network/sniffer.js per OGNI pacchetto catturato (TCP, UDP o DNS).
 * Instrada i pacchetti DNS a parte per popolare le mappe di associazione
 * IP->dominio, poi per TCP/UDP calcola sessione/direzione, arricchisce il pacchetto
 * con nome risorsa/provider/servizio/geolocalizzazione (vedi FASE 1-11 sotto), lo
 * inoltra al buffer WebSocket e lo persiste su SQLite.
 *
 * @param {object} packet - Pacchetto decodificato emesso da network/sniffer.js
 */
initSniffer(myIp, async (packet) => {

    // ================================================================================
    // FASE 1: GESTIONE PRIORITARIA PACCHETTI DNS
    // ================================================================================
    if (packet.type === 'DNS') {
        recordDnsQuery(packet.payload);
        return;
    }

    // ================================================================================
    // FASE 2: CALCOLO DIREZIONE, IDENTIFICATIVO SESSIONE E FILTRO TRAFFICO DASHBOARD
    // ================================================================================
    const isOutbound = packet.src === myIp;
    const localPort = isOutbound ? packet.srcPort : packet.dstPort;
    const remoteIp = isOutbound ? packet.dst : packet.src;
    const remotePort = isOutbound ? packet.dstPort : packet.srcPort;
    /**
     * Una sessione = una connessione reale (TCP o QUIC/UDP): la porta locale distingue le
     * connessioni che il browser apre in parallelo verso lo stesso IP:porta. Senza di
     * essa servizi diversi sullo stesso IP (google.com e youtube.com sui server Google)
     * finirebbero nella stessa sessione con un solo nome, e il FIN di una connessione
     * chiuderebbe anche le altre. IP e porta remota restano i primi due campi, perché il
     * frontend li ricava con sessionId.split(':').
     */
    const sessionId = `${remoteIp}:${remotePort}:${localPort}`;

    /**
     * Esclude solo il traffico verso/da questo stesso server Express (dashboard+websocket):
     * il controllo va fatto sulla porta LOCALE, non su remotePort — un servizio remoto che
     * usasse per coincidenza la stessa porta del webserver locale non va escluso per errore.
     */
    if (localPort === webPort) return;

    /**
     * Dopo FIN/RST arrivano ancora pochi pacchetti di chiusura (ACK, FIN dell'altro lato):
     * vanno ignorati, altrimenti riaprirebbero la sessione appena chiusa (DB di nuovo
     * 'active', card non più rossa). Fa eccezione un SYN senza ACK, cioè una connessione
     * nuova che ha riusato la stessa porta locale.
     */
    if (closedSessions.has(sessionId)) {
        const isNewTcpConnection = packet.type === 'TCP' && (packet.flags & 0x02) && !(packet.flags & 0x10);
        if (!isNewTcpConnection) return;
        closedSessions.delete(sessionId);
    }

    // ================================================================================
    // FASE 3: REGISTRAZIONE SESSIONE, COLORE ED ESECUZIONE TRACEROUTE
    // ================================================================================
    if (!sessionColors.has(sessionId)) {
        sessionColors.set(sessionId, generateRandomColor());

        // Esegue il traceroute e la risoluzione provider solo per indirizzi pubblici
        if (!isPrivateIp(remoteIp)) {
            runNativeTraceroute(remoteIp, io);

            // Arricchimento provider asincrono, non bloccante (fire-and-forget)
            enqueueProviderLookup(remoteIp, (ip, result) => {
                updateSessionProvider(ip, result.providerLabel);
                io.emit('provider_resolved', {
                    remoteIp: ip,
                    provider: result.providerLabel,
                    isp: result.isp,
                    asn: result.asn
                });
            });
        }
    }
    const sessionColor = sessionColors.get(sessionId);

    // ================================================================================
    // FASE 4: ACCUMULO E CALCOLO VOLUME DI TRAFFICO (KB)
    // ================================================================================
    const totalBytes = (sessionTotalBytes.get(sessionId) || 0) + (packet.size || 0);
    sessionTotalBytes.set(sessionId, totalBytes);
    const totalKB = (totalBytes / 1024).toFixed(2);

    // ================================================================================
    // FASE 5: RISOLUZIONE DETTAGLI RISORSA (DNS, SNI TLS, PROVIDER)
    // ================================================================================
    const resolved = await resolveResourceDetails(remoteIp, packet.payload, sessionId);
    const { hostName, technicalSubtitle, provider: detectedProvider, flow } = resolved;
    let { resourceName, nameSource } = resolved;

    // Se ip-api.com ha già risolto questo IP, il suo risultato ha priorità sull'euristica hardcoded
    const cachedProviderInfo = getCachedProvider(remoteIp);
    const provider = cachedProviderInfo ? cachedProviderInfo.providerLabel : detectedProvider;

    /**
     * Nessuna fonte ha dato un nome (né SNI, né DNS, né reverse DNS): invece di
     * "Risorsa Web" si mostra almeno chi gestisce l'IP secondo ip-api.com, es.
     * "Server Anthropic, PBC". Il risultato arriva in modo asincrono, quindi i primi
     * pacchetti di una connessione nuova possono essere ancora "Risorsa Web".
     */
    if (nameSource === 'none' && cachedProviderInfo && cachedProviderInfo.providerLabel) {
        resourceName = `Server ${cachedProviderInfo.providerLabel}`;
        nameSource = 'provider';
    }

    sessionLastSeen.set(sessionId, Date.now());
    sessionResourceNames.set(sessionId, { resourceName, nameSource });
    // Traffico ripreso: se la sessione era stata segnalata inattiva, potrà esserlo di nuovo
    idleNotifiedSessions.delete(sessionId);
    
    // ================================================================================
    // FASE 6: IDENTIFICAZIONE SERVIZIO / PROTOCOLLO APPLICATIVO
    // ================================================================================
    const serviceName = getServiceName(remotePort, packet.service);

    // ================================================================================
    // FASE 6-BIS: STIMA DEL LIVELLO DI SICUREZZA (HTTP in chiaro / versione TLS)
    // ================================================================================
    const security = assessConnectionSecurity(sessionId, remotePort, packet.payload);

    // ================================================================================
    // FASE 7: GEOLOCALIZZAZIONE IP REMOTO
    // ================================================================================
    const geo = geoip.lookup(remoteIp);
    const lat = geo ? geo.ll[0] : null;
    const lon = geo ? geo.ll[1] : null;

    // ================================================================================
    // FASE 8: TRADUZIONE FLAG TCP E DIMENSIONE PACCHETTO
    // ================================================================================
    // UDP non ha flag: senza questa distinzione translateFlags restituirebbe "ACK"
    const readableFlags = packet.type === 'UDP' ? 'UDP' : translateFlags(packet.flags);
    /**
     * packet.size è sempre popolato per pacchetti TCP/UDP da network/sniffer.js
     * (i pacchetti DNS, unico caso privo di `size`, sono già gestiti ed usciti in FASE 1)
     */
    const packetSizeBytes = packet.size || 0;

    // ================================================================================
    // FASE 9: COSTRUZIONE DTO METADATI PACCHETTO
    // ================================================================================
    const formattedTime = getFullFormattedDateTime(packet.timestamp);

    const packetData = {
        sessionId,
        remoteIp,
        hostName,
        resourceName,
        nameSource,                 // da dove viene il nome ('sni', 'ip', 'system-dns', 'reverse-dns', 'provider', 'none'): la card spiega la causa se non è un SNI
        transport: packet.type,     // 'TCP' o 'UDP', serve alla card per spiegare perché manca l'SNI
        technicalSubtitle,
        provider,
        flow,
        securityLevel: security ? security.level : null,
        securityLabel: security ? security.label : null,
        totalKB,
        size: packetSizeBytes,
        isOutbound,
        remotePort,
        sessionColor,
        service: serviceName,
        country: packet.country,
        lat,
        lon,
        direction: isOutbound ? "-->" : "<--",
        flags: readableFlags,
        time: formattedTime
    };

    // ================================================================================
    // FASE 10: INSERIMENTO NEL BUFFER WEBSOCKET E SALVATAGGIO DATABASE
    // ================================================================================
    packetBuffer.push(packetData);

    // Salvataggio / Aggiornamento in tempo reale nel Database SQLite
    upsertSession({
        sessionId,
        remoteIp,
        remotePort,
        hostName,
        resourceName,
        technicalSubtitle,
        provider,
        country: packet.country || 'N/A',
        service: serviceName,
        totalBytes,
        lat,
        lon,
        flow: flow || null,
        securityLevel: security ? security.level : null,
        securityLabel: security ? security.label : null,
        formattedTime
    });

    // ================================================================================
    // FASE 11: GESTIONE CHIUSURA SESSIONE (FLAG FIN O RST)
    // ================================================================================
    if (readableFlags.includes('FIN') || readableFlags.includes('RST')) {
        io.emit('session_closed', {
            sessionId,
            reason: readableFlags.includes('RST') ? 'Reset' : 'Finished'
        });

        // Aggiorna lo stato nel database
        updateSessionStatus(sessionId, 'closed');

        // La memoria si libera subito; il segno in closedSessions fa scartare i pacchetti di coda
        forgetSession(sessionId);
        closedSessions.set(sessionId, Date.now());
    }
});

// ================================================================================
// PASSO 5: SESSIONI INATTIVE E PULIZIA DELLA MEMORIA
// ================================================================================
const IDLE_TIMEOUT_MS = 20 * 1000;          // Inattività dopo cui una risorsa anonima è segnalata "idle"
const STALE_SESSION_MS = 10 * 60 * 1000;    // Inattività dopo cui una sessione viene dimenticata
const CLOSED_GRACE_MS = 60 * 1000;          // Per quanto si scartano i pacchetti di coda dopo FIN/RST
const CLEANUP_CHECK_MS = 5 * 1000;          // Controllo ogni 5 secondi

setInterval(() => {
    const now = Date.now();

    for (const [sessionId, lastSeen] of sessionLastSeen.entries()) {
        const idleMs = now - lastSeen;

        /**
         * Le risorse senza il nome del sito (nessun nome, o solo il server dal reverse DNS
         * o dal provider) vengono segnalate inattive dopo 20s. I contatori restano: se il
         * traffico riprende, i byte continuano a sommarsi invece di ripartire da zero.
         */
        const { resourceName = '', nameSource = 'none' } = sessionResourceNames.get(sessionId) || {};
        const isAnonymous = nameSource === 'reverse-dns' || nameSource === 'provider' || nameSource === 'none';

        if (isAnonymous && idleMs >= IDLE_TIMEOUT_MS && !idleNotifiedSessions.has(sessionId)) {
            console.log(`[CLEANUP] Risorsa inattiva per timeout: ${sessionId} (${resourceName})`);
            idleNotifiedSessions.add(sessionId);

            // Notifica il Frontend via Socket per ingrigire la card
            io.emit('session_closed', {
                sessionId,
                reason: 'Idle Timeout'
            });
            updateSessionStatus(sessionId, 'idle');
        }

        // Senza traffico da 10 minuti la connessione è finita senza FIN (tipico di UDP/QUIC)
        if (idleMs >= STALE_SESSION_MS) {
            forgetSession(sessionId);
        }
    }

    for (const [sessionId, closedAt] of closedSessions.entries()) {
        if (now - closedAt >= CLOSED_GRACE_MS) closedSessions.delete(sessionId);
    }
}, CLEANUP_CHECK_MS);

// ================================================================================
// PASSO 6: GESTIONE CHIUSURA PULITA DEL PROCESSO
// ================================================================================
/**
 * Gestisce l'arresto pulito del processo (Ctrl+C o kill): forza il flush di eventuali
 * dati ancora bufferizzati su SQLite prima di terminare, così nessun pacchetto/sessione
 * recente viene perso alla chiusura.
 */
function handleShutdown() {
    console.log('\n[SISTEMA] Chiusura applicazione in corso...');
    closeAllActiveSessions();
    process.exit(0);
}

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);