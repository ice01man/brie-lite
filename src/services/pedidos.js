import { db, obtenerConfig } from '../store/index.js';
import { ahora, antesDelCorte, esFecha, fechaDeEntrega } from '../utils/fecha.js';
import { ErrorHttp, badRequest, conflicto, noEncontrado, prohibido, texto, numero } from '../utils/errores.js';
import { ROLES_COCINA, ROLES_REPARTO } from '../middleware/auth.js';
import { costoDeReceta, cotizar, precioPara, tiposDelPlato } from './precios.js';
import { exigirZona } from './zonas.js';
import { consumoDePedidos } from './produccion.js';
import { reponerInsumo } from './stock.js';

const DIAS_MENU = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes'];
const MAX_POR_PLATO = 2000; // por plato en un pedido (las empresas piden por cantidad)

// estado destino → { desde, roles que pueden hacerlo }
const TRANSICIONES = {
  en_preparacion: { desde: 'confirmado',     roles: ROLES_COCINA },
  producido:      { desde: 'en_preparacion', roles: ROLES_COCINA },
  en_camino:      { desde: 'producido',      roles: ROLES_REPARTO },
  entregado:      { desde: 'en_camino',      roles: ROLES_REPARTO },
};

const decorar = (p, horaCorte) => ({
  ...p,
  puedeCancelar: p.estado === 'confirmado' && !p.stockDescontado && antesDelCorte(p.fechaEntrega, horaCorte),
});

/** Fechas de entrega de cada día del menú (para mostrar "Entrega: miércoles 12/11" en el carrito). */
export async function fechasDeEntrega() {
  const { horaCorte, soloPedidoDelDia } = await obtenerConfig();
  const ref = ahora();
  const abierto = DIAS_MENU.includes(ref.dia) && ref.hora < horaCorte; // ¿se reciben pedidos de hoy ahora?
  return {
    horaCorte, soloPedidoDelDia, hoy: ref.fecha, diaHoy: ref.dia, abierto,
    // Con "solo el día" activo, el único día pedible es hoy (y solo si el corte no pasó).
    pedibles: DIAS_MENU.filter((d) => !soloPedidoDelDia || (d === ref.dia && abierto)),
    entregas: Object.fromEntries(DIAS_MENU.map((d) => [d, fechaDeEntrega(d, horaCorte, ref)])),
  };
}

/**
 * Crea un pedido. IMPORTANTE: el cliente solo manda QUÉ y CUÁNTO (productId + qty).
 * Nombre, precio y total se leen de la base: lo que mande el navegador se ignora.
 */
/**
 * ¿A nombre de quién es el pedido? Normalmente del usuario logueado. El ADMIN puede mandar `clienteId`
 * para cargarlo a nombre de un cliente (por ejemplo, empresas con pedido mensual que no ingresan al sistema).
 * El tipo de cliente (lista de precios), la zona y los datos de contacto salen de ese cliente.
 */
async function clienteDelPedido(actor, body) {
  if (actor.rol === 'admin' && body?.clienteId) {
    const c = await db.users.get(String(body.clienteId));
    if (!c || c.activo === false) throw noEncontrado('El cliente elegido no existe o está desactivado.');
    if (c.rol !== 'cliente') throw badRequest('El usuario elegido no es un cliente.');
    return { user: c, aNombreDe: true };
  }
  const user = await db.users.get(actor.id);
  if (!user) throw noEncontrado('Usuario no encontrado');
  return { user, aNombreDe: false };
}

/**
 * Arma el carrito con datos de la BASE (nunca del navegador): precios, costo de receta y descuento.
 * Lo usan crearPedido y cotizar, así lo que ve el cliente es exactamente lo que se cobra.
 */
async function armarCarrito(actor, body) {
  const dia = body?.dia;
  if (!DIAS_MENU.includes(dia)) throw badRequest('Elegí un día del menú (lunes a viernes).');
  if (!Array.isArray(body?.items) || body.items.length === 0) throw badRequest('Carrito vacío.');
  if (body.items.length > 30) throw badRequest('Demasiados platos distintos en un pedido.');

  const pedidos = new Map(); // productId -> qty (si repiten el plato, se suman)
  for (const it of body.items) {
    const id = texto(String(it?.productId ?? ''), 'El plato', { max: 40 });
    const qty = numero(it?.qty, 'La cantidad', { min: 1, max: MAX_POR_PLATO, entero: true });
    pedidos.set(id, (pedidos.get(id) || 0) + qty);
  }

  const insumos = new Map((await db.insumos.list({})).map((i) => [String(i._id), i]));
  const { user } = await clienteDelPedido(actor, body);
  const tipo = user.tipoCliente || 'final'; // decide la lista de precios: final / empresa / descuento
  const items = [];
  for (const [id, qty] of pedidos) {
    if (qty > MAX_POR_PLATO) throw badRequest(`Máximo ${MAX_POR_PLATO} unidades por plato.`);
    const p = await db.products.get(id);
    if (!p || p.activo === false) throw badRequest('Un plato del carrito ya no está disponible. Actualizá el menú.');
    if (!tiposDelPlato(p).includes(tipo)) throw badRequest(`"${p.name}" no está disponible para este tipo de cliente.`);
    if (p.day !== dia) throw badRequest(`"${p.name}" no es del menú del ${dia}.`);
    items.push({ productId: String(p._id), name: p.name, price: precioPara(p, tipo), precioPublico: p.price, qty, costo: costoDeReceta(p.receta, insumos).costo });
  }

  const cfg = await obtenerConfig();
  const cot = cotizar(items, tipo);
  const costoTotal = Math.round(items.reduce((a, i) => a + i.costo * i.qty, 0) * 100) / 100;
  return { dia, items, cot, costoTotal, cfg };
}

/** Precio del carrito sin crear el pedido (para mostrar subtotal, descuento y total antes de confirmar). */
export async function cotizarPedido(actor, body) {
  const { items, cot } = await armarCarrito(actor, body);
  return { ...cot, items: items.map(({ productId, name, price, precioPublico, qty }) => ({ productId, name, price, precioPublico, qty })) };
}

/** Valida los datos comunes del pedido (dirección, observaciones, medio de pago). */
function datosComunes(body, user) {
  const direccion = texto(body.direccion || user.direccion || '', 'La dirección de entrega', { max: 200 });
  const observaciones = texto(body.observaciones ?? '', 'Las observaciones', { max: 300, requerido: false });
  const medioPago = body.medioPago ?? 'efectivo';
  if (!['efectivo', 'transferencia'].includes(medioPago)) throw badRequest('Medio de pago inválido.');
  return { direccion, observaciones, medioPago };
}

/** Reglas de "solo el día" y hora de corte. El admin que carga a nombre de un cliente las saltea (carga semanas enteras). */
function validarVentana(armado, actor, aNombreDe) {
  if (aNombreDe && actor.rol === 'admin') return;
  const { dia, cfg } = armado;
  const ref = ahora();
  if (cfg.soloPedidoDelDia) {
    if (dia !== ref.dia) throw badRequest(`Hoy es ${ref.dia}: solo se puede pedir el menú de hoy. Los otros días son solo para ver.`);
    if (ref.hora >= cfg.horaCorte) throw badRequest(`Pasó el horario de corte (${String(cfg.horaCorte).padStart(2, '0')}:00): ya no se reciben pedidos para hoy.`);
  }
}

async function guardarPedido(armado, user, aNombreDe, actor, comunes) {
  const { dia, items, cot, costoTotal, cfg } = armado;
  const horaCorte = cfg.horaCorte;
  const fechaEntrega = fechaDeEntrega(dia, horaCorte, ahora());
  const pedido = await db.orders.create({
    numero: await db.siguienteNumero('pedido'),
    userId: String(user._id),
    cliente: { nombre: user.nombre, email: user.email, telefono: user.telefono || '' },
    zona: user.zona || '', items, tipoCliente: cot.tipoCliente, subtotal: cot.subtotal, descuentoPct: cot.descuentoPct, descuentoMotivo: cot.descuentoMotivo,
    descuentoMonto: cot.descuentoMonto, costoTotal, totalAmount: cot.total, estado: 'confirmado',
    diaMenu: dia, fechaEntrega, direccion: comunes.direccion, observaciones: comunes.observaciones, medioPago: comunes.medioPago,
    pagado: false, stockDescontado: false, tomadoPor: null, repartidor: null, motivoCancelacion: '',
    cargadoPor: aNombreDe ? (actor.nombre || actor.email) : '',
    historial: [{ estado: 'confirmado', fecha: new Date(), por: aNombreDe ? `${actor.nombre || 'Admin'} (a nombre del cliente)` : (user.nombre || user.email) }],
  });
  return decorar(pedido, horaCorte);
}

export async function crearPedido(actor, body) {
  const armado = await armarCarrito(actor, body);
  const { user, aNombreDe } = await clienteDelPedido(actor, body);
  validarVentana(armado, actor, aNombreDe);
  return guardarPedido(armado, user, aNombreDe, actor, datosComunes(body, user));
}

/**
 * Carga varios días de una vez (menú de la semana de una empresa): body = { dias: [{ dia, items }], clienteId?, direccion, ... }.
 * Se valida TODO primero; si un día falla no se crea ninguno. Genera un pedido por día (cada uno se entrega y se cocina su día).
 */
export async function crearPedidosSemana(actor, body) {
  const dias = body?.dias;
  if (!Array.isArray(dias) || dias.length === 0) throw badRequest('No hay días con platos para cargar.');
  if (dias.length > DIAS_MENU.length) throw badRequest('Demasiados días en un pedido semanal.');
  if (new Set(dias.map((d) => d?.dia)).size !== dias.length) throw badRequest('Un día está repetido en el pedido semanal.');
  const { user, aNombreDe } = await clienteDelPedido(actor, body);
  const comunes = datosComunes(body, user);
  const armados = [];
  for (const d of dias) {
    const armado = await armarCarrito(actor, { ...body, dia: d?.dia, items: d?.items });
    validarVentana(armado, actor, aNombreDe);
    armados.push(armado);
  }
  const creados = [];
  for (const a of armados) creados.push(await guardarPedido(a, user, aNombreDe, actor, comunes));
  return creados;
}

export async function misPedidos(userId) {
  const { horaCorte } = await obtenerConfig();
  const lista = await db.orders.list({ userId }, { sort: { createdAt: -1 } });
  return lista.map((p) => decorar(p, horaCorte));
}

export async function obtenerPedido(id, actor) {
  const p = await db.orders.get(id);
  if (!p) throw noEncontrado('Pedido no encontrado');
  const esDueno = String(p.userId) === String(actor.id);
  if (!esDueno && actor.rol === 'cliente') throw prohibido();
  return decorar(p, (await obtenerConfig()).horaCorte);
}

export async function listarPedidos({ estados, fecha, zonas = null, limit = 300, desc = false } = {}) {
  const filtro = {};
  if (zonas !== null) filtro.zona = { $in: zonas }; // reparto: solo las zonas que cubre (null = todas)
  if (estados?.length) filtro.estado = { $in: estados };
  if (fecha) {
    if (!esFecha(fecha)) throw badRequest('Fecha inválida (usá AAAA-MM-DD).');
    filtro.fechaEntrega = fecha;
  }
  return db.orders.list(filtro, { sort: { createdAt: desc ? -1 : 1 }, limit });
}

/** Avanza un pedido por el flujo cocina → producción → reparto, validando rol y estado de origen. */
export async function cambiarEstado(id, actor, nuevo) {
  const t = TRANSICIONES[nuevo];
  if (!t) throw badRequest('Estado inválido. Para cancelar usá la acción "cancelar".');
  if (!t.roles.includes(actor.rol)) throw prohibido(`Tu rol no puede pasar un pedido a "${nuevo}".`);
  const p = await db.orders.get(id);
  if (!p) throw noEncontrado('Pedido no encontrado');
  if (t.roles === ROLES_REPARTO) await exigirZona(actor, p); // el repartidor solo opera pedidos de sus zonas
  if (p.estado !== t.desde) {
    throw conflicto(`El pedido está "${p.estado}": no se puede pasar a "${nuevo}" (tiene que estar "${t.desde}").`);
  }
  const quien = actor.nombre || actor.email;
  const patch = {
    estado: nuevo,
    historial: [...(p.historial || []), { estado: nuevo, fecha: new Date(), por: quien }],
  };
  if (nuevo === 'en_preparacion') patch.tomadoPor = quien;
  if (nuevo === 'en_camino') patch.repartidor = quien;
  // OJO: entregar NO marca el pago. El cobro (efectivo o transferencia) se confirma aparte con marcarPago,
  // así un pedido en efectivo entregado sigue figurando "a cobrar" hasta que alguien confirme que se cobró.
  // Compare-and-set: si dos personas lo toman a la vez, solo una gana.
  const upd = await db.orders.updateOne({ _id: p._id, estado: t.desde }, patch);
  if (!upd) throw conflicto('Otro usuario acaba de cambiar este pedido. Actualizá la lista.');
  return upd;
}

export async function marcarPago(id, pagado, actor = null) {
  if (actor && actor.rol !== 'admin') {
    const p = await db.orders.get(id);
    if (!p) throw noEncontrado('Pedido no encontrado');
    await exigirZona(actor, p);
  }
  // Queda registrado quién confirmó el cobro y cuándo (y se borra si se desmarca).
  const upd = await db.orders.update(id, pagado
    ? { pagado: true, pagoConfirmadoPor: actor?.nombre || actor?.email || '', pagoConfirmadoEn: new Date() }
    : { pagado: false, pagoConfirmadoPor: '', pagoConfirmadoEn: null });
  if (!upd) throw noEncontrado('Pedido no encontrado');
  return upd;
}

/**
 * Cancela un pedido.
 *  - Cliente: solo el suyo, solo si sigue "confirmado" y antes del corte de producción.
 *  - Admin: cualquiera que no esté entregado/cancelado. Si ya se descontó stock, se devuelve.
 */
export async function cancelarPedido(id, actor, motivo = '') {
  const p = await db.orders.get(id);
  if (!p) throw noEncontrado('Pedido no encontrado');
  const esAdmin = actor.rol === 'admin';
  if (!esAdmin) {
    if (String(p.userId) !== String(actor.id)) throw prohibido();
    const { horaCorte } = await obtenerConfig();
    if (p.estado !== 'confirmado' || p.stockDescontado || !antesDelCorte(p.fechaEntrega, horaCorte)) {
      throw conflicto('Este pedido ya no se puede cancelar (pasó el corte de producción o ya está en preparación).');
    }
  }
  if (['entregado', 'cancelado'].includes(p.estado)) throw conflicto(`El pedido ya está "${p.estado}".`);

  const quien = actor.nombre || actor.email;
  const upd = await db.orders.updateOne({ _id: p._id, estado: p.estado }, {
    estado: 'cancelado',
    motivoCancelacion: texto(motivo ?? '', 'El motivo', { max: 200, requerido: false }) || (esAdmin ? 'Cancelado por administración' : 'Cancelado por el cliente'),
    historial: [...(p.historial || []), { estado: 'cancelado', fecha: new Date(), por: quien }],
  });
  if (!upd) throw conflicto('El pedido cambió mientras lo cancelabas. Actualizá y reintentá.');

  if (p.stockDescontado) { // devolver al stock lo que ya se había consumido
    const { consumo, insumos } = await consumoDePedidos([p]);
    for (const [insId, cant] of consumo) {
      await reponerInsumo(insumos.get(insId), Math.round(cant * 1000) / 1000, `Cancelación pedido #${p.numero}`, quien);
    }
  }
  return upd;
}

export { ErrorHttp };
