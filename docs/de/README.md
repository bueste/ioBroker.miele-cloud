<img src="../../admin/miele-cloud.svg" alt="Logo" width="150">

# ioBroker.miele-cloud

Verbindet [Miele@home-Geräte](https://www.miele.ch) über die offizielle
[Miele 3rd Party API](https://developer.miele.com) mit ioBroker: Status, Temperaturen, Türen, Programme und
Fernsteuerung.

## Eigenschaften

- Miele meldet Änderungen selbst (Ereignisstrom), es wird nichts abgefragt
- Anmeldung im Browser. Der Adapter sieht und speichert das Miele-Passwort nie
- Die Anmeldung bleibt über Neustarts erhalten, das Zugangstoken wird automatisch erneuert
- Jeder Verbindungsunterbruch steht mit Ursache und Dauer im Log
- Es entstehen nur die Datenpunkte und Befehle, die ein Gerät wirklich anbietet

## Voraussetzungen

- Node.js 22 oder neuer, js-controller ab 6.0.11, admin ab 7.6.20
- Miele-Konto mit den in der Miele-App verbundenen Geräten
- Eigene Anwendung auf [developer.miele.com](https://developer.miele.com) (Client-ID und Client-Secret)

## Einrichtung

1. Instanz anlegen, Client-ID, Client-Secret und das Land des Miele-Kontos eintragen, speichern.
2. **Miele-Anmeldung öffnen** drücken und auf der Miele-Seite anmelden. Die gewünschten Geräte freigeben.
3. Der Browser wird danach zur Weiterleitungsadresse geschickt. Weil dort nichts antwortet, ist eine
   Fehlerseite normal.
4. Die vollständige Adresse aus der Adresszeile kopieren, bei **Adresse nach der Anmeldung** einfügen und
   **Anmeldung abschliessen** drücken.

Die Weiterleitungsadresse (Standard `http://localhost`) muss zur Miele-Anwendung passen. Lehnt Miele sie ab, die
bei der Anwendung hinterlegte Adresse eintragen.

## Datenpunkte

Pro Gerät ein Eintrag mit dem Namen aus der Miele-App.

| Kanal | Inhalt |
|---|---|
| `info` | Name, Typ, Modell, Seriennummer, Modul, Firmware, `reachable` |
| `status` | `code`, `text`, `working`, Fernsteuerung, Licht, Lüfterstufe, Schleuderzahl, Trockenstufe, Akku |
| `signals` | `door` (Tür), `failure` (Störung), `info` (Hinweis) |
| `program` | `id`, `name`, `type`, `typeText`, `phase`, `phaseText` (nicht bei Kühl-, Gefrier- und Weingeräten) |
| `time` | `remaining`, `elapsed`, `startIn` (Minuten), `estimatedEnd` |
| `temperature` | `zone1`…, `targetZone1`…, `coreZone1`…, `coreTargetZone1`… |
| `consumption` | Wasser, Energie und Prognosen |
| `plates` | Kochzonen |
| `control` | schreibbare Datenpunkte |

`info.connection` der Instanz ist `true`, solange der Ereignisstrom offen ist.

## Steuern

Welche Befehle gehen, hängt vom Gerät und seinem Zustand ab. Oft muss am Gerät die Fernsteuerung oder
MobileStart aktiviert sein. `control.availableActions` zeigt, was Miele momentan annimmt,
`control.lastResult` das Ergebnis des letzten Befehls.

| Datenpunkt | Befehl |
|---|---|
| `start`, `stop`, `pause` | Taster |
| `power`, `light`, `ambientLight` | ein / aus |
| `superCooling`, `superFreezing` | ein / aus |
| `targetTemperatureZone1`… | °C, mit den Grenzen des Geräts |
| `ventilationStep`, `mode` | Zahl |
| `startTime` | Startvorwahl als `HH:MM` |
| `program` | startet ein Programm; die Liste erscheint, sobald das Gerät eingeschaltet ist |
| `name` | benennt das Gerät um |
| `command` | beliebige Aktion als JSON, z. B. `{"processAction": 1}` |
| `programRequest` | Programm mit Parametern als JSON, z. B. `{"programId": 6}` |

## Umstieg von mielecloudservice

| mielecloudservice | miele-cloud |
|---|---|
| `<Gerät>.temperatureZone-1` | `<Gerät>.temperature.zone1` |
| `<Gerät>.ACTIONS.targetTemperatureZone-1` | `<Gerät>.control.targetTemperatureZone1` |
| `<Gerät>.signalDoor` | `<Gerät>.signals.door` |
| `<Gerät>.Status`, `<Gerät>.Status_raw` | `<Gerät>.status.text`, `<Gerät>.status.code` |
| `<Gerät>.ACTIONS.SuperFreezing`, `...SuperCooling` | `<Gerät>.control.superFreezing`, `...superCooling` |
| `info.connection` | `info.connection` |

Beide Adapter nicht dauerhaft gleichzeitig mit derselben Miele-Anwendung betreiben, Miele begrenzt die Zahl der
Zugänge.

## Hinweis

Miele und Miele@home sind Marken der Miele & Cie. KG. Dieses Projekt ist kein Angebot von Miele. Das Miele-Logo wird mit Erlaubnis verwendet.
