# Silenzia la pubblicità (v0.31.0, Sky TG24 dalla v0.31.1, canali scoperti dalla v0.32.0)

Opzione in **Impostazioni → Silenzia la pubblicità nella TV in diretta** (spenta di serie). Si sincronizza tra i dispositivi del gruppo insieme all'ora in cui l'hai
toccata: vince sempre l'ultima scelta, anche se un dispositivo rimanda un valore vecchio (v0.31.6).

## Come funziona

Alcune emittenti segnano l'inizio e la fine degli spot dentro lo stream HLS (segnali SCTE‑35
riportati nella playlist come `EXT-X-DATERANGE … SCTE35-OUT/IN`, oppure `EXT-X-CUE-OUT/IN`).
Con l'opzione attiva, sui soli canali di quelle emittenti, Salotto rilegge la playlist ogni
6–10 secondi (pochi KB, **direttamente dall'emittente, mai dal proxy**), e quando l'immagine sullo
schermo è dentro un'interruzione segnalata spegne l'audio e mostra «🔇 Pubblicità · audio
silenziato» con il tempo che manca e il pulsante **Riattiva l'audio**. A fine spot l'audio torna.

Niente analisi dell'immagine o del suono: nessun consumo di CPU e nessun falso allarme, perché
si usa solo il segnale che l'emittente stessa manda ai suoi sistemi pubblicitari.

Sicurezze: un'interruzione senza fine dichiarata dura al massimo 5 minuti; una durata dichiarata
oltre 10 minuti viene ignorata; se l'utente riattiva l'audio (pulsante o volume) quella
interruzione non viene più toccata; chiudendo il player o cambiando canale l'audio torna sempre.

## Canali scoperti da soli (v0.32.0)

Su computer e Android il player (hls.js) scarica già la playlist ogni pochi secondi per andare
avanti col video: Salotto legge i marcatori da quella stessa copia, **su qualsiasi canale in
diretta**, senza nessuna richiesta in più. Se un canale fuori elenco (per esempio Rai 1) comincia a
segnalare gli spot, al primo break Salotto lo silenzia, mostra «… segnala la pubblicità» e lo
aggiunge alla lista `adfound` (chiave = hash dell'indirizzo), che viaggia con la sincronizzazione.

iPad, iPhone e Safari usano il lettore nativo, che non lascia leggere la playlist: per loro
contano l'elenco fisso e la lista dei canali scoperti, e solo su quei canali rileggono la playlist
ogni 6–10 secondi come prima. Sui canali già noti anche hls.js usa la sua copia; la lettura
diretta parte solo se dopo 20 secondi il player non ne ha passata nessuna.

## Fire TV e Android WebView (v0.32.1)

Il lettore HLS interno della Fire TV non dice a che ora è stata trasmessa l'immagine sullo schermo
(niente `getStartDate`) e spesso non riporta una finestra della diretta usabile. Prima, in quei casi,
l'audio non veniva mai spento. Ora l'orologio si stima così: all'avvio il lettore parte 3 segmenti
(o `HOLD-BACK`) prima del bordo della playlist, e da lì l'immagine avanza con `currentTime`. Se il
lettore interno non riesce a far partire un canale e la Fire TV passa a hls.js, il controllo della
pubblicità riparte con il nuovo motore.

**v0.32.2–0.32.3:** sulla Fire Stick compariva l'avviso ma il televisore continuava a suonare: il
lettore interno della WebView ignora `video.muted`. La v0.32.2 faceva passare quei canali a hls.js, ma
sulla Stick dava `levelLoadTimeout` e audio a singhiozzo: tolta nella v0.32.3. Ora, col lettore interno
della Fire TV, oltre al muto si porta a 0 anche il volume del video (e lo si rimette com'era alla fine).

Nelle informazioni del player (ⓘ, statistiche) la riga **Pubblicità** dice da dove arriva la lista,
quale orologio si usa e quante interruzioni sono state viste.

## Indagine sui canali (30/11/2026, dal Mac di casa, IP italiano)

| Emittente | Canali | Marcatori nella playlist |
|---|---|---|
| Warner Bros. Discovery (`*.enhanced.live`) | Nove, DMAX, Real Time, Food Network, Giallo, HGTV, Discovery | **Sì**: `EXT-X-DATERANGE` con `SCTE35-OUT` (tipo 0x34, durata pianificata) e `SCTE35-IN` a fine spot. Visti più break in 40 minuti, precisi al secondo. |
| Sky (`hlslive-web-gcdn-skycdn-it.akamaized.net`) | Sky TG24 | **Sì**: `EXT-X-CUE-OUT:DURATION=330,ID=…`, poi `EXT-X-CUE-SPAN:TIMEFROMSIGNAL=PT…S` su ogni segmento, `EXT-X-CUE-IN:ID=…` a fine break (visto alle 15:28–15:34). |
| Sky | TV8, Cielo | No (stessa CDN, ma nessun marcatore in 35 minuti) |
| Mediaset (Unified Streaming) | Canale 5, Italia 1, Rete 4, 20, Iris, La5, Focus… | No |
| La7 (AWS MediaTailor) | La7 | No (solo discontinuità, senza segnale di spot) |
| Rai | Rai 1/2/3, Rai News 24… | No (e poca pubblicità) |

L'elenco fisso delle emittenti è `MARKER_HOSTS` in `js/admute.js` (i canali scoperti si aggiungono da soli); il test è `tests/admute.mjs`.

## Alternative valutate e scartate (per ora)

- **Scomparsa del logo del canale** (campionare un angolo del video su canvas): richiede che lo
  stream sia leggibile dal canvas (CORS sui segmenti video: per molti canali servirebbe il proxy),
  va tarato canale per canale e sbaglia con promo, televendite e programmi senza logo.
- **Salto di volume** (Web Audio): con hls.js sarebbe possibile, sul lettore nativo di iPad no;
  gli spot italiani sono normalizzati (EBU R128), quindi il salto è debole: molti falsi positivi.
