// Einreichen einer Anzeige: PDF-Download, Einreichen-Vorschau, Submit und
// Zurückziehen sowie die gemeinsame Prüfliste (submitProblems, auch vom
// Prüf-Modus und vom Portal-Versand genutzt).
import { verjaehrung } from '../../services/verjaehrung'
import { FastifyInstance } from 'fastify'
import mysql from 'mysql2/promise'
import fs from 'fs/promises'
import { pool } from '../../db/connection'
import { requireAuth, flashRedirect, wantsJson } from '../../middleware/auth'
import { getCity, hasPdfForm } from '../../config/cities'
import { resolveSendCity, cityEmail } from '../../services/districts'
import { fahrzeugBeschreibung } from '../../config/fahrzeug'
import { portalFuer } from '../../services/portale'
import { dritteFunde, fundeText, parseAnalyse } from '../../services/dritte'
import { imageVersion } from '../../services/images'
import { pdfPath } from '../../services/drafts'
import { isAdminEmail } from '../../config/admin'
import { enqueueJob } from '../../services/jobs'
import { enqueuePortalStart } from '../../services/portalDispatch'
import { freigabeErteilen, wartendeVersandJobsLoeschen } from '../../services/reportDispatch'
import { previewReportMail } from '../../services/mail'
import { loadReportByAktenzeichen, isProfileComplete, regeneratePdf, enqueuePdf, countUncheckedImages, uncheckedMessage } from './shared'
import { loadUser } from '../../services/users'
import { isReviewAccount } from '../../config/mobileApp'
import { hhmm } from '../../utils/format'

export default async function submitRoutes(app: FastifyInstance) {
  app.get('/anzeige/:az/pdf', { preHandler: requireAuth }, async (request, reply) => {
    const { az } = request.params as { az: string }
    const userId = request.session.userId as number
    const inline = (request.query as { inline?: string }).inline === '1'
    const [rows] = await pool.execute<mysql.RowDataPacket[]>(
      'SELECT pdf_filename FROM reports WHERE aktenzeichen = ? AND user_id = ?',
      [az, userId]
    )
    const report = rows[0]
    if (!report?.pdf_filename) return reply.status(404).send('PDF nicht verfügbar.')

    const file = pdfPath(userId, report.pdf_filename)
    try {
      const buffer = await fs.readFile(file)
      const disposition = inline ? 'inline' : 'attachment'
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `${disposition}; filename="${report.pdf_filename}"`)
        .send(buffer)
    } catch {
      return reply.status(404).send('PDF-Datei nicht gefunden.')
    }
  })

  // Vorschau vor dem Einreichen (Modal in der Anzeigen-Liste, report-submit.js):
  // erzeugt das PDF frisch und liefert alle Angaben samt ALLER Hinderungsgründe
  // (gleiche Prüfungen wie /submit, dort bricht die erste ab). Die zuständige
  // Stadt wird wie beim Einreichen aus dem Tatort festgeschrieben, damit PDF-
  // Formular und Empfänger in der Vorschau stimmen.
  app.post('/anzeige/:az/einreichen-vorschau', { preHandler: requireAuth }, async (request, reply) => {
    const { az } = request.params as { az: string }
    const userId = request.session.userId as number
    const report = await loadReportByAktenzeichen(az, userId)
    if (!report) return reply.status(404).send({ error: 'Anzeige nicht gefunden.' })
    if (report.status !== 'entwurf') return reply.status(409).send({ error: 'Die Anzeige ist bereits eingereicht.' })

    const problems = await submitProblems(report, userId)

    const city = getCity(report.city)
    await regeneratePdf(report.id, userId)
    const [fresh] = await pool.execute<mysql.RowDataPacket[]>('SELECT pdf_filename FROM reports WHERE id=?', [report.id])
    const [imgs] = await pool.execute<mysql.RowDataPacket[]>(
      'SELECT id, filename FROM report_images WHERE report_id = ? ORDER BY sort_order, id',
      [report.id]
    )
    // Mail-Städte (weder PDF noch Portal): den echten Mailtext samt Anhängen
    // zeigen, damit der Nutzer sieht, was beim Amt ankommt.
    let mail: Awaited<ReturnType<typeof previewReportMail>> | null = null
    if (!hasPdfForm(city) && !city.portal) {
      const user = await loadUser(userId)
      if (user) {
        mail = await previewReportMail(report, user)
        if (mail.problem) problems.push({ kind: 'mail', message: mail.problem })
      }
    }
    const fmtDate = (d: unknown) => (d ? new Date(d as string).toLocaleDateString('de-DE') : null)
    const vj = verjaehrung(report)
    return reply.send({
      az,
      canSubmit: problems.length === 0,
      problems,
      fields: {
        kennzeichen: report.kennzeichen,
        fahrzeug_marke: report.fahrzeug_marke,
        fahrzeug: fahrzeugBeschreibung(report),
        verstoss_variante: report.verstoss_variante,
        tattag: fmtDate(report.tattag),
        tattag_bis: report.tattag_bis ? fmtDate(report.tattag_bis) : null,
        tatzeit_von: hhmm(report.tatzeit_von) || null,
        tatzeit_bis: hhmm(report.tatzeit_bis) || null,
        tatort: report.tatort,
        verstoss_art: report.verstoss_art,
        beschreibung: report.beschreibung,
        fahrzeug_verlassen: report.fahrzeug_verlassen === 1,
        behinderung: report.behinderung === 1,
        behinderung_text: report.behinderung_text,
      },
      recipient: { ordnungsamt: city.ordnungsamt, email: cityEmail(city) || '' },
      versandweg: city.portal ? 'portal' : hasPdfForm(city) ? 'pdf' : 'mail',
      hinweise: city.hinweise || city.mail?.hinweise || [],
      mail: mail && { subject: mail.subject, text: mail.text, attachments: mail.attachments },
      verjaehrung: vj.bald ? { restTage: vj.restTage } : null,
      pdfUrl: hasPdfForm(city) && fresh[0]?.pdf_filename ? `/anzeige/${az}/pdf?inline=1&t=${Date.now()}` : null,
      images: imgs.map((i) => ({
        thumb: `/anzeige/${az}/image/${i.id}/thumb.jpg?v=${imageVersion(i.filename)}`,
        full: `/anzeige/${az}/image/${i.id}?v=${imageVersion(i.filename)}`,
      })),
    })
  })

  // Anzeige zur Prüfung einreichen: ein Admin gibt sie frei und verschickt sie
  // ans Ordnungsamt. Nutzer versenden nicht mehr selbst. Die Prüfungen und der
  // Statuswechsel stecken in submitDraft() (auch vom Sammel-Einreichen genutzt).
  app.post('/anzeige/:az/submit', { preHandler: requireAuth }, async (request, reply) => {
    const { az } = request.params as { az: string }
    const userId = request.session.userId as number
    // „Speichern & Einreichen" im Editor schickt per fetch (Accept: JSON) und
    // zeigt Fehler direkt an, statt umzuleiten.
    const json = wantsJson(request)
    const report = await loadReportByAktenzeichen(az, userId)
    if (!report) return reply.status(404).send('Anzeige nicht gefunden.')
    if (report.status !== 'entwurf') {
      return json ? reply.status(409).send({ error: 'Die Anzeige ist bereits eingereicht.' }) : reply.redirect(`/anzeige/${az}`)
    }
    // Admins dürfen eigene Anzeigen direkt freigeben und versenden (?sofort=1) –
    // dann entfällt die Prüf-Benachrichtigung.
    const sofort = (request.query as { sofort?: string }).sofort === '1' && isAdminEmail(request.session.userEmail)
    const out = await submitDraft(report, userId, { sofort, userEmail: request.session.userEmail || '' })
    if (!out.ok) {
      if (json) return reply.status(out.status).send({ error: out.message, redirect: out.redirect })
      if (out.status === 409) return reply.redirect(`/anzeige/${az}`)
      return flashRedirect(reply, 'error', out.message, out.redirect)
    }
    if (out.portal) {
      if (json) return reply.send({ ok: true, sent: false, queued: true, portal: out.portal })
      return reply.redirect(out.portal)
    }
    if (json) return reply.send(out.queued ? { ok: true, sent: false, queued: true } : { ok: true })
    return flashRedirect(reply, 'success', out.queued
      ? 'Anzeige eingereicht – der Versand ans Ordnungsamt läuft im Hintergrund.'
      : 'Anzeige eingereicht – sie wird geprüft und dann ans Ordnungsamt verschickt.', `/anzeige/${az}`)
  })

  // Eingereichte Anzeige zurückziehen (wird wieder bearbeitbarer Entwurf).
  app.post('/anzeige/:az/withdraw', { preHandler: requireAuth }, async (request, reply) => {
    const { az } = request.params as { az: string }
    const userId = request.session.userId as number
    const report = await loadReportByAktenzeichen(az, userId)
    if (!report) return reply.status(404).send('Anzeige nicht gefunden.')
    if (report.status !== 'eingereicht') return reply.redirect(`/anzeige/${az}`)

    const [withdrawn] = await pool.execute<mysql.ResultSetHeader>(
      "UPDATE reports SET status='entwurf', eingereicht_at=NULL, freigabe_token=NULL WHERE id=? AND status='eingereicht' AND versand_status IS NULL",
      [report.id]
    )
    if (!withdrawn.affectedRows) {
      return flashRedirect(reply, 'error', 'Die Anzeige wird bereits versendet und kann nicht zurückgezogen werden.', `/anzeige/${az}`)
    }
    // Eine bereits erteilte Freigabe gilt nur für den alten Stand: Marke ist
    // oben gelöscht (ein laufender Job scheitert daran), wartende Versand-Jobs
    // werden verworfen (services/reportDispatch.ts).
    await wartendeVersandJobsLoeschen(Number(report.id))
    return flashRedirect(reply, 'success', 'Anzeige zurückgezogen – sie ist wieder ein Entwurf.', `/anzeige/${az}/bearbeiten`)
  })
}

export type SubmitOutcome =
  | { ok: true; portal?: string; queued?: boolean }
  | { ok: false; status: 409 | 422; message: string; redirect: string }

/** Entwurf einreichen: alle Hinderungsgründe prüfen (submitProblems), den
 *  Status atomar auf 'eingereicht' setzen und die Folgearbeit (PDF, Admin-
 *  Benachrichtigung bzw. Sofortversand) als Jobs einreihen. Nach dem
 *  Statuswechsel werden die Foto-Prüfungen wiederholt: Ein parallel laufender
 *  Upload oder eine Feldänderung zwischen Prüfung und Wechsel würde sonst eine
 *  ungeprüfte Anzeige durchlassen – in dem Fall geht sie zurück auf Entwurf. */
export async function submitDraft(
  report: mysql.RowDataPacket,
  userId: number,
  opts: { sofort?: boolean; userEmail?: string } = {}
): Promise<SubmitOutcome> {
  const az = report.aktenzeichen as string
  if (report.status !== 'entwurf') return { ok: false, status: 409, message: 'Die Anzeige ist bereits eingereicht.', redirect: `/anzeige/${az}` }
  // Demo-Konto der Store-Prüfung (config/mobileApp.ts): darf alles ausprobieren,
  // aber nichts erreicht eine Behörde – auch kein Admin-Sofortversand.
  if (isReviewAccount((await loadUser(userId))?.email)) {
    return { ok: false, status: 422, message: 'Demo-Konto: Anzeigen werden hier nicht eingereicht und an keine Behörde übermittelt.', redirect: `/anzeige/${az}` }
  }
  const problems = await submitProblems(report, userId)
  if (problems.length) {
    const p = problems[0]
    const redirect = p.link
      || (p.kind === 'fields' || p.kind === 'variante' || p.kind === 'city' ? `/anzeige/${az}/bearbeiten`
        : p.kind === 'photos' || p.kind === 'dritte' ? '/anzeigen' : `/anzeige/${az}`)
    const message = p.kind === 'fields' ? p.message.replace(/^Es fehlt: /, 'Bitte zuerst alle Pflichtfelder ausfüllen (es fehlt: ').replace(/\.$/, ').') : p.message
    return { ok: false, status: 422, message, redirect }
  }

  // Eine frühere Ablehnung ist mit der Wiedervorlage erledigt; den Grund vorher
  // sichern – die Admin-Mail weist darauf hin.
  const vorherigeAblehnung = report.ablehnung_grund as string | null
  const [submitted] = await pool.execute<mysql.ResultSetHeader>(
    // freigabe_token=NULL: jede (Neu-)Einreichung braucht eine neue Freigabe
    // (services/reportDispatch.ts) – auch wenn ein anderer Weg zurück in den
    // Entwurf die alte Marke nicht gelöscht hat.
    "UPDATE reports SET status='eingereicht', eingereicht_at=NOW(), ablehnung_grund=NULL, freigabe_token=NULL WHERE id=? AND status='entwurf' AND versand_status IS NULL",
    [report.id]
  )
  if (!submitted.affectedRows) return { ok: false, status: 409, message: 'Die Anzeige wird bereits bearbeitet.', redirect: `/anzeige/${az}` }

  // Nachprüfung nach dem Statuswechsel (siehe oben): Fotos, die zwischen
  // Prüfung und Wechsel dazukamen, sind ungeprüft – dann zurück auf Entwurf.
  const unchecked = await countUncheckedImages(report.id)
  const dritte = unchecked ? null : await drittProblem(report)
  if (unchecked || dritte) {
    await pool.execute(
      "UPDATE reports SET status='entwurf', eingereicht_at=NULL, ablehnung_grund=?, freigabe_token=NULL WHERE id=? AND status='eingereicht' AND versand_status IS NULL",
      [vorherigeAblehnung, report.id]
    )
    return { ok: false, status: 422, message: unchecked ? uncheckedMessage(unchecked) : dritte!, redirect: '/anzeigen' }
  }

  // Admins dürfen eigene Anzeigen direkt freigeben und versenden (sofort) –
  // dann entfällt die Prüf-Benachrichtigung. PDF + Versand laufen als Job
  // (routes/admin.ts, 'report.dispatch'); Portal-Städte versendet die
  // Live-Seite /versand (Lauf startet sofort, services/portalDispatch.ts).
  if (opts.sofort && getCity(report.city).portal) {
    // Lauf startet sofort im Hintergrund; ein Hinderungsgrund zeigt /versand an der Anzeige.
    await enqueuePortalStart(Number(report.id))
    return { ok: true, portal: `/versand?az=${encodeURIComponent(az)}` }
  }
  if (opts.sofort) {
    // Sofortversand = Freigabe durch den Admin selbst: Marke setzen und dem Job
    // mitgeben (wie /admin/anzeigen/:id/approve).
    const freigabe = await freigabeErteilen(Number(report.id))
    if (!freigabe) return { ok: false, status: 409, message: 'Die Anzeige wird bereits bearbeitet.', redirect: `/anzeige/${az}` }
    await enqueueJob('report.dispatch', { reportId: report.id, aktenzeichen: az, freigabe }, { key: `report.dispatch:${report.id}`, maxAttempts: 1 })
    return { ok: true, queued: true }
  }
  // PDF auf den letzten Stand bringen (die Admin-Prüfung zeigt es an), danach
  // die Admins informieren – sonst kann eine Einreichung unbemerkt liegenbleiben.
  await enqueuePdf(report.id, userId)
  await enqueueJob('mail.submit-notification', {
    reportId: report.id, userId, userEmail: opts.userEmail || '', vorherigeAblehnung,
  })
  return { ok: true }
}

/** Was einer Einreichung noch im Weg steht – gemeinsame Prüfliste für die
 *  Einreichen-Vorschau und den Prüf-Modus (routes/review.ts). Muss zu den
 *  Prüfungen in POST /anzeige/:az/submit passen, sonst zeigt die Vorschau
 *  „einreichbar" und der Submit lehnt trotzdem ab. Seiteneffekt wie beim
 *  Submit: Weicht die aus dem Tatort ermittelte Stadt ab, wird sie
 *  festgeschrieben (report.city wird mit aktualisiert). */
/** Passt die Bestätigung (Häkchen „geprüft") zum aktuellen Kennzeichen? */
export function kennzeichenBestaetigt(report: mysql.RowDataPacket): boolean {
  return !!report.kennzeichen && report.kennzeichen_bestaetigt === `${report.kennzeichen_land || 'D'}|${report.kennzeichen}`
}

export async function submitProblems(
  report: mysql.RowDataPacket,
  userId: number
): Promise<{ message: string; link?: string; kind?: string }[]> {
  const problems: { message: string; link?: string; kind?: string }[] = []
  const missing = [
    !report.kennzeichen && 'Kennzeichen',
    !report.tattag && 'Tattag',
    !report.tatzeit_von && 'Uhrzeit',
    !report.tatort && 'Tatort',
    !report.verstoss_art && 'Verstoß',
  ].filter(Boolean)
  if (missing.length) problems.push({ kind: 'fields', message: `Es fehlt: ${missing.join(', ')}.` })
  if (report.kennzeichen && !kennzeichenBestaetigt(report)) {
    problems.push({ kind: 'kennzeichen', message: 'Bitte das Kennzeichen prüfen und als geprüft bestätigen.' })
  }
  const vjStatus = verjaehrung(report)
  if (vjStatus.verjaehrt) problems.push({ kind: 'verjaehrt', message: vjStatus.text })
  const unchecked = await countUncheckedImages(report.id)
  if (unchecked) problems.push({ kind: 'photos', message: uncheckedMessage(unchecked) })
  if (!(await isProfileComplete(userId))) {
    problems.push({ kind: 'profile', message: 'Dein Profil ist unvollständig (Name und Anschrift mit Hausnummer).', link: '/einstellungen' })
  }
  if (report.tatort) {
    const gate = resolveSendCity(report.tatort, report.city)
    if (!gate.ok) problems.push({ kind: 'city', message: gate.message })
    else if (gate.cityId !== report.city) {
      await pool.execute("UPDATE reports SET city=? WHERE id=? AND status='entwurf'", [gate.cityId, report.id])
      report.city = gate.cityId
    }
  }
  // Das Frankfurter Portal verlangt die Marke als Pflichtauswahl.
  if (getCity(report.city).portal === 'ekom21-ffm' && !String(report.fahrzeug_marke || '').trim()) {
    problems.push({ kind: 'fields', message: 'Es fehlt: Marke.' })
  }
  if (report.verstoss_art) {
    const p = await portalProblemFuer(report, report.city, userId)
    // Abgelaufene Annahmefrist meldet schon „verjaehrt" (gleicher Grund).
    if (p && !(vjStatus.verjaehrt && /nimmt nur Taten der letzten/.test(p))) problems.push({ kind: 'variante', message: p })
  }
  // Ungeprüfte Fotos stehen schon unter 'photos' (countUncheckedImages).
  const dritte = await drittProblem(report, { ungeprueftIgnorieren: true })
  if (dritte) problems.push({ kind: 'dritte', message: dritte })
  return problems
}

/** Was das Online-Portal der Stadt (falls vorhanden) noch braucht – Tatbestand,
 *  Variante, Fristen, Profilangaben (services/portale.ts). */
async function portalProblemFuer(report: mysql.RowDataPacket, cityId: string, userId: number): Promise<string | null> {
  const adapter = portalFuer(cityId)
  if (!adapter) return null
  if (report.verstoss_art && !adapter.versendbar(report.verstoss_art)) {
    return 'Diesen Tatbestand bietet das Portal der Stadt nicht an – bitte einen passenden Verstoß wählen.'
  }
  return adapter.problem(report, (await loadUser(userId)) ?? null)
}

/** Datenschutz: Fotos mit fremden Kennzeichen oder Gesichtern, die weder
 *  geschwärzt noch als unbedenklich bestätigt sind (services/dritte.ts).
 *  Eine fehlende Analyse heißt NICHT „nichts gefunden“ (dritteFunde(null) = []):
 *  - Analyse läuft noch (analysis_status 'pending', services/plateAnalysis.ts):
 *    Hinderungsgrund, bis sie fertig ist – das dauert Sekunden; beim Neustart
 *    hängengebliebene setzt failStalePlateAnalyses() auf 'failed'.
 *  - Keine Analyse vorhanden (ALPR ausgefallen/abgeschaltet, Neu-Analyse nach
 *    dem Schwärzen gescheitert, Altbestand): nicht dauerhaft sperren – ein
 *    ALPR-Ausfall soll niemanden am Einreichen hindern –, aber nur mit
 *    manueller Prüfung durch den Nutzer: geprueft_at muss gesetzt sein. Jede
 *    neue Fassung setzt geprueft_at zurück (PUT „Foto ersetzen“, „⟲ Original“,
 *    routes/reports/images.ts), die Bestätigung gilt also genau der Fassung,
 *    für die keine Analyse vorliegt.
 *  opts.ungeprueftIgnorieren: ungeprüfte Fotos meldet der Aufrufer schon
 *  selbst (submitProblems → 'photos'), hier nicht doppelt aufführen. */
export async function drittProblem(
  report: mysql.RowDataPacket,
  opts: { ungeprueftIgnorieren?: boolean } = {}
): Promise<string | null> {
  const [imgs] = await pool.execute<mysql.RowDataPacket[]>(
    'SELECT analyse_json, dritte_ok, analysis_status, geprueft_at FROM report_images WHERE report_id = ? ORDER BY sort_order, id',
    [report.id]
  )
  const teile: string[] = []
  const laeuft: number[] = []
  const ohneAnalyse: number[] = []
  imgs.forEach((img, i) => {
    if (img.dritte_ok) return
    if (img.analysis_status === 'pending') {
      laeuft.push(i + 1)
      return
    }
    if (!parseAnalyse(img.analyse_json)) {
      if (img.geprueft_at === null && !opts.ungeprueftIgnorieren) ohneAnalyse.push(i + 1)
      return
    }
    const funde = dritteFunde(img.analyse_json, report.kennzeichen)
    if (funde.length) teile.push(`Foto ${i + 1}: ${fundeText(funde)}`)
  })
  const fotos = (n: number[]) => (n.length === 1 ? `Foto ${n[0]}` : `Fotos ${n.join(', ')}`)
  const meldungen: string[] = []
  if (teile.length) meldungen.push(`Daten Dritter erkennbar – ${teile.join('; ')}. Bitte schwärzen oder im Foto als unbedenklich bestätigen.`)
  if (laeuft.length) meldungen.push(`Die automatische Datenschutz-Prüfung läuft noch (${fotos(laeuft)}) – bitte einen Moment warten.`)
  if (ohneAnalyse.length) {
    meldungen.push(`Für ${fotos(ohneAnalyse)} war keine automatische Datenschutz-Prüfung möglich – bitte selbst auf fremde Kennzeichen und Gesichter prüfen, bei Bedarf schwärzen und das Foto bestätigen.`)
  }
  return meldungen.length ? meldungen.join(' ') : null
}
