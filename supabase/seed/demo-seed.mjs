#!/usr/bin/env node
/**
 * Demo data for the LOCAL Supabase stack (Docker, `supabase start`).
 *
 *   npm run db:seed
 *
 * - Refuses to run against anything but 127.0.0.1 / localhost.
 * - Re-runnable: wipes all reports, events and signature files, then
 *   recreates them. Demo users are created if missing (passwords reset).
 * - Dates are relative to "today", so the calendar always looks current.
 * - equipment_data is built from the app's own module defaults
 *   (src/constants/equipmentModules), loaded through Vite, so it always
 *   matches what the forms expect.
 */
import { execSync } from 'node:child_process'
import zlib from 'node:zlib'
import { createServer } from 'vite'
import { createClient } from '@supabase/supabase-js'

// ─── Connect (local only) ────────────────────────────────────────────
const status = JSON.parse(execSync('supabase status -o json', { stdio: ['ignore', 'pipe', 'ignore'] }).toString())
const URL = status.API_URL
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(URL)) {
  console.error(`Refusing to seed non-local Supabase at ${URL}`)
  process.exit(1)
}
const db = createClient(URL, status.SERVICE_ROLE_KEY, { auth: { persistSession: false } })

const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom', logLevel: 'silent' })
const { EQUIPMENT_MODULES } = await vite.ssrLoadModule('/src/constants/equipmentModules/index.js')
await vite.close()

const must = (res, what) => {
  if (res.error) throw new Error(`${what}: ${res.error.message}`)
  return res.data
}

// ─── Helpers ─────────────────────────────────────────────────────────
const DAY = 86400000
const today = new Date(new Date().toDateString())
const dateOf = offset => new Date(today.getTime() + offset * DAY)
const ymd = offset => {
  const d = dateOf(offset)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const ts = (offset, hhmm = '09:00') => new Date(`${ymd(offset)}T${hhmm}:00`).toISOString()

function deepMerge(base, over) {
  if (over === undefined) return base
  if (base && typeof base === 'object' && !Array.isArray(base) && over && typeof over === 'object' && !Array.isArray(over)) {
    const out = { ...base }
    for (const k of Object.keys(over)) out[k] = deepMerge(base[k], over[k])
    return out
  }
  return over
}
const allTrue = obj => Object.fromEntries(Object.keys(obj).map(k => [k, true]))
const allTrueExcept = (obj, ...skip) => Object.fromEntries(Object.keys(obj).map(k => [k, !skip.includes(k)]))

/** equipment_data = module defaults + overrides; checklists all checked unless overridden. */
function equipmentData(type, overrides = {}, { arrival = '08:30', departure = '11:30', partial = false } = {}) {
  const base = EQUIPMENT_MODULES[type].getDefaultData()
  const filled = { ...base }
  if (base.activities_checklist) filled.activities_checklist = partial ? allTrueExcept(base.activities_checklist, ...Object.keys(base.activities_checklist).slice(-3)) : allTrue(base.activities_checklist)
  if (base.tests) filled.tests = partial ? {} : allTrue(base.tests)
  if (base.execution_time) filled.execution_time = { arrival_time: arrival, departure_time: departure }
  if ('pending_execution' in base) filled.pending_execution = partial
  if ('maintenance_contracted' in base) filled.maintenance_contracted = true
  return deepMerge(filled, overrides)
}

// Tiny PNG encoder + a pen stroke, for realistic-looking client signatures.
function signaturePng(seed) {
  const W = 360, H = 120
  const px = new Uint8Array(W * H * 4)
  const dot = (x, y) => {
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const X = Math.round(x + dx), Y = Math.round(y + dy)
      if (X < 0 || Y < 0 || X >= W || Y >= H) continue
      const i = (Y * W + X) * 4
      px[i] = 20; px[i + 1] = 30; px[i + 2] = 80; px[i + 3] = 255
    }
  }
  const a = 1 + (seed % 3), b = 2 + (seed % 4)
  for (let t = 0; t <= 1; t += 0.0004) {
    const x = 30 + t * 290
    const y = 62 + Math.sin(t * Math.PI * (6 + a)) * 26 * Math.sin(t * Math.PI) + Math.cos(t * Math.PI * b * 3) * 8
    dot(x, y)
  }
  for (let t = 0; t <= 1; t += 0.002) dot(60 + t * 240, 96 - t * 6) // underline
  const raw = Buffer.alloc((W * 4 + 1) * H)
  for (let y = 0; y < H; y++) {
    raw[y * (W * 4 + 1)] = 0
    Buffer.from(px.buffer, y * W * 4, W * 4).copy(raw, y * (W * 4 + 1) + 1)
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = buf => { let c = 0xffffffff; for (const v of buf) c = crcTable[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ])
}

// ─── Users ───────────────────────────────────────────────────────────
const PASSWORD = 'Demo1234!'
const USERS = [
  { key: 'admin', email: 'admin@demo.local', full_name: 'Admin Demo', role: 'admin', phone: '8800-1000' },
  { key: 'tecnico', email: 'tecnico@demo.local', full_name: 'Técnico Demo', role: 'tecnico', phone: '8800-2000' },
  { key: 'carlos', email: 'carlos.rojas@demo.local', full_name: 'Carlos Rojas', role: 'tecnico', phone: '8800-3000' },
  { key: 'maria', email: 'maria.fernandez@demo.local', full_name: 'María Fernández', role: 'tecnico', phone: '8800-4000' },
]
const existing = must(await db.auth.admin.listUsers({ perPage: 1000 }), 'list users').users
const U = {}
for (const u of USERS) {
  let user = existing.find(e => e.email === u.email)
  if (user) {
    must(await db.auth.admin.updateUserById(user.id, { password: PASSWORD, ban_duration: 'none' }), `reset ${u.email}`)
  } else {
    user = must(await db.auth.admin.createUser({
      email: u.email, password: PASSWORD, email_confirm: true, user_metadata: { full_name: u.full_name },
    }), `create ${u.email}`).user
  }
  must(await db.from('profiles').update({ full_name: u.full_name, role: u.role, phone: u.phone, contact_email: u.email }).eq('id', user.id), `profile ${u.email}`)
  U[u.key] = { id: user.id, name: u.full_name }
}

// ─── Wipe previous demo content ──────────────────────────────────────
must(await db.from('service_reports').delete().not('id', 'is', null), 'wipe reports')
must(await db.from('service_events').delete().not('id', 'is', null), 'wipe events')
for (const bucket of ['signatures', 'report-pdfs']) {
  const dirs = must(await db.storage.from(bucket).list('', { limit: 1000 }), `list ${bucket}`)
  for (const d of dirs) {
    const files = must(await db.storage.from(bucket).list(d.name), `list ${bucket}/${d.name}`)
    if (files.length) must(await db.storage.from(bucket).remove(files.map(f => `${d.name}/${f.name}`)), `clear ${bucket}`)
  }
}

// ─── Clients (fictional) ─────────────────────────────────────────────
const C = {
  logistica: { client_name: 'Corporación Logística del Valle', client_address: 'Parque Industrial Zona Franca, Bodega 14, Heredia', client_phone: '2260-4410', client_email: 'mantenimiento@logisticadelvalle.example.com' },
  clinica: { client_name: 'Clínica Santa Lucía', client_address: 'Avenida 2, Calle 15, San José', client_phone: '2222-7788', client_email: 'ingenieria@clinicasantalucia.example.com' },
  hotel: { client_name: 'Hotel Brisas del Pacífico', client_address: 'Playa Hermosa, Guanacaste', client_phone: '2670-1200', client_email: 'operaciones@brisaspacifico.example.com' },
  datacenter: { client_name: 'NubeTica Data Center', client_address: 'Ultrapark II, Edificio C, La Aurora, Heredia', client_phone: '4000-3300', client_email: 'noc@nubetica.example.com' },
  super: { client_name: 'Supermercados La Cosecha', client_address: 'Centro Comercial Plaza Real, Alajuela', client_phone: '2440-9090', client_email: 'facilidades@lacosecha.example.com' },
  colegio: { client_name: 'Colegio Internacional Montealegre', client_address: 'Santa Ana, 300 m oeste de la iglesia', client_phone: '2282-5151', client_email: 'administracion@montealegre.example.com' },
}

// ─── Events ──────────────────────────────────────────────────────────
// [key, dayOffset, time, client, service_type, equipment_type, status, technicians, name, notes]
const EVENTS = [
  ['e1', -40, '08:00', 'datacenter', 'preventivo', 'ups', 'completado', ['tecnico', 'carlos'], 'Mantenimiento trimestral UPS sala A', 'Coordinar acceso con NOC 24 h antes.'],
  ['e2', -33, '09:00', 'clinica', 'preventivo', 'generador', 'completado', ['tecnico'], 'Preventivo planta eléctrica', 'Prueba con carga real, avisar a quirófanos.'],
  ['e3', -26, '13:30', 'hotel', 'correctivo', 'ac', 'completado', ['maria'], 'Falla en minisplit habitación 214', 'Huésped reporta que no enfría.'],
  ['e4', -19, '08:30', 'logistica', 'preventivo', 'tablero', 'completado', ['carlos', 'tecnico'], 'Termografía tablero principal', null],
  ['e5', -12, '10:00', 'datacenter', 'preventivo', 'bateria', 'completado', ['tecnico'], 'Medición de banco de baterías', 'Llevar analizador de impedancia.'],
  ['e6', -8, '14:00', 'super', 'correctivo', 'ac', 'cancelado', ['maria'], 'Revisión cámara de frío', 'Cliente canceló: proveedor del equipo atendió en garantía.'],
  ['e7', -5, '07:30', 'clinica', 'preventivo', 'ats', 'completado', ['tecnico', 'carlos'], 'Pruebas de transferencia ATS', 'Ventana de mantenimiento 07:30–10:00.'],
  ['e8', -2, '09:00', 'colegio', 'arranque', 'ups', 'completado', ['tecnico'], 'Arranque UPS laboratorio de cómputo', null],
  ['e9', 0, '08:00', 'logistica', 'correctivo', 'generador', 'en_progreso', ['tecnico'], 'Generador no arranca en automático', 'Reportado por guarda de seguridad.'],
  ['e10', 0, '13:00', 'hotel', 'preventivo', 'ac', 'en_progreso', ['maria', 'carlos'], 'Preventivo AC áreas comunes', 'Lobby, restaurante y gimnasio.'],
  ['e11', 2, '08:00', 'datacenter', 'preventivo', 'ac', 'pendiente', ['carlos'], 'Preventivo unidades CRAC', null],
  ['e12', 4, '10:30', 'super', 'preventivo', 'tablero', 'pendiente', ['tecnico'], 'Revisión de tableros de distribución', null],
  ['e13', 7, '08:00', 'clinica', 'preventivo', 'ups', 'pendiente', ['tecnico', 'maria'], 'Mantenimiento UPS área de emergencias', 'Requiere permiso de ingeniería biomédica.'],
  ['e14', 11, '09:00', 'colegio', 'preventivo', 'generador', 'pendiente', ['carlos'], 'Preventivo planta eléctrica', null],
  ['e15', 15, '07:00', 'datacenter', 'preventivo', 'ats', 'pendiente', ['tecnico', 'carlos'], 'Pruebas ATS con transferencia real', 'Ventana aprobada por el cliente.'],
  ['e16', 22, '09:30', 'logistica', 'preventivo', 'ups', 'pendiente', ['maria'], 'Mantenimiento UPS racks de comunicaciones', null],
  ['e17', 29, '08:00', 'hotel', 'preventivo', 'generador', 'pendiente', ['tecnico'], 'Preventivo planta eléctrica', null],
]
const E = {}
for (const [key, off, time, client, service_type, equipment_type, status, techs, event_name, notes] of EVENTS) {
  const event_code = must(await db.rpc('get_next_event_code'), 'event code')
  const ev = must(await db.from('service_events').insert({
    event_date: ymd(off), event_time: time, ...C[client], service_type, equipment_type, status,
    event_name, notes, event_code, created_by: U.admin.id,
    created_at: ts(Math.min(off, 0) - 7), updated_at: ts(Math.min(off, 0)),
  }).select('id').single(), `event ${key}`)
  must(await db.from('event_technicians').insert(techs.map(t => ({ event_id: ev.id, technician_id: U[t].id, technician_name: U[t].name }))), `event techs ${key}`)
  E[key] = ev.id
}

// ─── Reports ─────────────────────────────────────────────────────────
const REPORTS = [
  {
    event: 'e1', off: -40, client: 'datacenter', type: 'ups', service: 'preventivo', status: 'signed', techs: ['tecnico', 'carlos'],
    sc: 'SC-2041', project: 'Contrato anual infraestructura crítica', brand: 'Eaton', model: '93PM 100 kW', serial: 'EA93PM-55120', asset: 'DC-UPS-01', location: 'Sala eléctrica A',
    work: 'Mantenimiento preventivo trimestral. Limpieza interna, revisión de conexiones, medición de parámetros de entrada/salida y pruebas de modo bypass.',
    obs: 'Equipo operando dentro de parámetros. Se recomienda reemplazo del banco de baterías en los próximos 6 meses (fecha de fabricación 2022).',
    signer: ['Andrés Mora Solís', '1-1234-0567'],
    data: equipmentData('ups', {
      provider: 'Eaton Costa Rica', contact: 'Andrés Mora', phase_type: 'three', ups_power: '100 kW', capacity: '100 kVA', guarantee: 'Vigente hasta 03/2027', installation: '2022',
      network_card: { has_card: true, communicates: true, downloads_history: true, protocol: 'SNMP v3' },
      entry_condition: { l1: '480', l2: '479', l3: '481', n: '0.4', t: '0.1', current_l1: '62', current_l2: '60', current_l3: '61', current_neutral: '1.2', current_ground: '0', visual_state: 'Bueno', observations: 'Sin novedad' },
      environmental: { temperature: '21', humidity: '45', altitude: '1150' },
      batteries: { caliber: '12V 9Ah', bat_quantity: '40', bank_number: '2', v_batt: '545', observations: 'Voltaje de flotación correcto' },
      output_condition: { l1: '208', l2: '208', l3: '209', n: '0.2', t: '0.1', current_l1: '140', current_l2: '136', current_l3: '138', current_neutral: '3.1', current_ground: '0', visual_state: 'Bueno', observations: 'Carga al 58%' },
    }, { arrival: '08:05', departure: '12:40' }),
  },
  {
    event: 'e2', off: -33, client: 'clinica', type: 'generador', service: 'preventivo', status: 'signed', techs: ['tecnico'],
    sc: 'SC-2047', project: 'Mantenimiento planta de emergencia', brand: 'Caterpillar', model: 'C15 500 kW', serial: 'CAT-C15-88310', asset: 'CL-GEN-01', location: 'Casa de máquinas',
    work: 'Cambio de aceite y filtros, revisión de sistema de refrigeración y prueba con carga real durante 30 minutos.',
    obs: 'Prueba con carga satisfactoria. Correa del alternador con desgaste leve, programar cambio en próximo preventivo.',
    signer: ['Laura Jiménez Vargas', '2-0456-0789'],
    parts: [[1, 'Filtro de aceite 1R-0739', 'FIL-1R0739'], [1, 'Filtro de combustible 1R-0751', 'FIL-1R0751'], [38, 'Aceite 15W-40 (litros)', 'ACE-15W40']],
    data: equipmentData('generador', {
      provider: 'Matra', contact: 'Ing. Laura Jiménez',
      equipment_info: { power_rating: '500 kW', voltage: '480', phase_type: 'trifasico', fuel_type: 'Diésel', engine_model: 'C15 ACERT', alternator_model: 'SR5' },
      environmental: { temperature: '27', humidity: '68' },
      engine_readings: { oil_pressure: '58', coolant_temperature: '84', rpm: '1800', starting_battery_voltage: '26.4' },
      electrical_output: { voltage_l1: '480', voltage_l2: '478', voltage_l3: '481', current_l1: '310', current_l2: '305', current_l3: '312', frequency: '60' },
    }, { arrival: '09:00', departure: '12:15' }),
  },
  {
    event: 'e3', off: -26, client: 'hotel', type: 'ac', service: 'correctivo', status: 'signed', techs: ['maria'],
    sc: 'SC-2052', project: 'Soporte correctivo habitaciones', brand: 'LG', model: 'Dual Inverter 18000 BTU', serial: 'LG-S4-209931', asset: 'HB-AC-214', location: 'Habitación 214',
    work: 'Se detecta fuga en conexión abocardada de la unidad evaporadora. Se corrige, se hace vacío y recarga de refrigerante R-410A.',
    obs: 'Equipo enfriando correctamente (salida de aire a 12 °C). Se recomienda revisión del resto de unidades del piso 2.',
    signer: ['Diego Castro Alfaro', '5-0321-0654'],
    parts: [[2, 'Refrigerante R-410A (lb)', 'REF-410A'], [1, 'Tuerca abocardada 1/2"', 'TUE-12']],
    data: deepMerge(EQUIPMENT_MODULES.ac.getDefaultData(), {
      maintenance_contracted: false, provider: 'LG', contact: 'Diego Castro', auxiliary_technician: '', equipment_subtype: 'minisplit',
      work_performed: { panel_condensador_wash: true, electric_control_cleaning: true, drain_tray_cleaning: true, grille_cleaning: true, air_filter_wash: true, refrigerant_charge_inspection: true, evaporation_panel_wash: true, other: 'Reparación de fuga y recarga de refrigerante' },
      operating_data: { compressor_1: { l1: '7.8', l2: '7.6', l3: '' }, condenser_fan_1: { l1: '0.9', l2: '0.9', l3: '' }, blower_1: { l1: '0.4', l2: '', l3: '' }, high_pressure_1: '380', low_pressure_1: '120' },
      parts_used: true,
    }),
  },
  {
    event: 'e4', off: -19, client: 'logistica', type: 'tablero', service: 'preventivo', status: 'signed', techs: ['carlos', 'tecnico'],
    sc: 'SC-2060', project: 'Plan de mantenimiento eléctrico 2026', brand: 'Schneider Electric', model: 'QED-2', serial: 'SE-QED2-77412', asset: 'LV-TP-01', location: 'Cuarto eléctrico principal',
    work: 'Termografía, reapriete de conexiones, limpieza interna y verificación de balance de cargas del tablero principal.',
    obs: 'Punto caliente en breaker de 200 A (circuito compresores) a 68 °C. Se reaprietan terminales; temperatura baja a 41 °C.',
    signer: ['Mónica Herrera Quesada', '4-0198-0432'],
    data: equipmentData('tablero', {
      provider: 'Schneider Electric', contact: 'Mónica Herrera',
      equipment_info: { panel_type: 'principal', voltage: '480', amperage_rating: '1200', circuit_count: '24' },
      environmental: { temperature: '29', humidity: '60' },
      voltage_readings: { l1: '479', l2: '481', l3: '480', n: '0.6' },
      current_readings: { l1: '612', l2: '588', l3: '640' },
      thermography: { thermography_notes: 'Punto caliente corregido en circuito 7 (compresores).' },
    }, { arrival: '08:30', departure: '13:00' }),
  },
  {
    event: 'e5', off: -12, client: 'datacenter', type: 'bateria', service: 'preventivo', status: 'signed', techs: ['tecnico'],
    sc: 'SC-2068', project: 'Contrato anual infraestructura crítica', brand: 'CSB', model: 'HRL12390W', serial: 'Banco 1 y 2', asset: 'DC-BAT-01', location: 'Sala de baterías',
    work: 'Medición de voltaje individual e impedancia de 80 baterías, limpieza de terminales y torque de conexiones.',
    obs: '3 baterías con impedancia 25% sobre el promedio (posiciones 12, 37 y 61). Se recomienda su reemplazo.',
    signer: ['Andrés Mora Solís', '1-1234-0567'],
    data: equipmentData('bateria', {
      provider: 'CSB', contact: 'Andrés Mora',
      equipment_info: { battery_type: 'vrla', quantity: '80', bank_configuration: '2 bancos de 40', nominal_capacity: '9 Ah', nominal_voltage: '12' },
      environmental: { temperature: '22', humidity: '42' },
      measurements: { total_bank_voltage: '546', internal_resistance: '4.8', individual_voltages_notes: 'Rango 13.52 – 13.71 V. Posiciones 12, 37 y 61 con impedancia elevada.' },
    }, { arrival: '10:00', departure: '14:30' }),
  },
  {
    event: 'e7', off: -5, client: 'clinica', type: 'ats', service: 'preventivo', status: 'completed', techs: ['tecnico', 'carlos'],
    sc: 'SC-2075', project: 'Mantenimiento planta de emergencia', brand: 'ASCO', model: 'Serie 300', serial: 'ASCO-300-41120', asset: 'CL-ATS-01', location: 'Casa de máquinas',
    work: 'Pruebas de transferencia y retransferencia automática, verificación de temporizadores y limpieza de contactos.',
    obs: 'Tiempo de transferencia 8 s, dentro de lo especificado. Pendiente firma del ingeniero de planta.',
    data: equipmentData('ats', {
      provider: 'ASCO', contact: 'Ing. Laura Jiménez',
      equipment_info: { model: 'Serie 300', rated_current: '800', rated_voltage: '480', poles: '3', transition_type: 'abierta' },
      environmental: { temperature: '28', humidity: '65' },
      normal_source: { voltage_l1: '480', voltage_l2: '479', voltage_l3: '481' },
      emergency_source: { voltage_l1: '478', voltage_l2: '480', voltage_l3: '479' },
      transfer_timing: { transfer_time: '8' },
    }, { arrival: '07:35', departure: '09:50' }),
  },
  {
    event: 'e8', off: -2, client: 'colegio', type: 'ups', service: 'arranque', status: 'completed', techs: ['tecnico'],
    sc: 'SC-2081', project: 'Instalación laboratorio de cómputo', brand: 'APC', model: 'Smart-UPS SRT 10 kVA', serial: 'APC-SRT-90213', asset: 'COL-UPS-01', location: 'Laboratorio de cómputo 2',
    work: 'Arranque y puesta en marcha de UPS nueva. Configuración de tarjeta de red y pruebas de autonomía.',
    obs: 'Autonomía medida de 22 minutos al 45% de carga. Se capacita a personal de TI en uso del panel.',
    data: equipmentData('ups', {
      provider: 'APC by Schneider', contact: 'Prof. Ricardo Salas', phase_type: 'single', ups_power: '10 kW', capacity: '10 kVA', guarantee: '3 años', installation: String(new Date().getFullYear()),
      network_card: { has_card: true, communicates: true, downloads_history: false, protocol: 'HTTP / SNMP' },
      entry_condition: { l1: '240', n: '0.3', t: '0.1', current_l1: '19', current_neutral: '0.5', current_ground: '0', visual_state: 'Nuevo', observations: '' },
      environmental: { temperature: '23', humidity: '55', altitude: '1050' },
      batteries: { caliber: '12V 5Ah', bat_quantity: '16', bank_number: '1', v_batt: '218', observations: 'Banco nuevo' },
      output_condition: { l1: '240', n: '0.2', t: '0.1', current_l1: '17', current_neutral: '0.4', current_ground: '0', visual_state: 'Nuevo', observations: 'Carga al 45%' },
    }, { arrival: '09:00', departure: '12:00' }),
  },
  {
    event: 'e9', off: 0, client: 'logistica', type: 'generador', service: 'correctivo', status: 'draft', techs: ['tecnico'],
    sc: 'SC-2086', project: 'Plan de mantenimiento eléctrico 2026', brand: 'Cummins', model: 'C150D6', serial: 'CUM-150-66019', asset: 'LV-GEN-01', location: 'Patio trasero',
    work: 'Diagnóstico: el generador no arranca en modo automático. Batería de arranque descargada (21.8 V).',
    obs: 'En proceso: se cambió batería, pendiente prueba de arranque automático con el ATS.',
    data: equipmentData('generador', {
      provider: 'Cummins', contact: 'Mónica Herrera',
      equipment_info: { power_rating: '150 kW', voltage: '480', phase_type: 'trifasico', fuel_type: 'Diésel', engine_model: '6BTA5.9', alternator_model: 'Stamford UCI274' },
      environmental: { temperature: '30', humidity: '70' },
      engine_readings: { starting_battery_voltage: '21.8' },
    }, { arrival: '08:10', departure: '', partial: true }),
  },
  {
    off: -15, client: 'super', type: 'trabajos_varios', service: 'varios', status: 'signed', techs: ['maria'],
    sc: 'SC-2063', project: 'Remodelación área de cajas', brand: '', model: '', serial: '', asset: '', location: 'Área de cajas',
    work: 'Instalación de 6 tomacorrientes dedicados para cajas registradoras y canalización en EMT.',
    obs: 'Trabajo entregado. Circuitos identificados en tablero TD-2.',
    signer: ['Esteban Ulate Rojas', '2-0711-0345'],
    parts: [[6, 'Tomacorriente grado hospitalario naranja', 'TOM-HG'], [30, 'Tubo EMT 3/4" (m)', 'EMT-34'], [60, 'Cable THHN #12 (m)', 'THHN-12']],
    data: equipmentData('trabajos_varios', { provider: '', contact: 'Esteban Ulate', equipment_info: { area: 'Área de cajas', description: 'Tomacorrientes dedicados para cajas registradoras' } }, { arrival: '13:00', departure: '17:30' }),
  },
  {
    off: -9, client: 'hotel', type: 'ac', service: 'preventivo', status: 'signed', techs: ['maria', 'carlos'],
    sc: 'SC-2070', project: 'Contrato de climatización', brand: 'Carrier', model: '30RB 060', serial: 'CAR-30RB-12057', asset: 'HB-CH-01', location: 'Azotea edificio principal',
    work: 'Preventivo de unidad central: lavado de condensador, revisión eléctrica, lubricación y medición de presiones.',
    obs: 'Equipo en buen estado general.',
    signer: ['Diego Castro Alfaro', '5-0321-0654'],
    data: deepMerge(EQUIPMENT_MODULES.ac.getDefaultData(), {
      maintenance_contracted: true, provider: 'Carrier', contact: 'Diego Castro', auxiliary_technician: 'Carlos Rojas', equipment_subtype: 'central',
      work_performed: allTrue(EQUIPMENT_MODULES.ac.getDefaultData().work_performed),
      operating_data: {
        compressor_1: { l1: '42', l2: '41', l3: '43' }, compressor_2: { l1: '40', l2: '41', l3: '40' },
        condenser_fan_1: { l1: '3.1', l2: '3.0', l3: '3.1' }, condenser_fan_2: { l1: '3.0', l2: '3.1', l3: '3.0' },
        blower_1: { l1: '6.2', l2: '6.1', l3: '6.3' },
        high_pressure_1: '410', high_pressure_2: '405', low_pressure_1: '125', low_pressure_2: '122',
      },
      parts_used: false,
    }),
  },
  {
    off: -1, client: 'datacenter', type: 'ac', service: 'correctivo', status: 'completed', techs: ['carlos'],
    sc: 'SC-2084', project: 'Contrato anual infraestructura crítica', brand: 'Vertiv', model: 'Liebert PDX', serial: 'VRT-PDX-30881', asset: 'DC-CRAC-03', location: 'Sala de servidores B',
    work: 'Alarma de alta presión. Se limpia condensador obstruido y se reemplaza contactor del ventilador 2.',
    obs: 'Alarma normalizada. Esperando firma del responsable de NOC.',
    parts: [[1, 'Contactor 3P 25 A 24 VAC', 'CON-25A']],
    data: deepMerge(EQUIPMENT_MODULES.ac.getDefaultData(), {
      maintenance_contracted: true, provider: 'Vertiv', contact: 'Andrés Mora', equipment_subtype: 'crac',
      work_performed: { panel_condensador_wash: true, electric_control_cleaning: true, air_filter_wash: true, other: 'Reemplazo de contactor ventilador 2' },
      operating_data: { compressor_1: { l1: '18', l2: '18', l3: '19' }, condenser_fan_1: { l1: '2.2', l2: '2.1', l3: '2.2' }, condenser_fan_2: { l1: '2.1', l2: '2.2', l3: '2.1' }, high_pressure_1: '395', low_pressure_1: '118' },
      parts_used: true,
    }),
  },
  {
    off: -3, client: 'colegio', type: 'tablero', service: 'correctivo', status: 'draft', techs: ['tecnico'],
    sc: '', project: '', brand: 'Square D', model: 'NQ', serial: '', asset: '', location: 'Gimnasio',
    work: 'Breaker de iluminación del gimnasio se dispara con frecuencia.',
    obs: '',
    data: equipmentData('tablero', { equipment_info: { panel_type: 'distribucion', voltage: '240', amperage_rating: '225', circuit_count: '30' } }, { arrival: '10:00', departure: '', partial: true }),
  },
]

let sigSeed = 1
for (const r of REPORTS) {
  const id = crypto.randomUUID()
  const lead = U[r.techs[0]]
  const created = ts(r.off, '08:00')
  let signature = {}
  if (r.status === 'signed') {
    const path = `${id}/signature.png`
    must(await db.storage.from('signatures').upload(path, signaturePng(sigSeed++), { contentType: 'image/png', upsert: true }), 'signature upload')
    signature = {
      client_signer_name: r.signer[0], client_signer_id: r.signer[1],
      client_signature_url: db.storage.from('signatures').getPublicUrl(path).data.publicUrl,
      signed_at: ts(r.off, '16:00'),
    }
  }
  must(await db.from('service_reports').insert({
    id, event_id: r.event ? E[r.event] : null,
    sc_code: r.sc, project_name: r.project, report_date: ymd(r.off),
    equipment_type: r.type, service_type: r.service,
    ...C[r.client],
    brand: r.brand, model: r.model, serial_number: r.serial, asset_number: r.asset, location: r.location,
    work_description: r.work, observations: r.obs,
    status: r.status, ...signature,
    technician_id: lead.id, technician_name: lead.name,
    equipment_data: r.data,
    created_at: created, updated_at: created,
  }), `report ${r.sc || r.client}`)

  const t = r.data?.execution_time || {}
  must(await db.from('report_technicians').insert(r.techs.map(k => ({
    report_id: id, technician_id: U[k].id, technician_name: U[k].name,
    arrival_pdv: t.arrival_time || '08:00', departure_pdv: t.departure_time || null,
  }))), 'report techs')
  if (r.parts) must(await db.from('report_parts').insert(r.parts.map(([quantity, description, part_code]) => ({ report_id: id, quantity, description, part_code }))), 'parts')
}

const signedCount = REPORTS.filter(r => r.status === 'signed').length
console.log(`Seeded ${USERS.length} users, ${EVENTS.length} events, ${REPORTS.length} reports (${signedCount} signed).`)
console.log(`All users' password: ${PASSWORD}`)
for (const u of USERS) console.log(`  ${u.role.padEnd(8)} ${u.email}`)
