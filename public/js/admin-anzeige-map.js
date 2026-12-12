// Kleine Karte je Anzeige in der Admin-Prüfung (partials/admin-anzeige-fotos.ejs):
// Pin am Tatort, nummerierte Kreise an den GPS-Positionen der Fotos – so fällt
// auf, wenn Tatort und Aufnahmeort auseinanderliegen. Leaflet wird nur geladen,
// wenn es Karten gibt; braucht common.js + map-common.js.
;(function () {
  'use strict'
  var els = Array.prototype.slice.call(document.querySelectorAll('.admin-map'))
  if (!els.length) return
  var M = window.OWIA.map

  function init(el) {
    var map = L.map(el, { scrollWheelZoom: false })
    M.setupBaseMap(map, el)
    var pts = []
    var lat = M.coord(el.dataset.lat)
    var lon = M.coord(el.dataset.lon)
    if (lat !== null && lon !== null) {
      L.marker([lat, lon], { title: 'Tatort' }).addTo(map).bindTooltip('Tatort')
      pts.push([lat, lon])
    }
    var fotos = []
    try { fotos = JSON.parse(el.dataset.punkte || '[]') } catch (_e) { fotos = [] }
    fotos.forEach(function (p) {
      var plat = M.coord(p.lat)
      var plon = M.coord(p.lon)
      if (plat === null || plon === null) return
      L.circleMarker([plat, plon], { radius: 7, color: '#0d6efd', weight: 2, fillOpacity: 0.4 })
        .addTo(map).bindTooltip('Foto #' + p.nr, { permanent: fotos.length <= 6, direction: 'right' })
      pts.push([plat, plon])
    })
    if (!pts.length) { el.remove(); return }
    if (pts.length === 1) map.setView(pts[0], 18)
    else map.fitBounds(pts, { padding: [30, 30], maxZoom: 18 })
  }

  M.loadLeaflet().then(function () {
    // Erst beim Sichtbarwerden initialisieren – viele offene Anzeigen sollen
    // nicht alle Kacheln auf einmal laden.
    if (!('IntersectionObserver' in window)) { els.forEach(init); return }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (!e.isIntersecting) return
        io.unobserve(e.target)
        init(e.target)
      })
    }, { rootMargin: '200px' })
    els.forEach(function (el) { io.observe(el) })
  }).catch(function () { /* ohne Leaflet keine Karte – Koordinaten stehen in den Details */ })
})()
