const PDFDocument = require('pdfkit');
const path = require('path');
const fs = require('fs');
const {
  getEmpresaConfig, LOGOS_DIR,
  MARGIN, PAGE_W, CW, DARK, GRAY_LT, BORDER,
  guard, hline, sectionBand, blendWithWhite, kvRow, clauseBlock,
} = require('./pdfBranding');
const { formatMx } = require('./dateFormat');

// Formato imprimible para firma de una Solicitud de Recursos (2026-12-22,
// pedido explícito del usuario: "que en las solicitudes de recursos también
// me dé un formato para que se firme como en los de cuentas"). Mismo look
// que la Responsiva de cuentas (gmailAccounts.js): banda de color por
// empresa, recuadros de firma Solicitante / Jefe directo / Sistemas.
// Reemplaza el papel "FORMATO DE SOLICITUD DE RECURSOS Y SERVICIOS"
// (SS-STD-DA-F01) que antes se llenaba y firmaba a mano. Se genera al vuelo
// (no se guarda) — siempre refleja el estatus actual de cada recurso.
const STATUS_LABELS = {
  pendiente: 'Pendiente', aprobada: 'Aprobado', rechazada: 'Rechazado', en_espera: 'En espera',
};

function itemDetail(request, label) {
  if (label === 'Software o Licencia') return request.licenseDetail || '';
  if (label === 'Otro (especifica)') return request.otherDetail || '';
  if (label === 'Pila recargable') {
    const parts = [];
    if (request.batteryQuantity) parts.push(`${request.batteryQuantity} pila(s)`);
    if (request.batteryType) parts.push(request.batteryType);
    if (request.batteryUse) parts.push(`uso: ${request.batteryUse}`);
    if (request.batteryHadBefore === true) parts.push('reemplazo (entrega la anterior)');
    if (request.batteryHadBefore === false) parts.push('necesidad nueva');
    return parts.join(' · ');
  }
  return '';
}

function drawItemsTable(doc, y, ACCENT, request) {
  const items = (request.itemDecisions && request.itemDecisions.length)
    ? request.itemDecisions
    : (request.resourceItems || []).map((label) => ({ label, status: 'pendiente' }));

  const cols = [
    { key: 'n',      title: '#',        w: 18 },
    { key: 'label',  title: 'RECURSO',  w: 130 },
    { key: 'detail', title: 'DETALLE',  w: 170 },
    { key: 'status', title: 'ESTATUS',  w: 62 },
  ];
  cols.push({ key: 'notes', title: 'NOTAS DE SISTEMAS', w: CW - cols.reduce((s, c) => s + c.w, 0) });

  const drawHead = () => {
    doc.save().rect(MARGIN, y, CW, 14).fill(blendWithWhite(ACCENT, 0.12)).restore();
    let x = MARGIN;
    cols.forEach((c) => {
      doc.fillColor(ACCENT).font('Helvetica-Bold').fontSize(6)
         .text(c.title, x + 3, y + 4, { width: c.w - 6, lineBreak: false });
      x += c.w;
    });
    y += 14;
  };

  y = guard(doc, y, 30);
  drawHead();
  if (!items.length) {
    doc.fillColor(GRAY_LT).font('Helvetica').fontSize(7).text('—', MARGIN + 3, y + 3);
    return y + 16;
  }
  items.forEach((it, i) => {
    const vals = {
      n: String(i + 1),
      label: it.label,
      detail: itemDetail(request, it.label) || '—',
      status: STATUS_LABELS[it.status] || it.status || '—',
      notes: it.notes || '—',
    };
    const h = Math.max(16, ...cols.map((c) =>
      doc.font('Helvetica').fontSize(7).heightOfString(vals[c.key], { width: c.w - 6 }) + 6));
    if (y + h > doc.page.height - MARGIN) { doc.addPage(); y = MARGIN; drawHead(); }
    let x = MARGIN;
    cols.forEach((c) => {
      doc.fillColor(DARK).font(c.key === 'label' ? 'Helvetica-Bold' : 'Helvetica').fontSize(7)
         .text(vals[c.key], x + 3, y + 3, { width: c.w - 6 });
      x += c.w;
    });
    y += h;
    hline(doc, y, '#e5e5e5', 0.4);
  });
  return y + 6;
}

// La justificación puede ser larga y con saltos de línea — kvRow la metía
// en media columna y medía su alto con el tamaño de letra equivocado (pdfkit
// ignora `fontSize` en heightOfString), así que el texto se cortaba debajo
// de la sección siguiente (visto en producción 2026-12-23). Aquí va a todo
// el ancho, se mide con la fuente ya puesta y salta de página si no cabe.
function drawJustification(doc, y, text) {
  const value = String(text || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() || '—';
  y = guard(doc, y, 30);
  doc.fillColor(GRAY_LT).font('Helvetica-Bold').fontSize(5.8)
     .text('JUSTIFICACIÓN', MARGIN + 3, y + 4, { width: CW - 6, lineBreak: false });
  y += 13;
  doc.font('Helvetica').fontSize(7.5);
  const paras = value.split('\n');
  paras.forEach((para) => {
    const line = para.trim() || ' ';
    const h = doc.heightOfString(line, { width: CW - 6 });
    if (y + h > doc.page.height - MARGIN) { doc.addPage(); y = MARGIN; }
    doc.fillColor(DARK).font('Helvetica').fontSize(7.5).text(line, MARGIN + 3, y, { width: CW - 6 });
    y += h + 1;
  });
  y += 3;
  hline(doc, y, '#f0f0f0', 0.3);
  return y + 2;
}

// `employee` es opcional: solo existe si el solicitante se encontró en
// Empleados (employeeRef). `sistemasSignerName` lo busca la ruta.
function buildResourceRequestPdf(request, { employee = null, sistemasSignerName = null } = {}) {
  return new Promise((resolve, reject) => {
    const company = employee?.businessName || 'SELECT SHOP MB, S.A DE C.V.';
    const { color: ACCENT, logo: logoFile } = getEmpresaConfig(company);
    const logoPath = path.join(LOGOS_DIR, logoFile);
    const hasLogo = fs.existsSync(logoPath);
    const folio = `REC-${String(request._id).slice(-6).toUpperCase()}`;
    const requestDate = formatMx(request.createdAt || new Date(), { day: 'numeric', month: 'long', year: 'numeric' });
    const printDate = formatMx(new Date(), { day: 'numeric', month: 'long', year: 'numeric' });

    const doc = new PDFDocument({
      size: 'LETTER',
      margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
      autoFirstPage: true,
      bufferPages: true,
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    let y = MARGIN;

    // ── HEADER ──────────────────────────────────────────────────────────────
    if (hasLogo) {
      try { doc.image(logoPath, MARGIN, y, { fit: [100, 40] }); } catch (_) {}
    }
    doc.fillColor(ACCENT).font('Helvetica-Bold').fontSize(11)
       .text('FORMATO DE SOLICITUD Y ENTREGA DE RECURSOS',
         MARGIN + (hasLogo ? 110 : 0), y + 8,
         { width: CW - (hasLogo ? 230 : 130), align: 'center' });
    doc.fillColor(GRAY_LT).font('Helvetica').fontSize(6.5)
       .text(`Folio: ${folio}`, PAGE_W - MARGIN - 130, y, { width: 130, align: 'right', lineBreak: false });
    doc.fillColor(GRAY_LT).font('Helvetica').fontSize(6.5)
       .text(`Solicitada: ${requestDate}`, PAGE_W - MARGIN - 130, y + 10, { width: 130, align: 'right', lineBreak: false });
    doc.fillColor(GRAY_LT).font('Helvetica').fontSize(6.5)
       .text(`Impresa: ${printDate}`, PAGE_W - MARGIN - 130, y + 20, { width: 130, align: 'right', lineBreak: false });

    y += 46;
    doc.fillColor(DARK).font('Helvetica').fontSize(7.5)
       .text('Área de Sistemas IT & Business Intelligence', MARGIN, y, { width: CW, align: 'center', lineBreak: false });
    y += 11;
    doc.fillColor(DARK).font('Helvetica').fontSize(8.5)
       .text(company, MARGIN, y, { width: CW, align: 'center', lineBreak: false });
    y += 13;
    doc.save().rect(MARGIN, y, CW, 2.5).fill(ACCENT).restore();
    y += 8;

    // ── 1. SOLICITANTE ──────────────────────────────────────────────────────
    y = sectionBand(doc, y, '  1. DATOS DEL SOLICITANTE', ACCENT);
    y = kvRow(doc, y,
      { label: 'Nombre completo', value: request.employeeName },
      { label: 'No. de empleado', value: employee?.employeeId || null });
    y = kvRow(doc, y,
      { label: 'Puesto', value: request.position || employee?.position || null },
      { label: 'Área / Departamento', value: request.department || [employee?.area, employee?.department].filter(Boolean).join(' / ') || null });
    y = kvRow(doc, y,
      { label: 'Jefe directo', value: null },
      { label: 'Correo', value: request.requestedByEmail || employee?.corporateEmails?.join(', ') || null });
    y += 5;

    // ── 2. RECURSOS ─────────────────────────────────────────────────────────
    y = sectionBand(doc, y, '  2. RECURSOS SOLICITADOS', ACCENT);
    y = drawItemsTable(doc, y, ACCENT, request);
    y = drawJustification(doc, y, request.justification);
    y += 8;

    // ── 3. CONDICIONES ──────────────────────────────────────────────────────
    y = sectionBand(doc, y, '  3. CONDICIONES DE ENTREGA', ACCENT);
    const conditions = [
      'Los recursos entregados son propiedad de la empresa y se otorgan únicamente para el desempeño de las funciones laborales del solicitante.',
      'El solicitante se compromete a darles un uso adecuado, conservarlos en buen estado y reportar de inmediato al área de Sistemas cualquier falla, daño, pérdida o robo.',
      'En caso de reemplazo (ej. pila recargable, accesorio dañado), el solicitante entrega a Sistemas el recurso anterior al recibir el nuevo.',
      'Al término de la relación laboral, cambio de puesto o cuando Sistemas lo solicite, el solicitante devolverá los recursos recibidos.',
    ];
    conditions.forEach((t, i) => { y = clauseBlock(doc, y, i, `•  ${t}`); });
    y = clauseBlock(doc, y, conditions.length,
      'Con su firma, el solicitante confirma que recibió los recursos marcados como Aprobado; el jefe directo autoriza la solicitud; y el área de Sistemas registra la entrega.');
    y += 8;

    // ── 4. FIRMAS ───────────────────────────────────────────────────────────
    y = guard(doc, y, 100);
    doc.fillColor(DARK).font('Helvetica-Bold').fontSize(8)
       .text('4. AUTORIZACIÓN Y FIRMAS', MARGIN, y, { width: CW, align: 'center', lineBreak: false });
    y += 14;

    const sigW = (CW - 20) / 3;
    const sigH = 72;
    const sigLabels = ['SOLICITANTE', 'JEFE DIRECTO', 'SISTEMAS'];
    const sigSub = ['Solicita y recibe', 'Autoriza', 'Entrega'];
    const sigNames = [request.employeeName, null, sistemasSignerName];
    sigLabels.forEach((lbl, i) => {
      const x = MARGIN + i * (sigW + 10);
      doc.save().rect(x, y, sigW, sigH).stroke(BORDER).restore();
      doc.save().rect(x, y, sigW, 14).fill(blendWithWhite(ACCENT, 0.1)).restore();
      doc.fillColor(ACCENT).font('Helvetica-Bold').fontSize(7)
         .text(lbl, x, y + 4, { width: sigW, align: 'center', lineBreak: false });
      if (sigNames[i]) {
        doc.fillColor(DARK).font('Helvetica').fontSize(7)
           .text(sigNames[i], x, y + sigH - 36, { width: sigW, align: 'center', lineBreak: false });
      }
      doc.save().strokeColor(BORDER).lineWidth(0.7)
         .moveTo(x + 8, y + sigH - 22).lineTo(x + sigW - 8, y + sigH - 22).stroke().restore();
      doc.fillColor(GRAY_LT).font('Helvetica').fontSize(6.5)
         .text('Nombre, fecha y firma', x, y + sigH - 18, { width: sigW, align: 'center', lineBreak: false });
      doc.fillColor(DARK).font('Helvetica-Bold').fontSize(7)
         .text(sigSub[i], x, y + sigH - 8, { width: sigW, align: 'center', lineBreak: false });
    });
    y += sigH + 8;
    doc.fillColor(GRAY_LT).font('Helvetica').fontSize(6)
       .text('Uso interno — Sistemas IT & Business Intelligence · Select Shop MB. Conservar el original firmado en el expediente del solicitante.',
         MARGIN, y, { width: CW, lineBreak: false });

    doc.end();
  });
}

module.exports = { buildResourceRequestPdf };
