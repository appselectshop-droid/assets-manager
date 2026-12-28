const router = require('express').Router();
const multer = require('multer');
const jwt = require('jsonwebtoken');
const Ticket = require('../models/Ticket');
const ResourceRequest = require('../models/ResourceRequest');
const ProjectLabel = require('../models/ProjectLabel');
const TicketResolutionOption = require('../models/TicketResolutionOption');
const InternalApp = require('../models/InternalApp');
const Assignment = require('../models/Assignment');
const User = require('../models/User');
const Employee = require('../models/Employee');
const AuditLog = require('../models/AuditLog');
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');
const employeeAuth = require('../middleware/employeeAuth');
const { notifyTelegram } = require('../utils/telegram');
const { notifyEmail } = require('../utils/graphMail');
const { sendPushToEmployee, sendPushToUser } = require('../utils/webPush');
const { uploadBuffer, downloadStream, deleteFile } = require('../utils/gridfs');
const { buildTicketNotificationEmail, buildExternalTicketNotificationEmail } = require('../utils/emailTemplates');
const { parseMx } = require('../utils/dateFormat');
const { addBusinessMinutes } = require('../utils/businessHours');
const { ERP_SYSTEM_CATALOG } = require('../config/erpSystems');
const { GERENTE_SISTEMAS_EMAIL } = require('../utils/pdfBranding');
const { buildBiProjectDocx } = require('../utils/biProjectDocx');
const { applySlaCategory, assignResolutionDueAt, classifyByText } = require('../utils/slaClassifier');
const logAction = require('../utils/audit');

// Bug real encontrado 2026-08-17 (reportado por el usuario sobre el caso de
// Vanessa Guzman): los pushes al empleado mandaban SIEMPRE a
// /mesa-de-ayuda/mis-tickets, sin importar el tipo de ticket — pero Soporte
// BI y los externos (requestAudience: 'externo', ej. Worky) NUNCA aparecen
// en Mis Tickets (ver GET /tickets/mine/bi-requests y
// /tickets/mine/external-requests, ambos excluidos de /tickets/mine) — viven
// en Mis Solicitudes (frontend/src/pages/MisSolicitudes.jsx). Un empleado
// que tocaba la notificación de un ticket de BI llegaba a una página donde
// su ticket ni siquiera se lista, sin poder encontrarlo.
function employeePortalUrl(ticket) {
  const base = (ticket.ticketType === 'soporte_bi' || ticket.requestAudience === 'externo')
    ? '/mesa-de-ayuda/mis-solicitudes'
    : '/mesa-de-ayuda/mis-tickets';
  return `${base}?ticket=${ticket._id}`;
}

// Mismo criterio que employeePortalUrl(), pero para el push que le llega a
// QUIEN TIENE ASIGNADO el ticket del lado de Sistemas/BI (2026-08-18,
// pedido de BI: "el chat con el usuario estilo ticket se deje en las
// tarjetas del kanban"). Un Proyecto ya no se contesta desde el Tablero
// general de Tickets — BiLayout.jsx ya soporta `?ticket=` para abrir
// BiRequestDetailModal directo (mismo patrón que TicketsLayout.jsx).
// Solo aplica a "proyecto" — Bases de Datos y Soporte siguen viendo su chat
// en el Tablero de Tickets, sin cambios.
function adminPortalUrlForTicket(ticket) {
  const base = ticket.ticketType === 'soporte_bi' && ticket.biRequestKind === 'proyecto'
    ? '/bi/projects'
    : '/tickets/general';
  return `${base}?ticket=${ticket._id}`;
}

// Aviso por correo (Microsoft Graph) de un ticket nuevo — canal adicional a
// Telegram, no lo reemplaza. Ya no se manda a una lista fija de personas
// (el problema del sistema anterior — ver captura del usuario, mandaba a
// una lista vieja sin importar de qué era el ticket): se calcula según
// quién es "área ERP" (lider.erp/analista.erp, mismo criterio que
// isErpOnlyUser) vs "área sistema-IT" (el resto de admins de Sistemas).
const SOLICITUD_PAGOS_APP_NAME = 'solicitud de pagos';

// "Solicitud de Pagos" — pedido explícito del usuario: cada apartado del
// wizard (ver PAYMENT_REQUEST_SUBAREAS en frontend/src/config/
// ticketCategories.js) lo atiende un equipo externo a Sistemas, nada que
// ver con el enrutamiento general de abajo. Se guarda en
// `ticket.otherTypeDetail` (el mismo campo libre que ya se usa para
// "Otro"/"Impresoras") y aquí solo se compara por substring — tolerante a
// como esté redactado el label exacto en el frontend.
//
// `audience` decide QUÉ correo recibe cada quien (2026-07-22, pedido
// explícito): 'sistemas' = la plantilla técnica de siempre (SLA, prioridad,
// botón al panel) — lider.erp/analista.erp cuentan como Sistemas/ERP/BI
// para esto, aunque el apartado sea de "Solicitud de Pagos"; 'externo' = la
// plantilla amigable sin jerga técnica ni botón al panel (gerente.
// contabilidad/pagos no tienen sesión en Assets Manager y un correo con
// tono de alerta de IT los alarmaría sin necesidad).
// `area` (2026-08-11, pedido explícito del usuario: "ya debería verlo
// Leonardo y Yoceline" — el ticket seguía apareciéndole a ella pese a estar
// enrutado por correo a ERP) — solo el apartado "Usuarios" cae en un
// equipo que SÍ tiene su propia cola dentro de este sistema
// (escalatedToArea, mismo campo que ya usa el escalamiento manual, ver
// canViewTicket/canManageTicket/GET '/'): los otros 3 apartados van a
// gente ajena a Assets Manager (Contabilidad/Pagos), así que el ticket se
// queda visible para Sistemas mientras se espera esa respuesta externa,
// igual que ya pasa con un escalamiento a Proveedor.
const SOLICITUD_PAGOS_RECIPIENTS = [
  { match: 'usuario', emails: ['lider.erp@selectshop.com.mx', 'analista.erp@selectshop.com.mx'], audience: 'sistemas', area: 'erp' },
  { match: 'costo', emails: ['gerente.contabilidad@selectshop.com.mx'], audience: 'externo' },
  { match: 'motivo de pago', emails: ['gerente.contabilidad@selectshop.com.mx'], audience: 'externo' },
  { match: 'proveedor', emails: ['pagos@selectshop.com.mx'], audience: 'externo' },
];

// "Ventas" — a diferencia de Solicitud de Pagos, aquí NO importa el
// apartado que haya elegido quien reporta (Aprobación de Solicitudes /
// Cotizaciones.../ Acceso...): pedido explícito del usuario, TODO lo de
// esta app llega solo a este correo, sin excepción.
const VENTAS_APP_NAME = 'ventas';
const VENTAS_EMAIL = 'sistemas.2@selectshop.com.mx';

// "Gestor de Constancias Aduaneras" — mismo criterio que Ventas: un solo
// correo, sin importar el apartado (login/cuentas, permisos, documentos,
// Excel, correos, push, calendario, general).
const GESTOR_CONSTANCIAS_APP_NAME = 'gestor de constancias aduaneras';
const GESTOR_CONSTANCIAS_EMAIL = 'sistemas.3@selectshop.com.mx';

// "Worky" — plataforma de RH/Nómina, ajena a Sistemas (pedido explícito
// del usuario 2026-07-28) — mismo criterio que "Solicitud de Pagos":
// audience 'externo' (plantilla de correo amigable, sin jerga de SLA ni
// botón al panel — Nóminas no tiene sesión ahí), y por lo tanto excluida
// de Tickets/Mis Tickets (ver classifyTicketAudience más abajo), mostrada
// en su lugar en Mis Solicitudes.
// "Cycle" — sistema de RR.HH. (checador, nómina, portal). Pedido explícito de Lilly (2026-11-17): los tickets de Cycle
// les llegan a ella, a Dulce y a Luis Araujo, sin importar el apartado. También entran solos desde el kiosko de Cycle
// (POST /integracion/cycle, más abajo). 2026-11-30 (Lilly): salió Lucero (analista.bi5), entró Luis Araujo (rh.operaciones);
// ahora que los no reconocidos del kiosko se atienden en Incidencias de Cycle, el ticket aquí queda solo como respaldo.
const CYCLE_APP_NAME = 'cycle';
const CYCLE_EMAILS = ['sistemas.3@selectshop.com.mx', 'analista.bi4@selectshop.com.mx', 'rh.operaciones@selectshop.com.mx'];

const WORKY_APP_NAME = 'worky';
const WORKY_EMAILS = ['jefa.nominas@selectshop.com.mx', 'nominas.5@selectshop.com.mx', 'nominas.2@selectshop.com.mx'];

// "Soporte BI" — módulo independiente (como Hardware/Software), NO un
// InternalApp con apartados, así que se enruta directo por `ticketType`
// (ver getTicketEmailRecipients de abajo), no por nombre de app. Pedido
// explícito del usuario 2026-07-23: los 2 correos SIEMPRE reciben, sin
// importar si es "Solicitar proyecto" o "Solicitar bases de datos".
const BI_EMAILS = ['lider.bi@selectshop.com.mx', 'analista.bi2@selectshop.com.mx'];

// Felipe (sistemas.4) — pedido explícito del usuario (2026-07-24): "él
// atiende los de allá y no atiende piso 13 ni nada de eso", y de paso
// ("evidentemente sistemas.3, becario.sistemas y lider.infra.soporte no
// debemos recibir los de Tepotz"): Tepotzotlán II/III/IV es EXCLUSIVO de
// Felipe, no se junta con el resto de Sistemas — mismo criterio que
// Seguridad/BI/Ventas/Gestor de Constancias arriba. Fuera de esas 3
// sucursales, Felipe sigue siendo admin normal y recibe todo lo demás
// como cualquier otro de Sistemas.
const FELIPE_EMAIL = 'sistemas.4@selectshop.com.mx';
const FELIPE_OFFICES = ['TEPOTZOTLAN II', 'TEPOTZOTLAN III', 'TEPOTZOTLAN IV'];

// Cadena de escalamiento de tickets — pedido explícito y urgente del
// usuario (2026-08-03): no cualquiera puede escalarle a cualquiera, hay
// una jerarquía fija por equipo. Mismo patrón que GERENTE_SISTEMAS_EMAIL/
// FELIPE_EMAIL de arriba (no existe un campo de rol granular en User —
// son cuentas reales identificadas por correo). `SISTEMAS_3_EMAIL` es la
// misma cuenta real que `GESTOR_CONSTANCIAS_EMAIL` de arriba (Lilly
// Arroyo) — se deja su propia constante aquí por claridad, aunque
// apunten al mismo correo.
const SISTEMAS_3_EMAIL = 'sistemas.3@selectshop.com.mx';
const BECARIO_SISTEMAS_EMAIL = 'becario.sistemas@selectshop.com.mx';
const LIDER_INFRA_SOPORTE_EMAIL = 'lider.infra.soporte@selectshop.com.mx';
const LIDER_ERP_EMAIL = 'lider.erp@selectshop.com.mx';
const LIDER_BI_EMAIL = 'lider.bi@selectshop.com.mx';

// Factorizado aparte de getTicketEmailRecipients de abajo porque también
// hace falta de forma SÍNCRONA al crear el ticket (ver POST /mine), para
// fijar `requestAudience` (ver Ticket.js) sin esperar al cálculo de
// destinatarios de correo (ese sí necesita await por el enrutamiento
// general de Sistemas). Todas las reglas de abajo ya eran síncronas —
// únicamente el fallback final (línea ~140) necesita la base de datos, y
// ese siempre cae en 'sistemas'.
function findSolicitudPagosRule(otherTypeDetail) {
  const subarea = (otherTypeDetail || '').trim().toLowerCase();
  return SOLICITUD_PAGOS_RECIPIENTS.find((r) => subarea.includes(r.match)) || null;
}
function classifyTicketAudience(ticketType, appName, otherTypeDetail) {
  if (ticketType === 'seguridad' || ticketType === 'soporte_bi') return 'sistemas';
  const normalizedAppName = (appName || '').trim().toLowerCase();
  if (normalizedAppName.includes(SOLICITUD_PAGOS_APP_NAME)) {
    const rule = findSolicitudPagosRule(otherTypeDetail);
    if (rule) return rule.audience;
  }
  if (normalizedAppName.includes(WORKY_APP_NAME)) return 'externo';
  return 'sistemas';
}

// Regresa `{ emails, audience }` — `audience` decide qué plantilla de
// correo usar (ver buildTicketNotificationEmail/buildExternalTicketNotifi-
// cationEmail en utils/emailTemplates.js): 'sistemas' para Sistemas/ERP/BI
// (la plantilla técnica de siempre, sin cambios), 'externo' para equipos
// genuinamente ajenos a Sistemas.
async function getTicketEmailRecipients(ticket, appName, employeeOffice, sharedAccountResponsibleEmails) {
  // Seguridad: por ahora EXCLUSIVO al Gerente de Sistemas (Bruno) — pedido
  // explícito, "por el momento" (puede cambiar después). No pasa por el
  // enrutamiento de área de abajo, ni se junta con el resto de Sistemas.
  if (ticket.ticketType === 'seguridad') return { emails: [GERENTE_SISTEMAS_EMAIL], audience: 'sistemas' };

  // Soporte BI: exclusivo a lider.bi/analista.bi2, sin importar si es
  // "Solicitar proyecto" o "Solicitar bases de datos" — mismo criterio que
  // Seguridad (root ticketType, no depende de ningún InternalApp).
  if (ticket.ticketType === 'soporte_bi') return { emails: BI_EMAILS, audience: 'sistemas' };

  const normalizedAppName = (appName || '').trim().toLowerCase();

  // Por substring, no igualdad exacta — bug real encontrado: un ticket de
  // "Ventas" SÍ le llegó a todo Sistemas en vez de solo a sistemas.2, porque
  // el nombre real de la app en el catálogo (Aplicaciones Internas) no
  // coincidía letra por letra con la constante de aquí abajo (mayúsculas,
  // espacios de más, etc.) y la comparación exacta (===) nunca la
  // reconocía. Con .includes() basta con que el nombre contenga la
  // palabra clave para reconocerla, sin depender de que quede idéntica.
  // Solicitud de Pagos: enrutamiento EXCLUSIVO por apartado — no le llega
  // a Sistemas ni al Gerente de Sistemas, cada equipo recibe solo lo suyo.
  if (normalizedAppName.includes(SOLICITUD_PAGOS_APP_NAME)) {
    const rule = findSolicitudPagosRule(ticket.otherTypeDetail);
    if (rule) return { emails: rule.emails, audience: rule.audience };
    // Apartado desconocido/dato viejo — cae al enrutamiento general de abajo
    // en vez de perderse sin avisar a nadie.
  }

  // Ventas: exclusivo a un solo correo, sin importar el apartado.
  if (normalizedAppName.includes(VENTAS_APP_NAME)) return { emails: [VENTAS_EMAIL], audience: 'sistemas' };

  // Gestor de Constancias Aduaneras: mismo criterio, un solo correo.
  if (normalizedAppName.includes(GESTOR_CONSTANCIAS_APP_NAME)) return { emails: [GESTOR_CONSTANCIAS_EMAIL], audience: 'sistemas' };

  // Cycle: exclusivo de Lilly, Dulce y Lucero (nombre exacto: "cycle" podría aparecer dentro de otra palabra)
  if (normalizedAppName === CYCLE_APP_NAME) return { emails: CYCLE_EMAILS, audience: 'sistemas' };

  // Worky: ajeno a Sistemas, va directo a Nóminas — audience 'externo'
  // (plantilla amigable, sin jerga de SLA ni botón al panel).
  if (normalizedAppName.includes(WORKY_APP_NAME)) return { emails: WORKY_EMAILS, audience: 'externo' };

  const recipients = new Set();
  if (['erp', 'reporte_erp'].includes(ticket.ticketType)) {
    const erpUsers = await User.find({ $or: [
      {
        role: { $ne: 'admin' },
        canManagePlatformAccountsErp: true,
        canManageGmailAccounts: false,
        canManagePlatformAccounts: false,
      },
      { email: { $in: ERP_TEAM_EMAILS } },
    ] }).select('email');
    erpUsers.forEach((u) => recipients.add(u.email));
  } else if (sharedAccountResponsibleEmails && sharedAccountResponsibleEmails.length) {
    // Cuenta de uso múltiple con responsable(s) configurado(s) a mano (ver
    // Employee.sharedAccountResponsibleUsers, editable desde
    // CuentasCompartidas.jsx) — pedido explícito del usuario (2026-07-28):
    // el enrutamiento automático por oficina falló una vez ("Auxiliar
    // Devoluciones" le llegó a sistemas.3 en vez de a Felipe), así que
    // cuando está configurado, GANA sobre Felipe/Tepotzotlán y sobre "todo
    // Sistemas" — Sistemas ya dijo explícitamente quién es el dueño real.
    // Puede ser más de uno (ej. "somos 3 los responsables" de las tablets
    // de recepción) — todos reciben el mismo aviso.
    sharedAccountResponsibleEmails.forEach((email) => recipients.add(email));
  } else if (FELIPE_OFFICES.includes((employeeOffice || '').toUpperCase())) {
    // Tepotzotlán II/III/IV es exclusivo de Felipe — pedido explícito del
    // usuario (2026-07-24): "evidentemente sistemas.3, becario.sistemas y
    // lider.infra.soporte no debemos recibir los de Tepotz". No se junta
    // con el resto de Sistemas, mismo criterio que ya usan Seguridad/BI/
    // Ventas/Gestor de Constancias arriba (una lista exclusiva, no un
    // filtro sobre la lista general).
    recipients.add(FELIPE_EMAIL);
  } else {
    // Mismo criterio que GET /assignable-users (ver comentario ahí) —
    // becario.sistemas/becario2.sistemas NO son role:'admin', entran a
    // Tickets con canManageTickets. Bug real (2026-09-14, reportado por el
    // usuario: "ni a Italo ni a Mariano les está llegando la notificación
    // de ticket por correo") — este filtro solo buscaba role:'admin', así
    // que ningún ticket normal de Sistemas les llegaba a ninguno de los
    // dos por correo (el resto de canales — push, verlo en el Tablero —
    // sí los incluía bien).
    const sistemasUsers = await User.find({ $or: [{ role: 'admin' }, { canManageTickets: true }] }).select('email');
    sistemasUsers.forEach((u) => recipients.add(u.email));
    recipients.delete(FELIPE_EMAIL);
  }
  return { emails: [...recipients], audience: 'sistemas' };
}

// Un ticket ya asignado sigue siendo "de quien lo está atendiendo" — pedido
// explícito: aunque cualquiera con acceso a ese ticket (admin, o ERP-only
// para los de tipo 'erp') puede VERLO, solo quien lo tiene asignado (o el
// Gerente de Sistemas, con visibilidad total) puede modificarlo/
// reasignarlo/eliminarlo. Un ticket SIN asignar sigue abierto a cualquiera
// (alguien tiene que poder tomarlo).
//
// Bug real encontrado (2026-07-24): un ticket quedó asignado a un usuario
// ERP-only (rol 'viewer', ve solo tickets tipo 'erp' por canViewTicket) —
// como el ticket era de otro tipo, ese usuario ni siquiera podía verlo, y
// como GERENTE_SISTEMAS_EMAIL no tenía una cuenta real dada de alta,
// NADIE podía reasignarlo ni eliminarlo — quedó atorado 13 días (TICK-
// 4E1372, reportado por el usuario). Se agrega `role === 'admin'` como
// vía de rescate real (no depende de que exista una cuenta específica) —
// cualquier administrador ya puede reasignar o eliminar un ticket
// atorado, sin esperar a que exista/loguee la cuenta de gerente.sistemas.
//
// Corrección explícita del usuario (2026-08-03): "sistemas no debería
// estar en ERP y viceversa, el único que debe andar en todo es
// gerente.sistemas" — encontrado al reportar que un ticket ERP asignado a
// un analista no lo podía tocar el OTRO analista/líder de ERP: el
// `role === 'admin'` de arriba le daba a CUALQUIER admin de Sistemas
// acceso total a CUALQUIER ticket (incluido ERP), pero ERP nunca tuvo ese
// mismo privilegio de "equipo" entre ellos — cada ticket ERP solo lo
// podía tocar quien lo tenía asignado, aunque fuera su propio compañero.
// Un ticket 'erp' (o cualquiera escalado a la cola de ERP) ahora es
// exclusivo del equipo de ERP entre sí — ni un admin de Sistemas entra
// ahí ya, salvo que se le haya escalado de vuelta a Sistemas.
// canManageTickets (2026-08-04): becario.sistemas tiene este permiso en vez
// de role: 'admin' (ver User.js) para entrar a Tickets sin ser Administrador
// completo del sistema — pero canManageTicket() nunca lo tomaba en cuenta
// aquí, así que solo podía tocar tickets sin asignar o ya asignados a él
// mismo: de solo lectura en cualquier ticket de un compañero (responder,
// asignar, escalar, prioridad, SLA, notas, todo bloqueado). Bug real
// reportado por el usuario — mismo criterio de "equipo" que ya tiene
// role === 'admin' para Sistemas (no ERP, ese sigue exclusivo entre ellos).
function canManageTicket(req, ticket) {
  if (req.user.email === GERENTE_SISTEMAS_EMAIL || req.user.canViewManagerDashboard) return true;

  // 'reporte_erp' (2026-08-10) se trata igual que 'erp' aquí — mismo
  // equipo, mismo criterio de "exclusivo entre ellos".
  const erpTicket = ['erp', 'reporte_erp'].includes(ticket.escalatedToArea || ticket.ticketType);
  if (erpTicket) return isErpTeamUser(req.user);

  // Mismo criterio que erpTicket arriba — bug real reportado por el
  // usuario (2026-08-05): el comentario de canViewTicket() ya describía
  // "Infraestructura y Soporte ve todo MENOS ERP y BI", pero esta función
  // (la que de verdad deja responder/asignar/escalar/editar) nunca excluía
  // 'soporte_bi' — cualquier admin de Sistemas podía gestionar tickets de
  // BI, no solo verlos.
  const biTicket = (ticket.escalatedToArea || ticket.ticketType) === 'soporte_bi';
  if (biTicket) return isBiOnlyUser(req.user);

  // Ventas (2026-08-18) — mismo trato exclusivo que ERP/BI arriba, ver
  // isVentasUser().
  if (ticket.escalatedToArea === 'ventas') return isVentasUser(req.user);

  // Corrección explícita del usuario (2026-08-18): "aunque Miguel y yo
  // seamos súper admins, nos debes bloquear el ticket dependiendo de quien
  // lo tomó, eso ya estaba antes" — se quita el bypass general de
  // `role === 'admin'`/`canManageTickets` para TODO el pool de Sistemas
  // (antes solo ERP/BI tenían esta exclusividad real entre compañeros).
  // El bypass se había agregado el 2026-07-24 como rescate real para un
  // ticket que se quedó atorado 13 días sin que nadie pudiera tocarlo —
  // en ese momento la cuenta de Gerente de Sistemas ni existía. Ahora que
  // sí existe (GERENTE_SISTEMAS_EMAIL/canViewManagerDashboard, checado
  // arriba de todo en esta función) ese rescate sigue disponible sin
  // excepción, así que ya no hace falta el bypass general — un ticket sin
  // asignar lo puede tomar cualquiera, pero una vez asignado, solo esa
  // persona (o Gerente de Sistemas) lo puede seguir tocando.
  //
  // Excepción nueva (2026-09-14, pedido explícito del usuario: "en los
  // tickets de los becarios sí déjame meter mano... apenas van
  // aprendiendo") — la regla de arriba sigue igual entre compañeros
  // admins, pero si el ticket está asignado a un BECARIO (no admin),
  // cualquier admin puede intervenir por completo, como si fuera suyo —
  // supervisión de quien todavía está aprendiendo, no la excepción
  // general que se quitó en agosto.
  if (!ticket.assignedTo) return true;
  if (req.user.role === 'admin' && req.becarioUserIds?.has(String(ticket.assignedTo))) return true;
  return String(ticket.assignedTo) === String(req.user.id);
}

// Mantenimiento de tickets (2026-08-19, pedido explícito del usuario):
// "permíteme editar y eliminar tickets, pero bloquéame la conversación" —
// para Lilly/Miguel/Felipe específicamente, porque la clasificación
// automática de SLA volvió a fallar y hace falta poder reclasificar/
// corregir tickets de cualquier compañero sin tener que tomarlos primero.
// El chat directo con el empleado (POST /:id/reply, DELETE
// /:id/messages/:messageId) sigue exclusivo de quien lo tiene asignado (o
// Gerente de Sistemas) — esas dos rutas NO usan esta función, se quedan
// en canManageTicket() de arriba. Escalar y Notas Internas/Públicas SÍ
// cuentan como "editar" aquí (pedido explícito del usuario), no como "la
// conversación".
const TICKET_MAINTENANCE_EMAILS = [SISTEMAS_3_EMAIL, FELIPE_EMAIL, LIDER_INFRA_SOPORTE_EMAIL];
function isTicketMaintenanceUser(user) {
  return TICKET_MAINTENANCE_EMAILS.includes(user.email);
}
function canEditTicketMeta(req, ticket) {
  if (canManageTicket(req, ticket)) return true;
  if (!isTicketMaintenanceUser(req.user)) return false;
  // El bypass de mantenimiento no cruza la exclusividad de ERP/BI/Ventas
  // entre ellos — mismo aislamiento que ya protege a esos equipos arriba.
  const erpTicket = ['erp', 'reporte_erp'].includes(ticket.escalatedToArea || ticket.ticketType);
  if (erpTicket) return false;
  const biTicket = (ticket.escalatedToArea || ticket.ticketType) === 'soporte_bi';
  if (biTicket) return false;
  if (ticket.escalatedToArea === 'ventas') return false;
  // Bloqueo total una vez tomado (2026-09-09) — pedido explícito del
  // usuario: "si alguien ya tomó el ticket, que a los demás se les
  // bloquee todo con respecto al ticket". Aplica a lo que esta función
  // sigue cubriendo: asignar, escalar, estatus/resolución, notas. El
  // bypass de mantenimiento (Lilly/Felipe/Miguel entrando a un ticket que
  // no es suyo) ahora solo aplica para esto mientras el ticket sigue SIN
  // asignar — en cuanto alguien lo toma, queda exclusivo de esa persona
  // (o Gerente de Sistemas, ya cubierto por canManageTicket arriba). Esto
  // reemplaza el parche puntual del 2026-08-20 (bloquear solo la
  // reasignación al equipo de Miguel, ver PUT /:id/assign) por el
  // bloqueo general que en realidad se pedía. La vía correcta para pedir
  // un ticket ya tomado por alguien más es "Solicitar tomar" (POST
  // /:id/request-take) — reemplaza los escalamientos falsos que se
  // usaban como workaround.
  //
  // Corrección explícita del usuario (2026-09-09, el mismo día): "el de
  // Lilly/Felipe y Miguel sí pueden modificar SLA/Categorías y así" — el
  // bloqueo de arriba NO debía cubrir esto. Prioridad, Categoría de SLA
  // (y sus variantes ERP/extensiones) y Reasignar categoría/Redirigir a
  // Solicitud de Recursos son correcciones de CLASIFICACIÓN, no cambian
  // de quién es el ticket ni tocan su conversación/resolución — se
  // separaron a canEditTicketClassification() (abajo), que se queda
  // igual que desde el 2026-08-19 (bypass sin importar asignación).
  if (ticket.assignedTo) return false;
  return true;
}

// Clasificación de tickets (Prioridad, Categoría de SLA + variantes ERP/
// extensiones, Reasignar categoría, Redirigir a Solicitud de Recursos) —
// ver el comentario de arriba en canEditTicketMeta: estas correcciones NO
// cambian de quién es el ticket, así que el bypass de mantenimiento se
// queda tal cual estaba desde el 2026-08-19, sin el bloqueo por asignación
// que sí aplica a canEditTicketMeta.
function canEditTicketClassification(req, ticket) {
  if (canManageTicket(req, ticket)) return true;
  if (!isTicketMaintenanceUser(req.user)) return false;
  const erpTicket = ['erp', 'reporte_erp'].includes(ticket.escalatedToArea || ticket.ticketType);
  if (erpTicket) return false;
  const biTicket = (ticket.escalatedToArea || ticket.ticketType) === 'soporte_bi';
  if (biTicket) return false;
  if (ticket.escalatedToArea === 'ventas') return false;
  return true;
}

// Mismo criterio que isErpOnlyUser() en frontend/src/components/Layout.jsx —
// alguien que SOLO tiene el permiso de Plataformas ERP (no admin, no
// Gmail/Plataformas normales). lider.erp/analista.erp entran por aquí.
function isErpOnlyUser(user) {
  return user.role !== 'admin'
    && !user.canManageGmailAccounts
    && !user.canManagePlatformAccounts
    && !!user.canManagePlatformAccountsErp;
}

// Equipo de ERP aunque la cuenta sea admin (2026-12-28, pedido explícito del
// usuario: Yocelin/analista.erp pasó a Administradora y dejó de ver sus
// tickets de ERP, porque isErpOnlyUser() exige role !== 'admin'). Mismo
// patrón que isVentasUser(): un admin normal que ADEMÁS es dueño de una
// cola exclusiva — ve todo lo de Sistemas MÁS la cola de ERP, y puede
// gestionar los tickets de ERP. Por correo (no por permiso) porque Miguel
// también es admin con permiso de ERP y no es del equipo.
const ERP_TEAM_EMAILS = [LIDER_ERP_EMAIL, 'analista.erp@selectshop.com.mx'];
function isErpTeamUser(user) {
  return isErpOnlyUser(user) || ERP_TEAM_EMAILS.includes(user.email);
}
// Cola de ERP: escalado a ERP, o tipo ERP sin escalar a otra área.
function isErpQueueTicket(ticket) {
  if (ticket.escalatedToArea) return ticket.escalatedToArea === 'erp';
  return ['erp', 'reporte_erp'].includes(ticket.ticketType);
}

// Mismo criterio que isBiOnlyUser() en frontend/src/components/Layout.jsx —
// pedido explícito del usuario (2026-07-30): BI necesita entrar al sistema
// para gestionar sus propias solicitudes de "Soporte BI" (Bases de Datos/
// Proyectos, ver BiLayout.jsx), pero no gestiona cuentas ni ve el resto
// del panel — mismo patrón que ERP-only, con su propio permiso dedicado.
function isBiOnlyUser(user) {
  return user.role !== 'admin' && !!user.canManageBiRequests;
}

// Eliminar tickets (2026-08-19, pedido explícito del usuario): "quiero
// que ERP y BI (los líderes) puedan borrar tickets" — a propósito solo
// los líderes (identificados por correo real, mismo criterio que
// isVentasUser), no cualquier analista de su equipo con el mismo permiso
// compartido (canManagePlatformAccountsErp/canManageBiRequests) — y solo
// sobre tickets de su propia área, nunca de otra.
function isErpLeader(user) {
  return user.email === LIDER_ERP_EMAIL;
}
function isBiLeader(user) {
  return user.email === LIDER_BI_EMAIL;
}

// Ventas (2026-08-18, pedido explícito del usuario): "tickets de ventas
// solo los puede tanto tomar como que le lleguen por correo a Miguel
// García" — a diferencia de ERP/BI (cuentas 'viewer' dedicadas, sin rol
// admin), Miguel SÍ es admin normal de Infraestructura y Soporte, así que
// esto no puede usar el mismo criterio "role !== 'admin'" — se identifica
// por su correo real, igual que ya se hace para Felipe/Tepotzotlán o el
// Gerente de Sistemas arriba. Miguel sigue viendo/gestionando TODO lo
// demás como cualquier admin — esta exclusividad es aditiva, solo aplica
// cuando el ticket ya quedó marcado escalatedToArea:'ventas' (ver POST
// /mine y PUT /:id/reassign-type).
function isVentasUser(user) {
  return user.email === LIDER_INFRA_SOPORTE_EMAIL;
}

// Corrección explícita del usuario (2026-07-30): "el área de Sistemas se
// consolida en Infraestructura y Soporte, ERP y BI... aunque somos parte
// de la misma área, trabajamos en diferentes cosas" — son 3 flujos
// separados de verdad, no "Sistemas ve todo menos lo de ERP". Partición
// completa en los 3 sentidos: ERP-only ve ÚNICAMENTE 'erp', BI-only
// ÚNICAMENTE 'soporte_bi', e Infraestructura y Soporte (el resto de
// admins) ve todo MENOS esos 2 — antes solo se excluía 'erp' de esa
// última rama, dejando que cualquier admin viera also los tickets de BI,
// justo lo que se corrigió aquí. El único que ve los 3 flujos completos
// es quien tiene canViewManagerDashboard (gerente.sistemas) — antes ni
// siquiera Gerencia.jsx veía los tickets de ERP porque caía en esta misma
// función con el criterio viejo, un bug real que esto también corrige.
// Ajuste explícito del usuario (2026-08-03): "Bases de Datos" y "Proyecto"
// de BI son solicitudes desde la perspectiva del empleado, pero para
// Sistemas funcionan internamente como cualquier otro ticket — folio,
// conversación, se pueden eliminar. La conversación de los 3 caminos de BI
// (Soporte/Bases de Datos/Proyecto) ahora vive ÚNICAMENTE en el Tablero de
// Tickets (ver BiRequestDetailModal.jsx, que ya no la muestra) — así que
// tanto un admin normal (Infraestructura y Soporte) como BI mismo
// necesitan ver `soporte_bi` completo aquí, no solo "Soporte". Las páginas
// especializadas de BI (BiDatabaseRequests.jsx/BiProjects.jsx) siguen
// existiendo para lo que Tickets no cubre (aprobar/rechazar, etapas,
// entregar archivo) — quedan como el historial/área de trabajo de BI, sin
// duplicar el chat.
// Extensión aditiva (2026-08-03) para el escalamiento entre áreas: cuando
// un ticket se escala a otra área "porque no compete" (ver
// getEscalationTargets/PUT :id/escalate más abajo), queda SIN asignar y
// pasa a la cola de esa área — `escalatedToArea` manda sobre el
// `ticketType` original para decidir quién lo ve. Un ticket 'erp' escalado
// a Sistemas ya no lo debe ver ERP; uno normal escalado a ERP/BI ya sí.
function canViewTicket(req, ticket) {
  if (req.user.canViewManagerDashboard) return true;
  if (isErpOnlyUser(req.user)) {
    if (ticket.escalatedToArea) return ticket.escalatedToArea === 'erp';
    // 'reporte_erp' (2026-08-10) es del mismo equipo que 'erp'.
    return ['erp', 'reporte_erp'].includes(ticket.ticketType);
  }
  if (isBiOnlyUser(req.user)) {
    if (ticket.escalatedToArea) return ticket.escalatedToArea === 'bi';
    return ticket.ticketType === 'soporte_bi';
  }
  // Ventas (2026-08-18, pedido explícito del usuario) — a diferencia de
  // ERP-only/BI-only (cuentas dedicadas que SOLO ven su propia cola),
  // Miguel es admin normal de Infraestructura y Soporte además de dueño
  // exclusivo de Ventas — por eso esto se checa aparte, ADEMÁS del "return
  // true" general de más abajo, no en vez de él: un ticket de Ventas se
  // oculta de cualquiera que no sea Miguel, pero Miguel sigue viendo todo
  // lo demás igual que cualquier admin.
  if (ticket.escalatedToArea === 'ventas') return isVentasUser(req.user);
  // Admin que además es del equipo de ERP (ver isErpTeamUser).
  if (isErpTeamUser(req.user) && isErpQueueTicket(ticket)) return true;
  // Sistemas (admin normal, incl. becario.sistemas vía canManageTickets):
  // ve todo lo que no sea puramente ERP o BI — salvo que se lo hayan
  // escalado de vuelta explícitamente. Un ticket normal escalado de lado
  // (a ERP o BI) sigue viéndose aquí también (tablero unificado ya
  // existente, sin cambio de comportamiento para eso).
  //
  // Bug real reportado por el usuario (2026-08-05): esta línea solo
  // excluía 'erp' — el comentario de arriba (2026-07-30/2026-08-03) ya
  // describía la partición completa en 3 sentidos (ERP-only/BI-only/resto
  // de Sistemas), pero nunca se agregó 'soporte_bi' aquí, así que
  // cualquier admin de Sistemas seguía viendo los tickets de BI.
  // Aditivo (2026-08-11): un ticket 'aplicacion' (Solicitud de Pagos >
  // Usuarios, ver SOLICITUD_PAGOS_RECIPIENTS.area arriba) puede quedar con
  // `escalatedToArea` en 'erp'/'bi' SIN cambiar su `ticketType` — antes
  // esta función solo miraba `escalatedToArea` cuando el ticketType YA era
  // 'erp'/'reporte_erp'/'soporte_bi', así que quedaba visible para
  // cualquier admin de Sistemas aunque el correo ya se hubiera enrutado a
  // ERP/BI. Bug real reportado por el usuario: "ya lo debería ver Leonardo
  // y Yoceline" pero ella seguía viéndolo.
  if (ticket.escalatedToArea === 'erp' || ticket.escalatedToArea === 'bi') return false;
  if (['erp', 'reporte_erp', 'soporte_bi'].includes(ticket.ticketType)) {
    return ticket.escalatedToArea === 'sistemas';
  }
  return true;
}

// Devuelve los destinos válidos de escalamiento para quien pide la
// acción — pedido explícito del usuario (2026-08-03): cadena fija por
// rol, validada en el servidor (PUT /:id/escalate), no solo sugerida en
// el frontend.
//   { kind: 'persona', email, label } — reasigna el ticket a esa persona.
//   { kind: 'area', area, label }     — el caso no compete a esta área;
//                                        el ticket queda sin asignar.
//   { kind: 'proveedor', label }      — versión ligera (nota libre), sin
//                                        cambiar asignación ni visibilidad;
//                                        el proceso completo de
//                                        proveedores/garantías queda
//                                        pendiente para otra sesión.
function getEscalationTargets(user) {
  const targets = [];

  if (isBiOnlyUser(user)) {
    // Pedido explícito del usuario: solo lider.bi puede escalar — nadie
    // más del equipo de BI, ni siquiera a la categoría de Escalamiento
    // (ver frontend/src/pages/TicketsLayout.jsx).
    if (user.email !== LIDER_BI_EMAIL) return [];
    targets.push({ kind: 'persona', email: GERENTE_SISTEMAS_EMAIL, label: 'Gerente de Sistemas' });
    targets.push({ kind: 'area', area: 'erp', label: 'ERP (no le compete a BI)' });
    targets.push({ kind: 'area', area: 'sistemas', label: 'Sistemas (no le compete a BI)' });
    // Agregado 2026-08-06: caso real donde un ticket de ERP necesitaba
    // soporte de un proveedor externo, pero ERP no tenía forma directa de
    // llegar ahí — terminó escalado "a Sistemas" con el motivo escrito a
    // mano ("Requiere Soporte del Proveedor"), perdiendo visibilidad para
    // ERP sin necesidad real (el traspaso de área es para "no me compete",
    // no para "esto es de un proveedor"). Mismo criterio para BI.
    targets.push({ kind: 'proveedor', label: 'Proveedores (garantía / soporte externo)' });
    return targets;
  }

  if (isErpOnlyUser(user)) {
    if (user.email === LIDER_ERP_EMAIL) {
      targets.push({ kind: 'persona', email: GERENTE_SISTEMAS_EMAIL, label: 'Gerente de Sistemas' });
    } else {
      // analista.erp (o cualquier otro analista ERP futuro).
      targets.push({ kind: 'persona', email: LIDER_ERP_EMAIL, label: 'Líder de ERP' });
    }
    targets.push({ kind: 'area', area: 'bi', label: 'BI (no le compete a ERP)' });
    targets.push({ kind: 'area', area: 'sistemas', label: 'Sistemas (no le compete a ERP)' });
    targets.push({ kind: 'proveedor', label: 'Proveedores (garantía / soporte externo)' });
    return targets;
  }

  // Infraestructura y Soporte (Sistemas): cadena fija becario -> sistemas.3/
  // sistemas.4 -> lider.infra.soporte -> gerente.sistemas. Corrección
  // explícita del usuario (2026-08-03, "se me olvidó sistemas.4"):
  // sistemas.4 (Felipe) es su propio nivel, un peldaño abajo de
  // sistemas.3/lider.infra.soporte, no arriba de gerente.sistemas.
  // Cualquier otro admin de Sistemas no nombrado explícitamente se trata
  // como el nivel "soporte" genérico (mismo nivel que sistemas.3).
  if (user.email === GERENTE_SISTEMAS_EMAIL || user.canViewManagerDashboard) {
    // Tope de la cadena interna — no tiene a quién escalar hacia arriba.
  } else if (user.email === LIDER_INFRA_SOPORTE_EMAIL) {
    targets.push({ kind: 'persona', email: GERENTE_SISTEMAS_EMAIL, label: 'Gerente de Sistemas' });
  } else if (user.email === BECARIO_SISTEMAS_EMAIL) {
    targets.push({ kind: 'persona', email: SISTEMAS_3_EMAIL, label: 'Sistemas 3' });
    targets.push({ kind: 'persona', email: LIDER_INFRA_SOPORTE_EMAIL, label: 'Líder de Infraestructura y Soporte' });
    targets.push({ kind: 'persona', email: FELIPE_EMAIL, label: 'Sistemas 4' });
  } else if (user.email === FELIPE_EMAIL) {
    targets.push({ kind: 'persona', email: SISTEMAS_3_EMAIL, label: 'Sistemas 3' });
    targets.push({ kind: 'persona', email: LIDER_INFRA_SOPORTE_EMAIL, label: 'Líder de Infraestructura y Soporte' });
  } else {
    targets.push({ kind: 'persona', email: LIDER_INFRA_SOPORTE_EMAIL, label: 'Líder de Infraestructura y Soporte' });
    targets.push({ kind: 'persona', email: GERENTE_SISTEMAS_EMAIL, label: 'Gerente de Sistemas' });
  }
  targets.push({ kind: 'area', area: 'erp', label: 'ERP (no le compete a Sistemas)' });
  targets.push({ kind: 'area', area: 'bi', label: 'BI (no le compete a Sistemas)' });
  targets.push({ kind: 'proveedor', label: 'Proveedores (garantía / soporte externo)' });
  return targets;
}

// Quién recibe el aviso push cuando un ticket cae en la cola de un ÁREA
// (2026-09-28, bug real reportado: "según Felipe escaló a ERP y ellos me
// dicen que nunca lo pudieron visualizar") — a diferencia de escalar a una
// PERSONA (que sí manda push, ver rama 'persona' de PUT /:id/escalate),
// escalar a un ÁREA nunca avisaba a nadie: el ticket sí quedaba visible en
// su cola (GET / ya lo incluye bien, el filtro por escalatedToArea siempre
// estuvo correcto — lo probé directo contra Mongo), pero nadie se enteraba
// de que había uno nuevo si no entraba a revisar por su cuenta. Mismo
// criterio de destinatarios que ya usa getTicketEmailRecipients() para
// ERP/BI/Ventas/Sistemas, para no inventar un segundo criterio de "quién
// es cada área".
async function getAreaNotificationTargets(area) {
  if (area === 'erp') {
    return User.find({ $or: [
      {
        role: { $ne: 'admin' },
        canManagePlatformAccountsErp: true,
        canManageGmailAccounts: false,
        canManagePlatformAccounts: false,
      },
      { email: { $in: ERP_TEAM_EMAILS } },
    ] }).select('_id');
  }
  if (area === 'bi') return User.find({ email: { $in: BI_EMAILS } }).select('_id');
  if (area === 'ventas') return User.find({ email: VENTAS_EMAIL }).select('_id');
  if (area === 'sistemas') return User.find({ $or: [{ role: 'admin' }, { canManageTickets: true }] }).select('_id');
  return [];
}

// applySlaCategory/classifyByText — movidos a utils/slaClassifier.js
// (2026-08-14) para que resourceRequests.js también los pueda usar, ver
// comentario ahí.

// internalNotes es la bitácora técnica del equipo — nunca debe llegar al
// empleado. Ticket.find()/findById() regresan TODOS los campos por default,
// así que hay que quitarlo a mano en cada respuesta del lado empleado.
function stripInternal(ticket) {
  const obj = ticket.toObject ? ticket.toObject() : ticket;
  delete obj.internalNotes;
  // Hallazgo real (2026-08-18, al atender el pedido de BI de "notas
  // privadas y públicas, con la diferencia bien explicada"): projectComments
  // (Ticket.js:315-322, "seguimiento de trabajo interno de BI, no una
  // conversación") NUNCA se filtraba aquí — aunque ningún componente del
  // lado empleado lo renderiza, el JSON completo (autor, texto, fecha) sí
  // viajaba a su navegador en GET /mine/bi-requests, visible con cualquier
  // herramienta de red. Ahora que se etiquetan explícitamente como "notas
  // privadas" de cara a BI, deben tener la MISMA garantía real de privacidad
  // que internalNotes, no solo "la UI no las muestra".
  delete obj.projectComments;
  return obj;
}

// AnyDesk ID de la(s) computadora(s) asignada(s) a un empleado — pedido
// explícito del usuario (2026-08-17): "que ya no se lo tenga que estar
// pidiendo" en los tickets. Mismo dato/criterio que ya se muestra en
// Employees.jsx (Asset.specs.anydesk de equipos tipo laptop/escritorio/
// all_in_one), reutilizado aquí en vez de duplicar la captura. Recibe
// varios employeeRef a la vez (batch) para no hacer una consulta por
// ticket en el listado — mismo espíritu que el fix de performance de
// 2026-07-31 (ver LIST_EXCLUDE_FIELDS arriba).
const ANYDESK_ASSET_TYPES = ['laptop', 'escritorio', 'all_in_one'];
async function getEmployeeAnydeskMap(employeeIds) {
  const ids = [...new Set(employeeIds.filter(Boolean).map(String))];
  if (ids.length === 0) return {};
  const assignments = await Assignment.find({ employee: { $in: ids }, active: true })
    .populate('asset', 'type specs');
  const map = {};
  assignments.forEach((a) => {
    const empId = String(a.employee);
    if (a.asset && ANYDESK_ASSET_TYPES.includes(a.asset.type) && a.asset.specs?.anydesk) {
      map[empId] = map[empId] ? `${map[empId]}, ${a.asset.specs.anydesk}` : a.asset.specs.anydesk;
    }
  });
  return map;
}

// Incidente real (2026-07-31): "Tickets" tardaba hasta 3 minutos en
// cargar para cualquiera — encontrado en vivo que NINGÚN listado excluía
// los campos Buffer (adjuntos embebidos directo en el documento:
// screenshot del reporte, comprobante bancario, el .docx generado de
// Solicitud de Proyecto BI). Con solo 32 tickets en toda la colección,
// pero varios con adjuntos, el promedio ya era de ~200KB por documento —
// medido en vivo: la MISMA query tardaba 58s completa vs. 1.1s excluyendo
// estos campos (50x). Ningún listado necesita los bytes reales: el
// frontend solo usa `*MimeType`/`*FileName` (para saber si hay algo que
// mostrar) — el contenido se pide aparte, ya bajo demanda, por las rutas
// dedicadas (GET /:id/attachment, /:id/bank-proof-attachment,
// /:id/bi-document) cuando alguien de verdad abre ese adjunto.
const LIST_EXCLUDE_FIELDS = '-attachmentData -bankProofData -biDocData -messages.attachmentData';

const ALLOWED_ATTACHMENT_MIME = ['image/jpeg', 'image/png', 'image/heic', 'image/heif', 'application/pdf'];
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB — de sobra para una foto de celular
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_ATTACHMENT_MIME.includes(file.mimetype)) {
      return cb(new Error('Solo se aceptan JPG, PNG, HEIC o PDF como evidencia'));
    }
    cb(null, true);
  },
});

// Solo para adjuntos de Notas internas — pedido explícito del usuario
// (2026-07-24): a diferencia de `upload` de arriba, aquí SÍ se acepta
// video y con un límite mucho mayor, porque el archivo no se guarda
// embebido en el Ticket (ver utils/gridfs.js) — no choca con el límite de
// 16MB por documento de MongoDB.
const ALLOWED_NOTE_ATTACHMENT_MIME = [
  'image/jpeg', 'image/png', 'image/heic', 'image/heif',
  'video/mp4', 'video/quicktime', 'video/webm',
];
const uploadNoteAttachment = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 80 * 1024 * 1024 }, // 80MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_NOTE_ATTACHMENT_MIME.includes(file.mimetype)) {
      return cb(new Error('Solo se aceptan JPG, PNG, HEIC, MP4, MOV o WEBM'));
    }
    cb(null, true);
  },
});

// Base de datos entregada por BI (Excel/CSV/PDF) — config aparte, mismo
// criterio que uploadNoteAttachment: un export real puede pesar bastante
// más que una foto, y se guarda en GridFS (bucket 'biDeliverables'), no
// embebido.
const ALLOWED_BI_DELIVERABLE_MIME = [
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
  'application/vnd.ms-excel', // .xls
  'text/csv',
  'application/pdf',
];
const uploadBiDeliverable = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_BI_DELIVERABLE_MIME.includes(file.mimetype)) {
      return cb(new Error('Solo se aceptan XLSX, XLS, CSV o PDF'));
    }
    cb(null, true);
  },
});

// Reporte entregado por ERP — mismo criterio/límite que uploadBiDeliverable.
const uploadErpDeliverable = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_BI_DELIVERABLE_MIME.includes(file.mimetype)) {
      return cb(new Error('Solo se aceptan XLSX, XLS, CSV o PDF'));
    }
    cb(null, true);
  },
});

function assetLabel(asset) {
  if (!asset) return '';
  return [asset.brand, asset.model].filter(Boolean).join(' ') + (asset.serialNumber ? ` (${asset.serialNumber})` : '');
}

// Link directo al ticket dentro del panel — pedido explícito del usuario
// (2026-07-24): que el aviso de Telegram ya no diga solo "Revisa en
// Tickets" a secas, sino que lleve directo al ticket en cuestión. Reusa el
// mismo mecanismo de `?ticket=<id>` que ya abre el detalle solo (ver
// TicketsLayout.jsx, agregado para las notificaciones push).
//
// Vía /login?next=... (mismo patrón ya usado en el correo de aviso, ver
// línea ~526 de este archivo) y NO directo a /tickets/general: quien abre
// este link desde el celular (típico con Telegram) puede no tener sesión
// iniciada en ese navegador — yendo directo a la ruta protegida,
// PrivateRoute solo muestra un 404 genérico sin forma de continuar. Con
// /login?next=, ve el login real y, al entrar, sigue derecho al ticket en
// vez de quedarse en el Dashboard.
function ticketAdminUrl(ticketId) {
  const path = `/tickets/general?ticket=${ticketId}`;
  return `${process.env.FRONTEND_URL}/login?next=${encodeURIComponent(path)}`;
}

// Cierre automático — un ticket "resuelto" sin que el empleado responda en
// AUTO_CLOSE_DAYS pasa solo a "cerrado" (se entiende que sí quedó bien). Con
// el pedido de 2026-08-03 (el ticket ya no cierra hasta que el empleado
// califica, ver POST /:id/satisfaction), esta es la ÚNICA otra forma de que
// un ticket llegue a "cerrado" sin calificación — el respaldo para que uno
// no se quede en "resuelto" para siempre si nadie vuelve a entrar a
// calificarlo. No hay cron real en este proyecto, así que se revisa
// "perezosamente": cada vez que se pide la lista de tickets (admin o
// empleado), primero se cierran los que ya cumplieron el plazo. Un mensaje
// nuevo del empleado ya reabre el ticket (ver POST /:id/messages) antes de
// que esto aplique, así que nunca cierra uno que sigue en curso.
const AUTO_CLOSE_DAYS = 5;
async function autoCloseStaleResolved() {
  const cutoff = new Date(Date.now() - AUTO_CLOSE_DAYS * 24 * 60 * 60 * 1000);
  await Ticket.updateMany(
    { status: 'resuelto', resolvedAt: { $lte: cutoff } },
    { $set: { status: 'cerrado' } },
  );
}

// Candidato a cierre por abandono del empleado — pedido explícito del
// usuario (2026-08-11): "no es justo que nos califiquen mal si no están
// cooperando". Un ticket abierto/en_proceso que YA se puso en rojo (venció
// su tiempo de resolución — mismo criterio que isOverdue() en
// frontend/src/pages/ticketShared.js) MIENTRAS Sistemas esperaba respuesta
// (el último mensaje del hilo es de admin, el empleado nunca contestó) se
// marca como candidato a cerrarse.
//
// Ajuste explícito del usuario (2026-08-13): "algunas veces me estoy
// pasando del tiempo porque no está quedando... muchas veces el usuario no
// contesta porque soy yo trabajando" — YA NO se cierra solo (antes cerraba
// DIRECTO a "cerrado" sin avisar): eso le quitaba a Sistemas la oportunidad
// de decir "dame más tiempo" cuando el retraso era de ELLA, no del
// empleado ignorando. Ahora solo se marca `awaitingCloseAuthorization` —
// quien lo tiene asignado (o el Gerente de Sistemas) decide de verdad
// cerrarlo (PUT /:id/close-abandoned) o extender el tiempo con
// justificación (PUT /:id/extend-sla), ambos la limpian.
//
// Se excluyen los escalados (`escalated: true`): ahí se espera respuesta de
// otra área o de un proveedor externo, no del empleado — el chat con el
// empleado incluso se bloquea en ese caso (ver PUT /:id/escalate), así que
// "el empleado no contestó" no aplica. También se excluyen los que nunca
// tuvieron un mensaje de admin — ese retraso es nuestro, no del empleado.
// Mismo criterio perezoso que autoCloseStaleResolved arriba (sin cron real
// en este proyecto): se revisa cada vez que se pide la lista de tickets.
async function autoCloseAbandonedOverdue() {
  const now = new Date();
  const candidates = await Ticket.find({
    status: { $in: ['abierto', 'en_proceso'] },
    escalated: { $ne: true },
    awaitingCloseAuthorization: { $ne: true },
    'messages.0': { $exists: true },
  }).select('messages resolutionDueAt blocksWork createdAt subject folio awaitingCloseAuthorization');

  for (const ticket of candidates) {
    const lastMessage = ticket.messages[ticket.messages.length - 1];
    if (lastMessage.from !== 'admin') continue;

    const overdue = ticket.resolutionDueAt
      ? now > ticket.resolutionDueAt
      : (now - ticket.createdAt) / (24 * 60 * 60 * 1000) > (ticket.blocksWork ? 1 : 5);
    if (!overdue) continue;

    ticket.awaitingCloseAuthorization = true;
    ticket.awaitingCloseSince = now;
    await ticket.save();
  }
}

// Equipo(s) asignado(s) a quien reporta — el formulario lo usa para
// preguntar "¿sobre cuál equipo es esto?" SOLO cuando hay más de uno (ej.
// celular Y laptop), para no seguir ligando ambos al ticket cuando el
// problema es de uno solo. Con 0 o 1 equipo no hace falta preguntar.
router.get('/mine/assets', employeeAuth, async (req, res) => {
  try {
    const assignments = await Assignment.find({ employee: req.employee.employeeRef, active: true })
      .populate('asset', 'type brand model serialNumber');
    const assets = assignments.map((a) => a.asset).filter(Boolean)
      .map((a) => ({ _id: a._id, type: a.type, brand: a.brand, model: a.model, serialNumber: a.serialNumber }));
    res.json(assets);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Requiere sesión de EMPLEADO (portal Mis Tickets, ver employeeAuth.js) —
// ya no es anónimo. La identidad (nombre/employeeRef) viene del propio JWT,
// nunca de lo que mande el formulario, así que a diferencia de la versión
// anterior no hay nada que "emparejar por nombre": el activo(s) asignado(s)
// se busca directo por el _id real del empleado autenticado.
router.post('/mine', employeeAuth, (req, res, next) => {
  // `fields`, no `single`: "Alta de Proveedores" pide 2 adjuntos aparte (CSF
  // + comprobante de datos bancarios) — el resto de tickets sigue mandando
  // solo `attachment`, `bankProofAttachment` simplemente llega vacío.
  upload.fields([{ name: 'attachment', maxCount: 1 }, { name: 'bankProofAttachment', maxCount: 1 }])(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message || 'No se pudo subir la evidencia' });
    next();
  });
}, async (req, res) => {
  try {
    const body = req.body || {};
    const attachmentFile = req.files?.attachment?.[0];
    const bankProofFile = req.files?.bankProofAttachment?.[0];
    if (!Ticket.TICKET_TYPES.includes(body.ticketType)) {
      return res.status(400).json({ message: 'Selecciona el tipo de soporte' });
    }
    const otherTypeDetail = (body.otherTypeDetail || '').trim();
    if (body.ticketType === 'otro' && !otherTypeDetail) {
      return res.status(400).json({ message: 'Especifica de qué se trata el ticket' });
    }
    // Las impresoras no son equipo asignado a una persona (a diferencia de
    // Hardware) — no hay forma de saber cuál es sin que lo diga quien
    // reporta. Se reusa el mismo campo libre `otherTypeDetail` (ya se
    // guarda/muestra sin importar el tipo de ticket, ver Tickets.jsx admin).
    if (body.ticketType === 'impresora' && !otherTypeDetail) {
      return res.status(400).json({ message: 'Especifica cuál impresora es' });
    }
    // Sugerencia #26 (matriz de Felipe, 2026-08-20): "ERP afectado"
    // obligatorio para tickets de ERP — antes el formulario solo tenía la
    // categoría genérica "ERP" sin decir cuál sistema. Se revalida contra
    // el catálogo cerrado (no texto libre) por si alguien llama la ruta
    // directo con un valor manipulado — mismo criterio que ya usa
    // accountRequests.js para Solicitud de Cuenta ERP.
    const erpSystem = ERP_SYSTEM_CATALOG.includes(body.erpSystem) ? body.erpSystem : '';
    if (body.ticketType === 'erp' && !erpSystem) {
      return res.status(400).json({ message: 'Selecciona el ERP afectado' });
    }
    const subject = (body.subject || '').trim();
    if (!subject) return res.status(400).json({ message: 'Falta el asunto del ticket' });

    // Límite de tickets sin cerrar (2026-08-07) — pedido explícito del
    // usuario: los primeros 2 tickets sin cerrar no tienen restricción; al
    // 3ro se deja reportar pero con una advertencia (cierra los
    // anteriores); del 4to en adelante ya no se deja hasta que cierre
    // TODOS los que tiene sin cerrar.
    //
    // Ajuste explícito del usuario (2026-08-13): "eso no debe cerrar
    // porque son flujos que no tenemos definidos estilo Worky... solo lo
    // que le compete a Sistemas y ERP" — cualquier ticket enrutado
    // externamente (Worky, Solicitud de Pagos > Costos/Proveedores, etc.
    // — ver requestAudience/classifyTicketAudience arriba) no cuenta para
    // este límite, porque ni siquiera vive en el sistema de tickets de
    // Sistemas (Worky es de Nóminas, ajeno por completo).
    //
    // Corrección del mismo usuario, mismo día: "lo que maneje BI como
    // ticket también cuenta, solo que esté cerrado por BI" — Soporte BI
    // SÍ cuenta (vive en el mismo sistema de tickets, solo que lo cierra
    // BI en vez de Sistemas) — se quita la exclusión de 'soporte_bi' que
    // se había agregado por error.
    //
    // Aclaración final del mismo usuario, mismo día: "no se vale que si
    // Sistemas/BI/ERP están en proceso no dejes hacer más tickets porque
    // no es culpa del usuario... es que no hemos terminado de trabajar" —
    // el bloqueo es SOLO por tickets "resuelto" (Sistemas/BI/ERP YA
    // terminó, falta que el empleado califique para cerrar) — mientras un
    // ticket sigue abierto/en_proceso (seguimos trabajándolo NOSOTROS), no
    // cuenta para nada; no es justo culpar al empleado por eso.
    const openTicketsCount = await Ticket.countDocuments({
      employeeRef: req.employee.employeeRef,
      status: 'resuelto',
      requestAudience: { $ne: 'externo' },
    });
    if (openTicketsCount >= 3) {
      return res.status(400).json({
        message: `Ya tienes ${openTicketsCount} tickets resueltos sin calificar — califícalos en "Mis Tickets" para cerrarlos antes de reportar uno nuevo.`,
      });
    }
    const openTicketsWarning = openTicketsCount === 2
      ? 'Ya tienes 2 tickets resueltos sin calificar. Se reportó este de todos modos, pero califícalos en "Mis Tickets" para cerrarlos antes de seguir abriendo más.'
      : '';

    // Cuenta de USO MÚLTIPLE (ej. tablet compartida en Mesa de Ayuda) — se
    // exige decir quién de verdad está reportando, para no perder esa
    // identidad detrás del nombre de la cuenta compartida. `isSharedAccount`
    // ya viaja en el JWT (ver employeeAuthFlags en routes/employeeAuth.js),
    // así que no hace falta otra consulta a Empleados solo para eso. Se
    // ignora en silencio si alguien más lo manda sin ser cuenta compartida —
    // nunca se guarda como si fuera de otra persona.
    //
    // Pedido explícito del usuario (2026-07-27): ya no basta con "algo no
    // vacío" — tiene que ser exactamente uno de los nombres del roster de
    // esa cuenta (ver Employee.sharedAccountUsers, editado desde
    // CuentasCompartidas.jsx), para que nadie pueda saltarse el selector del
    // frontend escribiendo texto libre directo contra la API.
    let sharedAccountReporterName = '';
    if (req.employee.isSharedAccount) {
      sharedAccountReporterName = (body.sharedAccountReporterName || '').trim();
      if (!sharedAccountReporterName) {
        return res.status(400).json({ message: 'Falta indicar quién está reportando este ticket.' });
      }
      const sharedAccount = await Employee.findById(req.employee.employeeRef).select('sharedAccountUsers');
      const validNames = (sharedAccount?.sharedAccountUsers || []).map((u) => u.name);
      if (!validNames.includes(sharedAccountReporterName)) {
        return res.status(400).json({ message: 'Selecciona tu nombre de la lista.' });
      }
    }

    // "Alta de Proveedores" (Solicitud de Pagos) — pedido explícito del
    // equipo de Pagos: los 2 problemas marcados `providerFields: true` en
    // ticketCategories.js piden datos estructurados del proveedor + la CSF
    // adjunta, en vez de dejarlos sueltos en la descripción. Se revalida
    // aquí (no solo en el frontend) porque el formulario manda
    // `multipart/form-data` y cualquiera podría llamar la ruta directo.
    const requiresProviderInfo = body.requiresProviderInfo === 'true';
    const providerName = (body.providerName || '').trim();
    const providerEmail = (body.providerEmail || '').trim();
    const providerPhone = (body.providerPhone || '').trim();
    const providerBankDetails = (body.providerBankDetails || '').trim();
    if (requiresProviderInfo) {
      if (!providerName || !providerEmail || !providerPhone || !providerBankDetails) {
        return res.status(400).json({ message: 'Completa los datos del proveedor (nombre, correo, teléfono y datos bancarios)' });
      }
      if (!attachmentFile) {
        return res.status(400).json({ message: 'Adjunta la Constancia de Situación Fiscal (CSF) del proveedor' });
      }
      if (!bankProofFile) {
        return res.status(400).json({ message: 'Adjunta el comprobante de los datos bancarios del proveedor' });
      }
    }

    // Soporte BI — "Solicitar proyecto" (llena y adjunta el .docx real de BI,
    // ver utils/biProjectDocx.js), "Solicitar bases de datos" (solo datos
    // estructurados, sin documento — la vista previa que ya vio quien
    // solicita en el wizard ES el detalle completo), o "Tengo una duda o
    // problema" (2026-07-30, sin formulario — usa `subject`/`description`
    // normales, ya capturados abajo como cualquier ticket). Se revalida
    // aquí (no solo en el frontend) por la misma razón que "Alta de
    // Proveedores" arriba: cualquiera podría llamar la ruta directo.
    let biRequestKind;
    let biProjectData;
    let biDatabaseRequest;
    let biDocFile; // { data, mimeType, fileName } si se generó un documento
    if (body.ticketType === 'soporte_bi') {
      biRequestKind = body.biRequestKind;
      if (!['proyecto', 'bases_datos', 'soporte'].includes(biRequestKind)) {
        return res.status(400).json({ message: 'Falta indicar qué tipo de solicitud de BI es' });
      }
      if (biRequestKind === 'proyecto') {
        try {
          biProjectData = JSON.parse(body.biProjectData || '{}');
        } catch (_) {
          return res.status(400).json({ message: 'Datos de la Solicitud de Proyecto inválidos' });
        }
        if (!biProjectData.nombreReporte || !biProjectData.solicitante) {
          return res.status(400).json({ message: 'Falta el nombre del reporte o el solicitante' });
        }
        const docBuffer = await buildBiProjectDocx(biProjectData);
        const safeName = String(biProjectData.nombreReporte).replace(/[^a-zA-Z0-9\- ]/g, '_').replace(/\s+/g, '_');
        biDocFile = {
          data: docBuffer,
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          fileName: `Solicitud_Proyecto_BI_${safeName}.docx`,
        };
      } else if (biRequestKind === 'bases_datos') {
        try {
          biDatabaseRequest = JSON.parse(body.biDatabaseRequest || '{}');
        } catch (_) {
          return res.status(400).json({ message: 'Datos de la Solicitud de Bases de Datos inválidos' });
        }
        // Filtro real (tipo + plataforma + tienda + periodo), no un canal
        // fijo de 3 opciones — ver comentario en frontend/BiDatabaseForm.jsx
        // sobre la corrección explícita del usuario a este diseño.
        const { tipo, plataforma, plataformaOtra, tienda, startDate, endDate } = biDatabaseRequest;
        if (!['ventas', 'inventarios'].includes(tipo) || !plataforma || !tienda || !startDate || !endDate) {
          return res.status(400).json({ message: 'Completa el tipo, la plataforma, la tienda y el periodo solicitado' });
        }
        if (plataforma === 'otra' && !String(plataformaOtra || '').trim()) {
          return res.status(400).json({ message: 'Escribe el nombre de la plataforma' });
        }
      }
      // biRequestKind === 'soporte': nada que validar aparte — ya se exige
      // `subject` (línea de arriba) como cualquier ticket normal.
    }

    // Reportes ERP (2026-08-10) — pedido explícito de ERP: mismo trato que
    // "Proyecto" de BI (etapas propias, ver erpStage), pero con un
    // formulario corto (sin .docx que generar) en vez de las ~30 preguntas
    // de BI. Se revalida aquí por la misma razón que Soporte BI arriba.
    let erpReportData;
    if (body.ticketType === 'reporte_erp') {
      try {
        erpReportData = JSON.parse(body.erpReportData || '{}');
      } catch (_) {
        return res.status(400).json({ message: 'Datos de la Solicitud de Reporte ERP inválidos' });
      }
      const { reportName, module: erpModule, dataNeeded, purpose, deadline } = erpReportData;
      if (!reportName || !erpModule || !dataNeeded || !purpose || !deadline) {
        return res.status(400).json({ message: 'Completa el nombre del reporte, módulo, datos, uso y fecha límite' });
      }
    }

    // Igual que antes: se acepta solo si de verdad existe y está activa —
    // es un selector controlado (viene de GET /internal-apps/public), pero
    // se revalida por si llega manipulado.
    let appRef;
    let appName = '';
    if (/^[a-f0-9]{24}$/i.test(body.appRef || '')) {
      const app = await InternalApp.findOne({ _id: body.appRef, active: true }).select('name');
      if (app) { appRef = app._id; appName = app.name; }
    }
    const requestAudience = classifyTicketAudience(body.ticketType, appName, otherTypeDetail);
    // Mismo criterio que PUT /:id/reassign-type (2026-08-11) — un ticket
    // reportado DESDE CERO como Solicitud de Pagos > Usuarios también debe
    // nacer visible solo para ERP, no para todo Sistemas.
    let creationEscalatedToArea;
    if (appName.trim().toLowerCase().includes(SOLICITUD_PAGOS_APP_NAME)) {
      const pagosRule = findSolicitudPagosRule(otherTypeDetail);
      if (pagosRule?.area) creationEscalatedToArea = pagosRule.area;
    }
    // Ventas (2026-08-18, pedido explícito del usuario): "solo Miguel debe
    // poder tomarlo y verlo" — mismo aislamiento que ya existe para ERP/BI
    // (ver canViewTicket/canManageTicket), no solo el enrutamiento de
    // correo que ya tenía desde el 2026-07-20.
    if (appName.trim().toLowerCase().includes(VENTAS_APP_NAME)) creationEscalatedToArea = 'ventas';

    const assignments = await Assignment.find({ employee: req.employee.employeeRef, active: true })
      .populate('asset', 'type brand model serialNumber');
    const allAssets = assignments.map((a) => a.asset).filter(Boolean);
    // Si solo tiene un equipo asignado (o ninguno) no hay nada que preguntar
    // — se sigue ligando automático, como antes. Con dos o más (ej. celular
    // Y laptop), el frontend ya obligó a elegir uno específico (o "no aplica
    // a un equipo en particular") vía GET /mine/assets, así que aquí solo se
    // valida que lo elegido de verdad sea un equipo asignado a esta persona.
    const assets = allAssets.length > 1
      ? allAssets.filter((a) => String(a._id) === body.assetId)
      : allAssets;
    const assetRefs = assets.map((a) => a._id);

    const ticket = await Ticket.create({
      employeeName: req.employee.name,
      employeeRef: req.employee.employeeRef,
      sharedAccountReporterName,
      assetRefs,
      appRef,
      requestAudience,
      escalatedToArea: creationEscalatedToArea,
      ticketType: body.ticketType,
      otherTypeDetail,
      erpSystem,
      subject,
      description: (body.description || '').trim(),
      providerName,
      providerEmail,
      providerPhone,
      providerBankDetails,
      // blocksWork ya no se acepta de quien reporta — se deriva más abajo,
      // en applySlaCategory(), a partir de la prioridad del problema elegido.
      attachmentData:     attachmentFile?.buffer,
      attachmentMimeType:  attachmentFile?.mimetype || '',
      attachmentFileName:  attachmentFile?.originalname || '',
      bankProofData:       bankProofFile?.buffer,
      bankProofMimeType:   bankProofFile?.mimetype || '',
      bankProofFileName:   bankProofFile?.originalname || '',
      biRequestKind,
      biProjectData,
      biDatabaseRequest,
      biDocData:     biDocFile?.data,
      biDocMimeType: biDocFile?.mimeType || '',
      biDocFileName: biDocFile?.fileName || '',
      erpReportData,
      raw: body,
    });

    // Si el problema específico que eligió quien reporta ya tiene una
    // Categoría de Falla (SLA) conocida (ver `sla` en
    // config/ticketCategories.js del frontend), se clasifica desde que nace
    // — ya no depende de que un admin lo clasifique a mano después. Esto
    // también fija `blocksWork` (ver applySlaCategory) según la prioridad de
    // esa categoría, en vez de preguntarle a quien reporta "¿esto te impide
    // trabajar?" (checkbox quitado — cualquiera lo marcaba siempre, impida o
    // no). `applySlaCategory` regresa `false` si el valor no es una
    // categoría real del catálogo — se ignora en silencio en vez de tronar
    // el ticket por un dato manipulado o desconocido.
    const slaHint = (body.slaHint || '').trim();
    if (slaHint && applySlaCategory(ticket, slaHint)) {
      await ticket.save();
    }

    // Complemento por texto libre (2026-08-14, pedido explícito del
    // usuario): "que lea no solo el asunto, sino la descripción y ya lo
    // clasifique automáticamente... porque entonces para qué existe el
    // automático si yo lo hago a mano" — cuando el slaHint de arriba no
    // clasificó nada (typ. "Otro"/"Aplicaciones", que a propósito no traen
    // un hint fijo, ver ticketCategories.js), se intenta con palabras clave
    // sobre el asunto + descripción reales (ver utils/slaClassifier.js).
    //
    // `requestAudience !== 'externo'` (encontrado 2026-08-14 al aplicar
    // esto de golpe a tickets viejos): un ticket de Worky ("no puedo
    // entrar a Worky") coincidía con "Cuentas y Accesos" por palabras
    // clave, pero ese SLA es de SISTEMAS — Worky (Nóminas) no depende de
    // nuestro reloj de respuesta/resolución, ponérselo sería engañoso.
    //
    // ERP/Soporte BI EXCLUIDOS (2026-08-14, pedido explícito del usuario:
    // "¿cómo manejas las clasificaciones con BI y ERP? Porque no
    // considero que deban ser las mismas que con Sistemas") — ERP tiene
    // su propio sistema de tiempos personalizados (slaCustomByName/
    // slaCustomAt, ver PUT /:id/erp-sla-custom, ya bloqueado del catálogo
    // general en PUT /:id/sla-category); BI se gestiona por etapas
    // (biStage), no por este reloj — ninguna de las reglas de
    // slaClassifier.js (Ofimática, Periféricos, etc.) le corresponde a
    // ninguno de los dos, así que ni se intenta.
    const ERP_BI_TYPES = ['erp', 'reporte_erp', 'soporte_bi'];
    if (!ticket.slaCategory && ticket.requestAudience !== 'externo' && !ERP_BI_TYPES.includes(ticket.ticketType)) {
      const guessed = classifyByText(ticket.subject, ticket.description);
      if (guessed && applySlaCategory(ticket, guessed)) {
        await ticket.save();
      }
    }

    notifyTelegram(
      `🎫 <b>Nuevo ticket de soporte</b>\n` +
      `Folio: ${ticket.folio}\n` +
      `👤 ${req.employee.name}\n` +
      `🏷️ ${Ticket.TICKET_TYPE_LABELS[ticket.ticketType]}${otherTypeDetail ? `: ${otherTypeDetail}` : ''}${ticket.blocksWork ? ' · ⚠️ le impide trabajar' : ''}\n` +
      (assets.length ? `💻 ${assets.map(assetLabel).join(' · ')}\n` : '') +
      (appName ? `🗂️ Aplicación: ${appName}\n` : '') +
      `📝 ${subject}\n` +
      `<a href="${ticketAdminUrl(ticket._id)}">Ver ticket</a>`
    );

    // Igual que Telegram, sin await — nunca debe demorar ni romper la
    // respuesta al empleado si el cálculo de destinatarios o el envío falla.
    // La sucursal del empleado (`office`) no viaja en el JWT — se consulta
    // aparte, solo para decidir si Felipe entra o no en el enrutamiento
    // general (ver FELIPE_OFFICES arriba). `sharedAccountResponsibleUsers`
    // tampoco viaja en el JWT por la misma razón que el roster (ver
    // Employee.sharedAccountResponsibleUsers) — puede cambiar sin forzar un
    // reinicio de sesión de la tablet.
    Employee.findById(req.employee.employeeRef).select('office sharedAccountResponsibleUsers')
      .populate('sharedAccountResponsibleUsers', 'email')
      .then((emp) => getTicketEmailRecipients(ticket, appName, emp?.office, (emp?.sharedAccountResponsibleUsers || []).map((u) => u.email)))
      .then(({ emails, audience }) => {
      if (emails.length === 0) return;
      // 'sistemas' (Sistemas/ERP/BI — incluye lider.erp/analista.erp aunque
      // el apartado sea de otra área) usa la plantilla técnica de siempre,
      // sin cambios; 'externo' (equipos genuinamente ajenos a Sistemas, ej.
      // gerente.contabilidad/pagos) usa la versión amigable, sin jerga de
      // SLA/prioridad ni botón al panel (no tienen sesión ahí) — pedido
      // explícito del usuario 2026-07-22, ese tono los alarmaba sin motivo.
      const { subject: emailSubject, html } = audience === 'externo'
        ? buildExternalTicketNotificationEmail(ticket, { employeeName: req.employee.name, appName })
        : buildTicketNotificationEmail(ticket, {
          employeeName: req.employee.name,
          otherTypeDetail,
          typeLabel: Ticket.TICKET_TYPE_LABELS[ticket.ticketType],
          assetsLabel: assets.length ? assets.map(assetLabel).join(', ') : '',
          appName,
          // Vía /login?next=... y no directo a /tickets: quien abre este
          // link sin sesión iniciada (común — es un aviso por correo, no
          // algo que se visite ya logueado) antes caía en el 404 genérico
          // de PrivateRoute (a propósito para rutas privadas visitadas al
          // azar, ver App.jsx) — pero este es un link legítimo compartido
          // por correo, no alguien adivinando la URL; merece mandar a
          // iniciar sesión y de ahí seguir directo al ticket, no un
          // callejón sin salida. Login.jsx ya sabe leer `next` (mismo
          // patrón que EmployeeLogin.jsx) y, si ya hay sesión vigente,
          // salta directo sin mostrar el formulario.
          ticketsUrl: process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL}/login?next=%2Ftickets` : '',
        });
      // Los adjuntos (CSF + comprobante bancario de un proveedor) se mandan
      // incrustados en el correo SOLO para 'externo' — esos destinatarios no
      // tienen sesión en el panel para ir a descargarlos desde ahí (a
      // diferencia de Sistemas, que ya tiene el botón "Ver ticket en el
      // panel").
      const attachments = audience === 'externo'
        ? [attachmentFile, bankProofFile]
          .filter(Boolean)
          .map((f) => ({ filename: f.originalname, contentType: f.mimetype, buffer: f.buffer }))
        : [];
      // "Solicitud de Proyecto BI" — a diferencia de la CSF/comprobante de
      // arriba, este SÍ se manda adjunto al correo aunque `audience` sea
      // 'sistemas' (pedido explícito del usuario: el equipo de BI debe
      // recibir el documento directo en el correo, no solo un link al panel).
      if (ticket.biDocData) {
        attachments.push({ filename: ticket.biDocFileName, contentType: ticket.biDocMimeType, buffer: ticket.biDocData });
      }
      notifyEmail({ to: emails, subject: emailSubject, html, attachments });
    }).catch(() => {});

    res.status(201).json({ id: ticket._id, folio: ticket.folio, warning: openTicketsWarning || undefined });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Historial del propio empleado — la Mesa de Ayuda ("Mis Tickets") lo pinta
// como una conversación (reporte inicial + resolución de Sistemas si ya la
// hay), reutilizando los mismos campos que ya existen en el ticket.
//
// Soporte BI (proyecto Y bases de datos) se guarda como Ticket (mismo
// folio/SLA/panel admin de siempre — no se tocó esa parte), pero pedido
// explícito del usuario (2026-07-23, ampliado el mismo día para incluir
// también "Solicitar proyecto", que al inicio se había dejado como ticket
// normal): del lado del empleado NINGUNO de los 2 caminos de Soporte BI
// debe verse en "Mis Tickets" — no son algo que "atender" como un
// problema, son solicitudes de soporte, así que ambos se excluyen aquí y
// se muestran en su lugar en "Mis Solicitudes" (ver GET /mine/bi-requests
// más abajo y MisSolicitudes.jsx).
//
// Mismo criterio se extendió (2026-07-28) a `requestAudience === 'externo'`
// — hoy solo "Solicitud de Pagos" en sus apartados de Centro de Costos/
// Motivo de Pago y Alta de Proveedores (ver classifyTicketAudience arriba):
// Sistemas no tiene acceso a esas plataformas, así que del lado del
// empleado tampoco debe verse como "un ticket" — se excluye aquí y se
// muestra en su lugar en "Mis Solicitudes" (ver GET /mine/external-requests
// más abajo). El panel de Sistemas (GET '/' más abajo) NO cambió — ahí
// sigue viéndose igual que cualquier otro ticket, por si Sistemas quiere
// confirmar que se atendió.
router.get('/mine', employeeAuth, async (req, res) => {
  try {
    await autoCloseStaleResolved();
    await autoCloseAbandonedOverdue();
    const tickets = await Ticket.find({
      employeeRef: req.employee.employeeRef,
      ticketType: { $ne: 'soporte_bi' },
      requestAudience: { $ne: 'externo' },
      // redirectedToResourceRequest: null (2026-08-11) — pedido explícito
      // del usuario: mismo criterio que Mis Solicitudes en la dirección
      // contraria — un ticket redirigido a Solicitud de Recursos se oculta
      // aquí, el aviso amarillo vive del lado nuevo (Mis Solicitudes, ver
      // raw.redirectedFromTicket).
      redirectedToResourceRequest: null,
    })
      .select(LIST_EXCLUDE_FIELDS)
      .populate('appRef', 'name')
      .sort({ createdAt: -1 });
    res.json(tickets.map(stripInternal));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// El otro lado de la exclusión de arriba — "Mis Solicitudes" (ver
// MisSolicitudes.jsx) pinta estas mismas solicitudes junto con Cuentas/
// Recursos/Ingreso/Baja, no como parte de "Mis Tickets". Regresa AMBOS
// caminos (proyecto y bases de datos) — MisSolicitudes.jsx decide cómo
// mostrar cada uno según `biRequestKind`.
router.get('/mine/bi-requests', employeeAuth, async (req, res) => {
  try {
    const tickets = await Ticket.find({
      employeeRef: req.employee.employeeRef,
      ticketType: 'soporte_bi',
    }).select(LIST_EXCLUDE_FIELDS).sort({ createdAt: -1 });
    res.json(tickets.map(stripInternal));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// El otro lado de la exclusión de `requestAudience: 'externo'` de arriba —
// hoy solo cubre "Solicitud de Pagos" (Centro de Costos/Motivo de Pago,
// Alta de Proveedores), pero no depende de esa app por nombre: cualquier
// ticket futuro que se clasifique como 'externo' cae aquí solo.
router.get('/mine/external-requests', employeeAuth, async (req, res) => {
  try {
    const tickets = await Ticket.find({
      employeeRef: req.employee.employeeRef,
      requestAudience: 'externo',
    })
      .select(LIST_EXCLUDE_FIELDS)
      .populate('appRef', 'name')
      .sort({ createdAt: -1 });
    res.json(tickets.map(stripInternal));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Punto de notificación en el sidebar del portal (ver PortalLayout.jsx) —
// se consulta en cada navegación, así que se mantiene deliberadamente
// ligero (count en vez de traer los tickets completos). Desde que calificar
// es lo que cierra el ticket (2026-08-03), "pendiente" ya es 'resuelto' sin
// calificar, no 'cerrado' sin calificar (eso último ya no puede pasar salvo
// por el cierre automático de 5 días, que sí deja de poder calificarse).
router.get('/mine/pending-rating-count', employeeAuth, async (req, res) => {
  try {
    // Mismo criterio que el límite de tickets sin cerrar de arriba
    // (2026-08-13, pedido explícito del usuario, corregido el mismo día:
    // "lo que maneje BI como ticket también cuenta") — solo externos
    // (Worky, etc.) no cuentan aquí; Soporte BI sí.
    const count = await Ticket.countDocuments({
      employeeRef: req.employee.employeeRef,
      status: 'resuelto',
      satisfactionRating: null,
      requestAudience: { $ne: 'externo' },
    });
    res.json({ count });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// "Recordar a todos" (2026-08-05) — pedido explícito del usuario: botón
// manual en Calificaciones para empujar un push a cada empleado con al
// menos un ticket 'resuelto' sin calificar todavía (mismo criterio que
// /mine/pending-rating-count) — el que ya calificó, o cuyo ticket ya se
// cerró solo (5 días sin actividad), no recibe nada.
router.post('/remind-pending-ratings', auth, adminOnly, async (req, res) => {
  try {
    // Bug real encontrado 2026-08-17 (señalado por el usuario: "Worky no se
    // cierra, no hay flujo definido con ellos") — este query decía tener
    // "mismo criterio que /mine/pending-rating-count" pero nunca excluyó
    // requestAudience: 'externo' como esa sí hace desde el 2026-08-13.
    // Worky (y cualquier otro externo) no tiene un flujo de resolución ni
    // encuesta de satisfacción nuestro — no debe recibir este recordatorio.
    const pending = await Ticket.find({ status: 'resuelto', satisfactionRating: null, requestAudience: { $ne: 'externo' } }).select('employeeRef ticketType');
    // Mismo bug que employeePortalUrl arriba: un empleado cuyo ÚNICO
    // pendiente es de Soporte BI no vive en Mis Tickets — mandarlo ahí lo
    // deja sin encontrar nada que calificar. Se agrupa por empleado para
    // decidir el destino correcto según lo que de verdad tiene pendiente.
    const byEmployee = new Map(); // empId -> tickets[]
    pending.forEach((t) => {
      const empId = String(t.employeeRef);
      if (!byEmployee.has(empId)) byEmployee.set(empId, []);
      byEmployee.get(empId).push(t);
    });
    const employeeIds = [...byEmployee.keys()];
    await Promise.allSettled(
      employeeIds.map((empId) => {
        const onlyBi = byEmployee.get(empId).every((t) => t.ticketType === 'soporte_bi');
        return sendPushToEmployee(empId, {
          title: 'Tienes un ticket sin calificar',
          body: 'Ayúdanos calificando la atención para cerrarlo — toma solo unos segundos.',
          url: onlyBi ? '/mesa-de-ayuda/mis-solicitudes' : '/mesa-de-ayuda/mis-tickets',
        });
      })
    );
    logAction(req.user, 'editar', 'ticket', undefined, 'Recordatorio masivo',
      `Mandó recordatorio de calificación pendiente a ${employeeIds.length} empleado(s)`);
    res.json({ notified: employeeIds.length });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Aviso de "ya se mandó hace X" (2026-08-17) — pedido explícito del
// usuario, tras un caso real: Miguel Garcia y Felipe Gomez mandaron este
// mismo recordatorio 40 segundos aparte sin saber uno del otro (y antes,
// 2026-08-06, Lilly Arroyo lo mandó 8 veces en 4 segundos) — cada envío
// duplica el push a todo empleado con algo pendiente. Se reutiliza el
// AuditLog que ya se escribe arriba (sin campo/colección nueva) para que
// el frontend avise antes de reenviar.
router.get('/remind-pending-ratings/last', auth, adminOnly, async (req, res) => {
  try {
    const last = await AuditLog.findOne({ entity: 'ticket', entityName: 'Recordatorio masivo' })
      .sort({ createdAt: -1 })
      .select('userName createdAt');
    res.json(last ? { userName: last.userName, sentAt: last.createdAt } : null);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Roster de personas autorizadas a usar esta cuenta compartida, para el
// paso "¿Quién eres?" de ReportarTicket.jsx — se pide fresco aquí en vez de
// viajar en el JWT del portal porque el roster puede cambiar en cualquier
// momento (Sistemas agrega/quita gente) sin que eso deba forzar un
// reinicio de sesión de la tablet (ver CuentasCompartidas.jsx).
router.get('/mine/shared-account-users', employeeAuth, async (req, res) => {
  try {
    const employee = await Employee.findById(req.employee.employeeRef).select('isSharedAccount sharedAccountUsers');
    if (!employee) return res.status(404).json({ message: 'Empleado no encontrado' });
    res.json({ users: employee.isSharedAccount ? employee.sharedAccountUsers : [] });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// El empleado da seguimiento a su propio ticket — conversación de ida y
// vuelta real, no solo el reporte inicial + resolución formal. Pedido
// explícito del usuario (2026-07-24): un ticket "resuelto" NUNCA vuelve a
// abierto/en_proceso, ni solo ni a mano (ver también PUT /:id/status más
// abajo) — un mensaje nuevo del empleado se agrega igual a la
// conversación, pero el estatus y la resolución ya capturada se quedan
// como están.
router.post('/:id/messages', employeeAuth, (req, res, next) => {
  upload.single('attachment')(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message || 'No se pudo subir la imagen' });
    next();
  });
}, async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (String(ticket.employeeRef) !== String(req.employee.employeeRef)) {
      return res.status(403).json({ message: 'Este ticket no es tuyo' });
    }
    if (ticket.status === 'cerrado') {
      return res.status(400).json({ message: 'Este ticket ya está cerrado — reporta uno nuevo si el problema sigue.' });
    }
    // Escalado (a una persona, otra área o proveedor) — pedido explícito
    // del usuario (2026-08-03 solo para proveedor, ampliado 2026-08-05 a
    // cualquier escalamiento): mientras está escalado ya no compete a
    // Sistemas seguir esta conversación directa, así que el empleado no
    // puede seguir escribiendo (ni quejarse) hasta que se resuelva o se
    // quite el escalamiento (ver botón "Servicio con el proveedor
    // terminado"/"Quitar escalamiento" en TicketDetailModal.jsx).
    if (ticket.escalated && !['resuelto', 'cerrado'].includes(ticket.status)) {
      const ESCALATED_MESSAGES = {
        proveedor: 'Este ticket se escaló a un proveedor externo — te avisaremos cuando el servicio esté listo.',
        area: 'Este ticket se escaló a otra área — te avisaremos cuando se retome.',
        persona: 'Este ticket se escaló a otra persona de Sistemas — te avisaremos cuando se retome.',
      };
      return res.status(400).json({
        message: ESCALATED_MESSAGES[ticket.escalationType] || 'Este ticket está escalado — te avisaremos cuando se retome.',
      });
    }
    const text = (req.body.text || '').trim();
    if (!text && !req.file) return res.status(400).json({ message: 'Escribe un mensaje o adjunta una imagen' });

    ticket.messages.push({
      from: 'employee',
      authorName: req.employee.name,
      text,
      attachmentData:     req.file?.buffer,
      attachmentMimeType:  req.file?.mimetype || '',
      attachmentFileName:  req.file?.originalname || '',
    });
    // El empleado ya contestó — deja de ser "abandonado" (ver
    // autoCloseAbandonedOverdue arriba), aunque ya estuviera marcado como
    // candidato a cerrarse antes de este mensaje.
    ticket.awaitingCloseAuthorization = false;
    await ticket.save();

    // Pedido explícito del usuario (2026-07-28): Telegram es para AVISOS,
    // no para mandar el chat completo. Esa vez se quitó el texto
    // (`📝 ${text}`) pero se dejó un aviso genérico por CADA mensaje — con
    // una conversación activa, eso terminó inundando el grupo "Avisos" con
    // un ping por mensaje (reportado 2026-08-03: 5 avisos en 8 minutos para
    // el mismo ticket). Se quita por completo: el push de abajo (privado,
    // solo a quien tiene asignado el ticket) ya cubre el aviso en tiempo
    // real sin llenar el grupo compartido. Nota: un ticket SIN asignar ya
    // no dispara ningún aviso al recibir un mensaje de seguimiento (antes
    // Telegram era el único que cubría ese caso) — el aviso de "ticket
    // nuevo" (ver POST /mine más arriba) sigue avisando al crearse.
    //
    // Push al técnico que tiene asignado este ticket — pedido explícito del
    // usuario (2026-07-24): "que también me llegue cuando el usuario me
    // contesta".
    if (ticket.assignedTo) {
      sendPushToUser(ticket.assignedTo, {
        title: `${req.employee.name} respondió el ticket ${ticket.folio}`,
        body: text ? text.slice(0, 120) : 'Revisa la imagen adjunta',
        url: adminPortalUrlForTicket(ticket),
      }).catch(() => {});
    }

    res.status(201).json(stripInternal(ticket));
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Encuesta de satisfacción (CSAT) — solo el empleado dueño del ticket, y
// solo una vez que Sistemas ya lo marcó "resuelto". Pedido explícito del
// usuario (2026-08-03): el ticket ya NO se considera cerrado de verdad
// hasta que el empleado califica — calificar es lo que dispara el cierre
// real (status → 'cerrado'), no una acción aparte de Sistemas. Si nunca
// califica, el ticket se queda en "resuelto" (el cierre automático a los 5
// días sin actividad, ver autoCloseStaleResolved() arriba, sigue siendo el
// único respaldo para que no se quede en limbo para siempre).
router.post('/:id/satisfaction', employeeAuth, async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (String(ticket.employeeRef) !== String(req.employee.employeeRef)) {
      return res.status(403).json({ message: 'Este ticket no es tuyo' });
    }
    if (ticket.status !== 'resuelto') {
      return res.status(400).json({ message: 'Este ticket todavía no está resuelto' });
    }
    if (ticket.satisfactionRating) {
      return res.status(400).json({ message: 'Ya calificaste este ticket.' });
    }
    const { rating } = req.body;
    if (!Ticket.schema.path('satisfactionRating').enumValues.includes(rating)) {
      return res.status(400).json({ message: 'Calificación inválida' });
    }
    ticket.satisfactionRating = rating;
    ticket.status = 'cerrado';
    // Bug real encontrado 2026-08-17: un ticket marcado candidato a cierre
    // por abandono (ver autoCloseAbandonedOverdue) que el empleado sí
    // contesta tarde y termina calificando aquí se quedaba con
    // awaitingCloseAuthorization=true para siempre — POST /:id/messages sí
    // lo limpia al reabrir la conversación, pero este endpoint (el otro
    // camino real hacia "cerrado") no lo hacía.
    ticket.awaitingCloseAuthorization = false;
    await ticket.save();
    res.json(stripInternal(ticket));
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Imagen adjunta a un mensaje de la conversación — la puede pedir cualquiera
// de los dos lados (el empleado que la mandó/recibió, o Sistemas), así que
// a diferencia del resto de rutas de este archivo no puede colgarse ni de
// employeeAuth ni de adminOnly a secas (cualquiera de los dos bloquearía al
// otro). Se valida el JWT a mano (mismo secreto/librería que auth.js y
// employeeAuth.js) y solo se restringe la propiedad del ticket si el token
// es de empleado.
router.get('/:id/messages/:messageId/attachment', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ message: 'Sin sesión' });
    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ message: 'Sesión inválida' });
    }

    const ticket = await Ticket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (payload.type === 'employee' && String(ticket.employeeRef) !== String(payload.employeeRef)) {
      return res.status(403).json({ message: 'Este ticket no es tuyo' });
    }

    const message = ticket.messages.id(req.params.messageId);
    if (!message || !message.attachmentData) return res.status(404).json({ message: 'Sin imagen adjunta' });
    res.setHeader('Content-Type', message.attachmentMimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${message.attachmentFileName || 'imagen'}"`);
    res.end(message.attachmentData);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Adjunto de una nota PÚBLICA (imagen/video, GridFS) — mismo patrón dual
// admin/empleado que GET /:id/messages/:messageId/attachment de arriba
// (JWT decodificado a mano, antes del gate de admin), porque a diferencia
// de las notas internas, estas SÍ las puede ver quien reportó el ticket.
router.get('/:id/public-notes/:noteId/attachment', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ message: 'Sin sesión' });
    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ message: 'Sesión inválida' });
    }

    const ticket = await Ticket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (payload.type === 'employee') {
      if (String(ticket.employeeRef) !== String(payload.employeeRef)) {
        return res.status(403).json({ message: 'Este ticket no es tuyo' });
      }
    } else if (!canViewTicket({ user: payload }, ticket)) {
      return res.status(404).json({ message: 'Ticket no encontrado' });
    }

    const note = ticket.publicNotes.id(req.params.noteId);
    if (!note || !note.attachmentId) return res.status(404).json({ message: 'Sin adjunto' });
    res.setHeader('Content-Type', note.attachmentMimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${note.attachmentFileName || 'adjunto'}"`);
    downloadStream(note.attachmentId)
      .on('error', () => res.status(404).end())
      .pipe(res);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Base de datos entregada por BI — mismo patrón dual admin/empleado que
// /:id/messages/:messageId/attachment de arriba (JWT decodificado a mano,
// antes del gate de abajo), pedido explícito del usuario (2026-07-30):
// "que cuando abran el ticket ahí esté la BD". A diferencia de esa ruta,
// aquí SÍ se aplica canViewTicket() para el caso admin/BI/ERP (no solo la
// verificación de dueño del lado empleado) — este archivo puede tener
// datos de ventas/inventarios reales, no una imagen cualquiera de chat.
router.get('/:id/bi-deliverable', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ message: 'Sin sesión' });
    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ message: 'Sesión inválida' });
    }

    const ticket = await Ticket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (payload.type === 'employee') {
      if (String(ticket.employeeRef) !== String(payload.employeeRef)) {
        return res.status(403).json({ message: 'Este ticket no es tuyo' });
      }
    } else if (!canViewTicket({ user: payload }, ticket)) {
      return res.status(404).json({ message: 'Ticket no encontrado' });
    }

    if (!ticket.biDeliverableId) return res.status(404).json({ message: 'Sin archivo entregado' });
    res.setHeader('Content-Type', ticket.biDeliverableMimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${ticket.biDeliverableFileName || 'base-de-datos'}"`);
    downloadStream(ticket.biDeliverableId, 'biDeliverables')
      .on('error', () => res.status(404).end())
      .pipe(res);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Mismo patrón que GET /:id/bi-deliverable, para el reporte de ERP.
router.get('/:id/erp-deliverable', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ message: 'Sin sesión' });
    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ message: 'Sesión inválida' });
    }

    const ticket = await Ticket.findById(req.params.id);
    if (!ticket) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (payload.type === 'employee') {
      if (String(ticket.employeeRef) !== String(payload.employeeRef)) {
        return res.status(403).json({ message: 'Este ticket no es tuyo' });
      }
    } else if (!canViewTicket({ user: payload }, ticket)) {
      return res.status(404).json({ message: 'Ticket no encontrado' });
    }

    if (!ticket.erpDeliverableId) return res.status(404).json({ message: 'Sin archivo entregado' });
    res.setHeader('Content-Type', ticket.erpDeliverableMimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${ticket.erpDeliverableFileName || 'reporte'}"`);
    downloadStream(ticket.erpDeliverableId, 'erpDeliverables')
      .on('error', () => res.status(404).end())
      .pipe(res);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Reportes desde el kiosko de Cycle (2026-11-17, Lilly: "ahí nos van a levantar ticket cuando no lleguen a pasar,
// porque ahorita vienen hasta mí y no es práctico; lo ideal es que ahí en la tablet hagan su reporte").
// Servidor a servidor: el backend de Cycle manda el reporte con el secreto compartido CYCLE_TICKETS_SECRET (header
// x-cycle-secret) — la persona NO inicia sesión en la tablet. El ticket queda en la aplicación "Cycle" (tiene que existir
// en /internal-apps), a nombre del empleado si su número de empleado está en Empleados, con la foto del intento del
// kiosko adjunta. Va antes de router.use(auth) a propósito: no lleva JWT, solo el secreto.
// ─────────────────────────────────────────────────────────────────────────────
const CYCLE_PROBLEMAS = {
  no_reconoce: 'El checador no me reconoce',
  otra_persona: 'El checador me registró como otra persona',
  camara: 'La cámara del checador no abre o se ve mal',
  otro: 'Otro problema con el checador',
};
function secretoCycleValido(recibido) {
  const esperado = process.env.CYCLE_TICKETS_SECRET;
  if (!recibido || !esperado) return false;
  const a = Buffer.from(String(recibido)), b = Buffer.from(esperado);
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}
const cycleUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = /^image\/(jpeg|png|webp)$/.test(file.mimetype);
    cb(ok ? null : new Error('La foto debe ser JPG, PNG o WEBP'), ok);
  },
});
router.post('/integracion/cycle', (req, res, next) => {
  if (!secretoCycleValido(req.headers['x-cycle-secret'])) return res.status(401).json({ message: 'Secreto inválido' });
  cycleUpload.single('foto')(req, res, (err) => (err ? res.status(400).json({ message: err.message }) : next()));
}, async (req, res) => {
  try {
    const b = req.body || {};
    const problema = CYCLE_PROBLEMAS[b.problema];
    if (!problema) return res.status(400).json({ message: 'Problema no válido' });
    const app = await InternalApp.findOne({ name: { $regex: /^\s*cycle\s*$/i }, active: true }).select('name');
    if (!app) return res.status(503).json({ message: 'La aplicación Cycle no está dada de alta en la Mesa de Ayuda' });
    const numero = String(b.numeroEmpleado || '').trim().slice(0, 30);
    const corto = (v, n) => String(v || '').trim().slice(0, n);
    const emp = numero ? await Employee.findOne({ employeeId: numero }).select('name office') : null;
    const employeeName = emp?.name || corto(b.nombre, 150) || (numero ? `No. ${numero}` : 'Sin identificar (kiosko)');
    const detalle = [
      corto(b.comentario, 1000) && `Comentario: ${corto(b.comentario, 1000)}`,
      numero && `No. de empleado: ${numero}${emp ? '' : ' (no está en Empleados de la Mesa de Ayuda)'}`,
      corto(b.nombre, 150) && `Nombre en Cycle: ${corto(b.nombre, 150)}`,
      corto(b.nombreEscrito, 120) && `Nombre que escribió en el kiosko: ${corto(b.nombreEscrito, 120)}`,
      corto(b.sucursal, 120) && `Kiosko: ${corto(b.sucursal, 120)}`,
      b.parecido && `Parecido: ${corto(b.parecido, 10)} %${b.candidato ? ` (el más parecido: ${corto(b.candidato, 150)})` : ''}`,
      corto(b.mensaje, 500) && `Le dijo el kiosko: ${corto(b.mensaje, 500)}`,
      corto(b.fecha, 40) && `Hora del intento: ${corto(b.fecha, 40)}`,
      corto(b.intentoId, 60) && `Intento en Cycle: ${corto(b.intentoId, 60)}`,
    ].filter(Boolean).join('\n');
    const ticket = await Ticket.create({
      employeeName,
      employeeRef: emp?._id,
      appRef: app._id,
      requestAudience: 'sistemas',
      ticketType: 'aplicacion',
      otherTypeDetail: 'Checador (kiosko)',
      subject: problema,
      description: detalle,
      attachmentData: req.file?.buffer,
      attachmentMimeType: req.file?.mimetype || '',
      attachmentFileName: req.file ? `kiosko_${numero || 'sin_numero'}.jpg` : '',
      raw: { origen: 'cycle_kiosko', problema: b.problema, numeroEmpleado: numero, intentoId: corto(b.intentoId, 60) },
    });
    notifyTelegram(
      `🎫 <b>Nuevo ticket de Cycle (kiosko)</b>\nFolio: ${ticket.folio}\n👤 ${employeeName}\n📝 ${problema}\n<a href="${ticketAdminUrl(ticket._id)}">Ver ticket</a>`
    );
    getTicketEmailRecipients(ticket, app.name, emp?.office, []).then(({ emails }) => {
      if (!emails.length) return;
      const { subject: emailSubject, html } = buildTicketNotificationEmail(ticket, {
        employeeName,
        otherTypeDetail: 'Checador (kiosko)',
        typeLabel: Ticket.TICKET_TYPE_LABELS[ticket.ticketType],
        assetsLabel: '',
        appName: app.name,
        ticketsUrl: process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL}/login?next=%2Ftickets` : '',
      });
      const attachments = req.file ? [{ filename: ticket.attachmentFileName, contentType: req.file.mimetype, buffer: req.file.buffer }] : [];
      notifyEmail({ to: emails, subject: emailSubject, html, attachments });
    }).catch(() => {});
    res.status(201).json({ folio: ticket.folio, id: ticket._id, empleado: emp ? emp.name : null });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Ya no es adminOnly a secas: lider.erp/analista.erp (viewer + solo permiso
// ERP) también entran a Tickets, pero acotados a los de tipo 'erp' — ver
// canViewTicket() para el filtrado real por ticket. Mismo criterio para BI
// (2026-07-30, acotados a 'soporte_bi').
router.use(auth, (req, res, next) => {
  // canManageTickets (2026-08-03) — acceso al Tablero sin ser
  // Administrador completo del sistema, ver becario.sistemas en User.js.
  if (req.user.role === 'admin' || req.user.canManageTickets || isErpOnlyUser(req.user) || isBiOnlyUser(req.user)) return next();
  return res.status(403).json({ message: 'No tienes acceso a Tickets' });
});

// Set de IDs de becarios (2026-09-14, pedido explícito del usuario: "en
// los tickets de los becarios sí déjame meter mano, en los escalamientos,
// cerrarlos, etc., apenas van aprendiendo") — un admin de Sistemas normal
// NO puede tocar el ticket de un COMPAÑERO una vez asignado (regla
// explícita del propio usuario, 2026-08-18: "aunque Miguel y yo seamos
// súper admins, nos debes bloquear el ticket dependiendo de quien lo
// tomó"), pero si a quien se lo asignaron es un becario (no admin),
// cualquier admin sí puede intervenir por completo, igual que si fuera
// suyo — mismo criterio de "becario" ya usado en el resto del sistema
// (role distinto de 'admin'; solo pueden llegar a `assignedTo` quienes ya
// son asignables, ver GET /assignable-users, así que no hace falta
// filtrar también por canManageTickets aquí). Se calcula UNA sola vez por
// petición (no por ticket) para no volver async a canManageTicket()/
// canEditTicketMeta() — funciones síncronas usadas en muchos lugares de
// este archivo (listados, permisos por ticket, etc.).
router.use(async (req, res, next) => {
  try {
    const becarios = await User.find({ role: { $ne: 'admin' } }).select('_id');
    req.becarioUserIds = new Set(becarios.map((u) => String(u._id)));
  } catch {
    req.becarioUserIds = new Set();
  }
  next();
});

router.get('/', async (req, res) => {
  try {
    await autoCloseStaleResolved();
    await autoCloseAbandonedOverdue();
    const filter = {};
    if (req.query.status) filter.status = { $in: req.query.status.split(',') };
    // assetRefs es un arreglo — una igualdad simple contra un campo arreglo
    // en Mongo ya busca "¿está este valor DENTRO del arreglo?", así que
    // filtrar por un solo activo sigue funcionando igual que antes.
    if (req.query.assetRef) filter.assetRefs = req.query.assetRef;
    if (req.query.assignedTo) filter.assignedTo = req.query.assignedTo;
    // Mismo criterio que canViewTicket() — ERP y BI (los 3 caminos: Soporte/
    // Bases de Datos/Proyecto) son exclusivos de lider.erp/analista.erp y de
    // BI-only respectivamente. `escalatedToArea` (2026-08-03) manda sobre
    // `ticketType` cuando un ticket se escaló a otra área por no competerle
    // — se usa `$or` en vez de una simple igualdad para reflejar
    // exactamente lo que ya decide canViewTicket() por ticket individual.
    //
    // Bug real reportado por el usuario (2026-08-05): la rama de abajo
    // ("el resto de admins") solo excluía `ticketType: 'erp'` — nunca
    // 'soporte_bi' — así que cualquier admin de Sistemas veía también los
    // tickets de BI en el Tablero, aunque canViewTicket() (por ticket
    // individual, ej. al abrir uno por URL) ya describía la intención
    // correcta en su comentario. Corregido para excluir ambos.
    const NOT_AREA_ESCALATED = { $nin: ['erp', 'bi', 'ventas', 'sistemas'] };
    if (!req.user.canViewManagerDashboard) {
      if (isErpOnlyUser(req.user)) {
        filter.$or = [
          { escalatedToArea: 'erp' },
          // 'reporte_erp' (2026-08-10) es del mismo equipo que 'erp' — bug
          // real reportado por el usuario: este filtro seguía escrito antes
          // de que existiera ese tipo, así que Yocelin/Leonardo no veían un
          // ticket reclasificado a Reporte ERP aunque canViewTicket() (el
          // check por ticket individual, más abajo en este archivo) sí lo
          // permitía — dos implementaciones de la misma regla, una se quedó
          // desactualizada. Mismo tipo de bug que ya pasó con 'soporte_bi'
          // (ver comentario arriba).
          { escalatedToArea: NOT_AREA_ESCALATED, ticketType: { $in: ['erp', 'reporte_erp'] } },
        ];
      } else if (isBiOnlyUser(req.user)) {
        filter.$or = [
          { escalatedToArea: 'bi' },
          { escalatedToArea: NOT_AREA_ESCALATED, ticketType: 'soporte_bi' },
        ];
      } else {
        // Mismo bug/fix que canViewTicket() arriba (2026-08-11): sin
        // `escalatedToArea: NOT_AREA_ESCALATED` en la 2ª condición, un
        // ticket 'aplicacion' ya enrutado a ERP/BI (escalatedToArea sin
        // cambiar ticketType) seguía cayendo en "ticketType no es
        // erp/soporte_bi/reporte_erp" y se listaba igual para Sistemas.
        filter.$or = [
          { escalatedToArea: 'sistemas' },
          { escalatedToArea: NOT_AREA_ESCALATED, ticketType: { $nin: ['erp', 'soporte_bi', 'reporte_erp'] } },
        ];
        // Ventas (2026-08-18) — a diferencia de ERP-only/BI-only (cuentas
        // dedicadas, reemplazan por completo el filtro de arriba), Miguel
        // es admin normal ADEMÁS de dueño exclusivo de Ventas: ve todo lo
        // de la rama de Sistemas de arriba, MÁS sus tickets de Ventas.
        if (isVentasUser(req.user)) filter.$or.push({ escalatedToArea: 'ventas' });
        // Admin que además es del equipo de ERP (ver isErpTeamUser) — mismas
        // 2 condiciones que la rama ERP-only de arriba.
        if (isErpTeamUser(req.user)) {
          filter.$or.push(
            { escalatedToArea: 'erp' },
            { escalatedToArea: NOT_AREA_ESCALATED, ticketType: { $in: ['erp', 'reporte_erp'] } },
          );
        }
      }
    }
    // Pedido explícito del usuario (2026-07-28, ampliando lo que al inicio
    // se había dejado solo del lado del empleado): "Solicitud de Pagos" en
    // sus apartados ajenos a Sistemas (Centro de Costos/Motivo de Pago,
    // Alta de Proveedores — ver requestAudience en Ticket.js) tampoco debe
    // verse aquí, en el Tablero de Sistemas — Sistemas no tiene ningún
    // acceso a esas plataformas para hacer algo con ellos. Sigue siendo un
    // Ticket real en la base de datos (folio, historial) y sigue abierto
    // por su _id directo (ej. desde el link del correo/Telegram) — solo se
    // excluye de este listado.
    filter.requestAudience = { $ne: 'externo' };
    const tickets = await Ticket.find(filter)
      .select(LIST_EXCLUDE_FIELDS)
      .populate('assetRefs', 'type brand model serialNumber inventoryTag')
      .populate('assignedTo', 'name role')
      .populate('appRef', 'name responsibleName responsibleArea')
      .populate('projectLabelIds')
      .sort({ createdAt: -1 });
    const anydeskMap = await getEmployeeAnydeskMap(tickets.map((t) => t.employeeRef));
    res.json(tickets.map((t) => {
      const obj = t.toObject();
      obj.employeeAnydesk = anydeskMap[String(t.employeeRef)] || '';
      return obj;
    }));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Cuántos tickets tiene cada activo (para el badge en Activos) — un solo
// query agregado en vez de pedirlo activo por activo. $unwind separa cada
// elemento de assetRefs en su propio documento antes de agrupar, para que
// un ticket con 2 equipos cuente para cada uno de los dos. Mismo criterio
// de partición de 3 flujos que canViewTicket()/GET / de arriba.
router.get('/counts-by-asset', async (req, res) => {
  try {
    // {} como valor de ticketType NO significa "sin filtro" en Mongo —
    // significaría "el campo es exactamente {}" y no matchearía nada. Para
    // el gerente (ve los 3 flujos) se omite la llave por completo en vez
    // de mandar un objeto vacío.
    const match = { assetRefs: { $ne: [] } };
    if (!req.user.canViewManagerDashboard) {
      match.ticketType = isErpOnlyUser(req.user)
        ? 'erp'
        : isBiOnlyUser(req.user)
          ? 'soporte_bi'
          : { $ne: 'erp' };
    }
    const counts = await Ticket.aggregate([
      { $match: match },
      { $unwind: '$assetRefs' },
      { $group: { _id: '$assetRefs', count: { $sum: 1 } } },
    ]);
    res.json(counts.map((c) => ({ assetRef: c._id, count: c.count })));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// `scope` separa el catálogo genérico de Sistemas del catálogo propio de BI
// (ej. "Ayuda con Excel") — pedido explícito del usuario (2026-07-31): BI
// resuelve tickets de tipo de problema muy distinto al resto y no tiene
// sentido que compartan el mismo catálogo. Default 'general' para no
// afectar el comportamiento de siempre si no se manda el query param.
router.get('/resolution-options', async (req, res) => {
  try {
    const scope = ['bi', 'erp'].includes(req.query.scope) ? req.query.scope : 'general';
    const options = await TicketResolutionOption.find({ scope }).sort({ label: 1 }).select('label');
    res.json(options.map((o) => o.label));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Pedido explícito del usuario (2026-07-28): el catálogo solo crecía (vía
// "Otro (especifica)" al resolver un ticket, ver PUT /:id/status), sin
// forma de quitar entradas de prueba/basura (ej. "brrrr"). `label` es único
// en el modelo, así que se borra por label tal cual — no hace falta exponer
// el _id en GET /resolution-options ni tocar esa respuesta.
// Eliminar es exclusivo de Administrador — pedido explícito del usuario
// (2026-08-04): "eliminar solo debería ser para administradores, de
// cualquier cosa" — antes cualquiera con acceso a Tickets (incl.
// ERP-only/BI-only) podía borrar del catálogo.
router.delete('/resolution-options/:label', adminOnly, async (req, res) => {
  try {
    const result = await TicketResolutionOption.deleteOne({ label: req.params.label });
    if (result.deletedCount === 0) return res.status(404).json({ message: 'No encontrado' });
    logAction(req.user, 'eliminar', 'catalogo_resolucion', null, req.params.label, `Eliminó "${req.params.label}" del catálogo de resoluciones`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// A quién se le puede asignar un ticket. Antes el frontend pedía esta lista
// a GET /api/users (adminOnly a secas) — lider.erp/analista.erp (viewer +
// solo permiso ERP) recibían 403 ahí, así que el selector de "Asignar a"
// les salía vacío y no podían ni verse a sí mismos para autoasignarse un
// ticket ERP, aunque canManageTicket() ya los autorizaba de sobra (bug real
// reportado 2026-07-22). Cada quien ve solo a la gente con la que de verdad
// podría compartir un ticket: un ERP-only ve a los demás ERP-only (con
// quienes comparte los tickets `erp`); todo el resto ve a los admins de
// Sistemas — mismo criterio de partición que canViewTicket(), sin exponer
// el resto de la ficha de Usuarios (permisos, oficina) que no hace falta
// para este selector.
router.get('/assignable-users', async (req, res) => {
  try {
    // becario.sistemas (role: 'viewer' + canManageTickets) también debe
    // poder aparecer aquí — mismo bug que el de arriba (2026-07-22) pero
    // para el equipo de Sistemas: sin esto, nadie podía elegirlo del
    // selector para devolverle un ticket, aunque canManageTicket() ya lo
    // autorizaba de sobra. Reportado por el usuario (2026-08-04).
    // ERP_TEAM_EMAILS (2026-12-28): el equipo de ERP se puede asignar entre
    // sí aunque alguno sea admin (ver isErpTeamUser).
    const filter = isErpOnlyUser(req.user)
      ? { $or: [
        { role: { $ne: 'admin' }, canManageGmailAccounts: { $ne: true }, canManagePlatformAccounts: { $ne: true }, canManagePlatformAccountsErp: true },
        { email: { $in: ERP_TEAM_EMAILS } },
      ] }
      : isErpTeamUser(req.user)
        ? { $or: [{ role: 'admin' }, { canManageTickets: true }, { email: { $in: ERP_TEAM_EMAILS } }] }
        : { $or: [{ role: 'admin' }, { canManageTickets: true }] };
    // `email` incluido (no solo para asignar tickets) — CuentasCompartidas.jsx
    // reusa este mismo endpoint para el dropdown de "responsable de soporte"
    // de una cuenta compartida (ver Employee.sharedAccountResponsibleUser).
    const users = await User.find(filter).select('name email').sort({ name: 1 });
    res.json(users);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Panel "Mi Equipo" del líder de BI — pedido explícito del usuario
// (2026-07-31): "cómo nos reportan a Sistemas, porque andan reportando
// muy mal" — aclarado por el usuario que se refiere a los tickets que el
// EQUIPO DE BI reporta como empleados (ej. se les descompuso su equipo),
// no a cómo BI resuelve lo que le piden. isBiOnlyUser() ya acota
// GET /tickets a solo `soporte_bi` para cualquier BI-only (líder
// incluido), así que esta información necesita su propia ruta: se
// identifica al equipo de BI por quién tiene canManageBiRequests (mismo
// criterio que isBiOnlyUser), y se buscan los tickets que ELLOS
// reportaron por nombre, de cualquier tipo que NO sea soporte_bi.
router.get('/bi-team/reports', async (req, res) => {
  try {
    if (!req.user.canViewBiTeamDashboard) {
      return res.status(403).json({ message: 'No tienes acceso a este panel' });
    }
    const biTeam = await User.find({ canManageBiRequests: true }).select('name');
    const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const nameFilters = biTeam.map((u) => new RegExp(`^${escapeRegex(u.name.trim())}$`, 'i'));
    if (nameFilters.length === 0) return res.json([]);

    const tickets = await Ticket.find({
      ticketType: { $ne: 'soporte_bi' },
      requestAudience: 'sistemas',
      employeeName: { $in: nameFilters },
    }).select(LIST_EXCLUDE_FIELDS).sort({ createdAt: -1 });
    res.json(tickets);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Etiquetas estilo Trello del Kanban de Proyectos BI — pedido explícito
// del usuario (2026-08-04): "las anotaciones las necesito como en
// Trello, tarjetas, etiquetas, y dentro de esas tarjetas comentarios" —
// SOLO para biRequestKind 'proyecto', Bases de Datos se queda igual. El
// catálogo es compartido entre todas las tarjetas (ver ProjectLabel.js).
// Declaradas ANTES de GET /:id (más abajo) — si no, Express interpreta
// "project-labels" como el :id y nunca llega aquí.
function isBiTeamOrAbove(user) {
  return isBiOnlyUser(user) || user.role === 'admin' || !!user.canViewManagerDashboard;
}

router.get('/project-labels', async (req, res) => {
  try {
    if (!isBiTeamOrAbove(req.user)) return res.status(403).json({ message: 'No tienes acceso a las etiquetas de Proyectos BI' });
    const labels = await ProjectLabel.find().sort({ name: 1 });
    res.json(labels);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post('/project-labels', async (req, res) => {
  try {
    if (!isBiTeamOrAbove(req.user)) return res.status(403).json({ message: 'No tienes acceso a las etiquetas de Proyectos BI' });
    const { name, color } = req.body;
    if (!(name || '').trim()) return res.status(400).json({ message: 'Escribe un nombre para la etiqueta' });
    if (!ProjectLabel.PROJECT_LABEL_COLORS.includes(color)) return res.status(400).json({ message: 'Color inválido' });
    const label = await ProjectLabel.create({ name: name.trim(), color });
    res.status(201).json(label);
  } catch (err) {
    if (err.code === 11000) return res.status(400).json({ message: 'Ya existe una etiqueta con ese nombre' });
    res.status(400).json({ message: err.message });
  }
});

// Eliminar es exclusivo de Administrador — pedido explícito del usuario
// (2026-08-04): antes bastaba isBiTeamOrAbove (BI-only, admin, o
// gerente.sistemas) — crear/asignar etiquetas se queda como estaba, solo
// borrar el catálogo se restringe.
router.delete('/project-labels/:id', adminOnly, async (req, res) => {
  try {
    await ProjectLabel.findByIdAndDelete(req.params.id);
    // Se quita también de cualquier tarjeta que la tuviera asignada — una
    // etiqueta borrada no debe quedar "fantasma" en ningún proyecto.
    await Ticket.updateMany({ projectLabelIds: req.params.id }, { $pull: { projectLabelIds: req.params.id } });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Ticket individual — usado para refrescar la conversación en vivo (polling)
// sin tener que volver a pedir el tablero completo cada vez.
router.get('/:id', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id)
      .populate('assetRefs', 'type brand model serialNumber inventoryTag')
      .populate('assignedTo', 'name role')
      .populate('appRef', 'name responsibleName responsibleArea')
      .populate('projectLabelIds');
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    const anydeskMap = await getEmployeeAnydeskMap([ticket.employeeRef]);
    const obj = ticket.toObject();
    obj.employeeAnydesk = anydeskMap[String(ticket.employeeRef)] || '';
    res.json(obj);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.get('/:id/attachment', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Sin evidencia adjunta' });
    if (!ticket.attachmentData) return res.status(404).json({ message: 'Sin evidencia adjunta' });
    res.setHeader('Content-Type', ticket.attachmentMimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${ticket.attachmentFileName || 'evidencia'}"`);
    res.end(ticket.attachmentData);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Segundo adjunto de "Alta de Proveedores" — comprobante de los datos
// bancarios (carátula/estado de cuenta), aparte de la CSF de arriba.
router.get('/:id/bank-proof-attachment', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Sin comprobante adjunto' });
    if (!ticket.bankProofData) return res.status(404).json({ message: 'Sin comprobante adjunto' });
    res.setHeader('Content-Type', ticket.bankProofMimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${ticket.bankProofFileName || 'comprobante-bancario'}"`);
    res.end(ticket.bankProofData);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// "Solicitud de Proyecto BI" ya rellenada — mismo patrón que /attachment y
// /bank-proof-attachment de arriba, solo que este documento lo genera el
// propio servidor (no lo sube quien reporta).
router.get('/:id/bi-document', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Sin documento adjunto' });
    if (!ticket.biDocData) return res.status(404).json({ message: 'Sin documento adjunto' });
    res.setHeader('Content-Type', ticket.biDocMimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${ticket.biDocFileName || 'solicitud-proyecto-bi.docx'}"`);
    res.end(ticket.biDocData);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put('/:id/assign', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Este ticket ya está asignado a alguien más' });
    }

    const { userId, userName } = req.body;

    // El parche puntual del 2026-08-20 (bloquear solo la reasignación de un
    // ticket de Miguel hacia su propio equipo) ya no hace falta: con el
    // bloqueo general de canEditTicketMeta (2026-09-09), si el ticket ya
    // está asignado a alguien, canEditTicketMeta ya rechazó arriba a
    // cualquiera que no sea esa persona o Gerente de Sistemas — este caso
    // era un subconjunto de ese bloqueo, ahora cubierto de raíz.
    ticket.assignedTo = userId || null;
    ticket.takeRequest = undefined; // cualquier solicitud pendiente queda obsoleta al reasignar
    ticket.assignedByName = userName || '';
    ticket.assignedAt = new Date();
    // Asignar implica que ya alguien lo está viendo — si seguía "abierto" pasa a "en proceso".
    if (ticket.status === 'abierto') {
      ticket.status = 'en_proceso';
      // BUG-09 (matriz de Felipe): el "Tiempo de resolución" se calcula
      // justo aquí, al tomarse el ticket — no antes (ver slaClassifier.js).
      assignResolutionDueAt(ticket);
    }
    await ticket.save();

    logAction(req.user, 'asignar', 'ticket', ticket._id, ticket.subject, `Asignó el ticket ${ticket.folio} a ${userName || 'nadie'}`);

    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// "Solicitar tomar" (2026-09-09) — ver Ticket.js. Reemplaza los
// escalamientos falsos que se usaban para quitarse de encima un ticket que
// "ya no le compete" a quien lo tiene: en vez de reasignárselo directo o
// escalarlo sin que se entere, se le manda una solicitud con motivo y
// decide él (o Gerente de Sistemas, ver PUT /:id/take-request/respond). No
// usa canEditTicketMeta a propósito — cualquiera que pueda VER el ticket
// puede pedirlo (canViewTicket ya filtra la exclusividad de ERP/BI/Ventas);
// el filtro real de verdad está del lado de quien acepta.
router.post('/:id/request-take', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!ticket.assignedTo) {
      return res.status(400).json({ message: 'Este ticket no tiene dueño todavía — asígnatelo directo.' });
    }
    if (String(ticket.assignedTo) === String(req.user.id)) {
      return res.status(400).json({ message: 'Ya es tuyo.' });
    }
    if (ticket.takeRequest?.requestedBy) {
      return res.status(400).json({ message: 'Ya hay una solicitud pendiente de otra persona para este ticket.' });
    }
    const reason = (req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ message: 'Escribe un motivo.' });

    ticket.takeRequest = {
      requestedBy: req.user.id,
      requestedByName: req.user.name,
      reason,
      requestedAt: new Date(),
    };
    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Solicitó tomar el ticket ${ticket.folio}: ${reason}`);
    sendPushToUser(ticket.assignedTo, {
      title: `${req.user.name} quiere tomar tu ticket ${ticket.folio}`,
      body: reason,
      url: `/tickets/general?ticket=${ticket._id}`,
    }).catch(() => {});
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Aceptar/rechazar una solicitud de "tomar" — solo quien tiene el ticket
// ahorita (o Gerente de Sistemas) decide, mismo criterio que cualquier
// otra acción sobre un ticket ya asignado (canManageTicket).
router.put('/:id/take-request/respond', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canManageTicket(req, ticket)) {
      return res.status(403).json({ message: 'No tienes permiso para responder esta solicitud.' });
    }
    if (!ticket.takeRequest?.requestedBy) {
      return res.status(400).json({ message: 'No hay ninguna solicitud pendiente.' });
    }
    const { accept } = req.body;
    const { requestedBy, requestedByName } = ticket.takeRequest;

    if (accept) {
      ticket.assignedTo = requestedBy;
      ticket.assignedByName = req.user.name;
      ticket.assignedAt = new Date();
      logAction(req.user, 'asignar', 'ticket', ticket._id, ticket.subject, `Aceptó la solicitud y le pasó el ticket ${ticket.folio} a ${requestedByName}`);
    } else {
      logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Rechazó la solicitud de ${requestedByName} de tomar el ticket ${ticket.folio}`);
    }
    ticket.takeRequest = undefined;
    await ticket.save();

    sendPushToUser(requestedBy, {
      title: accept ? `Te pasaron el ticket ${ticket.folio}` : `Tu solicitud del ticket ${ticket.folio} fue rechazada`,
      body: accept ? `${req.user.name} aceptó tu solicitud` : `${req.user.name} decidió quedarse con el ticket`,
      url: `/tickets/general?ticket=${ticket._id}`,
    }).catch(() => {});

    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// La prioridad la fija Sistemas al triage (ver Ticket.js) — independiente
// del estatus, para poder medir/ordenar por urgencia sin que eso implique
// asignar ni resolver nada todavía.
router.put('/:id/priority', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketClassification(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    const { priority } = req.body;
    if (!['baja', 'media', 'alta', 'critica'].includes(priority)) {
      return res.status(400).json({ message: 'Prioridad inválida' });
    }
    ticket.priority = priority;
    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Cambió la prioridad del ticket ${ticket.folio} a "${priority}"`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Escalamiento — pedido explícito del usuario: marcar un ticket que se sale
// del alcance del área (requiere garantía con fabricante, soporte externo,
// aprobación de otra área) para que tenga su propia bandeja (ver
// TicketsEscalamiento.jsx). Mismo permiso que el resto de acciones sobre el
// ticket — no es un rol aparte.
// Destinos válidos de escalamiento para el ticket actual (según quien
// pregunta) — pedido explícito del usuario (2026-08-03), el frontend
// arma el selector con esto en vez de tener la cadena de reglas
// duplicada en 2 lugares.
router.get('/:id/escalation-targets', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketMeta(req, ticket)) return res.json([]);
    res.json(getEscalationTargets(req.user));
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.put('/:id/escalate', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }

    // Pedido explícito del usuario (2026-08-06): "una vez escalado, ya no
    // debería desescalarse, no tiene sentido" — reportó un caso real donde
    // Miguel escaló un ticket a proveedor externo, lo desescaló "por andar
    // probando", y eso volvió a dejar escribir al empleado (ver POST
    // /:id/messages, que bloquea el chat mientras `ticket.escalated` sea
    // true). Antes esta misma ruta también servía para quitar el
    // escalamiento (`escalate: false` en el body) — ya no existe esa opción,
    // ni de aquí ni de ningún otro lado.
    //
    // Única excepción (2026-08-06, mismo reporte que el bug de ERP arriba):
    // si NI la cadena interna (persona/área) resuelve el caso, se puede dar
    // UN salto más — a Proveedor externo, como último recurso — pero solo
    // una vez (no se puede repetir ni volver a cambiar después de eso).
    // `canManageTicket` ya exige que sea justo quien tiene el ticket
    // asignado en este momento (o el Gerente de Sistemas) quien lo haga.
    // Reenrutar entre ÁREAS (2026-08-31, bug real reportado): mientras el
    // ticket sigue "flotando" en la cola de un área (escalationType==='area',
    // nadie de esa área lo ha tomado como persona todavía ni se mandó a
    // proveedor), sí se puede volver a escalar — a otra área, o directo a
    // una persona — sin las restricciones de abajo. El chat con el empleado
    // sigue igual de congelado (no se "des-escala" nada que ya estuviera
    // resuelto, que es lo que motivó la restricción original del
    // 2026-08-06). Caso real: un ticket de Isaac Chávez se escaló a BI y,
    // tras hablar con el empleado, resultó ser de Sistemas — BI no tenía
    // forma de mandarlo de vuelta, aunque "Sistemas" siempre estuvo en su
    // propia lista de destinos válidos (ver getEscalationTargets). Una vez
    // escalado a PERSONA o a PROVEEDOR sigue aplicando la restricción de
    // siempre — esos sí implican que alguien ya se hizo cargo de verdad.
    const isAreaFloating = ticket.escalated && ticket.escalationType === 'area';
    const isLastResortToProvider = ticket.escalated && req.body.kind === 'proveedor' && ticket.escalationType !== 'proveedor';
    if (ticket.escalated && !isLastResortToProvider && !isAreaFloating) {
      return res.status(400).json({ message: 'Este ticket ya está escalado — no se puede quitar ni volver a escalar (salvo, como último recurso, a Proveedor externo).' });
    }

    const { reason, kind, targetEmail, targetArea } = req.body;
    const allowed = getEscalationTargets(req.user);
    const match = allowed.find((t) => (
      t.kind === kind
      && (kind !== 'persona' || t.email === targetEmail)
      && (kind !== 'area' || t.area === targetArea)
    ));
    if (!match) {
      return res.status(403).json({ message: 'No tienes permiso para escalar este ticket a ese destino' });
    }

    const trimmedReason = (reason || '').trim();
    // 'persona' (2026-08-19): pedido explícito del usuario — un traspaso
    // interno entre compañeros de Sistemas (ej. Atsiel -> Miguel) NO debe
    // congelar el chat con el empleado ni tratarse como "escalado": el
    // ticket sigue siendo uno normal de Sistemas, solo que reasignado a
    // otra persona. El congelamiento de chat (ver `ticket.escalated` en
    // POST /:id/reply y /:id/messages) solo tiene sentido cuando el
    // ticket sale de Sistemas de verdad — a otra área (`area`) o a un
    // proveedor externo (`proveedor`). Se guardan igual
    // escalationType/escalatedByName/escalatedAt/escalationReason para
    // dejar el rastro de quién se lo pasó a quién y por qué, solo que sin
    // la bandera `escalated` que es la que bloquea todo.
    ticket.escalated = kind !== 'persona';
    ticket.escalationType = kind;
    ticket.escalationReason = trimmedReason;
    ticket.escalatedByName = req.user.name;
    ticket.escalatedAt = new Date();

    let logDetail = '';
    if (kind === 'persona') {
      const target = await User.findOne({ email: match.email });
      if (!target) return res.status(404).json({ message: `No se encontró la cuenta de ${match.label}` });
      ticket.assignedTo = target._id;
      ticket.assignedByName = req.user.name;
      ticket.assignedAt = new Date();
      ticket.takeRequest = undefined; // cualquier solicitud pendiente queda obsoleta al reasignar
      // NO se limpia escalatedToArea aquí — bug real reportado por el
      // usuario (2026-08-06): un ticket que había entrado a la cola de ERP
      // (escalatedToArea:'erp') y luego ERP lo escalaba a una persona
      // perdía esa marca, y canViewTicket() lo volvía invisible para
      // TODO ERP (incluido quien lo acababa de escalar) porque el ticket
      // original no era ticketType:'erp'. Dejarlo tal cual preserva a qué
      // cola pertenece — destinationLabel()/TicketDetailModal ya deciden
      // qué mostrar según `escalationType`, no según este campo solo.
      if (ticket.status === 'abierto') {
        ticket.status = 'en_proceso';
        assignResolutionDueAt(ticket); // BUG-09 (matriz de Felipe)
      }
      logDetail = `Escaló el ticket ${ticket.folio} a ${match.label}${trimmedReason ? `: ${trimmedReason}` : ''}`;
      await ticket.save();
      sendPushToUser(target._id, {
        title: `Te escalaron el ticket ${ticket.folio}`,
        body: trimmedReason ? trimmedReason : `Escalado por ${req.user.name}`,
        url: `/tickets/general?ticket=${ticket._id}`,
      }).catch(() => {});
    } else if (kind === 'area') {
      ticket.assignedTo = null;
      ticket.takeRequest = undefined;
      ticket.escalatedToArea = match.area;
      logDetail = `Escaló el ticket ${ticket.folio} a ${match.label}${trimmedReason ? `: ${trimmedReason}` : ''}`;
      await ticket.save();
      getAreaNotificationTargets(match.area).then((users) => {
        users.forEach((u) => {
          sendPushToUser(u._id, {
            title: `Nuevo ticket en tu cola: ${ticket.folio}`,
            body: trimmedReason ? trimmedReason : `Escalado por ${req.user.name}`,
            url: `/tickets/general?ticket=${ticket._id}`,
          }).catch(() => {});
        });
      }).catch(() => {});
    } else {
      // 'proveedor' — pedido explícito del usuario (2026-08-03, corregido
      // 2026-08-04 tras encontrarlo en uso real): queda "resuelto" de
      // nuestro lado (el empleado ya no puede escribir, ver POST
      // /:id/messages) mientras se espera al proveedor externo, sin pasar
      // todavía a `status: 'resuelto'` de verdad — eso solo lo hace el
      // botón "Servicio con el proveedor terminado" (mismo botón de
      // siempre, relabeled en TicketDetailModal.jsx), que reabre la
      // calificación normal del empleado. El seguimiento con el proveedor
      // (texto + fotos) se lleva en Notas internas — se deja sembrada la
      // primera nota para que quede claro desde dónde arrancó.
      //
      // FIX (2026-08-04) — 3 huecos reportados tras usarlo la primera vez:
      // 1) no quedaba asignado a nadie (solo se arreglaba a mano) — ahora
      //    se asigna a quien está escalando, mismo criterio que ya usa
      //    'persona' (reasignar = quedar a cargo de a quién se le entrega).
      // 2) el status se quedaba en 'abierto' para siempre — ahora pasa a
      //    'en_proceso' igual que 'persona' (con Notas públicas activas de
      //    seguimiento, esto ya no es "sin empezar a atender").
      // 3) no aplicaba ningún SLA — ahora se calcula el SLA con Proveedor
      //    (ver PROVIDER_SLA_CATALOG en Ticket.js) a partir de la
      //    Categoría de Falla que el ticket YA tenga clasificada
      //    (`slaCategory`) — el documento de la matriz es explícito: "el
      //    SLA interno se congela y se activa el tiempo... del Contrato
      //    Subyacente", por eso es un catálogo/campo APARTE
      //    (`providerSlaLabel`/`providerSlaDueAt`), no se pisa el SLA
      //    interno. Sin `slaCategory` todavía clasificada, no hay de dónde
      //    partir — queda sin SLA de proveedor hasta que se clasifique.
      // NO se limpia escalatedToArea — mismo motivo que en la rama
      // 'persona' de arriba (bug real 2026-08-06: ERP perdía visibilidad
      // de sus propios tickets al escalarlos a proveedor).
      ticket.assignedTo = req.user.id;
      ticket.assignedByName = req.user.name;
      ticket.assignedAt = new Date();
      if (ticket.status === 'abierto') {
        ticket.status = 'en_proceso';
        assignResolutionDueAt(ticket); // BUG-09 (matriz de Felipe) — mismo criterio que la rama 'persona'
      }

      const providerRow = ticket.slaCategory
        ? Ticket.PROVIDER_SLA_CATALOG.find((r) => r.category === ticket.slaCategory)
        : null;
      if (providerRow) {
        ticket.providerSlaLabel = providerRow.label;
        // BUG-10 (matriz de Felipe): mismo horario laboral que el resto de
        // los SLA — se cuenta desde el momento real de escalar (no desde
        // createdAt, el SLA de proveedor siempre arrancó así).
        ticket.providerSlaDueAt = providerRow.tResolucionProveedorMin
          ? addBusinessMinutes(new Date(), providerRow.tResolucionProveedorMin)
          : null;
      }

      ticket.internalNotes.push({
        authorName: req.user.name,
        text: `Escalado a Proveedor${trimmedReason ? `: ${trimmedReason}` : ''} — seguimiento de aquí en adelante en esta bitácora.`,
      });
      logDetail = `Escaló el ticket ${ticket.folio} a Proveedores${trimmedReason ? `: ${trimmedReason}` : ''}`;
      await ticket.save();
    }

    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, logDetail);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Categoría de Falla (SLA) — elegirla rellena Nivel de Servicio + Prioridad +
// fechas límite de un jalón, según la matriz oficial (ver Ticket.SLA_CATALOG).
// El reloj del SLA corre desde que se reportó el ticket (createdAt), no
// desde que se clasificó. Sistemas puede seguir ajustando la prioridad a
// mano después con PUT /:id/priority si el caso lo amerita.
router.put('/:id/sla-category', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketClassification(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    // ERP (2026-08-10) usa su propio tiempo personalizado en vez del
    // catálogo — ver PUT /:id/erp-sla-custom. Pedido explícito del usuario:
    // "en escalamientos exclusivamente en ERP ellos elijan los tiempos".
    if (['erp', 'reporte_erp'].includes(ticket.ticketType)) {
      return res.status(400).json({ message: 'Los tickets de ERP usan su propio tiempo personalizado (ver "Tiempos comprometidos"), no el catálogo general.' });
    }
    const { slaCategory } = req.body;
    if (!applySlaCategory(ticket, slaCategory)) {
      return res.status(400).json({ message: 'Categoría de falla inválida' });
    }

    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Clasificó el ticket ${ticket.folio} como "${slaCategory || 'sin clasificar'}"`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Tiempos comprometidos a mano, EXCLUSIVO de tickets ERP (2026-08-10) —
// pedido explícito del usuario: "los tiempos establecidos les afectan,
// como trabajan 100% con un proveedor externo son diferentes sus tiempos".
// No hay catálogo que le atine al tiempo real de un proveedor externo, así
// que ERP escribe la fecha/hora que les dieron directamente. Mismo
// canManageTicket() de siempre (ya deja exclusivo a isErpOnlyUser + Gerente
// de Sistemas para tickets erp/reporte_erp) — no hace falta un permiso nuevo.
router.put('/:id/erp-sla-custom', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!['erp', 'reporte_erp'].includes(ticket.ticketType)) {
      return res.status(400).json({ message: 'Esta acción es solo para tickets de ERP' });
    }
    if (!canEditTicketClassification(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }

    const { responseDueAt, resolutionDueAt } = req.body;
    if (!responseDueAt || !resolutionDueAt) {
      return res.status(400).json({ message: 'Indica la fecha de respuesta y la de resolución comprometidas' });
    }
    // parseMx (no new Date() directo): el <input type="datetime-local"> del
    // frontend manda un string sin zona horaria — parseado tal cual con
    // new Date() en el EC2 (que corre en UTC) guardaba 6 horas antes de lo
    // capturado. BUG-07 de la matriz de pruebas de Felipe (2026-08-20).
    const respDate = parseMx(responseDueAt);
    const resDate = parseMx(resolutionDueAt);
    if (isNaN(respDate?.getTime()) || isNaN(resDate?.getTime())) {
      return res.status(400).json({ message: 'Fechas inválidas' });
    }
    // Mismo BUG-07: tampoco validaba que las fechas fueran futuras — mismo
    // criterio ya usado en /:id/extend-sla y /:id/extend-provider-sla.
    if (respDate <= new Date() || resDate <= new Date()) {
      return res.status(400).json({ message: 'La respuesta y la resolución comprometidas deben ser en el futuro' });
    }

    ticket.slaCategory = 'Cuentas Críticas / ERP-SAE';
    ticket.slaLevel = 2;
    ticket.priority = 'alta';
    ticket.blocksWork = true;
    ticket.responseDueAt = respDate;
    ticket.resolutionDueAt = resDate;
    ticket.slaCustomByName = req.user.name;
    ticket.slaCustomAt = new Date();

    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Puso tiempos personalizados en el ticket ERP ${ticket.folio}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Reasignar la categoría de un ticket mal clasificado — pedido explícito y
// urgente del usuario (2026-07-27): antes no había forma de corregir el
// `ticketType` después de creado. Se excluyen los 3 tipos genéricos
// heredados (hardware/software/red) porque el wizard ya no los ofrece — no
// tendría sentido reasignar A algo que ya no se puede elegir al reportar.
// Guarda el tipo original + quién/cuándo para que el empleado vea en Mis
// Tickets que se reclasificó (pedido explícito: "quiero que el usuario
// aprenda a reportar").
// 'soporte_bi' se excluye a propósito: vive en su propio flujo (Mis
// Solicitudes, no el tablero general de Tickets) con campos totalmente
// distintos (biRequestKind/biProjectData/biDatabaseRequest) — reasignar
// hacia/desde ahí dejaría datos huérfanos, no tiene un caso de uso real.
// 'reporte_erp' (2026-08-10) SÍ es reasignable a propósito, a diferencia de
// 'soporte_bi' — pedido explícito del usuario: "cuando lo quiero en ERP
// redirigir a reporte ERP, me manda a solicitud de recursos" — un ticket
// normal de ERP mal clasificado (llegó como duda genérica cuando en
// realidad pedían un reporte) necesita poder reclasificarse aquí. No
// necesita datos estructurados previos para funcionar (a diferencia de
// soporte_bi, que depende de biRequestKind para saber qué formulario
// mostrar) — erpReportData simplemente queda vacío y el detalle muestra
// "—" hasta que alguien lo complete, sin romper nada.
const REASSIGNABLE_TICKET_TYPES = Ticket.TICKET_TYPES.filter((t) => !['hardware', 'software', 'red', 'soporte_bi'].includes(t));
router.put('/:id/reassign-type', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketClassification(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    // Pedido explícito del usuario (2026-08-12): "¿por qué les pones el
    // botón de reasignar categoría... si ellos son de BI?" — un ticket
    // 'soporte_bi' YA tiene su propia reclasificación (biRequestKind:
    // proyecto/bases_datos/soporte, ver BiRequestDetailModal.jsx). Ya se
    // excluía 'soporte_bi' como DESTINO (REASSIGNABLE_TICKET_TYPES), pero
    // nunca se bloqueó como ORIGEN — reasignar la categoría de un ticket
    // de BI lo sacaba del módulo de BI por completo, huérfano de
    // biProjectData/biDatabaseRequest/biStage/aprobaciones/entregable.
    if (ticket.ticketType === 'soporte_bi') {
      return res.status(400).json({ message: 'Un ticket de Soporte BI no se reclasifica aquí — usa "Bases de Datos"/"Proyectos" en el módulo de BI.' });
    }
    const { ticketType, otherTypeDetail, appRef } = req.body;
    if (!REASSIGNABLE_TICKET_TYPES.includes(ticketType)) {
      return res.status(400).json({ message: 'Categoría inválida' });
    }
    if (ticketType === ticket.ticketType) {
      return res.status(400).json({ message: 'Ese ya es el tipo actual del ticket' });
    }
    if (ticketType === 'otro' && !(otherTypeDetail || '').trim()) {
      return res.status(400).json({ message: 'Especifica de qué se trata' });
    }
    // Pedido explícito del usuario (2026-08-11): "al reclasificarlo solo me
    // deja a Aplicaciones y ya, no me deja especificar ni a qué aplicación
    // ni seguir dentro de los reportes de la aplicación" — sin esto,
    // reclasificar un ticket mal reportado como "Aplicaciones" lo dejaba
    // sin `appRef`, huérfano de a cuál aplicación real le corresponde
    // (mismo dato que ya pide el wizard de Reportar Ticket al elegir esta
    // categoría desde cero).
    let appRefDoc;
    let newOtherTypeDetail = '';
    // newEscalatedToArea (2026-08-11) — pedido explícito del usuario: "ya
    // lo debería ver Leonardo y Yoceline" — Solicitud de Pagos > Usuarios
    // enruta el correo a ERP, pero el ticket seguía viéndose en el Tablero
    // de Sistemas porque `ticketType` sigue siendo 'aplicacion', no 'erp'.
    // undefined = no toca el campo (deja lo que ya tuviera); solo se fija
    // cuando el apartado SÍ corresponde a un equipo con cola propia (ver
    // SOLICITUD_PAGOS_RECIPIENTS.area) — canViewTicket()/canManageTicket()/
    // GET '/' ya saben leer este campo para ocultarlo de Sistemas y
    // mostrarlo solo al equipo correcto.
    let newEscalatedToArea;
    if (ticketType === 'aplicacion') {
      if (!/^[a-f0-9]{24}$/i.test(appRef || '')) {
        return res.status(400).json({ message: 'Especifica a qué aplicación es' });
      }
      appRefDoc = await InternalApp.findById(appRef);
      if (!appRefDoc) return res.status(400).json({ message: 'Aplicación no encontrada' });
      // Solicitud de Pagos (2026-08-11, pedido explícito del usuario: "no
      // me dejó poner la categoría de usuarios para que se fuera a
      // Leonardo") — esta app enruta por APARTADO (Usuarios→ERP, Centro de
      // Costos/Motivo de Pago→Contabilidad, Alta de Proveedores→Pagos, ver
      // SOLICITUD_PAGOS_RECIPIENTS/findSolicitudPagosRule arriba), así que
      // sin el apartado el correo se cae al enrutamiento genérico de
      // Sistemas en vez de a quien de verdad le toca.
      if (appRefDoc.name.trim().toLowerCase().includes(SOLICITUD_PAGOS_APP_NAME)) {
        newOtherTypeDetail = (otherTypeDetail || '').trim();
        if (!newOtherTypeDetail) {
          return res.status(400).json({ message: 'Especifica el apartado (Usuarios, Centro de Costos/Motivo de Pago o Alta de Proveedores)' });
        }
        const pagosRule = findSolicitudPagosRule(newOtherTypeDetail);
        if (pagosRule?.area) newEscalatedToArea = pagosRule.area;
      }
      // Ventas (2026-08-18) — mismo criterio que Solicitud de Pagos arriba:
      // reclasificar un ticket mal reportado HACIA Ventas también debe
      // aislarlo de una vez, no solo cuando nace así desde POST /mine.
      if (appRefDoc.name.trim().toLowerCase().includes(VENTAS_APP_NAME)) newEscalatedToArea = 'ventas';
    } else if (ticketType === 'otro') {
      newOtherTypeDetail = otherTypeDetail.trim();
    }

    const fromLabel = Ticket.TICKET_TYPE_LABELS[ticket.ticketType];
    const toLabel = Ticket.TICKET_TYPE_LABELS[ticketType];
    if (!ticket.originalTicketType) ticket.originalTicketType = ticket.ticketType;
    ticket.ticketType = ticketType;
    ticket.otherTypeDetail = newOtherTypeDetail;
    ticket.appRef = ticketType === 'aplicacion' ? appRefDoc._id : undefined;
    ticket.reassignedByName = req.user.name;
    ticket.reassignedAt = new Date();
    // Pedido explícito del usuario (2026-08-11): "aparte me sigue
    // apareciendo" — reclasificar el ticket lo saca de SU responsabilidad,
    // pero `assignedTo` no se limpiaba, así que seguía viéndolo como
    // "asignado a mí" aunque ya no le tocara. Queda sin asignar para que
    // quien de verdad corresponda (ya notificado arriba) se autoasigne al
    // contestar, mismo mecanismo que ya existe en POST /:id/messages.
    ticket.assignedTo = undefined;
    ticket.assignedByName = undefined;
    ticket.assignedAt = undefined;
    ticket.takeRequest = undefined; // cualquier solicitud pendiente queda obsoleta al reclasificar
    if (newEscalatedToArea) ticket.escalatedToArea = newEscalatedToArea;
    await ticket.save();
    await ticket.populate('appRef', 'name responsibleName responsibleArea');

    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Reasignó el ticket ${ticket.folio} de "${fromLabel}" a "${toLabel}"${appRefDoc ? ` (${appRefDoc.name})` : ''}`);

    // Re-notificar con la clasificación NUEVA — pedido explícito del
    // usuario: sin esto, aunque quedara bien etiquetado, a quien de verdad
    // le toca (ej. Leonardo/ERP) nunca se entera — el correo original ya
    // se mandó a quien fuera responsable de la clasificación VIEJA. Sin
    // await — nunca debe demorar ni romper la respuesta si algo falla.
    Employee.findById(ticket.employeeRef).select('office sharedAccountResponsibleUsers')
      .populate('sharedAccountResponsibleUsers', 'email')
      .then((emp) => getTicketEmailRecipients(ticket, appRefDoc?.name || '', emp?.office, (emp?.sharedAccountResponsibleUsers || []).map((u) => u.email)))
      .then(({ emails, audience }) => {
        if (emails.length === 0) return;
        const { subject: emailSubject, html } = audience === 'externo'
          ? buildExternalTicketNotificationEmail(ticket, { employeeName: ticket.employeeName, appName: appRefDoc?.name })
          : buildTicketNotificationEmail(ticket, {
            employeeName: ticket.employeeName,
            otherTypeDetail: ticket.otherTypeDetail,
            typeLabel: toLabel,
            assetsLabel: '',
            appName: appRefDoc?.name,
            ticketsUrl: process.env.FRONTEND_URL ? `${process.env.FRONTEND_URL}/login?next=%2Ftickets` : '',
          });
        notifyEmail({ to: emails, subject: `Ticket reclasificado — ${emailSubject}`, html });
      })
      .catch(() => {});
    notifyTelegram(
      `🔁 <b>Ticket reclasificado</b>\n` +
      `Folio: ${ticket.folio}\n` +
      `De "${fromLabel}" a "${toLabel}"${appRefDoc ? ` — ${appRefDoc.name}` : ''}${ticket.otherTypeDetail ? ` (${ticket.otherTypeDetail})` : ''}\n` +
      `<a href="${ticketAdminUrl(ticket._id)}">Ver ticket</a>`
    );

    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Redirigir a Solicitud de Recursos (2026-08-07) — pedido explícito del
// usuario: el empleado confunde qué es un ticket y qué es una Solicitud de
// Recursos. Crea la Solicitud de Recursos equivalente (genérica, "Otro
// (especifica)" con el asunto del ticket como detalle — no se asume que
// siempre es "Software o Licencia") y deja la marca en el ticket. El
// ticket SIGUE funcionando normal — a diferencia del escalamiento, esto NO
// bloquea el chat, es solo un aviso visual (ver TicketCard.jsx/
// TicketDetailModal.jsx).
router.put('/:id/redirect-to-resource-request', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketClassification(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    // Mismo criterio que PUT /:id/reassign-type (2026-08-12, pedido
    // explícito del usuario): un ticket de Soporte BI no tiene equivalente
    // como Solicitud de Recursos — redirigirlo perdería toda su estructura
    // de BI sin ganar nada útil del otro lado.
    if (ticket.ticketType === 'soporte_bi') {
      return res.status(400).json({ message: 'Un ticket de Soporte BI no se redirige a Solicitud de Recursos.' });
    }
    if (ticket.redirectedToResourceRequest) {
      return res.status(400).json({ message: 'Este ticket ya está redirigido a una Solicitud de Recursos' });
    }

    const reason = (req.body.reason || '').trim();
    const employee = ticket.employeeRef ? await Employee.findById(ticket.employeeRef).select('position area department') : null;

    const resourceRequest = await ResourceRequest.create({
      employeeName: ticket.employeeName,
      position: employee?.position || '',
      department: [employee?.area, employee?.department].filter(Boolean).join(' / '),
      employeeRef: ticket.employeeRef || undefined,
      resourceItems: ['Otro (especifica)'],
      otherDetail: ticket.subject,
      itemDecisions: [{ label: 'Otro (especifica)', status: 'pendiente' }],
      statusDetail: `🕓 Falta decidir: Otro (especifica)`,
      justification: ticket.description || ticket.subject,
      raw: { redirectedFromTicket: ticket._id, redirectedFromFolio: ticket.folio, redirectedFromReason: reason },
    });

    ticket.redirectedToResourceRequest = resourceRequest._id;
    ticket.redirectReason = reason;
    ticket.redirectedByName = req.user.name;
    ticket.redirectedAt = new Date();
    await ticket.save();

    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject,
      `Redirigió el ticket ${ticket.folio} a Solicitud de Recursos${reason ? `: ${reason}` : ''}`);
    logAction(req.user, 'crear', 'solicitud_recurso', resourceRequest._id, resourceRequest.employeeName,
      `Creada al redirigir el ticket ${ticket.folio}${reason ? `: ${reason}` : ''}`);

    res.json({ ticket, resourceRequestId: resourceRequest._id });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.put('/:id/status', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }

    let { status, resolution, resolutionNotes, addToCatalog, skipCsat } = req.body;
    if (!['abierto', 'en_proceso', 'resuelto', 'cerrado'].includes(status)) {
      return res.status(400).json({ message: 'Estatus inválido' });
    }
    // "No calificar" (2026-09-09, ver Ticket.skipCsat) — no tiene caso
    // pasar por 'resuelto' esperando una calificación que nunca va a
    // llegar, así que se fuerza directo a 'cerrado'.
    if (skipCsat && ['abierto', 'en_proceso'].includes(status)) skipCsat = false; // solo aplica al resolver/cerrar
    if (skipCsat) status = 'cerrado';
    // Pedido explícito del usuario (2026-07-24): un ticket resuelto/cerrado
    // NUNCA vuelve a abierto/en_proceso — ni solo (ver POST /:id/messages,
    // ya no reabre) ni a mano (se quitó el botón "Reabrir" del panel). Se
    // bloquea aquí también por si alguien llama la ruta directo.
    if (['abierto', 'en_proceso'].includes(status) && ['resuelto', 'cerrado'].includes(ticket.status)) {
      return res.status(400).json({ message: 'Un ticket resuelto o cerrado ya no se puede reabrir.' });
    }
    // Pedido explícito del usuario (2026-07-27): "si yo Sistemas digo que ya
    // lo voy a cerrar es porque ya me cercioré que funciona" — resolver y
    // cerrar ya no son dos pasos separados. El frontend ahora manda
    // status='cerrado' directo desde el formulario de resolución (ver
    // handleResolve() en TicketDetailModal.jsx), así que la captura de
    // resolución aplica para 'resuelto' Y 'cerrado', no solo 'resuelto'
    // (ese status casi no se va a volver a usar, pero se deja vivo por los
    // tickets que ya estaban ahí antes de este cambio).
    if (['resuelto', 'cerrado'].includes(status) && !ticket.resolvedAt) {
      if (!(resolution || '').trim()) return res.status(400).json({ message: 'Selecciona cómo se resolvió' });
      ticket.resolution = resolution.trim();
      ticket.resolutionNotes = (resolutionNotes || '').trim();
      ticket.resolvedByName = req.user.name;
      ticket.resolvedAt = new Date();

      if (addToCatalog && resolution.trim()) {
        try {
          const scope = ticket.ticketType === 'soporte_bi' ? 'bi' : ['erp', 'reporte_erp'].includes(ticket.ticketType) ? 'erp' : 'general';
          await TicketResolutionOption.create({ label: resolution.trim(), addedByName: req.user.name, scope });
        } catch (err) {
          if (err.code !== 11000) throw err; // 11000 = ya existía, se ignora
        }
      }
    }
    ticket.status = status;
    if (skipCsat) ticket.skipCsat = true;
    // Una solicitud de "tomar" pendiente ya no tiene caso sobre un ticket
    // resuelto/cerrado — se limpia para no dejarla colgada sin respuesta.
    if (['resuelto', 'cerrado'].includes(status)) ticket.takeRequest = undefined;
    await ticket.save();

    const actionByStatus = { resuelto: 'resolver', cerrado: 'resolver', abierto: 'editar', en_proceso: 'editar' };
    logAction(req.user, actionByStatus[status], 'ticket', ticket._id, ticket.subject, `Cambió el ticket ${ticket.folio} a estatus "${status}"`);

    // Pedido explícito del usuario (2026-07-28, avisos por push; ajustado
    // 2026-08-03): el momento que de verdad le importa al empleado ya no es
    // "Sistemas cerró tu ticket" (eso ahora lo dispara su propia
    // calificación, ver POST /:id/satisfaction) sino "Sistemas ya lo
    // resolvió, ven a calificar". Se deja el aviso de 'cerrado' vivo por si
    // algún día se vuelve a setear directo desde aquí (ej. una herramienta
    // interna), pero el flujo normal de Sistemas ya no manda ese status.
    if (status === 'resuelto') {
      sendPushToEmployee(ticket.employeeRef, {
        title: 'Tu ticket fue resuelto',
        body: ticket.resolution ? `Resolución: ${ticket.resolution} — califica la atención.` : 'Sistemas ya lo resolvió — califica la atención.',
        url: employeePortalUrl(ticket),
      }).catch(() => {});
    } else if (status === 'cerrado') {
      sendPushToEmployee(ticket.employeeRef, {
        title: 'Tu ticket fue cerrado',
        body: ticket.resolution ? `Resolución: ${ticket.resolution}` : 'Sistemas ya lo cerró.',
        url: employeePortalUrl(ticket),
      }).catch(() => {});
    }

    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Confirmar el cierre de un ticket marcado como candidato a abandono
// (2026-08-13, pedido explícito del usuario) — el "sí, ciérralo" del
// aviso que ve Sistemas en vez del cierre 100% automático de antes. Mismo
// efecto que tenía el auto-cierre viejo: directo a "cerrado", nunca pasa
// por "resuelto" (sin encuesta de satisfacción para quien dejó de
// cooperar).
router.put('/:id/close-abandoned', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    if (!ticket.awaitingCloseAuthorization) {
      return res.status(400).json({ message: 'Este ticket no está pendiente de cierre por abandono' });
    }
    ticket.status = 'cerrado';
    ticket.resolution = 'Cerrado — venció el tiempo de resolución y el empleado no volvió a responder en el chat.';
    ticket.resolvedByName = req.user.name;
    ticket.resolvedAt = new Date();
    ticket.awaitingCloseAuthorization = false;
    await ticket.save();
    logAction(req.user, 'resolver', 'ticket', ticket._id, ticket.subject, `Cerró el ticket ${ticket.folio} por falta de respuesta del empleado`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// "Cerrar por mal reporte" (2026-09-09, pedido explícito del usuario): "si
// cierro tickets porque hicieron un mal reporte, quiero que ni me aparezca
// en el historial... y obvio NO califica" — para reportes que ni siquiera
// eran un caso real (mal hecho, duplicado, etc.), no una resolución de
// verdad. Va directo a 'cerrado' igual que close-abandoned (nunca pasa por
// 'resuelto', sin encuesta) Y ADEMÁS marca `badReport` para que
// Gerencia.jsx lo excluya por completo de las estadísticas por persona —
// a diferencia de skipCsat (ver PUT /:id/status), esto no debe verse como
// un ticket atendido. Se registra con acción 'editar' (no 'resolver') en
// la auditoría a propósito, para no inflar el score de actividad de
// Indicadores.jsx con algo que no fue un caso real.
router.put('/:id/close-bad-report', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    if (['resuelto', 'cerrado'].includes(ticket.status)) {
      return res.status(400).json({ message: 'Este ticket ya está resuelto/cerrado' });
    }
    const reason = (req.body.reason || '').trim();
    ticket.status = 'cerrado';
    ticket.resolution = 'Cerrado por mal reporte';
    ticket.resolutionNotes = reason;
    ticket.resolvedByName = req.user.name;
    ticket.resolvedAt = new Date();
    ticket.skipCsat = true;
    ticket.badReport = true;
    ticket.takeRequest = undefined;
    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Cerró el ticket ${ticket.folio} por mal reporte${reason ? `: ${reason}` : ''}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Extender el tiempo de resolución a mano, con justificación (2026-08-13,
// pedido explícito del usuario) — el "no, dame más tiempo" del mismo
// aviso: para cuando el que no ha contestado es Sistemas mismo (ocupado
// con el caso), no el empleado ignorando. Queda registrado en
// `slaExtensions` (motivo + quién + cuándo + fecha anterior/nueva) para
// que un reporte de SLA no lo cuente como una violación sin explicación.
router.put('/:id/extend-sla', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketClassification(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    const { newResolutionDueAt, reason } = req.body;
    const trimmedReason = (reason || '').trim();
    if (!trimmedReason) return res.status(400).json({ message: 'Escribe la justificación' });
    // parseMx, no new Date() directo — mismo bug de desfase -6h que
    // BUG-07 (matriz de Felipe, 2026-08-20): este input es el mismo
    // <input type="datetime-local"> sin zona horaria.
    const parsedDate = parseMx(newResolutionDueAt);
    if (!newResolutionDueAt || Number.isNaN(parsedDate?.getTime())) {
      return res.status(400).json({ message: 'Elige una fecha/hora válida' });
    }
    if (parsedDate <= new Date()) {
      return res.status(400).json({ message: 'La nueva fecha debe ser en el futuro' });
    }
    ticket.slaExtensions.push({
      extendedByName: req.user.name,
      reason: trimmedReason,
      previousResolutionDueAt: ticket.resolutionDueAt,
      newResolutionDueAt: parsedDate,
    });
    ticket.resolutionDueAt = parsedDate;
    ticket.awaitingCloseAuthorization = false;
    ticket.awaitingCloseSince = undefined;
    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Amplió el tiempo de resolución del ticket ${ticket.folio}: ${trimmedReason}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Extender el SLA CON PROVEEDOR a mano, con justificación (2026-08-19,
// pedido explícito del usuario tras un caso real: un técnico de Lenovo
// revisó en remoto el equipo de Sue y no quedó resuelto — el ticket se
// está retrasando sin que sea culpa de Sistemas ni del proveedor). Mismo
// patrón que /:id/extend-sla, pero mueve `providerSlaDueAt` en vez de
// `resolutionDueAt` — el SLA interno sigue congelado mientras el ticket
// esté escalado, esto solo corrige el reloj del proveedor.
router.put('/:id/extend-provider-sla', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketClassification(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    if (ticket.escalationType !== 'proveedor') {
      return res.status(400).json({ message: 'Este ticket no está escalado a un proveedor externo' });
    }
    const { newProviderSlaDueAt, reason } = req.body;
    const trimmedReason = (reason || '').trim();
    if (!trimmedReason) return res.status(400).json({ message: 'Escribe la justificación' });
    // parseMx, no new Date() directo — mismo bug de desfase -6h que
    // BUG-07 (matriz de Felipe, 2026-08-20).
    const parsedDate = parseMx(newProviderSlaDueAt);
    if (!newProviderSlaDueAt || Number.isNaN(parsedDate?.getTime())) {
      return res.status(400).json({ message: 'Elige una fecha/hora válida' });
    }
    if (parsedDate <= new Date()) {
      return res.status(400).json({ message: 'La nueva fecha debe ser en el futuro' });
    }
    ticket.providerSlaExtensions.push({
      extendedByName: req.user.name,
      reason: trimmedReason,
      previousProviderSlaDueAt: ticket.providerSlaDueAt,
      newProviderSlaDueAt: parsedDate,
    });
    ticket.providerSlaDueAt = parsedDate;
    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Amplió el SLA con proveedor del ticket ${ticket.folio}: ${trimmedReason}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

const BI_STAGES = ['recibido', 'en_definicion', 'en_desarrollo', 'en_revision', 'entregado'];

// Etapa de trabajo de BI (Bases de Datos/Proyectos) — pedido explícito del
// usuario (2026-07-30): "gestionar cómo lo resuelve BI", con etapas
// propias en vez de solo abierto/en_proceso/resuelto/cerrado. Mismo
// permiso de siempre (canManageTicket): BI puede mover un ticket sin
// asignar o asignado a sí mismo, igual que cualquier persona con un
// ticket ERP — no hay carve-out especial para BI-only aquí.
router.put('/:id/bi-stage', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (ticket.ticketType !== 'soporte_bi') {
      return res.status(400).json({ message: 'Esta acción es solo para tickets de Soporte BI' });
    }
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }

    const { biStage } = req.body;
    if (!BI_STAGES.includes(biStage)) return res.status(400).json({ message: 'Etapa inválida' });
    if (['resuelto', 'cerrado'].includes(ticket.status)) {
      return res.status(400).json({ message: 'Un ticket resuelto o cerrado ya no se puede modificar.' });
    }
    // Una solicitud de Bases de Datos no llega a "Entregado" sin el archivo
    // real — para eso está POST /:id/bi-deliver (sube el archivo Y avanza
    // la etapa en un solo paso). Esta ruta solo mueve etapas intermedias
    // para bases_datos; "Proyecto" sí puede marcarse entregado aquí (no
    // tiene archivo que entregar, solo el .docx de la solicitud).
    if (biStage === 'entregado' && ticket.biRequestKind === 'bases_datos' && !ticket.biDeliverableId) {
      return res.status(400).json({ message: 'Para marcar como entregada una base de datos, adjunta el archivo (Entregar base de datos).' });
    }
    // Mismo criterio que arriba, pero para "proyecto": el entregable es la
    // URL del reporte publicado, no un archivo.
    if (biStage === 'entregado' && ticket.biRequestKind === 'proyecto' && !ticket.biPublishedUrl?.trim()) {
      return res.status(400).json({ message: 'Para marcar como entregado un proyecto, agrega la URL del reporte publicado.' });
    }

    ticket.biStage = biStage;
    ticket.biStageUpdatedAt = new Date();
    ticket.biStageUpdatedByName = req.user.name;

    // Al entregar, se marca resuelto de una vez (mismo criterio que
    // "resolver y cerrar ya no son dos pasos separados" del PUT /:id/status)
    // — así el empleado ve "resuelto" y se habilita la encuesta CSAT sin
    // que BI tenga que repetir la acción en dos lugares distintos.
    let justDelivered = false;
    if (biStage === 'entregado' && !ticket.resolvedAt) {
      ticket.status = 'resuelto';
      ticket.resolution = 'Entregado por BI';
      ticket.resolvedByName = req.user.name;
      ticket.resolvedAt = new Date();
      justDelivered = true;
    }

    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Cambió la etapa de BI del ticket ${ticket.folio} a "${biStage}"`);

    // Pedido de BI (2026-08-18, punto 4: "que al cierre del proyecto, el
    // usuario califique"): el CSAT ya se habilitaba solo (ver arriba,
    // status pasa a 'resuelto'), pero nadie le avisaba al empleado que ya
    // podía calificar — encontrado al investigar el pedido: esta ruta
    // guardaba el cambio y ya, sin ningún push, a diferencia de PUT
    // /:id/status que sí avisa "Tu ticket fue resuelto... califica" para
    // tickets normales. Mismo criterio aquí para Proyecto/Bases de Datos.
    if (justDelivered) {
      sendPushToEmployee(ticket.employeeRef, {
        title: ticket.biRequestKind === 'proyecto' ? 'Tu proyecto de BI fue entregado' : 'Tu solicitud a BI fue entregada',
        body: 'Ya está listo — califica la atención para cerrarlo.',
        url: employeePortalUrl(ticket),
      }).catch(() => {});
    }

    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.put('/:id/project-labels', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (ticket.biRequestKind !== 'proyecto') {
      return res.status(400).json({ message: 'Esta acción es solo para Solicitudes de Proyecto' });
    }
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    const { labelIds } = req.body;
    if (!Array.isArray(labelIds)) return res.status(400).json({ message: 'labelIds debe ser un arreglo' });
    ticket.projectLabelIds = labelIds;
    await ticket.save();
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// URL del reporte publicado (Power BI) — pedido explícito de BI (Ivan
// Ramirez, 2026-08-10): el entregable de "proyecto" es un enlace, no un
// archivo. Editable en cualquier momento (no solo antes de "entregado"),
// por si el enlace cambia después de publicado.
router.put('/:id/bi-published-url', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (ticket.biRequestKind !== 'proyecto') {
      return res.status(400).json({ message: 'Esta acción es solo para Solicitudes de Proyecto' });
    }
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    const url = (req.body.url || '').trim();
    if (url && !/^https?:\/\//i.test(url)) {
      return res.status(400).json({ message: 'La URL debe empezar con http:// o https://' });
    }
    ticket.biPublishedUrl = url;
    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Actualizó la URL del reporte publicado del ticket ${ticket.folio}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/project-comments', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (ticket.biRequestKind !== 'proyecto') {
      return res.status(400).json({ message: 'Esta acción es solo para Solicitudes de Proyecto' });
    }
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    const text = (req.body.text || '').trim();
    if (!text) return res.status(400).json({ message: 'Escribe un comentario' });
    ticket.projectComments.push({ authorName: req.user.name, text });
    await ticket.save();
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Vincular una solicitud de Bases de Datos a un Proyecto ya existente —
// pedido explícito de BI (Iván Ramirez, 2026-08-12): "¿puedo reasignar una
// base de datos a un proyecto?". Deja las 2 solicitudes independientes
// (cada una con su propio flujo) pero enlazadas para verlas juntas — ver
// comentario de `biProjectRef` en models/Ticket.js. `projectId` vacío/null
// quita el vínculo.
router.put('/:id/bi-link-project', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (ticket.biRequestKind !== 'bases_datos') {
      return res.status(400).json({ message: 'Esta acción es solo para solicitudes de Bases de Datos' });
    }
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    const { projectId } = req.body;
    let projectFolio = '';
    if (!projectId) {
      ticket.biProjectRef = null;
    } else {
      if (!/^[a-f0-9]{24}$/i.test(projectId)) return res.status(400).json({ message: 'Proyecto inválido' });
      const project = await Ticket.findOne({ _id: projectId, biRequestKind: 'proyecto' }).select('folio');
      if (!project) return res.status(400).json({ message: 'Proyecto no encontrado' });
      ticket.biProjectRef = project._id;
      projectFolio = project.folio;
    }
    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject,
      projectFolio ? `Vinculó la solicitud de Bases de Datos ${ticket.folio} al proyecto ${projectFolio}` : `Quitó el vínculo de proyecto de ${ticket.folio}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Convertir una solicitud de Bases de Datos en Proyecto — mismo pedido de
// BI que bi-link-project, pero la otra opción: en vez de solo enlazarlas,
// la solicitud misma CAMBIA de tipo (deja atrás aprobar/rechazar/entregar
// archivo y pasa al Kanban de Proyectos con etapas/etiquetas/comentarios).
// Sin ruta de regreso (proyecto -> bases_datos) porque no se pidió — un
// Proyecto ya recibió comentarios/etiquetas que no tienen equivalente del
// otro lado.
router.put('/:id/bi-convert-to-project', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (ticket.biRequestKind !== 'bases_datos') {
      return res.status(400).json({ message: 'Esta acción es solo para solicitudes de Bases de Datos' });
    }
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    if (['resuelto', 'cerrado'].includes(ticket.status)) {
      return res.status(400).json({ message: 'Una solicitud ya resuelta o cerrada no se puede convertir' });
    }
    ticket.biRequestKind = 'proyecto';
    if (!ticket.biProjectData) ticket.biProjectData = {};
    ticket.biProjectRef = null;
    ticket.biStage = 'recibido';
    ticket.biStageUpdatedAt = new Date();
    ticket.biStageUpdatedByName = req.user.name;
    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Convirtió la solicitud de Bases de Datos ${ticket.folio} en Proyecto`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Aprobar/rechazar una solicitud de Bases de Datos — pedido explícito del
// usuario (2026-07-31), mismo shape que el aprobar/rechazar de
// resourceRequests.js (reviewedByName/reviewedAt + logAction, el motivo de
// rechazo NO obligatorio en el servidor). Solo tiene sentido mientras la
// solicitud sigue en "Recibido", sin aprobar/rechazar todavía.
router.put('/:id/bi-approve', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (ticket.biRequestKind !== 'bases_datos') {
      return res.status(400).json({ message: 'Esta acción es solo para solicitudes de Bases de Datos' });
    }
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    if (ticket.biApprovedAt || ticket.biRejectedAt) {
      return res.status(400).json({ message: 'Esta solicitud ya fue aprobada o rechazada' });
    }

    ticket.biApprovedByName = req.user.name;
    ticket.biApprovedAt = new Date();
    ticket.biStage = 'en_definicion';
    ticket.biStageUpdatedAt = new Date();
    ticket.biStageUpdatedByName = req.user.name;
    ticket.status = 'en_proceso';
    await ticket.save();

    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Aprobó la solicitud de Bases de Datos del ticket ${ticket.folio}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.put('/:id/bi-reject', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (ticket.biRequestKind !== 'bases_datos') {
      return res.status(400).json({ message: 'Esta acción es solo para solicitudes de Bases de Datos' });
    }
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    if (ticket.biApprovedAt || ticket.biRejectedAt) {
      return res.status(400).json({ message: 'Esta solicitud ya fue aprobada o rechazada' });
    }

    ticket.biRejectionReason = req.body.reason || '';
    ticket.biRejectedByName = req.user.name;
    ticket.biRejectedAt = new Date();
    ticket.status = 'cerrado';
    await ticket.save();

    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Rechazó la solicitud de Bases de Datos del ticket ${ticket.folio}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Entrega real de la base de datos — pedido explícito del usuario
// (2026-07-30): "que cuando abran el ticket ahí esté la BD". Sube el
// archivo a GridFS Y avanza a "entregado" en un solo paso (mismo efecto
// de auto-resolver que ya tiene PUT /:id/bi-stage al llegar ahí) — así
// BI no repite la acción en dos lugares.
router.post('/:id/bi-deliver', (req, res, next) => {
  uploadBiDeliverable.single('deliverable')(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message || 'No se pudo subir el archivo' });
    next();
  });
}, async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (ticket.ticketType !== 'soporte_bi' || ticket.biRequestKind !== 'bases_datos') {
      return res.status(400).json({ message: 'Esta acción es solo para solicitudes de Bases de Datos' });
    }
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    if (['resuelto', 'cerrado'].includes(ticket.status)) {
      return res.status(400).json({ message: 'Un ticket resuelto o cerrado ya no se puede modificar.' });
    }
    if (!ticket.biApprovedAt) {
      return res.status(400).json({ message: 'Aprueba la solicitud antes de entregar la base de datos' });
    }
    if (!req.file) return res.status(400).json({ message: 'Adjunta el archivo a entregar' });

    // Si ya había un archivo entregado antes (se vuelve a subir), se borra
    // el viejo de GridFS para no dejar basura huérfana.
    if (ticket.biDeliverableId) await deleteFile(ticket.biDeliverableId, 'biDeliverables');

    const fileId = await uploadBuffer(req.file.buffer, req.file.originalname, req.file.mimetype, 'biDeliverables');
    ticket.biDeliverableId = fileId;
    ticket.biDeliverableMimeType = req.file.mimetype;
    ticket.biDeliverableFileName = req.file.originalname;
    ticket.biDeliveredAt = new Date();
    ticket.biDeliveredByName = req.user.name;

    ticket.biStage = 'entregado';
    ticket.biStageUpdatedAt = new Date();
    ticket.biStageUpdatedByName = req.user.name;
    // Pedido explícito del usuario (2026-07-31): al entregar la base de
    // datos, el estatus visible al empleado en Mis Solicitudes debe ser
    // "cerrado" (no "resuelto" — ese vocabulario quedó para tickets
    // normales, ver PUT /:id/status).
    if (!ticket.resolvedAt) {
      ticket.status = 'cerrado';
      ticket.resolution = 'Entregado por BI';
      ticket.resolvedByName = req.user.name;
      ticket.resolvedAt = new Date();
    }

    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Entregó la base de datos del ticket ${ticket.folio}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Reportes ERP (2026-08-10) — mismo trato que "Proyecto"/"Bases de Datos"
// de BI arriba: etapas propias + entregable en GridFS, pero sin el gate de
// aprobación (no se pidió aquí) y sin Trello (etiquetas/comentarios).
const ERP_STAGES = ['recibido', 'en_definicion', 'en_desarrollo', 'en_revision', 'entregado'];

router.put('/:id/erp-stage', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (ticket.ticketType !== 'reporte_erp') {
      return res.status(400).json({ message: 'Esta acción es solo para Reportes ERP' });
    }
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }

    const { erpStage } = req.body;
    if (!ERP_STAGES.includes(erpStage)) return res.status(400).json({ message: 'Etapa inválida' });
    if (['resuelto', 'cerrado'].includes(ticket.status)) {
      return res.status(400).json({ message: 'Un ticket resuelto o cerrado ya no se puede modificar.' });
    }
    // No se puede marcar "Entregado" sin el archivo real — para eso está
    // POST /:id/erp-deliver (sube el archivo Y avanza la etapa en un paso).
    if (erpStage === 'entregado' && !ticket.erpDeliverableId) {
      return res.status(400).json({ message: 'Para marcar como entregado un reporte, adjunta el archivo (Entregar reporte).' });
    }

    ticket.erpStage = erpStage;
    ticket.erpStageUpdatedAt = new Date();
    ticket.erpStageUpdatedByName = req.user.name;

    if (erpStage === 'entregado' && !ticket.resolvedAt) {
      ticket.status = 'resuelto';
      ticket.resolution = 'Entregado por ERP';
      ticket.resolvedByName = req.user.name;
      ticket.resolvedAt = new Date();
    }

    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Cambió la etapa del reporte ERP ${ticket.folio} a "${erpStage}"`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.post('/:id/erp-deliver', (req, res, next) => {
  uploadErpDeliverable.single('deliverable')(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message || 'No se pudo subir el archivo' });
    next();
  });
}, async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (ticket.ticketType !== 'reporte_erp') {
      return res.status(400).json({ message: 'Esta acción es solo para Reportes ERP' });
    }
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    if (['resuelto', 'cerrado'].includes(ticket.status)) {
      return res.status(400).json({ message: 'Un ticket resuelto o cerrado ya no se puede modificar.' });
    }
    if (!req.file) return res.status(400).json({ message: 'Adjunta el archivo a entregar' });

    if (ticket.erpDeliverableId) await deleteFile(ticket.erpDeliverableId, 'erpDeliverables');

    const fileId = await uploadBuffer(req.file.buffer, req.file.originalname, req.file.mimetype, 'erpDeliverables');
    ticket.erpDeliverableId = fileId;
    ticket.erpDeliverableMimeType = req.file.mimetype;
    ticket.erpDeliverableFileName = req.file.originalname;
    ticket.erpDeliveredAt = new Date();
    ticket.erpDeliveredByName = req.user.name;

    ticket.erpStage = 'entregado';
    ticket.erpStageUpdatedAt = new Date();
    ticket.erpStageUpdatedByName = req.user.name;
    if (!ticket.resolvedAt) {
      ticket.status = 'resuelto';
      ticket.resolution = 'Entregado por ERP';
      ticket.resolvedByName = req.user.name;
      ticket.resolvedAt = new Date();
    }

    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Entregó el reporte ERP del ticket ${ticket.folio}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Sistemas responde sin necesidad de marcar el ticket como resuelto —
// permite ida y vuelta real ("¿me pasas una captura?", "ya lo intenté, sigue
// igual") antes de llegar a una resolución formal.
router.post('/:id/reply', (req, res, next) => {
  upload.single('attachment')(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message || 'No se pudo subir la imagen' });
    next();
  });
}, async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canManageTicket(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede responderlo' });
    }
    // Bug real reportado por el usuario (2026-08-05): esto solo bloqueaba
    // 'cerrado' — un ticket "resuelto" (que todavía no se cierra solo, ver
    // comentario más abajo sobre el cierre disparado por el empleado al
    // calificar) seguía dejando mandar mensajes desde Sistemas.
    if (['resuelto', 'cerrado'].includes(ticket.status)) {
      return res.status(400).json({ message: 'Este ticket ya está resuelto — no se pueden mandar más mensajes.' });
    }
    // Pedido explícito del usuario (2026-08-05): al escalar (a una persona,
    // otra área o proveedor) el chat directo con quien reportó se congela
    // — el seguimiento de ahí en adelante vive en Notas Internas/Públicas
    // (ver InternalNotesPanel.jsx), no aquí. Mismo criterio que ya bloqueaba
    // esto solo para 'proveedor' del lado del empleado (POST /:id/messages)
    // — se generaliza a cualquier escalamiento y a ambos lados.
    if (ticket.escalated) {
      return res.status(400).json({ message: 'Este ticket está escalado — da seguimiento desde Notas Internas/Públicas, no desde este chat.' });
    }
    const text = (req.body.text || '').trim();
    if (!text && !req.file) return res.status(400).json({ message: 'Escribe un mensaje o adjunta una imagen' });

    // Pedido explícito del usuario (2026-07-28): "no tiene sentido" poder
    // contestarle al empleado sin que el ticket quede asignado a alguien —
    // en vez de agregar un paso extra (obligar a asignarse antes de poder
    // escribir), la primera respuesta a un ticket sin asignar lo asigna de
    // una vez a quien contesta (mismo momento, un solo paso).
    const autoAssigned = !ticket.assignedTo;
    if (autoAssigned) {
      ticket.assignedTo = req.user.id;
      ticket.assignedByName = req.user.name;
      ticket.assignedAt = new Date();
    }

    ticket.messages.push({
      from: 'admin',
      authorName: req.user.name,
      text,
      attachmentData:     req.file?.buffer,
      attachmentMimeType:  req.file?.mimetype || '',
      attachmentFileName:  req.file?.originalname || '',
    });
    if (ticket.status === 'abierto') {
      ticket.status = 'en_proceso';
      assignResolutionDueAt(ticket); // BUG-09 (matriz de Felipe) — mismo criterio que /:id/assign
    }
    await ticket.save();

    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject,
      autoAssigned ? `Se asignó el ticket ${ticket.folio} al contestarlo` : `Respondió el ticket ${ticket.folio}`);

    // Fire-and-forget — que Sistemas nunca espere ni se entere si el push
    // falla (sin llaves VAPID configuradas, sin suscripción activa, etc.).
    sendPushToEmployee(ticket.employeeRef, {
      title: 'Sistemas respondió tu ticket',
      body: text ? text.slice(0, 120) : 'Revisa la imagen adjunta',
      url: employeePortalUrl(ticket),
    }).catch(() => {});

    // Poblado antes de responder (2026-08-07) — bug real reportado por el
    // usuario: el modal no reflejaba la auto-asignación sin cerrar y
    // volver a abrir el ticket. Sin esto, `ticket.assignedTo` viaja como
    // solo el ObjectId (no `{_id, name}`), y el frontend no tiene forma de
    // saber el nombre para actualizar el aviso en vivo.
    await ticket.populate('assignedTo', 'name role');
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Borrar un mensaje del chat (2026-08-13) — pedido explícito del usuario:
// "déjame eliminar mensajes, luego nos equivocamos". Solo mensajes de
// Sistemas (`from: 'admin'`) — nunca un mensaje del empleado, eso sería
// censurar lo que reportó. Borrado suave: limpia el texto/adjunto real y
// deja "🗑️ Mensaje eliminado" en su lugar (ver ticketMessageSchema en
// models/Ticket.js) — decisión explícita del usuario para que la
// conversación no se vea rota ni oculte por completo que algo se borró.
//
// Ajuste explícito del usuario (2026-08-13, mismo día): "no veo como
// eliminar esos mensajes de Atsiel" — al probarlo en un ticket real, quiso
// borrar un mensaje de un COMPAÑERO, no solo los propios. Se quita el
// requisito de "solo quien lo escribió": mismo permiso que ya existe para
// responder/asignar este ticket (`canManageTicket`) — si puedes hablar en
// el chat, puedes corregir un mensaje ya mandado ahí, sea tuyo o de quien
// más lo tenga a cargo.
router.delete('/:id/messages/:messageId', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canManageTicket(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede modificarlo' });
    }
    const message = ticket.messages.id(req.params.messageId);
    if (!message) return res.status(404).json({ message: 'Mensaje no encontrado' });
    if (message.from !== 'admin') {
      return res.status(400).json({ message: 'Solo se pueden eliminar mensajes enviados por Sistemas' });
    }
    if (message.deleted) {
      return res.status(400).json({ message: 'Este mensaje ya está eliminado' });
    }
    message.text = '';
    message.attachmentData = undefined;
    message.attachmentMimeType = '';
    message.attachmentFileName = '';
    message.deleted = true;
    message.deletedAt = new Date();
    message.deletedByName = req.user.name;
    await ticket.save();
    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Eliminó un mensaje del chat del ticket ${ticket.folio}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Bitácora técnica interna — pedido explícito, tomado de un trabajo anterior
// del usuario: "notas privadas" que solo ve el equipo de Sistemas (cómo se
// resolvió de verdad, a dónde se entró, etc.), separadas de la conversación
// pública con quien reportó, para que quede buscable en tickets futuros con
// un problema parecido. Nunca se manda al empleado (ver stripInternal y las
// rutas employeeAuth de arriba).
router.post('/:id/internal-notes', (req, res, next) => {
  uploadNoteAttachment.single('attachment')(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message || 'No se pudo subir el archivo' });
    next();
  });
}, async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede agregar notas internas' });
    }
    if (ticket.status === 'cerrado') {
      return res.status(400).json({ message: 'Este ticket ya está cerrado — las notas internas quedan como solo lectura.' });
    }
    const text = (req.body.text || '').trim();
    if (!text && !req.file) return res.status(400).json({ message: 'Escribe una nota o adjunta un archivo' });

    const note = { authorName: req.user.name, text };
    if (req.file) {
      note.attachmentId = await uploadBuffer(req.file.buffer, req.file.originalname, req.file.mimetype);
      note.attachmentMimeType = req.file.mimetype;
      note.attachmentFileName = req.file.originalname;
    }
    ticket.internalNotes.push(note);
    await ticket.save();

    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Agregó una nota interna al ticket ${ticket.folio}`);
    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Notas PÚBLICAS — pedido explícito del usuario (2026-08-03): a diferencia
// de las internas (facturas/tickets del proveedor, nunca visibles para el
// empleado), estas sí las ve quien reportó (ej. avisarle "vamos así" del
// seguimiento con un proveedor externo, sin exponer lo interno). Mismo
// molde/validaciones que POST /:id/internal-notes de arriba.
router.post('/:id/public-notes', (req, res, next) => {
  uploadNoteAttachment.single('attachment')(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message || 'No se pudo subir el archivo' });
    next();
  });
}, async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    if (!canEditTicketMeta(req, ticket)) {
      return res.status(403).json({ message: 'Solo quien tiene asignado este ticket (o el Gerente de Sistemas) puede agregar notas públicas' });
    }
    if (ticket.status === 'cerrado') {
      return res.status(400).json({ message: 'Este ticket ya está cerrado — las notas públicas quedan como solo lectura.' });
    }
    const text = (req.body.text || '').trim();
    if (!text && !req.file) return res.status(400).json({ message: 'Escribe una nota o adjunta un archivo' });

    const note = { authorName: req.user.name, text };
    if (req.file) {
      note.attachmentId = await uploadBuffer(req.file.buffer, req.file.originalname, req.file.mimetype);
      note.attachmentMimeType = req.file.mimetype;
      note.attachmentFileName = req.file.originalname;
    }
    ticket.publicNotes.push(note);
    await ticket.save();

    logAction(req.user, 'editar', 'ticket', ticket._id, ticket.subject, `Agregó una nota pública al ticket ${ticket.folio}`);

    // Este endpoint se copió de POST /:id/internal-notes (mismo molde,
    // ver comentario arriba) y con él se llevó por error el "sin push" que
    // sí es correcto para las notas internas — pero las públicas están
    // hechas justo para que el empleado se entere (ej. seguimiento con un
    // proveedor externo), así que faltaba este aviso.
    sendPushToEmployee(ticket.employeeRef, {
      title: 'Sistemas agregó una nota a tu ticket',
      body: text ? text.slice(0, 120) : 'Revisa el adjunto',
      url: employeePortalUrl(ticket),
    }).catch(() => {});

    res.json(ticket);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Adjunto de una nota interna (imagen/video, ver GridFS en utils/gridfs.js)
// — vive DESPUÉS de router.use(auth, ...) de arriba (línea ~712), a
// diferencia del análogo de mensajes (GET /:id/messages/:messageId/attachment,
// que sí valida el JWT a mano porque el empleado también puede verlo): las
// notas internas NUNCA deben llegar al empleado, así que basta el gate de
// admin/ERP que ya protege todo lo de abajo.
router.get('/:id/internal-notes/:noteId/attachment', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    const note = ticket.internalNotes.id(req.params.noteId);
    if (!note || !note.attachmentId) return res.status(404).json({ message: 'Sin adjunto' });

    res.setHeader('Content-Type', note.attachmentMimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${note.attachmentFileName || 'adjunto'}"`);
    downloadStream(note.attachmentId)
      .on('error', () => res.status(404).end())
      .pipe(res);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Eliminar es exclusivo de Administrador — pedido explícito del usuario
// (2026-08-04): "eliminar solo debería ser para administradores, de
// cualquier cosa... de tickets" — antes bastaba canManageTicket (quien lo
// tiene asignado, o el equipo de ERP entre sí, o gerente.sistemas), sin
// necesitar ser Administrador de verdad.
//
// Excepción (2026-08-19, pedido explícito del usuario): "quiero que ERP y
// BI (los líderes) puedan borrar tickets" — solo lider.erp/lider.bi (no
// cualquier analista de su equipo), y solo sobre tickets de su propia
// área — ya no se puede usar `adminOnly` como middleware fijo, el check
// ahora vive adentro porque depende del ticket.
router.delete('/:id', async (req, res) => {
  try {
    const ticket = await Ticket.findById(req.params.id);
    if (!ticket || !canViewTicket(req, ticket)) return res.status(404).json({ message: 'Ticket no encontrado' });
    const erpTicket = ['erp', 'reporte_erp'].includes(ticket.escalatedToArea || ticket.ticketType);
    const biTicket = (ticket.escalatedToArea || ticket.ticketType) === 'soporte_bi';
    const canDeleteTicket = req.user.role === 'admin'
      || (erpTicket && isErpLeader(req.user))
      || (biTicket && isBiLeader(req.user));
    if (!canDeleteTicket) {
      return res.status(403).json({ message: 'No tienes permiso para eliminar este ticket' });
    }
    // GridFS es una colección aparte (ver utils/gridfs.js) — borrar el
    // Ticket no limpia esos archivos solo, quedarían huérfanos para siempre.
    await Promise.all(
      ticket.internalNotes.filter((n) => n.attachmentId).map((n) => deleteFile(n.attachmentId))
    );
    if (ticket.biDeliverableId) await deleteFile(ticket.biDeliverableId, 'biDeliverables');
    if (ticket.erpDeliverableId) await deleteFile(ticket.erpDeliverableId, 'erpDeliverables');
    await ticket.deleteOne();
    logAction(req.user, 'eliminar', 'ticket', ticket._id, ticket.subject, `Eliminó el ticket ${ticket.folio}`);
    res.json({ message: 'Ticket eliminado' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
