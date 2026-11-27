/**
 * RMG Parts — Orden de Compra: única implementación (reemplaza el flujo de OC
 * que antes vivía duplicado en comprasController.js con nombres de estado distintos).
 * Flujo: borrador → pendiente_autorizacion → autorizada/rechazada (administrador) →
 *        enviada_proveedor → recibida_parcial/recibida_total →
 *        facturada → pago_autorizado (gerente) → pagada
 */
const { db, uuidv4 } = require('../../config/database')
const nodemailer = require('nodemailer')
const { cruceParaCotizacion } = require('../services/cruceOcCotizacion')
const { coberturaPedido, norm } = require('../services/coberturaPedido')

// ── Helpers ──────────────────────────────────────────────────────────────────

function withDetails(oc) {
  if (!oc) return null
  // Se enriquece cada línea con la presentación/pack del SKU (lista_precios), solo
  // para referencia visual al comprar/recepcionar — la cantidad guardada en
  // oc_items siempre está en unidades.
  const items = db.prepare(`
    SELECT oi.*, lp.unidades_por_pack AS unidades_por_pack, lp.presentacion AS presentacion
    FROM oc_items oi
    LEFT JOIN (
      SELECT codigo_sku, MAX(unidades_por_pack) AS unidades_por_pack, MAX(presentacion) AS presentacion
      FROM lista_precios GROUP BY codigo_sku
    ) lp ON lp.codigo_sku = oi.codigo
    WHERE oi.oc_id = ? ORDER BY oi.rowid
  `).all(oc.id)
  const historial = db.prepare('SELECT * FROM oc_historial WHERE oc_id = ? ORDER BY fecha_evento ASC').all(oc.id)
  const recepciones = db.prepare('SELECT * FROM recepciones_oc WHERE oc_id = ? ORDER BY created_at DESC').all(oc.id)
  const recepcionesConLineas = recepciones.map(r => ({
    ...r,
    lineas: db.prepare(`
      SELECT rol.*, oi.codigo, oi.descripcion, oi.cantidad
      FROM recepciones_oc_lineas rol
      JOIN oc_items oi ON oi.id = rol.linea_oc_id
      WHERE rol.recepcion_id = ?
    `).all(r.id),
  }))
  // Trazabilidad cotización↔OC (2026-09-13): resuelve nombre de cliente y
  // número de cotización para mostrarlos directo en la OC — cliente_id/
  // cotizacion_id en ordenes_compra guardan solo el id.
  let cliente_nombre = null, cotizacion_numero = null
  if (oc.cliente_id) {
    const cl = db.prepare('SELECT razon_social FROM clientes WHERE id = ?').get(oc.cliente_id)
    cliente_nombre = cl?.razon_social || null
  }
  if (oc.cotizacion_id) {
    const cot = db.prepare('SELECT numero FROM cotizaciones WHERE id = ?').get(oc.cotizacion_id)
    cotizacion_numero = cot?.numero || null
  }
  return { ...oc, items, historial, recepciones: recepcionesConLineas, cliente_nombre, cotizacion_numero }
}

function logEvento(oc_id, tipo_evento, opts = {}) {
  const { usuario_id, usuario_nombre, estado_anterior, estado_nuevo, detalle } = opts
  try {
    db.prepare(`INSERT INTO oc_historial
      (id, oc_id, tipo_evento, usuario_id, usuario_nombre, estado_anterior, estado_nuevo, detalle)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(uuidv4(), oc_id, tipo_evento, usuario_id || null, usuario_nombre || null,
        estado_anterior || null, estado_nuevo || null, detalle || null)
  } catch (_) {}
}

function generarNumeroOC() {
  const año = new Date().getFullYear()
  const last = db.prepare(
    "SELECT numero FROM ordenes_compra WHERE numero LIKE ? ORDER BY created_at DESC LIMIT 1"
  ).get(`OC-${año}-%`)
  if (!last) return `OC-${año}-0001`
  const seq = parseInt(last.numero.split('-').pop(), 10)
  return `OC-${año}-${String(seq + 1).padStart(4, '0')}`
}

// State machine — estados en snake_case, únicos en todo el sistema.
// Desde el pago autorizado en adelante, eliminar la OC es solo del gerente (2026-10-26, pedido de JC):
// borrarla deshace la CxP, la factura del proveedor y su egreso en caja.
const ESTADOS_ELIMINA_SOLO_GERENTE = ['pago_autorizado', 'pagada']
const puedeEliminar = (oc, user) => !ESTADOS_ELIMINA_SOLO_GERENTE.includes(oc.estado) || user?.rol === 'gerente'

const TRANSICIONES = {
  borrador:               ['pendiente_autorizacion', 'anulada'],
  pendiente_autorizacion: ['autorizada', 'rechazada'],
  rechazada:              ['borrador', 'anulada'],
  autorizada:             ['enviada_proveedor'],
  enviada_proveedor:      ['recibida_parcial', 'recibida_total'],
  recibida_parcial:       ['recibida_total'],
  recibida_total:         ['facturada'],
  facturada:              ['pago_autorizado'],
  pago_autorizado:        ['pagada'],
  pagada:                 [],
  anulada:                [],
}

// Autorizar/rechazar la OC al proveedor es del ADMINISTRADOR (2026-11-27, JC):
// antes era del gerente y el flujo quedaba truncado esperando un perfil que no
// opera el día a día. Mismo criterio que la nota de venta (ROLES_AUTORIZAN en
// pedidosController). Autorizar el PAGO sigue siendo del gerente — es el
// control de caja y no se mueve.
// Anular es administrativo (no compromete pago) — gerente o administrador.
const ROLES_REQUERIDOS = {
  autorizada:       ['administrador'],
  rechazada:        ['administrador'],
  pago_autorizado:  ['gerente'],
  anulada:          ['gerente', 'administrador', 'facturador'],
}

const TIPO_EVENTO = {
  pendiente_autorizacion: 'envio_autorizacion',
  autorizada:             'autorizacion',
  rechazada:              'rechazo',
  enviada_proveedor:      'envio_proveedor',
  recibida_total:         'recepcion_total',
  recibida_parcial:       'recepcion_parcial',
  facturada:              'registro_factura',
  pago_autorizado:        'autorizacion_pago',
  pagada:                 'pago',
  anulada:                'anulacion',
  borrador:               'modificacion',
}

// ── Endpoints ─────────────────────────────────────────────────────────────────

const getOCs = (req, res) => {
  try {
    const { estado, proveedor, fecha_desde, fecha_hasta, q, cliente_id, cotizacion_id } = req.query
    let sql = 'SELECT * FROM ordenes_compra WHERE 1=1'
    const params = []
    if (estado)      { sql += ' AND estado = ?';                                 params.push(estado) }
    if (proveedor)   { sql += ' AND LOWER(proveedor) LIKE LOWER(?)';             params.push(`%${proveedor}%`) }
    if (fecha_desde) { sql += ' AND fecha_emision >= ?';                         params.push(fecha_desde) }
    if (fecha_hasta) { sql += ' AND fecha_emision <= ?';                         params.push(fecha_hasta) }
    // cliente_id/cotizacion_id (2026-09-13, trazabilidad cotización↔OC): filtra
    // las OC de conveniencia ligadas a un cliente o cotización desde el
    // encabezado — usado por el picker "vincular OC" en la cotización.
    if (cliente_id)    { sql += ' AND cliente_id = ?';                           params.push(cliente_id) }
    if (cotizacion_id) { sql += ' AND cotizacion_id = ?';                        params.push(cotizacion_id) }
    if (q) {
      sql += ' AND (numero LIKE ? OR LOWER(proveedor) LIKE LOWER(?))'
      params.push(`%${q}%`, `%${q}%`)
    }
    sql += ' ORDER BY created_at DESC'
    const ocs = db.prepare(sql).all(...params)
    if (ocs.length === 0) return res.json([])

    // 2026-10-08 (pedido de JC, "el ERP está lento al navegar entre
    // pestañas"): esto antes hacía 2 consultas POR CADA fila (items +
    // cotizacion_numero) — con la lista creciendo, esa es la pantalla que
    // más se nota. Se batchea a 2 consultas totales con IN(...), sin cambiar
    // la forma de la respuesta.
    const ocIds = ocs.map(oc => oc.id)
    const phIds = ocIds.map(() => '?').join(',')
    const itemsByOc = {}
    for (const it of db.prepare(`SELECT * FROM oc_items WHERE oc_id IN (${phIds})`).all(...ocIds)) {
      if (!itemsByOc[it.oc_id]) itemsByOc[it.oc_id] = []
      itemsByOc[it.oc_id].push(it)
    }

    const cotizacionIds = [...new Set(ocs.map(oc => oc.cotizacion_id).filter(Boolean))]
    const cotNumeroPorId = {}
    if (cotizacionIds.length) {
      const phCot = cotizacionIds.map(() => '?').join(',')
      for (const c of db.prepare(`SELECT id, numero FROM cotizaciones WHERE id IN (${phCot})`).all(...cotizacionIds)) {
        cotNumeroPorId[c.id] = c.numero
      }
    }

    // Trazabilidad cotización↔OC (2026-09-13): número de cotización para
    // mostrar el badge "🔗 venta calzada" en la lista sin ir al detalle.
    res.json(ocs.map(oc => ({
      ...oc,
      items: itemsByOc[oc.id] || [],
      cotizacion_numero: oc.cotizacion_id ? (cotNumeroPorId[oc.cotizacion_id] || null) : null,
    })))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

const getOC = (req, res) => {
  try {
    const oc = db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(req.params.id)
    if (!oc) return res.status(404).json({ error: 'OC no encontrada' })
    // Cruce OC↔Cotización (2026-09-21): totales de la venta calzada y margen.
    res.json({ ...withDetails(oc), cruce_cotizacion: cruceParaCotizacion(oc.cotizacion_id) })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

const createOC = (req, res) => {
  try {
    const { proveedor_id, proveedor, fecha_requerida, medio_pago, observaciones, notas, items,
            cliente_id, cotizacion_id, pedido_id } = req.body
    if (!proveedor) return res.status(400).json({ error: 'Proveedor requerido' })
    if (!items || !items.length) return res.status(400).json({ error: 'Al menos un ítem es requerido' })

    const numero = generarNumeroOC()
    const id = uuidv4()
    const fecha = new Date().toISOString().split('T')[0]
    const usuario_id = req.user?.id
    const usuario_nombre = req.user?.nombre || req.user?.email

    const neto  = items.reduce((s, i) => s + (Number(i.precio_unitario || i.precio_compra_neto || 0) * Number(i.cantidad || 0)), 0)
    const iva   = Math.round(neto * 0.19)
    const total = neto + iva

    // cliente_id/cotizacion_id (2026-09-13, ventas calzadas): de conveniencia,
    // para poder ubicar "las OC de este cliente/cotización" desde el
    // encabezado — la liga real y autoritativa sigue siendo
    // cotizacion_items.oc_item_id, que se setea aparte al vincular cada línea.
    db.prepare(`INSERT INTO ordenes_compra
      (id, numero, proveedor_id, proveedor, estado, fecha_emision, fecha_requerida, neto, iva, total, observaciones, notas, usuario_creador_id, medio_pago, cliente_id, cotizacion_id, pedido_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, numero, proveedor_id || null, proveedor, 'borrador', fecha, fecha_requerida || null,
        neto, iva, total, observaciones || null, notas || null, usuario_id || null, medio_pago || 'Contado',
        cliente_id || null, cotizacion_id || null, pedido_id || null)

    for (const item of items) {
      const pu  = Number(item.precio_unitario || item.precio_compra_neto || 0)
      const qty = Number(item.cantidad || 0)
      db.prepare(`INSERT INTO oc_items (id, oc_id, codigo, descripcion, cantidad, precio_unitario, subtotal)
        VALUES (?,?,?,?,?,?,?)`)
        .run(uuidv4(), id, item.codigo || item.sku || '', item.descripcion || '', qty, pu, pu * qty)
    }

    logEvento(id, 'creacion', { usuario_id, usuario_nombre, estado_nuevo: 'borrador', detalle: `OC ${numero} creada` })

    res.status(201).json(withDetails(db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(id)))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// Crea una OC prellenada a partir de una cotización — el caso "ventas
// calzadas": licitación/venta ganada → se arma la OC al proveedor con las
// mismas líneas de la cotización, listas para negociar el precio de compra
// puntual. No liga automáticamente cada línea (eso requiere elegir proveedor
// y negociar precio primero) — deja la OC en 'borrador' con cliente_id/
// cotizacion_id seteados y los ítems prellenados desde la cotización, para
// que el usuario ajuste precios y la guarde. La liga línea-por-línea
// (cotizacion_items.oc_item_id) se hace después, con un PATCH aparte una vez
// que la OC ya tiene sus oc_items con id real.
// Flujo v2 (2026-09-24): la cotización ya NO emite OC al proveedor. Si la
// cotización ya tiene su nota de venta, se redirige a ella; si no, se pide
// crearla primero (lo que a su vez exige la OC del cliente adjunta).
const createOCDesdeCotizacion = (req, res) => {
  try {
    const pedido = db.prepare('SELECT id, numero FROM pedidos WHERE cotizacion_id = ?').get(req.params.cotizacionId)
    if (!pedido) {
      return res.status(400).json({
        codigo: 'REQUIERE_NOTA_PEDIDO',
        error: 'La OC al proveedor se emite desde la nota de venta. Crea primero la nota de venta (requiere la OC del cliente adjunta).',
      })
    }
    req.params.pedidoId = pedido.id
    return createOCDesdePedido(req, res)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

/**
 * Flujo v2 — OC al proveedor desde la NOTA DE VENTA.
 * Copia las líneas del pedido con el costo ya definido (respaldo del proveedor
 * si se adjuntó, precio de lista si no) y deja la OC ligada al pedido, al
 * cliente y a la cotización de origen, para que el cruce de margen siga igual.
 */
const createOCDesdePedido = (req, res) => {
  try {
    const pedido = db.prepare('SELECT * FROM pedidos WHERE id = ? OR numero = ?')
      .get(req.params.pedidoId, req.params.pedidoId)
    if (!pedido) return res.status(404).json({ error: 'Nota de venta no encontrada' })
    if (['rechazado', 'anulado'].includes(pedido.estado)) {
      return res.status(400).json({ error: `No se puede emitir una OC de una nota de venta ${pedido.estado}` })
    }
    // Compuerta (2026-09-24): la OC al proveedor recién se habilita cuando el
    // administrador autorizó la nota de venta.
    if (!['autorizado', 'oc_emitida', 'oc_validada'].includes(pedido.estado)) {
      return res.status(400).json({
        codigo: 'NO_AUTORIZADA',
        error: 'La nota de venta debe estar autorizada por el administrador antes de emitir la OC al proveedor.',
      })
    }

    const { proveedor_id, proveedor, fecha_requerida, medio_pago, observaciones, notas } = req.body || {}
    if (!proveedor) return res.status(400).json({ error: 'Proveedor requerido' })

    const pedItems = db.prepare('SELECT * FROM pedido_items WHERE pedido_id = ?').all(pedido.id)
    if (!pedItems.length) return res.status(400).json({ error: 'La nota de venta no tiene ítems' })

    // 2026-11-14 (JC): una venta puede abastecerse con más de una OC. La OC
    // puede traer solo ALGUNAS líneas de la nota de venta (items); si no trae
    // ninguna, toma lo que aún no está cubierto por otra OC vigente. Nunca se
    // puede pedir más de lo pendiente — así no nacen OC duplicadas.
    const cob = coberturaPedido(pedido.id)
    const porCodigo = new Map(cob.lineas.map(l => [norm(l.codigo), l]))
    let items = []
    if (Array.isArray(req.body?.items) && req.body.items.length) {
      const pedidoEnEstaOc = new Map()
      for (const it of req.body.items) {
        const k = norm(it.codigo || it.sku)
        const qty = Number(it.cantidad) || 0
        if (qty <= 0) continue
        const linea = porCodigo.get(k)
        if (!linea) {
          return res.status(400).json({
            codigo: 'LINEA_AJENA',
            error: `El SKU ${it.codigo || it.sku} no es parte de la nota de venta ${pedido.numero}`,
          })
        }
        const acumulado = (pedidoEnEstaOc.get(k) || 0) + qty
        if (acumulado > linea.pendiente + 1e-9) {
          return res.status(400).json({
            codigo: 'EXCEDE_PENDIENTE',
            error: `${linea.codigo}: la nota de venta pide ${linea.cantidad}, ya hay ${linea.en_oc} en OC vigentes y quedan ${linea.pendiente} por pedir (se intentó ${acumulado})`,
            cobertura: cob,
          })
        }
        pedidoEnEstaOc.set(k, acumulado)
        const precio = (it.precio_unitario ?? it.precio_compra_neto)
        items.push({
          codigo: linea.codigo, descripcion: it.descripcion || linea.descripcion, cantidad: qty,
          precio_unitario: (precio === undefined || precio === null || precio === '') ? linea.costo_unitario : Number(precio) || 0,
        })
      }
      if (!items.length) return res.status(400).json({ error: 'Ninguna línea tiene cantidad mayor a 0' })
    } else {
      // Costo de compra sugerido: el respaldo del proveedor si se adjuntó,
      // si no el precio de lista que ya quedó guardado en la línea.
      items = cob.lineas.filter(l => l.pendiente > 0).map(l => ({
        codigo: l.codigo, descripcion: l.descripcion, cantidad: l.pendiente, precio_unitario: l.costo_unitario,
      }))
      if (!items.length) {
        return res.status(400).json({
          codigo: 'SIN_PENDIENTE',
          error: `Todas las líneas de ${pedido.numero} ya están cubiertas por una OC vigente`,
          cobertura: cob,
        })
      }
    }

    req.body = { proveedor_id, proveedor, fecha_requerida, medio_pago, observaciones, notas,
                 cliente_id: pedido.cliente_id, cotizacion_id: pedido.cotizacion_id || null,
                 pedido_id: pedido.id, items }

    // La OC recién creada mueve la nota de venta a "OC emitida".
    const jsonOriginal = res.json.bind(res)
    res.json = (payload) => {
      try {
        if (payload?.id && pedido.estado === 'autorizado') {
          db.prepare("UPDATE pedidos SET estado = 'oc_emitida', updated_at = datetime('now') WHERE id = ?").run(pedido.id)
        }
      } catch { /* no bloquear la creación de la OC por esto */ }
      return jsonOriginal(payload)
    }
    return createOC(req, res)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}


const updateOC = (req, res) => {
  try {
    const oc = db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(req.params.id)
    if (!oc) return res.status(404).json({ error: 'OC no encontrada' })
    if (oc.estado !== 'borrador') {
      return res.status(400).json({ error: `Solo se puede editar una OC en estado borrador (estado actual: ${oc.estado})` })
    }

    const { proveedor_id, proveedor, fecha_requerida, medio_pago, notas, observaciones, items } = req.body
    const usuario_id = req.user?.id
    const usuario_nombre = req.user?.nombre || req.user?.email

    // OC calzada a una nota de venta: al editar, las líneas que son de la venta
    // no pueden exceder lo pendiente (sin contar esta misma OC).
    if (items && oc.pedido_id) {
      const cob = coberturaPedido(oc.pedido_id, { excluirOcId: oc.id })
      const porCodigo = new Map(cob.lineas.map(l => [norm(l.codigo), l]))
      const enEstaOc = new Map()
      for (const it of items) {
        const k = norm(it.codigo)
        const linea = porCodigo.get(k)
        if (!linea) continue
        const acumulado = (enEstaOc.get(k) || 0) + (Number(it.cantidad) || 0)
        if (acumulado > linea.pendiente + 1e-9) {
          return res.status(400).json({
            codigo: 'EXCEDE_PENDIENTE',
            error: `${linea.codigo}: la nota de venta pide ${linea.cantidad} y otras OC vigentes ya cubren ${linea.en_oc}; esta OC puede llevar hasta ${linea.pendiente}`,
          })
        }
        enEstaOc.set(k, acumulado)
      }
    }

    let neto = oc.neto, iva = oc.iva, total = oc.total
    if (items) {
      neto  = items.reduce((s, i) => s + (Number(i.precio_unitario || 0) * Number(i.cantidad || 0)), 0)
      iva   = Math.round(neto * 0.19)
      total = neto + iva
    }

    db.prepare(`UPDATE ordenes_compra SET
      proveedor_id = COALESCE(?, proveedor_id),
      proveedor    = COALESCE(?, proveedor),
      fecha_requerida = COALESCE(?, fecha_requerida),
      medio_pago   = COALESCE(?, medio_pago),
      observaciones = ?,
      notas = COALESCE(?, notas),
      neto = ?, iva = ?, total = ?,
      updated_at = datetime('now')
      WHERE id = ?`)
      .run(proveedor_id || null, proveedor || null, fecha_requerida || null,
        medio_pago || null, observaciones !== undefined ? observaciones : oc.observaciones,
        notas || null, neto, iva, total, oc.id)

    if (items) {
      db.prepare('DELETE FROM oc_items WHERE oc_id = ?').run(oc.id)
      for (const item of items) {
        const pu  = Number(item.precio_unitario || 0)
        const qty = Number(item.cantidad || 0)
        db.prepare(`INSERT INTO oc_items (id, oc_id, codigo, descripcion, cantidad, precio_unitario, subtotal)
          VALUES (?,?,?,?,?,?,?)`)
          .run(uuidv4(), oc.id, item.codigo || '', item.descripcion || '', qty, pu, pu * qty)
      }
    }

    logEvento(oc.id, 'modificacion', { usuario_id, usuario_nombre, detalle: 'OC editada' })
    res.json(withDetails(db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(oc.id)))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

const patchEstadoOC = (req, res) => {
  try {
    const oc = db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(req.params.id)
    if (!oc) return res.status(404).json({ error: 'OC no encontrada' })

    const { nuevo_estado, motivo_rechazo, observaciones, cuenta_bancaria, forma_pago } = req.body
    const usuario_id = req.user?.id
    const usuario_nombre = req.user?.nombre || req.user?.email
    if (!nuevo_estado) return res.status(400).json({ error: 'nuevo_estado es requerido' })

    const estadoActual = oc.estado
    const transValidas = TRANSICIONES[estadoActual] || []
    if (!transValidas.includes(nuevo_estado)) {
      return res.status(400).json({
        error: `Transición inválida: ${estadoActual} → ${nuevo_estado}. Permitidas: [${transValidas.join(', ') || 'ninguna'}]`,
      })
    }

    // Rol verificado desde el token (req.user), nunca desde un valor que envíe el cliente en el body.
    const rolesNecesarios = ROLES_REQUERIDOS[nuevo_estado]
    if (rolesNecesarios && !rolesNecesarios.includes(req.user?.rol)) {
      return res.status(403).json({ error: `Solo ${rolesNecesarios.join('/')} puede cambiar a ${nuevo_estado}` })
    }

    if (nuevo_estado === 'rechazada' && !motivo_rechazo) {
      return res.status(400).json({ error: 'motivo_rechazo es obligatorio al rechazar' })
    }
    if (nuevo_estado === 'pagada' && !oc.numero_factura) {
      return res.status(400).json({ error: 'La OC debe tener factura registrada antes de marcarse como pagada' })
    }

    const hoy = new Date().toISOString().split('T')[0]
    const cols = ["estado = ?", "updated_at = datetime('now')"]
    const vals = [nuevo_estado]

    if (nuevo_estado === 'autorizada') {
      cols.push('fecha_autorizacion = ?', 'autorizado_por = ?')
      vals.push(new Date().toISOString(), usuario_nombre || usuario_id || null)
    }
    if (nuevo_estado === 'rechazada') {
      cols.push('fecha_rechazo = ?', 'motivo_rechazo = ?')
      vals.push(hoy, motivo_rechazo)
    }
    if (nuevo_estado === 'borrador') {
      cols.push('motivo_rechazo = NULL')
    }
    if (nuevo_estado === 'enviada_proveedor') {
      cols.push('fecha_emision = COALESCE(fecha_emision, ?)')
      vals.push(hoy)
    }
    if (nuevo_estado === 'pago_autorizado') {
      if (forma_pago) { cols.push('forma_pago = ?'); vals.push(forma_pago) }
      if (cuenta_bancaria) { cols.push('cuenta_bancaria = ?'); vals.push(cuenta_bancaria) }
    }
    if (nuevo_estado === 'pagada') {
      cols.push('fecha_pago = ?')
      vals.push(hoy)
      if (forma_pago) { cols.push('forma_pago = ?'); vals.push(forma_pago) }
      if (cuenta_bancaria) { cols.push('cuenta_bancaria = ?'); vals.push(cuenta_bancaria) }
    }
    // Observaciones: se acumulan como bitácora, sin pisar lo ya escrito.
    if (observaciones && observaciones.trim()) {
      const etiquetas = { autorizada: 'Autorización', pago_autorizado: 'Autorización de pago', pagada: 'Pago' }
      const etiqueta = etiquetas[nuevo_estado] || nuevo_estado
      const linea = `[${etiqueta} · ${usuario_nombre || 'usuario'} · ${hoy}] ${observaciones.trim()}`
      cols.push("observaciones = TRIM(COALESCE(observaciones || char(10), '') || ?)")
      vals.push(linea)
    }
    vals.push(oc.id)

    const ejecutar = db.transaction(() => {
      db.prepare(`UPDATE ordenes_compra SET ${cols.join(', ')} WHERE id = ?`).run(...vals)

      // Al autorizar el pago, la CxP de esta OC pasa a "pago_autorizado" (antes quedaba "pendiente").
      if (nuevo_estado === 'pago_autorizado') {
        db.prepare("UPDATE facturas_cxp SET estado = 'pago_autorizado' WHERE oc_id = ? AND estado != 'pagada'").run(oc.id)
      }

      // Al autorizar el pago se registra el egreso y se cierra la CxP asociada.
      //
      // OJO: si la OC ya tiene su factura registrada (registrarFactura() más
      // arriba), ESA inserción ya generó el egreso real en caja_movimientos
      // (origen_tabla='facturas_proveedor'). Insertar OTRO egreso acá —como
      // se hacía antes— duplicaba el mismo pago dos veces (encontrado el
      // 09-sep-2026 en producción: OC-2026-0001 y OC-2026-0006 quedaron
      // contadas por $207.024 y $84.478 cada una DOS veces). Ahora: si existe
      // una factura de esta OC con egreso en caja_movimientos, solo se
      // confirma esa fila (por si seguía 'proyectada'); si no existe
      // (OC pagada sin pasar por factura), se insta como antes.
      if (nuevo_estado === 'pagada') {
        try {
          const cuentaFinal = cuenta_bancaria || oc.cuenta_bancaria || null
          const facturaExistente = db.prepare(`
            SELECT cm.id FROM caja_movimientos cm
            JOIN facturas_proveedor fp ON fp.id = cm.origen_id AND cm.origen_tabla = 'facturas_proveedor'
            WHERE fp.oc_id = ?
          `).get(oc.id)
          if (facturaExistente) {
            db.prepare(`
              UPDATE caja_movimientos SET estado = 'confirmado', fecha_pago = ?, cuenta_bancaria = COALESCE(cuenta_bancaria, ?)
              WHERE id = ?
            `).run(hoy, cuentaFinal, facturaExistente.id)
          } else {
            const descripcion = [`OC ${oc.numero} · ${oc.proveedor}`, forma_pago ? `(${forma_pago})` : null]
              .filter(Boolean).join(' ')
            db.prepare(`INSERT INTO caja_movimientos
              (tipo, categoria, descripcion, monto, fecha_registro, fecha_pago, estado, origen_tabla, origen_id, cuenta_bancaria)
              VALUES ('egreso','Compra proveedor',?,?,?,?,'confirmado','ordenes_compra',?,?)`)
              .run(descripcion, oc.total, hoy, hoy, oc.id, cuentaFinal)
          }
        } catch (_) {}
        try {
          db.prepare("UPDATE facturas_cxp SET estado = 'pagada', fecha_pago = ? WHERE oc_id = ?").run(hoy, oc.id)
        } catch (_) {}
      }
    })
    ejecutar()

    const detalleExtra = nuevo_estado === 'rechazada'
      ? `Rechazada: ${motivo_rechazo}`
      : [
          forma_pago ? `Modo de pago: ${forma_pago}` : null,
          cuenta_bancaria ? `Cuenta: ${cuenta_bancaria}` : null,
          observaciones && observaciones.trim() ? `Obs: ${observaciones.trim()}` : null,
        ].filter(Boolean).join(' · ') || null

    logEvento(oc.id, TIPO_EVENTO[nuevo_estado] || 'modificacion', {
      usuario_id, usuario_nombre,
      estado_anterior: estadoActual,
      estado_nuevo: nuevo_estado,
      detalle: detalleExtra,
    })

    res.json(withDetails(db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(oc.id)))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

const registrarRecepcionOC = (req, res) => {
  try {
    const oc = db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(req.params.id)
    if (!oc) return res.status(404).json({ error: 'OC no encontrada' })

    const estadosValidos = ['enviada_proveedor', 'recibida_parcial']
    if (!estadosValidos.includes(oc.estado)) {
      return res.status(400).json({ error: `Recepción no permitida desde estado ${oc.estado}` })
    }

    const { observacion, lineas } = req.body
    const usuario_receptor_id = req.user?.id
    const usuario_nombre = req.user?.nombre || req.user?.email
    if (!lineas || !lineas.length) return res.status(400).json({ error: 'Se requiere al menos una línea' })
    const lineasFiltradas = lineas.filter(l => Number(l.cantidad_recibida) > 0)
    if (!lineasFiltradas.length) return res.status(400).json({ error: 'Ninguna línea tiene cantidad > 0' })

    const advertencias = []

    const ejecutar = db.transaction(() => {
      const recepcionId = uuidv4()
      db.prepare('INSERT INTO recepciones_oc (id, oc_id, fecha_recepcion, usuario_receptor_id, observacion) VALUES (?,?,?,?,?)')
        .run(recepcionId, oc.id, new Date().toISOString().split('T')[0], usuario_receptor_id || null, observacion || null)

      for (const linea of lineasFiltradas) {
        const item = db.prepare('SELECT * FROM oc_items WHERE id = ?').get(linea.linea_oc_id)
        if (!item) { advertencias.push(`Línea ${linea.linea_oc_id} no encontrada`); continue }

        const cantRecibida  = Math.round(Number(linea.cantidad_recibida))
        const maxPendiente  = item.cantidad - (item.cantidad_recibida_total || 0)
        const cantReal      = Math.min(cantRecibida, maxPendiente)
        if (cantReal <= 0) { advertencias.push(`SKU ${item.codigo}: ya recibido al 100%`); continue }

        db.prepare('INSERT INTO recepciones_oc_lineas (id, recepcion_id, linea_oc_id, cantidad_recibida) VALUES (?,?,?,?)')
          .run(uuidv4(), recepcionId, item.id, cantReal)
        db.prepare('UPDATE oc_items SET cantidad_recibida_total = COALESCE(cantidad_recibida_total, 0) + ? WHERE id = ?')
          .run(cantReal, item.id)

        const prod = db.prepare(
          'SELECT codigo_sku, MAX(descripcion) AS descripcion, MAX(COALESCE(stock_actual,0)) AS stock_actual FROM lista_precios WHERE codigo_sku = ? GROUP BY codigo_sku'
        ).get(item.codigo)
        if (!prod) { advertencias.push(`SKU ${item.codigo} no encontrado en lista_precios — stock no actualizado`); continue }
        const stockAnterior = prod.stock_actual ?? 0
        const stockNuevo    = stockAnterior + cantReal
        db.prepare('UPDATE lista_precios SET stock_actual = ? WHERE codigo_sku = ?').run(stockNuevo, item.codigo)
        try {
          db.prepare('INSERT INTO movimientos_stock (id, producto_id, codigo, descripcion, tipo, cantidad, stock_anterior, stock_nuevo, motivo, referencia) VALUES (?,?,?,?,?,?,?,?,?,?)')
            .run(uuidv4(), prod.codigo_sku, prod.codigo_sku, prod.descripcion, 'entrada', cantReal, stockAnterior, stockNuevo, 'recepcion_oc', oc.numero)
        } catch (_) {}
      }

      const itemsActualizados = db.prepare('SELECT * FROM oc_items WHERE oc_id = ?').all(oc.id)
      const todasCompletas    = itemsActualizados.every(i => (i.cantidad_recibida_total || 0) >= i.cantidad)
      const nuevoEstado       = todasCompletas ? 'recibida_total' : 'recibida_parcial'

      db.prepare("UPDATE ordenes_compra SET estado = ?, fecha_entrega = ?, updated_at = datetime('now') WHERE id = ?")
        .run(nuevoEstado, new Date().toISOString().split('T')[0], oc.id)

      // CxP pendiente en cuanto queda completamente recibida (a la espera de la factura)
      if (todasCompletas) {
        try {
          db.prepare(`INSERT OR IGNORE INTO facturas_cxp (id, numero, proveedor_id, proveedor, oc_id, oc_numero, monto, fecha_emision, fecha_vencimiento, estado)
            VALUES (?,?,?,?,?,?,?,?,?,?)`)
            .run(uuidv4(), `CXP-${oc.numero}`, oc.proveedor_id || null, oc.proveedor, oc.id, oc.numero, oc.total,
              new Date().toISOString().split('T')[0], oc.fecha_vencimiento || null, 'pendiente')
        } catch (_) {}
      }

      logEvento(oc.id, todasCompletas ? 'recepcion_total' : 'recepcion_parcial', {
        usuario_id: usuario_receptor_id,
        usuario_nombre,
        estado_anterior: oc.estado,
        estado_nuevo: nuevoEstado,
        detalle: todasCompletas ? 'OC recibida al 100%' : 'Recepción parcial registrada',
      })
    })

    ejecutar()
    res.json({ ...withDetails(db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(oc.id)), advertencias })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

const getRecepcionesOC = (req, res) => {
  try {
    const recepciones = db.prepare('SELECT * FROM recepciones_oc WHERE oc_id = ? ORDER BY created_at DESC').all(req.params.id)
    res.json(recepciones.map(r => ({
      ...r,
      lineas: db.prepare(`
        SELECT rol.*, oi.codigo, oi.descripcion, oi.cantidad
        FROM recepciones_oc_lineas rol
        JOIN oc_items oi ON oi.id = rol.linea_oc_id
        WHERE rol.recepcion_id = ?
      `).all(r.id),
    })))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// Registro de la factura del proveedor — habilita el paso a "pago_autorizado".
const registrarFactura = (req, res) => {
  try {
    const oc = db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(req.params.id)
    if (!oc) return res.status(404).json({ error: 'OC no encontrada' })
    if (!['recibida_total', 'recibida_parcial'].includes(oc.estado)) {
      return res.status(400).json({ error: `Solo se puede facturar desde recibida_total o recibida_parcial (estado actual: ${oc.estado})` })
    }

    const { numero_factura, fecha_factura, fecha_vencimiento_pago, monto_total, modo_pago } = req.body
    if (!numero_factura || !fecha_factura || !fecha_vencimiento_pago || !monto_total || !modo_pago) {
      return res.status(400).json({ error: 'numero_factura, fecha_factura, fecha_vencimiento_pago, monto_total y modo_pago son requeridos' })
    }

    const hoy = new Date().toISOString().split('T')[0]
    const prov = oc.proveedor_id ? db.prepare('SELECT razon_social FROM proveedores WHERE id = ?').get(oc.proveedor_id) : null
    const provNombre = prov?.razon_social || oc.proveedor || 'Proveedor'
    const usuario_id = req.user?.id
    const usuario_nombre = req.user?.nombre || req.user?.email

    const ejecutar = db.transaction(() => {
      const factId = uuidv4()
      try {
        db.prepare(`INSERT INTO facturas_proveedor
          (id, oc_id, numero_factura, fecha_factura, fecha_vencimiento_pago, monto_total, modo_pago, estado_pago, usuario_registro_id)
          VALUES (?,?,?,?,?,?,?,?,?)`)
          .run(factId, oc.id, numero_factura, fecha_factura, fecha_vencimiento_pago, Number(monto_total),
            modo_pago, 'pendiente', usuario_id || null)
      } catch (_) {}

      db.prepare("UPDATE ordenes_compra SET estado = 'facturada', numero_factura = ?, fecha_factura = ?, updated_at = datetime('now') WHERE id = ?")
        .run(numero_factura, fecha_factura, oc.id)

      // Regla del Flujo de Caja (2026-09-11): "confirmado" significa
      // literalmente pagada — no una fecha de vencimiento que ya pasó. Antes
      // esta fila nacía 'confirmado' si el vencimiento ya era hoy o antes
      // (esReal = fecha_vencimiento_pago <= hoy), lo que podía mostrar una
      // factura como pagada sin estarlo. Ahora siempre nace 'proyectado'; el
      // único lugar que la pasa a 'confirmado' es marcar la OC como 'pagada'
      // más abajo (línea ~318), que es el pago real.
      try {
        db.prepare(`INSERT INTO caja_movimientos
          (tipo, categoria, descripcion, monto, fecha_registro, fecha_pago, estado, origen_tabla, origen_id)
          VALUES (?,?,?,?,?,?,?,?,?)`)
          .run('egreso', 'Compra proveedor', `Fac. N° ${numero_factura} · ${provNombre}`,
            Number(monto_total), hoy, fecha_vencimiento_pago, 'proyectado',
            'facturas_proveedor', factId)
      } catch (_) {}

      try {
        const cxpExiste = db.prepare('SELECT id FROM facturas_cxp WHERE oc_id = ?').get(oc.id)
        if (cxpExiste) {
          db.prepare("UPDATE facturas_cxp SET numero = ?, monto = ?, fecha_emision = ?, fecha_vencimiento = ? WHERE oc_id = ?")
            .run(numero_factura, Number(monto_total), fecha_factura, fecha_vencimiento_pago, oc.id)
        } else {
          db.prepare(`INSERT INTO facturas_cxp (id, numero, proveedor_id, proveedor, oc_id, oc_numero, monto, fecha_emision, fecha_vencimiento, estado)
            VALUES (?,?,?,?,?,?,?,?,?,?)`)
            .run(uuidv4(), numero_factura, oc.proveedor_id || null, oc.proveedor, oc.id, oc.numero,
              Number(monto_total), fecha_factura, fecha_vencimiento_pago, 'pendiente')
        }
      } catch (_) {}

      logEvento(oc.id, 'registro_factura', {
        usuario_id, usuario_nombre, estado_anterior: oc.estado, estado_nuevo: 'facturada',
        detalle: `Factura ${numero_factura} registrada`,
      })
    })
    ejecutar()

    res.status(201).json(withDetails(db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(oc.id)))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

const getPendientesFacturar = (req, res) => {
  try {
    const ocs = db.prepare(`
      SELECT * FROM ordenes_compra WHERE estado IN ('recibida_total', 'recibida_parcial')
      ORDER BY created_at DESC
    `).all()
    res.json(ocs.map(oc => ({
      ...oc,
      items: db.prepare('SELECT * FROM oc_items WHERE oc_id = ?').all(oc.id),
    })))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

const generarPdfOC = (req, res) => {
  try {
    const oc = db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(req.params.id)
    if (!oc) return res.status(404).json({ error: 'OC no encontrada' })
    const items = db.prepare('SELECT * FROM oc_items WHERE oc_id = ? ORDER BY rowid').all(oc.id)
    const neto  = oc.neto  || items.reduce((s, i) => s + (i.subtotal || 0), 0)
    const iva   = oc.iva   || Math.round(neto * 0.19)
    const total = oc.total || neto + iva

    const fmt = (n) => new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP', maximumFractionDigits: 0 }).format(n || 0)

    const rowsHtml = items.map(i => `
      <tr>
        <td>${i.codigo || ''}</td>
        <td>${i.descripcion || ''}</td>
        <td style="text-align:center">${i.cantidad}</td>
        <td style="text-align:right">${fmt(i.precio_unitario)}</td>
        <td style="text-align:right">${fmt(i.subtotal)}</td>
      </tr>`).join('')

    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.send(`<!DOCTYPE html><html lang="es"><head>
<meta charset="UTF-8"><title>OC ${oc.numero}</title>
<style>
  body{font-family:Arial,sans-serif;margin:40px;color:#1a1a2e;font-size:13px}
  h1{font-size:22px;margin:0}
  .header{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:24px;border-bottom:2px solid #1a1a2e;padding-bottom:12px}
  .info-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px 32px;margin-bottom:24px}
  .info-row{display:flex;gap:8px}.info-label{font-weight:bold;min-width:130px}
  table{width:100%;border-collapse:collapse;margin-bottom:16px}
  th{background:#1a1a2e;color:#fff;padding:8px 10px;text-align:left;font-size:12px}
  td{padding:7px 10px;border-bottom:1px solid #e5e5e5}
  .totals{margin-left:auto;width:260px}
  .totals td{padding:5px 10px}
  .totals .total-row td{font-weight:bold;font-size:15px;border-top:2px solid #1a1a2e}
  .estado{display:inline-block;padding:3px 10px;border-radius:20px;font-size:12px;font-weight:bold;background:#e0f2fe;color:#0369a1}
  .print-btn{position:fixed;bottom:24px;right:24px;background:#1a1a2e;color:#fff;border:none;padding:10px 20px;border-radius:8px;cursor:pointer;font-size:14px}
  @media print{.print-btn{display:none}}
</style></head><body>
<div class="header">
  <div><h1>Orden de Compra</h1><div style="font-size:20px;font-weight:bold;color:#0369a1">${oc.numero}</div></div>
  <div style="text-align:right"><div style="font-size:11px;color:#666">Estado</div><span class="estado">${oc.estado}</span></div>
</div>
<div class="info-grid">
  <div class="info-row"><span class="info-label">Proveedor:</span><span>${oc.proveedor || '—'}</span></div>
  <div class="info-row"><span class="info-label">Fecha emisión:</span><span>${oc.fecha_emision || '—'}</span></div>
  <div class="info-row"><span class="info-label">Fecha requerida:</span><span>${oc.fecha_requerida || '—'}</span></div>
  <div class="info-row"><span class="info-label">Medio de pago:</span><span>${oc.medio_pago || '—'}</span></div>
  ${oc.observaciones ? `<div class="info-row" style="grid-column:1/-1"><span class="info-label">Observaciones:</span><span>${oc.observaciones}</span></div>` : ''}
</div>
<table>
  <thead><tr><th>SKU</th><th>Descripción</th><th style="text-align:center">Cant.</th><th style="text-align:right">P. Unit. Neto</th><th style="text-align:right">Subtotal</th></tr></thead>
  <tbody>${rowsHtml}</tbody>
</table>
<table class="totals">
  <tr><td>Neto</td><td style="text-align:right">${fmt(neto)}</td></tr>
  <tr><td>IVA (19%)</td><td style="text-align:right">${fmt(iva)}</td></tr>
  <tr class="total-row"><td>TOTAL</td><td style="text-align:right">${fmt(total)}</td></tr>
</table>
<button class="print-btn" onclick="window.print()">🖨 Imprimir / Guardar PDF</button>
</body></html>`)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

const enviarEmailOC = async (req, res) => {
  try {
    const oc = db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(req.params.id)
    if (!oc) return res.status(404).json({ error: 'OC no encontrada' })

    const { email_destino, mensaje_adicional } = req.body
    if (!email_destino) return res.status(400).json({ error: 'email_destino es requerido' })

    const items    = db.prepare('SELECT * FROM oc_items WHERE oc_id = ? ORDER BY rowid').all(oc.id)
    const neto     = oc.neto  || items.reduce((s, i) => s + (i.subtotal || 0), 0)
    const iva      = oc.iva   || Math.round(neto * 0.19)
    const total    = oc.total || neto + iva
    const fmt = (n) => new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP', maximumFractionDigits: 0 }).format(n || 0)

    const rowsHtml = items.map(i => `<tr><td>${i.codigo}</td><td>${i.descripcion}</td><td>${i.cantidad}</td><td>${fmt(i.precio_unitario)}</td><td>${fmt(i.subtotal)}</td></tr>`).join('')

    const transporter = nodemailer.createTransport({
      host:   process.env.SMTP_HOST   || 'smtp.gmail.com',
      port:   Number(process.env.SMTP_PORT || 587),
      secure: false,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    })

    // 2026-10-08 (pedido de JC): el remitente visible y el Reply-To pasan a
    // ser los del usuario logeado, aunque el envío siga saliendo por la
    // cuenta SMTP única — así las respuestas del proveedor le llegan a quien
    // mandó el correo, no a un buzón genérico.
    const remitenteNombre = req.user?.nombre ? `${req.user.nombre} · RMG Auto Parts` : 'RMG Auto Parts'
    const replyTo = req.user?.email || undefined

    await transporter.sendMail({
      from:    `"${remitenteNombre}" <${process.env.SMTP_USER || 'no-reply@rmgautoparts.cl'}>`,
      ...(replyTo ? { replyTo } : {}),
      to:      email_destino,
      subject: `Orden de Compra ${oc.numero} — RMG Auto Parts`,
      html: `<div style="font-family:Arial,sans-serif;max-width:700px">
        <h2>Orden de Compra ${oc.numero}</h2>
        <p><strong>Proveedor:</strong> ${oc.proveedor}</p>
        <p><strong>Fecha requerida:</strong> ${oc.fecha_requerida || 'Por coordinar'}</p>
        ${mensaje_adicional ? `<p>${mensaje_adicional}</p>` : ''}
        <table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;width:100%">
          <thead style="background:#1a1a2e;color:#fff"><tr><th>SKU</th><th>Descripción</th><th>Cant.</th><th>P.Unit Neto</th><th>Subtotal</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <p><strong>Neto: ${fmt(neto)}</strong> | IVA: ${fmt(iva)} | <strong>Total: ${fmt(total)}</strong></p>
      </div>`,
    })

    res.json({ ok: true, enviado_a: email_destino })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

const getImpactoEliminacion = (req, res) => {
  try {
    const oc = db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(req.params.id)
    if (!oc) return res.status(404).json({ error: 'OC no encontrada' })

    const recepciones = db.prepare('SELECT id FROM recepciones_oc WHERE oc_id = ?').all(oc.id)

    const movimientosStock = db.prepare(
      "SELECT * FROM movimientos_stock WHERE referencia = ? AND motivo = 'recepcion_oc' AND tipo = 'entrada'"
    ).all(oc.numero)

    const compraVinculada = db.prepare(
      'SELECT id, numero_oc, numero_factura, estado FROM compras WHERE oc_id = ?'
    ).get(oc.id)

    // Factura de proveedor registrada para esta OC (registrarFactura()) y su
    // egreso en caja_movimientos — ver nota en deleteOC() más abajo: si no se
    // limpian acá, quedan huérfanas en el Flujo de Caja para siempre (bug
    // encontrado el 11-sep-2026 con una OC de Vistony ya eliminada).
    const facturaVinculada = db.prepare(
      'SELECT id, numero_factura, monto_total FROM facturas_proveedor WHERE oc_id = ?'
    ).get(oc.id)

    const advertencias = []
    if (movimientosStock.length > 0) {
      advertencias.push(`Se revertirá el stock de ${movimientosStock.length} producto(s) que ingresaron con esta OC.`)
    }
    if (compraVinculada) {
      advertencias.push(`Existe una compra vinculada${compraVinculada.numero_factura ? ` (Factura: ${compraVinculada.numero_factura})` : ''}. La compra NO se eliminará, quedará desvinculada.`)
    }
    if (facturaVinculada) {
      advertencias.push(`Existe una factura de proveedor registrada (N° ${facturaVinculada.numero_factura}, $${facturaVinculada.monto_total}). Se eliminará junto con su egreso en el Flujo de Caja.`)
    }
    const estadosConStock = ['recibida_parcial', 'recibida_total', 'facturada', 'pago_autorizado', 'pagada']
    if (estadosConStock.includes(oc.estado)) {
      advertencias.push(`La OC estaba en estado ${oc.estado}. Verifica que el stock físico en bodega también haya sido corregido.`)
    }

    res.json({
      oc: { id: oc.id, numero: oc.numero, estado: oc.estado, proveedor: oc.proveedor, total: oc.total },
      tiene_recepciones: recepciones.length > 0,
      movimientos_stock: movimientosStock.map(m => ({
        codigo: m.codigo, descripcion: m.descripcion, cantidad: m.cantidad, fecha: m.created_at,
      })),
      tiene_compra_vinculada: !!compraVinculada,
      compra_id: compraVinculada?.id || null,
      tiene_factura_vinculada: !!facturaVinculada,
      factura_id: facturaVinculada?.id || null,
      puede_eliminar: puedeEliminar(oc, req.user),
      motivo_no_eliminar: puedeEliminar(oc, req.user) ? null : 'Con el pago autorizado, solo el gerente puede eliminar esta OC',
      advertencias,
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

const deleteOC = (req, res) => {
  try {
    const { confirmado } = req.body || {}
    if (!confirmado) return res.status(400).json({ error: 'Requiere confirmación: envía { confirmado: true }' })

    const oc = db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(req.params.id)
    if (!oc) return res.status(404).json({ error: 'OC no encontrada' })
    if (!puedeEliminar(oc, req.user)) {
      return res.status(403).json({ error: `La OC ${oc.numero} tiene el pago autorizado: solo el gerente puede eliminarla` })
    }

    const movimientosEntrada = db.prepare(
      "SELECT * FROM movimientos_stock WHERE referencia = ? AND motivo = 'recepcion_oc' AND tipo = 'entrada'"
    ).all(oc.numero)

    const compraVinculada = db.prepare('SELECT id FROM compras WHERE oc_id = ?').get(oc.id)

    // OJO 2026-09-11: hasta ahora deleteOC() borraba la OC (con CASCADE sobre
    // oc_items/recepciones/historial) pero dejaba huérfanas su factura de
    // proveedor (facturas_proveedor) y el egreso que esa factura ya había
    // escrito en caja_movimientos — ese egreso seguía apareciendo para
    // siempre en el Flujo de Caja como si fuera de una OC viva (encontrado
    // con una factura de Vistony de una OC ya eliminada). Ahora se limpian
    // las tres tablas relacionadas a la factura junto con la OC.
    const facturasVinculadas = db.prepare('SELECT id FROM facturas_proveedor WHERE oc_id = ?').all(oc.id)

    const stockRevertido = []

    const ejecutar = db.transaction(() => {
      for (const fact of facturasVinculadas) {
        try { db.prepare("DELETE FROM caja_movimientos WHERE origen_tabla = 'facturas_proveedor' AND origen_id = ?").run(fact.id) } catch (_) {}
      }
      try { db.prepare('DELETE FROM facturas_cxp WHERE oc_id = ?').run(oc.id) } catch (_) {}
      try { db.prepare('DELETE FROM facturas_proveedor WHERE oc_id = ?').run(oc.id) } catch (_) {}

      for (const mov of movimientosEntrada) {
        const prod = db.prepare(
          'SELECT codigo_sku, MAX(COALESCE(stock_actual,0)) AS stock_actual FROM lista_precios WHERE codigo_sku = ? GROUP BY codigo_sku'
        ).get(mov.codigo)
        if (!prod) continue

        const stockAnterior = prod.stock_actual
        const stockNuevo    = Math.max(0, stockAnterior - mov.cantidad)
        db.prepare('UPDATE lista_precios SET stock_actual = ? WHERE codigo_sku = ?').run(stockNuevo, mov.codigo)
        try {
          db.prepare(`INSERT INTO movimientos_stock
            (id, producto_id, codigo, descripcion, tipo, cantidad, stock_anterior, stock_nuevo, motivo, referencia)
            VALUES (?,?,?,?,?,?,?,?,?,?)`)
            .run(uuidv4(), mov.codigo, mov.codigo, mov.descripcion, 'ajuste', -mov.cantidad,
              stockAnterior, stockNuevo, `Reversión OC eliminada: ${oc.numero}`, oc.numero)
        } catch (_) {}
        stockRevertido.push({ codigo: mov.codigo, descripcion: mov.descripcion, cantidad_revertida: mov.cantidad })
      }

      if (compraVinculada) {
        try { db.prepare('UPDATE compras SET oc_id = NULL WHERE oc_id = ?').run(oc.id) } catch (_) {}
      }

      // CASCADE elimina oc_items, recepciones_oc, recepciones_oc_lineas, oc_historial
      db.prepare('DELETE FROM ordenes_compra WHERE id = ?').run(oc.id)
    })

    ejecutar()

    res.json({
      success: true,
      mensaje: `OC ${oc.numero} eliminada. Stock revertido en ${stockRevertido.length} producto(s).`
        + (facturasVinculadas.length ? ` ${facturasVinculadas.length} factura(s) de proveedor y su egreso en Flujo de Caja también se eliminaron.` : ''),
      stock_revertido: stockRevertido,
      compra_desvinculada: !!compraVinculada,
      facturas_eliminadas: facturasVinculadas.length,
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

// POST /api/oc/:id/actualizar-precios — (2026-10-23, pedido de JC) re-precia una OC ya emitida con el
// costo vigente de lista_precios (caso: lista PLATIN 01-10-2026 cargada después de emitir OC que ya
// debían ir con ella). Sirve en cualquier estado ANTES de la factura del proveedor (incluso recibida:
// la recepción no guarda costo, solo stock). Mantiene cantidades y lo ya recibido; recalcula neto/IVA/total,
// ajusta la CxP pendiente de esa OC y deja el detalle en el historial. Body opcional { simular: true }.
const ESTADOS_SIN_REPRECIO = ['facturada', 'pago_autorizado', 'pagada', 'anulada']
const actualizarPreciosOC = (req, res) => {
  try {
    if (!['gerente', 'administrador'].includes(req.user?.rol)) return res.status(403).json({ error: 'Solo gerente o administrador' })
    const oc = db.prepare('SELECT * FROM ordenes_compra WHERE id = ? OR numero = ?').get(req.params.id, req.params.id)
    if (!oc) return res.status(404).json({ error: 'OC no encontrada' })
    if (ESTADOS_SIN_REPRECIO.includes(oc.estado)) {
      return res.status(400).json({ error: `La OC está ${oc.estado}: el precio ya lo fija la factura del proveedor` })
    }
    const items = db.prepare('SELECT * FROM oc_items WHERE oc_id = ?').all(oc.id)
    const costoDe = db.prepare('SELECT MAX(costo_unidad_neto) c FROM lista_precios WHERE codigo_sku = ?')
    const cambios = []
    for (const it of items) {
      const c = costoDe.get(it.codigo)?.c
      if (!c || Number(c) === Number(it.precio_unitario)) continue
      cambios.push({ item_id: it.id, codigo: it.codigo, cantidad: it.cantidad, antes: it.precio_unitario, ahora: Number(c) })
    }
    const nuevoNeto = items.reduce((s, it) => {
      const ch = cambios.find(x => x.item_id === it.id)
      return s + (ch ? ch.ahora : Number(it.precio_unitario || 0)) * Number(it.cantidad || 0)
    }, 0)
    const resumen = { oc: oc.numero, estado: oc.estado, neto_antes: oc.neto, total_antes: oc.total,
      neto: nuevoNeto, iva: Math.round(nuevoNeto * 0.19), total: nuevoNeto + Math.round(nuevoNeto * 0.19), cambios }
    if (req.body?.simular || !cambios.length) return res.json({ ...resumen, aplicado: false })

    db.transaction(() => {
      for (const ch of cambios) {
        db.prepare('UPDATE oc_items SET precio_unitario = ?, subtotal = ? * cantidad WHERE id = ?').run(ch.ahora, ch.ahora, ch.item_id)
      }
      db.prepare("UPDATE ordenes_compra SET neto = ?, iva = ?, total = ?, updated_at = datetime('now') WHERE id = ?")
        .run(resumen.neto, resumen.iva, resumen.total, oc.id)
      db.prepare("UPDATE facturas_cxp SET monto = ? WHERE oc_id = ? AND estado = 'pendiente'").run(resumen.total, oc.id)
    })()
    logEvento(oc.id, 'actualizacion_precios', {
      usuario_id: req.user?.id, usuario_nombre: req.user?.nombre || req.user?.email,
      detalle: `Precios a lista vigente: ${cambios.map(x => `${x.codigo} ${x.antes}→${x.ahora}`).join(', ')}. Total ${oc.total}→${resumen.total}`,
    })
    res.json({ ...resumen, aplicado: true, orden: withDetails(db.prepare('SELECT * FROM ordenes_compra WHERE id = ?').get(oc.id)) })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
}

module.exports = {
  TRANSICIONES, ROLES_REQUERIDOS, ESTADOS_ELIMINA_SOLO_GERENTE,
  getOCs, getOC, createOC, updateOC, patchEstadoOC,
  registrarRecepcionOC, getRecepcionesOC, getPendientesFacturar, registrarFactura,
  generarPdfOC, enviarEmailOC,
  getImpactoEliminacion, deleteOC,
  createOCDesdeCotizacion,
  createOCDesdePedido,
  actualizarPreciosOC,
}
