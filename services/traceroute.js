/**
 * ====================================================================================
 * SERVIZIO DI TRACCIAMENTO PERCORSO DI RETE (traceroute.js)
 * ====================================================================================
 * 
 * SCOPO DEL MODULO:
 * Ricostruire il percorso geografico e gli intermediari di rete (router/hop) che un 
 * pacchetto attraversa dal tuo computer fino all'IP di destinazione finale.
 * 
 * FUNZIONAMENTO GENERALE:
 * 1. Esecuzione Multi-Piattaforma: Avvia in background un sotto-processo di sistema:
 *    - `tracert` su sistemi Windows
 *    - `traceroute` su sistemi Linux e macOS
 * 2. Streaming dell'Output: Legge in tempo reale l'output generato dal comando mentre
 *    vengono scoperti i vari nodi di rete.
 * 3. Filtraggio e Geolocalizzazione: Per ogni riga estrae gli IP validi, ignora gli IP
 *    locali o privati (es. 192.168.x.x) e geolocalizza i nodi pubblici tramite `geoip-lite`.
 * 4. Notifica WebSocket: Invia ogni hop identificato al frontend tramite Socket.io per 
 *    la tracciatura dinamica sulla mappa.
 * ====================================================================================
 */

const { exec } = require('child_process');
const geoip = require('geoip-lite');
const { upsertHop } = require('../database/dbService');

/**
 * Hop trovati per ciascun IP di destinazione (targetIp -> hopData[]), riempito man mano
 * che il traceroute procede. La presenza di un IP indica che il suo traceroute è già
 * partito: ne viene eseguito uno solo per IP, anche se verso quell'IP si aprono molte
 * connessioni (una sessione per connessione, vedi app.js).
 */
const hopsByTarget = new Map();

/**
 * Ritardo prima di rimandare gli hop già noti a una nuova sessione. Il primo pacchetto
 * della sessione arriva al frontend con il batch successivo (ogni 100ms, app.js): gli
 * hop inviati prima che la rotta esista sulla mappa verrebbero scartati.
 */
const HOP_REPLAY_DELAY_MS = 1000;

/**
 * Avvia il traceroute del SO verso un IP, oppure, se è già stato avviato, rimanda al
 * frontend gli hop trovati finora per la nuova sessione verso quell'IP. Il frontend
 * applica ogni hop a tutte le sessioni con quell'IP e scarta quelli già presenti.
 *
 * @param {string} targetIp - Indirizzo IP di destinazione da tracciare
 * @param {object} io - Istanza di Socket.io Server per emettere gli eventi in tempo reale
 */
function runNativeTraceroute(targetIp, io) {
    // PASSO 1: Traceroute già avviato per questo IP: si rimandano solo gli hop noti
    if (hopsByTarget.has(targetIp)) {
        setTimeout(() => {
            hopsByTarget.get(targetIp).forEach(hopData => io.emit('traceroute_hop', hopData));
        }, HOP_REPLAY_DELAY_MS);
        return;
    }

    hopsByTarget.set(targetIp, []);
    console.log(`[TRACEROUTE] Avviato traceroute nativo verso ${targetIp}`);
    
    // PASSO 2: Rilevamento del sistema operativo per definire il comando nativo adeguato
    const isWindows = process.platform === 'win32';
    const command = isWindows ? `tracert -d -h 20 ${targetIp}` : `traceroute -n -m 20 ${targetIp}`;

    // Avvio del processo figlio di sistema in background
    const processStream = exec(command);
    let hopCount = 1;

    // PASSO 3: Lettura in streaming riga per riga durante la generazione dell'output
    processStream.stdout.on('data', (data) => {
        const lines = data.toString().split('\n');
        
        for (let line of lines) {
            // Regex per catturare e isolare indirizzi IPv4 standard
            const ipRegex = /\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/;
            const match = line.match(ipRegex);
            
            if (match) {
                const hopIp = match[0];
                
                /**
                 * Ignoriamo la destinazione finale (già presente nelle card) e la rete locale.
                 * Il prefisso "192.168." copre già da solo l'intera sottorete locale, incluso
                 * il router "192.168.1.1": un secondo controllo su quel prefisso era ridondante
                 * e in più avrebbe escluso per errore anche IP validi come 192.168.1.10-19/100-199.
                 */
                if (hopIp === targetIp || hopIp.startsWith('192.168.')) continue;

                /**
                 * Qui è disponibile SOLO l'indirizzo IP numerico dell'hop (nessun hostname:
                 * il comando tracert/traceroute non esegue una reverse DNS), quindi l'unica
                 * euristica applicabile è un confronto sul prefisso IP di blocchi noti.
                 */
                // PASSO 4: Geolocalizzazione del nodo intermedio e identificazione automatica del Provider
                let hopProvider = null;
                if (hopIp.startsWith('20.')) hopProvider = 'Microsoft Azure';

                const geo = geoip.lookup(hopIp);
                if (geo && geo.ll) {
                    console.log(`[TRACEROUTE] Hop #${hopCount} Rilevato: ${hopIp} (${geo.city || geo.country})`);

                    const hopData = {
                        targetIp: targetIp,
                        hopNumber: hopCount,
                        ip: hopIp,
                        lat: geo.ll[0],
                        lon: geo.ll[1],
                        country: geo.country,
                        city: geo.city || 'Nodo di Rete',
                        provider: hopProvider
                    };

                    // Invio immediato del nodo alla mappa nella dashboard (tempo reale)
                    hopsByTarget.get(targetIp).push(hopData);
                    io.emit('traceroute_hop', hopData);

                    // Persistenza su DB: consente di ricostruire il percorso quando il DB viene esportato/importato
                    upsertHop(hopData);

                    hopCount++;
                }
            }
        }
    });

    // PASSO 5: Fine del traceroute (gli hop restano in hopsByTarget per le sessioni future)
    processStream.on('close', () => {
        console.log(`[TRACEROUTE] Concluso per ${targetIp}`);
    });
}

module.exports = {
    runNativeTraceroute
};