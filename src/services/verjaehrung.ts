/** Verfolgungsverjährung von Verkehrsordnungswidrigkeiten: drei Monate ab der
 *  Tat (§ 26 Abs. 3 StVG), solange noch kein Bußgeldbescheid ergangen ist.
 *  Eine verjährte Anzeige kann das Ordnungsamt nicht mehr ahnden – sie wird
 *  deshalb nicht mehr eingereicht. Maßgeblich ist das Ende der Tat (tattag_bis
 *  bei Tatzeiträumen über Mitternacht, sonst tattag). */

const FRIST_MONATE = 3

import { CITIES, isCityId } from '../config/cities'
import { detectCityByLabel } from './districts'

/** Stadt der Anzeige für die Frist: aus der PLZ des Tatorts (die city-Spalte
 *  von Entwürfen steht oft noch auf dem Standard „frankfurt", z. B. bei Hamburg
 *  oder Mainz); ohne PLZ die gespeicherte Stadt. null = keine Sonderfrist. */
function fristStadt(r: TatDaten): string | null {
  const det = detectCityByLabel(typeof r.tatort === 'string' ? r.tatort : null)
  if (det.status === 'unlocked') return det.city.id
  if (det.status === 'locked') return null
  return typeof r.city === 'string' ? r.city : null
}

/** Frist für die Stadt der Anzeige: Verjährung (3 Monate) oder die kürzere
 *  Annahmefrist der Stadt (Wiesbaden/Hanau-Portal: 2 Monate). */
export function fristMonate(city: unknown): number {
  const c = isCityId(city) ? CITIES[city] : undefined
  return c?.fristMonate && c.fristMonate < FRIST_MONATE ? c.fristMonate : FRIST_MONATE
}

/** Annahmefrist der Stadt in Tagen (Frankfurt-Portal: 30), sonst null. */
export function fristTage(city: unknown): number | null {
  const c = isCityId(city) ? CITIES[city] : undefined
  return c?.fristTage || null
}

/** Erster Tag, an dem eine Tat vom Tag `tat` für die Stadt zu alt ist. */
export function fristEnde(tat: Date, city: unknown): Date {
  const tage = fristTage(city)
  if (tage) return new Date(tat.getFullYear(), tat.getMonth(), tat.getDate() + tage)
  const ab = new Date(tat.getFullYear(), tat.getMonth() + fristMonate(city), tat.getDate())
  // Fehlt der entsprechende Tag (30.11. + 3 Monate), endet die Frist mit dem
  // Monatsletzten (§ 188 Abs. 3 BGB) – verjährt also ab dem 1. des Folgemonats.
  if (ab.getDate() !== tat.getDate()) ab.setDate(1)
  return ab
}

/** Annahmefrist als Text („30 Tage", „zwei Monate"). */
function fristText(city: unknown): string {
  const tage = fristTage(city)
  if (tage) return `${tage} Tage`
  const m = fristMonate(city)
  return m === 2 ? 'zwei Monate' : `${m} Monate`
}

/** Portal-Prüfung: Tattag (Beginn – danach fragt das Formular) außerhalb der
 *  Annahmefrist der Stadt? Meldung für die Prüfliste, sonst null. */
export function annahmeFristProblem(r: TatDaten, city: unknown, stadt: string, now = new Date()): string | null {
  if (!fristTage(city) && fristMonate(city) >= FRIST_MONATE) return null
  const tat = toDay(r.tattag as DateLike)
  if (!tat) return null
  return berlinTag(now) >= fristEnde(tat, city) ? `${stadt} nimmt nur Taten der letzten ${fristText(city)} an.` : null
}
/** Ab so vielen Resttagen wird vor der nahenden Verjährung gewarnt. Bei
 *  Fristen in Tagen (Frankfurt: 30) schon nach dem ersten Drittel – 14 Tage
 *  vorher wäre erst ab Tag 16, das war zu spät (12/2026). */
const WARN_TAGE = 14
export function warnTage(city: unknown): number {
  const tage = fristTage(city)
  return tage ? Math.round(tage * 2 / 3) : WARN_TAGE
}

type DateLike = Date | string | null | undefined
// Bewusst lose: DB-Zeilen (RowDataPacket) und View-Objekte gehen direkt hinein.
type TatDaten = { tattag?: unknown; tattag_bis?: unknown; [k: string]: unknown }

/** Kalendertag als lokales Datum (00:00). mysql2 liefert DATE-Spalten als Date
 *  in Server-Zeitzone; Strings im Format YYYY-MM-DD kommen aus Formularen. */
function toDay(d: DateLike): Date | null {
  if (!d) return null
  if (d instanceof Date) return isNaN(d.getTime()) ? null : new Date(d.getFullYear(), d.getMonth(), d.getDate())
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d))
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null
}

/** „Heute" als Kalendertag in Berlin (00:00 lokal, wie toDay). Der Container
 *  läuft in UTC: zwischen 0 und 2 Uhr Berlin (1–2 Uhr in der Sommerzeit-Lücke)
 *  wäre `now.getDate()` noch der Vortag und die Resttage um 1 zu hoch. Aus den
 *  Berliner Datumsteilen wird derselbe Typ gebaut wie bei `ab` (Date(y, m, d)),
 *  die Differenz ist damit auch über eine Zeitumstellung hinweg ganzzahlig
 *  (Math.round unten fängt die ±1 h ab). */
function berlinTag(now: Date): Date {
  const [y, m, d] = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin' })
    .format(now).split('-').map(Number)
  return new Date(y, m - 1, d)
}

/** Erster Tag, an dem die Tat verjährt ist: Die Frist endet mit Ablauf des
 *  Vortags des kalendermäßig entsprechenden Tags (Tat 6.7. → verjährt ab 6.10.). */
export function verjaehrtAb(r: TatDaten): Date | null {
  const tat = toDay(r.tattag_bis as DateLike) || toDay(r.tattag as DateLike)
  if (!tat) return null
  return fristEnde(tat, fristStadt(r))
}

export type VerjaehrungStatus = {
  verjaehrt: boolean; bald: boolean; ab: Date | null; restTage: number | null
  /** 2 = Annahmefrist der Stadt, 3 = Verjährung; tage = Annahmefrist in Tagen
   *  (hat Vorrang); annahme = kürzere Frist der Stadt statt Verjährung; text für Hinweise. */
  monate: number; tage: number | null; annahme: boolean; text: string
  /** Ab so vielen Resttagen gilt bald (Hinweise, report-form.js). */
  warnTage: number
}

export function verjaehrung(r: TatDaten, now = new Date()): VerjaehrungStatus {
  const ab = verjaehrtAb(r)
  const stadt = fristStadt(r)
  const monate = fristMonate(stadt)
  const tage = fristTage(stadt)
  const annahme = !!tage || monate < FRIST_MONATE
  const warn = warnTage(stadt)
  const text = annahme
    ? `Die Tat ist zu alt – ${(isCityId(stadt) && CITIES[stadt].name) || 'die Stadt'} nimmt nur Taten der letzten ${fristText(stadt)} an.`
    : 'Die Tat liegt mehr als drei Monate zurück und ist verjährt.'
  if (!ab) return { verjaehrt: false, bald: false, ab: null, restTage: null, monate, tage, annahme, text, warnTage: warn }
  const heute = berlinTag(now)
  const restTage = Math.round((ab.getTime() - heute.getTime()) / 86_400_000)
  return { verjaehrt: restTage <= 0, bald: restTage > 0 && restTage <= warn, ab, restTage, monate, tage, annahme, text, warnTage: warn }
}

export function isVerjaehrt(r: TatDaten): boolean {
  return verjaehrung(r).verjaehrt
}
