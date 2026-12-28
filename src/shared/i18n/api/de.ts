// API texts in German, informal "du". Same shape as `en.ts`.

import type { ApiMessages } from './en.ts';

/** A number given as text, with the German decimal comma (`0.4` becomes `0,4`). */
const comma = (value: string): string => value.replace('.', ',');

export const de = {
  errors: {
    unknownPath: (method: string, path: string) => `${method} ${path} gibt es nicht.`,
    invalidInput: (details: string) => `Ungültige Eingabe: ${details}`,
    invalidJson: 'Der Inhalt der Anfrage ist kein gültiges JSON.',
    bodyTooLarge: 'Der Inhalt der Anfrage ist zu groß.',
    unsupportedContentType: 'Die Anfrage braucht den Header Content-Type: application/json.',
    requestFailed: 'Die Anfrage ist fehlgeschlagen.',
    internal: 'In der Bridge ist etwas schiefgegangen. Details stehen in ihrem Log.',
    tokenRequired: 'Diese Anfrage braucht ein Token: Authorization: Bearer <Token> oder X-API-Key: <Token>.',
    invalidToken: 'Das Token ist nicht gültig.',
    conflictingTokens: 'Authorization und X-API-Key tragen verschiedene Tokens. Schick ein Token.',
    tokenNotAllowed: 'Mit dieser Art von Token geht das nicht.',
    originNotAllowed: 'Anfragen von dieser Webseite werden nicht angenommen.',
    invalidTicket:
      'Das Ticket ist nicht gültig: unbekannt, schon benutzt oder abgelaufen. Hol dir ein neues.',
    upgradeRequired: 'Diese Adresse öffnet nur einen WebSocket.',
    liveUnavailable:
      'Die Bridge nimmt gerade keine weiteren Live-Verbindungen an. Versuch es später noch einmal.',
    cameraOff: 'Für diese Bridge ist keine Kamera eingerichtet.',
    cameraUnavailable:
      'Die Bridge nimmt gerade keine weiteren Kamera-Verbindungen an. Versuch es später noch einmal.',
  },
  queue: {
    jobNotFound: (id: number) => `Den Auftrag ${id} gibt es nicht.`,
    thumbnailNotFound: (id: number) => `Auftrag ${id} hat kein Vorschaubild.`,
    notCancellable: 'Abbrechen kannst du nur einen Auftrag, der gerade gestartet oder gedruckt wird.',
    powerOffAfterEnded:
      'Dieser Auftrag ist beendet: „Nach dem Druck ausschalten“ lässt sich nicht mehr ändern.',
    multipartRequired: 'Die Anfrage muss Content-Type: multipart/form-data verwenden.',
    fileRequired: 'Im Formularfeld `file` muss eine .gcode.3mf-Datei mitgeschickt werden.',
    fileTooLarge: (maxMb: number) => `Die hochgeladene Datei ist größer als das Limit von ${maxMb} MiB.`,
    plateRequired: (available: string) =>
      `Diese Datei enthält mehrere Druckplatten (${available}). Wähle eine im Feld \`plate\`.`,
    plateNotInFile: (plate: number, available: string) =>
      `Platte ${plate} ist in dieser Datei nicht enthalten (vorhanden: ${available}).`,
    invalidFormField: (field: string) => `Das Formularfeld \`${field}\` muss eine positive ganze Zahl sein.`,
    mappingChanged:
      'Die Filamente kämen jetzt aus anderen Fächern als bei der letzten Vorabprüfung. Prüfe den Auftrag und gib ihn erneut frei.',
    newWarning:
      'Die Vorabprüfung hat eine neue Warnung gefunden, seit der Auftrag angezeigt wurde. Prüfe den Auftrag und gib ihn erneut frei.',
    spoolChanged:
      'In einem Fach, aus dem dieser Auftrag druckt, liegt jetzt eine andere Spule als bei der Vorabprüfung. Prüfe den Auftrag und gib ihn erneut frei.',
    notChecked:
      'Dieser Auftrag wurde noch nicht geprüft. Sieh dir zuerst seine Vorabprüfung an und gib ihn dann frei.',
    runoutUnacknowledged:
      'Während dieses Auftrags geht wahrscheinlich eine Spule aus. Bestätige die Freigabe, um ihn trotzdem zu starten: Die Spule lässt sich während des Drucks wechseln.',
    runoutTightUnacknowledged:
      'Bei diesem Auftrag wird eine Spule wahrscheinlich knapp: Sie hat höchstens 20 g Reserve. Bestätige die Freigabe, um ihn trotzdem zu starten: Die Spule lässt sich während des Drucks wechseln.',
    optionsChanged:
      'Die Druckoptionen dieses Auftrags wurden geändert, seit er angezeigt wurde. Prüfe den Auftrag und gib ihn erneut frei.',
    editNeedsHold:
      'Ändern lässt sich nur ein Auftrag, der angehalten wartet. Halte ihn zuerst an; ein Auftrag, der druckt oder beendet ist, lässt sich nicht ändern.',
    overrideNotUsed: (filamentId: number) =>
      `Filament ${filamentId} wird in diesem Druck nicht verwendet, deshalb kann ihm kein Fach zugewiesen werden.`,
    overrideTwice: (filamentId: number) => `Filament ${filamentId} wurde mehr als ein Fach zugewiesen.`,
    spoolTwice: (filamentId: number) => `Filament ${filamentId} wurde mehr als eine Spule zugewiesen.`,
    spoolUnknown: (spoolId: number) => `Spule ${spoolId} ist nicht im Inventar.`,
    resultChanged:
      'Das Ergebnis der Vorabprüfung hat sich geändert, seit es angezeigt wurde. Sieh dir den Auftrag erneut an und gib ihn frei.',
    fileGone:
      'Die Datei dieses Auftrags ist nicht mehr auf der Bridge gespeichert, deshalb kann er nicht erneut eingereiht werden. Lade die Datei noch einmal hoch, um sie zu drucken.',
    refusals: {
      job_not_queued: 'Dieser Auftrag wartet nicht mehr in der Warteschlange.',
      job_is_active: 'Dieser Auftrag wird gerade gestartet oder gedruckt. Brich ihn zuerst ab.',
      job_not_ended: 'Nur ein beendeter Auftrag kann erneut eingereiht werden.',
      preflight_not_passed:
        'Ein Auftrag kann erst freigegeben werden, wenn seine Vorabprüfung bestanden ist.',
      printer_unknown: 'Die Bridge sieht den Zustand des Druckers nicht.',
      printer_printing: 'Der Drucker druckt gerade.',
    },
    plateRefusals: {
      job_is_active:
        'Ein Auftrag wird gerade gestartet oder gedruckt. Die Platte kann jetzt nicht bestätigt werden.',
      printer_unknown:
        'Die Bridge sieht den Zustand des Druckers nicht. Die Platte kann deshalb jetzt nicht bestätigt werden.',
      printer_printing: 'Der Drucker druckt gerade. Die Platte kann jetzt nicht bestätigt werden.',
    },
  },
  threemf: {
    invalidArchive: 'Diese Datei ist kein gültiges .gcode.3mf-Archiv.',
    notSliced: 'Diese Datei enthält keine geslicten Druckplatten. Exportiere sie im Slicer als .gcode.3mf.',
    missingSliceInfo: 'In dieser Datei fehlen die Slice-Metadaten (Metadata/slice_info.config).',
    corruptMetadata: (entry: string) =>
      `Der Metadaten-Eintrag ${entry} in dieser Datei ist unlesbar oder beschädigt.`,
    entryTooLarge: (entry: string) => `Der Eintrag ${entry} in dieser Datei ist größer als erlaubt.`,
    tooManyEntries: 'Dieses Archiv enthält mehr Einträge als erlaubt.',
    invalidThumbnail: (plate: number) => `Das Vorschaubild für Platte ${plate} ist kein gültiges PNG-Bild.`,
  },
  control: {
    printerUnreachable: 'Die Bridge hat gerade keine Verbindung zum Drucker.',
    connectionLost: 'Die Verbindung zum Drucker ist abgebrochen, bevor der Befehl bestätigt wurde.',
    printerRefused: 'Der Drucker hat den Befehl abgelehnt.',
    readOnlyMode: 'Im Replay-Modus sind Steuerbefehle an den Drucker deaktiviert.',
    printerSilent:
      'Der Drucker hat seit über 10 Sekunden keinen Bericht geschickt. Bis er sich wieder meldet, sendet die Bridge ihm keine Befehle.',
    printerBusy:
      'Der Drucker hat den Befehl in seinem jetzigen Zustand abgelehnt, etwa während eines Filamentwechsels.',
    commandInProgress:
      'Ein anderer Druckerbefehl wartet noch auf seine Bestätigung. Versuche es gleich noch einmal.',
    reportsAwaited:
      'Der Drucker ist wieder verbunden, hat aber seit dem Verbindungsaufbau noch nicht alles gemeldet, wovon dieser Befehl abhängt (Fächer, USB-Stick, Druckzustand, Plattenmarkierung). Versuche es gleich noch einmal.',
    printStateAwaited:
      'Der Drucker ist wieder verbunden, hat aber seit dem Verbindungsaufbau seinen Druckzustand noch nicht gemeldet. Versuche es gleich noch einmal.',
    preflightBlocked: 'Die Vorabprüfung verhindert den Start gerade.',
    mappingChanged:
      'Die Filamente kämen aus anderen Fächern als bei der Freigabe des Auftrags. Prüfe den Auftrag und gib ihn erneut frei.',
    filamentChanging: 'Auf dem Drucker läuft noch ein Filamentwechsel. Warte, bis er abgeschlossen ist.',
    notPrinting: 'Es läuft gerade kein Druck.',
    alreadyPaused: 'Der Druck ist bereits pausiert.',
    notPaused: 'Der Druck ist nicht pausiert.',
    nothingToStop: 'Es gibt keinen aktiven Druck, der abgebrochen werden könnte.',
    plateNotClearForDetect:
      'Bestätige zuerst, dass die Druckplatte leer ist, bevor die Plattenerkennung startet (der Drucker führt ein Homing aus und verfährt das Bett).',
    printerBusyForDetect: 'Während eines aktiven Drucks kann die Druckplatte nicht erkannt werden.',
    invalidPlate: 'Die Plattennummer muss eine ganze Zahl ab 1 sein.',
    invalidFileName: 'Der Dateiname auf dem USB-Stick muss ein einfacher Name im Stammverzeichnis sein.',
    invalidMd5: 'Die MD5-Prüfsumme der Platte muss genau 32 Hex-Zeichen lang sein.',
    invalidTaskId:
      'Die Task-ID für den Druck muss eine Zahl mit 1 bis 9 Ziffern sein, die nicht mit 0 beginnt.',
    invalidAmsMapping: 'Die AMS-Zuordnung muss mindestens ein gültiges Fach enthalten.',
    invalidSlot:
      'Das ist weder ein AMS-Fach (AMS 0 bis 3 mit Fach 0 bis 3, AMS HT 128 bis 135 mit Fach 0) noch die externe Spule (255/254).',
    invalidTrayType: 'Das Material muss aus 1 bis 20 Buchstaben, Ziffern, Leerzeichen, + oder - bestehen.',
    invalidFilamentId: 'Die Filament-ID muss aus 2 bis 16 Buchstaben und Ziffern bestehen, etwa GFL99.',
    invalidColor: 'Die Farbe muss als RRGGBBAA in Hex angegeben sein.',
    invalidTemperatures:
      'Die Düsentemperaturen müssen ganze Grad von 0 bis 500 sein, die niedrigste nicht über der höchsten.',
    invalidCaliIdx: 'Das K-Profil muss eine ganze Zahl ab -1 sein.',
    invalidNozzle: 'Der Düsendurchmesser muss eine Zahl über 0 und bis 2 mm sein.',
    notAnAmsSlot:
      'Das geht nur mit einem AMS-Fach: Der externe Spulenhalter hat weder Vorschub noch Tag-Leser.',
    timeoutStart: 'Der Drucker hat den Druckstart nicht rechtzeitig bestätigt.',
    timeoutPause: 'Der Drucker hat das Pausieren nicht rechtzeitig bestätigt.',
    timeoutResume: 'Der Drucker hat das Fortsetzen nicht rechtzeitig bestätigt.',
    timeoutIgnore: 'Der Drucker hat das Überspringen der Warnung nicht rechtzeitig bestätigt.',
    timeoutStop: 'Der Drucker hat das Abbrechen nicht rechtzeitig bestätigt.',
    timeoutSpeed: 'Der Drucker hat die neue Geschwindigkeitsstufe nicht rechtzeitig bestätigt.',
    timeoutLight: 'Der Drucker hat das Umschalten der Kammerbeleuchtung nicht rechtzeitig bestätigt.',
    timeoutDetectPlate: 'Die Plattenerkennung am Drucker wurde nicht rechtzeitig abgeschlossen.',
  },
  extended: {
    stateUnknown: 'Die Bridge weiß gerade nicht, was der Drucker tut.',
    stateNotReported:
      'Der Drucker hat seit der neuen Verbindung seinen Zustand noch nicht gemeldet. Versuch es gleich noch einmal.',
    heatingDuringPrint:
      'Gerade läuft ein Druck, der die Temperaturen selbst vorgibt. Hier stellst du sie nur ein, wenn der Drucker nicht druckt.',
    airductDuringPrint:
      'Gerade läuft ein Druck. Der Luftkanal-Modus lässt sich nur umschalten, wenn der Drucker nicht druckt.',
    gcodeDuringPrint:
      'Gerade läuft ein Druck. Eine G-Code-Zeile geht nur an den Drucker, wenn er nicht druckt.',
    filamentDuringPrint:
      'Gerade läuft ein Druck. Ein Fach wird nur geladen oder entladen, wenn der Drucker nicht druckt.',
    queueActive:
      'Ein Auftrag der Warteschlange wird gerade gestartet oder gedruckt. Warte, bis er beendet ist.',
    plateNotClearForHeat:
      'Räum zuerst die Druckplatte ab und bestätige, dass sie leer ist: Ein Teil auf dem heißen Bett verzieht sich, und eine heiße Düse tropft darauf. Ausschalten (0) geht immer.',
    plateNotClearForGcode:
      'Bestätige zuerst, dass die Druckplatte leer ist: Eine G-Code-Zeile kann Düse und Bett verfahren.',
    noAirduct: 'Der Drucker meldet keinen Luftkanal oder keinen Modus dafür.',
    airductModeUnavailable: 'Diesen Luftkanal-Modus bietet der Drucker nicht an.',
    amsBusy: 'Das AMS liest oder bewegt gerade ein Fach. Warte, bis es fertig ist.',
    extruderLoaded: 'Im Drucker ist Filament geladen. Entlade es zuerst.',
    extruderUnknown: 'Die Bridge weiß nicht, ob im Drucker Filament geladen ist.',
    nothingLoaded: 'Im Drucker ist kein Filament aus dem AMS geladen.',
    externalLoaded:
      'Die externe Spule ist geladen. Entlade sie am Drucker: Ihr Filament muss von Hand herausgezogen werden.',
    invalidHeater: 'Die Heizung muss die Düse oder das Bett sein.',
    invalidNozzleTarget: (max: number) =>
      `Die Zieltemperatur der Düse muss eine ganze Gradzahl von 0 (aus) bis ${max} °C sein.`,
    invalidBedTarget: (max: number) =>
      `Die Zieltemperatur des Betts muss eine ganze Gradzahl von 0 (aus) bis ${max} °C sein.`,
    invalidFan: 'Der Lüfter muss der Bauteillüfter sein.',
    invalidFanPercent: (step: number) =>
      `Die Lüftergeschwindigkeit muss 0 bis 100 % in Schritten von ${step} % sein, wie am Display des Druckers.`,
    invalidAirductMode: 'Der Luftkanal-Modus muss Kühlen oder Heizen sein.',
    invalidGcodeLine: (max: number) =>
      `Der G-Code muss genau eine Zeile aus 1 bis ${max} druckbaren ASCII-Zeichen sein, ohne Zeilenumbruch.`,
    gcodeMove: (code: string) =>
      `${code} ist nicht erlaubt: Die freie Zeile verfährt, referenziert und tastet keine Achse ab (jeder G-Code wird abgelehnt).`,
    gcodeHeater: (code: string) =>
      `${code} ist nicht erlaubt: Stell Temperaturen über POST /api/printer/temperature ein, das die Heizung nach 30 Minuten wieder abschaltet.`,
    gcodeNotAllowed: (code: string, allowed: string) =>
      `${code} steht nicht auf der Liste der freien Zeile, die nur Befehle erlaubt, die weder verfahren noch heizen: ${allowed}.`,
    gcodeParams: (code: string, params: string) =>
      params === ''
        ? `${code} nimmt keine Parameter.`
        : `${code} nimmt nur ${params} (ganze Zahlen in diesen Bereichen, ein Achsbuchstabe ohne Wert), jeden höchstens einmal.`,
    gcodeOnlyComment: 'Die Zeile enthält nur einen Kommentar: Es gibt nichts zu senden.',
    gcodeNotConfirmed: 'Eine G-Code-Zeile geht erst raus, wenn die Person sie bestätigt hat (confirm: true).',
    slotWithoutTemperatures: 'Das Fach hat keine Düsentemperaturen. Trag zuerst sein Filament ein.',
    slotTooHot: (max: number) =>
      `Das Filament in diesem Fach braucht eine heißere Düse als die ${max} °C des Druckers.`,
    timeoutTemperature: (target: number, reported: number | null, offAfterMinutes: number | null) =>
      `Der Befehl für ${target} °C ging an den Drucker, aber binnen 10 s hat kein Bericht dieses Ziel gezeigt; ` +
      (reported === null ? 'der Drucker meldet kein Ziel. ' : `der Drucker meldet jetzt ${reported} °C. `) +
      'Schau am Drucker nach: Der Befehl kann noch wirken.' +
      (offAfterMinutes === null
        ? ''
        : ` Die Bridge schaltet die Heizung so oder so nach ${offAfterMinutes} Minuten ab.`),
    timeoutHeatOff: 'Der Drucker hat das Ausschalten der Heizung nicht rechtzeitig bestätigt.',
    timeoutFan:
      'Der Befehl ging an den Drucker, aber kein Bericht hat den Lüfter rechtzeitig mit der neuen Geschwindigkeit gezeigt.',
    timeoutAirduct:
      'Der Befehl ging an den Drucker, aber kein Bericht hat den neuen Luftkanal-Modus rechtzeitig gezeigt.',
    timeoutFilamentChange:
      'Der Befehl ging an den Drucker, aber kein Bericht hat den Wechsel zu oder von diesem Fach rechtzeitig gezeigt. Schau am Drucker nach.',
  },
  slots: {
    off: 'Die Zuordnung der Spulen zu den Fächern gibt es auf dieser Bridge nicht.',
    readOnly: 'Die Fächer einer abgespielten Aufzeichnung lassen sich nicht ändern.',
    unknownSlot: (amsId: number, trayId: number) => `Der Drucker meldet kein Fach ${trayId} am AMS ${amsId}.`,
    printerUnknown:
      'Die Bridge hat keinen aktuellen Bericht vom Drucker und weiß deshalb gerade nicht, was in den Fächern steckt.',
    awaitingSlots:
      'Der Drucker ist verbunden, hat aber seit dem Verbindungsaufbau noch nicht gemeldet, was im AMS und auf dem externen Halter steckt. Bis dahin macht die Bridge nichts mit den Fächern. Versuch es gleich noch einmal.',
    bambuSpool:
      'In diesem Fach steckt eine Original-Bambu-Spule. Die Bridge ändert ihre Werte nie: Der Drucker liest sie vom Tag der Spule.',
    bambuMismatch:
      'In diesem Fach steckt eine Original-Bambu-Spule, aber nicht diese. Wähl die Spule mit ihrer Bambu-Spulen-ID oder verknüpf die ID zuerst mit der Spule.',
    bambuUnverified:
      'Das AMS hat dieses Fach seit dem Einschieben nicht gelesen: Die Bambu-Spulen-ID kann noch die der Spule davor sein. Lies zuerst den Tag neu.',
    bambuSpoolElsewhere:
      'Das ist eine Original-Bambu-Spule: Das AMS liest sie selbst, sie kommt also nur durch Einschieben in ein Fach. Von Hand geht sie nur auf den externen Spulenhalter.',
    slotInUse: 'Der Drucker zieht gerade Filament aus diesem Fach. Entlade es zuerst.',
    printFeedsMismatch: (slotSetting: string, spoolSetting: string) =>
      `Aus diesem Fach läuft gerade ein Druck, deshalb schreibt die Bridge jetzt nichts hinein. Während des Drucks nimmt es nur eine Spule mit dem Material und der Filament-ID, auf die das Fach eingestellt ist (${slotSetting}); diese Spule hat ${spoolSetting}. Nimm eine passende Spule oder weise diese nach dem Druck zu.`,
    printFeedsUnknown:
      'Aus diesem Fach läuft gerade ein Druck, deshalb schreibt die Bridge jetzt nichts hinein, und der Drucker meldet für das Fach kein Material und keine Filament-ID, mit denen sich die Spule vergleichen ließe. Weise die Spule nach dem Druck zu.',
    externalPrinting:
      'Es läuft ein Druck. Deshalb setzt die Bridge die Filament-Einstellung des externen Halters jetzt nicht zurück. Entferne die Zuordnung oder leere den Halter nach dem Druck.',
    externalStateUnknown:
      'Der Drucker meldet einen Zustand, den die Bridge nicht kennt. Deshalb setzt sie den externen Halter jetzt nicht zurück. Versuch es erneut, sobald der Drucker bereit ist.',
    externalLoaded:
      'Filament aus dem externen Halter ist im Drucker geladen. Entlade es zuerst, dann versuch es erneut.',
    slotEmpty: 'In diesem Fach steckt keine Spule.',
    slotEmptied:
      'Das Fach war während der Zuweisung kurz leer. Schau nach, welche Spule jetzt darin steckt, und weise sie noch einmal zu.',
    slotNotReady: 'Das AMS liest dieses Fach noch. Warte einen Moment und versuch es noch einmal.',
    spoolWithoutMaterial: (name: string) =>
      `Die Spule „${name}“ hat kein Material. Trag es zuerst in der App ein.`,
    spoolWithoutFilamentId: (name: string) =>
      `Die Spule „${name}“ hat keine Filament-ID. Trag sie zuerst in der App ein.`,
    spoolWithoutColor: (name: string) =>
      `Die Spule „${name}“ hat keine Farbe. Trag sie zuerst in der App ein.`,
    timeoutWrite: 'Der Drucker hat die neuen Werte des Fachs nicht rechtzeitig bestätigt.',
    timeoutKProfile: 'Der Drucker hat zum K-Profil nicht rechtzeitig geantwortet.',
    printing: 'Gerade läuft ein Druck. Das AMS prüft oder liest ein Fach nur, wenn der Drucker nicht druckt.',
    extruderLoaded:
      'Im Drucker ist Filament geladen. Das AMS liest einen Tag nur, wenn nichts geladen ist: Entlade es zuerst.',
    timeoutCheck: 'Das AMS hat die Vorschubprüfung nicht rechtzeitig bestätigt.',
    timeoutReadStart: 'Das AMS hat nicht rechtzeitig angefangen, den Tag zu lesen.',
    timeoutRead: 'Das AMS ist nicht rechtzeitig mit dem Lesen des Tags fertig geworden.',
    emptiedDuringRead: 'Die Spule wurde herausgezogen, während das AMS sie gelesen hat.',
    mockSlotOccupied: 'In diesem Fach des simulierten AMS steckt eine Spule. Nimm sie zuerst heraus.',
  },
  spoolLoad: {
    off: 'Das Laden einer gescannten Spule gibt es auf dieser Bridge nicht: Dafür braucht sie den NFC-Leser und die Zuordnung der Spulen zu den Fächern.',
    noWindow: 'Gerade wartet keine gescannte Spule auf ein Fach. Scanne die Spule zuerst.',
    noTag: 'Am NFC-Leser ist kein Tag. Halte den Tag der Spule daran.',
    tagNotLast:
      'Der NFC-Leser hat seitdem einen anderen Tag gelesen, oder diesen vor zu langer Zeit. Halte den Tag der Spule noch einmal an den Leser.',
    slotAlreadySet: 'Das Fach dieser Spule steht schon fest. Warte, bis die Bridge damit fertig ist.',
    slotNotReady:
      'Dieses Fach ist gerade weder bereit noch wird es vom AMS gelesen, deshalb kann die Bridge es nicht einrichten. Wähl es noch einmal, sobald es bereit ist.',
    writingNow:
      'Das Fach wird gerade eingerichtet; das lässt sich nicht abbrechen. Es dauert nur einen Moment.',
    otherTagShowed:
      'Auf dem NFC-Leser lag ein anderer Tag oder einer, der sich nicht lesen ließ, während die Spule erwartet wurde. Damit ist nicht mehr sicher, welche Spule als Nächstes kommt, und es wurde nichts geschrieben. Nimm jeden anderen Tag vom Leser und scanne die Spule noch einmal: Halte ihren Tag an den Leser.',
    learnNeedsInsertion:
      'Dieser Tag gehört noch zu keiner Spule. Schieb die Spule in ein AMS-Fach: Die Bridge lernt den Tag aus dem, was das AMS liest, deshalb lässt sich dafür kein Fach von Hand wählen.',
    failures: {
      not_read:
        'Das AMS hat die Spule nicht gelesen: Während eines Drucks oder solange Filament geladen ist, liest es keinen Tag. Es wurde nichts geschrieben. Lies den Tag des Fachs neu, sobald der Drucker nichts tut und entladen ist.',
      bambu_mismatch:
        'Das AMS hat in diesem Fach eine Original-Bambu-Spule gelesen, aber nicht die gescannte. Die Bridge beschreibt so ein Fach nie; es wurde nichts zugeordnet.',
      bambu_not_recognised:
        'Das AMS hat in diesem Fach keine Original-Bambu-Spule gefunden, deshalb weiß die Bridge nicht, welche Spule es ist. Es wurde nichts zugeordnet.',
      read_timeout:
        'Das AMS ist nicht rechtzeitig mit dem Lesen des Fachs fertig geworden. Es wurde nichts geschrieben.',
      printer_unreachable:
        'Die Bridge hat den Drucker aus dem Blick verloren, bevor das Fach eingerichtet war. Es wurde nichts geschrieben.',
      awaiting_slots:
        'Der Drucker ist verbunden, hat aber seit dem Verbindungsaufbau noch nicht gemeldet, was im AMS steckt, deshalb konnte die Bridge das Fach nicht einrichten. Es wurde nichts geschrieben. Scanne die Spule gleich noch einmal oder ordne sie dem Fach von Hand zu.',
      control_busy:
        'Ein anderer Druckerbefehl war zu lange unterwegs. Es wurde nichts geschrieben: Ordne die Spule dem Fach von Hand zu.',
      filament_change:
        'Das AMS war zu lange mit einem Filamentwechsel beschäftigt, deshalb wurde das Fach nicht eingerichtet. Es wurde nichts geschrieben. Scanne die Spule noch einmal, wenn der Drucker fertig ist, oder ordne sie dem Fach von Hand zu.',
      internal: 'Die Bridge ist beim Einrichten des Fachs gescheitert. Es wurde nichts weiter getan.',
    },
    teach: {
      alreadyLinked: (name: string) =>
        `Die Spule „${name}“ hat in der App schon einen anderen Tag, deshalb wurde dieser nicht gespeichert. Eine Original-Bambu-Spule hat zwei Tags; die App merkt sich einen.`,
      failed: (reason: string) =>
        `Der Tag ließ sich nicht in der App speichern: ${reason} Die Spule ist trotzdem zugeordnet. Um den Tag zu speichern, scanne die Spule später noch einmal und schieb sie wieder ein.`,
      notVerified:
        'Das AMS hat einen anderen Tag gelesen als den gescannten: den zweiten Tag dieser Spule oder eine andere Spule. Deshalb wurde der gescannte Tag nicht gespeichert. Die Spule im Fach ist trotzdem zugeordnet, nach dem, was das AMS gelesen hat.',
    },
  },
  ftps: {
    invalidRemoteName:
      'Der Dateiname auf dem Drucker muss ein einfacher Name im Stammverzeichnis des USB-Sticks sein.',
    localFileMissing: 'Die lokale Datei für den Upload konnte nicht gelesen werden.',
    noStick: 'Im Drucker steckt kein USB-Stick.',
    noStickOrPathRefused:
      'Der Drucker hat das Schreiben auf den USB-Stick verweigert (FTP 553). Prüfe, ob ein USB-Stick steckt.',
    stickFull: 'Auf dem USB-Stick des Druckers ist nicht genug freier Speicherplatz.',
    authFailed: 'Der Drucker hat die FTPS-Anmeldung abgelehnt. Prüfe Access Code und LAN-Only-Modus.',
    connectionLost:
      'Die FTPS-Verbindung zum Drucker ist fehlgeschlagen oder während des Uploads abgebrochen.',
    sizeMismatch:
      'Die Dateigröße auf dem Drucker stimmt nicht mit der hochgeladenen Datei überein. Versuch es erneut.',
    uploadFailed: 'Das Hochladen der Datei auf den Drucker ist fehlgeschlagen.',
    fileInUse:
      'Der Drucker verwendet diese Datei auf dem USB-Stick, deshalb wird sie weder gelöscht noch überschrieben.',
    notBridgeFile: 'Vom USB-Stick lassen sich nur Dateien löschen, die die Bridge hochgeladen hat.',
  },
  preflight: {
    inSlot: (label: string) => `in Fach ${label}`,
    onHolder: 'auf dem externen Halter',
    holderShort: 'externer Halter',
    both: (one: string, other: string) => `${one} und ${other}`,
    notes: {
      spool_moved: (spool: string, now: string, from: string) =>
        `${spool} liegt jetzt ${now} statt ${from}. Der Druck nimmt sie von dort.`,
    },
    blockers: {
      printer_unreachable: 'Die Bridge hat keine Verbindung zum Drucker.',
      printer_busy: 'Der Drucker ist gerade mit einem anderen Druck beschäftigt.',
      printer_state_unknown: 'Die Bridge erkennt den aktuellen Zustand des Druckers nicht.',
      plate_not_confirmed: 'Bestätige zuerst, dass die Druckplatte leer ist.',
      plate_occupied:
        'Die Druckplatte ist belegt. Nimm den Druck herunter und bestätige die Platte als leer.',
      usb_stick_missing: 'Im Drucker steckt kein USB-Stick.',
      usb_stick_unknown: 'Die Bridge kann nicht prüfen, ob ein USB-Stick im Drucker steckt.',
      printer_model_unknown_in_file: 'In der Datei steht nicht, für welches Druckermodell sie geslict wurde.',
      printer_model_unknown_on_printer: 'Die Bridge kennt das Druckermodell noch nicht.',
      printer_model_mismatch: (expected: string, actual: string) =>
        `Diese Datei wurde für ${expected} geslict, aber der Drucker ist ein ${actual}.`,
      nozzle_unknown_in_file: 'In der Datei fehlt der Düsendurchmesser.',
      nozzle_unknown_on_printer: 'Die Bridge kennt den eingesetzten Düsendurchmesser des Druckers nicht.',
      nozzle_mismatch: (expected: string, actual: string) =>
        `Diese Datei braucht eine ${comma(expected)}-mm-Düse, eingesetzt ist aber ${comma(actual)} mm.`,
      nozzle_flow_unknown_in_file:
        'In der Datei steht nicht, ob sie für eine Standard- oder eine High-Flow-Düse geslict ist. Slice sie neu.',
      nozzle_flow_unknown_on_printer:
        'Die Bridge erkennt nicht, ob im Drucker eine Standard- oder eine High-Flow-Düse sitzt.',
      nozzle_flow_mismatch: (fileHighFlow: boolean, printerHighFlow: boolean) =>
        `Diese Datei ist für eine ${fileHighFlow ? 'High-Flow' : 'Standard'}-Düse geslict, im Drucker sitzt aber eine ${printerHighFlow ? 'High-Flow' : 'Standard'}-Düse. Slice sie neu für die Düse im Drucker.`,
      bed_plate_type_unset: 'Am Drucker ist noch keine Druckplatte eingestellt. Wähle die eingelegte Platte.',
      file_plate_type_unknown: 'In der Datei fehlt der Typ der Druckplatte.',
      plate_type_mismatch: (expected: string, actual: string) =>
        `Diese Datei braucht die Platte ${expected}, eingelegt ist aber ${actual}.`,
      no_filaments_in_file: 'Die Datei gibt für diese Platte keine verwendeten Filamente an.',
      filament_no_matching_material: (filamentId: string, material: string) =>
        `Filament ${filamentId} braucht ${material}, aber kein geladener Slot enthält ${material}.`,
      filament_ambiguous: (filamentId: string, material: string) =>
        `Filament ${filamentId} (${material}) passt zu mehreren Slots. Wähle den Slot von Hand.`,
      filament_material_mismatch: (filamentId: string, expected: string, actual: string) =>
        `Filament ${filamentId} braucht ${expected}, aber im gewählten Slot liegt ${actual}.`,
      filament_target_empty: (filamentId: string) =>
        `Im gewählten Slot für Filament ${filamentId} ist keine Spule geladen.`,
      ams_reading: (filamentId: string) =>
        `Das AMS liest gerade noch eine Spule ein, Filament ${filamentId} lässt sich noch nicht zuordnen. Versuche es gleich noch einmal.`,
      spool_not_loaded: (spool: string, substitute: boolean) =>
        `${spool} ist in keinem Fach. Leg sie ein und weise sie dem Fach zu (verknüpfte Bambu-Spulen erkennt das AMS selbst), oder ${substitute ? 'nimm eine gleiche, die schon geladen ist' : 'slice das Modell neu'}.`,
      spool_in_two_slots: (spool: string, places: string, toRead: string) =>
        `${spool} wird an mehreren Stellen gemeldet: ${places}. Lies ${toRead} im AMS neu ein.`,
      spool_slot_taken: (spool: string, place: string, other: string) =>
        `${spool} liegt ${place}, aber das ist fest für Filament ${other} gewählt. Leg sie in ein anderes Fach, oder slice das Modell neu.`,
      spool_slot_unverified: (spool: string, place: string) =>
        `Ob ${spool} ${place} liegt, ist nicht sicher: Das AMS hat das Fach nicht mehr gelesen, seit es leer war. Lies es neu ein.`,
      external_spool_multi_filament:
        'Die externe Spule kann nur für Drucke mit einem einzelnen Filament genutzt werden.',
    },
    warnings: {
      color_mismatch: (filamentId: string, expected: string, actual: string) =>
        `Filament ${filamentId} verlangt ${expected}, im gewählten Slot liegt aber ${actual}, eine deutlich andere Farbe.`,
      color_unknown: (filamentId: string, expected: string) =>
        `Filament ${filamentId} verlangt ${expected}, die Farbe im gewählten Slot ist aber unbekannt.`,
      low_filament: (required: string, remaining: string) =>
        `Dieser Druck braucht etwa ${comma(required)} g, auf der Spule sind aber nur noch ${comma(remaining)} g.`,
      low_filament_tight: (required: string, remaining: string) =>
        `Dieser Druck braucht etwa ${comma(required)} g, auf der Spule sind noch ${comma(remaining)} g: Das wird knapp (höchstens 20 g Reserve).`,
      external_spool_unverified:
        'Der externe Spulenhalter hat keinen Sensor. Prüfe vor dem Start, ob die Spule geladen ist.',
      external_spool_loaded:
        'Vom externen Spulenhalter ist eine Spule geladen, dieser Druck nutzt aber das AMS. Entlade sie vor dem Start.',
      override_filament_not_used: (filamentId: string) =>
        `Filament ${filamentId} wird auf dieser Platte nicht verwendet. Der dafür gewählte Slot wird ignoriert.`,
      spool_color_mismatch: (slot: string, spoolColor: string, slotColor: string) =>
        `Die zugewiesene Spule (${slot}) ist ${spoolColor}, das Fach meldet aber ${slotColor}, und der Drucker richtet sich nach dem Fach. Wahrscheinlich kam sie während eines Drucks hinein, und das stellt das Fach nicht ein: Prüf die Spule und weise sie erneut zu, wenn kein Druck läuft.`,
      other_spool_in_slot: (filamentId: string, chosen: string, place: string, there: string) =>
        `Filament ${filamentId}: ${place} (von Hand gewählt) liegt ${there}, nicht ${chosen}.`,
      amsSlot: (label: string) => `Slot ${label}`,
      externalHolder: 'externer Halter',
    },
    startWarnings: {
      k_profile_not_selected: (slot: string) =>
        `Das K-Profil ${slot} konnte vor dem Start nicht geprüft oder erneut gewählt werden: Der Drucker druckt dieses Filament womöglich mit seinem Standard-K-Wert.`,
      amsSlot: (label: string) => `von Slot ${label}`,
      externalSpool: 'der externen Spule',
    },
  },
  slicer: {
    invalidMultipart: 'Der Multipart-Upload konnte nicht gelesen werden.',
    tooManyFiles: 'Sende pro Upload genau eine .gcode.3mf-Datei.',
  },
  slicing: {
    off: 'Auf dieser Bridge ist kein Slicer eingerichtet (SLICER_ENABLED).',
    notFound: 'Diesen Slicing-Vorgang gibt es nicht.',
    noPreview: 'Zu diesem Slicing-Vorgang gibt es keine Vorschau.',
    busy: 'Gerade wird ein anderes Modell geslict. Warte, bis es fertig ist, oder brich es ab.',
    busyAhead:
      'Gerade wird ein anderes Modell geslict. Warte, bis es fertig ist, oder brich es ab. Startest du innerhalb von zwei Minuten danach, kommt deins vor den wartenden dran.',
    noMachinePreset: (diameter: string, highFlow: boolean) =>
      `Auf dem Server fehlt das Druckerprofil für den P2S mit der ${diameter.replace('.', ',')}-mm-${highFlow ? 'High-Flow-' : ''}Düse, deshalb kann dafür nichts geslict werden.`,
    nozzleUnknown:
      'Die Bridge weiß nicht, welche Düse im Drucker ist. Schalte den Drucker ein und warte, bis er seine Düse meldet: Das Modell wird für sie geslict.',
    nozzleKindUnknown: (diameter: string) =>
      `Der Drucker meldet eine ${diameter.replace('.', ',')}-mm-Düse einer Art, die die Bridge nicht lesen kann: Sie weiß nicht, ob es eine Standard- oder eine High-Flow-Düse ist. Dafür kann nichts geslict werden.`,
    profileWrongNozzle: (diameter: string) =>
      `Dieses Profil ist nicht für die Düse im Drucker (${diameter.replace('.', ',')} mm). Wähle eines der Profile, die dafür aufgelistet sind.`,
    unknownProfile: 'Dieses Profil gibt es nicht mehr, oder es passt nicht zum Drucker. Wähle ein anderes.',
    plateTypeUnknown:
      'Die Bridge weiß nicht, welche Platte auf dem Bett liegt. Stell zuerst die Platte ein: Das Modell wird für sie geslict.',
    slotUnknown:
      'Die Bridge kennt dieses Fach nicht. Schalte den Drucker ein und warte, bis er seine Fächer meldet.',
    slotEmpty: 'In diesem Fach ist keine Spule. Wähle ein Fach mit Spule.',
    slotMaterialUnknown:
      'Die Bridge weiß nicht, welches Material in diesem Fach ist. Weise ihm eine Spule zu oder stell das Filament am Drucker ein.',
    notCancellable: 'Dieser Slicing-Vorgang ist schon beendet, es gibt nichts abzubrechen.',
    importing:
      'Das Modell ist schon geslict, der Auftrag wird gerade angelegt. Abbrechen geht nicht mehr: Lösche stattdessen den Auftrag.',
    stopping: 'Die Bridge wird beendet.',
    externalOneColour: 'Der externe Spulenhalter geht nur für einen Druck in einer Farbe.',
    failures: {
      app_unreachable:
        'Die Bridge konnte das Modell nicht aus der App holen: Die App ist nicht erreichbar oder nimmt das Token der Bridge nicht an.',
      model_not_found:
        'Die App hat zu dieser Druckanfrage keine solche Modelldatei – oder sie ist zu alt, um der Bridge Modelldateien zu geben.',
      model_not_stl:
        'Auf dem Server lassen sich nur STL-Dateien und 3MF-Projekte aus Bambu Studio oder OrcaSlicer slicen. Slice andere Dateien in OrcaSlicer am Desktop.',
      model_too_large: (maxMb: string) =>
        `Die Modelldatei ist größer als ${maxMb} MB, oder alle Modelle dieses Drucks zusammen sind es. Slice sie in OrcaSlicer am Desktop.`,
      model_invalid: 'Die Modelldatei ist keine lesbare STL-Datei.',
      profile_missing:
        'Ein Profil, das dieser Slicing-Vorgang braucht, liegt nicht mehr auf dem Server. Wähle das Profil neu.',
      job_refused:
        'Der Slicer auf dem Server hat diesen Slicing-Vorgang abgelehnt, bevor er begann: Ein Profil fehlt, oder die Bridge hat etwas verlangt, das er nicht annimmt.',
      preset_invalid:
        'OrcaSlicer konnte ein Profil nicht laden: das Druckprofil, das Druckerprofil oder das Filamentprofil der Spule. Ein Filamentprofil kommt von der Filamentart in der App (ihr OrcaSlicer-Profilname).',
      settings_refused: 'OrcaSlicer hat diese Einstellungen abgelehnt.',
      filament_plate_mismatch:
        'Dieses Filament ist nicht für die Platte auf dem Bett gedacht. Leg eine andere Platte auf oder wähle eine andere Spule.',
      does_not_fit:
        'Das Modell passt so gedreht nicht auf die Platte: Nichts davon ließ sich slicen, oder es ragt über den Rand.',
      copies_do_not_fit: (fit: string | null, asked: string) =>
        fit === null
          ? 'So viele Stück passen nicht auf die Platte. Wähle weniger.'
          : `Nur ${fit} von ${asked} Stück ${fit === '1' ? 'passt' : 'passen'} so gedreht auf die Platte. Wähle ${fit === '1' ? 'ein Stück' : `höchstens ${fit}`}.`,
      pieces_do_not_fit: (fit: string, asked: string) =>
        `Nur ${fit} von ${asked} Teilen ${fit === '1' ? 'passt' : 'passen'} zusammen auf die Platte. Wähle weniger, oder slice die Modelle in mehreren Drucken.`,
      too_complex:
        'Das Modell ist für den Server zu groß oder zu fein: Speicher oder Zeit haben nicht gereicht. Slice es in OrcaSlicer am Desktop.',
      timeout: 'Das Slicen hat zu lange gedauert und wurde gestoppt.',
      slicer_busy:
        'Der Slicer auf dem Server ist mit einem anderen Modell beschäftigt. Versuch es gleich noch einmal.',
      slicer_unavailable: 'Der Server konnte den Slicer nicht starten. Details stehen in seinem Log.',
      slicing_failed: 'OrcaSlicer konnte dieses Modell nicht slicen.',
      result_invalid: 'Der Slicer ist fertig, aber sein Ergebnis ließ sich nicht lesen.',
      interrupted:
        'Dieser Slicing-Vorgang wurde unterbrochen: Die Bridge wurde neu gestartet, oder der Slicer wurde auf dem Server gestoppt. Starte ihn noch einmal.',
      internal: 'In der Bridge ist etwas schiefgegangen. Details stehen in ihrem Log.',
      already_released:
        'Das frühere Ergebnis dieses Modells wurde inzwischen zum Druck freigegeben, deshalb wurde nicht neu gesliced. Frag den Admin.',
      sliced_by_admin:
        'Ein Admin hat dieses Modell schon gesliced, du musst also nichts weiter tun. Wenn du es anders haben möchtest, frag den Admin.',
      spool_unknown:
        'Die gewählte Spule ist nicht mehr im Inventar, oder sie nennt kein Material. Wähl eine andere.',
      profile_unknown: 'Dieses Profil gibt es auf dem Server nicht mehr. Wähl das Profil noch einmal.',
      profile_wrong_nozzle:
        'Dieses Profil ist für eine andere Düse als die, die jetzt im Drucker steckt. Wähl das Profil noch einmal.',
      nozzle_unknown:
        'Der Drucker hat noch nicht gemeldet, welche Düse in ihm steckt, deshalb kann gerade nichts gesliced werden. Versuch es später noch einmal.',
      no_machine_preset: 'Der Server hat kein Druckerprofil für die Düse im Drucker. Frag den Admin.',
      plate_unknown:
        'Am Drucker ist keine Druckplatte eingestellt, deshalb kann gerade nichts gesliced werden. Frag den Admin.',
      queue_full: 'Zu viele Modelle warten auf den Slicer. Versuch es in ein paar Minuten noch einmal.',
      project_invalid: 'Diese Datei ist kein lesbares 3MF-Projekt aus Bambu Studio oder OrcaSlicer.',
      project_unsupported:
        'Dieses 3MF-Projekt enthält etwas, das der Server so nicht slicen kann. Slice es in OrcaSlicer am Desktop.',
      project_sliced:
        'Diese Datei ist schon geslict, für einen bestimmten Drucker und ein bestimmtes Filament. Bitte den Admin, sie in die Warteschlange hochzuladen, oder wähl das ungeslicte Projekt.',
      project_too_large:
        'Dieses 3MF-Projekt ist ausgepackt zu groß für den Server. Slice es in OrcaSlicer am Desktop.',
      plate_missing: 'Dieses Projekt hat mehrere Platten. Wähl die, die geslict werden soll.',
      plate_unknown_in_project:
        'Diese Platte gibt es in dem Projekt nicht, oder es liegt nichts darauf. Wähl eine andere.',
      colours_missing:
        'Nicht jede Farbe dieser Platte hat ein Filament. Wähl für jede eines oder druck alles in einer Farbe.',
      materials_mixed: 'Alle Filamente eines Drucks müssen aus demselben Material sein.',
      too_many_filaments:
        'Dieser Druck hat mehr Filamente, als das AMS Fächer hat. Gib mehreren Farben dasselbe Filament.',
      colours_lost: (colours: string | null) =>
        colours === null
          ? 'Das geslicte Ergebnis benutzt nicht genau die gewählten Filamente, deshalb kam es nicht in die Warteschlange: Eine Farbe wäre in einer anderen gedruckt worden. Wähl die Farben neu oder druck alles in einer Farbe.'
          : `Von Farbe ${colours} des Projekts ist im geslicten Ergebnis nichts übrig, deshalb kam es nicht in die Warteschlange. Die bemalte Stelle ist zu klein zum Drucken, oder das Teil steckt in einem anderen. Wähl dafür dasselbe Filament wie für die Farbe daneben.`,
    },
    warnings: {
      filament_preset_fallback: (preset: string, used: string) =>
        `OrcaSlicer hat kein Filamentprofil „${preset}“ für diese Düse oder konnte es nicht laden, deshalb wurde mit „${used}“ geslict. Prüf den OrcaSlicer-Profilnamen dieser Filamentart in der App.`,
      filament_preset_unverified: (preset: string) =>
        `Beim Filamentprofil „${preset}“ steht nicht, für welche Düse es ist; es kann für eine andere gedacht sein. Prüf das Ergebnis vor dem Druck oder trag in der App bei der Filamentart ein Profil für diese Düse ein.`,
      slicer_warning: (text: string) => `OrcaSlicer warnt: ${text}`,
      no_preview:
        'Die Vorschau des Ergebnisses ließ sich nicht erzeugen. Der Auftrag selbst ist davon nicht betroffen.',
      objects_set_down:
        'Ein Objekt dieses Projekts stand nicht auf der Platte: Es schwebte darüber oder ragte nach unten hinaus. Es wurde auf die Platte gesetzt. Prüf die Vorschau vor dem Druck.',
      objects_arranged:
        'Die Objekte liegen anders als im Projekt: Die Anordnung passt nicht auf die Platte oder ließ dem Reinigungsturm keinen Platz.',
      replaced_job_kept: {
        released:
          'Das frühere Ergebnis wurde nicht ersetzt: Sein Auftrag wurde inzwischen zum Druck freigegeben. Der neue Auftrag steht daneben in der Warteschlange.',
        started:
          'Das frühere Ergebnis wurde nicht ersetzt: Sein Auftrag wird gerade gestartet oder gedruckt. Der neue Auftrag steht in der Warteschlange.',
        ended:
          'Das frühere Ergebnis wurde nicht ersetzt: Sein Auftrag ist beendet. Der neue Auftrag steht in der Warteschlange.',
        other_request:
          'Das frühere Ergebnis wurde nicht ersetzt: Sein Auftrag gehört nicht zu dieser Druckanfrage. Der neue Auftrag steht daneben in der Warteschlange.',
        unknown:
          'Das frühere Ergebnis wurde nicht ersetzt. Der neue Auftrag steht daneben in der Warteschlange.',
      },
    },
  },
  nfc: {
    off: 'NFC ist an dieser Bridge ausgeschaltet (NFC_ENABLED=false).',
    mockTagInvalid:
      'Dieser Mock-Tag lässt sich nicht anlegen: Ein NTAG hat eine UID aus 7 Bytes, und seine Daten müssen draufpassen.',
    noReader: 'An der Bridge ist kein NFC-Leser angeschlossen.',
    busy: 'Gerade wird ein anderer Tag beschrieben. Warte, bis das fertig ist, oder brich es ab.',
    writeInProgress:
      'Der Tag wird gerade beschrieben; das lässt sich nicht abbrechen. Es dauert nur einen Moment.',
    timedOut: 'Es wurde nicht rechtzeitig ein Tag an den Leser gehalten.',
    cancelled: 'Der Schreibauftrag wurde abgebrochen.',
    invalidRecord: 'Diese OpenSpool-Werte lassen sich nicht auf einen Tag schreiben.',
    failures: {
      foreign:
        'Dieser Chip ist kein NTAG-Sticker, zum Beispiel der Tag einer originalen Bambu-Spule. Die Bridge beschreibt ihn nie.',
      locked: 'Dieser Tag ist gesperrt. Die Bridge beschreibt nie einen gesperrten Tag.',
      read_only: 'Dieser Tag ist schreibgeschützt.',
      not_formatted: 'Dieser Tag ist nicht für NDEF formatiert. Formatiere ihn zuerst mit einer Handy-App.',
      unsupported:
        'Die Bridge beschreibt nur NTAG213-, NTAG215- und NTAG216-Sticker; dieser Tag ist anders aufgebaut.',
      too_small: 'Die OpenSpool-Daten passen nicht auf diesen Tag. Nimm einen NTAG215 oder NTAG216.',
      unreadable: 'Der Tag ließ sich nicht lesen. Leg ihn flach auf den Leser und versuch es noch einmal.',
      uid_mismatch: 'Das ist nicht der Tag, nach dem der Auftrag gefragt hat.',
      tag_removed:
        'Der Tag wurde vom Leser genommen, bevor das Schreiben fertig war. Leg ihn wieder auf und wiederhole es.',
      verify_failed: 'Der Tag liest nicht zurück, was geschrieben wurde. Versuch es noch einmal.',
      io_error:
        'Das Beschreiben des Tags ist fehlgeschlagen. Leg ihn flach auf den Leser und versuch es noch einmal.',
      stopping: 'Die Bridge wird gerade beendet.',
    },
  },
  spools: {
    off: 'Die Bridge hat keinen Zugang zur App: APP_URL und APP_API_TOKEN sind nicht beide gesetzt.',
    unknownNfcUid: (uid: string) => `Keine Spule in der App hat den Tag ${uid}.`,
    unknownTrayUuid: 'Keine Spule in der App hat diese Bambu-Spulen-ID.',
    notFound: (id: number) => `In der App gibt es keine Spule #${id}.`,
    nfcUidTaken: (name: string, id: number) => `Dieser Tag gehört schon zur Spule „${name}“ (#${id}).`,
    nfcUidTakenElsewhere: 'Dieser Tag gehört schon zu einer anderen Spule in der App.',
    trayUuidTaken: (name: string, id: number) =>
      `Diese Bambu-Spule gehört in der App schon zur Spule „${name}“ (#${id}).`,
    trayUuidTakenElsewhere: 'Diese Bambu-Spule gehört schon zu einer anderen Spule in der App.',
    alreadyLinked: (name: string) =>
      `Die Spule „${name}“ hat schon einen anderen Tag oder eine andere Bambu-Spulen-ID. Bestätige, um sie zu ersetzen.`,
    bambuNoTag: (name: string) =>
      `„${name}“ ist eine Original-Bambu-Spule: Sie hat eigene RFID-Tags und bekommt keinen NFC-Tag. Es wurde nichts geändert.`,
    conflict: 'Die App hat die Änderung wegen eines Widerspruchs zu ihren Daten abgelehnt.',
    rejected: (reason: string) => `Die App hat die Werte abgelehnt: ${reason}`,
    appOutdated:
      'Die App ist zu alt, um Spulen zu verknüpfen: Sie braucht Version 1.8.1 oder neuer. Aktualisiere die App; es wurde nichts geändert.',
    failures: {
      network: 'Die Bridge erreicht die App nicht.',
      timeout: 'Die App hat nicht rechtzeitig geantwortet.',
      server_error: 'Die App hat mit einem Fehler geantwortet. Versuch es später noch einmal.',
      unauthorized:
        'Die App nimmt den Token der Bridge (APP_API_TOKEN) nicht an. Leg in der App unter Mehr > Für Skripte und KI-Agenten einen neuen an.',
      forbidden: 'Der Token der Bridge (APP_API_TOKEN) gehört niemandem, der in der App Admin ist.',
      not_found: 'Die App kennt die Adresse nicht, nach der die Bridge gefragt hat. Prüfe APP_URL.',
      conflict: 'Die App hat die Änderung wegen eines Widerspruchs zu ihren Daten abgelehnt.',
      rejected: 'Die App hat die Anfrage abgelehnt.',
      invalid_response: 'Die Antwort der App ließ sich nicht lesen. Prüfe APP_URL.',
      aborted: 'Die Bridge wird gerade beendet.',
    },
  },
  printer: {
    stages: {
      none: 'Kein Druckschritt',
      printing: 'Druckt',
      auto_bed_leveling: 'Automatische Bettnivellierung',
      heatbed_preheating: 'Heizbett vorheizen',
      sweeping_xy_mech_mode: 'X- und Y-Achse abfahren',
      changing_filament: 'Filament wechseln',
      heating_hotend: 'Düse aufheizen',
      calibrating_extrusion: 'Extrusion kalibrieren',
      identifying_build_plate_type: 'Druckplatte erkennen',
      homing_toolhead: 'Druckkopf referenzieren',
      cleaning_nozzle_tip: 'Düsenspitze reinigen',
      print_calibration_lines: 'Kalibrierlinien drucken',
      waiting_for_heatbed_temperature: 'Auf Betttemperatur warten',
      purifying_chamber_air: 'Kammerluft reinigen',
    },
    unknownStage: (code: number) => `Unbekannter Schritt (${code})`,
    phases: {
      idle: 'Bereit',
      preparing: 'Vorbereitung',
      printing: 'Druckt',
      changing_filament: 'Filamentwechsel',
      paused: 'Pausiert',
      finishing: 'Fast fertig',
      unknown: 'Unbekannt',
    },
    airductModes: {
      cooling: 'Kühlen',
      heating: 'Heizen',
    },
    unknownAirductMode: (code: number) => `Unbekannter Modus (${code})`,
  },
  hms: {
    printErrors: {
      '0300400C': 'Der Druck wurde beendet, bevor er fertig war.',
      '05008051': 'Die Druckplatte auf dem Bett ist nicht die, für die die Datei geslict wurde.',
      '05008062': 'Der Drucker konnte die Markierung der Druckplatte nicht lesen.',
    },
  },
  plug: {
    notConfigured: 'Für diese Bridge ist keine smarte Steckdose eingerichtet.',
    brokerUnreachable:
      'Die Bridge erreicht den MQTT-Broker nicht, über den die Steckdose geschaltet wird. Versuch es gleich noch einmal.',
    unavailable:
      'Die Steckdose ist gerade nicht erreichbar: Die MQTT-Bridge, der sie gehört, ist offline oder erreicht sie nicht.',
    offPrinting: 'Der Drucker druckt – Ausschalten bricht den Druck ab.',
    offJobActive:
      'Ein Auftrag der Warteschlange wird gerade gesendet, gestartet oder gedruckt – Ausschalten bricht ihn ab.',
    offHot: 'Düse oder Bett ist noch heiß.',
    offPowerHigh: 'Der Drucker zieht viel Strom – er heizt oder druckt vielleicht.',
    offUnverified:
      'Der Drucker ist nicht in Sicht und die Steckdose meldet keine aktuelle Leistung: Was er gerade tut, ist unbekannt.',
    offUpdating:
      'Der Drucker installiert gerade ein Firmware-Update – Ausschalten könnte ihn beschädigen. Warte, bis das Update fertig ist; nur im Notfall den Not-Aus 10 s halten.',
    offNeedsEmergency:
      'Der Drucker druckt vielleicht: Ausschalten ist ein Not-Aus – halte den Knopf 10 Sekunden lang.',
  },
  history: {
    off: 'Der Druckverlauf ist auf dieser Bridge nicht verfügbar.',
  },
  runout: {
    over: 'Diese Frage ist nicht mehr offen. Das Gewicht der Spule lässt sich im Inventar ändern.',
    slotEmpty: (slot) => `Slot ${slot} ist leer. Schieb zuerst eine Spule ein, dann fortsetzen.`,
  },
  outbox: {
    off: 'Der Ausgang zur App ist auf dieser Bridge nicht verfügbar.',
    unknownEntry: (id) => `Im Ausgang gibt es keinen Eintrag ${id}.`,
    notParked: {
      pending: 'Dieser Eintrag wartet schon auf seine Zustellung.',
      delivered: 'Die App hat diesen Eintrag schon angenommen.',
      expired: 'Die Lebensdauer dieses Eintrags ist abgelaufen; er wird nicht mehr gesendet.',
    },
    notDroppable: {
      pending:
        'Dieser Eintrag wartet auf seine Zustellung; nur ein von der App abgelehnter (geparkter) Eintrag kann verworfen werden.',
      delivered: 'Die App hat diesen Eintrag schon angenommen; es gibt nichts zu verwerfen.',
      expired: 'Die Lebensdauer dieses Eintrags ist abgelaufen; er wird später von selbst gelöscht.',
    },
    gate: {
      no_endpoints:
        'Die App bietet den Kanal für die Bridge nicht an (eine App von vor Vertrag 1, oder APP_URL zeigt woandershin). Ereignisse und Buchungen warten; solange welche warten, fragt die Bridge jede Stunde erneut.',
      contract:
        'Die App spricht den Vertrag 1 der Bridge nicht. Ereignisse und Buchungen warten; solange welche warten, fragt die Bridge jede Stunde erneut.',
      invalid_answer:
        'Die Antwort der App auf das Hallo der Bridge ließ sich nicht lesen. Ereignisse und Buchungen warten; solange welche warten, fragt die Bridge jede Stunde erneut.',
      unauthorized:
        'Die App nimmt das Token der Bridge (APP_API_TOKEN) nicht an. Ereignisse und Buchungen warten; solange welche warten, fragt die Bridge nach 15 Minuten erneut.',
      forbidden:
        'Die App lässt das Token der Bridge den Kanal nicht nutzen. Ereignisse und Buchungen warten; solange welche warten, fragt die Bridge nach 15 Minuten erneut.',
      unreachable:
        'Die Bridge erreicht die App gerade nicht. Ereignisse und Buchungen warten und gehen raus, sobald sie antwortet.',
    },
  },
  validation: {
    nfcUid: 'Muss eine UID aus 4, 7 oder 10 Bytes in Hex sein.',
    openSpoolType: 'Muss aus 1 bis 20 Buchstaben, Ziffern, Leerzeichen, + oder - bestehen.',
    openSpoolColor: 'Muss eine Farbe als RRGGBB in Hex sein.',
    openSpoolBrand: 'Muss aus 1 bis 40 druckbaren ASCII-Zeichen bestehen.',
    openSpoolTemperatures: 'Die niedrigste Temperatur darf nicht über der höchsten liegen.',
    trayUuid: 'Muss eine Bambu-Spulen-ID aus 32 Hex-Ziffern sein, nicht nur Nullen.',
    trayInfoIdx: 'Muss eine Filament-ID aus 2 bis 16 Buchstaben und Ziffern sein, etwa GFA00.',
    spoolColor: 'Muss eine Farbe als RRGGBB oder #RRGGBB in Hex sein.',
    spoolIdentifier: 'Gib die UID des Tags (nfc_uid) oder die Bambu-Spulen-ID (bambu_tray_uuid) an.',
    spoolTemperatures: 'Die niedrigste Temperatur darf nicht über der höchsten liegen.',
    gcodeLine: 'Muss eine Zeile aus druckbaren ASCII-Zeichen sein, ohne Zeilenumbruch.',
    gcodeConfirm: 'Muss true sein: Frag die Person, bevor eine G-Code-Zeile gesendet wird.',
    fanSteps: 'Muss ein Vielfaches von 10 sein: Der Drucker stellt seine Lüfter in Schritten von 10 %.',
    preflightFingerprintRequired:
      'Fehlt: der preflight_fingerprint des Auftrags, wie er angezeigt wurde. Eine App oder ein Panel, die ihn nicht mitsenden, ist veraltet: Lade sie neu.',
    slicingId: 'Muss die ID eines Slicing-Vorgangs sein, wie die Bridge sie vergeben hat.',
  },
} satisfies ApiMessages;
