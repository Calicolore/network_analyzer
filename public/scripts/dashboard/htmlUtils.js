/**
 * ====================================================================================
 * ESCAPE DEI DATI INSERITI NELL'HTML (dashboard/htmlUtils.js)
 * ====================================================================================
 * Nomi, provider, sottotitoli e simili arrivano dalla rete (SNI, DNS, ip-api.com) o da
 * un file JSON importato: chi controlla un server o il file può scegliere quel testo.
 * Ogni dato di questo tipo inserito in una stringa HTML (innerHTML, popup Leaflet,
 * tabelle) passa da escapeHtml(), così viene mostrato come testo e non interpretato
 * come markup o script. Caricato per primo: lo usano sia la vista Mappa sia Analytics.
 * ====================================================================================
 */

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const HTML_SPECIAL_CHARS = /[&<>"']/;

/**
 * Rende un valore sicuro da inserire in HTML, sia come testo sia dentro un attributo.
 *
 * @param {*} value - Valore da mostrare (null e undefined diventano stringa vuota)
 * @returns {string} Testo con &, <, >, " e ' sostituiti dalle rispettive entità
 */
function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    const text = String(value);
    // Percorso veloce: quasi sempre non c'è niente da sostituire (gira per ogni riga di log)
    if (!HTML_SPECIAL_CHARS.test(text)) return text;
    return text.replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]);
}
