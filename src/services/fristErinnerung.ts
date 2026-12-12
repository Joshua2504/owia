// Erinnerungsmail an Nutzer mit Entwürfen, deren kurze Annahmefrist bald
// abläuft (Frankfurt: 30 Tage, config/cities.ts fristTage). Bei drei Monaten
// Verjährung reicht der Countdown in der Liste; 30 Tage verstreichen dagegen
// schnell – im Dezember 2026 waren 62 von 107 Frankfurter Entwürfen zu alt.
//
// Ablauf: server.ts ruft fristErinnerungenEinreihen() stündlich auf. Fällig ist
// ein Entwurf, sobald höchstens ERINNERN_RESTTAGE bleiben (Frankfurt: ab Tag 20).
// Je Nutzer eine Mail mit allen fälligen Entwürfen; frist_erinnert_at wird VOR
// dem Einreihen gesetzt, so erinnert jeder Entwurf höchstens einmal (auch bei
// parallelen Läufen nach einem Neustart). Der Mail-Job lädt frisch und lässt
// inzwischen eingereichte oder abgelaufene Entwürfe weg.
import mysql from 'mysql2/promise'
import { pool } from '../db/connection'
import { enqueueJob, registerJob } from './jobs'
import { verjaehrung } from './verjaehrung'
import { MailService } from './mail'

/** Erinnern, sobald höchstens so viele Tage der Annahmefrist bleiben. */
export const ERINNERN_RESTTAGE = 10

/** Mails nur tagsüber (Berliner Zeit) – nachts fällige warten bis 8 Uhr. */
function tagsueber(now: Date): boolean {
  // formatToParts: format() liefert in de-DE „12 Uhr" statt einer Zahl.
  const h = Number(new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: 'numeric', hourCycle: 'h23' })
    .formatToParts(now).find((p) => p.type === 'hour')?.value)
  return h >= 8 && h < 20
}

/** Fällig: offener Entwurf mit Annahmefrist in Tagen, noch nicht abgelaufen,
 *  höchstens ERINNERN_RESTTAGE übrig. */
export function erinnerungFaellig(r: Record<string, unknown>, now = new Date()): boolean {
  const vj = verjaehrung(r, now)
  return !!vj.tage && !vj.verjaehrt && vj.restTage !== null && vj.restTage <= ERINNERN_RESTTAGE
}

async function offeneEntwuerfe(ids?: number[]): Promise<mysql.RowDataPacket[]> {
  // Vorfilter per SQL (keine Frist ist länger als die Verjährung von drei
  // Monaten), die genaue Frist rechnet verjaehrung() je Stadt.
  const [rows] = await pool.execute<mysql.RowDataPacket[]>(
    `SELECT r.id, r.user_id, r.aktenzeichen, r.city, r.tatort, r.kennzeichen, r.kennzeichen_land,
            r.tattag, r.tattag_bis, r.verstoss_art
       FROM reports r JOIN users u ON u.id = r.user_id
      WHERE r.status = 'entwurf' AND r.versand_status IS NULL AND u.anonymized_at IS NULL
        AND r.tattag >= CURDATE() - INTERVAL 100 DAY` +
      (ids ? ` AND r.id IN (${ids.map(() => '?').join(',') || 'NULL'})` : ' AND r.frist_erinnert_at IS NULL') +
      ' ORDER BY r.tattag, r.id',
    ids ?? []
  )
  return rows
}

/** Fällige Erinnerungen markieren und je Nutzer einen Mail-Job einreihen.
 *  Liefert die Zahl der Nutzer. */
export async function fristErinnerungenEinreihen(now = new Date()): Promise<number> {
  if (!tagsueber(now)) return 0
  const byUser = new Map<number, number[]>()
  for (const r of await offeneEntwuerfe()) {
    if (!erinnerungFaellig(r, now)) continue
    const [res] = await pool.execute<mysql.ResultSetHeader>(
      'UPDATE reports SET frist_erinnert_at = NOW() WHERE id = ? AND frist_erinnert_at IS NULL',
      [r.id]
    )
    if (res.affectedRows) byUser.set(r.user_id, [...(byUser.get(r.user_id) || []), Number(r.id)])
  }
  for (const [userId, reportIds] of byUser) {
    await enqueueJob('mail.frist-erinnerung', { userId, reportIds })
  }
  return byUser.size
}

registerJob('mail.frist-erinnerung', async ({ userId, reportIds }) => {
  const [users] = await pool.execute<mysql.RowDataPacket[]>(
    'SELECT id, email, vorname FROM users WHERE id = ? AND anonymized_at IS NULL',
    [userId]
  )
  if (!users[0]) return
  const ids = (Array.isArray(reportIds) ? reportIds : []).map(Number).filter(Number.isInteger)
  const reports = (await offeneEntwuerfe(ids))
    .filter((r) => r.user_id === Number(userId))
    .map((r) => ({ ...r, vj: verjaehrung(r) }))
    .filter((r) => !r.vj.verjaehrt)
  if (reports.length) await MailService.sendFristErinnerung(users[0], reports)
})
