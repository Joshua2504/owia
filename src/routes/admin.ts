// Admin-Prüfung: Nutzer reichen Anzeigen ein (status 'eingereicht'), ein Admin
// gibt sie hier frei (Versand ans Ordnungsamt per E-Mail, Nutzer optional in Kopie) oder
// lehnt sie mit Begründung ab (zurück in den Entwurf + Info-Mail an den Nutzer).
import { isVerjaehrt } from '../services/verjaehrung'
import { FastifyBaseLogger, FastifyInstance } from 'fastify'
import mysql from 'mysql2/promise'
import fs from 'fs/promises'
import path from 'path'
import { pool } from '../db/connection'
import { requireAdmin, viewData, setFlash, flashRedirect } from '../middleware/auth'
import { MailService } from '../services/mail'
import { dispatchReport, ReportPreparationError, freigabeErteilen, wartendeVersandJobsLoeschen } from '../services/reportDispatch'
import { replyAttachmentPath, repliesDir, sendReplyAttachment } from '../services/mailInbox'
import { resolveSendCity } from '../services/districts'
import { regeneratePdf, isProfileComplete, kennzeichenBestaetigt } from './reports'
import { deleteUser, UserDeleteError } from '../services/userDelete'
import { isAdminEmail } from '../config/admin'
import { enqueueJob, registerJob, recentJobs } from '../services/jobs'
import { usesPortal, enqueuePortalStart } from '../services/portalDispatch'
import { appUrl } from '../config/app'
import { loadUser } from '../services/users'
import { pdfPath, reportDir } from '../services/drafts'
import { getCity, hasPdfForm } from '../config/cities'
import { imageVersion } from '../services/images'
import { loadThumbnail } from '../services/intakeImageProcessing'
import { photoRoleMap } from '../services/portalFfm'
import { portalFuer } from '../services/portale'

/** Eingereichte/versendete Anzeige inkl. Nutzer laden (Admin-Sicht, nutzerübergreifend). */
async function loadReportWithUser(
  id: string
): Promise<{ report: mysql.RowDataPacket; user: mysql.RowDataPacket } | null> {
  const [rows] = await pool.execute<mysql.RowDataPacket[]>(
    'SELECT * FROM reports WHERE id = ?',
    [id]
  )
  const report = rows[0]
  if (!report) return null
  const user = await loadUser(report.user_id)
  if (!user) return null
  return { report, user }
}

/** Versand einer eingereichten, freigegebenen Anzeige: Prüfungen, PDF neu,
 *  Mail an das Ordnungsamt. Läuft als Job 'report.dispatch' (eingereiht von der
 *  Freigabe in /admin/anzeigen und vom „Einreichen & versenden" eines Admins,
 *  routes/reports/submit.ts). `freigabe` = Marke der Freigabe (freigabeErteilen). */
export async function approveAndDispatch(
  id: string,
  aktenzeichen: string,
  log: FastifyBaseLogger,
  freigabe: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const result = await dispatchReport(Number(id), async (messageId) => {
      const fresh = await loadReportWithUser(id)
      if (!fresh || !(await isProfileComplete(fresh.report.user_id))) {
        throw new ReportPreparationError('Das Nutzerprofil ist unvollständig. Bitte die Anzeige ablehnen und korrigieren lassen.')
      }
      if (isVerjaehrt(fresh.report)) {
        throw new ReportPreparationError('Die Tat ist verjährt (mehr als drei Monate her). Bitte die Anzeige ablehnen.')
      }
      // Erst die tatsächliche Versandstadt bestimmen (Tatort kann seit der
      // Einreichung einer anderen Stadt zugeordnet sein), dann entscheiden, ob
      // sie per Portal versendet – sonst ginge eine Portal-Anzeige per Mail raus
      // bzw. eine Mail-Anzeige würde mit Verweis auf /versand abgewiesen.
      const gate = resolveSendCity(fresh.report.tatort, fresh.report.city)
      if (!gate.ok) throw new ReportPreparationError(gate.message)
      // Portal-Städte laufen ausschließlich über /versand (routes/portal.ts).
      if (usesPortal({ city: gate.cityId })) {
        throw new ReportPreparationError('Diese Anzeige wird über das Online-Portal der Stadt versendet – bitte unter „Versand".')
      }
      await pool.execute('UPDATE reports SET city=? WHERE id=?', [gate.cityId, fresh.report.id])
      await regeneratePdf(fresh.report.id, fresh.report.user_id)
      const ready = await loadReportWithUser(id)
      if (!ready) throw new Error('Anzeige nicht mehr verfügbar.')
      return MailService.prepareReport(ready.report, ready.user, messageId)
    }, freigabe)
    if (result === 'sent') return { ok: true, message: `Anzeige ${aktenzeichen}: Versand abgeschlossen.` }
    return {
      ok: false,
      message: result === 'uncertain'
        ? 'Der Versand läuft oder sein Ergebnis ist unklar. Vor einem erneuten Versand muss der Mailserver geprüft werden.'
        : result === 'stale'
          ? 'Die Freigabe ist veraltet – die Anzeige wurde seitdem zurückgezogen oder neu eingereicht. Bitte erneut prüfen und freigeben.'
          : 'Die Anzeige wird bereits verarbeitet oder ist nicht mehr zur Freigabe verfügbar.',
    }
  } catch (err) {
    log.error({ err }, 'Freigabe/Versandabschluss fehlgeschlagen')
    return {
      ok: false,
      message: err instanceof ReportPreparationError ? err.message : 'Freigabe nicht abgeschlossen. Bitte den angezeigten Versandstatus prüfen; eine bereits verschickte Mail wird nicht automatisch erneut versendet.',
    }
  }
}

// Hintergrund-Jobs der Admin-Aktionen: Versand und Benachrichtigungen laufen
// nicht mehr im Request (services/jobs.ts). Mails werden mit frischen Daten
// erzeugt; Fehler landen in jobs.error und werden bis zu 3× wiederholt.
// Der Versand selbst nur einmal – dispatchReport sperrt über versand_status, ein
// unklares Ergebnis muss ein Mensch prüfen (docs/VERSANDBETRIEB.md).
//
// Ohne Freigabe-Marke im Payload (vor Migration 0050 eingereiht und dort nicht
// der aktuellen Fassung zuzuordnen) wird nichts versendet: Ob der Admin genau
// diesen Stand gesehen hat, lässt sich nicht mehr belegen.
registerJob('report.dispatch', async ({ reportId, aktenzeichen, freigabe }, log) => {
  if (!freigabe) {
    log.warn({ reportId }, 'Versand-Job ohne Freigabe-Marke verworfen – Anzeige bitte neu freigeben')
    throw new Error('Freigabe ohne Marke (vor dem Update eingereiht) – bitte die Anzeige erneut freigeben.')
  }
  const outcome = await approveAndDispatch(String(reportId), aktenzeichen, log, String(freigabe))
  if (!outcome.ok) throw new Error(outcome.message)
})

registerJob('mail.report-rejected', async ({ reportId, grund }) => {
  const loaded = await loadReportWithUser(String(reportId))
  if (loaded) await MailService.sendReportRejected(loaded.user, loaded.report, grund)
})

registerJob('mail.reply-notification', async ({ reportId }) => {
  const loaded = await loadReportWithUser(String(reportId))
  if (loaded) await MailService.sendReplyNotification(loaded.user, loaded.report)
})

// Ein Job pro Abonnent: einzelne Fehler blockieren die übrigen nicht und werden
// einzeln wiederholt.
registerJob('mail.newsletter', async ({ email, subject, text, unsubscribeUrl }) => {
  await MailService.sendNewsletterAnnouncement(email, subject, text, unsubscribeUrl)
})

// Spalten für die Admin-Detailansicht (partials/admin-anzeige.ejs): die ganze
// Anzeige plus alle Angaben des Erstatters – geprüft wird, was tatsächlich ans
// Amt geht. Nutzerspalten einzeln (users.id/created_at würden r.* überschreiben).
const ADMIN_REPORT_SELECT = `
  SELECT r.*,
         DATE_FORMAT(r.eingereicht_at, '%d.%m.%Y %H:%i') AS eingereicht_fmt,
         DATE_FORMAT(r.created_at, '%d.%m.%Y %H:%i') AS angelegt_fmt,
         u.email AS user_email, u.anrede, u.vorname, u.nachname, u.strasse, u.hausnummer,
         u.plz, u.ort, u.telefon, u.anonymized_at
    FROM reports r
    JOIN users u ON u.id = r.user_id`

/** Fotos mehrerer Anzeigen für die Admin-Ansicht, je Anzeige in Versandreihenfolge.
 *  Rolle (Übersicht/Fahrzeug) wie beim Portal-Upload (services/portalFfm.ts). */
async function loadAdminImages(reports: mysql.RowDataPacket[]): Promise<Record<number, Record<string, unknown>[]>> {
  const out: Record<number, Record<string, unknown>[]> = {}
  if (!reports.length) return out
  const ids = reports.map((r) => Number(r.id))
  const [rows] = await pool.execute<mysql.RowDataPacket[]>(
    `SELECT id, report_id, filename, original_filename, detected_plate, plate_confidence,
            gps_lat, gps_lon, auto_geschwaerzt, dritte_ok, geprueft_at, kennzeichen_keins,
            DATE_FORMAT(captured_at, '%d.%m.%Y %H:%i:%s') AS captured_fmt
       FROM report_images WHERE report_id IN (${ids.map(() => '?').join(',')})
      ORDER BY report_id, sort_order, id`,
    ids
  )
  const byReport: Record<number, mysql.RowDataPacket[]> = {}
  for (const i of rows) (byReport[i.report_id] ??= []).push(i)
  for (const r of reports) {
    r.kz_bestaetigt = kennzeichenBestaetigt(r)
    const imgs = byReport[r.id] || []
    const rollen = portalFuer(r.city) ? photoRoleMap(imgs) : null
    out[r.id] = imgs.map((i) => ({
      id: Number(i.id),
      v: imageVersion(i.filename),
      captured: i.captured_fmt || null,
      gps: i.gps_lat !== null && i.gps_lon !== null ? { lat: Number(i.gps_lat), lon: Number(i.gps_lon) } : null,
      detected: i.detected_plate || null,
      confidence: i.plate_confidence !== null ? Number(i.plate_confidence) : null,
      bearbeitet: !!i.original_filename && i.filename !== i.original_filename,
      autoGeschwaerzt: !!i.auto_geschwaerzt,
      geprueft: i.geprueft_at !== null,
      keinKennzeichen: !!i.kennzeichen_keins,
      rolle: rollen ? (rollen.get(i) ?? 'keine') : null,
    }))
  }
  return out
}

/** Empfänger/Versandweg für die Detailansicht. */
function versandInfo(r: mysql.RowDataPacket): { stadt: string; ordnungsamt: string; weg: string } {
  const city = getCity(r.city)
  const adapter = portalFuer(r.city)
  return {
    stadt: city.name,
    ordnungsamt: city.ordnungsamt,
    weg: adapter ? 'Online-Portal der Stadt (/versand)' : hasPdfForm(city) ? 'E-Mail mit PDF-Formular' : 'E-Mail mit Fotos und Karte (ohne Formular)',
  }
}

/** Bild einer beliebigen Anzeige (Admin) samt Verzeichnis laden. */
async function loadAdminImage(reportId: string, imageId: string) {
  const [rows] = await pool.execute<mysql.RowDataPacket[]>(
    `SELECT ri.filename, ri.mimetype, ri.original_filename, ri.original_mimetype, r.id AS report_id, r.user_id
       FROM report_images ri JOIN reports r ON r.id = ri.report_id
      WHERE ri.id = ? AND r.id = ?`,
    [imageId, reportId]
  )
  return rows[0]
}

export default async function adminRoutes(app: FastifyInstance) {
  app.get('/admin/anzeigen', { preHandler: requireAdmin }, async (request, reply) => {
    const [pending] = await pool.execute<mysql.RowDataPacket[]>(
      `${ADMIN_REPORT_SELECT}
        WHERE r.status = 'eingereicht'
        ORDER BY r.eingereicht_at, r.id`
    )
    const imagesByReport = await loadAdminImages(pending)
    const [recent] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT r.id, r.aktenzeichen, r.kennzeichen, r.tatort, r.city, r.versand_art, r.pdf_filename, u.email AS user_email
         FROM reports r
         JOIN users u ON u.id = r.user_id
        WHERE r.status = 'versendet' AND r.versand_art IN ('system_email', 'portal')
        ORDER BY r.id DESC
        LIMIT 15`
    )
    // Antworten des Ordnungsamts ohne Zuordnung (weder Message-ID noch
    // Aktenzeichen im Betreff/Body gefunden) – manuell zuordnen.
    const [unmatched] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT rr.id, rr.from_address, rr.subject, rr.body_text, rr.received_at,
              (SELECT COUNT(*) FROM report_reply_attachments a WHERE a.reply_id = rr.id) AS attachment_count
         FROM report_replies rr
        WHERE rr.report_id IS NULL
        ORDER BY rr.received_at DESC, rr.id DESC
        LIMIT 2000`
    )

    // Versand-Jobs je Anzeige (der jüngste zählt): „läuft" bzw. Fehlermeldung.
    const versandJobs: Record<number, { status: string; error: string | null }> = {}
    for (const job of await recentJobs('report.dispatch')) {
      versandJobs[Number(job.payload?.reportId)] = { status: job.status, error: job.error }
    }
    return reply.view('/admin/anzeigen.ejs', viewData(request, {
      title: 'Prüfung',
      pending,
      imagesByReport,
      versandInfo,
      versandJobs,
      recent,
      unmatched,
    }))
  })

  // Nicht zugeordnete Antwort einer Anzeige zuordnen (per Aktenzeichen).
  app.post('/admin/replies/:id/assign', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const az = String((request.body as { aktenzeichen?: string })?.aktenzeichen || '').trim()

    const [reports] = await pool.execute<mysql.RowDataPacket[]>(
      'SELECT * FROM reports WHERE aktenzeichen = ?',
      [az]
    )
    if (!reports[0]) {
      return flashRedirect(reply, 'error', `Keine Anzeige mit Aktenzeichen „${az}" gefunden.`, '/admin/anzeigen')
    }

    const [result] = await pool.execute<mysql.ResultSetHeader>(
      'UPDATE report_replies SET report_id = ? WHERE id = ? AND report_id IS NULL',
      [reports[0].id, id]
    )
    if (result.affectedRows === 1) {
      await enqueueJob('mail.reply-notification', { reportId: reports[0].id })
    }
    return flashRedirect(reply, 'success', `Antwort der Anzeige ${az} zugeordnet.`, '/admin/anzeigen')
  })

  // Nicht zugeordnete Antwort verwerfen (Spam/Fehlzustellung): Zeile samt
  // Anhängen löschen (DB-Kaskade + Dateien). Bewusst auf report_id IS NULL
  // beschränkt – zugeordnete Antworten sind Aktenbestandteil und bleiben.
  // Die Mail ist im Postfach bereits \Seen, der IMAP-Poll holt sie nicht erneut.
  async function discardUnmatchedReplies(ids: number[]): Promise<number> {
    let removed = 0
    for (const id of ids) {
      const [result] = await pool.execute<mysql.ResultSetHeader>(
        'DELETE FROM report_replies WHERE id = ? AND report_id IS NULL',
        [id]
      )
      if (result.affectedRows !== 1) continue
      removed++
      try {
        await fs.rm(repliesDir(id), { recursive: true, force: true })
      } catch (err) {
        app.log.error({ err, replyId: id }, 'Anhang-Verzeichnis der verworfenen Antwort nicht löschbar')
      }
    }
    return removed
  }

  app.post('/admin/replies/:id/discard', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (await discardUnmatchedReplies([Number(id)])) {
      setFlash(reply, 'success', 'Antwort verworfen.')
    } else {
      setFlash(reply, 'error', 'Antwort nicht gefunden oder bereits zugeordnet.')
    }
    return reply.redirect('/admin/anzeigen#antworten')
  })

  // Sammel-Verwerfen markierter, nicht zugeordneter Antworten (Spam-Flut).
  app.post('/admin/replies/bulk-discard', { preHandler: requireAdmin }, async (request, reply) => {
    const raw = (request.body as { ids?: string | string[] })?.ids
    const ids = (Array.isArray(raw) ? raw : raw ? [raw] : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
    const removed = await discardUnmatchedReplies(ids)
    return flashRedirect(reply, removed ? 'success' : 'error',
      removed ? `${removed} Antwort(en) verworfen.` : 'Keine Antwort markiert.', '/admin/anzeigen#antworten')
  })

  // Anhang einer (auch nicht zugeordneten) Antwort ansehen (Admin).
  app.get('/admin/replies/:replyId/attachment/:attId', { preHandler: requireAdmin }, async (request, reply) => {
    const { replyId, attId } = request.params as { replyId: string; attId: string }
    const [rows] = await pool.execute<mysql.RowDataPacket[]>(
      'SELECT filename, original_filename, mimetype FROM report_reply_attachments WHERE id = ? AND reply_id = ?',
      [attId, replyId]
    )
    const att = rows[0]
    if (!att) return reply.status(404).send('Anhang nicht gefunden.')
    try {
      const buffer = await fs.readFile(replyAttachmentPath(Number(replyId), att.filename))
      // Immer als Download, Typ-Whitelist + CSP sandbox + nosniff (Anhang
      // stammt aus einer fremden, evtl. gefälschten Mail).
      return sendReplyAttachment(reply, att as { filename: string }, buffer, false)
    } catch {
      return reply.status(404).send('Anhang-Datei nicht gefunden.')
    }
  })

  // Einzelansicht einer beliebigen Anzeige (jeder Status) mit allen Angaben,
  // Fotos und Karte – Sprungziel aus „Zuletzt verschickt“ und der Nutzerseite.
  app.get('/admin/anzeigen/:id', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!/^\d+$/.test(id)) return reply.status(404).send('Anzeige nicht gefunden.')
    const [rows] = await pool.execute<mysql.RowDataPacket[]>(`${ADMIN_REPORT_SELECT} WHERE r.id = ?`, [id])
    const report = rows[0]
    if (!report) return reply.status(404).send('Anzeige nicht gefunden.')
    const imagesByReport = await loadAdminImages(rows)
    return reply.view('/admin/anzeige.ejs', viewData(request, {
      title: `Anzeige ${report.aktenzeichen}`,
      r: report,
      images: imagesByReport[report.id] || [],
      versand: versandInfo(report),
    }))
  })

  // Fotos einer beliebigen Anzeige (Admin-Prüfung). Die Nutzer-Routen unter
  // /anzeige/:az/image/… prüfen den Besitzer – der Admin braucht eigene.
  // Ausgeliefert wird die Fassung, die ans Amt geht (inkl. Schwärzung);
  // ?original=1 lädt das unbearbeitete Original herunter.
  app.get('/admin/anzeigen/:id/bild/:imageId', { preHandler: requireAdmin }, async (request, reply) => {
    const { id, imageId } = request.params as { id: string; imageId: string }
    const wantOriginal = (request.query as { original?: string }).original === '1'
    const image = await loadAdminImage(id, imageId)
    if (!image) return reply.status(404).send('Bild nicht gefunden.')
    const filename = wantOriginal && image.original_filename ? image.original_filename : image.filename
    const mimetype = wantOriginal && image.original_filename ? image.original_mimetype : image.mimetype
    try {
      const buffer = await fs.readFile(path.join(reportDir(image.user_id, image.report_id), filename))
      reply.header('Content-Type', mimetype || 'application/octet-stream').header('Cache-Control', 'private, max-age=3600')
      if (wantOriginal) reply.header('Content-Disposition', `attachment; filename="${filename}"`)
      return reply.send(buffer)
    } catch {
      return reply.status(404).send('Bilddatei nicht gefunden.')
    }
  })

  app.get('/admin/anzeigen/:id/bild/:imageId/thumb.jpg', { preHandler: requireAdmin }, async (request, reply) => {
    const { id, imageId } = request.params as { id: string; imageId: string }
    const image = await loadAdminImage(id, imageId)
    if (!image) return reply.status(404).send('Bild nicht gefunden.')
    try {
      const { buffer, type } = await loadThumbnail(reportDir(image.user_id, image.report_id), image.filename, image.mimetype)
      return reply.header('Content-Type', type).header('Cache-Control', 'private, max-age=3600').send(buffer)
    } catch {
      return reply.status(404).send('Bilddatei nicht gefunden.')
    }
  })

  // PDF einer beliebigen Anzeige (Admin-Sicht) inline anzeigen.
  app.get('/admin/anzeigen/:id/pdf', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const loaded = await loadReportWithUser(id)
    if (!loaded?.report.pdf_filename) return reply.status(404).send('PDF nicht verfügbar.')

    try {
      const buffer = await fs.readFile(
        pdfPath(loaded.report.user_id, loaded.report.pdf_filename)
      )
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `inline; filename="${loaded.report.pdf_filename}"`)
        .send(buffer)
    } catch {
      return reply.status(404).send('PDF-Datei nicht gefunden.')
    }
  })

  // Freigeben: Anzeige ans Ordnungsamt verschicken (Nutzer je nach Einstellung in Kopie).
  app.post('/admin/anzeigen/:id/approve', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const loaded = await loadReportWithUser(id)
    if (!loaded) return reply.status(404).send('Anzeige nicht gefunden.')
    if (loaded.report.status !== 'eingereicht') return reply.redirect('/admin/anzeigen')
    // Versandweg nach der tatsächlichen Versandstadt (aus dem Tatort), nicht
    // nach der gespeicherten – wie approveAndDispatch. Weicht sie ab, wird sie
    // festgeschrieben, damit der Portal-Lauf den richtigen Adapter nimmt.
    const gate = resolveSendCity(loaded.report.tatort, loaded.report.city)
    if (!gate.ok) return flashRedirect(reply, 'error', `Anzeige ${loaded.report.aktenzeichen}: ${gate.message}`, '/admin/anzeigen')
    if (gate.cityId !== loaded.report.city) {
      await pool.execute(
        "UPDATE reports SET city=? WHERE id=? AND status='eingereicht' AND versand_status IS NULL",
        [gate.cityId, loaded.report.id]
      )
      loaded.report.city = gate.cityId
    }
    // Portal-Städte: Lauf startet sofort im Hintergrund, /versand zeigt ihn live.
    if (usesPortal(loaded.report)) {
      const az = loaded.report.aktenzeichen
      const { problem, abMorgen } = await enqueuePortalStart(Number(loaded.report.id))
      if (problem) {
        return flashRedirect(reply, 'error', `Anzeige ${az}: ${problem}`, '/admin/anzeigen')
      }
      return flashRedirect(reply, 'success', abMorgen
        ? `Anzeige ${az}: Tat von heute – der Portal-Versand startet automatisch nach Mitternacht.`
        : `Anzeige ${az}: Portal-Versand gestartet.`, `/versand?az=${encodeURIComponent(az)}`)
    }

    // Freigabe-Marke: der Job versendet nur, solange die Anzeige seitdem nicht
    // zurückgezogen/abgelehnt/neu eingereicht wurde (services/reportDispatch.ts).
    const freigabe = await freigabeErteilen(Number(loaded.report.id))
    if (!freigabe) {
      return flashRedirect(reply, 'error', 'Die Anzeige wird bereits versendet oder wurde inzwischen geändert.', '/admin/anzeigen')
    }
    await enqueueJob('report.dispatch', { reportId: loaded.report.id, aktenzeichen: loaded.report.aktenzeichen, freigabe },
      { key: `report.dispatch:${loaded.report.id}`, maxAttempts: 1 })
    return flashRedirect(reply, 'success', `Anzeige ${loaded.report.aktenzeichen}: Versand läuft im Hintergrund.`, '/admin/anzeigen')
  })

  // Ablehnen: zurück in den Entwurf, Begründung speichern + Nutzer informieren.
  app.post('/admin/anzeigen/:id/reject', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const grund = String((request.body as { grund?: string })?.grund || '').trim()
    if (!grund) {
      return flashRedirect(reply, 'error', 'Bitte eine Begründung angeben.', '/admin/anzeigen')
    }

    const loaded = await loadReportWithUser(id)
    if (!loaded) return reply.status(404).send('Anzeige nicht gefunden.')
    if (loaded.report.status !== 'eingereicht') return reply.redirect('/admin/anzeigen')

    const [rejected] = await pool.execute<mysql.ResultSetHeader>(
      "UPDATE reports SET status='entwurf', eingereicht_at=NULL, ablehnung_grund=?, freigabe_token=NULL WHERE id=? AND status='eingereicht' AND versand_status IS NULL",
      [grund, loaded.report.id]
    )
    if (!rejected.affectedRows) {
      return flashRedirect(reply, 'error', 'Die Anzeige wird bereits versendet oder wurde inzwischen geändert.', '/admin/anzeigen')
    }
    // Eine frühere Freigabe ist mit der Ablehnung hinfällig (Marke oben gelöscht);
    // wartende Versand-Jobs gleich mit entfernen.
    await wartendeVersandJobsLoeschen(Number(loaded.report.id))
    await enqueueJob('mail.report-rejected', { reportId: loaded.report.id, grund })
    return flashRedirect(reply, 'success', `Anzeige ${loaded.report.aktenzeichen} abgelehnt – der Nutzer wurde informiert.`, '/admin/anzeigen')
  })

  // ---------------------------------------------------------------------------
  // Benutzerübersicht: alle Konten mit Anzeigen-Kennzahlen. Nutzer schließen ihr
  // Konto selbst per Anonymisierung (routes/settings.ts); Admins können Konten
  // (z.B. Spam) zusätzlich vollständig löschen.
  // ---------------------------------------------------------------------------

  app.get('/admin/benutzer', { preHandler: requireAdmin }, async (request, reply) => {
    const [users] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT u.id, u.email, u.vorname, u.nachname, u.plz, u.ort, u.anonymized_at,
              DATE_FORMAT(u.created_at, '%d.%m.%Y') AS created_fmt,
              COUNT(r.id) AS reports_total,
              COALESCE(SUM(r.status = 'entwurf'), 0) AS drafts,
              COALESCE(SUM(r.status = 'eingereicht'), 0) AS submitted,
              COALESCE(SUM(r.status = 'versendet'), 0) AS sent,
              DATE_FORMAT(MAX(r.created_at), '%d.%m.%Y') AS last_report_fmt
         FROM users u
         LEFT JOIN reports r ON r.user_id = u.id
        GROUP BY u.id
        ORDER BY u.created_at DESC`
    )
    // Fotoanzahl je Nutzer separat (über den JOIN oben würde COUNT(r.id) sonst
    // durch die report_images-Zeilen multipliziert).
    const [imgRows] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT r.user_id, COUNT(*) AS c
         FROM report_images ri
         JOIN reports r ON r.id = ri.report_id
        GROUP BY r.user_id`
    )
    const imagesByUser: Record<number, number> = {}
    for (const row of imgRows) imagesByUser[row.user_id] = Number(row.c)

    return reply.view('/admin/benutzer.ejs', viewData(request, {
      title: 'Benutzer',
      users,
      imagesByUser,
    }))
  })

  // Detailseite eines Nutzers: Stammdaten + alle seine Anzeigen mit Status.
  app.get('/admin/benutzer/:id', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const [users] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT id, email, anrede, vorname, nachname, strasse, hausnummer, plz, ort, telefon, anonymized_at,
              DATE_FORMAT(created_at, '%d.%m.%Y') AS created_fmt
         FROM users WHERE id = ?`,
      [id]
    )
    const user = users[0]
    if (!user) return reply.status(404).send('Benutzer nicht gefunden.')

    const [reports] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT r.id, r.aktenzeichen, r.status, r.kennzeichen, r.kennzeichen_land,
              r.tatort, r.verstoss_art, r.ablehnung_grund,
              DATE_FORMAT(r.tattag, '%d.%m.%Y') AS tattag_fmt,
              TIME_FORMAT(r.tatzeit_von, '%H:%i') AS von_fmt,
              DATE_FORMAT(r.created_at, '%d.%m.%Y') AS created_fmt,
              DATE_FORMAT(r.eingereicht_at, '%d.%m.%Y %H:%i') AS eingereicht_fmt,
              (SELECT COUNT(*) FROM report_images ri WHERE ri.report_id = r.id) AS image_count,
              (SELECT COUNT(*) FROM report_replies rr WHERE rr.report_id = r.id AND rr.direction = 'in') AS reply_count
         FROM reports r
        WHERE r.user_id = ?
        ORDER BY r.created_at DESC`,
      [id]
    )

    return reply.view('/admin/benutzer-detail.ejs', viewData(request, {
      title: `Benutzer – ${user.email}`,
      benutzer: user,
      reports,
    }))
  })

  app.post('/admin/benutzer/:id/delete', { preHandler: requireAdmin }, async (request, reply) => {
    const id = Number((request.params as { id: string }).id)
    if (id === request.session.userId) {
      return flashRedirect(reply, 'error', 'Das eigene Konto kann hier nicht gelöscht werden.', `/admin/benutzer/${id}`)
    }
    const [rows] = await pool.execute<mysql.RowDataPacket[]>('SELECT email FROM users WHERE id = ?', [id])
    if (rows[0] && isAdminEmail(rows[0].email)) {
      return flashRedirect(reply, 'error', 'Admin-Konten können nicht gelöscht werden.', `/admin/benutzer/${id}`)
    }
    try {
      const { email } = await deleteUser(id)
      app.log.info({ userId: id, by: request.session.userId }, 'Benutzer durch Admin gelöscht')
      return flashRedirect(reply, 'success', `Benutzer ${email} wurde mit allen Daten gelöscht.`, '/admin/benutzer')
    } catch (err) {
      if (!(err instanceof UserDeleteError)) throw err
      return flashRedirect(reply, 'error', err.message, rows[0] ? `/admin/benutzer/${id}` : '/admin/benutzer')
    }
  })

  // ---------------------------------------------------------------------------
  // Newsletter-Ankündigungen (z.B. neue Stadt/PLZ freigeschaltet) an alle
  // bestätigten Abonnenten. Anmeldung/Abmeldung läuft öffentlich (routes/public.ts).
  // ---------------------------------------------------------------------------

  app.get('/admin/newsletter', { preHandler: requireAdmin }, async (request, reply) => {
    const [rows] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT
         SUM(confirmed_at IS NOT NULL) AS confirmed,
         SUM(confirmed_at IS NULL) AS pending
       FROM newsletter_subscribers`
    )
    // Nachfrage nach PLZ (nur bestätigte): zeigt, welche Gebiete sich als
    // Nächstes lohnen.
    const [plzRows] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT plz, COUNT(*) AS c FROM newsletter_subscribers
        WHERE confirmed_at IS NOT NULL AND plz IS NOT NULL
        GROUP BY plz ORDER BY c DESC, plz LIMIT 25`
    )
    return reply.view('/admin/newsletter.ejs', viewData(request, {
      title: 'Newsletter',
      confirmed: Number(rows[0]?.confirmed || 0),
      pendingCount: Number(rows[0]?.pending || 0),
      plzDemand: plzRows.map((r) => ({ plz: r.plz, count: Number(r.c) })),
    }))
  })

  app.post('/admin/newsletter/announce', { preHandler: requireAdmin }, async (request, reply) => {
    const { subject, text } = (request.body || {}) as { subject?: string; text?: string }
    if (!subject?.trim() || !text?.trim()) {
      return flashRedirect(reply, 'error', 'Betreff und Text dürfen nicht leer sein.', '/admin/newsletter')
    }

    const [subscribers] = await pool.execute<mysql.RowDataPacket[]>(
      'SELECT email, token FROM newsletter_subscribers WHERE confirmed_at IS NOT NULL'
    )

    for (const sub of subscribers) {
      await enqueueJob('mail.newsletter', {
        email: sub.email,
        subject: subject.trim(),
        text,
        unsubscribeUrl: `${appUrl()}/newsletter/abmelden/${sub.token}`,
      })
    }
    return flashRedirect(reply, 'success', `Ankündigung an ${subscribers.length} Abonnenten wird im Hintergrund versendet.`, '/admin/newsletter')
  })
}
