// API texts in English: the source catalog. `de.ts` must have the same shape (a missing key is a type error).
// Texts for people never stand in the code; add them here first, then in `de.ts`.

export const en = {
  errors: {
    unknownPath: (method: string, path: string) => `There is no ${method} ${path}.`,
    invalidInput: (details: string) => `Invalid input: ${details}`,
    invalidJson: 'The request body is not valid JSON.',
    bodyTooLarge: 'The request body is too large.',
    unsupportedContentType: 'The request needs the header Content-Type: application/json.',
    requestFailed: 'The request failed.',
    internal: 'Something went wrong in the bridge. Its log has the details.',
    tokenRequired: 'This request needs a token: Authorization: Bearer <token> or X-API-Key: <token>.',
    invalidToken: 'The token is not valid.',
    conflictingTokens: 'Authorization and X-API-Key carry different tokens. Send one token.',
    tokenNotAllowed: 'This kind of token may not do that.',
    originNotAllowed: 'Requests from this web page are not accepted.',
    invalidTicket: 'The ticket is not valid: it is unknown, used or expired. Fetch a new one.',
    upgradeRequired: 'This address only opens a WebSocket.',
    liveUnavailable: 'The bridge takes no further live connections right now. Try again later.',
    cameraOff: 'This bridge has no camera set up.',
    cameraUnavailable: 'The bridge takes no further camera connections right now. Try again later.',
  },
  queue: {
    jobNotFound: (id: number) => `There is no job ${id}.`,
    thumbnailNotFound: (id: number) => `Job ${id} has no thumbnail.`,
    notCancellable: 'Only a job that is being started or printed can be cancelled.',
    powerOffAfterEnded: 'This job has ended: power off after the print can no longer be changed.',
    multipartRequired: 'The request must use Content-Type: multipart/form-data.',
    fileRequired: 'A .gcode.3mf file is required in the `file` form field.',
    fileTooLarge: (maxMb: number) => `The uploaded file exceeds the limit of ${maxMb} MiB.`,
    plateRequired: (available: string) =>
      `This file contains several plates (${available}). Choose one in the \`plate\` field.`,
    plateNotInFile: (plate: number, available: string) =>
      `Plate ${plate} is not in this file (available: ${available}).`,
    invalidFormField: (field: string) => `The form field \`${field}\` must be a positive whole number.`,
    mappingChanged:
      'The filaments would now come from other slots than the last pre-flight check showed. Check the job and release it again.',
    newWarning:
      'The pre-flight check found a new warning since the job was shown. Check the job and release it again.',
    spoolChanged:
      'Another spool now sits in a slot this job prints from than the pre-flight check showed. Check the job and release it again.',
    notChecked: 'This job has not been checked yet. Look at its pre-flight check first, then release it.',
    runoutUnacknowledged:
      'A spool will probably run out during this job. Confirm the release to start it anyway: the spool can be swapped during the print.',
    runoutTightUnacknowledged:
      'A spool will probably get tight during this job: it has 20 g or less to spare. Confirm the release to start it anyway: the spool can be swapped during the print.',
    optionsChanged:
      'The print options of this job were changed since it was shown. Check the job and release it again.',
    editNeedsHold:
      'Only a job that waits on hold can be changed. Put it on hold first; a job that prints or has ended cannot be changed.',
    overrideNotUsed: (filamentId: number) =>
      `Filament ${filamentId} is not used by this print, so it cannot be given a slot.`,
    overrideTwice: (filamentId: number) => `Filament ${filamentId} was given more than one slot.`,
    spoolTwice: (filamentId: number) => `Filament ${filamentId} was given more than one spool.`,
    spoolUnknown: (spoolId: number) => `Spool ${spoolId} is not in the inventory.`,
    resultChanged:
      "The pre-flight check's result changed since it was shown. Look at the job again and release it.",
    fileGone:
      'The file of this job is no longer stored on the bridge, so it cannot be queued again. Upload the file again to print it.',
    /** Why something a person wanted to do with a job is refused. */
    refusals: {
      job_not_queued: 'This job is no longer waiting in the queue.',
      job_is_active: 'This job is being started or printed. Cancel it first.',
      job_not_ended: 'Only a job that has ended can be queued again.',
      preflight_not_passed: 'A job can only be released once its pre-flight check has passed.',
      printer_unknown: 'The bridge does not see the state of the printer.',
      printer_printing: 'The printer is printing.',
    },
    /** Why the confirmation of the plate is refused. */
    plateRefusals: {
      job_is_active: 'A job is being started or printed. The plate cannot be confirmed now.',
      printer_unknown:
        'The bridge does not see the state of the printer, so the plate cannot be confirmed now.',
      printer_printing: 'The printer is printing. The plate cannot be confirmed now.',
    },
  },
  threemf: {
    invalidArchive: 'This file is not a valid .gcode.3mf archive.',
    notSliced: 'This file contains no sliced plates. Export it from the slicer as a .gcode.3mf.',
    missingSliceInfo: 'This file is missing slice metadata (Metadata/slice_info.config).',
    corruptMetadata: (entry: string) => `The metadata entry ${entry} in this file is unreadable or broken.`,
    entryTooLarge: (entry: string) => `The entry ${entry} in this file is larger than allowed.`,
    tooManyEntries: 'This archive contains more entries than allowed.',
    invalidThumbnail: (plate: number) => `The thumbnail for plate ${plate} is not a valid PNG image.`,
  },
  control: {
    printerUnreachable: 'The bridge is not connected to the printer.',
    connectionLost: 'The connection to the printer dropped before the command was confirmed.',
    printerRefused: 'The printer refused the command.',
    readOnlyMode: 'Printer control is disabled in replay mode.',
    printerSilent:
      'The printer has sent no report for more than 10 seconds. The bridge sends it no commands until it reports again.',
    printerBusy:
      'The printer refused the command in its current state, for example during a filament change.',
    commandInProgress:
      'Another printer command is still waiting for its confirmation. Try again in a moment.',
    reportsAwaited:
      'The printer is connected again, but it has not yet reported everything this command depends on since the connection was made (slots, USB stick, print state, plate marker). Try again in a moment.',
    printStateAwaited:
      'The printer is connected again, but it has not yet reported its print state since the connection was made. Try again in a moment.',
    preflightBlocked: 'The pre-flight check blocks the start right now.',
    mappingChanged:
      'The filaments would come from other slots than when the job was released. Check the job and release it again.',
    filamentChanging: 'A filament change is still running on the printer. Wait until it finishes.',
    notPrinting: 'There is no active print right now.',
    alreadyPaused: 'The print is already paused.',
    notPaused: 'The print is not paused.',
    nothingToStop: 'There is no active print to stop.',
    plateNotClearForDetect:
      'Confirm that the build plate is clear before running plate detection (the printer homes and moves the bed).',
    printerBusyForDetect: 'Cannot detect the build plate while a print is active.',
    invalidPlate: 'The plate number must be an integer of 1 or higher.',
    invalidFileName: 'The file name on the USB stick must be a plain name in its root directory.',
    invalidMd5: 'The plate MD5 must be 32 hexadecimal characters.',
    invalidTaskId: 'The print task ID must be a number of 1 to 9 digits, not starting with 0.',
    invalidAmsMapping: 'The AMS mapping must name at least one valid slot.',
    invalidSlot:
      'This is neither an AMS slot (AMS 0 to 3 with slots 0 to 3, AMS HT 128 to 135 with slot 0) nor the external spool (255/254).',
    invalidTrayType: 'The material must be 1 to 20 letters, digits, spaces, + or -.',
    invalidFilamentId: 'The filament ID must be 2 to 16 letters and digits, such as GFL99.',
    invalidColor: 'The colour must be RRGGBBAA in hex.',
    invalidTemperatures:
      'The nozzle temperatures must be whole degrees from 0 to 500, the lowest not above the highest.',
    invalidCaliIdx: 'The K profile must be a whole number of -1 or higher.',
    invalidNozzle: 'The nozzle diameter must be a number above 0 and up to 2 mm.',
    notAnAmsSlot: 'Only an AMS slot can do that: the external spool holder has no feeder and no tag reader.',
    timeoutStart: 'The printer did not confirm starting the print in time.',
    timeoutPause: 'The printer did not confirm pausing the print in time.',
    timeoutResume: 'The printer did not confirm resuming the print in time.',
    timeoutIgnore: 'The printer did not confirm ignoring the warning in time.',
    timeoutStop: 'The printer did not confirm stopping the print in time.',
    timeoutSpeed: 'The printer did not confirm the new speed level in time.',
    timeoutLight: 'The printer did not confirm switching the chamber light in time.',
    timeoutDetectPlate: 'The printer did not finish build plate detection in time.',
  },
  /** Extended control (AP-42): temperatures, fans, airduct, moves, homing, a G-code line, loading a slot. */
  extended: {
    stateUnknown: 'The bridge does not know what the printer is doing right now.',
    stateNotReported:
      'The printer has not reported its state since the connection was made again. Try again in a moment.',
    heatingDuringPrint:
      'A print is active and sets the temperatures itself. Temperatures are set here only while the printer is not printing.',
    airductDuringPrint:
      'A print is active. The air duct mode changes only while the printer is not printing.',
    gcodeDuringPrint: 'A print is active. A G-code line goes to the printer only while it is not printing.',
    filamentDuringPrint:
      'A print is active. A slot is loaded or unloaded only while the printer is not printing.',
    queueActive: 'A job of the queue is being started or printed. Wait until it has ended.',
    plateNotClearForHeat:
      'Take everything off the build plate and confirm it clear first: a part on a heated bed deforms, and a hot nozzle oozes onto it. Switching a heater off (0) is always possible.',
    plateNotClearForGcode:
      'Confirm that the build plate is clear first: a G-code line can move the nozzle and the bed.',
    noAirduct: 'The printer reports no air duct, or no mode for it.',
    airductModeUnavailable: 'The printer does not offer this air duct mode.',
    amsBusy: 'The AMS is reading or moving a slot right now. Wait until it is done.',
    extruderLoaded: 'Filament is loaded in the printer. Unload it first.',
    extruderUnknown: 'The bridge does not know whether filament is loaded in the printer.',
    nothingLoaded: 'No filament from the AMS is loaded in the printer.',
    externalLoaded:
      'The external spool is loaded. Unload it at the printer: its filament has to be pulled out by hand.',
    invalidHeater: 'The heater must be the nozzle or the bed.',
    invalidNozzleTarget: (max: number) =>
      `The nozzle target must be a whole number of degrees from 0 (off) to ${max} °C.`,
    invalidBedTarget: (max: number) =>
      `The bed target must be a whole number of degrees from 0 (off) to ${max} °C.`,
    invalidFan: 'The fan must be the part cooling fan.',
    invalidFanPercent: (step: number) =>
      `The fan speed must be 0 to 100 % in steps of ${step} %, as the printer's screen sets it.`,
    invalidAirductMode: 'The air duct mode must be cooling or heating.',
    invalidGcodeLine: (max: number) =>
      `The G-code must be exactly one line of 1 to ${max} printable ASCII characters, without line breaks.`,
    gcodeMove: (code: string) =>
      `${code} is refused: the free line never moves, homes or probes an axis (every G-code is refused).`,
    gcodeHeater: (code: string) =>
      `${code} is refused: set a temperature through POST /api/printer/temperature, which switches the heater off after 30 minutes.`,
    gcodeNotAllowed: (code: string, allowed: string) =>
      `${code} is not on the allowlist of the free line, which allows only commands that neither move nor heat: ${allowed}.`,
    gcodeParams: (code: string, params: string) =>
      params === ''
        ? `${code} takes no parameters.`
        : `${code} takes only ${params} (whole numbers in these ranges, an axis letter without a value), each at most once.`,
    gcodeOnlyComment: 'The line holds only a comment: there is nothing to send.',
    gcodeNotConfirmed: 'A G-code line is sent only once the person confirmed it (confirm: true).',
    slotWithoutTemperatures: 'The slot has no nozzle temperatures. Set its filament first.',
    slotTooHot: (max: number) =>
      `The filament in this slot needs a hotter nozzle than the printer's ${max} °C.`,
    timeoutTemperature: (target: number, reported: number | null, offAfterMinutes: number | null) =>
      `The command to set ${target} °C went to the printer, but within 10 s no report showed that target; ` +
      (reported === null ? 'the printer reports no target. ' : `the printer reports ${reported} °C now. `) +
      'Look at the printer: the command may still take effect.' +
      (offAfterMinutes === null
        ? ''
        : ` The bridge switches the heater off after ${offAfterMinutes} minutes all the same.`),
    timeoutHeatOff: 'The printer did not confirm the heater switched off in time.',
    timeoutFan: 'The command went to the printer, but no report showed the fan at the new speed in time.',
    timeoutAirduct: 'The command went to the printer, but no report showed the new air duct mode in time.',
    timeoutFilamentChange:
      'The command went to the printer, but no report showed the filament change to or from this slot in time. Look at the printer.',
  },
  slots: {
    off: 'The slot assignment is not available on this bridge.',
    readOnly: 'The slots of a replayed recording cannot be changed.',
    unknownSlot: (amsId: number, trayId: number) => `The printer reports no slot ${trayId} on AMS ${amsId}.`,
    printerUnknown:
      'The bridge has no recent report of the printer, so it does not know what is in the slots right now.',
    awaitingSlots:
      'The printer is connected, but since the connection was made it has not yet reported what is in the AMS and on the external holder. The bridge does nothing with the slots until it has. Try again in a moment.',
    bambuSpool:
      "This slot holds an original Bambu spool. The bridge never changes its values: the printer reads them from the spool's tag.",
    bambuMismatch:
      'This slot holds an original Bambu spool that is not this spool. Choose the spool with its Bambu spool ID, or link that ID to the spool first.',
    bambuUnverified:
      'The AMS has not read this slot since a spool was pushed in: the Bambu spool ID it shows may be the spool before. Re-read the tag first.',
    bambuSpoolElsewhere:
      'This is an original Bambu spool: the AMS reads it by itself, so it goes into a slot only by being pushed in. By hand it can go only onto the external spool holder.',
    slotInUse: 'The printer is feeding filament from this slot right now. Unload it first.',
    printFeedsMismatch: (slotSetting: string, spoolSetting: string) =>
      `A print is running from this slot, so the bridge writes nothing to it now. During the print it takes only a spool with the material and filament ID the slot is set to (${slotSetting}); this spool has ${spoolSetting}. Use a matching spool, or assign this one after the print.`,
    printFeedsUnknown:
      'A print is running from this slot, so the bridge writes nothing to it now, and the printer reports no material and filament ID for the slot to compare the spool with. Assign the spool after the print.',
    externalPrinting:
      'A print is running, so the bridge does not reset the filament setting of the external holder now. Remove the assignment or clear the holder after the print.',
    externalStateUnknown:
      'The printer reports a state the bridge does not know, so it does not reset the external holder now. Try again once the printer is idle.',
    externalLoaded:
      'Filament from the external holder is loaded in the printer. Unload it first, then try again.',
    slotEmpty: 'There is no spool in this slot.',
    slotEmptied:
      'The slot was empty for a moment during the assignment. Check which spool is in it now and assign it again.',
    slotNotReady: 'The AMS is still reading this slot. Wait a moment and try again.',
    spoolWithoutMaterial: (name: string) => `The spool “${name}” has no material. Set it in the app first.`,
    spoolWithoutFilamentId: (name: string) =>
      `The spool “${name}” has no filament ID. Set it in the app first.`,
    spoolWithoutColor: (name: string) => `The spool “${name}” has no colour. Set it in the app first.`,
    timeoutWrite: 'The printer did not confirm the new values of the slot in time.',
    timeoutKProfile: 'The printer did not answer about the K profile in time.',
    printing: 'A print is running. The AMS checks or reads a slot only while the printer is not printing.',
    extruderLoaded:
      'Filament is loaded in the printer. The AMS reads a tag only while nothing is loaded: unload it first.',
    timeoutCheck: 'The AMS did not confirm the feed check in time.',
    timeoutReadStart: 'The AMS did not start reading the tag in time.',
    timeoutRead: 'The AMS did not finish reading the tag in time.',
    emptiedDuringRead: 'The spool was pulled out while the AMS read it.',
    mockSlotOccupied: 'There is a spool in this slot of the simulated AMS. Take it out first.',
  },
  spoolLoad: {
    off: 'Loading a scanned spool is not available on this bridge: it needs the NFC reader and the slot assignment.',
    noWindow: 'No scanned spool is waiting for a slot right now. Scan the spool first.',
    noTag: 'No tag is on the NFC reader. Hold the tag of the spool to it.',
    tagNotLast:
      'The NFC reader has read another tag since, or this one too long ago. Hold the tag of the spool to the reader again.',
    slotAlreadySet: 'The slot of this spool is already set. Wait until the bridge is done with it.',
    slotNotReady:
      'This slot is neither ready nor being read by the AMS right now, so the bridge cannot set it up. Choose it again once it is ready.',
    writingNow: 'The slot is being set up right now; that cannot be cancelled. It takes a moment.',
    /** A waiting load window ended because another card showed on the reader (`cancel_reason` `other_tag`). */
    otherTagShowed:
      'Another tag, or one that could not be read, showed on the NFC reader while the spool was awaited. So it is no longer certain which spool comes next, and nothing was written. Take any other tag off the reader, then scan the spool again: hold its tag to the reader.',
    learnNeedsInsertion:
      'This tag belongs to no spool yet. Push the spool into an AMS slot: the bridge learns the tag from what the AMS reads, so a slot cannot be chosen by hand for it.',
    /** Why a load window failed, by the code the API names (`failure.code`). */
    failures: {
      not_read:
        'The AMS did not read the spool: it reads no tag during a print or while filament is loaded. Nothing was written. Read the tag of the slot again once the printer is idle and unloaded.',
      bambu_mismatch:
        'The AMS read an original Bambu spool in this slot that is not the scanned spool. The bridge never writes such a slot; nothing was assigned.',
      bambu_not_recognised:
        'The AMS found no original Bambu spool in this slot, so the bridge cannot tell which spool it is. Nothing was assigned.',
      read_timeout: 'The AMS did not finish reading the slot in time. Nothing was written.',
      printer_unreachable:
        'The bridge lost sight of the printer before the slot was set up. Nothing was written.',
      awaiting_slots:
        'The printer is connected, but since the connection was made it has not yet reported what is in the AMS, so the bridge could not set the slot up. Nothing was written. Scan the spool again in a moment, or assign it to the slot by hand.',
      control_busy:
        'Another printer command stayed under way for too long. Nothing was written: assign the spool to the slot by hand.',
      filament_change:
        'The AMS stayed busy with a filament change for too long, so the slot was not set up. Nothing was written. Scan the spool again once the printer is done, or assign it to the slot by hand.',
      internal: 'The bridge failed while setting up the slot. Nothing more was done.',
    },
    teach: {
      alreadyLinked: (name: string) =>
        `The spool “${name}” already has another tag in the app, so this tag was not stored. An original Bambu spool has two tags; the app keeps one.`,
      failed: (reason: string) =>
        `The tag could not be stored in the app: ${reason} The spool is assigned all the same. To store the tag, scan the spool and push it in again later.`,
      notVerified:
        'The AMS read another tag than the scanned one: the other tag of this spool, or another spool. So the scanned tag was not stored. The spool in the slot is assigned all the same, by what the AMS read.',
    },
  },
  ftps: {
    invalidRemoteName: 'The remote file name must be a plain name in the root of the USB stick.',
    localFileMissing: 'The local file to upload could not be read.',
    noStick: 'No USB stick is inserted in the printer.',
    noStickOrPathRefused:
      'The printer refused writing to the USB stick (FTP 553). Check that a USB stick is inserted.',
    stickFull: 'Not enough free space on the printer USB stick.',
    authFailed: 'The printer refused the FTPS login. Check the access code and LAN-only mode.',
    connectionLost: 'The FTPS connection to the printer failed or dropped during the upload.',
    sizeMismatch: 'The file size on the printer did not match the uploaded file. Try again.',
    uploadFailed: 'Uploading the file to the printer failed.',
    fileInUse: 'The printer is using this file on the USB stick, so it is neither deleted nor overwritten.',
    notBridgeFile: 'Only files the bridge uploaded can be deleted from the USB stick.',
  },
  preflight: {
    /** A place in a sentence. */
    inSlot: (label: string) => `in slot ${label}`,
    onHolder: 'on the external holder',
    holderShort: 'the external holder',
    both: (one: string, other: string) => `${one} and ${other}`,
    notes: {
      /** `now` with its preposition; `from` too, but between two slots of the AMS the slot alone. */
      spool_moved: (spool: string, now: string, from: string) =>
        `${spool} is ${now} now instead of ${from}. The print takes it from there.`,
    },
    blockers: {
      printer_unreachable: 'The bridge has no connection to the printer.',
      printer_busy: 'The printer is busy with another print.',
      printer_state_unknown: 'The bridge does not recognise the current state of the printer.',
      plate_not_confirmed: 'Confirm that the build plate is clear before starting.',
      plate_occupied: 'The build plate is occupied. Remove the print and confirm the plate is clear.',
      usb_stick_missing: 'No USB stick is inserted in the printer.',
      usb_stick_unknown: 'The bridge cannot verify whether a USB stick is inserted in the printer.',
      printer_model_unknown_in_file: 'The file does not state which printer model it was sliced for.',
      printer_model_unknown_on_printer: 'The bridge does not know the printer model yet.',
      printer_model_mismatch: (expected: string, actual: string) =>
        `This file was sliced for ${expected}, but the printer is ${actual}.`,
      nozzle_unknown_in_file: 'The file does not state a nozzle diameter.',
      nozzle_unknown_on_printer: 'The bridge does not know the nozzle diameter installed on the printer.',
      nozzle_mismatch: (expected: string, actual: string) =>
        `This file requires a ${expected} mm nozzle, but the printer has ${actual} mm.`,
      nozzle_flow_unknown_in_file:
        'The file does not say whether it is sliced for a standard or a high-flow nozzle. Slice it again.',
      nozzle_flow_unknown_on_printer:
        'The bridge cannot tell whether the nozzle in the printer is a standard or a high-flow one.',
      nozzle_flow_mismatch: (fileHighFlow: boolean, printerHighFlow: boolean) =>
        `This file is sliced for a ${fileHighFlow ? 'high-flow' : 'standard'} nozzle, but the printer has a ${printerHighFlow ? 'high-flow' : 'standard'} one. Slice it again for the nozzle in the printer.`,
      bed_plate_type_unset: 'No build plate type is set on the printer yet. Set which plate is on the bed.',
      file_plate_type_unknown: 'The file does not state which build plate type it was sliced for.',
      plate_type_mismatch: (expected: string, actual: string) =>
        `This file requires plate ${expected}, but ${actual} is set on the bed.`,
      no_filaments_in_file: 'The file declares no used filaments for this plate.',
      filament_no_matching_material: (filamentId: string, material: string) =>
        `Filament ${filamentId} needs ${material}, but no loaded slot holds ${material}.`,
      filament_ambiguous: (filamentId: string, material: string) =>
        `Filament ${filamentId} (${material}) matches more than one slot. Choose a slot by hand.`,
      filament_material_mismatch: (filamentId: string, expected: string, actual: string) =>
        `Filament ${filamentId} needs ${expected}, but the chosen slot holds ${actual}.`,
      filament_target_empty: (filamentId: string) =>
        `The chosen slot for filament ${filamentId} has no spool loaded.`,
      ams_reading: (filamentId: string) =>
        `The AMS is still reading a spool, so filament ${filamentId} cannot be matched yet. Try again in a moment.`,
      spool_not_loaded: (spool: string, substitute: boolean) =>
        `${spool} is in no slot. Load it and assign it to the slot (the AMS recognises linked Bambu spools itself), or ${substitute ? 'take one of the same kind that is loaded' : 'slice the model again'}.`,
      /** `toRead`: the places that can be read again, the slots of the AMS. */
      spool_in_two_slots: (spool: string, places: string, toRead: string) =>
        `${spool} is reported in more than one place: ${places}. Read ${toRead} again in the AMS.`,
      /** `other`: the number of the filament, or several with commas. */
      spool_slot_taken: (spool: string, place: string, other: string) =>
        `${spool} is ${place}, but that is set for filament ${other}. Put it into another slot, or slice the model again.`,
      spool_slot_unverified: (spool: string, place: string) =>
        `It is not certain that ${spool} is ${place}: the AMS has not read the slot since it was empty. Read it again.`,
      external_spool_multi_filament: 'The external spool can only be used for single-filament prints.',
    },
    warnings: {
      color_mismatch: (filamentId: string, expected: string, actual: string) =>
        `Filament ${filamentId} asks for ${expected}, but the chosen slot has ${actual}, a clearly different colour.`,
      color_unknown: (filamentId: string, expected: string) =>
        `Filament ${filamentId} asks for ${expected}, but the colour of the chosen slot is unknown.`,
      low_filament: (required: string, remaining: string) =>
        `This print needs about ${required} g, but only ${remaining} g remain on the spool.`,
      low_filament_tight: (required: string, remaining: string) =>
        `This print needs about ${required} g and ${remaining} g remain on the spool: that will be tight (20 g or less to spare).`,
      external_spool_unverified:
        'The external spool holder has no sensor. Make sure the spool is loaded before starting.',
      external_spool_loaded:
        'A spool is loaded from the external holder, but this print uses the AMS. Unload it before starting.',
      override_filament_not_used: (filamentId: string) =>
        `Filament ${filamentId} is not used on this plate. The slot chosen for it is ignored.`,
      spool_color_mismatch: (slot: string, spoolColor: string, slotColor: string) =>
        `The spool assigned to ${slot} is ${spoolColor}, but the slot reports ${slotColor}, and the printer goes by the slot. It was likely put in during a print, which does not set the slot: check the spool, and assign it again while no print runs.`,
      other_spool_in_slot: (filamentId: string, chosen: string, place: string, there: string) =>
        `Filament ${filamentId}: ${there} is ${place} (set by hand), not ${chosen}.`,
      /** The slot in a text above: `slot A2`, or the external holder. */
      amsSlot: (label: string) => `slot ${label}`,
      externalHolder: 'the external holder',
    },
    /** Warnings of the start itself, kept on the job beside those of its pre-flight (AP-33 step 3). */
    startWarnings: {
      k_profile_not_selected: (slot: string) =>
        `The K profile of ${slot} could not be checked or selected again before the start: the printer may print this filament with its default K value.`,
      /** The slot in the text above: `slot A2`, or the external holder. */
      amsSlot: (label: string) => `slot ${label}`,
      externalSpool: 'the external spool',
    },
  },
  slicer: {
    invalidMultipart: 'The multipart upload could not be read.',
    tooManyFiles: 'Send one .gcode.3mf file per upload.',
  },
  slicing: {
    off: 'This bridge has no slicer set up (SLICER_ENABLED).',
    notFound: 'There is no such slicing.',
    noPreview: 'This slicing has no preview.',
    busy: 'Another model is being sliced right now. Wait until it is done, or cancel it.',
    busyAhead:
      'Another model is being sliced right now. Wait until it is done, or cancel it. If you start within two minutes after that, yours goes before the slicings that wait.',
    noMachinePreset: (diameter: string, highFlow: boolean) =>
      `The server has no printer preset for the P2S with the ${diameter} mm ${highFlow ? 'high-flow ' : ''}nozzle, so nothing can be sliced for it.`,
    nozzleUnknown:
      'The bridge does not know which nozzle is in the printer. Switch the printer on and wait until it reports its nozzle: the model is sliced for it.',
    nozzleKindUnknown: (diameter: string) =>
      `The printer reports a ${diameter} mm nozzle of a kind the bridge cannot read, so it does not know whether it is a standard or a high-flow one. Nothing can be sliced for it.`,
    profileWrongNozzle: (diameter: string) =>
      `This profile is not for the nozzle in the printer (${diameter} mm). Choose one of the profiles listed for it.`,
    unknownProfile:
      'This profile does not exist any more, or it does not fit the printer. Choose another one.',
    plateTypeUnknown:
      'The bridge does not know which plate lies on the bed. Set the plate first: the model is sliced for it.',
    slotUnknown:
      'The bridge does not know this slot. Switch the printer on and wait until it reports its slots.',
    slotEmpty: 'There is no spool in this slot. Choose a slot with a spool.',
    slotMaterialUnknown:
      'The bridge does not know which material is in this slot. Assign a spool to it, or set the filament at the printer.',
    notCancellable: 'This slicing has ended already, so there is nothing to cancel.',
    importing:
      'The model is sliced already and the job is being created. It cannot be cancelled any more: delete the job instead.',
    stopping: 'The bridge is stopping.',
    externalOneColour: 'The external spool holder can only be used for a print in one colour.',
    /** Why a slicing failed, by the code the API names (`error.code`). */
    failures: {
      app_unreachable:
        'The bridge could not fetch the model from the app: the app cannot be reached, or it does not accept the token of the bridge.',
      model_not_found:
        'The app has no such model file for this request – or it is too old to hand model files to the bridge.',
      model_not_stl:
        'Only STL files and 3MF projects of Bambu Studio or OrcaSlicer can be sliced on the server. Slice other files in OrcaSlicer on the desktop.',
      model_too_large: (maxMb: string) =>
        `The model file is larger than ${maxMb} MB, or all the models of this print together are. Slice it in OrcaSlicer on the desktop.`,
      model_invalid: 'The model file is not a readable STL.',
      profile_missing: 'A preset this slicing needs is no longer on the server. Choose the profile again.',
      job_refused:
        'The slicer on the server refused this job before it began: a preset it needs is missing, or the bridge asked for something it does not take.',
      preset_invalid:
        'OrcaSlicer could not load a preset: the profile, the printer preset or the filament preset of the spool. A filament preset comes from the filament type in the app (its OrcaSlicer preset name).',
      settings_refused: 'OrcaSlicer refused these settings.',
      filament_plate_mismatch:
        'This filament is not meant for the plate on the bed. Put another plate on the bed, or choose another spool.',
      does_not_fit:
        'The model does not fit on the plate as it is turned: nothing of it could be sliced, or it reaches over the edge.',
      /** `fit` of `asked` copies; `null` when it is not known how many. */
      copies_do_not_fit: (fit: string | null, asked: string) =>
        fit === null
          ? 'That many copies do not fit on the plate. Choose fewer.'
          : `Only ${fit} of ${asked} copies ${fit === '1' ? 'fits' : 'fit'} on the plate as the model is turned. Choose ${fit === '1' ? 'one copy' : `at most ${fit}`}.`,
      /** `fit` of `asked` pieces of several models. */
      pieces_do_not_fit: (fit: string, asked: string) =>
        `Only ${fit} of the ${asked} pieces ${fit === '1' ? 'fits' : 'fit'} on the plate together. Choose fewer, or slice the models in several prints.`,
      too_complex:
        'The model is too large or too detailed for the server: it ran out of memory or time. Slice it in OrcaSlicer on the desktop.',
      timeout: 'Slicing took too long and was stopped.',
      slicer_busy: 'The slicer on the server is busy with another model. Try again in a moment.',
      slicer_unavailable: 'The server could not start the slicer. Its log has the details.',
      slicing_failed: 'OrcaSlicer could not slice this model.',
      result_invalid: 'The slicer finished, but its result could not be read.',
      interrupted:
        'This slicing was interrupted: the bridge was restarted, or the slicer was stopped on the server. Start it again.',
      internal: 'Something went wrong in the bridge. Its log has the details.',
      already_released:
        'The earlier result of this model was released for printing meanwhile, so it was not sliced again. Ask the admin.',
      sliced_by_admin:
        'An admin has already sliced this model, so there is nothing left for you to do. If you want it sliced differently, ask the admin.',
      spool_unknown:
        'The chosen spool is not in the inventory any more, or it names no material. Choose another one.',
      profile_unknown: 'This profile is not on the server any more. Choose the profile again.',
      profile_wrong_nozzle:
        'This profile is for another nozzle than the one in the printer now. Choose the profile again.',
      nozzle_unknown:
        'The printer has not said yet which nozzle is in it, so nothing can be sliced now. Try again later.',
      no_machine_preset: 'The server has no printer preset for the nozzle in the printer. Ask the admin.',
      plate_unknown: 'No plate type is set at the printer, so nothing can be sliced now. Ask the admin.',
      queue_full: 'Too many models are waiting for the slicer. Try again in a few minutes.',
      project_invalid: 'This file is not a readable 3MF project of Bambu Studio or OrcaSlicer.',
      project_unsupported:
        'This 3MF project holds something the server cannot slice as you asked. Slice it in OrcaSlicer on the desktop.',
      project_sliced:
        'This file is sliced already, for one printer and one filament. Ask the admin to upload it to the queue, or choose the unsliced project.',
      project_too_large:
        'This 3MF project is too large for the server once unpacked. Slice it in OrcaSlicer on the desktop.',
      plate_missing: 'This project has several plates. Choose the one to slice.',
      plate_unknown_in_project: 'This project has no such plate, or nothing lies on it. Choose another one.',
      colours_missing:
        'Not every colour of this plate has a filament. Choose one for each, or print it in one colour.',
      materials_mixed: 'All filaments of a print have to be of the same material.',
      too_many_filaments:
        'This print has more filaments than the AMS has slots. Give several colours the same filament.',
      /** `colours`: the project's numbers of those that left nothing in the result, when it is that. */
      colours_lost: (colours: string | null) =>
        colours === null
          ? 'The sliced result does not use exactly the filaments you chose, so it was not queued: a colour would have been printed in another one. Choose the colours again, or print it in one colour.'
          : `Colour ${colours} of the project left nothing in the sliced result, so it was not queued. The painted spot is too small to print, or the part is hidden inside another one. Choose the same filament for it as for the colour next to it.`,
    },
    /** What a finished slicing has to say, by the code the API names (`warnings[].code`). */
    warnings: {
      filament_preset_fallback: (preset: string, used: string) =>
        `OrcaSlicer has no filament preset “${preset}” for this nozzle, or could not load it, so the model was sliced with “${used}”. Check the OrcaSlicer preset name of this filament type in the app.`,
      filament_preset_unverified: (preset: string) =>
        `The filament preset “${preset}” does not say which nozzle it is for, so it may be meant for another one. Check the result before printing, or name a preset for this nozzle on the filament type in the app.`,
      slicer_warning: (text: string) => `OrcaSlicer warns: ${text}`,
      no_preview: 'The preview of the result could not be built. The job itself is not affected.',
      objects_set_down:
        'An object of this project did not stand on the bed: it floated above it or reached below it. It was set onto the bed. Check the preview before printing.',
      objects_arranged:
        'The objects lie differently than in the project: the arrangement of its author does not fit the bed, or left no room for the prime tower.',
      replaced_job_kept: {
        released:
          'The earlier result was not replaced: its job has been released for printing meanwhile. The new job is in the queue beside it.',
        started:
          'The earlier result was not replaced: its job is on its way to the printer or printing. The new job is in the queue.',
        ended: 'The earlier result was not replaced: its job has ended. The new job is in the queue.',
        other_request:
          'The earlier result was not replaced: its job does not belong to this print request. The new job is in the queue beside it.',
        unknown: 'The earlier result was not replaced. The new job is in the queue beside it.',
      },
    },
  },
  nfc: {
    off: 'NFC is switched off on this bridge (NFC_ENABLED=false).',
    mockTagInvalid:
      'This mock tag cannot be made: an NTAG has a UID of 7 bytes, and its data must fit on it.',
    noReader: 'No NFC reader is connected to the bridge.',
    busy: 'Another tag is being written. Wait until it is done, or cancel it.',
    writeInProgress: 'The tag is being written right now; that cannot be cancelled. It takes a moment.',
    timedOut: 'No tag was held to the reader in time.',
    cancelled: 'The write request was cancelled.',
    invalidRecord: 'These OpenSpool values cannot be written onto a tag.',
    /** Why writing a tag failed, by the reason the API names (`nfc.<reason>`). */
    failures: {
      foreign:
        'This chip is not an NTAG sticker, for example the tag of an original Bambu spool. The bridge never writes onto it.',
      locked: 'This tag is locked. The bridge never writes onto a locked tag.',
      read_only: 'This tag is read-only.',
      not_formatted: 'This tag is not formatted for NDEF. Format it with a phone app first.',
      unsupported:
        'The bridge only writes NTAG213, NTAG215 and NTAG216 stickers; this tag has another layout.',
      too_small: 'The OpenSpool data does not fit on this tag. Use an NTAG215 or NTAG216.',
      unreadable: 'The tag could not be read. Place it flat on the reader and try again.',
      uid_mismatch: 'This is not the tag the request asked for.',
      tag_removed: 'The tag was taken off the reader before writing finished. Place it again and repeat.',
      verify_failed: 'The tag did not read back what was written. Try again.',
      io_error: 'Writing the tag failed. Place it flat on the reader and try again.',
      stopping: 'The bridge is stopping.',
    },
  },
  spools: {
    off: 'The bridge has no access to the app: APP_URL and APP_API_TOKEN are not both set.',
    unknownNfcUid: (uid: string) => `No spool in the app has the tag ${uid}.`,
    unknownTrayUuid: 'No spool in the app has this Bambu spool ID.',
    notFound: (id: number) => `There is no spool #${id} in the app.`,
    nfcUidTaken: (name: string, id: number) => `This tag already belongs to the spool “${name}” (#${id}).`,
    nfcUidTakenElsewhere: 'This tag already belongs to another spool in the app.',
    trayUuidTaken: (name: string, id: number) =>
      `This Bambu spool already belongs to the spool “${name}” (#${id}) in the app.`,
    trayUuidTakenElsewhere: 'This Bambu spool already belongs to another spool in the app.',
    alreadyLinked: (name: string) =>
      `The spool “${name}” already has another tag or Bambu spool ID. Confirm to replace it.`,
    bambuNoTag: (name: string) =>
      `“${name}” is an original Bambu spool: it has its own RFID tags and gets no NFC tag. Nothing was changed.`,
    conflict: 'The app refused the change because of a conflict with its data.',
    rejected: (reason: string) => `The app refused the values: ${reason}`,
    appOutdated:
      'The app is too old to link spools: it needs version 1.8.1 or newer. Update the app; nothing was changed.',
    /** Why a request to the app failed, by the code the status names. */
    failures: {
      network: 'The bridge cannot reach the app.',
      timeout: 'The app did not answer in time.',
      server_error: 'The app answered with an error. Try again later.',
      unauthorized:
        "The app does not accept the bridge's token (APP_API_TOKEN). Create a new one in the app under More > For scripts and AI agents.",
      forbidden: "The bridge's token (APP_API_TOKEN) belongs to someone who is not an admin of the app.",
      not_found: 'The app does not know the address the bridge asked for. Check APP_URL.',
      conflict: 'The app refused the change because of a conflict with its data.',
      rejected: 'The app refused the request.',
      invalid_response: "The app's answer could not be read. Check APP_URL.",
      aborted: 'The bridge is stopping.',
    },
  },
  /** The printer snapshot's named values in words (src/services/printer/snapshot.ts). */
  printer: {
    /** One per named stage (`PRINTER_STAGES` without `unknown`). */
    stages: {
      none: 'No print step',
      printing: 'Printing',
      auto_bed_leveling: 'Auto bed levelling',
      heatbed_preheating: 'Preheating the bed',
      sweeping_xy_mech_mode: 'Sweeping the X and Y axes',
      changing_filament: 'Changing filament',
      heating_hotend: 'Heating the nozzle',
      calibrating_extrusion: 'Calibrating the extrusion',
      identifying_build_plate_type: 'Identifying the build plate',
      homing_toolhead: 'Homing the toolhead',
      cleaning_nozzle_tip: 'Cleaning the nozzle tip',
      print_calibration_lines: 'Printing calibration lines',
      waiting_for_heatbed_temperature: 'Waiting for the bed temperature',
      purifying_chamber_air: 'Purifying the chamber air',
    },
    unknownStage: (code: number) => `Unknown stage (${code})`,
    /** One per phase (`PRINTER_PHASES`). */
    phases: {
      idle: 'Idle',
      preparing: 'Preparing',
      printing: 'Printing',
      changing_filament: 'Changing filament',
      paused: 'Paused',
      finishing: 'Almost done',
      unknown: 'Unknown',
    },
    airductModes: {
      cooling: 'Cooling',
      heating: 'Heating',
    },
    unknownAirductMode: (code: number) => `Unknown mode (${code})`,
  },
  /**
   * Our own texts of printer codes confirmed on the P2S, used when the HMS catalogue (src/services/hms/) has none for
   * them. Keys: the `print_error` code as 8 hex digits (`XXXX-XXXX` without the dash). Our own wording: no sentence
   * here may equal one of Bambu Lab's (checked against its lists, en and de, on 2026-12-18).
   */
  hms: {
    printErrors: {
      '0300400C': 'The print was stopped before it was finished.',
      '05008051': 'The build plate on the bed is not the one the file was sliced for.',
      '05008062': 'The printer could not read the marker of the build plate.',
    },
  },
  plug: {
    /** 503, `plug.not_configured`. */
    notConfigured: 'This bridge has no smart plug set up.',
    /** 503, `plug.broker_unreachable`. */
    brokerUnreachable:
      'The bridge cannot reach the MQTT broker that the smart plug is switched through. Try again in a moment.',
    /** 503, `plug.unavailable`. */
    unavailable:
      'The smart plug cannot be reached right now: the MQTT bridge that owns it is offline or does not reach it.',
    /** The hints about an off (`switch.off_warnings`), shown under the button; never a lock. */
    offPrinting: 'The printer is printing – switching off ends the print.',
    offJobActive: 'A job of the queue is being sent, started or printed – switching off ends it.',
    offHot: 'The nozzle or the bed is still hot.',
    offPowerHigh: 'The printer draws a lot of power – it may be heating or printing.',
    offUnverified:
      'The printer is out of sight and the plug reports no current power: what it does now is not known.',
    /** 409 `plug.off_updating`: an off during a firmware update is refused, except the emergency stop. */
    offUpdating:
      'The printer is installing a firmware update – switching off now could damage it. Wait until the update is finished; only in an emergency, hold the emergency stop for 10 s.',
    /** 409 `plug.off_needs_emergency`: an off while the printer may be printing needs the emergency stop. */
    offNeedsEmergency:
      'The printer may be printing: switching off is an emergency stop – hold the button for 10 s.',
  },
  history: {
    off: 'The print history is not available on this bridge.',
  },
  runout: {
    over: "This question is not open any more. The spool's weight can be changed in the inventory.",
    slotEmpty: (slot: string) => `Slot ${slot} is empty. Push in a spool first, then resume.`,
  },
  outbox: {
    off: 'The outbox to the app is not available on this bridge.',
    unknownEntry: (id: string) => `There is no outbox entry ${id}.`,
    /** Why an entry cannot be sent again: only a parked one can. */
    notParked: {
      pending: 'This entry waits for its delivery already.',
      delivered: 'The app took this entry already.',
      expired: 'The time to live of this entry has run out; it is not sent any more.',
    },
    /** Why an entry cannot be dropped: only a parked one can (`DELETE /api/outbox/{id}`). */
    notDroppable: {
      pending: 'This entry waits for its delivery; only an entry the app refused (parked) can be dropped.',
      delivered: 'The app took this entry already; there is nothing to drop.',
      expired: 'The time to live of this entry has run out; it is deleted on its own later.',
    },
    /** Why the gate is closed: nothing is delivered, nothing is lost. */
    gate: {
      no_endpoints:
        'The app does not offer the channel for the bridge (an app from before contract 1, or APP_URL points elsewhere). Events and bookings wait; while any wait, the bridge asks again every hour.',
      contract:
        "The app does not speak the bridge's contract 1. Events and bookings wait; while any wait, the bridge asks again every hour.",
      invalid_answer:
        "The app's answer to the bridge's hello could not be read. Events and bookings wait; while any wait, the bridge asks again every hour.",
      unauthorized:
        "The app does not accept the bridge's token (APP_API_TOKEN). Events and bookings wait; while any wait, the bridge asks again after 15 minutes.",
      forbidden:
        "The app does not let the bridge's token use the channel. Events and bookings wait; while any wait, the bridge asks again after 15 minutes.",
      unreachable:
        'The bridge cannot reach the app right now. Events and bookings wait and go once it answers.',
    },
  },
  /** Texts for the schemas' own zod messages, by key. */
  validation: {
    nfcUid: 'Must be a UID of 4, 7 or 10 bytes in hex.',
    openSpoolType: 'Must be 1 to 20 letters, digits, spaces, + or -.',
    openSpoolColor: 'Must be a colour as RRGGBB in hex.',
    openSpoolBrand: 'Must be 1 to 40 printable ASCII characters.',
    openSpoolTemperatures: 'The lowest temperature must not be above the highest.',
    trayUuid: 'Must be a Bambu spool ID of 32 hex digits, not all zeros.',
    trayInfoIdx: 'Must be a filament ID of 2 to 16 letters and digits, such as GFA00.',
    spoolColor: 'Must be a colour as RRGGBB or #RRGGBB in hex.',
    spoolIdentifier: 'Give the tag UID (nfc_uid) or the Bambu spool ID (bambu_tray_uuid).',
    spoolTemperatures: 'The lowest temperature must not be above the highest.',
    gcodeLine: 'Must be one line of printable ASCII characters, without line breaks.',
    gcodeConfirm: 'Must be true: ask the person before a G-code line is sent.',
    fanSteps: 'Must be a multiple of 10: the printer sets its fans in steps of 10 %.',
    preflightFingerprintRequired:
      "Required: the job's preflight_fingerprint as it was shown. An app or panel that does not send it is out of date: reload it.",
    slicingId: 'Must be the id of a slicing, as the bridge gave it.',
  },
};

export type ApiMessages = typeof en;
