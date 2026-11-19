# MANUALE UTENTE: LabWindows/CVI Tools per Visual Studio Code
## Guida Pratica per lo Sviluppatore LabWindows/CVI™

> **Versione Estensione:** `0.0.44` (Novembre 2026)  
> **A chi è rivolto questo manuale:** Agli sviluppatori e ingegneri di collaudo che conoscono e utilizzano l'ambiente **National Instruments LabWindows™/CVI™** e desiderano sviluppare, compilare ed eseguire il debug dei propri progetti all'interno di **Visual Studio Code**, beneficiando di un ambiente moderno senza perdere nulla delle impostazioni e della compatibilità nativa di CVI.

---

## 1. Benvenuto in VS Code: Cosa Cambia e Cosa Resta Uguale

Se hai sempre lavorato con l'IDE classico di LabWindows/CVI (CVI 2013, 2015, 2017, 2020 o successivi), il passaggio a Visual Studio Code può sembrare un cambio radicale. In realtà, **tutto il cuore del tuo progetto resta esattamente lo stesso**:

- **I tuoi file di progetto restano al 100% compatibili:** I file di Workspace (`.cws`) e di Progetto (`.prj`) continuano ad essere letti e scritti nel loro formato originale. Puoi aprire un progetto in VS Code, apportare modifiche, salvarlo e riaprirlo nell'IDE classico di LabWindows/CVI in qualsiasi momento. I tuoi colleghi di team possono continuare a usare l'IDE classico senza accorgersi di nulla nei commit Git.
- **Viene usata la toolchain ufficiale di National Instruments:** Non stai compilando con un compilatore generico non compatibile: l'estensione individua e pilota direttamente i componenti ufficiali installati sul tuo PC (`clang.exe` CVI, `cvilink.exe`, `rc.exe`, `cvirte.dll`). Il codice binario prodotto è al 100% identico a quello generato da CVI.
- **Tutte le librerie e gli header NI funzionano nativamente:** `userint.h`, `formatio.h`, `utility.h`, `ansi_c.h`, driver VISA, IVI e DAQmx sono riconosciuti e collegati in automatico.

### I Vantaggi Immediati per Chi Viene dall'IDE CVI
1. **Compilazione Parallela Multi-Core (Motore Ninja):** Se i tuoi progetti impiegano minuti a compilarsi nell'IDE classico, con il nuovo motore discreto Ninja integrato i tempi di compilazione si riducono di oltre il 70%, sfruttando tutti i core della tua CPU.
2. **Niente più finestre modali bloccanti durante il debug:** Quando CVI rileva un errore a runtime (es. una variabile locale non inizializzata o un array fuori limite), l'IDE classico mostrava la fastidiosa finestra di dialogo modale di Windows (*"Non-Fatal Run-Time Error"* con i tasti Break/Ignore/Terminate) che bloccava tutto il PC. In VS Code, il debugger si ferma all'istante sulla riga del sorgente con una chiara evidenziazione rossa; puoi ispezionare le variabili e premere **F5** o **F10** per continuare senza interruzioni!
3. **Gestione Automatica delle Librerie `.lib` (Debug/Release e 32/64 bit):** Non devi più ricordarti di includere manualmente `_debug.lib` in Debug e `release.lib` in Release, né di cambiare a mano i percorsi da `msvc` a `msvc64`. L'estensione lo fa in automatico.
4. **Editor Moderno e Potente:** Temi visivi ad alto contrasto o dark mode, navigazione avanzata con Git/GitHub, split-screen orizzontale e verticale illimitato, completamento intelligente del codice (IntelliSense) ed estensioni per qualsiasi esigenza.

---

## 2. Dov'è Finito Quello che Usavo Prima? Mappa Visiva dell'Interfaccia

Ecco come si traducono le finestre e i menu classici di LabWindows/CVI in Visual Studio Code:

```
┌─────────────────────────────────┬────────────────────────────────────────────────────────┐
│ NELL'IDE LABWINDOWS/CVI CLASSICO│ IN VISUAL STUDIO CODE CON L'ESTENSIONE CVI TOOLS       │
├─────────────────────────────────┼────────────────────────────────────────────────────────┤
│ Finestra Workspace (a sinistra) │ Barra Laterale: Pannello "CVI Workspace"               │
│ Menu "Build" e "Run" in alto    │ Barra Laterale: Pannello "CVI Actions" + Barra di Stato│
│ Menu "Build -> Target Settings" │ Clic destro sul .prj -> "CVI Project Settings"         │
│ Menu "Build -> Build Options"   │ Clic destro sul .prj -> "CVI Compiler Options"         │
│ Switch "Debug" / "Release"      │ Click su "D64" / "R64" / "D32" nella Barra di Stato    │
│ Finestra Output / Build Errors  │ Pannello in basso: "Problems" (errori cliccabili)      │
│ Debugger CVI                    │ Debug nativo di VS Code: tasto F5 / pannello "Debug"   │
│ Menu "Tools -> Resource Tracking│ Barra laterale Debug: Pannello "Resource Tracking"     │
└─────────────────────────────────┴────────────────────────────────────────────────────────┘
```

### Le Nuove Viste della Barra Laterale (Icona CVI)
Cliccando sull'icona **LabWindows/CVI** nella barra delle attività a sinistra, troverai quattro viste:

1. **CVI Workspace:** Mostra l'albero dei tuoi progetti (`.prj`), le cartelle logiche virtuali e i file sorgente (`.c`, `.h`, `.uir`, `.lib`, `.fp`).
2. **CVI Actions:** Raccoglie tutti i comandi dei menu *Build* e *Run* di CVI organizzati a due rami:
   - **Build:** Target Type, Build, Rebuild, Clean, Project Only, Batch Build, Build Mode, Build Steps, Dependencies, Target Settings, Build Options.
   - **Run:** Debug, Run, Command Line Arguments, Working Directory, Environment Variables, Run Options.
3. **Outline:** Elenco di tutte le funzioni, prototipi, macro `#define` e variabili globali del file sorgente aperto, con filtro istantaneo durante la digitazione.
4. **Libraries:** Esploratore delle librerie standard di CVI (JC Lib) con prototipi di funzione e firme C consultabili senza dover aprire i file di help.

---

## 3. Primi Passi: Aprire un Progetto e Setup Iniziale

### 3.1 Apertura del Workspace
1. Avvia Visual Studio Code.
2. Dal menu principale, scegli **File -> Open Folder...** e seleziona la cartella sul disco fisso che contiene il tuo workspace (`.cws`) o i tuoi progetti (`.prj`).
3. L'estensione si attiva all'istante: nella barra laterale sinistra comparirà l'albero completo del workspace con il progetto attivo contrassegnato con `[Active]`.

### 3.2 Verifica Automatica dell'Ambiente ("CVI Doctor")
All'apertura, l'estensione esegue una diagnosi automatica della tua postazione di lavoro verificando la presenza di:
- Installazioni valide di LabWindows/CVI (CVI 2013..2020+).
- Motore di compilazione veloce **Ninja** (`ninja.exe`).
- Debugger nativo **GDB** (`gdb.exe`) e convertitore simboli **objcopy** (`objcopy.exe`).
- Estensione Microsoft C/C++ per IntelliSense.

Se manca uno strumento (ad esempio Ninja o GDB), compare una notifica con un pulsante **Install** che provvede all'installazione automatica in 1 clic tramite Windows Package Manager (WinGet).  
Puoi rieseguire la diagnosi in qualsiasi momento premendo `Ctrl+Shift+P` e digitando:
```
LabWindows/CVI: Check Prerequisites & Environment Analysis
```

---

## 4. Guida alle Operazioni Quotidiane

### 4.1 Gestire File e Cartelle di Progetto
Nell'albero **CVI Workspace**:
- **Cartelle Virtuali:** LabWindows/CVI consente di raggruppare i file in cartelle logiche che non esistono sul disco. Puoi fare clic destro sul progetto e scegliere **Add Folder** per creare una cartella logica, oppure trascinare file con il mouse (Drag & Drop) per riordinarli.
- **Includere o Escludere File dal Build:** Fai clic destro su un file sorgente e scegli:
  - **Exclude File from Build:** Il file rimane visibile nel progetto ma non verrà compilato (verrà mostrata un'icona barrata, esattamente come nell'IDE CVI).
  - **Include File in Build:** Riattiva la normale compilazione del file.
- **Bitness delle Librerie `.lib` (32 bit / 64 bit):** L'albero di progetto ispeziona direttamente l'archivio binario delle librerie e aggiunge l'etichetta `(32 bit)` o `(64 bit)` accanto al nome della libreria, evitando di includere per sbaglio librerie a 32 bit in progetti a 64 bit.
- **Gestione Automatica Librerie Debug/Release:** Quando passi da modalità Debug a Release, l'estensione esclude automaticamente le librerie `_debug.lib` e include quelle di release (e viceversa), risparmiandoti il noioso compito di doverlo fare a mano ogni volta.

### 4.2 Lavorare con i File di Interfaccia Utente (`.uir`)
I file di interfaccia utente (`.uir`) di LabWindows/CVI sono file binari proprietari di National Instruments.
- Nell'albero del workspace, fai clic destro sul file `.uir` e seleziona:
  **Open Panel in CVI User Interface Editor**
- Il file si aprirà istantaneamente nell'editor grafico ufficiale di LabWindows/CVI.
- Puoi disegnare i tuoi controlli, posizionare grafici e pulsanti e salvare.
- Non appena salvi nell'editor CVI, il file header generato (`.h`) viene aggiornato e VS Code lo ricarica immediatamente in background con tutti i nuovi ID dei controlli pronti per l'IntelliSense!

---

## 5. Compilare il Progetto: Due Motori a Disposizione

Per avviare la compilazione del progetto attivo, hai a disposizione le stesse modalità di CVI:
- **Tasto di scelta rapida:** Premi **`F7`** per aprire il menu di build rapido.
- **Icona nella Barra di Stato:** Clicca sull'icona con gli attrezzi `$(tools)` in basso a sinistra.
- **Menu CVI Actions:** Nel pannello laterale sinistro, sotto la voce **Build**, trovi:
  - **Build:** Compila solo i file sorgente modificati.
  - **Rebuild:** Ricompila l'intero progetto da zero.
  - **Clean:** Cancella tutti gli artefatti intermedi (`.obj`, `.lib`, `.exe`).
  - **Batch Build...:** Apre una finestra per selezionare molteplici progetti e configurazioni da compilare in sequenza automatica.

### La Scelta del Motore: Ninja vs Compile.exe
Nelle impostazioni di compilazione (apribili con clic destro sul `.prj` -> **CVI Compiler Options (Build Options)**), nella sezione **Build Process**, puoi scegliere quale motore utilizzare:

```
◉ Ninja (Discrete Engine - High performance)   ⚡ Consigliato
○ Compile.exe (Monolithic Legacy Driver)       ⚙️ Metodo tradizionale
```

1. **Motore Ninja (Consigliato):**
   - Invece di lanciare pesanti script batch a scatola chiusa, pilota direttamente i singoli strumenti NI (`clang.exe`, `cvilink.exe`, `rc.exe`).
   - Sfrutta tutti i core del processore con compilazione parallela automatica (`-j <numero_core>`).
   - Mantiene tutti i file temporanei isolati nella cartella `.build/Debug/` o `.build/Debug64/`, lasciando la cartella dei tuoi sorgenti perfettamente pulita.
   - Le ricompilazioni incrementali dopo aver modificato una sola riga avvengono in meno di un secondo.
2. **Motore Compile.exe (Legacy):**
   - Esegue il driver a riga di comando tradizionale di CVI. È utile come confronto o qualora si abbiano configurazioni legacy fortemente dipendenti dal vecchio toolchain.

### Navigazione degli Errori
Quando si verifica un errore o un warning di compilazione:
- La barra di stato mostra un'icona rossa con il conteggio degli errori.
- Nel pannello in basso **Problems** (`Ctrl+Shift+M`) compaiono tutti gli errori con il nome del file, il numero di riga e la descrizione.
- **Basta un semplice clic sull'errore per aprire il file e posizionare il cursore direttamente sulla riga incriminata!**

---

## 6. Il Debugging Nativo: L'Esperienza con F5

Nell'IDE classico di CVI eri abituato a premere *Run -> Debug* o premere *Shift+F5*. In Visual Studio Code, l'esperienza è ancora più immediata e fluida:

### 6.1 Avvio del Debug
1. Premi **`F5`** (oppure clicca sull'icona `$(debug)` nella barra di stato in basso).
2. L'estensione compila automaticamente il progetto (se necessario), inietta i simboli di debug DWARF 4 e avvia il programma sotto il controllo del debugger nativo GDB.
3. Il programma parte e la barra inferiore di VS Code diventa arancione, indicando che la sessione di debug è attiva.

### 6.2 Comandi da Tastiera per il Debug

| Azione di Debug | Scorciatoia VS Code | Scorciatoia Classica CVI | Cosa Fa |
| :--- | :--- | :--- | :--- |
| **Avvia / Continua** | **`F5`** | `F5` / *Go* | Avvia il programma o prosegue l'esecuzione fino al prossimo breakpoint. |
| **Step Over** | **`F10`** | `F10` / *Step Over* | Esegue l'istruzione corrente senza entrare dentro le funzioni chiamate. |
| **Step Into** | **`F11`** | `F8` / *Step Into* | Entra all'interno della funzione chiamata riga per riga. |
| **Step Out** | **`Shift+F11`** | *Finish Function* | Completa l'esecuzione della funzione corrente ed esce al chiamante. |
| **Pausa** | Icona `||` nella toolbar | *Stop / Break* | Sospende l'esecuzione e naviga automaticamente al codice sorgente CVI. |
| **Termina Debug** | **`Shift+F5`** | *Terminate* | Interrompe immediatamente il processo. |

### 6.3 Ispezione di Variabili e Strutture
- **Hover con il mouse:** Posizionando il cursore sopra una qualsiasi variabile locale, globale o puntatore nel codice sorgente, compare all'istante un riquadro con il suo valore attuale in esadecimale e decimale.
- **Pannello Variables (a sinistra):** Mostra l'albero delle variabili locali e dei parametri. È possibile espandere strutture (`struct`), visualizzare il contenuto di array e stringhe, e persino fare doppio clic su un valore per modificarlo al volo durante l'esecuzione.
- **Step-Into tra più Progetti del Workspace:** Se il tuo workspace contiene un eseguibile principale che chiama funzioni definite in una libreria statica (`.lib`) aperta nello stesso workspace, premendo **`F11` (Step Into)** il debugger aprirà automaticamente il sorgente della libreria permettendoti di esplorarla riga per riga!

---

## 7. Funzionalità Esclusive: Oltre l'IDE Classico

### 7.1 Gestione Intelligente degli Errori Runtime (Detect Uninitialized Locals)
Se compili il tuo codice con l'opzione CVI *"Detect uninitialized local variables at run time"*:
- **Cosa succedeva nell'IDE CVI:** Compariva una finestra modale di Windows che bloccava il programma. Cliccando su *Break*, CVI tentava di aprirsi mostrando spesso errori di attach, oppure cliccando su *Ignore* la finestra si ripresentava continuamente.
- **Cosa succede in VS Code:** L'estensione intercetta l'errore prima che Windows disegni la finestra. Il debugger si ferma all'istante sulla riga che ha causato l'errore, colorandola di rosso con il badge:
  `⚠️ [LabWindows/CVI Run-Time Error Check Failed]`
  Nel terminale di debug compare il nome esatto della variabile incriminata. Premendo **F5** o **F10**, l'evidenziazione rossa sparisce e puoi continuare a testare il programma senza alcuna finestra bloccante!

### 7.2 Resource Tracking e Rilevamento Memory Leak
Nella barra laterale di debug, il pannello **Resource Tracking** monitora in diretta le risorse create dall'applicazione:
- **Memoria Dinamica (`malloc`, `calloc`):** Mostra l'indirizzo, i byte allocati e il file/riga di allocazione. Inoltre, l'estensione risolve automaticamente i simboli per mostrarti il **vero nome della variabile** (`leakedBuffer`) invece di un freddo indirizzo numerico.
- **Pannelli UI:** Traccia i pannelli caricati con `LoadPanel` e segnala se non vengono liberati con `DiscardPanel`.
- **Handle di File:** Traccia i puntatori a file aperti con `fopen`.
- **Report Automatico di Fine Esecuzione:** Quando chiudi il programma (`CloseCVIRTE()`), l'estensione verifica silenziosamente lo stato della memoria. Se non ci sono perdite, ricevi la notifica:
  `Clean Exit: No memory leaks or unreleased handles detected`.
  Se sono rimasti leak, compare un avviso con l'elenco dei byte persi e la possibilità di salvare un report completo in formato Markdown.

### 7.3 Telemetria Thread e Stripchart CPU in Tempo Reale
Nel pannello **Process Threads [Experimental]**:
- Puoi visualizzare tutti i thread attivi, inclusi il thread principale dell'interfaccia utente (GUI Thread) e i thread secondari del thread pool CVI (`CmtScheduleThreadPoolFunction`).
- Per ogni thread vedi lo stato del sistema operativo (Running, Waiting, Motivo di attesa, Priorità e millisecondi CPU).
- Puoi fare clic destro su un thread e scegliere **Suspend Thread** o **Resume Thread** per congelare o riattivare singoli thread durante i test di concorrenza.
- Cliccando sull'icona ad onda nella testata, si apre lo **Stripchart CPU in tempo reale**: un vero e proprio grafico ad aggiornamento continuo che traccia l'utilizzo della CPU del tuo processo (con cronologia di 60 secondi), a costo di risorse praticamente nullo (<0.1% CPU).

---

## 8. Impostazioni di Progetto: Target Settings e Build Options

Facendo clic destro sul progetto `.prj` nel Workspace Explorer, puoi aprire i due pannelli di configurazione principali:

### 8.1 CVI Project Settings (Target Settings)
Equivalente al menu *Build -> Target Settings...* di CVI:
- **Target Type:** Scegli tra *Executable*, *Dynamic Link Library (DLL)* o *Static Library*.
- **Output File Path:** Dove salvare l'eseguibile compilato.
- **Application Title e Icon File:** Il nome che compare nella barra delle applicazioni e l'icona `.ico` incorporata nel binario.
- **Version Info:** Metadati di versione (Company Name, Product Name, File Version) con supporto per le macro CVI (`%company`, `%application`, `%rel_dbg`, `%arch`).
- **Build Steps & Dependencies:** Configurazione delle azioni Pre-Build, Custom Build e Post-Build con espansione di tutte le 16 variabili speciali di CVI (`%CVIPROJDIR%`, `%CVIDIR%`, `%CVITARGETPATH%`, ecc.).

### 8.2 CVI Compiler Options (Build Options)
Equivalente al menu *Build -> Build Options...* di CVI:
- **Standard di Linguaggio:** Attiva il supporto a **C99** e multi-threading **OpenMP**.
- **Calling Convention:** Scelta tra `__cdecl` e `__stdcall`.
- **Catalogo Warning Clang 3.3:** Un elenco completo di tutti i 139 warning del compilatore CVI. Puoi cercare un warning digitando nella casella di ricerca, attivarlo, disattivarlo o promuoverlo a errore bloccante con un clic.
- **Salvataggio Automatico (Auto-Save):** Non devi ricordarti di cliccare su "OK" o "Applica": ogni modifica apportata nei pannelli viene salvata automaticamente nel file `.prj` in tempo reale!

---

## 9. Strumenti di Utilità e Trucchi di Produttività

1. **Sanitizzazione del Codice (`Sanitize Current File`):**
   A tutti capita di incollare codice da pagine web, documentazione PDF o chat, introducendo caratteri invisibili (spazi non divisibili NBSP, doppi apici curvi "word-style" o caratteri zero-width) che fanno fallire il compilatore CVI con errori di sintassi incomprensibili.  
   Fai clic destro nell'editor e seleziona **LabWindows/CVI: Sanitize Current File**: l'estensione pulirà all'istante il file ripristinando la codifica compatibile ANSI/Windows-1252!
2. **Color Value Picker CVI:**
   Devi impostare il colore di uno sfondo o di un controllo UI con `SetCtrlAttribute(..., ATTR_TEXT_COLOR, ...)`?  
   Fai clic destro e scegli **Insert Color Value**: si aprirà una tavolozza visiva dove scegliere il colore e l'estensione scriverà per te la macro CVI corretta (es. `MakeColor(255, 128, 0)` oppure il valore esadecimale).
3. **Convertitore di Basi Numeriche:**
   Evidenzia un numero nel codice (es. `255`) e dal menu contestuale scegli se convertirlo in esadecimale (`0xFF`) o binario (`0b11111111`).
4. **PlatformIO-Style Outline:**
   Nel pannello laterale *Outline* vedi a colpo d'occhio tutte le funzioni del file, i prototipi, le macro `#define` e le variabili globali. Se clicchi sul pulsante con l'imbuto (*Filter on Type*), puoi digitare direttamente il nome della funzione che cerchi per saltare all'istante alla sua definizione.

---

## 10. Mappa dei Comandi: Dall'IDE CVI a VS Code

| Cosa facevi nell'IDE classico di LabWindows/CVI | Come lo fai in Visual Studio Code | Scorciatoia VS Code |
| :--- | :--- | :--- |
| Aprire un Workspace (`.cws`) | `File -> Open Folder...` selezionando la cartella | `Ctrl+K Ctrl+O` |
| Compilare il progetto (*Build*) | Menu Actions -> Build, oppure icona attrezzi in basso | **`F7`** |
| Ricompilare tutto (*Rebuild*) | Menu Actions -> Rebuild | Dal menu `F7` |
| Avviare il Debug (*Run -> Debug*) | Click su `$(debug)` in basso o tasto F5 | **`F5`** |
| Eseguire senza Debug (*Run -> Execute*) | Click su `$(play)` in basso | Dal menu Run |
| Avanzare di un'istruzione (*Step Over*) | Toolbar di debug o tasto F10 | **`F10`** |
| Entrare in una funzione (*Step Into*) | Toolbar di debug o tasto F11 | **`F11`** (invece di F8) |
| Passare da Debug a Release | Click sull'indicatore `D64` / `R64` nella barra di stato in basso | Click sulla barra |
| Passare da 32 bit a 64 bit | Click sull'indicatore di modalità e scelta `Debug64` o `Release64` | Click sulla barra |
| Aprire le *Target Settings* | Clic destro sul `.prj` -> CVI Project Settings | Menu contestuale |
| Aprire le *Build Options* | Clic destro sul `.prj` -> CVI Compiler Options | Menu contestuale |
| Modificare un pannello `.uir` | Clic destro sul file `.uir` -> Open Panel in CVI | Menu contestuale |
| Consultare i prototipi delle API CVI | Vista *Libraries* nella barra laterale sinistra | Icona CVI laterale |
| Ispezionare la memoria e i memory leak | Vista *Resource Tracking* nel pannello Run & Debug | `Ctrl+Shift+D` |
| Monitorare i thread e l'uso CPU | Vista *Process Threads* nel pannello Run & Debug | `Ctrl+Shift+D` |

---

## 11. Troubleshooting & Risoluzione dei Problemi Frequenti

### D1: Cliccando su F5 compare l'errore "gdb.exe was not found" o "objcopy.exe not found".
- **Causa:** Il debugger GDB non è installato o non è presente nel `PATH` di sistema.
- **Risoluzione:** Apri PowerShell ed esegui il comando:
  ```powershell
  winget install BrechtSanders.WinLibs.POSIX.UCRT
  ```
  Riavvia VS Code. L'estensione riconoscerà automaticamente sia `gdb.exe` che `objcopy.exe`.

### D2: I breakpoint non si fermano o rimangono cerchietti grigi vuoti.
- **Verifica la modalità di build:** Assicurati che nella barra di stato in basso sia selezionata la modalità **D64** (Debug 64-bit) o **D32** (Debug 32-bit). Le modalità *Release* disattivano la generazione delle informazioni di debug.
- **Verifica il livello di debug:** Apri *CVI Compiler Options (Build Options)* e controlla che **Debugging Level** sia impostato su `Standard` o `Extended`.

### D3: Il compilatore segnala errori di sintassi strani su righe che sembrano corrette.
- **Causa:** Nel file sono presenti spazi invisibili non divisibili (NBSP) o virgolette tipografiche derivanti da copia-incolla.
- **Risoluzione:** Fai clic destro nel file e seleziona **LabWindows/CVI: Sanitize Current File**.

### D4: Nell'editor compaiono sottolineature rosse su header NI come `userint.h` o `cvirte.h`.
- **Risoluzione:** Premi `Ctrl+Shift+P` ed esegui il comando:
  ```
  LabWindows/CVI: Synchronize C/C++ IntelliSense Configuration
  ```
  L'estensione aggiornerà la configurazione di VS Code associando tutti i percorsi degli header dell'installazione CVI attiva.

### D5: Voglio continuare a compilare con il metodo classico Compile.exe invece di Ninja.
- **Risoluzione:** Fai clic destro sul `.prj`, apri **CVI Compiler Options**, scorri fino alla sezione **Build Process** e seleziona l'opzione:
  `Compile.exe (Legacy Method)`. L'estensione tornerà ad usare il driver tradizionale di CVI.

---
*Fine documento `USER_MANUAL.md`*
